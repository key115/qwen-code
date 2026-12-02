package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionCreationCommand;
import com.alibaba.qwen.code.managedagent.contracts.workspace.RuntimeWarmer;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationKind;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationRecord;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.JdbcWorkspaceLifecycleStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicLong;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

/**
 * A resumed admission re-pins the failed operation's lifecycle protocol
 * (review round 9 re-review, R9-3): the Session parked in the pending
 * status by a terminal fail no longer passes the ACTIVE gate the service's
 * protocol choice reads, so without the pin a failed v1 close resumes as
 * protocol 0 and the parked v1 fence row is never rebound.
 *
 * 再受付時は失敗した操作のライフサイクルプロトコルを再び固定する（第9回の再レビュー、R9-3）。
 * 終端失敗により保留状態にあるセッションは、サービスのプロトコル選択が参照する ACTIVE の条件を満
 * たさない。固定しなければ失敗した v1 の終了がプロトコル0で再開し、保留中の v1 フェンス行が再
 * バインドされない。
 */
class SessionLifecycleServiceResumeTest {
    private JdbcWorkspaceLifecycleStore lifecycle;
    private static final String TENANT = "lifecycle-resume";
    private final AtomicLong now = new AtomicLong(1_000);
    private JdbcTemplate jdbc;
    private JdbcDataSource dataSource;

    @Test
    void aFailedV1CloseResumesUnderProtocol1ThroughTheService() {
        ManagedAgentStore store = workspaceStore();
        var transactions = new TransactionTemplate(
                new DataSourceTransactionManager(dataSource));
        String sessionId = transactions.execute(ignored ->
                store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                        .tenantId(TENANT)
                        .actorId("owner")
                        .idempotencyKey("create")
                        .requestDigest("digest")
                        .agentId("qwen-code")
                        .selection(new WorkspaceSelection("workspace", "."))
                        .build()).sessionId());
        // D3: this witnesses the v1 resume pin, so the Session rides
        // external-files (ordinary files is v2 now).
        // D3。v1 再開時の固定を検証するため、セッションは外部ファイルを使う。通常のファイルは現在 v2
        // である。
        externalFiles(sessionId);
        // The first close runs v1 and fails terminally: the Session parks in
        // CLOSING and the fence row keeps the claim released.
        // 最初の終了は v1 で実行して最終失敗となる。セッションは CLOSING で保留され、フェンス行では操作
        // 権が解放されたままになる。
        String firstOperation = store.beginWorkspaceLifecycle(TENANT,
                sessionId, OperationKind.CLOSE, "owner", "a".repeat(64),
                "close", "digest", true, 1).operation().operationId();
        OperationRecord claimed = store.claimOperation(TENANT, sessionId,
                firstOperation, "worker", Duration.ofSeconds(30))
                .orElseThrow();
        assertThat(store.failOperation(TENANT, sessionId, firstOperation,
                "worker", claimed.claimGeneration(),
                "session_lifecycle_delivery_failed")).isTrue();
        assertThat(store.requireSession(TENANT, sessionId).status())
                .isEqualTo("CLOSING");
        assertThat(jdbc.queryForObject("SELECT operation_id FROM"
                        + " ma_session_head", String.class))
                .isNull();

        ManagedAgentService sessions = mock(ManagedAgentService.class);
        when(sessions.lifecycleDigest(anyString(), anyString()))
                .thenReturn("digest");
        SessionLifecycleCoordinator coordinator =
                mock(SessionLifecycleCoordinator.class);
        when(coordinator.supportsWorkspaceLifecycle()).thenReturn(true);
        RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
        when(runtimeWarmer.supportsWorkspaceClose()).thenReturn(true);
        SessionLifecycleService service = new SessionLifecycleService(store,
                sessions, new RequestDigests(), coordinator);
        service.setRuntimeWarmer(runtimeWarmer);

        var readmitted = service.admitPublic(TENANT, "owner", "close-2",
                sessionId, OperationKind.CLOSE);

        // The service's ACTIVE gate computed protocol 0 for the parked
        // Session; the store re-pins the failed close's protocol 1, and the
        // parked fence row rebinds to the new operation instead of a
        // duplicate v0 row being inserted.
        // サービスの ACTIVE 判定は保留中のセッションにプロトコル0を選ぶ。ストアは失敗した終了の
        // プロトコル1に再固定し、v0 の行を重複挿入せず保留中のフェンス行を新しい操作に再バインドする。
        var operation = store.findOperation(TENANT, sessionId,
                readmitted.id()).orElseThrow();
        assertThat(operation.lifecycleProtocolVersion()).isEqualTo(1);
        assertThat(operation.sessionStatusBefore()).isEqualTo("ACTIVE");
        assertThat(jdbc.queryForObject("SELECT operation_id FROM"
                        + " ma_session_head", String.class))
                .isEqualTo(readmitted.id());
        assertThat(jdbc.queryForObject("SELECT phase FROM"
                        + " ma_session_head", String.class))
                .isEqualTo("LIFECYCLE_ONLY");
    }

    // A failed workspace DELETE parks the Session in DELETING, which the
    // workspace status gate refused before the resume branch could run
    // (review round 13, R13-2). The resume is recognized before the gate:
    // the failed delete's protocol is pinned, the open-operation barrier
    // still holds, and a second live lifecycle operation stays refused.
    // Workspace の DELETE が失敗するとセッションは DELETING で保留され、従来は再開分岐に入る前に
    // Workspace 状態の検査で拒否された（レビュー第13回、R13-2）。現在はその検査の前に再開を識別し、
    // 失敗した削除のプロトコルを固定する。未完了操作の検査は有効なままで、2つ目の稼働中の
    // ライフサイクル操作は拒否する。
    @Test
    void aFailedV1DeleteResumesThroughThePublicService() {
        ManagedAgentStore store = workspaceStore();
        var transactions = new TransactionTemplate(
                new DataSourceTransactionManager(dataSource));
        String sessionId = transactions.execute(ignored ->
                store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                        .tenantId(TENANT)
                        .actorId("owner")
                        .idempotencyKey("create")
                        .requestDigest("digest")
                        .agentId("qwen-code")
                        .selection(new WorkspaceSelection("workspace", "."))
                        .build()).sessionId());
        // D3: this witnesses the v1 resume pin, so the Session rides
        // external-files (ordinary files is v2 now).
        // D3。v1 再開時の固定を検証するため、セッションは外部ファイルを使う。通常のファイルは現在 v2
        // である。
        externalFiles(sessionId);
        // The first delete runs v1 against the ACTIVE Session and fails
        // terminally: the Session parks in DELETING and the fence row keeps
        // the claim released.
        // 最初の削除は ACTIVE セッションに v1 で実行して最終失敗となる。セッションは DELETING
        // で保留され、フェンス行では操作権が解放されたままになる。
        String firstOperation = store.beginWorkspaceLifecycle(TENANT,
                sessionId, OperationKind.DELETE, "owner", "a".repeat(64),
                "delete", "digest", true, 1).operation().operationId();
        OperationRecord claimed = store.claimOperation(TENANT, sessionId,
                firstOperation, "worker", Duration.ofSeconds(30))
                .orElseThrow();
        assertThat(store.failOperation(TENANT, sessionId, firstOperation,
                "worker", claimed.claimGeneration(),
                "session_lifecycle_delivery_failed")).isTrue();
        assertThat(store.requireSession(TENANT, sessionId).status())
                .isEqualTo("DELETING");

        ManagedAgentService sessions = mock(ManagedAgentService.class);
        when(sessions.lifecycleDigest(anyString(), anyString()))
                .thenReturn("digest");
        SessionLifecycleCoordinator coordinator =
                mock(SessionLifecycleCoordinator.class);
        when(coordinator.supportsWorkspaceLifecycle()).thenReturn(true);
        RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
        when(runtimeWarmer.supportsWorkspaceClose()).thenReturn(true);
        SessionLifecycleService service = new SessionLifecycleService(store,
                sessions, new RequestDigests(), coordinator);
        service.setRuntimeWarmer(runtimeWarmer);

        var readmitted = service.admitPublic(TENANT, "owner", "delete-2",
                sessionId, OperationKind.DELETE);

        // The service computed protocol 0 for the parked Session; the store
        // re-pins the failed delete's protocol 1, carries the failed one's
        // original pre-operation status, and rebinds the parked fence row.
        // サービスは保留中のセッションにプロトコル0を選ぶ。ストアは失敗した削除のプロトコル1に再固定し、
        // 失敗した操作が始まる前の元の状態を引き継いで、保留中のフェンス行を再バインドする。
        var operation = store.findOperation(TENANT, sessionId,
                readmitted.id()).orElseThrow();
        assertThat(operation.lifecycleProtocolVersion()).isEqualTo(1);
        assertThat(operation.sessionStatusBefore()).isEqualTo("ACTIVE");
        assertThat(jdbc.queryForObject("SELECT operation_id FROM"
                        + " ma_session_head", String.class))
                .isEqualTo(readmitted.id());
        // The resumed delete is open, so a second live lifecycle operation
        // is still refused by the open-operation barrier.
        // 再開した削除が未完了なので、2つ目の稼働中のライフサイクル操作は引き続き未完了操作の検査で拒否
        // する。
        assertThatThrownBy(() -> service.admitPublic(TENANT, "owner",
                "delete-3", sessionId, OperationKind.DELETE))
                .isInstanceOfSatisfying(ManagedAgentException.class, error ->
                        assertThat(error.getCode())
                                .isEqualTo("session_operation_active"));
    }

    // A settle that saved its effects moved the fence to DRAINING before
    // the terminal fail, and failOperation only releases a LIFECYCLE_ONLY
    // claim: the fence stayed bound to the dead operation, so the resumed
    // close was fenced out of its own recovery with
    // workspace_lifecycle_claim_fenced (review round 13, R13-1). The
    // re-admission rebinds the DRAINING fence and carries the validated
    // effects receipt, so the resumed close can finish.
    // 効果を保存した確定処理は最終失敗の前にフェンスを DRAINING に移すが、failOperation は
    // LIFECYCLE_ONLY の操作権しか解放しない。そのためフェンスが終わった操作に結び付いたままで、
    // 再開した終了は自身の復旧を workspace_lifecycle_claim_fenced で拒否されていた（レビュー第13回、
    // R13-1）。再受付時に DRAINING のフェンスを再バインドして検証済みの効果の受領記録を引き継ぎ、
    // 再開した終了を完了できるようにする。
    @Test
    void aFailedCloseWhoseEffectsReachedDrainingResumesAndFinishes() {
        ManagedAgentStore store = workspaceStore(true);
        var transactions = new TransactionTemplate(
                new DataSourceTransactionManager(dataSource));
        String sessionId = transactions.execute(ignored ->
                store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                        .tenantId(TENANT)
                        .actorId("owner")
                        .idempotencyKey("create")
                        .requestDigest("digest")
                        .agentId("qwen-code")
                        .selection(new WorkspaceSelection("workspace", "."))
                        .build()).sessionId());
        // D3: this witnesses the v1 resume pin, so the Session rides
        // external-files (ordinary files is v2 now).
        // D3。v1 再開時の固定を検証するため、セッションは外部ファイルを使う。通常のファイルは現在 v2
        // である。
        externalFiles(sessionId);
        // The first close runs v1, persists its effects receipt — the fence
        // moves to DRAINING — and only then fails terminally.
        // 最初の終了は v1 で実行し、効果の受領記録を保存してフェンスが DRAINING に移った後で初めて最終
        // 失敗となる。
        String firstOperation = store.beginWorkspaceLifecycle(TENANT,
                sessionId, OperationKind.CLOSE, "owner", "a".repeat(64),
                "close", "digest", true, 1).operation().operationId();
        OperationRecord claimed = store.claimOperation(TENANT, sessionId,
                firstOperation, "worker", Duration.ofSeconds(30))
                .orElseThrow();
        JsonNode effects = lifecycle.recoverEffects(claimed);
        assertThat(effects.path("neverInitialized").asBoolean()).isTrue();
        assertThat(jdbc.queryForObject("SELECT phase FROM"
                        + " ma_session_head", String.class))
                .isEqualTo("DRAINING");
        assertThat(store.failOperation(TENANT, sessionId, firstOperation,
                "worker", claimed.claimGeneration(),
                "session_close_completion_unsettled")).isTrue();
        // The terminal write could not release the DRAINING fence: it still
        // names the dead operation.
        // 終端の書き込みでは DRAINING のフェンスを解放できず、フェンスは終わった操作を指したままである。
        assertThat(jdbc.queryForObject("SELECT operation_id FROM"
                        + " ma_session_head", String.class))
                .isEqualTo(firstOperation);

        ManagedAgentService sessions = mock(ManagedAgentService.class);
        when(sessions.lifecycleDigest(anyString(), anyString()))
                .thenReturn("digest");
        SessionLifecycleCoordinator coordinator =
                mock(SessionLifecycleCoordinator.class);
        when(coordinator.supportsWorkspaceLifecycle()).thenReturn(true);
        RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
        when(runtimeWarmer.supportsWorkspaceClose()).thenReturn(true);
        SessionLifecycleService service = new SessionLifecycleService(store,
                sessions, new RequestDigests(), coordinator);
        service.setRuntimeWarmer(runtimeWarmer);

        var readmitted = service.admitPublic(TENANT, "owner", "close-2",
                sessionId, OperationKind.CLOSE);

        // The parked DRAINING fence rebinds to the resumed close, and the
        // validated effects receipt moves with it.
        // 保留中の DRAINING のフェンスを再開した終了に結び直し、検証済みの効果の受領記録も一緒に移す。
        var operation = store.findOperation(TENANT, sessionId,
                readmitted.id()).orElseThrow();
        assertThat(operation.lifecycleProtocolVersion()).isEqualTo(1);
        assertThat(operation.sessionStatusBefore()).isEqualTo("ACTIVE");
        assertThat(jdbc.queryForObject("SELECT operation_id FROM"
                        + " ma_session_head", String.class))
                .isEqualTo(readmitted.id());
        assertThat(jdbc.queryForObject("SELECT phase FROM"
                        + " ma_session_head", String.class))
                .isEqualTo("DRAINING");
        assertThat(jdbc.queryForObject(
                "SELECT lifecycle_effects_receipt_json FROM"
                        + " ma_operation WHERE operation_id = ?",
                String.class, readmitted.id()))
                .isEqualTo(effects.toString());

        // The resumed close recovers the carried effects instead of being
        // fenced out, and its completion verifies them and finishes.
        // 再開した終了処理はフェンスで拒否されず、引き継いだ効果を復旧する。完了処理がそれを検証して終了
        // する。
        OperationRecord reclaimed = store.claimOperation(TENANT, sessionId,
                readmitted.id(), "worker", Duration.ofSeconds(30))
                .orElseThrow();
        JsonNode recovered = lifecycle.recoverEffects(reclaimed);
        assertThat(recovered.path("neverInitialized").asBoolean()).isTrue();
        assertThat(store.completeOperation(TENANT, sessionId,
                readmitted.id(), "worker", reclaimed.claimGeneration(), true))
                .isTrue();
        assertThat(store.requireSession(TENANT, sessionId).status())
                .isEqualTo("CLOSED");
        assertThat(store.findOperation(TENANT, sessionId, readmitted.id())
                .orElseThrow().state()).isEqualTo("COMPLETED");
    }

    // D3: ordinary files moved to lifecycle v2; external-files keeps v1, so
    // the failed-v1-resume witnesses ride it.
    // D3。通常のファイルはライフサイクル v2 に移行したが外部ファイルは v1 のままなので、失敗した v1
    // 操作の再開を検証するケースには外部ファイルを使う。
    private void externalFiles(String sessionId) {
        jdbc.update("UPDATE ma_session SET tool_profile = ? WHERE tenant_id = ? AND session_id = ?",
                WorkspaceToolProfiles.EXTERNAL_FILES, TENANT, sessionId);
    }

    // A store with the Workspace-files deployment flag on, plus the
    // registry and access rows a bound Session's admission resolves.
    // Workspace ファイルのデプロイフラグを有効にしたストアと、接続済みセッションの受付で参照する
    // レジストリ行およびアクセス行。
    private ManagedAgentStore workspaceStore() {
        return workspaceStore(false);
    }

    private ManagedAgentStore workspaceStore(boolean verifyLifecycle) {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        ManagedAgentStore store = store(properties, verifyLifecycle);
        jdbc.update("INSERT INTO ma_workspace (tenant_id,"
                        + " workspace_id, workspace_generation, storage_id,"
                        + " display_name, config_ref, policy_ref, state)"
                        + " VALUES (?, 'workspace', 1, 'storage',"
                        + " 'Workspace', ?, ?, 'ACTIVE')",
                TENANT, WorkspaceExecutionProfile.CONFIG_REF,
                WorkspaceExecutionProfile.POLICY_REF);
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id,"
                        + " workspace_id, actor_id, role)"
                        + " VALUES (?, 'workspace', ?, 'OPERATOR')",
                TENANT, "owner".getBytes(StandardCharsets.UTF_8));
        return store;
    }

    private ManagedAgentStore store(ManagedAgentProperties properties) {
        return store(properties, false);
    }

    private ManagedAgentStore store(ManagedAgentProperties properties, boolean verifyLifecycle) {
        dataSource = new JdbcDataSource();
        dataSource.setURL("jdbc:h2:mem:lifecycle-resume-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        ManagedSchema.initialize(dataSource);
        jdbc = new ManagedSchemaJdbcTemplate(dataSource);
        lifecycle = null;
        if (verifyLifecycle) {
            ObjectProvider<RuntimeBindingRepository> bindings = mock(ObjectProvider.class);
            when(bindings.getIfAvailable()).thenReturn(new JdbcRuntimeBindingRepository(dataSource,
                    new AesGcmSecretProtector("test", new byte[32])));
            lifecycle = new JdbcWorkspaceLifecycleStore(jdbc, new ObjectMapper(), bindings);
        }
        return com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, new ObjectMapper(), new Clock() {
            @Override
            public ZoneId getZone() {
                return ZoneOffset.UTC;
            }

            @Override
            public Clock withZone(ZoneId zone) {
                return this;
            }

            @Override
            public Instant instant() {
                return Instant.ofEpochMilli(now.get());
            }
        }, ignored -> {}, new JdbcManagedWorkspaceRegistry(jdbc), properties, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules(), null, lifecycle);
    }
}
