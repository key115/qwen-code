package com.alibaba.qwen.code.runtimebroker;

import java.util.Collection;
import java.util.List;

// 【補足】このファイルの役割: 論理的な Runtime Session（RuntimeSessionRecord）を DB に保存・検索する
// リポジトリ（Java の DAO / Spring Data の Repository に相当する境界）。
// 実装は persistence の runtimebroker/persistence/JdbcRuntimeSessionRepository.java。
// 主に runtime-broker の RuntimeBrokerService がセッション作成・状態更新・一覧取得に使う。

/** Persistence boundary for logical Runtime Sessions. （論理的な Runtime Session の永続化の境界） */
public interface RuntimeSessionRepository {
    // 【補足】同じキーのレコードがあればそれを返し、なければ candidate を保存して返す（冪等な作成）。
    public RuntimeSessionRecord findOrCreate(RuntimeSessionRecord candidate);

    // 【補足】スコープと ID で 1 件取得（なければ null）。
    public RuntimeSessionRecord findById(RuntimeScope scope, String runtimeSessionId);

    // 【補足】スコープが分からない状態で、テナント＋Harness Session＋ID から過去のセッションを探す。
    // 複数ヒットした場合は runtime_session_ambiguous（409）として拒否される。
    public RuntimeSessionRecord findHistorical(String tenantId, String harnessSessionId, String runtimeSessionId);

    /**
     * The Runtime Sessions among {@code runtimeSessionIds} that exist for one
     * (tenant, Harness Session), read in at most {@code ceil(ids / 100)}
     * statements. An id with no row is simply absent from the answer; an id
     * matching more than one row is refused with the same
     * {@code runtime_session_ambiguous} conflict {@link #findHistorical}
     * raises, never collapsed into one row. This lets the restart drain
     * inventory resolve the whole candidate set without one point read per
     * candidate (#13986 review R1-9).
     *
     * 日本語
     * {@code runtimeSessionIds} のうち、ある (テナント, Harness Session) に実在する Runtime Session を、
     * 最大 {@code ceil(ids / 100)} 回の SQL で読み出す（100 件ずつまとめて検索）。行が無い ID は結果に
     * 含まれないだけ。複数行に一致する ID は、{@link #findHistorical} と同じ
     * {@code runtime_session_ambiguous} の競合として拒否し、1 行にまとめることは決してしない。
     * これにより再起動時のドレイン一覧作成が、候補ごとに 1 回ずつ検索することなく候補集合全体を解決できる
     * （#13986 レビュー R1-9）。
     *
     * 【補足】default 実装は「未対応」として 409 を投げる。実際の動作は JDBC 実装側のオーバーライドで提供される。
     */
    public default List<RuntimeSessionRecord> findHistoricalByIds(String tenantId,
            String harnessSessionId, Collection<String> runtimeSessionIds) {
        throw new RuntimeBrokerException(409, "workspace_close_identity_unverified",
                "Harness Session inventory is unavailable", false);
    }

    // 【補足】楽観的ロック（optimistic locking）による更新。DB 上の値が expected と同じときだけ replacement に置き換え、
    // 他の処理が先に更新していたら null を返す（JDBC 実装）。並行する状態更新の衝突を防ぐ。
    public RuntimeSessionRecord compareAndSet(RuntimeSessionRecord expected,
            RuntimeSessionRecord replacement);

    // 【補足】あるバインディング（Runtime の割り当て）の特定世代に属するセッションを、afterSessionId の次から
    // 最大 limit 件返す（キーセット・ページング）。
    public List<RuntimeSessionRecord> findByBinding(String bindingId, long generation,
            String afterSessionId, int limit);

    // 【補足】バインディングの指定世代でアクティブなセッション数。Runtime を停止してよいかの判断などに使う【推測】。
    public long countActiveByBinding(String bindingId, long runtimeGeneration);

    /**
     * Active Runtime Sessions of one Harness Session in {@code (scope, runtimeSessionId)}
     * order after {@code after}. Callers re-verify the tenant and Harness Session.
     *
     * 日本語
     * ある Harness Session に属するアクティブな Runtime Session を、{@code (scope, runtimeSessionId)} の順で
     * {@code after} の次から返す。テナントと Harness Session は呼び出し側で再検証する。
     */
    public default List<RuntimeSessionRecord> findActiveByHarnessSession(String tenantId,
            String harnessSessionId, RuntimeSessionRecord after, int limit) {
        throw new RuntimeBrokerException(409, "workspace_close_identity_unverified",
                "Harness Session inventory is unavailable", false);
    }

    /**
     * As {@link #findActiveByHarnessSession(String, String, RuntimeSessionRecord, int)},
     * but skips Sessions whose {@code turn_kind} equals {@code excludeTurnKind}
     * (null excludes nothing). The MCP owner page uses this to ignore the
     * terminal's derived Runtime Session, which is not a second MCP owner;
     * drain and release keep the unfiltered page so they still enumerate it.
     *
     * 日本語
     * {@link #findActiveByHarnessSession(String, String, RuntimeSessionRecord, int)} と同様だが、
     * {@code turn_kind} が {@code excludeTurnKind} に等しいセッションは飛ばす（null なら何も除外しない）。
     * MCP の所有者一覧ページは、ターミナルから派生した Runtime Session を無視するためにこれを使う
     * （それは 2 人目の MCP 所有者ではないため）。ドレインと解放はフィルターなしのページを使い、
     * それも列挙し続ける。
     *
     * 【補足】この default 実装は excludeTurnKind を無視してフィルターなし版を呼ぶだけ。
     * 除外を実際に行うのはオーバーライドする実装（JDBC 実装）側である。
     */
    public default List<RuntimeSessionRecord> findActiveByHarnessSession(String tenantId,
            String harnessSessionId, RuntimeSessionRecord after, int limit,
            String excludeTurnKind) {
        return findActiveByHarnessSession(tenantId, harnessSessionId, after, limit);
    }
}
