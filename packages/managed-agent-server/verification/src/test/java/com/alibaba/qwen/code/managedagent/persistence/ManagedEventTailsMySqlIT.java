package com.alibaba.qwen.code.managedagent.persistence;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

/**
 * The batched event tail read under real MySQL, whose row-constructor
 * {@code IN} and binary collation H2 only approximates.
 *
 * 実際の MySQL でイベントの末尾の一括取得を検証する。行コンストラクターを使う IN とバイナリ照合
 * 順序は H2 では近似にとどまる。
 */
class ManagedEventTailsMySqlIT {
    private IsolatedManagedSchemaMySqlTestDatabase database;
    private ManagedEventTailsFixture fixture;

    @BeforeEach
    void setUp() {
        database = new IsolatedManagedSchemaMySqlTestDatabase();
        fixture = new ManagedEventTailsFixture(database.source());
    }

    @AfterEach
    void cleanUp() {
        if (database != null) {
            database.close();
        }
    }

    @Test
    void readsEachRequestedTailAcrossTenantsOnly() {
        fixture.readsEachRequestedTailAcrossTenantsOnly();
    }

    @Test
    void splitsALargeRequestIntoBatches() {
        fixture.splitsALargeRequestIntoBatches();
    }
}
