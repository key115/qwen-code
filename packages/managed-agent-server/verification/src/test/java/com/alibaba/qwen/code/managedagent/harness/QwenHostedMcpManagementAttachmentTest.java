package com.alibaba.qwen.code.managedagent.harness;

import com.alibaba.qwen.code.daemon.CreateHarnessSession;
import com.alibaba.qwen.code.daemon.DaemonHttpException;
import com.alibaba.qwen.code.daemon.HarnessSessionRef;
import com.alibaba.qwen.code.daemon.HostedHarnessCapabilities;
import com.alibaba.qwen.code.daemon.HostedHarnessClient;
import com.alibaba.qwen.code.daemon.LoadHarnessSession;
import com.alibaba.qwen.code.daemon.PromptReceipt;
import com.alibaba.qwen.code.daemon.SessionCreationOutcomeUnknownException;
import com.alibaba.qwen.code.daemon.SubmitHarnessTurn;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedActionStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedAgentDefinitionStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcWorkspaceExecutionStore;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.mockito.ArgumentCaptor;
import org.springframework.beans.BeanUtils;
import org.springframework.test.util.ReflectionTestUtils;

import java.util.List;
import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

// 【補足】このファイルの役割: QwenHostedHarnessConnector（adapters モジュール。Java のコントロールプレーンから
// Session を実行する Hosted Harness デーモン（Node.js 側の qwen-code）へ接続するコネクター）のうち、
// 「MCP 管理専用の接続（MCP management attachment）」の振る舞いを検証する。
// 背景:
// - MCP 管理 = Session に設定された MCP サーバー（Model Context Protocol で外部ツールを提供するサーバー）の
//   一覧取得（query）・変更要求（submit）・操作状態の確認（status）。ターン（LLM への 1 回の依頼）とは無関係。
// - コネクターは通常の接続キャッシュ（attachments）とは別に、管理専用の接続キャッシュを持つ。
//   管理操作のためだけに Session を読み込んだとき、「ランタイム復旧（driveRuntimeRecovery）」や
//   「キャンセル引き継ぎ（cancellationTakeover）」のような副作用のある処理を起動してはいけない。
// - 逆に、管理専用の接続があるからといって、後のターン実行や復旧処理が省略されてもいけない。
// HostedHarnessClient は Mockito でモックし、送信された要求オブジェクトを ArgumentCaptor で捕まえて、
// toJson()（実際に HTTP で送るワイヤ形式）に含まれるキーを検証する。
class QwenHostedMcpManagementAttachmentTest {
    // 【補足】UUID 形式のテスト用固定値。SESSION=Session ID、BOOT=Harness プロセスの起動 ID（再起動で変わる）、
    // OPERATION=MCP 管理操作の ID、PROMPT=ターン（プロンプト）の ID。
    private static final String SESSION = "33333333-3333-4333-8333-333333333333";
    private static final String BOOT = "11111111-1111-4111-8111-111111111111";
    private static final String OPERATION = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    private static final String PROMPT = "44444444-4444-4444-8444-444444444444";

    @ParameterizedTest
    @ValueSource(strings = {"query", "submit"})
    // 【補足】まだ一度も Harness に載ったことのない Session（priorBoot=null）への最初の管理操作は、
    // 空の Session を create するだけ（ジャーナルが無いので load は呼ばない）。作成要求に mcpServers を
    // 含めず、ターンも送信しないこと。
    void firstManagementOperationCreatesTheEmptySessionWithoutSubmittingATurn(String operation) {
        var fixture = new Fixture(null);
        when(fixture.client.loadSession(any())).thenThrow(new AssertionError("The fresh Session has no journal"));
        when(fixture.client.loadMcpManagementSession(any())).thenThrow(new AssertionError("The fresh Session has no journal"));
        fixture.run(operation);
        var create = ArgumentCaptor.forClass(CreateHarnessSession.class);
        verify(fixture.client).createSession(create.capture());
        Map<String, Object> request = ReflectionTestUtils.invokeMethod(create.getValue(), "toJson");
        assertThat(request).containsEntry("sessionId", SESSION).containsEntry("toolProfile", "hosted-workspace-shell/1")
                .doesNotContainKey("mcpServers");
        verify(fixture.client, never()).submitTurn(any());
        verify(fixture.client, never()).loadSession(any());
        verify(fixture.client, never()).loadMcpManagementSession(any());
    }

    @ParameterizedTest
    @ValueSource(strings = {"query", "submit"})
    // 【補足】既に Harness 上に履歴がある Session（priorBoot=BOOT）への管理操作は、管理専用の load を使い、
    // driveRuntimeRecovery を送らない（＝保留中のターンを再開させない）。新しい Session の作成もしない。
    void anExistingSessionIsLoadedWithoutCreatingAnotherJournalOrDrivingRuntimeRecovery(String operation) {
        var fixture = new Fixture(BOOT);
        fixture.run(operation);
        var loads = ArgumentCaptor.forClass(LoadHarnessSession.class);
        verify(fixture.client).loadMcpManagementSession(loads.capture());
        Map<String, Object> request = ReflectionTestUtils.invokeMethod(loads.getValue(), "toJson");
        assertThat(request).doesNotContainKey("driveRuntimeRecovery");
        assertThat(ReflectionTestUtils.getField(loads.getValue(), "driveRuntimeRecovery")).isEqualTo(false);
        verify(fixture.client, never()).createSession(any());
        verify(fixture.client, never()).loadSession(any());
        verify(fixture.client, never()).submitTurn(any());
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    // 【補足】管理専用の接続は通常の接続一覧（attachedSessions）に数えない。その後に本物の復旧要求が来たら、
    // 管理専用接続を流用せず、通常の load で driveRuntimeRecovery（または cancellationTakeover と
    // 対象プロンプト ID）を送ることを確認する。管理用の読み込みが復旧を「済んだこと」にしてしまうのを防ぐ。
    void aManagementReadCannotSuppressTurnRecoveryOrCancellationTakeover(boolean cancellation) {
        var fixture = new Fixture(BOOT);
        fixture.connector.mcpManagement("tenant", SESSION);
        assertThat(fixture.connector.attachedSessions()).isEmpty();

        fixture.connector.recoverManagedRuntime("tenant", SESSION, cancellation, PROMPT);

        var loads = ArgumentCaptor.forClass(LoadHarnessSession.class);
        verify(fixture.client).loadSession(loads.capture());
        Map<String, Object> request = ReflectionTestUtils.invokeMethod(loads.getValue(), "toJson");
        assertThat(request).containsEntry(cancellation ? "cancellationTakeover" : "driveRuntimeRecovery", true);
        if (cancellation) {
            assertThat(request).containsEntry("cancellationPromptId", PROMPT);
        }
        verify(fixture.client).loadMcpManagementSession(any());
        assertThat(fixture.connector.attachedSessions()).hasSize(1);
    }

    // 【補足】管理操作のために空で作成された Session でも、復旧要求では通常の load 経路を通ること。
    @Test
    void anEmptySessionInitializedForManagementStillTakesTheOrdinaryRecoveryPath() {
        var fixture = new Fixture(null);
        fixture.connector.mcpManagement("tenant", SESSION);
        fixture.connector.recoverManagedRuntime("tenant", SESSION, false);
        verify(fixture.client).createSession(any());
        verify(fixture.client).loadSession(any());
    }

    // 【補足】管理操作で作成済みの空 Session に最初のターンが来たら、もう一度 create するのではなく受動的な load
    // （passiveManagedRuntimeRecovery=true。復旧を能動的には駆動しない）で通常の接続として取り込む。
    // 2 回目の createOrLoad はキャッシュ済みなので load も呼ばれない（load はちょうど 1 回）。
    @Test
    void theFirstTurnPassivelyAttachesAnEmptySessionInitializedForManagement() {
        var fixture = new Fixture(null);
        fixture.connector.mcpManagement("tenant", SESSION);
        fixture.connector.createOrLoad("tenant", SESSION, false);
        fixture.connector.createOrLoad("tenant", SESSION, false);
        verify(fixture.client).createSession(any());
        var loads = ArgumentCaptor.forClass(LoadHarnessSession.class);
        verify(fixture.client).loadSession(loads.capture());
        Map<String, Object> request = ReflectionTestUtils.invokeMethod(loads.getValue(), "toJson");
        assertThat(request).containsEntry("passiveManagedRuntimeRecovery", true)
                .doesNotContainKeys("driveRuntimeRecovery", "mcpManagementOnly");
        assertThat(fixture.connector.attachedSessions()).hasSize(1);
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    // 【補足】コントロールプレーンが複数台ある構成のケース。manager 側の管理操作で Session が Harness 上に
    // 既に常駐（resident）している状態で、別の dispatcher 側に最初のターンが来る。dispatcher の create は
    // 409 hosted_session_already_attached（既に存在）か、応答喪失（結果不明）で失敗する。どちらでも
    // 受動的 load で常駐 Session を再利用してターンを送信できることを確認する。
    // 例外クラスのコンストラクタが非公開のため、BeanUtils.instantiateClass + リフレクションで生成している。
    void firstTurnOnAnotherControlPlaneReusesTheResidentSession(boolean lostCreateReply) throws ReflectiveOperationException {
        var manager = new Fixture(null);
        manager.connector.mcpManagement("tenant", SESSION);
        verify(manager.client).createSession(any());
        assertThat(manager.connector.attachedSessions()).isEmpty();

        var dispatcher = new Fixture(null);
        var resident = BeanUtils.instantiateClass(DaemonHttpException.class.getDeclaredConstructor(
                String.class, int.class, String.class), "Session", 409, "{\"code\":\"hosted_session_already_attached\"}");
        when(dispatcher.client.createSession(any())).thenThrow(lostCreateReply
                ? BeanUtils.instantiateClass(SessionCreationOutcomeUnknownException.class.getDeclaredConstructor(
                        Throwable.class), new IllegalStateException("lost response")) : resident);
        when(dispatcher.client.loadSession(any())).thenAnswer(call -> {
            LoadHarnessSession load = call.getArgument(0);
            Map<String, Object> request = ReflectionTestUtils.invokeMethod(load, "toJson");
            if (!Boolean.TRUE.equals(request.get("passiveManagedRuntimeRecovery"))) {
                throw resident;
            }
            assertThat(request).doesNotContainKeys("driveRuntimeRecovery", "mcpManagementOnly");
            return dispatcher.ref;
        });
        when(dispatcher.client.submitTurn(any())).thenReturn(mock(PromptReceipt.class));

        dispatcher.connector.createOrLoad("tenant", SESSION, false);
        List<Map<String, Object>> input = List.of(Map.of("type", "text", "text", "first turn"));
        dispatcher.connector.submit("tenant", SESSION, PROMPT, input, SubmitHarnessTurn.computePayloadDigest(input));

        verify(dispatcher.client).submitTurn(any());
        verify(dispatcher.client, never()).loadMcpManagementSession(any());
        assertThat(dispatcher.connector.attachedSessions()).hasSize(1);
    }

    // 【補足】ランタイムのスキル（skill）関連 API（候補一覧・スナップショット・アーカイブ取得）も、接続を持たない
    // コントロールプレーンからは管理専用の load で取り扱い、通常の接続や Session 作成を行わないこと。
    @Test
    void runtimeSkillsUseTheResidentManagementAttachmentOnAColdControlPlane() {
        var fixture = new Fixture(BOOT);
        var snapshot = Map.<String, Object>of("operationId", OPERATION);
        when(fixture.client.runtimeSkillCandidates(fixture.ref)).thenReturn(Map.of("candidates", List.of()));
        when(fixture.client.runtimeSkillSnapshot(fixture.ref, snapshot)).thenReturn(Map.of("preparationId", "preparation"));
        when(fixture.client.runtimeSkillArchive(fixture.ref, OPERATION, "preparation", "binding", "1", 0))
                .thenReturn(Map.of("eof", true));

        assertThat(fixture.connector.runtimeSkillCandidates("tenant", SESSION)).containsKey("candidates");
        assertThat(fixture.connector.runtimeSkillSnapshot("tenant", SESSION, snapshot)).containsEntry("preparationId", "preparation");
        assertThat(fixture.connector.runtimeSkillArchive("tenant", SESSION, Map.of("operationId", OPERATION,
                "preparationId", "preparation", "owner", Map.of("bindingId", "binding", "generation", "1"),
                "offset", 0))).containsEntry("eof", true);
        verify(fixture.client).loadMcpManagementSession(any());
        verify(fixture.client, never()).loadSession(any());
        verify(fixture.client, never()).createSession(any());
        assertThat(fixture.connector.attachedSessions()).isEmpty();
    }

    // 【補足】Session を閉じたら管理専用キャッシュも破棄される。次の管理操作では改めて load する（合計 2 回）。
    @Test
    void closingASessionEvictsItsManagementOnlyReference() {
        var fixture = new Fixture(BOOT);
        fixture.connector.mcpManagement("tenant", SESSION);
        fixture.connector.closeSession("tenant", SESSION);
        fixture.connector.mcpManagement("tenant", SESSION);
        verify(fixture.client, times(2)).loadMcpManagementSession(any());
        verify(fixture.client).closeSession(SESSION);
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    // 【補足】操作状態の確認（status）は読み取り専用なので、boot ID が既知でも未知でも常に管理専用の load だけを使い、
    // 復旧系のフラグを一切付けず、作成もターン送信もしない。
    void operationStatusOnlyReattachesAResidentSessionEvenBeforeTheFirstTurn(boolean bootKnown) {
        var fixture = new Fixture(bootKnown ? BOOT : null);
        fixture.connector.mcpManagementOperation("tenant", SESSION, OPERATION);
        verify(fixture.client).mcpManagementOperation(any(), any());
        var loads = ArgumentCaptor.forClass(LoadHarnessSession.class);
        verify(fixture.client).loadMcpManagementSession(loads.capture());
        Map<String, Object> request = ReflectionTestUtils.invokeMethod(loads.getValue(), "toJson");
        assertThat(request).doesNotContainKey("passiveManagedRuntimeRecovery").doesNotContainKey("driveRuntimeRecovery");
        assertThat(ReflectionTestUtils.getField(loads.getValue(), "driveRuntimeRecovery")).isEqualTo(false);
        verify(fixture.client, never()).createSession(any());
        verify(fixture.client, never()).loadSession(any());
        verify(fixture.client, never()).submitTurn(any());
    }

    @ParameterizedTest
    @ValueSource(strings = {"query", "submit", "status"})
    // 【補足】Harness が「通常の load が先に必要」（409 hosted_mcp_session_load_required）と拒否した場合、
    // コネクターは勝手に復旧 load や再作成へフォールバックせず、その例外をそのまま呼び出し元へ返す。
    void aColdSessionRefusalNeverFallsBackToRecoveryOrAnotherCreation(String operation) {
        var fixture = new Fixture(BOOT);
        var conflict = mock(DaemonHttpException.class);
        when(conflict.getStatusCode()).thenReturn(409);
        when(conflict.getErrorCode()).thenReturn("hosted_mcp_session_load_required");
        when(fixture.client.loadMcpManagementSession(any())).thenThrow(conflict);
        assertThatThrownBy(() -> fixture.run(operation)).isSameAs(conflict);
        verify(fixture.client).loadMcpManagementSession(any());
        verify(fixture.client, never()).loadSession(any());
        verify(fixture.client, never()).createSession(any());
        verify(fixture.client, never()).submitTurn(any());
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    // 【補足】create が「既に接続済み（409 + hosted_session_already_attached）」または「結果不明」で失敗したら、
    // 管理専用 load で既存の常駐 Session に付け直すだけにする（2 回目の管理操作はキャッシュを使う）。
    void conflictingAndUnknownCreateOutcomesOnlyReattachTheOriginalResident(boolean unknown) {
        var fixture = new Fixture(null);
        RuntimeException error;
        if (unknown) {
            error = mock(SessionCreationOutcomeUnknownException.class);
        } else {
            var conflict = mock(DaemonHttpException.class);
            when(conflict.getStatusCode()).thenReturn(409);
            // The re-take keys on the code, not the bare status: the same 409
            // also carries a closing gate, a full cold-open slot and a wedged
            // teardown, which must reach the caller instead of loading again.
            // 引き継ぎ直しはステータスだけでなくコードで判断する。同じ 409 が終了中、コールドオープン枠の
            // 不足、終了処理の行き詰まりも示すため、これらは再び読み込まず呼び出し元に伝える必要がある。
            when(conflict.getErrorCode()).thenReturn("hosted_session_already_attached");
            error = conflict;
        }
        when(fixture.client.createSession(any())).thenThrow(error);
        fixture.connector.mcpManagement("tenant", SESSION);
        fixture.connector.mcpManagement("tenant", SESSION);
        verify(fixture.client).createSession(any());
        verify(fixture.client).loadMcpManagementSession(any());
        verify(fixture.client, never()).loadSession(any());
    }

    // 【補足】履歴の無い Session で未知の操作 ID の状態を問い合わせ、load が 404 になった場合は、状態確認のために
    // Session を新規作成してはいけない（404 をそのまま返す）。
    @Test
    void anUnknownOperationWithNoJournalNeverCreatesOne() {
        var fixture = new Fixture(null);
        var missing = mock(DaemonHttpException.class);
        when(missing.getStatusCode()).thenReturn(404);
        when(fixture.client.loadMcpManagementSession(any())).thenThrow(missing);
        assertThatThrownBy(() -> fixture.connector.mcpManagementOperation("tenant", SESSION, OPERATION)).isSameAs(missing);
        verify(fixture.client, never()).createSession(any());
        verify(fixture.client, never()).mcpManagementOperation(any(), any());
    }

    private static final class Fixture {
        private final HostedHarnessClient client = mock(HostedHarnessClient.class);
        private final HarnessSessionRef ref = mock(HarnessSessionRef.class);
        private final QwenHostedHarnessConnector connector;

        // 【補足】priorBoot は DB 上の Session 行に記録された「前回載っていた Harness の boot ID」。
        // null なら一度も Harness に載っていない新規 Session、BOOT なら現行 Harness 上に既に存在する Session。
        // Harness は session-mcp-management/1 機能を広告し、create/load はどれも同じ ref を返すように既定設定する。
        // コネクター本体は本物を使い、private フィールド client だけをモックに差し替える。
        private Fixture(String priorBoot) {
            var capabilities = mock(HostedHarnessCapabilities.class);
            when(client.capabilities()).thenReturn(capabilities);
            when(capabilities.getBootId()).thenReturn(BOOT);
            when(capabilities.getFeatures()).thenReturn(List.of("session-mcp-management/1", "targeted-cancel/1"));
            when(ref.getHarnessBootId()).thenReturn(BOOT);
            when(ref.getApprovalMode()).thenReturn("default");
            when(client.createSession(any())).thenReturn(ref);
            when(client.loadSession(any())).thenReturn(ref);
            when(client.loadMcpManagementSession(any())).thenReturn(ref);
            var sessions = mock(AgentStateStore.class);
            var session = new SessionRecord("tenant", SESSION, "agent_00112233445566778899aabbccddeeff", "1", null, "ACTIVE", priorBoot,
                    null, 0, 0, 0, 1, 1, null, 1,
                    new ContextBinding("tenant", "workspace", 1, "storage", ".", WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1),
                    "default", "hosted-workspace-shell/1", "a".repeat(64));
            when(sessions.requireSession("tenant", SESSION)).thenReturn(session);
            var definitions = mock(JdbcManagedAgentDefinitionStore.class);
            when(definitions.pinnedContent(session)).thenReturn(Map.of());
            var actions = mock(JdbcManagedActionStore.class);
            when(actions.approvalMode("tenant", SESSION)).thenReturn("default");
            var settings = new ManagedAgentProperties();
            settings.getHarness().setToken("test-token");
            settings.getHarness().setCapabilityDigest("sha256:" + "a".repeat(64));
            settings.getHarness().setWorkspaceFilesEnabled(true);
            settings.getHarness().setWorkspaceShellEnabled(true);
            settings.getSessionStore().setEnabled(true);
            settings.getSessionStore().setBaseUrl("https://store.example"); // ダミーの Session ストア URL
            settings.getSessionStore().setWorkspaceId("workspace");
            connector = new QwenHostedHarnessConnector(settings, sessions, mock(JdbcWorkspaceExecutionStore.class), actions,
                    definitions, mock(JdbcManagedSessionStore.class));
            ReflectionTestUtils.setField(connector, "client", client);
        }

        // 【補足】3 種類の MCP 管理操作（query=一覧取得, submit=変更要求, それ以外=操作状態の確認）を実行し、
        // 対応するクライアント API が呼ばれたことも合わせて確認するヘルパー。
        private void run(String operation) {
            if ("query".equals(operation)) {
                connector.mcpManagement("tenant", SESSION);
                verify(client).mcpManagement(any());
            } else if ("submit".equals(operation)) {
                connector.manageMcp("tenant", SESSION, Map.of("operationId", OPERATION));
                verify(client).manageMcp(any(), any());
            } else {
                connector.mcpManagementOperation("tenant", SESSION, OPERATION);
                verify(client).mcpManagementOperation(any(), any());
            }
        }
    }
}
