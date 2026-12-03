package com.alibaba.qwen.code.runtimebroker.provisioning.local;

import com.alibaba.qwen.code.runtimebroker.DriverManagerDataSource;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import org.junit.jupiter.api.AfterEach;

import java.sql.DriverManager;
import java.util.UUID;

// 【補足】このファイルの役割: RuntimeHarnessDrainTest のテストをすべて、H2 ではなく本物の MySQL 上で実行する
// 結合テスト（名前の末尾 IT = Integration Test。Maven Failsafe などで通常の単体テストとは別に実行される）。
// 親クラスの createSource() を上書きして DataSource だけを差し替える（テンプレートメソッドパターン）。
// 接続先はシステムプロパティ mysql.url / mysql.user / mysql.password で指定する。
// テストごとにランダムな名前のデータベース（drain_<UUID>）を作ってスキーマを初期化し、@AfterEach で DROP する。
// 実 DB でしか出ない差（トランザクション分離レベル、ロック、型の扱いなど）を検出するのが目的。
class RuntimeHarnessDrainMySqlIT extends RuntimeHarnessDrainTest {
    private Database database;

    @Override
    javax.sql.DataSource createSource() {
        try {
            database = createDatabase();
            return database.source();
        } catch (Exception failure) {
            throw new IllegalStateException("Cannot create the MySQL drain fixture", failure);
        }
    }

    @AfterEach
    void dropDatabase() throws Exception {
        try (var connection = DriverManager.getConnection(database.adminUrl(), database.user(), database.password());
                var statement = connection.createStatement()) {
            statement.execute("DROP DATABASE IF EXISTS " + database.schema());
        }
    }

    private static Database createDatabase() throws Exception {
        String url = System.getProperty("mysql.url");
        if (url == null || !url.matches("jdbc:mysql://[^/]+/[^?]+(?:\\?.*)?")) {
            // 【補足】URL は jdbc:mysql://ホスト/DB名[?パラメータ] の形が必須（DB 名部分を差し替えるため）。
            throw new IllegalArgumentException("A MySQL test database URL is required");
        }
        String user = System.getProperty("mysql.user", "root");
        String password = System.getProperty("mysql.password", "");
        String schema = "drain_" + UUID.randomUUID().toString().replace("-", "");
        try (var connection = DriverManager.getConnection(url, user, password); var statement = connection.createStatement()) {
            statement.execute("CREATE DATABASE " + schema);
        }
        // 【補足】元の URL の DB 名部分を、作成したテスト用データベース名に置き換えて接続する。
        var source = new DriverManagerDataSource(url.replaceFirst("/[^/?]+(?=\\?|$)", "/" + schema), user, password);
        ManagedSchema.initialize(source);
        return new Database(source, url, schema, user, password);
    }

    // 【補足】作成したテスト用 DB の接続情報。adminUrl は DROP 用に元の URL（管理用の接続先）を保持する。
    private record Database(javax.sql.DataSource source, String adminUrl, String schema, String user, String password) { }
}
