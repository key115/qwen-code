package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import org.flywaydb.core.Flyway;
import org.springframework.boot.autoconfigure.flyway.FlywayMigrationStrategy;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.jdbc.core.JdbcTemplate;

import javax.sql.DataSource;

import java.sql.Connection;
import java.sql.SQLException;

// 【補足】このファイルの役割: Managed Agent 用 DB のスキーマ（テーブル構造）を Flyway
// （DB マイグレーションツール）で安全に作成・更新する手順を定義する。
// ManagedAgentServerApplication.freshManagedSchema() が new してこの freshManagedSchema() を
// 直接呼び、その戻り値を FlywayMigrationStrategy Bean として登録している
// （ManagedAgentConfiguration のコンポーネントスキャンではこのクラスは除外されている）。
// テストは verification/.../ManagedSchemaConfigurationTest.java。
@Configuration
public class ManagedSchemaConfiguration {
    @Bean
    JdbcTemplate managedJdbcTemplate(DataSource source) {
        return new ManagedSchemaJdbcTemplate(source);
    }

    // 【補足】FlywayMigrationStrategy は「Flyway の migrate をどう実行するか」を差し替える
    // コールバック。ここでは次の手順で、既存 DB を壊さずに移行する:
    // 1. 接続先が想定したアプリ用カタログ（データベース）か確認する。
    // 2. テーブル一覧を走査し、Flyway の履歴表 flyway_schema_history の有無（history）と、
    //    それ以外のテーブルの有無（populated）を調べる。履歴表がビューなら不正として拒否。
    // 3. 履歴表だけがある DB は「新規でも既存でもない」壊れた状態なので起動を止める。
    // 4. テーブルがあるのに履歴表がない場合（Runtime Broker が同じスキーマを先に作った等）は、
    //    スキーマが正しい形か検証したうえで、Flyway に「バージョン 1 まで適用済み」と記録
    //    （baseline）させる。これで初期スクリプトを二重実行しない。
    // 5. migrate で未適用のマイグレーションを流し、最後にもう一度スキーマを検証する。
    @Bean
    public FlywayMigrationStrategy freshManagedSchema(DataSource source) {
        return flyway -> {
            boolean populated;
            boolean history;
            try (Connection connection = source.getConnection()) {
                ManagedSchema.requireApplicationCatalog(connection);
                populated = false;
                try (var tables =
                        connection
                                .getMetaData()
                                .getTables(
                                        connection.getCatalog(),
                                        connection.getSchema(),
                                        null,
                                        new String[] {"TABLE", "VIEW"})) {
                    history = false;
                    while (tables.next()) {
                        if ("flyway_schema_history"
                                .equalsIgnoreCase(tables.getString("TABLE_NAME"))) {
                            if ("VIEW".equalsIgnoreCase(tables.getString("TABLE_TYPE"))) {
                                throw new SQLException("Managed schema history cannot be a view");
                            }
                            history = true;
                        } else {
                            populated = true;
                        }
                    }
                }
            } catch (SQLException error) {
                throw new IllegalStateException("Managed schema admission failed", error);
            }
            if (!populated && history) {
                throw new IllegalStateException(
                        "A history-only catalog is not a fresh Managed database");
            }
            // Broker may have initialized the same canonical baseline first.
            //
            // 日本語
            // 同じ正規のベースラインを Broker が先に初期化している場合がある。
            if (populated) {
                ManagedSchema.validate(source);
                if (!history) {
                    Flyway.configure()
                            .configuration(flyway.getConfiguration())
                            .baselineVersion("1")
                            .load()
                            .baseline();
                }
            }
            flyway.migrate();
            ManagedSchema.validate(source);
        };
    }
}
