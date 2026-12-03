package com.alibaba.qwen.code.managedagent.persistence;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;

import javax.sql.DataSource;

import java.time.Duration;
import java.util.Objects;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.awaitility.Awaitility.await;

// 【補足】このファイルの役割: WakeRecoveryStoreTest（ウェイク復旧＝writer を失ったセッションの未処理入力を
// 拾い直す仕組みのストア JdbcWakeRecoveryStore のテスト）の全ケースを実 MySQL 上で再実行する結合テスト（*IT）。
// さらに、H2 では再現できない「行ロック（SELECT ... FOR UPDATE）の取得順序」を検証するテストを 1 件追加している。
// maven-failsafe-plugin の mysql-integration プロファイル（verification/pom.xml）で実行される。
class WakeRecoveryMySqlIT extends WakeRecoveryStoreTest {
    private IsolatedManagedSchemaMySqlTestDatabase database;

    // 【補足】親クラスの dataSource() を上書きし、H2 ではなくテスト専用に作った MySQL データベースを使う。
    // ここで作ったデータベースは下の removeDatabase()（@AfterEach）で DROP される。
    @Override
    protected DataSource dataSource() {
        database = new IsolatedManagedSchemaMySqlTestDatabase();
        return database.source();
    }

    // 【補足】claim()（候補の処理権取得）が「先に ma_session 行をロックし、その後で ma_session_head 行をロックする」
    // 順序を守っていることを検証する。順序が逆だと、セッション行→ヘッド行の順でロックする他の処理と
    // デッドロック（互いに相手のロック解放を待つ状態）になる。
    // 手順:
    //   1. 別接続 owner でトランザクションを開始し、ma_session 行を SELECT ... FOR UPDATE で排他ロックする。
    //   2. ワーカースレッドで store.claim() を実行する。claim はセッション行のロック待ちでブロックするはず。
    //   3. MySQL の PROCESSLIST を Awaitility で最大 10 秒ポーリングし、claim の
    //      「SELECT session_id FROM ma_session ...」が 1 秒以上待機中であることを確認する。
    //   4. owner がヘッド行を UPDATE できる（5 秒でタイムアウトしない）ことを確認する。
    //      もし claim がセッション行より先にヘッド行をロックしていたら、ここで待たされて失敗する。
    //   5. owner をコミットするとセッション行のロックが外れ、claim が成功（true）することを確認する。
    @Test
    void recoveryWaitsForTheSessionBeforeItLocksTheHead() throws Exception {
        var candidate = store.findPending("workspace", 8).getFirst();
        var worker = Executors.newSingleThreadExecutor();
        try (var owner = Objects.requireNonNull(jdbc.getDataSource()).getConnection()) {
            owner.setAutoCommit(false);
            try {
                try (var lock = owner.prepareStatement("SELECT session_id FROM ma_session"
                        + " WHERE tenant_id = 'tenant' AND session_id = 'session' FOR UPDATE")) {
                    try (var row = lock.executeQuery()) {
                        assertThat(row.next()).isTrue();
                    }
                }
                var claim = worker.submit(() -> store.claim(candidate));
                await().atMost(Duration.ofSeconds(10)).until(() -> jdbc.queryForObject(
                        "SELECT COUNT(*) FROM information_schema.PROCESSLIST WHERE DB = DATABASE()"
                                + " AND COMMAND = 'Query' AND TIME >= 1"
                                + " AND INFO LIKE 'SELECT session_id FROM ma_session%'",
                        Long.class) > 0);
                try (var head = owner.prepareStatement("UPDATE ma_session_head SET gmt_modified = 2")) {
                    head.setQueryTimeout(5);
                    assertThat(head.executeUpdate()).isEqualTo(1);
                }
                owner.commit();
                assertThat(claim.get(10, TimeUnit.SECONDS)).isTrue();
                // 【補足】途中で assert が失敗してもロックを残さないよう、finally で必ずロールバックする
                // （コミット済みなら何も起きない）。
            } finally {
                owner.rollback();
            }
        } finally {
            worker.shutdownNow();
        }
    }

    // 【補足】各テストの後に、テスト専用の MySQL データベースを DROP する。
    @AfterEach
    void removeDatabase() {
        if (database != null) {
            database.close();
        }
    }
}
