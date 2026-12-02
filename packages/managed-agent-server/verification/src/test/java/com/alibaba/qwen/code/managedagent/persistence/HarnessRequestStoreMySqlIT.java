package com.alibaba.qwen.code.managedagent.persistence;

import org.junit.jupiter.api.AfterEach;

import javax.sql.DataSource;

/** Runs the holder request cases against the real canonical MySQL schema.
 * 保持者への要求の各ケースを、実際の正規の MySQL スキーマに対して実行する。
 */
public class HarnessRequestStoreMySqlIT extends HarnessRequestStoreTest {
    private IsolatedManagedSchemaMySqlTestDatabase database;

    @Override
    protected DataSource source() {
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
