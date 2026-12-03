package com.alibaba.qwen.code.runtimebroker;

import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.Set;

// 【補足】このファイルの役割: ツール実行 1 回分の状態（ToolExecutionRecord）を DB に保存・更新するリポジトリ。
// 実装は persistence の runtimebroker/persistence/JdbcToolExecutionRepository.java。
// 主な呼び出し元: runtime-broker の service/RuntimeBrokerService.java、RuntimeHoldInventory.java など。
// ツール実行は「冪等（idempotent）」に扱われる: 同じ冪等キーで何度要求されても 1 件にまとまり、二重実行しない。
// 状態遷移の概略（ToolExecutionRecord.State）:
//   PREPARED → DISPATCHING（dispatch の claim 取得）→ EXECUTING → 終端（SETTLED、または Runtime 喪失時の ABANDONED）
//   途中でキャンセル要求が入ると CANCEL_REQUESTED、担当 Broker が落ちて状態が分からなくなると UNKNOWN。
// dispatch claim は「この実行を Runtime に送る担当」をリース付きで 1 つの Broker に限定する仕組みで、
// owner（担当者 ID）と dispatchGeneration（担当の世代番号）で古い担当者の書き込みを弾く。

/** Persistence boundary for idempotent Tool execution state. （冪等なツール実行状態の永続化境界） */
public interface ToolExecutionRepository {
    /**
     * Adds observational metadata to the identical settled execution; cannot change its outcome.
     *
     * 日本語
     * 確定済みの同一実行に、観測用のメタデータ（v4 の計測値）を追加する。実行結果そのものは変更できない。
     */
    public default ToolExecutionRecord attachMeasurements(
            ToolExecutionRecord expected, RuntimeToolMeasurements.Metadata metadata) {
        throw new RuntimeBrokerException(
                501,
                "runtime_tool_v4_unsupported",
                "Measured result persistence is unavailable.",
                false);
    }

    // 【補足】冪等キーが同じ既存レコードがあればそれを、なければ candidate を保存して返す。
    public ToolExecutionRecord findOrCreate(ToolExecutionRecord candidate);

    public ToolExecutionRecord findByExecutionCallId(String executionCallId);

    public ToolExecutionRecord findByIdempotencyKey(String idempotencyKey);

    /** Succeeds only while the stored record still matches {@code expected}
     * on immutable identity, dispatch claim and version, the record is
     * neither terminal nor UNKNOWN, and the caller presents the stored owner
     * and generation with an unexpired lease; returns null otherwise.
     * Implementations must compare and write atomically. */
    // 日本語: 次の条件をすべて満たすときだけ成功し、そうでなければ null を返す。
    // - 保存済みレコードが、不変の識別情報・dispatch claim・バージョンの点でまだ {@code expected} と一致する
    // - レコードが終端でも UNKNOWN でもない
    // - 呼び出し側が、保存済みの owner と世代を提示し、リースが期限切れでない
    // 実装は比較と書き込みを原子的に行わなければならない。
    public ToolExecutionRecord compareAndSet(ToolExecutionRecord expected,
            ToolExecutionRecord replacement, String owner,
            long dispatchGeneration);

    /** Taking over an expired EXECUTING or CANCEL_REQUESTED claim marks the
     * record UNKNOWN and returns null rather than a claim; an expired
     * DISPATCHING claim is re-granted at the next generation. A live claim on
     * a record that is neither terminal nor UNKNOWN is never written: its
     * owner gets the stored record back and any other caller gets null. For
     * a terminal or UNKNOWN record the call returns null. */
    // 日本語: dispatch の claim を取得する。
    // - 期限切れの EXECUTING / CANCEL_REQUESTED の claim を引き継ぐ場合は、レコードを UNKNOWN にして（claim ではなく）null を返す
    //   【補足】実行が Runtime 上で動いたかどうか分からないので、再実行せず「不明」として復旧処理に回す。
    // - 期限切れの DISPATCHING の claim は、次の世代で取り直せる（まだ Runtime に送っていないので安全）
    // - 終端でも UNKNOWN でもないレコードに有効な claim がある場合は書き込まない。その owner には保存済みレコードを返し、
    //   それ以外の呼び出し側には null を返す
    // - 終端または UNKNOWN のレコードなら null を返す
    public ToolExecutionRecord claimDispatch(String executionCallId, String owner,
            Duration leaseDuration);

    /**
     * Claims dispatch with evidence derived from the exact payload digest.
     * Repositories that support shared Workspace dispatch admit concurrent
     * reads while fencing writes and indeterminate operations. Existing
     * implementations retain exclusive behavior through this default.
     *
     * 日本語
     * ペイロードの正確なダイジェストから得た証拠付きで dispatch の claim を取得する。共有ワークスペースの dispatch に
     * 対応するリポジトリは、書き込みや結果が読めない操作をフェンスしつつ、読み取り同士の並行実行を許可する。
     * 既存の実装は、この default 実装により従来どおりの排他的な動作を保つ。
     */
    public default ToolExecutionRecord claimValidatedDispatch(String executionCallId, String owner,
            Duration leaseDuration, VerifiedDispatchPayload payload) {
        return claimDispatch(executionCallId, owner, leaseDuration);
    }

    // 【補足】dispatch claim のリース期限を延長する（担当者と世代が一致する場合のみ）。
    public ToolExecutionRecord renewDispatch(String executionCallId, String owner,
            long dispatchGeneration, Duration leaseDuration);

    /** Records cancellation intent without requiring the dispatch claim. A
     * PREPARED execution settles as cancelled immediately, since no
     * dispatcher exists to observe the intent. Returns null when the record
     * is missing, already terminal, or no longer at expectedVersion. */
    // 日本語: dispatch claim を持たなくてもキャンセルの意図を記録する。PREPARED の実行は、その意図を観測する
    // dispatcher が存在しないため、ただちにキャンセル済みとして確定する。レコードが無い・既に終端・
    // expectedVersion と一致しない場合は null を返す。
    public ToolExecutionRecord requestCancel(String executionCallId,
            long expectedVersion);

    /** Evidence settlement of a PREPARED execution that was never
     * dispatched: the background-process row's physical end arrives
     * through the owner, never through a dispatch claim. Requires the
     * immutable identity, the current version and state PREPARED; returns
     * null when already terminal or the guard mismatches. */
    // 日本語: 一度も dispatch されなかった PREPARED の実行を、証拠に基づいて確定させる。バックグラウンドプロセスの行の
    // 物理的な終了は dispatch claim ではなく所有者経由で届く。不変の識別情報・現在のバージョン・PREPARED 状態を要求し、
    // 既に終端またはガード条件が一致しない場合は null を返す。
    public ToolExecutionRecord settlePrepared(ToolExecutionRecord expected,
            Map<String, Object> result, Instant settlementTime);

    /** Settles an UNKNOWN execution through recovery reconciliation. Requires
     * the immutable identity, the current version and state UNKNOWN, but no
     * dispatch claim: a takeover-fenced record's claim is expired by
     * construction, so implementations must not add a lease predicate. */
    // 日本語: 復旧時の照合（reconciliation）を通じて UNKNOWN の実行を確定させる。不変の識別情報・現在のバージョン・
    // UNKNOWN 状態は要求するが、dispatch claim は要求しない。引き継ぎでフェンスされたレコードの claim は構造上必ず
    // 期限切れなので、実装はリースの条件を追加してはならない。
    public ToolExecutionRecord resolveUnknown(ToolExecutionRecord expected,
            Map<String, Object> resolutionResult, Instant resolutionTime);

    /** Evidence-only settlement of EXECUTING, CANCEL_REQUESTED or UNKNOWN.
     * Atomically checks identity and version, without claiming or fencing a
     * dispatch. Preserves the stored dispatch identity and cancellation intent. */
    // 日本語: EXECUTING / CANCEL_REQUESTED / UNKNOWN を証拠だけに基づいて確定させる。dispatch の claim やフェンスはせず、
    // 識別情報とバージョンを原子的に確認する。保存済みの dispatch 識別情報とキャンセルの意図はそのまま保持する。
    public ToolExecutionRecord resolveUnsettled(ToolExecutionRecord expected,
            Map<String, Object> resolutionResult, Instant resolutionTime);

    /** At most 100 potentially dispatched executions belonging to this exact
     * Session and binding generation, ordered by execution ID hash. The
     * exclusive cursor is an execution ID, including one already settled. */
    // 日本語: この Session とバインディング世代に正確に属する、dispatch された可能性のある実行を最大 100 件、
    // 実行 ID のハッシュ順で返す。カーソル（その値自体は含まない）は実行 ID で、既に確定したものでもよい。
    public List<ToolExecutionRecord> findUnsettled(RuntimeSessionRecord session,
            String afterExecutionCallId, int limit);

    /** Non-terminal background-process ledger rows belonging to this exact
     * Session and binding generation, ordered by execution ID hash — the
     * same ownership fence as {@link #findUnsettled}, but found by dispatch
     * mode and non-terminal state instead of a dispatch state, because the
     * background {@code :process} row stays PREPARED between admission and
     * the process's physical end. At most 100 rows per page, and a short
     * page means the scan is exhausted; the exclusive cursor is an
     * execution ID, including one already settled. */
    // 日本語: この Session とバインディング世代に正確に属する、終端でないバックグラウンドプロセスの台帳行を、実行 ID の
    // ハッシュ順で返す。所有権のフェンスは {@link #findUnsettled} と同じだが、dispatch 状態ではなく dispatch モードと
    // 非終端状態で探す。バックグラウンドの {@code :process} 行は、受け付けからプロセスの物理的な終了まで PREPARED の
    // ままだからである。1 ページ最大 100 行で、件数が足りないページはスキャン終了を意味する。カーソルは実行 ID で、
    // 既に確定したものでもよい。
    public List<ToolExecutionRecord> findBackgroundProcesses(RuntimeSessionRecord session,
            String afterExecutionCallId, int limit);

    /** The hold rows (a background Shell process or a Monitor watch) of
     * this Harness Session across all of its Runtime Sessions, in ANY
     * execution state, ordered by execution ID hash — the read a reloaded
     * Harness makes to restore the close's drain obligation after a restart
     * (#13930 R1-2). A hold row's terminal settle is NOT a discharge: the
     * run exiting leaves its Runtime Session unreleased, so the caller owes
     * the release-state filter — a row stops mattering only when that
     * Session's release is durably recorded. Ownership is found by harness
     * session instead of by one Runtime Session, because the held obligation
     * outlives the process that named the turn. The answer is narrowed to
     * the identity and Runtime Session the caller reads, so a store need not
     * materialize non-hold rows it scans past (#13986 review R1-7). At most
     * 100 rows per page, and a short page means the scan is exhausted; the
     * exclusive cursor is an execution ID, including one already settled. */
    // 日本語: この Harness Session の全 Runtime Session にまたがる hold 行（バックグラウンド Shell プロセスか Monitor の監視）を、
    // 実行状態を問わず実行 ID のハッシュ順で返す。再起動後に再読み込みされた Harness が、クローズ時のドレイン義務を
    // 復元するために行う読み取り（#13930 R1-2）。hold 行が終端に確定しても解放（discharge）にはならない。
    // 実行が終了してもその Runtime Session は未解放のままなので、解放状態での絞り込みは呼び出し側の責任である。
    // その Session の解放が永続的に記録されて初めて、その行は無関係になる。所有権は 1 つの Runtime Session ではなく
    // Harness Session で探す。保持している義務は、そのターンを名付けたプロセスより長く生きるからである。
    // 結果は呼び出し側が読む識別情報と Runtime Session に絞っているので、ストアは走査で通り過ぎる hold 以外の行を
    // 組み立てなくてよい（#13986 レビュー R1-7）。1 ページ最大 100 行で、件数が足りないページはスキャン終了を意味する。
    // カーソルは実行 ID で、既に確定したものでもよい。
    public List<ToolHoldRow> findHoldRowsByHarnessSession(String harnessSessionId,
            String afterExecutionCallId, int limit);

    /**
     * At most 100 executions in any state for this exact binding generation,
     * across all Sessions, ordered by execution ID hash. The exclusive cursor
     * is an execution ID and need not remain in any particular state.
     * A null cursor starts the scan; limit must be in [1, 100]. Cursor and
     * returned execution IDs must be well-formed text for unambiguous hashing.
     * This inventory is not a snapshot or proof that physical writers stopped.
     * Custom repositories must implement it before supporting retirement.
     *
     * 日本語
     * このバインディング世代に正確に属する、全 Session にまたがる任意の状態の実行を最大 100 件、実行 ID のハッシュ順で返す。
     * カーソル（その値自体は含まない）は実行 ID で、特定の状態に留まっている必要はない。null カーソルで走査を開始し、
     * limit は [1, 100] の範囲であること。カーソルと返される実行 ID は、曖昧さなくハッシュできる正しいテキストであること。
     * この一覧はスナップショットではなく、物理的な書き手が停止したことの証明でもない。
     * 独自のリポジトリは、退役（retirement）に対応する前にこれを実装しなければならない。
     */
    public default List<ToolExecutionRecord> findByBinding(String bindingId,
            long runtimeGeneration, String afterExecutionCallId, int limit) {
        throw new UnsupportedOperationException(
                "Binding execution inventory is unavailable");
    }

    // 【補足】Runtime Session に実行中（非終端）の実行があるか。バインディング・世代を指定する版もある。
    public boolean hasActiveByRuntimeSession(String runtimeSessionId);

    public boolean hasActiveByRuntimeSession(String bindingId, long runtimeGeneration,
            String runtimeSessionId);

    /** Like {@link #hasActiveByRuntimeSession(String, long, String)}, but
     * skipping the named executions: the release drain asks whether anything
     * but the Session's own background processes still runs. */
    // 日本語: {@link #hasActiveByRuntimeSession(String, long, String)} と同様だが、指定した実行は除外する。
    // 解放時のドレインが「その Session 自身のバックグラウンドプロセス以外に、まだ何か動いているか」を問うために使う。
    public boolean hasActiveByRuntimeSession(String bindingId, long runtimeGeneration,
            String runtimeSessionId,
            Set<String> excludingExecutionCallIds);

    /** Any SETTLED execution of this Runtime Session whose captured output
     * never proved its producer stopped: a capture other than `complete`
     * (both streams sealed by EOF) or `detached` (the live process is its
     * own `:process` row). A `partial` or `unavailable` capture may leave an
     * escaped writer in the Workspace, which the operator-recovery family
     * fences on the mount. Settled rows never change, so this stays true
     * until that recovery runs. The default fails closed like
     * findByBinding's. */
    // 日本語: この Runtime Session の SETTLED（確定済み）の実行のうち、キャプチャした出力が「出力元プロセスが停止した」ことを
    // 証明できていないものがあるか。証明できているのは `complete`（両ストリームが EOF で閉じた）か
    // `detached`（生きているプロセスは独自の `:process` 行を持つ）の場合だけ。`partial` や `unavailable` のキャプチャは、
    // 逃げ出した書き手がワークスペースに残っている可能性があり、operator-recovery 系の処理がそのマウントをフェンスする。
    // 確定済みの行は変化しないので、その復旧が走るまでこれは true のままである。既定は findByBinding と同様に安全側に失敗する。
    public default boolean hasUnprovenCaptureByRuntimeSession(String bindingId,
            long runtimeGeneration, String runtimeSessionId) {
        throw new UnsupportedOperationException(
                "Unproven-capture probe is unavailable");
    }

    // 【補足】結果の capture.captureStatus が complete でも detached でもなければ true（停止が証明されていない）。
    // `instanceof Map<?, ?> capture` はパターンマッチングで、型チェックと変数宣言を同時に行う。
    public static boolean captureStopUnproven(Map<?, ?> result) {
        return result != null && result.get("capture") instanceof Map<?, ?> capture
                && !"complete".equals(capture.get("captureStatus"))
                && !"detached".equals(capture.get("captureStatus"));
    }

    /** Any nonterminal execution still points at this binding generation.
     * UNKNOWN counts as active; terminal uncertainty is not physical stop proof. */
    // 日本語: このバインディング世代をまだ指している非終端の実行があるか。UNKNOWN もアクティブとみなす。
    // 結果が不確かなまま終わったことは、物理的に停止したことの証明にはならないからである。
    public boolean hasActiveByBinding(String bindingId, long runtimeGeneration);
}
