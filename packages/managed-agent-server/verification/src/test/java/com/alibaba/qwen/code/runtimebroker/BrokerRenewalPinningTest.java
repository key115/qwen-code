package com.alibaba.qwen.code.runtimebroker;

import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerService;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;

import java.net.URI;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.jupiter.api.Assertions.assertTrue;

// Witness for the BindingRenewal half of #13388: the packaged
// stack measured in #13365 pinned its carriers at
// BindingRenewal.persistResourceHandle, which holds the renewal guard
// across bindingRepository.compareAndSet (a row-locked UPDATE on MySQL).
// carriers+2 virtual threads each warm their own durable binding and park
// inside that guard at a latched resource-handle write; an unrelated
// virtual-thread probe must still run. Restoring the synchronized
// BindingRenewal turns this red; BrokerVirtualThreadPinningTest stays green.
// The arrival latch is sized to the carrier count, not the caller count:
// under a pinning guard only one caller per carrier can ever arrive, so a
// caller-sized latch would burn the whole timeout before the probe assert
// below names the starvation.
//
// 日本語
// #13388 のうち BindingRenewal 側の不具合を検出する証人（witness）テスト。#13365 で計測した
// パッケージ済みスタックでは、BindingRenewal.persistResourceHandle がキャリアスレッドをピン留め
// （pinning）していた。このメソッドは更新用ガード（ロック）を保持したまま
// bindingRepository.compareAndSet（MySQL では行ロックを取る UPDATE）を呼ぶためである。
// キャリア数 + 2 個の仮想スレッドがそれぞれ自分専用の永続バインディングを warm し、
// ガードの内側でラッチ付きのリソースハンドル書き込みに入って待機（park）する。それでも無関係な
// 仮想スレッドのプローブ（probe）は実行できなければならない。BindingRenewal を synchronized に戻すと
// このテストは失敗し、BrokerVirtualThreadPinningTest は成功したままになる。
// 到着ラッチの大きさは呼び出し元の数ではなくキャリア数に合わせている。ピン留めするガードの下では
// キャリア 1 つにつき 1 つの呼び出し元しか到着できないため、呼び出し元の数に合わせると、下のプローブの
// アサーションが枯渇（starvation）を報告する前にタイムアウトを使い切ってしまう。
//
// 【補足】このファイルの役割と前提知識:
//   - Java 21 の仮想スレッド（virtual thread）は、少数の「キャリアスレッド」（OS スレッド）上に載って動く。
//     通常はブロッキング I/O で待つとキャリアから外れる（unmount）が、synchronized ブロック内で待つと
//     キャリアを占有したままになる（= ピン留め）。全キャリアがピン留めされると他の仮想スレッドが一切進めない。
//   - このテストは RuntimeBrokerService.warm() → BindingRenewal のガード内 → compareAndSet で
//     わざと待たせ（LatchedBindingRepository）、その間に別の仮想スレッド（probe）が動けるかを確認する。
//   - ガードが ReentrantLock 等の仮想スレッド対応ロックなら probe は進み、synchronized なら止まる。
//   - BrokerVirtualThreadPinningTest は別のロック箇所を対象とした兄弟テスト。
class BrokerRenewalPinningTest {
    private static final RuntimeResourceHandle HANDLE =
            new RuntimeResourceHandle("test-scheduler", 1,
                    Map.of("resourceId", "runtime-resource"));

    private final AtomicReference<Throwable> firstFailure =
            new AtomicReference<>();
    private LatchedBindingRepository bindings;
    private RuntimeBrokerService service;

    @AfterEach
    void tearDown() {
        if (bindings != null) {
            bindings.open();
        }
        if (service != null) {
            service.close();
        }
    }

    @Test
    @Timeout(120)
    void renewalGuardMustNotPinCarriersWhileTheHandleWriteBlocks()
            throws Exception {
        // 【補足】手順:
        //   1. キャリア数を取得し、それより 2 多い呼び出し元（仮想スレッド）を用意する。
        //   2. MySQL 互換モードの H2 インメモリ DB にスキーマを作成し、ラッチ付きリポジトリで包む。
        //   3. 各呼び出し元が別 Workspace で warm() し、リソースハンドル書き込みで待機するまで待つ。
        //   4. その状態で probe 仮想スレッドを起動し、30 秒以内に完走するかを確認する。
        //   5. finally でラッチを開放し、全呼び出し元の終了を共通の制限時間内で待つ。
        int carriers = CarrierCount.resolve();
        int callerCount = carriers + 2;
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:broker-renewal-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema.initialize(source);
        bindings = new LatchedBindingRepository(
                new JdbcRuntimeBindingRepository(source,
                        new AesGcmSecretProtector("test", new byte[32])),
                carriers, firstFailure);
        // One workspace per caller, so every warm() owns its own binding
        // and its own BindingRenewal guard.
        // 呼び出し元ごとに Workspace を一つ用意し、各 warm() が独自のバインディングと BindingRenewal
        // のロックを所有するようにする。
        service = new RuntimeBrokerService(
                harnessId -> CompletableFuture.completedFuture(
                        new RuntimeScope("tenant", "workspace-" + harnessId,
                                "1", "/control", "digest", "session")),
                new DurableProvisioner(), new NoopTransport(), bindings,
                new JdbcRuntimeSessionRepository(source),
                new JdbcToolExecutionRepository(source), "broker-renewal",
                Duration.ofMinutes(1), Duration.ofMinutes(1));
        AtomicInteger probeProgress = new AtomicInteger();
        List<Thread> callers = new ArrayList<>();
        Throwable primary = null;
        try {
            for (int index = 0; index < callerCount; index++) {
                String harnessId = "harness-" + index;
                callers.add(Thread.ofVirtual().start(() -> {
                    try {
                        service.warm(harnessId).toCompletableFuture()
                                .get(60, TimeUnit.SECONDS);
                    } catch (Exception failure) {
                        // Only the guard's carrier behaviour is asserted.
                        // 検証するのは、このロックがキャリアスレッドに与える影響だけである。
                        firstFailure.compareAndSet(null, failure);
                    }
                }));
            }
            bindings.awaitArrived(60, TimeUnit.SECONDS);
            // 【補足】残りの呼び出し元もガードに到達しうるよう、少し待ってから probe を起動する。
            Thread.sleep(1000);
            Thread probe = Thread.ofVirtual().start(() -> {
                for (int tick = 0; tick < 400; tick++) {
                    probeProgress.incrementAndGet();
                }
            });
            probe.join(30_000);
            assertTrue(!probe.isAlive() && probeProgress.get() >= 400,
                    "virtual-thread probe starved by " + callerCount
                            + " warm() callers parked inside BindingRenewal"
                            + " guards on " + carriers + " carriers"
                            + " (progress=" + probeProgress.get()
                            + ") — a guard pinned its carrier");
        } catch (Throwable failure) {
            // 【補足】主たる失敗を記録しておき、finally で見つかった「終わらない呼び出し元」は
            // 上書きせず suppressed として添付する。
            primary = failure;
            throw failure;
        } finally {
            bindings.open();
            // The latch is carrier-sized, so it opens without the last two
            // callers; a caller wedged before the guarded call fails no other
            // assertion. One shared budget keeps the method inside @Timeout,
            // and a pending failure keeps its own message: the wedged callers
            // ride along as a suppressed error instead of replacing it.
            //
            // 日本語
            // ラッチはキャリア数の大きさなので、最後の 2 つの呼び出し元が到着しなくても開く。ガード付き呼び出しの
            // 手前で詰まった呼び出し元は、他のアサーションでは失敗しない。全体で 1 つの待ち時間予算を共有して
            // @Timeout 内に収め、既に失敗が起きている場合はそのメッセージを保つ。詰まった呼び出し元は
            // 失敗を置き換えるのではなく、抑制された（suppressed）エラーとして添付する。
            long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(30);
            int unsettled = 0;
            for (Thread caller : callers) {
                caller.join(Math.max(1L, TimeUnit.NANOSECONDS.toMillis(
                        deadline - System.nanoTime())));
                if (caller.isAlive()) {
                    unsettled++;
                }
            }
            if (unsettled > 0) {
                AssertionError wedged = new AssertionError(unsettled
                        + " caller(s) never finished after the latch opened");
                if (primary == null) {
                    throw wedged;
                }
                primary.addSuppressed(wedged);
            }
        }
    }

    /** The first resource-handle write of each binding parks while armed. （有効な間は、各バインディングの最初のリソースハンドルの書き込みを待機させる。） */
    private static final class LatchedBindingRepository
            extends DelegatingBindingRepository {
        private final CountDownLatch arrived;
        private final CountDownLatch open = new CountDownLatch(1);
        private final AtomicInteger waiting = new AtomicInteger();
        private final AtomicReference<Throwable> firstFailure;

        LatchedBindingRepository(RuntimeBindingRepository delegate,
                int arrivals, AtomicReference<Throwable> firstFailure) {
            super(delegate);
            arrived = new CountDownLatch(arrivals);
            this.firstFailure = firstFailure;
        }

        void open() {
            open.countDown();
        }

        void awaitArrived(long timeout, TimeUnit unit)
                throws InterruptedException {
            if (!arrived.await(timeout, unit)) {
                Throwable failure = firstFailure.get();
                throw new IllegalStateException("callers never reached the"
                        + " latched resource-handle write (waiting="
                        + waiting.get() + ")"
                        + (failure == null ? ""
                                : "; first caller failure: " + failure));
            }
        }

        // 【補足】リソースハンドルが「未設定 → 設定」になる最初の書き込みだけを捕まえ、open() されるまで
        // 待機させる。これは BindingRenewal.persistResourceHandle がガードを保持したまま呼ぶ箇所に当たる。
        @Override
        public RuntimeBindingRecord compareAndSet(
                RuntimeBindingRecord expected,
                RuntimeBindingRecord replacement) {
            if (expected.getResourceHandle() == null
                    && replacement.getResourceHandle() != null
                    && open.getCount() > 0) {
                waiting.incrementAndGet();
                arrived.countDown();
                try {
                    open.await();
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                }
                waiting.decrementAndGet();
            }
            return delegate.compareAndSet(expected, replacement);
        }
    }

    // 【補足】常に同じリソースハンドルを即座に返すテスト用プロビジョナー。永続（durable）方式の
    // ensureResource/provision(request, seed) だけを使い、旧方式の provision(request) は呼ばれたら失敗させる。
    private static final class DurableProvisioner
            implements RuntimeProvisioner {
        @Override
        public String kind() {
            return "test-scheduler";
        }

        @Override
        public CompletionStage<RuntimeLease> provision(
                RuntimeProvisionRequest request) {
            throw new AssertionError("legacy provision must not be used");
        }

        @Override
        public CompletionStage<RuntimeResourceHandle> ensureResource(
                RuntimeProvisionRequest request, RuntimeProvisionSeed seed,
                RuntimeResourceHandle knownHandle) {
            return CompletableFuture.completedFuture(HANDLE);
        }

        @Override
        public CompletionStage<RuntimeLease> provision(
                RuntimeProvisionRequest request, RuntimeProvisionSeed seed) {
            return CompletableFuture.completedFuture(new RuntimeLease(
                    seed.getProvisionalRuntimeId(),
                    URI.create("http://127.0.0.1:4190"), seed.getToken(),
                    seed.getLeaseId(), seed.getEpoch()));
        }
    }

    // 【補足】Runtime との通信をすべて即時成功で返すダミーのトランスポート。ネットワークを使わずに
    // RuntimeBrokerService を動かすためのもの。
    private static final class NoopTransport implements RuntimeTransport {
        @Override
        public CompletionStage<Void> acquire(RuntimeLease lease,
                RuntimeSession session) {
            return CompletableFuture.completedFuture(null);
        }

        @Override
        public CompletionStage<Object> control(RuntimeLease lease,
                RuntimeSession session, Map<String, Object> operation) {
            return CompletableFuture.completedFuture("ok");
        }

        @Override
        public CompletionStage<Map<String, Object>> execute(
                RuntimeLease lease, RuntimeSession session,
                Map<String, Object> reference) {
            return CompletableFuture.completedFuture(Map.of());
        }

        @Override
        public CompletionStage<Map<String, Object>> cancel(
                RuntimeLease lease, RuntimeSession session,
                Map<String, Object> reference) {
            return CompletableFuture.completedFuture(Map.of());
        }

        @Override
        public CompletionStage<Boolean> release(RuntimeLease lease,
                RuntimeSession session) {
            return CompletableFuture.completedFuture(true);
        }
    }
}
