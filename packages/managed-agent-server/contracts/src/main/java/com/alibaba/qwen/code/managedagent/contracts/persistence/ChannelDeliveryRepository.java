package com.alibaba.qwen.code.managedagent.contracts.persistence;

import java.util.List;
import java.util.Optional;

/**
 * Persistence boundary for the H5 channel delivery outbox
 * (ma_delivery, CHANNEL). One row per deliveryId; a streaming card
 * or segmented reply keeps a stable segment identity and ordinal, and an
 * explicit resend is a new deliveryId for the same segment.
 *
 * 日本語
 * H5 のチャネル配信送信箱（ma_delivery、CHANNEL）の永続化インターフェース。
 * deliveryId ごとに 1 レコードを置く。ストリーミングカードや分割返信ではセグメントの
 * 識別情報と順序を維持し、明示的な再送には同じセグメントに対して新しい deliveryId を発行する。
 */
public interface ChannelDeliveryRepository {
    /**
     * The delivery states of a channel-target outbox line, the channel
     * subset of the shared delivery line: partial and unknown are
     * first-class outcomes, never collapsed into delivered.
     *
     * 日本語
     * チャネル送信先の送信箱における配信状態。共通の配信状態のうちチャネル用のものを使い、
     * partial と unknown は独立した結果として扱い、delivered にまとめない。
     */
    List<String> DELIVERY_STATES = List.of("planned", "sending", "partial",
            "delivered", "unknown", "rejected", "cancelled");

    /** One outbound delivery. {@code segmentCount} is the immutable size of the
     * channel segment plan; the reconcile gate treats the segment ledger as
     *
     * 日本語
     * 1 件の送信。{@code segmentCount} はチャネルのセグメント計画で決めた不変の
     * 件数である。照合では、セグメント台帳にちょうどこの件数がそろった場合だけ完全とみなす。
     * complete only when it holds exactly that many rows. */
    public record ChannelDelivery(
            String tenantId,
            String channelInstanceId,
            String deliveryId,
            String segmentId,
            int ordinal,
            String state,
            String providerReceipt,
            long createdAt,
            long updatedAt,
            int segmentCount) {
    }

    /** Exclusive page cursor: created time and delivery id of the last row. （指定行を含めないページカーソル。最後のレコードの作成時刻と配信 ID を持つ。） */
    public record DeliveryCursor(long createdAt, String deliveryId) {
    }

    /** One newest-first page of deliveries. （配信を新しい順に並べた 1 ページ。） */
    public record DeliveryPage(List<ChannelDelivery> deliveries, boolean hasMore) {
    }

    /**
     * Whether the shared delivery line allows one step from {@code from} to
     * {@code to} for a channel target.
     *
     * 日本語
     * チャネル送信先について、共通の配信状態遷移が {@code from} から {@code to} への 1 ステップを許すかどうか。
     */
    public static boolean isLegalStep(String from, String to) {
        return DELIVERY_STATES.contains(to)
                && ManagedExtensionRecords.TRANSITIONS.get("delivery")
                        .getOrDefault(from, List.of()).contains(to);
    }

    /**
     * Inserts the candidate, which must start {@code planned}, or returns
     * the row its deliveryId already committed. A duplicate id bound to
     * another segment fails instead of silently joining it.
     *
     * 日本語
     * {@code planned} から始まる候補を挿入する。deliveryId がすでに
     * コミット済みなら対応するレコードを返す。同じ ID が別のセグメントに紐付いていれば、黙って結合せずに失敗させる。
     */
    public ChannelDelivery findOrCreate(ChannelDelivery candidate);

    public Optional<ChannelDelivery> find(String tenantId, String channelInstanceId,
            String deliveryId);

    /**
     * Moves a delivery one legal step of the channel delivery line,
     * atomically checked against the stored state. A non-null receipt
     * overwrites the stored provider receipt. Returns the updated row, or,
     * when the row already holds {@code state} with a matching receipt, the
     * current row as the idempotent replay of this step; null when the row
     * is absent or holds any other state.
     *
     * 日本語
     * チャネルの配信状態について、保存済み状態と不可分に照合し、許可される次の状態へ 1 段階進める。受領情報が null でなければ、
     * 保存済みのプロバイダーの受領情報を上書きする。更新済みのレコードを返す。すでに {@code state} に
     * あって受領情報も一致する場合は、冪等な再実行として現在のレコードを返す。レコードがない場合やそれ以外の状態なら null。
     */
    public ChannelDelivery transition(String tenantId, String channelInstanceId,
            String deliveryId, String expectedState, String state,
            String providerReceipt);

    public ChannelDelivery transition(String tenantId, String channelInstanceId,
            String deliveryId, String expectedState, String state,
            String providerReceipt, long claimGeneration);

    /**
     * Newest first by (createdAt, deliveryId) descending; {@code before}
     * excludes its own row. {@code limit} must be in [1, 100].
     *
     * 日本語
     * (createdAt, deliveryId) の降順で新しいものを先に返す。
     * {@code before} は指定したレコード自体を含まない。{@code limit} は 1～100 とする。
     */
    public DeliveryPage listByChannel(String tenantId, String channelInstanceId,
            DeliveryCursor before, int limit);
}
