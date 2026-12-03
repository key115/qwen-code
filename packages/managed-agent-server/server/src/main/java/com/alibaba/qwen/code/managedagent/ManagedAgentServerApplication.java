package com.alibaba.qwen.code.managedagent;

import com.alibaba.druid.pool.DruidDataSource;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentConfiguration;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentWebConfiguration;
import com.alibaba.qwen.code.managedagent.config.ManagedDataSourceDefaults;
import com.alibaba.qwen.code.managedagent.config.ManagedLocalConfiguration;
import com.alibaba.qwen.code.managedagent.config.ManagedSchemaConfiguration;
import com.alibaba.qwen.code.managedagent.preflight.ManagedAgentPreflight;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.SpringBootConfiguration;
import org.springframework.boot.autoconfigure.EnableAutoConfiguration;
import org.springframework.boot.autoconfigure.flyway.FlywayMigrationStrategy;
import org.springframework.boot.autoconfigure.jdbc.DataSourceAutoConfiguration;
import org.springframework.boot.autoconfigure.jdbc.DataSourceProperties;
import org.springframework.boot.context.properties.EnableConfigurationProperties;
import org.springframework.boot.context.properties.bind.Bindable;
import org.springframework.boot.context.properties.bind.Binder;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Import;
import org.springframework.context.annotation.Profile;
import org.springframework.core.env.Environment;

import javax.sql.DataSource;

import java.util.Arrays;

// 【補足】このファイルの役割: Managed Agent Server（Spring Boot 製のコントロールプレーン）の起動クラス。
// - main(): `--check` 引数があれば起動前診断（ManagedAgentPreflight）だけを実行して終了コードで結果を返す。
//   それ以外は Spring アプリケーションとして起動する。
// - @Import で主要な設定クラス（ManagedAgentConfiguration など）を読み込む。
// - Spring Boot 標準の DataSource 自動構成は除外し、独自に Druid の接続プール（managedAgentDataSource）を定義する。
//   ただし managed-local プロファイル（ローカル用の組み込み構成）では別のデータソースを使う。
@SpringBootConfiguration
@EnableConfigurationProperties(DataSourceProperties.class)
@EnableAutoConfiguration(exclude = DataSourceAutoConfiguration.class)
@Import({ManagedAgentConfiguration.class, ManagedAgentWebConfiguration.class, ManagedLocalConfiguration.class})
public class ManagedAgentServerApplication {
    // 【補足】Flyway（DB スキーママイグレーションツール）の実行方法を差し替える Bean。
    // 新規 DB 向けのスキーマ初期化手順は ManagedSchemaConfiguration に委ねる。
    @Bean
    FlywayMigrationStrategy freshManagedSchema(
            @Qualifier("managedAgentDataSource") DataSource source) {
        return new ManagedSchemaConfiguration().freshManagedSchema(source);
    }

    @Bean(name = "managedAgentDataSource", destroyMethod = "close")
    @Profile("!managed-local")
    // 【補足】MySQL 用の接続プールを作る。既定値（最大 20 接続、30 秒待機、検証クエリ）を設定した後、
    // spring.datasource.* と spring.datasource.druid.* の設定値で上書きし、最後に MySQL 向け既定値を補う。
    DruidDataSource standaloneDataSource(Environment environment) {
        var source = new DruidDataSource();
        source.setMaxActive(20);
        source.setMaxWait(30_000);
        source.setValidationQuery("SELECT 1");
        var binder = Binder.get(environment);
        binder.bind("spring.datasource", Bindable.ofInstance(source));
        // Bound here, not through @ConfigurationProperties, which binds only after
        // this method returns: the statement cache defaults must see the final URL
        // and connection properties.
        //
        // 日本語
        // ステートメントキャッシュの既定値には最終的な URL と接続プロパティが
        // 必要なので、ここでバインドする。
        // @ConfigurationProperties のバインドはこのメソッドが戻った後になる。
        binder.bind("spring.datasource.druid", Bindable.ofInstance(source));
        ManagedDataSourceDefaults.applyMySqlDefaults(source);
        return source;
    }

    public static void main(String[] args) {
        if (Arrays.asList(args).contains("--check")) {
            System.exit(ManagedAgentPreflight.run(args));
        }
        SpringApplication.run(ManagedAgentServerApplication.class, args);
    }
}
