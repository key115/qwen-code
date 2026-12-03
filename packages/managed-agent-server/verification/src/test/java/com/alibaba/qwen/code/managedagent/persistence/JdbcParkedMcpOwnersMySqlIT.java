package com.alibaba.qwen.code.managedagent.persistence;

import org.junit.jupiter.api.AfterEach;

import javax.sql.DataSource;

// 【補足】このファイルの役割: JdbcParkedMcpOwnersTest（H2 版）を継承し、dataSource() を実 MySQL の専用データベースに
// 差し替えて、同じテスト群を MySQL でも実行する IT。テストごとに作った DB は @AfterEach で破棄する。
// H2 の MySQL 互換モードと実 MySQL で SQL の挙動が食い違わないことを確かめるのが目的。
class JdbcParkedMcpOwnersMySqlIT extends JdbcParkedMcpOwnersTest {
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
}
