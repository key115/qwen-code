package com.alibaba.qwen.code.runtimebroker;

import java.time.Duration;
import java.util.List;

// 【補足】このファイルの役割: 物理 Runtime の割り当て記録（RuntimeBindingRecord）とその「世代（generation）」を
// DB に保存・検索するリポジトリ。実装は persistence の runtimebroker/persistence/JdbcRuntimeBindingRepository.java。
// 単なる CRUD ではなく、「親バインディングが READY でドレイン中でないときだけ子（Session / 実行）を受け付ける」
// といった受け付け判定（admission）を、DB の行ロック（世代ロック）の中で原子的に行う責務も持つ。
// これにより、複数の Broker プロセスが同時に動いても「ドレイン開始直後に新しい実行が紛れ込む」などの競合が起きない。
// 主な呼び出し元: runtime-broker の service/RuntimeBrokerService.java。

/** Persistence boundary for physical Runtime generations. （物理 Runtime の世代の永続化境界） */
public interface RuntimeBindingRepository {
    /** Inserts only while the parent generation is READY and not draining.
     * Must share the generation lock used by compareAndSet. */
    // 日本語: 親の世代が READY でドレイン中でない間だけ Session を挿入する。compareAndSet と同じ世代ロックを共有しなければならない。
    public RuntimeSessionRecord admitSession(RuntimeSessionRepository sessions,
            RuntimeSessionRecord candidate);

    /** Creates a RELEASED receipt under the same generation lock as admission. （受け付けと同じ世代ロックの下で、RELEASED 状態の受領記録（tombstone: 削除済みの印）を作る） */
    public default RuntimeSessionRecord createSessionTombstone(RuntimeSessionRepository sessions,
            RuntimeSessionRecord candidate) {
        throw new RuntimeBrokerException(501, "runtime_session_tombstone_unavailable",
                "Runtime repository does not support atomic Session retirement", false);
    }

    /** Rechecks admission for an existing READY Session without inserting or updating it. （既存の READY Session について、挿入も更新もせずに受け付け可否を再確認する） */
    public default RuntimeSessionRecord requireSessionAdmission(RuntimeSessionRepository sessions,
            RuntimeSessionRecord expected) {
        throw new RuntimeBrokerException(501, "runtime_session_admission_unavailable",
                "Runtime repository does not support atomic Session admission checks", false);
    }

    /** Existing idempotency receipts remain readable after admission closes. （受け付けが閉じた後でも、既存の冪等性の受領記録は読み出せる） */
    // 【補足】ツール実行レコードを受け付けて保存する。同じ冪等キーの既存レコードがあればそれを返す。
    public ToolExecutionRecord admitExecution(RuntimeSessionRepository sessions,
            ToolExecutionRepository executions, ToolExecutionRecord candidate);

    /** Authorizes DISPATCHING to EXECUTING under the parent admission lock.
     * Native repositories retain the locked parent version and dispatch generation.
     * A dispatch coordinator claim alone grants no execution permission. */
    // 日本語: 親の受け付けロックの下で、DISPATCHING から EXECUTING への遷移を許可する。
    // ネイティブ（DB 実装の）リポジトリは、ロックした親のバージョンと dispatch 世代を保持する。
    // dispatch コーディネーターの claim を持っているだけでは実行権限は与えられない。
    public default ToolExecutionRecord authorizeDispatch(RuntimeSessionRepository sessions,
            ToolExecutionRepository executions, ToolExecutionRecord expected,
            String owner, long dispatchGeneration) {
        throw new RuntimeBrokerException(501, "runtime_dispatch_admission_unavailable",
                "Runtime repository does not support atomic dispatch admission", false);
    }

    /** Performs one bounded recovery transaction under the exact generation
     * claim. Returns LOST while more work or physical stop proof is needed. */
    // 日本語: 正確な世代の claim の下で、上限付きの復旧トランザクションを 1 回実行する。
    // まだ作業が残っているか、物理的な停止の証明が必要な間は LOST 状態のレコードを返す。
    // 【補足】一度に全部処理せず小分けにすることで、長時間のトランザクションやロック保持を避けている。
    public RuntimeBindingRecord recoverLost(RuntimeSessionRepository sessions,
            ToolExecutionRepository executions, RuntimeBindingRecord expected);

    /** Finalizes a stopped generation after its provisioner cleared physical holders. （プロビジョナーが物理的な保持者を片付けた後、停止した世代を確定させる） */
    public RuntimeBindingRecord finishLostRecovery(RuntimeSessionRepository sessions,
            ToolExecutionRepository executions, RuntimeBindingRecord expected);

    /** Bounded maintenance candidates, ordered by binding ID after the exclusive cursor. （保守対象の候補を件数上限付きで返す。カーソル（その値自体は含まない）より後を、binding ID 順で） */
    public List<RuntimeBindingRecord> findRecoveryCandidates(String provisionerKind, String afterBindingId, int limit);

    /** Finalizes release under the parent generation lock; managed LOST requires generation recovery. （親の世代ロックの下で解放を確定させる。managed で LOST の場合は世代の復旧が必要） */
    public RuntimeSessionRecord completeSessionRelease(RuntimeSessionRepository sessions,
            RuntimeSessionRecord expected);

    /** Atomically releases one original Session and its holder under a live drain claim and persisted stop receipt. （有効なドレイン claim と保存済みの停止受領証の下で、元の Session 1 つとその保持者を原子的に解放する） */
    public default RuntimeSessionRecord completeStoppedSessionRelease(RuntimeSessionRepository sessions,
            ToolExecutionRepository executions, RuntimeSessionRecord expected, RuntimeBindingRecord claim) {
        throw new RuntimeBrokerException(501, "runtime_stopped_release_unavailable",
                "Runtime repository does not support stopped Session release", false);
    }

    /**
     * Moves the Session to RELEASING in one decision with the no-active-
     * execution check, under the same Session row lock admission takes, so
     * two Broker processes cannot interleave an admission into the gap.
     * Returns null when the row no longer matches {@code expected}, the
     * current record when it is already RELEASING or RELEASED, throws
     * {@code runtime_session_busy} when an execution is still active, and
     * throws {@code runtime_session_not_ready} when the Session is in any
     * other state.
     *
     * 日本語
     * 「実行中の処理がない」ことの確認と同じ 1 回の判断で、Session を RELEASING に移す。受け付け処理が取るのと
     * 同じ Session 行ロックの下で行うため、2 つの Broker プロセスがその隙間に受け付けを割り込ませることはできない。
     * 戻り値と例外:
     * - 行がもう {@code expected} と一致しない → null
     * - すでに RELEASING / RELEASED → 現在のレコード
     * - 実行中の処理がまだある → {@code runtime_session_busy} を投げる
     * - それ以外の状態 → {@code runtime_session_not_ready} を投げる
     */
    public RuntimeSessionRecord beginSessionRelease(RuntimeSessionRepository sessions,
            ToolExecutionRepository executions, RuntimeSessionRecord expected);

    // 【補足】Harness Session 単位のドレイン要求の記録と、ドレイン中かどうかの確認。
    public void requestHarnessDrain(String tenantId, String harnessSessionId);

    public boolean isHarnessDraining(String tenantId, String harnessSessionId);

    public default boolean isHarnessAdmissionClosed(String tenantId, String harnessSessionId) {
        return isHarnessDraining(tenantId, harnessSessionId);
    }

    // 【補足】以下の require* 系は「この Harness Session に対して今その操作をしてよいか」の判定。許可されなければ 409 を投げる。
    // - requireHarnessAdmission: 通常の受け付け。既定ではライフサイクル権限付き（=停止・復旧系の操作中）か、
    //   ドレイン中なら拒否する。
    // - requireHarnessRecovery: 権限付きなら cleanup 判定を行い、復旧扱いかどうかを返す
    // - requireHarnessCleanup: ライフサイクル後始末の許可。既定では常に拒否（対応実装がオーバーライドする）
    // - requireHookAdmission: フック実行の受け付け。既定は通常の受け付けと同じ
    public default void requireHarnessAdmission(RuntimeScope scope, String harnessSessionId,
            RuntimeLifecycleAuthority authority) {
        if (authority != null || isHarnessDraining(scope.getTenantId(), harnessSessionId)) {
            throw new RuntimeBrokerException(409, "runtime_admission_closed", "Session admission is closed", false);
        }
    }

    public default boolean requireHarnessRecovery(RuntimeScope scope, String harnessSessionId,
            RuntimeLifecycleAuthority authority) {
        if (authority != null) {
            requireHarnessCleanup(scope, harnessSessionId, authority);
        }
        return authority != null;
    }

    public default void requireHarnessCleanup(RuntimeScope scope, String harnessSessionId,
            RuntimeLifecycleAuthority authority) {
        throw new RuntimeBrokerException(409, "runtime_admission_closed", "Lifecycle cleanup is unavailable", false);
    }

    public default void requireHookAdmission(RuntimeScope scope, String harnessSessionId,
            RuntimeLifecycleAuthority authority) {
        requireHarnessAdmission(scope, harnessSessionId, authority);
    }

    /** As the scope-only check, for a Runtime Session on {@code bindingRequest}; see {@link HarnessOwnership}. */
    // 日本語: スコープだけの判定と同様だが、{@code bindingRequest} 上の Runtime Session が対象。{@link HarnessOwnership} を参照。
    // 【補足】以下 4 つの bindingRequest 付きオーバーロードは、既定ではスコープだけの版に委譲する。
    public default void requireHarnessAdmission(RuntimeProvisionRequest bindingRequest, RuntimeScope scope,
            String harnessSessionId, RuntimeLifecycleAuthority authority) {
        requireHarnessAdmission(scope, harnessSessionId, authority);
    }

    /** As the scope-only check, for a Runtime Session on {@code bindingRequest}; see {@link HarnessOwnership}. */
    // 日本語: 同上（復旧判定の bindingRequest 付き版）。
    public default boolean requireHarnessRecovery(RuntimeProvisionRequest bindingRequest, RuntimeScope scope,
            String harnessSessionId, RuntimeLifecycleAuthority authority) {
        return requireHarnessRecovery(scope, harnessSessionId, authority);
    }

    /** As the scope-only check, for a Runtime Session on {@code bindingRequest}; see {@link HarnessOwnership}. */
    // 日本語: 同上（後始末判定の bindingRequest 付き版）。
    public default void requireHarnessCleanup(RuntimeProvisionRequest bindingRequest, RuntimeScope scope,
            String harnessSessionId, RuntimeLifecycleAuthority authority) {
        requireHarnessCleanup(scope, harnessSessionId, authority);
    }

    /** As the scope-only check, for a Runtime Session on {@code bindingRequest}; see {@link HarnessOwnership}. */
    // 日本語: 同上（フック受け付けの bindingRequest 付き版）。
    public default void requireHookAdmission(RuntimeProvisionRequest bindingRequest, RuntimeScope scope,
            String harnessSessionId, RuntimeLifecycleAuthority authority) {
        requireHookAdmission(scope, harnessSessionId, authority);
    }

    /** Bindings isolated to one Harness Session ({@code isolation_class = 'session'}),
     * in any state. Shared Workspace bindings never match; resolve those by
     * request key ({@link #findActive}) or by id. See {@link HarnessOwnership}. */
    // 日本語: 1 つの Harness Session に隔離された（{@code isolation_class = 'session'} の）バインディングを、状態を問わず返す。
    // 共有ワークスペースのバインディングは決して一致しないので、それらは要求キー（{@link #findActive}）か ID で解決する。
    public List<RuntimeBindingRecord> findByHarnessSession(String tenantId, String harnessSessionId,
            String afterBindingId, int limit);

    // 【補足】ストレージ単位のフェンス（新規利用の締め出し）。ワークスペース移行など、特定ストレージ上の
    // Runtime をすべて退役させたい操作（operationId）の間、新しいバインディングがそのストレージを使わないようにする。
    public void requestStorageFence(String tenantId, String storageId, String operationId);

    public boolean isStorageFenced(String tenantId, String storageId, String operationId);

    public List<RuntimeBindingRecord> findByStorage(String tenantId, String storageId, String afterBindingId, int limit);

    // 【補足】要求キー（RuntimeRequestKeys.requestKey）で既存のバインディングを探し、なければ作る（冪等）。
    public RuntimeBindingRecord findOrCreate(RuntimeProvisionRequest request);

    public RuntimeBindingRecord findActive(RuntimeProvisionRequest request);

    public List<RuntimeBindingRecord> findActiveByIsolationKey(RuntimeScope scope,
            String isolationKey);

    public RuntimeBindingRecord findById(String bindingId);

    // 【補足】楽観的ロックによる更新（DB 上の値が expected と同じときだけ置き換える）。
    public RuntimeBindingRecord compareAndSet(RuntimeBindingRecord expected,
            RuntimeBindingRecord replacement);

    // 【補足】バインディングに対する操作権（起動・復旧などを行う担当）をリース付きで取得・更新する。
    // 複数 Broker のうち 1 つだけが同時に操作できるようにする分散ロックのような仕組み。
    // operationGeneration は取得のたびに増える世代番号で、古い担当者の更新を弾く。
    public RuntimeBindingRecord claimOperation(String bindingId, String owner,
            Duration leaseDuration);

    public RuntimeBindingRecord renewOperation(String bindingId, String owner,
            long operationGeneration, Duration leaseDuration);

    /** Clears the caller's operation claim so another Broker can take over
     * without waiting for the lease to lapse. Returns the updated record,
     * or null when the claim no longer matches. Releasing a lapsed claim is
     * permitted cleanup. */
    // 日本語: 呼び出し側の操作 claim を解除し、リース期限切れを待たずに別の Broker が引き継げるようにする。
    // 更新後のレコードを返し、claim がもう一致しなければ null を返す。期限切れの claim を解除するのは許される後始末である。
    public RuntimeBindingRecord releaseOperation(String bindingId, String owner,
            long operationGeneration);
}
