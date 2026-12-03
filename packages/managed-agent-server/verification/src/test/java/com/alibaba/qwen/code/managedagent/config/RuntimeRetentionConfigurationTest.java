package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.workspace.runtime.RuntimeRetentionJob;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.boot.context.properties.EnableConfigurationProperties;
import org.springframework.boot.task.ThreadPoolTaskSchedulerBuilder;
import org.springframework.boot.test.context.runner.ApplicationContextRunner;
import org.springframework.context.annotation.Configuration;

import javax.sql.DataSource;

import java.time.Duration;
import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;

// 【補足】このファイルの役割: RuntimeRetentionConfiguration（server/.../config/RuntimeRetentionConfiguration.java）の
// Spring Boot 配線を検証するテスト。
// RuntimeRetentionJob は、古くなったランタイム（runtime broker の binding / session / tool execution）の
// レコードを一定期間（max-age）経過後に定期削除する保持期間（retention）ジョブ。
// 検証観点は次の 3 つ:
//   1. runtime-broker.enabled と retention.enabled の両方が true のときだけ Bean が作られること
//   2. application.yml の既定値と環境変数（QWEN_MANAGED_AGENT_RUNTIME_RETENTION_*）による上書きが正しく効くこと
//   3. 不正な設定値や、JDBC 実装でない/別 DataSource のリポジトリを渡した場合に起動失敗すること
// ApplicationContextRunner は Spring Boot のテスト用ユーティリティで、本物のアプリ全体を起動せずに
// 指定した @Configuration だけで軽量な ApplicationContext を組み立てて検証できる。
class RuntimeRetentionConfigurationTest {
    // 【補足】テスト共通の ApplicationContextRunner を組み立てる。
    // H2 インメモリ DB（MODE=MySQL で MySQL 互換モード）を DataSource とし、
    // 本番と同じ JDBC 実装のリポジトリ 3 種と、スケジューラ生成用の ThreadPoolTaskSchedulerBuilder を登録する。
    // AesGcmSecretProtector はシークレット暗号化用だが、ここではダミーの鍵（32 バイトのゼロ配列）で十分。
    private ApplicationContextRunner context() {
        JdbcDataSource source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:retention-config;MODE=MySQL");
        return new ApplicationContextRunner()
                .withUserConfiguration(Properties.class, RuntimeRetentionConfiguration.class)
                .withBean("managedAgentDataSource", DataSource.class, () -> source)
                .withBean(RuntimeBindingRepository.class,
                        () -> new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("key", new byte[32])))
                .withBean(RuntimeSessionRepository.class, () -> new JdbcRuntimeSessionRepository(source))
                .withBean(ToolExecutionRepository.class, () -> new JdbcToolExecutionRepository(source))
                .withBean(ThreadPoolTaskSchedulerBuilder.class, ThreadPoolTaskSchedulerBuilder::new);
    }

    // 【補足】ジョブとそのスケジューラ Bean は「broker 有効」かつ「retention 有効」の両方が揃ったときだけ作られることを検証する。
    // 片方だけ true のケース（ループで 2 通り）では作られない。誤って片方の設定だけで削除ジョブが
    // 動き出すと、ランタイム情報が意図せず消えるため、二重の有効化（opt-in）を保証している。
    @Test
    void requiresBothBrokerAndRetentionEnablement() {
        context().run(context -> assertThat(context).doesNotHaveBean(RuntimeRetentionJob.class)
                .doesNotHaveBean("runtimeRetentionScheduler"));
        for (String enabled : new String[] {"enabled", "retention.enabled"}) {
            context().withPropertyValues("qwen.managed-agent.runtime-broker." + enabled + "=true")
                    .run(context -> assertThat(context).doesNotHaveBean(RuntimeRetentionJob.class)
                            .doesNotHaveBean("runtimeRetentionScheduler"));
        }
        context().withPropertyValues("qwen.managed-agent.runtime-broker.enabled=true",
                        "qwen.managed-agent.runtime-broker.retention.enabled=true")
                .run(context -> assertThat(context).hasSingleBean(RuntimeRetentionJob.class)
                        .hasBean("runtimeRetentionScheduler"));
    }

    // 【補足】同梱の application.yml に書かれた既定値と、ドキュメント化された環境変数での上書きを検証する。
    // 手順:
    //   1. クラスパス上の application.yml を読み、retention 配下のキーだけを抜き出す（4 件・各既定値のプレースホルダ）
    //   2. 実行マシンの本物の環境変数に QWEN_MANAGED_AGENT_RUNTIME_RETENTION_* があるとテストが不安定になるため、
    //      systemEnvironment プロパティソースをそれらを除いたコピーに差し替える
    //   3. 抜き出した YAML 値を最後尾のプロパティソースとして追加し、既定値（無効・30 日・100 件・1 分）を確認
    //   4. 環境変数名のプロパティで上書きし、値が反映されることを確認
    //   5. 単位なしの数値の解釈を確認: scan-delay の "30" はミリ秒、max-age の "30" は日として扱われる
    //   6. 1ms 未満（ナノ秒指定）の max-age は "at least 1ms" で起動失敗すること
    @Test
    void bindsShippedYamlDefaultsAndDocumentedEnvironmentOverrides() throws Exception {
        var yaml = new org.springframework.boot.env.YamlPropertySourceLoader().load("application.yml",
                new org.springframework.core.io.ClassPathResource("application.yml"));
        var properties = new java.util.LinkedHashMap<String, Object>();
        yaml.forEach(item -> {
            var source = (org.springframework.core.env.EnumerablePropertySource<?>) item;
            for (String name : source.getPropertyNames()) {
                if (name.startsWith("qwen.managed-agent.runtime-broker.retention.")) {
                    properties.put(name, source.getProperty(name));
                }
            }
        });
        assertThat(properties).hasSize(4).containsValue("${QWEN_MANAGED_AGENT_RUNTIME_RETENTION_ENABLED:false}")
                .containsValue("${QWEN_MANAGED_AGENT_RUNTIME_RETENTION_MAX_AGE:30d}")
                .containsValue("${QWEN_MANAGED_AGENT_RUNTIME_RETENTION_BATCH_SIZE:100}")
                .containsValue("${QWEN_MANAGED_AGENT_RUNTIME_RETENTION_SCAN_DELAY:1m}");
        var configured = context().withInitializer(ctx -> {
            var ambient = new java.util.LinkedHashMap<String, Object>(System.getenv());
            ambient.keySet().removeIf(name -> name.startsWith("QWEN_MANAGED_AGENT_RUNTIME_RETENTION_"));
            ctx.getEnvironment().getPropertySources().replace("systemEnvironment",
                    new org.springframework.core.env.MapPropertySource("systemEnvironment", ambient));
            ctx.getEnvironment().getPropertySources().addLast(
                    new org.springframework.core.env.MapPropertySource("retention-yaml", properties));
        });
        configured.run(ctx -> {
            var settings = ctx.getBean(ManagedAgentProperties.class).getRuntimeBroker().getRetention();
            assertThat(settings.isEnabled()).isFalse();
            assertThat(settings.getMaxAge()).isEqualTo(Duration.ofDays(30));
            assertThat(settings.getBatchSize()).isEqualTo(100);
            assertThat(settings.getScanDelay()).isEqualTo(Duration.ofMinutes(1));
        });
        configured.withPropertyValues("QWEN_MANAGED_AGENT_RUNTIME_RETENTION_MAX_AGE=45d",
                        "QWEN_MANAGED_AGENT_RUNTIME_RETENTION_BATCH_SIZE=23",
                        "QWEN_MANAGED_AGENT_RUNTIME_RETENTION_SCAN_DELAY=2m")
                .run(ctx -> {
                    var settings = ctx.getBean(ManagedAgentProperties.class).getRuntimeBroker().getRetention();
                    assertThat(settings.getMaxAge()).isEqualTo(Duration.ofDays(45));
                    assertThat(settings.getBatchSize()).isEqualTo(23);
                    assertThat(settings.getScanDelay()).isEqualTo(Duration.ofMinutes(2));
                });
        configured.withPropertyValues("QWEN_MANAGED_AGENT_RUNTIME_RETENTION_SCAN_DELAY=30")
                .run(ctx -> assertThat(ctx.getBean(ManagedAgentProperties.class)
                        .getRuntimeBroker().getRetention().getScanDelay()).isEqualTo(Duration.ofMillis(30)));
        for (var entry : Map.of("30", Duration.ofDays(30),
                "12h", Duration.ofHours(12), "30ms", Duration.ofMillis(30),
                "1ms", Duration.ofMillis(1)).entrySet()) {
            configured.withPropertyValues("QWEN_MANAGED_AGENT_RUNTIME_RETENTION_MAX_AGE=" + entry.getKey())
                    .run(ctx -> assertThat(ctx.getBean(ManagedAgentProperties.class)
                            .getRuntimeBroker().getRetention().getMaxAge()).isEqualTo(entry.getValue()));
        }
        for (String value : new String[] {"1ns", "999999ns"}) {
            configured.withPropertyValues("QWEN_MANAGED_AGENT_RUNTIME_RETENTION_MAX_AGE=" + value)
                    .run(ctx -> {
                        assertThat(ctx).hasFailed();
                        assertThat(ctx.getStartupFailure()).rootCause()
                                .isInstanceOf(IllegalStateException.class).hasMessageContaining("at least 1ms");
                    });
        }
    }

    // 【補足】0 以下の期間、1ns のような細かすぎる scan-delay、範囲外の batch-size（0 や 1001）など
    // 不正な保持設定では ApplicationContext の起動自体が失敗することを検証する（設定ミスを起動時に検出するため）。
    // @ParameterizedTest + @ValueSource は JUnit 5 の機能で、列挙した値ごとに同じテストを繰り返し実行する。
    @ParameterizedTest
    @ValueSource(strings = {"max-age=0s", "max-age=-1d", "scan-delay=0s", "scan-delay=-1s",
            "scan-delay=1ns", "batch-size=0", "batch-size=1001"})
    void rejectsInvalidRetentionSettings(String property) {
        context().withPropertyValues("qwen.managed-agent.runtime-broker.retention." + property)
                .run(ctx -> assertThat(ctx).hasFailed());
    }

    // 【補足】保持ジョブは 3 種のリポジトリを 1 つの DataSource 上で SQL により直接削除するため、
    // 「JDBC 実装でない独自（モック）リポジトリ（custom-*）」や「別の DataSource を使う JDBC リポジトリ（foreign-*）」
    // が混ざっていると正しく削除できない。そのような組み合わせを Bean 生成メソッドが例外で拒否することを検証する。
    @ParameterizedTest
    @ValueSource(strings = {"custom-binding", "custom-session", "custom-execution",
            "foreign-binding", "foreign-session", "foreign-execution"})
    void rejectsCustomRepositoriesAndMixedDataSources(String mismatch) {
        var source = new JdbcDataSource();
        var other = new JdbcDataSource();
        RuntimeBindingRepository bindings = mismatch.equals("custom-binding") ? mock(RuntimeBindingRepository.class)
                : new JdbcRuntimeBindingRepository(mismatch.equals("foreign-binding") ? other : source,
                        new AesGcmSecretProtector("key", new byte[32]));
        RuntimeSessionRepository sessions = mismatch.equals("custom-session") ? mock(RuntimeSessionRepository.class)
                : new JdbcRuntimeSessionRepository(mismatch.equals("foreign-session") ? other : source);
        ToolExecutionRepository executions = mismatch.equals("custom-execution") ? mock(ToolExecutionRepository.class)
                : new JdbcToolExecutionRepository(mismatch.equals("foreign-execution") ? other : source);
        assertThatThrownBy(() -> new RuntimeRetentionConfiguration().runtimeRetentionJob(
                source, bindings, sessions, executions, new ManagedAgentProperties()))
                .hasMessage("Runtime retention requires native JDBC repositories on one DataSource");
    }

    // 【補足】テスト用の最小構成。ManagedAgentProperties（qwen.managed-agent.* 設定）をバインドさせるためだけの設定クラス。
    @Configuration(proxyBeanMethods = false)
    @EnableConfigurationProperties(ManagedAgentProperties.class)
    static class Properties { }
}
