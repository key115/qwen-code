package com.alibaba.qwen.code.cli.utils;

import com.alibaba.qwen.code.cli.example.ThreadPoolConfigurationExample;
import java.util.concurrent.ThreadPoolExecutor;
import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertNotSame;
import static org.junit.jupiter.api.Assertions.assertSame;
import static org.junit.jupiter.api.Assertions.assertTrue;

// 【補足】このファイルの役割: SDK 内部で非同期処理（CLI プロセスの出力読み取りなど）に使う
// スレッドプール ThreadPoolConfig（src/main/java/.../cli/utils/ThreadPoolConfig.java）のテスト。
// 重要なのは「作られるスレッドがデーモンスレッドであること」。非デーモンスレッドが残ると、
// SDK を使うアプリの main() が終わっても JVM が終了しなくなる（ハングしたように見える）。
class ThreadPoolConfigTest {

    // 【補足】既定エグゼキューターのスレッドファクトリが isDaemon()==true のスレッドを作ることを確認する。
    @Test
    void defaultExecutorCreatesDaemonThreads() {
        Thread thread = ThreadPoolConfig.getDefaultExecutor()
                .getThreadFactory()
                .newThread(() -> {
                });

        assertTrue(thread.isDaemon());
    }

    // 【補足】サンプルコード ThreadPoolConfigurationExample.runCustomSupplierExample()（独自サプライヤー登録）
    // を実行したあと、次の 3 点を確認する:
    //   1. getExecutor() が既定エグゼキューターではなくカスタムのものを返す
    //   2. 2 回呼んでも同じインスタンスを返す（呼ぶたびに新しいプールを作ってスレッドが漏れない）
    //   3. カスタムプールのスレッドもデーモンである
    // finally で setExecutorSupplier(null) に戻すのは、static な全体設定が他のテストへ漏れないようにするため。
    @Test
    void customSupplierExampleReusesDaemonExecutor() {
        ThreadPoolExecutor defaultExecutor = ThreadPoolConfig.getDefaultExecutor();
        ThreadPoolConfigurationExample.runCustomSupplierExample();
        ThreadPoolExecutor first = (ThreadPoolExecutor) ThreadPoolConfig.getExecutor();
        ThreadPoolExecutor second = (ThreadPoolExecutor) ThreadPoolConfig.getExecutor();

        try {
            assertNotSame(defaultExecutor, first);
            assertSame(first, second);
            assertTrue(first.getThreadFactory().newThread(() -> {
            }).isDaemon());
        } finally {
            ThreadPoolConfig.setExecutorSupplier(null);
        }
    }
}
