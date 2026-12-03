package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.provisioning.external.ExternalWorkspaceProvisioner;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalRuntimeClient;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalWorkspaceRecoveryGateway;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;

import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicInteger;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.mock;

// 【補足】このファイルの役割: ExternalWorkspaceRetirementService（外部ワークスペースを実行していた
// 「失われたワーカー（lost worker）」のランタイム紐付けを、運用者が安全に廃止（retire）するサービス）のテスト。
// 典型的な状況: 外部プロバイダー上のサンドボックスが消えて紐付けが RECOVERY_BLOCKED のまま止まっている。
// 運用者はプロバイダーから「確かに終了した」という証明（TerminationProof）を得て retire を呼び、
// 紐付けを RELEASED にしてストレージの保持者（holder）を解放する。その後 resume で次の世代の紐付けを作れるようにする。
// 安全条件: 未完了のツール実行・稼働中のランタイムセッション・別の紐付けの保持・保守中・未確定のターンや
// ジャーナル・保留中の操作などが 1 つでもあれば 409 external_workspace_retirement_blocked で拒否し、DB を一切変えない。
// 逆に、終了済みの記録（成功した操作・確定したチャネル受付・完了した子リレー・回収済みの削除セッション）は
// 廃止を妨げてはならない（永久に廃止できなくなるため）。
// H2 インメモリ DB 上に本物のリポジトリ群を組み、外部ランタイムのクライアントだけをモックにしている。
class ExternalWorkspaceRetirementServiceTest {
    private ManagedSchemaJdbcTemplate jdbc;
    private JdbcRuntimeBindingRepository bindings;
    private JdbcRuntimeSessionRepository sessions;
    private JdbcToolExecutionRepository executions;
    private JdbcWorkspaceExecutionStore ownership;
    private ExternalWorkspaceProvisioner provider;
    private RuntimeBindingRecord original;
    private RuntimeProvisionRequest placement;
    private ExternalWorkspaceRetirementService service;
    private ExternalWorkspaceRetirementService.Request request;

    // 【補足】準備の流れ:
    // 1. 一時（ephemeral）外部ワークスペース "workspace" を登録・実体化し、そこに属するセッションを 3 件作る。
    // 2. ランタイム紐付けを作成し、外部プロビジョナーでリソースを確保した後、RECOVERY_BLOCKED（ワーカー喪失）状態にする。
    // 3. 廃止サービスを組み立てる。終了の最終確認（validateTerminalOriginal）は本物のプロビジョナーに委ねる。
    // 4. 廃止要求 request は (テナント, 実行者, ワークスペース, 世代, 紐付け ID, 紐付けの世代, 期待バージョン, 廃止 ID)。
    @BeforeEach
    void setUp() throws Exception {
        var source = new DriverManagerDataSource("jdbc:h2:mem:external-retirement-" + UUID.randomUUID()
                + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1", "sa", "");
        ManagedSchema.initialize(source);
        jdbc = new ManagedSchemaJdbcTemplate(source);
        var manager = new DataSourceTransactionManager(source);
        var registration = new ExternalStorageRegistrationStore(jdbc, manager);
        new ExternalWorkspaceRegistrationService(registration, new ExternalWorkspaceMaterializationStore(jdbc, manager))
                .ensureEphemeralRegistered("tenant", "owner", "register", new EphemeralWorkspaceRegistration(
                        "provider", "workspace", "/var/lib/managed-workspace", 1), "Personal");
        for (String id : List.of("user-session", "empty-probe", "completed-turn-session")) {
            jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, title, gmt_create, gmt_modified, workspace_id,"
                    + " workspace_generation, workspace_storage_id, cwd_relative, context_config_ref, context_revision,"
                    + " workspace_config_ref, workspace_policy_ref, tool_profile, creator_actor_key)"
                    + " VALUES ('tenant', ?, 'qwen-code', ?, 1, 1, 'workspace', 1, 'workspace', '.', ?, 1, ?, ?, ?, ?)",
                    id, id, WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, WorkspaceExecutionProfile.CONFIG_REF,
                    WorkspaceExecutionProfile.POLICY_REF, "hosted-workspace-external-files/1", com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry.actorKey("tenant", "owner"));
        }
        bindings = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32]));
        sessions = new JdbcRuntimeSessionRepository(source);
        executions = new JdbcToolExecutionRepository(source);
        ownership = new JdbcWorkspaceExecutionStore(jdbc, manager);
        placement = new RuntimeProvisionRequest(new RuntimeScope("tenant", "workspace", "1", "/var/lib/managed-workspace",
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "workspace"), null, "external-workspace", "workspace");
        original = bindings.findOrCreate(placement);
        original = bindings.claimOperation(original.getBindingId(), "initial", Duration.ofMinutes(1));
        provider = new ExternalWorkspaceProvisioner(mock(ExternalRuntimeClient.class), registration, "provider", Duration.ofSeconds(1));
        var handle = provider.ensureResource(placement, original.getProvisionSeed(), null).toCompletableFuture().get();
        original = bindings.compareAndSet(original, original.withResourceHandle(handle, Instant.now())
                .withState(RuntimeBindingRecord.State.RECOVERY_BLOCKED, null, Instant.now()));
        original = bindings.releaseOperation(original.getBindingId(), "initial", original.getOperationGeneration());
        var recoveryGateway = mock(ExternalWorkspaceRecoveryGateway.class);
        doAnswer(invocation -> {
            provider.validateTerminalOriginal(invocation.getArgument(0));
            return null;
        })
                .when(recoveryGateway).validateExternalTerminalOriginal(any());
        service = new ExternalWorkspaceRetirementService(jdbc, manager, bindings, registration,
                new JdbcManagedWorkspaceRegistry(jdbc), recoveryGateway, new ObjectMapper().findAndRegisterModules());
        request = new ExternalWorkspaceRetirementService.Request("tenant", "owner", "workspace", 1,
                original.getBindingId(), original.getGeneration(), original.getVersion(), UUID.randomUUID().toString());
    }

    @AfterEach
    void close() {
        if (provider != null) {
            provider.close();
        }
    }

    // 【補足】プロバイダーが「サンドボックスは Terminated（終了済み）」と答えたことを表す証明を作るヘルパー。
    // 本番では運用者が外部プラットフォームに問い合わせて得る情報（監査 ID・ダイジェスト付き）。
    private ExternalWorkspaceRetirementService.TerminationProof terminated(ExternalWorkspaceRetirementService.Identity identity) {
        return new ExternalWorkspaceRetirementService.TerminationProof(identity, "sandbox-original", "Terminated",
                Instant.now(), "audit-original", "a".repeat(64));
    }

    // 【補足】廃止しても利用者のセッションは ACTIVE のまま（ワークスペースは DRAINING）。同じ要求の再実行は
    // プロバイダーに再問い合わせせず最初の結果を返す。resume 後に次世代の紐付けができても、古い廃止要求の
    // 再実行がその新しい紐付けを廃止することはない。
    @Test
    void preservesActiveSessionsAndMakesRetirementReplayIndependentOfNextGeneration() {
        var first = service.retire(request, this::terminated);
        assertThat(first.resumed()).isFalse();
        assertThat(first.state()).isEqualTo("RELEASED");
        assertThat(jdbc.queryForList("SELECT status FROM ma_session ORDER BY session_id", String.class))
                .containsExactly("ACTIVE", "ACTIVE", "ACTIVE");
        assertThat(jdbc.queryForObject("SELECT state FROM ma_workspace", String.class)).isEqualTo("DRAINING");
        assertThat(service.retire(request, ignored -> { throw new AssertionError("No repeated provider observation"); })).isEqualTo(first);
        var resumed = service.resume(request, first.proofDigest());
        assertThat(resumed.resumed()).isTrue();
        var next = bindings.findOrCreate(placement);
        assertThat(next.getGeneration()).isEqualTo(original.getGeneration() + 1);
        assertThat(service.retire(request, ignored -> { throw new AssertionError("Do not retire the replacement"); })).isEqualTo(resumed);
        assertThat(service.resume(request, first.proofDigest())).isEqualTo(resumed);
        assertThat(bindings.findActive(placement).getBindingId()).isEqualTo(next.getBindingId());
    }

    // 【補足】一度 READY になり、ツール実行も完了・ランタイムセッションも解放済み、ストレージ保持者がこの紐付けを
    // 正確に指している、という履歴のある状態からの廃止。紐付けは RELEASED、保持者関連の列はすべて NULL に戻り、
    // マウント情報など保持者以外の列は変わらない。プロバイダーへの観測は 1 回だけで、再実行や resume 後も増えない。
    @Test
    void readyHistoryWithSettledToolReleasedSessionAndExactHolderRetiresOnce() {
        var observations = new AtomicInteger();
        makeReady();
        var runtime = claimExactHolder(runtimeSession(RuntimeSessionRecord.State.READY));
        settleTool(runtime);
        var owner = jdbc.queryForMap("SELECT * FROM ma_storage_owner");
        assertThat(owner.get("holder_id")).isNotNull();
        assertThat(owner.get("binding_id")).isEqualTo(original.getBindingId());
        assertThat(owner.get("runtime_generation")).isEqualTo(original.getGeneration());

        var first = service.retire(request, identity -> {
            observations.incrementAndGet();
            return terminated(identity);
        });

        assertThat(first.state()).isEqualTo("RELEASED");
        assertThat(first.resumed()).isFalse();
        assertThat(bindings.findById(original.getBindingId()).getState())
                .isEqualTo(RuntimeBindingRecord.State.RELEASED);
        assertThat(jdbc.queryForMap("SELECT holder_id, binding_id, runtime_generation, runtime_session_id"
                + " FROM ma_storage_owner").values()).containsOnlyNulls();
        assertThat(jdbc.queryForMap("SELECT tenant_id, storage_id, physical_id, mount_root, mount_revision"
                + " FROM ma_storage_owner")).isEqualTo(Map.of(
                        "tenant_id", owner.get("tenant_id"),
                        "storage_id", owner.get("storage_id"),
                        "physical_id", owner.get("physical_id"),
                        "mount_root", owner.get("mount_root"),
                        "mount_revision", owner.get("mount_revision")));
        assertThat(executions.findByIdempotencyKey("tool-key").getState())
                .isEqualTo(ToolExecutionRecord.State.SETTLED);
        assertThat(sessions.findById(placement.getScope(), runtime.getRuntimeSessionId()).getState())
                .isEqualTo(RuntimeSessionRecord.State.RELEASED);
        assertThat(jdbc.queryForList("SELECT status FROM ma_session ORDER BY session_id", String.class))
                .containsExactly("ACTIVE", "ACTIVE", "ACTIVE");

        assertThat(service.retire(request, identity -> {
            throw new AssertionError("A committed retirement must not observe the platform again");
        })).isEqualTo(first);
        assertThat(observations).hasValue(1);
        var resumed = service.resume(request, first.proofDigest());
        assertThat(resumed.resumed()).isTrue();
        var next = bindings.findOrCreate(placement);
        assertThat(next.getGeneration()).isEqualTo(original.getGeneration() + 1);
        assertThat(next.getBindingId()).isNotEqualTo(original.getBindingId());
        assertThat(bindings.findActive(placement).getBindingId()).isEqualTo(next.getBindingId());
        assertThat(service.retire(request, identity -> {
            throw new AssertionError("The old retirement must not retire its replacement");
        })).isEqualTo(resumed);
        assertThat(observations).hasValue(1);
    }

    // 【補足】未完了（PREPARED）のツール実行があれば拒否し、関連テーブルの内容（durableState）が完全に不変であること。
    @Test
    void nonterminalToolPreventsEveryRetirementWrite() {
        makeReady();
        var runtime = claimExactHolder(runtimeSession(RuntimeSessionRecord.State.READY));
        var prepared = executions.findOrCreate(preparedTool(runtime));
        var before = durableState();
        var observations = new AtomicInteger();

        assertThatThrownBy(() -> service.retire(request, identity -> {
            observations.incrementAndGet();
            return terminated(identity);
        })).isInstanceOf(RuntimeBrokerException.class)
                .hasFieldOrPropertyWithValue("statusCode", 409)
                .hasFieldOrPropertyWithValue("code", "external_workspace_retirement_blocked");

        assertThat(durableState()).isEqualTo(before);
        assertThat(executions.findByIdempotencyKey(prepared.getIdempotencyKey()).getState())
                .isEqualTo(ToolExecutionRecord.State.PREPARED);
        assertThat(service.inspect(request)).isNull();
        assertThat(observations).hasValue(1);
    }

    // 【補足】まだ READY のランタイムセッションが残っていれば拒否し、何も書き換えない。
    @Test
    void nonterminalRuntimeSessionPreventsEveryRetirementWrite() {
        makeReady();
        claimExactHolder(runtimeSession(RuntimeSessionRecord.State.READY));
        var active = sessions.findOrCreate(new RuntimeSessionRecord(new RuntimeSession(
                "empty-probe", "active-runtime-child", "bootstrap", placement.getScope()),
                original.getBindingId(), original.getGeneration(),
                RuntimeSessionRecord.State.ACQUIRING, 0, Instant.now()));
        active = sessions.compareAndSet(active, active.withState(
                RuntimeSessionRecord.State.READY, Instant.now()));
        var activeId = active.getRuntimeSessionId();
        var before = durableState();

        assertThatThrownBy(() -> service.retire(request, this::terminated))
                .isInstanceOf(RuntimeBrokerException.class)
                .hasFieldOrPropertyWithValue("statusCode", 409)
                .hasFieldOrPropertyWithValue("code", "external_workspace_retirement_blocked");

        assertThat(durableState()).isEqualTo(before);
        assertThat(sessions.findById(placement.getScope(), activeId).getState())
                .isEqualTo(RuntimeSessionRecord.State.READY);
        assertThat(service.inspect(request)).isNull();
    }

    // 【補足】ストレージの保持者が別の紐付け（competing-binding）を指している場合、それを消したり廃止したりしない。
    @Test
    void holderForACompetingBindingIsNeitherClearedNorRetired() {
        makeReady();
        claimExactHolder(runtimeSession(RuntimeSessionRecord.State.READY));
        jdbc.update("UPDATE ma_storage_owner SET binding_id = ?, runtime_generation = ?",
                "competing-binding", original.getGeneration());
        var before = durableState();

        assertThatThrownBy(() -> service.retire(request, this::terminated))
                .isInstanceOf(RuntimeBrokerException.class)
                .hasFieldOrPropertyWithValue("statusCode", 409)
                .hasFieldOrPropertyWithValue("code", "external_workspace_retirement_blocked");

        assertThat(durableState()).isEqualTo(before);
        assertThat(service.inspect(request)).isNull();
    }

    // 【補足】保守作業（maintenance_id）がストレージを押さえている間は廃止しない。
    @Test
    void maintenanceHolderPreventsEveryRetirementWrite() {
        makeReady();
        claimExactHolder(runtimeSession(RuntimeSessionRecord.State.READY));
        jdbc.update("UPDATE ma_storage_owner SET maintenance_id = ?, maintenance_generation = ?",
                "a".repeat(32), 1);
        var before = durableState();

        assertThatThrownBy(() -> service.retire(request, this::terminated))
                .isInstanceOf(RuntimeBrokerException.class)
                .hasFieldOrPropertyWithValue("statusCode", 409)
                .hasFieldOrPropertyWithValue("code", "external_workspace_retirement_blocked");

        assertThat(durableState()).isEqualTo(before);
        assertThat(service.inspect(request)).isNull();
    }

    // 【補足】RECOVERY_BLOCKED の紐付けに「証明（attestation）」を記録して READY にするヘルパー。
    // バージョンが変わるので、廃止要求も新しいバージョンで作り直す。
    private void makeReady() {
        assertThat(original.getState()).isEqualTo(RuntimeBindingRecord.State.RECOVERY_BLOCKED);
        original = bindings.claimOperation(original.getBindingId(), "attest", Duration.ofMinutes(1));
        var seed = original.getProvisionSeed();
        var lease = new RuntimeLease(seed.getProvisionalRuntimeId(), URI.create("http://127.0.0.1:19219"),
                seed.getToken(), seed.getLeaseId(), seed.getEpoch());
        original = bindings.compareAndSet(original, original.withAttestation(
                lease, original.getResourceHandle(), Instant.now(), Instant.now()));
        original = bindings.releaseOperation(
                original.getBindingId(), "attest", original.getOperationGeneration());
        assertThat(original.getState()).isEqualTo(RuntimeBindingRecord.State.READY);
        assertThat(original.getAttestationGeneration()).isPositive();
        assertThat(original.getLease()).isNotNull();
        request = requestForOriginal();
    }

    // 【補足】利用者セッション "user-session" に対応するランタイムセッションを作り、指定状態にするヘルパー。
    private RuntimeSessionRecord runtimeSession(RuntimeSessionRecord.State state) {
        var created = sessions.findOrCreate(new RuntimeSessionRecord(new RuntimeSession(
                "user-session", "runtime-child", "bootstrap", placement.getScope()),
                original.getBindingId(), original.getGeneration(),
                RuntimeSessionRecord.State.ACQUIRING, 0, Instant.now()));
        return sessions.compareAndSet(created, created.withState(state, Instant.now()));
    }

    // 【補足】ストレージ保持者としてこの紐付けを claim → release し、ランタイムセッションを RELEASED にするヘルパー。
    // 保持者の列（holder_id 等）に「この紐付けが最後に使った」記録を残す。
    private RuntimeSessionRecord claimExactHolder(RuntimeSessionRecord ready) {
        var context = new ContextBinding("tenant", "workspace", 1, "workspace", ".",
                WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1);
        ownership.claim(context, ready, original, bindings);
        ownership.release(context, ready, original, bindings);
        return sessions.compareAndSet(ready, ready.withState(
                RuntimeSessionRecord.State.RELEASED, Instant.now()));
    }

    // 【補足】準備済み（PREPARED。まだ実行されていない）のツール実行記録を作る。
    private ToolExecutionRecord preparedTool(RuntimeSessionRecord runtime) {
        return ToolExecutionRecord.prepared(
                "tool-execution", "tool-key", original.getBindingId(), original.getGeneration(),
                "user-session", runtime.getRuntimeSessionId(), "turn", "tool-call", "digest",
                Map.of("sessionId", runtime.getRuntimeSessionId(), "promptId", "turn",
                        "callId", "tool-call", "argsDigest", "digest"));
    }

    // 【補足】ツール実行を PREPARED → 配送の処理権取得 → 結果記録 で SETTLED（完了）にする。
    private void settleTool(RuntimeSessionRecord runtime) {
        var prepared = executions.findOrCreate(preparedTool(runtime));
        var claimed = executions.claimDispatch(prepared.getExecutionCallId(), "dispatcher", Duration.ofMinutes(1));
        assertThat(claimed).isNotNull();
        assertThat(executions.compareAndSet(claimed, claimed.withResult(
                Map.of("executionStatus", "success"), 1, Instant.now()),
                "dispatcher", claimed.getDispatchGeneration()).getState())
                .isEqualTo(ToolExecutionRecord.State.SETTLED);
    }

    private ExternalWorkspaceRetirementService.Request requestForOriginal() {
        return new ExternalWorkspaceRetirementService.Request(
                "tenant", "owner", "workspace", 1, original.getBindingId(),
                original.getGeneration(), original.getVersion(), request.retirementId());
    }

    // 【補足】廃止に関係する全テーブルの全行を決まった順序で取得する。拒否時の前後でこの値を比較し、
    // 「部分的にでも書き込みが起きていない」ことを確認するために使う。
    private Map<String, List<Map<String, Object>>> durableState() {
        var result = new LinkedHashMap<String, List<Map<String, Object>>>();
        for (String table : List.of("ma_workspace", "ma_runtime_binding", "ma_runtime_slot",
                "ma_runtime_session", "ma_tool_execution", "ma_storage_owner", "ma_operation")) {
            String order = switch (table) {
                case "ma_workspace" -> "workspace_id";
                case "ma_runtime_binding", "ma_runtime_session", "ma_storage_owner" -> "binding_id";
                case "ma_runtime_slot" -> "request_id";
                case "ma_tool_execution" -> "execution_call_id";
                case "ma_operation" -> "operation_ref";
                default -> throw new IllegalArgumentException(table);
            };
            result.put(table, WorkspaceOperations.rows(jdbc, "SELECT * FROM " + table + " ORDER BY " + order));
        }
        return result;
    }

    // 【補足】既に失敗（FAILED）で終わった操作は、配送状態が BLOCKED でも廃止を妨げない。廃止・resume・次世代作成まで通る。
    @Test
    void terminalFailedOperationWithBlockedDeliveryDoesNotFenceRetirement() {
        jdbc.update("INSERT INTO ma_operation (operation_ref, scope_kind, scope_id, operation_id, operation_kind,"
                + " tenant_id, session_id, target_kind, target_id, request_digest, request_json, state, phase, delivery_state,"
                + " gmt_create, gmt_modified) VALUES (?, 'SESSION', ?, ?, 'SUBMIT_INPUT', ?, 'user-session', 'SESSION', ?,"
                + " 'digest', '{}', 'FAILED', 'FAILED', 'BLOCKED', 1, 1)",
                "turn-op-ref", "user-session", "turn-op",
                "tenant", "c".repeat(64));

        var receipt = service.retire(request, this::terminated);

        assertThat(receipt.state()).isEqualTo("RELEASED");
        assertThat(receipt.resumed()).isFalse();
        assertThat(bindings.findById(original.getBindingId()).getState())
                .isEqualTo(RuntimeBindingRecord.State.RELEASED);
        assertThat(service.resume(request, receipt.proofDigest()).resumed()).isTrue();
        var replacement = bindings.findOrCreate(placement);
        assertThat(replacement.getGeneration()).isEqualTo(original.getGeneration() + 1);
        assertThat(replacement.getBindingId()).isNotEqualTo(original.getBindingId());
        assertThat(bindings.findActive(placement).getBindingId()).isEqualTo(replacement.getBindingId());
    }

    // 【補足】メンバーのセッションに結果不明（RECOVERY_BLOCKED）のターンがあれば拒否し、紐付け・ワークスペースは不変。
    @Test
    void unknownTurnInAnyMemberPreventsAllRetirementWrites() {
        jdbc.update("INSERT INTO ma_turn (tenant_id, session_id, turn_id, prompt_id, input_json, payload_digest, status,"
                + " gmt_create, gmt_modified) VALUES ('tenant','user-session','unknown','prompt','{}','digest','RECOVERY_BLOCKED',1,1)");
        assertThatThrownBy(() -> service.retire(request, this::terminated)).isInstanceOf(RuntimeBrokerException.class)
                .hasFieldOrPropertyWithValue("statusCode", 409)
                .hasFieldOrPropertyWithValue("code", "external_workspace_retirement_blocked");
        assertThat(bindings.findById(original.getBindingId()).getVersion()).isEqualTo(original.getVersion());
        assertThat(bindings.findActive(placement).getBindingId()).isEqualTo(original.getBindingId());
        assertThat(jdbc.queryForObject("SELECT state FROM ma_workspace", String.class)).isEqualTo("ACTIVE");
        assertThat(service.inspect(request)).isNull();
    }

    // 【補足】事前の読み取りとトランザクション内のロックの間に、スロットの有効な紐付けが別のものに差し替わった場合の検出。
    @Test
    void slotActiveBindingMovedBetweenReadAndLockAnswersBlocked() {
        makeReady();
        // Move only the active slot: the pre-transaction binding snapshot and
        // expected version remain valid, so the transaction lock must catch
        // the generation swap itself.
        // 有効なスロットだけを移す。トランザクション前のバインディングのスナップショットと期待バージョン
        // は有効なままなので、トランザクション内のロックで世代の入れ替わり自体を検出する必要がある。
        jdbc.update("UPDATE ma_runtime_slot SET active_binding_id = ? WHERE active_binding_id = ?",
                "replacement", original.getBindingId());

        assertThatThrownBy(() -> service.retire(request, this::terminated))
                .isInstanceOf(RuntimeBrokerException.class)
                .hasFieldOrPropertyWithValue("statusCode", 409)
                .hasFieldOrPropertyWithValue("code", "external_workspace_retirement_blocked");
        assertThat(service.inspect(request)).isNull();
        assertThat(jdbc.queryForObject("SELECT state FROM ma_workspace", String.class)).isEqualTo("ACTIVE");
    }

    // 【補足】セッションのジャーナルに未確定のターン（input.accepted だけで完了していない）がある場合、
    // 内部のジャーナルストアのエラーコードではなく、廃止用の正式なコード external_workspace_retirement_blocked を返す。
    @Test
    void activeTurnJournalAnswersBlockedNotTheJournalStoreCode() {
        makeReady();
        // An unsettled journal entry makes requireIdleJournal refuse with its
        // own code; retirement must answer its documented refusal instead.
        // ジャーナルに未確定のエントリがあると requireIdleJournal は固有のコードで拒否するが、
        // 廃止処理からは仕様に定めた廃止用の拒否を返す必要がある。
        jdbc.update("INSERT INTO ma_session_head (tenant_id, session_id, harness_session_id, head_kind,"
                + " state, writer_generation,"
                + " journal_revision, committed_sequence, activation_epoch,"
                + " compacted_through_revision, gmt_create, gmt_modified)"
                + " VALUES ('tenant', 'user-session', 'user-session', 'MANAGED_SESSION', 'ACTIVE', 1, 1, 1, 0,"
                + " 0, 0, 0)");
        byte[] journalBytes = "{\"managedSession\":{\"kind\":\"input.accepted\",\"payload\":{\"turnId\":\"active-turn\",\"source\":\"user\"}}}"
                .getBytes(StandardCharsets.UTF_8);
        jdbc.update("INSERT INTO ma_session_journal_tx (tenant_id, workspace_id, session_id, journal_revision,"
                + " command_ref, transaction_id, operation, command_id,"
                + " content_digest, first_sequence, last_sequence, event_count, writer_generation,"
                + " writer_id, writer_token_hash, activation_epoch, record_encoding, record_bytes,"
                + " byte_length, record_digest, gmt_create) VALUES ('tenant', 'workspace', 'user-session', 1,"
                + " ?, 'tx', 'op', 'command', ?, 1, 1, 1, 1, 'writer', ?, 1, 'jsonl', ?, ?, ?, 1)",
                "6".repeat(64).getBytes(StandardCharsets.UTF_8), "7".repeat(64), "0".repeat(64),
                journalBytes, journalBytes.length, "8".repeat(64));

        assertThatThrownBy(() -> service.retire(request, this::terminated))
                .isInstanceOf(RuntimeBrokerException.class)
                .hasFieldOrPropertyWithValue("statusCode", 409)
                .hasFieldOrPropertyWithValue("code", "external_workspace_retirement_blocked");
        assertThat(service.inspect(request)).isNull();
        assertThat(jdbc.queryForObject("SELECT state FROM ma_workspace", String.class)).isEqualTo("ACTIVE");
    }

    // R18-83: a session that ever projected a tool result or reclaimed a
    // capture keeps a permanent-success operation row. Those rows are not
    // live work, so they must not fence retirement forever.
    // R18-83。ツール結果の投影やキャプチャの回収を一度でも行ったセッションには、永続的に成功を示す操作
    // 行が残る。これらは稼働中の作業ではないため、廃止を永久に妨げてはならない。
    @ParameterizedTest
    @ValueSource(strings = {"READY", "SUCCEEDED", "RETURNED", "SUPPRESSED", "REMOVED"})
    void permanentSuccessOperationDoesNotFenceRetirement(String state) {
        jdbc.update("INSERT INTO ma_operation (operation_ref, scope_kind, scope_id, operation_id, operation_kind,"
                + " tenant_id, session_id, target_kind, target_id, request_digest, request_json, state, phase, delivery_state,"
                + " gmt_create, gmt_modified) VALUES (?, 'SESSION', ?, ?, 'TOOL_RESULT_PROJECTION', ?, 'user-session', 'SESSION', ?,"
                + " 'digest', '{}', ?, ?, 'DONE', 1, 1)",
                state + "-op-ref", "user-session", state + "-op",
                "tenant", "c".repeat(64), state, state);

        var receipt = service.retire(request, this::terminated);

        assertThat(receipt.state()).isEqualTo("RELEASED");
        assertThat(bindings.findById(original.getBindingId()).getState())
                .isEqualTo(RuntimeBindingRecord.State.RELEASED);
    }

    // R5-3: a channel-messaged Session keeps its route admission row forever.
    // `admitted` is CHANNEL_INGRESS's permanent outcome — the receipt and the
    // session input are written with it — so it must not fence retirement.
    // R5-3。チャネル経由でメッセージを受けたセッションには配送経路の受付行が永久に残る。admitted は
    // CHANNEL_INGRESS の永続的な結果で、受領記録とセッション入力が同時に書かれる。この行が廃止を止めて
    // はならない。
    @Test
    void admittedChannelIngressDoesNotFenceRetirement() {
        insertChannelIngress("admitted", "ADMITTED");

        var receipt = service.retire(request, this::terminated);

        assertThat(receipt.state()).isEqualTo("RELEASED");
        assertThat(bindings.findById(original.getBindingId()).getState())
                .isEqualTo(RuntimeBindingRecord.State.RELEASED);
    }

    // The other half of that fence: a `staged` route is an event the relay may
    // still admit into this Session, so it is not terminal and still blocks.
    // 同じ条件の逆の場合。staged の経路は、リレーがこれからこのセッションに受け付ける可能性のある
    // イベントなので、終端扱いせず廃止を引き続き止める。
    @Test
    void stagedChannelIngressStillFencesRetirement() {
        insertChannelIngress("staged", "STAGING");

        assertThatThrownBy(() -> service.retire(request, this::terminated))
                .isInstanceOf(RuntimeBrokerException.class)
                .hasFieldOrPropertyWithValue("statusCode", 409)
                .hasFieldOrPropertyWithValue("code", "external_workspace_retirement_blocked");
    }

    // 【補足】チャネル（外部連携）からの受付操作 CHANNEL_INGRESS の行を、指定した状態・フェーズで挿入するヘルパー。
    private void insertChannelIngress(String state, String phase) {
        jdbc.update("INSERT INTO ma_operation (operation_ref, scope_kind, scope_id, operation_id, operation_kind,"
                + " tenant_id, session_id, target_kind, target_id, request_digest, request_json, state, phase, delivery_state,"
                + " gmt_create, gmt_modified) VALUES (?, 'CHANNEL', ?, ?, 'CHANNEL_INGRESS', ?, 'user-session', 'SESSION', ?,"
                + " 'digest', '{}', ?, ?, 'DONE', 1, 1)",
                "channel-" + state + "-ref", "channel", "channel-" + state,
                "tenant", "user-session", state, phase);
    }

    // 【補足】保留中（PENDING）のターン送信操作は稼働中の作業なので、廃止を止める。
    @Test
    void aPendingOperationStillFencesRetirement() {
        jdbc.update("INSERT INTO ma_operation (operation_ref, scope_kind, scope_id, operation_id, operation_kind,"
                + " tenant_id, session_id, target_kind, target_id, request_digest, request_json, state, phase, delivery_state,"
                + " gmt_create, gmt_modified) VALUES (?, 'SESSION', ?, ?, 'SUBMIT_INPUT', ?, 'user-session', 'SESSION', ?,"
                + " 'digest', '{}', 'PENDING', 'PENDING', 'PENDING', 1, 1)",
                "pending-op-ref", "user-session", "pending-op",
                "tenant", "f".repeat(64));

        assertThatThrownBy(() -> service.retire(request, this::terminated))
                .isInstanceOf(RuntimeBrokerException.class)
                .hasFieldOrPropertyWithValue("code", "external_workspace_retirement_blocked");
    }

    @Test
    void settledDrainHeadWithSupersededOperationAndDecidedApprovalRetires() {
        // Closing a session settles its head to DRAINING and keeps the named
        // operation; a later rename supersedes that operation and the parked
        // approval was decided. None of that is live work: the operation fence
        // proves the named operation terminal, so the head shape must not
        // fence retirement of the lost Worker.
        // セッションを閉じると先頭レコードは DRAINING に確定し、指定の操作が残る。後の名前変更がその操作
        // に取って代わり、保留されていた承認も決定済みである。いずれも稼働中の処理ではない。
        // 操作フェンスが指定操作の終端を証明するため、この先頭レコードの形が失われたワーカーの廃止を止め
        // てはならない。
        jdbc.update("INSERT INTO ma_operation (operation_ref, scope_kind, scope_id, operation_id, operation_kind,"
                + " tenant_id, session_id, target_kind, target_id, request_digest, request_json, state, phase, delivery_state,"
                + " gmt_create, gmt_modified) VALUES (?, 'SESSION', ?, ?, 'RENAME', ?, 'user-session', 'SESSION', ?,"
                + " 'digest', '{}', 'SUPERSEDED', 'COMPLETED', 'BLOCKED', 1, 1)",
                "settled-drain-op-ref", "user-session", "settled-drain-op",
                "tenant", "f".repeat(64));
        jdbc.update("INSERT INTO ma_session_head (tenant_id, session_id, harness_session_id,"
                + " head_kind, phase, operation_id, gmt_create, gmt_modified)"
                + " VALUES ('tenant', 'user-session', 'user-session', 'HARNESS', 'DRAINING', 'settled-drain-op', 1, 1)");
        jdbc.update("INSERT INTO ma_session_record (tenant_id, session_id,"
                + " domain, record_id, revision, gmt_create, record_kind, state, action_id, action_version, options_json)"
                + " VALUES ('tenant', 'user-session', 'action', 'action', 1, 1, 'ACTION', 'decided', 'action', 1, '{}')");

        var receipt = service.retire(request, this::terminated);

        assertThat(receipt.state()).isEqualTo("RELEASED");
        assertThat(receipt.resumed()).isFalse();
        assertThat(bindings.findById(original.getBindingId()).getState())
                .isEqualTo(RuntimeBindingRecord.State.RELEASED);
    }

    // R3-1: the child relay settles its own operation kinds in lowercase
    // done/orphaned/unknown (JdbcChildResultRelayStore.classify). Those rows
    // are the finished record of a child run, never live work, so they must
    // not fence retirement of the Workspace forever.
    // R3-1。子のリレーは自身の操作種別を小文字の done、orphaned、unknown で確定する
    // （JdbcChildResultRelayStore.classify）。これらは終了した子の実行の記録で、稼働中の作業ではない。
    // Workspace の廃止を永久に妨げてはならない。
    @ParameterizedTest
    @ValueSource(strings = {"CHILD_SESSION_START:done", "CHILD_SESSION_START:orphaned",
        "CHILD_SESSION_START:unknown", "CHILD_SESSION_CLOSE:done"})
    void settledChildRelayOperationDoesNotFenceRetirement(String kindAndState) {
        String[] parts = kindAndState.split(":");
        jdbc.update("INSERT INTO ma_operation (operation_ref, scope_kind, scope_id, operation_id, operation_kind,"
                + " tenant_id, session_id, target_kind, target_id, request_digest, request_json, state, phase, delivery_state,"
                + " gmt_create, gmt_modified) VALUES (?, 'SESSION', ?, ?, ?, ?, 'user-session', 'SESSION', ?,"
                + " 'digest', '{}', ?, 'PENDING', 'PENDING', 1, 1)",
                "child-op-ref", "user-session", "child-op", parts[0],
                "tenant", "c".repeat(64), parts[1]);

        var receipt = service.retire(request, this::terminated);

        assertThat(receipt.state()).isEqualTo("RELEASED");
        assertThat(bindings.findById(original.getBindingId()).getState())
                .isEqualTo(RuntimeBindingRecord.State.RELEASED);
    }

    // The exemption is scoped to the child relay's settled tokens: every live
    // child-relay state keeps fencing retirement.
    // 例外は子のリレーの確定済み状態に限る。稼働中のどの状態も引き続き廃止を止める。
    @ParameterizedTest
    @ValueSource(strings = {"creating", "binding", "watching", "delivering", "close_debt"})
    void liveChildRelayOperationStillFencesRetirement(String state) {
        jdbc.update("INSERT INTO ma_operation (operation_ref, scope_kind, scope_id, operation_id, operation_kind,"
                + " tenant_id, session_id, target_kind, target_id, request_digest, request_json, state, phase, delivery_state,"
                + " gmt_create, gmt_modified) VALUES (?, 'SESSION', ?, ?, 'CHILD_SESSION_CLOSE', ?, 'user-session', 'SESSION', ?,"
                + " 'digest', '{}', ?, 'PENDING', 'PENDING', 1, 1)",
                "child-op-ref", "user-session", "child-op",
                "tenant", "c".repeat(64), state);

        assertThatThrownBy(() -> service.retire(request, this::terminated))
                .isInstanceOf(RuntimeBrokerException.class)
                .hasFieldOrPropertyWithValue("code", "external_workspace_retirement_blocked");
    }

    // R4-1: deleting a member Session leaves ma_session.status='DELETED', a head
    // with state='DELETED' and a compaction point at its journal revision. That
    // head is reclaimed — no journal revision can be pending — so it must not
    // fence retirement of the Workspace forever.
    // R4-1。メンバーのセッションを削除すると ma_session.status='DELETED' の行、state='DELETED'
    // の先頭レコード、ジャーナルのリビジョンに達した圧縮位置が残る。この先頭レコードは回収済みで、
    // 保留中のリビジョンは存在し得ないため、Workspace の廃止を永久に止めてはならない。
    @Test
    void deletedMemberWithFullyReclaimedHeadRetires() {
        reclaimDeletedHead(5);

        var receipt = service.retire(request, this::terminated);

        assertThat(receipt.state()).isEqualTo("RELEASED");
        assertThat(receipt.resumed()).isFalse();
        assertThat(bindings.findById(original.getBindingId()).getState())
                .isEqualTo(RuntimeBindingRecord.State.RELEASED);
        assertThat(jdbc.queryForObject("SELECT state FROM ma_workspace", String.class))
                .isEqualTo("DRAINING");
    }

    // The narrowing is exactly "no pending revision can exist": a deleted head
    // whose compaction point is still behind its journal revision keeps the 409.
    // 除外する条件は「保留中のリビジョンが存在し得ないこと」に限る。削除済みの先頭レコードでも、
    // 圧縮位置がジャーナルのリビジョンより後れていれば 409 を維持する。
    @Test
    void deletedHeadShortOfItsJournalRevisionStillFencesRetirement() {
        reclaimDeletedHead(3);

        assertThatThrownBy(() -> service.retire(request, this::terminated))
                .isInstanceOf(RuntimeBrokerException.class)
                .hasFieldOrPropertyWithValue("statusCode", 409)
                .hasFieldOrPropertyWithValue("code", "external_workspace_retirement_blocked");
        assertThat(service.inspect(request)).isNull();
        assertThat(bindings.findById(original.getBindingId()).getVersion())
                .isEqualTo(original.getVersion());
        assertThat(jdbc.queryForObject("SELECT state FROM ma_workspace", String.class))
                .isEqualTo("ACTIVE");
    }

    // The orphan-head fence: a head that still owns a Workspace member but has
    // no `ma_session` row of its own can never be observed as idle, because
    // nothing would remove it afterwards. The deleted-head narrowing above must
    // not swallow it.
    // 孤立した先頭レコードのフェンス。Workspace のメンバーを所有したまま、対応する ma_session
    // 行がない先頭レコードは、後で削除するものがないためアイドルとは認定できない。削除済みの先頭行への
    // 上の例外に含めてはならない。
    @Test
    void orphanManagedSessionHeadFencesRetirement() {
        jdbc.update("INSERT INTO ma_session_head (tenant_id, workspace_id, session_id,"
                + " harness_session_id, head_kind, state, phase, writer_generation, journal_revision,"
                + " committed_sequence, activation_epoch, compacted_through_revision, gmt_create, gmt_modified)"
                + " VALUES ('tenant', 'workspace', 'orphan-head', 'orphan-head', 'MANAGED_SESSION', 'DELETED',"
                + " 'DRAINING', 1, 1, 1, 1, 1, 1, 1)");

        assertThatThrownBy(() -> service.retire(request, this::terminated))
                .isInstanceOf(RuntimeBrokerException.class)
                .hasFieldOrPropertyWithValue("statusCode", 409)
                .hasFieldOrPropertyWithValue("code", "external_workspace_retirement_blocked");
        assertThat(bindings.findById(original.getBindingId()).getVersion())
                .isEqualTo(original.getVersion());
        assertThat(jdbc.queryForObject("SELECT state FROM ma_workspace", String.class))
                .isEqualTo("ACTIVE");
    }

    // 【補足】削除済みセッションの状態（ma_session.status='DELETED' + DELETED の先頭レコード）を作るヘルパー。
    // ジャーナルのリビジョンは 5 で、圧縮位置 compactedThroughRevision が 5 なら「完全に回収済み」、
    // 5 未満なら「まだ保留中のリビジョンがあり得る」状態になる。
    private void reclaimDeletedHead(long compactedThroughRevision) {
        jdbc.update("UPDATE ma_session SET status = 'DELETED' WHERE tenant_id = ? AND session_id = ?",
                "tenant", "user-session");
        jdbc.update("INSERT INTO ma_session_head (tenant_id, workspace_id, session_id,"
                + " harness_session_id, head_kind, state, phase, writer_generation, journal_revision,"
                + " committed_sequence, activation_epoch, compacted_through_revision, gmt_create, gmt_modified)"
                + " VALUES ('tenant', 'workspace', 'user-session', 'user-session', 'MANAGED_SESSION', 'DELETED',"
                + " 'DRAINING', 1, 5, 5, 1, ?, 1, 1)",
                compactedThroughRevision);
    }
}
