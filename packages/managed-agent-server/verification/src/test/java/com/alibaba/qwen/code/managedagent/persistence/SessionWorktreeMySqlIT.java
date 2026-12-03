package com.alibaba.qwen.code.managedagent.persistence;

import org.junit.jupiter.api.AfterEach;

import javax.sql.DataSource;

// 【補足】このファイルの役割: SessionWorktreeStoreTest のテストケースを、H2 ではなく本物の MySQL 上で
// そのまま再実行する結合テスト（IT = Integration Test。Maven Failsafe で *IT クラスとして実行される【推測】）。
// 親クラスの source() をオーバーライドし、テストごとに IsolatedManagedSchemaMySqlTestDatabase で
// 専用 DB を作成、@AfterEach で DROP する。H2 と MySQL の SQL 方言やロック挙動の差を検出するのが目的。
class SessionWorktreeMySqlIT extends SessionWorktreeStoreTest {
    private IsolatedManagedSchemaMySqlTestDatabase database;

    @Override
    protected DataSource source() {
        database = new IsolatedManagedSchemaMySqlTestDatabase();
        return database.source();
    }

    @AfterEach
    void closeDatabase() {
        if (database != null) {
            database.close();
        }
    }
}
