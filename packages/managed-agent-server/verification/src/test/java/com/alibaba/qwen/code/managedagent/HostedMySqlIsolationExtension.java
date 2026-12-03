package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import org.junit.jupiter.api.extension.BeforeAllCallback;
import org.junit.jupiter.api.extension.ExtensionContext;

import java.sql.DriverManager;
import java.util.ArrayList;

// 【補足】このファイルの役割: hosted-harness-mysql プロファイル（verification/pom.xml）で Hosted*IT を
// 1 つの共有 MySQL に対して順番に実行するとき、各トップレベルのテストクラスの開始前に
// アプリのテーブル（ma_ で始まるもの）を TRUNCATE して空にする JUnit 5 拡張。
// 前のクラスが残したセッション・ターン・オペレーション行を、次のクラスで起動したサーバーの
// 復旧処理（recovery）が拾ってしまうと、テスト結果がクラスの実行順に依存してしまう。それを防ぐ。
// 登録は META-INF/services/org.junit.jupiter.api.extension.Extension による自動検出で、
// 有効化の検証は HostedMySqlIsolationActivationTest / HostedMySqlIsolationExtensionTest /
// HostedMySqlIsolationIT が担う。flyway_schema_history（マイグレーション履歴）は ma_ で始まらないので残る。
public final class HostedMySqlIsolationExtension implements BeforeAllCallback {
    // 【補足】JUnit の設定パラメーター名。pom.xml の configurationParameters で true にしたときだけ動く。
    // 自動検出は他のプロファイルでも効きうるため、このスイッチで誤って開発用 DB を消さないようにしている。
    static final String ENABLED = "qwen.hosted.mysql.isolation";

    @Override
    public void beforeAll(ExtensionContext context) throws Exception {
        if (!context.getConfigurationParameter(ENABLED).map(Boolean::parseBoolean).orElse(false)) {
            return;
        }
        // 【補足】@Nested クラスでは親コンテキストにもテストクラスがある。入れ子ごとに消すと、外側クラスで
        // 作ったデータが途中で消えてしまうため、トップレベルのクラス開始時だけ実行する。
        if (context.getParent().flatMap(ExtensionContext::getTestClass).isPresent()) {
            return;
        }
        // 【補足】TRUNCATE は取り消せない破壊的操作なので、明示的な JDBC MySQL URL とユーザーが
        // 渡されていない限り何もせず例外で止める（使い捨ての DB を前提にしている）。
        String url = System.getProperty("mysql.url");
        String user = System.getProperty("mysql.user");
        if (url == null || user == null || !url.startsWith("jdbc:mysql://")) {
            throw new IllegalArgumentException(
                    "Hosted isolation requires a disposable mysql.url and mysql.user");
        }
        try (var connection = DriverManager.getConnection(url,
                user, System.getProperty("mysql.password", ""))) {
            // 【補足】接続先がアプリ用のカタログ（スキーマ）であることを確認してから消す安全策。
            ManagedSchema.requireApplicationCatalog(connection);
            // 【補足】現在のデータベースの実テーブル（ビューを除く）のうち ma_ で始まるものを列挙する。
            var tables = new ArrayList<String>();
            try (var statement = connection.createStatement();
                    var rows = statement.executeQuery("SELECT TABLE_NAME FROM information_schema.TABLES"
                            + " WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE'")) {
                while (rows.next()) {
                    String table = rows.getString(1);
                    if (table.startsWith("ma_")) {
                        tables.add(table);
                    }
                }
            }
            // Foreign-key checks are connection-scoped; the toggle and every
            // truncate must use this same connection, before any context boots.
            // 外部キー検査の設定は接続単位なので、その切り替えとすべての TRUNCATE に同じ接続を使い、
            // コンテキストの起動前に実行する。
            try (var statement = connection.createStatement()) {
                statement.execute("SET FOREIGN_KEY_CHECKS = 0");
                // Restore failures must not replace the original truncate failure.
                // 設定の復元が失敗しても、元の TRUNCATE の失敗を置き換えてはいけない。
                // 【補足】ラムダを AutoCloseable として try-with-resources に渡すことで、ループ後（例外時も）に
                // FOREIGN_KEY_CHECKS=1 へ戻す。close() 中の例外は元の例外の suppressed に付くだけになる。
                // テーブル名はバッククォートで囲み、中のバッククォートを二重化してエスケープしている。
                try (AutoCloseable restoreForeignKeyChecks =
                        () -> statement.execute("SET FOREIGN_KEY_CHECKS = 1")) {
                    for (String table : tables) {
                        statement.execute("TRUNCATE TABLE `" + table.replace("`", "``") + "`");
                    }
                }
            }
        }
    }
}
