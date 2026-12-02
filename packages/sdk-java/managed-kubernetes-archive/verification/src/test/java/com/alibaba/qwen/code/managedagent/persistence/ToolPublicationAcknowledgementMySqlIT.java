package com.alibaba.qwen.code.managedagent.persistence;

import org.junit.jupiter.api.AfterEach;

import javax.sql.DataSource;

/** Runs the complete acknowledgement fault contract on one fresh MySQL database per case. （ケースごとに新しい MySQL データベースを 1 個用意し、確認応答が障害時の取り決めをすべて満たすかを検証する。） */
class ToolPublicationAcknowledgementMySqlIT extends ToolPublicationAcknowledgementTest {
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
