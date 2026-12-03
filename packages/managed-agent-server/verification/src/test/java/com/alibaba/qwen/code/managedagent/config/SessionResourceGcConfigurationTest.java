package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.session.SessionResourceGcWakeup;
import org.junit.jupiter.api.Test;
import org.springframework.boot.context.properties.EnableConfigurationProperties;
import org.springframework.boot.task.ThreadPoolTaskSchedulerBuilder;
import org.springframework.boot.test.context.runner.ApplicationContextRunner;
import org.springframework.context.annotation.Configuration;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.PlatformTransactionManager;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.mock;

// 【補足】このファイルの役割: SessionResourceGcConfiguration（server/.../config/SessionResourceGcConfiguration.java）の
// Bean 構成を検証するテスト。Session リソース GC は、終了（retired）したセッションに紐づく MySQL 上の
// リソースを後から回収（ガベージコレクション）する仕組み。
// 構成要素は 2 つ:
//   - Polling: 1 秒ごとに回収処理を実行するワーカー（worker-enabled=true のときだけ作られる）
//   - Dispatch: セッション終了時に RocketMQ（MQ）へ遅延メッセージを送り、ワーカーを起こす（MQ 設定が無ければ transport=null でポーリングのみ）
// JdbcTemplate とトランザクションマネージャはモックで済ませ、Bean の有無と設定エラーだけを確認する。
class SessionResourceGcConfigurationTest {
    private static final String PREFIX = "qwen.managed-agent.session-resource-gc.";
    private final ApplicationContextRunner context = new ApplicationContextRunner()
            .withUserConfiguration(BindSettings.class, SessionResourceGcConfiguration.class)
            .withBean(ThreadPoolTaskSchedulerBuilder.class, ThreadPoolTaskSchedulerBuilder::new)
            .withBean("managedJdbcTemplate", JdbcTemplate.class, () -> mock(JdbcTemplate.class))
            .withBean("managedAgentTransactionManager", PlatformTransactionManager.class,
                    () -> mock(PlatformTransactionManager.class));

    // 【補足】既定では GC 機能そのものが無効（SessionResourceGcWakeup の Bean が無い）こと、
    // enabled=true だけなら MQ を使わずポーリングだけで動く（Dispatch.transport() が null）ことを検証する。
    @Test
    void defaultsOffAndSupportsPollingOnly() {
        context.run(app -> assertThat(app).doesNotHaveBean(SessionResourceGcWakeup.class));
        context.withPropertyValues(PREFIX + "enabled=true").run(app -> {
            assertThat(app).hasSingleBean(SessionResourceGcConfiguration.Polling.class);
            assertThat(app.getBean(SessionResourceGcConfiguration.Dispatch.class).transport()).isNull();
        });
    }

    // 【補足】API 専用レプリカ（worker-enabled=false）の構成を検証する。回収ワーカー（Polling）は起動しないが、
    // MQ 設定があれば Dispatch は transport を持ち、終了セッションの通知を MQ へ送れる（回収は別のワーカー用レプリカが担当）。
    @Test
    void apiReplicaPublishesWithoutStartingAPollingWorker() {
        context.withPropertyValues(PREFIX + "enabled=true", PREFIX + "worker-enabled=false",
                PREFIX + "endpoints=127.0.0.1:8081", PREFIX + "topic=session-gc", PREFIX + "consumer-group=gc-workers")
                .run(app -> {
                    assertThat(app).doesNotHaveBean(SessionResourceGcConfiguration.Polling.class);
                    assertThat(app.getBean(SessionResourceGcConfiguration.Dispatch.class).transport()).isNotNull();
                });
    }

    // 【補足】起動時に設定ミスを検出することを検証する:
    //   1. 外部ストレージ版の Session リソース（session-resources.enabled=true）とは併用できない（この GC は MySQL 専用のため）
    //   2. MQ 設定は endpoints / topic / consumer-group を全部指定するか全部省略するかのどちらか。一部だけ（topic のみ）はエラー
    @Test
    void rejectsExternalResourcesAndIncompleteMqSettings() {
        context.withPropertyValues(PREFIX + "enabled=true", "qwen.managed-agent.session-resources.enabled=true")
                .run(app -> assertThat(app).getFailure().hasRootCauseMessage(
                        "MySQL Session resource GC requires external Session resources and tool publication to be disabled"));
        context.withPropertyValues(PREFIX + "enabled=true", PREFIX + "topic=session-gc")
                .run(app -> assertThat(app).getFailure().hasRootCauseMessage(
                        "Session resource GC MQ requires endpoints, topic and consumer-group"));
    }

    // 【補足】ManagedAgentProperties をバインドさせるためだけのテスト用設定クラス。
    @Configuration(proxyBeanMethods = false)
    @EnableConfigurationProperties(ManagedAgentProperties.class)
    static class BindSettings {}
}
