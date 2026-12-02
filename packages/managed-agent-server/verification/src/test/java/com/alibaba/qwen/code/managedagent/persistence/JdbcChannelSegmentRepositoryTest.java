package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ChannelSegmentRepository.SegmentLedger;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;

import javax.sql.DataSource;

import java.util.List;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

/**
 * Contract for the per-segment channel delivery ledger (ma_channel_segment),
 * run against the Flyway schema. A MySQL gate reruns it on a real database.
 *
 * セグメント単位のチャネル配送台帳（ma_channel_segment）の契約を Flyway スキーマで検証する。
 * MySQL の検査では実データベース上で同じ契約を再検証する。
 */
class JdbcChannelSegmentRepositoryTest {
    protected JdbcTemplate jdbc;
    protected JdbcChannelSegmentRepository segments;
    protected String tenant;
    protected final String channel = "channel-main";

    @BeforeEach
    void setup() {
        DataSource source = dataSource();
        ManagedSchema.initialize(source);
        jdbc = new ManagedSchemaJdbcTemplate(source);
        segments = new JdbcChannelSegmentRepository(jdbc);
        tenant = UUID.randomUUID().toString();
    }

    protected DataSource dataSource() {
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:channel-segment-" + UUID.randomUUID()
                + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1;LOCK_TIMEOUT=10000");
        return source;
    }

    @Test
    void plansEverySegmentInOrdinalOrderAndReplanIsIdempotent() {
        segments.plan(tenant, channel, "d1", List.of(
                new SegmentLedger("d1:2", 2, null),
                new SegmentLedger("d1:0", 0, null),
                new SegmentLedger("d1:1", 1, null)));
        assertThat(segments.list(tenant, channel, "d1"))
                .extracting(SegmentLedger::segmentId)
                .containsExactly("d1:0", "d1:1", "d1:2");

        segments.receipt(tenant, channel, "d1", 0, "m0");
        // A re-claim replays the plan; it never overwrites a stored receipt
        // nor duplicates a row.
        // 再取得では計画を再現し、保存済みの受領記録を上書きせず、行も重複させない。
        segments.plan(tenant, channel, "d1", List.of(
                new SegmentLedger("d1:0", 0, null),
                new SegmentLedger("d1:1", 1, null),
                new SegmentLedger("d1:2", 2, null)));
        assertThat(count()).isEqualTo(3);
        assertThat(segments.list(tenant, channel, "d1").get(0).providerReceipt())
                .isEqualTo("m0");
    }

    @Test
    void writesAReceiptOncePerSegment() {
        segments.plan(tenant, channel, "d1", List.of(
                new SegmentLedger("d1:0", 0, null),
                new SegmentLedger("d1:1", 1, null)));
        assertThat(segments.receipt(tenant, channel, "d1", 0, "m0")).isTrue();
        // A replayed or conflicting second receipt leaves the first intact.
        // 同じ受領記録を再送しても、競合する2件目でも、最初の記録は維持する。
        assertThat(segments.receipt(tenant, channel, "d1", 0, "m0")).isFalse();
        assertThat(segments.receipt(tenant, channel, "d1", 0, "other")).isFalse();
        assertThat(segments.list(tenant, channel, "d1").get(0).providerReceipt())
                .isEqualTo("m0");
        assertThat(segments.list(tenant, channel, "d1").get(1).providerReceipt())
                .isNull();
        assertThat(segments.receipt(tenant, channel, "d1", 1, "m1")).isTrue();
        assertThat(segments.list(tenant, channel, "d1"))
                .extracting(SegmentLedger::providerReceipt)
                .containsExactly("m0", "m1");
    }

    @Test
    void aResumedPartialPlansTheReceiptsTheRecordAlreadyHolds() {
        segments.plan(tenant, channel, "d1", List.of(
                new SegmentLedger("d1:0", 0, "m0"),
                new SegmentLedger("d1:1", 1, null)));
        assertThat(segments.list(tenant, channel, "d1"))
                .extracting(SegmentLedger::providerReceipt)
                .containsExactly("m0", null);
    }

    @Test
    void aResumedPlanBackfillsAMissingReceiptOnAnExistingRow() {
        segments.plan(tenant, channel, "d1", List.of(new SegmentLedger("d1:0", 0, null)));
        assertThat(segments.list(tenant, channel, "d1").get(0).providerReceipt()).isNull();
        // A resumed plan carries the receipt the record now holds; it
        // backfills the existing row instead of leaving it null.
        // 再開する計画は、現在のレコードにある受領記録を引き継ぎ、既存行を null のまま残さず補完する。
        segments.plan(tenant, channel, "d1", List.of(new SegmentLedger("d1:0", 0, "m0")));
        assertThat(segments.list(tenant, channel, "d1").get(0).providerReceipt())
                .isEqualTo("m0");
        // A later plan never overwrites the stored receipt.
        // 後から届く計画は保存済みの受領記録を上書きしない。
        segments.plan(tenant, channel, "d1", List.of(new SegmentLedger("d1:0", 0, "other")));
        assertThat(segments.list(tenant, channel, "d1").get(0).providerReceipt())
                .isEqualTo("m0");
    }

    @Test
    void isolatesTenantsChannelsAndDeliveries() {
        segments.plan(tenant, channel, "d1", List.of(new SegmentLedger("d1:0", 0, null)));
        segments.receipt(tenant, channel, "d1", 0, "m0");
        assertThat(segments.list(tenant.substring(0, 30) + "-other", channel, "d1")).isEmpty();
        assertThat(segments.list(tenant, channel + "-other", "d1")).isEmpty();
        assertThat(segments.list(tenant, channel, "d2")).isEmpty();
        // The batched read is tenant/channel-scoped too: a foreign scope keeps
        // the per-id entry but it must be empty, never another scope's rows.
        // 一括読み取りもテナントとチャネルの範囲に限定する。別スコープの ID でも ID ごとのエントリは残す
        // が、その内容は空とし、別スコープの行を返してはならない。
        assertThat(segments.listByDelivery(tenant.substring(0, 30) + "-other", channel, List.of("d1"))
                .get("d1")).isEmpty();
        assertThat(segments.listByDelivery(tenant, channel + "-other", List.of("d1"))
                .get("d1")).isEmpty();
        assertThat(segments.receipt(tenant.substring(0, 30) + "-other", channel, "d1", 0, "x")).isFalse();
        assertThat(segments.list(tenant, channel, "d1").get(0).providerReceipt())
                .isEqualTo("m0");
    }

    @Test
    void listsSegmentsInOrdinalOrderNotLexicographic() {
        // Twelve segments make d1:10 and d1:11 sort before d1:2 lexically, so
        // only an ordinal-ordered read returns 0..11; dropping the ORDER BY
        // would surface the segment-id index order instead.
        // 12セグメントだと辞書順で d1:10 と d1:11 が d1:2 より先になるため、通し番号で並べた読み取りだけ
        // が 0..11 を返す。ORDER BY を削除すると、セグメント ID の索引順が現れる。
        List<SegmentLedger> plan = java.util.stream.IntStream.range(0, 12)
                .mapToObj(i -> new SegmentLedger("d1:" + i, i, null))
                .toList();
        segments.plan(tenant, channel, "d1", plan);
        assertThat(segments.list(tenant, channel, "d1"))
                .extracting(SegmentLedger::ordinal)
                .containsExactly(0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11);
    }

    @Test
    void plansTheFullContractBoundAndReplanStaysIdempotent() {
        List<SegmentLedger> plan = java.util.stream.IntStream.range(0, 64)
                .mapToObj(i -> new SegmentLedger("d1:" + i, i, null))
                .toList();
        segments.plan(tenant, channel, "d1", plan);
        assertThat(segments.list(tenant, channel, "d1"))
                .extracting(SegmentLedger::ordinal)
                .containsExactlyElementsOf(
                        java.util.stream.IntStream.range(0, 64).boxed().toList());
        // A re-claim replays the whole batch; no row duplicates.
        // 再取得してもバッチ全体の計画を再現し、行は重複しない。
        segments.plan(tenant, channel, "d1", plan);
        assertThat(count()).isEqualTo(64);
    }

    @Test
    void aBatchBackfillsExistingRowsAndCarriesReceiptsOnNewOnes() {
        // The pre-existing null-receipt row sits at batch position 0 but
        // carries ordinal 1, and the new row at position 1 carries ordinal 0,
        // so neither skipping count-0 rows nor indexing the insert counts by
        // ordinal instead of batch position can hide.
        // 受領記録が null の既存行はバッチ位置0・通し番号1、新規行は位置1・通し番号0とする。
        // このため更新数0の行を飛ばす誤りも、挿入件数をバッチ位置でなく通し番号で参照する誤りも隠れ
        // ない。
        segments.plan(tenant, channel, "d1",
                List.of(new SegmentLedger("d1:1", 1, null)));
        segments.plan(tenant, channel, "d1", List.of(
                new SegmentLedger("d1:1", 1, "m1"),
                new SegmentLedger("d1:0", 0, "m0")));
        assertThat(segments.list(tenant, channel, "d1"))
                .extracting(SegmentLedger::providerReceipt)
                .containsExactly("m0", "m1");
        assertThat(count()).isEqualTo(2);
    }

    @Test
    void aDriverReportingNoPerRowCountStillBackfills() {
        segments.plan(tenant, channel, "d1",
                List.of(new SegmentLedger("d1:0", 0, null)));
        // A driver that reports SUCCESS_NO_INFO for the insert batch: the
        // count is neither 1 (fresh insert) nor 0 (ignored), so the backfill
        // must still run via the guarded update. Dropping the != 1 fallback
        // (or turning it into == 0) leaves the receipt null and reds this case.
        // 挿入バッチに SUCCESS_NO_INFO を返すドライバーを使う。件数は新規挿入の1でも無視の0でもない
        // ため、条件付き更新で補完する必要がある。「1以外」の代替処理をなくしたり「0に等しい」に変えたり
        // すると受領記録が null のままになり、検査が失敗する。
        JdbcTemplate spied = org.mockito.Mockito.spy(jdbc);
        org.mockito.Mockito.doReturn(
                new int[]{java.sql.Statement.SUCCESS_NO_INFO})
                .when(spied).batchUpdate(
                        org.mockito.ArgumentMatchers.startsWith("INSERT IGNORE"),
                        org.mockito.ArgumentMatchers.any(
                                org.springframework.jdbc.core.BatchPreparedStatementSetter.class));
        new JdbcChannelSegmentRepository(spied).plan(tenant, channel, "d1",
                List.of(new SegmentLedger("d1:0", 0, "m0")));
        assertThat(segments.list(tenant, channel, "d1").get(0).providerReceipt())
                .isEqualTo("m0");
    }

    @Test
    void aReclaimBatchesTheBackfillWithoutPerRowUpdates() {
        segments.plan(tenant, channel, "d1", java.util.stream.IntStream.range(0, 3)
                .mapToObj(i -> new SegmentLedger("d1:" + i, i, null)).toList());
        segments.receipt(tenant, channel, "d1", 0, "m0");
        segments.receipt(tenant, channel, "d1", 1, "m1");
        segments.receipt(tenant, channel, "d1", 2, "m2");
        // A re-claim where every row is pre-existing and receipted: the
        // backfill must be one guarded batch, not a per-row UPDATE round trip
        // per segment. Reverting it to per-row receiptOnce reds this case.
        // 全行が既存で受領記録もある再取得。補完は条件付きバッチ1回にまとめ、セグメントごとの UPDATE
        // の往復を生じさせない。行ごとの receiptOnce に戻すと失敗する。
        JdbcTemplate spied = org.mockito.Mockito.spy(jdbc);
        new JdbcChannelSegmentRepository(spied).plan(tenant, channel, "d1",
                java.util.stream.IntStream.range(0, 3)
                        .mapToObj(i -> new SegmentLedger("d1:" + i, i, "m" + i))
                        .toList());
        // The backfill is one guarded batch (the Collection overload), not a
        // per-row receiptOnce UPDATE per segment.
        // 補完には Collection を取るオーバーロードを使い、条件付きバッチ1回で処理する。セグメントごとに
        // receiptOnce の UPDATE を実行しない。
        org.mockito.Mockito.verify(spied, org.mockito.Mockito.times(1))
                .batchUpdate(
                        org.mockito.ArgumentMatchers.startsWith("UPDATE ma_channel_segment"),
                        org.mockito.ArgumentMatchers.any(java.util.Collection.class),
                        org.mockito.ArgumentMatchers.anyInt(),
                        org.mockito.ArgumentMatchers.any(
                                org.springframework.jdbc.core.ParameterizedPreparedStatementSetter.class));
        assertThat(segments.list(tenant, channel, "d1"))
                .extracting(SegmentLedger::providerReceipt)
                .containsExactly("m0", "m1", "m2");
    }

    @Test
    void aFreshPlanWithReceiptsNeedsNoBackfillBatch() {
        // A first plan whose segments already carry receipts: every insert is
        // fresh (count 1), so the count-driven backfill must issue no UPDATE
        // batch at all. Turning the condition into `true` would pay a needless
        // guarded UPDATE per row and red this case.
        // セグメントにすでに受領記録がある初回計画では、全挿入が新規（件数1）なので、件数に基づく補完は
        // UPDATE のバッチを一切送らない。条件を常に true にすると不要な条件付き UPDATE を行ごとに発行
        // し、この検査が失敗する。
        JdbcTemplate spied = org.mockito.Mockito.spy(jdbc);
        new JdbcChannelSegmentRepository(spied).plan(tenant, channel, "d1",
                java.util.stream.IntStream.range(0, 3)
                        .mapToObj(i -> new SegmentLedger("d1:" + i, i, "m" + i))
                        .toList());
        org.mockito.Mockito.verify(spied, org.mockito.Mockito.never())
                .batchUpdate(
                        org.mockito.ArgumentMatchers.startsWith("UPDATE ma_channel_segment"),
                        org.mockito.ArgumentMatchers.any(java.util.Collection.class),
                        org.mockito.ArgumentMatchers.anyInt(),
                        org.mockito.ArgumentMatchers.any(
                                org.springframework.jdbc.core.ParameterizedPreparedStatementSetter.class));
        assertThat(segments.list(tenant, channel, "d1"))
                .extracting(SegmentLedger::providerReceipt)
                .containsExactly("m0", "m1", "m2");
    }

    @Test
    void listByDeliveryReadsTheWholePageGroupedByDelivery() {
        // Plan twelve segments in reverse ordinal order: the id order is
        // 11..0 and the segment-id index order is 0,1,10,11,2,..., so only an
        // ordinal-ordered page read returns 0..11.
        // 12セグメントを通し番号の逆順に計画する。ID 順は 11..0、セグメント ID の索引順は 0,1,10,11,2,..
        // . なので、通し番号で整列したページ取得だけが 0..11 を返す。
        segments.plan(tenant, channel, "d1",
                java.util.stream.IntStream.range(0, 12)
                        .mapToObj(i -> new SegmentLedger("d1:" + (11 - i),
                                11 - i, (11 - i) == 0 ? "m0" : null))
                        .toList());
        segments.plan(tenant, channel, "d3",
                List.of(new SegmentLedger("d3:0", 0, null)));
        var byDelivery = segments.listByDelivery(tenant, channel,
                List.of("d1", "d2", "d3"));
        assertThat(byDelivery.keySet()).containsExactly("d1", "d2", "d3");
        assertThat(byDelivery.get("d1"))
                .extracting(SegmentLedger::ordinal)
                .containsExactly(0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11);
        assertThat(byDelivery.get("d1").get(0).providerReceipt()).isEqualTo("m0");
        // A delivery with no segments keeps an empty entry, not a missing key.
        // セグメントのない配送でもキーごと省略せず、空のエントリを残す。
        assertThat(byDelivery.get("d2")).isEmpty();
        assertThat(byDelivery.get("d3"))
                .extracting(SegmentLedger::segmentId)
                .containsExactly("d3:0");
        assertThat(segments.listByDelivery(tenant, channel, List.of())).isEmpty();
    }

    @Test
    void refusesInvalidArguments() {
        assertThatThrownBy(() -> segments.plan(tenant, channel, "d1",
                List.of(new SegmentLedger("d1:0", -1, null))))
                .isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(() -> segments.plan(tenant, channel, "d1",
                List.of(new SegmentLedger(" ", 0, null))))
                .isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(() -> segments.receipt(tenant, channel, "d1", 0, " "))
                .isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(() -> segments.receipt(tenant, channel, "d1", -1, "m"))
                .isInstanceOf(IllegalArgumentException.class);
    }

    private int count() {
        Integer total = jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_channel_segment WHERE tenant_id = ?",
                Integer.class, tenant);
        return total == null ? 0 : total;
    }
}
