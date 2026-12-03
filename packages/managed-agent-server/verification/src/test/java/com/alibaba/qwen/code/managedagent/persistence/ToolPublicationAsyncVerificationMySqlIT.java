package com.alibaba.qwen.code.managedagent.persistence;

import org.junit.jupiter.api.AfterEach;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DriverManagerDataSource;

import javax.sql.DataSource;

import java.util.ArrayList;
import java.util.List;
import java.util.UUID;

// 【補足】このファイルの役割: ToolPublicationAsyncVerificationTest（ツール実行結果の公開＝publication を
// 非同期に検証する仕組みのテスト）の全ケースを、H2 ではなく実 MySQL 上で再実行する結合テスト（*IT）。
// - テスト本体は親クラスにあり、ここでは DataSource の作り方と後片付けだけを差し替える（Template Method パターン）。
// - IsolatedManagedSchemaMySqlTestDatabase を使わず自前でスキーマを作るのは【推測】このテストが古くからあり、
//   1 テスト中に dataSource() が複数回呼ばれても全スキーマを片付けられるよう List で管理しているため。
// - maven-failsafe-plugin の mysql-integration プロファイル（verification/pom.xml）で実行される。
class ToolPublicationAsyncVerificationMySqlIT extends ToolPublicationAsyncVerificationTest {
    // 【補足】admin はスキーマの作成・削除用接続。schemas はこのテストで作ったスキーマ名の一覧（後片付け用）。
    private JdbcTemplate admin;
    private final List<String> schemas = new ArrayList<>();

    // 【補足】親クラスの抽象メソッドを上書きし、テスト用 DataSource を実 MySQL 上の新しいスキーマに向ける。
    // 手順:
    //   1. システムプロパティ mysql.url（例: jdbc:mysql://localhost:3306/test?useSSL=false）を検証する。
    //   2. 元の URL に管理者（admin）接続して、UUID 入りのランダム名データベースを CREATE する。
    //   3. URL のデータベース名部分だけを正規表現で新スキーマ名に置き換えた DataSource を返す
    //      （?以降の接続オプションはそのまま残る）。
    // こうしてテストごとに空のデータベースを用意し、他のテストや既存データと干渉しないようにしている。
    @Override
    protected DataSource dataSource() {
        String url = System.getProperty("mysql.url");
        if (url == null || !url.matches("jdbc:mysql://[^/]+/[^?]+(?:\\?.*)?")) {
            throw new IllegalArgumentException("A MySQL test database URL is required");
        }
        String user = System.getProperty("mysql.user");
        String password = System.getProperty("mysql.password", "");
        admin = new JdbcTemplate(new DriverManagerDataSource(url, user, password));
        String schema = "publication_async_" + UUID.randomUUID().toString().replace("-", "");
        admin.execute("CREATE DATABASE " + schema);
        schemas.add(schema);
        return new DriverManagerDataSource(url.replaceFirst("/[^/?]+(?=\\?|$)", "/" + schema), user, password);
    }

    // 【補足】各テストの後（@AfterEach）に、作成したスキーマをすべて DROP して MySQL を元の状態に戻す。
    @AfterEach
    void removeSchema() {
        if (admin != null) {
            for (String schema : schemas) {
                admin.execute("DROP DATABASE IF EXISTS " + schema);
            }
        }
    }
}
