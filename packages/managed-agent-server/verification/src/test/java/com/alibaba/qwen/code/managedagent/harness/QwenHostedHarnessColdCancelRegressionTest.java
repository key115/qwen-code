package com.alibaba.qwen.code.managedagent.harness;

import com.alibaba.qwen.code.daemon.HarnessRuntimeRecovery;
import com.alibaba.qwen.code.daemon.HarnessSessionRef;
import com.alibaba.qwen.code.daemon.HostedHarnessCapabilities;
import com.alibaba.qwen.code.daemon.HostedHarnessClient;
import com.alibaba.qwen.code.daemon.LoadHarnessSession;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionCreationCommand;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedActionStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.JdbcWorkspaceExecutionStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.session.HarnessCoordinator;
import com.alibaba.qwen.code.managedagent.session.HarnessEventProjector;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.mockito.ArgumentCaptor;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.annotation.Transactional;

import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ExecutorService;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.clearInvocations;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.doNothing;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

// 【補足】このファイルの役割: QwenHostedHarnessConnector の「コールドキャンセル」（ハーネスとの接続がメモリ上に無い状態から
// 実行中ターンを取り消す処理）と、回復失敗時のキャンセルに関する回帰テスト。
// @SpringBootTest で実際の Spring コンテキストと H2（MySQL 互換モード）のマイグレーション済みスキーマを使い、
// ワークスペースの権限判定は本物の DB 上で行う（「すべて許可するモック」では検出できない不具合を捕まえるため）。
// ハーネス側（HostedHarnessClient）だけをモックにし、cancelTurn / loadSession が呼ばれたか（＝RPC が出たか）を検証する。
// 共通の考え方: キャンセルは「DB に永続化されたキャンセル意図（cancel コマンド）」があって初めて許され、
// いったん受理されたキャンセルは、その後に権限が降格・剥奪されたりワークスペースが変わったりしても実行され続ける。
@SpringBootTest(properties = {
        "spring.datasource.url=jdbc:h2:mem:cold-cancel;MODE=MySQL;"
                + "DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE",
        "spring.datasource.driver-class-name=org.h2.Driver",
        "spring.datasource.username=sa",
        "spring.datasource.password=",
        "qwen.managed-agent.harness.enabled=false"
})
class QwenHostedHarnessColdCancelRegressionTest {
    @Autowired
    @Qualifier("managedJdbcTemplate")
    private JdbcTemplate jdbc;

    @Autowired
    private ObjectMapper mapper;

    @Autowired
    private JdbcManagedWorkspaceRegistry registry;

    @Autowired
    @Qualifier("managedAgentTransactionManager")
    private PlatformTransactionManager transactionManager;

    // 【補足】シナリオ:
    //   1. ワークスペース（OPERATOR 権限）・セッション・ターンを作り、ターンを受付済み（admission 記録済み）まで進める
    //   2. キャンセル意図が DB に無いうちは、キャンセル目的の回復（recoverManagedRuntime(cancellation=true)）は
    //      workspace_unavailable で拒否される
    //   3. 権限を READER に降格してからキャンセルコマンドを保存 → coordinator.cancel でハーネスの cancelTurn が呼ばれる
    //   4. 接続キャッシュ（attachments）を消してコールド状態にし、cancelTurn が一時失敗しても、回復情報
    //      （チェックポイント・アクティベーション）は取得でき、再試行で取り消せる
    //   5. ターンは CANCELLING のまま、新しい submit は拒否される（READER なので）
    //   6. アクセス削除・ワークスペース DRAINING・世代変更・ストレージ差し替えの各変更後も、コールドキャンセルは届く
    //   7. 一方、権限を失ったアクターによる「新規の」キャンセル要求はサービス層で session_not_found とされ、コマンドも保存されない
    // 受理済みのキャンセルが権限変更で止まると、暴走中のエージェントを止められなくなるため、この性質が重要。
    @Test
    @Transactional
    void coldCancellationRequiresPersistedIntentAndSurvivesMutableAuthorityChanges() {
        String tenant = UUID.randomUUID().toString();
        String boot = "11111111-1111-4111-8111-111111111111";
        jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id,"
                        + " workspace_generation, storage_id, display_name, config_ref, policy_ref, state)"
                        + " VALUES (?, 'ws-a', 1, 'storage-a', 'Workspace', ?, ?, 'ACTIVE')",
                tenant, WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF);
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                        + " VALUES (?, 'ws-a', ?, 'OPERATOR')",
                tenant, "actor-a".getBytes(StandardCharsets.UTF_8));
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.getHarness().setToken("test-token");
        properties.getHarness().setCapabilityDigest("sha256:" + "a".repeat(64));
        ManagedAgentStore store = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, mapper, Clock.systemUTC(),
                ignored -> {}, registry, properties, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        var admission = store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor-a")
                .idempotencyKey("create")
                .requestDigest("digest")
                .agentId("qwen-code")
                .selection(new WorkspaceSelection("ws-a", "."))
                .build());
        String session = admission.sessionId();
        String turn = store.insertTurnCommand(tenant, "SUBMIT", "submit", "digest", session,
                List.of(Map.of("type", "text", "text", "go")), "payload").turnId();
        assertThat(turn).isNotNull();
        String prompt = store.findTurn(tenant, session, turn).orElseThrow().promptId();

        HostedHarnessClient client = mock(HostedHarnessClient.class);
        HostedHarnessCapabilities capabilities = mock(HostedHarnessCapabilities.class);
        HarnessSessionRef attached = mock(HarnessSessionRef.class);
        when(client.capabilities()).thenReturn(capabilities);
        when(capabilities.getBootId()).thenReturn(boot);
        when(capabilities.getFeatures()).thenReturn(List.of("targeted-cancel/1"));
        when(client.loadSession(any())).thenReturn(attached);
        when(attached.getHarnessBootId()).thenReturn(boot);
        when(attached.getApprovalMode()).thenReturn("yolo");
        HarnessRuntimeRecovery recovery = mock(HarnessRuntimeRecovery.class);
        when(recovery.getCheckpointId()).thenReturn("checkpoint-of-T1");
        when(recovery.getActivationId()).thenReturn("activation-of-T1");
        var expectedRecovery = new com.alibaba.qwen.code.managedagent.harness.contracts.HarnessRuntimeRecovery(
                null, "checkpoint-of-T1", "activation-of-T1", List.of(), false, false, false);
        when(attached.getRuntimeRecovery()).thenReturn(recovery);
        JdbcManagedActionStore actions = mock(JdbcManagedActionStore.class);
        when(actions.approvalMode(tenant, session)).thenReturn("yolo");
        JdbcWorkspaceExecutionStore execution = com.alibaba.qwen.code.managedagent.VerificationFixtures.configure(new JdbcWorkspaceExecutionStore(jdbc, transactionManager));
        QwenHostedHarnessConnector connector = new QwenHostedHarnessConnector(properties, store, execution, actions);
        ReflectionTestUtils.setField(connector, "client", client);
        connector.createOrLoad(tenant, session, true);

        ExecutorService executor = mock(ExecutorService.class);
        doAnswer(invocation -> {
            invocation.<Runnable>getArgument(0).run();
            return null;
        }).when(executor).execute(any(Runnable.class));
        // 【補足】executor は渡された Runnable をその場で同期実行するモック（非同期処理をテスト内で決定的に動かすため）。
        // coordinator は dispatch（ターン実行の開始）を空実装に上書きし、キャンセル経路だけを動かす。
        HarnessCoordinator coordinator = new HarnessCoordinator(store, connector,
                new HarnessEventProjector(), null, executor, Clock.systemUTC(), properties) {
            @Override
            public void dispatch(String tenantId, String sessionId, String turnId) {
            }
        };
        try {
            String owner = (String) ReflectionTestUtils.getField(coordinator, "owner");
            assertThat(store.claimTurn(tenant, session, turn, owner, Duration.ofMinutes(1))).isPresent();
            assertThat(store.bindHarness(tenant, session, turn, owner, boot)).isTrue();
            store.markSubmissionAttempted(tenant, session, turn, owner);
            store.recordAdmission(tenant, session, turn, owner, "epoch", 1);
            assertThatThrownBy(() -> connector.recoverManagedRuntime(tenant, session, true, prompt))
                    .isInstanceOfSatisfying(RuntimeBrokerException.class,
                            error -> assertThat(error.getCode()).isEqualTo("workspace_unavailable"));
            jdbc.update("UPDATE ma_workspace_access SET role = 'READER' WHERE tenant_id = ?", tenant);
            assertThat(store.insertCancelCommand(tenant, "CANCEL", "cancel", "digest", session, turn)
                    .commandEffect()).isTrue();

            coordinator.cancel(tenant, session, turn);
            verify(client).cancelTurn(attached, prompt);
            clearInvocations(client);
            ((Map<?, ?>) ReflectionTestUtils.getField(connector, "attachments")).clear();

            doThrow(new IllegalStateException("temporary cancel failure"))
                    .when(client).cancelTurn(attached, prompt);
            assertThatThrownBy(() -> connector.cancelOriginalTurn(tenant, session, prompt))
                    .isInstanceOf(IllegalStateException.class);
            assertThat(connector.recoverManagedRuntime(tenant, session, true, prompt).runtimeRecovery())
                    .isEqualTo(expectedRecovery);
            clearInvocations(client);
            doNothing().when(client).cancelTurn(attached, prompt);
            coordinator.cancel(tenant, session, turn);
            jdbc.update("UPDATE ma_workspace_access SET role = 'OPERATOR' WHERE tenant_id = ?", tenant);
            var retained = connector.recoverManagedRuntime(tenant, session, false).runtimeRecovery();
            assertThat(retained).isEqualTo(expectedRecovery);
            assertThat(retained.getCheckpointId()).isEqualTo("checkpoint-of-T1");
            assertThat(retained.getActivationId()).isEqualTo("activation-of-T1");
            jdbc.update("UPDATE ma_workspace_access SET role = 'READER' WHERE tenant_id = ?", tenant);

            assertThat(store.findTurn(tenant, session, turn).orElseThrow().status()).isEqualTo("CANCELLING");
            verify(client).cancelTurn(attached, prompt);
            assertThat(execution.verifiedRecoveryEnabled()).isFalse();
            assertThatThrownBy(() -> connector.submit(tenant, session, "later", List.of(), "digest"))
                    .isInstanceOf(RuntimeBrokerException.class);
            verify(client, never()).submitTurn(any());

            // 【補足】権限・ワークスペースの状態を 1 つずつ変え、そのたびに接続キャッシュを消して（コールド化）
            // キャンセルがハーネスまで届くことを確認する。
            for (String change : List.of(
                    "DELETE FROM ma_workspace_access WHERE tenant_id = ?",
                    "UPDATE ma_workspace SET state = 'DRAINING' WHERE tenant_id = ?",
                    "UPDATE ma_workspace SET workspace_generation = workspace_generation + 1 WHERE tenant_id = ?",
                    "UPDATE ma_workspace SET storage_id = 'replacement-storage' WHERE tenant_id = ?")) {
                jdbc.update(change, tenant);
                clearInvocations(client);
                ((Map<?, ?>) ReflectionTestUtils.getField(connector, "attachments")).clear();
                coordinator.cancel(tenant, session, turn);
                verify(client).cancelTurn(attached, prompt);
            }

            ManagedAgentService service = new ManagedAgentService(store, new RequestDigests(),
                    coordinator, connector, registry, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
            clearInvocations(client);
            assertThatThrownBy(() -> service.cancelTurn(tenant, "actor-a", "cancel-fresh", session, turn))
                    .isInstanceOfSatisfying(ManagedAgentException.class,
                            error -> assertThat(error.getCode()).isEqualTo("session_not_found"));
            assertThat(store.findCommand(tenant, "CANCEL", "cancel-fresh")).isEmpty();
        } finally {
            coordinator.close();
            connector.close();
        }
    }
    // H4f × H4d-b: a stopped run's message stop runs when the child's task
    // already ended, so no CANCELLING Turn exists, and it was authorized
    // when the stop committed, so a demoted grant does not refuse it. Real
    // authorization over a migrated database, not a mock that allows all.
    // H4f × H4d-b。停止済み実行のメッセージ停止は子のタスク終了後に行うため、CANCELLING のターンは
    // ない。停止をコミットした時点で認可されているので、その後の許可の降格では拒否しない。
    // すべてを許すモックでなく、移行済みの DB に対する実際の認可を使う。
    @Test
    @Transactional
    void aMessageStopAttachesWithoutACancellingTurnOrACurrentGrant() {
        String tenant = UUID.randomUUID().toString();
        String boot = "11111111-1111-4111-8111-111111111111";
        jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id,"
                        + " workspace_generation, storage_id, display_name, config_ref, policy_ref, state)"
                        + " VALUES (?, 'ws-a', 1, 'storage-a', 'Workspace', ?, ?, 'ACTIVE')",
                tenant, WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF);
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                        + " VALUES (?, 'ws-a', ?, 'OPERATOR')",
                tenant, "actor-a".getBytes(StandardCharsets.UTF_8));
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.getHarness().setToken("test-token");
        properties.getHarness().setCapabilityDigest("sha256:" + "a".repeat(64));
        ManagedAgentStore store = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, mapper, Clock.systemUTC(),
                ignored -> {}, registry, properties, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        String session = store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor-a")
                .idempotencyKey("create")
                .requestDigest("digest")
                .agentId("qwen-code")
                .selection(new WorkspaceSelection("ws-a", "."))
                .build())
                .sessionId();
        store.insertTurnCommand(tenant, "SUBMIT", "submit", "digest", session,
                List.of(Map.of("type", "text", "text", "go")), "payload");
        jdbc.update("UPDATE ma_workspace_access SET role = 'READER' WHERE tenant_id = ?", tenant);

        HostedHarnessClient client = mock(HostedHarnessClient.class);
        HostedHarnessCapabilities capabilities = mock(HostedHarnessCapabilities.class);
        HarnessSessionRef attached = mock(HarnessSessionRef.class);
        when(client.capabilities()).thenReturn(capabilities);
        when(capabilities.getBootId()).thenReturn(boot);
        when(client.loadSession(any())).thenReturn(attached);
        when(attached.getHarnessBootId()).thenReturn(boot);
        when(attached.getApprovalMode()).thenReturn("yolo");
        JdbcManagedActionStore actions = mock(JdbcManagedActionStore.class);
        when(actions.approvalMode(tenant, session)).thenReturn("yolo");
        JdbcWorkspaceExecutionStore execution = com.alibaba.qwen.code.managedagent.VerificationFixtures.configure(new JdbcWorkspaceExecutionStore(jdbc, transactionManager));
        QwenHostedHarnessConnector connector = new QwenHostedHarnessConnector(properties, store, execution, actions);
        ReflectionTestUtils.setField(connector, "client", client);
        try {
            var record = store.requireSession(tenant, session);
            // Neither of the other grants would take this stop.
            // ほかの2種類の許可ではどちらもこの停止を受け付けない。
            assertThatThrownBy(() -> execution.authorizeCancellation(record))
                    .isInstanceOf(RuntimeBrokerException.class);
            assertThatThrownBy(() -> execution.authorizePassiveAttachment(record))
                    .isInstanceOf(RuntimeBrokerException.class);
            Map<String, Object> stop = Map.of(
                    "operationId", "66666666-6666-4666-8666-666666666666", "kind", "stop");
            connector.runMessageOperation(tenant, session, stop);
            verify(client).loadSession(any());
            verify(client).runMessageOperation(attached, stop);
            // The Session's own structure still decides: a closed one is refused.
            // セッション自身の状態に関する条件は引き続き適用し、閉じたセッションは拒否する。
            jdbc.update("UPDATE ma_session SET status = 'CLOSED'"
                    + " WHERE tenant_id = ? AND session_id = ?", tenant, session);
            assertThatThrownBy(() -> execution.authorizeCommittedStop(
                    store.requireSession(tenant, session)))
                    .isInstanceOf(RuntimeBrokerException.class);
        } finally {
            connector.close();
        }
    }

    // 【補足】受付済みターンの所有者（owner）は、通常のキャンセル経路（recoverManagedCancellation：キャンセル意図が必要）を
    // 開かずに、回復失敗時のキャンセル（recoverManagedFailureCancellation）を実行できることを検証する。
    //   - 通常経路は意図が無いので拒否され、ハーネスへの RPC は一切出ない
    //   - 失敗キャンセルは回復情報を返し、loadSession に cancellationTakeover / cancellationPromptId /
    //     passiveManagedRuntimeRecovery を付ける（driveRuntimeRecovery は付けない＝回復を進めずに取り消しだけ行う）
    //   - ターンはその時点では RUNNING のまま。failRecoveryBlockedTurn で FAILED になり、turn.failed イベントが 1 件出る
    @Test
    @Transactional
    void admittedOwnerCanForceFailureCancellationWithoutOpeningTheOrdinaryCancelGate() {
        try (var fixture = recoveryFixture(true, true, "epoch", Duration.ofMinutes(1))) {
            String prompt = fixture.store().findTurn(fixture.tenant(), fixture.session(), fixture.turn())
                    .orElseThrow().promptId();
            assertThatThrownBy(() -> fixture.connector().recoverManagedCancellation(
                    fixture.tenant(), fixture.session(), prompt)).isInstanceOf(RuntimeBrokerException.class);
            verifyNoInteractions(fixture.client());
            var recovered = fixture.connector().recoverManagedFailureCancellation(
                    fixture.tenant(), fixture.session(), fixture.turn(), fixture.owner(), prompt);
            assertThat(recovered.runtimeRecovery()).isEqualTo(
                    new com.alibaba.qwen.code.managedagent.harness.contracts.HarnessRuntimeRecovery(
                            null, "failure-checkpoint", "failure-activation", List.of(), false, false, false));
            clearInvocations(fixture.client());
            fixture.connector().recoverManagedFailureCancellation(
                    fixture.tenant(), fixture.session(), fixture.turn(), fixture.owner(), prompt);
            var request = ArgumentCaptor.forClass(LoadHarnessSession.class);
            verify(fixture.client()).loadSession(request.capture());
            Map<String, Object> fields = ReflectionTestUtils.invokeMethod(request.getValue(), "toJson");
            assertThat(fields).containsEntry("cancellationTakeover", true)
                    .containsEntry("cancellationPromptId", prompt)
                    .containsEntry("passiveManagedRuntimeRecovery", true)
                    .doesNotContainKey("driveRuntimeRecovery");
            assertThat(fixture.store().findTurn(fixture.tenant(), fixture.session(), fixture.turn())
                    .orElseThrow().status()).isEqualTo("RUNNING");
            assertThat(fixture.store().failRecoveryBlockedTurn(fixture.tenant(), fixture.session(),
                    fixture.turn(), fixture.owner(), "shell_in_flight")).isTrue();
            assertThat(fixture.store().findTurn(fixture.tenant(), fixture.session(), fixture.turn())
                    .orElseThrow().status()).isEqualTo("FAILED");
            assertThat(failedEvents(fixture)).isEqualTo(1);
        }
    }

    // 【補足】失敗キャンセルに必要な権限条件が 1 つでも欠けていれば、ハーネスへの RPC を出さずに拒否することを検証する。
    // 欠ける条件（missing）: テナント違い・別セッション・別ターン・別所有者・ディスパッチのリース期限切れ・
    // 受付 epoch なし・送信試行の記録なし。いずれも turn.failed イベントは出ない。
    @ParameterizedTest
    @ValueSource(strings = {"tenant", "session", "turn", "owner", "expired", "epoch", "attempted"})
    @Transactional
    void failureCancellationRejectsEveryMissingAuthorityWithoutAnRpc(String missing) throws InterruptedException {
        try (var fixture = recoveryFixture(true, !"attempted".equals(missing),
                "epoch".equals(missing) ? null : "epoch",
                "expired".equals(missing) ? Duration.ofSeconds(1) : Duration.ofMinutes(1))) {
            String prompt = fixture.store().findTurn(fixture.tenant(), fixture.session(), fixture.turn())
                    .orElseThrow().promptId();
            String tenant = fixture.tenant();
            String session = fixture.session();
            String turn = fixture.turn();
            String owner = fixture.owner();
            if ("tenant".equals(missing)) {
                tenant = UUID.randomUUID().toString();
            } else if ("session".equals(missing)) {
                session = fixture.store().insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                        .tenantId(tenant)
                        .actorId("actor-a")
                        .idempotencyKey("other-create")
                        .requestDigest("digest")
                        .agentId("qwen-code")
                        .selection(new WorkspaceSelection("ws-a", "."))
                        .build())
                        .sessionId();
            } else if ("turn".equals(missing)) {
                turn = "another-turn";
            } else if ("owner".equals(missing)) {
                owner = "another-owner";
            } else if ("expired".equals(missing)) {
                long until = fixture.store().findTurn(tenant, session, turn).orElseThrow().dispatchLeaseUntil();
                long deadline = System.nanoTime() + Duration.ofSeconds(3).toNanos();
                while (System.currentTimeMillis() <= until && System.nanoTime() < deadline) {
                    Thread.sleep(10);
                }
                assertThat(System.currentTimeMillis()).isGreaterThan(until);
            }
            String requestTenant = tenant;
            String requestSession = session;
            String requestTurn = turn;
            String requestOwner = owner;
            assertThatThrownBy(() -> fixture.connector().recoverManagedFailureCancellation(
                    requestTenant, requestSession, requestTurn, requestOwner, prompt))
                    .isInstanceOfAny(RuntimeBrokerException.class, ManagedAgentException.class);
            verifyNoInteractions(fixture.client());
            assertThat(failedEvents(fixture)).isZero();
        }
    }

    // 【補足】利用者のキャンセルが既に保存されていれば、それが優先される。失敗キャンセルも失敗確定（FAILED）も行わず、
    // ターンは CANCELLING のまま（利用者の意図した「取り消し」という結末を「失敗」で上書きしない）。
    @Test
    @Transactional
    void persistedUserCancellationWinsOverFailureCleanupAndTerminalProjection() {
        try (var fixture = recoveryFixture(true, true, "epoch", Duration.ofMinutes(1))) {
            String prompt = fixture.store().findTurn(fixture.tenant(), fixture.session(), fixture.turn())
                    .orElseThrow().promptId();
            assertThat(fixture.store().insertCancelCommand(fixture.tenant(), "CANCEL", "user-cancel", "digest",
                    fixture.session(), fixture.turn()).commandEffect()).isTrue();
            assertThatThrownBy(() -> fixture.connector().recoverManagedFailureCancellation(
                    fixture.tenant(), fixture.session(), fixture.turn(), fixture.owner(), prompt))
                    .isInstanceOf(RuntimeBrokerException.class);
            verifyNoInteractions(fixture.client());
            assertThat(fixture.store().failRecoveryBlockedTurn(fixture.tenant(), fixture.session(),
                    fixture.turn(), fixture.owner(), "shell_in_flight")).isFalse();
            assertThat(fixture.store().findTurn(fixture.tenant(), fixture.session(), fixture.turn())
                    .orElseThrow().status()).isEqualTo("CANCELLING");
            assertThat(failedEvents(fixture)).isZero();
        }
    }

    // 【補足】まだハーネスに受け付けられていない（ACCEPTED 状態の）ターンでも、所有者なら回復失敗を確定できる。
    // 所有者違いは拒否、確定はちょうど 1 回だけ成功し（2 回目は false）、エラーコードは managed_runtime_recovery_blocked、
    // turn.failed イベントは 1 件だけ。ハーネスへの RPC は不要。
    @Test
    @Transactional
    void anOwnedAcceptedTurnCanCommitTheRecoveryFailureExactlyOnce() {
        try (var fixture = recoveryFixture(false, false, null, Duration.ofMinutes(1))) {
            assertThat(fixture.store().findTurn(fixture.tenant(), fixture.session(), fixture.turn())
                    .orElseThrow().status()).isEqualTo("ACCEPTED");
            assertThat(fixture.store().failRecoveryBlockedTurn(fixture.tenant(), fixture.session(),
                    fixture.turn(), "wrong-owner", "shell_in_flight")).isFalse();
            assertThat(failedEvents(fixture)).isZero();
            assertThat(fixture.store().failRecoveryBlockedTurn(fixture.tenant(), fixture.session(),
                    fixture.turn(), fixture.owner(), "shell_in_flight")).isTrue();
            assertThat(fixture.store().failRecoveryBlockedTurn(fixture.tenant(), fixture.session(),
                    fixture.turn(), fixture.owner(), "shell_in_flight")).isFalse();
            var failed = fixture.store().findTurn(fixture.tenant(), fixture.session(), fixture.turn()).orElseThrow();
            assertThat(failed.status()).isEqualTo("FAILED");
            assertThat(failed.errorCode()).isEqualTo("managed_runtime_recovery_blocked");
            assertThat(failedEvents(fixture)).isEqualTo(1);
            verifyNoInteractions(fixture.client());
        }
    }

    // 【補足】このターンについて公開された turn.failed イベントの件数を数える（失敗の重複通知がないかの確認用）。
    private int failedEvents(RecoveryFixture fixture) {
        return jdbc.queryForObject("SELECT COUNT(*) FROM ma_public_event WHERE tenant_id = ?"
                        + " AND session_id = ? AND turn_id = ? AND event_type = 'turn.failed'",
                Integer.class, fixture.tenant(), fixture.session(), fixture.turn());
    }

    // 【補足】回復系テストの共通フィクスチャを作る:
    //   ワークスペース・セッション・ターンを作り、所有者 owner-a がリース lease でターンを取得してハーネスに束縛する。
    //   attempted=true なら送信試行を記録、admitted=true なら受付（epoch）を記録する。
    //   ハーネスのモックは回復情報として failure-checkpoint / failure-activation を返す。準備中の呼び出し記録は最後に消す。
    private RecoveryFixture recoveryFixture(boolean admitted, boolean attempted, String epoch, Duration lease) {
        String tenant = UUID.randomUUID().toString();
        String boot = "11111111-1111-4111-8111-111111111111";
        jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id,"
                        + " workspace_generation, storage_id, display_name, config_ref, policy_ref, state)"
                        + " VALUES (?, 'ws-a', 1, 'storage-a', 'Workspace', ?, ?, 'ACTIVE')",
                tenant, WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF);
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                        + " VALUES (?, 'ws-a', ?, 'OPERATOR')", tenant, "actor-a".getBytes(StandardCharsets.UTF_8));
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.getHarness().setToken("test-token");
        properties.getHarness().setCapabilityDigest("sha256:" + "a".repeat(64));
        ManagedAgentStore store = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, mapper, Clock.systemUTC(),
                ignored -> {}, registry, properties, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        String session = store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor-a")
                .idempotencyKey("create")
                .requestDigest("digest")
                .agentId("qwen-code")
                .selection(new WorkspaceSelection("ws-a", "."))
                .build()).sessionId();
        String turn = store.insertTurnCommand(tenant, "SUBMIT", "submit", "digest", session,
                List.of(Map.of("type", "text", "text", "go")), "payload").turnId();
        HostedHarnessClient client = mock(HostedHarnessClient.class);
        HostedHarnessCapabilities capabilities = mock(HostedHarnessCapabilities.class);
        when(client.capabilities()).thenReturn(capabilities);
        when(capabilities.getBootId()).thenReturn(boot);
        when(capabilities.getFeatures()).thenReturn(List.of("targeted-cancel/1"));
        HarnessSessionRef attached = mock(HarnessSessionRef.class);
        when(client.loadSession(any())).thenReturn(attached);
        when(attached.getHarnessBootId()).thenReturn(boot);
        when(attached.getApprovalMode()).thenReturn("default");
        HarnessRuntimeRecovery recovery = mock(HarnessRuntimeRecovery.class);
        when(recovery.getCheckpointId()).thenReturn("failure-checkpoint");
        when(recovery.getActivationId()).thenReturn("failure-activation");
        when(attached.getRuntimeRecovery()).thenReturn(recovery);
        JdbcManagedActionStore actions = mock(JdbcManagedActionStore.class);
        when(actions.approvalMode(tenant, session)).thenReturn("default");
        JdbcWorkspaceExecutionStore execution = com.alibaba.qwen.code.managedagent.VerificationFixtures.configure(new JdbcWorkspaceExecutionStore(jdbc, transactionManager));
        QwenHostedHarnessConnector connector = new QwenHostedHarnessConnector(properties, store, execution, actions);
        ReflectionTestUtils.setField(connector, "client", client);
        String owner = "owner-a";
        assertThat(store.claimTurn(tenant, session, turn, owner, lease)).isPresent();
        assertThat(store.bindHarness(tenant, session, turn, owner, boot)).isTrue();
        if (attempted) {
            store.markSubmissionAttempted(tenant, session, turn, owner);
        }
        if (admitted) {
            store.recordAdmission(tenant, session, turn, owner, epoch, 1);
        }
        clearInvocations(client);
        return new RecoveryFixture(tenant, session, turn, owner, store, connector, client);
    }

    // 【補足】フィクスチャの構成要素をまとめた record。AutoCloseable なので try-with-resources でコネクターを確実に閉じる。
    private record RecoveryFixture(String tenant, String session, String turn, String owner,
            ManagedAgentStore store, QwenHostedHarnessConnector connector, HostedHarnessClient client) implements AutoCloseable {
        @Override
        public void close() {
            connector.close();
        }
    }
}
