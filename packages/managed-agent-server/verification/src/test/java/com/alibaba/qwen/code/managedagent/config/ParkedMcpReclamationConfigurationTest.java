package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.contracts.workspace.WorktreeFiles;
import com.alibaba.qwen.code.managedagent.persistence.JdbcWorkspaceExecutionStore;
import com.alibaba.qwen.code.managedagent.workspace.runtime.ParkedMcpReclamationJob;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerService;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.boot.context.properties.EnableConfigurationProperties;
import org.springframework.boot.task.ThreadPoolTaskSchedulerBuilder;
import org.springframework.boot.test.context.runner.ApplicationContextRunner;
import org.springframework.context.annotation.Configuration;
import org.springframework.jdbc.core.JdbcTemplate;

import java.time.Duration;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;

// 【補足】このファイルの役割: ParkedMcpReclamationConfiguration（server の config パッケージ）の結合テスト。
// MCP パーキング（mcp-parking）は、しばらく使われていない MCP サーバープロセスを停止（park）してリソースを
// 節約する機能で、停止したものを回収する定期ジョブ ParkedMcpReclamationJob と専用スケジューラーをこの構成が登録する。
// ApplicationContextRunner に RuntimeBrokerService などのモック Bean を渡して起動し、設定に応じて
// Bean が作られるか・ブローカーにパーキング有効化を通知するかを確認する。
class ParkedMcpReclamationConfigurationTest {
    private static final String PREFIX = "qwen.managed-agent.runtime-broker.";

    private final RuntimeBrokerService broker = mock(RuntimeBrokerService.class);
    private final JdbcWorkspaceExecutionStore store = mock(JdbcWorkspaceExecutionStore.class);

    private ApplicationContextRunner context() {
        return new ApplicationContextRunner()
                .withUserConfiguration(Properties.class, ParkedMcpReclamationConfiguration.class)
                .withBean("managedJdbcTemplate", JdbcTemplate.class, () -> mock(JdbcTemplate.class))
                .withBean(RuntimeBrokerService.class, () -> broker)
                .withBean(JdbcWorkspaceExecutionStore.class, () -> store)
                .withBean(WorktreeFiles.class, () -> mock(WorktreeFiles.class))
                .withBean(ThreadPoolTaskSchedulerBuilder.class, ThreadPoolTaskSchedulerBuilder::new);
    }

    // 【補足】ブローカーの enabled とパーキングの enabled の片方だけ true では、回収ジョブもスケジューラーも作られず、
    // ブローカーにパーキングを有効化させることもない。
    @Test
    void parkingStaysOffUnlessBothTheBrokerAndParkingAreEnabled() {
        for (String enabled : new String[] {"enabled", "mcp-parking.enabled"}) {
            context().withPropertyValues(PREFIX + enabled + "=true")
                    .run(started -> assertThat(started).doesNotHaveBean(ParkedMcpReclamationJob.class)
                            .doesNotHaveBean("parkedMcpReclamationScheduler"));
        }
        verify(broker, never()).enableMcpParking();
    }

    // 【補足】両方 true なら、回収ジョブと専用スケジューラーを登録し、ストアの保守処理フック（onMaintenanceBusy）を設定した
    // うえでブローカーにパーキング有効化（enableMcpParking）を通知する。テスト名のとおり「回収の準備ができてから有効を
    // 公表する」設計で、停止したプロセスを誰も回収しない状態を作らないため。
    @Test
    void enablingParkingStartsReclamationBeforeAdvertisingIt() {
        context().withPropertyValues(PREFIX + "enabled=true", PREFIX + "mcp-parking.enabled=true")
                .run(started -> {
                    assertThat(started).hasSingleBean(ParkedMcpReclamationJob.class)
                            .hasBean("parkedMcpReclamationScheduler");
                    verify(broker).enableMcpParking();
                    verify(store).onMaintenanceBusy(any());
                });
    }

    // 【補足】既定値: パーキングは無効、アイドル 30 分で停止対象、1 回の回収は 100 件まで、スキャン間隔 1 分。
    @Test
    void defaultsKeepParkingOff() {
        var settings = new ManagedAgentProperties().getRuntimeBroker().getMcpParking();
        assertThat(settings.isEnabled()).isFalse();
        assertThat(settings.getIdleDuration()).isEqualTo(Duration.ofMinutes(30));
        assertThat(settings.getBatchSize()).isEqualTo(100);
        assertThat(settings.getScanDelay()).isEqualTo(Duration.ofMinutes(1));
    }

    // 【補足】不正な設定値（0 以下や 1ns のような極端に短い時間、件数 0 や上限 1000 超え）はコンテキストの起動失敗になる。
    // @ValueSource の各文字列を 1 つずつ設定して同じテストを繰り返す。
    @ParameterizedTest
    @ValueSource(strings = {"idle-duration=0s", "idle-duration=-1m", "idle-duration=1ns", "scan-delay=0s",
            "scan-delay=-1s", "scan-delay=1ns", "batch-size=0", "batch-size=1001"})
    void rejectsInvalidParkingSettings(String property) {
        context().withPropertyValues(PREFIX + "mcp-parking." + property)
                .run(started -> assertThat(started).hasFailed());
    }

    @Configuration(proxyBeanMethods = false)
    @EnableConfigurationProperties(ManagedAgentProperties.class)
    static class Properties {
    }
}
