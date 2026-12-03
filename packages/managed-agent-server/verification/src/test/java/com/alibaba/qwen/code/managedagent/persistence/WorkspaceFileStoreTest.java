package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.config.SshRuntimeSettings;
import com.alibaba.qwen.code.managedagent.contracts.workspace.StorageIdentityReader;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorktreeFiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.workspace.SshWorkspaceService;
import com.alibaba.qwen.code.runtimebroker.host.WorkspaceFileProcess;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.codec.digest.DigestUtils;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.transaction.support.TransactionSynchronizationManager;

import javax.sql.DataSource;

import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Clock;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.mockStatic;
import static org.mockito.Mockito.verifyNoInteractions;

// 【補足】このファイルの役割: WorkspaceFileStore（Web UI などからワークスペースのファイル一覧・内容を閲覧する API の裏側）の単体テスト。
// 実際のファイル読み取りは別プロセス（WorkspaceFileProcess、CLI の files サブコマンド）に任せ、このストアは
// 「誰が・どのワークスペース/セッションの・どのディレクトリを見てよいか」（スコープと権限）を決めて検証する。
// scopeRevision は「一覧を取った時点のスコープ（世代・作業ディレクトリ・コンテキスト）」を表す値で、
// read() に渡されたものと現在の値が違えば workspace_file_scope_changed で拒否する（一覧と読み取りの間の変更検出）。
// WorkspaceFileProcess の static メソッドは Mockito の mockStatic で差し替え、実プロセスを起動せずに
// 呼ばれた引数の検証や、I/O 中の状態変更（権限取り消し・世代変更）を再現している。
// サブクラス WorkspaceFileMySqlIT が source() を上書きして実 MySQL で再実行する。
class WorkspaceFileStoreTest {
    @TempDir
    Path temp;
    JdbcTemplate jdbc;
    WorkspaceFileStore files;
    WorkspaceStorageGuard guard;
    JdbcManagedWorkspaceRegistry registry;
    SshWorkspaceService ssh;
    ManagedAgentProperties properties;
    String workspace;

    // 【補足】テストごとの H2 インメモリ DB（MySQL 互換モード）。MySQL 版の結合テストで上書きされる。
    protected DataSource source() {
        return new DriverManagerDataSource("jdbc:h2:mem:files-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE", "sa", "");
    }

    // 【補足】スキーマ作成後、WorkspaceCreationStore で実際にワークスペースを 1 つ作り（actor が OWNER）、
    // そのルートに src ディレクトリを用意する。SSH 経由のリモートワークスペース用サービスはモック（呼ばれないことの確認用）。
    @BeforeEach
    void setUp() throws Exception {
        var source = source();
        ManagedSchema.initialize(source);
        jdbc = new ManagedSchemaJdbcTemplate(source);
        properties = new ManagedAgentProperties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.getRuntimeBroker().setWorkspaceCreationRoot(Files.createDirectory(temp.resolve("created")).toRealPath().toString());
        properties.getRuntimeBroker().setVerifiedWorkspaceRecoveryEnabled(true);
        var manager = new DataSourceTransactionManager(source);
        registry = new JdbcManagedWorkspaceRegistry(jdbc);
        guard = new WorkspaceStorageGuard(jdbc, manager, properties,
                path -> new StorageIdentityReader.Identity(path.toString(), "test-host", "1", "2", "2026-10-15T00:00:00.123456789Z"));
        var mapper = new ObjectMapper();
        workspace = new WorkspaceCreationStore(jdbc, manager, guard, registry, properties, mapper, Clock.systemUTC())
                .create("tenant", "actor", "Files", "create").workspaceId();
        ssh = mock(SshWorkspaceService.class);
        files = com.alibaba.qwen.code.managedagent.VerificationFixtures.configure(new WorkspaceFileStore(registry, guard, ssh, properties, jdbc, manager, mapper));
        Files.createDirectory(Path.of(guard.fileRoot(files.scope("tenant", "actor", workspace, ".").binding()).get("root")).resolve("src"));
    }

    // 【補足】ファイルプロセスが返す一覧結果（a.txt 1 件）の偽データ。
    Map<String, Object> result() {
        return Map.of("files", Map.of("protocolVersion", 1, "entries", java.util.List.of(
                Map.of("path", "a.txt", "name", "a.txt", "kind", "file")), "truncated", false));
    }

    // 【補足】ワークスペースのルート直下を一覧するヘルパー。
    WorkspaceFileStore.QueryResult query() {
        return files.query("tenant", "actor", workspace, ".", ".", "", null);
    }

    // 【補足】作業ディレクトリ src・コンテキストリビジョン 7 のセッション行を挿入し、そのセッションを指す Locator を返すヘルパー。
    // セッション経由のファイル閲覧では、セッション作成時に保存されたコンテキストを使う。
    private WorkspaceFileStore.Locator session(String id) {
        var binding = files.scope("tenant", "actor", workspace, ".").binding();
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, gmt_create, gmt_modified, workspace_id, workspace_generation,"
                + " workspace_storage_id, cwd_relative, context_config_ref, context_revision, workspace_config_ref, workspace_policy_ref, owner_actor_key)"
                + " SELECT tenant_id, ?, ?, 0, 0, workspace_id, workspace_generation, storage_id, 'src', ?, 7, config_ref, policy_ref, ?"
                + " FROM ma_workspace WHERE tenant_id = ? AND workspace_id = ?", id, "agent", binding.getContextConfigRef(),
                ManagedWorkspaceRegistry.actorKey("tenant", "actor"), "tenant", workspace);
        return new WorkspaceFileStore.Locator(id, null, null);
    }

    // 【補足】本人専用（owner_only）のセッションは他のアクターからセッション経由では見えない（session_not_found）が、
    // 同じワークスペースへの直接アクセス権には影響しないことを検証する。
    @Test
    void personalSessionLocatorDoesNotChangeSharedWorkspaceFileAccess() {
        var locator = session("personal");
        jdbc.update("UPDATE ma_session SET owner_only=1 WHERE tenant_id=? AND session_id=?", "tenant", "personal");
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id,workspace_id,actor_id,role) VALUES (?,?,?,'OPERATOR')",
                "tenant", workspace, ManagedWorkspaceRegistry.actorKey("tenant", "other"));
        assertThat(files.scope("tenant", "actor", locator).binding().getCwdRelative()).isEqualTo("src");
        assertThat(files.scope("tenant", "other", workspace, ".").binding().getWorkspaceId()).isEqualTo(workspace);
        assertThatThrownBy(() -> files.scope("tenant", "other", locator))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("session_not_found"));
    }

    // 【補足】SSH ノード上のワークスペースでは、ノードの許可リスト（Access）に載っていないアクターは
    // ワークスペースの権限を持っていても、一覧・読み取り・アップロードすべて runtime_node_forbidden で拒否され、
    // SSH サービスにも一切触れないことを検証する。許可されたアクターはセッション保存時のコンテキスト（src, リビジョン 7）を使う。
    // SSH 機能を無効にすると許可済みアクターも拒否される。
    @Test
    void sessionFilesPreservePinnedContextButRequireTheSshNodeActorAllowlist() {
        var locator = session("session");
        var remote = properties.getRuntimeBroker().getSsh();
        remote.setEnabled(true);
        remote.setNodes(List.of(new SshRuntimeSettings.Node("mac", "Mac", "mac", "/node", "/qwen.js", "/state",
                List.of("/work"), 33222, "0.25.1", List.of(new SshRuntimeSettings.Access("tenant", "actor")))));
        registry.configureSsh(properties);
        jdbc.update("UPDATE ma_storage SET storage_kind = 'SSH_LOCAL', registration_json = ?", "{\"nodeId\":\"mac\"}");
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role) VALUES (?, ?, ?, 'OPERATOR')",
                "tenant", workspace, ManagedWorkspaceRegistry.actorKey("tenant", "unlisted"));
        var allowed = files.scope("tenant", "actor", locator);
        assertThat(allowed.binding().getCwdRelative()).isEqualTo("src");
        assertThat(allowed.binding().getContextRevision()).isEqualTo(7);
        assertThatThrownBy(() -> files.scope("tenant", "unlisted", workspace, "."))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("runtime_node_forbidden"));
        assertThatThrownBy(() -> files.scope("tenant", "unlisted", locator))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("runtime_node_forbidden"));
        assertThatThrownBy(() -> files.query("tenant", "unlisted", locator, ".", "", null))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("runtime_node_forbidden"));
        assertThatThrownBy(() -> files.read("tenant", "unlisted", locator, "a.txt", allowed.revision()))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("runtime_node_forbidden"));
        var uploads = com.alibaba.qwen.code.managedagent.VerificationFixtures.configure(new WorkspaceFileUploadStore(files, registry, guard, ssh, properties, jdbc,
                new DataSourceTransactionManager(jdbc.getDataSource()), new ObjectMapper(), Runnable::run));
        assertThatThrownBy(() -> uploads.upload("tenant", "unlisted", locator, "a.txt", allowed.revision(),
                UUID.randomUUID().toString(), new java.io.ByteArrayInputStream(new byte[] {1}), 1))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("runtime_node_forbidden"));
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_operation WHERE operation_kind = 'WORKSPACE_UPLOAD'", Integer.class)).isZero();
        verifyNoInteractions(ssh);
        remote.setEnabled(false);
        assertThatThrownBy(() -> files.scope("tenant", "actor", locator))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("runtime_node_forbidden"));
    }

    // 【補足】セッション経由の閲覧は、保存済みのコンテキスト（cwdRelative=src）を使い、現在のワークスペース設定から
    // 組み立て直さないことを検証する。コンテキストリビジョンが変わると scope_changed、権限が消えると session_not_found になる。
    @Test
    void sessionUsesPersistedContextAndWorkspaceAccessInsteadOfReconstructingScope() {
        var locator = session("session");
        try (var process = mockStatic(WorkspaceFileProcess.class)) {
            process.when(() -> WorkspaceFileProcess.read(anyString(), anyString(), any())).thenAnswer(call -> {
                Map<String, Object> request = call.getArgument(2);
                assertThat(request.get("cwdRelative")).isEqualTo("src");
                assertThat(request).doesNotContainKey("sessionFileScope");
                return result();
            });
            var first = files.query("tenant", "actor", locator, ".", "", null);
            var direct = files.query("tenant", "actor", workspace, "src", ".", "", null);
            assertThat(first.scopeRevision()).isNotEqualTo(direct.scopeRevision());
            jdbc.update("UPDATE ma_session SET context_revision = 8 WHERE session_id = ?", "session");
            assertThatThrownBy(() -> files.query("tenant", "actor", locator, ".", "", first.scopeRevision()))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("workspace_file_scope_changed"));
            jdbc.update("DELETE FROM ma_workspace_access WHERE tenant_id = ? AND workspace_id = ? AND actor_id = ?",
                    "tenant", workspace, ManagedWorkspaceRegistry.actorKey("tenant", "actor"));
            assertThatThrownBy(() -> files.query("tenant", "actor", locator, ".", "", null))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("session_not_found"));
        }
    }

    // 【補足】同じワークスペースの OPERATOR 権限を持つ別アクターはセッションのファイルを読めるが、
    // セッションが DELETED になったら、ファイルプロセスを呼ぶ前に拒否されることを検証する。
    @Test
    void anotherWorkspaceOperatorCanReadSessionFilesUntilTheSessionIsDeleted() {
        var locator = session("session");
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role) VALUES (?, ?, ?, 'OPERATOR')",
                "tenant", workspace, ManagedWorkspaceRegistry.actorKey("tenant", "operator"));
        try (var process = mockStatic(WorkspaceFileProcess.class)) {
            process.when(() -> WorkspaceFileProcess.read(anyString(), anyString(), any())).thenReturn(result());
            assertThat(files.query("tenant", "operator", locator, ".", "", null).entries()).isNotEmpty();
            jdbc.update("UPDATE ma_session SET status = 'DELETED' WHERE tenant_id = ? AND session_id = ?", "tenant", "session");
            process.clearInvocations();
            assertThatThrownBy(() -> files.query("tenant", "operator", locator, ".", "", null))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("session_not_found"));
            process.verifyNoInteractions();
        }
    }

    // 【補足】セッション専用の worktree（git worktree による作業コピー）が準備できていない場合、
    // ファイルプロセスを呼ばずに worktree_not_ready で拒否することを検証する。
    @Test
    void unreadySessionCannotReachTheFileProcess() {
        var locator = session("session");
        try (var worktrees = mockStatic(JdbcSessionWorktreeStore.class); var process = mockStatic(WorkspaceFileProcess.class)) {
            worktrees.when(() -> JdbcSessionWorktreeStore.requireReady(any(WorktreeFiles.class), eq(jdbc), eq("tenant"), eq("session")))
                    .thenThrow(new ManagedAgentException(409, "worktree_not_ready", "Not ready"));
            assertThatThrownBy(() -> files.query("tenant", "actor", locator, ".", "", null))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("worktree_not_ready"));
            process.verifyNoInteractions();
        }
    }

    // 【補足】worktree 内を見る場合、ファイルプロセスへの要求に「セッションファイルスコープの証明」
    // （セッション ID、実際のコンテキストのダイジェスト、worktree のリビジョン、worktree ルートのデバイス番号と inode）を含めることを検証する。
    // ファイルプロセス側はこの同一性で、ディレクトリがすり替わっていないかを確認できる。worktree のリビジョンが変わると scope_changed。
    @Test
    void worktreeFileScopeIncludesActualContextDigestAndFrozenDirectoryIdentity() throws Exception {
        var locator = session("session");
        String cwd = ".qwen-managed-worktrees/owned/src";
        var binding = files.scope("tenant", "actor", workspace, ".").binding();
        Path root = Path.of((String) guard.fileRoot(binding).get("root"));
        Files.createDirectories(root.resolve(cwd));
        var identity = Files.readAttributes(root.resolve(".qwen-managed-worktrees/owned"), "unix:dev,ino");
        jdbc.update("UPDATE ma_session SET cwd_relative = ? WHERE session_id = ?", cwd, "session");
        try (var worktrees = mockStatic(JdbcSessionWorktreeStore.class); var process = mockStatic(WorkspaceFileProcess.class)) {
            worktrees.when(() -> JdbcSessionWorktreeStore.descriptor(any(WorktreeFiles.class), eq(jdbc), eq("tenant"), eq("session")))
                    .thenReturn(new JdbcSessionWorktreeStore.Descriptor("owned", "session", workspace, "ready", "branch", "a".repeat(40), cwd, "op", 2, null));
            process.when(() -> WorkspaceFileProcess.read(anyString(), anyString(), any())).thenAnswer(call -> {
                Map<String, Object> request = call.getArgument(2);
                Map<?, ?> proof = (Map<?, ?>) request.get("sessionFileScope");
                var actual = new com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding("tenant", workspace,
                        binding.getWorkspaceGeneration(), binding.getStorageId(), cwd, binding.getContextConfigRef(), 7);
                assertThat(proof.get("sessionId")).isEqualTo("session");
                assertThat(proof.get("contextDigest")).isEqualTo(actual.getContextDigest());
                assertThat(proof.get("worktreeRevision")).isEqualTo(2L);
                assertThat(proof.get("worktreeRootIdentity")).isEqualTo(Map.of("device", identity.get("dev").toString(), "inode", identity.get("ino").toString()));
                return result();
            });
            String revision = files.query("tenant", "actor", locator, ".", "", null).scopeRevision();
            worktrees.when(() -> JdbcSessionWorktreeStore.descriptor(any(WorktreeFiles.class), eq(jdbc), eq("tenant"), eq("session")))
                    .thenReturn(new JdbcSessionWorktreeStore.Descriptor("owned", "session", workspace, "ready", "branch", "a".repeat(40), cwd, "op", 3, null));
            assertThatThrownBy(() -> files.query("tenant", "actor", locator, ".", "", revision))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("workspace_file_scope_changed"));
        }
    }

    // 【補足】ワークスペースファイル機能が無効の設定では、ファイル I/O の前に workspace_files_disabled で拒否することを検証する。
    @Test
    void disabledDeploymentRefusesQueryAndReadBeforeFileIo() {
        try (var process = mockStatic(WorkspaceFileProcess.class)) {
            properties.getHarness().setWorkspaceFilesEnabled(false);
            assertThatThrownBy(this::query).isInstanceOfSatisfying(ManagedAgentException.class,
                    error -> assertThat(error.getCode()).isEqualTo("workspace_files_disabled"));
            assertThatThrownBy(() -> files.read("tenant", "actor", workspace, ".", "a.txt", "old"))
                    .isInstanceOfSatisfying(ManagedAgentException.class,
                            error -> assertThat(error.getCode()).isEqualTo("workspace_files_disabled"));
            process.verifyNoInteractions();
        }
    }

    // 【補足】ファイルプロセスの呼び出しは DB トランザクションの外で行われること（長時間ロックを持たない）、
    // BOM・CRLF・日本語/中国語を含むテキストを改変せずそのまま返し、同じ scopeRevision で読めることを検証する。
    @Test
    void queriesOutsideTransactionsAndReadsExactBytesAtSameScope() {
        try (var process = mockStatic(WorkspaceFileProcess.class)) {
            process.when(() -> WorkspaceFileProcess.read(anyString(), anyString(), any())).thenAnswer(call -> {
                assertThat(TransactionSynchronizationManager.isActualTransactionActive()).isFalse();
                return result();
            });
            var page = query();
            assertThat(page.entries()).containsExactly(new WorkspaceFileStore.Entry("a.txt", "a.txt", "file"));
            String text = "\uFEFFhello\r\n你好";
            process.when(() -> WorkspaceFileProcess.read(anyString(), anyString(), any())).thenReturn(Map.of("files",
                    Map.of("protocolVersion", 1, "path", "a.txt", "name", "a.txt", "text", text,
                            "sha256", DigestUtils.sha256Hex(text.getBytes(java.nio.charset.StandardCharsets.UTF_8)))));
            var read = files.read("tenant", "actor", workspace, ".", "a.txt", page.scopeRevision());
            assertThat(read.text()).isEqualTo(text);
            assertThat(read.scopeRevision()).isEqualTo(page.scopeRevision());
        }
    }

    // 【補足】ファイル I/O の最中に権限が取り消された場合、I/O の後に再確認して結果を返さず拒否することを検証する
    // （I/O 前の確認だけだと、取り消し後のデータが返ってしまう）。
    @Test
    void rechecksRevokedGrantAfterIo() {
        try (var process = mockStatic(WorkspaceFileProcess.class)) {
            process.when(() -> WorkspaceFileProcess.read(anyString(), anyString(), any())).thenAnswer(call -> {
                jdbc.update("DELETE FROM ma_workspace_access");
                return result();
            });
            assertThatThrownBy(this::query).isInstanceOfSatisfying(ManagedAgentException.class,
                    error -> assertThat(error.getCode()).isEqualTo("workspace_not_found"));
        }
    }

    // 【補足】権限の無いアクターや別テナントには存在自体を隠し（workspace_not_found）、READER 権限には workspace_forbidden を返し、
    // いずれもファイルプロセスを呼ばないことを検証する。
    @Test
    void hidesStrangersAndRejectsReadersBeforeFileIo() {
        try (var process = mockStatic(WorkspaceFileProcess.class)) {
            assertThatThrownBy(() -> files.query("tenant", "stranger", workspace, ".", ".", "", null))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("workspace_not_found"));
            assertThatThrownBy(() -> files.query("other-tenant", "actor", workspace, ".", ".", "", null))
                    .isInstanceOf(ManagedAgentException.class);
            jdbc.update("UPDATE ma_workspace_access SET role = 'READER'");
            assertThatThrownBy(this::query).isInstanceOfSatisfying(ManagedAgentException.class,
                    error -> assertThat(error.getCode()).isEqualTo("workspace_forbidden"));
            process.verifyNoInteractions();
        }
    }

    // 【補足】I/O 中にワークスペースの世代が変わったら結果を捨てて scope_changed にすること、
    // CSI（Kubernetes のストレージ）種別はこの方式に対応しておらず、別の方法にフォールバックせず workspace_files_unsupported で拒否することを検証する。
    @Test
    void rejectsGenerationChangesDuringIoAndNeverFallsBackForCsiStorage() {
        try (var process = mockStatic(WorkspaceFileProcess.class)) {
            process.when(() -> WorkspaceFileProcess.read(anyString(), anyString(), any())).thenAnswer(call -> {
                jdbc.update("UPDATE ma_workspace SET workspace_generation = workspace_generation + 1");
                return result();
            });
            assertThatThrownBy(this::query).isInstanceOfSatisfying(ManagedAgentException.class,
                    error -> assertThat(error.getCode()).isEqualTo("workspace_file_scope_changed"));
            process.clearInvocations();
            jdbc.update("UPDATE ma_storage SET storage_kind = 'CSI'");
            assertThatThrownBy(this::query).isInstanceOfSatisfying(ManagedAgentException.class,
                    error -> assertThat(error.getCode()).isEqualTo("workspace_files_unsupported"));
            process.verifyNoInteractions();
        }
    }

    // 【補足】一覧後に世代が変われば read() は拒否、ストレージに移行などのフェンス（fence_operation_id）がある間も拒否、
    // 古い CLI が files プロトコルに対応せず別形式の応答（qwenVersion のみ）を返した場合は「CLI の更新が必要」というエラーにすることを検証する。
    @Test
    void refusesNewGenerationOrFenceAndDoesNotAcceptOldProbeAsFileProtocol() {
        try (var process = mockStatic(WorkspaceFileProcess.class)) {
            process.when(() -> WorkspaceFileProcess.read(anyString(), anyString(), any())).thenReturn(result());
            String revision = query().scopeRevision();
            jdbc.update("UPDATE ma_workspace SET workspace_generation = workspace_generation + 1");
            assertThatThrownBy(() -> files.read("tenant", "actor", workspace, ".", "a.txt", revision))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("workspace_file_scope_changed"));
            jdbc.update("UPDATE ma_storage SET fence_operation_id = 'migration'");
            assertThatThrownBy(this::query).isInstanceOf(ManagedAgentException.class);
            jdbc.update("UPDATE ma_storage SET fence_operation_id = NULL");
            process.when(() -> WorkspaceFileProcess.read(anyString(), anyString(), any())).thenReturn(Map.of("qwenVersion", "old"));
            process.when(WorkspaceFileProcess::unsupported).thenCallRealMethod();
            assertThatThrownBy(this::query).hasMessageContaining("updated CLI");
        }
    }
}
