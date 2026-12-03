package com.alibaba.qwen.code.runtimebroker.persistence;

import com.alibaba.qwen.code.runtimebroker.DriverManagerDataSource;
import org.junit.jupiter.api.Test;

import javax.sql.DataSource;

import java.util.UUID;

// 【補足】このファイルの役割: 実際の MySQL サーバーに対して実行する結合テスト（IT = Integration Test）。
// H2（MySQL 互換モード）で動く単体テスト JdbcRuntimeRetentionTest / JdbcPlacementGuardTest の
// verifyOnDatabase(DataSource) をそのまま本物の MySQL 上で再実行し、H2 では再現しない
// ロック・トランザクション分離・並行実行の挙動差がないことを確認する。
// 接続先はシステムプロパティ mysql.url / mysql.user / mysql.password で渡す（Maven の IT プロファイルから設定される【推測】）。
// テストごとに使い捨てのデータベースを作成し、終了時に必ず DROP するので、共有 MySQL を汚さない。
class JdbcRuntimeRetentionMySqlIT {
    // 【補足】保持期間（retention）切れデータの掃除処理: 進捗記録・ロールバック・複数掃除役（sweeper）の同時実行を MySQL で検証。
    @Test
    void retentionProgressRollbackAndConcurrentSweepersOnMySql() throws Exception {
        withFreshDatabase(JdbcRuntimeRetentionTest::verifyOnDatabase);
    }

    // 【補足】配置ガード（placement guard）が過去の行を復号せずに識別情報を厳密に保つことを MySQL で検証。
    @Test
    void placementKeepsExactIdentitiesWithoutDecryptingHistoricalRowsOnMySql() throws Exception {
        withFreshDatabase(JdbcPlacementGuardTest::verifyOnDatabase);
    }

    // 【補足】使い捨て DB でチェックを実行する共通処理:
    //   1. ランダムな名前（broker_retention_<UUID>）のデータベースを管理者接続で CREATE する
    //   2. JDBC URL のデータベース名部分を正規表現で差し替え、そのデータベースに接続する DataSource を作る
    //   3. check.verify() を実行する（スキーマ作成は各 verifyOnDatabase 側が行う）
    //   4. 成否に関わらず finally で DROP DATABASE して後片付けする
    private static void withFreshDatabase(DatabaseCheck check) throws Exception {
        String schema = "broker_retention_" + UUID.randomUUID().toString().replace("-", "");
        String url = required("mysql.url");
        String user = required("mysql.user");
        String password = System.getProperty("mysql.password", "");
        DataSource admin = new DriverManagerDataSource(url, user, password);
        try (var connection = admin.getConnection(); var statement = connection.createStatement()) {
            statement.execute("CREATE DATABASE " + schema + " CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci");
        }
        try {
            DataSource source = new DriverManagerDataSource(url.replaceFirst("/[^/?]+(?=\\?|$)", "/" + schema),
                    user, password);
            check.verify(source);
        } finally {
            try (var connection = admin.getConnection(); var statement = connection.createStatement()) {
                statement.execute("DROP DATABASE IF EXISTS " + schema);
            }
        }
    }

    private static String required(String name) {
        String value = System.getProperty(name);
        if (value == null || value.isBlank()) {
            throw new IllegalStateException(name + " is required");
        }
        return value;
    }

    // 【補足】DataSource を受け取って検証する処理の関数型インターフェース。
    // java.util.function.Consumer はチェック例外を投げられないため、throws Exception 付きで独自に定義している。
    @FunctionalInterface
    private interface DatabaseCheck {
        void verify(DataSource source) throws Exception;
    }
}
