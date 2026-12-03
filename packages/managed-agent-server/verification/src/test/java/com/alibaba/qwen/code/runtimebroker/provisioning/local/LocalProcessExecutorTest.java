package com.alibaba.qwen.code.runtimebroker.provisioning.local;

import com.alibaba.fastjson2.JSON;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.adapter.HttpRuntimeTransport;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.DisabledOnOs;
import org.junit.jupiter.api.condition.OS;
import org.junit.jupiter.api.io.TempDir;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

import java.net.URI;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Instant;
import java.util.List;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;

import static org.awaitility.Awaitility.await;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertInstanceOf;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

// 【補足】このファイルの役割: LocalProcessRuntimeProvisioner 内部のスレッドプール（容量制限）のテスト。
// プロビジョナーは 3 つのプールを持つ（runtime-local/.../LocalProcessRuntimeProvisioner.java の pool()）:
// - executor（最大 16）: provision / reconcile / confirm などの操作本体
// - readers（最大 64）: 起動したワーカーの標準出力を読み続けるスレッド（ワーカー 1 つにつき 1 本）
// - stops（最大 4）: ワーカー停止処理
// いずれも待ち行列なし（SynchronousQueue）+ AbortPolicy なので、満杯なら即座にタスクが拒否される。
// このテストは、満杯・close 後の拒否が「同期的な例外」ではなく「失敗した CompletionStage」
// （503 runtime_local_capacity・再試行可能）として返ること、満杯が解消すれば回復すること、
// 操作が詰まっていても出力読み取りと release は止まらないことを確認する。
// プールは private フィールドなので、pool() ヘルパーでリフレクション（getDeclaredField）を使って取り出す。
class LocalProcessExecutorTest {
    @TempDir
    Path directory;

    // 【補足】executor プールを満杯にした状態で、全種類の操作（provision・ensureResource・reconcile・confirm・stopDrained）が
    // 容量エラーで非同期に失敗することを確認する。満杯を解消すると ensureResource が成功し（受付が回復）、
    // close 後は再び全操作が容量エラーになる。起動コマンド "must-not-run" は実行されないことの保証用。
    @Test
    @DisabledOnOs(OS.WINDOWS)
    void rejectedOperationsFailAsynchronouslyAndAdmissionRecovers() throws Exception {
        var store = new LocalRuntimeStore(directory.toRealPath(), DurableLocalProcessRuntimeProvisionerTest.HOST);
        var request = request();
        var seed = RuntimeProvisionSeed.create("binding", 1);
        var lease = new RuntimeLease(seed.getProvisionalRuntimeId(), URI.create("http://127.0.0.1:1"),
                // 【補足】↑ 接続されることのない形式上の lease（拒否されるので通信は発生しない）。
                seed.getToken(), seed.getLeaseId(), seed.getEpoch());
        var binding = new RuntimeBindingRecord("binding", request, seed, 1, RuntimeBindingRecord.State.DRAINING,
                null, null, 0, true, null, null, 0, 0, null, Instant.now(), Instant.now());
        try (var provider = new LocalProcessRuntimeProvisioner(List.of("must-not-run"), directory,
                new HttpRuntimeTransport(), null, store)) {
            try (var blocked = new Saturation(pool(provider, "executor"), 16)) {
                assertOperationsRejected(provider, request, seed, lease, binding);
            }
            var handle = provider.ensureResource(request, seed, null).toCompletableFuture().get(5, TimeUnit.SECONDS);
            assertEquals("local-process", handle.getKind());
            provider.close();
            assertOperationsRejected(provider, request, seed, lease, binding);
        }
    }

    private static void assertOperationsRejected(LocalProcessRuntimeProvisioner provider,
            RuntimeProvisionRequest request, RuntimeProvisionSeed seed, RuntimeLease lease,
            RuntimeBindingRecord binding) throws Exception {
        for (var stage : List.of(provider.provision(request), provider.provision(request, seed),
                provider.ensureResource(request, seed, null), provider.reconcile(request, seed, null, lease),
                provider.confirm(request, lease), provider.stopDrained(binding))) {
            assertCapacityFailure(stage);
        }
    }

    // 【補足】readers プールが満杯なら、ワーカープロセスを起動する前に拒否する（出力を読めないワーカーを作らない）。
    // 起動されると marker ファイルを書くラッパースクリプトを使い、満杯時は marker が無いこと、
    // 解消後は起動して marker ができ lease が使えることを確認する。
    @Test
    void readerRejectionSpawnsNothingAndCapacityRecovers() throws Exception {
        Path marker = directory.resolve("spawned");
        Path script = directory.resolve("worker.mjs");
        Files.writeString(script, "import {writeFileSync} from 'node:fs';writeFileSync("
                + JSON.toJSONString(marker.toString()) + ", 'spawned');await import("
                + JSON.toJSONString(workerScript().toUri().toString()) + ");");
        try (var provider = new LocalProcessRuntimeProvisioner(List.of("node", script.toString()), directory,
                new HttpRuntimeTransport())) {
            try (var blocked = new Saturation(pool(provider, "readers"), 64)) {
                assertCapacityFailure(provider.provision(request()));
                assertFalse(Files.exists(marker));
            }
            var lease = provider.provision(request()).toCompletableFuture().get(10, TimeUnit.SECONDS);
            assertTrue(Files.exists(marker));
            assertTrue(provider.isUsable(lease));
        }
    }

    // 【補足】executor（と、パラメータが true なら stops も）が満杯でも:
    // 1. ワーカーが大量（4 MiB）に標準出力へ書いても readers が読み続けるので、ワーカーが書き込みで詰まらない
    //    （パイプが満杯になると子プロセスがブロックするため、読み手が止まると致命的）
    // 2. release で lease を無効化でき、ワーカー（SIGTERM を無視する --ignore-term 付き）が最終的に終了して
    //    reader スレッドが 0 になる（stops も満杯なら 3 秒、そうでなければ 8 秒以内）
    // ワーカースクリプトは trigger ファイルができるまで待ってから出力を流し、終わったら drained ファイルを書く。
    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    @DisabledOnOs(OS.WINDOWS)
    void stdoutAndReleaseRemainLiveWhenOperationsAreSaturated(boolean saturateStops) throws Exception {
        Path trigger = directory.resolve("flood");
        Path drained = directory.resolve("drained");
        Path script = directory.resolve("worker.mjs");
        Files.writeString(script, Files.readString(workerScript()) + "\n"
                + "const {existsSync, writeFileSync} = await import('node:fs');\n"
                + "while (!existsSync(" + JSON.toJSONString(trigger.toString())
                + ")) await new Promise(r => setTimeout(r, 10));\n"
                + "await new Promise((resolve, reject) => process.stdout.write('x'.repeat(4 * 1024 * 1024),"
                + " error => error ? reject(error) : resolve()));\n"
                + "writeFileSync(" + JSON.toJSONString(drained.toString()) + ", 'done');\n");
        try (var provider = new LocalProcessRuntimeProvisioner(
                List.of("node", script.toString(), "--ignore-term"), directory, new HttpRuntimeTransport())) {
            var lease = provider.provision(request()).toCompletableFuture().get(10, TimeUnit.SECONDS);
            try (var operations = new Saturation(pool(provider, "executor"), 16);
                    var stops = saturateStops ? new Saturation(pool(provider, "stops"), 4) : null) {
                Files.writeString(trigger, "go");
                await().atMost(5, TimeUnit.SECONDS).until(() -> Files.exists(drained));
                assertTrue(provider.isUsable(lease));
                provider.release(request(), lease).toCompletableFuture().get(1, TimeUnit.SECONDS);
                await().atMost(saturateStops ? 3 : 8, TimeUnit.SECONDS)
                        .until(() -> pool(provider, "readers").getActiveCount() == 0);
                assertFalse(provider.isUsable(lease));
            }
        }
    }

    // 【補足】起動ハンドシェイク（ready 出力待ち）の途中で close した場合、待っている provision が失敗で完了し、
    // 3 つのプールがすべて終了し、ワーカープロセスも終了することを確認する（ハングやプロセス取り残しの防止）。
    // ワーカーは自分の PID を marker に書いた後、何も出力せず待ち続けるスクリプト。
    @Test
    void closeSettlesAnInFlightHandshakeAndTerminatesItsReader() throws Exception {
        Path marker = directory.resolve("pid");
        Path script = directory.resolve("waiting.mjs");
        Files.writeString(script, "import {writeFileSync} from 'node:fs';writeFileSync("
                + JSON.toJSONString(marker.toString()) + ", String(process.pid));"
                + "process.stdin.resume();setInterval(() => {}, 1000);");
        try (var provider = new LocalProcessRuntimeProvisioner(List.of("node", script.toString()), directory,
                new HttpRuntimeTransport())) {
            var pending = provider.provision(request()).toCompletableFuture();
            await().atMost(5, TimeUnit.SECONDS).until(() -> Files.exists(marker));
            long pid = Long.parseLong(Files.readString(marker));
            provider.close();
            assertThrows(ExecutionException.class, () -> pending.get(5, TimeUnit.SECONDS));
            for (String name : List.of("executor", "readers", "stops")) {
                assertTrue(pool(provider, name).awaitTermination(5, TimeUnit.SECONDS));
            }
            assertFalse(ProcessHandle.of(pid).map(ProcessHandle::isAlive).orElse(false));
        }
    }

    private RuntimeProvisionRequest request() {
        var scope = new RuntimeScope("tenant", "workspace", "1", directory.toAbsolutePath().toString(),
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "session");
        return new RuntimeProvisionRequest(scope, "harness", "local-process", "storage:a");
    }

    private static Path workerScript() {
        return Path.of("src/test/resources/fake-attestation-worker.mjs").toAbsolutePath();
    }

    // 【補足】private フィールドのプールをリフレクションで取得する（テスト専用の抜け道）。
    // 同じパッケージの他テストからも使えるよう package-private にしている。
    static ThreadPoolExecutor pool(LocalProcessRuntimeProvisioner provider, String name) throws Exception {
        var field = LocalProcessRuntimeProvisioner.class.getDeclaredField(name);
        field.setAccessible(true);
        return (ThreadPoolExecutor) field.get(provider);
    }

    // 【補足】操作が 1 秒以内に 503 runtime_local_capacity（再試行可能、メッセージに "capacity or closed"）で失敗することを確認する。
    private static void assertCapacityFailure(CompletionStage<?> stage) {
        var error = assertThrows(ExecutionException.class, () -> stage.toCompletableFuture().get(1, TimeUnit.SECONDS));
        var failure = assertInstanceOf(RuntimeBrokerException.class, error.getCause());
        assertEquals(503, failure.getStatusCode());
        assertEquals("runtime_local_capacity", failure.getCode());
        assertTrue(failure.isRetryable());
        assertTrue(failure.getMessage().contains("capacity or closed"));
    }

    // 【補足】スレッドプールを「満杯」にするテスト用部品。コンストラクタで最大スレッド数ぶんのブロックするタスクを投入し、
    // すべて実行開始（entered）するまで待つ。close() で一斉に解放し、全タスクの終了とアクティブ数 0 を待つ。
    // AutoCloseable を実装しているので try-with-resources で使え、ブロックの範囲を明示できる。
    static final class Saturation implements AutoCloseable {
        private final ThreadPoolExecutor executor;
        private final CountDownLatch release = new CountDownLatch(1);
        private final CountDownLatch finished;

        Saturation(ThreadPoolExecutor executor, int maximum) throws Exception {
            this.executor = executor;
            this.finished = new CountDownLatch(maximum);
            assertEquals(maximum, executor.getMaximumPoolSize());
            CountDownLatch entered = new CountDownLatch(maximum);
            for (int index = 0; index < maximum; index++) {
                executor.execute(() -> {
                    entered.countDown();
                    try {
                        release.await();
                    } catch (InterruptedException interrupted) {
                        Thread.currentThread().interrupt();
                    } finally {
                        finished.countDown();
                    }
                });
            }
            assertTrue(entered.await(5, TimeUnit.SECONDS));
        }

        @Override
        public void close() throws Exception {
            release.countDown();
            assertTrue(finished.await(5, TimeUnit.SECONDS));
            await().atMost(5, TimeUnit.SECONDS).until(() -> executor.getActiveCount() == 0);
        }
    }
}
