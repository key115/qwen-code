/**
 * Copyright 2026 Alibaba Group
 * SPDX-License-Identifier: Apache-2.0
 */

package com.alibaba.qwen.code.managedagent;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;

import java.time.Duration;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

// 【補足】このファイルの役割: テスト用ユーティリティ SchedulerHold（単一スレッドのスケジューラーの
// 唯一のスレッドを「わざと塞いで」おき、テスト側が好きなタイミングで解放できる仕組み）自体のテスト。
// - SchedulerHold は HostedSessionRelayFaultGatesIT や HostedAutomationFaultGatesIT などで、
//   「スケジュール済みの処理がまだ走っていない瞬間」を再現するために使われる。
// - ここでは、(1) 正しく塞いで解放できること、(2) 塞ぐのに失敗したり (3) 呼び出し元が割り込まれたり
//   しても、後でスレッドを永久に占有しない（テストがハングしない）ことを確認する。
// - 各テストの @Timeout(15) は、万一スレッドが塞がったままになってもテストを 15 秒で打ち切る保険。
class SchedulerHoldTest {
    // 【補足】正常系: hold() の後に投入した probe タスクは 200ms 待っても実行されない（スレッドが塞がれている）。
    // release.countDown() で解放すると probe が実行される。
    @Test
    @Timeout(15)
    void parksTheOnlyThreadUntilReleased() throws Exception {
        ExecutorService scheduler = Executors.newSingleThreadExecutor();
        try {
            CountDownLatch release = SchedulerHold.hold(scheduler, Duration.ofSeconds(5));
            CountDownLatch probe = new CountDownLatch(1);
            scheduler.execute(probe::countDown);
            assertThat(probe.await(200, TimeUnit.MILLISECONDS)).isFalse();
            release.countDown();
            assertThat(probe.await(5, TimeUnit.SECONDS)).isTrue();
        } finally {
            scheduler.shutdownNow();
        }
    }

    // 【補足】先に busy タスクがスレッドを占有しているため、hold() は 200ms 以内にスレッドを取れず
    // AssertionError で失敗する。その後 busy を終わらせたとき、キューに残っていた保持タスクが
    // スレッドを塞がずにすぐ戻り、次の probe が実行されることを確認する。
    @Test
    @Timeout(15)
    void aHoldThatNeverTookLeavesTheThreadFree() throws Exception {
        ExecutorService scheduler = Executors.newSingleThreadExecutor();
        CountDownLatch busy = new CountDownLatch(1);
        try {
            scheduler.execute(() -> {
                try {
                    busy.await();
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                }
            });
            assertThatThrownBy(() -> SchedulerHold.hold(scheduler, Duration.ofMillis(200)))
                    .isInstanceOf(AssertionError.class)
                    .hasMessageContaining("the scheduler takes the hold");
            // The refused hold runs once the busy task returns; it must not
            // park the thread with no caller left to let it go.
            // 受け付けなかった保持タスクも、先に実行中のタスクが戻れば実行される。解放する呼び出し元がい
            // なくなった状態でスレッドを占有してはならない。
            busy.countDown();
            CountDownLatch probe = new CountDownLatch(1);
            scheduler.execute(probe::countDown);
            assertThat(probe.await(5, TimeUnit.SECONDS)).isTrue();
        } finally {
            busy.countDown();
            scheduler.shutdownNow();
        }
    }

    // 【補足】hold() を呼んだスレッド（caller）が、保持タスクの開始を待っている間に割り込まれるケース。
    // caller は InterruptedException で終わり、その後 busy を解放してもスケジューラーのスレッドが
    // 塞がれたままにならないこと（probe が実行されること）を確認する。
    @Test
    @Timeout(15)
    void anInterruptedHoldLeavesTheThreadFree() throws Exception {
        ExecutorService scheduler = Executors.newSingleThreadExecutor();
        CountDownLatch busy = new CountDownLatch(1);
        try {
            scheduler.execute(() -> {
                try {
                    busy.await();
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                }
            });
            // The caller is interrupted while its hold is still queued, the
            // way a case's @Timeout interrupts it mid-take.
            // 保持処理がまだキューにある間に呼び出し元が割り込まれる。テストの @Timeout が取得の途中で
            // 割り込む場合に相当する。
            AtomicReference<Throwable> thrown = new AtomicReference<>();
            Thread caller = new Thread(() -> {
                try {
                    SchedulerHold.hold(scheduler, Duration.ofSeconds(30));
                } catch (Throwable failure) {
                    thrown.set(failure);
                }
            });
            caller.start();
            caller.interrupt();
            caller.join(5_000);
            assertThat(caller.isAlive()).isFalse();
            assertThat(thrown.get()).isInstanceOf(InterruptedException.class);
            busy.countDown();
            CountDownLatch probe = new CountDownLatch(1);
            scheduler.execute(probe::countDown);
            assertThat(probe.await(5, TimeUnit.SECONDS))
                    .as("the interrupted hold leaves the only thread free")
                    .isTrue();
        } finally {
            busy.countDown();
            scheduler.shutdownNow();
        }
    }
}
