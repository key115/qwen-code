package com.alibaba.qwen.code.managedagent.repository;

import java.util.List;
import java.util.Optional;

// 【補足】このファイルの役割: GitHub の PR 監視（PR へのコメントやレビューなどのイベントを、既存のセッションへ届ける機能）で、
// 「どの PR を、どのチャネル接続・どのセッションで監視しているか」の紐付けを保存するストアの契約。
// 実装は persistence の JdbcPrWatchBindingStore、利用元は control-plane の ManagedPrWatchService。

/**
 * The PR-watch binding catalog: one watched pull request per channel
 * instance bound to an existing Managed Session (design
 * 2026-11-17-managed-github-pr-watch-bound-session, D2). A plain SQL row,
 * not an extension-record domain; the channel route catalog is untouched.
 *
 * 日本語
 * PR 監視の紐付けカタログ。既存の Managed Session に紐付いたチャネル接続ごとに、監視するプルリクエストを 1 件ずつ持つ
 * （設計 2026-11-17-managed-github-pr-watch-bound-session の D2）。拡張記録のドメインではなく単純な SQL の行であり、
 * チャネルの経路カタログには手を加えない。
 */
public interface PrWatchBindingStore {
    // 【補足】紐付け 1 件。owner / repo / prNumber で監視対象の PR を、sessionId で届け先のセッションを表す。
    // eventsJson は届けるイベントの種類の一覧（JSON）。
    public record PrWatchBinding(String tenantId, String channelId,
            String bindingId, String owner, String repo, long prNumber,
            String sessionId, String eventsJson, long createdAt) {
    }

    /** Inserts the binding, or keeps the first one a racing create won. （紐付けを挿入する。並行する作成が先に成功していれば、その最初の紐付けを残す。） */
    public PrWatchBinding bind(PrWatchBinding candidate);

    // 【補足】業務キー（チャネル・owner・repo・PR 番号）で紐付けを探す。
    public Optional<PrWatchBinding> findBinding(String tenantId,
            String channelId, String owner, String repo, long prNumber);

    /** Oldest first by (createdAt, bindingId); the adapter's watch set. （(createdAt, bindingId) の古い順。アダプターが監視する PR の集合になる。） */
    public List<PrWatchBinding> listByChannel(String tenantId,
            String channelId);

    /** Deletes the binding; false when no row held the business key. （紐付けを削除する。その業務キーの行が無ければ false。） */
    public boolean retire(String tenantId, String channelId, String owner,
            String repo, long prNumber);
}
