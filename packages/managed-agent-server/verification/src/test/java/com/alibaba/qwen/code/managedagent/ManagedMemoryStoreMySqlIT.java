package com.alibaba.qwen.code.managedagent;
// 【補足】このファイルの役割: 親クラス ManagedMemoryStoreTest の全テストを、H2 ではなく本物の MySQL 上で
// 再実行する結合テスト（IT = Integration Test）。テストメソッドはすべて親クラスから継承する。
// 1. 親クラスが DataSource を取得するフックメソッド datasource() をオーバーライドし、
//    IsolatedManagedSchemaMySqlTestDatabase で「テストごとに新規作成した使い捨て MySQL データベース」を返す。
// 2. @AfterEach の cleanup() でそのデータベースを DROP し、テスト間でデータが混ざらないようにする。
// 実行には -Dmysql.url / -Dmysql.user（必要なら -Dmysql.password）の指定が必要。
// 目的: H2 の MySQL 互換モードでは再現しない本番 DB 固有の挙動（ロック・制約・型）を確認すること。

import com.alibaba.qwen.code.managedagent.persistence.IsolatedManagedSchemaMySqlTestDatabase;
import org.junit.jupiter.api.AfterEach;

import javax.sql.DataSource;

class ManagedMemoryStoreMySqlIT extends ManagedMemoryStoreTest {
    private IsolatedManagedSchemaMySqlTestDatabase database;

    @Override
    protected DataSource datasource() {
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
