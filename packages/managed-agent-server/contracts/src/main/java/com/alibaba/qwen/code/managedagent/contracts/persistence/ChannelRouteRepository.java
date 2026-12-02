package com.alibaba.qwen.code.managedagent.contracts.persistence;

import java.util.List;
import java.util.Optional;

/**
 * Persistence boundary for the H5 channel ingress route bindings
 * (qwen_managed_channel_route). One row per binding identity: channel
 * instance, account generation, platform event and semantic revision. Two
 * distinct platform events stay two rows even when their text is identical.
 *
 * 日本語
 * H5 のチャネル入力ルートの紐付け（qwen_managed_channel_route）を永続化するインターフェース。
 * チャネルインスタンス、アカウント世代、プラットフォームイベント、意味上のリビジョンからなる識別情報ごとに
 * 1 レコード。本文が同じでも異なるプラットフォームイベントは別のレコードとして扱う。
 */
public interface ChannelRouteRepository {
    /** The states a route binding can be in. （ルートの紐付けが取り得る状態。） */
    List<String> ROUTE_STATES = List.of("staged", "admitted");

    /** Separator of the route key components; identities must not hold it. （ルートキーの構成要素を区切る文字。各識別情報にこの文字を含めてはならない。） */
    String SEPARATOR = Character.toString((char) 0);

    /** One committed route binding. （コミット済みのルートの紐付け 1 件。） */
    public record ChannelRoute(
            String tenantId,
            String routeKey,
            String channelInstanceId,
            long accountGeneration,
            String platformEventId,
            long semanticRevision,
            String sessionId,
            String senderId,
            String chatId,
            String threadId,
            String state,
            String inputId,
            List<String> stagedAttachmentRefs,
            long createdAt,
            long updatedAt) {
    }

    /** Exclusive page cursor: created time and route key of the last row. （指定行を含めないページカーソル。最後のレコードの作成時刻とルートキーを持つ。） */
    public record RouteCursor(long createdAt, String routeKey) {
    }

    /** One newest-first page of route bindings. （ルートの紐付けを新しい順に並べた 1 ページ。） */
    public record RoutePage(List<ChannelRoute> routes, boolean hasMore) {
    }

    /** The primary key beside the tenant: the binding identity digest. （テナントとともに主キーを構成する、紐付け識別情報のダイジェスト。） */
    public static String routeKey(String tenantId, String channelInstanceId,
            long accountGeneration, String platformEventId,
            long semanticRevision) {
        if (tenantId.contains(SEPARATOR) || channelInstanceId.contains(
                SEPARATOR) || platformEventId.contains(SEPARATOR)) {
            throw new IllegalArgumentException(
                    "route identity must not contain the separator");
        }
        return ChannelStoreSupport.sha256(tenantId + SEPARATOR
                + channelInstanceId + SEPARATOR + accountGeneration
                + SEPARATOR + platformEventId + SEPARATOR + semanticRevision);
    }

    /**
     * Inserts the candidate, or returns the row its binding identity already
     * committed. A candidate whose identity matches an existing row adds
     * nothing, so ingress redelivery of one platform event is one binding.
     *
     * 日本語
     * 候補を挿入するか、その紐付け識別情報ですでにコミットしたレコードを返す。既存レコードと識別情報が
     * 一致する候補は追加せず、同じプラットフォームイベントを再受信しても紐付けは 1 件のままとする。
     */
    public ChannelRoute findOrCreate(ChannelRoute candidate);

    public Optional<ChannelRoute> find(String tenantId, String routeKey);

    /**
     * Records the input a staged route's Session admitted. Returns null when
     * the binding is absent or already admitted with another input; a replay
     * with the same input returns the current row.
     *
     * 日本語
     * 準備済みルートの Session が受理した入力を記録する。紐付けがない場合や、
     * すでに別の入力を受け入れた場合は null。同じ入力の再実行なら現在のレコードを返す。
     */
    public ChannelRoute admit(String tenantId, String routeKey, String inputId);

    /**
     * Newest first by (createdAt, routeKey) descending; {@code before}
     * excludes its own row. {@code limit} must be in [1, 100].
     *
     * 日本語
     * (createdAt, routeKey) の降順で新しいものを先に返す。
     * {@code before} は指定したレコード自体を含まない。{@code limit} は 1～100 とする。
     */
    public RoutePage listByChannel(String tenantId, String channelInstanceId,
            RouteCursor before, int limit);
}
