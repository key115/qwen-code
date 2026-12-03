package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.workspace.StorageIdentityReader;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.workspace.SshWorkspaceService;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.host.WorkspaceFileProcess;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.codec.digest.DigestUtils;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.transaction.support.TransactionSynchronizationManager;

import javax.sql.DataSource;

import java.io.ByteArrayInputStream;
import java.io.InputStream;
import java.net.URI;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.awaitility.Awaitility.await;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.mockStatic;

// 【補足】このファイルの役割: WorkspaceFileUploadStore（Web UI などからワークスペースへファイルをアップロードする処理）の単体テスト。
// アップロードの流れ:
//   1. 権限・スコープ（scopeRevision）・パスを検証してから本文を読む。
//   2. 操作（ma_operation の WORKSPACE_UPLOAD、メタデータのみ。本文は DB に保存しない）を RUNNING で記録し、
//      ストレージ所有者（ma_storage_owner）の member_count を 1 増やす＝「共有メンバー」としてストレージを使用中にする。
//   3. DB トランザクションの外でファイルプロセス（WorkspaceFileProcess、CLI の files サブコマンド）に書き込ませる。
//   4. 結果が completed / failed なら操作を確定し member_count を戻す。結果不明（通信失敗）や pending なら
//      メンバーのまま残し、後で reconcile()（バックグラウンド照合）や query() が upload-status で状態を問い合わせる。
// 共有メンバーがいる間は、ストレージの物理的なフェンス（移行・退役のための排他）や保守作業（worktree 準備など）は
// 待たされる。逆にフェンス中・保守中は新しいアップロードを拒否する。この排他の組み合わせを重点的に検証する。
// assertSharedMembers(n) は、member_count と「実行中のランタイム＋RUNNING のアップロード」の数が一致することを確認する不変条件チェック。
// サブクラス WorkspaceFileUploadMySqlIT が source() を上書きして実 MySQL で再実行する。
class WorkspaceFileUploadStoreTest {
    @TempDir
    Path temp;
    JdbcTemplate jdbc;
    ManagedAgentProperties properties;
    JdbcManagedWorkspaceRegistry registry;
    WorkspaceStorageGuard guard;
    SshWorkspaceService ssh;
    WorkspaceFileStore files;
    WorkspaceFileUploadStore uploads;
    DataSourceTransactionManager manager;
    ObjectMapper mapper;
    String workspace;

    // 【補足】テストごとの H2 インメモリ DB（MySQL 互換モード）。MySQL 版の結合テストで上書きされる。
    protected DataSource source() {
        return new DriverManagerDataSource("jdbc:h2:mem:uploads-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE", "sa", "");
    }

    // 【補足】ローカルプロセス実行の設定（node と CLI のパス）を入れ、WorkspaceCreationStore で実際にワークスペースを作成し、
    // ファイル閲覧ストアとアップロードストアを組み立てる。SSH サービスはモック。
    @BeforeEach
    void setUp() throws Exception {
        DataSource source = source();
        ManagedSchema.initialize(source);
        jdbc = new ManagedSchemaJdbcTemplate(source);
        properties = new ManagedAgentProperties();
        properties.getRuntimeBroker().setEnabled(true);
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.getRuntimeBroker().setWorkspaceCreationRoot(Files.createDirectory(temp.resolve("created")).toRealPath().toString());
        properties.getRuntimeBroker().setVerifiedWorkspaceRecoveryEnabled(true);
        properties.getRuntimeBroker().setNodeExecutable("node");
        properties.getRuntimeBroker().setWorkerEntry("/original/cli.js");
        manager = new DataSourceTransactionManager(source);
        registry = new JdbcManagedWorkspaceRegistry(jdbc);
        guard = new WorkspaceStorageGuard(jdbc, manager, properties,
                path -> new StorageIdentityReader.Identity(path.toString(), "test-host", "1", "2", "2026-10-15T00:00:00.123456789Z"));
        mapper = new ObjectMapper();
        workspace = new WorkspaceCreationStore(jdbc, manager, guard, registry, properties, mapper, Clock.systemUTC())
                .create("tenant", "actor", "Uploads", "create").workspaceId();
        ssh = mock(SshWorkspaceService.class);
        files = com.alibaba.qwen.code.managedagent.VerificationFixtures.configure(new WorkspaceFileStore(registry, guard, ssh, properties, jdbc, manager, mapper));
        Files.createDirectory(Path.of(guard.fileRoot(files.scope("tenant", "actor", workspace, ".").binding()).get("root")).resolve("src"));
        uploads = store();
    }

    // 【補足】アップロードストアを新しく作るヘルパー（再起動後の別インスタンスを模擬）。Runnable::run を渡して
    // バックグラウンド処理を同じスレッドで即時実行させ、テストを決定的にしている。
    WorkspaceFileUploadStore store() {
        return com.alibaba.qwen.code.managedagent.VerificationFixtures.configure(new WorkspaceFileUploadStore(files, registry, guard, ssh, properties, jdbc, manager, mapper, Runnable::run));
    }

    // 【補足】ワークスペースルートの現在の scopeRevision を取得するヘルパー。
    String revision() {
        return files.scope("tenant", "actor", workspace, ".").revision();
    }

    // 【補足】ワークスペースルートに byte[] をアップロードするヘルパー。id はクライアントが付けるアップロード ID（冪等キー）。
    WorkspaceFileUploadStore.UploadResult upload(String id, String path, String revision, byte[] bytes) {
        return uploads.upload("tenant", "actor", workspace, ".", path, revision, id,
                new ByteArrayInputStream(bytes), bytes.length);
    }

    // 【補足】セッション経由のアップロードは、受付時のセッションのコンテキスト（cwdRelative=src）を操作に固定して保存し、
    // 後でセッションの作業ディレクトリが変わっても、照合（reconcile）は元のコンテキストで upload-status を問い合わせることを検証する。
    // 1 回目は結果不明の例外、2 回目（照合時）は本文（data）を送らず状態だけ聞く。セッション削除後は結果も見えなくなる。
    @Test
    void sessionUploadFreezesItsOriginalBindingForReconciliationAndRejectsDeletedSessions() {
        var binding = files.scope("tenant", "actor", workspace, ".").binding();
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, gmt_create, gmt_modified, workspace_id, workspace_generation,"
                + " workspace_storage_id, cwd_relative, context_config_ref, context_revision, workspace_config_ref, workspace_policy_ref, owner_actor_key)"
                + " SELECT tenant_id, ?, ?, 0, 0, workspace_id, workspace_generation, storage_id, 'src', ?, 7, config_ref, policy_ref, ?"
                + " FROM ma_workspace WHERE tenant_id = ? AND workspace_id = ?", "session", "agent", binding.getContextConfigRef(),
                "other", "tenant", workspace);
        var locator = new WorkspaceFileStore.Locator("session", null, null);
        String revision = files.scope("tenant", "actor", locator).revision();
        String id = UUID.randomUUID().toString();
        AtomicInteger calls = new AtomicInteger();
        try (var process = mockStatic(WorkspaceFileProcess.class)) {
            process.when(() -> WorkspaceFileProcess.upload(anyString(), anyString(), any())).thenAnswer(call -> {
                Map<String, Object> request = call.getArgument(2);
                assertThat(request.get("cwdRelative")).isEqualTo("src");
                if (calls.getAndIncrement() == 0) {
                    throw new RuntimeBrokerException(503, "ssh_runtime_unavailable", "unknown", true);
                }
                Map<?, ?> file = (Map<?, ?>) request.get("files");
                assertThat(file.get("operation")).isEqualTo("upload-status");
                assertThat(file.containsKey("data")).isFalse();
                return response(request, "completed", null);
            });
            assertThatThrownBy(() -> uploads.upload("tenant", "actor", locator, "file.bin", revision, id, InputStream.nullInputStream(), 0))
                    .isInstanceOf(ManagedAgentException.class);
            assertThat(jdbc.queryForObject("SELECT request_json FROM ma_operation WHERE operation_kind = 'WORKSPACE_UPLOAD'", String.class))
                    .contains("\"session\":\"session\"");
            assertThat(jdbc.queryForObject("SELECT session_id FROM ma_operation WHERE operation_kind = 'WORKSPACE_UPLOAD'", String.class)).isEqualTo("session");
            jdbc.update("UPDATE ma_session SET cwd_relative = 'replacement', context_revision = 8 WHERE session_id = ?", "session");
            jdbc.update("UPDATE ma_operation SET available_at = 0 WHERE operation_kind = 'WORKSPACE_UPLOAD'");
            uploads = store();
            uploads.reconcile();
            assertThat(uploads.query("tenant", "actor", id).state()).isEqualTo("completed");
            assertThat(calls).hasValue(2);
            jdbc.update("UPDATE ma_session SET status = 'DELETED' WHERE tenant_id = ? AND session_id = ?", "tenant", "session");
            assertThatThrownBy(() -> uploads.query("tenant", "actor", id))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("workspace_upload_not_found"));
        }
    }

    // 【補足】ファイルプロセスの応答を偽造するヘルパー。要求の files から operation と data（本文）を除き、state / code を付けて返す。
    // @SuppressWarnings("unchecked") は Map へのキャストの型安全性警告を抑止する指定。
    @SuppressWarnings("unchecked")
    static Map<String, Object> response(Map<String, Object> request, String state, String code) {
        Map<String, Object> file = new LinkedHashMap<>((Map<String, Object>) request.get("files"));
        file.remove("operation");
        file.remove("data");
        file.put("state", state);
        if (code != null) {
            file.put("code", code);
        }
        return Map.of("files", file);
    }

    // 【補足】基本動作を検証する: ファイルプロセスはトランザクション外で呼ばれ、その間は共有メンバー 1 でフェンスできない、
    // DB には本文を保存しない、結果の SHA-256・サイズ・scopeRevision が正しい、同じ ID の再送は保存済み結果を返す（再書き込みしない）、
    // 完了後は共有メンバーが 0 に戻る。ファイル名に中国語を使い、非 ASCII 名も扱えることも確認している。
    @Test
    void persistsOnlyMetadataSharesStorageOutsideTransactionsAndReplaysCompletedResult() {
        String id = UUID.randomUUID().toString();
        String revision = revision();
        byte[] bytes = new byte[] {0, (byte) 0xff, 1, 2};
        try (var process = mockStatic(WorkspaceFileProcess.class)) {
            process.when(() -> WorkspaceFileProcess.upload(anyString(), anyString(), any())).thenAnswer(call -> {
                assertThat(TransactionSynchronizationManager.isActualTransactionActive()).isFalse();
                assertSharedMembers(1);
                assertThat(jdbc.queryForObject("SELECT request_json FROM ma_operation WHERE operation_kind = 'WORKSPACE_UPLOAD'", String.class))
                        .doesNotContain("data\":");
                assertThatThrownBy(() -> guard.fence("tenant", storage(), 1, UUID.randomUUID().toString()))
                        .isInstanceOf(RuntimeException.class);
                return response(call.getArgument(2), "completed", null);
            });
            var result = upload(id, "二进制.bin", revision, bytes);
            assertThat(result.sha256()).isEqualTo(DigestUtils.sha256Hex(bytes));
            assertThat(result.sizeBytes()).isEqualTo(4);
            assertThat(result.scopeRevision()).isEqualTo(revision);
            assertThat(upload(id, "二进制.bin", revision, bytes)).isEqualTo(result);
            assertThat(uploads.query("tenant", "actor", id).state()).isEqualTo("completed");
            process.verify(() -> WorkspaceFileProcess.upload(anyString(), anyString(), any()));
            assertSharedMembers(0);
        }
    }

    // 【補足】結果不明（503）の場合は workspace_upload_pending を返し共有メンバーを維持すること、
    // その後フェンス・世代変更・CLI パスの変更があっても、再起動後の query() は元の CLI（/original/cli.js）と元の対象に
    // upload-status で問い合わせて完了を確認し、メンバーを解放することを検証する。
    @Test
    void unknownOutcomeKeepsMembershipAndRestartQueriesOnlyTheOriginalTargetThroughFencing() {
        String id = UUID.randomUUID().toString();
        String revision = revision();
        AtomicInteger calls = new AtomicInteger();
        try (var process = mockStatic(WorkspaceFileProcess.class)) {
            process.when(() -> WorkspaceFileProcess.upload(anyString(), anyString(), any())).thenAnswer(call -> {
                Map<String, Object> request = call.getArgument(2);
                Map<?, ?> message = (Map<?, ?>) request.get("files");
                if (calls.getAndIncrement() == 0) {
                    assertThat(message.get("operation")).isEqualTo("upload");
                    throw new RuntimeBrokerException(503, "ssh_runtime_unavailable", "unknown", true);
                }
                assertThat(call.<String>getArgument(1)).isEqualTo("/original/cli.js");
                assertThat(message.get("operation")).isEqualTo("upload-status");
                assertThat(message.containsKey("data")).isFalse();
                return response(request, "completed", null);
            });
            assertThatThrownBy(() -> upload(id, "file.bin", revision, new byte[] {1}))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                        assertThat(error.getStatus()).isEqualTo(503);
                        assertThat(error.getCode()).isEqualTo("workspace_upload_pending");
                    });
            assertSharedMembers(1);
            jdbc.update("UPDATE ma_storage SET fence_operation_id = 'retirement'");
            jdbc.update("UPDATE ma_workspace SET workspace_generation = workspace_generation + 1");
            properties.getRuntimeBroker().setWorkerEntry("/replacement/cli.js");
            uploads = store();
            var result = uploads.query("tenant", "actor", id);
            assertThat(result.state()).isEqualTo("completed");
            assertThat(result.scopeRevision()).isEqualTo(revision);
            assertSharedMembers(0);
        }
    }

    // 【補足】再起動後に SSH 専用構成（ローカル実行が無効）になった場合、元はローカルで行ったアップロードの照合は
    // 延期され（pending のまま、ファイルプロセスも呼ばない）、メンバーも失わないことを検証する。
    // ローカル構成に戻すと照合が進んで完了し、メンバーが解放される。
    @Test
    void sshOnlyRestartDefersOriginalLocalUploadsWithoutLosingTheirMembership() {
        String id = UUID.randomUUID().toString();
        String revision = revision();
        String creationRoot = properties.getRuntimeBroker().getWorkspaceCreationRoot();
        AtomicInteger calls = new AtomicInteger();
        try (var process = mockStatic(WorkspaceFileProcess.class)) {
            process.when(() -> WorkspaceFileProcess.upload(anyString(), anyString(), any())).thenAnswer(call -> {
                if (calls.getAndIncrement() == 0) {
                    throw new RuntimeBrokerException(503, "ssh_runtime_unavailable", "unknown", true);
                }
                assertThat(call.<String>getArgument(1)).isEqualTo("/original/cli.js");
                return response(call.getArgument(2), "completed", null);
            });
            assertThatThrownBy(() -> upload(id, "file.bin", revision, new byte[] {1}))
                    .isInstanceOf(ManagedAgentException.class);
            var broker = properties.getRuntimeBroker();
            broker.setProvisioner("ssh-process");
            broker.setWorkspaceCreationRoot("");
            broker.setVerifiedWorkspaceRecoveryEnabled(false);
            broker.setTrustedLocalRebootRecovery(false);
            broker.setWorkerEntry("");
            broker.setNodeExecutable("");
            broker.getSsh().setNodes(List.of(new com.alibaba.qwen.code.managedagent.config.SshRuntimeSettings.Node(
                    "remote", "Remote", "ssh-host", "/node", "/cli.js", "/state", List.of("/work"), 41270,
                    "0.25.1", List.of(new com.alibaba.qwen.code.managedagent.config.SshRuntimeSettings.Access("tenant", "actor")))));
            uploads = store();
            assertThat(uploads.query("tenant", "actor", id).state()).isEqualTo("pending");
            jdbc.update("UPDATE ma_operation SET available_at = 0 WHERE operation_kind = 'WORKSPACE_UPLOAD'");
            uploads.reconcile();
            assertThat(calls).hasValue(1);
            assertSharedMembers(1);
            assertThat(jdbc.queryForObject("SELECT state FROM ma_operation WHERE operation_kind = 'WORKSPACE_UPLOAD'", String.class)).isEqualTo("RUNNING");
            broker.setProvisioner("local-process");
            broker.getSsh().setNodes(List.of());
            broker.setWorkspaceCreationRoot(creationRoot);
            broker.setVerifiedWorkspaceRecoveryEnabled(true);
            broker.setWorkerEntry("/original/cli.js");
            broker.setNodeExecutable("node");
            assertThat(uploads.query("tenant", "actor", id).state()).isEqualTo("completed");
            assertThat(calls).hasValue(2);
            assertSharedMembers(0);
        }
    }

    // 【補足】pending のアップロードに同じ ID で違う内容を送ると workspace_upload_conflict、同じ内容なら状態確認になること、
    // 別 ID のアップロードはそれぞれメンバーになり（2）、再起動後に個別に完了・解放されることを検証する。
    @Test
    void pendingUploadsRejectChangedRequestsAndReleaseMembershipIndependentlyAfterRestart() {
        String id = UUID.randomUUID().toString();
        String otherId = UUID.randomUUID().toString();
        String revision = revision();
        AtomicInteger calls = new AtomicInteger();
        try (var process = mockStatic(WorkspaceFileProcess.class)) {
            process.when(() -> WorkspaceFileProcess.upload(anyString(), anyString(), any())).thenAnswer(call -> {
                Map<String, Object> request = call.getArgument(2);
                assertThat(((Map<?, ?>) request.get("files")).get("operation"))
                        .isEqualTo(calls.getAndIncrement() == 1 ? "upload-status" : "upload");
                return response(request, "pending", null);
            });
            assertThatThrownBy(() -> upload(id, "same.bin", revision, new byte[] {1})).isInstanceOf(ManagedAgentException.class);
            assertThatThrownBy(() -> upload(id, "same.bin", revision, new byte[] {2}))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("workspace_upload_conflict"));
            assertThatThrownBy(() -> upload(id, "same.bin", revision, new byte[] {1})).isInstanceOf(ManagedAgentException.class);
            assertThatThrownBy(() -> upload(otherId, "other.bin", revision, new byte[] {1}))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("workspace_upload_pending"));
            assertThat(calls).hasValue(3);
            assertSharedMembers(2);
            process.when(() -> WorkspaceFileProcess.upload(anyString(), anyString(), any()))
                    .thenAnswer(call -> response(call.getArgument(2), "completed", null));
            uploads = store();
            assertThat(uploads.query("tenant", "actor", id).state()).isEqualTo("completed");
            assertSharedMembers(1);
            assertThat(upload(id, "same.bin", revision, new byte[] {1}).uploadId()).isEqualTo(id);
            assertSharedMembers(1);
            assertThat(uploads.query("tenant", "actor", otherId).state()).isEqualTo("completed");
            assertSharedMembers(0);
        }
    }

    // 【補足】古い CLI（files 非対応）や、確定的な失敗（ファイルが既に存在）の場合は、その場でエラーを返しメンバーを解放することを検証する。
    @Test
    void oldCliAndDefiniteFailureReleaseOnlyTheirOwnMembership() {
        String revision = revision();
        try (var process = mockStatic(WorkspaceFileProcess.class)) {
            process.when(() -> WorkspaceFileProcess.upload(anyString(), anyString(), any())).thenThrow(
                    new RuntimeBrokerException(409, "workspace_files_unsupported", "updated CLI required", false));
            assertThatThrownBy(() -> upload(UUID.randomUUID().toString(), "old.bin", revision, new byte[0]))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("workspace_files_unsupported"));
            assertSharedMembers(0);
            process.when(() -> WorkspaceFileProcess.upload(anyString(), anyString(), any()))
                    .thenAnswer(call -> response(call.getArgument(2), "failed", "ssh_runtime_file_exists"));
            assertThatThrownBy(() -> upload(UUID.randomUUID().toString(), "exists.bin", revision, new byte[0]))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("ssh_runtime_file_exists"));
            assertSharedMembers(0);
        }
    }

    // 【補足】権限の無いアクター・READER 権限・古い scopeRevision・機能無効のいずれでも、本文の InputStream を
    // 1 バイトも読む前に拒否することを検証する（read() が呼ばれたら AssertionError）。不正な要求で大きな本文を受信させないため。
    @Test
    void actorGrantAndScopeChecksPrecedeReadingTheBody() {
        InputStream input = new InputStream() {
            @Override
            public int read() {
                throw new AssertionError("unauthorized body must not be read");
            }
        };
        String revision = revision();
        for (String actor : List.of("stranger", "actor")) {
            jdbc.update("UPDATE ma_workspace_access SET role = 'READER'");
            assertThatThrownBy(() -> uploads.upload("tenant", actor, workspace, ".", "file.bin", revision,
                    UUID.randomUUID().toString(), input, 0)).isInstanceOf(ManagedAgentException.class);
        }
        jdbc.update("UPDATE ma_workspace_access SET role = 'OPERATOR'");
        assertThatThrownBy(() -> uploads.upload("tenant", "actor", workspace, ".", "file.bin", "0".repeat(64),
                UUID.randomUUID().toString(), input, 0)).isInstanceOf(ManagedAgentException.class);
        properties.getHarness().setWorkspaceFilesEnabled(false);
        assertThatThrownBy(() -> uploads.upload("tenant", "actor", workspace, ".", "file.bin", revision,
                UUID.randomUUID().toString(), input, 0)).isInstanceOf(ManagedAgentException.class);
    }

    // 【補足】サイズ上限超過（413）、"../" によるディレクトリ外への脱出、予約ディレクトリ（.git など）、CSI ストレージを、
    // ファイルプロセスを起動する前に拒否することを検証する。
    @Test
    void rejectsOversizeTraversalAndUnsupportedStorageWithoutSubprocesses() {
        String revision = revision();
        try (var process = mockStatic(WorkspaceFileProcess.class)) {
            assertThatThrownBy(() -> uploads.upload("tenant", "actor", workspace, ".", "large.bin", revision,
                    UUID.randomUUID().toString(), InputStream.nullInputStream(), WorkspaceFileProcess.MAX_UPLOAD_BYTES + 1L))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getStatus()).isEqualTo(413));
            assertThatThrownBy(() -> upload(UUID.randomUUID().toString(), "../escape", revision, new byte[0]))
                    .isInstanceOf(ManagedAgentException.class);
            for (String reserved : List.of(".git", ".qwen-managed-cache", ".qwen-child-workspaces")) {
                assertThatThrownBy(() -> uploads.upload("tenant", "actor", workspace, reserved, "file.bin", revision,
                        UUID.randomUUID().toString(), InputStream.nullInputStream(), 0)).isInstanceOf(ManagedAgentException.class);
            }
            jdbc.update("UPDATE ma_storage SET storage_kind = 'CSI'");
            String csiRevision = revision();
            assertThatThrownBy(() -> upload(UUID.randomUUID().toString(), "csi.bin", csiRevision, new byte[0]))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("workspace_files_unsupported"));
            process.verifyNoInteractions();
        }
    }

    // 【補足】ファイルプロセスの応答が不正（ダイジェストが合わない）なら成功とみなさずメンバーを維持し、
    // バックグラウンド照合で状態を問い合わせて failed で確定し、解放することを検証する。他テナント・他アクター・権限削除後は結果を参照できない。
    @Test
    void malformedResponseRetainsMembershipAndBackgroundReconciliationSettlesWithoutMutation() {
        String id = UUID.randomUUID().toString();
        String revision = revision();
        try (var process = mockStatic(WorkspaceFileProcess.class)) {
            process.when(() -> WorkspaceFileProcess.upload(anyString(), anyString(), any())).thenAnswer(call -> {
                Map<String, Object> request = call.getArgument(2);
                Map<?, ?> file = (Map<?, ?>) request.get("files");
                if ("upload".equals(file.get("operation"))) {
                    return Map.of("files", Map.of("state", "completed", "sha256", "wrong"));
                }
                return response(request, "failed", "ssh_runtime_file_unavailable");
            });
            assertThatThrownBy(() -> upload(id, "file.bin", revision, new byte[0])).isInstanceOf(ManagedAgentException.class);
            jdbc.update("UPDATE ma_operation SET available_at = 0 WHERE operation_kind = 'WORKSPACE_UPLOAD'");
            uploads.reconcile();
            assertThat(uploads.query("tenant", "actor", id).state()).isEqualTo("failed");
            assertSharedMembers(0);
            assertThatThrownBy(() -> uploads.query("other-tenant", "actor", id)).isInstanceOf(ManagedAgentException.class);
            assertThatThrownBy(() -> uploads.query("tenant", "stranger", id)).isInstanceOf(ManagedAgentException.class);
            jdbc.update("DELETE FROM ma_workspace_access");
            assertThatThrownBy(() -> uploads.query("tenant", "actor", id)).isInstanceOf(ManagedAgentException.class);
        }
    }

    // 【補足】実際の Node.js スクリプト（テキストブロック """ で書いた偽 CLI）を子プロセスとして起動し、
    // 2 つのアップロードが同時に実行中（共有メンバー 2）の間はストレージをフェンスできないことを検証する。
    // 偽 CLI は entered-* ファイルを作ってから release-upload ファイルが現れるまで待つので、テスト側から実行タイミングを制御できる。
    @Test
    void overlappingUploadProcessesShareStorageButExcludePhysicalFencing() throws Exception {
        Path entry = temp.resolve("gated-upload.mjs");
        Files.writeString(entry, """
                import fs from 'node:fs/promises';
                if(process.argv.includes('--help')) console.log(JSON.stringify({protocolVersion:1,capabilities:{workspaceFileUpload:1}}));
                else {
                  let input=''; for await (const bytes of process.stdin) input+=bytes;
                  const request=JSON.parse(input);
                  await fs.writeFile(new URL('./entered-'+request.files.path, import.meta.url), 'entered');
                  const stop=Date.now()+10000;
                  while(true) {
                    try { await fs.access(new URL('./release-upload', import.meta.url)); break; }
                    catch { if(Date.now()>stop) process.exit(9); await new Promise(resolve=>setTimeout(resolve,10)); }
                  }
                  const {operation,data,...file}=request.files;
                  console.log(JSON.stringify({protocolVersion:1,ok:true,result:{files:{...file,state:'completed'}}}));
                }
                """);
        properties.getRuntimeBroker().setWorkerEntry(entry.toString());
        String revision = revision();
        try (var executor = Executors.newVirtualThreadPerTaskExecutor()) {
            var original = executor.submit(() -> upload(UUID.randomUUID().toString(), "first.bin", revision, new byte[0]));
            var other = executor.submit(() -> upload(UUID.randomUUID().toString(), "second.bin", revision, new byte[0]));
            try {
                await().atMost(Duration.ofSeconds(5)).untilAsserted(() -> {
                    assertThat(temp.resolve("entered-first.bin")).exists();
                    assertThat(temp.resolve("entered-second.bin")).exists();
                });
                assertSharedMembers(2);
                assertThatThrownBy(() -> guard.fence("tenant", storage(), 1, UUID.randomUUID().toString()))
                        .isInstanceOf(RuntimeException.class);
            } finally {
                Files.writeString(temp.resolve("release-upload"), "release");
            }
            assertThat(original.get(10, TimeUnit.SECONDS).sizeBytes()).isZero();
            assertThat(other.get(10, TimeUnit.SECONDS).sizeBytes()).isZero();
        }
        assertSharedMembers(0);
    }

    // 【補足】エージェントのランタイム（実行環境）とアップロードは、どちらが先にストレージを使い始めても共存でき（メンバー 2）、
    // それぞれ独立に解放できることを検証する（true: ランタイムが先 / false: アップロードが先）。
    // beginRewind/endRewind はランタイムの巻き戻し処理中の印で、その間もアップロードと共存する。
    @ParameterizedTest
    @ValueSource(booleans = {true, false})
    void runtimeAndUploadShareInEitherAdmissionOrderAndReleaseIndependently(boolean runtimeFirst) {
        var binding = files.scope("tenant", "actor", workspace, ".").binding();
        var authority = new JdbcWorkspaceExecutionStore(jdbc, manager, guard);
        var runtime = runtime();
        String revision = revision();
        String id = UUID.randomUUID().toString();
        if (runtimeFirst) {
            authority.claim(binding, runtime);
            authority.beginRewind(binding, runtime);
        }
        try (var process = mockStatic(WorkspaceFileProcess.class)) {
            process.when(() -> WorkspaceFileProcess.upload(anyString(), anyString(), any())).thenAnswer(call -> {
                Map<String, Object> request = call.getArgument(2);
                return response(request, "upload".equals(((Map<?, ?>) request.get("files")).get("operation"))
                        ? "pending" : "completed", null);
            });
            assertThatThrownBy(() -> upload(id, "shared.bin", revision, new byte[0]))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("workspace_upload_pending"));
            assertSharedMembers(runtimeFirst ? 2 : 1);
            if (!runtimeFirst) {
                authority.claim(binding, runtime);
                authority.beginRewind(binding, runtime);
            }
            assertThat(authority.isHeld(binding, runtime)).isTrue();
            assertThat(authority.hasPendingRewind(runtime)).isTrue();
            assertSharedMembers(2);
            if (runtimeFirst) {
                assertThat(uploads.query("tenant", "actor", id).state()).isEqualTo("completed");
                assertThat(uploads.query("tenant", "actor", id).state()).isEqualTo("completed");
                assertSharedMembers(1);
                assertThat(authority.hasPendingRewind(runtime)).isTrue();
                authority.endRewind(binding, runtime);
                authority.release(binding, runtime);
            } else {
                authority.release(binding, runtime);
                assertThat(authority.hasPendingRewind(runtime)).isFalse();
                authority.release(binding, runtime);
                assertSharedMembers(1);
                assertThatThrownBy(() -> guard.fence("tenant", storage(), 1, UUID.randomUUID().toString()))
                        .isInstanceOf(RuntimeBrokerException.class);
                assertThat(uploads.query("tenant", "actor", id).state()).isEqualTo("completed");
            }
            assertSharedMembers(0);
        }
    }

    // 【補足】pending のアップロードがある間は、保守（子ワークスペースの maintenance）もフェンスも workspace_busy で開始できず、
    // アップロード完了後に開始できること、保守中・フェンス中は新しいアップロードを拒否することを検証する。
    @Test
    void maintenanceAndFencingWaitForPendingUploadsAndRejectNewUploads() {
        var binding = files.scope("tenant", "actor", workspace, ".").binding();
        var authority = new JdbcWorkspaceExecutionStore(jdbc, manager, guard);
        var children = new JdbcChildWorkspaceStore(jdbc, manager);
        var child = children.admit("tenant", "parent", UUID.randomUUID().toString(), binding, System.currentTimeMillis());
        var maintenance = children.claim(child, "maintenance", System.currentTimeMillis(), 60_000);
        String id = UUID.randomUUID().toString();
        String revision = revision();
        try (var process = mockStatic(WorkspaceFileProcess.class)) {
            process.when(() -> WorkspaceFileProcess.upload(anyString(), anyString(), any()))
                    .thenAnswer(call -> response(call.getArgument(2), "pending", null));
            assertThatThrownBy(() -> upload(id, "pending.bin", revision, new byte[0]))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("workspace_upload_pending"));
            assertSharedMembers(1);
            assertThatThrownBy(() -> authority.holdForMaintenance(binding, maintenance.childWorkspaceId(), 1))
                    .isInstanceOfSatisfying(RuntimeBrokerException.class, error -> assertThat(error.getCode()).isEqualTo("workspace_busy"));
            assertThatThrownBy(() -> guard.fence("tenant", storage(), 1, UUID.randomUUID().toString()))
                    .isInstanceOf(RuntimeBrokerException.class);
            process.when(() -> WorkspaceFileProcess.upload(anyString(), anyString(), any()))
                    .thenAnswer(call -> response(call.getArgument(2), "completed", null));
            assertThat(uploads.query("tenant", "actor", id).state()).isEqualTo("completed");
            assertSharedMembers(0);
            String step = authority.holdForMaintenance(binding, maintenance.childWorkspaceId(), 1);
            assertThatThrownBy(() -> upload(UUID.randomUUID().toString(), "maintenance.bin", revision, new byte[0]))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("workspace_busy"));
            authority.releaseMaintenance(binding, maintenance.childWorkspaceId(), 1, step);
            guard.fence("tenant", storage(), 1, UUID.randomUUID().toString());
            assertThatThrownBy(() -> upload(UUID.randomUUID().toString(), "fenced.bin", revision, new byte[0]))
                    .isInstanceOf(ManagedAgentException.class);
            assertSharedMembers(0);
        }
    }

    // 【補足】セッション worktree の準備（PREPARING の保守）は、ランタイムや pending のアップロードと順序に関係なく共存できるが、
    // worktree の削除（REMOVING の保守）はメンバーが残っている間は開始できず、削除中は新しいランタイムもアップロードも拒否されることを検証する。
    @ParameterizedTest
    @ValueSource(booleans = {true, false})
    void worktreePreparationSharesRuntimeAndPendingUploadsInEitherOrder(boolean prepareFirst) {
        var binding = files.scope("tenant", "actor", workspace, ".").binding();
        var authority = new JdbcWorkspaceExecutionStore(jdbc, manager, guard);
        var runtime = runtime();
        String maintenance = worktreeOperation(binding, true);
        String step = prepareFirst ? authority.holdForMaintenance(binding, maintenance, 1) : null;
        String revision = revision();
        String upload = UUID.randomUUID().toString();
        authority.claim(binding, runtime);
        try (var process = mockStatic(WorkspaceFileProcess.class)) {
            process.when(() -> WorkspaceFileProcess.upload(anyString(), anyString(), any()))
                    .thenAnswer(call -> response(call.getArgument(2), "pending", null));
            assertThatThrownBy(() -> upload(upload, "pending.bin", revision, new byte[0]))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("workspace_upload_pending"));
            if (!prepareFirst) {
                step = authority.holdForMaintenance(binding, maintenance, 1);
            }
            assertThat(jdbc.queryForObject("SELECT member_count FROM ma_storage_owner", Long.class)).isEqualTo(2);
            jdbc.update("UPDATE ma_session_worktree SET state = 'BLOCKED'");
            jdbc.update("UPDATE ma_operation SET state = 'BLOCKED', claim_until = 0 WHERE operation_kind = 'SESSION_WORKTREE'");
            authority.claim(binding, runtime);
            authority.assertHeld(binding, runtime);
            authority.beginRewind(binding, runtime);
            authority.endRewind(binding, runtime);
            process.when(() -> WorkspaceFileProcess.upload(anyString(), anyString(), any()))
                    .thenAnswer(call -> response(call.getArgument(2), "completed", null));
            assertThat(upload(UUID.randomUUID().toString(), "new.bin", revision, new byte[0]).sizeBytes()).isZero();
            assertThat(uploads.query("tenant", "actor", upload).state()).isEqualTo("completed");
            assertThat(uploads.query("tenant", "actor", upload).state()).isEqualTo("completed");
            assertThat(jdbc.queryForObject("SELECT member_count FROM ma_storage_owner", Long.class)).isEqualTo(1);
            String cleanup = worktreeOperation(binding, false);
            assertThatThrownBy(() -> authority.holdForMaintenance(binding, cleanup, 1)).isInstanceOf(RuntimeBrokerException.class);
            authority.releaseMaintenance(binding, maintenance, 2, step);
            assertThat(jdbc.queryForObject("SELECT maintenance_id FROM ma_storage_owner", String.class)).isEqualTo(maintenance);
            authority.release(binding, runtime);
            assertThat(jdbc.queryForObject("SELECT member_count FROM ma_storage_owner", Long.class)).isZero();
            assertThatThrownBy(() -> authority.holdForMaintenance(binding, cleanup, 1)).isInstanceOf(RuntimeBrokerException.class);
            authority.releaseMaintenance(binding, maintenance, 1, step);
            assertSharedMembers(0);
            String cleanupStep = authority.holdForMaintenance(binding, cleanup, 1);
            assertThatThrownBy(() -> authority.claim(binding, runtime)).isInstanceOf(RuntimeBrokerException.class);
            assertThatThrownBy(() -> upload(UUID.randomUUID().toString(), "blocked.bin", revision, new byte[0]))
                    .isInstanceOf(ManagedAgentException.class);
            authority.releaseMaintenance(binding, cleanup, 1, cleanupStep);
            assertSharedMembers(0);
        }
    }

    // 【補足】worktree 準備中に、別のストレージを指すランタイムがメンバーとして参加しようとしたら workspace_unavailable で拒否することを検証する。
    @Test
    void mismatchedRuntimeMemberRemainsUnavailableDuringPreparation() {
        var binding = files.scope("tenant", "actor", workspace, ".").binding();
        var authority = new JdbcWorkspaceExecutionStore(jdbc, manager, guard);
        var runtime = runtime();
        authority.holdForMaintenance(binding, worktreeOperation(binding, true), 1);
        authority.claim(binding, runtime);
        jdbc.update("UPDATE ma_runtime_session SET execution_storage_id = 'different-storage'");
        jdbc.update("UPDATE ma_operation SET claim_generation = 2 WHERE operation_kind = 'SESSION_WORKTREE'");
        assertThatThrownBy(() -> authority.claim(binding, runtime))
                .isInstanceOfSatisfying(RuntimeBrokerException.class, error -> assertThat(error.getCode()).isEqualTo("workspace_unavailable"));
    }

    // 【補足】worktree 準備の操作の claim 世代が保守の記録と一致しない場合、メンバーを一切受け入れないことを検証する。
    @Test
    void mismatchedPreparationGenerationNeverAdmitsAMember() {
        var binding = files.scope("tenant", "actor", workspace, ".").binding();
        var authority = new JdbcWorkspaceExecutionStore(jdbc, manager, guard);
        var runtime = runtime();
        String maintenance = worktreeOperation(binding, true);
        String step = authority.holdForMaintenance(binding, maintenance, 1);
        jdbc.update("UPDATE ma_operation SET claim_generation = 2 WHERE operation_kind = 'SESSION_WORKTREE'");
        assertThatThrownBy(() -> authority.claim(binding, runtime)).isInstanceOf(RuntimeBrokerException.class);
        assertThat(jdbc.queryForObject("SELECT member_count FROM ma_storage_owner", Long.class)).isZero();
        jdbc.update("UPDATE ma_operation SET claim_generation = 1 WHERE operation_kind = 'SESSION_WORKTREE'");
        authority.releaseMaintenance(binding, maintenance, 1, step);
    }

    // 【補足】セッション worktree の行と SESSION_WORKTREE 操作（claim 済み）を作るヘルパー。preparing=true なら PREPARING（準備）、false なら REMOVING（削除）。
    private String worktreeOperation(com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding binding, boolean preparing) {
        String worktree = UUID.randomUUID().toString().replace("-", "");
        String operation = preparing ? worktree : UUID.randomUUID().toString().replace("-", "");
        String state = preparing ? "PREPARING" : "REMOVING";
        new org.springframework.transaction.support.TransactionTemplate(manager).executeWithoutResult(status -> {
            jdbc.update("INSERT INTO ma_session_worktree (tenant_id, session_id, workspace_id, storage_id, physical_id,"
                            + " worktree_id, owner_actor_key, state, revision, plan_json, operation_id, gmt_create, gmt_modified)"
                            + " VALUES ('tenant', ?, ?, ?, ?, ?, 'actor', ?, 1, '{}', ?, 1, 1)",
                    worktree, workspace, binding.getStorageId(), JdbcWorkspaceExecutionStore.storageKey(jdbc, binding), worktree, state, operation);
            new WorkspaceOperations(jdbc, "tenant").create(WorkspaceOperations.Kind.SESSION_WORKTREE, operation,
                    WorkspaceOperations.values("session_id", worktree, "storage_id", binding.getStorageId(), "state", state));
            jdbc.update("UPDATE ma_operation SET claim_owner = 'maintenance', claim_generation = 1, claim_until = "
                            + com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime.SQL_NOW + " + 60000 WHERE operation_ref = ?",
                    WorkspaceOperations.key(WorkspaceOperations.Kind.SESSION_WORKTREE, "tenant", operation));
        });
        return operation;
    }

    // 【補足】アップロード中にストレージ所有者（holder）が別のものに変わった場合、完了応答を受けても
    // 他人の所有を解放せず、操作は RUNNING のまま pending を返すことを検証する。
    @Test
    void terminalEvidenceCannotReleaseADifferentStorageHolder() {
        String id = UUID.randomUUID().toString();
        String revision = revision();
        try (var process = mockStatic(WorkspaceFileProcess.class)) {
            process.when(() -> WorkspaceFileProcess.upload(anyString(), anyString(), any())).thenAnswer(call -> {
                jdbc.update("UPDATE ma_storage_owner SET holder_id = ?", "f".repeat(64));
                return response(call.getArgument(2), "completed", null);
            });
            assertThatThrownBy(() -> upload(id, "file.bin", revision, new byte[0]))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("workspace_upload_pending"));
            assertThat(jdbc.queryForObject("SELECT holder_id FROM ma_storage_owner", String.class)).isEqualTo("f".repeat(64));
            assertThat(jdbc.queryForObject("SELECT member_count FROM ma_storage_owner", Long.class)).isEqualTo(1);
            assertThat(jdbc.queryForObject("SELECT state FROM ma_operation WHERE operation_kind = 'WORKSPACE_UPLOAD'", String.class)).isEqualTo("RUNNING");
        }
    }

    // 【補足】作業ディレクトリの別表記（"./" と "."）は正規化してから保存・比較するので、同じ ID の再送が conflict にならず同じ結果を返すことを検証する。
    @Test
    void normalizesWorkingDirectoryAliasesBeforeFreezingAndComparingRequests() {
        String id = UUID.randomUUID().toString();
        String revision = revision();
        try (var process = mockStatic(WorkspaceFileProcess.class)) {
            process.when(() -> WorkspaceFileProcess.upload(anyString(), anyString(), any())).thenAnswer(call -> {
                Map<String, Object> request = call.getArgument(2);
                assertThat(request.get("cwdRelative")).isEqualTo(".");
                return response(request, "completed", null);
            });
            var first = uploads.upload("tenant", "actor", workspace, "./", "file.bin", revision, id,
                    InputStream.nullInputStream(), 0);
            assertThat(upload(id, "file.bin", revision, new byte[0])).isEqualTo(first);
            process.verify(() -> WorkspaceFileProcess.upload(anyString(), anyString(), any()));
        }
    }

    // 【補足】別接続がテナントの配置ロック（placement guard）を保持していても、アップロードの受付と確定はそのロックを待たずに完了することを検証する
    // （ランタイム配置の処理とアップロードが互いを止めない）。
    @Test
    void admissionAndSettlementDoNotWaitForTheTenantPlacementGuard() throws Exception {
        String revision = revision();
        try (var holder = jdbc.getDataSource().getConnection(); var process = mockStatic(WorkspaceFileProcess.class)) {
            holder.setAutoCommit(false);
            JdbcRuntimeBindingRepository.lockPlacementDomain(holder, "tenant");
            try {
                process.when(() -> WorkspaceFileProcess.upload(anyString(), anyString(), any()))
                        .thenAnswer(call -> response(call.getArgument(2), "completed", null));
                assertThat(upload(UUID.randomUUID().toString(), "guarded.bin", revision, new byte[0]).sizeBytes()).isZero();
                assertSharedMembers(0);
            } finally {
                holder.rollback();
            }
        }
    }

    // 【補足】同じアップロード ID の要求を 4 スレッド同時に送っても、実際の書き込み（偽 CLI が uploaded ファイルに "x" を追記）は
    // 1 回だけ、操作も 1 件、メンバーも最後に 0 に戻ることを検証する。他のスレッドは完了結果か pending を受け取る。
    // Executors.newVirtualThreadPerTaskExecutor() は Java 21 の仮想スレッドを 1 タスクごとに作る Executor。
    @Test
    void concurrentReceiptsForOneUploadIdAdmitOnceAndReleaseOnce() throws Exception {
        Path entry = temp.resolve("counting-upload.mjs");
        Files.writeString(entry, """
                import fs from 'node:fs/promises';
                if(process.argv.includes('--help')) console.log(JSON.stringify({protocolVersion:1,capabilities:{workspaceFileUpload:1}}));
                else {
                  let input=''; for await (const bytes of process.stdin) input+=bytes;
                  const request=JSON.parse(input);
                  const done=new URL('./uploaded', import.meta.url);
                  let state='completed';
                  if(request.files.operation==='upload') await fs.appendFile(done, 'x');
                  else { try { await fs.access(done); } catch { state='pending'; } }
                  const {operation,data,...file}=request.files;
                  console.log(JSON.stringify({protocolVersion:1,ok:true,result:{files:{...file,state}}}));
                }
                """);
        properties.getRuntimeBroker().setWorkerEntry(entry.toString());
        String id = UUID.randomUUID().toString();
        String revision = revision();
        var start = new java.util.concurrent.CountDownLatch(1);
        var completed = new AtomicInteger();
        try (var executor = Executors.newVirtualThreadPerTaskExecutor()) {
            var receipts = new java.util.ArrayList<java.util.concurrent.Future<?>>();
            for (int index = 0; index < 4; index++) {
                receipts.add(executor.submit(() -> {
                    start.await();
                    try {
                        assertThat(upload(id, "same.bin", revision, new byte[] {1}).sizeBytes()).isOne();
                        completed.incrementAndGet();
                    } catch (ManagedAgentException pending) {
                        assertThat(pending.getCode()).isEqualTo("workspace_upload_pending");
                    }
                    return null;
                }));
            }
            start.countDown();
            for (var receipt : receipts) {
                receipt.get(20, TimeUnit.SECONDS);
            }
        }
        assertThat(completed.get()).isPositive();
        assertThat(Files.readString(temp.resolve("uploaded"))).isEqualTo("x");
        assertThat(uploads.query("tenant", "actor", id).state()).isEqualTo("completed");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_operation WHERE operation_kind = 'WORKSPACE_UPLOAD'", Long.class)).isOne();
        assertSharedMembers(0);
    }

    // 【補足】テスト用に READY 状態のランタイムセッションを作るヘルパー（バインディングの作成 → 操作の claim → 証明書の設定 → セッション受付 → READY）。
    private RuntimeSessionRecord runtime() {
        var source = jdbc.getDataSource();
        var bindings = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32]));
        var sessions = new JdbcRuntimeSessionRepository(source);
        var binding = files.scope("tenant", "actor", workspace, ".").binding();
        var scope = new RuntimeScope("tenant", workspace, "1", guard.fileRoot(binding).get("root"),
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "session");
        String id = UUID.randomUUID().toString();
        var created = bindings.findOrCreate(new RuntimeProvisionRequest(scope, id, "local-process", storage()));
        var claimed = bindings.claimOperation(created.getBindingId(), "test", Duration.ofMinutes(1));
        var seed = claimed.getProvisionSeed();
        var lease = new RuntimeLease(seed.getProvisionalRuntimeId(), URI.create("http://127.0.0.1:9"),
                seed.getToken(), seed.getLeaseId(), seed.getEpoch());
        var ready = bindings.compareAndSet(claimed, claimed.withAttestation(lease,
                new RuntimeResourceHandle("local-process", 1, Map.of("provider", "local-process")), Instant.now(), Instant.now()));
        var acquiring = bindings.admitSession(sessions, new RuntimeSessionRecord(new RuntimeSession(id, id, "bootstrap", scope),
                ready.getBindingId(), ready.getGeneration(), RuntimeSessionRecord.State.ACQUIRING, 0, Instant.now()));
        return sessions.compareAndSet(acquiring, acquiring.withState(RuntimeSessionRecord.State.READY, Instant.now()));
    }

    // 【補足】共有メンバー数の不変条件を確認するヘルパー: member_count が期待値と等しく、それが
    // 「ストレージを使用中のランタイム数 + RUNNING のアップロード数」と一致し、排他的な holder が誰もいないこと。
    private void assertSharedMembers(long expected) {
        assertThat(jdbc.queryForObject("SELECT member_count FROM ma_storage_owner", Long.class)).isEqualTo(expected);
        long runtimeMembers = jdbc.queryForObject("SELECT COUNT(*) FROM ma_runtime_session WHERE execution_storage_id IS NOT NULL", Long.class);
        long uploadMembers = jdbc.queryForObject("SELECT COUNT(*) FROM ma_operation WHERE operation_kind = 'WORKSPACE_UPLOAD' AND state = 'RUNNING'", Long.class);
        assertThat(runtimeMembers + uploadMembers).isEqualTo(expected);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage_owner WHERE holder_id IS NOT NULL", Integer.class)).isZero();
    }

    // 【補足】テスト対象ワークスペースのストレージ ID を返すヘルパー。
    private String storage() {
        return jdbc.queryForObject("SELECT storage_id FROM ma_workspace WHERE workspace_id = ?", String.class, workspace);
    }
}
