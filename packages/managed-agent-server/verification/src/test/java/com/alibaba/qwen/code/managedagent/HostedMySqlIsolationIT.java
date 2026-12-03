package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationKind;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.api.extension.ExtensionContext;
import org.springframework.boot.builder.SpringApplicationBuilder;
import org.springframework.context.ConfigurableApplicationContext;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DriverManagerDataSource;

import java.util.List;
import java.util.Map;
import java.util.Optional;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

// 【補足】このファイルの役割: 実 MySQL に対して HostedMySqlIsolationExtension の効果を確かめる結合テスト。
// 「前のテストクラスが残した復旧対象（配信待ちオペレーション、ディスパッチ待ちターン）が次のクラスでは
// 消えている一方、Flyway のスキーマ履歴や ma_ 以外のテーブルは残る」ことを検証する。
class HostedMySqlIsolationIT {
    @Test
    @Timeout(120)
    void clearsRecoveryTargetsAndRetainsSchemaHistoryBetweenClasses() throws Exception {
        // 【補足】検証の流れ:
        // 1. Spring Boot アプリ（ManagedAgentServerApplication）を起動し、CLOSE オペレーション 1 件と
        //    入力付きターン 1 件を作る。どちらもサーバー再起動時に復旧処理が拾う「復旧対象」になる。
        // 2. 入れ子（@Nested 相当）のコンテキストで beforeAll() を呼んでも何も消えないことを確認する。
        // 3. トップレベルのコンテキストで呼ぶと ma_* が全部空になり、
        //    ma_ 以外の番兵テーブル（sentinel）と flyway_schema_history は変わらないことを確認する。
        // 4. スキーマ検証が通り、再起動したアプリが復旧対象を何も見つけず、新規作成も普通にできることを確認する。
        // ExtensionContext は Mockito のモックで、設定パラメーターと親子関係だけを偽装している。
        var source = new DriverManagerDataSource(System.getProperty("mysql.url"),
                System.getProperty("mysql.user"), System.getProperty("mysql.password", ""));
        var jdbc = new JdbcTemplate(source);
        try (var spring = start()) {
            var store = spring.getBean(ManagedAgentStore.class);
            String session = store.insertSessionCommand("isolation", "CREATE_SESSION",
                    "close-session", "digest", "qwen-code", null, null, List.of(), null).sessionId();
            store.beginOperation("isolation", session, OperationKind.CLOSE, "", "close", "digest");
            store.insertSessionCommand("isolation", "CREATE_SESSION", "turn-session", "digest",
                    "qwen-code", null, null, List.of(Map.of("type", "input_text", "text", "hello")), "digest");
            assertThat(store.findDeliverableOperations(System.currentTimeMillis(), 100)).hasSize(1);
            assertThat(store.findDispatchable(System.currentTimeMillis(), 100)).hasSize(1);
        }
        var history = jdbc.queryForList("SELECT * FROM flyway_schema_history ORDER BY installed_rank");
        assertThat(history).isNotEmpty();

        var top = mock(ExtensionContext.class);
        when(top.getConfigurationParameter(HostedMySqlIsolationExtension.ENABLED))
                .thenReturn(Optional.of("true"));
        var nested = mock(ExtensionContext.class);
        when(nested.getConfigurationParameter(HostedMySqlIsolationExtension.ENABLED))
                .thenReturn(Optional.of("true"));
        when(nested.getParent()).thenReturn(Optional.of(top));
        when(top.getTestClass()).thenReturn(Optional.of(getClass()));
        var isolation = new HostedMySqlIsolationExtension();
        isolation.beforeAll(nested);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_operation", Integer.class)).isEqualTo(1);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_turn", Integer.class)).isEqualTo(1);

        jdbc.execute("CREATE TABLE hosted_isolation_sentinel (id INT PRIMARY KEY)");
        try {
            jdbc.update("INSERT INTO hosted_isolation_sentinel (id) VALUES (1)");
            isolation.beforeAll(top);
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM hosted_isolation_sentinel", Integer.class))
                    .isEqualTo(1);
            List<String> tables = jdbc.queryForList("SELECT TABLE_NAME FROM information_schema.TABLES"
                    + " WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE'", String.class);
            assertThat(tables).contains("ma_operation", "ma_turn", "ma_session");
            for (String table : tables) {
                if (table.startsWith("ma_")) {
                    assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM `" + table + "`", Integer.class))
                            .as(table).isZero();
                }
            }
            assertThat(jdbc.queryForList("SELECT * FROM flyway_schema_history ORDER BY installed_rank"))
                    .isEqualTo(history);
        } finally {
            jdbc.execute("DROP TABLE hosted_isolation_sentinel");
        }
        ManagedSchema.validate(source);
        try (var spring = start()) {
            var store = spring.getBean(ManagedAgentStore.class);
            assertThat(store.findDeliverableOperations(System.currentTimeMillis(), 100)).isEmpty();
            assertThat(store.findDispatchable(System.currentTimeMillis(), 100)).isEmpty();
            assertThat(store.findRuntimeRecoveryParked(System.currentTimeMillis(), 100)).isEmpty();
            assertThat(store.insertSessionCommand("next-class", "CREATE_SESSION", "create", "digest",
                    "qwen-code", null, null, List.of(), null).sessionId()).isNotBlank();
        }
    }

    // 【補足】テスト用 MySQL を向いたサーバーをランダムポートで起動する。harness と runtime-broker を無効にし、
    // 起動直後にバックグラウンド処理が行を消費・変更しないようにしている（行数の検証を安定させるため）。
    private ConfigurableApplicationContext start() {
        return new SpringApplicationBuilder(ManagedAgentServerApplication.class)
                .run("--server.address=127.0.0.1", "--server.port=0",
                        "--spring.datasource.url=" + System.getProperty("mysql.url"),
                        "--spring.datasource.username=" + System.getProperty("mysql.user"),
                        "--spring.datasource.password=" + System.getProperty("mysql.password", ""),
                        "--spring.datasource.driver-class-name=com.mysql.cj.jdbc.Driver",
                        "--qwen.managed-agent.harness.enabled=false",
                        "--qwen.managed-agent.runtime-broker.enabled=false");
    }
}
