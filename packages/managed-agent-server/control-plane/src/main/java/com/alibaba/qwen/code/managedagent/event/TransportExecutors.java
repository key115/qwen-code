package com.alibaba.qwen.code.managedagent.event;

import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.Executor;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.ThreadFactory;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;

/**
 * The transport roles' off-thread work: a fixed pool over a bounded queue that
 * refuses, never blocks, when full — each caller logs what it dropped and SQL
 * recovers it.
 *
 * 転送処理を別スレッドで実行する。固定サイズのプールと上限付きキューを用い、満杯なら待たずに拒否
 * する。各呼び出し元が取りこぼした対象を記録し、SQL から復旧する。
 */
final class TransportExecutors {
    private TransportExecutors() {
    }

    static ExecutorService bounded(ThreadFactory threads, int size,
            int queue) {
        return new ThreadPoolExecutor(size, size, 0, TimeUnit.MILLISECONDS,
                new ArrayBlockingQueue<>(queue), threads,
                new ThreadPoolExecutor.AbortPolicy());
    }

    /**
     * Shuts a pool down, waiting briefly for work in flight; a plain
     * {@link Executor} (a test's synchronous one) has nothing to stop.
     *
     * プールを停止し、進行中の作業を短時間待つ。テストの同期実行器のような単純な Executor
     * には停止対象がない。
     */
    static void close(Executor executor) {
        if (executor instanceof ExecutorService service) {
            service.shutdown();
            try {
                service.awaitTermination(2, TimeUnit.SECONDS);
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
            }
        }
    }
}
