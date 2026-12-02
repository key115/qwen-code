package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector.RecoveryStatus;
import com.alibaba.qwen.code.managedagent.contracts.harness.HostedHarnessRecoveryDeclinedException;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionQueryStore;
import com.alibaba.qwen.code.managedagent.contracts.session.TurnExecutionStore;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.ApiModels.SessionRecovery;
import com.alibaba.qwen.code.managedagent.model.ApiModels.SessionRecoveryActions;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnSummary;
import com.alibaba.qwen.code.managedagent.repository.ManagedSessionStore;
import com.alibaba.qwen.code.managedagent.repository.SessionRecoveryRepository;
import com.alibaba.qwen.code.managedagent.repository.SessionRecoveryRepository.HeadRecovery;
import org.apache.commons.lang3.StringUtils;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Service;

import java.util.List;
import java.util.Set;

@Service
public class SessionRecoveryService {
    private static final Logger LOG = LoggerFactory.getLogger(SessionRecoveryService.class);
    private static final Set<String> ACTIVE = Set.of("ACCEPTED", "RUNNING", "CANCELLING");
    private static final Set<String> TERMINAL = Set.of("COMPLETED", "FAILED", "CANCELLED");
    private static final Set<String> STATES = Set.of("recovering", "awaiting_evidence",
            "cleanup_pending", "ready", "operator_required");
    private final ManagedAgentService sessions;
    private final SessionQueryStore store;
    private final HarnessCoordinator coordinator;
    private final HarnessConnector harness;
    private final SessionRecoveryRepository recovery;
    private final ManagedSessionStore journals;

    public SessionRecoveryService(ManagedAgentService sessions, SessionQueryStore store,
            HarnessCoordinator coordinator, HarnessConnector harness, SessionRecoveryRepository recovery, ManagedSessionStore journals) {
        this.sessions = sessions;
        this.store = store;
        this.coordinator = coordinator;
        this.harness = harness;
        this.recovery = recovery;
        this.journals = journals;
    }

    public SessionRecovery query(String tenantId, String actorId, String sessionId) {
        SessionRecord session = sessions.requireReadableSession(tenantId, actorId, sessionId);
        return inspect(session, actorId, true);
    }

    SessionRecovery projection(SessionRecord session, String actorId) {
        SessionRecovery recovery = inspect(session, actorId, true);
        return "turn_active".equals(recovery.reasonCode()) ? null : recovery;
    }

    public SessionRecovery recheck(String tenantId, String actorId,
            String sessionId, String turnId) {
        SessionRecord session = sessions.requireReadableSession(tenantId, actorId, sessionId);
        sessions.requireRecoveryOperator(session, actorId);
        TurnRecord turn = latest(session);
        if (turn == null || !turn.turnId().equals(turnId)) {
            throw new ManagedAgentException(409,
                    "recovery_target_changed", "The Session's recovery Turn has changed.");
        }
        SessionRecovery recovery = targetRecovery(session, actorId, turnId);
        if ("ready".equals(recovery.state())) {
            return recovery;
        }
        if (!recovery.actions().recheck()) {
            throw new ManagedAgentException(409,
                    "recovery_recheck_unavailable", "This recovery has no existing work to recheck.");
        }
        boolean rechecked;
        if (TERMINAL.contains(turn.status())) {
            if (cancelledBeforeAdmission(turn)) {
                RecoveryStatus evidence = evidence(session, turn);
                rechecked = hasCleanupTarget(evidence)
                        && recheckCleanup(tenantId, sessionId, evidence.promptId());
            } else {
                rechecked = recheckCleanup(tenantId, sessionId, turn.promptId());
            }
        } else {
            rechecked = coordinator.recheckRecovery(tenantId, sessionId, turnId);
            if (!rechecked) {
                recovery = targetRecovery(session, actorId, turnId);
                if ("ready".equals(recovery.state())) {
                    return recovery;
                }
                RecoveryStatus evidence = recovery.actions().recheck() ? evidence(session, turn) : null;
                rechecked = evidence != null && evidence.inputSettled()
                        && "cleanup_pending".equals(evidence.state())
                        && recheckCleanup(tenantId, sessionId, turn.promptId());
            }
        }
        recovery = targetRecovery(session, actorId, turnId);
        if (!rechecked && !"ready".equals(recovery.state())) {
            throw new ManagedAgentException(409,
                    "recovery_recheck_unavailable", "The original recovery work is not available.");
        }
        return recovery;
    }

    // #17543: a cleanup recheck needs a Harness that can open the Session.
    // When none can, say so, instead of failing with an uncoded error or the
    // ineligible-work refusal that never changes.
    // #17543。後処理の再検査には該当 Session を開ける Harness が必要である。該当するものがなければ、
    // その旨を明示し、コードのないエラーや解消しない処理対象外の拒否にはしない。
    private boolean recheckCleanup(String tenantId, String sessionId, String promptId) {
        try {
            return harness.recheckRecoveryCleanup(tenantId, sessionId, promptId);
        } catch (ManagedAgentException refusal) {
            throw refusal;
        } catch (HostedHarnessRecoveryDeclinedException decline) {
            // A typed decline is terminal: the retriable 503 below would
            // invite clients to retry a refusal that never changes.
            // 型で識別できる辞退は終端結果である。後続の再試行可能な 503 では、結果の変わらない拒否を
            // クライアントに再試行させてしまう。
            throw new ManagedAgentException(409, HostedHarnessRecoveryDeclinedException.CODE,
                    "The Hosted Harness declined this recovery cleanup: " + decline.getReason(),
                    decline);
        } catch (RuntimeException unavailable) {
            // The API maps a ManagedAgentException without logging its cause.
            // API は ManagedAgentException の原因をログに出さずに応答へ変換する。
            LOG.warn("Managed recovery cleanup recheck unavailable tenant={} session={}",
                    tenantId, sessionId, unavailable);
            throw new ManagedAgentException(503, "recovery_runtime_unavailable",
                    "No Hosted Harness can open this Session to recheck its recovery.", unavailable);
        }
    }

    private SessionRecovery targetRecovery(SessionRecord session, String actorId, String turnId) {
        SessionRecord current = sessions.requireReadableSession(session.tenantId(), actorId, session.sessionId());
        SessionRecovery recovery = inspect(current, actorId, false);
        if (!turnId.equals(recovery.turnId())) {
            throw new ManagedAgentException(409,
                    "recovery_target_changed", "The Session's recovery Turn has changed.");
        }
        return recovery;
    }

    private SessionRecovery inspect(SessionRecord session, String actorId, boolean publicView) {
        TurnRecord turn = latest(session);
        boolean operator = operator(session, actorId);
        boolean active = turn != null && ACTIVE.contains(turn.status());
        boolean cancel = operator && active && !"CANCELLING".equals(turn.status());
        List<HeadRecovery> heads = recovery.heads(session.tenantId(), session.sessionId());
        if (!"ACTIVE".equals(session.status())) {
            return view("operator_required", "session_not_active", turn, false, false, false);
        }
        if (heads.isEmpty() && (session.harnessBootId() != null || session.harnessEventEpoch() != null)) {
            return view("operator_required", "recovery_evidence_unavailable", turn, false, false, cancel);
        }
        if (!heads.isEmpty() && !"READY".equals(heads.getFirst().state())) {
            String reason = heads.getFirst().reasonCode();
            return view("operator_required", reason == null ? "recovery_blocked" : reason,
                    turn, false, false, cancel);
        }
        boolean localCancellation = cancelledBeforeAdmission(turn);
        boolean initial = turn == null || localCancellation
                && recovery.nonInitialTurns(session.tenantId(), session.sessionId()) == 0;
        if (initial && (heads.isEmpty() || journals.hasPristineInitialJournal(session.tenantId(),
                session.sessionId(), session.workspace() == null ? null : session.workspace().getWorkspaceId()))) {
            return view("ready", "ready", turn, true, false, false);
        }
        if (active && !recoveryIntent(turn)) {
            return view("recovering", "turn_active", turn, false, false, cancel);
        }
        // An active Turn's view follows durable control-plane state on every
        // replica, for clients and for the operator recheck alike: live Harness
        // evidence exists only on the owning replica, so reading it here would
        // let a warm replica answer what a cold one refuses (P6). `inspect()`
        // returns above this line for every public active-Turn view anyway.
        // 稼働中の Turn のビューは、通常のクライアントでも運用者の再検査でも、どのレプリカでも永続化され
        // た制御プレーン状態に従う。稼働中の Harness の証拠は所有レプリカにしかなく、ここで使うと
        // ウォームなレプリカが答える内容をコールドなレプリカが拒否する（P6）。公開の稼働中 Turn
        // のビューについては、inspect() はすべてここより前に戻る。
        if (active) {
            boolean recheck = operator && recheckIntent(turn);
            if (recovery.hasNativeTerminal(session.tenantId(), session.sessionId(), turn.turnId())) {
                return view("recovering", "turn_settlement_pending", turn, false, recheck, cancel);
            }
            return view("awaiting_evidence", "recovery_evidence_unavailable", turn, false, recheck, cancel);
        }
        // The persistent suspension proof (docs/design/2026-11-18-managed-
        // suspension-recovery-view.md): the view follows durable state, never
        // the presence or absence of a Harness cache entry. A sealed head is
        // necessary but NOT sufficient — a load that refuses also closes the
        // writer it just acquired, leaving the same sealed, released,
        // current-projection head. So `ready` additionally requires the wake
        // projection to have proved this exact revision carries no pending
        // input, and no durable obligation to survive. Anything less falls
        // through to the evidence-driven arms below, which stay conservative.
        // 中断状態の永続的な証明（docs/design/2026-11-18-managed-suspension-recovery-view.md）。
        // ビューは Harness のキャッシュエントリーの有無ではなく永続状態に従う。封印済みヘッドは必要だが
        // 十分ではない。読み込みを拒否した場合にも取得直後の書き込み主体を閉じるので、同じく封印済み・
        // 解放済みで投影が最新のヘッドになる。ready にはさらに、このリビジョンに保留入力がないことを
        // ウェイク投影が証明し、かつ引き継ぐべき永続的な責務がないことを要する。それ以外は後続の保守的な
        // 証拠ベースの分岐へ進む。
        HeadRecovery head = heads.isEmpty() ? null : heads.getFirst();
        if (!active && head != null && "SEALED".equals(head.journalState())) {
            boolean projectionCurrent = head.activationHeadRevision() != null
                    && head.activationHeadRevision().equals(head.journalRevision());
            if (!projectionCurrent) {
                return view("awaiting_evidence", "activation_projection_lagging",
                        turn, false, false, cancel);
            }
            boolean wakeProven = !head.wakePending()
                    && head.wakeHeadRevision() != null
                    && head.wakeHeadRevision().equals(head.journalRevision());
            // A clean suspension stamped this revision after proving every
            // pending wake input unattempted (docs/design/2026-11-19-managed-
            // control-plane-wake-seal-stamp.md §3.3). Any acquisition clears
            // the stamp, so a refused load's seal never inherits it.
            // 正常な中断で、このリビジョンのすべての保留ウェイク入力が未試行であると確認してから印を付けた
            // （docs/design/2026-11-19-managed-control-plane-wake-seal-stamp.md の3.3節）。
            // 取得のたびに印を消すので、拒否された読み込みで行った封印が前の印を引き継ぐことはない。
            boolean sealStamped = head.journalRevision() != null
                    && head.journalRevision().equals(head.wakeSealRevision());
            // A suspension that certified its background holds may leave a
            // live projected run and an owed cleanup behind: those ARE the
            // certified work, and the pull plus the next drain-only load
            // converge them. A parked wake-started Turn's own owed cleanup is
            // certified the same way: it has no Turn row, and the wake scan
            // resumes it at its due time. Only the seal at this exact revision
            // proves either.
            // バックグラウンドで保持する作業を認定した中断では、実行中の投影された実行や未完了の後処理が残
            // っていてよい。それらこそが認定した対象で、プルと次の排出専用ロードで整合させる。
            // ウェイクから始まり保留となった Turn 自身の未完了後処理も同じ方法で認定する。Turn
            // 行は持たず、期限になるとウェイク走査が再開する。どちらも、この正確なリビジョンの封印だけが
            // 証明になる。
            boolean holdsCertified = sealStamped
                    && (head.wakeSealBackground() || head.wakeSealParkedWake());
            if ("released".equals(head.activationPhase()) && (wakeProven || sealStamped)
                    && !recovery.hasUnsettledWork(session.tenantId(), session.sessionId(),
                            holdsCertified)) {
                return view("ready", "ready", turn, true, false, false);
            }
        }
        RecoveryStatus evidence = evidence(session, turn);
        boolean unattached = evidence == null && publicView
                && harness.cachedRecoveryAttachment(session.tenantId(), session.sessionId()) == null;
        if (unattached) {
            evidence = unattachedEvidence(session, turn);
        }
        // #17538: without live evidence, only the exact native terminal and a
        // live head with no outstanding work can prove readiness. An unreadable
        // attachment or an invalid observer response cannot use this fallback.
        // #17538。稼働中の証拠がなければ、所定のネイティブ終端と未完了作業のない生きたヘッドだけが準備
        // 完了を証明できる。接続が読めない場合やオブザーバーの応答が不正な場合にはこの代替判定を使わ
        // ない。
        if (evidence == null && turn != null && head != null
                && "ACTIVE".equals(head.journalState())
                && harness.cachedRecoveryAttachment(session.tenantId(), session.sessionId()) == null
                && recovery.hasNativeTerminal(session.tenantId(), session.sessionId(), turn.turnId())
                && !recovery.hasUnsettledWork(session.tenantId(), session.sessionId())) {
            return view("ready", "ready", turn, true, false, false);
        }
        if (evidence == null || "recovery_evidence_unavailable".equals(evidence.reasonCode())) {
            return view("operator_required",
                    "recovery_evidence_unavailable", turn, false,
                    operator && (recheckIntent(turn)
                            || turn != null && TERMINAL.contains(turn.status()) && !localCancellation), cancel);
        }
        if ("ready".equals(evidence.state()) && evidence.nextTurnAllowed() && evidence.inputSettled()
                && evidence.continuationReady()) {
            return view("ready", "ready", turn, true, false, false);
        }
        // An active Turn returned from the durable branch above, so the
        // evidence-driven arms below only see settled Turns, where a Harness
        // `ready` without an allowed next turn reads as awaiting evidence.
        // アクティブな Turn は上の永続状態の分岐で戻る。以下の証拠ベースの分岐が見るのは確定済みの Turn
        // だけであり、Harness の ready に次の Turn の許可が伴わなければ証拠待ちと読む。
        String state = evidence.state() != null && STATES.contains(evidence.state())
                ? evidence.state() : "awaiting_evidence";
        if ("ready".equals(state)) {
            state = "awaiting_evidence";
        }
        boolean cleanup = evidence.inputSettled() && "cleanup_pending".equals(state);
        boolean recheck = operator && !"operator_required".equals(state)
                && (recheckIntent(turn) || cleanup && (!localCancellation || !unattached && hasCleanupTarget(evidence)));
        if (!evidence.inputSettled() && !cleanup) {
            state = "operator_required";
            recheck = false;
        }
        return view(state, "turn_active".equals(evidence.reasonCode()) ? "harness_work_active"
                        : evidence.reasonCode() == null ? "inputs_unsettled" : evidence.reasonCode(),
                turn, false, recheck, cancel);
    }

    private RecoveryStatus evidence(SessionRecord session, TurnRecord turn) {
        String target = recoveryPrompt(turn);
        try {
            RecoveryStatus status = harness.inspectRecovery(session.tenantId(), session.sessionId(), target);
            return status == null || target == null || target.equals(status.promptId()) ? status : null;
        } catch (RuntimeException unavailable) {
            return null;
        }
    }

    private RecoveryStatus unattachedEvidence(SessionRecord session, TurnRecord turn) {
        String target = recoveryPrompt(turn);
        try {
            RecoveryStatus status = harness.inspectUnattachedRecovery(session, target);
            if (status == null || target == null || target.equals(status.promptId())) {
                return status;
            }
        } catch (RuntimeException unavailable) {
            // An unreadable response is not proof that the Session is absent.
            // 応答が読み取れないだけでは、Session が存在しないとは証明できない。
        }
        return new RecoveryStatus("awaiting_evidence", "recovery_evidence_unavailable", target, false, false, false);
    }

    private static String recoveryPrompt(TurnRecord turn) {
        // A null target lets the Harness name its last accepted input, even
        // when it is this Turn's own prompt: a withdrawn submission mark
        // does not prove non-admission (R10-4).
        // 対象を null にすると、この Turn 自身のプロンプトも含め、Harness が最後に受理した入力を返せる。
        // 送信の印が取り消されたことは未受理の証明にならない（R10-4）。
        return turn == null || cancelledBeforeAdmission(turn) ? null : turn.promptId();
    }

    private static boolean hasCleanupTarget(RecoveryStatus evidence) {
        return evidence != null && "cleanup_pending".equals(evidence.state())
                && evidence.inputSettled() && evidence.continuationReady()
                && StringUtils.isNotBlank(evidence.promptId());
    }

    private static boolean cancelledBeforeAdmission(TurnRecord turn) {
        return turn != null && "CANCELLED".equals(turn.status())
                && !turn.submissionAttempted() && turn.harnessEventEpoch() == null;
    }

    private TurnRecord latest(SessionRecord session) {
        TurnSummary latest = store.findLatestTurns(session.tenantId(),
                List.of(session.sessionId())).get(session.sessionId());
        return latest == null ? null : store.findTurn(session.tenantId(),
                session.sessionId(), latest.turnId()).orElseThrow(() ->
                        new ManagedAgentException(503,
                                "recovery_evidence_unavailable", "The recovery evidence is unavailable."));
    }

    private boolean operator(SessionRecord session, String actorId) {
        try {
            sessions.requireRecoveryOperator(session, actorId);
            return "ACTIVE".equals(session.status());
        } catch (ManagedAgentException forbidden) {
            return false;
        }
    }

    private static boolean recoveryIntent(TurnRecord turn) {
        return turn != null && ACTIVE.contains(turn.status())
                && ("CANCELLING".equals(turn.status())
                        || TurnExecutionStore.HARNESS_RECOVERY_BLOCKED.equals(turn.errorCode())
                        || TurnExecutionStore.RUNTIME_RECOVERY_BLOCKED.equals(turn.errorCode())
                        || TurnExecutionStore.WORKFLOW_RECOVERY_BLOCKED.equals(turn.errorCode()));
    }

    private static boolean recheckIntent(TurnRecord turn) {
        return turn != null && ACTIVE.contains(turn.status())
                && ("CANCELLING".equals(turn.status())
                        || TurnExecutionStore.RUNTIME_RECOVERY_BLOCKED.equals(turn.errorCode()));
    }

    private static SessionRecovery view(String state, String reason, TurnRecord turn,
            boolean nextTurnAllowed, boolean recheck, boolean cancel) {
        return new SessionRecovery(state, reason, turn == null ? null : turn.turnId(),
                nextTurnAllowed, new SessionRecoveryActions(recheck, cancel, !nextTurnAllowed),
                recheck && turn != null && ACTIVE.contains(turn.status()) ? turn.retryAfter() : null);
    }
}
