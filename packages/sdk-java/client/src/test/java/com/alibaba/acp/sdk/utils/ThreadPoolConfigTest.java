package com.alibaba.acp.sdk.utils;

import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertTrue;

// 【補足】このファイルの役割: ThreadPoolConfig の既定スレッドプールのテスト。
class ThreadPoolConfigTest {

    // 【補足】既定 Executor が作るスレッドがデーモンスレッドであることを確認する。デーモンでないと、
    // SDK を使うアプリが main を抜けても SDK 内部のスレッドが残って JVM が終了しなくなる。
    @Test
    void defaultExecutorCreatesDaemonThreads() {
        Thread thread = ThreadPoolConfig.getDefaultExecutor()
                .getThreadFactory()
                .newThread(() -> {
                });

        assertTrue(thread.isDaemon());
    }
}
