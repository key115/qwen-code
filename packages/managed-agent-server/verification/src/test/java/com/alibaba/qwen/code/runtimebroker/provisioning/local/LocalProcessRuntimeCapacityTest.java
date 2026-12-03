package com.alibaba.qwen.code.runtimebroker.provisioning.local;

import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.adapter.HttpRuntimeTransport;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

import static org.awaitility.Awaitility.await;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertInstanceOf;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

// 【補足】このファイルの役割: LocalProcessRuntimeProvisioner の「同時起動数の上限」（起動ハンドシェイク中の
// ワーカーは最大 16）を、実際の node 子プロセスを使って検証する。上限を超えた起動要求は、プロセスを作る前に
// 503 runtime_local_capacity（再試行可能）で拒否されなければならない（無制限に子プロセスを作ると
// ホストのリソースを使い果たすため）。
// テスト用ワーカー（waiting-worker.mjs）は標準入力から boot 文書を受け取り、<leaseId>.pid ファイルに自分の PID を
// 書いて（tmp に書いて rename するので、読み手が書きかけを見ない）ready を出さずに待ち続ける。
// これにより「起動ハンドシェイク中」の状態を意図的に作り出している。
class LocalProcessRuntimeCapacityTest {
    @TempDir
    Path directory;

    // 【補足】手順:
    // 1. 16 個の起動を始め、16 個のワーカーが PID ファイルを書くまで待つ
    // 2. 17 個目（overflow）は容量エラーで、PID ファイルも作られない（起動前に拒否）
    // 3. 1 個目の CompletableFuture を cancel してもワーカーは生きており、枠は解放されない
    //    （呼び出し側が待つのをやめただけで、プロセスは実在するため）
    // 4. 2 個目のワーカーを強制終了すると、その起動は容量以外の理由で失敗し、枠が 1 つ空く
    // 5. 空いた枠で overflow の起動が受け付けられ（Awaitility で受付まで再試行）、ハンドシェイク待ちに入る
    // 6. 最後に、すべてのワーカープロセスが終了していることを確認する（close による後片付け）
    @Test
    void refusesExcessStartupWithoutSpawningAndKeepsCancelledStartupCounted() throws Exception {
        LocalProcessRuntimeProvisionerTest.requireNode();
        Path script = directory.resolve("waiting-worker.mjs");
        Files.writeString(script, """
                import { renameSync, writeFileSync } from 'node:fs';
                import { join } from 'node:path';
                let input = '';
                process.stdin.setEncoding('utf8');
                process.stdin.on('data', chunk => input += chunk);
                process.stdin.on('end', () => {
                  const boot = JSON.parse(input);
                  const marker = join(process.argv[2], boot.leaseId + '.pid');
                  writeFileSync(marker + '.tmp', String(process.pid));
                  renameSync(marker + '.tmp', marker);
                  setInterval(() => {}, 1000);
                });
                """);
        RuntimeScope scope = new RuntimeScope("tenant", "workspace", "1", "/workspace",
                "sha256:" + "a".repeat(64), "workspace");
        RuntimeProvisionRequest request = new RuntimeProvisionRequest(scope, null, "local-process");
        List<RuntimeProvisionSeed> seeds = new ArrayList<>();
        List<CompletableFuture<RuntimeLease>> starts = new ArrayList<>();
        try (var provisioner = new LocalProcessRuntimeProvisioner(
                List.of("node", script.toString(), directory.toString()), directory, new HttpRuntimeTransport())) {
            for (int index = 0; index < 16; index++) {
                RuntimeProvisionSeed seed = RuntimeProvisionSeed.create("binding-" + index, 1);
                seeds.add(seed);
                starts.add(provisioner.provision(request, seed).toCompletableFuture());
            }
            await().atMost(Duration.ofSeconds(15)).until(() -> workerCount() == 16);
            RuntimeProvisionSeed overflow = RuntimeProvisionSeed.create("overflow", 1);
            assertCapacity(provisioner.provision(request, overflow));
            assertFalse(Files.exists(marker(overflow)), "capacity refusal must precede process creation");

            assertTrue(starts.getFirst().cancel(true));
            assertTrue(worker(seeds.getFirst()).isAlive());
            assertCapacity(provisioner.provision(request, overflow));
            assertEquals(16, workerCount(), "cancelling the stage must not free a running startup slot");

            ProcessHandle failedWorker = worker(seeds.get(1));
            failedWorker.destroyForcibly();
            failedWorker.onExit().get(5, TimeUnit.SECONDS);
            assertNotEquals("runtime_local_capacity", failure(starts.get(1)).getCode());
            var retry = new AtomicReference<CompletableFuture<RuntimeLease>>();
            await().atMost(Duration.ofSeconds(5)).until(() -> {
                CompletableFuture<RuntimeLease> candidate = provisioner.provision(request, overflow).toCompletableFuture();
                if (candidate.isCompletedExceptionally()) {
                    assertCapacity(candidate);
                    return false;
                }
                retry.set(candidate);
                return true;
            });
            await().atMost(Duration.ofSeconds(5)).until(() -> Files.exists(marker(overflow)));
            assertFalse(retry.get().isDone(), "a released slot must admit the next worker handshake");
            ProcessHandle retryWorker = worker(overflow);
            retryWorker.destroyForcibly();
            retryWorker.onExit().get(5, TimeUnit.SECONDS);
            assertNotEquals("runtime_local_capacity", failure(retry.get()).getCode());
        }
        try (var markers = Files.list(directory)) {
            for (Path marker : markers.filter(path -> path.toString().endsWith(".pid")).toList()) {
                long pid = Long.parseLong(Files.readString(marker));
                await().atMost(Duration.ofSeconds(5)).until(() -> ProcessHandle.of(pid)
                        .map(process -> !process.isAlive()).orElse(true));
            }
        }
    }

    // 【補足】PID ファイルの数＝起動済みワーカーの数。marker / worker は seed（leaseId）に対応する PID ファイル・プロセスを返す。
    private long workerCount() throws Exception {
        try (var files = Files.list(directory)) {
            return files.filter(path -> path.toString().endsWith(".pid")).count();
        }
    }

    private Path marker(RuntimeProvisionSeed seed) {
        return directory.resolve(seed.getLeaseId() + ".pid");
    }

    private ProcessHandle worker(RuntimeProvisionSeed seed) throws Exception {
        return ProcessHandle.of(Long.parseLong(Files.readString(marker(seed)))).orElseThrow();
    }

    // 【補足】容量エラー（503 runtime_local_capacity・再試行可能）であることを確認する。
    private static void assertCapacity(CompletionStage<?> stage) {
        RuntimeBrokerException failure = failure(stage);
        assertEquals(503, failure.getStatusCode());
        assertEquals("runtime_local_capacity", failure.getCode());
        assertTrue(failure.isRetryable());
    }

    private static RuntimeBrokerException failure(CompletionStage<?> stage) {
        ExecutionException failure = assertThrows(ExecutionException.class,
                () -> stage.toCompletableFuture().get(2, TimeUnit.SECONDS));
        return assertInstanceOf(RuntimeBrokerException.class, failure.getCause());
    }
}
