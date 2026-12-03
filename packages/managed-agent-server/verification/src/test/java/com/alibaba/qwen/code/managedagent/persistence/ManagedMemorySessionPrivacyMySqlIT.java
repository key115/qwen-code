package com.alibaba.qwen.code.managedagent.persistence;

import org.junit.jupiter.api.AfterEach;

import javax.sql.DataSource;

// 【補足】このファイルの役割: ManagedMemorySessionPrivacyTest（H2 版）を継承し、dataSource() を実 MySQL の専用 DB に
// 差し替えて、個人メモリ付きセッションのプライバシー検証を実 MySQL でも実行する IT。
// 特に一覧取得のページングで「非公開セッションを SQL の中で除外する」クエリが MySQL でも正しく動くことを確認する。
class ManagedMemorySessionPrivacyMySqlIT extends ManagedMemorySessionPrivacyTest {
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
