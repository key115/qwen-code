package com.alibaba.qwen.code.managedagent.persistence;

import org.h2.jdbcx.JdbcDataSource;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DriverManagerDataSource;

import javax.sql.DataSource;

import java.util.UUID;

// 【補足】このファイルの役割: 統合（consolidated）スキーマを使うストアのテスト
// （ConsolidatedActionStoreTest / ConsolidatedChannelStoreTest / AutomationCommandTimestampTest など）
// が使う、テスト 1 件ごとの使い捨て DB を用意するフィクスチャ。
// - システムプロパティ managed.schema.mysql.port が無ければ H2 のインメモリ DB（MySQL 互換モード）。
// - あれば 127.0.0.1:<port> の MySQL にランダム名の DB を CREATE し、close() で DROP する。
// AutoCloseable なので try-with-resources（Java の try (var f = ...) 構文）で後片付けが自動化される。

/** The explicit port enables task-local MySQL tests with a new owned database per test.
 * ポートを明示すると、テストごとに新しい専用データベースを作る、作業環境内の MySQL
 * テストを実行できる。
 */
final class ConsolidatedStoreFixture implements AutoCloseable {
    private final DataSource source;
    private final JdbcTemplate administrator;
    private final String database;

    private ConsolidatedStoreFixture(DataSource source, JdbcTemplate administrator, String database) {
        this.source = source;
        this.administrator = administrator;
        this.database = database;
    }

    // 【補足】subsystem はテスト対象の名前（例: "command_time"）。DB 名に含めておくと、MySQL に
    // 残骸が残ったときにどのテストのものか分かる。UUID でテスト間・並列実行間の衝突を防ぐ。
    static ConsolidatedStoreFixture open(String subsystem) {
        String name = "managed_schema_" + subsystem + "_" + UUID.randomUUID().toString().replace("-", "");
        String port = System.getProperty("managed.schema.mysql.port");
        if (port == null) {
            // 【補足】DB_CLOSE_DELAY=-1 は「最後の接続が閉じても DB を消さない」指定。これがないと
            // 接続を返却するたびにインメモリ DB が消え、テストの途中でテーブルが無くなる。
            JdbcDataSource source = new JdbcDataSource();
            source.setURL("jdbc:h2:mem:" + name + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
            return new ConsolidatedStoreFixture(source, null, null);
        }
        int number = Integer.parseInt(port);
        // 【補足】3306（MySQL の既定ポート）を拒否するのは、開発者の普段使いの MySQL に誤って
        // root で DB を作成・削除しないための安全策。隔離されたテスト専用インスタンスのポートを要求する。
        if (number < 1 || number > 65535 || number == 3306) {
            throw new IllegalArgumentException("An explicit isolated MySQL port is required");
        }
        String root = "jdbc:mysql://127.0.0.1:" + number + "/"; // DB 名を含まないサーバーのルート URL
        String options = "?useSSL=false&allowPublicKeyRetrieval=true&serverTimezone=UTC";
        JdbcTemplate administrator = new JdbcTemplate(new DriverManagerDataSource(root + options, "root", ""));
        administrator.execute("CREATE DATABASE " + name);
        DataSource source = new DriverManagerDataSource(root + name + options, "root", "");
        return new ConsolidatedStoreFixture(source, administrator, name);
    }

    DataSource source() {
        return source;
    }

    // 【補足】H2 の場合は administrator が null なので何もしない（インメモリ DB はプロセス終了で消える）。
    @Override
    public void close() {
        if (administrator != null) {
            administrator.execute("DROP DATABASE " + database);
        }
    }
}
