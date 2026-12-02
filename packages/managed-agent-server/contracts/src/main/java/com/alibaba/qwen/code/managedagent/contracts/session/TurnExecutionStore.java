package com.alibaba.qwen.code.managedagent.contracts.session;

import com.alibaba.qwen.code.managedagent.model.StoreModels.DispatchTarget;
import com.alibaba.qwen.code.managedagent.model.StoreModels.HarnessEvent;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnRecord;

import java.time.Duration;
import java.util.List;
import java.util.Optional;

/**
 * Turn dispatch, leases, Harness journal writes and recovery marks.
 *
 * 日本語
 * Turn のディスパッチとリース、Harness のジャーナル書き込み、復旧の印。
 */
public interface TurnExecutionStore {
    public default void failWorktreeInitialTurns(String tenantId, String sessionId, String code) {
        throw new UnsupportedOperationException("Session worktrees are unavailable");
    }

    /**
     * #14387: the durable error code a workflow Turn carries once its
     * recovery was refused — the Harness generation running it was lost
     * and its deterministic in-process work must never be re-executed
     * while the first run's outcome stays unwitnessed. The Turn is never
     * settled: the code stays on the active row for the child result
     * relay to classify the record blocked from, and the dispatch sweep
     * parks the row (a cancel still scans it — settling the Turn
     * cancelled is the cancel's own act).
     *
     * 日本語
     * #14387。workflow の Turn の復旧が拒否された場合に永続化するエラーコード。
     * 実行していた Harness 世代が失われ、最初の実行結果を確認できない間は、プロセス内の決定的な処理を
     * 再実行してはならない。Turn を確定せずアクティブ行にコードを残し、子の結果を中継する処理がそれを
     * 基にレコードを blocked と判定できるようにする。ディスパッチ走査は行を待機させる。
     * キャンセルは引き続き走査でき、Turn を cancelled に確定するのはキャンセル自身の処理である。
     */
    String WORKFLOW_RECOVERY_BLOCKED = "hosted_workflow_recovery_blocked";

    /**
     * D7-2: the durable code a Turn carries while its parked Runtime
     * execution's acceptance is still unknown. The dispatch sweep parks it,
     * and the reconciler re-drives the cancellation load on its RECHECK
     * cadence; the code never settles the Turn by itself. A cancel still
     * scans it — settling the Turn cancelled is the cancel's own act.
     *
     * 日本語
     * D7-2。待機中の Runtime 実行が受理されたか分からない間、Turn に保持する永続コード。ディスパッチ走査は
     * 行を待機させ、照合処理は RECHECK の間隔でキャンセル用の読み取りをやり直す。コードだけでは Turn を
     * 確定しない。キャンセルは引き続きこの行を走査し、自身の処理として Turn を cancelled に確定できる。
     */
    String RUNTIME_RECOVERY_BLOCKED = "hosted_runtime_recovery_blocked";

    String HARNESS_RECOVERY_BLOCKED = "hosted_harness_recovery_blocked";

    String HARNESS_ACTION_PARKED = "hosted_action_parked";

    /**
     * Prefixes the Harness boot ID in {@code dispatch_owner} while the Harness
     * holds an admitted Turn and pushes its events. Dispatcher owners are
     * UUIDs, so the prefix never collides with one.
     *
     * 日本語
     * Harness が受理済み Turn を保持してイベントを送っている間、{@code dispatch_owner}
     * 内の Harness 起動 ID に付ける接頭辞。ディスパッチャーの所有者は UUID なので衝突しない。
     */
    String HARNESS_DISPATCH_OWNER_PREFIX = "harness:";

    public List<DispatchTarget> findDispatchable(long now, int limit);

    /**
     * D7-2: active Turns parked on an unresolved Runtime execution whose
     * recheck is due. They are never dispatched; the reconciler drives a
     * fresh cancellation load instead.
     *
     * 日本語
     * D7-2。Runtime の実行結果が不明で待機し、再確認時刻を迎えたアクティブな Turn。ディスパッチはせず、照合処理がキャンセル用の読み取りをやり直す。
     */
    public List<DispatchTarget> findRuntimeRecoveryParked(long now, int limit);

    public Optional<TurnRecord> claimTurn(String tenantId, String sessionId,
            String turnId, String owner, Duration leaseDuration);

    public boolean renewTurn(String tenantId, String sessionId, String turnId,
            String owner, Duration leaseDuration);

    public void releaseTurnLease(String tenantId, String sessionId, String turnId,
            String owner);

    /**
     * #14387: durably marks an active Turn whose recovery was refused —
     * the error code stays on the still-active row for the child result
     * relay to classify from, and the dispatch lease is released so the
     * drive ends without settling the Turn. Never a terminal status: the
     * unwitnessed execution's outcome was never observed. A Harness park
     * backs off before read-only journal observation; it may still settle
     * from later authoritative evidence without replaying execution.
     *
     * 日本語
     * #14387。復旧を拒否されたアクティブな Turn を永続的に記録する。エラーコードをアクティブ行に
     * 残して子の結果の中継側が分類できるようにし、ディスパッチリースを解放して Turn を確定せずに
     * 処理を終える。実行結果を観測できていないため終端状態にはしない。Harness 側で待機する場合は
     * 間隔を空けてジャーナルを読み取り専用で観測する。後から正式な根拠を得れば、実行を再生せず確定できる。
     */
    public boolean markTurnRecoveryBlocked(String tenantId, String sessionId,
            String turnId, String owner, String errorCode,
            String errorMessage);

    /**
     * D7-2: parks an active Turn on {@link #RUNTIME_RECOVERY_BLOCKED} until
     * {@code retryAfter}, releasing the dispatch lease. The Turn keeps its
     * status: only a proven cancel may settle it.
     *
     * 日本語
     * D7-2。アクティブな Turn を {@link #RUNTIME_RECOVERY_BLOCKED} で {@code retryAfter}
     * まで待機させ、ディスパッチリースを解放する。Turn の状態は維持し、キャンセルが確認できた場合だけ確定できる。
     */
    public boolean parkTurnForRuntimeRecovery(String tenantId, String sessionId,
            String turnId, String owner, String message, long retryAfter);

    /**
     * Parks a running Turn only against its current Harness seal certificate.
     * The certificate and all admission guards are checked under the shared
     * Session-root/head/Turn lock order; no retry budget is consumed.
     *
     * 日本語
     * 実行中の Turn を待機させるのは、現在の Harness の封印証明と一致するときだけ。証明と受理条件を、
     * Session のルート、先頭行、Turn という共通のロック順序の下で確認する。再試行枠は消費しない。
     */
    public boolean parkTurnForAction(String tenantId, String sessionId,
            String turnId, String owner);

    public boolean markTurnFailureRecovery(String tenantId, String sessionId,
            String turnId, String owner, String message);

    public boolean requestRecoveryRecheck(String tenantId, String sessionId,
            String turnId);

    public void deferTurnRetry(String tenantId, String sessionId, String turnId,
            String owner, long retryAfter);

    public void scheduleTurnRetry(String tenantId, String sessionId, String turnId,
            String owner, long retryAfter, boolean budgetExempt);

    public boolean bindHarness(String tenantId, String sessionId, String turnId,
            String owner, String harnessBootId);

    public boolean bindRecoveredHarness(String tenantId, String sessionId,
            String turnId, String owner, String expectedHarnessBootId,
            String harnessBootId);

    public void markSubmissionAttempted(String tenantId, String sessionId,
            String turnId, String owner);

    public boolean withdrawSubmissionAttempted(String tenantId, String sessionId,
            String turnId, String owner);

    public boolean cancelUnadmittedTurn(String tenantId, String sessionId,
            String turnId, String owner);

    public void recordAdmission(String tenantId, String sessionId, String turnId,
            String owner, String eventEpoch, long lastEventId);

    /**
     * Records the admission and, unless the Turn is already cancelling, hands
     * its dispatch lease to {@code harnessOwner} in the same transaction.
     * Returns whether the Turn was handed off.
     *
     * 日本語
     * 受理結果を記録し、Turn がキャンセル中でなければ同じトランザクションでディスパッチリースを
     * {@code harnessOwner} に引き渡す。実際に引き渡したかを返す。
     */
    public boolean recordAdmissionHandOff(String tenantId, String sessionId,
            String turnId, String owner, String eventEpoch, long lastEventId,
            String harnessOwner, Duration leaseDuration);

    /**
     * Where the dispatcher would open an event stream for a Session whose work poller is reached only through its
     * poll, hands the running or cancelling Turn's live lease to {@code harnessOwner} at the recorded event epoch.
     *
     * 日本語
     * ポーリング以外では作業取得側に到達できない Session では、ディスパッチャーがイベントストリームを開く箇所で、
     * 記録されたイベント世代における実行中またはキャンセル中の Turn の有効なリースを {@code harnessOwner} に引き渡す。
     */
    public boolean recordStreamHandOff(String tenantId, String sessionId,
            String turnId, String owner, String eventEpoch, String harnessOwner,
            Duration leaseDuration);

    /** Cancelling Turns a pull holder holds whose cancel delivery is due; the holder keeps them. （プル側が保持するキャンセル中の Turn のうち、キャンセル配送の期限を迎えたもの。保持者は変わらない。） */
    public List<DispatchTarget> findPullHeldCancels(long now, int limit);

    /** Claims one cancel delivery to a Harness-held Turn and defers the next one by {@code pace}. （Harness が保持する Turn へのキャンセル配送 1 件の処理権を取得し、次の配送を {@code pace} だけ遅らせる。） */
    public boolean paceHeldCancel(String tenantId, String sessionId, String turnId, Duration pace);

    public void recordRecoveryAdmission(String tenantId, String sessionId,
            String turnId, String owner, String expectedTurnEventEpoch,
            String expectedSessionEventEpoch, String eventEpoch,
            long lastEventId);

    /**
     * Clears non-terminal text from a continuation epoch that did not reach
     * a public terminal event, so the replacement stream is the only copy.
     *
     * 日本語
     * 公開の終端イベントに達しなかった継続世代から未確定のテキストを消去し、置き換え後のストリームだけに残す。
     */
    public void retractContinuationOutput(String tenantId, String sessionId,
            String turnId, String owner, String harnessBootId,
            String eventEpoch);

    /**
     * Retracts the published text of the in-flight message a restarted model
     * attempt replaces (#13319): deltas of the Turn in the live epoch with a
     * source id at or after {@code fromSourceId} are emptied, projections are
     * rebuilt, and a {@code stream.reconciled} event is appended. The Harness
     * cursor advances past {@code retractionSourceId} either way.
     *
     * 日本語
     * 再開したモデル試行で置き換える処理中メッセージについて、公開済みのテキストを取り消す（#13319）。
     * 現在有効な世代で送信元 ID が {@code fromSourceId} 以降の Turn の差分を空にし、
     * 投影を再構築して {@code stream.reconciled} イベントを追記する。
     * どちらの場合も Harness のカーソルは {@code retractionSourceId} より先に進む。
     */
    public void retractHarnessTurnOutput(String tenantId, String sessionId,
            String turnId, String owner, String eventEpoch,
            long fromSourceId, long retractionSourceId);

    public void retractHarnessTurnOutput(String tenantId, String sessionId,
            String turnId, String owner, String eventEpoch,
            long fromSourceId, long retractionSourceId, String sourceBootId,
            String sourceEventEpoch, Long throughSourceId);

    public void recordHarnessEvents(String tenantId, String sessionId,
            String turnId, String owner, String eventEpoch,
            List<HarnessEvent> events);

    public void cancelBeforeAdmission(String tenantId, String sessionId,
            String turnId, String owner);

    public void failTurn(String tenantId, String sessionId, String turnId,
            String owner, String code, String message);

    public boolean failRecoveryBlockedTurn(String tenantId, String sessionId,
            String turnId, String owner, String message);
}
