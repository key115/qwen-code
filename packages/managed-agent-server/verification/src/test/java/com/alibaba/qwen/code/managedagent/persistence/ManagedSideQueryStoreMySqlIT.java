package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.sidequery.ManagedSideQueryModels.Create;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;

import javax.sql.DataSource;

import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;

// 【補足】このファイルの役割: ManagedSideQueryStoreTest（サイドクエリ = 本筋の会話とは別に投げる
// 「ついでの質問」(btw) の保存領域）のテストを MySQL 上で再実行し、さらに本物の並行実行でしか
// 確認できない「同時に 2 件 admit しても有効スロットは 1 つだけ」という制約を検証する。
class ManagedSideQueryStoreMySqlIT extends ManagedSideQueryStoreTest {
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

    // 【補足】2 スレッドを CountDownLatch で同時にスタートさせ、同じ actor/session に対して admit() を競合させる。
    // 期待値: 片方だけ成功し、もう片方は side_query_active エラー。DB 上も active_slot が非 NULL の行は
    // ちょうど 1 件。ユニーク制約などで「アクティブなサイドクエリは 1 件まで」が DB レベルで守られていることの確認。
    // try (var pool = ...) は Java 21 で ExecutorService が AutoCloseable になったことを利用した書き方。
    @Test
    @Timeout(30)
    void concurrentActorKindAdmissionsHaveExactlyOneDurableActiveSlot() throws Exception {
        var start = new CountDownLatch(1);
        try (var pool = Executors.newFixedThreadPool(2)) {
            var first = pool.submit(() -> admitAfter(start, "first"));
            var second = pool.submit(() -> admitAfter(start, "second"));
            start.countDown();
            int admitted = (first.get(10, TimeUnit.SECONDS) ? 1 : 0) + (second.get(10, TimeUnit.SECONDS) ? 1 : 0);
            assertThat(admitted).isEqualTo(1);
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_side_query WHERE active_slot IS NOT NULL", Integer.class)).isEqualTo(1);
        }
    }

    // 【補足】スタート合図を待ってから admit をトランザクション内で実行し、成功なら true、
    // 期待どおりの競合エラーなら false を返すヘルパー。
    private boolean admitAfter(CountDownLatch start, String key) throws InterruptedException {
        assertThat(start.await(5, TimeUnit.SECONDS)).isTrue();
        try {
            tx(() -> queries.admit(tenant, actor, session, new Create("btw", "manual", "question", key, null, null), true));
            return true;
        } catch (ManagedAgentException failure) {
            assertThat(failure.getCode()).isEqualTo("side_query_active");
            return false;
        }
    }
}
