package com.alibaba.qwen.code.managedagent.persistence;

import org.junit.jupiter.api.AfterEach;

import javax.sql.DataSource;

import java.util.ArrayList;
import java.util.List;

// 【補足】このファイルの役割: SharedLocalProjectsTest のテストを本物の MySQL 上で再実行する結合テスト。
// 親テストは dataSource() を 1 テスト内で複数回呼ぶことがある（複数ノード／複数 DB を模擬する）ため、
// 作った DB をリストに溜めておき、@AfterEach ですべて close（= DROP DATABASE）する。
class SharedLocalProjectsMySqlIT extends SharedLocalProjectsTest {
    private final List<IsolatedManagedSchemaMySqlTestDatabase> databases = new ArrayList<>();

    @Override
    protected DataSource dataSource() {
        var database = new IsolatedManagedSchemaMySqlTestDatabase();
        databases.add(database);
        return database.source();
    }

    @AfterEach
    void closeDatabases() {
        databases.forEach(IsolatedManagedSchemaMySqlTestDatabase::close);
    }
}
