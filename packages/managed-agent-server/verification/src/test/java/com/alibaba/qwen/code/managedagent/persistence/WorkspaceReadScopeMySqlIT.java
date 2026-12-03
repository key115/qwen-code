package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.host.WorkspaceFileProcess;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.codec.digest.DigestUtils;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionSynchronizationManager;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;

import java.io.ByteArrayInputStream;
import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.Duration;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.awaitility.Awaitility.await;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.mockStatic;
import static org.mockito.Mockito.spy;

// 【補足】このファイルの役割: ワークスペースのファイル読み取り系 API（ファイル一覧 query / ファイル読み込み read / スコープ取得 /
// ディレクトリ一覧 / ワークツリー元情報）が、権限・メタデータの確認でどのように DB を読むかを MySQL 上で検証する結合テスト（IT）。
// 親クラス WorkspaceFileStoreTest（H2 版）を継承し、source() を使い捨て MySQL データベースに差し替えて親のテストも MySQL で再実行する。
// 主な検証観点:
// - 読み取りの事前確認（preflight）は、メタデータを更新中の未コミットトランザクションの行ロックを待たない（読み取りの応答性）。
// - 古いスナップショットを持つトランザクション内から呼ばれたら、ファイル I/O の前に拒否する（古い権限で読ませない）。
// - 最終的な受付判定（ディレクトリ列挙後の再確認、所有者判定、アップロード）は、ロック付き読み取りで最新の権限を使う。
// WorkspaceFileProcess（実際にファイル操作を行う外部プロセス呼び出し）は Mockito の mockStatic で static メソッドごと差し替えている。
class WorkspaceReadScopeMySqlIT extends WorkspaceFileStoreTest {
    private IsolatedManagedSchemaMySqlTestDatabase database;

    // 【補足】親クラスのセットアップから呼ばれ、テスト用の使い捨て MySQL データベースのデータソースを返す。
    @Override
    protected DataSource source() {
        database = new IsolatedManagedSchemaMySqlTestDatabase();
        return database.source();
    }

    // 【補足】使い捨てデータベースを削除する。
    @AfterEach
    void closeDatabase() {
        if (database != null) {
            database.close();
        }
    }

    @ParameterizedTest
    @CsvSource({"query, workspace", "query, grant", "read, workspace", "read, grant",
        "directory, workspace", "directory, grant", "worktree, workspace", "worktree, grant"})
    // 【補足】別接続でワークスペース行（表示名）またはアクセス権行（ロール）を更新したまま未コミットにしておき、
    // 各読み取り経路を別スレッドで実行する。sys.innodb_lock_waits で ma_workspace 系のロック待ちが発生していないことを確認する。
    // 読み取りがロック待ちをすると、メタデータ更新中は全員のファイル閲覧が止まってしまう。
    // System.out の WORKSPACE_READ_PROBE 行は、CI ログで経路ごとの結果を確認するための診断出力。
    @Timeout(30)
    void readPreflightDoesNotWaitForMetadataWriter(String route, String metadata) throws Exception {
        try (var writer = database.source().getConnection(); var pool = Executors.newSingleThreadExecutor()) {
            writer.setAutoCommit(false);
            String table = "workspace".equals(metadata) ? "ma_workspace" : "ma_workspace_access";
            String change = "workspace".equals(metadata) ? "display_name = 'pending'" : "role = 'READER'";
            try (var statement = writer.prepareStatement("UPDATE " + table + " SET " + change
                    + " WHERE tenant_id = ? AND workspace_id = ?")) {
                statement.setBytes(1, "tenant".getBytes(StandardCharsets.UTF_8));
                statement.setString(2, workspace);
                assertThat(statement.executeUpdate()).isEqualTo(1);
            }
            var reader = pool.submit(() -> readRoute(route));
            try {
                await().atMost(Duration.ofSeconds(5)).until(() -> reader.isDone() || metadataWaits() > 0);
                boolean blocked = metadataWaits() > 0;
                System.out.println("WORKSPACE_READ_PROBE route=" + route + " metadata=" + metadata + " blocked=" + blocked);
                writer.rollback();
                reader.get(5, TimeUnit.SECONDS);
                assertThat(blocked).as("%s reads committed metadata while %s update is open", route, metadata).isFalse();
            } finally {
                writer.rollback();
            }
        }
    }

    @ParameterizedTest
    @ValueSource(strings = {"query", "read", "scope", "directory", "worktree"})
    // 【補足】呼び出し元がすでに REPEATABLE READ トランザクションを開いている（ambient = 周囲にある）状態で各読み取り API を呼ぶと、
    // 古いスナップショットで権限判定しないよう workspace_unavailable で拒否し、ファイル操作プロセスを一切呼ばない
    // （process.verifyNoInteractions）ことを確認する。
    void readEntryPointsRejectAnAmbientOldSnapshotBeforeIo(String route) {
        var transaction = new TransactionTemplate(new DataSourceTransactionManager(database.source()));
        transaction.setIsolationLevel(java.sql.Connection.TRANSACTION_REPEATABLE_READ);
        try (var process = mockStatic(WorkspaceFileProcess.class)) {
            transaction.executeWithoutResult(status -> {
                assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace", Integer.class)).isOne();
                assertThatThrownBy(() -> {
                    switch (route) {
                        case "query" -> query();
                        case "read" -> files.read("tenant", "actor", workspace, ".", "a.txt", null);
                        case "scope" -> files.readScope("tenant", "actor", new WorkspaceFileStore.Locator(null, workspace, "."));
                        case "directory" -> creation().directories("tenant", "actor", workspace, ".");
                        case "worktree" -> new JdbcSessionWorktreeStore(jdbc, registry, guard)
                                .source("tenant", "actor", new WorkspaceSelection(workspace, "."));
                        default -> throw new AssertionError(route);
                    }
                }).isInstanceOfSatisfying(RuntimeBrokerException.class,
                        error -> assertThat(error.getCode()).isEqualTo("workspace_unavailable"));
            });
            process.verifyNoInteractions();
        }
    }

    @ParameterizedTest
    @ValueSource(strings = {"revoke", "operator", "generation", "config", "kind", "fence"})
    // 【補足】ディレクトリ一覧の取得中（実ディレクトリの確認 verifiedRoot の直後）に権限やワークスペース設定が変わった場合、
    // 列挙後の再確認（postcheck）で検出して拒否することを検証する。
    // spy（本物のオブジェクトを部分的に差し替える Mockito 機能）で guard.verifiedRoot をフックし、トランザクション外で 1 回だけ変更を加える。
    // 権限剥奪・ロール変更・種別変更は workspace_not_found（存在を隠す）、世代・設定・フェンスの変更は workspace_unavailable になる。
    void directoryPostcheckRejectsChangesAcrossEnumeration(String change) {
        var observedGuard = spy(guard);
        var changed = new AtomicBoolean();
        doAnswer(call -> {
            var root = call.callRealMethod();
            if (!TransactionSynchronizationManager.isActualTransactionActive() && changed.compareAndSet(false, true)) {
                switch (change) {
                    case "revoke" -> jdbc.update("DELETE FROM ma_workspace_access");
                    case "operator" -> jdbc.update("UPDATE ma_workspace_access SET role = 'OPERATOR'");
                    case "generation" -> jdbc.update("UPDATE ma_workspace SET workspace_generation = workspace_generation + 1");
                    case "config" -> jdbc.update("UPDATE ma_workspace SET config_ref = 'changed'");
                    case "kind" -> jdbc.update("UPDATE ma_workspace SET is_default = 0, workspace_kind = 'CHILD_GIT', parent_workspace_id = ?", workspace);
                    case "fence" -> jdbc.update("UPDATE ma_storage SET fence_operation_id = 'migration'");
                    default -> throw new AssertionError(change);
                }
            }
            return root;
        }).when(observedGuard).verifiedRoot(any());
        var directories = new WorkspaceCreationStore(jdbc, new DataSourceTransactionManager(database.source()),
                observedGuard, registry, properties, new ObjectMapper(), Clock.systemUTC());
        var failure = assertThatThrownBy(() -> directories.directories("tenant", "actor", workspace, "."));
        if ("revoke".equals(change) || "operator".equals(change) || "kind".equals(change)) {
            failure.isInstanceOfSatisfying(ManagedAgentException.class,
                    error -> assertThat(error.getCode()).isEqualTo("workspace_not_found"));
        } else {
            failure.isInstanceOfSatisfying(RuntimeBrokerException.class,
                    error -> assertThat(error.getCode()).isEqualTo("workspace_unavailable"));
        }
        assertThat(changed).isTrue();
    }

    @ParameterizedTest
    @CsvSource({"OWNER, OPERATOR, false", "OPERATOR, OWNER, true"})
    // 【補足】トランザクション内で古いロールを読んだ後、別スレッドがロールを変更・コミットしても、
    // 所有者向けディレクトリ解決（resolveOwnedDirectory）はロック付き読み取りで最新のロールを使って判定することを検証する。
    // OWNER → OPERATOR に降格されたら拒否、OPERATOR → OWNER に昇格されたら許可。
    void ownerAdmissionUsesTheLockedGrantAfterAnOlderOrdinaryView(String before, String after, boolean allowed) {
        jdbc.update("UPDATE ma_workspace_access SET role = ?", before);
        var transaction = new TransactionTemplate(new DataSourceTransactionManager(database.source()));
        transaction.setIsolationLevel(java.sql.Connection.TRANSACTION_REPEATABLE_READ);
        try (var pool = Executors.newSingleThreadExecutor()) {
            transaction.executeWithoutResult(status -> {
                assertThat(jdbc.queryForObject("SELECT role FROM ma_workspace_access", String.class)).isEqualTo(before);
                CompletableFuture.runAsync(() -> jdbc.update("UPDATE ma_workspace_access SET role = ?", after), pool).join();
                if (allowed) {
                    assertThat(registry.resolveOwnedDirectory("tenant", "actor", workspace, ".").binding().getWorkspaceId())
                            .isEqualTo(workspace);
                } else {
                    assertThatThrownBy(() -> registry.resolveOwnedDirectory("tenant", "actor", workspace, "."))
                            .isInstanceOfSatisfying(ManagedAgentException.class,
                                    error -> assertThat(error.getCode()).isEqualTo("workspace_not_found"));
                }
            });
        }
    }

    // 【補足】上と同様に、ワークスペース種別が ROOT から CHILD_GIT（子ワークスペース）に変わった後は、古い読み取り結果ではなく
    // 最新の種別で判定し、workspace_not_found で拒否することを確認する。
    @Test
    void ownerAdmissionUsesTheLockedKindAfterAnOlderOrdinaryView() {
        var transaction = new TransactionTemplate(new DataSourceTransactionManager(database.source()));
        transaction.setIsolationLevel(java.sql.Connection.TRANSACTION_REPEATABLE_READ);
        try (var pool = Executors.newSingleThreadExecutor()) {
            transaction.executeWithoutResult(status -> {
                assertThat(jdbc.queryForObject("SELECT workspace_kind FROM ma_workspace", String.class)).isEqualTo("ROOT");
                CompletableFuture.runAsync(() -> jdbc.update("UPDATE ma_workspace SET is_default = 0,"
                        + " workspace_kind = 'CHILD_GIT', parent_workspace_id = ?", workspace), pool).join();
                assertThatThrownBy(() -> registry.resolveOwnedDirectory("tenant", "actor", workspace, "."))
                        .isInstanceOfSatisfying(ManagedAgentException.class,
                                error -> assertThat(error.getCode()).isEqualTo("workspace_not_found"));
            });
        }
    }

    @ParameterizedTest
    @ValueSource(strings = {"workspace", "grant"})
    @Timeout(30)
    // 【補足】ファイルアップロードの 2 段階を検証する。
    // 1. 事前確認（preflight）はメタデータ更新中でも待たずに通り、トランザクション外でリクエスト本文を読む
    //    （本文の受信は遅くなり得るので、DB ロックを持ったまま読まない）。
    // 2. 最終受付はメタデータ行のロックを待ち、更新がコミットされたら最新状態で判定する:
    //    世代変更 → workspace_file_scope_changed、ロールを READER に → workspace_forbidden。
    // 3. 拒否はファイル I/O の前に起き（upload が呼ばれたら AssertionError）、アップロード操作行も作られない。
    void uploadPreflightReadsTheBodyButFinalAdmissionWaitsForMetadata(String metadata) throws Exception {
        var uploads = com.alibaba.qwen.code.managedagent.VerificationFixtures.configure(new WorkspaceFileUploadStore(
                files, registry, guard, ssh, properties, jdbc, new DataSourceTransactionManager(database.source()),
                new ObjectMapper(), Runnable::run));
        String revision = files.readScope("tenant", "actor", new WorkspaceFileStore.Locator(null, workspace, ".")).revision();
        var bodyRead = new CountDownLatch(1);
        var input = new ByteArrayInputStream(new byte[] {1}) {
            @Override
            public byte[] readNBytes(int length) {
                assertThat(TransactionSynchronizationManager.isActualTransactionActive()).isFalse();
                bodyRead.countDown();
                return new byte[] {1};
            }
        };
        try (var writer = database.source().getConnection(); var pool = Executors.newSingleThreadExecutor()) {
            writer.setAutoCommit(false);
            String sql = "workspace".equals(metadata)
                    ? "UPDATE ma_workspace SET workspace_generation = workspace_generation + 1 WHERE tenant_id = ? AND workspace_id = ?"
                    : "UPDATE ma_workspace_access SET role = 'READER' WHERE tenant_id = ? AND workspace_id = ?";
            try (var statement = writer.prepareStatement(sql)) {
                statement.setBytes(1, "tenant".getBytes(StandardCharsets.UTF_8));
                statement.setString(2, workspace);
                assertThat(statement.executeUpdate()).isOne();
            }
            var upload = pool.submit(() -> {
                try (var process = mockStatic(WorkspaceFileProcess.class)) {
                    process.when(() -> WorkspaceFileProcess.upload(anyString(), anyString(), any()))
                            .thenThrow(new AssertionError("Final admission must reject before file I/O"));
                    return uploads.upload("tenant", "actor", workspace, ".", "a.txt", revision,
                            UUID.randomUUID().toString(), input, 1);
                }
            });
            try {
                assertThat(bodyRead.await(5, TimeUnit.SECONDS)).isTrue();
                await().atMost(Duration.ofSeconds(5)).until(() -> metadataWaits() > 0);
                assertThat(upload).isNotDone();
                writer.commit();
                assertThatThrownBy(() -> upload.get(5, TimeUnit.SECONDS))
                        .isInstanceOf(ExecutionException.class).hasCauseInstanceOf(ManagedAgentException.class)
                        .satisfies(error -> assertThat(((ManagedAgentException) error.getCause()).getCode())
                                .isEqualTo("workspace".equals(metadata) ? "workspace_file_scope_changed" : "workspace_forbidden"));
                assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_operation WHERE operation_kind = 'WORKSPACE_UPLOAD'", Integer.class)).isZero();
            } finally {
                writer.rollback();
            }
        }
    }

    @Test
    @Timeout(30)
    // 【補足】別接続がテナントの配置ロック（placement guard）を持っていても、ワークツリーの元情報取得は待たずに 5 秒以内に返ることを確認する。
    void worktreeSourceDoesNotWaitForThePlacementGuard() throws Exception {
        try (var writer = database.source().getConnection(); var pool = Executors.newSingleThreadExecutor()) {
            writer.setAutoCommit(false);
            JdbcRuntimeBindingRepository.lockPlacementDomain(writer, "tenant");
            try {
                var source = pool.submit(() -> new JdbcSessionWorktreeStore(jdbc, registry, guard)
                        .source("tenant", "actor", new WorkspaceSelection(workspace, ".")));
                assertThat(source.get(5, TimeUnit.SECONDS).resolved().binding().getWorkspaceId()).isEqualTo(workspace);
            } finally {
                writer.rollback();
            }
        }
    }

    // 【補足】route に応じた読み取り API を 1 回実行し、結果を確認する補助メソッド。ファイル系はプロセス呼び出しをモックし、
    // その呼び出しがトランザクション外で行われること（DB ロックを持ったまま外部 I/O をしない）も確認する。
    private void readRoute(String route) {
        if ("directory".equals(route)) {
            assertThat(creation().directories("tenant", "actor", workspace, ".").directories())
                    .extracting(WorkspaceCreationStore.Directory::name).containsExactly("src");
        } else if ("worktree".equals(route)) {
            var source = new JdbcSessionWorktreeStore(jdbc, registry, guard)
                    .source("tenant", "actor", new WorkspaceSelection(workspace, "."));
            assertThat(source.resolved().binding().getWorkspaceId()).isEqualTo(workspace);
        } else {
            try (var process = mockStatic(WorkspaceFileProcess.class)) {
                process.when(() -> WorkspaceFileProcess.read(anyString(), anyString(), any())).thenAnswer(call -> {
                    assertThat(TransactionSynchronizationManager.isActualTransactionActive()).isFalse();
                    return "query".equals(route) ? result() : Map.of("files", Map.of("protocolVersion", 1,
                            "path", "a.txt", "name", "a.txt", "text", "fresh", "sha256", DigestUtils.sha256Hex("fresh")));
                });
                if ("query".equals(route)) {
                    assertThat(query().entries()).extracting(WorkspaceFileStore.Entry::path).containsExactly("a.txt");
                } else {
                    assertThat(files.read("tenant", "actor", workspace, ".", "a.txt", null).text()).isEqualTo("fresh");
                }
            }
        }
    }

    private WorkspaceCreationStore creation() {
        return new WorkspaceCreationStore(jdbc, new DataSourceTransactionManager(jdbc.getDataSource()),
                guard, registry, properties, new ObjectMapper(), Clock.systemUTC());
    }

    // 【補足】現在の DB で ma_workspace 系テーブルに対する InnoDB のロック待ちが何件あるかを sys スキーマから数える。
    private long metadataWaits() {
        return jdbc.queryForObject("SELECT COUNT(*) FROM sys.innodb_lock_waits"
                + " WHERE locked_table LIKE CONCAT('%', DATABASE(), '%') AND locked_table LIKE '%ma_workspace%'", Long.class);
    }
}
