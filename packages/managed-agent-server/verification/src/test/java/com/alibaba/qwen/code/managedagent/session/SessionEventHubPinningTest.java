package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.model.StoreModels.EventRecord;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;

import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.junit.jupiter.api.Assumptions.assumeTrue;

// Scale witness for JDK 21 virtual-thread carrier exhaustion in the
// hosted-SSE fan-out — the same pinning class as #13388, but not the
// wedge recorded at https://github.com/QwenLM/qwen-code/issues/13333,
// whose repro observes events by REST polling and never subscribes.
// Here every SSE
// subscriber parks in SessionEventHub.Subscription.await on a virtual
// thread (ManagedEventStreamService runs on the server's
// newVirtualThreadPerTaskExecutor). If SessionBuffer.await holds a
// monitor across Object.wait, each parked subscriber pins its carrier
// on JDK 21; the scheduler compensates only up to its maxPoolSize
// (256 by default), so 300 idle subscribers exhaust every carrier the
// pool may ever create and no other virtual thread in the process runs
// again. The witness parks 300 subscribers with the publish that would
// release them latched away, proves an unrelated virtual-thread probe
// still completes, and only then lets a few Turn batches publish and
// settle. A Condition await unmounts instead of pinning, so 300 parked
// subscribers hold no carriers at all. On JDK 24+ (JEP 491) monitors
// no longer pin, so the behavior-level assertion holds there
// regardless of the locking shape; the discriminative power lives on
// JDK 21.
//
// 日本語
// ホスト型 SSE（Server-Sent Events）のファンアウト（1 つのイベントを多数の購読者へ配る処理）で、JDK 21 の
// 仮想スレッド（virtual thread）のキャリアスレッド（carrier thread）が枯渇する問題を、規模を再現して確かめる
// テスト（scale witness）。#13388 と同じ「ピン留め（pinning）」の問題だが、
// https://github.com/QwenLM/qwen-code/issues/13333 に記録された停止とは別物である（あちらの再現は REST の
// ポーリングでイベントを見ており、購読はしていない）。
// ここでは SSE の各購読者が、仮想スレッド上で SessionEventHub.Subscription.await に入って待機する
// （ManagedEventStreamService はサーバーの newVirtualThreadPerTaskExecutor 上で動く）。もし SessionBuffer.await が
// Object.wait の間もモニター（synchronized のロック）を保持していると、JDK 21 では待機中の購読者それぞれが
// キャリアをピン留めする。スケジューラーは maxPoolSize（既定 256）までしかキャリアを補充しないので、
// 300 の待機購読者がプールの作れるキャリアをすべて使い切り、プロセス内の他の仮想スレッドが二度と動かなくなる。
// このテストは、購読者を解放する公開（publish）をラッチで止めたまま 300 購読者を待機させ、無関係な仮想スレッドの
// 検査（probe）がそれでも完了することを確かめてから、ようやく数回分のターンのバッチを公開して決着させる。
// Condition の await ならピン留めせずにアンマウント（キャリアから外れる）するので、300 購読者が待機していても
// キャリアを 1 つも占有しない。JDK 24 以降（JEP 491）ではモニターでもピン留めしなくなるため、ロックの実装形に
// かかわらずこの振る舞いレベルの検証は通る。問題を判別できるのは JDK 21 上で実行したときである。
class SessionEventHubPinningTest {
    // At or past the scheduler's maxPoolSize (256 by default): with a
    // pin-capable shape the parked subscribers hold every carrier the
    // pool may create, so the probe — one virtual thread beyond
    // SUBSCRIBERS — starves deterministically.
    //
    // 日本語
    // スケジューラーの maxPoolSize（既定 256）以上にする。ピン留めしうる実装だと、待機中の購読者がプールの作れる
    // すべてのキャリアを占有するので、SUBSCRIBERS より 1 つ多い仮想スレッドである probe は確実に飢餓状態になる。
    private static final int SUBSCRIBERS = 300;
    private static final int ROUNDS = 3;
    // Never reached in a run: the publish latch, not the timeout, wakes
    // every waiter (pinned by publishWakesEveryParkedSubscriber in
    // SessionEventHubTest). Bounded well under the test timeout as a
    // last resort.
    // 実際の実行ではこの時間制限には達しない。全待機者を起こすのは公開用ラッチであり、
    // SessionEventHubTest の publishWakesEveryParkedSubscriber で検証している。最後の手段として、
    // テスト全体のタイムアウトより十分短い上限を設ける。
    private static final Duration AWAIT_TIMEOUT = Duration.ofMinutes(1);

    // 【補足】@Timeout(120) は JUnit 5 の時間制限（秒）。キャリアが枯渇してテストが止まっても CI 全体を巻き込まないための保険。
    // assumeTrue は前提条件が満たされないとき（maxPoolSize が 300 を超える設定）にテストを「スキップ」扱いにする。
    // 処理の流れ:
    //   1. 同じ Session に 300 個の購読を作り、それぞれを仮想スレッドで await させる（ROUNDS=3 回分のイベントを待つ）
    //   2. 2 秒待って全員が待機に入った後、10ms スリープを 200 回繰り返す probe 仮想スレッドを走らせ、30 秒以内に終わるか見る
    //   3. finally で 3 件のイベントを公開して全購読者を起こし、購読を閉じる（失敗時もスレッドを残さない）
    //   4. 全購読者の完了・オーバーフローや割り込みなし・probe の完了をそれぞれ検証する
    @Test
    @Timeout(120)
    void parkedSubscribersMustNotStarveOtherVirtualThreads()
            throws Exception {
        assumeTrue(Integer.getInteger("jdk.virtualThreadScheduler.maxPoolSize",
                        256) <= SUBSCRIBERS,
                "jdk.virtualThreadScheduler.maxPoolSize is above "
                        + SUBSCRIBERS
                        + "; a pin-capable shape would still have a"
                        + " carrier for the probe");
        SessionEventHub hub = new SessionEventHub();
        int carriers = Integer.getInteger("jdk.virtualThreadScheduler.parallelism",
                Runtime.getRuntime().availableProcessors());
        List<SessionEventHub.Subscription> subscriptions =
                new ArrayList<>();
        for (int index = 0; index < SUBSCRIBERS; index++) {
            subscriptions.add(hub.subscribe("tenant", "session"));
        }
        CountDownLatch arrived = new CountDownLatch(SUBSCRIBERS);
        CountDownLatch done = new CountDownLatch(SUBSCRIBERS);
        AtomicInteger failures = new AtomicInteger();
        AtomicInteger probeProgress = new AtomicInteger();
        List<Thread> waiters = new ArrayList<>();
        for (SessionEventHub.Subscription subscription : subscriptions) {
            waiters.add(Thread.ofVirtual().start(() -> {
                try {
                    arrived.countDown();
                    long sequence = 0;
                    while (sequence < ROUNDS) {
                        SessionEventHub.Delivery delivery = subscription
                                .await(sequence, AWAIT_TIMEOUT);
                        if (delivery.overflowed()) {
                            failures.incrementAndGet();
                            return;
                        }
                        // An empty delivery is a spurious wake or a
                        // timeout: await the same position again.
                        // 空の配送結果は理由のない起床かタイムアウトである。同じ位置でもう一度待つ。
                        if (!delivery.events().isEmpty()) {
                            sequence = delivery.events()
                                    .get(delivery.events().size() - 1)
                                    .sequence();
                        }
                    }
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                    failures.incrementAndGet();
                } finally {
                    done.countDown();
                }
            }));
        }
        boolean probeFinished = false;
        boolean turnsSettled = false;
        try {
            // Best effort: on a pinning runtime the tail of the waiter
            // queue only runs once the publishes below free carriers.
            // 可能な範囲で確認する。キャリアが固定されるランタイムでは、以下の公開でキャリアが解放されて
            // 初めて待機キューの末尾まで実行される。
            arrived.await(30, TimeUnit.SECONDS);
            // Let every scheduled waiter reach the parked await(); on a
            // pinning runtime that is when each carrier is captured.
            // スケジュール済みの待機スレッドがすべて await() で待機に入るまで待つ。ピン留めするランタイムでは、
            // この時点で各キャリアが占有される。
            Thread.sleep(2000);
            // A sleeping probe must be scheduled again and again, not
            // once: one leaked slot cannot carry it to 200 ticks.
            // スリープする検査用タスクは1回だけでなく繰り返しスケジュールされる必要がある。
            // 偶然空いた枠が1つあるだけでは200回の定期実行に到達できない。
            Thread probe = Thread.ofVirtual().start(() -> {
                for (int tick = 0; tick < 200; tick++) {
                    probeProgress.incrementAndGet();
                    try {
                        Thread.sleep(10);
                    } catch (InterruptedException interrupted) {
                        Thread.currentThread().interrupt();
                        return;
                    }
                }
            });
            probe.join(30_000);
            probeFinished = !probe.isAlive() && probeProgress.get() >= 200;
        } finally {
            // Open the publish latch: three Turn batches commit and every
            // subscriber must settle, on either locking shape.
            // 公開用のラッチを開く。ロックの方式にかかわらず、ターンのバッチ3つがコミットされ、全購読者の
            // 待機が完了する必要がある。
            for (long sequence = 1; sequence <= ROUNDS; sequence++) {
                hub.publish(List.of(event(sequence)));
            }
            turnsSettled = done.await(60, TimeUnit.SECONDS);
            for (SessionEventHub.Subscription subscription
                    : subscriptions) {
                subscription.close();
            }
            for (Thread waiter : waiters) {
                waiter.join(10_000);
            }
        }
        assertTrue(turnsSettled, "subscribers failed to settle "
                + ROUNDS + " Turn batches within 60 s");
        assertTrue(failures.get() == 0,
                "subscribers saw overflow or interruption (failures="
                        + failures.get() + ")");
        assertTrue(probeFinished,
                "virtual-thread probe starved within 30 s of "
                        + SUBSCRIBERS + " subscribers parked in"
                        + " SessionEventHub.await on " + carriers
                        + " carriers (progress=" + probeProgress.get()
                        + ") — Object.wait pinned every carrier");
    }

    private static EventRecord event(long sequence) {
        return new EventRecord("tenant", "session", sequence,
                "event-" + sequence, "turn", "type", Map.of(), false,
                "source-" + sequence, 1);
    }
}
