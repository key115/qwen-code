package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.adapters.event.LiteTopicEventTransport;
import com.alibaba.qwen.code.managedagent.adapters.event.LiteTopicPublicEventTransport;
import com.alibaba.qwen.code.managedagent.adapters.event.RocketMqEventClients;
import com.alibaba.qwen.code.managedagent.contracts.event.EventSubscriptions;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.event.EventTransportConsumer;
import com.alibaba.qwen.code.managedagent.event.MessageMaterializer;
import com.alibaba.qwen.code.managedagent.event.TransportWakeActivator;
import com.alibaba.qwen.code.managedagent.persistence.JdbcTransportConsumerStore;
import com.alibaba.qwen.code.managedagent.session.OwnerSubscriptions;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.autoconfigure.condition.ConditionalOnMissingBean;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.boot.task.ThreadPoolTaskSchedulerBuilder;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.scheduling.concurrent.ThreadPoolTaskScheduler;

import java.util.concurrent.ScheduledFuture;

/**
 * Wires the broker EventTransport (design
 * 2026-10-04-managed-agent-event-transport): the authoritative-journal
 * producer (phase MQ2b), and the public-event producer and the two consumer
 * lanes (phase MQ2c). Every bean here exists only when
 * {@code qwen.managed-agent.event-transport.enabled=true}, so a flag-off
 * deployment creates no producer, no consumer and no transport, and the
 * after-commit seam's transport list stays empty — the MQ2 byte-identical
 * exit check is an inspectable property of this class, not a claim.
 *
 * <p>Deployment prerequisites, all on the broker (RocketMQ 5.5.0+ with
 * {@code enableLmq}): the topic is a LITE topic, and three groups are
 * pre-created as LITE groups bound to it — the configured capability-probe,
 * wake-bootstrap and owner groups — because subscribeLite rejects an
 * auto-created (regular) group with "regular group cannot use LITE mode".
 * mqadmin creates nothing, printing only its usage, unless a cluster (-c) or
 * broker (-b) is named:
 * <pre>
 *   mqadmin updateTopic -c &lt;cluster&gt; -t &lt;topic&gt; -a +message.type=LITE
 *   mqadmin updateSubGroup -c &lt;cluster&gt; -g &lt;group&gt; -o true \
 *     --attributes +lite.bind.topic=&lt;topic&gt;
 * </pre>
 * scripts/rocketmq-lite-broker.sh provisions exactly this for the broker
 * gates.
 * The wake-bootstrap group is shared by every node: the one bootstrap
 * LiteTopic is consumed in order by one member at a time, so its listener
 * only checks SQL and claims, and hands each load to a small pool. The owner
 * group is shared too, and each node subscribes it only to the Sessions its
 * Harness writes (§11).
 *
 * 日本語
 * Broker の EventTransport を構成する（設計 2026-10-04-managed-agent-event-transport）。
 * 正本のジャーナルのプロデューサー（段階 MQ2b）、公開イベントのプロデューサーと 2 つの
 * コンシューマー経路（段階 MQ2c）が対象。ここで定義した Bean は
 * {@code qwen.managed-agent.event-transport.enabled=true} の
 * 場合だけ存在し、無効時はプロデューサー、コンシューマー、トランスポートを一切作らず、コミット後の接続点の
 * トランスポート一覧も空になる。MQ2 の完了条件であるバイト単位の一致を、このクラスの構成で確認できる。
 *
 * <p>デプロイの前提はすべて Broker 側で満たす。{@code enableLmq} を有効に
 * した RocketMQ 5.5.0 以降を使い、トピックを LITE にする。機能チェック用、
 * wake-bootstrap、owner の設定済み 3 グループは、そのトピックに紐付けた LITE
 * グループとして事前に作成する。自動作成される通常グループでは subscribeLite が "regular
 * group cannot use LITE mode" で拒否するためである。mqadmin は
 * クラスター（-c）または Broker（-b）を指定しなければ使い方を表示するだけで、何も作成しない。
 * scripts/rocketmq-lite-broker.sh は Broker の検証用にこの構成を準備する。
 * wake-bootstrap グループはすべてのノードが共有し、起動通知用の単一 LiteTopic を 1
 * メンバーずつ順番に消費する。そのためリスナーは SQL の確認と処理権の取得にとどめ、各読み込みは小さなプールへ引き渡す。
 * owner グループも共有し、各ノードは自分の Harness が書き込む Session だけを購読する（§11）。
 */
@Configuration
@ConditionalOnProperty(prefix = "qwen.managed-agent.event-transport",
        name = "enabled", havingValue = "true")
public class EventTransportConfiguration {
    // The lite topic only the startup capability probe uses.
    //
    // 日本語
    // 起動時の機能チェックだけが使う LiteTopic。
    static final String CAPABILITY_PROBE_LITE = "capability-probe";

    // Replaceable, so the wiring can be exercised without a broker.
    //
    // 日本語
    // Broker なしで構成を検証できるよう、置き換え可能にする。
    @Bean
    @ConditionalOnMissingBean(RocketMqEventClients.class)
    public RocketMqEventClients eventTransportClientProvider() { return new RocketMqEventClients(); }

    /** The one producer both wires share; closing it closes the connections. （両方の配信経路で 1 つのプロデューサーを共有する。閉じると接続も閉じる。） */
    @Bean(destroyMethod = "close")
    public RocketMqEventClients.Publisher eventTransportProducer(RocketMqEventClients provider, ManagedAgentProperties properties) throws Exception {
        return provider.producer(properties);
    }

    @Bean
    public LiteTopicEventTransport liteTopicEventTransport(RocketMqEventClients.Publisher producer, RocketMqEventClients provider, ManagedAgentProperties properties) {
        return provider.journal(producer, properties);
    }

    @Bean
    public JdbcTransportConsumerStore transportConsumerStore(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc) {
        return new JdbcTransportConsumerStore(jdbc);
    }

    @Bean(destroyMethod = "close")
    public LiteTopicPublicEventTransport liteTopicPublicEventTransport(RocketMqEventClients.Publisher producer, RocketMqEventClients provider,
            ManagedAgentProperties properties, @Qualifier("managedAgentObjectMapper") ObjectMapper objectMapper, JdbcTransportConsumerStore store) {
        return provider.publicEvents(producer, properties, objectMapper, store::workspaceOf);
    }

    @Bean
    public OwnerSubscriptions ownerSubscriptions(HarnessConnector harness,
            JdbcTransportConsumerStore store) {
        return new OwnerSubscriptions(harness, store);
    }

    @Bean(destroyMethod = "close")
    public TransportWakeActivator transportWakeActivator(
            JdbcTransportConsumerStore store, HarnessConnector harness,
            OwnerSubscriptions owners) {
        return new TransportWakeActivator(store, harness, owners::subscribe);
    }

    @Bean(destroyMethod = "close")
    public EventTransportConsumer eventTransportConsumer(
            TransportWakeActivator wakes, JdbcTransportConsumerStore store,
            MessageMaterializer materializer) {
        return new EventTransportConsumer(wakes, store, materializer);
    }

    /**
     * The owner lane: subscribed per Session by {@link OwnerSubscriptions},
     * never to a fixed LiteTopic.
     *
     * 日本語
     * 所有者用の経路。{@link OwnerSubscriptions} が Session ごとに購読し、固定の LiteTopic は購読しない。
     */
    @Bean(destroyMethod = "close")
    public EventSubscriptions eventTransportOwnerConsumer(RocketMqEventClients provider, ManagedAgentProperties properties,
            EventTransportConsumer listener, OwnerSubscriptions owners) throws Exception {
        return provider.owner(properties, listener, owners::bind);
    }

    /** The shared wake bootstrap lane: every node subscribes the one LiteTopic. （起動要求を共有する経路。すべてのノードが同じ 1 つの LiteTopic を購読する。） */
    @Bean(destroyMethod = "close")
    public EventSubscriptions eventTransportWakeBootstrapConsumer(RocketMqEventClients provider, ManagedAgentProperties properties,
            EventTransportConsumer listener) throws Exception { return provider.wake(properties, listener); }

    /**
     * Owner reconciliation runs on its own thread: it calls the broker, and
     * must never delay the one-thread default scheduler's recovery ticks.
     *
     * 日本語
     * 所有者の照合は Broker を呼び出すので専用スレッドで実行する。既定の単一スレッドのスケジューラーによる定期的な復旧処理を遅らせない。
     */
    @Bean(defaultCandidate = false)
    public ThreadPoolTaskScheduler eventTransportScheduler(
            ThreadPoolTaskSchedulerBuilder builder) {
        return builder.poolSize(1).threadNamePrefix("event-transport-")
                .build();
    }

    @Bean(destroyMethod = "cancel")
    public ScheduledFuture<?> eventTransportOwnerReconcileTask(
            @Qualifier("eventTransportScheduler")
                    ThreadPoolTaskScheduler eventTransportScheduler,
            OwnerSubscriptions owners,
            // Ensures the owner consumer is bound before the first tick.
            //
            // 日本語
            // 最初の定期処理の前に、所有者用のコンシューマーが紐付いていることを確実にする。
            @Qualifier("eventTransportOwnerConsumer")
                    EventSubscriptions ownerConsumer,
            ManagedAgentProperties properties) {
        return eventTransportScheduler.scheduleWithFixedDelay(owners::reconcile,
                properties.getEventTransport().getOwnerReconcileInterval());
    }

    // #13200 hardening: fail fast at startup on a broker that cannot serve
    // LiteTopics (needs RocketMQ 5.5.0+ with enableLmq), instead of silently
    // degrading to a classic topic. This probe subscribes and unsubscribes and
    // writes nothing; the send probe below writes one message. Building the
    // consumer also catches an unreachable or non-gRPC (classic 4.x) broker.
    //
    // 日本語
    // #13200 への対策。LiteTopics を提供できない Broker では従来の
    // トピックへ暗黙に切り替えず、起動時にエラーにする（enableLmq が有効な
    // RocketMQ 5.5.0 以降が必要）。このチェックでは購読と解除だけを行い、
    // 書き込まない。後続の送信チェックでメッセージを 1 件書き込む。コンシューマーの構築時には、
    // 接続不能または gRPC 非対応の Broker（従来の 4.x）も検出できる。

    // The subscription probe passes on a NORMAL topic too — a group binds to
    // a topic whatever its message type — and every envelope would then be
    // refused at send time. One synchronous send to the probe's own lite
    // topic is refused by a topic that is not LITE, so that misconfiguration
    // fails startup instead. Nothing consumes the probe lite topic beyond
    // the subscription probe's own brief subscribe, whose listener only
    // acknowledges; the broker expires it.
    //
    // 日本語
    // グループはメッセージタイプに関係なくトピックに紐付くため、
    // 購読チェックは NORMAL トピックでも成功する。しかしその場合、
    // 配信するエンベロープはすべて送信時に拒否される。チェック専用の
    // LiteTopic に 1 件を同期送信すれば、LITE 以外の
    // トピックではここで拒否され、設定の誤りで起動を失敗させられる。
    // チェック中の短い購読以外にこの LiteTopic を消費するものはない。
    // リスナーは受領通知だけを返し、期限が来たら Broker が失効させる。
}
