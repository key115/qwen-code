package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionCreationCommand;
import com.alibaba.qwen.code.managedagent.contracts.workspace.StorageIdentityReader;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;

import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.BasicFileAttributes;
import java.time.Clock;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.CyclicBarrier;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.spy;

// 【補足】このファイルの役割: WorkspaceCreationStore（ワークスペースの新規作成・既存ディレクトリの選択・ローカルプロジェクトの取り込み）の単体テスト。
// ワークスペースとは、エージェントのセッションが作業するディレクトリ（ストレージのルート＋既定の作業ディレクトリ）と
// そのアクセス権の組。create() には 3 つの使い方がある:
//   1. 新規作成: workspaceCreationRoot 配下に専用ディレクトリを作り、マーカーファイル（.qwen-managed-storage.json）で所有を示す。
//   2. 既存ワークスペース内のサブディレクトリを選んで、新しいワークスペースとして登録する（ストレージは共有）。
//   3. ローカルディレクトリの取り込み（import）: 既存プロジェクトの親ディレクトリをストレージとして登録する。
// どの経路も冪等キー（idempotency key）で受領記録（ma_request_receipt）を残し、途中で落ちても同じキーで再実行すれば
// 同じ結果に収束すること、取り消された権限を再実行で復活させないこと、シンボリックリンクや私的ディレクトリへの
// すり替えを拒否すること（パストラバーサル対策）を重点的に検証する。
// @TempDir は JUnit が用意する一時ディレクトリで、テスト後に自動削除される。
// サブクラス WorkspaceDirectorySelectionMySqlIT が実 MySQL で同じテストを再実行する。
class WorkspaceCreationStoreTest {
    @TempDir
    Path temp;
    protected JdbcTemplate jdbc;
    protected DataSource source;
    protected ManagedAgentProperties properties;
    protected WorkspaceStorageGuard guard;
    protected JdbcManagedWorkspaceRegistry registry;

    // 【補足】テストごとの H2 インメモリ DB（MySQL 互換モード）。MySQL 版の結合テストで上書きされる。
    protected DataSource dataSource() {
        return new DriverManagerDataSource("jdbc:h2:mem:create-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE", "sa", "");
    }

    // 【補足】スキーマを作り、一時ディレクトリ配下に作成ルート（created）と内部状態ディレクトリ（runtime）を設定する。
    // WorkspaceStorageGuard（ストレージの所有と同一性を検証する仕組み）には、ファイルの fileKey（inode 相当）から
    // 同一性を作る偽の StorageIdentityReader を渡す。ディレクトリが別物にすり替わると fileKey が変わるので検出できる。
    @BeforeEach
    void setUp() throws Exception {
        source = dataSource();
        ManagedSchema.initialize(source);
        jdbc = new ManagedSchemaJdbcTemplate(source);
        properties = new ManagedAgentProperties();
        properties.getRuntimeBroker().setWorkspaceCreationRoot(Files.createDirectory(temp.resolve("created")).toRealPath().toString());
        properties.getRuntimeBroker().setStateDirectory(Files.createDirectory(temp.resolve("runtime")).toRealPath().toString());
        properties.getRuntimeBroker().setVerifiedWorkspaceRecoveryEnabled(true);
        registry = new JdbcManagedWorkspaceRegistry(jdbc);
        guard = new WorkspaceStorageGuard(jdbc, new DataSourceTransactionManager(source), properties,
                path -> new StorageIdentityReader.Identity(path.toString(), "test-host", "device",
                        Files.readAttributes(path, BasicFileAttributes.class).fileKey().toString(),
                        "2026-10-15T00:00:00.123456789Z"));
    }

    // 【補足】テスト対象の WorkspaceCreationStore を作るヘルパー。storage に Mockito の spy を渡すと途中失敗を注入できる。
    // 毎回新しいインスタンスを作るのは、プロセス再起動後の状態を模擬するため。
    protected WorkspaceCreationStore store(WorkspaceStorageGuard storage) {
        return new WorkspaceCreationStore(jdbc, new DataSourceTransactionManager(source), storage,
                registry, properties, new ObjectMapper(), Clock.systemUTC());
    }

    // 【補足】新規作成の基本動作を検証する: 表示名の前後空白が除去される、ワークスペースごとに別のルートができる、
    // 受領記録にローカルの絶対パス（localRoot）を含めない、他テナント・他アクターからは見えない、
    // マーカーと同一性が一致する、同じキーの再実行は同じ結果を返しファイルも残る、既定ワークスペースにはならない。
    @Test
    void createsSeparateRegisteredRootsAndSurvivesRestart() throws Exception {
        var first = store(guard).create("tenant", "actor", "  First  ", "one");
        var second = store(guard).create("tenant", "actor", "Second", "two");
        assertThat(first.displayName()).isEqualTo("First");
        assertThat(first.canCreateSession()).isTrue();
        assertThat(jdbc.queryForList("SELECT result_json FROM ma_request_receipt", String.class))
                .allSatisfy(value -> assertThat(value).doesNotContain("\"localRoot\""));
        assertThat(second.workspaceId()).isNotEqualTo(first.workspaceId());
        assertThat(registry.findReadable("tenant", "other", first.workspaceId())).isNull();
        assertThat(registry.findReadable("other", "actor", first.workspaceId())).isNull();
        String storage = storage(first.workspaceId());
        Path root = guard.createdStorageRoot("tenant", storage);
        assertThat(root).startsWith(Path.of(properties.getRuntimeBroker().getWorkspaceCreationRoot()));
        assertThat(Files.exists(root.resolve(".qwen-managed-storage.json"))).isTrue();
        assertThat(guard.inspect("tenant", storage)).contains("state=ready", "identity=match", "marker=match");
        Files.writeString(root.resolve("kept.txt"), "durable");
        assertThat(store(guard).create("tenant", "actor", "First", "one")).isEqualTo(first);
        assertThat(Files.readString(new WorkspaceCreationRoots(jdbc, properties)
                .resolve("tenant", storage, false).resolve("kept.txt"))).isEqualTo("durable");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace", Integer.class)).isEqualTo(2);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace WHERE is_default", Integer.class)).isZero();
        guard.verify(binding(first.workspaceId()));
        jdbc.update("UPDATE ma_workspace SET state = 'REMOVED' WHERE workspace_id = ?", first.workspaceId());
        assertThat(guard.createdStorageRoot("tenant", storage)).isEqualTo(root);
    }

    // 【補足】ストレージ登録の直後に応答が失われた（spy で例外を投げる）場合、受領記録は PENDING で残り、
    // 同じキーで再実行すると同じストレージ ID（created-受領キー）と同じ所有者登録を使って完了することを検証する。
    @Test
    void uncertainRegistrationResumesSameRootAndOperation() {
        var interrupted = spy(guard);
        doAnswer(call -> {
            call.callRealMethod();
            throw new IllegalStateException("lost response after registration");
        }).when(interrupted).registerCreated(anyString(), anyString(), anyString());
        assertThatThrownBy(() -> store(interrupted).create("tenant", "actor", "Retry", "retry"))
                .isInstanceOf(IllegalStateException.class);
        var before = jdbc.queryForMap("SELECT * FROM ma_storage_owner");
        var receipt = jdbc.queryForMap("SELECT * FROM ma_request_receipt");
        assertThat(receipt.get("state")).isEqualTo("PENDING");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace", Integer.class)).isZero();
        String storage = "created-" + receipt.get("receipt_key");
        assertThat(guard.createdStorageRoot("tenant", storage)).isNull();
        var created = store(guard).create("tenant", "actor", "Retry", "retry");
        assertThat(storage(created.workspaceId())).isEqualTo(storage);
        assertThat(jdbc.queryForMap("SELECT * FROM ma_storage_owner")).isEqualTo(before);
    }

    // 【補足】完了済みリクエストの再実行（replay）では、ストレージを再登録しないこと、別の内容なら idempotency_conflict、
    // アクセス権を削除した後の再実行で権限を復活させないこと（workspace_not_found）を検証する。
    // 冪等キーを使った再実行が、取り消された権限の抜け道にならないようにするため。
    @Test
    void replayDoesNotRestoreRevokedAccessOrReRegisterHeldStorage() {
        var created = store(guard).create("tenant", "actor", "Held", "held");
        jdbc.update("UPDATE ma_storage_owner SET holder_id = 'already-held'");
        assertThat(store(guard).create("tenant", "actor", "Held", "held")).isEqualTo(created);
        assertThatThrownBy(() -> store(guard).create("tenant", "actor", "Different", "held"))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("idempotency_conflict"));
        jdbc.update("DELETE FROM ma_workspace_access");
        assertThatThrownBy(() -> store(guard).create("tenant", "actor", "Held", "held"))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("workspace_not_found"));
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace_access", Integer.class)).isZero();
        jdbc.update("DELETE FROM ma_workspace");
        assertThatThrownBy(() -> store(guard).create("tenant", "actor", "Held", "held")).isInstanceOf(ManagedAgentException.class);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace", Integer.class)).isZero();
    }

    // 【補足】同じ冪等キーで 2 スレッドが同時に作成しても、ワークスペースもストレージ所有者も 1 件だけ作られ、
    // 両方が同じ結果を受け取ることを検証する。CyclicBarrier で 2 スレッドの開始を揃えている。
    @Test
    void concurrentSameKeyCreatesOneWorkspace() throws Exception {
        var barrier = new CyclicBarrier(2);
        try (var pool = Executors.newFixedThreadPool(2)) {
            var tasks = List.of(
                    pool.submit(() -> {
                        barrier.await();
                        return store(guard).create("tenant", "actor", "Concurrent", "same");
                    }),
                    pool.submit(() -> {
                        barrier.await();
                        return store(guard).create("tenant", "actor", "Concurrent", "same");
                    }));
            assertThat(tasks.get(0).get(20, TimeUnit.SECONDS)).isEqualTo(tasks.get(1).get(20, TimeUnit.SECONDS));
        }
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace", Integer.class)).isEqualTo(1);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage_owner", Integer.class)).isEqualTo(1);
    }

    // 【補足】空白のみ・改行入り・129 文字以上の名前は拒否されること、作成ルートが未設定なら機能が無効になり、
    // 受領記録すら作らずに拒否することを検証する。
    @Test
    void validatesNamesAndDisabledConfiguration() {
        for (String name : List.of(" ", "a\nb", "x".repeat(129))) {
            assertThatThrownBy(() -> store(guard).create("tenant", "actor", name, UUID.randomUUID().toString()))
                    .isInstanceOf(ManagedAgentException.class);
        }
        properties.getRuntimeBroker().setWorkspaceCreationRoot("");
        assertThat(store(guard).enabled()).isFalse();
        assertThatThrownBy(() -> store(guard).create("tenant", "actor", "Name", "key")).isInstanceOf(ManagedAgentException.class);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_request_receipt", Integer.class)).isZero();
    }

    // 【補足】ルートディレクトリがシンボリックリンクにすり替えられた場合や、同名の別ディレクトリにマーカーだけコピーされた場合
    // （fileKey が変わる）、検証が失敗することを検証する。外部ディレクトリへの書き込みを防ぐため。
    @Test
    void refusesSymlinkAndReplacedRootsAndUnbackedStorage() throws Exception {
        assertThat(guard.createdStorageRoot("tenant", "created-" + "a".repeat(64))).isNull();
        var created = store(guard).create("tenant", "actor", "Root", "root");
        Path root = guard.createdStorageRoot("tenant", storage(created.workspaceId()));
        Path moved = root.resolveSibling("moved");
        Files.move(root, moved);
        Files.createSymbolicLink(root, moved);
        assertThatThrownBy(() -> guard.createdStorageRoot("tenant", storage(created.workspaceId()))).isInstanceOf(RuntimeException.class);
        Files.delete(root);
        Files.createDirectory(root);
        Files.copy(moved.resolve(".qwen-managed-storage.json"), root.resolve(".qwen-managed-storage.json"));
        assertThatThrownBy(() -> guard.verify(binding(created.workspaceId()))).isInstanceOf(RuntimeException.class);
    }

    // 【補足】作成したワークスペースを指定して、ツールを使う最初のターン付きのセッション作成が受け付けられることを検証する
    // （作成直後のストレージがセッション作成の検証を通過する）。
    @Test
    void initialToolTurnAdmitsCompletedDynamicStorage() {
        var created = store(guard).create("tenant", "actor", "Tools", "tools");
        properties.getHarness().setWorkspaceFilesEnabled(true);
        var sessions = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, new ObjectMapper(), Clock.systemUTC(),
                ignored -> {}, registry, properties, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        var admitted = new TransactionTemplate(new DataSourceTransactionManager(source)).execute(status ->
                sessions.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                        .tenantId("tenant")
                        .actorId("actor")
                        .idempotencyKey("session-key")
                        .requestDigest("digest")
                        .agentId("qwen-code")
                        .input(List.of(java.util.Map.of("type", "input_text", "text", "Read a file")))
                        .payloadDigest("payload-digest")
                        .selection(new WorkspaceSelection(created.workspaceId(), "."))
                        .build()));
        assertThat(admitted.sessionId()).isNotBlank();
    }

    // 【補足】作成ルートと内部状態ディレクトリ・既存マウントが重なる設定は起動時に拒否されること、
    // 受領記録の内容が壊れていたらルート解決を拒否することを検証する。私的なディレクトリを利用者に見せないため。
    @Test
    void refusesOverlappingPrivateRootsAndMalformedReceipt() throws Exception {
        Path base = Path.of(properties.getRuntimeBroker().getWorkspaceCreationRoot());
        properties.getRuntimeBroker().setStateDirectory(base.resolve("private").toString());
        assertThatThrownBy(() -> new WorkspaceCreationRoots(jdbc, properties)).isInstanceOf(IllegalStateException.class);
        properties.getRuntimeBroker().setStateDirectory("");
        properties.getRuntimeBroker().setWorkspaceMounts(List.of(
                new ManagedAgentProperties.RuntimeBroker.WorkspaceMount("tenant", "alias", base.toString())));
        assertThatThrownBy(() -> new WorkspaceCreationRoots(jdbc, properties)).isInstanceOf(IllegalStateException.class);
        properties.getRuntimeBroker().setWorkspaceMounts(List.of());
        var created = store(guard).create("tenant", "actor", "Intact", "intact");
        String storage = storage(created.workspaceId());
        jdbc.update("UPDATE ma_request_receipt SET result_json = '{}' WHERE namespace = 'WORKSPACE_CREATE'");
        assertThatThrownBy(() -> guard.createdStorageRoot("tenant", storage)).isInstanceOf(RuntimeException.class);
    }

    // 【補足】ワークスペース ID からストレージ ID を引くヘルパー。
    private String storage(String workspace) {
        return jdbc.queryForObject("SELECT storage_id FROM ma_workspace WHERE workspace_id = ?", String.class, workspace);
    }

    // 【補足】既存ワークスペース内のサブディレクトリ（"./existing-project/"）を選んで新しいワークスペースを作ると、
    // パスが正規化され（existing-project）、ストレージは親と共有・再登録されず、既存ファイルも変更されないことを検証する。
    // 元ワークスペースの権限が消えても再実行は既存結果を返すが、新ワークスペースの権限が消えていれば拒否される。
    @Test
    void selectsExistingProjectAndPersistsItsDefaultWithoutRegisteringStorageAgain() throws Exception {
        var parent = store(guard).create("tenant", "actor", "Projects", "projects");
        Path root = guard.createdStorageRoot("tenant", storage(parent.workspaceId()));
        Path project = Files.createDirectory(root.resolve("existing-project"));
        Files.writeString(project.resolve("README.md"), "existing project");
        var before = jdbc.queryForMap("SELECT * FROM ma_storage_owner");
        jdbc.update("UPDATE ma_storage_owner SET holder_id = 'existing-runtime'");
        var created = store(guard).create("tenant", "actor", "Project", "selected",
                parent.workspaceId(), "./existing-project/");
        assertThat(created.defaultCwdRelative()).isEqualTo("existing-project");
        assertThat(storage(created.workspaceId())).isEqualTo(storage(parent.workspaceId()));
        assertThat(Files.readString(project.resolve("README.md"))).isEqualTo("existing project");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage_owner", Integer.class)).isEqualTo(1);
        assertThat(jdbc.queryForMap("SELECT * FROM ma_storage_owner")).containsEntry("holder_id", "existing-runtime")
                .containsEntry("mount_registration_id", before.get("mount_registration_id"));
        assertThat(new JdbcManagedWorkspaceRegistry(jdbc).findReadable("tenant", "actor", created.workspaceId())
                .defaultCwdRelative()).isEqualTo("existing-project");
        assertThat(store(guard).create("tenant", "actor", "Project", "selected", parent.workspaceId(),
                "existing-project")).isEqualTo(created);
        assertThatThrownBy(() -> store(guard).create("tenant", "actor", "Project", "selected",
                parent.workspaceId(), ".")).isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("idempotency_conflict"));
        jdbc.update("DELETE FROM ma_workspace_access WHERE workspace_id = ?", parent.workspaceId());
        assertThat(store(guard).create("tenant", "actor", "Project", "selected", parent.workspaceId(),
                "existing-project")).isEqualTo(created);
        jdbc.update("DELETE FROM ma_workspace_access WHERE workspace_id = ?", created.workspaceId());
        assertThatThrownBy(() -> store(guard).create("tenant", "actor", "Project", "selected",
                parent.workspaceId(), "existing-project")).isInstanceOf(ManagedAgentException.class);
    }

    // 【補足】ディレクトリ一覧（directories）は実ディレクトリだけを返し、"../"、外部へのシンボリックリンク、.git、
    // 内部用ディレクトリは一覧にも選択にも使えないことを検証する。他テナント・他アクター・OWNER 以外の権限（READER/OPERATOR）も拒否。
    @Test
    void browsesOnlyOwnedRealDirectoriesAndRefusesUnsafeSelections() throws Exception {
        var parent = store(guard).create("tenant", "actor", "Projects", "browse");
        Path root = guard.createdStorageRoot("tenant", storage(parent.workspaceId()));
        Files.createDirectory(root.resolve("project"));
        Files.createDirectory(root.resolve(".git"));
        Files.createDirectory(root.resolve(".qwen-child-workspaces"));
        Files.createSymbolicLink(root.resolve("outside"), temp);
        var page = store(guard).directories("tenant", "actor", parent.workspaceId(), ".");
        assertThat(page.root()).isEqualTo(root.toString());
        assertThat(page.directories()).extracting(WorkspaceCreationStore.Directory::name).containsExactly("project");
        for (String path : List.of("../", "outside", ".git", ".qwen-child-workspaces")) {
            String code = "outside".equals(path) ? "workspace_unavailable" : "invalid_cwd";
            assertThatThrownBy(() -> store(guard).directories("tenant", "actor", parent.workspaceId(), path))
                    .isInstanceOfAny(ManagedAgentException.class, RuntimeBrokerException.class)
                    .hasFieldOrPropertyWithValue("code", code);
            assertThatThrownBy(() -> store(guard).create("tenant", "actor", "Unsafe", "unsafe-" + path,
                    parent.workspaceId(), path)).isInstanceOfAny(ManagedAgentException.class, RuntimeBrokerException.class)
                    .hasFieldOrPropertyWithValue("code", code);
        }
        assertThatThrownBy(() -> store(guard).directories("other", "actor", parent.workspaceId(), "."))
                .isInstanceOf(ManagedAgentException.class);
        assertThatThrownBy(() -> store(guard).directories("tenant", "other", parent.workspaceId(), "."))
                .isInstanceOf(ManagedAgentException.class);
        for (String role : List.of("READER", "OPERATOR")) {
            jdbc.update("UPDATE ma_workspace_access SET role = ?", role);
            assertThatThrownBy(() -> store(guard).directories("tenant", "actor", parent.workspaceId(), "."))
                    .isInstanceOf(ManagedAgentException.class);
            assertThatThrownBy(() -> store(guard).create("tenant", "actor", "Refused", "role-" + role,
                    parent.workspaceId(), "project")).isInstanceOf(ManagedAgentException.class);
        }
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace", Integer.class)).isEqualTo(1);
    }

    // 【補足】一覧は最大 100 件で、ちょうど 100 件なら truncated=false、101 件目があるときだけ truncated=true になることを検証する。
    @Test
    void truncatesOnlyWhenAnotherEligibleDirectoryRemains() throws Exception {
        var parent = store(guard).create("tenant", "actor", "Projects", "directory-limit");
        Path root = guard.createdStorageRoot("tenant", storage(parent.workspaceId()));
        for (int index = 0; index < 100; index++) {
            Files.createDirectory(root.resolve("project-" + index));
            Files.writeString(root.resolve("ignored-" + index), "not a directory");
        }
        var complete = store(guard).directories("tenant", "actor", parent.workspaceId(), ".");
        assertThat(complete.directories()).hasSize(100);
        assertThat(complete.truncated()).isFalse();
        Files.createDirectory(root.resolve("one-more-project"));
        var limited = store(guard).directories("tenant", "actor", parent.workspaceId(), ".");
        assertThat(limited.directories()).hasSize(100);
        assertThat(limited.truncated()).isTrue();
    }

    // 【補足】ディレクトリ以外のエントリが大量（1025 件）にあっても、走査するエントリ数の上限（1024 件）で打ち切り
    // truncated=true を返すことを検証する（巨大ディレクトリで応答が遅くなるのを防ぐ）。
    @Test
    void preservesTheRawEntryScanBudgetWhenEntriesAreFilteredOut() throws Exception {
        var parent = store(guard).create("tenant", "actor", "Projects", "directory-scan-limit");
        Path root = guard.createdStorageRoot("tenant", storage(parent.workspaceId()));
        for (int index = 0; index < 1025; index++) {
            Files.writeString(root.resolve("ignored-" + index), "not a directory");
        }
        var page = store(guard).directories("tenant", "actor", parent.workspaceId(), ".");
        assertThat(page.directories()).isEmpty();
        assertThat(page.truncated()).isTrue();
    }

    // 【補足】ストレージがリモート種別（SSH_LOCAL）なら、一般の検証が通っても、サーバーのローカルファイルシステムを
    // 見るディレクトリ選択・一覧は使えない（canSelectDirectory=false）ことを検証する。
    @Test
    void localDirectorySelectionRefusesRemoteStorageEvenIfGeneralVerificationSucceeds() {
        var parent = store(guard).create("tenant", "actor", "Projects", "remote-parent");
        assertThat(parent.canSelectDirectory()).isTrue();
        jdbc.update("UPDATE ma_storage SET storage_kind = 'SSH_LOCAL' WHERE tenant_id = ? AND storage_id = ?",
                "tenant", storage(parent.workspaceId()));
        assertThat(registry.findReadable("tenant", "actor", parent.workspaceId()).canSelectDirectory()).isFalse();
        assertThat(registry.listReadable("tenant", "actor", null, 10))
                .allSatisfy(item -> assertThat(item.canSelectDirectory()).isFalse());
        var remoteAware = spy(guard);
        org.mockito.Mockito.doNothing().when(remoteAware).verify(org.mockito.ArgumentMatchers.any());
        assertThatThrownBy(() -> remoteAware.verifiedRoot(binding(parent.workspaceId())))
                .isInstanceOfSatisfying(RuntimeBrokerException.class,
                        error -> assertThat(error.getCode()).isEqualTo("workspace_unavailable"));
        assertThatThrownBy(() -> store(guard).directories("tenant", "actor", parent.workspaceId(), "."))
                .isInstanceOf(ManagedAgentException.class);
        assertThatThrownBy(() -> store(guard).create("tenant", "actor", "Remote", "remote-selection",
                parent.workspaceId(), ".")).isInstanceOf(ManagedAgentException.class);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace", Integer.class)).isEqualTo(1);
    }

    // 【補足】選択による作成が受領記録の後で中断（PENDING）し、その間に元ワークスペースの世代が変わった場合、
    // 再実行で新しい世代に付け替えず失敗することを検証する（中断前と違うストレージを指す危険を避ける）。
    @Test
    void pendingSelectionCannotRebindAfterSourceGenerationChanges() throws Exception {
        var parent = store(guard).create("tenant", "actor", "Projects", "pending-parent");
        Path root = guard.createdStorageRoot("tenant", storage(parent.workspaceId()));
        Files.createDirectory(root.resolve("project"));
        var interrupted = spy(guard);
        var count = new java.util.concurrent.atomic.AtomicInteger();
        doAnswer(invocation -> {
            if (count.incrementAndGet() == 2) {
                throw new IllegalStateException("interrupted after receipt");
            }
            return invocation.callRealMethod();
        }).when(interrupted).verifiedRoot(org.mockito.ArgumentMatchers.any());
        assertThatThrownBy(() -> store(interrupted).create("tenant", "actor", "Project", "pending-selection",
                parent.workspaceId(), "project")).isInstanceOf(IllegalStateException.class);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_request_receipt WHERE state = 'PENDING'", Integer.class))
                .isEqualTo(1);
        jdbc.update("UPDATE ma_workspace SET workspace_generation = 2 WHERE workspace_id = ?", parent.workspaceId());
        assertThatThrownBy(() -> store(guard).create("tenant", "actor", "Project", "pending-selection",
                parent.workspaceId(), "project")).isInstanceOf(RuntimeException.class);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace", Integer.class)).isEqualTo(1);
    }

    // 【補足】同じキーでの選択による作成を 2 スレッド同時に行っても、新しいワークスペースは 1 件だけ公開されることを検証する。
    @Test
    void concurrentSelectionPublishesOneWorkspace() throws Exception {
        var parent = store(guard).create("tenant", "actor", "Projects", "concurrent-parent");
        Path root = guard.createdStorageRoot("tenant", storage(parent.workspaceId()));
        Files.createDirectory(root.resolve("project"));
        var barrier = new CyclicBarrier(2);
        try (var pool = Executors.newFixedThreadPool(2)) {
            java.util.concurrent.Callable<JdbcManagedWorkspaceRegistry.WorkspaceSummary> action = () -> {
                barrier.await();
                return store(guard).create("tenant", "actor", "Project", "concurrent-project",
                        parent.workspaceId(), "project");
            };
            var first = pool.submit(action);
            var second = pool.submit(action);
            assertThat(first.get(20, TimeUnit.SECONDS)).isEqualTo(second.get(20, TimeUnit.SECONDS));
        }
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace", Integer.class)).isEqualTo(2);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage_owner", Integer.class)).isEqualTo(1);
    }

    // 【補足】一時ディレクトリに .git と README.md を持つローカルプロジェクトを作り、取り込み機能を有効にするヘルパー。
    private Path localProject(String name) throws Exception {
        properties.getRuntimeBroker().setLocalDirectoryImportEnabled(true);
        Path projects = temp.resolve("projects");
        Files.createDirectories(projects);
        Path project = Files.createDirectory(projects.resolve(name));
        Files.createDirectory(project.resolve(".git"));
        Files.writeString(project.resolve("README.md"), "existing content");
        return project.toRealPath();
    }

    // 【補足】ローカルディレクトリの絶対パスを指定して取り込み（import）するヘルパー。
    private JdbcManagedWorkspaceRegistry.WorkspaceSummary importProject(Path project, String key) {
        return store(guard).create("tenant", "actor", project.getFileName().toString(), key, null, null, project.toString());
    }

    // 【補足】取り込みでは、プロジェクトの親ディレクトリがストレージルートになり、作成者が OWNER 権限を得ること、
    // 既存ファイルを変更せず、マーカーはプロジェクト側ではなく内部状態ディレクトリ（imported-projects）に置くこと、
    // 取り込み機能を無効にしても既存の取り込み済みワークスペースは解決できセッションも作れることを検証する。
    @Test
    void importsAnExistingProjectWithoutRegisteredParentAndResolvesAfterRestart() throws Exception {
        Path project = localProject("first");
        properties.getRuntimeBroker().setWorkspaceCreationRoot("");
        var created = importProject(project, "import");
        assertThat(created.defaultCwdRelative()).isEqualTo("first");
        assertThat(created.canSelectDirectory()).isTrue();
        assertThat(registry.accessOf("tenant", "actor", created.workspaceId()).name()).isEqualTo("OWNER");
        assertThat(registry.findReadable("tenant", "other", created.workspaceId())).isNull();
        assertThat(guard.createdStorageRoot("tenant", storage(created.workspaceId()))).isEqualTo(project.getParent());
        assertThat(Files.readString(project.resolve("README.md"))).isEqualTo("existing content");
        assertThat(Files.exists(project.resolve(".qwen-managed-storage.json"))).isFalse();
        assertThat(Files.exists(project.getParent().resolve(".qwen-managed-storage.json"))).isFalse();
        assertThat(Files.exists(Path.of(properties.getRuntimeBroker().getStateDirectory())
                .resolve("imported-projects").resolve(storage(created.workspaceId())).resolve(".qwen-managed-storage.json"))).isTrue();
        properties.getRuntimeBroker().setLocalDirectoryImportEnabled(false);
        assertThat(new WorkspaceCreationRoots(jdbc, properties).resolve("tenant", storage(created.workspaceId()), false))
                .isEqualTo(project.getParent());
        guard.verify(new ContextBinding("tenant", created.workspaceId(), 1, storage(created.workspaceId()), "first", "config", 1));
        properties.getHarness().setWorkspaceFilesEnabled(true);
        var sessions = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, new ObjectMapper(), Clock.systemUTC(), ignored -> {}, registry, properties, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        var admitted = new TransactionTemplate(new DataSourceTransactionManager(source)).execute(status ->
                sessions.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                        .tenantId("tenant")
                        .actorId("actor")
                        .idempotencyKey("local-session")
                        .requestDigest("digest")
                        .agentId("qwen-code")
                        .input(List.of(java.util.Map.of("type", "input_text", "text", "Read README.md")))
                        .payloadDigest("payload-digest")
                        .selection(new WorkspaceSelection(created.workspaceId(), created.defaultCwdRelative()))
                        .build()));
        assertThat(admitted.sessionId()).isNotBlank();
    }

    // 【補足】同じ親を持つ 2 つ目のプロジェクトを取り込むと、ストレージは共有され、使用中（holder あり）の所有者登録を上書きしないことを検証する。
    @Test
    void importsASecondProjectWithoutRegisteringHeldParentAgain() throws Exception {
        Path first = localProject("first");
        Path second = localProject("second");
        var original = importProject(first, "first");
        var before = jdbc.queryForMap("SELECT * FROM ma_storage_owner");
        jdbc.update("UPDATE ma_storage_owner SET holder_id = 'running-runtime'");
        var next = importProject(second, "second");
        assertThat(next.defaultCwdRelative()).isEqualTo("second");
        assertThat(storage(next.workspaceId())).isEqualTo(storage(original.workspaceId()));
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage", Integer.class)).isEqualTo(1);
        assertThat(jdbc.queryForMap("SELECT * FROM ma_storage_owner")).containsEntry("holder_id", "running-runtime")
                .containsEntry("mount_registration_id", before.get("mount_registration_id"));
    }

    // 【補足】取り込みの再実行はパスを固定し、別パスなら idempotency_conflict、権限削除後の再実行で権限を復活させないことを検証する。
    @Test
    void importedRequestReplayFreezesPathAndNeverRestoresRevokedAccess() throws Exception {
        Path first = localProject("first");
        Path second = localProject("second");
        var created = importProject(first, "same");
        assertThat(importProject(first, "same")).isEqualTo(created);
        assertThatThrownBy(() -> importProject(second, "same")).hasFieldOrPropertyWithValue("code", "idempotency_conflict");
        jdbc.update("DELETE FROM ma_workspace_access");
        assertThatThrownBy(() -> importProject(first, "same")).hasFieldOrPropertyWithValue("code", "workspace_not_found");
        assertThatThrownBy(() -> importProject(first, "new")).isInstanceOf(RuntimeException.class);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace_access", Integer.class)).isZero();
    }

    // 【補足】取り込み機能が無効なら拒否、「選択」と「取り込み」を混ぜた要求も invalid_request で拒否し、どちらも受領記録を作らないことを検証する。
    @Test
    void refusesDisabledImportAndMixedRequestsBeforeCreatingReceipts() throws Exception {
        Path project = localProject("project");
        properties.getRuntimeBroker().setLocalDirectoryImportEnabled(false);
        assertThatThrownBy(() -> importProject(project, "disabled"))
                .hasFieldOrPropertyWithValue("code", "workspace_creation_unavailable");
        properties.getRuntimeBroker().setLocalDirectoryImportEnabled(true);
        assertThatThrownBy(() -> store(guard).create("tenant", "actor", "Mixed", "mixed", "source", ".", project.toString()))
                .hasFieldOrPropertyWithValue("code", "invalid_request");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_request_receipt", Integer.class)).isZero();
    }

    // 【補足】内部状態ディレクトリと重なる場所、相対パス、シンボリックリンク、存在しないパス、.git は
    // invalid_local_directory で拒否し、権限を一切付与しないことを検証する。
    @Test
    void refusesPrivateSymlinkAndMissingDirectoriesWithoutGrantingAccess() throws Exception {
        Path project = localProject("project");
        Path privateState = Files.createDirectory(project.getParent().resolve("private-state"));
        properties.getRuntimeBroker().setStateDirectory(privateState.toString());
        assertThatThrownBy(() -> importProject(project, "overlap")).hasFieldOrPropertyWithValue("code", "invalid_local_directory");
        assertThatThrownBy(() -> store(guard).localDirectories(privateState.toString()))
                .hasFieldOrPropertyWithValue("code", "invalid_local_directory");
        assertThat(store(guard).localDirectories(project.getParent().toString()).directories())
                .extracting(WorkspaceCreationStore.Directory::name).containsExactly("project");
        properties.getRuntimeBroker().setStateDirectory("");
        Path link = Files.createSymbolicLink(project.getParent().resolve("link"), project);
        for (String path : List.of("relative", link.toString(), project.resolve("missing").toString(),
                project.resolve(".git").toString())) {
            assertThatThrownBy(() -> store(guard).create("tenant", "actor", "Invalid", "bad-" + UUID.randomUUID(), null, null, path))
                    .hasFieldOrPropertyWithValue("code", "invalid_local_directory");
        }
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace_access", Integer.class)).isZero();
    }

    // 【補足】取り込みが登録前に中断した後、親ディレクトリが同名の別ディレクトリにすり替えられた場合、
    // 再実行は物理的な同一性の違いを検出して失敗し、すり替え先を登録しないことを検証する。
    @Test
    void pendingImportPinsPhysicalIdentityAndDoesNotRegisterReplacementRoot() throws Exception {
        Path project = localProject("project");
        var interrupted = spy(guard);
        org.mockito.Mockito.doThrow(new IllegalStateException("interrupted before registration"))
                .when(interrupted).registerCreated(anyString(), anyString(), anyString());
        assertThatThrownBy(() -> store(interrupted).create("tenant", "actor", "project", "pending", null, null, project.toString()))
                .isInstanceOf(IllegalStateException.class);
        Files.move(project.getParent(), temp.resolve("old-projects"));
        Files.createDirectories(project);
        assertThatThrownBy(() -> importProject(project, "pending")).isInstanceOf(RuntimeException.class);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage_owner", Integer.class)).isZero();
        assertThat(Files.exists(project.getParent().resolve(".qwen-managed-storage.json"))).isFalse();
    }

    // 【補足】中断した取り込みの再実行時に、同じ親が別の取り込みで既に登録済みなら、そのストレージを再利用して完了できることを検証する。
    @Test
    void pendingImportCanReuseAnotherCompletedImportOfItsPinnedParent() throws Exception {
        Path first = localProject("first");
        Path second = localProject("second");
        var interrupted = spy(guard);
        org.mockito.Mockito.doThrow(new IllegalStateException("interrupted before registration"))
                .when(interrupted).registerCreated(anyString(), anyString(), anyString());
        assertThatThrownBy(() -> store(interrupted).create("tenant", "actor", "first", "pending", null, null, first.toString()))
                .isInstanceOf(IllegalStateException.class);
        var completed = importProject(second, "completed");
        jdbc.update("UPDATE ma_storage_owner SET holder_id = 'running-runtime'");
        var retried = importProject(first, "pending");
        assertThat(storage(retried.workspaceId())).isEqualTo(storage(completed.workspaceId()));
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage_owner", Integer.class)).isEqualTo(1);
        assertThat(retried.defaultCwdRelative()).isEqualTo("first");
    }

    // 【補足】同じキーの取り込みを 2 スレッド同時に行っても、ワークスペースは 1 件だけになることを検証する。
    @Test
    void concurrentImportsOfTheSameRequestPublishOneWorkspace() throws Exception {
        Path project = localProject("project");
        var barrier = new CyclicBarrier(2);
        try (var pool = Executors.newFixedThreadPool(2)) {
            java.util.concurrent.Callable<JdbcManagedWorkspaceRegistry.WorkspaceSummary> action = () -> {
                barrier.await();
                return importProject(project, "concurrent-import");
            };
            var first = pool.submit(action);
            var second = pool.submit(action);
            assertThat(first.get(20, TimeUnit.SECONDS)).isEqualTo(second.get(20, TimeUnit.SECONDS));
        }
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace", Integer.class)).isEqualTo(1);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage_owner", Integer.class)).isEqualTo(1);
    }

    // 【補足】以前に取り込んだプロジェクトのディレクトリが消えていても、無関係な別の取り込みは妨げられないことを検証する。
    @Test
    void unrelatedMissingImportedRootDoesNotBlockAnotherImport() throws Exception {
        Path first = localProject("first");
        importProject(first, "first");
        Files.move(first.getParent(), temp.resolve("archived-projects"));
        Path other = Files.createDirectories(temp.resolve("other-projects/second")).toRealPath();
        assertThat(importProject(other, "second").defaultCwdRelative()).isEqualTo("second");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace", Integer.class)).isEqualTo(2);
    }

    // 【補足】設定変更で内部状態ディレクトリが取り込み済みパスと重なるようになった場合、中断中の再実行も完了済みのルート解決も
    // 拒否されることを検証する（設定変更後も毎回安全性を再確認する）。
    @Test
    void pendingAndCompletedImportsRecheckPrivateStateAfterConfigurationChanges() throws Exception {
        Path project = localProject("project");
        var interrupted = spy(guard);
        org.mockito.Mockito.doThrow(new IllegalStateException("interrupted before registration"))
                .when(interrupted).registerCreated(anyString(), anyString(), anyString());
        assertThatThrownBy(() -> store(interrupted).create("tenant", "actor", "project", "pending-private", null, null,
                project.toString())).isInstanceOf(IllegalStateException.class);
        properties.getRuntimeBroker().setStateDirectory(project.getParent().resolve("private-runtime").toString());
        assertThatThrownBy(() -> importProject(project, "pending-private"))
                .hasFieldOrPropertyWithValue("code", "invalid_local_directory");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage_owner", Integer.class)).isZero();
        properties.getRuntimeBroker().setStateDirectory("");
        var created = importProject(project, "pending-private");
        properties.getRuntimeBroker().setStateDirectory(project.getParent().resolve("private-runtime").toString());
        assertThatThrownBy(() -> new WorkspaceCreationRoots(jdbc, properties).resolve("tenant", storage(created.workspaceId()), false))
                .hasFieldOrPropertyWithValue("code", "workspace_unavailable");
    }

    // 【補足】ワークスペース ID から検証用の ContextBinding（テナント・ワークスペース・世代・ストレージ・作業ディレクトリ）を作るヘルパー。
    private ContextBinding binding(String workspace) {
        return new ContextBinding("tenant", workspace, 1, storage(workspace), ".", "config", 1);
    }
}
