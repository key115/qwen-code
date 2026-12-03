package com.alibaba.qwen.code.managedagent.workspace.runtime;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties.RuntimeBroker.WorkspaceMount;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionCreationCommand;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.persistence.JdbcChildWorkspaceStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.JdbcWorkspaceExecutionStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceOperatorRecoveryStore;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceStorageGuard;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceExecutionStore;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.RuntimeRecoveryEvidence;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.adapter.HttpRuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaProjection;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerService;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.mockito.ArgumentCaptor;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;

import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.time.Duration;
import java.time.Instant;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CyclicBarrier;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.inOrder;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

// 【補足】このファイルの役割: マネージドワークスペース上でランタイム（ツールを実行するワーカープロセス）を動かす際の
// 「認可・物理的な所有権・復旧」の結合テスト。Spring Boot + H2（MySQL 互換）で本物の JDBC リポジトリを使い、
// ワーカーとの HTTP 通信（HttpRuntimeTransport）やプロビジョナーだけをモックにする。
// 主な対象クラス:
//   - JdbcWorkspaceExecutionStore（authority）: ワークスペースの認可と、物理ストレージのメンバーシップ
//     （claim / release / beginRewind / endRewind / holdForMaintenance）を DB 上で管理する
//   - WorkspaceRuntimeResolver: セッションから RuntimeScope（テナント・ワークスペース・世代・cwd・プロファイル・隔離）を解決
//   - WorkspaceRuntimeTransport / WorkspaceRuntimeProvisioner: HTTP 通信・プロセス起動の前後に上記の検査を挟むラッパー
//   - WorkspaceOperatorRecoveryStore: 運用者（operator）による手動復旧の準備・証明（attest）・完了
// テスト全体を通した主な性質:
//   1. 新しい作業（ツール実行・MCP 構成・フック実行など）は「現在の認可」を毎回確認し、失われていれば拒否する
//   2. 既に始まった作業の後片付け（status / cancel / acknowledge / release）は、認可を失っても元の所有者として続けられる
//   3. 結果が不明（応答喪失など）な操作の後は所有権を手放さない（他のセッションと同時に書き込む事故を防ぐ）
//   4. 構造的に不正なデータ（存在しない・リンク・ファイル配下の cwd）は再試行不可の workspace_unavailable で即時拒否
// 下部の createSession() / transport() / holder() などのヘルパーが、テナント・ワークスペース・セッション・束縛を用意する。
@SpringBootTest(properties = {
        "spring.datasource.url=jdbc:h2:mem:workspace-execution;MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE",
        "spring.datasource.driver-class-name=org.h2.Driver",
        "spring.datasource.username=sa",
        "spring.datasource.password=",
        "qwen.managed-agent.harness.enabled=false"
})
class WorkspaceRuntimeTest {
    @Autowired
    private ManagedAgentStore sessions;
    @Autowired
    private JdbcWorkspaceExecutionStore authority;
    @Autowired
    private @Qualifier("managedJdbcTemplate") JdbcTemplate jdbc;
    @Autowired
    private DataSource dataSource;
    @TempDir
    private Path temp;

    // 【補足】フック実行のために保持を残したままドレイン中のランタイムを停止する流れを検証する:
    //   1. stopDrained() の完了（停止の受領証 receipt）を待つ間は保持者が残り、停止済みセッションの解放も拒否される
    //   2. 受領証が返っただけでは保持は残る。受領証を束縛に永続化して初めて、解放と保持者の解除が 1 つの操作で原子的に行われる
    @Test
    void stoppedHookHolderWaitsForPersistedReceiptThenReleasesAtomically() throws Exception {
        var fixture = retainedHook();
        var local = mock(RuntimeProvisioner.class);
        var pending = new CompletableFuture<com.alibaba.qwen.code.runtimebroker.RuntimeDrainReceipt>();
        when(local.stopDrained(any())).thenReturn(pending);
        var wrapper = new WorkspaceRuntimeProvisioner(local, null, authority);
        var stopping = wrapper.stopDrained(fixture.binding());
        verify(local).stopDrained(fixture.binding());
        assertThat(authority.hasHolder(fixture.binding())).isTrue();
        var releasing = fixture.bindings().beginSessionRelease(fixture.sessions(), fixture.executions(), fixture.session());
        assertThatThrownBy(() -> fixture.bindings().completeStoppedSessionRelease(
                fixture.sessions(), fixture.executions(), releasing, fixture.binding()))
                .isInstanceOf(RuntimeBrokerException.class);
        assertThat(authority.hasHolder(fixture.binding())).isTrue();
        var receipt = new com.alibaba.qwen.code.runtimebroker.RuntimeDrainReceipt(fixture.binding().getBindingId(),
                fixture.binding().getGeneration(), fixture.binding().getProvisionSeed().getProvisionRequestId(),
                fixture.binding().getResourceHandle(), Instant.now());
        pending.complete(receipt);
        assertThat(stopping.toCompletableFuture().get()).isEqualTo(receipt);
        assertThat(authority.hasHolder(fixture.binding())).isTrue();
        var stopped = fixture.bindings().compareAndSet(fixture.binding(), fixture.binding().withDrainReceipt(receipt));
        assertThat(fixture.bindings().renewOperation(stopped.getBindingId(), stopped.getOperationOwner(),
                stopped.getOperationGeneration(), Duration.ofMinutes(5))).isNotNull();
        assertThat(fixture.bindings().completeStoppedSessionRelease(fixture.sessions(), fixture.executions(),
                releasing, stopped).getState()).isEqualTo(RuntimeSessionRecord.State.RELEASED);
        assertThat(authority.hasHolder(stopped)).isFalse();
        assertThat(fixture.bindings().findById(stopped.getBindingId()).getDrainReceipt()).isEqualTo(receipt);
    }

    // 【補足】停止済みセッションの解放を拒否すべきケースを列挙して確認する:
    // 期限切れの操作リース / 他者による操作の乗っ取り / 保持者情報の束縛・世代・ダイジェスト不一致 / 結果不明のツール実行が残っている。
    // いずれの場合もプロビジョナーの停止を呼ばず、セッションは RELEASING のまま、所有者行も一切変化しない。
    @org.junit.jupiter.params.ParameterizedTest
    @org.junit.jupiter.params.provider.ValueSource(strings = {"expired", "takeover", "foreign-binding", "foreign-generation", "bad-digest", "unknown-execution"})
    void stoppedHookReleaseRefusesFencedOrUnverifiedCleanup(String fault) throws Exception {
        var fixture = retainedHook();
        var receipt = new com.alibaba.qwen.code.runtimebroker.RuntimeDrainReceipt(fixture.binding().getBindingId(),
                fixture.binding().getGeneration(), fixture.binding().getProvisionSeed().getProvisionRequestId(),
                fixture.binding().getResourceHandle(), Instant.now());
        var stopped = fixture.bindings().compareAndSet(fixture.binding(), fixture.binding().withDrainReceipt(receipt));
        var releasing = fixture.bindings().beginSessionRelease(fixture.sessions(), fixture.executions(), fixture.session());
        switch (fault) {
            case "expired" -> jdbc.update("UPDATE ma_runtime_binding SET operation_lease_until = 946684800000 WHERE binding_id = ?", stopped.getBindingId());
            case "takeover" -> {
                fixture.bindings().releaseOperation(stopped.getBindingId(), stopped.getOperationOwner(), stopped.getOperationGeneration());
                assertThat(fixture.bindings().claimOperation(stopped.getBindingId(), "other", Duration.ofMinutes(5))).isNotNull();
            }
            case "foreign-binding", "foreign-generation", "bad-digest" -> {
                jdbc.update("UPDATE ma_storage_owner SET binding_id = ?, runtime_generation = ?, runtime_session_id = ?, holder_id = 'unverified'"
                        + " WHERE physical_id = (SELECT execution_storage_id FROM ma_runtime_session WHERE runtime_session_id = ?)",
                        fault.equals("foreign-binding") ? "foreign" : stopped.getBindingId(),
                        stopped.getGeneration() + (fault.equals("foreign-generation") ? 1 : 0),
                        fixture.session().getRuntimeSessionId(), fixture.session().getRuntimeSessionId());
            }
            case "unknown-execution" -> {
                var execution = ToolExecutionRecord.prepared(UUID.randomUUID().toString(), UUID.randomUUID().toString(),
                        stopped.getBindingId(), stopped.getGeneration(), fixture.session().getSession().getHarnessSessionId(),
                        fixture.session().getRuntimeSessionId(), "prompt", "call", "digest",
                        Map.of("sessionId", fixture.session().getRuntimeSessionId(), "promptId", "prompt",
                                "callId", "call", "argsDigest", "digest"));
                fixture.executions().findOrCreate(execution);
                var claimed = fixture.executions().claimDispatch(execution.getExecutionCallId(),
                        "fixture-owner", Duration.ofMinutes(5));
                assertThat(claimed).isNotNull();
                assertThat(fixture.executions().compareAndSet(claimed, claimed.withUnknown(),
                        claimed.getDispatchOwner(), claimed.getDispatchGeneration()).getState())
                        .isEqualTo(ToolExecutionRecord.State.UNKNOWN);
            }
            default -> throw new AssertionError(fault);
        }
        assertThat(authority.canStopDrained(stopped)).isFalse();
        var local = mock(RuntimeProvisioner.class);
        assertThatThrownBy(() -> new WorkspaceRuntimeProvisioner(local, null, authority).stopDrained(stopped)
                .toCompletableFuture().join()).hasCauseInstanceOf(RuntimeBrokerException.class);
        verify(local, never()).stopDrained(any());
        var before = jdbc.queryForList("SELECT " + ManagedSchemaProjection.STORAGE_OWNER.columns() + " FROM ma_storage_owner WHERE holder_id IS NOT NULL");
        assertThatThrownBy(() -> fixture.bindings().completeStoppedSessionRelease(fixture.sessions(),
                fixture.executions(), releasing, stopped)).isInstanceOf(RuntimeBrokerException.class);
        assertThat(fixture.sessions().findById(releasing.getSession().getScope(), releasing.getRuntimeSessionId()).getState())
                .isEqualTo(RuntimeSessionRecord.State.RELEASING);
        assertThat(jdbc.queryForList("SELECT " + ManagedSchemaProjection.STORAGE_OWNER.columns() + " FROM ma_storage_owner WHERE holder_id IS NOT NULL")).isEqualTo(before);
    }

    // 【補足】同じ束縛上の保持者でない別のセッションを解放しても、元の保持者は解除されない。保持者本人の解放で初めて解除される。
    @Test
    void drainReleasesNonHolderSessionWithoutClearingTheOtherOriginalHolder() throws Exception {
        var fixture = retainedHook(false);
        var admitted = fixture.bindings().admitSession(fixture.sessions(), new RuntimeSessionRecord(new RuntimeSession(
                fixture.session().getSession().getHarnessSessionId(), UUID.randomUUID().toString(), "bootstrap",
                fixture.session().getSession().getScope()), fixture.binding().getBindingId(), fixture.binding().getGeneration(),
                RuntimeSessionRecord.State.ACQUIRING, 0, Instant.now()));
        var other = fixture.sessions().compareAndSet(admitted, admitted.withState(RuntimeSessionRecord.State.READY, Instant.now()));
        var receipt = new com.alibaba.qwen.code.runtimebroker.RuntimeDrainReceipt(fixture.binding().getBindingId(),
                fixture.binding().getGeneration(), fixture.binding().getProvisionSeed().getProvisionRequestId(),
                fixture.binding().getResourceHandle(), Instant.now());
        var stopped = fixture.bindings().compareAndSet(fixture.binding(), fixture.binding().withDrainRequested(true, Instant.now())
                .withState(RuntimeBindingRecord.State.DRAINING, fixture.binding().getLease(), Instant.now()).withDrainReceipt(receipt));
        var releasing = fixture.bindings().beginSessionRelease(fixture.sessions(), fixture.executions(), other);
        assertThat(fixture.bindings().completeStoppedSessionRelease(fixture.sessions(), fixture.executions(),
                releasing, stopped).getState()).isEqualTo(RuntimeSessionRecord.State.RELEASED);
        assertThat(authority.hasHolder(stopped)).isTrue();
        var owner = fixture.bindings().beginSessionRelease(fixture.sessions(), fixture.executions(), fixture.session());
        assertThat(fixture.bindings().completeStoppedSessionRelease(fixture.sessions(), fixture.executions(),
                owner, stopped).getState()).isEqualTo(RuntimeSessionRecord.State.RELEASED);
        assertThat(authority.hasHolder(stopped)).isFalse();
    }

    // 【補足】「フック用に保持を残した」ランタイムを作るヘルパー: セッションと READY の束縛・ランタイムセッションを作り claim する。
    // drain=true（引数なし版の既定）ならドレイン要求ありの DRAINING 状態にする。
    private RetainedHook retainedHook() throws Exception {
        return retainedHook(true);
    }

    private RetainedHook retainedHook(boolean drain) throws Exception {
        var session = createSession("storage", ".");
        var scope = resolver(session, temp.toRealPath()).resolve(session.sessionId()).scope();
        var bindings = bindings();
        var runtime = readyBinding(bindings, new RuntimeProvisionRequest(scope, session.sessionId(),
                "local-process", session.workspace().getStorageId()), 2);
        var runtimeSessions = new JdbcRuntimeSessionRepository(dataSource);
        var execution = new JdbcToolExecutionRepository(dataSource);
        var admitted = bindings.admitSession(runtimeSessions, new RuntimeSessionRecord(new RuntimeSession(
                session.sessionId(), UUID.randomUUID().toString(), "bootstrap", scope), runtime.getBindingId(),
                runtime.getGeneration(), RuntimeSessionRecord.State.ACQUIRING, 0, Instant.now()));
        var held = runtimeSessions.compareAndSet(admitted, admitted.withState(RuntimeSessionRecord.State.READY, Instant.now()));
        authority.claim(session.workspace(), held);
        var draining = drain ? bindings.compareAndSet(runtime, runtime.withDrainRequested(true, Instant.now())
                .withState(RuntimeBindingRecord.State.DRAINING, runtime.getLease(), Instant.now())) : runtime;
        return new RetainedHook(bindings, runtimeSessions, execution, draining, held);
    }

    private record RetainedHook(JdbcRuntimeBindingRepository bindings, JdbcRuntimeSessionRepository sessions,
            JdbcToolExecutionRepository executions, RuntimeBindingRecord binding, RuntimeSessionRecord session) { }

    // 【補足】共有束縛（隔離クラス workspace、isolationKey なし）でも、運用者復旧の操作記録には実際に保持している
    // セッションの ID が記録されることを検証する。
    @Test
    void operatorRecoveryRecordsTheHeldRuntimeSessionsOwnerOnASharedBinding() throws Exception {
        SessionRecord session = createSession("storage", ".");
        var isolated = resolver(session, temp.toRealPath()).resolve(session.sessionId()).scope();
        var scope = new RuntimeScope(isolated.getTenantId(), isolated.getWorkspaceId(), isolated.getWorkspaceGeneration(),
                isolated.getCanonicalCwd(), isolated.getCapabilityDigest(), "workspace");
        var bindings = bindings();
        RuntimeBindingRecord runtime = readyBinding(bindings,
                new RuntimeProvisionRequest(scope, null, "local-process", session.workspace().getStorageId()), 2);
        String runtimeSessionId = UUID.randomUUID().toString();
        RuntimeSessionRecord held = bindings.admitSession(new JdbcRuntimeSessionRepository(dataSource),
                new RuntimeSessionRecord(new RuntimeSession(session.sessionId(), runtimeSessionId, "bootstrap", scope),
                        runtime.getBindingId(), runtime.getGeneration(), RuntimeSessionRecord.State.ACQUIRING, 0, Instant.now()));
        authority.claim(session.workspace(), held);
        String callId = UUID.randomUUID().toString();
        var executions = new JdbcToolExecutionRepository(dataSource);
        executions.findOrCreate(ToolExecutionRecord.prepared(callId, UUID.randomUUID().toString(),
                runtime.getBindingId(), runtime.getGeneration(), session.sessionId(), runtimeSessionId, "prompt", "call",
                "digest", Map.of("sessionId", runtimeSessionId, "promptId", "prompt", "callId", "call",
                        "argsDigest", "digest", "runtimeProtocol", 3, "inputDigest", "digest", "dispatchMode", "deferred")));
        ToolExecutionRecord dispatched = executions.claimDispatch(callId, "dispatcher", Duration.ofMinutes(1));
        assertThat(executions.compareAndSet(dispatched, dispatched.withResult(Map.of("executionStatus", "success",
                "responseParts", List.of(), "capture", Map.of("captureStatus", "partial", "captureReason", "producer_lost")),
                1, Instant.now()), "dispatcher", dispatched.getDispatchGeneration())).isNotNull();
        var seed = runtime.getProvisionSeed();
        assertThat(bindings.compareAndSet(runtime, runtime.withRecoveryEvidence(new RuntimeRecoveryEvidence(
                UUID.randomUUID().toString(), RuntimeRecoveryEvidence.Fact.JOURNAL_LOST, "registered-process-exit",
                Instant.now(), "host", seed.getProvisionRequestId(), seed.getProvisionalRuntimeId(),
                seed.getGatewayIncarnation(), seed.getLeaseId(), seed.getEpoch(), runtime.getResourceHandle()),
                null, Instant.now()))).isNotNull();

        var recovery = new WorkspaceOperatorRecoveryStore(jdbc,
                new DataSourceTransactionManager(dataSource), bindings, new ObjectMapper());
        String recoveryId = recovery.prepare(runtime.getBindingId(), runtime.getGeneration(),
                recovery.inspect(runtime.getBindingId(), runtime.getGeneration()).holderKey(), "operator", "verified incident");
        assertThat(jdbc.queryForObject("SELECT session_id FROM ma_operation WHERE operation_id = ?", String.class,
                recoveryId.getBytes(StandardCharsets.UTF_8))).isEqualTo(session.sessionId());
    }

    // 【補足】運用者による手動復旧の一連の流れ（長いテスト）:
    //   1. 結果不明（producer_lost）の実行と喪失の証拠を持つ束縛を用意し、inspect で準備可能と判定される
    //   2. prepare: 保持者キーが違えば拒否。成功すると束縛は LOST になり自動復旧候補から外れる（同じ内容の再実行は冪等、
    //      別の運用者・別の理由は拒否）。この間ワークスペースの解放や新しい配置は拒否される
    //   3. 記録されたスナップショットが改ざんされていれば requireSnapshot が拒否する
    //   4. attest: 「書き込み主体が停止した」証拠を登録（同じ証拠は冪等、別の証拠は拒否）
    //   5. 現在の認可を消した状態でも、ブローカーは記録だけを根拠に束縛を RELEASED にする
    //   6. complete 後は実行が SETTLED、所有者行が消え、認可を戻せば新しいセッションが claim できる
    @Test
    void operatorRecoveryFencesTheExactHeldGenerationBeforeAttestation() throws Exception {
        SessionRecord session = createSession("storage", ".");
        var scope = resolver(session, temp.toRealPath()).resolve(session.sessionId()).scope();
        var bindings = bindings();
        var request = new RuntimeProvisionRequest(scope, session.sessionId(),
                "local-process", session.workspace().getStorageId());
        RuntimeBindingRecord runtime = readyBinding(bindings, request, 2);
        String runtimeSessionId = UUID.randomUUID().toString();
        RuntimeSessionRecord held = bindings.admitSession(new JdbcRuntimeSessionRepository(dataSource),
                new RuntimeSessionRecord(new RuntimeSession(session.sessionId(), runtimeSessionId,
                        "bootstrap", scope), runtime.getBindingId(), runtime.getGeneration(),
                        RuntimeSessionRecord.State.ACQUIRING, 0, Instant.now()));
        authority.claim(session.workspace(), held);
        String callId = UUID.randomUUID().toString();
        Map<String, Object> reference = Map.of("sessionId", runtimeSessionId,
                "promptId", "prompt", "callId", "call", "argsDigest", "digest",
                "runtimeProtocol", 3, "inputDigest", "digest", "dispatchMode", "deferred");
        var executions = new JdbcToolExecutionRepository(dataSource);
        ToolExecutionRecord prepared = executions.findOrCreate(ToolExecutionRecord.prepared(callId,
                UUID.randomUUID().toString(), runtime.getBindingId(), runtime.getGeneration(),
                session.sessionId(), runtimeSessionId, "prompt", "call", "digest", reference));
        ToolExecutionRecord dispatched = executions.claimDispatch(callId, "dispatcher", Duration.ofMinutes(1));
        assertThat(dispatched).isNotNull();
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("executionStatus", "success");
        result.put("responseParts", List.of());
        result.put("capture", Map.of("captureStatus", "partial",
                "captureReason", "producer_lost"));
        assertThat(executions.compareAndSet(dispatched,
                dispatched.withResult(result, 1, Instant.now()), "dispatcher",
                dispatched.getDispatchGeneration())).isNotNull();
        var seed = runtime.getProvisionSeed();
        var handle = runtime.getResourceHandle();
        RuntimeRecoveryEvidence originalLoss = new RuntimeRecoveryEvidence(UUID.randomUUID().toString(),
                RuntimeRecoveryEvidence.Fact.JOURNAL_LOST, "registered-process-exit", Instant.now(),
                "host", seed.getProvisionRequestId(), seed.getProvisionalRuntimeId(),
                seed.getGatewayIncarnation(), seed.getLeaseId(), seed.getEpoch(), handle);
        assertThat(bindings.compareAndSet(runtime,
                runtime.withRecoveryEvidence(originalLoss, null, Instant.now()))).isNotNull();

        var recovery = new WorkspaceOperatorRecoveryStore(jdbc,
                new DataSourceTransactionManager(dataSource), bindings, new ObjectMapper());
        var inspection = recovery.inspect(runtime.getBindingId(), runtime.getGeneration());
        assertThat(inspection.captureReason()).isEqualTo("producer_lost");
        assertThat(inspection.executionCallId()).isEqualTo(callId);
        assertThat(inspection.eligibleForPrepare()).isTrue();
        assertThatThrownBy(() -> recovery.prepare(runtime.getBindingId(), runtime.getGeneration(),
                "0".repeat(64), "operator", "verified incident"))
                .isInstanceOf(IllegalStateException.class);
        String recoveryId = recovery.prepare(runtime.getBindingId(), runtime.getGeneration(),
                inspection.holderKey(), "operator", "verified incident");
        assertThat(bindings.findById(runtime.getBindingId()).getState())
                .isEqualTo(RuntimeBindingRecord.State.LOST);
        assertThat(bindings.findById(runtime.getBindingId()).getLossEvidence())
                .isEqualTo(originalLoss);
        assertThat(bindings.findRecoveryCandidates("local-process", null, 100))
                .noneMatch(candidate -> candidate.getBindingId().equals(runtime.getBindingId()));
        assertThat(recovery.inspect(runtime.getBindingId(), runtime.getGeneration())
                .eligibleForPrepare()).isFalse();
        assertThat(recovery.prepare(runtime.getBindingId(), runtime.getGeneration(),
                inspection.holderKey(), "operator", "verified incident")).isEqualTo(recoveryId);
        assertThatThrownBy(() -> recovery.prepare(runtime.getBindingId(), runtime.getGeneration(),
                inspection.holderKey(), "other-operator", "verified incident"))
                .isInstanceOf(IllegalStateException.class);
        assertThatThrownBy(() -> recovery.prepare(runtime.getBindingId(), runtime.getGeneration(),
                inspection.holderKey(), "operator", "changed reason"))
                .isInstanceOf(IllegalStateException.class);
        assertUnavailable(() -> authority.release(session.workspace(), held));
        assertThatThrownBy(() -> bindings.findOrCreate(new RuntimeProvisionRequest(
                scope, "other-session", "local-process", session.workspace().getStorageId())))
                .isInstanceOf(RuntimeBrokerException.class);
        RuntimeScope changedWorkspace = new RuntimeScope(scope.getTenantId(), "renamed-workspace",
                scope.getWorkspaceGeneration(), scope.getCanonicalCwd(),
                scope.getCapabilityDigest(), scope.getIsolationClass());
        assertThatThrownBy(() -> bindings.findOrCreate(new RuntimeProvisionRequest(
                changedWorkspace, "other-session", "local-process", session.workspace().getStorageId())))
                .isInstanceOf(RuntimeBrokerException.class);
        assertThatThrownBy(() -> bindings.findOrCreate(new RuntimeProvisionRequest(
                changedWorkspace, "other-session", "local-process", "renamed-storage")))
                .isInstanceOf(RuntimeBrokerException.class);
        authority.assertHeld(session.workspace(), held);
        var operation = recovery.operation(recoveryId);
        recovery.requireSnapshot(operation, bindings.findById(runtime.getBindingId()));
        String handleJson = jdbc.queryForObject("SELECT result_json"
                + " FROM ma_operation WHERE operation_kind = 'WORKSPACE_OPERATOR_RECOVERY' AND operation_id = ?",
                String.class, recoveryId);
        var damagedHandle = (com.fasterxml.jackson.databind.node.ObjectNode) new ObjectMapper().readTree(handleJson);
        ((com.fasterxml.jackson.databind.node.ObjectNode) damagedHandle.path("data")).put("resource_handle_json", "{}");
        jdbc.update("UPDATE ma_operation SET result_json = ?"
                + " WHERE operation_kind = 'WORKSPACE_OPERATOR_RECOVERY' AND operation_id = ?", damagedHandle.toString(), recoveryId);
        assertThatThrownBy(() -> recovery.requireSnapshot(operation,
                bindings.findById(runtime.getBindingId()))).isInstanceOf(IllegalStateException.class);
        jdbc.update("UPDATE ma_operation SET result_json = ?"
                + " WHERE operation_kind = 'WORKSPACE_OPERATOR_RECOVERY' AND operation_id = ?", handleJson, recoveryId);
        byte[] evidence = "verified stopped writers".getBytes(StandardCharsets.UTF_8);
        recovery.attest(operation, evidence);
        recovery.attest(operation, evidence);
        assertThatThrownBy(() -> recovery.attest(operation,
                "changed proof".getBytes(StandardCharsets.UTF_8)))
                .isInstanceOf(IllegalStateException.class);
        authority.assertHeld(session.workspace(), held);

        RuntimeBindingRecord fenced = bindings.claimOperation(runtime.getBindingId(),
                "operator-test", Duration.ofSeconds(10));
        assertThat(fenced).isNotNull();
        RuntimeRecoveryEvidence stop = new RuntimeRecoveryEvidence(UUID.randomUUID().toString(),
                RuntimeRecoveryEvidence.Fact.WRITERS_STOPPED, "operator-attested:" + recoveryId,
                Instant.now(), "host", seed.getProvisionRequestId(), seed.getProvisionalRuntimeId(),
                seed.getGatewayIncarnation(), seed.getLeaseId(), seed.getEpoch(), handle);
        assertThat(bindings.compareAndSet(fenced,
                fenced.withRecoveryEvidence(originalLoss, stop, Instant.now()))).isNotNull();
        RuntimeProvisioner local = mock(RuntimeProvisioner.class);
        when(local.kind()).thenReturn("local-process");
        when(local.supportsKind("local-process")).thenReturn(true);
        when(local.supportsStartupRecovery(any())).thenReturn(true);
        jdbc.update("DELETE FROM ma_workspace_access WHERE tenant_id = ?",
                session.tenantId());
        jdbc.update("UPDATE ma_session SET status = 'DELETED', deleted_at = 2"
                + " WHERE session_id = ?", session.sessionId());
        try (var broker = new RuntimeBrokerService(
                ignored -> CompletableFuture.failedFuture(new AssertionError("authorization was consulted")),
                new WorkspaceRuntimeProvisioner(local, null, authority), new HttpRuntimeTransport(),
                bindings, new JdbcRuntimeSessionRepository(dataSource), executions,
                "operator-test", Duration.ofSeconds(10), Duration.ofSeconds(10))) {
            RuntimeBindingRecord released = broker.recoverBinding(runtime.getBindingId(), runtime.getGeneration())
                    .toCompletableFuture().get(10, TimeUnit.SECONDS);
            assertThat(released.getState()).isEqualTo(RuntimeBindingRecord.State.RELEASED);
            assertThat(released.getStopEvidence().source()).isEqualTo("operator-attested:" + recoveryId);
        }
        recovery.complete(operation);
        assertThat(recovery.operation(recoveryId).completed()).isTrue();
        recovery.attest(operation, evidence);
        assertThatThrownBy(() -> recovery.attest(operation,
                "changed proof".getBytes(StandardCharsets.UTF_8)))
                .isInstanceOf(IllegalStateException.class);
        assertThat(executions.findByExecutionCallId(callId).getState())
                .isEqualTo(ToolExecutionRecord.State.SETTLED);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage_owner"
                + " WHERE binding_id = ?", Long.class, runtime.getBindingId())).isZero();
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                + " VALUES (?, 'workspace', ?, 'OPERATOR')",
                session.tenantId(), "actor".getBytes(StandardCharsets.UTF_8));
        jdbc.update("UPDATE ma_session SET status = 'ACTIVE', deleted_at = NULL"
                + " WHERE session_id = ?", session.sessionId());
        RuntimeSessionRecord next = holder(session, "next");
        authority.claim(session.workspace(), next);
        authority.assertHeld(session.workspace(), next);
    }

    // 【補足】セッション作成時に保存（凍結）した設定参照で解決するため、ワークスペースの config_ref 等が後で変わっても
    // 同じ結果になる。一方、世代やストレージ ID が変われば拒否する。
    @Test
    void resolvesSavedWorkspaceAndFrozenReferencesDespiteDefaultAndRegistryConfigChanges() throws Exception {
        SessionRecord session = createSession("storage", "child");
        Path root = Files.createDirectory(temp.resolve("root")).toRealPath();
        var resolver = resolver(session, root);
        var resolved = resolver.resolve(session.sessionId());
        assertThat(resolved.scope().getCanonicalCwd()).isEqualTo(root.toString());
        assertThat(resolved.binding().getCwdRelative()).isEqualTo("child");
        assertThat(resolved.scope().getWorkspaceId()).isEqualTo("workspace");
        assertThat(resolved.scope().getCapabilityDigest()).isEqualTo(WorkspaceExecutionProfile.CAPABILITY_DIGEST);
        jdbc.update("UPDATE ma_workspace SET config_ref = 'later', policy_ref = 'later' WHERE tenant_id = ?",
                session.tenantId());
        assertThat(resolver.resolve(session.sessionId())).isEqualTo(resolved);
        jdbc.update("UPDATE ma_workspace SET workspace_generation = 2 WHERE tenant_id = ?", session.tenantId());
        assertUnavailable(() -> resolver.resolve(session.sessionId()));
        jdbc.update("UPDATE ma_workspace SET workspace_generation = 1, storage_id = 'other' WHERE tenant_id = ?",
                session.tenantId());
        assertUnavailable(() -> resolver.resolve(session.sessionId()));
    }

    // 【補足】権限の降格・剥奪、セッションの削除、未知の凍結プロファイルのいずれでも解決を拒否する。
    @Test
    void refusesRevokedGrantsDeletedSessionsAndUnknownFrozenProfiles() throws Exception {
        SessionRecord session = createSession("storage", ".");
        var resolver = resolver(session, temp.toRealPath());
        jdbc.update("UPDATE ma_workspace_access SET role = 'READER' WHERE tenant_id = ?", session.tenantId());
        assertUnavailable(() -> resolver.resolve(session.sessionId()));
        jdbc.update("DELETE FROM ma_workspace_access WHERE tenant_id = ?", session.tenantId());
        assertUnavailable(() -> resolver.resolve(session.sessionId()));
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                + " VALUES (?, 'workspace', ?, 'OPERATOR')",
                session.tenantId(), "actor".getBytes(StandardCharsets.UTF_8));
        jdbc.update("UPDATE ma_session SET status = 'DELETED', deleted_at = 2 WHERE session_id = ?", session.sessionId());
        assertUnavailable(() -> resolver.resolve(session.sessionId()));
        jdbc.update("UPDATE ma_session SET status = 'ACTIVE', deleted_at = NULL,"
                + " workspace_config_ref = 'unknown', context_config_ref = ? WHERE session_id = ?",
                digest("unknown\0" + WorkspaceExecutionProfile.POLICY_REF), session.sessionId());
        assertUnavailable(() -> resolver.resolve(session.sessionId()));
    }

    // 【補足】古いセッションのスナップショット（オブジェクト）で認可を求めても、DB 上で削除・ストレージ変更されていれば拒否する。
    @Test
    void refusesStaleSessionSnapshotAfterDeletionOrBindingChange() {
        SessionRecord snapshot = createSession("storage", "child");
        authority.authorize(snapshot);
        jdbc.update("UPDATE ma_session SET status = 'DELETED', deleted_at = 2"
                + " WHERE session_id = ?", snapshot.sessionId());
        assertUnavailable(() -> authority.authorize(snapshot));

        jdbc.update("UPDATE ma_session SET status = 'ACTIVE', deleted_at = NULL,"
                + " workspace_storage_id = 'replacement' WHERE session_id = ?", snapshot.sessionId());
        assertUnavailable(() -> authority.authorize(snapshot));
    }

    // 【補足】物理マウントの検証（WorkspaceStorageGuard.verify）に失敗すると通常の認可は拒否する。
    // 受動的な接続（passive attachment）は検証なしでも許すが、アクセス権が無ければ拒否する。
    @Test
    void authorizationRefusesAnUnverifiedPhysicalMount() {
        SessionRecord session = createSession("storage", ".");
        WorkspaceStorageGuard guard = mock(WorkspaceStorageGuard.class);
        var checked = com.alibaba.qwen.code.managedagent.VerificationFixtures.configure(new JdbcWorkspaceExecutionStore(new com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate(dataSource),
                new DataSourceTransactionManager(dataSource), guard));
        doThrow(WorkspaceExecutionStore.unavailable()).when(guard).verify(session.workspace());
        assertUnavailable(() -> checked.authorize(session));
        checked.authorizePassiveAttachment(session);
        verify(guard).verify(session.workspace());
        jdbc.update("DELETE FROM ma_workspace_access WHERE tenant_id = ?", session.tenantId());
        assertUnavailable(() -> checked.authorizePassiveAttachment(session));
    }

    // 【補足】マウント設定の異常を拒否する: ディレクトリの置き換え、シンボリックリンク、複数マウントの重複（overlap）、マウント未設定。
    @Test
    void rejectsMissingReplacedSymlinkAndOverlappingMounts() throws Exception {
        SessionRecord session = createSession("storage", ".");
        Path root = Files.createDirectory(temp.resolve("root")).toRealPath();
        var resolver = resolver(session, root);
        Files.move(root, temp.resolve("old"));
        Files.createDirectory(root);
        assertUnavailable(() -> resolver.resolve(session.sessionId()));
        Path link = temp.resolve("link");
        Files.createSymbolicLink(link, root);
        assertThatThrownBy(() -> resolver(session, link)).isInstanceOf(IllegalStateException.class);
        var properties = properties(List.of(new WorkspaceMount(session.tenantId(), "storage", root.toString()),
                new WorkspaceMount("other-tenant", "other-storage", root.toString())));
        assertThatThrownBy(() -> new WorkspaceRuntimeResolver(sessions, authority, properties))
                .hasMessageContaining("overlap");
        var missing = new WorkspaceRuntimeResolver(sessions, authority, properties(List.of()));
        assertUnavailable(() -> missing.resolve(session.sessionId()));
    }

    // 【補足】設定 boundSessionIsolationClass で、解決されるスコープの隔離クラス（session / workspace）が切り替わる。
    @Test
    void boundSessionIsolationSwitchesTheResolvedScope() throws Exception {
        SessionRecord session = createSession("storage", ".");
        Path root = Files.createDirectory(temp.resolve("root")).toRealPath();
        assertThat(resolver(session, root).resolve(session.sessionId()).scope().getIsolationClass())
                .isEqualTo("session");
        var properties = properties(List.of(new WorkspaceMount(session.tenantId(),
                session.workspace().getStorageId(), root.toString())));
        properties.getRuntimeBroker().setBoundSessionIsolationClass("workspace");
        var resolver = new WorkspaceRuntimeResolver(sessions, authority, properties);
        assertThat(resolver.resolve(session.sessionId()).scope().getIsolationClass()).isEqualTo("workspace");
    }

    // 【補足】共有配置（workspace 隔離）では isolationKey が空になるため、Harness セッション ID は別引数で渡す必要がある（過去の不具合の回帰テスト）。
    @Test
    void sharedPlacementResolvesTheHarnessSessionSeparatelyFromTheEmptyIsolationKey() throws Exception {
        SessionRecord session = createSession("storage", ".");
        Path root = Files.createDirectory(temp.resolve("root")).toRealPath();
        var properties = properties(List.of(new WorkspaceMount(session.tenantId(),
                session.workspace().getStorageId(), root.toString())));
        properties.getRuntimeBroker().setBoundSessionIsolationClass("workspace");
        var resolver = new WorkspaceRuntimeResolver(sessions, authority, properties);
        var resolved = resolver.resolve(session.sessionId());
        assertThat(resolved.scope().getIsolationClass()).isEqualTo("workspace");
        var local = mock(RuntimeProvisioner.class);
        when(local.kind()).thenReturn("local-process");
        when(local.createRequest(any(), any())).thenAnswer(invocation -> new RuntimeProvisionRequest(
                invocation.getArgument(0), invocation.getArgument(1), "local-process"));
        var provisioner = new WorkspaceRuntimeProvisioner(local, resolver, authority);
        // Before the fix the empty isolation key resolved the Session and failed
        // workspace_unavailable; the Harness Session id must travel on its own.
        // 修正前は空の分離キーでセッションを解決しようとして workspace_unavailable で失敗した。Harness
        // セッション ID は独立して渡す必要がある。
        var request = provisioner.createRequest(resolved.scope(), null, session.sessionId());
        assertThat(request.getIsolationKey()).isNull();
        assertThat(request.getStorageId()).isEqualTo("storage");
        assertThat(request.getScope()).isEqualTo(resolved.scope());
    }

    // 【補足】workspace 隔離では、同じワークスペースの 2 つのセッションが同一の配置要求になり、同じ束縛を共有する。
    @Test
    void boundSessionsConvergeOnOneSharedWorkspaceBinding() throws Exception {
        SessionRecord first = createSession("storage", ".");
        SessionRecord second = sessions.findSessionById(sessions.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(first.tenantId())
                .actorId("actor")
                .idempotencyKey("create-2")
                .requestDigest("sha256:" + "b".repeat(64))
                .agentId("qwen-code")
                .selection(new WorkspaceSelection("workspace", "."))
                .build()).sessionId()).orElseThrow();
        Path root = Files.createDirectory(temp.resolve("root")).toRealPath();
        var properties = properties(List.of(new WorkspaceMount(first.tenantId(),
                first.workspace().getStorageId(), root.toString())));
        properties.getRuntimeBroker().setBoundSessionIsolationClass("workspace");
        var resolver = new WorkspaceRuntimeResolver(sessions, authority, properties);
        var local = mock(RuntimeProvisioner.class);
        when(local.kind()).thenReturn("local-process");
        when(local.createRequest(any(), any())).thenAnswer(invocation -> new RuntimeProvisionRequest(
                invocation.getArgument(0), invocation.getArgument(1), "local-process"));
        var provisioner = new WorkspaceRuntimeProvisioner(local, resolver, authority);
        var firstRequest = provisioner.createRequest(resolver.resolve(first.sessionId()).scope(), null,
                first.sessionId());
        var secondRequest = provisioner.createRequest(resolver.resolve(second.sessionId()).scope(), null,
                second.sessionId());
        // The shared placement carries no per-Session key, so both Sessions place identically.
        // 共有配置はセッション固有のキーを持たないため、両セッションとも同じ配置になる。
        assertThat(secondRequest).isEqualTo(firstRequest);
        var bindings = bindings();
        assertThat(bindings.findOrCreate(secondRequest).getBindingId())
                .isEqualTo(bindings.findOrCreate(firstRequest).getBindingId());
    }

    // 【補足】共有配置の準備確認（requireMountCurrent）は、マウントのストレージ ID が一致しなければ拒否する。
    @Test
    void sharedPlacementReadyCheckValidatesTheWorkspaceMount() throws Exception {
        SessionRecord session = createSession("storage", ".");
        Path root = Files.createDirectory(temp.resolve("root")).toRealPath();
        var properties = properties(List.of(new WorkspaceMount(session.tenantId(),
                session.workspace().getStorageId(), root.toString())));
        properties.getRuntimeBroker().setBoundSessionIsolationClass("workspace");
        var resolver = new WorkspaceRuntimeResolver(sessions, authority, properties);
        var scope = resolver.resolve(session.sessionId()).scope();
        resolver.requireMountCurrent(scope, "storage");
        assertUnavailable(() -> resolver.requireMountCurrent(scope, "other-storage"));
    }

    // 【補足】別々の DB クライアント（JdbcWorkspaceExecutionStore インスタンス）が同時に claim しても両方成功してストレージを共有でき、
    // 互いの release が相手の保持を壊さない。別ワークスペース・別世代の束縛での claim は拒否される。
    @Test
    void independentSqlClientsShareStorageAndFenceStaleRelease() throws Exception {
        SessionRecord session = createSession("storage", ".");
        var created = sessions.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(session.tenantId())
                .actorId("actor")
                .idempotencyKey("second-create")
                .requestDigest("sha256:" + "b".repeat(64))
                .agentId("qwen-code")
                .selection(new WorkspaceSelection("workspace", "."))
                .build());
        var secondSession = sessions.findSessionById(created.sessionId()).orElseThrow();
        var binding = session.workspace();
        RuntimeSessionRecord first = holder(session, "first");
        RuntimeSessionRecord second = holder(secondSession, "second");
        var otherClient = com.alibaba.qwen.code.managedagent.VerificationFixtures.configure(new JdbcWorkspaceExecutionStore(new com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate(dataSource), new DataSourceTransactionManager(dataSource)));
        CyclicBarrier start = new CyclicBarrier(2);
        try (var pool = Executors.newFixedThreadPool(2)) {
            var one = pool.submit(() -> contend(authority, binding, first, start));
            var two = pool.submit(() -> contend(otherClient, binding, second, start));
            assertThat(one.get(5, TimeUnit.SECONDS)).isTrue();
            assertThat(two.get(5, TimeUnit.SECONDS)).isTrue();
            authority.assertHeld(binding, first);
            otherClient.assertHeld(binding, second);
            authority.release(binding, first);
            otherClient.assertHeld(binding, second);
            otherClient.claim(binding, first);
            authority.release(binding, second);
            authority.assertHeld(binding, first);
            ContextBinding changedGeneration = new ContextBinding(binding.getTenantId(), "other-workspace", 2,
                    binding.getStorageId(), "child", binding.getContextConfigRef(), 1);
            assertUnavailable(() -> otherClient.claim(changedGeneration, second));
            authority.release(binding, first);
            var undo = ready(holder(secondSession, "undo"));
            otherClient.claim(binding, undo);
            otherClient.beginRewind(binding, undo);
            otherClient.endRewind(binding, undo);
            otherClient.release(binding, undo);
        }
    }

    // 【補足】固定プロファイルのダイジェストが「各参照を NUL 区切りで連結した SHA-256」と一致することを確認する。
    // TypeScript 側（ワーカー）でも同じ計算をするため、言語間で値がずれないことを保証する。
    @Test
    void fixedProfileMatchesCrossLanguageDigestDerivation() throws Exception {
        String refs = WorkspaceExecutionProfile.CONFIG_REF + "\0" + WorkspaceExecutionProfile.POLICY_REF;
        assertThat(digest(refs)).isEqualTo(WorkspaceExecutionProfile.CONTEXT_CONFIG_REF);
        assertThat(digest(WorkspaceExecutionProfile.PROFILE + "\0" + refs)).isEqualTo(WorkspaceExecutionProfile.CAPABILITY_DIGEST);
    }

    // 【補足】結果不明（UNKNOWN）の実行を抱えたセッションは自分のメンバーシップを保持し続けるが、他のセッションの参加・離脱は妨げない。
    // UNKNOWN の実行は再ディスパッチ（再実行）もできない。
    @Test
    void unknownExecutionRetainsItsOwnMembershipWithoutBlockingAnotherSession() throws Exception {
        var session = createSession("storage", ".");
        var first = holder(session, "unknown");
        authority.claim(session.workspace(), first);
        var executions = new JdbcToolExecutionRepository(dataSource);
        var prepared = executions.findOrCreate(ToolExecutionRecord.prepared(UUID.randomUUID().toString(),
                UUID.randomUUID().toString(), first.getBindingId(), first.getRuntimeGeneration(), session.sessionId(),
                first.getRuntimeSessionId(), "prompt", "call", "digest", Map.of("sessionId", first.getRuntimeSessionId(),
                        "promptId", "prompt", "callId", "call", "argsDigest", "digest")));
        var dispatched = executions.claimDispatch(prepared.getExecutionCallId(), "original", Duration.ofMinutes(1));
        var unknown = executions.compareAndSet(dispatched, dispatched.withUnknown(), "original", dispatched.getDispatchGeneration());
        var created = sessions.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(session.tenantId())
                .actorId("actor")
                .idempotencyKey("neighbor")
                .requestDigest("sha256:" + "b".repeat(64))
                .agentId("qwen-code")
                .selection(new WorkspaceSelection("workspace", "."))
                .build());
        var neighbor = holder(sessions.findSessionById(created.sessionId()).orElseThrow(), "neighbor");
        authority.claim(session.workspace(), neighbor);
        authority.assertHeld(session.workspace(), first);
        authority.assertHeld(session.workspace(), neighbor);
        authority.release(session.workspace(), neighbor);
        assertThat(authority.isHeld(session.workspace(), neighbor)).isFalse();
        authority.assertHeld(session.workspace(), first);
        assertThat(executions.findByExecutionCallId(unknown.getExecutionCallId()).getState()).isEqualTo(ToolExecutionRecord.State.UNKNOWN);
        assertThat(executions.claimDispatch(unknown.getExecutionCallId(), "replay", Duration.ofMinutes(1))).isNull();
    }

    // 【補足】ファイル巻き戻し（rewind）は、同じワークスペースに他のメンバーが居ても実行でき、他のメンバーの保持も維持される。
    @org.junit.jupiter.params.ParameterizedTest
    @org.junit.jupiter.params.provider.ValueSource(booleans = {false, true})
    void rewindAllowsAnotherSessionWithCurrentMembership(boolean neighborHeld) throws Exception {
        var session = createSession("storage", ".");
        var fixture = transport(session);
        var ready = acquireReady(fixture);
        var created = sessions.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(session.tenantId())
                .actorId("actor")
                .idempotencyKey("neighbor")
                .requestDigest("sha256:" + "b".repeat(64))
                .agentId("qwen-code")
                .selection(new WorkspaceSelection("workspace", "."))
                .build());
        var neighbor = holder(sessions.findSessionById(created.sessionId()).orElseThrow(), "neighbor");
        authority.claim(session.workspace(), neighbor);
        var rewind = Map.<String, Object>of("kind", "raw-file-history", "action", "rewind", "promptId", "prompt");
        if (!neighborHeld) {
            authority.release(session.workspace(), neighbor);
        }
        var result = Map.of("state", Map.of(), "filesChanged", List.of("tracked.txt"), "filesFailed", List.of(), "conflict", false);
        when(fixture.http().control(any(), any(), eq(rewind))).thenReturn(CompletableFuture.completedFuture(result));
        assertThat(fixture.transport().control(fixture.lease(), ready.getSession(), rewind).toCompletableFuture().join())
                .isEqualTo(result);
        verify(fixture.http()).control(any(), any(), eq(rewind));
        if (neighborHeld) {
            authority.assertHeld(session.workspace(), neighbor);
        }
        authority.assertHeld(session.workspace(), ready);
    }

    // 【補足】rewind 中に後から別セッションが参加できる。rewind の結果が不明（応答喪失）なら、そのセッションだけが
    // 「rewind 未確定」状態を保持し: マウント返却は workspace_writer_unproven、新規ツール実行は not_started、再度の rewind は
    // workspace_rewind_recovery_required で拒否される。成功時は通常どおり両者が保持できる。
    @org.junit.jupiter.params.ParameterizedTest
    @org.junit.jupiter.params.provider.ValueSource(booleans = {false, true})
    void rewindAllowsLateSessionsAndRetainsOnlyItsOwnPendingStateOnUncertainty(boolean uncertain) throws Exception {
        var session = createSession("storage", ".");
        var fixture = transport(session);
        var ready = acquireReady(fixture);
        var rival = holder(neighbor(session), "late");
        var operation = Map.<String, Object>of("kind", "raw-file-history", "action", "rewind", "promptId", "prompt");
        var response = new CompletableFuture<Object>();
        when(fixture.http().control(any(), any(), eq(operation))).thenReturn(response);
        var rewinding = fixture.transport().control(fixture.lease(), ready.getSession(), operation).toCompletableFuture();
        authority.claim(session.workspace(), rival);
        authority.assertHeld(session.workspace(), rival);
        assertThat(authority.hasPendingRewind(ready)).isTrue();
        if (uncertain) {
            response.completeExceptionally(new IllegalStateException("lost rewind result"));
            assertThatThrownBy(rewinding::join).hasRootCauseMessage("lost rewind result");
            authority.claim(session.workspace(), rival);
            authority.assertHeld(session.workspace(), rival);
            assertThat(authority.hasPendingRewind(ready)).isTrue();
            assertThatThrownBy(() -> fixture.transport().releaseMount(fixture.lease(), ready.getSession()))
                    .isInstanceOfSatisfying(RuntimeBrokerException.class,
                            error -> assertThat(error.getCode()).isEqualTo("workspace_writer_unproven"));
            assertThat(fixture.transport().execute(fixture.lease(), ready.getSession(), Map.of()).toCompletableFuture().join())
                    .containsEntry("executionStatus", "not_started");
            verify(fixture.http(), never()).execute(any(), any(), any());
            assertThatThrownBy(() -> authority.beginRewind(session.workspace(), ready))
                    .isInstanceOfSatisfying(RuntimeBrokerException.class,
                            error -> assertThat(error.getCode()).isEqualTo("workspace_rewind_recovery_required"));
        } else {
            var result = Map.of("state", Map.of(), "filesChanged", List.of(), "filesFailed", List.of(), "conflict", false);
            response.complete(result);
            assertThat(rewinding.join()).isEqualTo(result);
            assertThat(authority.hasPendingRewind(ready)).isFalse();
            authority.claim(session.workspace(), rival);
            authority.assertHeld(session.workspace(), ready);
            authority.assertHeld(session.workspace(), rival);
        }
    }

    // 【補足】2 つのセッションの rewind がそれぞれ結果不明で失敗しても、互いの状態に干渉しないことを確認する。
    // 【推測】ここでは acquire していない（claim 前の）状態から control を呼ぶため、どちらも保持・rewind 中フラグを持たない結果になる。
    @Test
    void twoSessionsKeepIndependentPendingRewindsUntilTheirOwnConfirmedRelease() throws Exception {
        var session = createSession("storage", ".");
        var first = transport(session);
        var firstReady = acquireReady(first);
        var second = transport(neighbor(session));
        var secondReady = acquireReady(second);
        var operation = Map.<String, Object>of("kind", "raw-file-history", "action", "rewind", "promptId", "prompt");
        when(first.http().control(any(), any(), eq(operation)))
                .thenReturn(CompletableFuture.failedFuture(new IllegalStateException("first outcome unknown")));
        when(second.http().control(any(), any(), eq(operation)))
                .thenReturn(CompletableFuture.failedFuture(new IllegalStateException("second outcome unknown")));
        assertThatThrownBy(() -> first.transport().control(first.lease(), firstReady.getSession(), operation)
                .toCompletableFuture().join()).hasRootCauseMessage("first outcome unknown");
        assertThatThrownBy(() -> second.transport().control(second.lease(), secondReady.getSession(), operation)
                .toCompletableFuture().join()).hasRootCauseMessage("second outcome unknown");
        assertThat(authority.hasPendingRewind(firstReady)).isTrue();
        assertThat(authority.hasPendingRewind(secondReady)).isTrue();
        assertThat(first.transport().release(first.lease(), firstReady.getSession()).toCompletableFuture().join()).isTrue();
        assertThat(authority.hasPendingRewind(firstReady)).isFalse();
        assertThat(authority.isHeld(session.workspace(), firstReady)).isFalse();
        assertThat(authority.hasPendingRewind(secondReady)).isTrue();
        assertThat(authority.isHeld(session.workspace(), secondReady)).isTrue();
        assertThat(second.transport().release(second.lease(), secondReady.getSession()).toCompletableFuture().join()).isTrue();
        assertThat(authority.hasPendingRewind(secondReady)).isFalse();
        assertThat(authority.isHeld(session.workspace(), secondReady)).isFalse();
    }

    // 【補足】rewind は READY 状態で参加中のメンバーだけが開始できる（ACQUIRING や解放後は拒否）。
    @Test
    void rewindRequiresReadyOriginalMembership() throws Exception {
        var session = createSession("storage", ".");
        var fixture = transport(session);
        authority.claim(session.workspace(), fixture.record());
        assertUnavailable(() -> authority.beginRewind(session.workspace(), fixture.record()));
        var running = ready(fixture.record());
        authority.beginRewind(session.workspace(), running);
        authority.endRewind(session.workspace(), running);
        authority.release(session.workspace(), running);
        assertUnavailable(() -> authority.beginRewind(session.workspace(), running));
    }

    // 【補足】解放中（RELEASING）のセッションは新たに claim できず、ワーカーへのインストールや有効化も行わない。
    @Test
    void releasesAnUnclaimedSessionWithoutActivatingItOrReleasingTheWorkspaceHolder() throws Exception {
        SessionRecord session = createSession("storage", ".");
        var fixture = transport(session);
        var rival = ready(holder(session, "holder"));
        authority.claim(session.workspace(), rival);
        authority.beginRewind(session.workspace(), rival);
        var repository = new JdbcRuntimeSessionRepository(dataSource);
        var releasing = repository.compareAndSet(fixture.record(),
                fixture.record().withState(RuntimeSessionRecord.State.RELEASING, Instant.now()));
        assertThat(releasing).isNotNull();
        assertThat(fixture.transport().release(fixture.lease(), releasing.getSession()).toCompletableFuture().join()).isTrue();
        assertThat(authority.isHeld(session.workspace(), rival)).isTrue();
        assertThat(authority.hasPendingRewind(rival)).isTrue();
        assertUnavailable(() -> authority.claim(session.workspace(), releasing));
        verify(fixture.http(), never()).installContext(any(), any(), any(), any());
        verify(fixture.http(), never()).activateWorkspace(any(), any(), any(), any(Boolean.class));
    }

    // 【補足】マウントの返却（releaseMount）は保持者を外すだけで、ワーカー側の設置は残す。後の完全な解放では、
    // 保持者が居なくてもワーカーへの release と無効化（activateWorkspace(false)）を省略せずに送る。
    @Test
    void mountHandbackLeavesTheWorkerDetachOwedToTheLaterFullRelease() throws Exception {
        SessionRecord session = createSession("storage", ".");
        var fixture = transport(session);
        var binding = session.workspace();
        var runtimeSession = fixture.record().getSession();
        var ready = acquireReady(fixture);
        // #13800: the handback frees only the holder; the worker keeps the
        // installation a re-drive of this READY identity reuses.
        // #13800。返却で解放するのは保持者だけである。ワーカーは設置済みの状態を維持し、この READY
        // の識別情報での再実行時に再利用する。
        assertThat(fixture.transport().releaseMount(fixture.lease(), runtimeSession).toCompletableFuture().join())
                .isTrue();
        verify(fixture.http(), never()).release(any(), any());
        verify(fixture.http(), never()).activateWorkspace(any(), any(), any(), eq(false));
        var rival = holder(session, "rival");
        authority.claim(binding, rival);
        assertThat(new JdbcRuntimeSessionRepository(dataSource).compareAndSet(ready,
                ready.withState(RuntimeSessionRecord.State.RELEASING, Instant.now()))).isNotNull();
        assertThat(fixture.transport().release(fixture.lease(), runtimeSession).toCompletableFuture().join()).isTrue();
        // The detach the absent-holder shortcut would skip reaches the worker,
        // and the rival's mount survives it; a repeated release owes nothing.
        // 保持者不在なら省くはずだった切断要求がワーカーに届く。競合側のマウントは維持され、繰り返しの
        // 解放でもう行うべきことはない。
        verify(fixture.http()).release(fixture.lease(), runtimeSession);
        verify(fixture.http()).activateWorkspace(any(), any(), any(), eq(false));
        authority.assertHeld(binding, rival);
        assertThat(fixture.transport().release(fixture.lease(), runtimeSession).toCompletableFuture().join()).isTrue();
        verify(fixture.http()).release(fixture.lease(), runtimeSession);
    }

    // 【補足】後片付けの解放がワーカー側で失敗した後にマウントを返却しても、再試行時の解放はワーカーへ届く。
    @Test
    void mountHandbackAfterAFailedCleanupReleaseKeepsTheWorkerDetachOwed() throws Exception {
        SessionRecord session = createSession("storage", ".");
        var fixture = transport(session);
        var binding = session.workspace();
        var runtimeSession = fixture.record().getSession();
        var ready = acquireReady(fixture);
        assertThat(new JdbcRuntimeSessionRepository(dataSource).compareAndSet(ready,
                ready.withState(RuntimeSessionRecord.State.RELEASING, Instant.now()))).isNotNull();
        // #13800: the turn's cleanup release failed at the worker, so the
        // Session parks RELEASING with its installation still in place and
        // hands its mount back.
        // #13800。ターンの後片付けでワーカー側の解放に失敗したため、セッションは設置状態を残したまま
        // RELEASING で保留し、マウントを返却する。
        when(fixture.http().release(any(), any()))
                .thenReturn(CompletableFuture.failedFuture(new IllegalStateException("lost release")))
                .thenReturn(CompletableFuture.completedFuture(true));
        assertThatThrownBy(() -> fixture.transport().release(fixture.lease(), runtimeSession).toCompletableFuture().join())
                .hasRootCauseMessage("lost release");
        assertThat(fixture.transport().releaseMount(fixture.lease(), runtimeSession).toCompletableFuture().join())
                .isTrue();
        var rival = holder(session, "rival");
        authority.claim(binding, rival);
        // The retried cleanup release still reaches the worker and the
        // deactivation instead of the absent-holder shortcut.
        // 後片付けの解放を再試行するときも、保持者不在の早期終了に入らず、ワーカーへの呼び出しと無効化
        // まで到達する。
        assertThat(fixture.transport().release(fixture.lease(), runtimeSession).toCompletableFuture().join()).isTrue();
        verify(fixture.http(), times(2)).release(fixture.lease(), runtimeSession);
        verify(fixture.http()).activateWorkspace(any(), any(), any(), eq(false));
        authority.assertHeld(binding, rival);
    }

    // 【補足】一度もインストールしていないセッションの返却・解放では、ワーカーへの呼び出しは不要。
    @Test
    void mountHandbackOfANeverInstalledSessionOwesNoDetach() throws Exception {
        SessionRecord session = createSession("storage", ".");
        var fixture = transport(session);
        var rival = ready(holder(session, "holder"));
        authority.claim(session.workspace(), rival);
        authority.beginRewind(session.workspace(), rival);
        assertThat(fixture.transport().releaseMount(fixture.lease(), fixture.record().getSession())
                .toCompletableFuture().join()).isTrue();
        var releasing = new JdbcRuntimeSessionRepository(dataSource).compareAndSet(fixture.record(),
                fixture.record().withState(RuntimeSessionRecord.State.RELEASING, Instant.now()));
        assertThat(releasing).isNotNull();
        assertThat(fixture.transport().release(fixture.lease(), releasing.getSession()).toCompletableFuture().join())
                .isTrue();
        assertThat(authority.isHeld(session.workspace(), rival)).isTrue();
        assertThat(authority.hasPendingRewind(rival)).isTrue();
        verify(fixture.http(), never()).release(any(), any());
        verify(fixture.http(), never()).activateWorkspace(any(), any(), any(), any(Boolean.class));
    }

    // 【補足】返却したマウントを reclaimMount で取り戻せる。他のメンバーが居ても参加でき、繰り返し呼んでも安全。
    @Test
    void reclaimRejoinsAHandedBackMountAlongsideAnotherMember() throws Exception {
        SessionRecord session = createSession("storage", ".");
        var fixture = transport(session);
        var binding = session.workspace();
        var runtimeSession = fixture.record().getSession();
        var ready = acquireReady(fixture);
        fixture.transport().releaseMount(fixture.lease(), runtimeSession).toCompletableFuture().join();
        var rival = holder(session, "rival");
        authority.claim(binding, rival);
        fixture.transport().reclaimMount(fixture.lease(), runtimeSession).toCompletableFuture().join();
        authority.assertHeld(binding, rival);
        authority.release(binding, rival);
        fixture.transport().reclaimMount(fixture.lease(), runtimeSession).toCompletableFuture().join();
        authority.assertHeld(binding, ready);
        fixture.transport().reclaimMount(fixture.lease(), runtimeSession).toCompletableFuture().join();
        authority.assertHeld(binding, ready);
    }

    // 【補足】ワーカーへのインストール・有効化を成功させて acquire し、ランタイムセッションを READY にするヘルパー。
    private RuntimeSessionRecord acquireReady(TransportFixture fixture) {
        when(fixture.http().installContext(any(), any(), any(), any()))
                .thenReturn(CompletableFuture.completedFuture(Map.of()));
        when(fixture.http().activateWorkspace(any(), any(), any(), any(Boolean.class)))
                .thenReturn(CompletableFuture.completedFuture(null));
        fixture.transport().acquire(fixture.lease(), fixture.record().getSession()).toCompletableFuture().join();
        return new JdbcRuntimeSessionRepository(dataSource).compareAndSet(fixture.record(),
                fixture.record().withState(RuntimeSessionRecord.State.READY, Instant.now()));
    }

    // 【補足】acquire や release の応答が失われた（結果不明）場合は所有権を保持し続け、別のセッションが claim しても
    // 元の保持は維持される。解放が確定した後の古い（重複した）release は、新しい保持者の保持を外さない。
    @Test
    void ambiguousAcquireAndReleaseRetainOwnershipAndStaleReleaseCannotUnlockNewTurn() throws Exception {
        SessionRecord session = createSession("storage", ".");
        var fixture = transport(session);
        var binding = session.workspace();
        var runtimeSession = fixture.record().getSession();
        var rival = holder(session, "rival");
        when(fixture.http().installContext(any(), any(), any(), any()))
                .thenReturn(CompletableFuture.failedFuture(new IllegalStateException("lost response")));
        assertThatThrownBy(() -> fixture.transport().acquire(fixture.lease(), runtimeSession).toCompletableFuture().join())
                .hasRootCauseMessage("lost response");
        authority.claim(binding, rival);
        authority.assertHeld(binding, fixture.record());
        verify(fixture.http(), never()).activateWorkspace(any(), any(), any(), eq(true));
        when(fixture.http().installContext(any(), any(), any(), any())).thenReturn(CompletableFuture.completedFuture(Map.of()));
        when(fixture.http().activateWorkspace(any(), any(), any(), eq(true))).thenReturn(CompletableFuture.completedFuture(null));
        fixture.transport().acquire(fixture.lease(), runtimeSession).toCompletableFuture().join();
        authority.assertHeld(binding, fixture.record());
        assertThat(new JdbcRuntimeSessionRepository(dataSource).compareAndSet(fixture.record(),
                fixture.record().withState(RuntimeSessionRecord.State.RELEASING, Instant.now()))).isNotNull();
        when(fixture.http().activateWorkspace(any(), any(), any(), eq(false)))
                .thenReturn(CompletableFuture.failedFuture(new IllegalStateException("lost release")));
        assertThatThrownBy(() -> fixture.transport().release(fixture.lease(), runtimeSession).toCompletableFuture().join())
                .hasRootCauseMessage("lost release");
        authority.claim(binding, rival);
        authority.assertHeld(binding, fixture.record());
        when(fixture.http().activateWorkspace(any(), any(), any(), eq(false))).thenReturn(CompletableFuture.completedFuture(null));
        fixture.transport().release(fixture.lease(), runtimeSession).toCompletableFuture().join();
        authority.claim(binding, rival);
        fixture.transport().release(fixture.lease(), runtimeSession).toCompletableFuture().join();
        authority.assertHeld(binding, rival);
    }

    // 【補足】claim 後（有効化中）に認可が失われた場合、エラーは 503 runtime_session_acquire_failed（結果不明扱い）で、
    // 「未取得」ではない。所有権は保持したままになる。
    @Test
    void postClaimAuthorityRefusalIsNotReportedAsAnUnclaimedWorkspace() throws Exception {
        SessionRecord session = createSession("storage", ".");
        var fixture = transport(session);
        when(fixture.http().installContext(any(), any(), any(), any()))
                .thenReturn(CompletableFuture.completedFuture(Map.of()));
        when(fixture.http().activateWorkspace(any(), any(), any(), eq(true))).thenAnswer(ignored -> {
            jdbc.update("DELETE FROM ma_workspace_access WHERE tenant_id = ?", session.tenantId());
            return CompletableFuture.completedFuture(null);
        });
        assertThatThrownBy(() -> fixture.transport().acquire(fixture.lease(), fixture.record().getSession())
                .toCompletableFuture().join())
                .cause().isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
                    assertThat(error.getCode()).isEqualTo("runtime_session_acquire_failed");
                    assertThat(error.getStatusCode()).isEqualTo(503);
                });
        authority.assertHeld(session.workspace(), fixture.record());
        authority.claim(session.workspace(), holder(session, "rival"));
        authority.assertHeld(session.workspace(), fixture.record());
    }

    // 【補足】claim 後に同期的な例外が起きても同様に結果不明扱いで、所有権を保持する。
    @Test
    void synchronousPostClaimFailureRemainsUncertain() throws Exception {
        SessionRecord session = createSession("storage", ".");
        var fixture = transport(session);
        when(fixture.http().installContext(any(), any(), any(), any()))
                .thenThrow(WorkspaceExecutionStore.unavailable());
        assertThatThrownBy(() -> fixture.transport().acquire(fixture.lease(), fixture.record().getSession()))
                .isInstanceOfSatisfying(RuntimeBrokerException.class, error ->
                        assertThat(error.getCode()).isEqualTo("runtime_session_acquire_failed"));
        authority.assertHeld(session.workspace(), fixture.record());
    }

    // The shared directory rule also fences the acquire path before the
    // storage claim: a sealed directory refuses before installContext or
    // ownership.claim can run.
    // 共通のディレクトリ規則は取得経路でもストレージの操作権を取る前に適用する。
    // アクセスを閉じたディレクトリなら installContext や ownership.claim の前に拒否する。
    // 【補足】読めないディレクトリ（パーミッション 000）は claim より前に拒否する。POSIX 権限が効かない環境（root 実行など）ではスキップ。
    @Test
    void refusesAnUnreadableSessionDirectoryBeforeClaimingStorage() throws Exception {
        org.junit.jupiter.api.Assumptions.assumeTrue(java.nio.file
                .FileSystems.getDefault().supportedFileAttributeViews()
                .contains("posix"));
        SessionRecord session = createSession("storage", "sealed");
        java.nio.file.Path sealed = java.nio.file.Files.createDirectory(
                temp.resolve("sealed"));
        java.nio.file.Files.setPosixFilePermissions(sealed,
                java.nio.file.attribute.PosixFilePermissions
                        .fromString("---------"));
        org.junit.jupiter.api.Assumptions.assumeTrue(
                !java.nio.file.Files.isReadable(sealed)
                        || !java.nio.file.Files.isExecutable(sealed),
                "POSIX permission checks are not enforced for this uid");
        try {
            var fixture = transport(session);
            assertUnavailable(() -> fixture.transport().acquire(
                    fixture.lease(), fixture.record().getSession()));
            verify(fixture.http(), never()).installContext(any(), any(),
                    any(), any());
            // The ordering the name claims: no claim was recorded, so a
            // rival can still take the storage. A claim-before-validate
            // mutant strands the rival behind workspace_busy instead.
            // 名前が示す順序を確認する。操作権はまだ記録されていないため、別の処理がストレージを取得
            // できる。検証前に取得するよう変えた実装では、競合側が workspace_busy で止まってしまう。
            authority.claim(session.workspace(), holder(session, "rival"));
        } finally {
            java.nio.file.Files.setPosixFilePermissions(sealed,
                    java.nio.file.attribute.PosixFilePermissions
                            .fromString("rwx------"));
        }
    }

    // 【補足】存在しない cwd とシンボリックリンクの cwd も claim より前に拒否し、他のセッションの claim を妨げない。
    @Test
    void refusesMissingOrLinkedSessionDirectoryBeforeClaimingStorage() throws Exception {
        for (String cwd : List.of("missing", "link")) {
            SessionRecord session = createSession("storage", cwd);
            var fixture = transport(session);
            if (cwd.equals("link")) {
                Files.createSymbolicLink(temp.resolve("link"), Files.createDirectory(temp.resolve("outside")));
            }
            assertUnavailable(() -> fixture.transport().acquire(fixture.lease(), fixture.record().getSession()));
            verify(fixture.http(), never()).installContext(any(), any(), any(), any());
            authority.claim(session.workspace(), holder(session, "rival"));
        }
    }

    // The ENOTDIR shape on the acquire path: a persisted cwd under a plain
    // file is structural data, and the Turn must fail immediately with the
    // accurate terminal code — never 31 seconds of retries recorded as
    // hosted_harness_unavailable, nor a RECOVERY_BLOCKED park. assertUnavailable
    // pins both the code and isRetryable()==false, so folding the anomaly
    // into the probe's transient arm here reddens this test.
    // 取得経路の ENOTDIR の場合。保存した cwd が通常ファイルの下にあれば構造上のデータ問題なので、
    // 正確な終端コードでターンを直ちに失敗させる。hosted_harness_unavailable として31秒間再試行した
    // り、RECOVERY_BLOCKED で保留したりしない。assertUnavailable がコードと isRetryable()==false
    // の両方を確認し、一時的な検査障害に分類し直すとテストが失敗する。
    @Test
    void refusesAPlainFileDescendantCwdTerminallyBeforeClaimingStorage() throws Exception {
        Files.writeString(temp.resolve("plain-file"), "nothing inside");
        SessionRecord session = createSession("storage", "plain-file/sub");
        var fixture = transport(session);
        assertUnavailable(() -> fixture.transport().acquire(
                fixture.lease(), fixture.record().getSession()));
        verify(fixture.http(), never()).installContext(any(), any(), any(), any());
        authority.claim(session.workspace(), holder(session, "rival"));
    }

    // 【補足】シェルの出力キャプチャ（publisher）付きの実行は v3 プロトコル（executeV3）で送られ、送信内容とキャプチャ情報が
    // 正しく分けられることを確認する。認可を失った後は新しい publisher の設置は拒否されるが、元の実行の
    // status / cancel / acknowledge は v3 で続けられる。
    @Test
    void routesCapturedShellAndOriginalCleanupThroughV3AfterRevocation() throws Exception {
        SessionRecord session = createSession("storage", ".");
        var fixture = transport(session);
        var runtimeSession = fixture.record().getSession();
        authority.claim(session.workspace(), fixture.record());
        Map<String, Object> publisher = Map.of("url", "http://127.0.0.1:1234/internal/hosted-shell-publisher/v1",
                "token", "a".repeat(43));
        when(fixture.http().installPublisherV3(any(), any(), any(), any())).thenReturn(CompletableFuture.completedFuture(Map.of()));
        fixture.transport().installPublisher(fixture.lease(), runtimeSession, publisher, null).toCompletableFuture().join();
        Map<String, Object> reference = Map.of("sessionId", runtimeSession.getRuntimeSessionId(), "promptId", "turn",
                "callId", "worker-call", "argsDigest", "sha256:" + "a".repeat(64), "runtimeProtocol", 3,
                "inputDigest", "b".repeat(64), "executionCallId", "execution", "toolName", "run_shell_command",
                "input", Map.of("command", "pwd"));
        Map<String, Object> result = Map.of("executionStatus", "success", "responseParts", List.of());
        Map<String, Object> response = Map.of("protocolVersion", 3, "toolResult", "managed-tool-result/1",
                "state", "settled", "lastSequence", 2, "result", result);
        when(fixture.http().executeV3(any(), any(), any(), any())).thenReturn(CompletableFuture.completedFuture(response));
        assertThat(fixture.transport().execute(fixture.lease(), runtimeSession, reference).toCompletableFuture().join())
                .isEqualTo(result);
        @SuppressWarnings({"rawtypes", "unchecked"})
        ArgumentCaptor<Map<String, Object>> wire = ArgumentCaptor.forClass((Class) Map.class);
        @SuppressWarnings({"rawtypes", "unchecked"})
        ArgumentCaptor<Map<String, Object>> capture = ArgumentCaptor.forClass((Class) Map.class);
        verify(fixture.http()).executeV3(eq(fixture.lease()), eq(runtimeSession), wire.capture(), capture.capture());
        assertThat(wire.getValue()).containsEntry("argsDigest", "b".repeat(64))
                .doesNotContainKeys("runtimeProtocol", "inputDigest", "executionCallId");
        assertThat(capture.getValue()).containsEntry("sessionId", session.sessionId())
                .containsEntry("tenantId", session.tenantId()).containsEntry("bindingGeneration", "1")
                .containsEntry("executionCallId", "execution");
        verify(fixture.http(), never()).execute(any(), any(), any());
        jdbc.update("DELETE FROM ma_workspace_access WHERE tenant_id = ?", session.tenantId());
        assertUnavailable(() -> fixture.transport().installPublisher(fixture.lease(), runtimeSession, publisher, null));
        when(fixture.http().statusV3(any(), any(), any(), eq(0L))).thenReturn(CompletableFuture.completedFuture(response));
        when(fixture.http().cancelV3(any(), any(), any())).thenReturn(CompletableFuture.completedFuture(response));
        when(fixture.http().acknowledgeV3(any(), any(), any(), any())).thenReturn(CompletableFuture.completedFuture(response));
        Map<String, Object> status = Map.of("state", "settled", "result", result);
        assertThat(fixture.transport().status(fixture.lease(), runtimeSession, reference, 0).toCompletableFuture().join()).isEqualTo(status);
        assertThat(fixture.transport().cancel(fixture.lease(), runtimeSession, reference).toCompletableFuture().join()).isEqualTo(status);
        assertThat(fixture.transport().acknowledge(fixture.lease(), runtimeSession, reference, Map.of()).toCompletableFuture().join()).isEqualTo(status);
    }

    // 【補足】認可を失った後、新しい実行は not_started で拒否（ワーカーに送らない）。一方で既存作業の cancel / status / release は可能。
    @Test
    void rechecksAuthorityBeforeNewDispatchButAllowsOriginalCleanupAfterRevocation() throws Exception {
        SessionRecord session = createSession("storage", ".");
        var fixture = transport(session);
        var runtimeSession = fixture.record().getSession();
        authority.claim(session.workspace(), fixture.record());
        jdbc.update("DELETE FROM ma_workspace_access WHERE tenant_id = ?", session.tenantId());
        assertThat(fixture.transport().execute(fixture.lease(), runtimeSession, Map.of()).toCompletableFuture().join())
                .containsEntry("executionStatus", "not_started")
                .containsEntry("error", Map.of("type", "workspace_unavailable",
                        "message", "Workspace execution was refused before dispatch."));
        assertThat(fixture.transport().execute(fixture.lease(), runtimeSession,
                Map.of("dispatchMode", "deferred"), Map.of("toolName", "write_file", "input", Map.of()))
                .toCompletableFuture().join()).containsEntry("executionStatus", "not_started");
        verify(fixture.http(), never()).execute(any(), any(), any());
        verify(fixture.http(), never()).execute(any(), any(), any(), any());
        when(fixture.http().cancel(any(), any(), any())).thenReturn(CompletableFuture.completedFuture(Map.of("state", "settled")));
        when(fixture.http().status(any(), any(), any(), eq(0L))).thenReturn(CompletableFuture.completedFuture(Map.of("state", "settled")));
        when(fixture.http().activateWorkspace(any(), any(), any(), eq(false))).thenReturn(CompletableFuture.completedFuture(null));
        fixture.transport().cancel(fixture.lease(), runtimeSession, Map.of()).toCompletableFuture().join();
        fixture.transport().status(fixture.lease(), runtimeSession, Map.of(), 0).toCompletableFuture().join();
        assertThat(fixture.transport().release(fixture.lease(), runtimeSession).toCompletableFuture().join()).isTrue();
        authority.claim(session.workspace(), holder(session, "next"));
    }

    // 【補足】MCP の構成（mcp-configure）は所有権が必要（無ければ workspace_busy）。認可を失った後は configure / discover は拒否、
    // status / cancel / release（後片付け系）は元の所有者として続けられる。
    @Test
    void mcpAdmissionRequiresOwnershipAndRecoveryUsesTheOriginalOwnerAfterRevocation() throws Exception {
        SessionRecord session = createSession("storage", ".");
        var fixture = transport(session);
        var runtimeSession = fixture.record().getSession();
        Map<String, Object> configure = mcpControl(session, "mcp-configure");
        assertBusy(() -> fixture.transport().control(fixture.lease(), runtimeSession, configure));
        verify(fixture.http(), never()).control(any(), any(), any());
        authority.claim(session.workspace(), fixture.record());
        when(fixture.http().control(any(), any(), any())).thenReturn(CompletableFuture.completedFuture(Map.of("state", "running")));
        assertThat(fixture.transport().control(fixture.lease(), runtimeSession, configure).toCompletableFuture().join())
                .isEqualTo(Map.of("state", "running"));
        jdbc.update("DELETE FROM ma_workspace_access WHERE tenant_id = ?", session.tenantId());
        for (String kind : List.of("mcp-configure", "mcp-discover")) {
            assertUnavailable(() -> fixture.transport().control(fixture.lease(), runtimeSession, mcpControl(session, kind)));
        }
        for (String kind : List.of("mcp-status", "mcp-cancel", "mcp-release")) {
            Map<String, Object> operation = mcpControl(session, kind);
            fixture.transport().control(fixture.lease(), runtimeSession, operation).toCompletableFuture().join();
            verify(fixture.http()).control(fixture.lease(), runtimeSession, operation);
        }
        authority.assertHeld(session.workspace(), fixture.record());
    }

    // 【補足】マウント検証が失敗する状態でも、MCP の後片付け系操作は元の所有者として続けられ、所有者行は変化しない。
    // 保持者が別人に変わっていれば workspace_busy で拒否する。
    @Test
    void mcpRecoveryKeepsExactOwnershipWhenTheVerifiedMountIsUnavailable() throws Exception {
        SessionRecord session = createSession("storage", ".");
        var fixture = transport(session);
        var runtimeSession = fixture.record().getSession();
        authority.claim(session.workspace(), fixture.record());
        WorkspaceStorageGuard guard = mock(WorkspaceStorageGuard.class);
        var checked = com.alibaba.qwen.code.managedagent.VerificationFixtures.configure(new JdbcWorkspaceExecutionStore(new com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate(dataSource),
                new DataSourceTransactionManager(dataSource), guard));
        doThrow(WorkspaceExecutionStore.unavailable()).when(guard).verify(session.workspace());
        var transport = new WorkspaceRuntimeTransport(fixture.http(), resolver(session, temp.toRealPath()),
                checked, fixture.bindings(), new JdbcRuntimeSessionRepository(dataSource));
        assertUnavailable(() -> transport.control(fixture.lease(), runtimeSession, mcpControl(session, "mcp-configure")));
        verify(fixture.http(), never()).control(any(), any(), any());
        jdbc.update("DELETE FROM ma_workspace_access WHERE tenant_id = ?", session.tenantId());
        String storageKey = com.alibaba.qwen.code.managedagent.persistence.WorkspaceTestStorage.key(session.tenantId(), session.workspace().getStorageId());
        var originalHolder = jdbc.queryForMap("SELECT " + ManagedSchemaProjection.STORAGE_OWNER.columns() + " FROM ma_storage_owner WHERE physical_id = ?", storageKey);
        when(fixture.http().control(any(), any(), any())).thenReturn(CompletableFuture.completedFuture(Map.of("state", "settled")));
        for (String kind : List.of("mcp-status", "mcp-cancel", "mcp-release")) {
            Map<String, Object> operation = mcpControl(session, kind);
            transport.control(fixture.lease(), runtimeSession, operation).toCompletableFuture().join();
            verify(fixture.http()).control(fixture.lease(), runtimeSession, operation);
        }
        assertThat(jdbc.queryForMap("SELECT " + ManagedSchemaProjection.STORAGE_OWNER.columns() + " FROM ma_storage_owner WHERE physical_id = ?", storageKey)).isEqualTo(originalHolder);
        jdbc.update("UPDATE ma_storage_owner SET holder_id = 'another-owner' WHERE physical_id = ?", storageKey);
        assertBusy(() -> transport.control(fixture.lease(), runtimeSession, mcpControl(session, "mcp-status")));
    }

    // 【補足】置き換えられたリースや LOST になったランタイムを使った MCP の照会は拒否する（ワーカーに送らない）。
    @Test
    void mcpLookupCannotUseAReplacedLeaseOrLostRuntime() throws Exception {
        SessionRecord session = createSession("storage", ".");
        var fixture = transport(session);
        var runtimeSession = fixture.record().getSession();
        authority.claim(session.workspace(), fixture.record());
        Map<String, Object> lookup = mcpControl(session, "mcp-status");
        RuntimeLease changed = new RuntimeLease("replacement", fixture.lease().getEndpoint(), fixture.lease().getToken(),
                fixture.lease().getLeaseId(), fixture.lease().getEpoch() + 1);
        assertUnavailable(() -> fixture.transport().control(changed, runtimeSession, lookup));
        assertThat(fixture.bindings().compareAndSet(fixture.runtime(),
                fixture.runtime().withState(RuntimeBindingRecord.State.LOST, fixture.lease(), Instant.now()))).isNotNull();
        assertUnavailable(() -> fixture.transport().control(fixture.lease(), runtimeSession, lookup));
        verify(fixture.http(), never()).control(any(), any(), any());
        authority.assertHeld(session.workspace(), fixture.record());
    }

    // 【補足】フックについても MCP と同じ規則: 実行（hook-execute / hook-catalog）は所有権と認可が必要、
    // status / cancel は認可を失っても元の所有者として続けられる。
    @Test
    void hookAdmissionRequiresOwnershipAndRecoveryUsesTheOriginalOwnerAfterRevocation() throws Exception {
        SessionRecord session = createSession("storage", ".");
        var fixture = transport(session);
        var runtimeSession = fixture.record().getSession();
        Map<String, Object> configure = hookControl(session, "hook-execute");
        assertBusy(() -> fixture.transport().control(fixture.lease(), runtimeSession, configure));
        verify(fixture.http(), never()).control(any(), any(), any());
        authority.claim(session.workspace(), fixture.record());
        when(fixture.http().control(any(), any(), any())).thenReturn(CompletableFuture.completedFuture(Map.of("state", "running")));
        assertThat(fixture.transport().control(fixture.lease(), runtimeSession, configure).toCompletableFuture().join())
                .isEqualTo(Map.of("state", "running"));
        jdbc.update("DELETE FROM ma_workspace_access WHERE tenant_id = ?", session.tenantId());
        for (String kind : List.of("hook-execute", "hook-catalog")) {
            assertUnavailable(() -> fixture.transport().control(fixture.lease(), runtimeSession, hookControl(session, kind)));
        }
        for (String kind : List.of("hook-status", "hook-cancel")) {
            Map<String, Object> operation = hookControl(session, kind);
            fixture.transport().control(fixture.lease(), runtimeSession, operation).toCompletableFuture().join();
            verify(fixture.http()).control(fixture.lease(), runtimeSession, operation);
        }
        authority.assertHeld(session.workspace(), fixture.record());
    }

    // 【補足】フックの照会も、置き換えられたリースや LOST のランタイムでは拒否する。
    @Test
    void hookLookupCannotUseAReplacedLeaseOrLostRuntime() throws Exception {
        SessionRecord session = createSession("storage", ".");
        var fixture = transport(session);
        var runtimeSession = fixture.record().getSession();
        authority.claim(session.workspace(), fixture.record());
        Map<String, Object> lookup = hookControl(session, "hook-status");
        RuntimeLease changed = new RuntimeLease("replacement", fixture.lease().getEndpoint(), fixture.lease().getToken(),
                fixture.lease().getLeaseId(), fixture.lease().getEpoch() + 1);
        assertUnavailable(() -> fixture.transport().control(changed, runtimeSession, lookup));
        assertThat(fixture.bindings().compareAndSet(fixture.runtime(),
                fixture.runtime().withState(RuntimeBindingRecord.State.LOST, fixture.lease(), Instant.now()))).isNotNull();
        assertUnavailable(() -> fixture.transport().control(fixture.lease(), runtimeSession, lookup));
        verify(fixture.http(), never()).control(any(), any(), any());
        authority.assertHeld(session.workspace(), fixture.record());
    }

    // 【補足】セッションのクローズ処理中（CLOSE 操作を処理中・ドレイン要求済み）でも、クローズ用のフックは元のランタイムで
    // 実行できるが、MCP 構成は拒否される。認可を失えばフック実行も拒否される（status は可）。
    @Test
    void legacyCloseHooksUseTheOriginalRuntimeAndStillCheckCurrentAuthorization() throws Exception {
        SessionRecord session = createSession("storage", ".");
        var fixture = transport(session);
        var runtimeSession = fixture.record().getSession();
        authority.claim(session.workspace(), fixture.record());
        var closeProperties = new ManagedAgentProperties();
        closeProperties.getHarness().setWorkspaceFilesEnabled(true);
        var closeStore = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, new ObjectMapper(), java.time.Clock.systemUTC(), ignored -> {},
                new JdbcManagedWorkspaceRegistry(jdbc), closeProperties, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        new TransactionTemplate(new DataSourceTransactionManager(dataSource)).execute(status -> {
            var admittedClose = closeStore.beginWorkspaceClose(session.tenantId(), session.sessionId(), "actor", "actor", "close", "digest", true);
            return closeStore.claimOperation(session.tenantId(), session.sessionId(), admittedClose.operation().operationId(),
                    "fixture-close-worker", Duration.ofMinutes(1)).orElseThrow();
        });
        fixture.bindings().requestHarnessDrain(session.tenantId(), session.sessionId());
        when(fixture.http().control(any(), any(), any())).thenReturn(CompletableFuture.completedFuture(Map.of("state", "settled")));
        for (String kind : List.of("hook-execute", "hook-catalog")) {
            Map<String, Object> hook = hookControl(session, kind);
            fixture.transport().control(fixture.lease(), runtimeSession, hook).toCompletableFuture().join();
            verify(fixture.http()).control(fixture.lease(), runtimeSession, hook);
        }
        assertUnavailable(() -> fixture.transport().control(fixture.lease(), runtimeSession, mcpControl(session, "mcp-configure")));
        jdbc.update("DELETE FROM ma_workspace_access WHERE tenant_id = ?", session.tenantId());
        assertUnavailable(() -> fixture.transport().control(fixture.lease(), runtimeSession, hookControl(session, "hook-execute")));
        fixture.transport().control(fixture.lease(), runtimeSession, hookControl(session, "hook-status")).toCompletableFuture().join();
        authority.assertHeld(session.workspace(), fixture.record());
        jdbc.update("UPDATE ma_operation SET state = 'COMPLETED', delivery_state = 'CONFIRMED', claim_until = NULL"
                + " WHERE tenant_id = ? AND session_id = ? AND operation_kind = 'CLOSE'", session.tenantId(), session.sessionId());
    }

    // 【補足】フック制御の要求（kind・operationId・sessionKey）を組み立てるヘルパー。
    private static Map<String, Object> hookControl(SessionRecord session, String kind) {
        return Map.of("kind", kind, "operationId", kind,
                "sessionKey", Map.of("tenantId", session.tenantId(),
                        "workspaceId", session.workspace().getWorkspaceId(), "sessionId", session.sessionId()));
    }

    // 【補足】MCP 制御の要求を組み立てるヘルパー（形はフックと同じ）。
    private static Map<String, Object> mcpControl(SessionRecord session, String kind) {
        return Map.of("kind", kind, "operationId", kind,
                "sessionKey", Map.of("tenantId", session.tenantId(),
                        "workspaceId", session.workspace().getWorkspaceId(), "sessionId", session.sessionId()));
    }

    // 【補足】認可を失っても v3 の既存呼び出しの status / cancel / acknowledge は続けられる。新しい executeV3 は
    // ワーカーへ送らず、settled + not_started（workspace_unavailable）の結果を返す。
    @Test
    void v3OriginalControlSurvivesWorkspaceAuthorizationLossWithoutNewDispatch() throws Exception {
        SessionRecord session = createSession("storage", ".");
        var fixture = transport(session);
        var runtimeSession = fixture.record().getSession();
        authority.claim(session.workspace(), fixture.record());
        jdbc.update("DELETE FROM ma_workspace_access WHERE tenant_id = ?", session.tenantId());
        Map<String, Object> original = Map.of("callId", "original");
        when(fixture.http().statusV3(any(), any(), any(), eq(0L)))
                .thenReturn(CompletableFuture.completedFuture(Map.of("state", "executing")));
        when(fixture.http().cancelV3(any(), any(), any()))
                .thenReturn(CompletableFuture.completedFuture(Map.of("state", "cancel_requested")));
        when(fixture.http().acknowledgeV3(any(), any(), any(), any()))
                .thenReturn(CompletableFuture.completedFuture(Map.of("state", "settled")));
        assertThat(fixture.transport().statusV3(fixture.lease(), runtimeSession, original, 0)
                .toCompletableFuture().join()).containsEntry("state", "executing");
        assertThat(fixture.transport().cancelV3(fixture.lease(), runtimeSession, original)
                .toCompletableFuture().join()).containsEntry("state", "cancel_requested");
        assertThat(fixture.transport().acknowledgeV3(fixture.lease(), runtimeSession, original, Map.of())
                .toCompletableFuture().join()).containsEntry("state", "settled");
        Map<String, Object> refusal = fixture.transport().executeV3(fixture.lease(), runtimeSession,
                original, Map.of(), Map.of()).toCompletableFuture().join();
        assertThat(refusal).containsEntry("state", "settled");
        Map<?, ?> result = (Map<?, ?>) refusal.get("result");
        assertThat(result.get("executionStatus")).isEqualTo("not_started");
        assertThat(result.get("capture")).isNull();
        assertThat(result.get("error")).isEqualTo(Map.of("type", "workspace_unavailable",
                "message", "Workspace execution was refused before dispatch."));
        verify(fixture.http(), never()).executeV3(any(), any(), any(), any(), any());
    }

    // 【補足】control 操作は種類ごとに認可を再確認する（prepare は拒否、history は許可）。release はワーカー側の後片付けが
    // 成功するまで無効化（activateWorkspace(false)）を送らず、所有権も保持する。
    @Test
    void controlsRecheckWorkspaceAuthorityAndReleaseWaitsForProviderCleanup() throws Exception {
        SessionRecord session = createSession("storage", ".");
        var fixture = transport(session);
        var runtimeSession = fixture.record().getSession();
        authority.claim(session.workspace(), fixture.record());
        when(fixture.http().control(any(), any(), any())).thenReturn(CompletableFuture.completedFuture(Map.of()));
        fixture.transport().control(fixture.lease(), runtimeSession, Map.of("kind", "manifest"))
                .toCompletableFuture().join();
        jdbc.update("DELETE FROM ma_workspace_access WHERE tenant_id = ?", session.tenantId());
        assertUnavailable(() -> fixture.transport().control(fixture.lease(), runtimeSession, Map.of("kind", "prepare")));
        verify(fixture.http(), never()).control(any(), any(), eq(Map.of("kind", "prepare")));
        fixture.transport().control(fixture.lease(), runtimeSession, Map.of("kind", "history"))
                .toCompletableFuture().join();
        when(fixture.http().release(any(), any())).thenReturn(CompletableFuture.failedFuture(new IllegalStateException("busy")));
        assertThatThrownBy(() -> fixture.transport().release(fixture.lease(), runtimeSession).toCompletableFuture().join())
                .hasRootCauseMessage("busy");
        verify(fixture.http(), never()).activateWorkspace(any(), any(), any(), eq(false));
        authority.assertHeld(session.workspace(), fixture.record());
        when(fixture.http().release(any(), any())).thenReturn(CompletableFuture.completedFuture(true));
        when(fixture.http().activateWorkspace(any(), any(), any(), eq(false)))
                .thenReturn(CompletableFuture.completedFuture(null));
        fixture.transport().release(fixture.lease(), runtimeSession).toCompletableFuture().join();
        var order = inOrder(fixture.http());
        order.verify(fixture.http(), org.mockito.Mockito.times(2)).release(fixture.lease(), runtimeSession);
        order.verify(fixture.http()).activateWorkspace(any(), any(), any(), eq(false));
        authority.claim(session.workspace(), holder(session, "next"));
    }

    // 【補足】解放中に束縛が LOST になった（喪失のフェンス）後で無効化の応答が遅れて届いても、保持者を外さない。
    @Test
    void lateDeactivationCannotClearAHolderAfterTheLossFence() throws Exception {
        SessionRecord session = createSession("storage", ".");
        var fixture = transport(session);
        var rival = holder(session, "rival");
        authority.claim(session.workspace(), fixture.record());
        var deactivation = new CompletableFuture<Void>();
        when(fixture.http().activateWorkspace(any(), any(), any(), eq(false))).thenReturn(deactivation);
        var releasing = fixture.transport().release(fixture.lease(), fixture.record().getSession()).toCompletableFuture();
        RuntimeBindingRecord lost = fixture.bindings().compareAndSet(fixture.runtime(),
                fixture.runtime().withState(RuntimeBindingRecord.State.LOST, fixture.lease(), Instant.now()));
        assertThat(lost).isNotNull();
        deactivation.complete(null);
        assertThatThrownBy(releasing::join).hasRootCauseInstanceOf(RuntimeBrokerException.class);
        authority.assertHeld(session.workspace(), fixture.record());
        authority.claim(session.workspace(), rival);
        authority.assertHeld(session.workspace(), fixture.record());
    }

    // 【補足】Web ターミナルの status / terminate は、セッションが CLOSING になった後もワーカーへ届く（終了時のドレインで
    // ターミナルの保持を片付けるため）。ただし別セッションの sessionKey を指定した要求は拒否する。
    @Test
    void terminalMaintenanceReachesTheDelegateWhileTheSessionIsClosing() throws Exception {
        SessionRecord session = createSession("storage", ".");
        var fixture = transport(session);
        var runtimeSession = fixture.record().getSession();
        authority.claim(session.workspace(), fixture.record());
        Map<String, Object> status = Map.of("kind", "terminal-status",
                "operationId", "terminal-attach:term-1:process", "targetOperationId", "term-1",
                "sessionKey", Map.of("tenantId", session.tenantId(),
                        "workspaceId", session.workspace().getWorkspaceId(), "sessionId", session.sessionId()));
        Map<String, Object> evidence = new LinkedHashMap<>();
        evidence.put("exitCode", 143);
        evidence.put("exitSignal", null);
        Map<String, Object> answer = Map.of("operationId", "term-1", "state", "exited",
                "evidence", evidence);
        when(fixture.http().control(any(), any(), any())).thenReturn(CompletableFuture.completedFuture(answer));
        assertThat(fixture.transport().control(fixture.lease(), runtimeSession, status).toCompletableFuture().join())
                .isEqualTo(answer);
        // The close drain sweeps terminal holds after the Session leaves
        // ACTIVE; the terminal family must ride the recovery arm like Shell
        // and Monitor, not the ACTIVE-only generic arm that refuses before
        // the delegate and wedges the hold.
        // 終了時のドレインはセッションが ACTIVE を離れてから端末の保持を走査する。端末系統も Shell と
        // Monitor と同じ復旧分岐に通す必要がある。ACTIVE 専用の汎用分岐では委譲先へ届く前に拒否され、
        // 保持が解除されない。
        jdbc.update("UPDATE ma_session SET status = 'CLOSING' WHERE tenant_id = ? AND session_id = ?",
                session.tenantId(), session.sessionId());
        assertThat(fixture.transport().control(fixture.lease(), runtimeSession, status).toCompletableFuture().join())
                .isEqualTo(answer);
        Map<String, Object> terminate = new LinkedHashMap<>(status);
        terminate.put("kind", "terminal-terminate");
        assertThat(fixture.transport().control(fixture.lease(), runtimeSession, terminate).toCompletableFuture().join())
                .isEqualTo(answer);
        verify(fixture.http(), times(3)).control(eq(fixture.lease()), eq(runtimeSession), any());
        // The terminal branch still validates Session ownership before forwarding.
        // 端末の分岐でも、転送の前にセッションの所有権を検証する。
        Map<String, Object> foreign = new LinkedHashMap<>(status);
        foreign.put("sessionKey", Map.of("tenantId", session.tenantId(),
                "workspaceId", session.workspace().getWorkspaceId(), "sessionId", "another-session"));
        assertThatThrownBy(() -> fixture.transport().control(fixture.lease(), runtimeSession, foreign))
                .isInstanceOf(RuntimeBrokerException.class)
                .extracting(error -> ((RuntimeBrokerException) error).getCode())
                .isEqualTo("runtime_control_operation_invalid");
        verify(fixture.http(), times(3)).control(any(), any(), any());
    }

    // 【補足】クローズ中のセッションの解放は、認可が無くても実行でき、その後に参加した別セッション（rival）の保持は壊さない。
    @Test
    void closingReleasePreservesTheNewSharedHolderWithoutCurrentAuthorization() throws Exception {
        SessionRecord session = createSession("storage", ".");
        var fixture = transport(session);
        authority.claim(session.workspace(), fixture.record());
        var created = sessions.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(session.tenantId())
                .actorId("actor")
                .idempotencyKey("rival-create")
                .requestDigest("sha256:" + "b".repeat(64))
                .agentId("qwen-code")
                .selection(new WorkspaceSelection("workspace", "."))
                .build());
        var rival = holder(sessions.requireSession(session.tenantId(), created.sessionId()), "rival");
        authority.release(session.workspace(), fixture.record());
        authority.claim(session.workspace(), rival);
        assertThat(fixture.bindings().compareAndSet(fixture.runtime(), fixture.runtime()
                .withDrainRequested(true, Instant.now())
                .withState(RuntimeBindingRecord.State.DRAINING, fixture.lease(), Instant.now()))).isNotNull();
        assertThat(new JdbcRuntimeSessionRepository(dataSource).compareAndSet(fixture.record(), fixture.record()
                .withState(RuntimeSessionRecord.State.RELEASING, Instant.now()))).isNotNull();
        jdbc.update("UPDATE ma_session SET status = 'CLOSING' WHERE tenant_id = ? AND session_id = ?",
                session.tenantId(), session.sessionId());
        jdbc.update("DELETE FROM ma_workspace_access WHERE tenant_id = ?", session.tenantId());
        when(fixture.http().activateWorkspace(any(), any(), any(), eq(false)))
                .thenReturn(CompletableFuture.completedFuture(null));
        fixture.transport().release(fixture.lease(), fixture.record().getSession()).toCompletableFuture().join();
        assertThat(authority.isHeld(session.workspace(), rival)).isTrue();
        assertThat(authority.hasHolder(fixture.runtime())).isFalse();
        verify(fixture.http()).release(any(), any());
        verify(fixture.http()).activateWorkspace(any(), any(), any(), eq(false));
    }

    // 【補足】セッションのスコープを解決し、READY の束縛と ACQUIRING のランタイムセッションを DB に用意して、
    // モックの HTTP を持つ WorkspaceRuntimeTransport を組み立てる。
    private TransportFixture transport(SessionRecord session) throws Exception {
        var resolver = resolver(session, temp.toRealPath());
        var resolved = resolver.resolve(session.sessionId());
        var runtimeSession = new RuntimeSession(session.sessionId(), UUID.randomUUID().toString(), "bootstrap", resolved.scope());
        var request = new RuntimeProvisionRequest(resolved.scope(), session.sessionId(), "local-process", "storage");
        var bindings = bindings();
        var runtime = readyBinding(bindings, request);
        var lease = runtime.getLease();
        var record = new RuntimeSessionRecord(runtimeSession, runtime.getBindingId(), runtime.getGeneration(),
                RuntimeSessionRecord.State.ACQUIRING, 0, Instant.now());
        var runtimeSessions = new JdbcRuntimeSessionRepository(dataSource);
        record = bindings.admitSession(runtimeSessions, record);
        var http = mock(HttpRuntimeTransport.class);
        when(http.release(any(), any())).thenReturn(CompletableFuture.completedFuture(true));
        return new TransportFixture(new WorkspaceRuntimeTransport(http, resolver, authority, bindings, runtimeSessions),
                http, record, lease, runtime, bindings);
    }

    private record TransportFixture(WorkspaceRuntimeTransport transport, HttpRuntimeTransport http,
            RuntimeSessionRecord record, RuntimeLease lease, RuntimeBindingRecord runtime,
            RuntimeBindingRepository bindings) {
    }

    // 【補足】子ワークスペースの保守作業とツール実行のターンは互いに排他（workspace_busy）。保守を拒否した際には
    // onMaintenanceBusy のコールバックが呼ばれる（後続の優先回収 expedite などに使われる）。
    @Test
    void childWorkspaceMaintenanceAndToolTurnsExcludeEachOther() throws Exception {
        SessionRecord session = createSession("storage", ".");
        RuntimeSessionRecord turn = holder(session, UUID.randomUUID().toString());
        var childStore = new JdbcChildWorkspaceStore(jdbc,
                new DataSourceTransactionManager(dataSource));
        var child = childStore.admit(session.tenantId(), session.sessionId(), "run", session.workspace(), System.currentTimeMillis());
        var claimed = childStore.claim(child, "worker", System.currentTimeMillis(), 60_000);
        String maintenance = claimed.childWorkspaceId();
        long generation = claimed.claimGeneration();

        String maintenanceStep = authority.holdForMaintenance(session.workspace(), maintenance, generation);
        assertBusy(() -> authority.claim(session.workspace(), turn));
        assertBusy(() -> authority.assertHeld(session.workspace(), turn));
        authority.releaseMaintenance(session.workspace(), maintenance, generation, maintenanceStep);

        authority.claim(session.workspace(), turn);
        var refusedStorage = new java.util.ArrayList<String>();
        authority.onMaintenanceBusy(refusedStorage::add);
        assertBusy(() -> authority.holdForMaintenance(session.workspace(), maintenance, generation));
        assertThat(refusedStorage).hasSize(1);
        authority.release(session.workspace(), turn);
        maintenanceStep = authority.holdForMaintenance(session.workspace(), maintenance, generation);
        assertThat(jdbc.queryForList("SELECT maintenance_id FROM ma_storage_owner"
                + " WHERE maintenance_id = ? AND holder_id IS NOT NULL", String.class, maintenance))
                .containsExactly(maintenance);
        authority.releaseMaintenance(session.workspace(), maintenance, generation, maintenanceStep);
    }

    // 【補足】テスト用の暗号鍵で束縛リポジトリを作る（束縛のトークン等は暗号化して保存される）。
    private JdbcRuntimeBindingRepository bindings() {
        return new JdbcRuntimeBindingRepository(dataSource, new AesGcmSecretProtector("test-key", new byte[32]));
    }

    // 【補足】（オーバーロードの 1 つ目は handleVersion=1 の短縮版）束縛を作成 → 操作権を取得 → リースとリソースハンドルで確認済み（attestation）にして READY 相当にするヘルパー。
    private static RuntimeBindingRecord readyBinding(RuntimeBindingRepository bindings, RuntimeProvisionRequest request) {
        return readyBinding(bindings, request, 1);
    }

    private static RuntimeBindingRecord readyBinding(RuntimeBindingRepository bindings,
            RuntimeProvisionRequest request, int handleVersion) {
        var created = bindings.findOrCreate(request);
        var claimed = bindings.claimOperation(created.getBindingId(), "test", Duration.ofMinutes(5));
        var seed = claimed.getProvisionSeed();
        var lease = new RuntimeLease(seed.getProvisionalRuntimeId(), URI.create("http://127.0.0.1:9"),
                seed.getToken(), seed.getLeaseId(), seed.getEpoch());
        return bindings.compareAndSet(claimed, claimed.withAttestation(lease,
                new RuntimeResourceHandle("local-process", handleVersion, Map.of("provider", "local-process")),
                Instant.now(), Instant.now()));
    }

    // 【補足】バリアで 2 スレッドの開始を揃えて claim し、成功なら true、workspace_busy（再試行可）なら false を返す。
    private boolean contend(JdbcWorkspaceExecutionStore store, ContextBinding binding,
            RuntimeSessionRecord holder, CyclicBarrier barrier) throws Exception {
        barrier.await(5, TimeUnit.SECONDS);
        try {
            store.claim(binding, holder);
            return true;
        } catch (RuntimeBrokerException error) {
            assertThat(error.getCode()).isEqualTo("workspace_busy");
            assertThat(error.isRetryable()).isTrue();
            return false;
        }
    }

    // 【補足】テナントの配置ガード行がロックされていても、メンバーシップの変更（claim / rewind / release）は待たされない（H2 版）。
    @Test
    void heldTenantGuardDoesNotBlockMembershipChanges() throws Exception {
        SessionRecord session = createSession("storage", ".");
        var fixture = transport(session);
        var running = ready(fixture.record());
        String storageKey = com.alibaba.qwen.code.managedagent.persistence.WorkspaceTestStorage.key(
                session.tenantId(), session.workspace().getStorageId());
        try (var connection = dataSource.getConnection()) {
            connection.setAutoCommit(false);
            try (var lock = connection.prepareStatement("SELECT tenant_id FROM ma_tenant_guard"
                    + " WHERE tenant_id = ? AND guard_domain = 'runtime_placement' FOR UPDATE")) {
                lock.setString(1, session.tenantId());
                try (var rows = lock.executeQuery()) {
                    assertThat(rows.next()).isTrue();
                }
            }
            authority.claim(session.workspace(), running);
            assertThat(memberCount(storageKey)).isEqualTo(1L);
            authority.beginRewind(session.workspace(), running);
            authority.endRewind(session.workspace(), running);
            authority.release(session.workspace(), running);
            assertThat(memberCount(storageKey)).isZero();
            connection.rollback();
        }
    }

    // 【補足】物理ストレージの所有者行の member_count を読むヘルパー。
    private long memberCount(String storageKey) {
        return jdbc.queryForObject("SELECT member_count FROM ma_storage_owner WHERE physical_id = ?",
                Long.class, storageKey);
    }

    // 【補足】新しいテナントにストレージ・ワークスペース・OPERATOR 権限を登録し、指定 cwd のセッションを作るヘルパー。
    private SessionRecord createSession(String storage, String cwd) {
        String tenant = UUID.randomUUID().toString();
        com.alibaba.qwen.code.managedagent.persistence.WorkspaceTestStorage.register(jdbc, tenant, storage);
        jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation,"
                + " storage_id, display_name, config_ref, policy_ref, state) VALUES (?, 'workspace', 1, ?,"
                + " 'Workspace', ?, ?, 'ACTIVE')", tenant, storage, WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF);
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                + " VALUES (?, 'workspace', ?, 'OPERATOR')", tenant, "actor".getBytes(StandardCharsets.UTF_8));
        var created = sessions.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor")
                .idempotencyKey("create")
                .requestDigest("sha256:" + "a".repeat(64))
                .agentId("qwen-code")
                .selection(new WorkspaceSelection("workspace", cwd))
                .build());
        return sessions.findSessionById(created.sessionId()).orElseThrow();
    }

    // 【補足】セッションのストレージを root にマウントした設定で Resolver を作る。
    private WorkspaceRuntimeResolver resolver(SessionRecord session, Path root) {
        return new WorkspaceRuntimeResolver(sessions, authority, properties(List.of(
                new WorkspaceMount(session.tenantId(), session.workspace().getStorageId(), root.toString()))));
    }

    // 【補足】ワークスペースのマウント設定だけを持つ設定オブジェクトを作る。
    private static ManagedAgentProperties properties(List<WorkspaceMount> mounts) {
        var properties = new ManagedAgentProperties();
        properties.getRuntimeBroker().setWorkspaceMounts(mounts);
        return properties;
    }

    // 【補足】別の束縛を作り、そこに属する ACQUIRING のランタイムセッション（保持者候補）を作るヘルパー。
    private RuntimeSessionRecord holder(SessionRecord session, String id) {
        var binding = session.workspace();
        var scope = new RuntimeScope(session.tenantId(), binding.getWorkspaceId(), "1", temp.toString(),
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "session");
        var runtime = readyBinding(bindings(), new RuntimeProvisionRequest(scope, id, "local-process",
                binding.getStorageId()));
        return bindings().admitSession(new JdbcRuntimeSessionRepository(dataSource),
                new RuntimeSessionRecord(new RuntimeSession(session.sessionId(), id, "bootstrap", scope),
                        runtime.getBindingId(), runtime.getGeneration(), RuntimeSessionRecord.State.ACQUIRING, 0, Instant.now()));
    }

    // 【補足】ランタイムセッションを READY 状態に更新する。
    private RuntimeSessionRecord ready(RuntimeSessionRecord session) {
        return new JdbcRuntimeSessionRepository(dataSource).compareAndSet(session,
                session.withState(RuntimeSessionRecord.State.READY, Instant.now()));
    }

    // 【補足】同じテナント・ワークスペースに別のセッションを作る。
    private SessionRecord neighbor(SessionRecord session) {
        var created = sessions.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(session.tenantId()).actorId("actor").idempotencyKey(UUID.randomUUID().toString())
                .requestDigest("sha256:" + "b".repeat(64)).agentId("qwen-code")
                .selection(new WorkspaceSelection("workspace", ".")).build());
        return sessions.requireSession(session.tenantId(), created.sessionId());
    }

    // 【補足】文字列の SHA-256 を "sha256:<16進>" 形式で返す。
    private static String digest(String text) throws Exception {
        return "sha256:" + HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(text.getBytes(StandardCharsets.UTF_8)));
    }

    // Every refusal this helper names is the structural, terminal verdict:
    // a retryable workspace_unavailable at any of these call sites is a
    // silently re-classified acquire path, and this is where it goes red.
    // このヘルパーが示す拒否はすべて構造上の終端判定である。どの呼び出し箇所でも再試行可能な
    // workspace_unavailable になれば、取得経路の分類が暗黙に変わったことを意味し、ここで検証が失敗
    // する。
    private static void assertUnavailable(Runnable operation) {
        assertThatThrownBy(operation::run).isInstanceOfSatisfying(RuntimeBrokerException.class,
                error -> {
                    assertThat(error.getCode()).isEqualTo("workspace_unavailable");
                    assertThat(error.isRetryable()).isFalse();
                });
    }

    // 【補足】処理が workspace_busy（他者が使用中）で拒否されることを確認するヘルパー。
    private static void assertBusy(Runnable operation) {
        assertThatThrownBy(operation::run).isInstanceOfSatisfying(RuntimeBrokerException.class,
                error -> assertThat(error.getCode()).isEqualTo("workspace_busy"));
    }
}
