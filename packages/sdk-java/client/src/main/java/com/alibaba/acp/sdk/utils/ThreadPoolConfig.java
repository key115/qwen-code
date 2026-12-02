package com.alibaba.acp.sdk.utils;

import java.util.Optional;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.ThreadFactory;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.Supplier;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * Configuration for the thread pool used by the SDK.
 *
 *
 * 日本語
 * SDK が使うスレッドプールの設定。
 * @author SkyFire
 * @version 0.0.1
 */
public class ThreadPoolConfig {
    private static final Logger logger = LoggerFactory.getLogger(ThreadPoolConfig.class);

    private static final ThreadPoolExecutor defaultExecutor = new ThreadPoolExecutor(
            30, 100, 60L, TimeUnit.SECONDS,
            new LinkedBlockingQueue<>(300),
            new ThreadFactory() {
                private final AtomicInteger threadNumber = new AtomicInteger(1);

                @Override
                public Thread newThread(Runnable r) {
                    Thread t = new Thread(r, "acp-client-pool-" + threadNumber.getAndIncrement());
                    // Keep short-lived JVMs from hanging; unfinished tasks are dropped at JVM exit.
                    // 短時間だけ動作する JVM の終了を妨げないようにする。JVM 終了時、未完了のタスクは破棄される。
                    t.setDaemon(true);
                    return t;
                }
            },
            new ThreadPoolExecutor.CallerRunsPolicy()  // 拒绝策略
    );

    private static Supplier<ThreadPoolExecutor> executorSupplier;

    /**
     * Sets the supplier for the executor.
     *
     *
     * 日本語
     * エグゼキューターを供給する関数を設定する。
     * @param executorSupplier The supplier for the executor
     *
     * エグゼキューターを供給する関数
     */
    public static void setExecutorSupplier(Supplier<ThreadPoolExecutor> executorSupplier) {
        ThreadPoolConfig.executorSupplier = executorSupplier;
    }

    /**
     * Gets the default executor.
     *
     *
     * 日本語
     * 既定のエグゼキューターを取得する。
     * @return The default executor
     *
     * 既定のエグゼキューター
     */
    public static ThreadPoolExecutor getDefaultExecutor() {
        return defaultExecutor;
    }

    static ExecutorService getExecutor() {
        return Optional.ofNullable(executorSupplier).map(s -> {
            try {
                return s.get();
            } catch (Exception e) {
                logger.warn("Failed to getExecutor, will use defaultExecutor", e);
                return defaultExecutor;
            }
        }).orElse(defaultExecutor);
    }

    public static void shutdown() {
        defaultExecutor.shutdownNow();
        if (getExecutor() != defaultExecutor) {
            getExecutor().shutdownNow();
        }
    }
}
