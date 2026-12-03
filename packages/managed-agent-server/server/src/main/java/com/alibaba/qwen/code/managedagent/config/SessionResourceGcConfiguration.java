package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.adapters.event.RocketMqSessionResourceGc;
import com.alibaba.qwen.code.managedagent.persistence.SessionResourceCollectionCollector;
import com.alibaba.qwen.code.managedagent.session.SessionResourceGcWakeup;
import org.apache.commons.lang3.StringUtils;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.boot.task.ThreadPoolTaskSchedulerBuilder;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.scheduling.concurrent.ThreadPoolTaskScheduler;
import org.springframework.transaction.PlatformTransactionManager;

import java.io.Closeable;
import java.io.IOException;
import java.time.Duration;

// 【補足】このファイルの役割: 終了（retired）したセッションのリソース（DB に保存された
// ファイル・成果物など）を後から回収（GC: garbage collection）する仕組みを登録する。
// session-resource-gc.enabled=true のときだけ有効。2 つの部品から成る:
// - Polling（作業者側）: 1 秒間隔で SessionResourceCollectionCollector.tick() を呼び、
//   回収対象を DB から拾って削除する。worker-enabled=false にすればこのプロセスでは動かさない。
// - Dispatch（通知側）: セッション終了時に retired() が呼ばれ、RocketMQ の遅延メッセージで
//   「猶予期間（deletionGrace）後に回収して」と通知する。MQ の設定が全く無ければ通知はせず、
//   ポーリングだけで回収する。
// この GC は MySQL に直接保存されたリソース専用なので、外部ストレージ（Session resources /
// tool publication）を使う構成とは併用できない（起動時に検査して拒否）。
@Configuration(proxyBeanMethods = false)
@ConditionalOnProperty(prefix = "qwen.managed-agent.session-resource-gc", name = "enabled", havingValue = "true")
public class SessionResourceGcConfiguration {
    @Bean(defaultCandidate = false)
    public ThreadPoolTaskScheduler managedSessionResourceGcScheduler(ThreadPoolTaskSchedulerBuilder builder) {
        return builder.poolSize(2).threadNamePrefix("managed-session-resource-gc-").build();
    }

    @Bean
    @ConditionalOnProperty(prefix = "qwen.managed-agent.session-resource-gc", name = "worker-enabled",
            havingValue = "true", matchIfMissing = true)
    Polling sessionResourceGcPolling(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
            @Qualifier("managedAgentTransactionManager") PlatformTransactionManager manager,
            ManagedAgentProperties properties) {
        return new Polling(SessionResourceCollectionCollector.mysqlOnly(jdbc, manager, properties));
    }

    @Bean
    Dispatch sessionResourceGcDispatch(ManagedAgentProperties properties, ObjectProvider<Polling> workers) {
        var storage = properties.getSessionResources();
        if (properties.getToolPublication().isEnabled() || storage.isEnabled()
                || storage.isPackJobEnabled() || storage.isDeletionEnabled()) {
            throw new IllegalStateException("MySQL Session resource GC requires external Session resources and tool publication to be disabled");
        }
        // 【補足】MQ 設定（endpoints / topic / consumerGroup）の扱い:
        // - 3 つとも空 → MQ を使わない（transport = null）
        // - 一部だけ設定 → 設定ミスとして起動失敗
        // - イベント配送用と同じトピック → 遅延配送専用トピックが必要なので起動失敗
        // MQ でメッセージを受け取った作業者は polling.collector()::wake（メソッド参照）で
        // 次のポーリングを待たずに回収を始める。
        var gc = properties.getSessionResourceGc();
        if (StringUtils.isAllBlank(gc.getEndpoints(), gc.getTopic(), gc.getConsumerGroup())) {
            return new Dispatch(null, properties.getToolPublication().getDeletionGrace());
        }
        if (StringUtils.isAnyBlank(gc.getEndpoints(), gc.getTopic(), gc.getConsumerGroup())) {
            throw new IllegalStateException("Session resource GC MQ requires endpoints, topic and consumer-group");
        }
        var events = properties.getEventTransport();
        if (events.isEnabled() && gc.getTopic().equals(events.getTopic())) {
            throw new IllegalStateException("Session resource GC MQ requires a dedicated delay topic");
        }
        Polling polling = workers.getIfAvailable();
        var transport = new RocketMqSessionResourceGc(gc.getEndpoints(), gc.getTopic(), gc.getConsumerGroup(),
                polling == null ? null : polling.collector()::wake);
        return new Dispatch(transport, properties.getToolPublication().getDeletionGrace());
    }

    // 【補足】record（Java 16+ の不変データクラス）を Bean として登録し、その中の
    // @Scheduled メソッドを Spring に定期実行させている。fixedDelay は「前回終了から次回開始まで」の間隔。
    record Polling(SessionResourceCollectionCollector collector) {
        @Scheduled(fixedDelay = 1000, scheduler = "managedSessionResourceGcScheduler")
        public void poll() {
            collector.tick();
        }
    }

    // 【補足】connect() は 30 秒ごとに MQ への接続を試み（切断時の再接続も兼ねる）、
    // retired() はセッション終了の通知を猶予期間 grace 付きで MQ に送る。
    // Closeable を実装しているので、アプリ終了時に Spring が close() を呼んで MQ 接続を閉じる。
    record Dispatch(RocketMqSessionResourceGc transport, Duration grace) implements SessionResourceGcWakeup, Closeable {
        @Scheduled(fixedDelay = 30000, scheduler = "managedSessionResourceGcScheduler")
        public void connect() {
            if (transport != null) {
                transport.connect();
            }
        }

        @Override
        public void retired(String tenant, String session) {
            if (transport != null) {
                transport.publish(tenant, session, grace);
            }
        }

        @Override
        public void close() throws IOException {
            if (transport != null) {
                transport.close();
            }
        }
    }
}
