package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties.RuntimeBroker.WorkspaceMount;
import com.alibaba.qwen.code.managedagent.contracts.workspace.StorageIdentityReader;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaProjection;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerService;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.PosixFilePermissions;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.*;
import static org.awaitility.Awaitility.await;
import static org.mockito.Mockito.mock;

// 【補足】このファイルの役割: WorkspaceMigrationStore（ローカルストレージを別ディレクトリへ移す「ストレージ移行」）の単体テスト。
// 移行は複数段階の状態機械（state machine）として進む:
//   RETIRING（新規作業を止め既存作業の終了待ち）→ RETIRED（実行環境の束縛を解除済み）→ verify（Node.js ワーカーで
//   移行先の内容を検証）→ PREPARED / COMPLETED（mount_revision を 1 上げて昇格）。途中で abort → ABORTED、
//   元データが変わった（source_drift 等）場合は INVALIDATED になる。
// テストは H2 インメモリ DB と @TempDir の source / target / history / runtime ディレクトリを使う。
// StoreLockTrace は DataSource をラップして実行 SQL・接続・autoCommit を記録する計測用部品で、
// 「どの接続でどんな SQL が流れたか」を検証するのに使う。検証ワーカーは小さな .cjs スクリプトを書き出して実 node で動かす。
class WorkspaceMigrationStoreTest {
    private static final com.fasterxml.jackson.databind.ObjectMapper JSON = new com.fasterxml.jackson.databind.ObjectMapper();

    @TempDir Path temp;
    private JdbcTemplate jdbc;
    private StoreLockTrace trace;
    private DataSourceTransactionManager manager;
    private WorkspaceStorageGuard guard;
    private ObjectNode request;
    private Path source;
    private Path target;
    private Path unreadableIdentity;

    // 【補足】共通準備: H2 DB とスキーマ作成、source をマウント先としたストレージ登録、
    // 識別情報リーダー（unreadableIdentity に一致するパスだけ IOException を投げる＝作成時刻が検証できない状況の模擬）、
    // 履歴ディレクトリと所有者のみアクセス可（rwx------）の状態ディレクトリ、移行リクエスト JSON を用意する。
    @BeforeEach
    void setup() throws Exception {
        temp = temp.toRealPath();
        var data = new DriverManagerDataSource("jdbc:h2:mem:migration-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE", "sa", "");
        ManagedSchema.initialize(data);
        trace = new StoreLockTrace(data);
        jdbc = new ManagedSchemaJdbcTemplate(trace);
        manager = new DataSourceTransactionManager(trace);
        source = Files.createDirectory(temp.resolve("source")).toRealPath();
        target = Files.createDirectory(temp.resolve("target")).toRealPath();
        var properties = new ManagedAgentProperties();
        properties.getRuntimeBroker().setVerifiedWorkspaceRecoveryEnabled(true);
        properties.getRuntimeBroker().setWorkspaceMounts(List.of(new WorkspaceMount("tenant", "storage", source.toString())));
        guard = new WorkspaceStorageGuard(jdbc, manager, properties, path -> {
            if (path.equals(unreadableIdentity)) {
                throw new IOException("Unverified directory birth time");
            }
            return new StorageIdentityReader.Identity(path.toRealPath().toString(), "test-host", "device",
                    path.getFileName().toString(), "2026-10-02T00:00:00Z");
        });
        guard.register("tenant", "storage", UUID.randomUUID().toString());
        Files.createDirectory(temp.resolve("history"));
        Files.createDirectory(temp.resolve("runtime"),
                PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString("rwx------")));
        request = JSON.createObjectNode().put("version", 1)
                .put("migrationOperationId", UUID.randomUUID().toString()).put("tenantId", "tenant").put("storageId", "storage")
                .put("fenceOperationId", UUID.randomUUID().toString()).put("captureOperationId", UUID.randomUUID().toString())
                .put("mountRevision", 1).put("sourceRoot", source.toString()).put("targetRoot", target.toString())
                .put("bundleRoot", temp.resolve("bundle").toString()).put("fileHistoryRoot", temp.resolve("history").toString())
                .put("stateDirectory", temp.resolve("runtime").toString()).put("nodeExecutable", "/test/node")
                .put("cliEntry", "/test/cli.js");
    }

    // 【補足】現在の request で WorkspaceMigrationStore を生成する。create=true なら新規に移行操作を開始（フェンス設置）し、
    // false なら既存の操作を読み直すだけ（再起動後の再開に相当）。
    private WorkspaceMigrationStore store(boolean create) {
        return new WorkspaceMigrationStore(jdbc, manager, guard, new JdbcRuntimeBindingRepository(jdbc.getDataSource(),
                new AesGcmSecretProtector("test", new byte[32])),
                request.toString().getBytes(StandardCharsets.UTF_8), create, new com.alibaba.qwen.code.managedagent.adapters.workspace.LocalRecoveryWorker());
    }

    // 【補足】移行開始時の「使用中チェック」の SQL 形を検証する。
    // - セッション・ワークツリー・ワークスペースの存在確認 6 本が、すべて COUNT ではなく "select 1 ... limit 1"（存在確認だけで打ち切る）であること。
    // - それらは 1 本の自動コミット接続（ロックを持たない読み取り専用の新しい接続）で実行されること。
    // - 操作行の INSERT は別接続のトランザクション内（autoCommit=false）で行われること。
    // 大量データでも高速で、長いロックを取らないための設計を固定する。
    @Test
    void admissionUsesBoundedExistenceChecksOnOneFreshReaderConnection() {
        trace.clear();
        var operation = store(true);
        var probes = trace.events().stream().filter(event -> event.phase() == StoreLockTrace.Phase.SUCCEEDED)
                .filter(event -> event.sql().startsWith("select 1") && (event.sql().contains(" from ma_session s ")
                        || event.sql().contains(" from ma_session_worktree ") || event.sql().contains(" from ma_workspace ")))
                .toList();
        assertThat(probes).hasSize(6).allSatisfy(event -> {
            assertThat(event.sql()).endsWith("limit 1").doesNotContain("count(");
            assertThat(event.autoCommit()).isTrue();
        });
        assertThat(probes.stream().map(StoreLockTrace.Event::connection).distinct()).hasSize(1);
        assertThat(trace.events()).anySatisfy(event -> {
            assertThat(event.phase()).isEqualTo(StoreLockTrace.Phase.SUCCEEDED);
            assertThat(event.sql()).startsWith("insert into ma_operation ");
            assertThat(event.autoCommit()).isFalse();
            assertThat(event.connection()).isNotEqualTo(probes.getFirst().connection());
        });
        assertThat(operation.inspect().path("state").asText()).isEqualTo("RETIRING");
    }

    // 【補足】束縛解除（retire）は、対象バインディングの同世代の実行（ランタイムセッション or ツール実行）がすべて終わるまで
    // migration_work_unsettled で拒否され続けることを検証する。4 件の作業のうち、
    // index 2 は別世代（generation 1）、index 3 は別バインディングなので対象外。対象の work-0 と work-1 を両方終わらせて初めて RETIRED になる。
    // 最後に、チェック SQL が binding_id と runtime_generation で絞った limit 1 の存在確認であることも確認する。
    // Mockito のモックで RuntimeBindingRepository / RuntimeBrokerService を差し替え、実際のランタイム停止は行わない。
    @ParameterizedTest
    @ValueSource(strings = {"runtime", "tool"})
    void retirementStaysBusyUntilEveryMatchingExecutionSettles(String kind) {
        store(true);
        var bindings = mock(com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository.class);
        var binding = mock(com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord.class);
        org.mockito.Mockito.when(binding.getBindingId()).thenReturn("binding");
        org.mockito.Mockito.when(binding.getGeneration()).thenReturn(2L);
        org.mockito.Mockito.when(binding.getState()).thenReturn(com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord.State.RELEASED);
        org.mockito.Mockito.when(binding.hasStoppedWriters()).thenReturn(true);
        org.mockito.Mockito.when(bindings.findByStorage("tenant", "storage", null, 50)).thenReturn(List.of(binding));
        var broker = mock(RuntimeBrokerService.class);
        org.mockito.Mockito.when(broker.retireStorageBinding("tenant", "storage",
                request.path("migrationOperationId").asText(), "binding", 2L))
                .thenReturn(java.util.concurrent.CompletableFuture.completedFuture(null));
        for (int index = 0; index < 4; index++) {
            String work = "work-" + index;
            String owner = index == 3 ? "other-binding" : "binding";
            long generation = index == 2 ? 1 : 2;
            if ("runtime".equals(kind)) {
                jdbc.update("INSERT INTO ma_runtime_session (scope_id, runtime_session_id, tenant_id, workspace_id,"
                        + " workspace_generation, canonical_cwd, capability_digest, isolation_class, harness_session_id,"
                        + " turn_kind, binding_id, runtime_generation, session_state, record_version, last_active_at)"
                        + " VALUES (?, ?, 'tenant', 'workspace', '1', '/', 'digest', 'SHARED', 'session', 'TOOL', ?, ?, 'ACTIVE', 1, 1)",
                        WorkspaceOperations.hash(work), work, owner, generation);
            } else {
                jdbc.update("INSERT INTO ma_tool_execution (execution_call_id, idempotency_key,"
                        + " binding_id, runtime_generation, harness_session_id, runtime_session_id,"
                        + " turn_id, tool_call_id, request_digest, reference_json, execution_state,"
                        + " last_sequence, is_cancel_requested, dispatch_generation, record_version)"
                        + " VALUES (?, ?, ?, ?, 'session', 'runtime', 'turn', ?, 'digest', '{}', 'RUNNING', 0, 0, 1, 1)",
                        work, work, owner, generation, work);
            }
        }
        var operation = new WorkspaceMigrationStore(jdbc, manager,
                guard, bindings, request.toString().getBytes(StandardCharsets.UTF_8), false,
                new com.alibaba.qwen.code.managedagent.adapters.workspace.LocalRecoveryWorker());
        String settle = "runtime".equals(kind)
                ? "UPDATE ma_runtime_session SET session_state = 'RELEASED' WHERE runtime_session_id = ?"
                : "UPDATE ma_tool_execution SET execution_state = 'SETTLED' WHERE execution_call_id = ?";
        assertThatThrownBy(() -> operation.retire(broker)).hasMessageContaining("migration_work_unsettled");
        jdbc.update(settle, "work-0");
        assertThatThrownBy(() -> operation.retire(broker)).hasMessageContaining("migration_work_unsettled");
        assertThat(operation.inspect().path("state").asText()).isEqualTo("RETIRING");
        jdbc.update(settle, "work-1");
        trace.clear();
        operation.retire(broker);
        assertThat(operation.inspect().path("state").asText()).isEqualTo("RETIRED");
        assertThat(trace.events().stream().filter(event -> event.phase() == StoreLockTrace.Phase.SUCCEEDED)
                .map(StoreLockTrace.Event::sql).filter(sql -> sql.startsWith("select 1 from ma_runtime_session ")
                        || sql.startsWith("select 1 from ma_tool_execution ")))
                .hasSize(2).allSatisfy(sql -> assertThat(sql).contains("binding_id = ?", "runtime_generation = ?").endsWith("limit 1"));
    }

    // 【補足】承認待ち（approval）レコードの確認がページング（一定件数ずつ読む）で最後まで走査されることを検証する。
    // 34 セッション中、期限切れでない承認は index 32（同じストレージ）と 33（別ストレージ）だけ。
    // 32 があると拒否、32 を期限切れにすると、33 は別ストレージなので無視されて RETIRED になる。
    // 先頭ページだけ見て打ち切るバグがあれば、32 件目以降の承認を見落とすことになる。
    @Test
    void idleChecksStillWalkApprovalPagesAndIgnoreOtherStorage() {
        var operation = store(true);
        for (int index = 0; index < 34; index++) {
            String session = "approval-" + String.format(java.util.Locale.ROOT, "%02d", index);
            jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, workspace_storage_id, gmt_create, gmt_modified,"
                    + " workspace_id, workspace_generation, cwd_relative, context_config_ref, context_revision, workspace_config_ref, workspace_policy_ref)"
                    + " VALUES ('tenant', ?, 'agent', ?, 1, 1, 'workspace', 1, '.', ?, 1, ?, ?)",
                    session, index == 33 ? "other-storage" : "storage", WorkspaceExecutionProfile.CONTEXT_CONFIG_REF,
                    WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF);
            jdbc.update("INSERT INTO ma_session_record (tenant_id, session_id, domain,"
                    + " record_id, revision, record_kind, state, action_id, action_version, options_json, gmt_create)"
                    + " VALUES ('tenant', ?, 'approval', ?, 1, 'ACTION', 'requested', ?, 1, ?, 1)", session, session, session,
                    JSON.createObjectNode().put("expiresAt", index >= 32 ? Long.MAX_VALUE : 0).toString());
        }
        assertThatThrownBy(() -> operation.retire(mock(RuntimeBrokerService.class)))
                .hasMessageContaining("migration_work_unsettled");
        assertThat(operation.inspect().path("state").asText()).isEqualTo("RETIRING");
        jdbc.update("UPDATE ma_session_record SET options_json = '{\"expiresAt\":0}' WHERE tenant_id = ? AND session_id = ?",
                "tenant", "approval-32");
        operation.retire(mock(RuntimeBrokerService.class));
        assertThat(operation.inspect().path("state").asText()).isEqualTo("RETIRED");
    }

    // 【補足】状態ディレクトリが他ユーザーから読める権限（rwxr-xr-x）なら、フェンスや操作行を作る前に
    // migration_state_unavailable で拒否し、権限も勝手に変更しないことを確認する（秘密情報を置く場所のため）。
    @Test
    void rejectsNonPrivateStateDirectoryBeforeInstallingAnyFence() throws Exception {
        Path directory = Path.of(request.path("stateDirectory").asText());
        var permissions = PosixFilePermissions.fromString("rwxr-xr-x");
        Files.setPosixFilePermissions(directory, permissions);
        assertThatThrownBy(() -> store(true)).hasMessageContaining("migration_state_unavailable");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_operation WHERE operation_kind = 'STORAGE_MIGRATION'", Long.class)).isZero();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage WHERE fence_operation_id IS NOT NULL", Long.class)).isZero();
        assertThat(Files.getPosixFilePermissions(directory)).isEqualTo(permissions);
        Files.setPosixFilePermissions(directory, PosixFilePermissions.fromString("rwx------"));
        assertThat(store(true).inspect().path("state").asText()).isEqualTo("RETIRING");
    }

    // 【補足】状態ディレクトリ／履歴ディレクトリが存在しない、またはシンボリックリンクに置き換わっている場合に、
    // フェンス設置前に拒否されることを確認する。シンボリックリンクを許すと別の場所へ書き込まされる危険がある。
    @ParameterizedTest
    @CsvSource({"stateDirectory,false", "stateDirectory,true", "fileHistoryRoot,false", "fileHistoryRoot,true"})
    void rejectsUnavailableOriginalDirectoriesBeforeInstallingAnyFence(String field, boolean symlink) throws Exception {
        Path directory = Path.of(request.path(field).asText());
        Files.delete(directory);
        if (symlink) {
            Files.createSymbolicLink(directory, target);
        }
        String code = "stateDirectory".equals(field) ? "migration_state_unavailable" : "migration_history_unverified";
        assertThatThrownBy(() -> store(true)).hasMessageContaining(code);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_operation WHERE operation_kind = 'STORAGE_MIGRATION'", Long.class)).isZero();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage WHERE fence_operation_id IS NOT NULL", Long.class)).isZero();
    }

    // 【補足】履歴ディレクトリの識別情報が読めない場合はフェンス前に拒否する。
    // 一方、いったん操作を作成した後は、ディレクトリが消えても store(false)（既存操作の再読込）で同じ内容を返せる
    // ＝ディレクトリ確認は新規作成時だけで、再開（replay）を妨げないことを確認する。
    @Test
    void rejectsUnprovedHistoryIdentityBeforeInstallingAnyFenceAndPreservesOperationReplay() throws Exception {
        unreadableIdentity = Path.of(request.path("fileHistoryRoot").asText());
        assertThatThrownBy(() -> store(true)).hasMessageContaining("migration_history_unverified");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_operation WHERE operation_kind = 'STORAGE_MIGRATION'", Long.class)).isZero();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage WHERE fence_operation_id IS NOT NULL", Long.class)).isZero();
        unreadableIdentity = null;
        var original = store(true).inspect();
        Files.delete(Path.of(request.path("stateDirectory").asText()));
        Files.delete(Path.of(request.path("fileHistoryRoot").asText()));
        assertThat(store(false).inspect()).isEqualTo(original);
    }

    // 【補足】検証ワーカーが失敗を返したときの状態遷移を検証する。
    // 1. 実 node のパスを取得し、標準出力に failure メッセージ（JSON-RPC 風）を書いて終了する偽ワーカー .cjs を作る。
    // 2. retire → フェンス → キャプチャ操作を SEALED にして verify を呼ぶと RecoveryFailure が投げられる。
    // 3. source_drift（元データが変化）なら INVALIDATED（やり直し不可）、それ以外は PREPARING のまま再試行可能。
    // 4. エラーコードは移行操作と検証試行の両方に記録され、再試行時も同じ試行 ID が再利用される。
    @ParameterizedTest
    @ValueSource(strings = {"source_drift", "migration_tree_mismatch"})
    void preservesTheCurrentWorkerFailureAndInvalidatesOnlySourceDrift(String code) throws Exception {
        Process node = new ProcessBuilder("node", "-p", "process.execPath").start();
        try {
            assertThat(node.waitFor(10, TimeUnit.SECONDS)).isTrue();
            assertThat(node.exitValue()).isZero();
            request.put("nodeExecutable", Path.of(new String(node.getInputStream().readAllBytes(), StandardCharsets.UTF_8)
                    .trim()).toRealPath().toString());
        } finally {
            if (node.isAlive()) {
                node.destroyForcibly();
            }
        }
        Path worker = temp.resolve("failure-worker.cjs");
        Files.writeString(worker, "const rl = require('node:readline').createInterface({input: process.stdin});\n"
                + "rl.once('line', () => process.exit(1));\n"
                + "process.stdout.write(JSON.stringify({id: 1, method: 'failure', params: {code: '" + code + "'}}) + '\\n');\n");
        request.put("cliEntry", worker.toString());
        var operation = store(true);
        operation.retire(mock(RuntimeBrokerService.class));
        guard.fence("tenant", "storage", 1, request.path("fenceOperationId").asText());
        var captureRequest = request.deepCopy();
        captureRequest.remove(List.of("migrationOperationId", "targetRoot", "stateDirectory"));
        captureRequest.put("operationId", request.path("captureOperationId").asText());
        new WorkspaceRecoveryStore(jdbc, manager, guard, null, "capture",
                captureRequest.toString().getBytes(StandardCharsets.UTF_8));
        // Protocol fixture: no claim of sealed file content; exercise the real verify failure RPC.
        // プロトコル用のフィクスチャ。封印済みファイルの内容を証明するものではなく、実際の検証失敗の
        // RPC を通す。
        new WorkspaceOperations(jdbc, "tenant").update(WorkspaceOperations.Kind.WORKSPACE_RECOVERY,
                request.path("captureOperationId").asText(), WorkspaceOperations.values("state", "SEALED", "manifest_digest", "0".repeat(64), "result_json", "{}"));
        assertThatThrownBy(() -> operation.verify(false)).isInstanceOfSatisfying(
                com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceRecoveryProtocol.RecoveryFailure.class, error -> {
                    assertThat(error.code).isEqualTo(code);
                    operation.failed(error.code);
                });
        String attempt = operation.inspect().path("verifyOperationId").asText();
        assertThat(operation.inspect().path("state").asText())
                .isEqualTo("source_drift".equals(code) ? "INVALIDATED" : "PREPARING");
        assertThat(operation.inspect().path("lastErrorCode").asText()).isEqualTo(code);
        assertThat(new WorkspaceOperations(jdbc, "tenant").find(WorkspaceOperations.Kind.WORKSPACE_RECOVERY, attempt, false).get("last_error_code")).isEqualTo(code);
        if (!"source_drift".equals(code)) {
            assertThatThrownBy(() -> operation.verify(false)).hasMessageContaining(code);
            assertThat(operation.inspect().path("verifyOperationId").asText()).isEqualTo(attempt);
        }
    }

    // 【補足】元データが GC で回収された（resource_collected）と報告されたら、移行は INVALIDATED になることを確認する。
    @Test
    void collectedSourceBytesInvalidateTheMigration() {
        var operation = store(true);
        assertThat(operation.inspect().path("state").asText()).isEqualTo("RETIRING");
        operation.failed("resource_collected");
        assertThat(operation.inspect().path("state").asText()).isEqualTo("INVALIDATED");
        assertThat(operation.inspect().path("lastErrorCode").asText()).isEqualTo("resource_collected");
    }

    // 【補足】検証成功時に、並行する別の試行が記録したエラーをクリアすることを検証する（競合の扱い）。
    // 1. キャプチャ操作を本物の手順（context → manifest 作成 → finish）で完了させる。
    // 2. 成功を返すワーカーは ready ファイルを書いた後、release ファイルが置かれるまで待機する（最大 10 秒）。
    //    これでテストが「検証の途中」に割り込める。
    // 3. 検証中に別インスタンス store(false) から failed(code) を記録し、lastErrorCode が付くことを確認。
    // 4. release で検証を完了させると、状態は promote ? COMPLETED : PREPARED、lastErrorCode は null に戻り、
    //    promote 時のみ mount_revision が 2 に上がる。
    // 5. 同じ verify の再実行は結果を変えない（冪等）。終了状態の後に failed を呼んでも状態は変わらない。
    // promote=true の場合は事前に一度 verify(false) で PREPARED にしてから昇格させる経路を試している。
    @ParameterizedTest
    @CsvSource({"false,recovery_read_failed", "true,recovery_read_failed",
            "false,migration_not_writable", "true,migration_not_writable"})
    void clearsCompetingAttemptErrorsOnSuccessfulVerification(boolean promote, String code) throws Exception {
        Process node = new ProcessBuilder("node", "-p", "process.execPath").start();
        try {
            assertThat(node.waitFor(10, TimeUnit.SECONDS)).isTrue();
            assertThat(node.exitValue()).isZero();
            request.put("nodeExecutable", Path.of(new String(node.getInputStream().readAllBytes(), StandardCharsets.UTF_8)
                    .trim()).toRealPath().toString());
        } finally {
            if (node.isAlive()) {
                node.destroyForcibly();
            }
        }
        Path ready = temp.resolve("worker-ready");
        Path release = temp.resolve("worker-release");
        Path worker = temp.resolve("successful-worker.cjs");
        request.put("cliEntry", worker.toString());
        var operation = store(true);
        operation.retire(mock(RuntimeBrokerService.class));
        guard.fence("tenant", "storage", 1, request.path("fenceOperationId").asText());
        Files.copy(source.resolve(".qwen-managed-storage.json"), target.resolve(".qwen-managed-storage.json"));
        var captureRequest = request.deepCopy();
        captureRequest.remove(List.of("migrationOperationId", "targetRoot", "stateDirectory"));
        captureRequest.put("operationId", request.path("captureOperationId").asText());
        var capture = new WorkspaceRecoveryStore(jdbc, manager, guard, null, "capture",
                captureRequest.toString().getBytes(StandardCharsets.UTF_8));
        var context = capture.call("context", JSON.createObjectNode());
        var manifest = JSON.createObjectNode().put("version", 1)
                .put("provider", "local-workspace-bundle/1").put("tenantId", "tenant").put("storageId", "storage")
                .put("captureOperationId", request.path("captureOperationId").asText()).put("activation", false);
        for (String name : List.of("fenceOperationId", "mountRevision")) {
            manifest.set(name, request.path(name));
        }
        for (String name : List.of("registration", "sourceDigest", "sessionCount")) {
            manifest.set(name, context.path(name));
        }
        for (String name : List.of("sessions", "assets")) {
            manifest.putObject(name)
                    .put("path", ".w1-recovery/" + name + ".ndjson").put("count", 0).put("byteLength", 0)
                    .put("digest", com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceRecoveryProtocol.hash(new byte[0]));
        }
        Path metadata = Files.createDirectories(temp.resolve("bundle/.w1-recovery"));
        byte[] bytes = manifest.toString().getBytes(StandardCharsets.UTF_8);
        Files.write(metadata.resolve("manifest.json"), bytes);
        var finish = JSON.createObjectNode().put("manifestDigest", com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceRecoveryProtocol.hash(bytes));
        finish.putObject("result").put("contentVerified", true).put("activation", false);
        capture.call("finish", finish);
        // Protocol fixture for the success boundary, not file-content verification.
        // 成功の境界を検証するプロトコル用フィクスチャ。ファイル内容の検証は対象外である。
        Files.writeString(worker, "const fs = require('node:fs');\n"
                + "const rl = require('node:readline').createInterface({input: process.stdin});\n"
                + "rl.once('line', line => {\n"
                + "  if (JSON.parse(line).error) process.exit(1);\n"
                + "  fs.writeFileSync(" + JSON.valueToTree(ready.toString()) + ", 'ready');\n"
                + "  const deadline = Date.now() + 10000;\n"
                + "  setInterval(() => {\n"
                + "    if (fs.existsSync(" + JSON.valueToTree(release.toString()) + ")) process.exit(0);\n"
                + "    if (Date.now() > deadline) process.exit(2);\n"
                + "  }, 10);\n"
                + "});\n"
                + "process.stdout.write(JSON.stringify({id: 1, method: 'finish', params: " + finish + "}) + '\\n');\n");
        if (promote) {
            Files.writeString(release, "release");
            operation.verify(false);
            Files.delete(release);
            Files.delete(ready);
        }
        try (var executor = Executors.newSingleThreadExecutor()) {
            var verified = executor.submit(() -> {
                operation.verify(promote);
                return operation.inspect();
            });
            try {
                await().atMost(10, TimeUnit.SECONDS).until(() -> Files.exists(ready));
                store(false).failed(code);
                assertThat(operation.inspect().path("lastErrorCode").asText()).isEqualTo(code);
                Files.writeString(release, "release");
                var receipt = verified.get(15, TimeUnit.SECONDS);
                assertThat(receipt.path("state").asText()).isEqualTo(promote ? "COMPLETED" : "PREPARED");
                assertThat(receipt.path("lastErrorCode").isNull()).isTrue();
                assertThat(receipt.path("result_json").path("contentVerified").asBoolean()).isTrue();
                assertThat(receipt.path("result_json").path("activation").asBoolean()).isFalse();
                assertThat(jdbc.queryForObject("SELECT mount_revision FROM ma_storage_owner WHERE physical_id = (SELECT physical_id FROM ma_storage WHERE tenant_id = ? AND storage_id = ?)", Long.class, "tenant", "storage"))
                        .isEqualTo(promote ? 2 : 1);
                operation.verify(promote);
                assertThat(operation.inspect()).isEqualTo(receipt);
                if (!promote) {
                    operation.abort();
                }
                var terminal = operation.inspect();
                operation.failed("source_drift");
                assertThat(operation.inspect()).isEqualTo(terminal);
            } finally {
                Files.writeString(release, "release");
            }
        }
    }

    // 【補足】移行ストアとランタイムブローカー（JdbcRuntimeBindingRepository）が同じフェンス情報を共有することを検証する。
    // - 新規作成時はフェンス設置で gmt_modified が更新されるが、同じリクエストの再実行では更新しない（冪等）。
    // - フェンス中はブローカーから同ストレージの新しいランタイム作成が workspace_migrating で拒否され、別ストレージは作成可能。
    // - abort 後は両方からフェンスが消え、その後ブローカー側が独自のフェンスを立てれば移行側の受付確認もそれを尊重する。
    @Test
    void sharesFenceOwnershipWithTheJdbcBrokerAndClearsBothReaders() {
        var bindings = new JdbcRuntimeBindingRepository(jdbc.getDataSource(),
                new AesGcmSecretProtector("test", new byte[32]));
        jdbc.update("UPDATE ma_storage SET gmt_modified = 1");
        var operation = new WorkspaceMigrationStore(jdbc, manager, guard, bindings,
                request.toString().getBytes(StandardCharsets.UTF_8), true, new com.alibaba.qwen.code.managedagent.adapters.workspace.LocalRecoveryWorker());
        assertThat(jdbc.queryForObject("SELECT gmt_modified FROM ma_storage", Long.class)).isGreaterThan(1);
        jdbc.update("UPDATE ma_storage SET gmt_modified = 1");
        new WorkspaceMigrationStore(jdbc, manager, guard, bindings,
                request.toString().getBytes(StandardCharsets.UTF_8), true, new com.alibaba.qwen.code.managedagent.adapters.workspace.LocalRecoveryWorker());
        assertThat(jdbc.queryForObject("SELECT gmt_modified FROM ma_storage", Long.class)).isEqualTo(1);
        String id = request.path("migrationOperationId").asText();
        assertThat(bindings.isStorageFenced("tenant", "storage", id)).isTrue();
        var scope = new RuntimeScope("tenant", "workspace", "1", source.toString(),
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "session");
        assertThatThrownBy(() -> bindings.findOrCreate(
                new RuntimeProvisionRequest(scope, "session", "local-process", "storage")))
                .isInstanceOfSatisfying(RuntimeBrokerException.class,
                        error -> assertThat(error.getCode()).isEqualTo("workspace_migrating"));
        assertThat(bindings.findOrCreate(
                new RuntimeProvisionRequest(scope, "other", "local-process", "other-storage"))).isNotNull();
        operation.retire(mock(RuntimeBrokerService.class));
        guard.fence("tenant", "storage", 1, request.path("fenceOperationId").asText());
        operation.abort();
        assertThat(bindings.isStorageFenced("tenant", "storage", null)).isFalse();
        assertThat(WorkspaceMigrationAdmission.owner(jdbc, "tenant", "storage")).isNull();
        bindings.requestStorageFence("tenant", "storage", "broker-fence");
        assertThat(WorkspaceMigrationAdmission.owner(jdbc, "tenant", "storage")).isEqualTo("broker-fence");
        assertThatThrownBy(() -> WorkspaceMigrationAdmission.requireOpen(jdbc, "tenant", "storage"))
                .isInstanceOfSatisfying(RuntimeBrokerException.class,
                        error -> assertThat(error.getCode()).isEqualTo("workspace_unavailable"));
    }

    // 【補足】version が int 範囲を超える巨大値（2^32 + 1）だと、切り捨てで 1 と誤解釈しないよう invalid_request で拒否することを確認する。
    @Test
    void rejectsAnOversizedProtocolVersionBeforeInstallingAnyFence() {
        request.put("version", 4_294_967_297L);
        assertThatThrownBy(() -> store(true)).hasMessageContaining("invalid_request");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_operation WHERE operation_kind = 'STORAGE_MIGRATION'", Long.class)).isZero();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage WHERE fence_operation_id IS NOT NULL", Long.class)).isZero();
    }

    // Rename settles synchronously and never creates a delivery row, so the
    // migration idle gate no longer counts title deliveries: even a legacy
    // unfinished RENAME row holds nothing and the move reaches the source
    // check, which this bare Session fails.
    // 名前変更は同期的に確定し配送行を作らないため、移行時のアイドル判定はタイトル配送を数えなくなっ
    // た。旧形式の未完了 RENAME 行でも何も保持しない。移動は元データの検査まで進み、この最小構成の
    // セッションではそこで失敗する。
    // 【補足】どの状態の RENAME 操作が残っていても移行を止めず、エラーは元データ検査の source_drift になることを確認する。
    @ParameterizedTest
    @ValueSource(strings = {"PENDING", "RUNNING", "RECOVERY_BLOCKED", "COMPLETED", "SUPERSEDED", "FAILED"})
    void aTitleDeliveryNeverHoldsTheMigration(String state) {
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, status, gmt_create, gmt_modified,"
                + " workspace_id, workspace_generation, workspace_storage_id, cwd_relative, context_config_ref,"
                + " context_revision, workspace_config_ref, workspace_policy_ref)"
                + " VALUES ('tenant', 'session', 'qwen-code', 'ACTIVE', 1, 1, 'workspace', 1, 'storage', '.', ?, 1, ?, ?)",
                WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, WorkspaceExecutionProfile.CONFIG_REF,
                WorkspaceExecutionProfile.POLICY_REF);
        // The idle gate joins ma_session on is_publication_retention_registered
        // = 1; without registering the root the join is false for every state
        // and the assertion below would hold vacuously.
        // アイドル判定は is_publication_retention_registered = 1 を条件に ma_session を結合する。
        // ルートを登録しなければすべての状態で結合条件が偽になり、以下の検査が実際の条件を試さず通って
        // しまう。
        jdbc.update("UPDATE ma_session SET is_publication_retention_registered = 1"
                + " WHERE tenant_id = 'tenant' AND session_id = 'session'");
        jdbc.update("INSERT INTO ma_operation (operation_ref, scope_kind, scope_id, operation_kind, operation_id, tenant_id, session_id,"
                + " target_kind, target_id, request_digest, request_json, state, phase, delivery_state, available_at, gmt_create, gmt_modified)"
                + " VALUES (?, 'SESSION', ?, 'RENAME', 'rename:1', 'tenant', 'session', 'SESSION', ?, 'digest', '{}', ?, 'SUBMITTED', ?, 0, 1, 1)",
                ManagedIdentityRefs.operationRef("RENAME", "tenant", "SESSION", "session", "session", "rename:1"), "session", "session", state, state);
        assertThatThrownBy(() -> store(true)).hasMessageContaining("source_drift")
                .hasMessageNotContaining("migration_work_unsettled");
    }

    // Turn admission orders on the storage's fence row, not the tenant guard, so
    // the idle check must see a Turn committed after the caller's snapshot was
    // taken but before the migration locked that row.
    // ターンの受付はテナントガードでなくストレージのフェンス行で順序付ける。そのためアイドル検査は、
    // 呼び出し元のスナップショット取得後、移行側がこの行をロックする前にコミットしたターンも検出する
    // 必要がある。
    // 【補足】手順: 外側の REPEATABLE READ トランザクションで ma_turn を 0 件と読みスナップショットを固定 →
    // 別接続でターンを自動コミット挿入（外側からは依然 0 件に見える）→ 同じトランザクション内で移行を開始すると
    // migration_work_unsettled で拒否され、フェンスも残らない。
    @Test
    void theIdleCheckSeesATurnCommittedAfterTheTransactionSnapshot() {
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, status, gmt_create, gmt_modified,"
                + " workspace_id, workspace_generation, workspace_storage_id, cwd_relative, context_config_ref,"
                + " context_revision, workspace_config_ref, workspace_policy_ref)"
                + " VALUES ('tenant', 'session', 'qwen-code', 'ACTIVE', 1, 1, 'workspace', 1, 'storage', '.', ?, 1, ?, ?)",
                WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, WorkspaceExecutionProfile.CONFIG_REF,
                WorkspaceExecutionProfile.POLICY_REF);
        var outer = new org.springframework.transaction.support.TransactionTemplate(manager);
        outer.setIsolationLevel(org.springframework.transaction.TransactionDefinition.ISOLATION_REPEATABLE_READ);
        assertThatThrownBy(() -> outer.executeWithoutResult(status -> {
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_turn", Long.class)).isZero();
            try (var connection = java.util.Objects.requireNonNull(jdbc.getDataSource()).getConnection()) {
                connection.setAutoCommit(true);
                new JdbcTemplate(new org.springframework.jdbc.datasource.SingleConnectionDataSource(connection, true))
                        .update("INSERT INTO ma_turn (tenant_id, session_id, turn_id, prompt_id, input_json, payload_digest,"
                                + " status, is_submission_attempted, gmt_create, gmt_modified, version)"
                                + " VALUES ('tenant', 'session', 'turn-1', 'prompt-1', '[]', 'd', 'ACCEPTED', FALSE, 1, 1, 1)");
            } catch (java.sql.SQLException error) {
                throw new IllegalStateException(error);
            }
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_turn", Long.class)).isZero();
            store(true);
        })).hasMessageContaining("migration_work_unsettled");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage WHERE fence_operation_id IS NOT NULL", Long.class)).isZero();
    }

    // D7-2: a parked task cancel holds no lifecycle hostage, yet its
    // acceptance is unknown and its task may still use this storage, so a
    // migration waits until the reconciler settles it.
    // D7-2。保留中のタスクキャンセルはライフサイクル操作を妨げないが、受付の成否は不明でタスクがまだ
    // このストレージを使っている可能性がある。移行は照合処理が確定するまで待つ。
    @Test
    void refusesAStorageWithAParkedTaskCancelUntilItSettles() {
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, status, gmt_create, gmt_modified,"
                + " workspace_id, workspace_generation, workspace_storage_id, cwd_relative, context_config_ref,"
                + " context_revision, workspace_config_ref, workspace_policy_ref)"
                + " VALUES ('tenant', 'session', 'qwen-code', 'ACTIVE', 1, 1, 'workspace', 1, 'storage', '.', ?, 1, ?, ?)",
                WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, WorkspaceExecutionProfile.CONFIG_REF,
                WorkspaceExecutionProfile.POLICY_REF);
        jdbc.update("UPDATE ma_session SET is_publication_retention_registered = 1"
                + " WHERE tenant_id = 'tenant' AND session_id = 'session'");
        jdbc.update("INSERT INTO ma_operation (operation_ref, scope_kind, scope_id, operation_kind, operation_id, tenant_id, session_id,"
                + " target_kind, target_id, request_digest, request_json, state, phase, delivery_state, failure_code, available_at, gmt_create, gmt_modified)"
                + " VALUES (?, 'SESSION', ?, 'TASK_CANCEL', 'op_cancel', 'tenant', 'session', 'SESSION', ?, 'digest', '{}', 'RECOVERY_BLOCKED',"
                + " 'RECOVERY_BLOCKED', 'BLOCKED', 'task_cancel_unconfirmed', 0, 1, 1)",
                ManagedIdentityRefs.operationRef("TASK_CANCEL", "tenant", "SESSION", "session", "session", "op_cancel"), "session", "session");
        assertThatThrownBy(() -> store(true)).hasMessageContaining("migration_work_unsettled");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_operation WHERE operation_kind = 'STORAGE_MIGRATION'", Long.class)).isZero();
        // Settled, it no longer holds the move: the migration gets past its
        // idle check to the source check, which this bare Session fails.
        // 確定後は移動を止めない。移行はアイドル検査を通って元データの検査に届き、この最小構成の
        // セッションではそこで失敗する。
        jdbc.update("UPDATE ma_operation SET state = 'FAILED', phase = 'FAILED', failure_code = 'task_already_settled'"
                + " WHERE operation_kind = 'TASK_CANCEL'");
        assertThatThrownBy(() -> store(true)).hasMessageContaining("source_drift")
                .hasMessageNotContaining("migration_work_unsettled");
    }

    // 【補足】セッションに保存されたワークスペース構成の記述子（config_ref など）が現在の定義と食い違う（drift）場合、
    // 移行開始前に IllegalStateException で拒否することを検証する。セッション束縛の読み取りには通常経路の
    // ManagedAgentStore.readBinding を再利用しており、ワークスペース列がすべて NULL なら束縛なし（null）と読まれることも確認する。
    @Test
    void rejectsDescriptorDriftBeforeRetirementAndReusesTheNormalBindingReader() {
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, status, gmt_create, gmt_modified,"
                + " workspace_id, workspace_generation, workspace_storage_id, cwd_relative, context_config_ref,"
                + " context_revision, workspace_config_ref, workspace_policy_ref)"
                + " VALUES ('tenant', 'session', 'qwen-code', 'ACTIVE', 1, 1, 'workspace', 1, 'storage', '.', ?, 1, ?, ?)",
                WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, WorkspaceExecutionProfile.CONFIG_REF,
                WorkspaceExecutionProfile.POLICY_REF);
        ManagedReceipts.insertCreation(jdbc, "tenant", "owner".getBytes(StandardCharsets.UTF_8), "create", "sha256:test", "session", null, 1);
        jdbc.update("INSERT INTO ma_event_stream (tenant_id, session_id, stream_kind, stream_id, gmt_modified) VALUES (?, ?, 'SESSION', ?, 1)", "tenant", "session", new byte[0]);
        assertThat(jdbc.query("SELECT " + ManagedSchemaProjection.SESSION.columns() + " FROM ma_session", (row, index) -> ManagedAgentStore.readBinding(row))
                .getFirst().getStorageId()).isEqualTo("storage");
        assertThatThrownBy(() -> store(true)).hasMessageContaining("migration_member_uninitialized");
        jdbc.update("UPDATE ma_session SET workspace_config_ref = 'changed'");
        assertThatThrownBy(() -> store(true)).isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("Persisted Workspace configuration descriptor changed");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_operation WHERE operation_kind = 'STORAGE_MIGRATION'", Long.class)).isZero();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage WHERE fence_operation_id IS NOT NULL", Long.class)).isZero();
        jdbc.update("UPDATE ma_session SET workspace_id = NULL, workspace_generation = NULL,"
                + " workspace_storage_id = NULL, cwd_relative = NULL, context_config_ref = NULL, context_revision = NULL,"
                + " workspace_config_ref = NULL, workspace_policy_ref = NULL");
        assertThat(jdbc.query("SELECT " + ManagedSchemaProjection.SESSION.columns() + " FROM ma_session", (row, index) -> ManagedAgentStore.readBinding(row))
                .getFirst()).isNull();
    }

    // 【補足】フェンスの永続化と abort の条件を検証する。
    // - 移行開始は公開のセッション CLOSE を伴わず（HARNESS の head 行を作らない）、受付だけを止める。
    // - RETIRED になっても、ストレージ側のフェンス（guard.fence）が立つまでは abort できない。
    // - フェンス後は abort が成功し、2 回呼んでも問題ない（冪等）。abort 後もストレージはフェンス状態のままで、
    //   restoreOriginal で元に戻すのは運用者の明示操作。移行が終わる前に元ストレージを戻すことはできない。
    @Test
    void persistsFenceWithoutPublicCloseAndAbortsOnlyAfterStorageIsFenced() {
        var operation = store(true);
        assertThat(operation.inspect().path("state").asText()).isEqualTo("RETIRING");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_head WHERE head_kind = 'HARNESS'", Long.class)).isZero();
        assertThatThrownBy(() -> WorkspaceMigrationAdmission.requireOpen(jdbc, "tenant", "storage"));
        operation.retire(mock(RuntimeBrokerService.class));
        assertThat(operation.inspect().path("state").asText()).isEqualTo("RETIRED");
        assertThatThrownBy(operation::abort);
        guard.fence("tenant", "storage", 1, request.path("fenceOperationId").asText());
        assertThatThrownBy(() -> guard.restoreOriginal("tenant", "storage", 1, request.path("fenceOperationId").asText()));
        operation.abort();
        operation.abort();
        assertThat(operation.inspect().path("state").asText()).isEqualTo("ABORTED");
        assertThat(guard.inspect("tenant", "storage")).contains("state=fenced revision=1");
        guard.restoreOriginal("tenant", "storage", 1, request.path("fenceOperationId").asText());
    }

    // 【補足】子ワークスペース（サブエージェント用に git で分岐した作業領域）が ready や applied（マージ済みだが後片付け前）の間は
    // 移行を拒否し、conflicted（終了扱い）になれば移行を開始できることを確認する。
    @Test
    void refusesAStorageWhoseChildWorkspaceIsStillOpen() {
        jdbc.update("INSERT INTO ma_workspace (tenant_id, parent_session_id, child_run_id,"
                + " child_workspace_id, workspace_id, workspace_generation, storage_id, parent_cwd_relative,"
                + " workspace_kind, child_state, parent_workspace_id, display_name, config_ref, policy_ref, state, gmt_create, gmt_modified) VALUES ('tenant', 'parent', 'run', ?, ?, 1,"
                + " 'storage', '.', 'CHILD_GIT', 'ready', 'workspace', 'Child', 'config', 'policy', 'ACTIVE', 0, 0)", "0".repeat(32), "0".repeat(32));
        assertThatThrownBy(() -> store(true)).hasMessageContaining("migration_work_unsettled");
        // A landed merge still owes its cleanup.
        // マージが成立しても後片付けはまだ必要である。
        jdbc.update("UPDATE ma_workspace SET child_state = 'applied' WHERE child_workspace_id = ?",
                "0".repeat(32));
        assertThatThrownBy(() -> store(true)).hasMessageContaining("migration_work_unsettled");
        jdbc.update("UPDATE ma_workspace SET child_state = 'conflicted' WHERE child_workspace_id = ?",
                "0".repeat(32));
        assertThat(store(true).inspect().path("state").asText()).isEqualTo("RETIRING");
    }

    // 【補足】同じ操作 ID で内容が違うリクエストは operation_conflict、別の操作 ID で同じストレージを移行しようとすると
    // migration_conflict で拒否され、操作行は 1 件のままであることを確認する（二重移行の防止）。
    @Test
    void rejectsChangedRequestAndConcurrentStorageOwner() {
        store(true);
        request.put("targetRoot", temp.resolve("another").toString());
        assertThatThrownBy(() -> store(true)).hasMessageContaining("operation_conflict");
        request.put("migrationOperationId", UUID.randomUUID().toString());
        assertThatThrownBy(() -> store(true)).hasMessageContaining("migration_conflict");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_operation WHERE operation_kind = 'STORAGE_MIGRATION'", Long.class)).isEqualTo(1);
    }

    // 【補足】移行先の識別情報が読めなくなったとき、verify はサービスの拒否コード workspace_unavailable をそのまま伝え、
    // 状態は RETIRED に留まって lastErrorCode に記録されることを確認する（別のコードに変換して原因を隠さない）。
    @Test
    void preservesTheServiceRefusalCodeWhenMountIdentityBecomesUnreadable() throws Exception {
        var operation = store(true);
        operation.retire(mock(RuntimeBrokerService.class));
        guard.fence("tenant", "storage", 1, request.path("fenceOperationId").asText());
        unreadableIdentity = target;
        assertThatThrownBy(() -> operation.verify(false)).isInstanceOfSatisfying(RuntimeBrokerException.class,
                error -> {
                    assertThat(error.getCode()).isEqualTo("workspace_unavailable");
                    assertThat(com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceRecoveryProtocol.errorCode(error)).isEqualTo("workspace_unavailable");
                    operation.failed(com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceRecoveryProtocol.errorCode(error));
                });
        assertThat(operation.inspect().path("state").asText()).isEqualTo("RETIRED");
        assertThat(operation.inspect().path("lastErrorCode").asText()).isEqualTo("workspace_unavailable");
    }

    // 【補足】移行先へのマーカーファイル公開と昇格（promote）を検証する。
    // 1. 一時ファイルは移行先ディレクトリ直下に作られる。書きかけ（マーカーの前半だけ）の一時ファイルは discard で削除できるが、
    //    マーカーと無関係な内容の一時ファイルは削除を拒否する（他者のファイルを消さない）。
    // 2. publishMigrationMarker は 2 回呼んでも同じ結果（冪等）で、移行元のマーカーは変更しない。
    // 3. promoteMigration で mount_revision がちょうど 1 上がり、2 回目の昇格は拒否される。
    @Test
    void publishesOnlyThePinnedTargetMarkerAndPromotesOneHigherRevision() throws Exception {
        var operation = store(true);
        operation.retire(mock(RuntimeBrokerService.class));
        guard.fence("tenant", "storage", 1, request.path("fenceOperationId").asText());
        var original = guard.recoveryRegistration("tenant", "storage", 1, request.path("fenceOperationId").asText());
        Files.copy(source.resolve(".qwen-managed-storage.json"), target.resolve(".qwen-managed-storage.json"));
        var identity = guard.migrationIdentity(target);
        var registration = UUID.randomUUID().toString();
        byte[] marker = guard.migrationMarker("tenant", "storage", identity, registration);
        Path temporary = WorkspaceStorageGuard.migrationTemporary(target, request.path("migrationOperationId").asText());
        assertThat(temporary.getParent()).isEqualTo(target);
        Files.write(temporary, java.util.Arrays.copyOf(marker, marker.length / 2));
        guard.discardMigrationTemporary(target, marker, request.path("migrationOperationId").asText());
        assertThat(temporary).doesNotExist();
        Files.writeString(temporary, "conflicting object");
        assertThatThrownBy(() -> guard.discardMigrationTemporary(target, marker, request.path("migrationOperationId").asText()));
        assertThat(Files.readString(temporary)).isEqualTo("conflicting object");
        Files.delete(temporary);
        guard.publishMigrationMarker(target, marker, original, request.path("migrationOperationId").asText());
        guard.publishMigrationMarker(target, marker, original, request.path("migrationOperationId").asText());
        assertThat(Files.readAllBytes(target.resolve(".qwen-managed-storage.json"))).isEqualTo(marker);
        assertThat(Files.readString(source.resolve(".qwen-managed-storage.json"))).contains(source.toString());
        guard.promoteMigration(original, identity, registration, request.path("migrationOperationId").asText());
        assertThat(jdbc.queryForObject("SELECT mount_revision FROM ma_storage_owner WHERE physical_id = (SELECT physical_id FROM ma_storage WHERE tenant_id = ? AND storage_id = ?)", Long.class, "tenant", "storage")).isEqualTo(2);
        assertThatThrownBy(() -> guard.promoteMigration(original, identity, registration, request.path("migrationOperationId").asText()));
    }
}
