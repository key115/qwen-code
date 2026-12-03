package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector.Admission;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector.Attachment;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector.SourceEvent;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector.SourceStream;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessDisabledException;
import com.alibaba.qwen.code.managedagent.contracts.harness.HostedHarnessRecoveryDeclinedException;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.contracts.workspace.RuntimeWarmer;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessAttachmentLostFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessCapabilityFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessGenerationFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessHttpFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessProtocolFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessRuntimeRecovery;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessSessionRefusedFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessTransportFailure;
import com.alibaba.qwen.code.managedagent.model.StoreModels.DispatchTarget;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnRecord;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import jakarta.annotation.PreDestroy;
import org.apache.commons.lang3.StringUtils;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;

import java.time.Clock;
import java.time.Duration;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicBoolean;

// 【補足】このファイルの役割: 「ターン（turn）＝利用者の 1 回のメッセージに対するエージェントの 1 回の応答処理」を、
// Hosted Harness（エージェントを実際に動かす外部ランタイム、HarnessConnector 経由で操作）上で実行させ、
// 完了まで見届ける中核の調整役（コーディネーター）。制御プレーン（control plane）で最も複雑なクラス。
// 主な責務:
//   1. ターンの処理権（リース lease）を DB で取得・定期更新し、複数レプリカで同じターンを二重実行しない
//   2. ランタイム（作業環境）の準備 → Harness へのセッション接続（attach）→ プロンプト送信（admission）
//   3. Harness からのイベントストリームを読み、HarnessEventProjector で公開イベントに変換して DB に保存
//   4. 失敗の分類と再試行（指数バックオフ、受理前/受理後で別の再試行上限）、恒久的な失敗の確定
//   5. キャンセル（受理済みターンの取り消し）、Harness 障害時の「復旧待ち（park）」と再開
// 主な呼び出し元:
//   - ManagedAgentService（ターン投入後の dispatch()、取り消しの cancel()、セッション作成時の warmSession()）
//   - ManagedActionService / ManagedTaskCancelService / SessionLifecycleService（dispatch()）
//   - SessionRecoveryService（運用者の再検査 recheckRecovery()）
//   - @Scheduled の recoverExpiredTurns()（リース切れ・復旧待ち・保持中キャンセルの定期回収）
// コメント中の「R6-1」「D9a」「#17543」等は、設計レビューの指摘番号・設計判断番号・Issue 番号を指す。
@Component
public class HarnessCoordinator {
    // The one 409 whose wait provably ends on its own: a fenced
    // predecessor's writer lease lapses, so retrying past the budget's
    // window is exactly the wait D9a meant. The exemption is
    // keyed on the lease's own wire code, never on a catch-all code:
    // `hosted_turn_recovery_required` covers arbitrary takeover failures
    // including refusals no retry can change, so exempting IT wedged a
    // durable refusal in an unbounded retry (R6-1). Every other body shape
    // meets the budget — including `hosted_session_already_attached`, which
    // looks transient but is not: the daemon drops an attachment only on
    // an explicit detach or delete, and this control plane never detaches.
    // `hosted_prompt_recovery_required` is absent not by oversight: it only
    // arrives after markSubmissionAttempted, where the budget is bypassed
    // anyway, so an entry could never change an outcome.
    // 待っていれば必ず解消する 409 は、フェンスで排除した先行書き込み主体のリースが失効する場合だけで
    // ある。予算の期間を超えて待つのは D9a の意図どおりで、例外扱いはリース固有の通信上のコードに
    // 限る。包括的な hosted_turn_recovery_required は再試行では変わらない拒否を含むあらゆる引き継ぎ
    // 失敗を示すため、例外扱いすると永続する拒否に対して再試行が止まらなかった（R6-1）。
    // それ以外の応答本体にはすべて予算を適用する。hosted_session_already_attached も一時的に見えるが、
    // デーモンが接続を破棄するのは明示的に切断または削除したときだけで、この制御プレーンは切断しない。
    // hosted_prompt_recovery_required は意図して除いている。markSubmissionAttempted の後、すでに予算が
    // 適用されない場所でしか返らず、追加しても結果は変わらない。
    private static final Set<String> LEASE_BOUNDED_409_CODES =
            Set.of("managed_session_writer_conflict");
    // Capacity discovery and ownership handoff postpone execution; a
    // waiting Turn has no failed execution attempt to charge.
    // 空き容量の探索と所有権の引き継ぎは実行を先送りする。待機中のターンでは実行が失敗したわけではない
    // ため、失敗回数には算入しない。
    private static final Set<String> POOL_OWNERSHIP_WAIT_CODES = Set.of(
            "harness_owner_still_live", "harness_placement_changed",
            "harness_placement_quiescing", "harness_placement_released");
    // `hosted_turn_recovery_in_progress` is the ONLY refusal the daemon
    // provably clears under its own recovery channel: the wake pump
    // settles the park the prompt route still sees. A user Turn arriving
    // in that window must outlive the park, whatever the shared budget
    // already bought on durable refusals — the durable meaning stays on
    // `hosted_turn_recovery_required` and still meets the budget.
    // デーモン自身の復旧経路で確実に解消できる唯一の拒否は hosted_turn_recovery_in_progress である。
    // プロンプトの経路からまだ保留中に見える処理を、再開処理が確定させる。その間に届いたユーザーターン
    // は、永続的な拒否に共通予算をどれだけ使っていても、保留が解けるまで存続しなければならない。
    // 永続的な拒否を意味する hosted_turn_recovery_required には引き続き予算を適用する。
    private static final Set<String> TRANSIENT_RECOVERY_WINDOW_409_CODES =
            Set.of("hosted_turn_recovery_in_progress");
    // A generation change on a bound Session is exempt from the retry
    // budget because one change is bounded by the prior generation's
    // lease. A Harness that restarts between every attempt keeps throwing
    // it, though, and the exemption alone would retry such a Turn forever
    // with nothing to tell it from a healthy retry. The exemption therefore
    // lapses once the Turn has gone this many budgets without journaled
    // progress (review round 3, R3-6). Pool waits age the same way: a
    // closing Session, a full cold-open slot or an ownership handoff that
    // never resolves — a caller can fill an instance's cold-open slots with
    // its own suspended Sessions — must not keep a Turn retrying forever
    // either. The cap reads consecutive_failures, so it bounds the whole
    // run without progress that ends on a capped wait, whatever wait
    // family filled the run: no counter tells the families apart. A zero
    // budget is floored to one so a single change still re-attaches
    // (review round 1, R1-1 and R1-8).
    // バインド済みセッションの世代交代は、1 回であれば以前の世代のリースが待機の上限となるため、
    // 再試行予算の対象外である。ただし毎回の試行の間に Harness が再起動すると同じ結果が続き、
    // 正常な再試行と区別できずターンが終わらない。ジャーナルに進捗を記録できないままこの予算の所定倍数
    // に達したら免除を打ち切る（レビュー第 3 回 R3-6）。プール待ちにも同じ上限を設ける。
    // 終了中のセッション、空きのないコールドオープン枠、完了しない所有権の引き継ぎのいずれも無限に再
    // 試行してはならない。自分が一時停止したセッションだけでインスタンスの枠が埋まる場合もある。
    // consecutive_failures で判定するため、最後が上限付きの待機なら、そこまでにどの種類の待機があっ
    // たかを問わず、進捗なしの連続回数全体に上限がかかる。種類別のカウンターはない。予算がゼロでも下限
    // を 1 とし、1 回の世代交代なら再接続できるようにする（レビュー第 1 回 R1-1、R1-8）。
    // 【補足】つまり「進捗なしの連続失敗が (再試行予算 × 4) に達したら、待機系の免除をやめて失敗として扱う」。
    private static final int WAIT_CHURN_BUDGET_FACTOR = 4;
    private static final Logger LOG = LoggerFactory.getLogger(
            HarnessCoordinator.class);
    // 【補足】主な依存: store=ターン/セッション状態の DB アクセス、harness=Hosted Harness への接続、
    // projector=イベント変換、runtimeWarmer=ランタイム（作業環境）の事前起動、executor=バックグラウンド実行用スレッドプール。
    // 下の Duration/int 群は設定（ManagedAgentSettings）から読むリース・再試行・イベントバッチの各パラメータ。
    private final AgentStateStore store;
    private final HarnessConnector harness;
    private final HarnessEventProjector projector;
    private final RuntimeWarmer runtimeWarmer;
    private final ExecutorService executor;
    private final Clock clock;
    private final Duration leaseDuration;
    private final Duration renewInterval;
    private final Duration retryInitialDelay;
    private final Duration retryMaxDelay;
    private final Duration preparationTimeout;
    private final int maxPreAdmissionRetries;
    private final int maxPostAdmissionRetries;
    private final Duration batchInterval;
    private final int batchMaxEvents;
    private final int batchMaxBytes;
    private final boolean sessionCreateWarm;
    @Value("${qwen.managed-agent.event-ingest.enabled:false}")
    private boolean eventIngestEnabled;
    // 【補足】runner: 同一ターンの二重起動を防ぐ dispatchOnce() と、リースの定期更新を行う補助クラス。
    // owner: このプロセスを表すリース所有者 ID。cancellations: このプロセスで取り消し処理中のターンの集合。
    private final LeaseRenewalRunner runner =
            new LeaseRenewalRunner("managed-agent-dispatch-lease");
    private final String owner = runner.owner();
    private final Set<String> cancellations = ConcurrentHashMap.newKeySet();
    // See cancelAdmittedTurn: forced cancellation takeover loads are paced
    // per Turn, far below the ~500ms lease-renewal cadence that re-runs
    // the coded-refusal pair (the round-10 hot loop).
    // cancelAdmittedTurn を参照。強制キャンセル時の引き継ぎロードはターン単位で間隔を空ける。
    // コード付き拒否に伴う一対の要求を繰り返す約 500 ms ごとのリース更新より十分に低い頻度とし、
    // レビュー第 10 回で確認された過剰な反復を防ぐ。
    private static final long TAKEOVER_LOAD_MIN_INTERVAL_MS = 5_000;
    private final Map<String, Long> takeoverPace = new ConcurrentHashMap<>();
    // A pull holder keeps a cancelling Turn, so its cancel is re-sent at this
    // pace until the holder's pusher ingests the terminal.
    // プル方式の保持者はキャンセル中のターンを引き続き保持する。その送信側が終端イベントを取り込む
    // まで、この間隔でキャンセルを再送する。
    private static final Duration HELD_CANCEL_PACE = Duration.ofSeconds(5);

    // 【補足】コンストラクタでは設定値を読み込み、矛盾する設定（0 以下の時間、受理後の再試行上限 < 受理前の上限、
    // 更新間隔がリース期間の半分超など）を起動時に IllegalStateException で拒否する（fail fast: 誤設定で動き続けない）。
    public HarnessCoordinator(AgentStateStore store,
            HarnessConnector harness, HarnessEventProjector projector,
            RuntimeWarmer runtimeWarmer, @Qualifier("managedAgentExecutor") ExecutorService executor,
            @Qualifier("managedAgentClock") Clock clock, ManagedAgentSettings properties) {
        this.store = store;
        this.harness = harness;
        this.projector = projector;
        this.runtimeWarmer = runtimeWarmer;
        this.executor = executor;
        this.clock = clock;
        this.sessionCreateWarm = properties.getRuntimeBroker().isSessionCreateWarm();
        this.leaseDuration = properties.getDispatch().getLeaseDuration();
        this.renewInterval = properties.getDispatch()
                .getLeaseRenewInterval();
        this.retryInitialDelay = properties.getDispatch()
                .getRetryInitialDelay();
        this.retryMaxDelay = properties.getDispatch().getRetryMaxDelay();
        this.preparationTimeout = properties.getHarness().getLoadTimeout();
        this.maxPreAdmissionRetries = properties.getDispatch()
                .getMaxPreAdmissionRetries();
        this.maxPostAdmissionRetries = properties.getDispatch()
                .getMaxPostAdmissionRetries();
        this.batchInterval = properties.getEvents().getBatchInterval();
        this.batchMaxEvents = properties.getEvents().getBatchMaxEvents();
        this.batchMaxBytes = properties.getEvents().getBatchMaxBytes();
        if (preparationTimeout.isNegative() || preparationTimeout.isZero()) {
            throw new IllegalStateException(
                    "Managed Runtime preparation timeout must be positive");
        }
        if (batchInterval.isNegative() || batchInterval.isZero()
                || batchMaxEvents <= 0 || batchMaxBytes <= 0) {
            throw new IllegalStateException(
                    "Managed event batch limits must be positive");
        }
        int maxOperationRetries = properties.getDispatch()
                .getMaxOperationRetries();
        if (retryInitialDelay.isNegative() || retryInitialDelay.isZero()
                || retryMaxDelay.compareTo(retryInitialDelay) < 0) {
            throw new IllegalStateException(
                    "Managed dispatch retry delays are invalid:"
                            + " retry-initial-delay=" + retryInitialDelay
                            + " retry-max-delay=" + retryMaxDelay);
        }
        if (maxPreAdmissionRetries < 0 || maxPostAdmissionRetries < 0
                || maxOperationRetries < 0) {
            throw new IllegalStateException(
                    "Managed dispatch retry limits are invalid:"
                            + " max-pre-admission-retries="
                            + maxPreAdmissionRetries
                            + " max-post-admission-retries="
                            + maxPostAdmissionRetries
                            + " max-operation-retries=" + maxOperationRetries);
        }
        if (maxPostAdmissionRetries < maxPreAdmissionRetries) {
            throw new IllegalStateException(
                    "Managed dispatch retry limits are invalid:"
                            + " max-pre-admission-retries="
                            + maxPreAdmissionRetries
                            + " exceeds max-post-admission-retries="
                            + maxPostAdmissionRetries);
        }
        // The scheduler receives toMillis(): a renew interval that is
        // positive but below a millisecond still dies on the worker thread,
        // and one without margin against the lease loses the lease to the
        // first late renewal, surfacing later as hosted_harness_unavailable.
        // スケジューラーには toMillis() の値を渡す。更新間隔が正でも 1 ミリ秒未満ならワーカースレッドで
        // 失敗する。リース期間に対して余裕がなければ、最初に更新が遅れただけでリースを失い、後で
        // hosted_harness_unavailable として表面化する。
        if (renewInterval.toMillis() <= 0
                || renewInterval.toMillis() > leaseDuration.toMillis() / 2) {
            throw new IllegalStateException(
                    "Managed dispatch lease limits are invalid: renew"
                            + " interval must be at least one millisecond and"
                            + " at most half the lease duration");
        }
    }

    // 【補足】ターンの実行を開始する（非同期）。同じキー（テナント/セッション/ターン）の処理が既に走っていれば何もしない。
    public void dispatch(String tenantId, String sessionId, String turnId) {
        runner.dispatchOnce(executor, key(tenantId, sessionId, turnId),
                () -> coordinate(tenantId, sessionId, turnId));
    }

    // 【補足】ターンを取り消す。dispatch() で通常の処理ループにも取り消し状態を拾わせつつ、
    // 既に Harness に受理済みの場合に備えて cancelAdmittedTurn() を別スレッドでも実行する。
    public void cancel(String tenantId, String sessionId, String turnId) {
        dispatch(tenantId, sessionId, turnId);
        executor.execute(() -> cancelAdmittedTurn(tenantId, sessionId,
                turnId, false));
    }

    // 【補足】セッション作成直後にランタイム（作業環境）を事前起動（warm）しておき、最初のターンの待ち時間を減らす。
    // 機能が無効・ワークツリー（作業ディレクトリ）未準備なら何もしない。失敗してもログだけ（ターン実行時に改めて準備される）。
    public void warmSession(String tenantId, String sessionId) {
        if (!sessionCreateWarm || !runtimeWarmer.isEnabled()
                || !harness.isWorkspaceFilesAvailable() || !worktreeReady(tenantId, sessionId)) {
            return;
        }
        executor.execute(() -> {
            try {
                if (!worktreeReady(tenantId, sessionId)) {
                    return;
                }
                runtimeWarmer.warm(sessionId).whenComplete(
                        (ignored, error) -> {
                            if (error != null) {
                                sessionWarmFailed(tenantId, sessionId, error);
                            }
                        });
            } catch (RuntimeException error) {
                sessionWarmFailed(tenantId, sessionId, error);
            }
        });
    }

    private boolean worktreeReady(String tenantId, String sessionId) {
        var worktree = store.findSessionWorktree(tenantId, sessionId);
        return worktree == null || "ready".equals(worktree.state());
    }

    private static void sessionWarmFailed(String tenantId, String sessionId,
            Throwable error) {
        LOG.warn("Managed Runtime create warm failed tenant={} session={}",
                tenantId, sessionId, error);
    }

    // 【補足】既定 1 秒ごとの定期回収。Harness が使えるときだけ、各 50 件まで:
    //   1. findDispatchable: リースが切れた（担当プロセスが落ちた等）・再試行時刻が来たターン → dispatch() で再実行
    //   2. findRuntimeRecoveryParked: ランタイム障害で「復旧待ち」に置いたターン → recoverParkedRuntime()
    //   3. findPullHeldCancels: プル方式の保持者がまだ持っている取り消し中ターン → 取り消しを再送
    // これにより、プロセス再起動やイベントの取りこぼしがあっても最終的にターンが決着する（自己修復）。
    @Scheduled(scheduler = "managedAgentScheduler", fixedDelayString =
            "${qwen.managed-agent.dispatch.scan-delay:1s}")
    public void recoverExpiredTurns() {
        if (!harness.isAvailable()) {
            return;
        }
        long now = clock.millis();
        for (DispatchTarget target : store.findDispatchable(now, 50)) {
            dispatch(target.tenantId(), target.sessionId(), target.turnId());
        }
        for (DispatchTarget target : store.findRuntimeRecoveryParked(now, 50)) {
            executor.execute(() -> recoverParkedRuntime(target));
        }
        for (DispatchTarget target : store.findPullHeldCancels(now, 50)) {
            executor.execute(() -> cancelAdmittedTurn(target.tenantId(), target.sessionId(),
                    target.turnId(), false));
        }
    }

    // 【補足】運用者の再検査要求（SessionRecoveryService.recheck() から）。DB に再検査要求を記録できたら、
    // 取り消し中なら dispatch()、ランタイム復旧ブロック中なら recoverParkedRuntime() を別スレッドで実行する。
    public boolean recheckRecovery(String tenantId, String sessionId, String turnId) {
        if (!store.requestRecoveryRecheck(tenantId, sessionId, turnId)) {
            return false;
        }
        executor.execute(() -> {
            TurnRecord turn = store.findTurn(tenantId, sessionId, turnId).orElse(null);
            if (turn != null && "CANCELLING".equals(turn.status())) {
                dispatch(tenantId, sessionId, turnId);
            } else if (turn != null && AgentStateStore.RUNTIME_RECOVERY_BLOCKED.equals(turn.errorCode())) {
                recoverParkedRuntime(new DispatchTarget(tenantId, sessionId, turnId));
            }
        });
        return true;
    }

    @PreDestroy
    public void close() {
        runner.close();
    }

    // 【補足】dispatch() から別スレッドで呼ばれる、1 ターンの処理の入口。
    //   1. claimTurn() で DB 上のリースを取得（他プロセスが持っていれば何もしない）
    //   2. リースを renewInterval ごとに更新するタスクを開始。更新に失敗したら leaseLost を立てる
    //      （以降の処理は requireLease() 等で leaseLost を確認し、所有権を失ったら即座に手を引く）。
    //      更新に成功するたびに cancelAdmittedTurn(..., true) も呼び、実行中に取り消し要求が来ていないかを確認する
    //   3. runClaimed() で実際の実行を行う。接続喪失（HarnessAttachmentLostFailure）なら 1 回だけ最初からやり直す
    //   4. 例外の種類ごとに「恒久的失敗（failTerminally）」「再試行（transientFailure）」「保留（block/park）」へ振り分ける
    //   5. finally で更新タスクを止め、ターンが決着していなければリースを手放す（次の定期回収で再実行される）
    // submissionAttempted: Harness へプロンプト送信を試みたか（受理前/受理後で再試行上限が変わる）。
    // recoveryPath: 以前 Harness に接続済みのセッションを「引き継ぎロード」で再接続する経路か。
    private void coordinate(String tenantId, String sessionId,
            String turnId) {
        TurnRecord claimed = store.claimTurn(tenantId, sessionId, turnId,
                owner, leaseDuration).orElse(null);
        if (claimed == null) {
            return;
        }
        var renewal = runner.startFixedRate(
                renewInterval.toMillis(),
                () -> store.renewTurn(tenantId, sessionId, turnId, owner,
                        leaseDuration),
                () -> executor.execute(() -> cancelAdmittedTurn(
                        tenantId, sessionId, turnId, true)),
                error -> LOG.warn("Managed Turn lease renewal failed tenant={}"
                                + " session={} turn={} failure={}",
                        tenantId, sessionId, turnId,
                        error.getClass().getSimpleName()));
        AtomicBoolean leaseLost = renewal.leaseLost();
        boolean terminal = false;
        AtomicBoolean submissionAttempted = new AtomicBoolean(
                claimed.submissionAttempted());
        AtomicBoolean recoveryPath = new AtomicBoolean();
        try {
            try {
                terminal = runClaimed(claimed, leaseLost, submissionAttempted, recoveryPath);
            } catch (HarnessAttachmentLostFailure lost) {
                requireLease(leaseLost);
                TurnRecord current = store.findTurn(tenantId, sessionId, turnId).orElseThrow();
                // Re-enter binding, snapshot and watermark handling; never replay a leaf submit blindly.
                // バインディング、スナップショット、処理済み位置の扱いからやり直す。末端の送信処理だけを
                // 無条件に再実行してはならない。
                terminal = runClaimed(current, leaseLost, submissionAttempted, recoveryPath);
            }
        // 【補足】ここから下は例外の種類ごとの振り分け。Java の catch は上から順に評価されるので、
        // より具体的な例外を先に、汎用の RuntimeException を最後に置いている。
        } catch (HarnessCapabilityFailure error) {
            terminal = failTerminally(claimed, error.getCode(),
                    "Hosted Harness capability policy changed.", error);
        } catch (HostedHarnessRecoveryDeclinedException error) {
            // #17260: a Session shape this Harness can never open (a
            // public-child Session on a topology without public child
            // agents) is terminal on the FIRST drive, cancellation
            // included. The journal-state declines below keep their
            // settlement lanes because a live or later Harness can still
            // pay them; nothing can pay this one, so neither the
            // approval-timeout wait, the CANCELLING retry lane nor the
            // unproven-execution park may re-offer it. The turn settles
            // FAILED with the decline recorded, leaving the dispatchable
            // and parked recovery sets for good.
            // #17260。この Harness で開くことのできない形式のセッション（公開子エージェント非対応の構成で
            // の公開子セッション）は、キャンセルの場合を含め初回の処理で終端とする。以下のジャーナル状態
            // による拒否には、稼働中または後続の Harness がまだ確定できるため既存の確定経路を残す。
            // ここでの拒否を解消できるものはないので、承認タイムアウト待ち、CANCELLING の再試行、
            // 実行を証明できない場合の保留のいずれにも戻さない。拒否を記録してターンを FAILED で確定し、
            // ディスパッチ可能な集合と復旧待ちの集合から恒久的に除く。
            if (HostedHarnessRecoveryDeclinedException
                    .REASON_PUBLIC_CHILD_UNSUPPORTED.equals(
                            error.getReason())) {
                terminal = abandonUnsupportedRecovery(claimed, leaseLost,
                        recoveryPath.get(), error);
            } else if ("await_action".equals(error.getReason())) {
                // An approval wait is not a durable verdict: the decision
                // is still deliverable through the attached Session, so
                // the Turn must never die while the Action is requested —
                // the approval timeout bounds the retry like the
                // predecessor's lease does. The daemon itself now answers
                // await_action plain, so this guard only catches a Harness
                // that still declines it.
                // 承認待ちは永続的な判定ではない。接続済みのセッションで判断を届けられる間は、アクションが
                // 要求中のままターンを終了してはならない。先行者のリースと同じく、承認タイムアウトが再試行の
                // 上限になる。現在のデーモンは await_action を通常の応答で返すので、ここで扱うのは今も拒否を
                // 返す Harness に限る。
                terminal = transientFailure(claimed,
                        submissionAttempted.get(), error, true);
            } else if (recoveryPath.get()
                    && !"CANCELLING".equals(claimed.status())
                    && isWorkflowLaunchTurn(claimed)) {
                // #14387: a decline is terminal for a workflow Turn — the
                // in-process executor died with its generation and no
                // retry re-creates it — so the Turn parks blocked, never
                // FAILED as if its outcome were observed. A CANCELLING
                // Turn keeps the cancel's own bounded path: the mark
                // cannot park it (the sweep re-admits CANCELLING rows),
                // so writing it would only spin the cancel forever.
                // #14387。ワークフローターンでこの拒否を受けると、その世代と一緒にプロセス内の実行器も失
                // われ、再試行しても復元できない。結果を観測したかのように FAILED とせず、ブロック状態で保留
                // する。CANCELLING のターンはキャンセル固有の上限付き経路に残す。回収処理が CANCELLING
                // 行を再び受け付けるため、印を付けても保留にはできず、キャンセルを際限なく繰り返すだけで
                // ある。
                terminal = blockWorkflowRecovery(claimed, leaseLost);
            } else {
                // The reason is remote-supplied; the terminal write lands
                // in managed_agent_turn.error_message VARCHAR(2048), so bound it
                // instead of letting one oversized body throw the terminal
                // write itself.
                // 理由はリモートから渡され、終端時には managed_agent_turn.error_message の VARCHAR(2048)
                // に書き込む。大きすぎる応答一つで終端の記録そのものが失敗しないよう長さを制限する。
                String declineReason = StringUtils.truncate(
                        Objects.requireNonNull(error.getReason()), 1024);
                terminal = failTerminally(claimed,
                        "managed_runtime_recovery_blocked",
                        "The prior Harness generation parked a Turn this"
                                + " Harness cannot take over ("
                                + declineReason + ").", error);
            }
        } catch (HarnessGenerationFailure error) {
            // G3: a generation change is adopted, not failed. The next
            // dispatch attempt re-attaches through the takeover load; on a
            // bound Session the wait is bounded by the prior generation's
            // lease, so only that path escapes the retry budget — up to the
            // churn cap transientFailure applies to generation waits.
            // G3。世代交代は失敗とせず、新しい世代を採用する。次のディスパッチ時に引き継ぎロードで再接続
            // する。バインド済みセッションでは以前の世代のリースが待機時間の上限となるため、この経路だけは
            // 再試行予算の対象外とする。ただし transientFailure が世代待ちに適用する連続交代の上限は残る。
            terminal = transientFailure(claimed,
                    submissionAttempted.get(), error, recoveryPath.get());
        } catch (HarnessProtocolFailure error) {
            // 【補足】Harness の応答がプロトコル違反（形式不正）→ 再試行しても直らないので即座に恒久的失敗。
            terminal = failTerminally(claimed, "hosted_harness_protocol_error",
                    "Hosted Harness returned an invalid protocol response.",
                    error);
        } catch (HarnessSessionRefusedFailure error) {
            // A named load refusal is fail-closed and known, but the Turn
            // still awaits a Harness that can open the Session (a mixed
            // fleet rolls forward), so it retries like any transient
            // failure — with the refusal code recorded when retries run
            // out. Not a writer-lease wait, so the budget still applies.
            // 理由コード付きのロード拒否は結果の分かっている安全側の拒否だが、ターンはそのセッションを
            // 開ける Harness をまだ待っている。異なるバージョンが混在する環境は順に更新されるため、
            // 一時的な失敗と同じく再試行し、回数を使い切ったら拒否コードを記録する。書き込みリース待ちでは
            // ないため予算を適用する。
            terminal = transientFailure(claimed, submissionAttempted.get(),
                    error, false);
        } catch (HarnessHttpFailure error) {
            // An uncertain teardown is a refusal, not a wait: only an
            // operator or the lifecycle authority reconciles the Session,
            // so no retry budget buys progress. The terminal record keeps
            // the code that names the recovery it needs.
            // 後片付けの成否が不明なら待機扱いにせず拒否する。セッションを照合できるのは運用者か
            // ライフサイクルの管理主体だけで、再試行に予算を使っても進展しない。必要な復旧を示すコードを
            // 終端の記録に残す。
            if ("hosted_session_teardown_blocked".equals(
                    error.getErrorCode())) {
                terminal = failTerminally(claimed,
                        "hosted_session_teardown_blocked",
                        "Hosted Harness Session teardown needs operator"
                                + " recovery.", error);
            // #14387: a takeover refusal for a workflow Turn with the
            // takeover_unrecovered verdict is terminal in effect — the
            // workflow's in-process executor died with the generation, and
            // no retry re-creates it — so the Turn parks blocked instead
            // of retrying into a budget-exhausted FAILED. Every other
            // reason (a transient restore read hiccup, a takeover still in
            // flight) keeps the retry path: it is not evidence the
            // workflow cannot be observed, and a committed result may
            // already sit journaled behind it.
            // #14387。ワークフローターンの引き継ぎが takeover_unrecovered で拒否された場合、世代と一緒に
            // プロセス内の実行器が失われ、再試行では作り直せない。予算を使い切って FAILED にせず、
            // ブロック状態で保留する。復元時の一時的な読み取り失敗や引き継ぎ処理の途中など、他の理由では再
            // 試行経路を保つ。これらはワークフローを観測できない証拠ではなく、背後のジャーナルには結果が
            // すでにコミットされている可能性がある。
            } else if (recoveryPath.get() && !"CANCELLING".equals(claimed.status())
                    && isWorkflowLaunchTurn(claimed)
                    && "hosted_turn_recovery_required".equals(
                            error.getErrorCode())
                    && "takeover_unrecovered".equals(
                            error.getBodyField("reason"))) {
                terminal = blockWorkflowRecovery(claimed, leaseLost);
            // 【補足】409 以外の 4xx（リクエスト自体が不正）は再試行しても同じなので恒久的失敗にする。
            // 409（競合）と 5xx は下の else で一時的失敗として再試行する。
            } else if (error.getStatusCode() >= 400
                    && error.getStatusCode() < 500
                    && error.getStatusCode() != 409) {
                terminal = failTerminally(claimed, "hosted_harness_rejected",
                        "Hosted Harness rejected the Turn.", error);
            } else {
                // Only a live predecessor's guardrails may stretch past
                // the pre-admission budget: a lease-bounded 409 on the
                // recovery attach of a bound Session is a wait bounded by
                // that predecessor's own lease. Configuration-shaped 409s
                // (the code says so) and every other failure meet it — and
                // a codeless body must never take the contains() NPE hostage.
                // A duplicate-admission 409 from the submit call itself is
                // pre-admission too: no new admission happened on this
                // pass, so the mark taken moments ago must not exempt the
                // failure from the budget — without the exemption any
                // Turn stuck behind another Session Turn's unsettled input
                // would re-mark and re-POST the identical refusal forever.
                // The session-level wedge code is pre-admission as well
                // when the Turn provably never recorded an epoch (a
                // continue past admission keeps the budget exempt — and
                // the prompt-scoped naming stays what it was (R11-1).
                // 受付前の予算を超えてよいのは稼働中の先行者に由来する制約だけである。バインド済みセッション
                // の復旧接続でリースに起因する 409 を受けたときは先行者のリースが待機の上限となる。
                // 設定に起因するとコードから分かる 409 と他のすべての失敗には予算を適用し、コードのない本体
                // で contains() が NPE を起こさないようにする。送信呼び出しが受付重複の 409 を返した場合も、
                // この試行では新たに受け付けられていないため受付前として扱う。直前に付けた送信済みの印を予算
                // 免除の理由にしてはならない。この例外的な扱いがなければ、同じセッション内の別ターンの未確定
                // 入力を待つターンが印の付け直しと同じ POST を無限に繰り返す。セッション単位の停滞コードも、
                // そのターンに epoch の記録がないと証明できれば受付前とする。受付後の続行は引き続き予算の
                // 対象外であり、プロンプト単位のコード名は従来どおりである（R11-1）。
                String errorCode = error.getErrorCode();
                terminal = transientFailure(claimed,
                        submissionAttempted.get()
                                && !"hosted_prompt_recovery_required"
                                        .equals(errorCode)
                                && !(("hosted_turn_recovery_required"
                                                        .equals(errorCode)
                                                || "hosted_turn_recovery_in_progress"
                                                        .equals(errorCode))
                                        && claimed.harnessEventEpoch()
                                                == null),
                        error,
                        (recoveryPath.get() && errorCode != null
                                && LEASE_BOUNDED_409_CODES.contains(
                                        errorCode))
                                || "hosted_turn_recovery_in_progress"
                                        .equals(errorCode));
            }
        } catch (RuntimeBrokerException error) {
            // 【補足】ランタイムブローカー（作業環境の割り当て役）の失敗。未送信かつ再試行不可なら恒久的失敗、
            // それ以外は再試行。最後の RuntimeException はその他すべての想定外エラーで、再試行に回す。
            terminal = !submissionAttempted.get() && !error.isRetryable()
                    ? failTerminally(claimed, error.getCode(),
                            error.getMessage(), error)
                    : transientFailure(claimed, submissionAttempted.get(),
                            error, false);
        } catch (RuntimeException error) {
            terminal = transientFailure(claimed,
                    submissionAttempted.get(), error, false);
        } finally {
            renewal.close();
            if (!terminal) {
                store.releaseTurnLease(tenantId, sessionId, turnId, owner);
            }
        }
    }

    // 【補足】リース取得済みの 1 ターンを実際に実行する本体（非常に長いメソッド）。戻り値 true=ターンが決着した
    // （完了・失敗・取り消しが DB に確定した）、false=未決着（リースを手放し、後で再実行）。大まかな流れ:
    //   1. 事前チェック: ワークツリー未準備・Harness 復旧ブロック・ランタイム復旧ブロック・ワークフロー復旧ブロック・
    //      ワークスペースのファイル機能停止 などを処理
    //   2. 取り消し中で Harness に未送信なら、ローカルだけで取り消しを確定して終了
    //   3. prepareRuntime(): ランタイム（作業環境）を準備
    //   4. Harness にセッションを接続（新規は createOrLoad、接続歴があれば recoverManagedRuntime の引き継ぎロード）
    //   5. 既に受理済み・確定済みの入力があれば重複送信せずに再生（replay）、無ければプロンプトを送信（admission）
    //   6. consumeStream(): イベントストリームを読み、変換・保存し、ターン終了イベントで決着させる
    private boolean runClaimed(TurnRecord claimed,
            AtomicBoolean leaseLost, AtomicBoolean submissionAttempted,
            AtomicBoolean recoveryPath) {
        SessionRecord session = store.requireSession(claimed.tenantId(),
                claimed.sessionId());
        if (!"CANCELLING".equals(claimed.status())
                && !worktreeReady(claimed.tenantId(), claimed.sessionId())) {
            return false;
        }
        if (!"CANCELLING".equals(claimed.status())
                && AgentStateStore.HARNESS_RECOVERY_BLOCKED.equals(claimed.errorCode())) {
            return observeBlockedHarness(claimed, session, leaseLost);
        }
        // A bound Session re-attaches through the takeover load: failures
        // here wait on the prior generation's lease, a wait bounded by that
        // lease itself rather than by the pre-admission retry budget.
        // バインド済みセッションには引き継ぎロードで再接続する。この経路の失敗時は先行世代のリースを
        // 待つ。待機の上限はそのリース自身の期限である。
        recoveryPath.set(session.harnessBootId() != null);
        if (!"CANCELLING".equals(claimed.status())
                && AgentStateStore.RUNTIME_RECOVERY_BLOCKED.equals(claimed.errorCode())) {
            harness.discardManagedRecovery(claimed.tenantId(), claimed.sessionId());
            return fail(claimed, "managed_runtime_recovery_blocked",
                    recoveryDiagnostic(claimed));
        }
        // #14387: a workflow Turn whose recovery was already refused
        // carries the durable mark — end the drive before any attach.
        // The refusal was decided by the drive that found the generation
        // lost; re-attaching on every scan would only repeat a takeover
        // load that must never become a re-execution. A cancel still
        // drives: settling the Turn cancelled is the cancel's own act.
        // #14387。復旧をすでに拒否されたワークフローターンには永続的な印があるため、接続前に今回の処理を
        // 終える。世代の消失を見つけたときに拒否は確定しており、走査のたびに再接続すると、再実行に移して
        // はならない引き継ぎロードを繰り返すだけである。キャンセルは引き続き処理する。ターンをキャンセル
        // 済みとして確定するのはキャンセル自身の働きである。
        if (recoveryPath.get() && !"CANCELLING".equals(claimed.status())
                && isWorkflowLaunchTurn(claimed)
                && AgentStateStore.WORKFLOW_RECOVERY_BLOCKED.equals(
                        claimed.errorCode())) {
            return false;
        }
        if (session.workspace() != null && !harness.isWorkspaceFilesAvailable()) {
            if (!claimed.submissionAttempted()) {
                // Before submission a Workspace-files outage holds the Turn
                // like a Harness outage: a replay may already have answered
                // 202 for it. Submitted inputs still require settlement proof.
                // 送信前にワークスペースのファイル機能が停止した場合は、Harness の停止時と同じようにターンを
                // 待機させる。再送に対してすでに 202 を返している可能性がある。送信済み入力の確定には
                // 引き続き証拠が必要である。
                return deferOutage(claimed, "workspace_unavailable",
                        "Hosted Workspace execution remained unavailable"
                                + " before Turn admission.");
            }
            return fail(claimed, "workspace_unavailable",
                    "Hosted Workspace execution is not available.");
        }
        // 【補足】取り消し中（CANCELLING）のターンで、Harness 側に痕跡が無い（epoch 未記録・送信未試行）なら、
        // Harness に問い合わせるまでもなく DB だけで取り消しを確定できる（早期の高速キャンセル）。
        if ("CANCELLING".equals(claimed.status())
                && claimed.harnessEventEpoch() == null
                && !claimed.submissionAttempted()) {
            store.cancelBeforeAdmission(claimed.tenantId(),
                    claimed.sessionId(), claimed.turnId(), owner);
            return true;
        }
        if ("CANCELLING".equals(claimed.status())
                && claimed.harnessEventEpoch() == null
                && store.cancelUnadmittedTurn(claimed.tenantId(),
                        claimed.sessionId(), claimed.turnId(), owner)) {
            return true;
        }
        boolean recoveringCancellation =
                "CANCELLING".equals(claimed.status());
        if (!recoveringCancellation
                && !prepareRuntime(session, claimed, leaseLost)) {
            return false;
        }
        requireLease(leaseLost);
        // 【補足】用語: bootId（世代 generation）= Harness プロセスの起動ごとの ID。Harness が再起動すると変わる。
        // epoch = Harness が発行するイベント列の系列 ID、lastEventId（処理済み位置 watermark）= その系列で取り込み済みの
        // 最後のイベント番号。セッションに bootId が記録済み＝以前どこかの Harness に接続したことがある、を意味する。
        Attachment attachment;
        if (session.harnessBootId() != null) {
            // A previously attached Session may hold a parked Turn; the
            // takeover load settles or reports it. Plain loads stay inert.
            // 以前に接続したセッションには保留中のターンが存在することがある。引き継ぎロードでこれを確定
            // させるか状態を報告する。通常のロードは何も進めない。
            attachment = recoveringCancellation && session.workspace() != null
                    ? harness.recoverManagedRuntime(session.tenantId(), session.sessionId(),
                            true, claimed.promptId())
                    : harness.recoverManagedRuntime(session.tenantId(),
                            session.sessionId(), recoveringCancellation);
        } else {
            attachment = harness.createOrLoad(session.tenantId(),
                    session.sessionId(), false);
        }
        HarnessRuntimeRecovery runtimeRecovery = attachment.runtimeRecovery();
        if (runtimeRecovery != null
                && runtimeRecovery.hasUnknownOutcome()
                && !recoveringCancellation) {
            return fail(claimed, "managed_runtime_recovery_blocked",
                    "A prior tool execution has an unknown outcome; the"
                            + " Session was blocked without replaying it.");
        }
        // 【補足】ここから 3 分岐:
        //   (A) runtimeRecovery あり かつ（取り消し中 or 既に epoch 記録済み）→ 保留中の実行を続行（continue）または取り消し
        //   (B) 取り消し中 → 元のターンに取り消しを送り、接続時の epoch を採用
        //   (C) 通常 → 世代を DB にバインド（CAS: 比較して一致したときだけ更新）し、未送信ならプロンプトを送信
        // いずれも最後にイベントストリームを開いて consumeStream() で結果を取り込む（または Harness 側へ処理を引き渡す）。
        TurnRecord current;
        boolean recoveredCancellation = false;
        boolean cancelledOnAttach = false;
        // Unbound submissions reconcile by prompt id, not by adopting a Session snapshot.
        // バインド前の送信はプロンプト ID によって照合する。セッションのスナップショットをそのまま採用
        // することはない。
        if (runtimeRecovery != null
                && (recoveringCancellation || claimed.harnessEventEpoch() != null)) {
            // #14387: continuing a workflow Turn re-runs its deterministic
            // in-process script while the first run's outcome stays
            // unwitnessed — the parked snapshot proves nothing about the
            // in-process subagents the lost generation dispatched. Refuse
            // the re-execution and mark the Turn so the child result relay
            // settles the record blocked. A cancel still drives: settling
            // the Turn cancelled is the cancel's own act, not a re-run.
            // #14387。ワークフローターンを続行すると、最初の結果を観測できないまま同じ決定的なプロセス内
            // スクリプトが再実行される。保留中のスナップショットから、失われた世代が起動したプロセス内
            // サブエージェントの結果は分からない。再実行を拒否し、子結果の中継処理が記録をブロック状態で
            // 確定できるよう、ターンに印を付ける。キャンセルは処理する。キャンセル済みへの確定はキャンセル
            // 自身の操作であり、再実行には当たらない。
            if (!recoveringCancellation && isWorkflowLaunchTurn(claimed)) {
                return blockWorkflowRecovery(claimed, leaseLost);
            }
            if (recoveringCancellation
                    ? !runtimeRecovery.isCancellationReady()
                    : !runtimeRecovery.isContinuationReady()) {
                return fail(claimed, runtimeRecovery.hasUnknownOutcome()
                                ? "managed_runtime_recovery_blocked"
                                : "managed_runtime_recovery_incomplete",
                        "A prior tool execution is not ready for safe"
                                + (recoveringCancellation
                                        ? " cancellation."
                                        : " continuation."));
            }
            if (attachment.eventEpoch() == null
                    || attachment.lastEventId() == null) {
                return fail(claimed,
                        "managed_runtime_recovery_watermark_missing",
                        "Hosted Harness recovery did not return an event"
                                + " watermark.");
            }
            recoveredCancellation = "CANCELLING".equals(claimed.status());
            if (!recoveredCancellation && session.harnessBootId() != null
                    && claimed.harnessEventEpoch() != null) {
                store.retractContinuationOutput(session.tenantId(),
                        session.sessionId(), claimed.turnId(), owner,
                        session.harnessBootId(), claimed.harnessEventEpoch());
            }
            if (!store.bindRecoveredHarness(session.tenantId(),
                    session.sessionId(), claimed.turnId(), owner,
                    session.harnessBootId(), attachment.bootId())) {
                return fail(claimed,
                        "hosted_harness_recovery_generation_mismatch",
                        "Hosted Harness recovery generation changed.");
            }
            requireLease(leaseLost);
            current = store.findTurn(claimed.tenantId(),
                    claimed.sessionId(), claimed.turnId()).orElseThrow();
            String previousEventEpoch = current.harnessEventEpoch();
            if (!attachment.eventEpoch().equals(previousEventEpoch)) {
                // Only the epoch moves here, same rule as the plain-attach
                // arms (R10-3): the consumed watermark stays put so a
                // committed-but-undelivered journal tail still replays
                // before this recovery's own commit.
                // 通常の接続経路と同じく、ここでは epoch だけを更新する（R10-3）。処理済み位置をそのままに
                // することで、コミット済みだが未配信のジャーナル末尾を、今回の復旧自身のコミットより先に再生
                // できる。
                store.recordRecoveryAdmission(current.tenantId(),
                        current.sessionId(), current.turnId(), owner,
                        previousEventEpoch, previousEventEpoch,
                        attachment.eventEpoch(),
                        current.harnessLastEventId() == null ? 0
                                : current.harnessLastEventId());
                requireLease(leaseLost);
                current = store.findTurn(current.tenantId(),
                        current.sessionId(), current.turnId()).orElseThrow();
            }
            if (recoveredCancellation) {
                Admission admission = harness.cancelManagedRuntime(
                        session.tenantId(), session.sessionId(),
                        current.promptId(), runtimeRecovery.getCheckpointId(),
                        runtimeRecovery.getActivationId());
                requireLease(leaseLost);
                if (!attachment.eventEpoch().equals(admission.eventEpoch())) {
                    throw new IllegalStateException(
                            "Hosted Harness recovery epoch changed");
                }
            } else {
                Admission admission = harness.continueManagedRuntime(
                        session.tenantId(), session.sessionId(),
                        current.promptId(), runtimeRecovery.getCheckpointId(),
                        runtimeRecovery.getActivationId());
                requireLease(leaseLost);
                if (!attachment.eventEpoch().equals(admission.eventEpoch())
                        || admission.lastEventId()
                                < attachment.lastEventId()) {
                    throw new IllegalStateException(
                            "Hosted Harness recovery watermark changed");
                }
                store.recordRecoveryAdmission(current.tenantId(),
                        current.sessionId(), current.turnId(), owner,
                        attachment.eventEpoch(), attachment.eventEpoch(),
                        admission.eventEpoch(), admission.lastEventId());
                current = store.findTurn(current.tenantId(),
                        current.sessionId(), current.turnId()).orElseThrow();
            }
        } else if ("CANCELLING".equals(claimed.status())) {
            // A CANCELLING Turn does not submit, so generation bind is not
            // its gate: the plain attach holds the replacement Session, and
            // the cancel itself is the terminal act — the next Turn's
            // takeover adopt moves the generation when anything continues
            // (bindCAS would otherwise fail boot-old != boot-new, failing
            // the Turn as hosted_harness_generation_mismatch while the
            // cancel was never issued, wedging every later prompt and the
            // Session close).
            // CANCELLING のターンは送信しないため、世代のバインドを条件としない。
            // 通常の接続が後継セッションを保持し、キャンセルそのものが終端操作になる。続行する処理があれ
            // ば、次のターンで引き継ぐ際に世代が移る。ここで bindCAS を行うと boot-old != boot-new
            // で失敗し、キャンセルを送っていないのに hosted_harness_generation_mismatch でターンが失敗し、
            // 以後のプロンプトとセッション終了がすべて進まなくなる。
            try {
                cancelOriginalTurn(session, claimed);
                requireLease(leaseLost);
            } catch (HarnessHttpFailure error) {
                // The plain cancel route aborts only a live, in-memory
                // Turn; on a freshly attached Session whose parked Turn its
                // old generation owned (a requested approval died with that
                // owner), a coded 409 is the honest answer and re-issuing
                // the same cancel cannot settle the Turn either. Adopt the
                // attach epoch below and open the stream instead: the
                // replay surfaces the pending Action, whose durable
                // resolution the next redispatch settles as this cancel.
                // 通常のキャンセルはメモリ上で稼働中のターンだけを中止する。新たに接続したセッションに以前の
                // 世代が所有していた保留中のターンがあり、要求中の承認もその所有者とともに失われたなら、
                // コード付き 409 を返すのが正しい。同じキャンセルを送っても確定しない。以下で接続時の epoch
                // を採用してストリームを開く。再生で保留中のアクションが見つかり、その永続的な解決を次の
                // ディスパッチがこのキャンセルとして確定する。
                if (error.getStatusCode() != 409
                        || !"hosted_turn_recovery_required"
                                .equals(error.getErrorCode())) {
                    throw error;
                }
                LOG.info("Hosted Harness cancel lands on no live Turn;"
                                + " streaming the parked Turn instead"
                                + " tenant={} session={} turn={}",
                        claimed.tenantId(), claimed.sessionId(),
                        claimed.turnId());
            }
            // The plain attach minted this generation's own epoch: the
            // SSE that follows must stream THAT epoch, or the daemon
            // rejects the channel on epoch mismatch (R8-1'). Only the epoch
            // moves, though — the consumed watermark must NOT jump to the
            // attach's journal tail, or a committed-but-undelivered tail
            // (including this Turn's own turn.settled) is skipped forever
            // while no action left can produce another terminal event
            // (R10-3).
            // 通常の接続がこの世代用に発行した epoch を後続の SSE でも使う。異なる epoch ならデーモンが
            // チャネルを拒否する（R8-1'）。更新するのは epoch のみ。処理済み位置を接続時のジャーナル末尾
            // まで進めると、このターン自身の turn.settled を含め、コミット済みで未配信の末尾が永久に読み飛
            // ばされ、別の終端イベントを生成できる操作も残らない（R10-3）。
            current = claimed;
            String priorEpoch = current.harnessEventEpoch();
            if (!attachment.eventEpoch().equals(priorEpoch)) {
                // Turn and Session epochs are expected separately: on a
                // CANCELLING Turn whose own epoch was never recorded the
                // Session may still carry an earlier Turn's, and the CAS
                // must name each as it stands rather than assume equality.
                // ターンとセッションの epoch は別々に比較する。自身の epoch を記録していない CANCELLING
                // ターンでも、セッションには以前のターンの epoch が残り得る。CAS に両者が等しいと仮定した値
                // を渡さず、それぞれの現値を指定する。
                store.recordRecoveryAdmission(current.tenantId(),
                        current.sessionId(), current.turnId(), owner,
                        priorEpoch, session.harnessEventEpoch(),
                        attachment.eventEpoch(),
                        current.harnessLastEventId() == null ? 0
                                : current.harnessLastEventId());
                requireLease(leaseLost);
                current = store.findTurn(current.tenantId(),
                        current.sessionId(), current.turnId()).orElseThrow();
            }
            cancelledOnAttach = true;
        } else {
            // #14387: a workflow Turn re-submitted onto a different
            // generation may double-run its script — its prior submission
            // may have been admitted by the lost generation without
            // recording it (R10-4). The same live boot is safe: the
            // daemon dedupes the replayed admission, so the drive falls
            // through to the 409 adopt and the stream. Refuse only with
            // evidence the generation changed.
            // #14387。失われた世代で送信が記録される前に受理されていた可能性があり、別の世代に
            // ワークフローターンを送り直すとスクリプトが二重に動くおそれがある（R10-4）。
            // 同じ起動世代が稼働中ならデーモンが受付の再送を重複排除するため、409 を受けて採用する経路から
            // ストリームへ進める。世代交代の証拠があるときだけ拒否する。
            if (claimed.harnessEventEpoch() == null
                    && claimed.submissionAttempted()
                    && isWorkflowLaunchTurn(claimed)
                    && !attachment.bootId().equals(session.harnessBootId())) {
                return blockWorkflowRecovery(claimed, leaseLost);
            }
            boolean bound;
            if (claimed.submissionAttempted()
                    && claimed.harnessEventEpoch() != null
                    && session.harnessBootId() != null
                    && !attachment.bootId().equals(session.harnessBootId())) {
                // A plain attach after adoption: bindHarness provably
                // refuses this shape because the Turn already posted an
                // epoch, so the generation must move on its own store CAS
                // first — owner, live lease, expected = the row's boot id.
                // Losing that CAS means someone else adopted meanwhile,
                // and no host may keep the Turn through here (R8-1).
                // 世代採用後の通常接続。このターンは epoch をすでに記録しており bindHarness では確実に拒否さ
                // れるため、所有者、有効なリース、行の起動 ID を期待値とするストアの CAS で先に世代を移す。
                // その CAS に失敗したら別の所有者が先に採用している。この経路でホストがターンを持ち続けては
                // ならない（R8-1）。
                if (!store.bindRecoveredHarness(session.tenantId(),
                        session.sessionId(), claimed.turnId(), owner,
                        session.harnessBootId(), attachment.bootId())) {
                    return fail(claimed,
                            "hosted_harness_recovery_generation_mismatch",
                            "Hosted Harness recovery generation changed.");
                }
                session = store.requireSession(session.tenantId(),
                        session.sessionId());
                // The plain attach minted its own epoch: the stream's
                // epoch must move to this generation as well, or the
                // follow-on SSE is rejected (R8-1').
                // 通常の接続で新たな epoch が発行されたため、ストリームもこの世代の epoch に移す。
                // そうしなければ後続の SSE が拒否される（R8-1'）。
                current = store.findTurn(claimed.tenantId(),
                        claimed.sessionId(), claimed.turnId()).orElseThrow();
                String priorEpoch = current.harnessEventEpoch();
                if (!attachment.eventEpoch().equals(priorEpoch)) {
                    // Only the epoch moves: the consumed watermark must NOT
                    // jump to the attach's journal tail — anything the
                    // prior generation committed but never delivered
                    // (including this Turn's turn.settled) would be skipped
                    // forever, and nothing left can produce another
                    // terminal event (R10-3).
                    // 移すのは epoch だけである。処理済み位置を接続時のジャーナル末尾に飛ばすと、以前の世代が
                    // コミットしてまだ配信していないすべてのイベント（このターンの turn.settled を含む）が永久
                    // に読み飛ばされる。終端イベントを改めて生成できる処理は残っていない（R10-3）。
                    store.recordRecoveryAdmission(current.tenantId(),
                            current.sessionId(), current.turnId(), owner,
                            priorEpoch, priorEpoch, attachment.eventEpoch(),
                            current.harnessLastEventId() == null ? 0
                                    : current.harnessLastEventId());
                    requireLease(leaseLost);
                    current = store.findTurn(current.tenantId(),
                            current.sessionId(), current.turnId())
                            .orElseThrow();
                }
            }
            bound = store.bindHarness(session.tenantId(),
                    session.sessionId(), claimed.turnId(), owner,
                    attachment.bootId());
            if (!bound && claimed.submissionAttempted()
                    && claimed.harnessEventEpoch() == null
                    && session.harnessBootId() != null
                    && !attachment.bootId().equals(session.harnessBootId())
                    && store.withdrawSubmissionAttempted(claimed.tenantId(),
                            claimed.sessionId(), claimed.turnId(), owner)) {
                // G3: the Turn carries no event epoch, so the mark's
                // generation never consumed an admission reply; withdraw
                // it so the adopted generation may submit. A null epoch
                // does not prove non-admission (R10-4): a settled admission
                // from the old generation replays idempotently on the
                // journal under the same commandId, and an admission still
                // unsettled answers the resubmit with a coded 409 the
                // submit block adopts into an epoch migration instead of
                // withdrawing a second time.
                // G3。ターンにイベントの epoch がなく、印を付けた世代では受付応答を取り込んでいないため、
                // 印を取り消し、採用した世代から送信できるようにする。epoch が null でも未受付とは証明でき
                // ない（R10-4）。以前の世代で受付が確定していれば同じ commandId でジャーナルから冪等に再生さ
                // れる。未確定なら再送はコード付き 409 を返し、送信側でこれを取り込んで epoch を移す。
                // 再度取り消すことはない。
                LOG.info("Withdrew the submission mark of a never-replied"
                                + " Turn tenant={} session={} turn={}"
                                + " formerGeneration={} adoptedGeneration={}",
                        claimed.tenantId(), claimed.sessionId(),
                        claimed.turnId(), session.harnessBootId(),
                        attachment.bootId());
                submissionAttempted.set(false);
                // Read the row again: a cancel that landed after the claim
                // is invisible in `claimed`, and acting on that stale status
                // would submit a live execution only to cancel it below.
                // 行を読み直す。処理権を取得した後で届いたキャンセルは claimed に反映されない。
                // その古い状態で判断すると、実行を送信してから下で直ちに取り消すことになる。
                TurnRecord afterWithdraw = store.findTurn(claimed.tenantId(),
                        claimed.sessionId(), claimed.turnId())
                        .orElse(claimed);
                if ("CANCELLING".equals(afterWithdraw.status())) {
                    // Cancelled before any generation admitted durably:
                    // with the mark withdrawn the Turn is exactly the case
                    // the early gate fast-cancels, so it must not be
                    // re-dispatched into a live execution at the adopted
                    // generation first.
                    // どの世代でも永続的に受け付ける前にキャンセルされた。印を取り消せば冒頭の判定で即座に
                    // キャンセルする場合と同じなので、先に新たな世代へ再ディスパッチして実行を開始してはなら
                    // ない。
                    store.cancelBeforeAdmission(claimed.tenantId(),
                            claimed.sessionId(), claimed.turnId(), owner);
                    return true;
                }
                bound = store.bindHarness(session.tenantId(),
                        session.sessionId(), claimed.turnId(), owner,
                        attachment.bootId());
            }
            if (!bound) {
                // The lost bind/withdraw CAS usually proves another owner
                // holds the Turn (R8-1); fail() re-reads the row and its
                // reconcile re-binds under this host's lease, so a recorded
                // admission is cancelled only while this host still owns
                // the dispatch.
                // バインドまたは取り消しの CAS に失敗した場合、通常は別の所有者がターンを保持している
                // （R8-1）。fail() は行を読み直し、照合時にこのホストのリース下で再バインドする。そのため、
                // 記録済みの受付をキャンセルするのは、このホストがまだディスパッチを所有している場合に限る。
                return fail(claimed, "hosted_harness_generation_mismatch",
                        "Hosted Harness generation changed.");
            }
            requireLease(leaseLost);
            current = store.findTurn(claimed.tenantId(),
                    claimed.sessionId(), claimed.turnId()).orElseThrow();
            // 【補足】epoch が未記録＝まだプロンプトを Harness に送っていない（または応答を受け取れなかった）。
            // 送信前に「送信を試みた」印を DB に書いておく。これにより、送信直後にプロセスが落ちても
            // 再実行時に「受理されたかもしれない」と分かり、無条件の二重送信を避けられる。
            if (current.harnessEventEpoch() == null) {
                store.markSubmissionAttempted(current.tenantId(),
                        current.sessionId(), current.turnId(), owner);
                submissionAttempted.set(true);
                // 【補足】ingest=true は「イベント取り込み（push）方式」: Harness がイベントを制御プレーンへ直接送ってくる。
                // false なら従来の「ストリーム（pull）方式」: このクラスが SSE ストリームを開いて読みに行く。
                boolean ingest = eventIngestEnabled && harness.supportsEventIngest();
                Admission admission = null;
                try {
                    admission = ingest
                            ? harness.submit(session.tenantId(), session.sessionId(),
                                    current.promptId(), current.input(),
                                    current.payloadDigest(), current.turnId())
                            : harness.submit(session.tenantId(),
                                    session.sessionId(), current.promptId(),
                                    current.input(), current.payloadDigest());
                    requireLease(leaseLost);
                } catch (HarnessHttpFailure error) {
                    // A coded 409 on this prompt proves the mark's lineage:
                    // a prior generation's admission reply was lost, so no
                    // epoch was ever recorded, yet the daemon durably holds
                    // THIS prompt accepted and unsettled — re-POSTing can
                    // never replay it. Adopt the attach's epoch with the
                    // consumed watermark kept, then open the stream: the
                    // replay surfaces the parked Turn (a requested Action
                    // resolves durably, and a later redispatch drives what
                    // it unlocks — R10-4). Without the prior mark this code
                    // names a different Turn's work, so it stays a failure.
                    // このプロンプトに対するコード付き 409 は、印の由来を証明する。以前の世代の受付応答を失
                    // って epoch は一度も記録されなかったが、デーモンにはこのプロンプト自体が受付済み・未確定
                    // として永続化されており、POST の繰り返しでは再生できない。処理済み位置を維持したまま接続
                    // 時の epoch を採用し、ストリームを開く。再生で保留中のターンが現れ、要求済みのアクション
                    // が永続的に解決されると、後続のディスパッチが可能になった処理を進める（R10-4）。
                    // 以前の印がなければこのコードは別のターンの処理を指すため、失敗として扱う。
                    if (error.getStatusCode() != 409
                            || !"hosted_prompt_recovery_required"
                                    .equals(error.getErrorCode())
                            || !claimed.submissionAttempted()) {
                        throw error;
                    }
                    LOG.info("Hosted Harness already holds the Turn's"
                                    + " prompt tenant={} session={} turn={}"
                                    + " adoptedGeneration={}",
                            current.tenantId(), current.sessionId(),
                            current.turnId(), attachment.bootId());
                    store.recordRecoveryAdmission(current.tenantId(),
                            current.sessionId(), current.turnId(), owner,
                            null, session.harnessEventEpoch(),
                            attachment.eventEpoch(),
                            current.harnessLastEventId() == null ? 0
                                    : current.harnessLastEventId());
                    requireLease(leaseLost);
                    current = store.findTurn(current.tenantId(),
                            current.sessionId(), current.turnId())
                            .orElseThrow();
                    // The attach may have driven this prompt's parked
                    // execution to a continuation-ready phase. Opening the
                    // stream alone never settles such a park — the daemon's
                    // only continuation entry is the continue route — so
                    // drive it here under the same watermark guards as the
                    // bound recovery arm (#17521). A park that is not
                    // continuation-ready (a requested Action) keeps the
                    // stream semantics: its durable resolution drives a
                    // later redispatch.
                    // 接続によって、このプロンプトの保留中の実行が続行可能な段階まで進んでいる場合がある。
                    // ストリームを開くだけでは確定しない。デーモンの続行の入口は continue 経路だけなので、
                    // バインド済みの復旧と同じ処理済み位置の検査を行ってここで続行する（#17521）。
                    // 要求中のアクションなど続行可能になっていない保留についてはストリームの扱いを維持し、
                    // 永続的に解決した後で再ディスパッチする。
                    if (runtimeRecovery != null
                            && runtimeRecovery.isContinuationReady()) {
                        // #14387: continuing a workflow re-runs its
                        // deterministic in-process script while the first
                        // run's outcome stays unwitnessed.
                        // #14387。ワークフローを続行すると、初回の結果を観測できないまま、同じ決定的なプロセス内
                        // スクリプトを再実行してしまう。
                        if (isWorkflowLaunchTurn(claimed)) {
                            return blockWorkflowRecovery(claimed, leaseLost);
                        }
                        if (attachment.eventEpoch() == null
                                || attachment.lastEventId() == null) {
                            return fail(claimed,
                                    "managed_runtime_recovery_watermark_missing",
                                    "Hosted Harness recovery did not return an"
                                            + " event watermark.");
                        }
                        Admission continuation = harness.continueManagedRuntime(
                                session.tenantId(), session.sessionId(),
                                current.promptId(),
                                runtimeRecovery.getCheckpointId(),
                                runtimeRecovery.getActivationId());
                        requireLease(leaseLost);
                        if (!attachment.eventEpoch()
                                        .equals(continuation.eventEpoch())
                                || continuation.lastEventId()
                                        < attachment.lastEventId()) {
                            throw new IllegalStateException(
                                    "Hosted Harness recovery watermark changed");
                        }
                        store.recordRecoveryAdmission(current.tenantId(),
                                current.sessionId(), current.turnId(), owner,
                                attachment.eventEpoch(), attachment.eventEpoch(),
                                continuation.eventEpoch(),
                                continuation.lastEventId());
                        current = store.findTurn(current.tenantId(),
                                current.sessionId(), current.turnId())
                                .orElseThrow();
                    }
                }
                if (admission != null) {
                    if (!ingest) {
                        store.recordAdmission(current.tenantId(),
                                current.sessionId(), current.turnId(), owner,
                                admission.eventEpoch(), admission.lastEventId());
                    } else if (store.recordAdmissionHandOff(current.tenantId(),
                            current.sessionId(), current.turnId(), owner,
                            admission.eventEpoch(), admission.lastEventId(),
                            AgentStateStore.HARNESS_DISPATCH_OWNER_PREFIX + attachment.bootId(),
                            leaseDuration)) {
                        // The Harness now holds the lease and pushes the
                        // Turn's events; no stream opens here.
                        // ここからは Harness がリースを保持してターンのイベントをプッシュする。
                        // ここではストリームを開かない。
                        return true;
                    }
                    current = store.findTurn(current.tenantId(),
                            current.sessionId(), current.turnId())
                            .orElseThrow();
                }
            }
        }
        if ("CANCELLING".equals(current.status())
                && !recoveredCancellation && !cancelledOnAttach) {
            cancelOriginalTurn(session, current);
        }
        // 【補足】別の Harness インスタンスがこのセッションのイベント送信を担っている（プル保持者 holder がいる）なら、
        // ここでストリームを開かずに、その保持者へリースを引き渡す。いなければ処理済み位置からストリームを開いて読む。
        String holder = harness.pullHolderBoot(session.tenantId(), session.sessionId());
        if (holder != null) {
            return handOffToHolder(current, holder, leaseLost);
        }
        long lastEventId = current.harnessLastEventId() == null ? 0
                : current.harnessLastEventId();
        try (SourceStream stream = harness.stream(
                session.tenantId(), session.sessionId(), lastEventId,
                current.harnessEventEpoch())) {
            return consumeStream(current, attachment.bootId(), stream,
                    leaseLost);
        }
    }

    // 【補足】Harness 側で復旧がブロックされた（HARNESS_RECOVERY_BLOCKED）ターンを「観測だけ」する。
    // 新たな送信や続行はせず、観測用ストリームでイベントを取り込み、Harness がブロックを解消して終端に至るのを待つ。
    private boolean observeBlockedHarness(TurnRecord turn, SessionRecord session,
            AtomicBoolean leaseLost) {
        long lastEventId = turn.harnessLastEventId() == null ? 0 : turn.harnessLastEventId();
        try {
            String holder = harness.pullHolderBoot(turn.tenantId(), turn.sessionId());
            if (holder != null) {
                // The holder's pusher reports a block that persists with its own end marker.
                // 保持者の送信側がブロック状態を報告し、その専用の終了マーカーとともに永続化される。
                return handOffToHolder(turn, holder, leaseLost);
            }
            try (SourceStream stream = harness.observeStream(turn.tenantId(), turn.sessionId(),
                    session.harnessBootId(), lastEventId, turn.harnessEventEpoch())) {
                requireLease(leaseLost);
                if (!Objects.equals(turn.harnessEventEpoch(), stream.eventEpoch())) {
                    throw new IllegalStateException("Hosted Harness event epoch changed");
                }
                if (!stream.recoveryBlocked(lastEventId)) {
                    return consumeStream(turn, session.harnessBootId(), stream, leaseLost);
                }
            }
        } catch (RuntimeException error) {
            LOG.warn("Managed Harness recovery observation deferred tenant={} session={} turn={}",
                    turn.tenantId(), turn.sessionId(), turn.turnId(), error);
        }
        // No execution takeover, submit or continuation belongs to this
        // lane. Unavailable evidence retains the original unsettled park.
        // この経路では実行の引き継ぎ、送信、続行はいずれも行わない。証拠を取得できなければ、元の未確定の
        // 保留状態を維持する。
        if (leaseLost.get()) {
            return false;
        }
        return store.markTurnRecoveryBlocked(turn.tenantId(), turn.sessionId(),
                turn.turnId(), owner, AgentStateStore.HARNESS_RECOVERY_BLOCKED,
                "The Hosted Harness outcome remains unconfirmed; awaiting its journal.");
    }

    // A Session whose work poller is reached only through its poll never streams. The holder takes the Turn's
    // lease first, since a pusher that starts before it would be refused, and then pushes from the consumed
    // cursor. A failed push leaves the lease to lapse into today's recovery.
    // 作業ポーラーからのポーリングを通じてしか接触できないセッションはストリームを開かない。
    // 先に送信を始めると拒否されるため、保持者がまずターンのリースを取得し、処理済みカーソルの位置から
    // プッシュする。送信に失敗すればリースが失効し、既存の復旧処理に移る。
    private boolean handOffToHolder(TurnRecord turn, String holderBoot, AtomicBoolean leaseLost) {
        requireLease(leaseLost);
        if (!store.recordStreamHandOff(turn.tenantId(), turn.sessionId(), turn.turnId(), owner,
                turn.harnessEventEpoch(), AgentStateStore.HARNESS_DISPATCH_OWNER_PREFIX + holderBoot,
                leaseDuration)) {
            throw new IllegalStateException("Turn dispatch lease was lost before the hand-off");
        }
        try {
            harness.pushEvents(turn.tenantId(), turn.sessionId(), turn.turnId(), turn.promptId(),
                    turn.harnessEventEpoch(), turn.harnessLastEventId() == null ? 0 : turn.harnessLastEventId());
        } catch (RuntimeException failure) {
            LOG.warn("Managed Harness event push failed; the Turn waits for its lease to lapse tenant={}"
                            + " session={} turn={} failure={}", turn.tenantId(), turn.sessionId(),
                    turn.turnId(), failure.getClass().getSimpleName());
        }
        return true;
    }

    // 【補足】イベントストリームを読み、DB に記録していくループ（pull 方式の中心）。仕組み:
    //   - 読み取りは別スレッド（readStream）が行い、有界キュー incoming（BlockingQueue）に詰める。
    //     このスレッドはキューから取り出して HarnessEventRecorder に渡す（生産者-消費者パターン）。
    //     読み取りを分けることで、ブロッキングする stream.next() を待ちながらも、時間ベースの処理を挟める。
    //   - recorder はイベントをバッチにまとめ、件数/バイト数の上限か batchInterval 経過で flush（DB 書き込み）する。
    //   - 15 秒ごとに未書き込み分を flush し、キューが空なら「Harness 側で復旧がブロックされていないか」を問い合わせ、
    //     ブロックされていれば HARNESS_RECOVERY_BLOCKED に置いて終了する（ストリームが無言のまま止まるのを防ぐ）。
    //   - recorder.accept() が true（ターン終了イベントを記録）なら決着として true を返す。
    //   - ストリームが終端イベント無しで終わったら、アクション（利用者の承認待ち）で一時停止中なら park して true、
    //     そうでなければ異常として例外（呼び出し元で再試行に回る）。
    // 時刻に System.nanoTime() を使うのは、壁時計の変更に影響されない経過時間計測のため（Java と同じ）。
    private boolean consumeStream(TurnRecord turn, String bootId,
            SourceStream stream, AtomicBoolean leaseLost) {
        int capacity = Math.max(128, batchMaxEvents * 2);
        BlockingQueue<StreamItem> incoming =
                new ArrayBlockingQueue<>(capacity);
        Future<?> reader = executor.submit(() -> readStream(stream,
                incoming));
        HarnessEventRecorder recorder = new HarnessEventRecorder(store,
                projector, turn, owner, bootId, stream.eventEpoch(),
                batchMaxEvents, batchMaxBytes, () -> requireLease(leaseLost));
        long flushAt = 0;
        long statusAt = System.nanoTime() + TimeUnit.SECONDS.toNanos(15);
        long lastEventId = turn.harnessLastEventId() == null ? 0 : turn.harnessLastEventId();
        try {
            while (true) {
                if (System.nanoTime() >= statusAt) {
                    recorder.flush();
                    flushAt = 0;
                    // An unavailable advisory read must not replace the stream's
                    // authoritative terminal event or its bounded idle failure.
                    // 補助的な読み取りが利用できなくても、ストリームが確定的に示す終端イベントや、アイドル時間
                    // の上限に達した失敗をそれで上書きしてはならない。
                    boolean recoveryBlocked = false;
                    try {
                        recoveryBlocked = incoming.isEmpty() && stream.recoveryBlocked(lastEventId);
                    } catch (HarnessTransportFailure error) {
                        LOG.warn("Managed Harness recovery probe is unavailable"
                                        + " tenant={} session={} turn={} failure={}",
                                turn.tenantId(), turn.sessionId(), turn.turnId(),
                                error.getClass().getSimpleName());
                    }
                    if (recoveryBlocked && incoming.isEmpty()) {
                        requireLease(leaseLost);
                        boolean parked = store.markTurnRecoveryBlocked(turn.tenantId(),
                                turn.sessionId(), turn.turnId(), owner,
                                AgentStateStore.HARNESS_RECOVERY_BLOCKED,
                                "The Hosted Harness stopped with recovery blocked;"
                                        + " reconcile its saved execution before continuing.");
                        if (!parked) {
                            LOG.warn("Managed Harness recovery-blocked mark lost to a lease CAS"
                                            + " tenant={} session={} turn={}",
                                    turn.tenantId(), turn.sessionId(), turn.turnId());
                        }
                        return parked;
                    }
                    statusAt = System.nanoTime() + TimeUnit.SECONDS.toNanos(15);
                }
                StreamItem item = take(incoming, recorder.isEmpty(), flushAt, statusAt);
                if (item == null) {
                    recorder.flush();
                    flushAt = 0;
                    continue;
                }
                if (item.error() != null) {
                    throw item.error();
                }
                if (item.end()) {
                    recorder.flush();
                    if (store.parkTurnForAction(turn.tenantId(), turn.sessionId(),
                            turn.turnId(), owner)) {
                        return true;
                    }
                    throw new IllegalStateException(
                            "Hosted Harness stream ended before a terminal"
                                    + " event");
                }
                SourceEvent source = item.event();
                requireLease(leaseLost);
                if (source.id() != null) {
                    lastEventId = Math.max(lastEventId, source.id());
                }
                boolean wasEmpty = recorder.isEmpty();
                if (recorder.accept(source)) {
                    return true;
                }
                if (recorder.isEmpty()) {
                    flushAt = 0;
                } else if (wasEmpty) {
                    flushAt = System.nanoTime() + batchInterval.toNanos();
                }
            }
        } finally {
            reader.cancel(true);
        }
    }

    // 【補足】読み取りスレッド本体。イベントを 1 件ずつキューへ入れ、正常終了なら end=true、例外なら error 付きの
    // 項目を入れて消費側に伝える。消費側の finally で reader.cancel(true) されると割り込み（interrupt）で終わる。
    private static void readStream(SourceStream stream,
            BlockingQueue<StreamItem> incoming) {
        try {
            for (SourceEvent event = stream.next(); event != null;
                    event = stream.next()) {
                incoming.put(new StreamItem(event, null, false));
            }
            incoming.put(new StreamItem(null, null, true));
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
        } catch (RuntimeException error) {
            try {
                incoming.put(new StreamItem(null, error, false));
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
            }
        }
    }

    // 【補足】次の項目を待つ。待ち時間は「バッチが空なら次の状態確認まで、空でなければ flush 予定時刻か状態確認の早い方」。
    // 時間切れなら null を返し、呼び出し側で flush する。
    private StreamItem take(BlockingQueue<StreamItem> incoming,
            boolean batchEmpty, long flushAt, long statusAt) {
        try {
            long deadline = batchEmpty ? statusAt : Math.min(flushAt, statusAt);
            long remaining = Math.max(1, deadline - System.nanoTime());
            return incoming.poll(remaining, TimeUnit.NANOSECONDS);
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException(
                    "Managed event batching was interrupted", error);
        }
    }

    // 【補足】キューに流す 1 項目。event / error / end（ストリーム終了）のいずれか 1 つを表す。
    private record StreamItem(SourceEvent event, RuntimeException error,
            boolean end) {
    }

    // 【補足】ランタイムの起動を開始し、公開イベント environment.provisioning を（重複なしで）記録する。
    // 戻り値の CompletableFuture（Java の非同期結果）で完了を待てる。機能無効なら null。
    private CompletableFuture<Void> warmRuntime(SessionRecord session,
            TurnRecord turn) {
        if (!runtimeWarmer.isEnabled()) {
            return null;
        }
        String startKey = "runtime:start:" + turn.turnId();
        store.appendPublicEventIfAbsent(session.tenantId(),
                session.sessionId(), turn.turnId(),
                "environment.provisioning", Map.of(), false, startKey);
        try {
            return runtimeWarmer.warm(session.sessionId()).whenComplete(
                    (ignored, error) -> runtimeWarmResult(session, turn,
                            error)).toCompletableFuture();
        } catch (RuntimeException error) {
            runtimeWarmResult(session, turn, error);
            return CompletableFuture.failedFuture(error);
        }
    }

    // 【補足】ターン送信前にランタイム（ワークスペースの作業環境）が使える状態になるまで待つ。
    // ワークスペースなし・送信済み・機能無効なら待たずに true。待機ループ（最大 preparationTimeout）:
    //   1. 毎回リースと状態を確認。所有権を失った/終了済みなら false。取り消し中なら送信前取り消しを確定して false
    //   2. 起動完了を最大 1 秒ずつ待つ（待つ間も 1. を繰り返すため）
    //   3. 再試行可能な失敗なら retryInitialDelay 後に起動をやり直す。再試行不可・タイムアウトなら例外
    private boolean prepareRuntime(SessionRecord session, TurnRecord turn,
            AtomicBoolean leaseLost) {
        long started = System.nanoTime();
        CompletableFuture<Void> warming = warmRuntime(session, turn);
        if (warming == null || session.workspace() == null
                || turn.submissionAttempted()) {
            return true;
        }
        long retryAt = 0;
        boolean ready = false;
        try {
            while (true) {
                requireLease(leaseLost);
                TurnRecord current = store.findTurn(turn.tenantId(),
                        turn.sessionId(), turn.turnId()).orElse(null);
                if (current == null || !owner.equals(current.dispatchOwner())
                        || current.dispatchLeaseUntil() == null
                        || current.dispatchLeaseUntil() < clock.millis()
                        || !Set.of("ACCEPTED", "RUNNING", "CANCELLING")
                                .contains(current.status())) {
                    return false;
                }
                if ("CANCELLING".equals(current.status())) {
                    store.cancelBeforeAdmission(turn.tenantId(),
                            turn.sessionId(), turn.turnId(), owner);
                    return false;
                }
                if (ready) {
                    return true;
                }
                long remaining = preparationTimeout.toNanos()
                        - (System.nanoTime() - started);
                if (remaining <= 0) {
                    throw new RuntimeBrokerException(503,
                            "runtime_preparation_timeout",
                            "Managed Runtime preparation timed out.", false);
                }
                if (warming == null) {
                    long delay = retryAt - System.nanoTime();
                    if (delay > 0) {
                        TimeUnit.NANOSECONDS.sleep(Math.min(remaining,
                                Math.min(delay, TimeUnit.SECONDS.toNanos(1))));
                        continue;
                    }
                    warming = warmRuntime(session, turn);
                }
                try {
                    warming.get(Math.min(remaining, TimeUnit.SECONDS.toNanos(1)),
                            TimeUnit.NANOSECONDS);
                    ready = true;
                } catch (TimeoutException pending) {
                    // Recheck cancellation and the dispatch lease while waiting.
                    // 待機中もキャンセルの有無とディスパッチリースを再確認する。
                } catch (ExecutionException error) {
                    Throwable cause = error.getCause();
                    while (cause instanceof CompletionException
                            && cause.getCause() != null) {
                        cause = cause.getCause();
                    }
                    if (!(cause instanceof RuntimeBrokerException broker)) {
                        throw new RuntimeBrokerException(503, "runtime_warm_failed",
                                "Managed Runtime preparation failed.", false, cause);
                    }
                    if (!broker.isRetryable()) {
                        throw broker;
                    }
                    retryAt = System.nanoTime() + retryInitialDelay.toNanos();
                    warming = null;
                }
            }
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException("Managed Runtime preparation was interrupted", error);
        }
    }

    static boolean identityProbeTimedOut(Throwable error) {
        // Control-plane does not depend on runtime-host. The probe type is
        // the stable name of MacOsIdentityProbeTimeoutException.
        // 制御プレーンは runtime-host に依存しない。プローブの型名には
        // MacOsIdentityProbeTimeoutException の安定した名前を使う。
        for (Throwable current = error; current != null; current = current.getCause()) {
            if ("MacOsIdentityProbeTimeoutException"
                    .equals(current.getClass().getSimpleName())) {
                return true;
            }
        }
        return false;
    }

    // 【補足】ランタイム起動の結果を公開イベント（environment.ready / environment.failed 等）として記録する。
    // macOS の識別プローブのタイムアウトは利用者向けには出さず、ログだけにする。
    void runtimeWarmResult(SessionRecord session, TurnRecord turn,
            Throwable error) {
        if (error != null && identityProbeTimedOut(error)) {
            LOG.warn(
                    "Managed Runtime warm probe timed out tenant={} session={} turn={}",
                    session.tenantId(), session.sessionId(), turn.turnId(),
                    error);
            return;
        }
        String suffix = error == null ? "ready" : "failed";
        String type = "environment." + suffix;
        Map<String, Object> data = error == null ? Map.of()
                : Map.of("code", "runtime_warm_failed");
        if (error != null) {
            LOG.warn("Managed Runtime warm failed tenant={} session={} turn={}",
                    session.tenantId(), session.sessionId(), turn.turnId(),
                    error);
        }
        store.appendPublicEventIfAbsent(session.tenantId(),
                session.sessionId(), turn.turnId(), type, data, false,
                "runtime:" + suffix + ":" + turn.turnId());
    }

    // 【補足】Harness に「元のターンの取り消し」を送る。ワークスペースなしのセッションはセッション単位、
    // ありならプロンプト ID 指定で取り消す（遅れて届いても後続ターンを止めないため）。
    // recoverOriginalCancellation() は取り消し用の引き継ぎロード（以前の世代が持っていたターンを取り消すための再接続）。
    private void cancelOriginalTurn(SessionRecord session, TurnRecord turn) {
        if (session.workspace() == null) {
            harness.cancel(session.tenantId(), session.sessionId());
        } else {
            harness.cancelOriginalTurn(session.tenantId(), session.sessionId(), turn.promptId());
        }
    }

    private Attachment recoverOriginalCancellation(SessionRecord session, TurnRecord turn) {
        return session.workspace() == null
                ? harness.recoverManagedCancellation(session.tenantId(), session.sessionId())
                : harness.recoverManagedCancellation(session.tenantId(), session.sessionId(), turn.promptId());
    }

    // 【補足】Harness に受理済み（epoch 記録済み）の取り消し中ターンへ、取り消しを届ける。呼ばれる場面:
    //   - cancel() から直接（renewalDriven=false: 毎回送る）
    //   - coordinate() のリース更新成功のたび（renewalDriven=true: epoch ごとに 1 回だけ送るよう cancellations で制御）
    //   - recoverExpiredTurns() の保持中キャンセル再送
    // プル保持者が持つターンは保持者経由で送る（HELD_CANCEL_PACE の間隔制限付き）。通常の取り消しが
    // コード付き 409 で拒否された場合（以前の世代の保留ターン）は、TAKEOVER_LOAD_MIN_INTERVAL_MS 間隔で
    // 取り消し用の引き継ぎロードを行う。失敗はログだけにして、次の契機で再試行する。
    private void cancelAdmittedTurn(String tenantId, String sessionId,
            String turnId, boolean renewalDriven) {
        try {
            TurnRecord turn = store.findTurn(tenantId, sessionId, turnId)
                    .orElse(null);
            if (turn == null || !"CANCELLING".equals(turn.status())
                    || turn.harnessEventEpoch() == null) {
                return;
            }
            SessionRecord session = store.requireSession(tenantId,
                    sessionId);
            // A bound Session's Turn is cancelled like any other once
            // Workspace files are enabled: the Hosted Harness aborts the
            // Turn and settles its Runtime calls through their original
            // identities. Without the opt-in nothing may reach it.
            // ワークスペースのファイル機能が有効なら、バインド済みセッションのターンも他と同様にキャンセル
            // する。Hosted Harness がターンを中止し、各ランタイム呼び出しを元の識別情報で確定する。
            // 明示的に有効にしていなければ Harness に何も届けてはならない。
            if (session.workspace() != null
                    && !harness.isWorkspaceFilesAvailable()) {
                return;
            }
            // A pull holder keeps the Turn it pushes: the cancel reaches it
            // through its poll, paced across Java instances, and its pusher
            // ingests the terminal. It targets the prompt, so a late delivery
            // cannot stop a later Turn.
            // プル方式の保持者は送信中のターンを保持し続ける。キャンセルは Java インスタンスをまたいで送信
            // 間隔を調整したポーリングを通じて届き、保持者の送信側が終端を取り込む。対象をプロンプトで指定
            // するため、遅れて届いても後続ターンは止まらない。
            boolean held = turn.dispatchOwner() != null && turn.dispatchOwner()
                    .startsWith(AgentStateStore.HARNESS_DISPATCH_OWNER_PREFIX);
            if (held && !turn.dispatchOwner().equals(AgentStateStore.HARNESS_DISPATCH_OWNER_PREFIX
                    + harness.pullHolderBoot(tenantId, sessionId))) {
                return;
            }
            // Reuse the admitted owner; a cold connector cache re-attaches
            // only for the persisted cancellation, without requiring the
            // authority that admits new work.
            // 受付済みの所有者を再利用する。コネクターのキャッシュが空なら、永続化済みのキャンセルに限って
            // 再接続し、新規の作業を受け付ける権限は要求しない。
            if (held ? store.paceHeldCancel(tenantId, sessionId, turnId, HELD_CANCEL_PACE)
                    : session.harnessBootId() != null && store.bindHarness(tenantId,
                            sessionId, turnId, owner, session.harnessBootId())) {
                // Renewal requeues this poller while the Turn is still
                // settling, so only one renewal-driven poller may send the
                // cancel once per event epoch; a failed send releases the
                // claim so the next renewal retries it. A public cancel()
                // call always pays its own send: a takeover load re-armed
                // after a transient failure must be settled by the send it
                // re-requests, and the plain cancel is idempotent at the
                // daemon under the same identities.
                // ターンの確定中にリースが更新されるとこのポーラーは再びキューに入る。イベントの epoch
                // ごとに、更新を契機とするポーラーのうち一つだけが 1 回キャンセルを送れる。
                // 送信に失敗すれば処理権を解放し、次回の更新で再試行する。公開 cancel() の呼び出しは毎回自ら
                // 送信する。一時的な失敗後に再び有効にした引き継ぎロードは、その要求し直した送信で確定する
                // 必要があり、同じ識別情報に対する通常のキャンセルはデーモンで冪等となる。
                String cancelKey = key(tenantId, sessionId, turnId) + "\n"
                        + turn.harnessEventEpoch();
                if (!renewalDriven || cancellations.add(cancelKey)) {
                    try {
                        if (held) {
                            harness.cancelOriginalTurn(tenantId, sessionId, turn.promptId());
                        } else {
                            cancelOriginalTurn(session, turn);
                        }
                    } catch (HarnessHttpFailure error) {
                        if (error.getStatusCode() != 409
                                || !"hosted_turn_recovery_required"
                                        .equals(error.getErrorCode())) {
                            throw error;
                        }
                        // The coded refusal is a failed plain send: release
                        // the claim here and let the paced takeover below,
                        // not the claim, gate re-sends of this path.
                        // コード付き拒否は通常送信の失敗である。ここで処理権を解放し、この経路の再送の間隔は、
                        // 下で頻度を制限した引き継ぎによって調整する。
                        if (renewalDriven) {
                            cancellations.remove(cancelKey);
                        }
                        // The plain cancel route aborts only a live, in-memory
                        // Turn: a parked Turn its dead generation owned answers
                        // the coded refusal, and re-issuing that same cancel
                        // settles nothing (the round-9 wedge). The cancellation
                        // takeover load is the only route that pays it, so it
                        // goes out inline over THIS attachment — the stream the
                        // coordination already runs, or a pull holder's pusher,
                        // then lands the settle. A
                        // load the daemon can only answer with a plain attach
                        // pays nothing at that moment, and this method runs
                        // once per lease-renewal tick (~500ms): pace the load
                        // per Turn or every wedged wait costs ~4 requests/s of
                        // daemon work against the same Session (the round-10
                        // hot loop).
                        // 通常のキャンセルが中止できるのはメモリ上で稼働中のターンだけである。失われた世代が所有
                        // していた保留中のターンはコード付きの拒否を返し、同じキャンセルを繰り返しても確定しない
                        // （レビュー第 9 回）。確定に進めるのはキャンセル用の引き継ぎロードだけなので、
                        // この接続で同期的に送り、既存の調整用ストリームかプル方式の保持者の送信側が確定を
                        // 取り込む。デーモンが通常接続しか返せない時点ではロードで何も確定しない。
                        // このメソッドはリース更新ごと（約 500 ms）に動くため、ターン単位でロードの間隔を空け
                        // ないと、停滞する待機一つにつき同じセッションへの要求が毎秒約 4 件発生する（レビュー第
                        // 10 回）。
                        String paceKey = tenantId + '/' + sessionId + '/'
                                + turnId;
                        long now = clock.millis();
                        Long lastAttempt = takeoverPace.get(paceKey);
                        if (lastAttempt != null
                                && now - lastAttempt
                                        < TAKEOVER_LOAD_MIN_INTERVAL_MS) {
                            return;
                        }
                        takeoverPace.put(paceKey, now);
                        Attachment takeover =
                                recoverOriginalCancellation(session, turn);
                        HarnessRuntimeRecovery recovery =
                                takeover.runtimeRecovery();
                        if (recovery != null) {
                            if (!recovery.isCancellationReady()) {
                                throw new IllegalStateException("Hosted Harness"
                                        + " reported a cancellation recovery"
                                        + " that is not ready");
                            }
                            harness.cancelManagedRuntime(tenantId,
                                    sessionId, turn.promptId(),
                                    recovery.getCheckpointId(),
                                    recovery.getActivationId());
                        }
                    } catch (RuntimeException error) {
                        if (renewalDriven) {
                            cancellations.remove(cancelKey);
                        }
                        throw error;
                    }
                }
            }
        } catch (RuntimeException error) {
            LOG.warn("Managed Turn cancellation awaits lease renewal tenant={}"
                            + " session={} turn={} failure={}",
                    tenantId, sessionId, turnId,
                    error.getClass().getSimpleName());
        }
    }

    // Reconcile possible execution before retiring the Java driver. Legacy
    // cancellation remains Session-scoped; Workspace cancellation carries
    // this Turn's prompt through delivery so a delayed request cannot stop a
    // later Turn. Re-read the row because admission may have landed after
    // the original claim. A missing epoch still cannot authorize a cancel:
    // the submission mark may describe a refused, unadmitted input.
    // Java ドライバーを終了する前に、すでに実行された可能性を照合する。従来のキャンセルはセッション
    // 単位であり、ワークスペースのキャンセルは配信までこのターンのプロンプトを持ち回るため、遅着しても
    // 次のターンを止めない。処理権の取得後に受付が完了した可能性があるので、行を読み直す。epoch
    // がなければキャンセルを許可できない。送信済みの印だけでは入力が拒否され、受付に至らなかった可能性
    // もある。
    // 【補足】戻り値 true=「Harness 側の実行は止まった/確定済みと確認できた（安心して FAILED を書ける）」、
    // false=確認できない（呼び出し元 fail() は FAILED を書かずに保留や再試行に回す）。
    private boolean cancelAdmittedTurnBeforeTerminalFail(TurnRecord turn,
            boolean recoveryBlocked) {
        try {
            TurnRecord current = store.findTurn(turn.tenantId(),
                    turn.sessionId(), turn.turnId()).orElse(null);
            if (current == null) {
                return true;
            }
            SessionRecord session = store.requireSession(turn.tenantId(),
                    turn.sessionId());
            if (session.workspace() != null && inputSettlementConfirmed(session, current)) {
                return true;
            }
            if (current.harnessEventEpoch() == null) {
                // A missing admission reply cannot authorize a Session-scoped cancel.
                // 受付応答がないことを根拠に、セッション全体のキャンセルを許可してはならない。
                return false;
            }
            if (session.workspace() != null
                    && !harness.isWorkspaceFilesAvailable()) {
                return false;
            }
            if (recoveryBlocked && session.workspace() != null
                    && "RUNNING".equals(current.status())) {
                Attachment takeover = harness.recoverManagedFailureCancellation(
                        session.tenantId(), session.sessionId(), current.turnId(), owner,
                        current.promptId());
                HarnessRuntimeRecovery recovery = takeover.runtimeRecovery();
                if (recovery != null) {
                    if (!recovery.isCancellationReady()) {
                        return false;
                    }
                    harness.cancelManagedRuntime(session.tenantId(), session.sessionId(),
                            current.promptId(), recovery.getCheckpointId(), recovery.getActivationId());
                } else {
                    cancelOriginalTurn(session, current);
                }
                return session.workspace() == null || inputSettlementConfirmed(session, current);
            }
            if (session.harnessBootId() != null
                    && store.bindHarness(turn.tenantId(), turn.sessionId(),
                            turn.turnId(), owner, session.harnessBootId())) {
                try {
                    cancelOriginalTurn(session, current);
                } catch (HarnessHttpFailure parked) {
                    if (parked.getStatusCode() != 409
                            || !"hosted_turn_recovery_required".equals(parked.getErrorCode())) {
                        throw parked;
                    }
                    Attachment takeover = recoverOriginalCancellation(session, current);
                    HarnessRuntimeRecovery recovery = takeover.runtimeRecovery();
                    if (recovery != null) {
                        if (!recovery.isCancellationReady()) {
                            return false;
                        }
                        harness.cancelManagedRuntime(session.tenantId(), session.sessionId(),
                                current.promptId(), recovery.getCheckpointId(), recovery.getActivationId());
                    }
                }
                return session.workspace() == null || inputSettlementConfirmed(session, current);
            }
            return false;
        } catch (RuntimeException error) {
            LOG.warn("Managed Turn post-admission cancel failed tenant={}"
                            + " session={} turn={} failure={}",
                    turn.tenantId(), turn.sessionId(), turn.turnId(),
                    error.getClass().getSimpleName());
            return false;
        }
    }

    // 【補足】リースを失っていたら例外で処理を中断させる。DB 書き込みや Harness 呼び出しの前後で頻繁に呼び、
    // 所有権を失ったプロセスがターンの状態を書き換えないようにする（二重実行・競合書き込みの防止）。
    private static void requireLease(AtomicBoolean leaseLost) {
        if (leaseLost.get()) {
            throw new IllegalStateException("Turn dispatch lease was lost");
        }
    }

    // 【補足】Harness の復旧状態を問い合わせ、このターンのプロンプトの入力が確定済み（settled）かつ続行可能かを確認する。
    private boolean inputSettlementConfirmed(SessionRecord session, TurnRecord turn) {
        HarnessConnector.RecoveryStatus status = harness.inspectRecovery(
                session.tenantId(), session.sessionId(), turn.promptId());
        return status != null && turn.promptId().equals(status.promptId())
                && status.inputSettled() && status.continuationReady();
    }

    // 【補足】Harness 側で既に確定しているターンの結果を、ジャーナルの再生（ストリームの読み直し）で DB に取り込む。
    // 接続情報（キャッシュ済みの attachment）から epoch と世代を合わせ直してからストリームを開く。
    // 取り込めなければ、取り消し中なら再試行、それ以外は復旧待ち（park）に置く。
    private boolean replaySettledTurn(TurnRecord turn, String diagnostic) {
        try {
            SessionRecord session = store.requireSession(turn.tenantId(), turn.sessionId());
            Attachment attachment = harness.cachedRecoveryAttachment(turn.tenantId(), turn.sessionId());
            if (attachment == null || StringUtils.isBlank(attachment.bootId())
                    || StringUtils.isBlank(attachment.eventEpoch())) {
                throw new IllegalStateException("Settled Turn replay identity is unavailable");
            }
            TurnRecord current = store.findTurn(turn.tenantId(), turn.sessionId(), turn.turnId()).orElseThrow();
            if (!attachment.eventEpoch().equals(current.harnessEventEpoch())) {
                store.recordRecoveryAdmission(current.tenantId(), current.sessionId(), current.turnId(), owner,
                        current.harnessEventEpoch(), session.harnessEventEpoch(), attachment.eventEpoch(),
                        current.harnessLastEventId() == null ? 0 : current.harnessLastEventId());
                current = store.findTurn(turn.tenantId(), turn.sessionId(), turn.turnId()).orElseThrow();
            }
            if (!store.bindRecoveredHarness(current.tenantId(), current.sessionId(), current.turnId(), owner,
                    session.harnessBootId(), attachment.bootId())) {
                throw new IllegalStateException("Settled Turn replay lost its dispatch lease");
            }
            String holder = harness.pullHolderBoot(current.tenantId(), current.sessionId());
            if (holder != null) {
                return handOffToHolder(current, holder, new AtomicBoolean());
            }
            try (SourceStream stream = harness.stream(current.tenantId(), current.sessionId(),
                    current.harnessLastEventId() == null ? 0 : current.harnessLastEventId(),
                    current.harnessEventEpoch())) {
                return consumeStream(current, attachment.bootId(), stream, new AtomicBoolean());
            }
        } catch (RuntimeException unavailable) {
            LOG.warn("Managed settled Turn projection remains pending tenant={} session={} turn={}",
                    turn.tenantId(), turn.sessionId(), turn.turnId(), unavailable);
            TurnRecord current = store.findTurn(turn.tenantId(), turn.sessionId(), turn.turnId()).orElse(turn);
            if ("CANCELLING".equals(current.status())) {
                return transientFailure(current, true, unavailable, true);
            }
            return parkRuntimeRecovery(current, diagnostic);
        }
    }

    private boolean fail(TurnRecord turn, String code, String message) {
        return fail(turn, code, message, null);
    }

    // 【補足】ターンを失敗として終わらせる共通処理（ただし安全が確認できるまで FAILED は書かない）。手順:
    //   1. 行を読み直す（処理権取得後に受理された可能性を考慮）
    //   2. ワークスペース付きで送信済みなら、先に「失敗の復旧中」の印を付ける
    //   3. 送信済みなら cancelAdmittedTurnBeforeTerminalFail() で Harness 側の実行を止める/確定を確認する。
    //      確認できなければ park（復旧待ち）または再試行にして終了
    //   4. ワークスペース付きなら、確定済みの結果を replaySettledTurn() で取り込む
    //   5. 取り消し中なら FAILED で上書きせず取り消し経路に任せる。それ以外は failTurn() 等で FAILED を記録
    // 戻り値 true=ターンが決着した（または park した）、false=CAS 失敗などで未決着。
    private boolean fail(TurnRecord turn, String code, String message, RuntimeException error) {
        // The terminal record makes an admitted Turn unreachable: failTurn
        // clears the dispatch owner and leaves the active states, so
        // nothing could later cancel it or re-attach to journal its
        // output. Reconcile first through the Session's bound Harness;
        // Workspace Turns require committed settlement evidence. The gate
        // re-reads the row rather than trusting a caller's claim-time
        // record: an admission that landed after the claim is exactly the
        // execution the terminal record would strand (R4-1), and the
        // claim-time flag otherwise differs per route (review round 12,
        // R12-3).
        // 受け付け済みターンに終端を書き込むと、そのターンには以後到達できない。failTurn はディスパッチ
        // の所有者を消して活動中の状態から外すため、後からキャンセルしたり再接続して出力をジャーナルに
        // 記録したりする手段がなくなる。先にセッションがバインドされた Harness を通して照合する。
        // ワークスペースのターンにはコミット済みの確定の証拠が必要である。呼び出し元が処理権を取った時点
        // の記録には頼らず、行を読み直す。取得後に受付が完了した実行こそ、終端の書き込みで取り残して
        // しまう対象であり（R4-1）、取得時のフラグも経路によって異なる（レビュー第 12 回 R12-3）。
        TurnRecord current = store.findTurn(turn.tenantId(),
                turn.sessionId(), turn.turnId()).orElse(turn);
        boolean recoveryBlocked = "managed_runtime_recovery_blocked".equals(code);
        boolean workspaceFailure = current.submissionAttempted()
                && store.requireSession(turn.tenantId(), turn.sessionId()).workspace() != null;
        String diagnostic = AgentStateStore.RUNTIME_RECOVERY_BLOCKED.equals(current.errorCode())
                ? recoveryDiagnostic(current) : StringUtils.truncate(code + ": " + message, 2048);
        if (workspaceFailure && !"CANCELLING".equals(current.status())
                && !store.markTurnFailureRecovery(turn.tenantId(), turn.sessionId(),
                        turn.turnId(), owner, diagnostic)) {
            return false;
        }
        if (current.submissionAttempted()) {
            boolean reconciled = cancelAdmittedTurnBeforeTerminalFail(current,
                    recoveryBlocked || workspaceFailure);
            if (!reconciled && workspaceFailure) {
                if (!"CANCELLING".equals(current.status())) {
                    return parkRuntimeRecovery(current, diagnostic);
                }
                return transientFailure(current, true,
                        new IllegalStateException("Recovery cancellation remains unsettled"), true);
            }
        }
        if (workspaceFailure) {
            return replaySettledTurn(current, diagnostic);
        }
        if (recoveryBlocked && "CANCELLING".equals(current.status())) {
            // A pending user cancel keeps its own lane: the cancel route may
            // still settle it as CANCELLED, so never write FAILED over it.
            // ユーザーからのキャンセルが保留中なら専用経路を維持する。そこで CANCELLED として確定できる
            // 場合があるため、FAILED を上書きしてはならない。
            return transientFailure(current, true,
                    new IllegalStateException("Cancellation remains pending"),
                    true);
        }
        if (recoveryBlocked && !"CANCELLING".equals(current.status())) {
            if (!store.failRecoveryBlockedTurn(turn.tenantId(), turn.sessionId(),
                    turn.turnId(), owner, message)) {
                return false;
            }
        } else {
            store.failTurn(turn.tenantId(), turn.sessionId(), turn.turnId(),
                    owner, code, message);
        }
        if (error != null) {
            LOG.warn("Managed Turn failed terminally tenant={} session={}"
                            + " turn={} code={} message={}",
                    turn.tenantId(), turn.sessionId(), turn.turnId(), code,
                    message, error);
        }
        return true;
    }

    // D7-2: a Turn whose parked Runtime execution still cannot be proved
    // either way parks on its own code and waits for the reconciler's
    // recheck. It is never written FAILED, and it no longer spends the
    // budget-exempt retry lane on every backoff.
    // D7-2。保留中のランタイム実行の結果をまだどちらとも証明できないターンは、固有のコードで保留し、
    // 照合処理が再確認するのを待つ。FAILED は書き込まず、バックオフのたびに予算免除の再試行経路を使う
    // こともない。
    private boolean parkRuntimeRecovery(TurnRecord turn) {
        return parkRuntimeRecovery(turn, recoveryDiagnostic(turn));
    }

    private static String recoveryDiagnostic(TurnRecord turn) {
        return turn.errorMessage() == null
                ? "The original Turn's settlement is unconfirmed; reconcile before re-executing."
                : turn.errorMessage();
    }

    // 【補足】ターンを「ランタイム復旧待ち」に置き、OperationReconciler.RECHECK 後に再確認させる
    // （recoverExpiredTurns() の findRuntimeRecoveryParked で拾われる）。CAS に負けても（別の所有者が処理済み）true を返す。
    private boolean parkRuntimeRecovery(TurnRecord turn, String diagnostic) {
        long retryAfter = Math.addExact(clock.millis(),
                OperationReconciler.RECHECK.toMillis());
        if (!store.parkTurnForRuntimeRecovery(turn.tenantId(),
                turn.sessionId(), turn.turnId(), owner,
                diagnostic,
                retryAfter)) {
            LOG.warn("Managed runtime recovery park lost to a lease CAS"
                            + " tenant={} session={} turn={}",
                    turn.tenantId(), turn.sessionId(), turn.turnId());
        }
        return true;
    }

    // D7-2: the recheck drives the cancellation load again, never the
    // continuation: the Turn was parked because its evidence was unknown.
    // The cached takeover snapshot is discarded first, so the load asks the
    // Broker instead of answering from the report the park was decided on.
    // D7-2。証拠が不明なため保留したターンなので、再確認で行うのはキャンセル用ロードの再実行だけで、
    // 続行はしない。保留を決めたときの報告を再び使わずブローカーに問い合わせるよう、先に引き継ぎの
    // スナップショットをキャッシュから破棄する。
    // 【補足】recoverExpiredTurns() と recheckRecovery() から別スレッドで呼ばれる。処理権を取り、
    // 取り消し中なら通常の経路に任せてリースを返す。それ以外はキャッシュ済みの復旧情報を捨てて fail() を通し、
    // Harness に改めて確認した上で決着（または再度 park）させる。
    private void recoverParkedRuntime(DispatchTarget target) {
        TurnRecord claimed = null;
        try {
            claimed = store.claimTurn(target.tenantId(),
                    target.sessionId(), target.turnId(), owner, leaseDuration)
                    .orElse(null);
            if (claimed == null) {
                return;
            }
            if ("CANCELLING".equals(claimed.status())) {
                // A user cancel landed between the park scan and the claim.
                // The normal sweep owns that lane; releasing the lease lets
                // it drive the cancel instead of settling the Turn as FAILED
                // here.
                // 保留の走査と処理権の取得の間にユーザーのキャンセルが届いた。この経路は通常の回収処理が担当
                // するため、ここで FAILED に確定せず、リースを解放してキャンセルを処理できるようにする。
                store.releaseTurnLease(claimed.tenantId(), claimed.sessionId(),
                        claimed.turnId(), owner);
                return;
            }
            harness.discardManagedRecovery(claimed.tenantId(),
                    claimed.sessionId());
            fail(claimed, "managed_runtime_recovery_blocked",
                    recoveryDiagnostic(claimed));
        } catch (RuntimeException error) {
            LOG.warn("Managed runtime recovery recheck failed tenant={}"
                            + " session={} turn={}",
                    target.tenantId(), target.sessionId(), target.turnId(),
                    error);
            if (claimed != null && !"CANCELLING".equals(claimed.status())) {
                parkRuntimeRecovery(claimed);
            }
        }
    }

    // Terminal failures leave the Turn row as their only trace; log the
    // underlying exception once so operators (and fault gates) see the
    // actual cause.
    // 終端の失敗はターンの行にしか痕跡が残らない。運用者や障害検証が実際の原因を確認できるよう、
    // 根本の例外を 1 回記録する。
    private boolean failTerminally(TurnRecord turn, String code,
            String message, RuntimeException error) {
        return fail(turn, code, message, error);
    }

    // #17260: the Session's durable shape cannot be opened by this Harness
    // at all. Unlike fail(), no cancel settlement is attempted first: every
    // settlement route re-opens the same Session through the same
    // connector and meets the same typed decline, so the reconcile would
    // only re-enter the park/retry lanes this abandonment exists to close.
    // The Turn settles FAILED (a CANCELLED write would claim a cancel this
    // Harness never observed) under managed_runtime_recovery_blocked, whose
    // command settlement already parks unconfirmed inputs and cancels for
    // reconciliation from the retained journal instead of redelivery. The
    // terminal row leaves findDispatchable and findRuntimeRecoveryParked,
    // so neither the sweep nor a restart's SessionRecoveryService scan
    // re-offers it.
    // #17260。この Harness では永続化された形式のセッションを一切開けない。fail() と異なり、
    // 先にキャンセルを確定しようとはしない。どの確定経路も同じコネクターで同じセッションを開き直して
    // 同じ型の拒否を受け、ここで閉じたい保留・再試行経路に戻るだけだからである。Harness が観測してい
    // ないキャンセルを CANCELLED と記録せず、managed_runtime_recovery_blocked でターンを FAILED
    // に確定する。このコードのコマンド確定処理は、未確認の入力とキャンセルを再配信せず、
    // 保持したジャーナルから照合できるよう保留する。終端行は findDispatchable と
    // findRuntimeRecoveryParked から外れ、定期回収でも再起動後の SessionRecoveryService の走査でも再
    // 提示されない。
    private boolean abandonUnsupportedRecovery(TurnRecord turn,
            AtomicBoolean leaseLost,
            boolean recoveryPath,
            HostedHarnessRecoveryDeclinedException error) {
        requireLease(leaseLost);
        // The durable verdict is already decided, so only the terminal
        // write is fenced. A cache eviction failure must not hold the
        // terminal back: the next process drops the attachment anyway,
        // and the terminal row keeps every sweep from re-offering the
        // Turn meanwhile.
        // The wording follows what was actually established: a boot-less
        // Session drives createOrLoad, where nothing was parked and the
        // Turn may never have been submitted. Claiming an abandoned park
        // there sends an on-call engineer after a row that never existed.
        // 永続的な判定はすでに決まっているため、フェンスで守るのは終端の書き込みだけである。
        // キャッシュの破棄失敗で終端を遅らせない。次のプロセスでは接続が失われ、その間も終端行が回収
        // による再提示を防ぐ。文言は実際に確認できたことに合わせる。起動 ID のないセッションでは
        // createOrLoad が動き、保留されたものはなく、ターンが送信すらされていない可能性もある。
        // 保留を放棄したと記せば、当番の担当者が存在しなかった行を探すことになる。
        store.failTurn(turn.tenantId(), turn.sessionId(), turn.turnId(),
                owner, "managed_runtime_recovery_blocked",
                "The Hosted Harness can no longer open this Session's"
                        + " public child topology; "
                        + (recoveryPath
                                ? "the parked Turn was abandoned without"
                                        + " replay."
                                : "the Turn was settled without dispatch."));
        try {
            harness.discardManagedRecovery(turn.tenantId(), turn.sessionId());
        } catch (RuntimeException unavailable) {
            LOG.warn("Managed unsupported recovery cache discard deferred"
                            + " tenant={} session={} turn={}",
                    turn.tenantId(), turn.sessionId(), turn.turnId(),
                    unavailable);
        }
        LOG.warn("Managed Turn recovery abandoned as unsupported tenant={}"
                        + " session={} turn={} reason={}",
                turn.tenantId(), turn.sessionId(), turn.turnId(),
                error.getReason(), error);
        return true;
    }

    // 【補足】一時的な失敗の処理: 再試行するか、上限に達したので失敗で確定するかを決める。手順:
    //   1. 送信前に Harness 自体が無効なら deferOutage()（Harness が戻るまで待つ）
    //   2. 行を読み直し、「課金対象の失敗回数」= 連続失敗数 − 予算免除の失敗数 を求める
    //   3. 予算: 送信前は maxPreAdmissionRetries、送信後は maxPostAdmissionRetries（送信後は二重実行の危険があるため別扱い）
    //   4. 免除（exempt）: 呼び出し元が免除を指定した待機やプール待ち。ただし連続失敗が予算×4 以上なら免除を打ち切る（waitChurn）
    //   5. 予算超過なら、失敗の種類に応じたエラーコードで fail()
    //   6. それ以外は retryDelay() で求めた時刻に再試行を予約し、true を返す（リースは呼び出し元で解放）
    // 戻り値 true は「このターンの今回の処理は終わった（決着または再試行予約済み）」の意味。
    private boolean transientFailure(TurnRecord turn,
            boolean submissionAttempted, RuntimeException error,
            boolean exemptFromRetryBudget) {
        if (!submissionAttempted && isHarnessDisabled(error)) {
            return deferOutage(turn, "hosted_harness_unavailable",
                    "Hosted Harness remained unavailable before Turn"
                            + " admission.", error);
        }
        // The budget counts consecutive failures without journaled
        // progress: the fenced cursor updates reset that counter (the pacing
        // counter retry_count is never reset — the backoff must keep growing
        // across a crash loop that keeps making progress, review round 8
        // R8-3), so the claim-time record is stale for a delivery that
        // admitted or journaled since.
        // 予算が数えるのは、ジャーナル上の進捗なしに連続した失敗である。フェンス付きのカーソル更新でその
        // 回数をリセットするが、間隔調整用の retry_count はリセットしない。進捗を繰り返しながら
        // クラッシュする場合もバックオフを増やし続ける必要がある（レビュー第 8 回 R8-3）。
        // よって処理権取得後に受付またはジャーナル記録があった配信には、取得時の記録は古い。
        TurnRecord current = store.findTurn(turn.tenantId(),
                turn.sessionId(), turn.turnId()).orElse(turn);
        // The budget reads only the attempts that could have made progress:
        // exempt waits (a predecessor's lease-bounded conflict, the daemon's
        // recovery window) still count toward the journaled-progress reset
        // but not toward the terminal budget (review round 10, R10-2).
        // 終端判定の予算には進展し得た試行だけを数える。先行者のリースが上限となる競合やデーモンの復旧
        // 期間など、免除された待機も、ジャーナルに進捗が出たときにリセットする連続回数には数える
        // （レビュー第 10 回 R10-2）。
        int chargedFailures =
                current.consecutiveFailures() - current.budgetExemptFailures();
        // A generation or pool wait keeps its exemption only while the
        // Turn's run of failures without journaled progress stays under the
        // churn cap. Past it, the arm for the Turn's phase fails it with
        // that phase's unavailable code, as if the budget were spent
        // (review round 3, R3-6).
        // The wait is read off the failure itself, like every other fact
        // this method derives from it, so no caller can route a generation
        // change or a pool wait here without the cap (review round 1, R1-5).
        // 世代やプールの待機が免除されるのは、ターンがジャーナル上の進捗なしに連続失敗した回数が反復上限
        // 未満の間だけである。超えた場合は予算を使い切った場合と同じく、その段階の処理が固有の利用不能
        // コードでターンを失敗させる（レビュー第 3 回 R3-6）。他の判定材料と同様に、待機の種類は失敗自身
        // から読み取る。どの呼び出し元から世代交代やプール待ちを渡しても、この上限がかかる（レビュー第
        // 1 回 R1-5）。
        boolean generationWait =
                error instanceof HarnessGenerationFailure;
        boolean poolWait = isPoolWait(error);
        int budget = submissionAttempted ? maxPostAdmissionRetries
                : maxPreAdmissionRetries;
        boolean waitChurn = (generationWait && exemptFromRetryBudget || poolWait)
                && current.consecutiveFailures()
                        >= (long) Math.max(1, budget)
                                * WAIT_CHURN_BUDGET_FACTOR;
        boolean exempt = (exemptFromRetryBudget || poolWait) && !waitChurn;
        if (!submissionAttempted
                && !exempt
                && (chargedFailures >= maxPreAdmissionRetries
                        || waitChurn)) {
            LOG.error("Managed Turn coordination exhausted retries tenant={}"
                            + " session={} turn={} failure={}",
                    turn.tenantId(), turn.sessionId(), turn.turnId(),
                    failureLabel(error), error);
            if (error instanceof HarnessSessionRefusedFailure refusal) {
                return fail(turn, refusal.getCode(),
                        "Hosted Harness refused to open the Session before"
                                + " Turn admission.");
            }
            if (error instanceof HarnessHttpFailure http
                    && http.getStatusCode() == 409
                    && "workspace_unavailable".equals(http.getErrorCode())) {
                return fail(turn, http.getErrorCode(),
                        "Workspace runtime remained unavailable before Turn"
                                + " admission.");
            }
            if (error instanceof HarnessHttpFailure http
                    && ("hosted_prompt_recovery_required"
                                    .equals(http.getErrorCode())
                            || ("hosted_turn_recovery_required"
                                            .equals(http.getErrorCode())
                                    && turn.submissionAttempted()))) {
                // The coded refusal is a named, fail-closed verdict from
                // the daemon — this prompt's duplicate, or the Session's
                // unsettled wedge against a Turn already claiming a
                // submission — so record its own code like the named load
                // refusal above. Without that mark the same code arrives
                // from the open-LOAD path, whose reviewed exhaustion
                // answer is the generic unavailable.
                // コード付き拒否は、デーモンが安全側で下した理由の明らかな判定である。このプロンプトの重複、
                // または送信済みと記録したターンに対するセッションの未確定状態を表すため、先の理由付きロード
                // 拒否と同様に固有コードを記録する。その印がなければ同じコードは新規 LOAD 経路からのもので
                // あり、そこで予算を使い切った際の確定済みの扱いは一般的な利用不能エラーである。
                return fail(turn, StringUtils.truncate(
                        Objects.requireNonNull(http.getErrorCode()), 128),
                        "Hosted Harness refused the Turn before Turn"
                                + " admission.");
            }
            return fail(turn, "hosted_harness_unavailable",
                    "Hosted Harness remained unavailable before Turn"
                            + " admission.");
        }
        // The lease-bounded exemption exempts the post-admission budget too:
        // the wait it names ends on the predecessor's own lease, so charging
        // it against this Turn would terminally fail a wait that is still
        // resolving on its own.
        // リースを上限とする待機は受付後の予算からも除外する。先行者自身のリース失効で解消する待機をこの
        // ターンに算入すると、自然に解消しつつある待機を失敗で確定してしまう。
        if (submissionAttempted
                && !exempt
                && (chargedFailures >= maxPostAdmissionRetries
                        || waitChurn)) {
            LOG.error("Managed Turn coordination exhausted retries tenant={}"
                            + " session={} turn={} failure={}",
                    turn.tenantId(), turn.sessionId(), turn.turnId(),
                    failureLabel(error), error);
            // A distinct code from the pre-admission arm: the Turn may have
            // been admitted and executed, so blind retry is not safe. A
            // named load refusal and a Runtime Broker failure each keep
            // their own code — the generic one would name a component that
            // did not fail.
            // 受付前の経路とは異なるコードを使う。すでに受け付けて実行した可能性があり、無条件の再試行は
            // 安全ではない。理由付きのロード拒否とランタイムブローカーの障害には各自のコードを残す。
            // 一般的なコードでは障害のないコンポーネントを指してしまう。
            if (error instanceof HarnessSessionRefusedFailure refusal) {
                return fail(turn, refusal.getCode(),
                        "Hosted Harness refused to open the Session after"
                                + " Turn admission.");
            }
            if (error instanceof RuntimeBrokerException brokerError) {
                return fail(turn, brokerError.getCode(),
                        brokerError.getMessage());
            }
            return fail(turn, "hosted_harness_unavailable_after_admission",
                    "Hosted Harness remained unavailable after Turn"
                            + " admission.");
        }
        long delay = retryDelay(retryInitialDelay, retryMaxDelay,
                current.retryCount());
        long retryAfter = Math.addExact(clock.millis(), delay);
        store.scheduleTurnRetry(turn.tenantId(), turn.sessionId(),
                turn.turnId(), owner, retryAfter, exempt);
        LOG.warn("Managed Turn coordination will retry tenant={} session={}"
                        + " turn={} retry={} delayMs={} failure={}",
                turn.tenantId(), turn.sessionId(), turn.turnId(),
                current.retryCount() + 1, delay, failureLabel(error));
        return true;
    }

    // The two outage arms age differently. The Workspace-files arm spends
    // the pre-admission budget: the recovery sweep gates on isAvailable()
    // alone, which the production connector answers true even with files
    // off, so the sweep keeps re-offering the Turn and a permanent files
    // outage terminates with the actionable code instead of an eternal
    // ACCEPTED. The Harness-disabled arm is not budget-bounded: the sweep
    // and the replay dispatch both gate on isAvailable(), so the first
    // defer parks the Turn — retry count frozen — until availability
    // returns. Either way the backoff grows like any other retry.
    // 二つの停止経路では予算の扱いが異なる。ワークスペースのファイル機能の停止は受付前の予算を消費
    // する。復旧走査は isAvailable() だけを調べ、本番のコネクターはファイル機能が無効でも true
    // を返すため、ターンは繰り返し提示される。恒久的な停止なら ACCEPTED のままにせず、対処可能なコード
    // で終了する。Harness 自体が無効な場合は予算で打ち切らない。走査と再生時のディスパッチの両方が
    // isAvailable() を条件とするため、最初の延期でターンが保留され、利用可能になるまで再試行回数も変
    // わらない。どちらもバックオフは通常の再試行と同様に増やす。
    private boolean deferOutage(TurnRecord turn, String exhaustionCode,
            String exhaustionMessage) {
        return deferOutage(turn, exhaustionCode, exhaustionMessage, null);
    }

    private boolean deferOutage(TurnRecord turn, String exhaustionCode,
            String exhaustionMessage, RuntimeException cause) {
        if (turn.consecutiveFailures() - turn.budgetExemptFailures()
                >= maxPreAdmissionRetries) {
            LOG.error("Managed Turn coordination exhausted outage deferrals"
                            + " tenant={} session={} turn={} failure={}",
                    turn.tenantId(), turn.sessionId(), turn.turnId(),
                    cause == null ? "none" : failureLabel(cause), cause);
            return fail(turn, exhaustionCode, exhaustionMessage);
        }
        long delay = retryDelay(retryInitialDelay, retryMaxDelay,
                turn.retryCount());
        store.deferTurnRetry(turn.tenantId(), turn.sessionId(),
                turn.turnId(), owner, clock.millis() + delay);
        LOG.warn("Managed Turn coordination deferred tenant={} session={}"
                        + " turn={} retry={} delayMs={}",
                turn.tenantId(), turn.sessionId(), turn.turnId(),
                turn.retryCount() + 1, delay);
        return true;
    }

    // 【補足】isPoolWait(): Harness プールの容量不足・所有権の引き継ぎ中・終了中のセッション・オープン枠の混雑など、
    // 「待てば解消しうる」待機系の失敗かを判定する（予算免除の対象。ただし waitChurn の上限あり）。
    private static boolean isHarnessDisabled(RuntimeException error) {
        return error instanceof HarnessDisabledException;
    }

    static boolean isPoolWait(RuntimeException error) {
        if (error instanceof ManagedAgentException managed) {
            return managed.getStatus() == 503
                            && "harness_pool_unavailable".equals(managed.getCode())
                    || managed.getStatus() == 409 && managed.getCode() != null
                            && POOL_OWNERSHIP_WAIT_CODES.contains(managed.getCode());
        }
        return error instanceof HarnessHttpFailure http && http.getStatusCode() == 409
                && ("hosted_harness_quiescing".equals(http.getErrorCode())
                        || "hosted_session_closing".equals(http.getErrorCode())
                        || "hosted_session_open_busy".equals(http.getErrorCode()));
    }

    // #14387: refuse the workflow Turn's unwitnessed re-execution — mark
    // it durably (the child result relay reads the code off the Turn line
    // and settles the record blocked) and end the drive. The Turn itself
    // stays unsettled: its work's outcome was never observed, so no
    // terminal status may claim otherwise. The mark is fenced by the live
    // dispatch lease (the CAS checks dispatch_lease_until), and a locally
    // lost lease skips the decision outright — another owner re-walks the
    // same refusal on its own claim.
    // #14387。結果未確認のワークフローターンの再実行を拒否し、ターンの行に永続的な印を付けて今回の処理
    // を終える。子結果の中継処理は行からコードを読み、記録をブロック状態で確定する。作業結果が観測され
    // ていないため、ターンそのものは未確定のままとし、結果が分かったことを示す終端状態にはしない。
    // CAS で dispatch_lease_until を検査し、現時点で有効なディスパッチリースによって印の書き込みを保護
    // する。ローカルでリースを失っていれば判定せず、他の所有者が自分の処理権で同じ拒否を再確認する。
    private boolean blockWorkflowRecovery(TurnRecord claimed,
            AtomicBoolean leaseLost) {
        if (leaseLost.get()) {
            return true;
        }
        if (!store.markTurnRecoveryBlocked(claimed.tenantId(),
                claimed.sessionId(), claimed.turnId(), owner,
                AgentStateStore.WORKFLOW_RECOVERY_BLOCKED,
                "The Harness generation running this workflow was lost;"
                        + " the in-process run's outcome was never"
                        + " observed.")) {
            // The fenced CAS missed — the lease lapsed between the attach
            // and this write, so the Turn is neither marked nor parked.
            // The next claim re-walks the refusal; the lost durable guard
            // must never be silent.
            // フェンス付き CAS が成立しなかった。接続と書き込みの間にリースが失効しており、ターンに印は付
            // かず、保留にもなっていない。次の処理権取得時に拒否を改めて判定する。永続的な保護条件の喪失を
            // 黙って見過ごしてはならない。
            LOG.warn("Managed workflow Turn recovery-blocked mark lost to"
                            + " a lease CAS tenant={} session={} turn={}",
                    claimed.tenantId(), claimed.sessionId(),
                    claimed.turnId());
        }
        return true;
    }

    // #14387: a workflow Turn's work is one deterministic in-process script
    // — the only Turn kind whose input is a `workflow_launch` block (the
    // Java creation arm mints it, ManagedAgentService). Identified by the
    // block's type, never by re-reading the record or the prompt text.
    // #14387。ワークフローターンの作業は一つの決定的なプロセス内スクリプトである。Java の
    // ManagedAgentService が作成する workflow_launch ブロックを入力に持つ唯一のターン種別であり、
    // ブロックの型で識別する。記録やプロンプトの本文を改めて読む必要はない。
    private static boolean isWorkflowLaunchTurn(TurnRecord turn) {
        for (Map<String, Object> block : turn.input()) {
            if (block != null && "workflow_launch".equals(block.get("type"))) {
                return true;
            }
        }
        return false;
    }

    private static String failureLabel(RuntimeException error) {
        return error instanceof HarnessSessionRefusedFailure refusal
                ? refusal.getCode()
                : error.getClass().getSimpleName();
    }

    // 【補足】指数バックオフの待ち時間 = min(initial × 2^retryCount, max)。左シフト（<<）で 2 の累乗を掛け、
    // long のオーバーフローを避けるため、シフト量を 62 までに制限し、溢れそうなら最大値を返す。
    // 例: initial=1 秒, max=60 秒 → 1, 2, 4, 8, 16, 32, 60, 60, ... 秒
    static long retryDelay(Duration initialDelay, Duration maxDelay,
            int retryCount) {
        long initial = initialDelay.toMillis();
        long maximum = maxDelay.toMillis();
        int shift = Math.min(retryCount, 62);
        if (initial > (Long.MAX_VALUE >> shift)) {
            return maximum;
        }
        return Math.min(initial << shift, maximum);
    }

    // 【補足】dispatchOnce() の重複判定などに使う一意キー。改行区切りなので ID に区切り文字が紛れ込む心配がない。
    private static String key(String tenantId, String sessionId,
            String turnId) {
        return tenantId + "\n" + sessionId + "\n" + turnId;
    }
}
