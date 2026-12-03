package com.alibaba.qwen.code.managedagent.persistence;

import org.junit.jupiter.api.AfterEach;

import javax.sql.DataSource;

// 【補足】このファイルの役割: ManagedMessagePagingTest（H2 版）を継承し、dataSource() を実 MySQL の専用 DB に差し替えて、
// メッセージ一覧のページング検証を実 MySQL でも実行する IT。テストごとに作った DB は @AfterEach で破棄する。
class ManagedMessagePagingMySqlIT extends ManagedMessagePagingTest {
    private IsolatedManagedSchemaMySqlTestDatabase database;

    @Override
    protected DataSource dataSource() {
        database = new IsolatedManagedSchemaMySqlTestDatabase();
        return database.source();
    }

    @AfterEach
    void cleanup() {
        if (database != null) {
            database.close();
        }
    }
}
