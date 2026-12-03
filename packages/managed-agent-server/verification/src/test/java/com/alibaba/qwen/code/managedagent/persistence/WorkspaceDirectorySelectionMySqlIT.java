package com.alibaba.qwen.code.managedagent.persistence;

import org.junit.jupiter.api.AfterEach;

import javax.sql.DataSource;

// 【補足】このファイルの役割: WorkspaceCreationStoreTest の全テストケースを、H2（インメモリ DB）ではなく実際の MySQL 上で
// もう一度実行する結合テスト（Integration Test）。
// - クラス名が *IT で終わるため、通常の単体テスト（surefire）ではなく maven-failsafe-plugin の
//   mysql-integration プロファイル（verification/pom.xml）で実行される。
// - テスト本体は親クラスにあり、ここでは DataSource の作り方と後片付けだけを差し替えている
//   （Template Method パターン）。
//   クラス名は「ワークスペースのディレクトリ選択」だが、継承元は WorkspaceCreationStoreTest である。
// - H2 と MySQL ではロック、照合順序（collation）、バイナリ比較などの挙動が異なるため、
//   本番と同じ MySQL で同じ検証が通ることを確認する目的がある。
class WorkspaceDirectorySelectionMySqlIT extends WorkspaceCreationStoreTest {
    private IsolatedManagedSchemaMySqlTestDatabase database;

    // 【補足】親クラスの抽象メソッドを上書きし、テスト用の DataSource を H2 から実 MySQL に差し替える。
    // IsolatedManagedSchemaMySqlTestDatabase はシステムプロパティ mysql.url / mysql.user から接続先を読み、
    // ランダム名の専用データベースを CREATE する。テストごとに新しい DB を作るので他テストとデータが混ざらない。
    @Override
    protected DataSource dataSource() {
        database = new IsolatedManagedSchemaMySqlTestDatabase();
        return database.source();
    }

    // 【補足】JUnit 5 の @AfterEach は各テストメソッドの後に実行される（JUnit 4 の @After に相当）。
    // テストごとに作った専用データベースを DROP して、MySQL サーバーにゴミのスキーマを残さない。
    @AfterEach
    void closeDatabase() {
        if (database != null) {
            database.close();
        }
    }
}
