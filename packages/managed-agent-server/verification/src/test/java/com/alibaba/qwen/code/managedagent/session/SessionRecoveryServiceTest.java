package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector.RecoveryStatus;
import com.alibaba.qwen.code.managedagent.contracts.harness.HostedHarnessRecoveryDeclinedException;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.contracts.session.TurnExecutionStore;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnSummary;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionStore;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.jdbc.core.JdbcTemplate;

import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

// 【補足】このファイルの役割: control-plane の session/SessionRecoveryService（セッションの「復旧ビュー」判定）の単体テスト。
// 復旧ビューは「このセッションで次のターンを始めてよいか（nextTurnAllowed）」と状態 state
// （ready / recovering / awaiting_evidence / cleanup_pending / operator_required）・理由コード reasonCode・
// 利用可能な操作 actions（recheck=再確認、cancel=取り消し、continueInNewSession=新セッションで続行）を返す。
// 呼び出し口: query()（API の照会）、projection()（セッション情報への埋め込み）、recheck()（運用者の再確認操作）。
// テストの構成:
//   - DB: H2 インメモリ DB に、判定が読む最小限のテーブル（ma_session_head=ジャーナルの先頭状態、ma_turn、
//     ma_session_record、ma_resource(_ref)=後片付け義務、ma_public_event=公開イベント）だけを手書きで作る。
//   - モック: ManagedAgentService（読み取り権限）、AgentStateStore（ターン記録）、HarnessCoordinator（復旧ドライバー）、
//     HarnessConnector（Harness＝エージェント実行ランタイムへの問い合わせ inspectRecovery 等）。
//   - RecoveryStatus(state, reasonCode, promptId, inputSettled, continuationReady, nextTurnAllowed) は Harness が返す復旧状態。
// 用語:
//   - 封印（seal / SEALED）: セッションの書き込み主体（writer）が作業を閉じた状態。sealCleanly() で「きれいな封印」を作る。
//   - 印（stamp, wake_seal_revision）: 封印時に「そのリビジョンで未処理入力/バックグラウンド作業を確認済み」と証明した値。
//   - ネイティブ終端（native terminal）: Harness 自身が出したターン終了イベント（source_key 付き・is_terminal=1）。
//   - cold / warm レプリカ: Harness のキャッシュ（接続 attachment）を持たない / 持つサーバー。どちらでも同じ答えを
//     返すこと（永続状態を優先すること）が多くのテストの主題。
//   - verifyNoInteractions(harness, coordinator): Harness に問い合わせず永続状態だけで判定できたことの確認。
// 設計資料: docs/design/2026-11-18-managed-suspension-recovery-view.md
class SessionRecoveryServiceTest {
    private final ManagedAgentService sessions = mock(ManagedAgentService.class);
    private final AgentStateStore store = mock(AgentStateStore.class);
    private final HarnessCoordinator coordinator = mock(HarnessCoordinator.class);
    private final HarnessConnector harness = mock(HarnessConnector.class);
    private final SessionRecord session = new SessionRecord("tenant", "session",
            "qwen-code", "title", "ACTIVE", "boot", "epoch", 1, 1, 1, 1, null, 1);
    private final SessionRecord externalSession = new SessionRecord("tenant", "session", "qwen-code", null,
            "title", "ACTIVE", "boot", "epoch", 1, 1, 0, 1, 1, null, 1,
            new ContextBinding("tenant", "workspace", 1, "external", ".", "context", 1),
            "yolo", WorkspaceToolProfiles.EXTERNAL_FILES);
    private JdbcTemplate jdbc;
    private SessionRecoveryService service;

    // 【補足】テストごとに一意な H2 DB を作り、ma_session_head に「ACTIVE で READY」の 1 行を入れる。
    // 既定ではターンなし（findLatestTurns が空）で、読み取り権限チェックは常に session を返す。
    @BeforeEach
    void setup() {
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:session-recovery-" + UUID.randomUUID() + ";DB_CLOSE_DELAY=-1");
        jdbc = new JdbcTemplate(source);
        jdbc.execute("CREATE TABLE ma_session_head (tenant_id VARCHAR, session_id VARCHAR,"
                + " head_kind VARCHAR, recovery_status VARCHAR, recovery_detail_code VARCHAR,"
                + " state VARCHAR, activation_phase VARCHAR, activation_head_revision BIGINT,"
                + " journal_revision BIGINT, is_wake_pending INT, wake_head_revision BIGINT,"
                + " wake_seal_revision BIGINT, wake_seal_background INT, wake_seal_parked_owner VARCHAR)");
        jdbc.update("INSERT INTO ma_session_head VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                "tenant", "session", "MANAGED_SESSION", "READY", null, "ACTIVE", null, null, 0L, 0, 0L, null, 0,
                null);
        // The obligation projections the sealed-head proof reads. Empty by
        // default: a cleanly suspended Session owes nothing.
        // 封印された先頭レコードを根拠に判定するときに読む、未処理の義務の投影。正常に休止したセッション
        // には義務がないため、既定では空にする。
        jdbc.execute("CREATE TABLE ma_turn (tenant_id VARCHAR, session_id VARCHAR, status VARCHAR,"
                + " is_submission_attempted BOOLEAN, harness_event_epoch VARCHAR)");
        // The record and ref arms are keyed by (tenant_id, session_id), the
        // prefix every index on those tables leads with.
        // 記録と参照を扱う両分岐のキーは (tenant_id, session_id)。各テーブルの全索引もこの組で始まる。
        jdbc.execute("CREATE TABLE ma_session_record (tenant_id VARCHAR, session_id VARCHAR,"
                + " record_kind VARCHAR, runtime_state VARCHAR)");
        jdbc.execute("CREATE TABLE ma_resource_ref (resource_id VARCHAR,"
                + " tenant_id VARCHAR, session_id VARCHAR, owner_kind VARCHAR)");
        jdbc.execute("CREATE TABLE ma_resource (tenant_id VARCHAR, session_id VARCHAR,"
                + " resource_id VARCHAR, state VARCHAR)");
        jdbc.execute("CREATE TABLE ma_public_event (tenant_id VARCHAR, session_id VARCHAR,"
                + " turn_id VARCHAR, stream_kind VARCHAR, is_terminal INT, source_key VARCHAR)");
        when(sessions.requireReadableSession("tenant", "actor", "session")).thenReturn(session);
        when(store.findLatestTurns("tenant", List.of("session"))).thenReturn(Map.of());
        service = new SessionRecoveryService(sessions, store, coordinator, harness, new com.alibaba.qwen.code.managedagent.persistence.JdbcSessionRecoveryRepository(jdbc), mock(JdbcManagedSessionStore.class));
    }

    // 【補足】一度も実行されていない空のセッション（ヘッド行なし・boot/epoch なし）は、何も読み込まずに ready。
    @Test
    void anEmptyNeverExecutedSessionIsReadyWithoutLoadingAnything() {
        jdbc.update("DELETE FROM ma_session_head");
        when(sessions.requireReadableSession("tenant", "actor", "session")).thenReturn(
                new SessionRecord("tenant", "session", "qwen-code", "title", "ACTIVE",
                        null, null, 0, 0, 1, 1, null, 1));
        var recovery = service.query("tenant", "actor", "session");
        assertThat(recovery.state()).isEqualTo("ready");
        assertThat(recovery.nextTurnAllowed()).isTrue();
        assertThat(recovery.turnId()).isNull();
        verifyNoInteractions(harness, coordinator);
    }

    // 【補足】Harness に束縛済み（boot/epoch のどちらかあり）なのにヘッド行が無いセッションは、Harness のキャッシュが
    // ready と言っても信用せず operator_required（証拠なし）にする。Harness には問い合わせすらしない。
    @ParameterizedTest
    @ValueSource(strings = {"boot", "epoch", "both"})
    void aBoundSessionWithoutItsNativeHeadCannotUseEvenAWarmReadyCache(String identity) {
        jdbc.update("DELETE FROM ma_session_head");
        when(sessions.requireReadableSession("tenant", "actor", "session")).thenReturn(
                new SessionRecord("tenant", "session", "qwen-code", "title", "ACTIVE",
                        "epoch".equals(identity) ? null : "boot", "boot".equals(identity) ? null : "epoch",
                        0, 0, 1, 1, null, 1));
        when(harness.inspectRecovery("tenant", "session", null))
                .thenReturn(new RecoveryStatus("ready", null, null, true, true, true));
        var recovery = service.query("tenant", "actor", "session");
        assertThat(recovery.state()).isEqualTo("operator_required");
        assertThat(recovery.reasonCode()).isEqualTo("recovery_evidence_unavailable");
        assertThat(recovery.nextTurnAllowed()).isFalse();
        assertThat(recovery.actions().recheck()).isFalse();
        verifyNoInteractions(harness, coordinator);
    }

    // The persistent suspension proof (docs/design/2026-11-18-managed-
    // suspension-recovery-view.md): the view follows durable state, never the
    // presence or absence of a Harness cache entry. A sealed head alone is not
    // that proof — a refused load closes its writer the same way — so the
    // ready arm also needs the wake projection and the obligation checks.
    // 休止状態の永続的な証明（docs/design/2026-11-18-managed-suspension-recovery-view.md）。
    // 表示の根拠は永続状態であり、Harness にキャッシュがあるかどうかではない。読み込み拒否でも同様に
    // 書き込み主体が閉じるため、封印済みの先頭レコードだけでは証明にならない。準備完了の分岐では起床の
    // 投影と未処理の義務も確認する。
    private void sealCleanly() {
        jdbc.update("UPDATE ma_session_head SET state = 'SEALED', activation_phase = 'released',"
                + " activation_head_revision = 5, journal_revision = 5,"
                + " is_wake_pending = 0, wake_head_revision = 5");
    }

    // 【補足】きれいに封印されたセッションは、Harness の証拠なしで ready になる（基本形）。
    @Test
    void aCleanlySuspendedSessionIsReadyWithoutHarnessEvidence() {
        sealCleanly();
        var recovery = service.query("tenant", "actor", "session");
        assertThat(recovery.state()).isEqualTo("ready");
        assertThat(recovery.nextTurnAllowed()).isTrue();
        verifyNoInteractions(harness, coordinator);
    }

    // A parked Turn reads as running whether its seal certificate is current
    // or a later writer acquisition has already cleared it.
    // 保留中のターンは、封印の証明が最新の場合も、後から書き込み権を取得した主体がすでに証明を消した
    // 場合も、実行中として表示する。
    // 【補足】ツール実行待ちで保留（HARNESS_ACTION_PARKED）されたターンは、印の有無にかかわらず recovering / turn_active。
    @ParameterizedTest
    @ValueSource(booleans = {true, false})
    void anActionParkedTurnReportsItsActiveTurnWithoutHarnessEvidence(boolean certified) {
        sealCleanly();
        jdbc.update(certified ? "UPDATE ma_session_head SET wake_seal_revision = 5"
                : "UPDATE ma_session_head SET state = 'ACTIVE', activation_phase = 'active'");
        turn("RUNNING", TurnExecutionStore.HARNESS_ACTION_PARKED);

        var recovery = service.query("tenant", "actor", "session");

        assertThat(recovery.state()).isEqualTo("recovering");
        assertThat(recovery.reasonCode()).isEqualTo("turn_active");
        assertThat(recovery.nextTurnAllowed()).isFalse();
        verifyNoInteractions(harness, coordinator);
    }

    // 【補足】封印済みでも起床保留（is_wake_pending=1）で印が無ければ、未処理入力の有無が証明されていないので ready にしない。
    @Test
    void aSealedHeadWhoseWakeProjectionStillOwesProofIsNotReady() {
        sealCleanly();
        jdbc.update("UPDATE ma_session_head SET is_wake_pending = 1");
        var recovery = service.query("tenant", "actor", "session");
        assertThat(recovery.state()).isEqualTo("operator_required");
        assertThat(recovery.reasonCode()).isEqualTo("recovery_evidence_unavailable");
        assertThat(recovery.nextTurnAllowed()).isFalse();
    }

    // 【補足】起床保留でも、現在のリビジョン（5）の印があれば ready（入力は次のターンとして処理できる）。
    @Test
    void aSealStampedSuspensionWithAnUnattemptedInputIsReadyRightAfterItsSeal() {
        sealCleanly();
        jdbc.update("UPDATE ma_session_head SET is_wake_pending = 1, wake_seal_revision = 5");
        var recovery = service.query("tenant", "actor", "session");
        assertThat(recovery.state()).isEqualTo("ready");
        assertThat(recovery.nextTurnAllowed()).isTrue();
        verifyNoInteractions(harness, coordinator);
    }

    // 【補足】読み込み拒否で印が消された場合は ready にしない（見た目は封印済みでも証明が無い）。
    @Test
    void aStampClearedByARefusedLoadIsNotReady() {
        sealCleanly();
        // The refused load's acquisition cleared the stamp; its bare seal
        // leaves the same sealed, released, current-projection head.
        // 拒否された読み込みが書き込み権を取得した際に印を消した。その後単に封印しただけでも、
        // 先頭レコードは同じく封印・解放済みで投影が最新の状態になる。
        jdbc.update("UPDATE ma_session_head SET is_wake_pending = 1, wake_seal_revision = NULL");
        var recovery = service.query("tenant", "actor", "session");
        assertThat(recovery.nextTurnAllowed()).isFalse();
        assertThat(recovery.reasonCode()).isEqualTo("recovery_evidence_unavailable");
    }

    // 【補足】古いリビジョン（4）の印は現在の状態の証明にならない。
    @Test
    void aStampForAnOlderRevisionIsNotReady() {
        sealCleanly();
        jdbc.update("UPDATE ma_session_head SET is_wake_pending = 1, wake_seal_revision = 4");
        var recovery = service.query("tenant", "actor", "session");
        assertThat(recovery.nextTurnAllowed()).isFalse();
    }

    // 【補足】起床の投影が古いリビジョン（4）までしか確認していなければ ready にしない。
    @Test
    void aSealedHeadWhoseWakeProofCoversAnOlderRevisionIsNotReady() {
        sealCleanly();
        jdbc.update("UPDATE ma_session_head SET wake_head_revision = 4");
        var recovery = service.query("tenant", "actor", "session");
        assertThat(recovery.nextTurnAllowed()).isFalse();
        assertThat(recovery.reasonCode()).isEqualTo("recovery_evidence_unavailable");
    }

    // 【補足】封印済みでも、未完了のターン行・稼働中のランタイム記録・未解決の後片付け義務のいずれかが残っていれば ready にしない。
    @ParameterizedTest
    @ValueSource(strings = {"turn", "runtime", "cleanup"})
    void aSealedHeadThatStillOwesDurableWorkIsNotReady(String obligation) {
        sealCleanly();
        switch (obligation) {
            case "turn" -> jdbc.update("INSERT INTO ma_turn (tenant_id, session_id, status) VALUES ('tenant', 'session', 'RUNNING')");
            case "runtime" -> jdbc.update("INSERT INTO ma_session_record VALUES (\'tenant\', \'session\', \'DOMAIN\', 'ready')");
            default -> {
                jdbc.update("INSERT INTO ma_resource VALUES ('tenant', 'session', 'debt', 'REFERENCED')");
                jdbc.update("INSERT INTO ma_resource_ref VALUES (\'debt\', \'tenant\', \'session\', \'HOSTED_CLEANUP\')");
            }
        }
        var recovery = service.query("tenant", "actor", "session");
        assertThat(recovery.nextTurnAllowed()).isFalse();
        assertThat(recovery.reasonCode()).isEqualTo("recovery_evidence_unavailable");
    }

    // Phase 3b §4.8: the writer that ran the per-run background evidence check
    // certifies it at the sealed revision, so the control plane may call a
    // Session ready while its certified background run and cleanup debt are
    // still unsettled. Without the certificate the same rows still block.
    // フェーズ3b §4.8。バックグラウンドの証拠を実行単位で調べた書き込み主体が、封印したリビジョンで
    // その結果を証明する。そのため証明済みのバックグラウンド実行と後片付け義務が未確定でも、
    // 制御プレーンはセッションを準備完了と判定できる。証明がなければ同じ行は引き続き準備完了を妨げる。
    // 【補足】稼働中のランタイム記録と、REFERENCED な後片付け義務（HOSTED_CLEANUP）を DB に入れるヘルパー。
    private void oweBackgroundWork() {
        jdbc.update("INSERT INTO ma_session_record VALUES ('tenant', 'session', 'DOMAIN', 'ready')");
        jdbc.update("INSERT INTO ma_resource VALUES ('tenant', 'session', 'debt', 'REFERENCED')");
        jdbc.update("INSERT INTO ma_resource_ref VALUES ('debt', 'tenant', 'session', 'HOSTED_CLEANUP')");
    }

    // 【補足】バックグラウンド作業を証明済み（wake_seal_background=1）の印があれば、残作業があっても ready。
    @Test
    void aBackgroundCertifiedSealIsReadyWhileItsRunAndDebtAreUnsettled() {
        sealCleanly();
        jdbc.update("UPDATE ma_session_head SET wake_seal_revision = 5, wake_seal_background = 1");
        oweBackgroundWork();
        var recovery = service.query("tenant", "actor", "session");
        assertThat(recovery.state()).isEqualTo("ready");
        assertThat(recovery.nextTurnAllowed()).isTrue();
        verifyNoInteractions(harness, coordinator);
    }

    // S4 (#18149): a parked wake-started Turn has no Turn row, and the wake
    // scan resumes it at its due time; its own owed cleanup is certified work.
    // S4（#18149）。起床処理で開始され保留中のターンにはターン行がなく、予定時刻に起床の走査が再開
    // する。自身に残った後片付けは証明の対象に含まれる作業である。
    // 【補足】起床で保留されたターン（wake_seal_parked_owner='wake'）の印が最新なら ready。印が古くなると不可。
    @Test
    void aWakeParkedSealIsReadyWhileItsTurnOwesCleanup() {
        sealCleanly();
        jdbc.update("UPDATE ma_session_head SET is_wake_pending = 1, wake_seal_revision = 5,"
                + " wake_seal_parked_owner = 'wake'");
        oweBackgroundWork();
        var recovery = service.query("tenant", "actor", "session");
        assertThat(recovery.state()).isEqualTo("ready");
        verifyNoInteractions(harness, coordinator);

        jdbc.update("UPDATE ma_session_head SET wake_seal_revision = 4");
        assertThat(service.query("tenant", "actor", "session").nextTurnAllowed()).isFalse();
    }

    // 【補足】同じ残作業でも、バックグラウンド証明なし（=0）なら ready にしない。
    @Test
    void anUncertifiedSealStillBlocksOnTheSameBackgroundWork() {
        sealCleanly();
        jdbc.update("UPDATE ma_session_head SET wake_seal_revision = 5, wake_seal_background = 0");
        oweBackgroundWork();
        var recovery = service.query("tenant", "actor", "session");
        assertThat(recovery.nextTurnAllowed()).isFalse();
        assertThat(recovery.reasonCode()).isEqualTo("recovery_evidence_unavailable");
    }

    // 【補足】古いリビジョンのバックグラウンド証明は適用しない。
    @Test
    void aBackgroundCertificateForAnOlderRevisionDoesNotApply() {
        sealCleanly();
        jdbc.update("UPDATE ma_session_head SET wake_seal_revision = 4, wake_seal_background = 1");
        oweBackgroundWork();
        var recovery = service.query("tenant", "actor", "session");
        assertThat(recovery.nextTurnAllowed()).isFalse();
    }

    // 【補足】バックグラウンド証明があっても、未完了のターン行は免除されない。
    @Test
    void aBackgroundCertificateNeverExcusesAnUnsettledTurn() {
        sealCleanly();
        jdbc.update("UPDATE ma_session_head SET wake_seal_revision = 5, wake_seal_background = 1");
        oweBackgroundWork();
        jdbc.update("INSERT INTO ma_turn (tenant_id, session_id, status) VALUES ('tenant', 'session', 'RUNNING')");
        var recovery = service.query("tenant", "actor", "session");
        assertThat(recovery.nextTurnAllowed()).isFalse();
    }

    // 【補足】終了済みの実行記録と、解放済み（RELEASED）の義務は残作業に数えない。
    @Test
    void aSettledRecordAndAConfirmedDebtDoNotBlockTheSealedHeadProof() {
        sealCleanly();
        // A terminal run projects a null runtime_state, and a confirmed debt
        // drops its REFERENCED ref: neither is owed work any more.
        // 終端の実行は runtime_state が null として投影され、確認済みの義務からは REFERENCED
        // の参照が外れる。どちらも以後は未処理の作業に数えない。
        jdbc.update("INSERT INTO ma_session_record VALUES (\'tenant\', \'session\', \'DOMAIN\', NULL)");
        jdbc.update("INSERT INTO ma_resource VALUES ('tenant', 'session', 'debt', 'RELEASED')");
        jdbc.update("INSERT INTO ma_resource_ref VALUES (\'debt\', \'tenant\', \'session\', \'HOSTED_CLEANUP\')");
        var recovery = service.query("tenant", "actor", "session");
        assertThat(recovery.state()).isEqualTo("ready");
        assertThat(recovery.nextTurnAllowed()).isTrue();
    }

    // #17538: when a replica has no live evidence, a native terminal can
    // still prove that the Harness settled this Turn.
    // #17538。レプリカに稼働中の証拠がなくても、ネイティブの終端記録があれば Harness がこのターンを
    // 確定したことを証明できる。
    // 【補足】指定した source_key を持つ、ターン "turn" の終端イベントを ma_public_event に入れるヘルパー。
    private void terminalEvent(String sourceKey) {
        jdbc.update("INSERT INTO ma_public_event VALUES ('tenant', 'session', 'turn', 'SESSION', 1, ?)",
                sourceKey);
    }

    // 【補足】Harness の接続を持たないレプリカでも、ネイティブ終端イベントがあれば終了済みターンを ready と判定する。
    // query() と projection() の結果が一致し、cleanup の再確認も呼ばないことを確認する。
    @ParameterizedTest
    @CsvSource(value = {"COMPLETED,", "CANCELLED,", "FAILED,model_rate_limited"})
    void aReplicaWithoutTheAttachmentReadsANativeTerminalAsReady(String status, String code) {
        turn(status, code);
        terminalEvent("boot:epoch:7");
        var recovery = service.query("tenant", "actor", "session");
        assertThat(recovery.state()).isEqualTo("ready");
        assertThat(recovery.nextTurnAllowed()).isTrue();
        assertThat(recovery.actions().recheck()).isFalse();
        assertThat(service.projection(session, "actor")).isEqualTo(recovery);
        verify(harness, never()).recheckRecoveryCleanup(anyString(), anyString(), anyString());
        verifyNoInteractions(coordinator);
    }

    // 【補足】制御プレーンが出した終端（source_key が null）は Harness の確定の証拠にならない。
    @Test
    void aControlPlaneTerminalIsNotNativeSettlement() {
        turn("FAILED", "managed_runtime_recovery_blocked");
        terminalEvent(null);
        var recovery = service.query("tenant", "actor", "session");
        assertThat(recovery.state()).isEqualTo("operator_required");
        assertThat(recovery.reasonCode()).isEqualTo("recovery_evidence_unavailable");
        assertThat(recovery.nextTurnAllowed()).isFalse();
    }

    // 【補足】source_key があっても is_terminal=0 のイベントは終端の証拠にならない。
    @Test
    void aNonTerminalSourceKeyEventIsNotNativeSettlement() {
        turn("COMPLETED", null);
        jdbc.update("INSERT INTO ma_public_event VALUES ('tenant', 'session', 'turn', 'SESSION', 0, 'boot:epoch:7')");
        var recovery = service.query("tenant", "actor", "session");
        assertThat(recovery.state()).isEqualTo("operator_required");
        assertThat(recovery.reasonCode()).isEqualTo("recovery_evidence_unavailable");
        assertThat(recovery.nextTurnAllowed()).isFalse();
    }

    // 【補足】別ターン（other-turn）の終端イベントは、最新ターンの確定の証拠にならない。
    @Test
    void anotherTurnsNativeTerminalDoesNotSettleTheLatestTurn() {
        turn("COMPLETED", null);
        jdbc.update("INSERT INTO ma_public_event VALUES ('tenant', 'session', 'other-turn', 'SESSION', 1, 'boot:epoch:7')");
        var recovery = service.query("tenant", "actor", "session");
        assertThat(recovery.state()).isEqualTo("operator_required");
        assertThat(recovery.reasonCode()).isEqualTo("recovery_evidence_unavailable");
        assertThat(recovery.nextTurnAllowed()).isFalse();
    }

    // 【補足】接続を持つレプリカで、所有者の状態が読めない（例外）・別プロンプトの状態が返る場合は、
    // ネイティブ終端があっても ready にしない（生きた証拠が矛盾/不明なら安全側）。
    @ParameterizedTest
    @ValueSource(strings = {"throw", "foreign"})
    void anUnreadableOwnerStatusWithANativeTerminalIsNotReadiness(String mode) {
        turn("COMPLETED", null);
        terminalEvent("boot:epoch:7");
        when(harness.cachedRecoveryAttachment("tenant", "session"))
                .thenReturn(new HarnessConnector.Attachment("boot"));
        if ("throw".equals(mode)) {
            when(harness.inspectRecovery("tenant", "session", "private-prompt"))
                    .thenThrow(new IllegalStateException("unavailable"));
        } else {
            when(harness.inspectRecovery("tenant", "session", "private-prompt"))
                    .thenReturn(new RecoveryStatus("ready", null, "another-prompt", true, true, true));
        }
        var recovery = service.query("tenant", "actor", "session");
        assertThat(recovery.state()).isEqualTo("operator_required");
        assertThat(recovery.reasonCode()).isEqualTo("recovery_evidence_unavailable");
        assertThat(recovery.nextTurnAllowed()).isFalse();
    }

    // 【補足】接続なしの読み取り（inspectUnattachedRecovery）が失敗/別プロンプトの場合も、終端による代替判定を使わない。
    @ParameterizedTest
    @ValueSource(strings = {"throw", "foreign"})
    void unreadableUnattachedStatusCannotUseTheNativeTerminalFallback(String mode) {
        turn("COMPLETED", null);
        terminalEvent("boot:epoch:7");
        var read = when(harness.inspectUnattachedRecovery(session, "private-prompt"));
        if ("throw".equals(mode)) {
            read.thenThrow(new IllegalStateException("unavailable"));
        } else {
            read.thenReturn(new RecoveryStatus("ready", null, "another-prompt", true, true, true));
        }
        var recovery = service.query("tenant", "actor", "session");
        assertThat(recovery.reasonCode()).isEqualTo("recovery_evidence_unavailable");
        assertThat(recovery.nextTurnAllowed()).isFalse();
    }

    // 【補足】ネイティブ終端があっても、永続的な残作業（ターン・ランタイム・後片付け）が残れば ready にしない。
    @ParameterizedTest
    @ValueSource(strings = {"turn", "runtime", "cleanup"})
    void aNativeTerminalThatStillOwesDurableWorkIsNotReady(String obligation) {
        turn("COMPLETED", null);
        terminalEvent("boot:epoch:7");
        switch (obligation) {
            case "turn" -> jdbc.update("INSERT INTO ma_turn (tenant_id, session_id, status) VALUES ('tenant', 'session', 'RUNNING')");
            case "runtime" -> jdbc.update("INSERT INTO ma_session_record VALUES (\'tenant\', \'session\', \'DOMAIN\', 'ready')");
            default -> {
                jdbc.update("INSERT INTO ma_resource VALUES ('tenant', 'session', 'debt', 'REFERENCED')");
                jdbc.update("INSERT INTO ma_resource_ref VALUES (\'debt\', \'tenant\', \'session\', \'HOSTED_CLEANUP\')");
            }
        }
        var recovery = service.query("tenant", "actor", "session");
        assertThat(recovery.nextTurnAllowed()).isFalse();
        assertThat(recovery.reasonCode()).isEqualTo("recovery_evidence_unavailable");
    }

    // 【補足】所有者レプリカが生きた証拠（cleanup_pending）を返す場合は、終端イベントよりそちらを優先する。
    @Test
    void theOwningReplicaKeepsItsLiveEvidenceOverANativeTerminal() {
        turn("COMPLETED", null);
        terminalEvent("boot:epoch:7");
        when(harness.inspectRecovery("tenant", "session", "private-prompt"))
                .thenReturn(new RecoveryStatus("cleanup_pending", "file_history_pending",
                        "private-prompt", true, true, false));
        var recovery = service.query("tenant", "actor", "session");
        assertThat(recovery.state()).isEqualTo("cleanup_pending");
        assertThat(recovery.reasonCode()).isEqualTo("file_history_pending");
        assertThat(recovery.nextTurnAllowed()).isFalse();
    }

    // 【補足】ネイティブ終端があっても、封印済みヘッドの起床保留の証明は別途必要。
    @Test
    void aSealedHeadStillNeedsItsOwnProofWithANativeTerminal() {
        sealCleanly();
        jdbc.update("UPDATE ma_session_head SET is_wake_pending = 1");
        turn("COMPLETED", null);
        terminalEvent("boot:epoch:7");
        var recovery = service.query("tenant", "actor", "session");
        assertThat(recovery.state()).isEqualTo("operator_required");
        assertThat(recovery.nextTurnAllowed()).isFalse();
    }

    // 【補足】recheck もネイティブ終端があれば、セッションを開かず（cleanup 再確認もドライバー起動もせず）ready を返す。
    @Test
    void recheckAnswersANativeTerminalWithoutOpeningTheSession() {
        turn("FAILED", "model_rate_limited");
        terminalEvent("boot:epoch:7");
        var recovery = service.recheck("tenant", "actor", "session", "turn");
        assertThat(recovery.state()).isEqualTo("ready");
        assertThat(recovery.nextTurnAllowed()).isTrue();
        verify(harness, never()).recheckRecoveryCleanup(anyString(), anyString(), anyString());
        verifyNoInteractions(coordinator);
    }

    // 【補足】応答できる Harness が無い cold レプリカでの recheck は 503 recovery_runtime_unavailable。
    // Harness プール側の 503 例外はそのまま伝播させる。
    @Test
    void aColdRecheckNoHarnessCanServeSaysSo() {
        turn("FAILED", "failure");
        when(harness.recheckRecoveryCleanup("tenant", "session", "private-prompt"))
                .thenThrow(new IllegalStateException("Hosted Harness connector is closed"));
        assertThatThrownBy(() -> service.recheck("tenant", "actor", "session", "turn"))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(503);
                    assertThat(error.getCode()).isEqualTo("recovery_runtime_unavailable");
                });
        var pool = new ManagedAgentException(503, "harness_pool_unavailable", "No owner");
        doThrow(pool).when(harness).recheckRecoveryCleanup("tenant", "session", "private-prompt");
        assertThatThrownBy(() -> service.recheck("tenant", "actor", "session", "turn")).isSameAs(pool);
    }

    // 【補足】Harness が恒久的に復旧を断った場合（公開子セッション非対応）は 409 hosted_turn_recovery_declined
    // （再試行しても無駄なので 503 ではない）。
    @Test
    void aTerminalCleanupDeclineIsNotARetriableUnavailable() {
        turn("FAILED", "failure");
        when(harness.recheckRecoveryCleanup("tenant", "session", "private-prompt"))
                .thenThrow(new HostedHarnessRecoveryDeclinedException(
                        HostedHarnessRecoveryDeclinedException.REASON_PUBLIC_CHILD_UNSUPPORTED));
        assertThatThrownBy(() -> service.recheck("tenant", "actor", "session", "turn"))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(409);
                    assertThat(error.getCode()).isEqualTo("hosted_turn_recovery_declined");
                    assertThat(error.getCause())
                            .isInstanceOf(HostedHarnessRecoveryDeclinedException.class);
                });
    }

    // 【補足】活性化の投影がジャーナルより遅れている（4 < 5）場合は awaiting_evidence / activation_projection_lagging（待てば進む）。
    @Test
    void aSealedHeadWithALaggingActivationProjectionWaits() {
        jdbc.update("UPDATE ma_session_head SET state = 'SEALED', activation_phase = 'released',"
                + " activation_head_revision = 4, journal_revision = 5");
        var recovery = service.query("tenant", "actor", "session");
        assertThat(recovery.state()).isEqualTo("awaiting_evidence");
        assertThat(recovery.reasonCode()).isEqualTo("activation_projection_lagging");
        assertThat(recovery.nextTurnAllowed()).isFalse();
        verifyNoInteractions(harness, coordinator);
    }

    // 【補足】封印済みだが活性化が released でない場合は、慎重な（証拠ベースの）判定に留まり operator_required。
    @Test
    void aSealedHeadWithoutAReleasedActivationKeepsTheEvidenceDrivenArms() {
        // A bare writers:seal reaches this shape too, so it is not a sequence
        // violation the view can name: it stays on the conservative arms.
        // writers:seal だけでもこの形に達するため、表示側で特定できる順序違反とは言えない。
        // 慎重な判定の分岐にとどめる。
        jdbc.update("UPDATE ma_session_head SET state = 'SEALED', activation_phase = 'active',"
                + " activation_head_revision = 5, journal_revision = 5,"
                + " is_wake_pending = 0, wake_head_revision = 5");
        var recovery = service.query("tenant", "actor", "session");
        assertThat(recovery.state()).isEqualTo("operator_required");
        assertThat(recovery.reasonCode()).isEqualTo("recovery_evidence_unavailable");
        assertThat(recovery.nextTurnAllowed()).isFalse();
    }

    // 【補足】Harness に古いキャッシュ（recovering）が残っていても、封印済みヘッドの証明で ready になる。
    @Test
    void aStaleCacheCannotOverrideTheSealedHeadProof() {
        sealCleanly();
        when(harness.inspectRecovery("tenant", "session", null))
                .thenReturn(new RecoveryStatus("recovering", "turn_active", null, false, false, false));
        var recovery = service.query("tenant", "actor", "session");
        assertThat(recovery.state()).isEqualTo("ready");
        assertThat(recovery.nextTurnAllowed()).isTrue();
        verifyNoInteractions(harness, coordinator);
    }

    // 【補足】封印済みでも実行中のターンがあれば recovering / turn_active。
    @Test
    void anActiveTurnOnASealedHeadKeepsTheEvidenceDrivenArms() {
        sealCleanly();
        turn("RUNNING", null);
        var recovery = service.query("tenant", "actor", "session");
        assertThat(recovery.state()).isEqualTo("recovering");
        assertThat(recovery.reasonCode()).isEqualTo("turn_active");
        verifyNoInteractions(harness, coordinator);
    }

    // 【補足】普通に実行中のターンは復旧エラーではない。cancel は可能だが recheck は提示せず、呼んでも拒否する。
    @Test
    void ordinaryRunningWorkDoesNotBecomeARecoveryErrorOrRecheckTarget() {
        turn("RUNNING", null);
        var recovery = service.query("tenant", "actor", "session");
        assertThat(recovery.state()).isEqualTo("recovering");
        assertThat(recovery.reasonCode()).isEqualTo("turn_active");
        assertThat(recovery.actions().cancel()).isTrue();
        assertThat(recovery.actions().recheck()).isFalse();
        assertThat(recovery.nextTurnAllowed()).isFalse();
        assertThatThrownBy(() -> service.recheck("tenant", "actor", "session", "turn"))
                .isInstanceOf(ManagedAgentException.class)
                .hasMessage("This recovery has no existing work to recheck.");
        verifyNoInteractions(harness, coordinator);
    }

    // 【補足】ランタイム復旧で止まった実行中ターンは awaiting_evidence。ターン ID と次回再確認時刻（nextRecheckAt）を返し、recheck を提示する。
    @Test
    void anUnknownActiveExecutionKeepsItsPublicIdentityAndExistingRecheck() {
        turn("RUNNING", AgentStateStore.RUNTIME_RECOVERY_BLOCKED);
        var recovery = service.query("tenant", "actor", "session");
        assertThat(recovery.state()).isEqualTo("awaiting_evidence");
        assertThat(recovery.turnId()).isEqualTo("turn");
        assertThat(recovery.nextRecheckAt()).isEqualTo(10_000);
        assertThat(recovery.nextTurnAllowed()).isFalse();
        assertThat(recovery.actions().recheck()).isTrue();
        verifyNoInteractions(harness, coordinator);
    }

    // 【補足】Harness 復旧で止まった実行中ターンの projection は、cold / warm どちらのレプリカでも同じ結果になる。
    @Test
    void activeRecoveryViewAgreesOnColdAndWarmReplicas() {
        turn("RUNNING", AgentStateStore.HARNESS_RECOVERY_BLOCKED);
        var cold = service.projection(session, "actor");
        when(harness.inspectRecovery("tenant", "session", "private-prompt"))
                .thenReturn(new RecoveryStatus("awaiting_evidence", "inputs_unsettled",
                        "private-prompt", false, false, false));
        var recovery = service.projection(session, "actor");
        assertThat(recovery).isEqualTo(cold);
        assertThat(recovery.state()).isEqualTo("awaiting_evidence");
        assertThat(recovery.reasonCode()).isEqualTo("recovery_evidence_unavailable");
        assertThat(recovery.nextTurnAllowed()).isFalse();
        assertThat(recovery.actions().recheck()).isFalse();
        assertThat(recovery.actions().cancel()).isTrue();
        verifyNoInteractions(harness, coordinator);
    }

    // 【補足】Harness 側の終端があっても、制御プレーン側のターンがまだ RUNNING なら recovering / turn_settlement_pending
    // （制御プレーンのターン確定を待つ）。外部ワークスペースのセッションでも同じ。
    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void aHarnessResultStillWaitsForTheOriginalControlPlaneTurnToSettle(boolean external) {
        turn("RUNNING", AgentStateStore.HARNESS_RECOVERY_BLOCKED);
        terminalEvent("boot:epoch:7");
        when(sessions.requireReadableSession("tenant", "actor", "session")).thenReturn(external ? externalSession : session);
        var recovery = service.query("tenant", "actor", "session");
        assertThat(recovery.state()).isEqualTo("recovering");
        assertThat(recovery.reasonCode()).isEqualTo("turn_settlement_pending");
        assertThat(recovery.nextTurnAllowed()).isFalse();
        verifyNoInteractions(harness, coordinator);
    }

    // 【補足】Harness 側で作業がまだ動いている間は、復旧の投影を返し続ける（RUNNING なら証拠なし、FAILED なら harness_work_active）。
    @ParameterizedTest
    @ValueSource(strings = {"RUNNING", "FAILED"})
    void nativeWorkKeepsARecoveryProjectionUntilItsOwnEvidenceSettles(String status) {
        turn(status, AgentStateStore.RUNTIME_RECOVERY_BLOCKED);
        when(harness.inspectRecovery("tenant", "session", "private-prompt"))
                .thenReturn(new RecoveryStatus("recovering", "turn_active", "private-prompt", false, false, false));
        var recovery = service.projection(session, "actor");
        assertThat(recovery).isNotNull();
        assertThat(recovery.reasonCode()).isEqualTo("RUNNING".equals(status)
                ? "recovery_evidence_unavailable" : "harness_work_active");
        assertThat(recovery.nextTurnAllowed()).isFalse();
    }

    // A warm replica's Harness observation must not change what the operator
    // recheck answers for an active Turn, nor whether it offers a recheck at
    // all: both replicas decide from the durable native terminal.
    // 稼働中のターンについて、Harness を観測できるレプリカであることが、運用者の再確認結果や再確認操作
    // を提示するかどうかに影響してはならない。両レプリカとも永続化したネイティブの終端記録から判断
    // する。
    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void activeTurnRecheckAgreesOnColdAndWarmReplicas(boolean warm) {
        turn("RUNNING", AgentStateStore.RUNTIME_RECOVERY_BLOCKED);
        terminalEvent("boot:epoch:7");
        if (warm) {
            when(harness.inspectRecovery("tenant", "session", "private-prompt"))
                    .thenReturn(new RecoveryStatus("ready", null, "private-prompt", true, true, true));
        }
        when(coordinator.recheckRecovery("tenant", "session", "turn")).thenReturn(true);
        var recovery = service.recheck("tenant", "actor", "session", "turn");
        assertThat(recovery.state()).isEqualTo("recovering");
        assertThat(recovery.reasonCode()).isEqualTo("turn_settlement_pending");
        assertThat(recovery.nextTurnAllowed()).isFalse();
        assertThat(recovery.actions().recheck()).isTrue();
        verify(coordinator).recheckRecovery("tenant", "session", "turn");
        verify(harness, never()).inspectRecovery(anyString(), anyString(), anyString());
        verify(harness, never()).recheckRecoveryCleanup(anyString(), anyString(), anyString());
    }

    // The public view of an active Turn that already has a journaled native
    // terminal must not let a warm replica's Harness observation decide it:
    // settlement pending follows the journal on both replicas.
    // ネイティブの終端がジャーナルに記録済みの有効ターンでは、キャッシュを持つレプリカの Harness
    // 観測で公開表示を決めてはならない。両レプリカで確定待ちの判定はジャーナルに従う。
    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void anActiveTurnWithAJournaledNativeTerminalReadsSettlementPendingOnBothReplicas(boolean warm) {
        turn("RUNNING", AgentStateStore.RUNTIME_RECOVERY_BLOCKED);
        terminalEvent("boot:epoch:7");
        if (warm) {
            when(harness.inspectRecovery("tenant", "session", "private-prompt"))
                    .thenReturn(new RecoveryStatus("ready", null, "private-prompt", true, true, true));
        }
        var recovery = service.query("tenant", "actor", "session");
        assertThat(recovery.state()).isEqualTo("recovering");
        assertThat(recovery.reasonCode()).isEqualTo("turn_settlement_pending");
        assertThat(recovery.nextTurnAllowed()).isFalse();
        assertThat(service.projection(session, "actor")).isEqualTo(recovery);
        verify(harness, never()).inspectRecovery(anyString(), anyString(), anyString());
    }

    // The durable native terminal outranks a Harness report on both replicas,
    // so the settlement reason cannot depend on who can see the attachment.
    // どちらのレプリカでも永続化したネイティブの終端記録が Harness の報告に優先する。
    // したがって確定理由は、どちらが接続を参照できるかに依存しない。
    @Test
    void aJournaledNativeTerminalOutranksAHarnessReportOnTheActiveTurn() {
        turn("RUNNING", AgentStateStore.RUNTIME_RECOVERY_BLOCKED);
        terminalEvent("boot:epoch:7");
        when(harness.inspectRecovery("tenant", "session", "private-prompt"))
                .thenReturn(new RecoveryStatus("cleanup_pending", "runtime_cleanup_pending",
                        "private-prompt", true, true, false));
        var recovery = service.query("tenant", "actor", "session");
        assertThat(recovery.state()).isEqualTo("recovering");
        assertThat(recovery.reasonCode()).isEqualTo("turn_settlement_pending");
        assertThat(recovery.nextTurnAllowed()).isFalse();
    }

    // Without a journaled terminal, an active Turn's view is the same on both
    // replicas even when one of them can read a verifiable Harness settlement:
    // every public view decides from durable state, on both replicas.
    // ジャーナルに終端記録がない場合、一方のレプリカだけが検証可能な Harness の確定結果を読めても、
    // 有効ターンの表示は両方で同じになる。すべての公開表示はどちらのレプリカでも永続状態から判断する。
    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void anActiveTurnWithoutAJournaledTerminalDoesNotUseHarnessEvidence(boolean warm) {
        turn("RUNNING", AgentStateStore.RUNTIME_RECOVERY_BLOCKED);
        if (warm) {
            when(harness.inspectRecovery("tenant", "session", "private-prompt"))
                    .thenReturn(new RecoveryStatus("cleanup_pending", "runtime_cleanup_pending",
                            "private-prompt", true, true, false));
        }
        var recovery = service.query("tenant", "actor", "session");
        assertThat(recovery.state()).isEqualTo("awaiting_evidence");
        assertThat(recovery.reasonCode()).isEqualTo("recovery_evidence_unavailable");
        assertThat(recovery.nextTurnAllowed()).isFalse();
        assertThat(service.projection(session, "actor")).isEqualTo(recovery);
        verify(harness, never()).inspectRecovery(anyString(), anyString(), anyString());
    }

    // 【補足】cold レプリカで過去の失敗ターンを見る場合、提示する操作は「証明付きの後片付け再確認」と新セッションでの続行のみ（取り消し不可）。
    @Test
    void aColdHistoricalFailureOnlyOffersAProofCheckedCleanupRecheck() {
        turn("FAILED", "managed_runtime_recovery_blocked");
        var recovery = service.query("tenant", "actor", "session");
        assertThat(recovery.state()).isEqualTo("operator_required");
        assertThat(recovery.nextTurnAllowed()).isFalse();
        assertThat(recovery.actions().recheck()).isTrue();
        assertThat(recovery.actions().cancel()).isFalse();
        assertThat(recovery.actions().continueInNewSession()).isTrue();
        verifyNoInteractions(coordinator);
        verify(harness, never()).recheckRecoveryCleanup(anyString(), anyString(), anyString());
    }

    // 【補足】Harness 側の入力が未確定（inputs_unsettled）なら、後片付けの再確認は提示も実行もしない。
    @Test
    void aHistoricalFailureWithAnUnsettledNativeInputCannotRequestCleanup() {
        turn("FAILED", "managed_runtime_recovery_blocked");
        when(harness.inspectRecovery("tenant", "session", "private-prompt"))
                .thenReturn(new RecoveryStatus("awaiting_evidence", "inputs_unsettled",
                        "private-prompt", false, false, false));
        assertThat(service.query("tenant", "actor", "session").actions().recheck()).isFalse();
        assertThatThrownBy(() -> service.recheck("tenant", "actor", "session", "turn"))
                .isInstanceOf(ManagedAgentException.class)
                .hasMessage("This recovery has no existing work to recheck.");
        verify(harness, never()).recheckRecoveryCleanup(anyString(), anyString(), anyString());
        verifyNoInteractions(coordinator);
    }

    // 【補足】ワークフローで保留されたターンには自動再確認のドライバーがないので、cancel のみ提示する。
    @Test
    void aParkedWorkflowWithoutACancelHasNoAutomaticRecheckDriver() {
        turn("RUNNING", AgentStateStore.WORKFLOW_RECOVERY_BLOCKED);
        var recovery = service.query("tenant", "actor", "session");
        assertThat(recovery.actions().cancel()).isTrue();
        assertThat(recovery.actions().recheck()).isFalse();
        verifyNoInteractions(coordinator);
    }

    // 【補足】ready になる条件をスタブの連続した戻り値で 1 つずつ崩して確認する。順に:
    // 別プロンプト / 入力未確定 / 続行不可（awaiting_evidence）/ operator_required / state なし → すべて不可、最後の完全な ready だけ可。
    @Test
    void readyNeedsTheOriginalNativeTerminalAndAnAdmissibleContinuation() {
        turn("FAILED", "failure");
        when(harness.inspectRecovery("tenant", "session", "private-prompt"))
                .thenReturn(new RecoveryStatus("ready", "ready", "another-prompt", true, true, true))
                .thenReturn(new RecoveryStatus("ready", "ready", "private-prompt", false, true, true))
                .thenReturn(new RecoveryStatus("ready", "ready", "private-prompt", true, false, true))
                .thenReturn(new RecoveryStatus("operator_required", "inconsistent", "private-prompt", true, true, true))
                .thenReturn(new RecoveryStatus(null, "incomplete", "private-prompt", true, true, true))
                .thenReturn(new RecoveryStatus("ready", "ready", "private-prompt", true, true, true));
        assertThat(service.query("tenant", "actor", "session").nextTurnAllowed()).isFalse();
        assertThat(service.query("tenant", "actor", "session").nextTurnAllowed()).isFalse();
        var blockedContinuation = service.query("tenant", "actor", "session");
        assertThat(blockedContinuation.state()).isEqualTo("awaiting_evidence");
        assertThat(blockedContinuation.nextTurnAllowed()).isFalse();
        assertThat(service.query("tenant", "actor", "session").nextTurnAllowed()).isFalse();
        assertThat(service.query("tenant", "actor", "session").nextTurnAllowed()).isFalse();
        assertThat(service.query("tenant", "actor", "session").nextTurnAllowed()).isTrue();
        verifyNoInteractions(coordinator);
    }

    // 【補足】ネイティブ終端があっても、Java（制御プレーン）側のターンが CANCELLING の間は確定待ち。
    @Test
    void nativeReadyStillWaitsForTheActiveJavaTurnToSettle() {
        turn("CANCELLING", null);
        terminalEvent("boot:epoch:7");
        var recovery = service.query("tenant", "actor", "session");
        assertThat(recovery.state()).isEqualTo("recovering");
        assertThat(recovery.reasonCode()).isEqualTo("turn_settlement_pending");
        assertThat(recovery.nextTurnAllowed()).isFalse();
        verifyNoInteractions(harness);
    }

    // 【補足】ジャーナルに記録された BLOCKED_EXECUTION（元の実行が証明できない）は、Harness の読み取りで解除されず、
    // recheck の対象にもならない。DB の値も書き換えない。
    @Test
    void anOriginalJournalBlockCannotBeResetByAHarnessRead() {
        turn("FAILED", "failure");
        jdbc.update("UPDATE ma_session_head SET recovery_status = ?, recovery_detail_code = ?",
                "BLOCKED_EXECUTION", "original_unproven");
        var recovery = service.query("tenant", "actor", "session");
        assertThat(recovery.state()).isEqualTo("operator_required");
        assertThat(recovery.reasonCode()).isEqualTo("original_unproven");
        assertThat(recovery.nextTurnAllowed()).isFalse();
        assertThat(recovery.actions().recheck()).isFalse();
        assertThatThrownBy(() -> service.recheck("tenant", "actor", "session", "turn"))
                .isInstanceOf(ManagedAgentException.class)
                .hasMessage("This recovery has no existing work to recheck.");
        assertThat(jdbc.queryForObject("SELECT recovery_status FROM ma_session_head", String.class))
                .isEqualTo("BLOCKED_EXECUTION");
        verifyNoInteractions(harness, coordinator);
    }

    // 【補足】Harness の読み取りが失敗しても ready にはしない（失敗は「証明なし」として扱う）。
    @Test
    void aReadFailureCannotGrantReadiness() {
        turn("FAILED", "failure");
        when(harness.inspectRecovery(anyString(), anyString(), anyString()))
                .thenThrow(new IllegalStateException("unavailable"))
                .thenReturn(new RecoveryStatus("awaiting_evidence", "recovery_evidence_unavailable",
                        "private-prompt", true, false, false));
        var recovery = service.query("tenant", "actor", "session");
        assertThat(recovery.nextTurnAllowed()).isFalse();
        assertThat(recovery.actions().recheck()).isTrue();
        var unreadable = service.query("tenant", "actor", "session");
        assertThat(unreadable.state()).isEqualTo("operator_required");
        assertThat(unreadable.nextTurnAllowed()).isFalse();
        assertThat(unreadable.actions().recheck()).isTrue();
        verify(harness, never()).recheckRecoveryCleanup(anyString(), anyString(), anyString());
    }

    // 【補足】外部ワークスペースのセッションで、接続ありの読み取りと接続なしの読み取りが同じ結果になる。
    @Test
    void attachedAndUnattachedReadsAgreeForAHistoricalFailure() {
        turn("FAILED", "failure");
        var ready = new RecoveryStatus("ready", null, "private-prompt", true, true, true);
        when(sessions.requireReadableSession("tenant", "actor", "session")).thenReturn(externalSession);
        when(harness.inspectRecovery("tenant", "session", "private-prompt")).thenReturn(ready, (RecoveryStatus) null);
        when(harness.inspectUnattachedRecovery(externalSession, "private-prompt")).thenReturn(ready);

        var attached = service.query("tenant", "actor", "session");
        var unattached = service.projection(externalSession, "actor");
        assertThat(unattached).isEqualTo(attached);
        assertThat(unattached.nextTurnAllowed()).isTrue();
        assertThat(unattached.reasonCode()).isEqualTo("ready");
        verify(harness).inspectUnattachedRecovery(externalSession, "private-prompt");
        verifyNoInteractions(coordinator);
    }

    // 【補足】外部ワークスペースの実行中ターンは、Harness に問い合わせず永続状態から判定する。
    @Test
    void anActiveExternalTurnUsesDurableRecoveryWithoutQueryingTheHarness() {
        turn("RUNNING", AgentStateStore.RUNTIME_RECOVERY_BLOCKED);
        when(sessions.requireReadableSession("tenant", "actor", "session")).thenReturn(externalSession);

        var recovery = service.query("tenant", "actor", "session");
        assertThat(service.projection(externalSession, "actor")).isEqualTo(recovery);
        assertThat(recovery.reasonCode()).isEqualTo("recovery_evidence_unavailable");
        assertThat(recovery.nextTurnAllowed()).isFalse();
        assertThat(recovery.actions().recheck()).isTrue();
        verifyNoInteractions(harness, coordinator);
    }

    // 【補足】復旧操作の権限（operator）がない閲覧者は照会はできるが、recheck / cancel は提示されず、呼ぶと 403 の例外が伝わる。
    @Test
    void readerCanInspectButCannotRecheckOrCancel() {
        turn("RUNNING", AgentStateStore.RUNTIME_RECOVERY_BLOCKED);
        doThrow(new ManagedAgentException(403,
                "session_operation_forbidden", "Operator required"))
                .when(sessions).requireRecoveryOperator(session, "actor");
        var recovery = service.query("tenant", "actor", "session");
        assertThat(recovery.actions().recheck()).isFalse();
        assertThat(recovery.actions().cancel()).isFalse();
        assertThatThrownBy(() -> service.recheck("tenant", "actor", "session", "turn"))
                .isInstanceOf(ManagedAgentException.class)
                .hasMessage("Operator required");
        verifyNoInteractions(coordinator);
    }

    // 【補足】古いターン ID を指定した recheck は「ターンが変わった」として拒否し、新しいターンを誤って起こさない。
    @Test
    void staleTurnRecheckCannotWakeTheNewTurn() {
        turn("CANCELLING", null);
        assertThatThrownBy(() -> service.recheck("tenant", "actor", "session", "old-turn"))
                .isInstanceOf(ManagedAgentException.class)
                .hasMessage("The Session's recovery Turn has changed.");
        verifyNoInteractions(harness, coordinator);
    }

    // 【補足】recheck は既存の復旧ドライバー（coordinator.recheckRecovery）を起こすだけで、新たな読み込みや後片付けはしない。
    @Test
    void recheckOnlyWakesTheOriginalExistingRecoveryDriver() {
        turn("CANCELLING", null);
        when(coordinator.recheckRecovery("tenant", "session", "turn")).thenReturn(true);
        var recovery = service.recheck("tenant", "actor", "session", "turn");
        assertThat(recovery.nextTurnAllowed()).isFalse();
        verify(coordinator).recheckRecovery("tenant", "session", "turn");
        verify(harness, never()).inspectUnattachedRecovery(session, "private-prompt");
        verify(harness, never()).recheckRecoveryCleanup(anyString(), anyString(), anyString());
    }

    // 【補足】後片付けの再確認は、元の入力が確定済み（inputSettled=true）のときだけ Harness に依頼する。
    @Test
    void cleanupRecheckRequiresTheOriginalSettledInput() {
        turn("FAILED", "failure");
        when(harness.inspectRecovery("tenant", "session", "private-prompt"))
                .thenReturn(new RecoveryStatus("cleanup_pending", "runtime_cleanup_pending",
                        "private-prompt", true, true, false));
        when(harness.recheckRecoveryCleanup("tenant", "session", "private-prompt")).thenReturn(true);
        var recovery = service.recheck("tenant", "actor", "session", "turn");
        assertThat(recovery.state()).isEqualTo("cleanup_pending");
        assertThat(recovery.nextTurnAllowed()).isFalse();
        verify(harness).recheckRecoveryCleanup("tenant", "session", "private-prompt");
    }

    // 【補足】受付前に取り消されたターン（Harness に届いていない）は、自分のプロンプトではなくセッション全体の証拠（promptId=null）
    // で判定する。公開されるターン ID は元のまま。
    @Test
    void aCancellationBeforeAdmissionUsesSessionEvidenceAndKeepsItsPublicTurn() {
        cancelBeforeAdmission();
        when(harness.inspectRecovery("tenant", "session", "private-prompt"))
                .thenReturn(new RecoveryStatus("operator_required", "original_input_missing",
                        "private-prompt", false, false, false));
        when(harness.inspectRecovery("tenant", "session", null))
                .thenReturn(new RecoveryStatus("ready", null, "prior-prompt", true, true, true));

        var recovery = service.query("tenant", "actor", "session");
        assertThat(recovery.state()).isEqualTo("ready");
        assertThat(recovery.turnId()).isEqualTo("turn");
        assertThat(recovery.nextTurnAllowed()).isTrue();
        assertThat(service.recheck("tenant", "actor", "session", "turn")).isEqualTo(recovery);
        verify(harness, never()).inspectRecovery("tenant", "session", "private-prompt");
        verify(harness, never()).recheckRecoveryCleanup(anyString(), anyString(), anyString());
    }

    // 【補足】接続を持たないレプリカでは、接続が必要な後片付け再確認を提示しない。
    @Test
    void cleanupStatusOnAReplicaDoesNotAdvertiseAnAttachmentBackedRecheck() {
        cancelBeforeAdmission();
        when(harness.inspectUnattachedRecovery(session, null)).thenReturn(
                new RecoveryStatus("cleanup_pending", "runtime_cleanup_pending", "prior-prompt", true, true, false));
        var recovery = service.query("tenant", "actor", "session");
        assertThat(recovery.state()).isEqualTo("cleanup_pending");
        assertThat(recovery.nextTurnAllowed()).isFalse();
        assertThat(recovery.actions().recheck()).isFalse();
        verifyNoInteractions(coordinator);
    }

    // 【補足】受付前取り消し後の後片付け再確認は、Harness 側で確定した直前のプロンプト（prior-prompt）を対象にする。
    // 古いターン ID 指定は拒否。完了後は ready になる。
    @Test
    void cleanupRecheckAfterCancellationBeforeAdmissionUsesTheSettledHarnessPrompt() {
        cancelBeforeAdmission();
        var nativeStatus = new AtomicReference<>(new RecoveryStatus("cleanup_pending", "runtime_cleanup_pending",
                "prior-prompt", true, true, false));
        when(harness.inspectRecovery("tenant", "session", null)).thenAnswer(call -> nativeStatus.get());
        when(harness.recheckRecoveryCleanup("tenant", "session", "prior-prompt")).thenAnswer(call -> {
            nativeStatus.set(new RecoveryStatus("ready", null, "prior-prompt", true, true, true));
            return true;
        });

        var pending = service.query("tenant", "actor", "session");
        assertThat(pending.nextTurnAllowed()).isFalse();
        assertThat(pending.actions().recheck()).isTrue();
        assertThatThrownBy(() -> service.recheck("tenant", "actor", "session", "prior-turn"))
                .isInstanceOf(ManagedAgentException.class)
                .hasMessage("The Session's recovery Turn has changed.");
        var result = service.recheck("tenant", "actor", "session", "turn");
        assertThat(result.turnId()).isEqualTo("turn");
        assertThat(result.nextTurnAllowed()).isTrue();
        verify(harness).recheckRecoveryCleanup("tenant", "session", "prior-prompt");
        verify(harness, never()).recheckRecoveryCleanup("tenant", "session", "private-prompt");
        verifyNoInteractions(coordinator);
    }

    // 【補足】受付前取り消しだからといって、欠けている復旧の証明（読めない・未確定・未準備・プロンプト不明）を補ってはくれない。
    // どのケースも ready にも recheck 可能にもならない。
    @ParameterizedTest
    @ValueSource(strings = {"unavailable", "unsettled", "unready", "no-prompt"})
    void cancellationBeforeAdmissionDoesNotSupplyMissingRecoveryProof(String cut) {
        cancelBeforeAdmission();
        var evidence = switch (cut) {
            case "unavailable" -> null;
            case "unsettled" -> new RecoveryStatus("awaiting_evidence", "inputs_unsettled",
                    "prior-prompt", false, false, false);
            case "unready" -> new RecoveryStatus("cleanup_pending", "runtime_cleanup_pending",
                    "prior-prompt", true, false, false);
            case "no-prompt" -> new RecoveryStatus("cleanup_pending", "runtime_cleanup_pending",
                    null, true, true, false);
            default -> throw new IllegalArgumentException(cut);
        };
        when(harness.inspectRecovery("tenant", "session", null)).thenReturn(evidence);

        var recovery = service.query("tenant", "actor", "session");
        assertThat(recovery.turnId()).isEqualTo("turn");
        assertThat(recovery.nextTurnAllowed()).isFalse();
        assertThat(recovery.actions().recheck()).isFalse();
        assertThatThrownBy(() -> service.recheck("tenant", "actor", "session", "turn"))
                .isInstanceOf(ManagedAgentException.class)
                .hasMessage("This recovery has no existing work to recheck.");
        verify(harness, never()).recheckRecoveryCleanup(anyString(), anyString(), anyString());
        verifyNoInteractions(coordinator);
    }

    // 【補足】受付の応答が失われた（実は Harness に届いていた）場合、セッションの証拠がそのターン自身のプロンプトを指していれば ready。
    @Test
    void aLostAdmissionReplyStillRecoversThroughTheTurnsOwnPrompt() {
        cancelBeforeAdmission();
        when(harness.inspectRecovery("tenant", "session", null))
                .thenReturn(new RecoveryStatus("ready", null, "private-prompt", true, true, true));

        var recovery = service.query("tenant", "actor", "session");
        assertThat(recovery.state()).isEqualTo("ready");
        assertThat(recovery.turnId()).isEqualTo("turn");
        assertThat(recovery.nextTurnAllowed()).isTrue();
        assertThat(service.recheck("tenant", "actor", "session", "turn")).isEqualTo(recovery);
        verify(harness, never()).inspectRecovery("tenant", "session", "private-prompt");
    }

    // 【補足】同上の状況での後片付け再確認は、そのターン自身のプロンプトを対象にする。
    @Test
    void cleanupRecheckAfterALostAdmissionReplyTargetsTheTurnsOwnPrompt() {
        cancelBeforeAdmission();
        var nativeStatus = new AtomicReference<>(new RecoveryStatus("cleanup_pending", "runtime_cleanup_pending",
                "private-prompt", true, true, false));
        when(harness.inspectRecovery("tenant", "session", null)).thenAnswer(call -> nativeStatus.get());
        when(harness.recheckRecoveryCleanup("tenant", "session", "private-prompt")).thenAnswer(call -> {
            nativeStatus.set(new RecoveryStatus("ready", null, "private-prompt", true, true, true));
            return true;
        });

        var pending = service.query("tenant", "actor", "session");
        assertThat(pending.nextTurnAllowed()).isFalse();
        assertThat(pending.actions().recheck()).isTrue();
        var result = service.recheck("tenant", "actor", "session", "turn");
        assertThat(result.turnId()).isEqualTo("turn");
        assertThat(result.nextTurnAllowed()).isTrue();
        verify(harness).recheckRecoveryCleanup("tenant", "session", "private-prompt");
        verifyNoInteractions(coordinator);
    }

    // 【補足】受付済みの印（submissionAttempted か harness epoch）が 1 つでもあれば、証拠の照会は自分のプロンプトを対象にする。
    @ParameterizedTest
    @CsvSource(value = {"CANCELLED,true,NONE", "CANCELLED,false,epoch", "FAILED,false,NONE"},
            nullValues = "NONE")
    void anyAdmissionMarkerKeepsTheEvidenceTargetedOnTheTurnsOwnPrompt(
            String status, boolean submissionAttempted, String epoch) {
        jdbc.update("INSERT INTO ma_turn VALUES ('tenant', 'session', 'COMPLETED', TRUE, 'epoch')");
        var turn = new TurnRecord("tenant", "session", "turn", "private-prompt", List.of(),
                "digest", status, submissionAttempted, epoch, null, null, null, 0, 0, 0, null,
                null, null, 1, 2, 2L, 1);
        when(store.findLatestTurns("tenant", List.of("session"))).thenReturn(Map.of("session",
                new TurnSummary("session", "turn", status, 1, 2L, null)));
        when(store.findTurn("tenant", "session", "turn")).thenReturn(Optional.of(turn));
        when(harness.inspectRecovery("tenant", "session", "private-prompt"))
                .thenReturn(new RecoveryStatus("ready", null, "private-prompt", true, true, true));

        assertThat(service.query("tenant", "actor", "session").nextTurnAllowed()).isTrue();
        verify(harness).inspectRecovery("tenant", "session", "private-prompt");
        verify(harness, never()).inspectRecovery("tenant", "session", null);
    }

    // 【補足】受付後に取り消されたターンも、自分のプロンプトで照会する。
    @Test
    void cancellationAfterAdmissionStillInspectsItsOwnPrompt() {
        turn("CANCELLED", null);
        when(harness.inspectRecovery("tenant", "session", "private-prompt"))
                .thenReturn(new RecoveryStatus("ready", null, "private-prompt", true, true, true));

        assertThat(service.query("tenant", "actor", "session").nextTurnAllowed()).isTrue();
        verify(harness).inspectRecovery("tenant", "session", "private-prompt");
    }

    // 【補足】cold レプリカでの終了済みターンの recheck は、元のプロンプトだけを証明付き後片付けに委ねる（結果確認までは operator_required）。
    @Test
    void aColdTerminalRecheckDelegatesOnlyItsOriginalPromptToProofCheckedCleanup() {
        turn("FAILED", "failure");
        when(harness.recheckRecoveryCleanup("tenant", "session", "private-prompt")).thenReturn(true);
        var recovery = service.recheck("tenant", "actor", "session", "turn");
        assertThat(recovery.state()).isEqualTo("operator_required");
        assertThat(recovery.nextTurnAllowed()).isFalse();
        verify(harness).recheckRecoveryCleanup("tenant", "session", "private-prompt");
        verifyNoInteractions(coordinator);
    }

    // 【補足】後片付けが拒否された（スタブなしで false）場合、ready にもならずドライバーも起こさない。
    @Test
    void aColdCleanupRefusalCannotGrantReadinessOrWakeATurnDriver() {
        turn("FAILED", "failure");
        assertThatThrownBy(() -> service.recheck("tenant", "actor", "session", "turn"))
                .isInstanceOf(ManagedAgentException.class)
                .hasMessage("The original recovery work is not available.");
        assertThat(service.query("tenant", "actor", "session").nextTurnAllowed()).isFalse();
        verify(harness).recheckRecoveryCleanup("tenant", "session", "private-prompt");
        verifyNoInteractions(coordinator);
    }

    // 【補足】後片付け後に元のプロンプトの ready を Harness が明示的に返して初めて ready になる。
    @Test
    void coldCleanupOnlyBecomesReadyAfterAffirmativeOriginalNativeEvidence() {
        turn("FAILED", "failure");
        when(harness.inspectRecovery("tenant", "session", "private-prompt"))
                .thenReturn(null)
                .thenReturn(new RecoveryStatus("ready", null, "private-prompt", true, true, true));
        when(harness.recheckRecoveryCleanup("tenant", "session", "private-prompt")).thenReturn(true);
        var recovery = service.recheck("tenant", "actor", "session", "turn");
        assertThat(recovery.state()).isEqualTo("ready");
        assertThat(recovery.nextTurnAllowed()).isTrue();
        verify(harness).recheckRecoveryCleanup("tenant", "session", "private-prompt");
        verifyNoInteractions(coordinator);
    }

    // 【補足】既に ready のターンへの recheck は何もしない（冪等）。
    @Test
    void aRepeatedRecheckAfterTheOriginalTurnIsReadyHasNoEffect() {
        turn("FAILED", "failure");
        when(harness.inspectRecovery("tenant", "session", "private-prompt"))
                .thenReturn(new RecoveryStatus("ready", null, "private-prompt", true, true, true));
        assertThat(service.recheck("tenant", "actor", "session", "turn").state()).isEqualTo("ready");
        verifyNoInteractions(coordinator);
        verify(harness, never()).recheckRecoveryCleanup(anyString(), anyString(), anyString());
    }

    // 【補足】recheck 中にドライバー（coordinator または cleanup）とターン確定が競合するケースを、ラッチで処理を止めて再現する:
    //   1. recheck を別スレッドで開始し、ドライバー呼び出しの中で停止させる
    //   2. その間にターン記録を書き換える（確定して ready / 新ターンに変わった / 未確定 / BLOCKED）
    //   3. ドライバーは false を返して再開 → recheck は元の対象を読み直して判定する
    // 期待: ready なら ready を返し、それ以外は「ターンが変わった」/「元の作業が無い」で拒否。新ターンを誤って起こさない。
    @ParameterizedTest
    @CsvSource({"coordinator,CANCELLED,ready", "coordinator,COMPLETED,ready", "cleanup,COMPLETED,ready",
            "coordinator,ACCEPTED,changed", "cleanup,ACCEPTED,changed",
            "coordinator,CANCELLED,unsettled", "coordinator,CANCELLED,blocked"})
    void recheckRevalidatesTheOriginalTargetWhenADriverRacesWithSettlement(
            String driver, String terminalStatus, String outcome) throws Exception {
        boolean cleanup = "cleanup".equals(driver);
        var latest = new AtomicReference<>(turn(cleanup ? "COMPLETED" : "CANCELLING", null));
        var nativeStatus = new AtomicReference<>(new RecoveryStatus(
                cleanup ? "cleanup_pending" : "awaiting_evidence",
                cleanup ? "runtime_cleanup_pending" : "inputs_unsettled", "private-prompt", cleanup, cleanup, false));
        when(store.findLatestTurns("tenant", List.of("session"))).thenAnswer(call -> {
            TurnRecord current = latest.get();
            return Map.of("session", new TurnSummary("session", current.turnId(), current.status(),
                    1, current.completedAt(), current.errorCode()));
        });
        when(store.findTurn("tenant", "session", "turn")).thenAnswer(call -> Optional.of(latest.get()));
        when(store.findTurn("tenant", "session", "new-turn")).thenAnswer(call -> Optional.of(latest.get()));
        when(harness.inspectRecovery("tenant", "session", "private-prompt")).thenAnswer(call -> nativeStatus.get());
        var started = new CountDownLatch(1);
        var finish = new CountDownLatch(1);
        org.mockito.stubbing.Answer<Boolean> refusedAfterSettlement = call -> {
            started.countDown();
            assertThat(finish.await(5, TimeUnit.SECONDS)).isTrue();
            return false;
        };
        if (cleanup) {
            when(harness.recheckRecoveryCleanup("tenant", "session", "private-prompt")).thenAnswer(refusedAfterSettlement);
        } else {
            when(coordinator.recheckRecovery("tenant", "session", "turn")).thenAnswer(refusedAfterSettlement);
        }
        try (var executor = Executors.newSingleThreadExecutor()) {
            try {
                var response = executor.submit(() -> service.recheck("tenant", "actor", "session", "turn"));
                assertThat(started.await(5, TimeUnit.SECONDS)).isTrue();
                latest.set(record("changed".equals(outcome) ? "new-turn" : "turn", terminalStatus, null));
                if ("ready".equals(outcome)) {
                    nativeStatus.set(new RecoveryStatus("ready", null, "private-prompt", true, true, true));
                } else if ("blocked".equals(outcome)) {
                    jdbc.update("UPDATE ma_session_head SET recovery_status = 'BLOCKED_EXECUTION'");
                }
                finish.countDown();
                if ("ready".equals(outcome)) {
                    var recovery = response.get(5, TimeUnit.SECONDS);
                    assertThat(recovery.state()).isEqualTo("ready");
                    assertThat(recovery.turnId()).isEqualTo("turn");
                    assertThat(recovery.nextTurnAllowed()).isTrue();
                } else {
                    assertThatThrownBy(() -> response.get(5, TimeUnit.SECONDS))
                            .hasCauseInstanceOf(ManagedAgentException.class)
                            .hasRootCauseMessage("changed".equals(outcome)
                                    ? "The Session's recovery Turn has changed."
                                    : "The original recovery work is not available.");
                }
            } finally {
                finish.countDown();
            }
        }
        verify(coordinator, never()).recheckRecovery("tenant", "session", "new-turn");
        verify(harness, never()).recheckRecoveryCleanup("tenant", "session", "new-prompt");
        if (!cleanup) {
            verify(harness, never()).recheckRecoveryCleanup("tenant", "session", "private-prompt");
        }
    }

    // 【補足】読み取り権限のない（他テナント・不可視の）セッションは、証拠の読み取り前に拒否される。
    @Test
    void foreignOrInvisibleSessionsNeverReachTheirEvidence() {
        when(sessions.requireReadableSession("foreign", "actor", "session"))
                .thenThrow(new ManagedAgentException(404,
                        "session_not_found", "Not found"));
        assertThatThrownBy(() -> service.query("foreign", "actor", "session"))
                .isInstanceOf(ManagedAgentException.class);
        verifyNoInteractions(harness, coordinator, store);
    }

    // 【補足】指定状態・エラーコードのターン "turn"（プロンプト private-prompt）を最新ターンとしてスタブする。
    private TurnRecord turn(String state, String code) {
        var turn = record("turn", state, code);
        when(store.findLatestTurns("tenant", List.of("session"))).thenReturn(Map.of("session",
                new TurnSummary("session", "turn", state, 1, turn.completedAt(), code)));
        when(store.findTurn("tenant", "session", "turn")).thenReturn(Optional.of(turn));
        return turn;
    }

    // 【補足】受付前に取り消されたターンを作る: ターン記録は CANCELLED・submissionAttempted=false・epoch なし。
    // ma_turn には別の完了済み行を入れておく（セッションには過去の実績がある）。
    private void cancelBeforeAdmission() {
        jdbc.update("INSERT INTO ma_turn VALUES ('tenant', 'session', 'COMPLETED', TRUE, 'epoch')");
        var cancelled = new TurnRecord("tenant", "session", "turn", "private-prompt", List.of(),
                "digest", "CANCELLED", false, null, null, null, null, 0, 0, 0, null,
                null, null, 1, 2, 2L, 1);
        when(store.findLatestTurns("tenant", List.of("session"))).thenReturn(Map.of("session",
                new TurnSummary("session", "turn", "CANCELLED", 1, 2L, null)));
        when(store.findTurn("tenant", "session", "turn")).thenReturn(Optional.of(cancelled));
    }

    // 【補足】テスト用 TurnRecord を作る。"turn" 以外の ID は new-prompt を持つ。実行中の状態なら completedAt は null。
    private static TurnRecord record(String turnId, String state, String code) {
        return new TurnRecord("tenant", "session", turnId, "turn".equals(turnId) ? "private-prompt" : "new-prompt", List.of(),
                "digest", state, true, "epoch", 1L, null, null, 3, 3, 0, 10_000L,
                code, "original diagnostic", 1, 2, active(state) ? null : 2L, 1);
    }

    private static boolean active(String state) {
        return List.of("ACCEPTED", "RUNNING", "CANCELLING").contains(state);
    }
}
