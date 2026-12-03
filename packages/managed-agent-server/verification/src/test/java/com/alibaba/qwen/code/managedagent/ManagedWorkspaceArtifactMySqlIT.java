package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.persistence.IsolatedManagedSchemaMySqlTestDatabase;
import org.junit.jupiter.api.AfterEach;

import javax.sql.DataSource;

// 【補足】このファイルの役割: ManagedWorkspaceArtifactApiIntegrationTest（ワークスペース成果物ページ API の
// 結合テスト）を、H2 インメモリ DB ではなく本物の MySQL 上でもう一度実行するためのサブクラス。
// - テスト本体は親クラスにあり、ここでは dataSource() を上書きして DB の差し替えだけを行う
//   （JUnit 5 は親クラスの @Test メソッドもサブクラスのテストとして実行する）。
// - クラス名末尾の "IT" により、Maven の maven-failsafe-plugin（結合テスト用）で実行される。
//   verification/pom.xml の mysql-integration プロファイルで、-Dmysql.url 等を与えて動かす想定。
// - MySQL 固有の挙動（照合順序、CHECK 制約、ロック）で H2 と結果が変わらないことを確かめるのが目的。
class ManagedWorkspaceArtifactMySqlIT extends ManagedWorkspaceArtifactApiIntegrationTest {
    // 【補足】テストごとに作る使い捨て DB。生成時に専用の MySQL データベース（schema32_case_<UUID>）を
    // CREATE し、close() で DROP する。既存テーブルを消さずにテスト同士を隔離するための仕組み。
    private IsolatedManagedSchemaMySqlTestDatabase database;

    // 【補足】親クラスの @BeforeEach setup() から呼ばれる。親の既定実装は null を返し、その場合は
    // H2 のフィクスチャが使われる。ここで MySQL の DataSource を返すと、同じテストが MySQL 上で走る。
    @Override
    protected DataSource dataSource() {
        database = new IsolatedManagedSchemaMySqlTestDatabase();
        return database.source();
    }

    // 【補足】テスト後に専用データベースを DROP する。null チェックは、dataSource() が呼ばれる前に
    // 失敗した場合（setup 前の例外など）に NullPointerException を出さないため。
    @AfterEach
    void cleanup() {
        if (database != null) {
            database.close();
        }
    }
}
