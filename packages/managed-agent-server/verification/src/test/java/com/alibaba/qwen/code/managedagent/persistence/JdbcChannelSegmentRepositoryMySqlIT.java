package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ChannelSegmentRepository.SegmentLedger;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;

import javax.sql.DataSource;

import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;

// 【補足】このファイルの役割: JdbcChannelSegmentRepositoryTest（H2 版の単体テスト）を継承し、dataSource() を
// 実 MySQL の専用データベース（IsolatedManagedSchemaMySqlTestDatabase）に差し替えて同じテストを MySQL でも流す IT。
// 加えて、MySQL の実際のロック挙動でしか意味のない「同じセグメントへの受領記録（receipt）の同時書き込み」を検証する。
// セグメントはチャネル（外部メッセージ送信先）へ分割送信する単位で、receipt はプロバイダーが返した送信済みの証跡【推測】。
class JdbcChannelSegmentRepositoryMySqlIT extends JdbcChannelSegmentRepositoryTest {
    private IsolatedManagedSchemaMySqlTestDatabase database;

    @Override
    protected DataSource dataSource() {
        database = new IsolatedManagedSchemaMySqlTestDatabase();
        return database.source();
    }

    @AfterEach
    void closeDatabase() {
        if (database != null) {
            database.close();
        }
    }

    // 【補足】2 スレッドを CountDownLatch で同時に走らせ、同じセグメント d1:0 に別々の receipt を書かせる。
    // 成功するのはちょうど片方（XOR）で、DB に残る receipt も勝者のものだけであることを確認する。
    // 二重送信の記録が残ると、どちらのメッセージが実際に届いたか分からなくなるため。
    @Test
    @Timeout(30)
    void concurrentReceiptsForOneSegmentLeaveExactlyOneDurableReceipt() throws Exception {
        segments.plan(tenant, channel, "d1", List.of(new SegmentLedger("d1:0", 0, null)));
        var start = new CountDownLatch(1);
        try (var pool = Executors.newFixedThreadPool(2)) {
            var first = pool.submit(() -> receiptAfter(start, "m-first"));
            var second = pool.submit(() -> receiptAfter(start, "m-second"));
            start.countDown();
            String a = first.get(10, TimeUnit.SECONDS);
            String b = second.get(10, TimeUnit.SECONDS);
            // The write-once update admits exactly one of the two receipts.
            // 一度だけ書ける更新は2つの受領記録のうち、ちょうど1つを受け付ける。
            assertThat((a == null) ^ (b == null)).isTrue();
            String winner = a != null ? a : b;
            assertThat(segments.list(tenant, channel, "d1"))
                    .extracting(SegmentLedger::providerReceipt)
                    .containsExactly(winner);
        }
    }

    private String receiptAfter(CountDownLatch start, String receipt) throws InterruptedException {
        assertThat(start.await(5, TimeUnit.SECONDS)).isTrue();
        return segments.receipt(tenant, channel, "d1", 0, receipt) ? receipt : null;
    }
}
