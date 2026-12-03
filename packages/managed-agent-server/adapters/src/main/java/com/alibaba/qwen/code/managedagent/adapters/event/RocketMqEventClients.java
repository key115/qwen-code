package com.alibaba.qwen.code.managedagent.adapters.event;

import com.alibaba.qwen.code.managedagent.contracts.event.EventMessageListener;
import com.alibaba.qwen.code.managedagent.contracts.event.EventSubscriptions;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.rocketmq.client.apis.ClientConfiguration;
import org.apache.rocketmq.client.apis.ClientException;
import org.apache.rocketmq.client.apis.ClientServiceProvider;
import org.apache.rocketmq.client.apis.consumer.ConsumeResult;
import org.apache.rocketmq.client.apis.consumer.LitePushConsumer;
import org.apache.rocketmq.client.apis.producer.Producer;
import org.apache.rocketmq.client.java.exception.ForbiddenException;
import org.apache.rocketmq.client.java.exception.InternalErrorException;
import org.apache.rocketmq.client.java.exception.LiteSubscriptionQuotaExceededException;
import org.apache.rocketmq.client.java.exception.LiteTopicQuotaExceededException;
import org.apache.rocketmq.client.java.exception.ProxyTimeoutException;
import org.apache.rocketmq.client.java.exception.TooManyRequestsException;
import org.apache.rocketmq.client.java.exception.UnauthorizedException;

import java.io.Closeable;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.Optional;
import java.util.function.BiFunction;
import java.util.function.Consumer;
// 【補足】このファイルの役割: イベント配信基盤（event transport）として使う RocketMQ の
// Producer / Consumer を生成するファクトリ。server/.../config/EventTransportConfiguration で Bean 化され、
// そこから次のメソッドが呼ばれる:
//   - producer(): 送信用 Producer を 1 つ作る（起動時に LiteTopic が使えるか事前検証する）
//   - journal() / publicEvents(): その Producer を共有する 2 つの送信経路（内部ジャーナル用と公開イベント用）
//   - owner(): セッション所有者用の Consumer。セッションごとに LiteTopic を動的に購読する
//   - wake(): 全ノード共通の起動要求（wake bootstrap）用 Consumer。固定の LiteTopic を 1 つ購読する
// LiteTopic は RocketMQ 5.5 以降の機能で、1 つの親トピックの下に軽量なサブトピックを大量に作れる
// （セッション単位の配信に使う）。Broker 側の事前設定が必要なため、起動時の検証で失敗したら
// 運用者向けに mqadmin コマンドを含むエラーメッセージを出して起動を止める。
public final class RocketMqEventClients {
    // 【補足】起動時の能力確認（capability probe）に使う LiteTopic 名。
    public static final String CAPABILITY_PROBE_LITE = "capability-probe";
    private final ClientServiceProvider provider;
    public RocketMqEventClients() { this(ClientServiceProvider.loadService()); }
    public RocketMqEventClients(ClientServiceProvider provider) { this.provider = provider; }
    // 【補足】Producer を外部に直接見せないためのラッパー。Bean の close で Producer の接続を閉じる。
    public static final class Publisher implements Closeable {
        private final Producer producer;
        private Publisher(Producer producer) { this.producer = producer; }
        @Override
        public void close() throws IOException { producer.close(); }
    }
    public LiteTopicEventTransport journal(Publisher publisher, ManagedAgentSettings properties) {
        var config = properties.getEventTransport();
        return new LiteTopicEventTransport(publisher.producer, provider, config.getTopic(), config.getWakeBootstrapLiteTopic());
    }
    public LiteTopicPublicEventTransport publicEvents(Publisher publisher, ManagedAgentSettings properties,
            ObjectMapper json, BiFunction<String, String, Optional<String>> workspaceOf) {
        return new LiteTopicPublicEventTransport(publisher.producer, provider, properties.getEventTransport().getTopic(), json, workspaceOf);
    }
    // 【補足】送信用 Producer を作る。手順:
    //   1. 受信側で LiteTopic を購読・解除できるか確認（verifyLiteTopicCapability）
    //   2. Producer を構築
    //   3. 実際に LiteTopic 付きメッセージを 1 件送れるか確認（verifyTopicAcceptsLiteMessages）
    //   失敗したら Producer を閉じてから例外を再送出する（接続リーク防止）。
    public Publisher producer(ManagedAgentSettings properties) throws ClientException {
        var config = properties.getEventTransport();
        ClientConfiguration clientConfig = clientConfiguration(config);
        verifyLiteTopicCapability(provider, clientConfig, config.getTopic(),
                config.getCapabilityProbeGroup());
        Producer producer = provider.newProducerBuilder()
                .setClientConfiguration(clientConfig)
                .setTopics(config.getTopic())
                .build();
        try {
            verifyTopicAcceptsLiteMessages(provider, producer,
                    config.getTopic());
        } catch (RuntimeException failure) {
            closeQuietly(producer, failure);
            throw failure;
        }
        return new Publisher(producer);
    }

    // 【補足】所有者用 Consumer。この時点では LiteTopic を購読せず、bind コールバックで
    // OwnerSubscriptions に購読操作の口を渡し、セッションごとの購読はそちらが後から行う。
    public EventSubscriptions owner(
            ManagedAgentSettings properties,
            EventMessageListener listener,
            Consumer<EventSubscriptions> bind)
            throws ClientException {
        var config = properties.getEventTransport();
        LitePushConsumer consumer = provider.newLitePushConsumerBuilder()
                .setClientConfiguration(clientConfiguration(config))
                .setConsumerGroup(config.getOwnerGroup())
                .bindTopic(config.getTopic())
                .setMessageListener(message -> RocketMqMessages.consume(listener, message))
                .build();
        bind.accept(RocketMqMessages.subscriptions(consumer));
        return RocketMqMessages.subscriptions(consumer);
    }

    // 【補足】wake bootstrap 用 Consumer。固定の LiteTopic を購読できなければ、
    // consumer group が LITE グループとして事前作成されていないのが原因なので、その作り方を含む例外を投げる。
    public EventSubscriptions wake(ManagedAgentSettings properties, EventMessageListener listener)
            throws ClientException {
        var config = properties.getEventTransport();
        LitePushConsumer consumer = provider.newLitePushConsumerBuilder()
                .setClientConfiguration(clientConfiguration(config))
                .setConsumerGroup(config.getWakeBootstrapGroup())
                .bindTopic(config.getTopic())
                .setMessageListener(message -> RocketMqMessages.consume(listener, message))
                .build();
        try {
            consumer.subscribeLite(config.getWakeBootstrapLiteTopic());
        } catch (ClientException | RuntimeException failure) {
            closeQuietly(consumer, failure);
            throw new IllegalStateException("the event-transport wake"
                    + " bootstrap group " + config.getWakeBootstrapGroup()
                    + " could not subscribe "
                    + config.getWakeBootstrapLiteTopic() + " on topic "
                    + config.getTopic() + ": pre-create it as a LITE group"
                    + " bound to the topic (mqadmin updateSubGroup -c"
                    + " <cluster> -g " + config.getWakeBootstrapGroup()
                    + " -o true --attributes +lite.bind.topic="
                    + config.getTopic() + ")", failure);
        }
        return RocketMqMessages.subscriptions(consumer);
    }
    private static ClientConfiguration clientConfiguration(
            ManagedAgentSettings.EventTransport config) {
        return ClientConfiguration.newBuilder()
                .setEndpoints(config.getEndpoints())
                .build();
    }

    // 【補足】後始末の close で起きた例外は、元の例外の suppressed に追加して握りつぶさず残す。
    private static void closeQuietly(Closeable closeable,
            Throwable failure) {
        try {
            closeable.close();
        } catch (Exception suppressed) {
            failure.addSuppressed(suppressed);
        }
    }

    // 【補足】試験用 Consumer で LiteTopic の購読・解除を試し、Broker が LiteTopic に対応しているか、
    // probe 用 group が LITE グループとして作成済みかを起動時に確認する（try-with-resources で必ず閉じる）。
    private static void verifyLiteTopicCapability(ClientServiceProvider provider,
            ClientConfiguration clientConfig, String topic, String group) {
        try (LitePushConsumer probe = provider.newLitePushConsumerBuilder()
                .setClientConfiguration(clientConfig)
                .setConsumerGroup(group)
                .bindTopic(topic)
                .setMessageListener(messageView -> ConsumeResult.SUCCESS)
                .build()) {
            probe.subscribeLite(CAPABILITY_PROBE_LITE);
            probe.unsubscribeLite(CAPABILITY_PROBE_LITE);
        } catch (Exception failure) {
            throw new IllegalStateException("the event-transport LiteTopic"
                    + " capability probe failed on topic " + topic + ": the"
                    + " broker must serve LiteTopics (RocketMQ 5.5.0+ with"
                    + " enableLmq) and the probe group " + group
                    + " must be pre-created as a LITE group bound to the topic"
                    + " (mqadmin updateSubGroup -c <cluster> -g " + group
                    + " -o true --attributes +lite.bind.topic=" + topic
                    + "); check qwen.managed-agent.event-transport.endpoints",
                    failure);
        }
    }

    // 【補足】空の JSON "{}" を LiteTopic 付きで 1 件送信し、トピックが LITE タイプとして作られているか確認する。
    // 例外の種類で原因を切り分け、運用者に正しい対処を案内する:
    //   - InternalError / ProxyTimeout → Broker 側の障害（ディスク・ストア・HA・経路）を確認
    //   - 流量制御 / クォータ / 認可エラー → Broker が意図的に拒否（クォータや ACL を確認）
    //   - その他 → トピックが LITE タイプでない（mqadmin updateTopic で作り直す）
    private static void verifyTopicAcceptsLiteMessages(
            ClientServiceProvider provider, Producer producer, String topic) {
        try {
            producer.send(provider.newMessageBuilder()
                    .setTopic(topic)
                    .setLiteTopic(CAPABILITY_PROBE_LITE)
                    .setKeys(CAPABILITY_PROBE_LITE)
                    .setBody("{}".getBytes(StandardCharsets.UTF_8))
                    .build());
        } catch (InternalErrorException | ProxyTimeoutException unavailable) {
            // The write failed below the topic's message type — a full disk,
            // a stopped or timed-out store, an HA failover, or a proxy that
            // never got an answer. 50400 proves only that the proxy answered,
            // so this must not claim the broker is reachable. These types are
            // siblings under ClientException, not parent and child, so naming
            // one leaves the others on the topic remedy. A type conflict
            // arrives as a BadRequestException instead; naming mqadmin here
            // would send an operator to reconfigure a correct topic.
            //
            // 日本語
            // 書き込みに失敗した層はトピックのメッセージタイプより下にある。ディスクの満杯、
            // ストアの停止・タイムアウト、HA のフェイルオーバー、上流から応答を
            // 得られないプロキシーなどが該当する。50400 はプロキシーが応答したこと
            // しか示さず、Broker に到達できたとは報告できない。これらの型は
            // ClientException を親とする兄弟型なので、どれか 1
            // つだけを扱うと残りにはトピックの設定変更を案内してしまう。
            // タイプの競合なら BadRequestException になる。
            // ここで mqadmin を案内すると運用者に正しいトピックを再設定させることになる。
            throw new IllegalStateException("the event-transport broker"
                    + " could not write the probe message to topic " + topic
                    + ": check the broker's disk space, message store and HA"
                    + " state, and the proxy-to-broker path, not the topic's"
                    + " message type", unavailable);
        } catch (TooManyRequestsException | LiteTopicQuotaExceededException
                | LiteSubscriptionQuotaExceededException
                | UnauthorizedException | ForbiddenException refused) {
            // Flow control, lite-topic quota and ACL refusals are the broker
            // saying no for its own reasons, so mqadmin updateTopic would be
            // a no-op. 42901 is the sharpest case: the probe's lite topic
            // already exists, and an exhausted quota is not a missing one.
            //
            // 日本語
            // フロー制御、LiteTopic のクォータ、ACL による拒否はいずれも
            // Broker 自身の制限によるもので、mqadmin updateTopic では
            // 解消しない。特に 42901 では、チェック用の LiteTopic は
            // すでに存在する。クォータの枯渇とトピックの不在を区別する。
            throw new IllegalStateException("the event-transport broker"
                    + " answered and refused the probe message to topic "
                    + topic + ": check the broker's quota, flow control and"
                    + " ACL state, not the topic's message type", refused);
        } catch (ClientException | RuntimeException failure) {
            throw new IllegalStateException("the event-transport topic "
                    + topic + " refused a LiteTopic message: create it as a"
                    + " LITE topic (mqadmin updateTopic -c <cluster> -t "
                    + topic + " -a +message.type=LITE)", failure);
        }
    }
}
