package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.druid.pool.DruidDataSource;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.lang3.StringUtils;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.autoconfigure.condition.ConditionalOnMissingBean;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.core.env.Environment;
import org.springframework.http.converter.json.Jackson2ObjectMapperBuilder;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;

import javax.sql.DataSource;

// 【補足】このファイルの役割: Managed Agent サーバー専用のデータベース接続（MySQL 想定）一式を
// Spring Bean として定義する。
// - managedAgentDataSource: Druid の接続プール。qwen.managed-agent.datasource.* から設定を読む。
// - managedJdbcTemplate: 生成時にスキーマ（テーブル定義）を初期化・移行してから使う JdbcTemplate。
// - managedAgentTransactionManager: トランザクション管理。
// - managedAgentObjectMapper: JSON 変換用 ObjectMapper（永続化する JSON のバイト列を安定させるため専用）。
// いずれも defaultCandidate = false なので型だけでは注入されず、@Qualifier で名前指定して使う。
// アプリ本体（Spring Boot の既定 DataSource 等）と混ざらないよう分離するための設計。
// proxyBeanMethods = false は @Bean メソッド同士の呼び出しを CGLIB プロキシで横取りしない軽量モード
// （Bean 同士はメソッド引数で受け取るのでプロキシは不要）。
@Configuration(proxyBeanMethods = false)
public class ManagedAgentPersistenceConfiguration {
    // 【補足】同名の Bean が既に定義されていればそちらを使う（テストや埋め込み利用で差し替え可能）。
    // URL 未設定なら起動時に失敗させる。最大接続数は max-active（既定 20）、取得待ちは最大 30 秒、
    // 接続の生存確認は "SELECT 1"。MySQL 向けの追加既定値は ManagedDataSourceDefaults で設定する。
    @Bean(defaultCandidate = false, destroyMethod = "close")
    @ConditionalOnMissingBean(name = "managedAgentDataSource")
    DruidDataSource managedAgentDataSource(Environment environment) {
        String prefix = "qwen.managed-agent.datasource.";
        String url = environment.getProperty(prefix + "url");
        if (StringUtils.isBlank(url)) {
            throw new IllegalStateException("qwen.managed-agent.datasource.url or a named managedAgentDataSource is required");
        }
        var source = new DruidDataSource();
        source.setUrl(url);
        source.setUsername(environment.getProperty(prefix + "username"));
        source.setPassword(environment.getProperty(prefix + "password"));
        source.setMaxActive(environment.getProperty(prefix + "max-active", Integer.class, 20));
        source.setMaxWait(30_000);
        source.setValidationQuery("SELECT 1");
        ManagedDataSourceDefaults.applyMySqlDefaults(source);
        return source;
    }

    @Bean(defaultCandidate = false)
    JdbcTemplate managedJdbcTemplate(@Qualifier("managedAgentDataSource") DataSource source) {
        ManagedSchema.initialize(source);
        return new ManagedSchemaJdbcTemplate(source);
    }

    // 【補足】引数 initialized は中身を使わないが、受け取ることで「スキーマ初期化済みの
    // managedJdbcTemplate が先に作られる」という生成順序の依存を Spring に伝えている。
    @Bean(defaultCandidate = false)
    DataSourceTransactionManager managedAgentTransactionManager(
            @Qualifier("managedAgentDataSource") DataSource source,
            @Qualifier("managedJdbcTemplate") JdbcTemplate initialized) {
        return new DataSourceTransactionManager(source);
    }

    @Bean(defaultCandidate = false)
    ObjectMapper managedAgentObjectMapper() {
        return Jackson2ObjectMapperBuilder.json().build();
    }
}
