package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionLifecycleStore.CwdChangeOutcome;
import com.alibaba.qwen.code.managedagent.contracts.workspace.RuntimeWarmer;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessCapabilityFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessGenerationFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessHttpFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessMutationUnknownFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessProtocolFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessSettleAnsweredFailure;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationAdmission;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationKind;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationTarget;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.repository.ChildResultRelayStore;
import com.alibaba.qwen.code.managedagent.repository.ChildWorkspaceStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedSessionStore;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceExecutionStore;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceLifecycleStore;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.managedagent.workspace.ChildLifecycleAdmissions;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerOperations;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.annotation.PreDestroy;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;

import java.time.Clock;
import java.time.Duration;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CompletionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Delivers admitted close, delete and cwd-change operations. An
 * operation admitted on an active Session closes it in the Hosted
 * Harness and waits until no Harness holds the Session's journal
 * writer; a close or delete then drains the Session's Runtime
 * binding and completes. A failed attempt is retried with the
 * dispatch backoff; once the retry budget is spent the operation
 * reaches a terminal failure that keeps the failure code and leaves
 * the Session in its pending status, rather than retrying forever
 * or certifying a settle that never happened. The budget counts
 * only attempts that could have made progress; three conditions keep
 * waiting instead, and their attempts stay budget-exempt: a live
 * journal writer while the failure is still retryable (the close
 * can still succeed once the writer stops; past the budget the
 * wait is published as recovery_blocked with the
 * session_close_writer_live code), a generation error from
 * Java's stale view of a restarted Harness (the close can still
 * succeed once this replica refreshes; past the budget that wait
 * is published as recovery_blocked with the
 * hosted_harness_generation_mismatch code), and the daemon's own
 * recovery or busy refusal while it settles a previous prompt —
 * hosted_lifecycle_recovery_required for its cleanup debt and
 * hosted_turn_active while a turn, MCP call or hook is still
 * draining (past the budget that wait is published as
 * recovery_blocked with the refusal's own code). A cwd change is
 * settled without Harness or worker involvement — a read-only mount probe
 * and one revision-CAS commit. A structural probe refusal or a
 * moved fact is a terminal failure that is never retried; a
 * momentary probe failure retries through the same dispatch
 * backoff, bounded at {@link #CWD_CHANGE_ATTEMPT_BUDGET} attempts —
 * a fault that outlives the budget settles with the typed terminal
 * failure instead of wedging the Session behind the admission
 * barriers forever, and a refusal that exhausts it leaves the
 * Session unchanged and executable.
 *
 * 受付済みの終了・削除・作業ディレクトリ変更を届ける。アクティブなセッションで受け付けた操作は
 * Hosted Harness 上でセッションを閉じ、どの Harness もセッションのジャーナル書き込み権を持た
 * なくなるまで待つ。終了または削除では続いてランタイムのバインディングを排出して完了する。
 * 試行に失敗すればディスパッチのバックオフで再試行し、予算を使い切れば失敗コードを保持して終端と
 * し、セッションは保留状態のままにする。進展し得た試行だけを予算に算入する。三つの待機条件は対象
 * 外である。再試行可能な失敗で書き込み主体が生存中なら、その終了後にクローズできるため待ち、
 * 予算超過後は session_close_writer_live 付きの recovery_blocked として公開する。再起動した
 * Harness の世代を Java がまだ更新していない場合も、レプリカが最新世代を取得すれば終了できるので
 * 待ち、超過後は hosted_harness_generation_mismatch 付きの recovery_blocked とする。
 * デーモンが以前のプロンプトを確定中なら、残っている後片付けは
 * hosted_lifecycle_recovery_required、ターン、MCP 呼び出し、フックの終了待ちは
 * hosted_turn_active であり、超過後はそれぞれの拒否コードを付けた recovery_blocked とする。
 * 作業ディレクトリの変更は Harness もワーカーも介さず、読み取り専用のマウント検査とリビジョンの
 * CAS による 1 回のコミットで確定する。構造上の拒否や前提の変化は再試行せず終端の失敗とし、
 * 一時的な検査の失敗は同じバックオフで CWD_CHANGE_ATTEMPT_BUDGET 回まで再試行する。
 * 長引けば明示的な型の失敗で確定し、受付が永久に塞がれないようにする。拒否で上限に達した場合も
 * セッションは変わらず実行できる。
 */
@Component
public class SessionLifecycleCoordinator {
    private static final Logger LOG = LoggerFactory.getLogger(
            SessionLifecycleCoordinator.class);
    private static final int SCAN_LIMIT = 50;
    // A transient cwd-probe refusal re-arms through the capped dispatch
    // backoff, but only this many times: a fault lasting past the budget
    // (a retired NFS/FUSE export, a re-pointed mount) is permanent for the
    // caller, and only database surgery could free a Session the scan kept
    // re-arming. Greater than one by contract — the first retry's success
    // is the documented transient case.
    // 作業ディレクトリの検査が一時的に拒否された場合、待機時間に上限のあるディスパッチのバックオフで、
    // ここに定めた回数だけ再試行する。廃止済みの NFS/FUSE エクスポートや参照先の変わったマウントなど、
    // 予算を超えて続く障害は呼び出し元から見て恒久的である。走査が再試行を設定し続ければ、データベース
    // を直接修復しない限りそのセッションを解放できない。初回の再試行で成功するケースが仕様にあるため、
    // この値は 1 より大きい必要がある。
    private static final int CWD_CHANGE_ATTEMPT_BUDGET = 8;
    // A settle that reached the Harness — the answered close, or the durable
    // effects receipt — is never recorded as one that did not, so the steps
    // that remain (the completion write, the workspace close) cannot join
    // the settle's own terminal arm. They still cannot wait forever: a
    // fault that outlives this larger multiple of the operation budget is
    // permanent for the caller, and the operation then terminates with
    // session_close_completion_unsettled, which says exactly what stayed
    // unsettled, instead of wedging the Session behind the open-operation
    // barrier forever (review round 9, R9-4).
    // クローズ応答または永続化済みの効果の受領記録によって Harness に届いたと分かる確定処理を、
    // 未到達とは記録しない。残る完了の書き込みやワークスペース終了を、確定処理自体が未到達の終端経路に
    // 含めない。ただし無限には待てないため、操作予算のより大きな所定倍数を超えた障害は、呼び出し元から
    // 見て恒久的として扱う。未確定なのが完了部分であることを示す session_close_completion_unsettled
    // で操作を終了し、開いた操作がセッションを永遠に塞がないようにする（レビュー第 9 回 R9-4）。
    private static final int SETTLED_COMPLETION_BUDGET_FACTOR = 4;
    // The daemon refuses a lifecycle phase while it is still busy with the
    // previous prompt, closing its resident Session, or out of cold-open
    // admission slots. These clear through the daemon's own work, not by
    // anything the caller changes, so none is a permanent hook refusal or
    // spends the close's retry budget; past the budget the wait is
    // published as recovery_blocked with its own code.
    // 直前のプロンプトを処理中、常駐セッションを終了中、またはコールドオープン用の受付枠に空きがない
    // 間、デーモンはライフサイクル段階への移行を拒否する。どれもデーモン自身の処理で解消されるため、
    // 恒久的なフック拒否として扱わず、終了処理の再試行予算も使わない。予算を超えたら固有コード付きの
    // recovery_blocked として待機を公開する。
    private static final Set<String> SELF_CLEARING_DAEMON_REFUSALS =
            Set.of("hosted_lifecycle_recovery_required", "hosted_turn_active",
                    "hosted_session_closing", "hosted_session_open_busy");
    private final AgentStateStore store;
    private WorkspaceLifecycleStore lifecycle;
    private SessionResourceGcWakeup resourceGcWakeup;

    @Autowired(required = false)
    public void setSessionResourceGcWakeup(SessionResourceGcWakeup wakeup) {
        this.resourceGcWakeup = wakeup;
    }

    @Autowired(required = false)
    public void setWorkspaceLifecycleStore(WorkspaceLifecycleStore lifecycle) {
        this.lifecycle = lifecycle;
    }

    @Autowired(required = false)
    public void setClientFilesRelay(ObjectProvider<ClientFilesRelayService> clientFilesRelay) {
        this.clientFilesRelay = clientFilesRelay;
    }

    public boolean supportsWorkspaceLifecycle() {
        return supportsWorkspaceLifecycle("hosted-workspace-files/1");
    }

    public boolean supportsWorkspaceLifecycle(String profile) {
        return (WorkspaceToolProfiles.isExternal(profile)
                ? runtimeWarmer.supportsWorkspaceClose(profile) : runtimeWarmer.supportsWorkspaceClose()) && harness.supportsLifecycle(profile);
    }

    public boolean supportsWorkspaceLifecycle(SessionRecord session) {
        return session.workspace() != null && RuntimeWarmer.supportsClose(runtimeWarmer, session.workspace())
                && (WorkspaceToolProfiles.isExternal(session.toolProfile())
                        ? harness.supportsSavedLifecycle(session.toolProfile()) : harness.supportsLifecycle(session.toolProfile()));
    }

    private final ManagedSessionStore sessionStore;
    private final HarnessConnector harness;
    private final RuntimeWarmer runtimeWarmer;
    private final ChildResultRelayStore childScopes;
    private final ObjectMapper objectMapper;
    private final ChildLifecycleAdmissions childCloses;
    private final ManagedAgentService sessions;
    private final ChildWorkspaceStore childWorkspaces;
    private final ObjectProvider<RuntimeBrokerOperations> brokerProviders;
    // Lazy provider: the relay service depends on ManagedAgentService, so a
    // constructor parameter here could form a cycle. Used to close the
    // client-files binding when the harness detaches or the Session closes.
    // Setter-injected (like setWorkspaceLifecycleStore) so tests can install a
    // fake; unset means the teardown is a no-op rather than a swallowed NPE.
    // 依存関係を遅延取得する。中継サービスは ManagedAgentService に依存するため、
    // ここでコンストラクターに渡すと循環し得る。Harness の切断またはセッションの終了時に、
    // クライアントファイルのバインディングを閉じるために使う。setWorkspaceLifecycleStore
    // と同様のセッター注入なのでテストでは代役を設定できる。未設定時の後片付けは何もせず、NPE
    // を握りつぶす動作ではない。
    private ObjectProvider<ClientFilesRelayService> clientFilesRelay;
    private final ExecutorService executor;
    private final Clock clock;
    private final Duration leaseDuration;
    private final Duration retryInitialDelay;
    private final Duration retryMaxDelay;
    private final int maxOperationRetries;
    private final LeaseRenewalRunner runner =
            new LeaseRenewalRunner("session-lifecycle-renewal");
    private final String owner = runner.owner();

    @PreDestroy
    void stopRenewals() {
        runner.close();
    }

    // The harness-local client-files catalog is gone once the harness detaches
    // or the Session closes; close the control-plane binding so the panel stops
    // reporting a registration the model can no longer use. Best-effort: a
    // relay failure must not wedge the lifecycle.
    // Harness を切断するかセッションを終了すると Harness ローカルのクライアントファイルのカタログは
    // 消える。制御プレーン側のバインディングも閉じ、モデルが使えない登録をパネルが表示し続けないように
    // する。可能な限り処理するが、中継の失敗でライフサイクルを止めない。
    private void closeClientFilesBinding(OperationRecord operation) {
        if (clientFilesRelay == null) {
            return;
        }
        try {
            clientFilesRelay.ifAvailable(relay ->
                    relay.closeForSession(operation.tenantId(), operation.sessionId()));
        } catch (RuntimeException failure) {
            // Best-effort: a relay failure must not wedge the lifecycle, but it
            // must be diagnosable — the binding then lingers until binding-ttl.
            // 中継に失敗してもライフサイクルは止めない。ただし、その場合バインディングは binding-ttl
            // が切れるまで残るため、原因を診断できるようにする。
            LOG.warn("Client files binding teardown failed tenant={} session={}",
                    operation.tenantId(), operation.sessionId(), failure);
        }
    }

    static final Set<String> SETTLED_SESSION_STATES =
            Set.of("CLOSED", "ARCHIVED", "DELETED");

    public SessionLifecycleCoordinator(AgentStateStore store,
            ManagedSessionStore sessionStore, HarnessConnector harness,
            RuntimeWarmer runtimeWarmer, ChildResultRelayStore childScopes,
            ObjectMapper objectMapper,
            ChildLifecycleAdmissions childCloses,
            ManagedAgentService sessions,
            ObjectProvider<RuntimeBrokerOperations> brokerProviders,
            ExecutorService executor,
            Clock clock, ManagedAgentSettings properties) {
        this(store, sessionStore, harness, runtimeWarmer, childScopes,
                objectMapper, childCloses, sessions, brokerProviders,
                executor, clock, properties, null);
    }

    @Autowired
    public SessionLifecycleCoordinator(AgentStateStore store,
            ManagedSessionStore sessionStore, HarnessConnector harness,
            RuntimeWarmer runtimeWarmer, ChildResultRelayStore childScopes,
            @Qualifier("managedAgentObjectMapper") ObjectMapper objectMapper,
            ChildLifecycleAdmissions childCloses,
            ManagedAgentService sessions,
            ObjectProvider<RuntimeBrokerOperations> brokerProviders,
            @Qualifier("managedAgentExecutor") ExecutorService executor,
            @Qualifier("managedAgentClock") Clock clock, ManagedAgentSettings properties,
            ChildWorkspaceStore childWorkspaces) {
        this.childWorkspaces = childWorkspaces;
        this.store = store;
        this.sessionStore = sessionStore;
        this.harness = harness;
        this.runtimeWarmer = runtimeWarmer;
        this.childScopes = childScopes;
        this.objectMapper = objectMapper;
        this.childCloses = childCloses;
        this.sessions = sessions;
        this.brokerProviders = brokerProviders;
        this.executor = executor;
        this.clock = clock;
        this.leaseDuration = properties.getDispatch().getLeaseDuration();
        this.retryInitialDelay = properties.getDispatch()
                .getRetryInitialDelay();
        this.retryMaxDelay = properties.getDispatch().getRetryMaxDelay();
        this.maxOperationRetries = properties.getDispatch()
                .getMaxOperationRetries();
    }

    public void dispatch(String tenantId, String sessionId,
            String operationId) {
        runner.dispatchOnce(
                executor,
                LeaseRenewalRunner.scopedKey(tenantId, sessionId, operationId),
                () -> deliver(tenantId, sessionId, operationId));
    }

    @Scheduled(scheduler = "managedAgentScheduler", fixedDelayString =
            "${qwen.managed-agent.dispatch.scan-delay:1s}")
    public void recoverOperations() {
        for (OperationTarget target : store.findDeliverableOperations(
                clock.millis(), SCAN_LIMIT)) {
            dispatch(target.tenantId(), target.sessionId(),
                    target.operationId());
        }
    }

    private void deliver(String tenantId, String sessionId,
            String operationId) {
        OperationRecord claimed = store.claimOperation(tenantId, sessionId,
                operationId, owner, leaseDuration).orElse(null);
        if (claimed == null) {
            return;
        }
        long period = LeaseRenewalRunner.renewalPeriodMillis(leaseDuration);
        LeaseRenewalRunner.RenewalHandle renewal;
        try {
            renewal = runner.startFixedDelay(
                    period,
                    () -> store.renewLifecycleOperation(tenantId, sessionId,
                            operationId, owner, claimed.claimGeneration(),
                            leaseDuration),
                    ignored -> {});
        } catch (RejectedExecutionException stopped) {
            // The coordinator is shutting down; the claim's lease lets the
            // recovery scan re-drive this operation after restart, once a
            // scan tick has room under its page limit.
            // コーディネーターを停止中。この処理権のリースがあるため、再起動後に復旧走査の 1 回分のページ
            // 上限に余裕ができれば、この操作を再開できる。
            LOG.warn("Managed Session operation abandoned at shutdown;"
                            + " the lease re-drives it when a recovery scan"
                            + " tick has room under its page limit"
                            + " tenant={} session={} operation={} leaseMs={}",
                    tenantId, sessionId, operationId,
                    leaseDuration.toMillis());
            return;
        }
        Boolean harnessConfirmed = null;
        // settle() reports its irreversible Harness-facing step out of band:
        // a settle that asked the Harness to stop but threw later must not
        // be recorded as one that never happened (review round 7, R7-2).
        // settle() は Harness に対する不可逆な段階を、通常の戻り値とは別経路で通知する。Harness
        // に停止を要求してから例外になった試行を、確定処理が一度も起きなかったとは記録しない（レビュー
        // 第 7 回 R7-2）。
        var harnessSettled =
                new AtomicBoolean(false);
        try {
            if (claimed.kind() == OperationKind.CWD_CHANGE) {
                settleCwdChange(claimed);
                return;
            }
            harnessConfirmed = settle(claimed, harnessSettled);
            if (!renewal.isLive()) {
                return;
            }
            if (!store.completeOperation(tenantId, sessionId, operationId,
                    owner, claimed.claimGeneration(), harnessConfirmed)) {
                LOG.warn("Managed Session operation was claimed by another"
                                + " worker tenant={} session={} operation={}",
                        tenantId, sessionId, operationId);
            } else if (claimed.kind() == OperationKind.DELETE && resourceGcWakeup != null) {
                try {
                    resourceGcWakeup.retired(tenantId, sessionId);
                } catch (RuntimeException failure) {
                    LOG.warn("Session resource collection wakeup failed tenant={} session={}",
                            tenantId, sessionId, failure);
                }
            }
        } catch (RuntimeException error) {
            // A capability digest mismatch lands here too: nothing may be
            // completed honestly (completing unconfirmed would flip the
            // session while skipping the drain and record a clean row),
            // and the mismatch is permanent, so its attempts consume the
            // budget and the terminal record keeps the mismatch code.
            // 機能のダイジェスト不一致もこの経路に来る。未確認のまま完了とすれば、排出を飛ばしてセッション
            // の状態を変え、問題のない行を記録してしまうため、何も完了にはできない。不一致は恒久的なので
            // 試行を予算に算入し、終端の記録に不一致コードを残す。
            long delay = HarnessCoordinator.retryDelay(retryInitialDelay,
                    retryMaxDelay, claimed.attemptCount());
            Throwable cause = error;
            while (cause.getCause() != null && cause instanceof CompletionException) {
                cause = cause.getCause();
            }
            // A blocked close waits on a fact only an operator or the
            // original worker can change; it keeps its failure code through
            // every attempt and through the terminal record.
            // ブロックされたクローズは、運用者か元のワーカーしか変更できない事実を待っている。
            // すべての試行と終端の記録で固有の失敗コードを維持する。
            String blocked = null;
            String daemonWaitCode = null;
            String failureCode = "session_lifecycle_delivery_failed";
            if (cause instanceof HarnessCapabilityFailure mismatch) {
                failureCode = mismatch.getCode();
            } else if (cause instanceof HarnessProtocolFailure) {
                failureCode = "hosted_harness_protocol_error";
            } else if (cause instanceof RuntimeBrokerException brokerError) {
                failureCode = brokerError.getCode();
                if (brokerError.getCode().startsWith("workspace_lifecycle")
                        || "runtime_admission_closed".equals(brokerError.getCode())
                        || "workspace_close_execution_unsettled".equals(brokerError.getCode())) {
                    blocked = brokerError.getCode();
                } else if ("workspace_close_identity_unverified".equals(brokerError.getCode())
                        || "runtime_broker_recovery_blocked".equals(brokerError.getCode())) {
                    blocked = "workspace_close_identity_unverified";
                }
            }
            if (cause instanceof ManagedAgentException apiError
                    && (apiError.getCode().startsWith("workspace_lifecycle") || apiError.getCode().startsWith("workspace_close"))) {
                blocked = apiError.getCode();
            }
            if ((cause instanceof HarnessHttpFailure
                    || cause instanceof HarnessMutationUnknownFailure)
                    && operationIsLifecycle(claimed)) {
                String refusal = daemonRefusalCode(cause);
                if (refusal != null
                        && SELF_CLEARING_DAEMON_REFUSALS.contains(refusal)) {
                    daemonWaitCode = refusal;
                } else {
                    // A wedged teardown keeps its own code too: the close
                    // reconciles under this operation's authority or an
                    // operator takes over, and the generic hooks code
                    // would name a debt the Session does not have.
                    // 行き詰まった後片付けにも固有のコードを残す。この操作の権限でクローズを照合するか、
                    // 運用者が引き継ぐ必要がある。一般的なフックのコードでは、セッションが負っていない処理を
                    // 示してしまう。
                    blocked = cause instanceof HarnessHttpFailure httpError
                            && httpError.getErrorCode() != null
                            && (httpError.getErrorCode().startsWith("workspace_lifecycle") || httpError.getErrorCode().startsWith("workspace_close")
                                    || "runtime_admission_closed".equals(httpError.getErrorCode())
                                    || "hosted_session_teardown_blocked".equals(httpError.getErrorCode()))
                            ? httpError.getErrorCode() : "workspace_lifecycle_hooks_unsettled";
                }
            }
            if (claimed.kind() != OperationKind.CWD_CHANGE && cause instanceof RuntimeException wait
                    && HarnessCoordinator.isPoolWait(wait)) {
                blocked = null;
                daemonWaitCode = wait instanceof ManagedAgentException apiError
                        ? apiError.getCode() : ((HarnessHttpFailure) wait).getErrorCode();
            }
            if (blocked != null) {
                failureCode = blocked;
            }
            // Three settle outcomes wait on a condition the retry itself or
            // an operator can still change, so the budget must not
            // terminate them and their attempts must not consume it: a live
            // journal writer while the failure is still retryable (the
            // close can still succeed once the writer stops — a permanent
            // refusal thrown before the Harness was asked to stop would
            // otherwise wait on its own writer lease forever), a
            // generation error from Java's stale view of a restarted
            // Harness — the connector adopts the new generation on that
            // signal (G3), so the next attempt renegotiates and the close
            // can still succeed; only a Harness that restarts between every
            // attempt keeps the wait alive — and the daemon's recovery or
            // busy refusal while it settles the previous prompt, which
            // clears through its own work rather than by this retry
            // changing anything. All three reschedule through the
            // budget-exempt baseline, and past the budget all three are
            // published as recovery_blocked with their own code: an
            // unbounded wait has
            // to stay visible, because none of these rows is otherwise
            // distinguishable from a healthy pending retry.
            // A cwd change never reaches settle(): the close-specific
            // waits (live writer, stale boot) and the terminal budget arm
            // are not its semantics — its rethrown probe refusal takes the
            // plain reschedule below, bounded by CWD_CHANGE_ATTEMPT_BUDGET
            // inside settleCwdChange.
            // 三つの確定結果は、再試行や運用者によってなお変わり得る条件を待つため、予算を消費せず、
            // 予算で打ち切らない。第一は、失敗が再試行可能でジャーナル書き込み主体が生存している場合で
            // ある。書き込みが止まれば終了できる。Harness に停止を依頼する前の恒久的な拒否まで含めると、
            // 自身の書き込みリースを永久に待つことになる。第二は、再起動した Harness に対する Java
            // 側の情報が古いことによる世代エラー。コネクターがこれを受けて新世代を採用する（G3）ため、
            // 次の試行で再交渉して終了できる。毎回の試行の間に再起動し続ける場合だけ待機が続く。
            // 第三は、デーモンが以前のプロンプトを確定する間の復旧中・処理中による拒否で、デーモン自身の
            // 作業で解消される。いずれも予算免除の基準で再スケジュールし、予算を超えたらそれぞれのコード
            // 付きで recovery_blocked として公開する。上限のない待機は、そうしなければ通常の再試行待ちと
            // 区別できない。作業ディレクトリの変更は settle() を通らない。生存中の書き込み主体や古い起動
            // 世代といったクローズ固有の待機、予算超過時の終端経路は適用せず、再送出した検査の拒否を以下で
            // 通常どおり再スケジュールし、settleCwdChange 内の CWD_CHANGE_ATTEMPT_BUDGET で制限する。
            boolean cwdChange = claimed.kind() == OperationKind.CWD_CHANGE;
            // The writer is consulted on the fact, not behind the failure's
            // retryability: a permanent refusal thrown before the Harness
            // was asked to stop leaves the writer live, and the terminal arm
            // below must not release the Runtime binding under it even
            // though such a refusal is never a writer wait (review round 7,
            // R7-3). Only the exemption accounting keeps the conjunction.
            // 書き込み主体の有無は再試行可能かどうかとは独立に、事実として照会する。Harness に停止を依頼
            // する前の恒久的な拒否では書き込み主体が生存している。その拒否自体は書き込み待ちではないが、
            // 以下の終端経路でその足元のランタイムバインディングを解放してはならない（レビュー第 7 回
            // R7-3）。両条件を同時に要求するのは予算免除の計算だけである。
            boolean writerLive = !cwdChange && writerStillLive(claimed);
            boolean exemptWait = writerLive && retryable(cause);
            boolean staleBoot =
                    cause instanceof HarnessGenerationFailure;
            // The budget bounds every settle outcome that could have made
            // progress, blocked or not, and the terminal record keeps the
            // cause instead of certifying a completion that never settled.
            // A settle that DID reach the Harness — the answered close or
            // the durable effects receipt — is never recorded as one that
            // did not: the steps that remain get the larger settled budget,
            // and past it the terminal record carries
            // session_close_completion_unsettled, which says exactly what
            // stayed unsettled, instead of certifying the opposite or
            // retrying forever behind the open-operation barrier (review
            // round 7, R7-2; round 9, R9-4).
            // ブロックされたかを問わず、進展し得た確定結果すべてに予算を適用する。実際には成立しなかった
            // 完了を認定せず、終端には原因を記録する。クローズへの応答や効果の永続的な受領記録があり、
            // Harness に確定処理が届いた事実は覆さない。残る段階には到達済みの場合の大きな予算を使い、
            // それでも超えたときは何が未確定かを示す session_close_completion_unsettled を残す。
            // 逆の結果を認定したり、開いた操作に塞がれたまま永久に再試行したりしない（レビュー第 7 回
            // R7-2、第 9 回 R9-4）。
            boolean settleReachedHarness = harnessSettled.get();
            long adjustedAttempts =
                    claimed.attemptCount() - claimed.budgetExemptAttempt();
            boolean budgetSpent = settleReachedHarness
                    ? adjustedAttempts >= (long) maxOperationRetries
                            * SETTLED_COMPLETION_BUDGET_FACTOR
                    : adjustedAttempts >= maxOperationRetries;
            if (!cwdChange && budgetSpent && renewal.isLive() && !exemptWait
                    && !staleBoot && daemonWaitCode == null) {
                String terminalCode = settleReachedHarness
                        ? "session_close_completion_unsettled" : failureCode;
                if (writerLive) {
                    // Nothing is terminated and nothing is released under a
                    // live journal writer: the terminal record would stand
                    // while the release it owes never ran, stranded behind a
                    // row nothing re-drives (review round 9, R7-3). Publish
                    // the wait instead — budget-exempt, re-driven by the
                    // recovery scan, readable as recovery_blocked with the
                    // refusal's own code; once the writer stops the terminal
                    // arm fires for real.
                    // ジャーナル書き込み主体が生存する間は終端にせず、何も解放しない。終端行が残ると、
                    // 必要な解放をしないまま再処理されなくなるためである（レビュー第 9 回 R7-3）。
                    // 予算免除の待機として公開し、拒否コード付きの recovery_blocked として読み取れるようにし
                    // て、復旧走査で再処理する。書き込み主体が止まった後で終端経路が実際に動く。
                    LOG.warn("Managed Session operation waits on a live"
                                    + " journal writer tenant={} session={}"
                                    + " operation={} code={}",
                            tenantId, sessionId, operationId, failureCode);
                    store.blockLifecycleOperation(tenantId, sessionId,
                            operationId, owner, claimed.claimGeneration(),
                            failureCode,
                            Math.addExact(clock.millis(), delay), true);
                    return;
                }
                LOG.error("Managed Session operation exhausted retries"
                                + " tenant={} session={} operation={}"
                                + " attempts={}",
                        tenantId, sessionId, operationId,
                        claimed.attemptCount(), error);
                // The Runtime binding is still released best-effort, along
                // settle()'s routing: a session whose operation is terminal
                // must not stay warmable. A bound Session this replica
                // cannot verify releases nothing — closing its workspace
                // without the original worker's stop verified is what the
                // blocked code exists to refuse — and a delete of an
                // already closed Session makes zero calls, as settle() does.
                // A live journal writer never reaches here: the published
                // wait above already returned (review round 9, R7-3).
                // 操作が終端になったセッションを再び準備できる状態で残さないよう、settle() と同じ分岐
                // に従って可能な限りランタイムバインディングを解放する。このレプリカで確認できないバインド
                // 済みセッションは何も解放しない。元のワーカーの停止を確認せずワークスペースを閉じること
                // こそ、ブロックのコードが拒否する挙動である。すでに閉じたセッションの削除は settle()
                // と同様に呼び出し 0 回となる。書き込み主体が生存する場合は上の待機公開で戻っており、
                // ここに来ない（レビュー第 9 回 R7-3）。
                try {
                    var session = store.requireSession(tenantId, sessionId);
                    boolean bound = session.workspace() != null;
                    if (bound && closedSessionDeletion(claimed)) {
                        // The completed CLOSE is the cleanup authority.
                        // 完了済みの CLOSE が後片付けの権限の根拠となる。
                    } else if (bound) {
                        if (RuntimeWarmer.supportsClose(runtimeWarmer, session.workspace())) {
                            if (!operationIsLifecycle(claimed)) {
                                runtimeWarmer.requestWorkspaceClose(tenantId,
                                        sessionId);
                            }
                            // A v1 operation never takes the v0 drain route:
                            // requestHarnessDrain would flip the fence row to
                            // DRAINING without the lifecycle store's claim
                            // checks. The close below proceeds only when the
                            // settle path already flipped the fence to
                            // DRAINING — a fence still LIFECYCLE_ONLY refuses
                            // it, and failOperation's terminal write below
                            // clears the dead operation's claim on the mirror
                            // without minting that authorization (R5-5).
                            // v1 の操作では v0 の排出経路を使わない。requestHarnessDrain はライフサイクルストアの
                            // 処理権を確認せず、フェンス行を DRAINING に変えるためである。以下のクローズは確定経路
                            // ですでに DRAINING へ移った場合にだけ進む。まだ LIFECYCLE_ONLY なら拒否され、以下の
                            // failOperation による終端の書き込みは、新しい許可を発行せずにミラー上の終了済み操作の
                            // 処理権を消去する（R5-5）。
                            runtimeWarmer.closeWorkspace(tenantId, sessionId)
                                    .toCompletableFuture().join();
                        }
                    } else {
                        runtimeWarmer.drain(sessionId).toCompletableFuture()
                                .join();
                    }
                } catch (RuntimeException drainError) {
                    LOG.warn("Managed Session operation drain failed"
                                    + " tenant={} session={} operation={}"
                                    + " failure={}",
                            tenantId, sessionId, operationId,
                            drainError.getMessage());
                }
                try {
                    if (!store.failOperation(tenantId, sessionId,
                            operationId, owner, claimed.claimGeneration(),
                            terminalCode)) {
                        LOG.warn("Managed Session operation was claimed by"
                                        + " another worker tenant={}"
                                        + " session={} operation={}",
                                tenantId, sessionId, operationId);
                    }
                } catch (RuntimeException writeError) {
                    // The terminal record itself failed: reschedule rather
                    // than leave the operation wedged on a spent lease. A
                    // blocked code keeps the BLOCKED reschedule — the
                    // recovery scan re-drives every blocked lifecycle shape;
                    // every other shape goes back to PENDING, which is
                    // always re-driven.
                    // 終端の記録自体が失敗した。失効したリース上に操作を取り残さず、再スケジュールする。
                    // ブロックを示すコードなら BLOCKED として再スケジュールし、復旧走査がそのすべての
                    // ライフサイクル形式を再処理する。それ以外は、必ず再処理される PENDING に戻す。
                    LOG.warn("Managed Session operation terminal record"
                                    + " failed; rescheduling tenant={}"
                                    + " session={} operation={} failure={}",
                            tenantId, sessionId, operationId,
                            writeError.getMessage());
                    if (renewal.isLive()) {
                        if (blocked != null) {
                            store.blockLifecycleOperation(tenantId, sessionId,
                                    operationId, owner,
                                    claimed.claimGeneration(), blocked,
                                    Math.addExact(clock.millis(), delay));
                        } else {
                            store.retryOperation(tenantId, sessionId,
                                    operationId, owner,
                                    claimed.claimGeneration(),
                                    Math.addExact(clock.millis(), delay));
                        }
                    }
                }
                return;
            }
            if (renewal.isLive() && blocked != null) {
                store.blockLifecycleOperation(tenantId, sessionId, operationId, owner,
                        claimed.claimGeneration(), blocked, Math.addExact(clock.millis(), delay),
                        exemptWait || staleBoot);
            } else if (renewal.isLive() && exemptWait && !staleBoot
                    && claimed.attemptCount() >= maxOperationRetries) {
                // Past the budget the writer wait is published: the row reads
                // recovery_blocked with its code rather than a healthy
                // pending retry, and the recovery scan still re-drives it —
                // the wait itself stays unbounded. A generation error wins
                // the overlap: the live writer it surfaces beside is the old
                // boot's unexpired lease, which the close does not wait on
                // once this replica adopts the new generation, so the code
                // names the wait that actually bounds the close (review
                // R1-30).
                // 予算を超えたら書き込み待ちを公開する。通常の再試行待ちと区別できるよう、行は固有コード付き
                // の recovery_blocked になり、復旧走査で引き続き再処理する。待機自体には上限を設けない。
                // 世代エラーと重なれば世代エラーを優先する。同時に見えている生存中の書き込み主体は以前の起動
                // 世代の未失効リースであり、このレプリカが新しい世代を採用すればクローズはそのリースを待た
                // ない。コードには実際にクローズを制約する待機の種類を示す（レビュー R1-30）。
                store.blockLifecycleOperation(tenantId, sessionId,
                        operationId, owner, claimed.claimGeneration(),
                        "session_close_writer_live",
                        Math.addExact(clock.millis(), delay), true);
            } else if (renewal.isLive() && !cwdChange && staleBoot
                    && claimed.attemptCount() >= maxOperationRetries) {
                // The stale-view wait outlasts the budget only while the
                // Harness keeps restarting between attempts — each
                // generation error makes the connector adopt the live
                // generation, so a single restart costs one attempt — so
                // past the budget it is published the same way rather than
                // reading as a healthy pending retry. The recovery scan
                // still re-drives it, so the wait itself stays unbounded.
                // 古い世代情報による待機が予算を超えるのは、Harness が試行のたびに再起動し続ける場合だけで
                // ある。世代エラーのたびにコネクターが現在の世代を採用するため、1 回の再起動で必要なのは 1
                // 試行である。予算超過後は通常の再試行待ちに見えないよう同じ方法で公開する。
                // 復旧走査が再処理するので、待機自体に上限はない。
                store.blockLifecycleOperation(tenantId, sessionId,
                        operationId, owner, claimed.claimGeneration(),
                        "hosted_harness_generation_mismatch",
                        Math.addExact(clock.millis(), delay), true);
            } else if (renewal.isLive() && daemonWaitCode != null
                    && claimed.attemptCount() >= maxOperationRetries) {
                // The daemon's wait is published the same way: the row
                // reads recovery_blocked with the refusal's own code and
                // the recovery scan still re-drives it, so the close resumes
                // once the daemon has settled the work it owed.
                // デーモン側の待機も同様に、拒否固有のコード付きの recovery_blocked として行に公開する。
                // 復旧走査が引き続き再処理し、デーモンが残りの作業を確定すればクローズを再開できる。
                store.blockLifecycleOperation(tenantId, sessionId,
                        operationId, owner, claimed.claimGeneration(),
                        daemonWaitCode,
                        Math.addExact(clock.millis(), delay), true);
            } else if (renewal.isLive() && (exemptWait || staleBoot || daemonWaitCode != null)) {
                store.retryOperation(tenantId, sessionId, operationId, owner,
                        claimed.claimGeneration(),
                        Math.addExact(clock.millis(), delay), true);
            } else if (renewal.isLive()) {
                store.retryOperation(tenantId, sessionId, operationId, owner,
                        claimed.claimGeneration(), Math.addExact(clock.millis(), delay));
            }
            LOG.warn("Managed Session operation will retry tenant={}"
                            + " session={} operation={} retry={} delayMs={}"
                            + " failure={} {}",
                    tenantId, sessionId, operationId,
                    claimed.attemptCount() + 1, delay,
                    error.getClass().getSimpleName(), error.getMessage(),
                    error);
        } finally {
            renewal.close();
        }
    }

    // A permanent refusal is a verdict a writer stop cannot change, so it
    // never keys the writer wait: a non-retryable broker conflict, and the
    // daemon's own negotiation refusals — a capability digest mismatch and a
    // protocol error recur on every attempt until an operator realigns the
    // versions, and both are thrown before the Harness is asked to stop.
    // The two whitelisted codes are the whole writer-wait family:
    // workspace_lifecycle_writer_active is settle()'s own writer check, and
    // managed_session_writer_active is the retention retirement a delete of
    // a closed Session runs inside completeOperation; each is raised under
    // exactly the predicate hasLiveWriter reads, and writerLive stays gated
    // on a fresh writerStillLive(claimed) check regardless.
    // 恒久的な拒否は書き込み停止で変わらないため、書き込み待ちの条件にしない。対象は再試行できない
    // ブローカーの競合と、デーモン自身の交渉上の拒否である。機能ダイジェストの不一致とプロトコルエラー
    // は、運用者がバージョンをそろえるまで毎回発生し、どちらも Harness に停止を要求する前に送出さ
    // れる。書き込み待ちに該当するコードは二つだけ。workspace_lifecycle_writer_active は settle()
    // 自身の検査、managed_session_writer_active は閉じたセッションの削除で completeOperation
    // 内から行う保持データの廃止処理を示す。どちらも hasLiveWriter が読む条件と同一の条件で発生する。
    // いずれにせよ writerLive は、改めて行う writerStillLive(claimed) の検査を必要とする。
    private static boolean retryable(Throwable cause) {
        if (cause instanceof ManagedAgentException apiError
                && (apiError.getStatus() >= 400 && apiError.getStatus() < 500)) {
            return "workspace_lifecycle_writer_active".equals(apiError.getCode())
                    || "managed_session_writer_active".equals(apiError.getCode());
        }
        if (cause instanceof HarnessCapabilityFailure
                || cause instanceof HarnessProtocolFailure) {
            return false;
        }
        return !(cause instanceof RuntimeBrokerException brokerError)
                || brokerError.isRetryable();
    }

    // A live journal writer blocks every delivered shape — settle()'s writer
    // check on an ACTIVE Session, and the retention retirement a delete of a
    // closed Session runs inside completeOperation — and in both cases the
    // operation can still succeed once that writer stops, so the budget never
    // terminates it. The gate keys on the writer itself, not on the status
    // the operation was admitted on. A check that itself fails is treated as
    // live rather than recorded as a failure.
    // ジャーナル書き込み主体が生存していれば、ACTIVE セッション上の settle() での検査も、
    // 閉じたセッションの削除時に completeOperation 内で行う保持データの廃止もブロックされる。
    // どちらも書き込み停止後に成功し得るので予算では打ち切らない。判定に使うのは書き込み主体自身で
    // あり、操作を受け付けた時点のステータスではない。検査自体に失敗した場合も失敗を記録せず、
    // 生存中として扱う。
    private boolean writerStillLive(OperationRecord operation) {
        try {
            return sessionStore.hasLiveWriter(operation.tenantId(),
                    operation.sessionId());
        } catch (RuntimeException error) {
            LOG.warn("Managed Session operation could not check the journal"
                            + " writer tenant={} session={} operation={}"
                            + " failure={}",
                    operation.tenantId(), operation.sessionId(),
                    operation.operationId(), error.getMessage());
            return true;
        }
    }

    // A delete of an already closed or archived bound Session makes zero
    // Runtime calls: the completed CLOSE is the cleanup authority, so the
    // settlement stays independent of revoked mounts. Both settle() and the
    // terminal arm honour this shape.
    // すでに閉じた、またはアーカイブ済みのバインド済みセッションを削除する際、ランタイム呼び出しは 0
    // 回である。完了済みの CLOSE が後片付けの根拠となるため、取り消されたマウントに依存せずに確定
    // できる。settle() と終端経路の双方がこの条件を守る。
    private boolean closedSessionDeletion(OperationRecord operation) {
        return operation.kind() == OperationKind.DELETE
                && ("CLOSED".equals(operation.sessionStatusBefore())
                        || "ARCHIVED".equals(operation.sessionStatusBefore()));
    }

    private static boolean operationIsLifecycle(OperationRecord operation) {
        return WorkspaceToolProfiles.lifecycleProtocol(operation.lifecycleProtocolVersion());
    }

    // The SDK wraps a daemon refusal in MutationOutcomeUnknownException once
    // the non-idempotent request may have been delivered, so the wire code
    // is read from the cause chain rather than the thrown type alone.
    // SDK は、冪等でない要求が届いた可能性のある段階でのデーモンの拒否を
    // MutationOutcomeUnknownException で包む。そのため通信上のコードは、送出された例外の型だけでなく
    // 原因例外の連鎖から読み取る。
    private static String daemonRefusalCode(Throwable failure) {
        for (Throwable cause = failure; cause != null;
                cause = cause.getCause()) {
            if (cause instanceof HarnessHttpFailure httpError) {
                return httpError.getErrorCode();
            }
        }
        return null;
    }

    // A cwd change settles without Harness or worker involvement: the probe
    // is read-only, and the commit transaction re-checks every fact it
    // depends on, so a reclaim can rerun this branch idempotently.
    // 作業ディレクトリ変更の確定に Harness やワーカーは関与しない。検査は読み取り専用で、
    // コミットトランザクションで依存する事実をすべて再検査するため、処理権を再取得してもこの経路を冪等
    // に再実行できる。
    private void settleCwdChange(OperationRecord operation) {
        String tenantId = operation.tenantId();
        String sessionId = operation.sessionId();
        String operationId = operation.operationId();
        var session = store.requireSession(tenantId, sessionId);
        try {
            if (session.workspace() == null) {
                throw WorkspaceExecutionStore.unavailable();
            }
            runtimeWarmer.verifyWorkspaceCwdTarget(session.workspace(),
                    operation.targetCwdRelative());
        } catch (RuntimeBrokerException error) {
            // A transient probe failure is not the verdict the terminal
            // refusal promises: hand it to the delivery machine's retry
            // (capped in delay, bounded in count) instead of writing a
            // permanent failure — until the budget runs out, at which point
            // the typed terminal failure is exactly its verdict.
            // 一時的な検査失敗は、終端の拒否が意味する確定的な判定ではない。恒久的な失敗を書き込まず、
            // 待機時間にも試行回数にも上限がある配信側の再試行に委ねる。予算を使い切った時点で初めて、
            // 型で区別した終端の失敗がこの判定に合致する。
            if (error.isRetryable()) {
                if (operation.attemptCount() + 1
                        >= CWD_CHANGE_ATTEMPT_BUDGET) {
                    if (store.failCwdChangeOperation(tenantId, sessionId,
                            operationId, owner, operation.claimGeneration(),
                            error.getCode())) {
                        LOG.info("Managed Session cwd change failed after"
                                        + " the probe budget tenant={}"
                                        + " session={} operation={} code={}",
                                tenantId, sessionId, operationId,
                                error.getCode(), error);
                    }
                    return;
                }
                LOG.info("Managed Session cwd change probe deferred"
                                + " tenant={} session={} operation={}"
                                + " code={} {}", tenantId, sessionId,
                        operationId, error.getCode(),
                        error.getMessage(), error);
                throw error;
            }
            if (store.failCwdChangeOperation(tenantId, sessionId, operationId,
                    owner, operation.claimGeneration(), error.getCode())) {
                LOG.info("Managed Session cwd change refused tenant={}"
                                + " session={} operation={} code={}"
                                + " failure={} {}", tenantId, sessionId,
                        operationId, error.getCode(),
                        error.getClass().getSimpleName(), error.getMessage());
            } else {
                LOG.warn("Managed Session cwd change refusal lost its lease"
                                + " tenant={} session={} operation={} code={}",
                        tenantId, sessionId, operationId, error.getCode());
            }
            return;
        }
        CwdChangeOutcome outcome = store.completeCwdChangeOperation(
                tenantId, sessionId, operationId, owner,
                operation.claimGeneration());
        if (outcome == null) {
            LOG.warn("Managed Session operation was claimed by another"
                            + " worker tenant={} session={} operation={}",
                    tenantId, sessionId, operationId);
        } else if (!outcome.completed()) {
            LOG.info("Managed Session cwd change failed tenant={}"
                            + " session={} operation={} failure={}",
                    tenantId, sessionId, operationId, outcome.failureCode());
        }
    }

    // Returns whether the Harness that held the Session acknowledged closing
    // it. A Harness that never held it, or that replaced the one that did,
    // answers too, but its answer confirms nothing about the Session.
    // セッションを保持していた Harness がその終了に応答したかどうかを返す。保持したことのない Harness
    // や保持者の後継 Harness も応答するが、その応答から対象セッションの状態を確認することはできない。
    private boolean settle(OperationRecord operation,
            AtomicBoolean harnessSettled) {
        if (operation.lifecycleProtocolVersion() < 0 || operation.lifecycleProtocolVersion() > 2) {
            throw WorkspaceLifecycleStore.blocked("workspace_lifecycle_protocol_unavailable");
        }
        boolean harnessConfirmed = false;
        var session = store.requireSession(operation.tenantId(), operation.sessionId());
        boolean bound = session.workspace() != null;
        if (bound && closedSessionDeletion(operation)) {
            return false;
        }
        if (operation.kind() == OperationKind.CLOSE
                || operation.kind() == OperationKind.DELETE) {
            cascadeChildScopes(operation);
        }
        if (bound && operationIsLifecycle(operation)) {
            if (lifecycle == null || !RuntimeWarmer.supportsClose(runtimeWarmer, session.workspace())) {
                throw WorkspaceLifecycleStore.blocked("workspace_close_identity_unverified");
            }
            lifecycle.requireSettledExecutions(operation);
            JsonNode effects = lifecycle.recoverEffects(operation);
            if (effects == null) {
                if (!(WorkspaceToolProfiles.isExternal(session.toolProfile())
                        ? harness.supportsSavedLifecycle(session.toolProfile()) : harness.supportsLifecycle(session.toolProfile()))) {
                    throw WorkspaceLifecycleStore.blocked("workspace_lifecycle_protocol_unavailable");
                }
                try {
                    effects = harness.settleLifecycle(operation);
                } catch (HarnessSettleAnsweredFailure answered) {
                    // The Harness answered the settle but Java could not
                    // process the receipt — the latch still sets: a later
                    // failure of this attempt is not "the settle never
                    // happened" (review round 11, R7-2). A pre-send
                    // HarnessProtocolFailure (e.g. the protocol-1 refusal)
                    // never carries the marker and stays unlatched.
                    // Harness は確定処理に応答したが Java が受領記録を処理できなかった場合でも、到達済みの印を
                    // セットする。同じ試行で後から失敗しても、確定の要求が届かなかったことにはならない
                    // （レビュー第 11 回 R7-2）。プロトコル 1 の拒否など送信前の HarnessProtocolFailure
                    // にはこの印がなく、到達済みにはならない。
                    harnessSettled.set(true);
                    throw answered;
                }
                // The Harness was asked to stop and answered: even when the
                // receipt write below refuses, the settle did reach the
                // Harness and a later failure of this attempt is not "the
                // settle never happened" (review round 9, R7-2).
                // Harness に停止を要求して応答を得た。以下の受領記録の書き込みが拒否されても、確定処理は
                // Harness に届いている。同じ試行で後から失敗しても、その要求が届かなかったことにはならない
                // （レビュー第 9 回 R7-2）。
                harnessSettled.set(true);
                lifecycle.saveEffects(operation, effects);
            } else {
                // A receipt a prior attempt saved from the Harness is
                // durable proof it reached the Harness; a neverInitialized
                // receipt was synthesized and persisted by the store itself
                // for a Session the Harness never booted, with zero Harness
                // contact (review round 11, R11-2), and a storeSynthesized
                // one is the store's own journal-derived build for a booted
                // Session whose settle likewise never reached the Harness
                // (review round 14, R14-2).
                // 以前の試行で保存した Harness からの受領記録は、確定処理が届いた永続的な証拠となる。
                // neverInitialized の受領記録は、Harness が起動しなかったセッションのためにストア自身が
                // 作成・永続化したもので、Harness との通信は 0 回である（レビュー第 11 回 R11-2）。
                // storeSynthesized は、起動済みだが同じく確定の要求が Harness に届かなかったセッション
                // について、ストア自身がジャーナルから生成した記録である（レビュー第 14 回 R14-2）。
                harnessSettled.set(!effects.path("neverInitialized").asBoolean(false)
                        && !effects.path("storeSynthesized").asBoolean(false));
            }
            if (operation.lifecycleProtocolVersion() == 2
                    && !effects.path("neverInitialized").asBoolean()) {
                String profile = session.toolProfile();
                try {
                    harness.prepareLifecycleResources(operation);
                    if (WorkspaceToolProfiles.isPublicShell(profile)) {
                        var authority = WorkspaceLifecycleStore.authority(operation);
                        if (store.hasMcpServers(session)) {
                            runtimeWarmer.prepareWorkspaceResources(operation.tenantId(), operation.sessionId(), authority)
                                    .toCompletableFuture().join();
                        } else {
                            runtimeWarmer.drainWorkspaceResources(operation.tenantId(), operation.sessionId(), authority)
                                    .toCompletableFuture().join();
                        }
                    }
                    harness.settleLifecycleResources(operation);
                    runtimeWarmer.drainWorkspaceResources(operation.tenantId(), operation.sessionId(),
                            WorkspaceLifecycleStore.authority(operation))
                            .toCompletableFuture().join();
                } catch (RuntimeException unsettled) {
                    if (!(unsettled instanceof HarnessFailure)
                            || unsettled instanceof HarnessGenerationFailure) {
                        throw unsettled;
                    }
                    if (unsettled instanceof HarnessHttpFailure http
                            && (http.getErrorCode() != null && (http.getErrorCode().startsWith("workspace_lifecycle_claim")
                                    || http.getErrorCode().startsWith("workspace_lifecycle_authorization")
                                    || http.getErrorCode().startsWith("workspace_close")
                                            && !(WorkspaceToolProfiles.MCP.equals(profile)
                                                    && "workspace_close_identity_unverified".equals(http.getErrorCode()))
                                    || "runtime_admission_closed".equals(http.getErrorCode())))) {
                        throw unsettled;
                    }
                    if (WorkspaceToolProfiles.MCP.equals(profile)) {
                        runtimeWarmer.recoverStoppedWorkspaceResources(operation.tenantId(), operation.sessionId(),
                                WorkspaceLifecycleStore.authority(operation))
                                .toCompletableFuture().join();
                    } else {
                        throw WorkspaceLifecycleStore.blocked("workspace_lifecycle_resources_unsettled");
                    }
                }
            }
            if (operation.lifecycleProtocolVersion() == 2) {
                lifecycle.verifyOutputContents(operation);
                lifecycle.verifyResources(operation);
            }
            harness.detachLifecycle(operation);
            if (sessionStore.hasLiveWriter(operation.tenantId(), operation.sessionId())) {
                throw WorkspaceLifecycleStore.blocked("workspace_lifecycle_writer_active");
            }
            // Only tear the binding down once the detach is actually proceeding:
            // a live writer means the Session was not detached, and closing the
            // registration here would destroy a live client-files binding.
            // バインディングを解体するのは切断が実際に進む段階に限る。書き込み主体の生存はセッションがまだ
            // 切断されていないことを示し、ここで登録を閉じれば有効なクライアントファイルのバインディングを
            // 破棄してしまう。
            closeClientFilesBinding(operation);
            runtimeWarmer.closeWorkspace(operation.tenantId(), operation.sessionId()).toCompletableFuture().join();
            return true;
        }
        if (bound) {
            if (!RuntimeWarmer.supportsClose(runtimeWarmer, session.workspace())) {
                throw new RuntimeBrokerException(409,
                        "workspace_close_identity_unverified", "This instance cannot verify the original worker stop", false);
            }
            runtimeWarmer.requestWorkspaceClose(operation.tenantId(), operation.sessionId());
        }
        if ("ACTIVE".equals(operation.sessionStatusBefore())) {
            String holder = store.requireSession(operation.tenantId(),
                    operation.sessionId()).harnessBootId();
            if (harness.isAvailable()) {
                String answered = harness.closeSession(operation);
                // The Harness was asked and answered: even when another
                // server's Harness replied (confirming nothing about the
                // Session), the close was delivered — a later failure of
                // this attempt is not "the settle never happened".
                // Harness に要求して応答を得た。別サーバーの Harness が返した応答でセッションについて何も
                // 確認できない場合でも、クローズ要求自体は届いた。この試行の後続の失敗は、確定の要求が届か
                // なかったことを意味しない。
                harnessSettled.set(true);
                harnessConfirmed = holder != null && holder.equals(answered);
            } else if (holder != null && !bound) {
                throw new IllegalStateException(
                        "The Hosted Harness is required to close the Session");
            }
            // Only the Harness that holds the Session releases its writer;
            // another server's Harness answers without holding it, and a
            // restarted one leaves the old lease to expire.
            // セッションを保持する Harness だけがその書き込み権を解放する。別サーバーの Harness
            // は保持していなくても応答し、再起動した Harness は古いリースの自然失効を待つ。
            if (sessionStore.hasLiveWriter(operation.tenantId(),
                    operation.sessionId())) {
                throw new IllegalStateException(
                        "A Harness still holds the Session's journal writer");
            }
            // A harness that merely answered the close (possibly another
            // server's) does not prove the Session closed; only tear the binding
            // down once the live-writer gate confirms the close is proceeding,
            // so a refused close cannot destroy a live client-files registration.
            // 単にクローズに応答した Harness は別サーバーのものかもしれず、それだけではセッションの終了は
            // 証明できない。生存中の書き込み主体を調べる判定で終了処理の進行を確認してからバインディングを
            // 解体する。拒否されたクローズによって有効なクライアントファイル登録を破棄しないためである。
            closeClientFilesBinding(operation);
        }
        if (bound) {
            runtimeWarmer.closeWorkspace(operation.tenantId(), operation.sessionId()).toCompletableFuture().join();
        } else {
            runtimeWarmer.drain(operation.sessionId()).toCompletableFuture().join();
        }
        return harnessConfirmed;
    }

    /** A child run body's dispatch facts, as the record proves them. （子実行の記録本体によって裏付けられたディスパッチの事実。） */
    private record ScopeEvidence(String childSessionId, String dispatchId,
            String runtimeBindingId, String runtimeGeneration) {
    }

    private static String jsonText(JsonNode node) {
        return node == null || node.isNull() ? null : node.asText();
    }

    /**
     * #13753 I2: a worktree child's Workspace is discarded with it. The
     * request is durable and runs once the child Session is closed, so the
     * parent's close never waits for the discard to run; a refusal meaning
     * the row already settled (merged, discarded, a merge already running)
     * owes nothing. False only when the request itself is owed.
     *
     * #13753 I2。worktree を持つ子のワークスペースは子とともに破棄される。破棄要求は永続化され、
     * 子セッションの終了後に実行されるため、親のクローズは破棄の実行を待たない。マージ済み、
     * 破棄済み、マージ進行中など行がすでに処理済みであることを示す拒否なら残る作業はない。
     * 要求自体がまだ必要なときに限り false を返す。
     */
    private boolean discardChildWorkspace(String tenantId, String sessionId,
            String childRunId) {
        if (childWorkspaces == null) {
            return true;
        }
        try {
            if (childWorkspaces.find(tenantId, sessionId, childRunId) == null) {
                return true;
            }
            childWorkspaces.requestFinish(tenantId, sessionId, childRunId,
                    ChildWorkspaceStore.DISCARD,
                    clock.millis());
            return true;
        } catch (ManagedAgentException refused) {
            if (Set.of("child_workspace_conflict",
                    "child_workspace_finishing", "child_workspace_not_found")
                    .contains(refused.getCode())) {
                return true;
            }
            LOG.warn("Managed Session close cascade's child Workspace"
                            + " discard faltered tenant={} session={}"
                            + " childRun={} — debt owed; failure={}",
                    tenantId, sessionId, childRunId, refused.getMessage());
            return false;
        } catch (RuntimeException error) {
            LOG.warn("Managed Session close cascade's child Workspace"
                            + " discard faltered tenant={} session={}"
                            + " childRun={} — debt owed; failure={}",
                    tenantId, sessionId, childRunId, error.getMessage());
            return false;
        }
    }

    /**
     * H4b close cascade (reference design §12): after the admission
     * barriers seal new work and before the Harness closes, every
     * non-terminal child run of the closing Session takes its durable stop
     * request, its child Session closes through its own Session lifecycle —
     * recursively, since each child's own close runs this same step for
     * its children — and its terminal revision commits. A run whose body
     * never learned the child Session id consults the relay ledger and
     * then the committed lineage row, so a child created but not yet
     * attached is still found; such a child's dispatch and attach are
     * replayed from its proven evidence before the settling revision,
     * whose parse requires a valid chain. The physical
     * effect never waits on the parent's journal: a reachable child
     * closes even while its stop-request and terminal revisions falter.
     * Nothing here rewrites an unproven end as cancelled: a child the
     * Harness cannot reach has no settled evidence to record, so the whole
     * close operation re-arms through the dispatch retry with its debt
     * owed, instead of settling on suspicion.
     *
     * H4b の終了の連鎖（参照設計 §12）。新規作業の受付を閉じた後、Harness が終了する前に、
     * 終了対象セッションの終端前の各子実行に停止要求を永続化し、子自身のライフサイクルでセッションを
     * 閉じ、終端リビジョンをコミットする。各子のクローズも自分の子に同じ手順を行うため再帰的になる。
     * 記録本体に子セッション ID が反映されていなければ、中継台帳、次いでコミット済みの系譜行を調べ、
     * 作成済みで未接続の子も見つける。その子のディスパッチと接続は確認済みの証拠から再生し、
     * 正しい遷移の連鎖を必要とする確定リビジョンを記録する。物理的な終了は親のジャーナルを待たず、
     * 停止要求や終端リビジョンの記録が進まなくても到達可能な子を閉じる。実証できない終了をキャンセル
     * 済みに書き換えることはない。Harness が子に届かなければ確定の証拠もないため、推測で終えず、
     * 未完了の作業を残して終了操作全体を再ディスパッチの対象にする。
     */

    private void cascadeChildScopes(OperationRecord operation) {
        String tenantId = operation.tenantId();
        String sessionId = operation.sessionId();
        boolean journalDebt = false;
        for (ChildResultRelayStore.LiveScope scope : childScopes
                .findLiveScopes(tenantId, sessionId)) {
            ScopeEvidence body;
            try {
                String text = childScopes.readResource(tenantId, sessionId,
                        scope.recordResourceId());
                if (text == null) {
                    body = new ScopeEvidence(null, null, null, null);
                } else {
                    JsonNode record = objectMapper.readTree(text);
                    JsonNode run = record.get("run");
                    JsonNode runtime = run == null ? null : run.get(
                            "runtime");
                    body = new ScopeEvidence(
                            jsonText(record.get("childSessionId")),
                            run == null ? null : jsonText(
                                    run.get("dispatchId")),
                            runtime == null ? null : jsonText(
                                    runtime.get("runtimeBindingId")),
                            runtime == null ? null : jsonText(
                                    runtime.get("generation")));
                }
            } catch (Exception error) {
                throw new IllegalStateException(
                        "Child scope evidence is unreadable", error);
            }
            String creationKey = null;
            String childSessionId = body.childSessionId();
            if (childSessionId == null) {
                // The child may exist while its attach revision has not
                // committed (the create→attach window): the relay ledger
                // names the child Session, so an unstarted verdict rests
                // on evidence, never on the body's gap.
                // 作成から接続までの間には、子は存在しても接続リビジョンは未コミットの場合がある。
                // 中継台帳には子セッションが記録されるため、未開始という判定は本体の記録の欠落だけでなく証拠
                // に基づく。
                ChildResultRelayStore.RelayRow ledger = childScopes.find(
                        tenantId, sessionId, scope.childRunId());
                if (ledger != null && ledger.childSessionId() != null) {
                    childSessionId = ledger.childSessionId();
                    creationKey = ledger.creationKey();
                }
                if (childSessionId == null) {
                    // Strongest disproving evidence: creation stamps the
                    // child's own lineage row before the relay records its
                    // answer, so a window where both the body and the
                    // ledger lack the id still identifies the child.
                    // 未開始を否定する最も強い証拠は子自身の系譜行である。作成時、中継が応答を記録する前にこの
                    // 行に刻まれるため、本体と台帳の両方に ID がない期間でも子を特定できる。
                    childSessionId = childScopes.findLineageChild(tenantId,
                            sessionId, scope.childRunId());
                }
            }
            boolean recordReady = body.childSessionId() != null;
            boolean provablyUnstarted = false;
            if (childSessionId != null && !recordReady) {
                // The started call binds evidence, never a lease's
                // memory: a creation key is an attempt id, not a start,
                // and a READY binding's absence says nothing — a retired
                // (RELEASED/LOST) binding still proves the dispatch it
                // once was, and the child Session's own dispatched Turn
                // is proof all by itself (the G3 pair: a submission mark
                // or a harness epoch — a Turn whose admission never
                // landed is a pre-admission failure and proves nothing).
                // A start is proven by the body's committed dispatch
                // facts, by a binding row in ANY state, or by that Turn;
                // with none of the three the never-started pairing is
                // the honest one. The SDK's refusal and transport-
                // ambiguous throws are plain RuntimeExceptions
                // (HarnessHttpFailure,
                // MutationOutcomeUnknownException): a journal-side
                // failure owes its revision, but must never skip the
                // child's own physical close behind it.
                // 開始済みの判定はリースで覚えている状態に頼らず、証拠に結び付ける。作成キーは試行 ID
                // であり、開始を証明しない。READY のバインディングがなくても、RELEASED や LOST の行は過去の
                // ディスパッチを裏付ける。子セッション自身のディスパッチ済みターンも単独で証拠になる。
                // G3 の条件は送信済みの印または Harness の epoch であり、受付に至らなかったターンは受付前の
                // 失敗で何も証明しない。記録本体のコミット済みディスパッチ、任意の状態のバインディング行、
                // そのターンのいずれかが開始の証拠になる。三つともなければ未開始の組み合わせで記録する。
                // SDK の拒否と送達結果不明の例外は通常の RuntimeException（HarnessHttpFailure、
                // MutationOutcomeUnknownException）である。ジャーナル側で失敗してもリビジョンは未記録のまま
                // 必要であり、それを理由に子自身の物理的な終了を飛ばさない。
                RuntimeBindingRecord binding = findBinding(tenantId,
                        childSessionId);
                ChildResultRelayStore.TurnLine childTurn = childScopes
                        .latestTurn(tenantId, childSessionId);
                if (body.runtimeBindingId() == null
                        && body.dispatchId() == null && binding == null
                        && (childTurn == null || !childTurn.dispatched())) {
                    // Nothing to replay and nothing that ever ran: the
                    // only honest read of the create→attach window is
                    // that the creation never attached. The run settles
                    // `started: false` on its evidence, not on a leaded
                    // row re-armed forever on behalf of proof it lacks.
                    // 再生すべきものも、実際に動いたものもない。作成から接続までのこの状況で根拠のある判定は、
                    // 作成されたが一度も接続されなかったというものだけである。存在しない証拠を求めて処理権付き
                    // の行を際限なく再試行させず、証拠に従って started: false で実行を確定する。
                    provablyUnstarted = true;
                } else {
                    try {
                        repairChildRecord(operation, scope.childRunId(),
                                body, childSessionId, creationKey, binding);
                        recordReady = true;
                    } catch (RuntimeException unfixed) {
                        journalDebt = true;
                        LOG.warn("Managed Session close cascade cannot"
                                        + " rebuild a child's record"
                                        + " tenant={} session={}"
                                        + " childRun={} child={} — debt"
                                        + " owed; failure={}",
                                tenantId, sessionId, scope.childRunId(),
                                childSessionId, unfixed.getMessage());
                    }
                }
            }
            boolean stopRequestCommitted = false;
            Map<String, Object> cancel = new LinkedHashMap<>();
            cancel.put("operationId", UUID.randomUUID().toString());
            cancel.put("kind", "cancel");
            cancel.put("childRunId", scope.childRunId());
            try {
                runLifecycleChildOperation(operation, cancel);
                stopRequestCommitted = true;
            } catch (RuntimeException error) {
                journalDebt = true;
                LOG.warn("Managed Session close cascade's stop request"
                                + " faltered tenant={} session={}"
                                + " childRun={} — the child still closes,"
                                + " debt owed; failure={}", tenantId,
                        sessionId, scope.childRunId(), error.getMessage());
            }
            boolean discardOwed = !discardChildWorkspace(tenantId, sessionId,
                    scope.childRunId());
            if (discardOwed) {
                journalDebt = true;
            }
            if (childSessionId != null) {
                String status = childScopes.sessionStatus(tenantId,
                        childSessionId);
                if (status == null
                        || !SETTLED_SESSION_STATES.contains(status)) {
                    // #13875: the stop request above only records intent —
                    // nothing on this path ended the child's work, so the
                    // child close refused on the active Turn and the parent
                    // close re-armed until the Turn's natural end (up to
                    // the Harness Turn deadline). Cancel a live Turn
                    // through the same keyed cancel the relay's stop arm
                    // uses, then owe the re-arm: the child close still
                    // refuses while the Turn runs, so the next pass admits
                    // it once the Turn settled. A replayed cancel is a
                    // no-op, and a Turn that ended naturally keeps its
                    // outcome — the cancel never lands on it. Two guards
                    // keep the stop's own ordering: the stops run only
                    // once the stop request is durable, or a relay that
                    // captured the parent ACTIVE could read the cancelled
                    // Turn as child_failed; and a queued message route
                    // stops before the Turn cancel, whose own load can
                    // start the child's wake pump on those inputs.
                    // #13875。上で書き込んだ停止要求は意図を記録するだけで、子の作業そのものは終わらない。
                    // 以前は稼働中のターンが子のクローズを拒否し、ターンが自然終了するまで（最大で Harness
                    // のターン期限まで）親のクローズを再試行し続けた。中継の停止経路と同じキー付きキャンセルで
                    // 生存中のターンを止め、改めて処理する。ターンの稼働中は子のクローズが引き続き拒否される
                    // が、確定後の次の試行で受け付けられる。キャンセルの再生は何も変更せず、自然終了したターン
                    // には届かないため結果も保たれる。停止順序は二つの条件で守る。停止要求を永続化してから停止
                    // し、親を ACTIVE として読み取った中継がキャンセル済みターンを child_failed と解釈しない
                    // ようにする。また、ターンのキャンセルに伴うロードが待機中の入力に対して子の再開処理を
                    // 始めることがあるため、先にキュー済みのメッセージ経路を停止する。
                    ChildResultRelayStore.TurnLine childTurn =
                            stopRequestCommitted ? childScopes.latestTurn(
                                    tenantId, childSessionId) : null;
                    if (childTurn != null && ("ACCEPTED".equals(
                            childTurn.status())
                            || "RUNNING".equals(childTurn.status())
                            || "CANCELLING".equals(childTurn.status()))) {
                        try {
                            RuntimeException stopFailure = null;
                            if (childScopes.hasSessionMessages(tenantId,
                                    childSessionId)
                                    && childScopes.journalTurns(tenantId,
                                            childSessionId)
                                                    .pendingMessageInputs()
                                            > 0) {
                                Map<String, Object> stop =
                                        new LinkedHashMap<>();
                                stop.put("operationId",
                                        UUID.randomUUID().toString());
                                stop.put("kind", "stop");
                                try {
                                    harness.runMessageOperation(tenantId,
                                            childSessionId, stop);
                                } catch (HarnessHttpFailure error) {
                                    // A child waiting on its recovery,
                                    // closing, or out of cold-open slots
                                    // takes no stop yet: the retry asks
                                    // again, as on the relay's arm.
                                    // 復旧待ち、終了中、またはコールドオープン枠の不足で待っている子は、まだ停止を
                                    // 受け付けない。中継側の経路と同様に再試行で再度要求する。
                                    if (!"hosted_turn_recovery_required"
                                            .equals(error.getErrorCode())
                                            && !"hosted_session_closing"
                                                    .equals(error.getErrorCode())
                                            && !"hosted_session_open_busy"
                                                    .equals(error.getErrorCode())) {
                                        stopFailure = error;
                                    }
                                } catch (RuntimeException error) {
                                    stopFailure = error;
                                }
                            }
                            if (stopFailure != null) {
                                throw stopFailure;
                            }
                            // A CANCELLING Turn owns its outcome: never
                            // re-driven, only looked at again next pass.
                            // CANCELLING のターンは自身の結果を自ら確定する。再実行せず、次の試行で再確認するだけ
                            // である。
                            if (!"CANCELLING".equals(childTurn.status())) {
                                sessions.cancelChildTurn(tenantId, sessionId,
                                        childSessionId, scope.childRunId(),
                                        childTurn.turnId());
                            }
                        } catch (RuntimeException error) {
                            LOG.warn("Managed Session close cascade's"
                                            + " child stop faltered"
                                            + " tenant={} session={}"
                                            + " childRun={} child={} — debt"
                                            + " owed; failure={}",
                                    tenantId, sessionId, scope.childRunId(),
                                    childSessionId, error.getMessage());
                        }
                        journalDebt = true;
                        continue;
                    }
                    // A host that cannot close Workspace Sessions answers
                    // nothing here — the relay's split: the admission
                    // would refuse as `workspace_unavailable`, and one
                    // unclassifiable throw in the delivery retry runs the
                    // parent's operation forever outside the typed gate.
                    // Settle below takes its existing
                    // `workspace_close_identity_unverified` way instead,
                    // and the re-arm walks this branch again only after
                    // the capability returns.
                    // ワークスペースのセッションを閉じられないホストは、中継と同様にここでは何も返さない。
                    // 受付は workspace_unavailable で拒否され、配信の再試行で分類不能な例外が一つでも出ると、
                    // 親の操作が型付きの判定の外で無限に動き続けるためである。以下の確定処理は既存の
                    // workspace_close_identity_unverified 経路を使い、必要な機能が再び利用可能になった場合に
                    // だけ再試行がこの分岐に戻る。
                    if (!childCloses.closeSupported()) {
                        LOG.info("Managed Session close cascade skips the"
                                        + " child close admission on a"
                                        + " close-incapable host tenant={}"
                                        + " session={} childRun={}"
                                        + " child={}",
                                tenantId, sessionId, scope.childRunId(),
                                childSessionId);
                        continue;
                    }
                    // The child closes through its own Session lifecycle:
                    // an admission is idempotent under the run's key, and
                    // an active Turn or a missing Runtime lane refuses —
                    // every outcome here is owed work, never a settled
                    // one, so the close re-arms instead of committing a
                    // close_scope proof for a close that never ran.
                    // 子は子自身のセッションライフサイクルで閉じる。受付は子実行のキーに対して冪等で、
                    // 稼働中のターンがある場合やランタイムの経路がない場合は拒否される。どの結果でもクローズは
                    // まだ必要なので、実行されていない終了について close_scope の証明をコミットせず、
                    // 終了を再試行する。
                    try {
                        OperationAdmission admitted = childCloses
                                .admitChildClose(tenantId, sessionId,
                                        childSessionId, scope.childRunId());
                        if (!"COMPLETED".equals(
                                admitted.operation().state())) {
                            dispatch(tenantId, childSessionId,
                                    admitted.operation().operationId());
                        }
                    } catch (RuntimeException error) {
                        LOG.warn("Managed Session close cascade's child"
                                        + " close admission faltered"
                                        + " tenant={} session={}"
                                        + " childRun={} child={} — debt"
                                        + " owed; failure={}", tenantId,
                                sessionId, scope.childRunId(),
                                childSessionId, error.getMessage());
                    }
                    LOG.info("Managed Session close cascade owes the child"
                                    + " Session's lifecycle close tenant={}"
                                    + " session={} childRun={} child={}",
                            tenantId, sessionId, scope.childRunId(),
                            childSessionId);
                    journalDebt = true;
                    continue;
                }
            }
            if (discardOwed) {
                // The settled run would leave the live scopes the re-armed
                // close walks, and its discard with them (#13753 I2).
                // 実行を先に確定すると、再試行されたクローズが調べる活動中のスコープから外れ、その破棄処理も
                // 一緒に取り残される（#13753 I2）。
                continue;
            }
            Map<String, Object> closeScope = new LinkedHashMap<>();
            closeScope.put("operationId", UUID.randomUUID().toString());
            closeScope.put("kind", "close_scope");
            closeScope.put("childRunId", scope.childRunId());
            if (childSessionId != null && !recordReady
                    && !provablyUnstarted) {
                // The settleCancelled parse accepts only a chain whose
                // attach committed: the debt above keeps the close owed
                // instead of committing a revision no parser reads.
                // settleCancelled の解析は接続のコミットまで完了した連鎖だけを受け付ける。上記の未完了作業を
                // 残してクローズを再試行し、どのパーサーにも読めないリビジョンのコミットを避ける。
                continue;
            }
            closeScope.put("started", childSessionId != null && recordReady);
            if (childSessionId != null && !recordReady) {
                // A minted, never-started child dies named: the settling
                // revision carries its Session so the lineage's own close
                // story is never lost with the body's gap.
                // 作成済みだが未開始の子は識別情報を残して終了する。確定リビジョンにそのセッションを含める
                // ため、記録本体に欠落があっても系譜上の終了の経緯は失われない。
                closeScope.put("childSessionId", childSessionId);
            }
            try {
                runLifecycleChildOperation(operation, closeScope);
            } catch (RuntimeException error) {
                journalDebt = true;
                LOG.warn("Managed Session close cascade's terminal"
                                + " revision faltered tenant={} session={}"
                                + " childRun={} — debt owed; failure={}",
                        tenantId, sessionId, scope.childRunId(),
                        error.getMessage());
            }
            LOG.info("Managed Session close cascade settled a child scope"
                            + " tenant={} session={} childRun={} child={}",
                    tenantId, sessionId, scope.childRunId(),
                    childSessionId == null ? "unstarted" : childSessionId);
        }
        if (journalDebt) {
            throw new IllegalStateException(
                    "Child cascade journal debt: the stop or terminal"
                            + " revisions are owed");
        }
    }

    /**
     * Rebuilds a run's dispatch/attach chain through the child's proven
     * evidence — its own committed dispatch facts, or the physical
     * binding row it once drove (any state: a retired binding's identity
     * is what the dispatch committed, warmth is never required here) —
     * so the settling revision commits over valid record transitions.
     * Every operation is idempotent: a patched attempt replays its
     * receipt instead of widening evidence.
     *
     * 子実行のディスパッチと接続の連鎖を、子自身のコミット済みの事実、またはかつて使った物理
     * バインディング行から再構成し、有効な遷移の上に確定リビジョンをコミットする。
     * バインディングはどの状態でもよい。廃止済みの行にもディスパッチ時の識別情報が残り、ここでは稼働
     * 可能であることを求めない。すべての操作は冪等であり、修復済みの試行では証拠を増やさず受領記録を
     * 再生する。
     */
    private void repairChildRecord(OperationRecord parent, String childRunId,
            ScopeEvidence body, String childSessionId, String creationKey,
            RuntimeBindingRecord binding) {
        String runtimeBindingId = body.runtimeBindingId();
        String generation = body.runtimeGeneration();
        if (runtimeBindingId == null || generation == null) {
            if (binding == null) {
                throw new IllegalStateException(
                        "child Runtime binding is not visible");
            }
            runtimeBindingId = binding.getBindingId();
            generation = Long.toString(binding.getGeneration());
        }
        String dispatchId = body.dispatchId() != null ? body.dispatchId()
                : creationKey != null ? creationKey
                : ManagedAgentService.childCreationKey(parent.sessionId(),
                        childRunId);
        Map<String, Object> dispatch = new LinkedHashMap<>();
        dispatch.put("operationId", UUID.randomUUID().toString());
        dispatch.put("kind", "dispatch_started");
        dispatch.put("childRunId", childRunId);
        dispatch.put("dispatchId", dispatchId);
        dispatch.put("runtimeBindingId", runtimeBindingId);
        dispatch.put("generation", generation);
        runLifecycleChildOperation(parent, dispatch);
        Map<String, Object> attach = new LinkedHashMap<>();
        attach.put("operationId", UUID.randomUUID().toString());
        attach.put("kind", "attach");
        attach.put("childRunId", childRunId);
        attach.put("childSessionId", childSessionId);
        runLifecycleChildOperation(parent, attach);
    }

    /** A lifecycle-protocol parent owns the journal its child updates
     * live under: the operation's own claim (operationId +
     * claimGeneration + the lifecycle kind) tags every child operation so
     * the LIFECYCLE_ONLY fence recognizes its own pre-effects cleanup
     * instead of mistaking it for foreign ordinary work. Ordinary parents
     * keep the ordinary admission exactly as before. Package-visible so
     *
     * ライフサイクルプロトコルを使う親は子の更新を記録するジャーナルを所有する。
     * 操作自身の処理権（operationId、claimGeneration、ライフサイクルの種類）を各子操作に付けること
     * で、LIFECYCLE_ONLY フェンスが実処理前の自分の後片付けを外部の通常作業と取り違えない。
     * 通常の親の受付は従来どおりである。タグ付けの契約をテストから直接確認できるよう、同じパッケージ
     * から見えるようにする。
     * tests pin the tagging contract directly. */
    void runLifecycleChildOperation(OperationRecord parent,
            Map<String, Object> childBody) {
        if (operationIsLifecycle(parent)) {
            childBody.put("authority", Map.of(
                    "operationId", parent.operationId(),
                    "claimGeneration", parent.claimGeneration(),
                    "kind", parent.kind() == OperationKind.CLOSE
                            ? "close" : "delete"));
        }
        if (operationIsLifecycle(parent)) {
            harness.runLifecycleChildOperation(parent, childBody);
        } else {
            harness.runChildOperation(parent.tenantId(), parent.sessionId(), childBody);
        }
    }

    /** The newest binding row proving a child's dispatch identity, in
     * ANY state — or null when no Runtime Broker is wired (legacy
     * deployment shapes) or no row ever stood. A retired row still
     * proves the dispatch it once was; warmth is a separate question
     *
     * 子のディスパッチの識別情報を裏付ける最新のバインディング行を、状態を問わず返す。
     * 旧構成などでランタイムブローカーが接続されていない場合、または一度も行が存在しなかった場合は
     * null。廃止後の行も以前のディスパッチの証拠になり、現在使える状態かどうかは中継側が READY
     * だけを対象に別途判定する。
     * the relay answers READY-only. */
    private RuntimeBindingRecord findBinding(String tenantId,
            String sessionId) {
        RuntimeBrokerOperations broker = brokerProviders == null ? null
                : brokerProviders.getIfAvailable();
        return broker == null ? null
                : broker.findLatestBindingByHarnessSessionAnyState(tenantId,
                        sessionId);
    }
}
