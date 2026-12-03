package com.alibaba.qwen.code.managedagent.persistence;

import org.junit.jupiter.api.AfterEach;

import javax.sql.DataSource;

// 【補足】このファイルの役割: ManagedSchemaPublicationStoreTest（H2 版の公開ストアのテスト）を継承し、dataSource() を
// 実 MySQL の専用 DB（IsolatedManagedSchemaMySqlTestDatabase）に差し替えて同じテストを実 MySQL で実行する IT。
// テストごとに作った DB は @AfterEach で破棄する。
public class ManagedSchemaPublicationMySqlIT extends ManagedSchemaPublicationStoreTest {
    private IsolatedManagedSchemaMySqlTestDatabase database;

    @Override
    protected DataSource dataSource() {
        database = new IsolatedManagedSchemaMySqlTestDatabase();
        return database.source();
    }

    @AfterEach
    void removeOwnedDatabase() {
        if (database != null) {
            database.close();
        }
    }
}
