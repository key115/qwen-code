package com.alibaba.qwen.code.managedagent.contracts.persistence;

import java.util.Optional;

/**
 * Persistence boundary for the PR-watch injection ledger: one row per
 * derived input identity (tenant, channel instance, owner, repo, PR number,
 * transition, head SHA, episode). The receipt fixes the durable envelope before the
 * Harness commit; the operation owns the admission, so a crash between the
 * Harness commit and the ledger replays to the same admission (the channel
 * ingress discipline, design 2026-11-17-managed-github-pr-watch-bound-session).
 *
 * 日本語
 * PR 監視からの入力注入を記録する台帳の永続化境界。テナント、チャネルインスタンス、所有者、
 * リポジトリ、PR 番号、遷移、先頭 SHA、エピソードから導く入力 ID ごとに 1 行を持つ。
 * Harness での確定前に受領記録で永続エンベロープを固定し、受理結果は操作に紐付ける。
 * Harness の確定後、台帳の記録前にクラッシュしても、再生時に同じ受理結果に戻る（チャネルの受信規則。
 * 設計 2026-11-17-managed-github-pr-watch-bound-session）。
 */
public interface PrWatchInjectionRepository {
    /** One pinned injection: the envelope as first admitted, any state. （固定済みの注入 1 件。現在の状態にかかわらず、最初に受理したエンベロープを保持する。） */
    public record PrWatchInjection(
            String tenantId,
            String inputId,
            String channelInstanceId,
            String bindingId,
            String sessionId,
            String owner,
            String repo,
            long prNumber,
            String transition,
            String headSha,
            long episode,
            String evidence,
            String text,
            String state,
            long createdAt,
            long updatedAt) {
    }

    /**
     * Inserts the candidate, or returns the row its input identity already
     * committed. A redelivery of one transition adds nothing.
     *
     * 日本語
     * 候補を挿入する。同じ入力 ID の行がすでに確定していればその行を返す。同じ遷移の再配信で行は増えない。
     */
    public PrWatchInjection findOrCreate(PrWatchInjection candidate);

    public Optional<PrWatchInjection> find(String tenantId, String inputId);

    /**
     * Records the admission of the staged injection owned by
     * {@code sessionId}. Returns null when no staged row matches that
     * identity — absent, already admitted, or re-staged under another
     * Session — so a concurrent rebind surfaces as a conflict instead of
     * flipping the other Session's row.
     *
     * 日本語
     * {@code sessionId} が所有する準備済みの注入について受理結果を記録する。
     * 指定した ID に一致する準備済み行がなければ null を返す。未登録、受理済み、別の Session で
     * 再準備された場合を含み、並行した再紐付けは競合となるため、別の Session の行を更新しない。
     */
    public PrWatchInjection admit(String tenantId, String inputId,
            String sessionId);

    /**
     * Releases a merely staged injection (receipt and operation) so the
     * identity can be re-staged under a new binding. The caller must first
     * prove the pinned Session never committed (a replay against it that
     * cannot answer): a staged row whose Harness call did commit reserves
     * the occurrence for that Session. A dead binding must not block the PR
     * forever. Returns false when the row is absent or already admitted (an
     * admitted row permanently reserves the identity).
     *
     * 日本語
     * 準備段階にある注入の受領記録と操作を解放し、新しい紐付けで同じ ID を再準備できるようにする。呼び出し元は
     * まず固定済み Session に再生して応答が得られないことから、記録が一度も確定しなかったことを確かめる。
     * Harness 側で確定している準備済み行は、その Session 用に実行機会を予約する。無効な紐付けで PR の
     * 処理が永久に止まることは避ける。行が存在しないか受理済みなら false を返す。受理済み行は ID を恒久的に予約する。
     */
    public boolean releaseStaged(String tenantId, String inputId);
}
