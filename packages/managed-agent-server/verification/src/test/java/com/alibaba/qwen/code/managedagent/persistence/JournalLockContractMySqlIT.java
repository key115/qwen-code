package com.alibaba.qwen.code.managedagent.persistence;

import org.junit.jupiter.api.AfterEach;

import javax.sql.DataSource;

// 【補足】このファイルの役割: JournalLockContractTest（H2 版）を継承し、dataSource() を実 MySQL の専用データベース
// （IsolatedManagedSchemaMySqlTestDatabase）に差し替えて、ロック取得順序の契約を実 MySQL でも検証する IT。
// 行ロック（SELECT ... FOR UPDATE）の挙動は DB ごとに違うので、本番と同じ MySQL での確認が必要。
class JournalLockContractMySqlIT extends JournalLockContractTest {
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
