package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.daemon.SubmitHarnessTurn;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.AcquireWriterRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.AuthorizeLifecycleRequest;
import com.alibaba.qwen.code.managedagent.contracts.session.TurnExecutionStore;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.ApiModels;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellApprovalChangeResult;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellApprovalSelection;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedAgentDefinitionStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.session.HarnessCoordinator;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowMapper;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.math.BigInteger;
import java.time.Clock;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.Callable;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.stream.IntStream;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.spy;
import static org.mockito.Mockito.when;

// 【補足】このファイルの役割: Web Shell（ブラウザ版 UI）から、実行中セッションの「承認モード」
// （approval mode）を変更する機能 ManagedAgentService.changeWebShellSessionApproval() を検証するテスト。
// 承認モードとは、エージェントがファイル編集やシェル実行などのツールを使う前に人間の承認を求めるかどうかの方針:
//   default   = 毎回確認する / auto-edit = ファイル編集は自動承認 / yolo = すべて自動承認（フルアクセス）
//   auto      = 分類器（classifier）が判断する（Harness が対応している場合のみ）
// 主な検証観点:
// 1. 楽観的排他制御: 変更要求は「期待する approvalRevision」を伴い、DB 上の値と違えば
//    approval_selection_conflict で拒否される（Java の JPA @Version と同じ考え方）。
// 2. 冪等性（idempotency）: 同じ冪等キーの再送は ma_request_receipt テーブルの受領記録（receipt）から
//    前回結果を返し（replayed=true）、二重に変更しない。同じキーで中身が違えば idempotency_conflict。
// 3. ターンへのスナップショット: ターン（ユーザーの 1 回の依頼）受付時点の承認方針をターン行に凍結し、
//    後から方針を変えても実行中・過去のターンには影響させない。
// 4. 実行中ターンや承認待ち（parked）、リカバリー中など「忙しい」状態での変更の可否。
// 5. 権限（OWNER/OPERATOR/READER）、エージェント定義のツールプロファイルごとの対応可否、
//    プランモード（plan mode）や権限ルール（permission rules）の保存と再生。
// Harness（実際にエージェントを動かす側）はモックし、supportsXxx() の戻り値で「対応している機能」を切り替える。
// サブクラス ManagedApprovalChangeMySqlIT が同じテストを MySQL で再実行する。
@SpringBootTest(properties = {
        "spring.datasource.url=jdbc:h2:mem:approval-change;MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE",
        "spring.datasource.driver-class-name=org.h2.Driver",
        "spring.datasource.username=sa", "spring.datasource.password=",
        "qwen.managed-agent.harness.enabled=false"
})
class ManagedApprovalChangeTest {
    @Autowired private @Qualifier("managedJdbcTemplate") JdbcTemplate jdbc;
    @Autowired private ObjectMapper json;
    @Autowired private JdbcManagedWorkspaceRegistry registry;
    @Autowired private PlatformTransactionManager manager;
    @Autowired private JdbcManagedAgentDefinitionStore definitions;
    private String tenant;
    private String session;
    private ManagedAgentStore store;
    private ManagedAgentService service;
    private HarnessConnector harness;

    // 【補足】各テストの前に、テストごとにユニークなテナント ID でワークスペース "ws" を作り、
    // actor に OWNER 権限を与え、ストア・サービスを組み立てて空のセッションを 1 つ作成する。
    // テナント ID を毎回変えることで、同じ H2/MySQL を共有する他テストのデータと干渉しない。
    // Harness モックは「承認モード選択」「エージェント定義での承認選択」「ワークスペースファイル」に対応済みとして始める。
    @BeforeEach
    void setup() {
        tenant = UUID.randomUUID().toString();
        jdbc.update("INSERT INTO ma_workspace (tenant_id,workspace_id,workspace_generation,storage_id,"
                + "display_name,config_ref,policy_ref,state) VALUES (?,'ws',1,'storage','Workspace',?,?,'ACTIVE')",
                tenant, WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF);
        grant("actor", "OWNER");
        store = store();
        harness = mock(HarnessConnector.class);
        when(harness.supportsApprovalSelection()).thenReturn(true);
        when(harness.supportsAgentDefinitionApprovalSelection()).thenReturn(true);
        when(harness.isWorkspaceFilesAvailable()).thenReturn(true);
        service = service(store);
        session = transaction().execute(status -> service.createWorkspaceSession(tenant, "actor", "create",
                "qwen-code", null, null, null, List.of(), new WorkspaceSelection("ws", "."))).sessionId();
    }

    // 【補足】ReflectionTestUtils.invokeMethod で private メソッド configureExternalFiles を直接呼び、
    // 外部ワークスペース（EXTERNAL_WORKSPACE）構成を再現している。
    @Test
    void externalDeploymentProjectsTheNegotiatedSkillsCapabilityWithoutOtherLanes() {
        // The external lane admits the caller catalog, so the Web Shell projection
        // must ask the Harness instead of hard-coding false; plan mode and input
        // attachments stay closed. Dropping `harness.supportsSessionSkills()` for
        // `false` reddens both assertions.
        // 外部レーンは呼び出し元のカタログを受理するため、Web Shell の投影は Harness に問い合わせる必要
        // がある。プランモードと入力添付は引き続き無効である。harness.supportsSessionSkills() を固定値
        // false にすると、両方のアサーションが失敗する。
        var properties = new ManagedAgentProperties();
        properties.getRuntimeBroker().setProvisioner(
                com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.EXTERNAL_WORKSPACE);
        org.springframework.test.util.ReflectionTestUtils.invokeMethod(service,
                "configureExternalFiles", properties);

        when(harness.supportsSessionSkills()).thenReturn(true);
        var enabled = service.queryWebShellSessionOptions(tenant, "actor", "qwen-code");
        assertThat(enabled.skillsSupported()).isTrue();
        assertThat(enabled.planModeSupported()).isFalse();
        assertThat(enabled.inputAttachments()).isFalse();

        when(harness.supportsSessionSkills()).thenReturn(false);
        assertThat(service.queryWebShellSessionOptions(tenant, "actor", "qwen-code").skillsSupported())
                .isFalse();
    }

    // 【補足】基本の往復シナリオ: default → yolo → auto-edit → default と 3 回変更し、
    // - 選択肢に yolo（フルアクセス）が明示的に公開されていること
    // - 変更ごとに approvalRevision が 1 ずつ増えること
    // - セッション作成時の初期方針（initialApprovalMode=default）は上書きされず保持されること
    // - 一覧 API（listWebShellSessions）にも最新リビジョンが反映されること を確認する。
    @Test
    void publishesExplicitFullAccessAndPreservesTheInitialPolicyAcrossRoundTrips() {
        assertThat(service.queryWebShellSessionOptions(tenant, "actor", "qwen-code").availableApprovalModes())
                .containsExactly("default", "auto-edit", "yolo");
        assertThat(service.queryWebShellSessionApproval(tenant, "actor", session).supported()).isTrue();
        var first = change("actor", "first", "yolo", 0);
        assertThat(first.approvalRevision()).isEqualTo(1);
        var summary = service.getWebShellSession(tenant, "actor", session);
        assertThat(summary.approvalMode()).isEqualTo("yolo");
        assertThat(summary.initialApprovalMode()).isEqualTo("default");
        assertThat(summary.approvalRevision()).isEqualTo(1);
        assertThat(summary.capabilities().actions()).isTrue();
        assertThat(summary.capabilities().foregroundShell()).isTrue();
        change("actor", "second", "auto-edit", 1);
        change("actor", "third", "default", 2);
        assertThat(store.requireSession(tenant, session).approvalMode()).isEqualTo("default");
        assertThat(service.listWebShellSessions(tenant, "actor", null, 100).data()).singleElement()
                .satisfies(row -> assertThat(row.approvalRevision()).isEqualTo(3));
    }

    // 【補足】Harness が「実行中の変更（live approval selection）」に対応している場合、ターン実行中でも
    // 方針を変更できるが、次の点を保証する:
    // 1. 既に受け付けたターンのスナップショット（default, rev 0）は書き換えない。
    // 2. 承認待ちで保留（HARNESS_ACTION_PARKED）されていたターンは保留解除される（error_code / retry_after をクリア）。
    //    新方針で自動承認できるかもしれないので、再実行の機会を与えるため。
    // 3. 承認待ちの Action 行（requested）自体は変更しない。
    // 4. 同じキーの再送は replayed、古いリビジョンは conflict、プランモードの切替は実行中には不可（turn_active）。
    // custom=true は独自エージェント定義から作ったセッションでも同じ挙動になるかを確認するパラメータ。
    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void changesLivePolicyWithoutRewritingTheAdmittedTurnOrPendingAction(boolean custom) throws Exception {
        when(harness.supportsLiveApprovalSelection()).thenReturn(true);
        if (custom) {
            session = customSession("hosted-workspace-shell/1", "default");
        }
        var input = List.<Map<String, Object>>of(Map.of("type", "text", "text", "hello"));
        var admitted = transaction().execute(status -> store.insertTurnCommand(tenant, "SUBMIT_TURN", "live-turn", "digest",
                session, input, SubmitHarnessTurn.computePayloadDigest(input)));
        var turn = store.findTurn(tenant, session, admitted.turnId()).orElseThrow();
        jdbc.update("UPDATE ma_turn SET error_code = ?, retry_after = 1234 WHERE tenant_id = ? AND session_id = ?"
                + " AND turn_id = ?", TurnExecutionStore.HARNESS_ACTION_PARKED, tenant, session, turn.turnId());
        jdbc.update("INSERT INTO ma_session_record (tenant_id,session_id,"
                + "domain,record_id,revision,gmt_create,record_kind,state,action_id,action_version,options_json)"
                + " VALUES (?,?,'action','action',1,1,'ACTION','requested','action',1,?)", tenant, session,
                "{\"expiresAt\":" + (System.currentTimeMillis() + 100_000) + "}");
        assertThat(service.queryWebShellSessionApproval(tenant, "actor", session).liveSupported()).isTrue();
        assertThat(change("actor", "live-change", "yolo", 0).approvalRevision()).isEqualTo(1);
        assertThat(change("actor", "live-change", "yolo", 0).replayed()).isTrue();
        assertThat(store.findTurnApprovalSelection(tenant, session, turn.promptId()))
                .isEqualTo(new WebShellApprovalSelection("default", 0));
        var unParked = store.findTurn(tenant, session, turn.turnId()).orElseThrow();
        assertThat(unParked.errorCode()).isNull();
        assertThat(unParked.retryAfter()).isNull();
        assertThat(jdbc.queryForObject("SELECT state FROM ma_session_record WHERE tenant_id=? AND session_id=?"
                + " AND record_kind='ACTION'", String.class, tenant, session)).isEqualTo("requested");
        when(harness.supportsPlanMode()).thenReturn(true);
        assertCode(() -> transaction().execute(status -> service.changeWebShellSessionApproval(tenant, "actor", session,
                "plan-active", "yolo", 1, true)), "turn_active");
        assertCode(() -> change("actor", "live-stale", "default", 0), "approval_selection_conflict");
        change("actor", "live-tighten", "default", 1);
        assertThat(service.getWebShellSession(tenant, "actor", session).approvalMode()).isEqualTo("default");
    }

    // 【補足】本番と同じ手順で作った「保留証明（park certificate）」と一致する場合は、変更を受け付けて
    // ターンの保留を解除することを確認する。保留証明 = セッション先頭行（ma_session_head）に記録された、
    // どのプロンプトがどの承認リビジョンで保留されたかの情報。
    @Test
    void aMatchingParkedCertificateAdmitsTheApprovalChangeAndUnparks() {
        when(harness.supportsLiveApprovalSelection()).thenReturn(true);
        String turnId = parkedApprovalTurn();

        assertThat(change("actor", "parked-change", "yolo", 0).approvalRevision()).isEqualTo(1);

        var unParked = store.findTurn(tenant, session, turnId).orElseThrow();
        assertThat(unParked.errorCode()).isNull();
        assertThat(unParked.retryAfter()).isNull();
    }

    // 【補足】保留証明の承認リビジョン（99）が実際と食い違う場合は、安全側に倒して session_context_busy で拒否し、
    // ターンは保留のまま残ることを確認する（不整合な状態で勝手に再開させないため）。
    @Test
    void aMismatchedParkedCertificateStillRefusesTheApprovalChange() {
        when(harness.supportsLiveApprovalSelection()).thenReturn(true);
        String turnId = parkedApprovalTurn();
        jdbc.update("UPDATE ma_session_head SET wake_seal_parked_approval_revision=99"
                + " WHERE tenant_id=? AND session_id=?", tenant, session);

        assertCode(() -> change("actor", "parked-mismatch", "yolo", 0), "session_context_busy");

        assertThat(store.findTurn(tenant, session, turnId).orElseThrow().errorCode())
                .isEqualTo(TurnExecutionStore.HARNESS_ACTION_PARKED);
    }

    // 【補足】保留中のターンとは別に実行中（RUNNING）のターンがあると、保留証明による「例外的な受付」は使えず拒否される。
    // 保留ターン以外に動いているものがあれば、方針変更の影響範囲を保証できないため。
    @Test
    void aSecondLiveTurnKeepsTheParkedCertificateFromExemptingTheApprovalChange() {
        when(harness.supportsLiveApprovalSelection()).thenReturn(true);
        String turnId = parkedApprovalTurn();
        jdbc.update("INSERT INTO ma_turn (tenant_id,session_id,turn_id,prompt_id,input_json,payload_digest,"
                + "status,gmt_create,gmt_modified) VALUES (?,?,'second-turn','second-prompt','[]','digest2','RUNNING',0,0)",
                tenant, session);

        assertCode(() -> change("actor", "parked-second-turn", "yolo", 0), "session_context_busy");

        assertThat(store.findTurn(tenant, session, turnId).orElseThrow().errorCode())
                .isEqualTo(TurnExecutionStore.HARNESS_ACTION_PARKED);
    }

    // 【補足】保留ターンとは別のプロンプト（other-prompt）に属する承認待ち Action がある場合も拒否される。
    // 保留証明が保証するのは「そのプロンプトの承認待ちだけ」なので、無関係な承認待ちが残っていると例外にできない。
    @Test
    void aForeignRequestedActionKeepsTheParkedCertificateFromExemptingTheApprovalChange() {
        when(harness.supportsLiveApprovalSelection()).thenReturn(true);
        String turnId = parkedApprovalTurn();
        jdbc.update("INSERT INTO ma_session_record (tenant_id,session_id,"
                + "domain,record_id,revision,gmt_create,record_kind,state,action_id,action_version,options_json,prompt_id)"
                + " VALUES (?,?,'action','action2',1,1,'ACTION','requested','action2',1,'{}','other-prompt')",
                tenant, session);

        assertCode(() -> change("actor", "parked-foreign-action", "yolo", 0), "session_context_busy");

        assertThat(store.findTurn(tenant, session, turnId).orElseThrow().errorCode())
                .isEqualTo(TurnExecutionStore.HARNESS_ACTION_PARKED);
    }

    // 【補足】権限ルール（allow/ask/deny のパターン一覧）を伴う変更でも、保留証明が一致すれば受け付けて保留解除する。
    // ルールの書式は Claude Code 風の "ツール名(条件)"（例: WebFetch(domain:example.com)、mcp__private__* は MCP ツールのワイルドカード）。
    @Test
    void aRulesCarryingChangeIsAdmittedOnAMatchingParkedCertificateAndUnparks() {
        when(harness.supportsLiveApprovalSelection()).thenReturn(true);
        when(harness.supportsPermissionRules()).thenReturn(true);
        String turnId = parkedApprovalTurn();
        var rules = Map.of("allow", List.of("Read"), "ask", List.of("WebFetch(domain:example.com)"),
                "deny", List.of("mcp__private__*"));

        var changed = transaction().execute(status -> service.changeWebShellSessionApproval(tenant, "actor", session,
                "parked-rules", "default", 0, null, rules));

        assertThat(changed.approvalRevision()).isEqualTo(1);
        assertThat(changed.permissionRules()).isEqualTo(rules);
        var unParked = store.findTurn(tenant, session, turnId).orElseThrow();
        assertThat(unParked.errorCode()).isNull();
        assertThat(unParked.retryAfter()).isNull();
    }

    // 【補足】ルール付き変更で保留証明が食い違う場合は turn_active で拒否される（ルール変更は実行中には不可という扱い）。
    @Test
    void aRulesCarryingChangeOnAMismatchedParkedCertificateStillRefuses() {
        when(harness.supportsLiveApprovalSelection()).thenReturn(true);
        when(harness.supportsPermissionRules()).thenReturn(true);
        parkedApprovalTurn();
        jdbc.update("UPDATE ma_session_head SET wake_seal_parked_approval_revision=99"
                + " WHERE tenant_id=? AND session_id=?", tenant, session);
        var rules = Map.of("allow", List.of("Read"), "ask", List.of("WebFetch(domain:example.com)"),
                "deny", List.of("mcp__private__*"));

        assertCode(() -> transaction().execute(status -> service.changeWebShellSessionApproval(tenant, "actor", session,
                "parked-rules-mismatch", "default", 0, null, rules)), "turn_active");
    }

    // S4 (#18149): a wake-started Turn's park has no Turn row to unpark, so
    // the change makes its head due for the wake scan instead.
    // S4（#18149）。起床で始まったターンを保留しても、保留解除の対象となるターン行が存在しない。
    // この変更では、代わりに先頭を次の起床走査の処理対象にする。
    // 【補足】「起床（wake）」= モニターなどの通知で、ユーザー入力なしにセッションが自動再開される仕組み。
    // 起床で始まった処理の保留にはターン行が無いので、代わりに ma_session_head.wake_retry_at を「今」に早め、
    // 次回の起床走査（wake scan）で即座に再実行されるようにすることを確認する。
    @Test
    void aWakeOwnedParkCertificateAdmitsTheApprovalChangeAndMakesItsWakeDue() {
        when(harness.supportsLiveApprovalSelection()).thenReturn(true);
        wakeParkedApproval();
        long before = System.currentTimeMillis();

        assertThat(change("actor", "wake-parked-change", "yolo", 0).approvalRevision()).isEqualTo(1);

        assertThat(jdbc.queryForObject("SELECT wake_retry_at FROM ma_session_head WHERE tenant_id=? AND session_id=?",
                Long.class, tenant, session)).isLessThanOrEqualTo(before + 1_000);
    }

    // 【補足】起床保留があっても、別に実行中のターンがあれば拒否し、wake_retry_at も変更しない（元の予定時刻 due のまま）。
    @Test
    void aLiveTurnKeepsAWakeOwnedCertificateFromExemptingTheApprovalChange() {
        when(harness.supportsLiveApprovalSelection()).thenReturn(true);
        long due = wakeParkedApproval();
        jdbc.update("INSERT INTO ma_turn (tenant_id,session_id,turn_id,prompt_id,input_json,payload_digest,"
                + "status,gmt_create,gmt_modified) VALUES (?,?,'live-turn','live-prompt','[]','digest2','RUNNING',0,0)",
                tenant, session);

        assertCode(() -> change("actor", "wake-parked-live-turn", "yolo", 0), "session_context_busy");

        assertThat(jdbc.queryForObject("SELECT wake_retry_at FROM ma_session_head WHERE tenant_id=? AND session_id=?",
                Long.class, tenant, session)).isEqualTo(due);
    }

    // 【補足】テスト用ヘルパー: 起床（wake）由来の承認待ち保留状態を DB に直接作る。
    // セッション先頭行を SEALED（封印＝ランタイムから切り離し済み）にし、wake_seal_parked_* 列と
    // wake_seal_parked_owner='wake' を設定、対応する承認待ち Action 行を挿入する。戻り値は予定再開時刻。
    private long wakeParkedApproval() {
        String prompt = "monitor-1:notify:1";
        long due = System.currentTimeMillis() + 100_000;
        if (jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_head WHERE tenant_id=? AND session_id=?",
                Integer.class, tenant, session) == 0) {
            jdbc.update("INSERT INTO ma_session_head (tenant_id, session_id, harness_session_id, head_kind,"
                    + " state, writer_generation, journal_revision, committed_sequence, activation_epoch,"
                    + " compacted_through_revision, gmt_create, gmt_modified)"
                    + " VALUES (?,?,?,'MANAGED_SESSION','SEALED',1,1,1,0,0,0,0)", tenant, session, session);
        }
        jdbc.update("UPDATE ma_session_head SET state='SEALED', activation_phase='released',"
                + " journal_revision=1, wake_seal_revision=1, wake_head_revision=1, is_wake_pending=1,"
                + " wake_retry_at=?, wake_seal_parked_prompt_id=?, wake_seal_parked_until=?,"
                + " wake_seal_parked_approval_revision=0, wake_seal_parked_owner='wake'"
                + " WHERE tenant_id=? AND session_id=?",
                due, prompt, due, tenant, session);
        jdbc.update("INSERT INTO ma_session_record (tenant_id,session_id,"
                + "domain,record_id,revision,gmt_create,record_kind,state,action_id,action_version,options_json,prompt_id)"
                + " VALUES (?,?,'action','action',1,1,'ACTION','requested','action',1,?,?)",
                tenant, session, "{\"expiresAt\":" + due + "}", prompt);
        return due;
    }

    // A real parked seal through the production park guard: the head
    // certificate, the claimed Turn and the projected Action row all carry
    // the identities the guard joins, never a hand-written Turn error code.
    // 本番の保留ガードを通して実際に保留状態を封印する。先頭の証明、処理権を取得したターン、
    // 投影済みの Action 行は、いずれもガードが結合に使う識別子を持つ。ターンのエラーコードを手書きして
    // 代用しない。
    // 【補足】手順: ターン受付 → claimTurn で処理権取得 → recordAdmission → セッション先頭に保留証明を書き込み →
    // 承認待ち Action 行を挿入 → 本番の parkTurnForAction() で保留させる。戻り値は保留したターン ID。
    private String parkedApprovalTurn() {
        var input = List.<Map<String, Object>>of(Map.of("type", "text", "text", "hello"));
        var admitted = transaction().execute(status -> store.insertTurnCommand(tenant, "SUBMIT_TURN",
                "park-turn", "digest-park", session, input, SubmitHarnessTurn.computePayloadDigest(input)));
        String turnId = admitted.turnId();
        assertThat(store.claimTurn(tenant, session, turnId, "owner", java.time.Duration.ofMinutes(1))).isPresent();
        store.recordAdmission(tenant, session, turnId, "owner", "epoch-park", 0);
        String prompt = store.findTurn(tenant, session, turnId).orElseThrow().promptId();
        if (jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_head WHERE tenant_id=? AND session_id=?",
                Integer.class, tenant, session) == 0) {
            jdbc.update("INSERT INTO ma_session_head (tenant_id, session_id, harness_session_id, head_kind,"
                    + " state, writer_generation, journal_revision, committed_sequence, activation_epoch,"
                    + " compacted_through_revision, gmt_create, gmt_modified)"
                    + " VALUES (?,?,?,'MANAGED_SESSION','SEALED',1,1,1,0,0,0,0)", tenant, session, session);
        }
        jdbc.update("UPDATE ma_session_head SET state='SEALED', activation_phase='released',"
                + " journal_revision=1, wake_seal_revision=1, wake_seal_parked_prompt_id=?,"
                + " wake_seal_parked_until=?, wake_seal_parked_approval_revision=0"
                + " WHERE tenant_id=? AND session_id=?",
                prompt, System.currentTimeMillis() + 100_000, tenant, session);
        jdbc.update("INSERT INTO ma_session_record (tenant_id,session_id,"
                + "domain,record_id,revision,gmt_create,record_kind,state,action_id,action_version,options_json,prompt_id)"
                + " VALUES (?,?,'action','action',1,1,'ACTION','requested','action',1,?,?)",
                tenant, session,
                "{\"expiresAt\":" + (System.currentTimeMillis() + 100_000) + "}", prompt);
        assertThat(store.parkTurnForAction(tenant, session, turnId, "owner")).isTrue();
        return turnId;
    }

    // 【補足】ランタイム側（Harness ワーカー）が実行中に最新の承認方針を読みに来る API approvalSelection() の検証。
    // 読み取りには「現在の書き込み権（writer）」が必要: acquireWriter で得た writerGeneration（世代番号）と
    // トークンが一致しないと managed_session_writer_conflict、ワークスペースが違えば managed_session_not_found。
    // 古い世代のワーカーが最新方針を読んで動き続ける事故（split brain）を防ぐための仕組み。
    @Test
    void liveApprovalReadsRequireTheCurrentWriterAndReturnTheDurableSelection() {
        var privateStore = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc);
        String token = "live-approval-writer-token-0123456789";
        var grant = transaction().execute(status -> privateStore.acquireWriter(tenant, session, token,
                new AcquireWriterRequest("ws", "writer", 60_000L)));
        var request = new AuthorizeLifecycleRequest("ws", "writer", grant.writerGeneration());
        var initial = transaction().execute(status -> privateStore.approvalSelection(tenant, session, token, request));
        assertThat(initial).containsEntry("mode", "default").containsEntry("revision", 0L);
        when(harness.supportsLiveApprovalSelection()).thenReturn(true);
        change("actor", "durable-live", "yolo", 0);
        var selected = transaction().execute(status -> privateStore.approvalSelection(tenant, session, token, request));
        assertThat(selected).containsEntry("mode", "yolo").containsEntry("revision", 1L);
        assertCode(() -> transaction().execute(status -> privateStore.approvalSelection(tenant, session, token,
                new AuthorizeLifecycleRequest("ws", "writer", grant.writerGeneration() + 1))),
                "managed_session_writer_conflict");
        assertCode(() -> transaction().execute(status -> privateStore.approvalSelection(tenant, session, token,
                new AuthorizeLifecycleRequest("other", "writer", grant.writerGeneration()))),
                "managed_session_not_found");
    }

    // 【補足】ツールプロファイル hosted-workspace-files/3 の独自定義セッションでも、上と同じく永続化された方針が読めることを確認する。
    @Test
    void liveApprovalReadsReturnTheSelectionForTheFilesV3Profile() throws Exception {
        session = customSession("hosted-workspace-files/3", "default");
        var privateStore = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc);
        String token = "live-approval-v3-writer-token-0123456789";
        var grant = transaction().execute(status -> privateStore.acquireWriter(tenant, session, token,
                new AcquireWriterRequest("ws", "writer", 60_000L)));
        var request = new AuthorizeLifecycleRequest("ws", "writer", grant.writerGeneration());
        var initial = transaction().execute(status -> privateStore.approvalSelection(tenant, session, token, request));
        assertThat(initial).containsEntry("mode", "default").containsEntry("revision", 0L);
        when(harness.supportsLiveApprovalSelection()).thenReturn(true);
        change("actor", "durable-live-v3", "yolo", 0);
        var selected = transaction().execute(status -> privateStore.approvalSelection(tenant, session, token, request));
        assertThat(selected).containsEntry("mode", "yolo").containsEntry("revision", 1L);
    }

    // 【補足】live 変更に対応していても、ターンがキャンセル中・リカバリー停止中（*_RECOVERY_BLOCKED）の間は
    // session_context_busy で拒否し、リビジョンも受領記録も一切残さないことを確認する。
    // 復旧処理と方針変更が競合して状態が壊れるのを防ぐ。
    @Test
    void liveChangesStillRefuseCancellationAndRecovery() {
        when(harness.supportsLiveApprovalSelection()).thenReturn(true);
        var input = List.<Map<String, Object>>of(Map.of("type", "text", "text", "hello"));
        transaction().execute(status -> store.insertTurnCommand(tenant, "SUBMIT_TURN", "cancel-turn", "digest",
                session, input, SubmitHarnessTurn.computePayloadDigest(input)));
        for (String state : List.of("CANCELLING", "RECOVERY_BLOCKED")) {
            jdbc.update("UPDATE ma_turn SET status=? WHERE tenant_id=?", state, tenant);
            assertCode(() -> change("actor", "blocked-" + state, "yolo", 0), "session_context_busy");
        }
        for (String code : List.of(com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore.RUNTIME_RECOVERY_BLOCKED,
                com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore.WORKFLOW_RECOVERY_BLOCKED,
                com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore.HARNESS_RECOVERY_BLOCKED)) {
            jdbc.update("UPDATE ma_turn SET status='RUNNING', error_code=? WHERE tenant_id=?", code, tenant);
            assertCode(() -> change("actor", "blocked-" + code, "yolo", 0), "session_context_busy");
            assertThat(jdbc.queryForObject("SELECT approval_revision FROM ma_session WHERE tenant_id=? AND session_id=?",
                    Long.class, tenant, session)).isZero();
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_request_receipt WHERE tenant_id=?"
                    + " AND operation='SET_APPROVAL'", Integer.class, tenant)).isZero();
        }
    }

    // 【補足】プランモード（実行前に計画だけを立てさせるモード）が承認モードとは独立に保存され、
    // ターン受付時のスナップショット（WebShellApprovalSelection の第 3 引数 planMode）にも凍結されることを確認する。
    // - 承認モードだけ変えてもプランモードは維持される
    // - 実行中ターンがある間は変更不可（turn_active）
    // - Harness がプランモード非対応になるとワークスペースのターン実行能力（workspaceTurns）が無効になる
    // - 完了後にプランモードを OFF にしても、過去ターンのスナップショットは true のまま
    @ParameterizedTest
    @ValueSource(strings = {"hosted-workspace-files/1", "hosted-workspace-shell/1",
            "hosted-workspace-shell/3", "hosted-workspace-shell/4"})
    void persistsPlanIndependentlyAndFreezesItWithTheTurnPolicy(String profile) throws Exception {
        when(harness.supportsPlanMode()).thenReturn(true);
        session = customSession(profile, "default");
        var initial = store.requireSession(tenant, session);
        var enabled = transaction().execute(status -> service.changeWebShellSessionApproval(tenant, "actor", session,
                "enable-plan", "default", 0, true));
        assertThat(enabled.planMode()).isTrue();
        assertThat(enabled.approvalRevision()).isEqualTo(1);
        assertThat(service.getWebShellSession(tenant, "actor", session).planMode()).isTrue();
        assertThat(service.queryWebShellSessionApproval(tenant, "actor", session).planModeSupported()).isTrue();
        assertThat(service.queryWebShellSessionOptions(tenant, "actor", initial.agentId()).planModeSupported()).isTrue();
        assertThat(change("actor", "permission-only", "yolo", 1).planMode()).isTrue();
        assertThat(transaction().execute(status -> service.changeWebShellSessionApproval(tenant, "actor", session,
                "enable-plan", "default", 0, true)).replayed()).isTrue();
        assertCode(() -> transaction().execute(status -> service.changeWebShellSessionApproval(tenant, "actor", session,
                "stale", "default", 0, false)), "approval_selection_conflict");
        var input = List.<Map<String, Object>>of(Map.of("type", "text", "text", "make a plan"));
        var turn = transaction().execute(status -> store.insertTurnCommand(tenant, "SUBMIT_TURN", "plan-turn", "plan-digest",
                session, input, SubmitHarnessTurn.computePayloadDigest(input)));
        var prompt = store.findTurn(tenant, session, turn.turnId()).orElseThrow().promptId();
        assertThat(store.findTurnApprovalSelection(tenant, session, prompt)).isEqualTo(new WebShellApprovalSelection("yolo", 2, true));
        assertCode(() -> transaction().execute(status -> service.changeWebShellSessionApproval(tenant, "actor", session,
                "active", "yolo", 2, false)), "turn_active");
        when(harness.supportsPlanMode()).thenReturn(false);
        assertThat(service.getWebShellSession(tenant, "actor", session).capabilities().workspaceTurns()).isFalse();
        when(harness.supportsPlanMode()).thenReturn(true);
        jdbc.update("UPDATE ma_turn SET status='COMPLETED' WHERE tenant_id=? AND turn_id=?", tenant, turn.turnId());
        assertThat(transaction().execute(status -> service.changeWebShellSessionApproval(tenant, "actor", session,
                "manual-off", "yolo", 2, false)).planMode()).isFalse();
        assertThat(store.findTurnApprovalSelection(tenant, session, prompt).planMode()).isTrue();
        assertThat(store.requireSession(tenant, session).agentDefinitionDigest()).isEqualTo(initial.agentDefinitionDigest());
        assertThat(store.requireSession(tenant, session).approvalMode()).isEqualTo("default");
    }

    // 【補足】セッション作成時にプランモード ON で最初のターンを同時投入すると、そのターンの
    // スナップショットは revision=1 になる（プラン終了時の承認変更のためにリビジョンを 1 つ予約する）。
    // また、リビジョンが JavaScript の安全な整数上限（2^53-1 = 9007199254740991）付近ではプラン有効化の予約が
    // あふれるため conflict になること、Harness 非対応なら unsupported_feature になることも確認する。
    // （Web Shell のフロントエンドは JS なので、数値を 2^53 未満に保つ必要がある）
    @Test
    void initializesPlanBeforeTheFirstTurnAndReservesARevisionForItsApprovalExit() {
        when(harness.supportsPlanMode()).thenReturn(true);
        var created = transaction().execute(status -> service.createWorkspaceSession(tenant, "actor", "initial-plan",
                "qwen-code", null, null, null, List.of(new ApiModels.InputBlock("input_text", "plan this")),
                new WorkspaceSelection("ws", "."), "yolo", true));
        var turn = store.findTurn(tenant, created.sessionId(), created.turnId()).orElseThrow();
        assertThat(store.findTurnApprovalSelection(tenant, created.sessionId(), turn.promptId()))
                .isEqualTo(new WebShellApprovalSelection("yolo", 1, true));
        assertThat(service.getWebShellSession(tenant, "actor", created.sessionId()).planMode()).isTrue();
        jdbc.update("UPDATE ma_session SET selected_approval_mode='default',approval_revision=9007199254740990 WHERE tenant_id=? AND session_id=?", tenant, session);
        assertCode(() -> transaction().execute(status -> service.changeWebShellSessionApproval(tenant, "actor", session,
                "overflow-plan", "default", 9_007_199_254_740_990L, true)), "approval_selection_conflict");
        when(harness.supportsPlanMode()).thenReturn(false);
        assertCode(() -> transaction().execute(status -> service.changeWebShellSessionApproval(tenant, "actor", session,
                "unsupported-plan", "default", 9_007_199_254_740_990L, true)), "unsupported_feature");
    }

    // 【補足】フック（hook_catalog）を持つエージェント定義ではプランモードを公開しない（unsupported_feature）が、
    // 通常の承認モード変更はできることを確認する。【推測】フックの実行とプランモードの相性を保証できないため除外している。
    @Test
    void keepsHookDefinitionsOutsidePublicPlanWhilePreservingApprovalChanges() throws Exception {
        when(harness.supportsPlanMode()).thenReturn(true);
        var definition = define("hosted-workspace-files/1", "default");
        Map<String, Object> content = json.readValue(definition.definitionJson(),
                new com.fasterxml.jackson.core.type.TypeReference<Map<String, Object>>() { });
        content.put("hook_catalog", Map.of("catalog_id", "review", "catalog_revision", 1,
                "definition_digest", "a".repeat(64)));
        var digest = new RequestDigests().digest(content);
        definitions.update(tenant, "hook-definition", digest, definition.agentId(), digest.substring(7), json.writeValueAsString(content), 2);
        session = transaction().execute(status -> service.createWorkspaceSession(tenant, "actor", "hook-session",
                definition.agentId(), null, null, null, List.of(), new WorkspaceSelection("ws", "."))).sessionId();
        assertThat(service.queryWebShellSessionOptions(tenant, "actor", definition.agentId()).planModeSupported()).isFalse();
        assertThat(service.getWebShellSession(tenant, "actor", session).planModeSupported()).isFalse();
        assertCode(() -> transaction().execute(status -> service.changeWebShellSessionApproval(tenant, "actor", session,
                "hook-plan", "default", 0, true)), "unsupported_feature");
        assertThat(change("actor", "hook-permission", "auto-edit", 0).approvalRevision()).isEqualTo(1);
        assertCode(() -> transaction().execute(status -> service.createWorkspaceSession(tenant, "actor", "hook-create-plan",
                definition.agentId(), null, null, null, List.of(), new WorkspaceSelection("ws", "."), "default", true)),
                "unsupported_feature");
    }

    // 【補足】作成時に yolo を明示指定したセッションを default（確認あり）へ戻せること、初期方針は yolo のまま残ること、
    // Harness が承認選択に非対応なら yolo 指定の作成自体を unsupported_approval_mode で拒否することを確認する。
    @Test
    void explicitlyCreatesFullAccessAndCanReturnToAskingWithoutChangingInitialPolicy() {
        var created = transaction().execute(status -> service.createWorkspaceSession(tenant, "actor", "full-access",
                "qwen-code", null, null, null, List.of(), new WorkspaceSelection("ws", "."), "yolo"));
        assertThat(store.requireSession(tenant, created.sessionId()).approvalMode()).isEqualTo("yolo");
        transaction().execute(status -> service.changeWebShellSessionApproval(tenant, "actor", created.sessionId(),
                "ask", "default", 0));
        var summary = service.getWebShellSession(tenant, "actor", created.sessionId());
        assertThat(summary.approvalMode()).isEqualTo("default");
        assertThat(summary.initialApprovalMode()).isEqualTo("yolo");
        assertThat(summary.capabilities().actions()).isTrue();
        when(harness.supportsApprovalSelection()).thenReturn(false);
        assertCode(() -> transaction().execute(status -> service.createWorkspaceSession(tenant, "actor", "old-host",
                "qwen-code", null, null, null, List.of(), new WorkspaceSelection("ws", "."), "yolo")), "unsupported_approval_mode");
    }

    // 【補足】冪等キーの受領記録（receipt）と権限チェックの検証。
    // 1. 古いキー "first" の再送は前回の結果（yolo, rev1, replayed=true）を返すだけで、現在値 auto-edit は変わらない。
    //    Harness が非対応になった後でも再送応答は返せる。
    // 2. 同じキーで別の内容を送ると idempotency_conflict。
    // 3. 他人（operator）は OPERATOR でも OWNER でも、他人のセッションの方針は変えられない（session_operation_forbidden）。
    // 4. 本人でも READER に格下げされると不可、アクセス権自体が消えるとセッションが「見えない」（session_not_found）。
    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void receiptsDoNotChangeTheSelectionAgainAndRequireCurrentOwnerAndOperator(boolean custom) throws Exception {
        if (custom) {
            session = customSession("hosted-workspace-shell/1", "default");
        }
        var first = change("actor", "first", "yolo", 0);
        change("actor", "second", "auto-edit", 1);
        when(harness.supportsApprovalSelection()).thenReturn(false);
        assertThat(change("actor", "first", "yolo", 0))
                .isEqualTo(new WebShellApprovalChangeResult(session, "yolo", first.approvalRevision(), true));
        assertThat(service.getWebShellSession(tenant, "actor", session).approvalMode()).isEqualTo("auto-edit");
        assertCode(() -> change("actor", "first", "default", 0), "idempotency_conflict");
        grant("operator", "OPERATOR");
        assertCode(() -> change("operator", "other", "yolo", 2), "session_operation_forbidden");
        grant("operator", "OWNER");
        assertCode(() -> change("operator", "other", "yolo", 2), "session_operation_forbidden");
        grant("actor", "READER");
        assertCode(() -> change("actor", "first", "yolo", 0), "session_operation_forbidden");
        jdbc.update("DELETE FROM ma_workspace_access WHERE tenant_id=? AND actor_id=?", tenant, "actor");
        assertCode(() -> change("actor", "first", "yolo", 0), "session_not_found");
    }

    // 【補足】作成時に同時投入した最初のターンと、その後のターンの両方で承認方針がスナップショットされ、
    // 後から方針を変えても古いスナップショットは書き換えられないことを確認する。
    // 同じ冪等キー "turn-a" でのターン再送は新しいターンを作らず replayed になる。
    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void snapshotsBothTheFirstAndLaterTurnsAndNeverRewritesOldSnapshots(boolean custom) throws Exception {
        String agent = "qwen-code";
        if (custom) {
            session = customSession("hosted-workspace-shell/1", "default");
            agent = define("hosted-workspace-shell/1", "auto-edit").agentId();
        }
        var input = List.<Map<String, Object>>of(Map.of("type", "text", "text", "hello"));
        String initialAgent = agent;
        var initial = transaction().execute(status -> service.createWorkspaceSession(tenant, "actor", "with-input",
                initialAgent, null, null, null, List.of(new ApiModels.InputBlock("input_text", "hello")),
                new WorkspaceSelection("ws", "."), "auto-edit"));
        String firstPrompt = store.findTurn(tenant, initial.sessionId(), initial.turnId()).orElseThrow().promptId();
        assertThat(store.findTurnApprovalSelection(tenant, initial.sessionId(), firstPrompt))
                .isEqualTo(new WebShellApprovalSelection("auto-edit", 0));
        change("actor", "yolo", "yolo", 0);
        var turn = transaction().execute(status -> store.insertTurnCommand(tenant, "SUBMIT_TURN", "turn-a", "digest-a",
                session, input, SubmitHarnessTurn.computePayloadDigest(input)));
        String prompt = store.findTurn(tenant, session, turn.turnId()).orElseThrow().promptId();
        assertThat(store.findTurnApprovalSelection(tenant, session, prompt)).isEqualTo(new WebShellApprovalSelection("yolo", 1));
        assertCode(() -> change("actor", "busy", "default", 1), "turn_active");
        jdbc.update("UPDATE ma_turn SET status='COMPLETED' WHERE tenant_id=? AND turn_id=?", tenant, turn.turnId());
        change("actor", "auto", "auto-edit", 1);
        assertThat(store.findTurnApprovalSelection(tenant, session, prompt)).isEqualTo(new WebShellApprovalSelection("yolo", 1));
        assertThat(transaction().execute(status -> store.insertTurnCommand(tenant, "SUBMIT_TURN", "turn-a", "digest-a",
                session, input, SubmitHarnessTurn.computePayloadDigest(input))).replayed()).isTrue();
    }

    // 【補足】未知のモード名（"auto" は Harness 非対応のため不可）を拒否すること、組み込みエージェントなのに
    // 定義ダイジェストが不正に固定（pin）されている壊れたセッションでは変更機能自体を無効化することを確認する。
    @Test
    void rejectsUnknownModesAndAMalformedBuiltInDefinitionPin() {
        assertCode(() -> change("actor", "invalid", "auto", 0), "unsupported_approval_mode");
        jdbc.update("UPDATE ma_session SET agent_definition_digest=? WHERE tenant_id=? AND session_id=?", "a".repeat(64), tenant, session);
        assertCode(() -> change("actor", "custom", "yolo", 0), "unsupported_feature");
        assertThat(service.getWebShellSession(tenant, "actor", session).capabilities().approvalModeChange()).isFalse();
    }

    // 【補足】保存済みエージェント定義（ユーザーが作った独自エージェント）から作ったセッションの検証。
    // - 作成時の選択肢は定義の方針（default）に固定され、作成時の yolo 上書きは拒否される
    // - 作成後のセッションでは 3 つのモードすべてに変更できる
    // - 変更しても、エージェントのリビジョン・定義ダイジェスト・固定された定義内容・初期方針は一切変わらない
    //   （「どの定義で作られたか」という出自を壊さないため）
    @ParameterizedTest
    @ValueSource(strings = {"hosted-workspace-files/1", "hosted-workspace-shell/1",
            "hosted-workspace-files/3"})
    void changesStoredDefinitionSessionsWithoutChangingTheirInitialIdentityOrCreationOptions(String profile) throws Exception {
        session = customSession(profile, "default");
        var initial = store.requireSession(tenant, session);
        var content = definitions.pinnedContent(initial);
        assertThat(service.queryWebShellSessionOptions(tenant, "actor", initial.agentId()).availableApprovalModes())
                .containsExactly("default");
        var options = service.queryWebShellSessionApproval(tenant, "actor", session);
        assertThat(options.supported()).isTrue();
        assertThat(options.availableApprovalModes()).containsExactly("default", "auto-edit", "yolo");
        assertCode(() -> transaction().execute(status -> service.createWorkspaceSession(tenant, "actor", "override-create",
                initial.agentId(), null, null, null, List.of(), new WorkspaceSelection("ws", "."), "yolo")), "unsupported_approval_mode");
        int revision = 0;
        for (String mode : List.of("yolo", "auto-edit", "default")) {
            assertThat(change("actor", "mode-" + mode, mode, revision).approvalRevision()).isEqualTo(++revision);
            var summary = service.getWebShellSession(tenant, "actor", session);
            assertThat(summary.approvalMode()).isEqualTo(mode);
            assertThat(summary.initialApprovalMode()).isEqualTo("default");
            assertThat(summary.approvalRevision()).isEqualTo(revision);
            assertThat(summary.capabilities().approvalModeChange()).isTrue();
            assertThat(summary.capabilities().actions()).isTrue();
            assertThat(service.listWebShellSessions(tenant, "actor", null, 100).data())
                    .filteredOn(row -> row.sessionId().equals(session)).singleElement()
                    .satisfies(row -> assertThat(row.approvalMode()).isEqualTo(mode));
        }
        var retained = store.requireSession(tenant, session);
        assertThat(retained.agentRevision()).isEqualTo(initial.agentRevision());
        assertThat(retained.agentDefinitionDigest()).isEqualTo(initial.agentDefinitionDigest());
        assertThat(retained.approvalMode()).isEqualTo(initial.approvalMode());
        assertThat(definitions.pinnedContent(retained)).isEqualTo(content);
        assertThat(service.queryWebShellSessionOptions(tenant, "actor", initial.agentId()).availableApprovalModes())
                .containsExactly("default");
    }

    // 【補足】新しいバージョンのツールプロファイル（files/3, files/4, shell/4）でも、ターンに承認方針がスナップショットされることを確認する。
    @ParameterizedTest
    @ValueSource(strings = {"hosted-workspace-files/3", "hosted-workspace-files/4",
            "hosted-workspace-shell/4"})
    void snapshotsTheApprovalSelectionOnTurnsOfTheNewProfileVersions(String profile) throws Exception {
        session = customSession(profile, "default");
        var input = List.<Map<String, Object>>of(Map.of("type", "text", "text", "hello"));
        var turn = transaction().execute(status -> store.insertTurnCommand(tenant, "SUBMIT_TURN", "new-profile",
                "digest", session, input, SubmitHarnessTurn.computePayloadDigest(input)));
        String prompt = store.findTurn(tenant, session, turn.turnId()).orElseThrow().promptId();
        assertThat(store.findTurnApprovalSelection(tenant, session, prompt))
                .isEqualTo(new WebShellApprovalSelection("default", 0));
    }

    // 【補足】プランモードは、それを宣言しているプロファイル（files/1, shell/1）だけで有効で、files/3 では無効であることを
    // @CsvSource（"プロファイル,期待値" の組）で表形式に検証する。
    @ParameterizedTest
    @CsvSource({"hosted-workspace-files/1,true", "hosted-workspace-shell/1,true",
            "hosted-workspace-files/3,false"})
    void keepsPlanModeOnlyOnTheProfilesThatDeclareIt(String profile, boolean planMode) throws Exception {
        session = customSession(profile, "default");
        var stored = store.requireSession(tenant, session);
        when(harness.supportsPlanMode()).thenReturn(true);
        assertThat(store.supportsPlanMode(stored)).isEqualTo(planMode);
        assertThat(service.queryWebShellSessionOptions(tenant, "actor", stored.agentId()).planModeSupported())
                .isEqualTo(planMode);
    }

    // 【補足】子セッション（サブエージェント）は、親が yolo に変更していても、親の「現在の選択」ではなく
    // エージェント定義の初期方針（default）を引き継ぐことを確認する。権限の昇格が子へ暗黙に伝播しないようにする安全策。
    // 子の selected_approval_mode 列が NULL（＝未選択で定義の既定値を使う）であることも確認している。
    @Test
    void childCreationKeepsTheStoredDefinitionInitialPolicyAfterParentSelection() throws Exception {
        session = customSession("hosted-workspace-files/1", "default");
        var parent = store.requireSession(tenant, session);
        change("actor", "parent-yolo", "yolo", 0);
        var created = transaction().execute(status -> service.createChildSession(tenant, session,
                "child-policy-inheritance", "Review", "Review the project"));
        var child = store.requireSession(tenant, created.sessionId());
        assertThat(child.approvalMode()).isEqualTo("default");
        assertThat(child.agentId()).isEqualTo(parent.agentId());
        assertThat(child.agentRevision()).isEqualTo(parent.agentRevision());
        assertThat(child.agentDefinitionDigest()).isEqualTo(parent.agentDefinitionDigest());
        assertThat(definitions.pinnedContent(child)).isEqualTo(definitions.pinnedContent(parent));
        assertThat(store.findApprovalSelections(tenant, List.of(child.sessionId())).get(child.sessionId()))
                .isEqualTo(new WebShellApprovalSelection("default", 0));
        assertThat(jdbc.queryForObject("SELECT selected_approval_mode FROM ma_session WHERE tenant_id=? AND session_id=?",
                String.class, tenant, child.sessionId())).isNull();
        var turn = store.findTurn(tenant, child.sessionId(), created.turnId()).orElseThrow();
        assertThat(store.findTurnApprovalSelection(tenant, child.sessionId(), turn.promptId()))
                .isEqualTo(new WebShellApprovalSelection("default", 0));
        assertThat(store.findApprovalSelections(tenant, List.of(session)).get(session))
                .isEqualTo(new WebShellApprovalSelection("yolo", 1));
    }

    // 【補足】独自定義セッションの変更には Harness の 2 つの能力（汎用の承認選択と、定義セッション向け承認選択）が
    // 両方必要。4 通りの組み合わせを試し、片方でも欠ければ unsupported_feature で拒否され受領記録も残らないことを確認する。
    @ParameterizedTest
    @CsvSource({"false,false", "true,false", "false,true", "true,true"})
    void requiresBothCapabilitiesForCustomChangesInsideTheStore(boolean generic, boolean custom) throws Exception {
        session = customSession("hosted-workspace-shell/1", "default");
        when(harness.supportsApprovalSelection()).thenReturn(generic);
        when(harness.supportsAgentDefinitionApprovalSelection()).thenReturn(custom);
        assertThat(service.queryWebShellSessionApproval(tenant, "actor", session).supported()).isEqualTo(generic && custom);
        if (generic && custom) {
            assertThat(change("actor", "selected", "yolo", 0).approvalRevision()).isEqualTo(1);
        } else {
            assertCode(() -> change("actor", "selected", "yolo", 0), "unsupported_feature");
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_request_receipt WHERE tenant_id=? AND operation='SET_APPROVAL'",
                    Integer.class, tenant)).isZero();
        }
    }

    // 【補足】初期方針 yolo の files/1 セッションを default に変更した後、Harness が定義セッション向け能力を失っても、
    // 保存済みの選択（default, rev1）はそのまま読め、変更・ターン実行・cwd 変更などは無効化されることを確認する。
    // 再送（replayed）だけは受領記録から応答できる。
    @Test
    void initialYoloFilesCanAskAndRetainTheirSelectionWhenCustomCapabilityDisappears() throws Exception {
        session = customSession("hosted-workspace-files/1", "yolo");
        assertThat(service.getWebShellSession(tenant, "actor", session).capabilities().actions()).isTrue();
        change("actor", "asking", "default", 0);
        var summary = service.getWebShellSession(tenant, "actor", session);
        assertThat(summary.approvalMode()).isEqualTo("default");
        assertThat(summary.initialApprovalMode()).isEqualTo("yolo");
        assertThat(summary.capabilities().actions()).isTrue();
        assertThat(summary.capabilities().workspaceTurns()).isTrue();
        when(harness.supportsAgentDefinitionApprovalSelection()).thenReturn(false);
        var unsupported = service.getWebShellSession(tenant, "actor", session);
        assertThat(unsupported.approvalMode()).isEqualTo("default");
        assertThat(unsupported.approvalRevision()).isEqualTo(1);
        assertThat(unsupported.capabilities().approvalModeChange()).isFalse();
        assertThat(unsupported.capabilities().workspaceTurns()).isFalse();
        assertThat(unsupported.capabilities().cwdChange()).isFalse();
        assertThat(unsupported.capabilities().actions()).isTrue();
        assertThat(change("actor", "asking", "default", 0).replayed()).isTrue();
    }

    // 【補足】承認変更に対応しないプロファイル（files/2, read/1）では変更できず、ターンにもスナップショットが作られない（null）。
    @ParameterizedTest
    @ValueSource(strings = {"hosted-workspace-files/2", "hosted-workspace-read/1"})
    void storedDefinitionsWithOtherProfilesRemainFixed(String profile) throws Exception {
        session = customSession(profile, "default");
        assertThat(service.queryWebShellSessionApproval(tenant, "actor", session).supported()).isFalse();
        assertCode(() -> change("actor", "selected", "yolo", 0), "unsupported_feature");
        var input = List.<Map<String, Object>>of(Map.of("type", "text", "text", "hello"));
        var admitted = transaction().execute(status -> store.insertTurnCommand(tenant, "SUBMIT_TURN", "turn-other", "digest-other",
                session, input, SubmitHarnessTurn.computePayloadDigest(input)));
        var turn = store.findTurn(tenant, session, admitted.turnId()).orElseThrow();
        assertThat(store.findTurnApprovalSelection(tenant, session, turn.promptId())).isNull();
    }

    // 【補足】旧形式（スナップショット列が NULL）の完了済みターンについて、方針変更後に作成・投入リクエストを再送しても、
    // replayed 応答を返すだけで、ディスパッチャーがそのターンを再び実行対象として取得（claimTurn）しないことを確認する。
    // 再送で完了済みの処理が二重実行されるのを防ぐ。
    @Test
    void completedCustomCreationAndSubmitReplayDoNotAcquireExecutionAfterASelection() throws Exception {
        when(harness.isAvailable()).thenReturn(true);
        var definition = define("hosted-workspace-shell/1", "default");
        var input = List.of(new ApiModels.InputBlock("input_text", "hello"));
        var created = transaction().execute(status -> service.createWorkspaceSession(tenant, "actor", "legacy-create",
                definition.agentId(), null, null, null, input, new WorkspaceSelection("ws", ".")));
        session = created.sessionId();
        jdbc.update("UPDATE ma_turn SET status='COMPLETED',approval_mode=NULL,approval_revision=NULL,is_plan_enabled=NULL WHERE tenant_id=? AND session_id=?",
                tenant, session);
        var submitted = transaction().execute(status -> service.submitTurn(tenant, "actor", "legacy-submit", session, input));
        jdbc.update("UPDATE ma_turn SET status='COMPLETED',approval_mode=NULL,approval_revision=NULL,is_plan_enabled=NULL WHERE tenant_id=? AND session_id=?",
                tenant, session);
        change("actor", "new-policy", "yolo", 0);
        assertThat(transaction().execute(status -> service.createWorkspaceSession(tenant, "actor", "legacy-create",
                definition.agentId(), null, null, null, input, new WorkspaceSelection("ws", "."))).replayed()).isTrue();
        assertThat(transaction().execute(status -> service.submitTurn(tenant, "actor", "legacy-submit", session, input)).replayed()).isTrue();
        for (String turnId : List.of(created.turnId(), submitted.turnId())) {
            var claimed = transaction().execute(status -> store.claimTurn(tenant, session, turnId, "dispatcher", java.time.Duration.ofSeconds(30)));
            assertThat(claimed).isEmpty();
        }
    }

    // 【補足】スナップショットの無い旧形式ターンは、方針が一度も変更されていなければ null（セッションの既定方針を使う）でよいが、
    // 変更後は「どの方針で動くべきか」が分からないので approval_snapshot_missing エラーにすることを確認する。
    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void fallsBackForLegacyTurnsOnlyBeforeAnyPolicyOverride(boolean custom) throws Exception {
        if (custom) {
            session = customSession("hosted-workspace-shell/1", "default");
        }
        var input = List.<Map<String, Object>>of(Map.of("type", "text", "text", "hello"));
        var admitted = transaction().execute(status -> store.insertTurnCommand(tenant, "SUBMIT_TURN", "legacy", "legacy-digest",
                session, input, SubmitHarnessTurn.computePayloadDigest(input)));
        var turn = store.findTurn(tenant, session, admitted.turnId()).orElseThrow();
        jdbc.update("UPDATE ma_turn SET approval_mode=NULL, approval_revision=NULL, is_plan_enabled=NULL, status='COMPLETED'"
                + " WHERE tenant_id=? AND turn_id=?", tenant, admitted.turnId());
        assertThat(store.findTurnApprovalSelection(tenant, session, turn.promptId()))
                .isNull();
        assertThat(store.requireSession(tenant, session).approvalMode()).isEqualTo("default");
        change("actor", "selected", "yolo", 0);
        assertCode(() -> store.findTurnApprovalSelection(tenant, session, turn.promptId()), "approval_snapshot_missing");
    }

    // 【補足】ターン受付と方針変更が同時に来たとき、セッション単位のロックで直列化されることを 2 スレッドで検証する。
    // 手順:
    // 1. スレッド 1 がトランザクション内で「方針変更」または「ターン受付」を実行し、held を通知してコミット前で待機する。
    // 2. スレッド 2 がもう一方の操作を開始する（スレッド 1 のロック解放まで待たされるはず）。
    // 3. release でスレッド 1 をコミットさせ、両方の結果を確認する。
    // 期待値: 変更が先ならターンは新方針（yolo, rev1）でスナップショットされる。ターンが先なら、
    // live 対応時は変更成功・非対応時は turn_active で拒否され、ターンは旧方針（default, rev0）のまま。
    // CountDownLatch は Java 標準の同期部品で、カウントが 0 になるまで await() 側を待たせる。
    @ParameterizedTest
    @CsvSource({"true,false,false", "false,false,false", "true,true,false", "false,true,false",
            "true,false,true", "false,false,true", "true,true,true", "false,true,true"})
    void serializesTurnAdmissionAndPolicyChangeUnderTheSessionLock(boolean changeFirst, boolean custom, boolean live) throws Exception {
        when(harness.supportsLiveApprovalSelection()).thenReturn(live);
        if (custom) {
            session = customSession("hosted-workspace-shell/1", "default");
        }
        var input = List.<Map<String, Object>>of(Map.of("type", "text", "text", "hello"));
        CountDownLatch held = new CountDownLatch(1);
        CountDownLatch release = new CountDownLatch(1);
        try (var executor = Executors.newFixedThreadPool(2)) {
            var first = executor.submit(() -> transaction().execute(status -> {
                String result;
                if (changeFirst) {
                    service.changeWebShellSessionApproval(tenant, "actor", session, "race", "yolo", 0);
                    result = "changed";
                } else {
                    result = store.insertTurnCommand(tenant, "SUBMIT_TURN", "race-turn", "race-digest",
                            session, input, SubmitHarnessTurn.computePayloadDigest(input)).turnId();
                }
                held.countDown();
                try {
                    if (!release.await(10, TimeUnit.SECONDS)) {
                        throw new IllegalStateException("The test did not release the Session transaction");
                    }
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                    throw new IllegalStateException(interrupted);
                }
                return result;
            }));
            try {
                assertThat(held.await(10, TimeUnit.SECONDS)).isTrue();
                var second = executor.submit(() -> {
                    if (changeFirst) {
                        return transaction().execute(status -> store.insertTurnCommand(tenant, "SUBMIT_TURN", "race-turn", "race-digest",
                                session, input, SubmitHarnessTurn.computePayloadDigest(input)).turnId());
                    }
                    try {
                        change("actor", "race", "yolo", 0);
                        return "changed";
                    } catch (ManagedAgentException conflict) {
                        return conflict.getCode();
                    }
                });
                release.countDown();
                String initial = first.get(10, TimeUnit.SECONDS);
                String after = second.get(10, TimeUnit.SECONDS);
                if (!changeFirst) {
                    assertThat(after).isEqualTo(live ? "changed" : "turn_active");
                }
                var turn = store.findTurn(tenant, session, changeFirst ? after : initial).orElseThrow();
                assertThat(store.findTurnApprovalSelection(tenant, session, turn.promptId()))
                        .isEqualTo(new WebShellApprovalSelection(changeFirst ? "yolo" : "default", changeFirst ? 1 : 0));
            } finally {
                release.countDown();
            }
        }
    }

    // 【補足】2 つのトランザクションが同時に「revision=0 を読んだ状態」から変更を試みても、コミットされるのは 1 回だけであることを検証する。
    // - 同じ冪等キー（sameKey=true）なら、2 つ目は再送扱い（replayed）で同じ結果 "1" を返す
    // - 違うキーなら、2 つ目は approval_selection_conflict
    // どちらの場合も最終的なリビジョン・受領記録・公開イベント（session.approval.changed）はちょうど 1 件。
    @ParameterizedTest
    @CsvSource({"false,false", "true,false", "false,true", "true,true"})
    void concurrentChangesCommitOnlyOnceFromAnEarlierSnapshot(boolean custom, boolean sameKey) throws Exception {
        if (custom) {
            session = customSession("hosted-workspace-shell/1", "default");
        }
        CountDownLatch snapshots = new CountDownLatch(2);
        AtomicInteger replays = new AtomicInteger();
        try (var executor = Executors.newFixedThreadPool(2)) {
            Callable<String> call = () -> {
                try {
                    return transaction().execute(status -> {
                        assertThat(jdbc.queryForObject("SELECT approval_revision FROM ma_session WHERE tenant_id=? AND session_id=?",
                                Long.class, tenant, session)).isZero();
                        snapshots.countDown();
                        try {
                            assertThat(snapshots.await(10, TimeUnit.SECONDS)).isTrue();
                        } catch (InterruptedException interrupted) {
                            Thread.currentThread().interrupt();
                            throw new IllegalStateException(interrupted);
                        }
                        var result = change("actor", sameKey ? "same-key" : UUID.randomUUID().toString(), "yolo", 0);
                        if (result.replayed()) {
                            replays.incrementAndGet();
                        }
                        return Long.toString(result.approvalRevision());
                    });
                } catch (ManagedAgentException conflict) {
                    return conflict.getCode();
                }
            };
            var first = executor.submit(call);
            var second = executor.submit(call);
            assertThat(List.of(first.get(20, TimeUnit.SECONDS), second.get(20, TimeUnit.SECONDS)))
                    .containsExactlyInAnyOrder("1", sameKey ? "1" : "approval_selection_conflict");
        }
        assertThat(replays.get()).isEqualTo(sameKey ? 1 : 0);
        assertThat(jdbc.queryForObject("SELECT approval_revision FROM ma_session WHERE tenant_id=? AND session_id=?",
                Long.class, tenant, session)).isEqualTo(1);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_request_receipt WHERE tenant_id=? AND session_id=? AND operation='SET_APPROVAL'",
                Integer.class, tenant, session)).isEqualTo(1);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_public_event WHERE tenant_id=? AND session_id=? AND event_type='session.approval.changed'",
                Integer.class, tenant, session)).isEqualTo(1);
    }

    // 【補足】MySQL（InnoDB）の「ギャップロック（gap lock）」によるデッドロックの回帰テスト。
    // InnoDB では、存在しない行を範囲検索すると、その隙間（gap）にロックがかかる。別々のセッションへの変更でも、
    // 受領キー（receipt_key = ハッシュ値）が同じ隙間に入ると、互いの INSERT がギャップロックでブロックし合いデッドロックし得る。
    // 手順:
    // 1. 既存の receipt_key を並べ、最も広い隙間（lower, upper）を探す。
    // 2. 2 つのセッションそれぞれについて、ハッシュがその隙間に入る冪等キーを総当たりで見つける。
    // 3. JdbcTemplate を Mockito の spy で包み、「受領記録の検索が空だった直後」と「INSERT 直前」で
    //    2 スレッドを待ち合わせる（同じタイミングで隙間にアクセスさせ、最悪のケースを再現する）。
    // 4. 両方とも revision=1 で成功し、受領記録が COMPLETED で 2 件・PENDING 0 件、イベント 2 件であることを確認する。
    // H2 では実際のギャップロックは起きないので、本当の意味は MySQL 版（ManagedApprovalChangeMySqlIT）で発揮される。
    @Test
    void concurrentChangesToDifferentSessionsDoNotGapLockMissingReceipts() throws Exception {
        String other = transaction().execute(status -> service.createWorkspaceSession(tenant, "actor", "other-session",
                "qwen-code", null, null, null, List.of(), new WorkspaceSelection("ws", "."))).sessionId();
        var targets = List.of(session, other);
        var bounds = new ArrayList<String>();
        bounds.add("0".repeat(64));
        bounds.addAll(jdbc.queryForList("SELECT receipt_key FROM ma_request_receipt ORDER BY receipt_key", String.class));
        bounds.add("f".repeat(64));
        BigInteger width = BigInteger.ZERO;
        int gap = 1;
        for (int i = 1; i < bounds.size(); i++) {
            var candidate = new BigInteger(bounds.get(i), 16).subtract(new BigInteger(bounds.get(i - 1), 16));
            if (candidate.compareTo(width) > 0) {
                width = candidate;
                gap = i;
            }
        }
        String lower = bounds.get(gap - 1);
        String upper = bounds.get(gap);
        var keys = new ArrayList<String>();
        for (String target : targets) {
            String scope = com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys.key("SET_APPROVAL", target, "actor");
            keys.add(IntStream.range(0, bounds.size() * 100).mapToObj(i -> "parallel-receipt-" + i).filter(key -> {
                String hash = com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys.receiptKey(
                        com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaContract.ReceiptNamespace.SESSION_COMMAND,
                        tenant, com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaContract.ReceiptScope.ACTOR, scope, key);
                return hash.compareTo(lower) > 0 && hash.compareTo(upper) < 0;
            }).findFirst().orElseThrow());
        }
        CountDownLatch ready = new CountDownLatch(2);
        var arrived = ConcurrentHashMap.<Long>newKeySet();
        Runnable synchronize = () -> {
            if (arrived.add(Thread.currentThread().threadId())) {
                ready.countDown();
                try {
                    assertThat(ready.await(10, TimeUnit.SECONDS)).isTrue();
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                    throw new IllegalStateException(interrupted);
                }
            }
        };
        var observed = spy(jdbc);
        doAnswer(call -> {
            List<?> rows = (List<?>) call.callRealMethod();
            if (call.getArgument(0, String.class).contains("FROM ma_request_receipt WHERE receipt_key") && rows.isEmpty()) {
                synchronize.run();
            }
            return rows;
        }).when(observed).query(anyString(), org.mockito.ArgumentMatchers.<RowMapper<Object>>any(), any(Object[].class));
        doAnswer(call -> {
            if (call.getArgument(0, String.class).startsWith("INSERT INTO ma_request_receipt")) {
                synchronize.run();
            }
            return call.callRealMethod();
        }).when(observed).update(anyString(), any(Object[].class));
        VerificationFixtures.setAgentStoreField(store, "jdbc", observed);
        try (var executor = Executors.newFixedThreadPool(2)) {
            var futures = IntStream.range(0, 2).mapToObj(i -> executor.submit(() -> transaction().execute(status ->
                    service.changeWebShellSessionApproval(tenant, "actor", targets.get(i), keys.get(i), "yolo", 0)))).toList();
            for (var future : futures) {
                assertThat(future.get(20, TimeUnit.SECONDS).approvalRevision()).isEqualTo(1);
            }
        }
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_request_receipt WHERE tenant_id=? AND operation='SET_APPROVAL' AND state='COMPLETED'",
                Integer.class, tenant)).isEqualTo(2);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_request_receipt WHERE tenant_id=? AND operation='SET_APPROVAL' AND state='PENDING'",
                Integer.class, tenant)).isZero();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_public_event WHERE tenant_id=? AND event_type='session.approval.changed'",
                Integer.class, tenant)).isEqualTo(2);
    }

    // 【補足】拒否されるべき各ケース（shape）について、期待するエラーコードで拒否され、
    // 受領記録が 1 件も残らず、方針も default/rev0 のままであることを表形式で網羅的に確認する。
    // reader=閲覧者のみ / stranger=アクセス権なし / protocol=Harness 非対応 / revision=古いリビジョン /
    // approval=承認待ちあり / recovery=セッション先頭がリカバリー停止 / turn-recovery=ターンがリカバリー停止 /
    // cwd=作業ディレクトリ変更の処理中 / closed=セッション終了済み。
    // 拒否時に受領記録が残ると、後で正しい内容を再送しても「同じキーで別内容」と誤判定されるため重要。
    @ParameterizedTest
    @CsvSource({"reader,false", "stranger,false", "protocol,false", "revision,false", "approval,false", "recovery,false",
            "turn-recovery,false", "cwd,false", "closed,false", "reader,true", "stranger,true", "protocol,true",
            "revision,true", "approval,true", "recovery,true", "turn-recovery,true", "cwd,true", "closed,true"})
    void refusesUnpublishedUnauthorizedOrBusyChangesWithoutAReceipt(String shape, boolean custom) throws Exception {
        if (custom) {
            session = customSession("hosted-workspace-shell/1", "default");
        }
        grant("reader", "READER");
        String actor = shape.equals("reader") ? "reader" : shape.equals("stranger") ? "stranger" : "actor";
        if (shape.equals("protocol")) {
            when(harness.supportsApprovalSelection()).thenReturn(false);
        }
        if (shape.equals("approval")) {
            jdbc.update("INSERT INTO ma_session_record (tenant_id,session_id,"
                    + "domain,record_id,revision,gmt_create,record_kind,state,action_id,action_version,options_json)"
                    + " VALUES (?,?,'action','action',1,1,'ACTION','requested','action',1,?)", tenant, session,
                    "{\"expiresAt\":" + (System.currentTimeMillis() + 100_000) + "}");
        }
        if (shape.equals("recovery")) {
            transaction().execute(status -> com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc).acquireWriter(tenant, session,
                    "model-selection-writer-token-0123456789", new AcquireWriterRequest("ws", "writer", 60_000L)));
            jdbc.update("UPDATE ma_session_head SET recovery_status='BLOCKED' WHERE tenant_id=?", tenant);
        }
        if (shape.equals("turn-recovery")) {
            var input = List.<Map<String, Object>>of(Map.of("type", "text", "text", "hello"));
            transaction().execute(status -> store.insertTurnCommand(tenant, "SUBMIT_TURN", "parked", "digest",
                    session, input, SubmitHarnessTurn.computePayloadDigest(input)));
            jdbc.update("UPDATE ma_turn SET status='RECOVERY_BLOCKED' WHERE tenant_id=?", tenant);
        }
        if (shape.equals("cwd")) {
            transaction().execute(status -> LegacyCwdOperations.seed(jdbc, store, tenant, session, "actor", "actor-digest",
                    "cwd", "digest-cwd", "sub", 1));
        }
        if (shape.equals("closed")) {
            jdbc.update("UPDATE ma_session SET status='CLOSED' WHERE tenant_id=?", tenant);
        }
        String expected = switch (shape) {
            case "reader" -> "session_operation_forbidden";
            case "stranger" -> "session_not_found";
            case "protocol" -> "unsupported_feature";
            case "revision" -> "approval_selection_conflict";
            case "approval" -> "turn_active";
            case "closed" -> "session_state_conflict";
            default -> "session_context_busy";
        };
        assertCode(() -> change(actor, "refused", "yolo",
                shape.equals("revision") ? 1 : 0), expected);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_request_receipt WHERE tenant_id=? AND operation='SET_APPROVAL'",
                Integer.class, tenant)).isZero();
        assertThat(store.findApprovalSelections(tenant, List.of(session)).get(session))
                .isEqualTo(new WebShellApprovalSelection("default", 0));
    }

    // 【補足】テスト用の ManagedAgentStore を組み立てる。テストで使う全ツールプロファイルを許可し、
    // ワークスペースのファイル操作・シェルを有効化、既定の承認モードを default にし、ストレージ "storage" を /tmp にマウントする。
    private ManagedAgentStore store() {
        var properties = new ManagedAgentProperties();
        properties.setDefinitionToolProfiles(List.of("hosted-workspace-files/1", "hosted-workspace-shell/1",
                "hosted-workspace-shell/3", "hosted-workspace-shell/4", "hosted-workspace-files/2",
                "hosted-workspace-files/3", "hosted-workspace-files/4", "hosted-workspace-read/1"));
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.getHarness().setWorkspaceShellEnabled(true);
        properties.getHarness().setApprovalMode("default");
        properties.getRuntimeBroker().setWorkspaceMounts(List.of(
                new ManagedAgentProperties.RuntimeBroker.WorkspaceMount(tenant, "storage", "/tmp")));
        var result = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, json, Clock.systemUTC(), ignored -> {}, registry, properties, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules(), definitions, null);
        return result;
    }

    // 【補足】権限ルールの保存・スナップショット・再送の検証。
    // 1. モード auto とルールを 1 回の変更で保存すると、リビジョンは 1 つだけ進む。
    // 2. モードだけの変更（yolo）ではルールが保持される。
    // 3. ターン受付時にモードとルールの両方がスナップショットされる。
    // 4. 空のルールで更新すると「ルールなし」（null）として保存される。
    // 5. 最初の冪等キー "rules" の再送は、現在値ではなく当時の結果（auto, rev1, rules）をそのまま返す。
    // なお "auto" は実行中セッションの選択肢には出るが、新規作成時の選択肢（queryWebShellSessionOptions）には出ない。
    @Test
    void persistsRulesWithOneRevisionSnapshotsTurnsAndReplaysTheOriginalPolicy() {
        when(harness.supportsPermissionRules()).thenReturn(true);
        when(harness.supportsAutoApproval()).thenReturn(true);
        var rules = Map.of("allow", List.of("Read", "Bash(npm test*)"), "ask", List.of("WebFetch(domain:example.com)"),
                "deny", List.of("mcp__private__*"));
        var options = service.queryWebShellSessionApproval(tenant, "actor", session);
        assertThat(options.permissionRulesSupported()).isTrue();
        assertThat(options.availableApprovalModes()).contains("auto");
        assertThat(service.queryWebShellSessionOptions(tenant, "actor", "qwen-code").availableApprovalModes()).doesNotContain("auto");
        var first = transaction().execute(status -> service.changeWebShellSessionApproval(tenant, "actor", session,
                "rules", "auto", 0, null, rules));
        assertThat(first.permissionRules()).isEqualTo(rules);
        assertThat(first.approvalRevision()).isEqualTo(1);
        assertThat(change("actor", "mode-preserves-rules", "yolo", 1).permissionRules()).isEqualTo(rules);
        var input = List.<Map<String, Object>>of(Map.of("type", "text", "text", "hello"));
        var admission = transaction().execute(status -> store.insertTurnCommand(tenant, "SUBMIT_TURN", "rule-turn", "digest",
                session, input, SubmitHarnessTurn.computePayloadDigest(input)));
        var turn = store.findTurn(tenant, session, admission.turnId()).orElseThrow();
        assertThat(store.findTurnApprovalSelection(tenant, session, turn.promptId()))
                .isEqualTo(new WebShellApprovalSelection("yolo", 2, false, rules));
        jdbc.update("UPDATE ma_turn SET status='COMPLETED' WHERE tenant_id=? AND session_id=?", tenant, session);
        var empty = Map.of("allow", List.<String>of(), "ask", List.<String>of(), "deny", List.<String>of());
        var cleared = transaction().execute(status -> service.changeWebShellSessionApproval(tenant, "actor", session,
                "clear-rules", "default", 2, null, empty));
        assertThat(cleared.permissionRules()).isNull();
        assertThat(service.queryWebShellSessionApproval(tenant, "actor", session).permissionRules()).isNull();
        assertThat(jdbc.queryForObject("SELECT permission_rules_json FROM ma_session WHERE tenant_id=? AND session_id=?",
                String.class, tenant, session)).isNull();
        var replay = transaction().execute(status -> service.changeWebShellSessionApproval(tenant, "actor", session,
                "rules", "auto", 0, null, rules));
        assertThat(replay.replayed()).isTrue();
        assertThat(replay.approvalRevision()).isEqualTo(1);
        assertThat(replay.permissionRules()).isEqualTo(rules);
        assertThat(store.findTurnApprovalSelection(tenant, session, turn.promptId()).permissionRules()).isEqualTo(rules);
        assertCode(() -> transaction().execute(status -> service.changeWebShellSessionApproval(tenant, "actor", session,
                "rules", "auto", 0, null, empty)), "idempotency_conflict");
    }

    // 【補足】ルール変更には Harness のルール対応とアイドル状態（実行中ターンなし）が必要なこと、
    // ワーカー向け approvalSelection() でもルールが読めること、実行中でもモードだけなら変更できルールは維持されること、
    // Harness がルール非対応になっても保存済みルールは読める（ただしターン実行は無効化）ことを確認する。
    @Test
    void rulesRequireCapabilityAndIdleStateAndRemainReadableAfterCapabilityLoss() {
        var rules = Map.of("allow", List.of("Read"), "ask", List.<String>of(), "deny", List.of("Bash(rm *)"));
        assertCode(() -> transaction().execute(status -> service.changeWebShellSessionApproval(tenant, "actor", session,
                "unsupported-rules", "default", 0, null, rules)), "unsupported_feature");
        when(harness.supportsPermissionRules()).thenReturn(true);
        when(harness.supportsLiveApprovalSelection()).thenReturn(true);
        transaction().execute(status -> service.changeWebShellSessionApproval(tenant, "actor", session,
                "stored-rules", "default", 0, null, rules));
        var privateStore = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc);
        String token = "rules-writer-token-01234567890123456789";
        var grant = transaction().execute(status -> privateStore.acquireWriter(tenant, session, token,
                new AcquireWriterRequest("ws", "writer", 60_000L)));
        var selected = transaction().execute(status -> privateStore.approvalSelection(tenant, session, token,
                new AuthorizeLifecycleRequest("ws", "writer", grant.writerGeneration())));
        assertThat(selected).containsEntry("permissionRules", rules).containsEntry("revision", 1L);
        var input = List.<Map<String, Object>>of(Map.of("type", "text", "text", "hello"));
        transaction().execute(status -> store.insertTurnCommand(tenant, "SUBMIT_TURN", "rule-turn", "digest",
                session, input, SubmitHarnessTurn.computePayloadDigest(input)));
        assertCode(() -> transaction().execute(status -> service.changeWebShellSessionApproval(tenant, "actor", session,
                "active-rules", "default", 1, null, rules)), "turn_active");
        assertThat(change("actor", "live-mode", "yolo", 1).permissionRules()).isEqualTo(rules);
        when(harness.supportsPermissionRules()).thenReturn(false);
        assertThat(service.queryWebShellSessionApproval(tenant, "actor", session).permissionRules()).isEqualTo(rules);
        assertThat(service.queryWebShellSessionApproval(tenant, "actor", session).permissionRulesSupported()).isFalse();
        assertThat(service.getWebShellSession(tenant, "actor", session).capabilities().workspaceTurns()).isFalse();
    }

    // 【補足】ルールの書式検証: パス指定付き Read、Skill の条件、空の括弧、先頭空白、末尾改行などの未対応・不正な述語は
    // invalid_permission_rules で拒否する。また auto（分類器承認）は Harness が対応を表明しているときだけ選べ、
    // 選択後に非対応になった場合はターン実行を無効化する（方針自体は auto のまま読める）。
    @Test
    void rejectsUnsupportedRulePredicatesAndUnnegotiatedClassifierApproval() {
        when(harness.supportsPermissionRules()).thenReturn(true);
        for (String invalid : List.of("Read(/tmp/**)", "Skill(name:build)", "Read()", " Bash(*)", "Bash(*)\n")) {
            assertCode(() -> transaction().execute(status -> service.changeWebShellSessionApproval(tenant, "actor", session,
                    "invalid-" + invalid, "default", 0, null,
                    Map.of("allow", List.of(invalid), "ask", List.of(), "deny", List.of()))), "invalid_permission_rules");
        }
        assertCode(() -> change("actor", "auto-unsupported", "auto", 0), "unsupported_approval_mode");
        when(harness.supportsAutoApproval()).thenReturn(true);
        assertThat(change("actor", "auto", "auto", 0).approvalMode()).isEqualTo("auto");
        when(harness.supportsAutoApproval()).thenReturn(false);
        assertThat(service.getWebShellSession(tenant, "actor", session).capabilities().workspaceTurns()).isFalse();
        assertThat(service.queryWebShellSessionApproval(tenant, "actor", session).approvalMode()).isEqualTo("auto");
    }

    // 【補足】テスト用ヘルパー: 指定のツールプロファイルと承認モードを持つエージェント定義を DB に作成する。
    // digest.substring(7) は RequestDigests が返す "sha256:" プレフィックスを除いた 16 進ハッシュ部分。
    private JdbcManagedAgentDefinitionStore.DefinitionRevision define(String profile, String mode) throws Exception {
        String agent = "agent_" + UUID.randomUUID().toString().replace("-", "");
        var content = Map.of("model", Map.of(), "instructions", "Review the project",
                "tools", List.of(Map.of("type", "hosted_profile", "profile", profile)),
                "permission_policy", Map.of("approval_mode", mode));
        String body = json.writeValueAsString(content);
        String digest = new RequestDigests().digest(content);
        return definitions.create(tenant, "definition-" + agent, digest, agent, digest.substring(7), body, 1).revision();
    }

    // 【補足】テスト用ヘルパー: define() で作った独自エージェント定義からワークスペースセッションを作成し、その ID を返す。
    private String customSession(String profile, String mode) throws Exception {
        var definition = define(profile, mode);
        return transaction().execute(status -> service.createWorkspaceSession(tenant, "actor", "create-" + definition.agentId(),
                definition.agentId(), null, null, null, List.of(), new WorkspaceSelection("ws", "."))).sessionId();
    }

    private ManagedAgentService service(ManagedAgentStore source) {
        return new ManagedAgentService(source, new RequestDigests(), mock(HarnessCoordinator.class), harness, registry, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
    }

    // 【補足】テスト用ヘルパー: 1 トランザクション内で承認モードを変更する。key は冪等キー、revision は期待する現在のリビジョン。
    private WebShellApprovalChangeResult change(String actor, String key, String mode, long revision) {
        return transaction().execute(status -> service.changeWebShellSessionApproval(tenant, actor, session, key, mode, revision));
    }

    // 【補足】テスト用ヘルパー: ワークスペースへのアクセス権（OWNER / OPERATOR / READER）を付け直す。actor_id はバイト列で保存される。
    private void grant(String actor, String role) {
        jdbc.update("DELETE FROM ma_workspace_access WHERE tenant_id=? AND workspace_id=? AND actor_id=?", tenant, "ws", actor);
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id,workspace_id,actor_id,role) VALUES (?,?,?,?)",
                tenant, "ws", actor.getBytes(java.nio.charset.StandardCharsets.UTF_8), role);
    }

    // 【補足】TransactionTemplate はプログラムでトランザクション境界を作る Spring の部品（@Transactional のコード版）。
    // execute(status -> ...) のラムダ内がひとつのトランザクションになる。
    private TransactionTemplate transaction() { return new TransactionTemplate(manager); }

    // 【補足】処理が ManagedAgentException を投げ、そのエラーコード（API のエラー識別子）が期待値と一致することを確認する。
    private void assertCode(Runnable action, String code) {
        assertThatThrownBy(action::run).isInstanceOfSatisfying(ManagedAgentException.class,
                error -> assertThat(error.getCode()).isEqualTo(code));
    }
}
