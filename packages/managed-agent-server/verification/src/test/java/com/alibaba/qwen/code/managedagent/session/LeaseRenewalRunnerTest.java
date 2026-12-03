package com.alibaba.qwen.code.managedagent.session;

import org.junit.jupiter.api.Test;

import java.time.Duration;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

// 【補足】このファイルの役割: LeaseRenewalRunner（control-plane の session パッケージ）の単体テスト。
// LeaseRenewalRunner は制御プレーンのコーディネーターや Workspace サービスが共有する部品で、
//   - dispatchOnce(): 同じキーの作業がプロセス内で二重に実行されないようにする（重複排除）
//   - startFixedDelay()/startFixedRate(): DB 上のリース（lease = 一定時間だけ有効な処理権）を
//     デーモンスレッドで定期更新し、更新失敗時に「リース喪失」フラグを立てる
//   - renewalPeriodMillis(): リース期間から更新間隔を計算する
// を提供する。ここではスレッド・ラッチ（CountDownLatch）を使い、実際の並行動作を短時間で確認する。
// 【補足】try-with-resources（try (...) {}）は Java の AutoCloseable を自動で close() する構文。
// Runner や ExecutorService を確実に止め、テスト間でスレッドが残らないようにしている。
class LeaseRenewalRunnerTest {
    // 【補足】dispatchOnce() の重複排除とガード解除を検証する。手順:
    //   1. 1 回目の投入は true。作業は release ラッチで止めておき「実行中（in-flight）」状態を作る。
    //   2. 実行中に同じキーで投入すると false（二重実行されない）。
    //   3. 作業完了後（単一スレッド executor に空タスクを投げて完了を待つ）は同じキーで再投入でき true。
    //   4. executor を shutdownNow() すると投入自体が RejectedExecutionException で失敗するが、
    //      その場合もガードが解除されるので、別の executor では同じキーを再び投入できる。
    // 4 がないと、投入失敗のたびにキーが「実行中」のまま残り、そのセッションの処理が永久に止まる。
    @Test
    void dispatchOnceDeduplicatesInFlightKeyAndReleasesOnCompletionOrRejection()
            throws Exception {
        try (LeaseRenewalRunner runner = new LeaseRenewalRunner("owner-1", "test-renewal");
                ExecutorService executor = Executors.newSingleThreadExecutor()) {
            assertThat(runner.owner()).isEqualTo("owner-1");
            CountDownLatch entered = new CountDownLatch(1);
            CountDownLatch release = new CountDownLatch(1);
            AtomicInteger runs = new AtomicInteger();

            // 【補足】scopedKey はテナント ID・セッション ID・操作 ID を改行で連結した重複排除用キー。
            String key = LeaseRenewalRunner.scopedKey("t1", "s1", "op1");
            assertThat(runner.dispatchOnce(executor, key, () -> {
                runs.incrementAndGet();
                entered.countDown();
                try {
                    release.await(5, TimeUnit.SECONDS);
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                }
            })).isTrue();
            assertThat(entered.await(5, TimeUnit.SECONDS)).isTrue();
            assertThat(runner.dispatchOnce(executor, key, runs::incrementAndGet)).isFalse();

            release.countDown();
            executor.submit(() -> {}).get(5, TimeUnit.SECONDS);
            assertThat(runs).hasValue(1);

            assertThat(runner.dispatchOnce(executor, key, runs::incrementAndGet)).isTrue();
            executor.submit(() -> {}).get(5, TimeUnit.SECONDS);
            assertThat(runs).hasValue(2);

            executor.shutdownNow();
            assertThatThrownBy(() -> runner.dispatchOnce(executor, key, runs::incrementAndGet))
                    .isInstanceOf(RejectedExecutionException.class);
            try (ExecutorService replacement = Executors.newSingleThreadExecutor()) {
                assertThat(runner.dispatchOnce(replacement, key, runs::incrementAndGet)).isTrue();
                replacement.submit(() -> {}).get(5, TimeUnit.SECONDS);
                assertThat(runs).hasValue(3);
            }
        }
    }

    // 【補足】固定遅延（fixed delay = 前回終了から一定時間後に次を実行）の更新ループを検証する。
    //   - 前半: 1 回目の更新は true、2 回目で false を返す → leaseLost が立ち、handle.isLive() が false になる。
    //     また更新はコンストラクタで指定した名前のデーモンスレッドで実行されることも確認する。
    //   - 後半: 更新処理が例外を投げた場合も leaseLost が立ち、onError コールバックが呼ばれる。
    // リース喪失を検知できないと、他の保有者に処理権が移った後も古い保有者が作業を続けてしまう（二重実行）。
    @Test
    void startFixedDelayMarksLeaseLostOnFalseOrExceptionAndStopsOnClose() throws Exception {
        try (LeaseRenewalRunner runner = new LeaseRenewalRunner("test-renewal-delay")) {
            AtomicReference<String> threadName = new AtomicReference<>();
            CountDownLatch lost = new CountDownLatch(1);
            AtomicInteger ticks = new AtomicInteger();
            try (var handle = runner.startFixedDelay(10, () -> {
                threadName.set(Thread.currentThread().getName());
                if (ticks.incrementAndGet() == 1) {
                    return true;
                }
                lost.countDown();
                return false;
            }, error -> {})) {
                assertThat(lost.await(5, TimeUnit.SECONDS)).isTrue();
                long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(2);
                // 【補足】isLive() が false になるまで最大 2 秒ビジーウェイトで待つ（タイミング依存を避けるため）。
                while (handle.isLive() && System.nanoTime() < deadline) {
                    Thread.onSpinWait();
                }
                assertThat(handle.isLive()).isFalse();
                assertThat(threadName.get()).isEqualTo("test-renewal-delay");
            }

            CountDownLatch errored = new CountDownLatch(1);
            try (var handle = runner.startFixedDelay(10, () -> {
                throw new IllegalStateException("boom");
            }, error -> errored.countDown())) {
                assertThat(errored.await(5, TimeUnit.SECONDS)).isTrue();
                assertThat(handle.leaseLost().get()).isTrue();
            }
        }
    }

    // 【補足】固定レート（fixed rate = 一定周期で実行）版を検証する。更新成功時だけ onRenewed フックが走り、
    // 一度リースを失った後は（以降の tick があっても）フックが再び呼ばれないことを確認する。
    // Thread.sleep(40) で周期 10ms の tick を何回か経過させ、hooks が 1 のままであることを見ている。
    @Test
    void startFixedRateRunsRenewedHookOnlyWhileLive() throws Exception {
        try (LeaseRenewalRunner runner = new LeaseRenewalRunner("test-renewal-rate")) {
            CountDownLatch hooked = new CountDownLatch(1);
            CountDownLatch lost = new CountDownLatch(1);
            AtomicInteger ticks = new AtomicInteger();
            AtomicInteger hooks = new AtomicInteger();
            try (var handle = runner.startFixedRate(10, () -> {
                int n = ticks.incrementAndGet();
                if (n == 1) {
                    return true;
                }
                lost.countDown();
                return false;
            }, () -> {
                hooks.incrementAndGet();
                hooked.countDown();
            }, error -> {})) {
                assertThat(hooked.await(5, TimeUnit.SECONDS)).isTrue();
                assertThat(lost.await(5, TimeUnit.SECONDS)).isTrue();
                Thread.sleep(40);
                assertThat(hooks).hasValue(1);
                assertThat(handle.isLive()).isFalse();
            }
        }
    }

    // 【補足】更新間隔の計算規則を検証する:
    //   - 引数 1 つ: リース期間の 1/3（30 秒 → 10 秒）。ただし最小 1ms（2ms / 3 = 0 → 1ms に切り上げ）。
    //   - 引数 2 つ: min(指定の更新間隔, リース期間の 1/3)。2 秒と 10 秒なら 2 秒、20 秒と 10 秒なら 10 秒。
    // 1/3 にするのは、期限切れまでに少なくとも 2 回は更新を試せる余裕を残すため【推測】。
    // 0ms になると ScheduledExecutorService が IllegalArgumentException を投げるので下限が必要。
    @Test
    void renewalPeriodMillisClampsToAtLeastOneMillisecond() {
        assertThat(LeaseRenewalRunner.renewalPeriodMillis(Duration.ofMillis(2))).isEqualTo(1L);
        assertThat(LeaseRenewalRunner.renewalPeriodMillis(Duration.ofSeconds(30)))
                .isEqualTo(10_000L);
        assertThat(LeaseRenewalRunner.renewalPeriodMillis(
                        Duration.ofSeconds(2), Duration.ofSeconds(30)))
                .isEqualTo(2_000L);
        assertThat(LeaseRenewalRunner.renewalPeriodMillis(
                        Duration.ofSeconds(20), Duration.ofSeconds(30)))
                .isEqualTo(10_000L);
    }
}
