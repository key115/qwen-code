package com.alibaba.qwen.code.managedagent.contracts.session;

import com.alibaba.qwen.code.managedagent.model.StoreModels.AcceptanceVerdict;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationAdmission;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationKind;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationTarget;
import com.alibaba.qwen.code.managedagent.model.StoreModels.ParkedOperation;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionMutation;

import java.time.Duration;
import java.util.Collection;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;

/**
 * Session lifecycle operations: close/archive/delete, context compression,
 * cwd change, task cancel, parked-operation reconciliation and execution facts.
 *
 * 日本語
 * Session のライフサイクル操作。クローズ、アーカイブ、削除、コンテキスト圧縮、
 * 作業ディレクトリの変更、タスクのキャンセル、待機中の操作の照合、実行条件の確認を扱う。
 */
public interface SessionLifecycleStore {
    /**
     * Admits a close, archive or delete, or returns the operation that the
     * same actor already admitted under the key. An archive completes here;
     * a close or delete waits for {@link #completeOperation}.
     *
     * 日本語
     * クローズ、アーカイブ、削除を受理する。同じ主体がそのキーですでに受理されていれば元の操作を返す。
     * アーカイブはここで完了し、クローズと削除は {@link #completeOperation} を待つ。
     */
    public OperationAdmission beginOperation(String tenantId, String sessionId,
            OperationKind kind, String actorDigest, String idempotencyKey,
            String requestDigest);

    public default boolean workspaceFilesEnabled() {
        return false;
    }

    public default boolean workspaceShellEnabled() {
        return false;
    }

    public default OperationAdmission beginWorkspaceClose(String tenantId, String sessionId,
            String actorId, String actorDigest, String key, String digest, boolean supported) {
        throw new UnsupportedOperationException("Workspace close is unavailable");
    }

    public OperationAdmission beginWorkspaceLifecycle(String tenantId, String sessionId,
            OperationKind kind, String actorId, String actorDigest, String key,
            String digest, boolean closeSupported);

    public default OperationAdmission beginChildClose(String tenantId, String parentSessionId,
            String childSessionId, String childRunId, String actorDigest, String key,
            String digest, boolean supported) {
        throw new UnsupportedOperationException("Internal child close is unavailable");
    }

    public default OperationAdmission beginWorkspaceLifecycle(String tenantId, String sessionId, OperationKind kind,
            String actorId, String actorDigest, String key, String digest, boolean supported, int protocolVersion) {
        if (protocolVersion != 0) {
            throw new UnsupportedOperationException("Workspace lifecycle protocol is unavailable");
        }
        return beginWorkspaceLifecycle(tenantId, sessionId, kind, actorId, actorDigest, key, digest, supported);
    }

    public boolean hasCompletedWorkspaceClose(String tenantId, String sessionId);

    /** The given Sessions with a completed workspace close, in one read. （指定された Session のうち Workspace のクローズが完了したものを 1 回の読み取りで取得する。） */
    public Set<String> completedWorkspaceCloses(String tenantId,
            List<String> sessionIds);

    /**
     * Whether the Session's creator-keyed execution facts hold — the
     * Registry still backs the binding exactly, its state is ACTIVE, and
     * the create-command actor keeps OPERATOR or above. This is the
     * passive-attachment subset the execution authority re-verifies, so
     * any admission certifying a run under the creator's grants checks it
     * first.
     *
     * 日本語
     * Session の作成者に基づく実行条件が今も満たされるかを判定する。Registry が紐付けと厳密に一致し、
     * 状態が ACTIVE で、作成コマンドの主体が OPERATOR 以上を維持していることが条件。これは実行の管理元が
     * 再確認する受動的な接続条件の一部であり、作成者の権限に基づき run の実行を認める受理処理も、まずこれを確認する。
     */
    public boolean hasExecutionRegistryFacts(String tenantId, String sessionId);

    /** The given Sessions whose execution facts hold, in one read. （指定された Session のうち実行条件を満たすものを 1 回の読み取りで取得する。） */
    public Set<String> sessionsWithExecutionRegistryFacts(String tenantId,
            Collection<String> sessionIds);

    public SessionMutation unarchiveWorkspaceSession(String tenantId, String sessionId,
            String actorId, String scopedKey, String requestDigest);

    public default boolean renewLifecycleOperation(String tenantId, String sessionId, String operationId,
            String owner, long generation, Duration duration) {
        return false;
    }

    public default void blockLifecycleOperation(String tenantId, String sessionId, String operationId,
            String owner, long generation, String failureCode, long availableAt) {
        throw new UnsupportedOperationException("Lifecycle reconciliation is unavailable");
    }

    /**
     * Blocks the operation, and when {@code budgetExempt} is true records the
     * attempt as a wait on an external condition (a live journal writer or a
     * stale Harness view) that never consumed the terminal retry budget.
     *
     * 日本語
     * 操作をブロックする。{@code budgetExempt} が true なら、稼働中のジャーナル書き手や古い
     * Harness ビューなど外部条件の解消待ちとして試行を記録し、失敗確定までの再試行枠を消費しない。
     */
    public default void blockLifecycleOperation(String tenantId, String sessionId, String operationId,
            String owner, long generation, String failureCode, long availableAt,
            boolean budgetExempt) {
        if (budgetExempt) {
            throw new UnsupportedOperationException("Lifecycle reconciliation is unavailable");
        }
        blockLifecycleOperation(tenantId, sessionId, operationId, owner,
                generation, failureCode, availableAt);
    }

    public default OperationAdmission beginContextCompression(String tenantId, String sessionId,
            String actorId, String actorDigest, String key, String digest,
            long expectedCompactionRevision, boolean supported) {
        throw new UnsupportedOperationException("Context compression is unavailable");
    }

    public record ContextCompressionState(long compactionRevision, String operationId, boolean available) {
        public ContextCompressionState(long compactionRevision, String operationId) {
            this(compactionRevision, operationId, true);
        }
    }

    public default ContextCompressionState contextCompressionState(String tenantId, String sessionId) {
        return new ContextCompressionState(0, null);
    }

    public default Map<String, ContextCompressionState> contextCompressionStates(String tenantId, List<String> sessionIds) {
        return Map.of();
    }

    public default Map<String, Object> contextCompressionRequest(String tenantId, String sessionId,
            String operationId) { return Map.of(); }

    public default List<OperationTarget> findContextCompressions(int limit) { return List.of(); }

    public default Optional<OperationRecord> claimContextCompression(String tenantId, String sessionId,
            String operationId, String owner, Duration duration) { return Optional.empty(); }

    public default void requireContextCompressionCommit(String tenantId, String sessionId, String operationId) {}

    public default boolean markContextCompressionSubmitted(OperationRecord operation, String owner) {
        return false;
    }

    public default boolean settleContextCompression(OperationRecord operation, String owner,
            String outcome, Long revision, String failureCode) { return false; }

    public default void retryContextCompressionPreparation(OperationRecord operation, String owner, long retryAt) {}

    public default void awaitContextCompression(OperationRecord operation, String owner,
            boolean acceptanceKnown, String failureCode, long retryAt) {}

    /**
     * Settles a claimed cwd change in one transaction: re-verifies the
     * Session facts, updates the binding directory and context revision,
     * marks the operation completed or failed, and appends
     * {@code session.context.changed} on success.
     *
     *
     * 日本語
     * 処理権を取得した作業ディレクトリ変更を 1 トランザクションで確定する。Session の
     * 実行条件を再確認し、紐付け先のディレクトリとコンテキストリビジョンを更新し、操作を完了または失敗とする。
     * 成功時は {@code session.context.changed} を追記する。
     * @return the outcome; a contested claim returns {@code null}
     *
     * 処理結果。処理権の競合時は {@code null}
     */
    public CwdChangeOutcome completeCwdChangeOperation(String tenantId,
            String sessionId, String operationId, String owner,
            long claimGeneration);

    /**
     * Marks a claimed cwd change terminally failed with its public failure
     * code.
     *
     *
     * 日本語
     * 処理権を取得した作業ディレクトリ変更を、公開用の失敗コードとともに最終的な失敗として記録する。
     * @return false when the claim is no longer current — the write was
     *         skipped and the caller must not report a terminal refusal
     *
     * 処理権がすでに変わった場合は false。書き込みを見送っているため、呼び出し元は最終的な拒否を報告してはならない
     */
    public boolean failCwdChangeOperation(String tenantId, String sessionId,
            String operationId, String owner, long claimGeneration,
            String failureCode);

    /** The result of a settled cwd change. （確定した作業ディレクトリ変更の結果。） */
    public record CwdChangeOutcome(boolean completed, String failureCode,
            Long resultContextRevision) {
    }

    /**
     * H4f: admits a public task cancel, or returns the operation the same
     * actor already admitted under the key. The caller has validated the
     * key and checked current access; under the Session lock this replays
     * a retained key first, then — only for a new request — requires an
     * active Session ({@code 409 session_not_active}), the task's
     * {@code cancel} action ({@code 409 task_action_unavailable}) and no
     * other open operation ({@code 409 session_operation_active}).
     *
     * 日本語
     * H4f。公開 API からタスクのキャンセルを受理する。同じ主体がそのキーですでに受理されていれば元の操作を返す。
     * 呼び出し元はキーと現在のアクセス権を検証済み。Session のロック下でまず保存済みキーを再生し、新規要求の場合だけ、
     * Session がアクティブであること（{@code 409 session_not_active}）、
     * タスクが {@code cancel} 操作を許すこと（{@code 409 task_action_unavailable}）、
     * 他に進行中の操作がないこと（{@code 409 session_operation_active}）を要求する。
     */
    public default OperationAdmission beginTaskCancelOperation(String tenantId,
            String sessionId, String taskId, String actorDigest,
            String idempotencyKey, String requestDigest) {
        throw new UnsupportedOperationException("Task cancel is unavailable");
    }

    /** Task cancels due for delivery: pending, or leased past their lease. （配送すべきタスクのキャンセル。待機中、または取得済みのリースが期限切れのもの。） */
    public default List<OperationTarget> findDeliverableTaskCancels(int limit) {
        return List.of();
    }

    /**
     * Records a leased task cancel's outcome: {@code completed} with a
     * receipt, {@code failed} or {@code recovery_blocked} with its code (the
     * latter parked until {@code retryAt}), only while the claim is still
     * current. A parked cancel is settled only by
     * {@link #settleParkedOperation}.
     *
     *
     * 日本語
     * リースを取得したタスクキャンセルの結果を、処理権が有効な間だけ記録する。{@code completed} では
     * 受領記録を、{@code failed} または {@code recovery_blocked} では
     * コードを保存し、最後の場合は {@code retryAt} まで待機する。
     * 待機中のキャンセルを確定できるのは {@link #settleParkedOperation} だけ。
     * @return false when the claim is no longer current
     *
     * 処理権がすでに変わった場合は false
     */
    public default boolean settleTaskCancel(String tenantId, String sessionId,
            String operationId, String owner, long claimGeneration,
            TaskCancelOutcome outcome, long retryAt) {
        throw new UnsupportedOperationException("Task cancel is unavailable");
    }

    /**
     * D7-2: operations parked recovery_blocked because their command's
     * acceptance is unknown, due for reconciliation. No claim ever takes
     * one; only the reconciler reads them.
     *
     * 日本語
     * D7-2。コマンドが受理されたか分からず recovery_blocked で待機し、照合時刻を迎えた操作。処理権を取得する対象外で、照合処理だけが読み取る。
     */
    public default List<ParkedOperation> findParkedOperations(int limit) {
        return List.of();
    }

    /**
     * D7-2: settles a parked operation from its kind's evidence, only while
     * it is still parked. Committed completes it with a receipt; not
     * committed fails it with the proven code; unknown parks it again until
     * {@code retryAt}.
     *
     *
     * 日本語
     * D7-2。待機中の操作を、その種別に固有の根拠から、まだ待機中の場合だけ確定する。確定済みと判明したら受領記録を
     * 伴って完了、未確定と証明できたら当該コードで失敗、不明なら {@code retryAt} まで再度待機させる。
     * @return false when the operation is no longer parked
     *
     * 操作がすでに待機を抜けている場合は false
     */
    public default boolean settleParkedOperation(ParkedOperation parked,
            AcceptanceVerdict verdict, long retryAt) {
        throw new UnsupportedOperationException(
                "Operation reconciliation is unavailable");
    }

    /**
     * D7-2: what the Session journal proves about a parked Turn input whose
     * submission no Harness answered: committed once the journal holds its
     * prompt's admission, not committed once no writer can still commit it.
     *
     * 日本語
     * D7-2。送信時にどの Harness からも応答がなかった待機中の Turn 入力について、Session ジャーナルから判定で
     * きる結果。プロンプトの受理が記録された時点で確定済み、どの書き手も以後確定できなくなった時点で未確定と判断できる。
     */
    public default AcceptanceVerdict turnInputAcceptance(String tenantId,
            String sessionId, String operationId) {
        return AcceptanceVerdict.unknown();
    }

    /** A task cancel's recorded outcome: its public status and code. （記録済みのタスクキャンセル結果。公開用の状態とコードを含む。） */
    public record TaskCancelOutcome(String status, String failureCode) {
        public static TaskCancelOutcome completed() {
            return new TaskCancelOutcome("completed", null);
        }

        public static TaskCancelOutcome failed(String failureCode) {
            return new TaskCancelOutcome("failed", failureCode);
        }

        public static TaskCancelOutcome recoveryBlocked(String failureCode) {
            return new TaskCancelOutcome("recovery_blocked", failureCode);
        }
    }

    public Optional<OperationRecord> findOperation(String tenantId,
            String sessionId, String operationId);

    public List<OperationTarget> findDeliverableOperations(long now, int limit);

    public Optional<OperationRecord> claimOperation(String tenantId,
            String sessionId, String operationId, String owner,
            Duration leaseDuration);

    /**
     * Completes a claimed operation unless another worker claimed it since.
     *
     *
     * 日本語
     * 別のワーカーがその後に処理権を取得していない場合、操作を完了する。
     * @return false when the claim is no longer current
     *
     * 処理権がすでに変わった場合は false
     */
    public boolean completeOperation(String tenantId, String sessionId,
            String operationId, String owner, long claimGeneration,
            boolean harnessConfirmed);

    /**
     * Binds the Harness boot id of a Session that has no Turn to hang
     * {@link TurnExecutionStore#bindHarness} on — the automation verbs'
     * create of a never-attached Session. Fills the column only when it is
     * still empty, so a Turn that concurrently bound another generation keeps
     * its own binding.
     *
     * 日本語
     * {@link TurnExecutionStore#bindHarness} を紐付ける Turn がない
     * Session に Harness の起動 ID を紐付ける。自動化操作による未接続 Session の作成が
     * 該当する。列が空の場合だけ書き込むので、並行する Turn が別の世代を紐付けた場合は、その紐付けを維持する。
     */
    public void bindSessionHarness(String tenantId, String sessionId,
            String harnessBootId);

    /**
     * Terminates a claimed operation whose retry budget is spent, recording
     * the failure honestly: the operation row goes to FAILED with the
     * failure code kept and delivery_state CONFIRMED so no recovery path
     * re-drives it — and nothing else. The Session keeps its pending status
     * and no completion event is appended, because the settle this operation
     * promised never happened; the receipt the contract requires of every
     * confirmed row certifies nothing.
     *
     *
     * 日本語
     * 再試行枠を使い切った操作を終了する。操作行を FAILED にして失敗コードを残し、delivery_state を
     * CONFIRMED にして復旧時の再処理を防ぐ。操作が約束した確定は起きていないため、Session は保留状態を維持し、
     * 完了イベントも追記しない。契約上すべての確認済み行に必要な受領記録は、この場合は完了を証明しない。
     * @return false when the claim is no longer current
     *
     * 処理権がすでに変わった場合は false
     */
    public boolean failOperation(String tenantId, String sessionId,
            String operationId, String owner, long claimGeneration,
            String failureCode);

    public void retryOperation(String tenantId, String sessionId,
            String operationId, String owner, long claimGeneration,
            long availableAt);

    /**
     * Retries the operation, and when {@code budgetExempt} is true records
     * the attempt as a wait on an external condition (a live journal writer,
     * a stale Harness view, or the projection lag after the Harness answered
     * an action response) that must not consume the terminal retry budget.
     * The attempt count still grows, so the dispatch backoff keeps
     * stretching.
     *
     * 日本語
     * 操作を再試行する。{@code budgetExempt} が true なら、稼働中のジャーナル書き手、
     * 古い Harness ビュー、Harness が Action の応答を返した後の投影の遅れなど外部条件の解消待ちと
     * して記録し、失敗確定までの再試行枠を消費しない。試行回数は増えるので、ディスパッチの再試行間隔は引き続き延びる。
     */
    public default void retryOperation(String tenantId, String sessionId,
            String operationId, String owner, long claimGeneration,
            long availableAt, boolean budgetExempt) {
        if (budgetExempt) {
            throw new UnsupportedOperationException(
                    "Budget-exempt retry is unavailable");
        }
        retryOperation(tenantId, sessionId, operationId, owner,
                claimGeneration, availableAt);
    }

    /**
     * Records that the current attempt reached the Harness (the decision was
     * committed), so a later failure of this attempt stays budget-exempt even
     * when the recovery reads that would reschedule it throw before that
     * write (review round 14, R14-3). The row stays leased; the watermark
     * only makes a re-claimed attempt read budgetExemptAttempt &gt; 0.
     *
     * 日本語
     * 現在の試行が Harness に到達して判断を確定したことを記録する。この試行が後で失敗しても、再スケジュールに
     * 使う復旧用読み取りが書き込み前に例外を投げても、再試行枠の消費対象にはならない（レビュー第 14 回、R14-3）。
     * リースはそのまま維持し、この記録により次に処理権を取得した試行は budgetExemptAttempt &gt; 0 を読み取る。
     */
    public void markOperationAnswered(String tenantId, String sessionId,
            String operationId, String owner, long claimGeneration);
}
