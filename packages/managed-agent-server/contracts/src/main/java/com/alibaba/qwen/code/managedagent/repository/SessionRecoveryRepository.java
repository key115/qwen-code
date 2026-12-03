package com.alibaba.qwen.code.managedagent.repository;

import java.util.List;

// 【補足】このファイルの役割: セッションの「復旧ビュー」（Web Shell で、止まったセッションが再開できる状態か、
// 運用者の操作が必要かを表示する機能）のために、DB から復旧の判断材料を読むリポジトリの契約。
// - 実装は persistence の JdbcSessionRecoveryRepository。
// - 利用元は control-plane の SessionRecoveryService（inspect() で ready / recovering / operator_required を判定）。
public interface SessionRecoveryRepository {
    // 【補足】ジャーナルのヘッド（最新位置）ごとの復旧状態。state は READY かブロック状態、reasonCode はその理由、
    // journalState はヘッドの状態（ACTIVE / SEALED など）、activation* は Harness への読み込み（起動）の進行状況、
    // wake* はウェイク（入力を処理するための自動再開）が保留中か、どのリビジョンで封印されたか、
    // 封印がバックグラウンド作業や待機中のウェイクを含むことを証明したか、を表す。
    public record HeadRecovery(String state, String reasonCode,
            String journalState, String activationPhase,
            Long activationHeadRevision, Long journalRevision,
            boolean wakePending, Long wakeHeadRevision, Long wakeSealRevision,
            boolean wakeSealBackground, boolean wakeSealParkedWake) { }
    // 【補足】セッションのヘッドの復旧状態一覧（ヘッドが無ければ空）。
    public List<HeadRecovery> heads(String tenantId, String sessionId);
    // 【補足】初期ターン以外のターン数。0 なら、まだ利用者の作業が始まっていない（初期状態として扱える）。
    public long nonInitialTurns(String tenantId, String sessionId);

    /**
     * Whether durable work outlives the writer: an unsettled Turn, a live
     * projected Runtime execution, or an owed Hosted cleanup. A sealed head
     * alone does not distinguish a completed suspension from a load that
     * refused and closed the writer it had just acquired, so the recovery
     * view reads these obligations before it calls a sealed Session ready.
     *
     * 日本語
     * writer（書き込み権）より長く残る永続的な作業があるか。具体的には、確定していないターン、実行中として投影された
     * Runtime の実行、未完了の Hosted 後処理のいずれか。封印済みのヘッドだけでは、正常な中断（suspension）と、
     * 取得した直後の writer を拒否して閉じた読み込みとを区別できないため、復旧ビューは封印済みのセッションを
     * ready とする前に、これらの残作業を読む。
     */
    public boolean hasUnsettledWork(String tenantId, String sessionId);

    /**
     * The same question for a head whose seal certified its background holds.
     * A live projected Runtime execution and an owed Hosted cleanup are then
     * the certified background work itself, so only an unsettled Turn still
     * outlives the writer. The certificate is read at the sealed revision and
     * cleared by any acquisition, so a refused load never inherits it.
     *
     * 日本語
     * 封印時にバックグラウンド作業の保持を証明したヘッドについての同じ問い。その場合、実行中として投影された Runtime の
     * 実行と未完了の Hosted 後処理は、証明済みのバックグラウンド作業そのものなので、writer より長く残る作業として
     * 数えるのは確定していないターンだけになる。証明は封印したリビジョンで読み、writer の取得があれば消えるので、
     * 拒否された読み込みがそれを引き継ぐことはない。
     * 【補足】既定実装は backgroundCertified を無視して上のメソッドに委譲する。
     */
    public default boolean hasUnsettledWork(String tenantId, String sessionId,
            boolean backgroundCertified) {
        return hasUnsettledWork(tenantId, sessionId);
    }

    /**
     * Whether the Turn's terminal public event was projected from the
     * Harness's journaled settlement. Only that projection carries a Harness
     * source key; the terminal events the control plane writes itself (a SQL
     * failure or cancel) carry none, so they never count as native settlement.
     *
     * 日本語
     * ターンの終端の公開イベントが、Harness のジャーナルに記録された確定（settlement）から投影されたものか。
     * Harness の送信元キーを持つのはその投影だけで、コントロールプレーンが自分で書く終端イベント（SQL の失敗や
     * 取り消し）は送信元キーを持たないため、Harness 自身による確定（native settlement）とはみなさない。
     */
    public boolean hasNativeTerminal(String tenantId, String sessionId, String turnId);
}
