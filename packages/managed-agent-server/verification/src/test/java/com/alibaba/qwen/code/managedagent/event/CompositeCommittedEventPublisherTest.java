package com.alibaba.qwen.code.managedagent.event;

import ch.qos.logback.classic.spi.ILoggingEvent;
import ch.qos.logback.core.read.ListAppender;
import com.alibaba.qwen.code.managedagent.contracts.event.CommittedEventPublisher;
import com.alibaba.qwen.code.managedagent.contracts.event.EventTransport;
import com.alibaba.qwen.code.managedagent.model.StoreModels.EventRecord;
import com.alibaba.qwen.code.managedagent.session.SessionEventHub;
import org.junit.jupiter.api.Test;
import org.slf4j.LoggerFactory;
import org.springframework.boot.test.context.runner.ApplicationContextRunner;

import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.atomic.AtomicBoolean;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatCode;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

// 【補足】このファイルの役割: CompositeCommittedEventPublisher（event パッケージ）のテスト。
// DB にコミット済みのセッションイベントを配信する CommittedEventPublisher の実装で、配信先は 2 種類:
//   1. SessionEventHub: 同じプロセス内で SSE 等を待っている購読者へ届けるインメモリのハブ（必須・最初に実行）
//   2. EventTransport: MQ など外部への転送（0 個以上・Spring に登録された Bean を注入順に実行）
// 方針は「ハブの失敗は呼び出し元へ伝える（ローカル配信は落とせない）」
// 「外部転送の RuntimeException はログに残して握りつぶし、他の転送やハブ配信を妨げない（ベストエフォート）」。
class CompositeCommittedEventPublisherTest {
    // 【補足】転送先が無い既定構成では、イベントがそのままハブの購読者に届くことを検証する。
    // subscription.await(0, 10ms) はシーケンス 0 より後のイベントを最大 10ms 待って受け取る。
    @Test
    void defaultCompositionDeliversToTheHubVerbatim() throws Exception {
        SessionEventHub hub = new SessionEventHub();
        CompositeCommittedEventPublisher publisher =
                new CompositeCommittedEventPublisher(hub, List.of());
        try (SessionEventHub.Subscription subscription = hub.subscribe(
                "tenant", "session")) {
            publisher.publish(List.of(event(1), event(2)));

            SessionEventHub.Delivery delivery = subscription.await(0,
                    Duration.ofMillis(10));

            assertThat(delivery.overflowed()).isFalse();
            assertThat(delivery.events()).extracting(EventRecord::sequence)
                    .containsExactly(1L, 2L);
        }
    }

    // 【補足】ハブへの配信が外部転送より先に行われることを、呼び出し順を記録して検証する。
    // ハブを匿名サブクラスで上書きして呼び出しを記録している（Mockito の spy の代わり）。
    @Test
    void hubRunsBeforeTransports() {
        List<String> calls = new CopyOnWriteArrayList<>();
        SessionEventHub hub = new SessionEventHub() {
            @Override
            public void publish(List<EventRecord> events) {
                calls.add("hub");
                super.publish(events);
            }
        };
        EventTransport transport = events -> calls.add("transport");
        CompositeCommittedEventPublisher publisher =
                new CompositeCommittedEventPublisher(hub,
                        List.of(transport));

        publisher.publish(List.of(event(1)));

        assertThat(calls).containsExactly("hub", "transport");
    }

    // 【補足】ある転送が例外（ブローカー停止など）を投げても、publish は例外を投げず、後続の転送にも届くことを検証する。
    @Test
    void aThrowingTransportNeitherPropagatesNorBlocksOthers() {
        SessionEventHub hub = new SessionEventHub();
        List<Long> received = new CopyOnWriteArrayList<>();
        EventTransport failing = events -> {
            throw new IllegalStateException("broker down");
        };
        EventTransport recording = events -> events.forEach(
                event -> received.add(event.sequence()));
        CompositeCommittedEventPublisher publisher =
                new CompositeCommittedEventPublisher(hub,
                        List.of(failing, recording));

        assertThatCode(() -> publisher.publish(List.of(event(1))))
                .doesNotThrowAnyException();
        assertThat(received).containsExactly(1L);
    }

    // 【補足】転送が失敗しても、ハブの購読者へのイベント配信は欠けずに完了していることを検証する。
    @Test
    void aThrowingTransportStillLeavesHubDeliveryIntact() throws Exception {
        SessionEventHub hub = new SessionEventHub();
        EventTransport failing = events -> {
            throw new IllegalStateException("broker down");
        };
        CompositeCommittedEventPublisher publisher =
                new CompositeCommittedEventPublisher(hub, List.of(failing));
        try (SessionEventHub.Subscription subscription = hub.subscribe(
                "tenant", "session")) {
            publisher.publish(List.of(event(1)));

            SessionEventHub.Delivery delivery = subscription.await(0,
                    Duration.ofMillis(10));

            assertThat(delivery.overflowed()).isFalse();
            assertThat(delivery.events()).extracting(EventRecord::sequence)
                    .containsExactly(1L);
        }
    }

    // 【補足】ハブが失敗した場合は例外がそのまま呼び出し元に伝わり、外部転送は実行されないことを検証する。
    @Test
    void hubFailurePropagatesAndSkipsTransports() {
        SessionEventHub hub = new SessionEventHub() {
            @Override
            public void publish(List<EventRecord> events) {
                throw new IllegalStateException("hub failed");
            }
        };
        AtomicBoolean transportCalled = new AtomicBoolean();
        EventTransport recording = events -> transportCalled.set(true);
        CompositeCommittedEventPublisher publisher =
                new CompositeCommittedEventPublisher(hub,
                        List.of(recording));

        assertThatThrownBy(() -> publisher.publish(List.of(event(1))))
                .isInstanceOf(IllegalStateException.class)
                .hasMessage("hub failed");
        assertThat(transportCalled).isFalse();
    }

    // 【補足】握りつぶすのは RuntimeException だけで、Error（ここでは AssertionError）は伝播することを検証する。
    // Error は OutOfMemoryError のような深刻な問題を表すので、隠してはいけないため。
    @Test
    void transportErrorIsNotIsolated() {
        SessionEventHub hub = new SessionEventHub();
        EventTransport failing = events -> {
            throw new AssertionError("not a RuntimeException");
        };
        CompositeCommittedEventPublisher publisher =
                new CompositeCommittedEventPublisher(hub, List.of(failing));

        assertThatThrownBy(() -> publisher.publish(List.of(event(1))))
                .isInstanceOf(AssertionError.class);
    }

    // 【補足】空のイベントリストでは何もしない（転送も呼ばない）ことを検証する。
    @Test
    void emptyListIsANoOp() {
        SessionEventHub hub = new SessionEventHub();
        AtomicBoolean transportCalled = new AtomicBoolean();
        EventTransport recording = events -> transportCalled.set(true);
        CompositeCommittedEventPublisher publisher =
                new CompositeCommittedEventPublisher(hub,
                        List.of(recording));

        publisher.publish(List.of());

        assertThat(transportCalled).isFalse();
    }

    // 【補足】複数の転送は注入されたリストの順に呼ばれることを検証する。
    @Test
    void transportsRunInInjectionOrder() {
        SessionEventHub hub = new SessionEventHub();
        List<String> calls = new CopyOnWriteArrayList<>();
        EventTransport first = events -> calls.add("first");
        EventTransport second = events -> calls.add("second");
        CompositeCommittedEventPublisher publisher =
                new CompositeCommittedEventPublisher(hub,
                        List.of(first, second));

        publisher.publish(List.of(event(1)));

        assertThat(calls).containsExactly("first", "second");
    }

    // 【補足】転送にはバッチ（複数イベント）が分割・並べ替えされずにそのまま 1 回で渡されることを検証する。
    @Test
    void transportsReceiveTheWholeBatchUnchanged() {
        SessionEventHub hub = new SessionEventHub();
        List<EventRecord> received = new CopyOnWriteArrayList<>();
        EventTransport recording = received::addAll;
        CompositeCommittedEventPublisher publisher =
                new CompositeCommittedEventPublisher(hub,
                        List.of(recording));

        publisher.publish(List.of(event(1), event(2)));

        assertThat(received).extracting(EventRecord::sequence)
                .containsExactly(1L, 2L);
    }

    // 【補足】転送失敗でバッチを落としたとき、ログが 1 行だけ出て、テナント・セッション・先頭/末尾のシーケンス番号を
    // 含むことを検証する（運用者が欠落したイベント範囲を特定できるように）。
    // Logback の ListAppender をロガーに一時的に付けて、出力されたログをメモリ上で捕まえている。
    @Test
    void droppedBatchLogCarriesSessionIdentity() {
        SessionEventHub hub = new SessionEventHub();
        EventTransport failing = events -> {
            throw new IllegalStateException("broker down");
        };
        CompositeCommittedEventPublisher publisher =
                new CompositeCommittedEventPublisher(hub, List.of(failing));
        ch.qos.logback.classic.Logger logger =
                (ch.qos.logback.classic.Logger) LoggerFactory.getLogger(
                        CompositeCommittedEventPublisher.class);
        ListAppender<ILoggingEvent> logged = new ListAppender<>();
        logged.start();
        logger.addAppender(logged);
        try {
            publisher.publish(List.of(event(11), event(12), event(13)));
        } finally {
            logger.detachAppender(logged);
        }

        assertThat(logged.list).hasSize(1);
        assertThat(logged.list.get(0).getFormattedMessage())
                .contains("tenant=tenant").contains("session=session")
                .contains("firstSequence=11").contains("lastSequence=13");
    }

    // 【補足】Spring コンテナ上で、登録された EventTransport Bean が自動的にコンポジットへ注入され、
    // CommittedEventPublisher 型の Bean がこのコンポジット 1 つだけになることを検証する。
    @Test
    void containerCollectsTransportBeansIntoTheComposite() {
        List<EventRecord> received = new CopyOnWriteArrayList<>();
        new ApplicationContextRunner()
                .withBean(SessionEventHub.class)
                .withBean(EventTransport.class, () -> received::addAll)
                .withBean(CompositeCommittedEventPublisher.class)
                .run(context -> {
                    assertThat(context).hasNotFailed();
                    assertThat(context).hasSingleBean(
                            CommittedEventPublisher.class);
                    CommittedEventPublisher bean =
                            context.getBean(CommittedEventPublisher.class);
                    assertThat(bean).isInstanceOf(
                            CompositeCommittedEventPublisher.class);
                    bean.publish(List.of(event(1), event(2)));
                    assertThat(received)
                            .extracting(EventRecord::sequence)
                            .containsExactly(1L, 2L);
                });
    }

    // 【補足】テナント "tenant"・セッション "session" の、指定シーケンス番号を持つダミーイベントを作るヘルパー。
    private static EventRecord event(long sequence) {
        return new EventRecord("tenant", "session", sequence,
                "event-" + sequence, "turn", "type", Map.of(), false,
                "source-" + sequence, 1);
    }
}
