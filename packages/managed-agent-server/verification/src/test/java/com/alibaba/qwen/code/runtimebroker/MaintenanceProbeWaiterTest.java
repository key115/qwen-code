package com.alibaba.qwen.code.runtimebroker;

import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerService;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;

import java.net.URI;
import java.time.Duration;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

// 【補足】このファイルの役割: RuntimeBrokerService の「メンテナンス時の観測（probe）」中の振る舞いを検証する単体テスト。
// メンテナンス処理（server 側 maintenance/WorkspaceRecoveryCommand など）が recoverBinding() で
// 既存バインディング（ランタイムとワークスペースの紐付け）の健全性を再確認している最中に、
// 通常の warm/acquire 要求が来た場合、それらは失敗も再プロビジョニングもせず「確認が終わるのを待ち」、
// 結果が健全（READY）なら同じバインディングをそのまま使い続けることを確認する。
// 無いと困ること: 観測中に新しいランタイムを作り直したりエラーを返したりすると、健全な環境が無駄に壊される。
class MaintenanceProbeWaiterTest {
    @Test
    void healthyBindingRemainsUsableDuringMaintenanceObservation() throws Exception {
        var scope = new RuntimeScope("tenant", "workspace", "1", "/workspace", "capability", "workspace");
        var handle = new RuntimeResourceHandle("local-process", 2, Map.of("resourceId", "runtime-resource"));
        // 【補足】attestations: 実体検証（attest）が呼ばれた回数。probe が実際に検証を始めたかの判定に使う。
        var attestations = new AtomicInteger();
        // 【補足】gate: attest の完了を外部から止めたり進めたりするための「関門」。
        // 中身の CompletableFuture が未完了の間、attest の結果も返らない（＝probe が検証途中で止まる）。
        // AtomicReference にしているのは、テスト途中で別の Future に差し替えるため（匿名クラスから参照するので final 相当が必要）。
        var gate = new AtomicReference<CompletableFuture<Void>>(CompletableFuture.completedFuture(null));
        // 【補足】プロビジョナー（ランタイムを用意する部品）のスタブ。常に同じリソース・同じリースを即座に返し、
        // reconcile（状態照合）でも「準備完了（ready）」を返す。旧 API の provision(request) は呼ばれてはならない。
        RuntimeProvisioner provisioner = new RuntimeProvisioner() {
            @Override
            public String kind() { return "local-process"; }
            @Override
            public CompletionStage<RuntimeLease> provision(RuntimeProvisionRequest request) {
                throw new AssertionError("legacy provision must not be used");
            }
            @Override
            public CompletionStage<RuntimeResourceHandle> ensureResource(RuntimeProvisionRequest request,
                    RuntimeProvisionSeed seed, RuntimeResourceHandle known) {
                return CompletableFuture.completedFuture(handle);
            }
            @Override
            public CompletionStage<RuntimeLease> provision(RuntimeProvisionRequest request, RuntimeProvisionSeed seed) {
                return CompletableFuture.completedFuture(new RuntimeLease(seed.getProvisionalRuntimeId(),
                        URI.create("http://127.0.0.1:4190"), seed.getToken(), seed.getLeaseId(), seed.getEpoch())); // 【補足】seed の値をそのまま使ったリースを返す
            }
            @Override
            public CompletionStage<RuntimeObservation> reconcile(RuntimeProvisionRequest request,
                    RuntimeProvisionSeed seed, RuntimeResourceHandle saved, RuntimeLease lastLease) {
                return CompletableFuture.completedFuture(RuntimeObservation.ready(handle,
                        URI.create("http://127.0.0.1:4190"), seed.getProvisionalRuntimeId(), seed.getLeaseId(), // 【補足】照合結果は常に「準備完了」
                        seed.getEpoch()));
            }
            @Override
            public boolean supportsStartupRecovery(RuntimeResourceHandle saved) { return true; }
            @Override
            public CompletionStage<Void> release(RuntimeProvisionRequest request, RuntimeLease lease) {
                return CompletableFuture.completedFuture(null);
            }
        };
        // 【補足】トランスポート（ランタイムと通信する部品）のスタブ。attest だけが gate に従って結果を遅延させ、
        // それ以外（acquire/control/execute/cancel/release）は即座に成功を返す。
        RuntimeTransport transport = new RuntimeTransport() {
            @Override
            public CompletionStage<RuntimeAttestation> attest(RuntimeLease lease, RuntimeProvisionRequest request,
                    RuntimeProvisionSeed seed) {
                attestations.incrementAndGet();
                return gate.get().thenApply(ignored -> new RuntimeAttestation(lease.getRuntimeInstanceId(),
                        seed.getGatewayIncarnation(), lease.getLeaseId(), lease.getEpoch(), request.getScope(),
                        seed.getProvisionRequestId()));
            }
            @Override
            public CompletionStage<Void> acquire(RuntimeLease lease, RuntimeSession session) {
                return CompletableFuture.completedFuture(null);
            }
            @Override
            public CompletionStage<Object> control(RuntimeLease lease, RuntimeSession session,
                    Map<String, Object> operation) {
                return CompletableFuture.completedFuture(operation);
            }
            @Override
            public CompletionStage<Map<String, Object>> execute(RuntimeLease lease, RuntimeSession session,
                    Map<String, Object> reference) {
                return CompletableFuture.completedFuture(Map.of());
            }
            @Override
            public CompletionStage<Map<String, Object>> cancel(RuntimeLease lease, RuntimeSession session,
                    Map<String, Object> reference) {
                return CompletableFuture.completedFuture(Map.of());
            }
            @Override
            public CompletionStage<Boolean> release(RuntimeLease lease, RuntimeSession session) {
                return CompletableFuture.completedFuture(true);
            }
        };
        // 【補足】永続化には MySQL 互換モードのインメモリ H2 を使い、本番と同じスキーマを初期化する。
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:maintenance-probe-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema.initialize(source);
        try (var service = new RuntimeBrokerService(ignored -> CompletableFuture.completedFuture(scope), provisioner,
                transport, new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32])),
                new JdbcRuntimeSessionRepository(source),
                new JdbcToolExecutionRepository(source), "broker", Duration.ofSeconds(5), Duration.ofSeconds(5))) {
            // 【補足】手順 1: まず warm で READY なバインディングを 1 つ作る（gate は開いているので即完了）。
            var ready = service.warm("harness").toCompletableFuture().get(2, TimeUnit.SECONDS);
            // 【補足】手順 2: gate を未完了の Future（parked）に差し替えてから recoverBinding（メンテナンス観測）を開始し、
            // attest が呼ばれる（回数が増える）まで最大 2 秒ポーリングで待つ。これで probe が「検証途中で停止中」になる。
            int before = attestations.get();
            var parked = new CompletableFuture<Void>();
            gate.set(parked);
            var probe = service.recoverBinding(ready.getBindingId(), ready.getGeneration()).toCompletableFuture();
            long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(2);
            while (attestations.get() == before && System.nanoTime() < deadline) {
                Thread.sleep(5);
            }
            assertTrue(attestations.get() > before);

            // 【補足】手順 3: probe の最中に warm と acquire を要求する。どちらも即座に失敗せず「待ち状態（未完了）」であること。
            var warm = service.warm("harness").toCompletableFuture();
            var acquire = service.acquire("harness", "runtime-session", "bootstrap").toCompletableFuture();
            assertFalse(warm.isDone());
            assertFalse(acquire.isDone());

            // 【補足】手順 4: gate を開いて probe の検証を完了させる。probe は READY で終わり、
            // 待っていた warm/acquire も元と同じ bindingId で成功する（作り直されていない）ことを確認する。
            gate.set(CompletableFuture.completedFuture(null));
            parked.complete(null);
            assertEquals(RuntimeBindingRecord.State.READY, probe.get(2, TimeUnit.SECONDS).getState());
            var warmed = warm.get(2, TimeUnit.SECONDS);
            var acquired = acquire.get(2, TimeUnit.SECONDS);
            assertEquals(RuntimeBindingRecord.State.READY, warmed.getState());
            assertEquals(ready.getBindingId(), warmed.getBindingId());
            assertEquals(RuntimeSessionRecord.State.READY, acquired.getState());
            assertEquals(ready.getBindingId(), acquired.getBindingId());
        }
    }
}
