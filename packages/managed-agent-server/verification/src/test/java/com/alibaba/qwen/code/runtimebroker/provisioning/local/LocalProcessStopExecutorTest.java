package com.alibaba.qwen.code.runtimebroker.provisioning.local;

import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeDrainReceipt;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.adapter.HttpRuntimeTransport;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.DisabledOnOs;
import org.junit.jupiter.api.condition.OS;
import org.junit.jupiter.api.io.TempDir;

import java.nio.file.Path;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ForkJoinPool;
import java.util.concurrent.ForkJoinTask;
import java.util.concurrent.TimeUnit;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.junit.jupiter.api.Assumptions.assumeTrue;

// 【補足】このファイルの役割: drain 停止（stopDrained）や ensureResource が、JVM 共有のスレッドプール
// ForkJoinPool.commonPool() に依存せず完了することを確認する回帰テスト。
// CompletableFuture.supplyAsync などを executor 指定なしで使うと commonPool で実行される。commonPool は
// アプリ全体で共有されるため、他の処理が全スレッドを塞ぐと停止処理が進まなくなる（デッドロック的な停滞）。
// LocalProcessRuntimeProvisioner は専用プール（executor / stops）を使うので、commonPool が満杯でも動くはず。
@DisabledOnOs(OS.WINDOWS)
class LocalProcessStopExecutorTest {
    @TempDir
    Path directory;

    // 【補足】手順:
    // 1. commonPool の並列度ぶんだけブロックするタスクを投入し、全スレッドを塞ぐ
    //    （並列度 1 以下だと CompletableFuture は commonPool を使わないので、assumeTrue でテストをスキップする）
    // 2. その状態で ensureResource と stopDrained が 2 秒以内に完了し、登録が RETIRED になることを確認
    // 3. finally でブロックを解放し、すべてのタスクの終了を待って後片付けする
    // 起動コマンド "unused" は実行されない（lease の無い INTENT 状態の binding を停止するだけなので）。
    @Test
    void drainedStopCompletesWhenTheCommonPoolIsBusy() throws Exception {
        var pool = ForkJoinPool.commonPool();
        int parallelism = pool.getParallelism();
        assumeTrue(parallelism > 1, "CompletableFuture uses separate threads below parallelism two");
        var host = new LocalRuntimeStore.HostIdentity("a".repeat(32),
                "11111111-1111-1111-1111-111111111111", "pid:[1]", "time:[1]");
        var store = new LocalRuntimeStore(directory.toRealPath(), host);
        var scope = new RuntimeScope("tenant", "workspace", "1", directory.toAbsolutePath().toString(),
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "session");
        var request = new RuntimeProvisionRequest(scope, "harness", com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.LOCAL_PROCESS,
                "storage:a");
        var seed = RuntimeProvisionSeed.create("binding", 1);
        var started = new CountDownLatch(parallelism);
        var release = new CountDownLatch(1);
        List<ForkJoinTask<?>> blockers = new ArrayList<>();
        CompletableFuture<RuntimeDrainReceipt> stopped = null;
        try (var provider = new LocalProcessRuntimeProvisioner(List.of("unused"), directory,
                new HttpRuntimeTransport(), ignored -> "storage:a", store)) {
            var handle = provider.ensureResource(request, seed, null).toCompletableFuture().get(5, TimeUnit.SECONDS);
            var binding = new RuntimeBindingRecord("binding", request, seed, 1, RuntimeBindingRecord.State.DRAINING,
                    null, handle, 0, true, null, null, 0, 0, null, Instant.now(), Instant.now());
            for (int index = 0; index < parallelism; index++) {
                blockers.add(pool.submit(() -> {
                    started.countDown();
                    try {
                        release.await();
                    } catch (InterruptedException error) {
                        Thread.currentThread().interrupt();
                        throw new IllegalStateException(error);
                    }
                }));
            }
            assertTrue(started.await(10, TimeUnit.SECONDS), "common-pool workers did not enter the fixture");
            assertEquals(handle, provider.ensureResource(request, seed, handle)
                    .toCompletableFuture().get(2, TimeUnit.SECONDS));
            stopped = provider.stopDrained(binding).toCompletableFuture();
            assertTrue(stopped.get(2, TimeUnit.SECONDS).matches(binding));
            assertEquals(LocalRuntimeStore.State.RETIRED, store.locked(request, seed, handle, false,
                    (resource, registration) -> registration.state()));
        } finally {
            release.countDown();
            for (var blocker : blockers) {
                blocker.get(5, TimeUnit.SECONDS);
            }
            if (stopped != null) {
                stopped.get(5, TimeUnit.SECONDS);
            }
        }
    }
}
