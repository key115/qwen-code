package com.alibaba.qwen.code.managedagent.contracts.persistence;

import java.util.List;
import java.util.Map;

/**
 * Persistence boundary for the per-segment ledger of a CHANNEL delivery
 * (ma_channel_segment). One row per (deliveryKey, segmentId); the provider
 * receipt is written once per segment and never rewritten. The delivery-level
 * state line stays on ma_delivery; this table holds the segment identities and
 * receipts that recovery converges and a later public projection reads.
 *
 * 日本語
 * CHANNEL 配信のセグメント別台帳（ma_channel_segment）の永続化インターフェース。
 * (deliveryKey, segmentId) ごとに 1 レコードを置き、プロバイダーの受領情報は
 * セグメントごとに一度だけ書き込み、書き換えない。配信全体の状態遷移は ma_delivery に残す。
 * このテーブルは復旧時の照合に使い、後で公開用表示から参照するセグメントの識別情報と受領情報を保持する。
 */
public interface ChannelSegmentRepository {
    /** One segment of a delivery: its stable identity, ordinal, and receipt. （1 回の配信の 1 セグメント。安定した識別情報、通し番号、受領情報を持つ。） */
    public record SegmentLedger(String segmentId, int ordinal,
            String providerReceipt) {
    }

    /**
     * Idempotently inserts the segment plan. Existing rows are never
     * overwritten, so a resumed partial keeps the receipts it already holds.
     *
     * 日本語
     * セグメント計画を冪等に挿入する。既存のレコードは上書きせず、一部配信後に再開しても取得済みの受領情報を保持する。
     */
    public void plan(String tenantId, String channelInstanceId, String deliveryId,
            List<SegmentLedger> segments);

    /**
     * Writes the provider receipt for one segment once. Returns true when this
     * call stored the receipt; false when the segment already holds a receipt
     * (a replay or a conflict), which is left intact.
     *
     * 日本語
     * 1 セグメントについてプロバイダーの受領情報を一度だけ書き込む。この呼び出しで保存した場合は
     * true。すでに受領情報がある場合（再実行または競合）はその値を維持し false を返す。
     */
    public boolean receipt(String tenantId, String channelInstanceId,
            String deliveryId, int ordinal, String providerReceipt);

    /** The delivery's segments ordered by ordinal. （通し番号順に並べた、この配信のセグメント。） */
    public List<SegmentLedger> list(String tenantId, String channelInstanceId,
            String deliveryId);

    /**
     * The segments of several deliveries in one query, keyed by deliveryId
     * and each ordered by ordinal. Every requested deliveryId keeps an entry
     * (empty when it holds no segments), so a list projection reads the whole
     * page without a segment query per row.
     *
     * 日本語
     * 複数の配信のセグメントを 1 回のクエリで取得する。deliveryId ごとにまとめ、それぞれ通し番号順に並べる。要求したすべての
     * deliveryId に項目を残し、セグメントがなければ空とする。一覧表示では、各行について別々に問い合わせずにページ全体を読み込める。
     */
    public Map<String, List<SegmentLedger>> listByDelivery(String tenantId,
            String channelInstanceId, List<String> deliveryIds);
}
