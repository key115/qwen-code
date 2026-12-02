package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.model.StoreModels.EventRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionKey;
import org.junit.jupiter.api.Test;

import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

import static org.assertj.core.api.Assertions.assertThat;

class SessionEventHubTest {
    @Test
    void returnsCommittedEventsInSequenceOrder() throws Exception {
        SessionEventHub hub = new SessionEventHub();
        try (SessionEventHub.Subscription subscription = hub.subscribe(
                "tenant", "session")) {
            hub.publish(List.of(event(2)));
            hub.publish(List.of(event(1)));

            SessionEventHub.Delivery delivery = subscription.await(0,
                    Duration.ofMillis(10));

            assertThat(delivery.overflowed()).isFalse();
            assertThat(delivery.events()).extracting(EventRecord::sequence)
                    .containsExactly(1L, 2L);
        }
    }

    @Test
    void requestsDurableReplayWhenASequenceIsMissing() throws Exception {
        SessionEventHub hub = new SessionEventHub();
        try (SessionEventHub.Subscription subscription = hub.subscribe(
                "tenant", "session")) {
            hub.publish(List.of(event(2)));

            SessionEventHub.Delivery delivery = subscription.await(0,
                    Duration.ofMillis(10));

            assertThat(delivery.overflowed()).isTrue();
            assertThat(delivery.events()).isEmpty();
        }
    }

    @Test
    void evictsBeyondCapacityAndSignalsOverflowBelowTheWatermark()
            throws Exception {
        SessionEventHub hub = new SessionEventHub();
        try (SessionEventHub.Subscription subscription = hub.subscribe(
                "tenant", "session")) {
            for (long base = 1; base <= 600; base += 100) {
                List<EventRecord> batch = new java.util.ArrayList<>();
                for (long sequence = base; sequence < base + 100;
                        sequence++) {
                    batch.add(event(sequence));
                }
                hub.publish(batch);
            }

            // 600 published over CAPACITY 512: a subscriber behind the
            // watermark learns it overflowed instead of stalling forever.
            // CAPACITY 512 に対して600件を公開する。ウォーターマークより後れた購読者にはオーバーフローが
            // 通知され、永久に待ち続けることはない。
            SessionEventHub.Delivery overflow = subscription.await(0,
                    Duration.ofMillis(10));
            assertThat(overflow.overflowed()).isTrue();
            assertThat(overflow.events()).isEmpty();

            // At the watermark the surviving region stays contiguous.
            // ウォーターマークの位置からは、残っている範囲が連続している。
            SessionEventHub.Delivery surviving = subscription.await(88,
                    Duration.ofMillis(10));
            assertThat(surviving.overflowed()).isFalse();
            assertThat(surviving.events()).extracting(EventRecord::sequence)
                    .containsExactlyElementsOf(
                            java.util.stream.LongStream.rangeClosed(89, 600)
                                    .boxed().toList());

            // One below the watermark: pins CAPACITY from above too, so a
            // ring grown to 513 can no longer keep this green.
            // ウォーターマークの1つ手前を確認し、CAPACITY の上限側も検証する。リングを513に広げるとこの
            // 検査は通らない。
            SessionEventHub.Delivery justBelow = subscription.await(87,
                    Duration.ofMillis(10));
            assertThat(justBelow.overflowed()).isTrue();
        }
    }

    @Test
    void bufferIsEvictedWhenTheLastSubscriberCloses() throws Exception {
        SessionEventHub hub = new SessionEventHub();
        SessionEventHub.Subscription first = hub.subscribe("tenant",
                "session");
        hub.publish(List.of(event(1)));
        first.close();

        // A fresh subscription, not the closed handle: await short-circuits
        // on a closed Subscription, which is indistinguishable from an
        // evicted buffer. A leaked buffer would hand the stale event to the
        // new subscriber; an evicted one starts empty.
        // 閉じたハンドルでなく新しい購読で確認する。閉じた Subscription の await は直ちに戻り、
        // バッファが破棄された場合と区別できない。残存バッファなら古いイベントを新しい購読者に渡すが、
        // 破棄済みなら空から始まる。
        try (SessionEventHub.Subscription second = hub.subscribe("tenant",
                "session")) {
            SessionEventHub.Delivery delivery = second.await(0,
                    Duration.ofMillis(10));

            assertThat(delivery.events()).isEmpty();
            assertThat(delivery.overflowed()).isFalse();
        }
    }

    @Test
    void closingOneOfTwoSubscribersKeepsTheBuffer() throws Exception {
        SessionEventHub hub = new SessionEventHub();
        SessionEventHub.Subscription first = hub.subscribe("tenant",
                "session");
        SessionEventHub.Subscription second = hub.subscribe("tenant",
                "session");
        first.close();
        hub.publish(List.of(event(1)));

        // The surviving subscriber must still receive events published
        // after the other reference closed: a premature eviction would
        // leave it parked on an orphaned buffer that publish can no
        // longer reach.
        // もう一方の参照を閉じた後に公開したイベントも、残った購読者は受け取れなければならない。
        // 早過ぎる破棄が起きると、publish が到達できない取り残されたバッファで待つことになる。
        SessionEventHub.Delivery delivery = second.await(0,
                Duration.ofMillis(10));

        assertThat(delivery.overflowed()).isFalse();
        assertThat(delivery.events()).extracting(EventRecord::sequence)
                .containsExactly(1L);

        second.close();

        // With the last reference gone the buffer is evicted, observable
        // only through a fresh subscription: it starts empty rather than
        // replaying the stale event.
        // 最後の参照がなくなるとバッファは破棄される。これは新しく購読したとき、古いイベントが再生されず
        // 空から始まることでのみ確認できる。
        try (SessionEventHub.Subscription third = hub.subscribe("tenant",
                "session")) {
            SessionEventHub.Delivery afterEviction = third.await(0,
                    Duration.ofMillis(10));

            assertThat(afterEviction.events()).isEmpty();
            assertThat(afterEviction.overflowed()).isFalse();
        }
    }

    @Test
    void closingTheSameSubscriberTwiceKeepsTheBufferForTheOther()
            throws Exception {
        SessionEventHub hub = new SessionEventHub();
        SessionEventHub.Subscription first = hub.subscribe("tenant",
                "session");
        SessionEventHub.Subscription second = hub.subscribe("tenant",
                "session");
        first.close();
        first.close();
        hub.publish(List.of(event(1)));

        // Observe through the surviving subscriber, never the closed
        // handle: await on a closed Subscription short-circuits to an
        // empty Delivery, indistinguishable from an evicted buffer.
        // Without the idempotency guard in Subscription.close() the second
        // close decrements references to zero and evicts the buffer while
        // second is still subscribed, so publish silently no-ops on it.
        // 閉じたハンドルの await は空の Delivery を即座に返し、バッファ破棄と区別できないため、
        // 残った購読者を通じて確認する。Subscription.close() が冪等でなければ、2回目の close で参照数が0
        // になり、second がまだ購読しているバッファを捨ててしまい、公開しても何も届かなくなる。
        SessionEventHub.Delivery delivery = second.await(0,
                Duration.ofMillis(10));

        assertThat(delivery.overflowed()).isFalse();
        assertThat(delivery.events()).extracting(EventRecord::sequence)
                .containsExactly(1L);

        second.close();
    }

    @Test
    void publishWakesEveryParkedSubscriber() throws Exception {
        SessionEventHub hub = new SessionEventHub();
        try (SessionEventHub.Subscription first = hub.subscribe("tenant",
                "session");
                SessionEventHub.Subscription second = hub.subscribe(
                        "tenant", "session");
                ExecutorService waiters = Executors
                        .newVirtualThreadPerTaskExecutor()) {
            Future<SessionEventHub.Delivery> firstDelivery = waiters.submit(
                    () -> first.await(0, Duration.ofSeconds(30)));
            Future<SessionEventHub.Delivery> secondDelivery = waiters.submit(
                    () -> second.await(0, Duration.ofSeconds(30)));
            // Let both waiters park inside await before publishing.
            // 公開前に両方の待機者が await 内で待機するようにする。
            Thread.sleep(500);

            hub.publish(List.of(event(1)));

            // A signal() in place of signalAll() would wake one waiter
            // and leave the other parked until its 30 s timeout.
            // signalAll() を signal() にすると片方だけが起き、もう一方は30秒のタイムアウトまで待ち続ける。
            SessionEventHub.Delivery firstResult = firstDelivery.get(1,
                    TimeUnit.SECONDS);
            SessionEventHub.Delivery secondResult = secondDelivery.get(1,
                    TimeUnit.SECONDS);

            assertThat(firstResult.overflowed()).isFalse();
            assertThat(firstResult.events())
                    .extracting(EventRecord::sequence).containsExactly(1L);
            assertThat(secondResult.overflowed()).isFalse();
            assertThat(secondResult.events())
                    .extracting(EventRecord::sequence).containsExactly(1L);
        }
    }

    @Test
    void awaitPropagatesInterruptionLikeObjectWait() throws Exception {
        SessionEventHub hub = new SessionEventHub();
        try (SessionEventHub.Subscription subscription = hub.subscribe(
                "tenant", "session")) {
            AtomicBoolean interrupted = new AtomicBoolean();
            Thread waiter = Thread.ofVirtual().start(() -> {
                try {
                    subscription.await(0, Duration.ofMinutes(5));
                } catch (InterruptedException expected) {
                    interrupted.set(true);
                    Thread.currentThread().interrupt();
                }
            });
            // Let the waiter park inside await before interrupting it.
            // 割り込む前に、待機者が await 内で待機するようにする。
            Thread.sleep(500);
            waiter.interrupt();
            waiter.join(10_000);

            assertThat(waiter.isAlive()).isFalse();
            assertThat(interrupted).isTrue();
        }
    }

    @Test
    void anotherInstancesCommitWakesAWaitingSubscriberToReadTheStore() throws Exception {
        SessionEventHub hub = new SessionEventHub();
        try (SessionEventHub.Subscription subscription = hub.subscribe(
                "tenant", "session");
                ExecutorService waiters = Executors
                        .newVirtualThreadPerTaskExecutor()) {
            Future<SessionEventHub.Delivery> delivery = waiters.submit(
                    () -> subscription.await(0, Duration.ofSeconds(30)));
            // Let the waiter park inside await before the notice.
            // 通知前に、待機者が await 内で待機するようにする。
            Thread.sleep(500);

            hub.notifyCommitted(new SessionKey("tenant", "session"), 3);

            SessionEventHub.Delivery result = delivery.get(1, TimeUnit.SECONDS);
            assertThat(result.overflowed()).isTrue();
            assertThat(result.events()).isEmpty();
        }
    }

    @Test
    void aNoticeBeforeAwaitIsReadOnceAndNotLost() throws Exception {
        SessionEventHub hub = new SessionEventHub();
        try (SessionEventHub.Subscription subscription = hub.subscribe(
                "tenant", "session")) {
            // The stream was busy sending when the notice came, so its next
            // await must still see it, and only once.
            // 通知が来た時点でストリームは送信中だった。したがって次の await がその通知をちょうど1回
            // 受け取る必要がある。
            hub.notifyCommitted(new SessionKey("tenant", "session"), 3);

            assertThat(subscription.await(0, Duration.ofMillis(10)).overflowed())
                    .isTrue();
            SessionEventHub.Delivery next = subscription.await(3, Duration.ofMillis(10));
            assertThat(next.overflowed()).isFalse();
            assertThat(next.events()).isEmpty();
        }
    }

    @Test
    void aNoticeForEventsTheHubAlreadyHoldsIsIgnored() throws Exception {
        SessionEventHub hub = new SessionEventHub();
        try (SessionEventHub.Subscription subscription = hub.subscribe(
                "tenant", "session")) {
            hub.publish(List.of(event(1), event(2)));
            hub.notifyCommitted(new SessionKey("tenant", "session"), 2);

            SessionEventHub.Delivery delivery = subscription.await(0, Duration.ofMillis(10));
            assertThat(delivery.overflowed()).isFalse();
            assertThat(delivery.events()).extracting(EventRecord::sequence)
                    .containsExactly(1L, 2L);
        }
    }

    @Test
    void listsOnlySessionsWithAnOpenSubscription() {
        SessionEventHub hub = new SessionEventHub();
        SessionEventHub.Subscription open = hub.subscribe("tenant", "open");
        hub.subscribe("tenant", "closed").close();

        assertThat(hub.subscribedSessions())
                .containsExactly(new SessionKey("tenant", "open"));
        open.close();
        assertThat(hub.subscribedSessions()).isEmpty();
        // A notice for a Session nobody here follows is a no-op.
        // このインスタンスに購読者がいないセッションへの通知は何もしない。
        hub.notifyCommitted(new SessionKey("tenant", "open"), 1);
    }

    private static EventRecord event(long sequence) {
        return new EventRecord("tenant", "session", sequence,
                "event-" + sequence, "turn", "type", Map.of(), false,
                "source-" + sequence, 1);
    }
}
