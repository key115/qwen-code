package com.alibaba.qwen.code.cli.example;

import com.alibaba.qwen.code.cli.QwenCodeCli;
import com.alibaba.qwen.code.cli.session.Session;
import com.alibaba.qwen.code.cli.utils.ThreadPoolConfig;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import java.util.concurrent.Executors;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;

public class ThreadPoolConfigurationExample {
    private static final Logger logger = LoggerFactory.getLogger(ThreadPoolConfigurationExample.class);
    private static final ThreadPoolExecutor CUSTOM_EXECUTOR =
            (ThreadPoolExecutor) Executors.newFixedThreadPool(20, runnable -> {
                Thread thread = Executors.defaultThreadFactory().newThread(runnable);
                thread.setDaemon(true);
                return thread;
            });

    public static void main(String[] args) {
        runModifyDefaultExample();
        runCustomSupplierExample();
    }

    /**
     * Example showing how to set a custom thread pool supplier
     *
     * スレッドプールを提供する独自のサプライヤーを設定する例。
     */
    public static void runCustomSupplierExample() {
        // Set a custom thread pool supplier
        // スレッドプールを提供する独自のサプライヤーを設定する。
        ThreadPoolConfig.setExecutorSupplier(() -> CUSTOM_EXECUTOR);
        logger.info("Custom thread pool supplier set");
    }

    /**
     * Example showing how to modify properties of the default thread pool
     *
     * 既定のスレッドプールのプロパティを変更する例。
     */
    public static void runModifyDefaultExample() {
        // Get the default executor and modify its properties
        // 既定のエグゼキューターを取得してプロパティを変更する。
        ThreadPoolExecutor executor = ThreadPoolConfig.getDefaultExecutor();

        // Modify the core pool size
        // コアプールサイズを変更する。
        executor.setCorePoolSize(15);

        // Modify the maximum pool size
        // 最大プールサイズを変更する。
        executor.setMaximumPoolSize(40);

        // Modify the keep-alive time
        // アイドル状態のスレッドの生存時間を変更する。
        executor.setKeepAliveTime(120, TimeUnit.SECONDS);

        logger.info("Default thread pool properties modified");

        // The SDK will now use the modified executor for all operations
        // 以降、SDK はすべての処理で変更後のエグゼキューターを使用する。
        Session session = QwenCodeCli.newSession();
    }
}
