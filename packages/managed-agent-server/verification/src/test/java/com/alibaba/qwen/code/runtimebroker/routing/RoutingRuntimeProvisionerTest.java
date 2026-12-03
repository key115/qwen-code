package com.alibaba.qwen.code.runtimebroker.routing;

import com.alibaba.qwen.code.runtimebroker.RuntimeAttestation;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeDrainReceipt;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeObservation;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.RuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerService;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;

import java.net.URI;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.TimeUnit;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

// 【補足】このファイルの役割: RoutingRuntimeProvisioner（runtime-broker モジュール）の単体テスト。
// RoutingRuntimeProvisioner は複数のプロバイダー（local-process・ssh-process など）を束ね、
// 「リクエストに保存されたプロバイダー種別（provisionerKind）」に従って処理を振り分けるルーター。
// server モジュールの EmbeddedRuntimeBroker が、ローカルと SSH を併用する構成で生成する。
// 重要な性質は「不明な種別のときに別のプロバイダーへ黙ってフォールバックしない」こと。
// 誤ったプロバイダーに振り分けると、別ホストのランタイムを起動・停止したりリースを取り違えたりするため。
// テストでは下部の Provider（起動・停止・観測の回数を数えるだけの偽プロバイダー）と、
// H2 のインメモリ DB（MySQL 互換モード）を使った本物の JDBC リポジトリを組み合わせている。
class RoutingRuntimeProvisionerTest {
    private static final RuntimeScope SCOPE = new RuntimeScope("tenant", "workspace", "1", "/workspace/project",
            WorkspaceExecutionProfile.CAPABILITY_DIGEST, "session");

    // 【補足】種別の選択とフォールバック禁止を確認する。
    // 1. セレクター（scope -> 種別名 のラムダ）に従い、workspaceId が "remote" なら ssh、それ以外は local の
    //    リクエストを作る。ルーター自身の名前 "routing" は「実在する種別」としては扱わない。
    // 2. 保存された種別が "unknown" の provision() は例外になり、どのプロバイダーも起動しない（starts=0）。
    // 3. try-with-resources を抜けるとルーターの close() が各プロバイダーを 1 回ずつ close する。
    // 4. セレクターが登録されていない種別（ssh-process）を返した場合も、local に代用せず例外にする。
    @Test
    void selectsRealKindsAndNeverFallsBackWhenASelectorOrSavedKindIsUnknown() {
        var local = new Provider("local-process", false);
        var ssh = new Provider("ssh-process", true);
        try (var router = new RoutingRuntimeProvisioner(Map.of(local.kind(), local, ssh.kind(), ssh),
                scope -> scope.getWorkspaceId().equals("remote") ? ssh.kind() : local.kind())) {
            assertEquals(local.kind(), router.createRequest(SCOPE, "harness").getProvisionerKind());
            assertEquals(ssh.kind(), router.createRequest(new RuntimeScope("tenant", "remote", "1",
                    "/workspace/project", SCOPE.getCapabilityDigest(), "session"), "harness").getProvisionerKind());
            assertTrue(router.supportsKind(ssh.kind()));
            assertFalse(router.supportsKind("routing"));
            assertThrows(RuntimeBrokerException.class, () -> router.provision(
                    new RuntimeProvisionRequest(SCOPE, "harness", "unknown")));
            assertEquals(0, local.starts);
            assertEquals(0, ssh.starts);
        }
        assertEquals(1, local.closes);
        assertEquals(1, ssh.closes);
        try (var router = new RoutingRuntimeProvisioner(Map.of(local.kind(), local), scope -> "ssh-process")) {
            assertThrows(RuntimeBrokerException.class, () -> router.createRequest(SCOPE, "harness"));
        }
    }

    // 【補足】復旧（startup recovery）・drain 停止などの「能力の問い合わせ」が、保存済みの種別のプロバイダーに
    // 正しく委譲されることを確認する。
    // - 引数なしの supportsDrainedStop()（全体設定）は false: ssh が対応していても local が非対応なので、
    //   一方の能力を全体の許可にしてはいけない。バインディング指定版は ssh のものなので true。
    // - ハンドルの種別が local のときの ensureResource は例外（リクエストは ssh なので種別が食い違う）。
    // - durable な ssh では release() 後もリースは使用可能のまま（永続リソースは破棄要求だけでは消えない）。
    // - reconcile()（既存リソースの状態を観測し直す）も ssh に委譲される。
    // バインディング記録は H2 上の JdbcRuntimeBindingRepository で実際に作成している。
    @Test
    void routesRecoveryAndDrainCapabilitiesForTheSavedProvider() throws Exception {
        var local = new Provider("local-process", false);
        var ssh = new Provider("ssh-process", true);
        try (var router = new RoutingRuntimeProvisioner(Map.of(local.kind(), local, ssh.kind(), ssh), scope -> ssh.kind())) {
            var request = router.createRequest(SCOPE, "harness");
            var bindings = new JdbcRuntimeBindingRepository(source(), new AesGcmSecretProtector("test", new byte[32]));
            var binding = bindings.findOrCreate(request);
            assertFalse(router.supportsDrainedStop(), "one provider cannot enable another provider's global gate");
            assertTrue(router.supportsDrainedStop(binding));
            assertTrue(router.supportsStartupRecovery(new RuntimeResourceHandle(ssh.kind(), 1, Map.of())));
            assertFalse(router.supportsStartupRecovery(new RuntimeResourceHandle(local.kind(), 1, Map.of())));
            assertThrows(RuntimeBrokerException.class, () -> router.ensureResource(request,
                    RuntimeProvisionSeed.create("binding", 1), new RuntimeResourceHandle(local.kind(), 1, Map.of())));
            assertEquals(0, local.observations);
            var seed = RuntimeProvisionSeed.create("binding", 1);
            var lease = await(router.provision(request, seed));
            assertEquals(1, ssh.starts);
            assertTrue(router.isUsable(lease));
            await(router.release(request, lease));
            assertTrue(router.isUsable(lease), "a durable discard cannot invalidate a winning observer");
            await(router.reconcile(request, seed, new RuntimeResourceHandle(ssh.kind(), 1, Map.of()), lease));
            assertEquals(1, ssh.observations);
        }
    }

    // 【補足】release() 後に、ルーターがリースの振り分け情報を忘れる（leaseReleaser に通知する）のは
    // 委譲先が実際に停止した（isUsable=false になった）ときだけであることを、durable=false/true の両方で確認する。
    // - durable=false（local）: release で停止 → 使用不可になり、released リストにリースが入る。
    // - durable=true（ssh）: release しても動き続ける → 使用可能のまま、released は空。
    // 4 引数コンストラクタの (kind, lease) -> {} はリース登録時のコールバック（ここでは何もしない）、
    // released::add はリース解放時のコールバック（メソッド参照）。
    @Test
    void releaseForgetsOnlyADelegateThatHasActuallyStopped() throws Exception {
        for (boolean durable : List.of(false, true)) {
            var provider = new Provider(durable ? "ssh-process" : "local-process", durable);
            var released = new ArrayList<RuntimeLease>();
            try (var router = new RoutingRuntimeProvisioner(Map.of(provider.kind(), provider), scope -> provider.kind(),
                    (kind, lease) -> {}, released::add)) {
                var request = router.createRequest(SCOPE, "harness");
                var lease = await(router.provision(request));
                await(router.release(request, lease));
                assertEquals(durable, router.isUsable(lease));
                assertEquals(durable ? List.of() : List.of(lease), released);
            }
        }
    }

    // 【補足】drain 停止（stopDrained: 処理を捌き切ってから止める）で、ルーティング情報を忘れるのは
    // 「対象バインディングに一致する停止の受領証（RuntimeDrainReceipt）」が返ったときだけであることを確認する。
    // 手順:
    // 1. DB にバインディングを作り、操作権（claim）を取ってプロビジョニングし、READY → DRAINING の記録を作る。
    // 2. badProof=true で別バインディング ID の受領証を返させる → 一致しないのでリースは使用可能のまま、解放通知なし。
    // 3. badProof=false で正しい受領証 → リースは使用不可になり、解放通知が 1 回届く。
    // 誤った受領証で忘れてしまうと、まだ動いているランタイムを見失う（孤児プロセスになる）ため。
    @Test
    void retirementForgetsRoutingOnlyAfterAMatchingStopReceipt() throws Exception {
        var provider = new Provider("local-process", true);
        var released = new ArrayList<RuntimeLease>();
        try (var router = new RoutingRuntimeProvisioner(Map.of(provider.kind(), provider), scope -> provider.kind(),
                (kind, lease) -> {}, released::add)) {
            var request = router.createRequest(SCOPE, "harness");
            var bindings = new JdbcRuntimeBindingRepository(source(), new AesGcmSecretProtector("test", new byte[32]));
            var binding = bindings.findOrCreate(request);
            var claim = bindings.claimOperation(binding.getBindingId(), "owner", Duration.ofMinutes(1));
            var lease = await(router.provision(request, claim.getProvisionSeed()));
            var ready = claim.withAttestation(lease, new RuntimeResourceHandle(provider.kind(), 1, Map.of()),
                    Instant.now(), Instant.now());
            var draining = ready.withDrainRequested(true, Instant.now())
                    .withState(RuntimeBindingRecord.State.DRAINING, lease, Instant.now());
            provider.badProof = true;
            assertFalse(await(router.stopDrained(draining)).matches(draining));
            assertTrue(router.isUsable(lease));
            assertTrue(released.isEmpty());
            provider.badProof = false;
            assertTrue(await(router.stopDrained(draining)).matches(draining));
            assertFalse(router.isUsable(lease));
            assertEquals(List.of(lease), released);
        }
    }

    // 【補足】ブローカー（RuntimeBrokerService）再起動後の復旧（recoverBinding）が、ルーター経由で
    // 「保存された種別 ssh-process」のプロバイダーに届き、ルーター名 "routing" で探そうとしないことを確認する。
    // 手順:
    // 1. 別の所有者 "setup" として、DB 上にバインディングを作り、プロビジョニング・attestation（本人確認情報）の記録・
    //    操作権の解放まで済ませる（＝前回のブローカープロセスが作った状態を再現）。
    // 2. RuntimeTransport は匿名クラスで実装し、attest()（ランタイムが期待どおりの相手かの確認）だけ成功させ、
    //    Session 取得・制御・ツール実行などは呼ばれたら AssertionError で失敗させる（復旧で余計な通信をしない確認）。
    // 3. recoverBinding 後に状態が READY、reconcile が 1 回、starts は 1 のまま（新規起動せず既存リソースを観測して引き継ぐ）。
    @Test
    void brokerAdoptsThroughRouterUsingTheSavedKindInsteadOfTheRouterName() throws Exception {
        var provider = new Provider("ssh-process", true);
        var source = source();
        var bindings = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32]));
        var request = provider.createRequest(SCOPE, "harness");
        var initial = bindings.findOrCreate(request);
        var claimed = bindings.claimOperation(initial.getBindingId(), "setup", Duration.ofSeconds(30));
        var seed = claimed.getProvisionSeed();
        var handle = new RuntimeResourceHandle(provider.kind(), 1, Map.of());
        var lease = await(provider.provision(request, seed));
        bindings.compareAndSet(claimed, claimed.withAttestation(lease, handle, Instant.now(), Instant.now()));
        bindings.releaseOperation(initial.getBindingId(), "setup", claimed.getOperationGeneration());
        RuntimeTransport transport = new RuntimeTransport() {
            @Override
            public CompletionStage<RuntimeAttestation> attest(RuntimeLease observed, RuntimeProvisionRequest saved,
                    RuntimeProvisionSeed savedSeed) {
                return CompletableFuture.completedFuture(new RuntimeAttestation(savedSeed.getProvisionalRuntimeId(),
                        savedSeed.getGatewayIncarnation(), savedSeed.getLeaseId(), savedSeed.getEpoch(), saved.getScope(),
                        savedSeed.getProvisionRequestId()));
            }

            @Override
            public CompletionStage<Void> acquire(RuntimeLease observed, RuntimeSession session) {
                throw new AssertionError("Recovery must not acquire a Session");
            }

            @Override
            public CompletionStage<Object> control(RuntimeLease observed, RuntimeSession session,
                    Map<String, Object> operation) {
                throw new AssertionError("Recovery must not send controls");
            }

            @Override
            public CompletionStage<Map<String, Object>> execute(RuntimeLease observed, RuntimeSession session,
                    Map<String, Object> reference) {
                throw new AssertionError("Recovery must not execute tools");
            }

            @Override
            public CompletionStage<Map<String, Object>> cancel(RuntimeLease observed, RuntimeSession session,
                    Map<String, Object> reference) {
                throw new AssertionError("Recovery must not cancel tools");
            }

            @Override
            public CompletionStage<Boolean> release(RuntimeLease observed, RuntimeSession session) {
                throw new AssertionError("Recovery must not release a Session");
            }
        };
        try (var router = new RoutingRuntimeProvisioner(Map.of(provider.kind(), provider), ignored -> provider.kind());
                var service = new RuntimeBrokerService(ignored -> CompletableFuture.completedFuture(SCOPE), router, transport,
                        bindings, new JdbcRuntimeSessionRepository(source), new JdbcToolExecutionRepository(source),
                        "restored", Duration.ofSeconds(10), Duration.ofSeconds(10))) {
            var restored = await(service.recoverBinding(initial.getBindingId(), initial.getGeneration()));
            assertEquals(RuntimeBindingRecord.State.READY, restored.getState());
            assertEquals(1, provider.observations);
            assertEquals(1, provider.starts, "recovery observes the original resource instead of provisioning");
        }
    }

    // 【補足】テストごとに一意な名前の H2 インメモリ DB を作り、管理用スキーマを初期化して返す。
    // MODE=MySQL で本番の MySQL に近い SQL 方言にし、DB_CLOSE_DELAY=-1 で接続が全部閉じても DB を保持する。
    private static JdbcDataSource source() {
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:routing-" + UUID.randomUUID() + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema.initialize(source);
        return source;
    }

    // 【補足】非同期結果（CompletionStage）を最大 5 秒待って取り出すヘルパー。ハング時にテストが止まり続けるのを防ぐ。
    private static <T> T await(CompletionStage<T> stage) throws Exception {
        return stage.toCompletableFuture().get(5, TimeUnit.SECONDS);
    }

    // 【補足】テスト用の偽プロバイダー。実際のプロセスは起動せず、呼ばれた回数（starts/closes/observations）を数える。
    // durable=true は「release しても止まらない永続リソース（SSH 側のような）」を表し、drain 停止と起動時復旧に対応する。
    // live は isUsable() の結果、badProof=true にすると stopDrained() が誤ったバインディング ID の受領証を返す。
    private static final class Provider implements RuntimeProvisioner {
        private final String kind;
        private final boolean durable;
        private int starts;
        private int closes;
        private int observations;
        private boolean live = true;
        private boolean badProof;

        private Provider(String kind, boolean durable) {
            this.kind = kind;
            this.durable = durable;
        }

        @Override
        public void close() {
            closes++;
        }

        @Override
        public String kind() {
            return kind;
        }

        @Override
        public CompletionStage<RuntimeLease> provision(RuntimeProvisionRequest request) {
            return provision(request, RuntimeProvisionSeed.create("binding", 1));
        }

        @Override
        public CompletionStage<RuntimeLease> provision(RuntimeProvisionRequest request, RuntimeProvisionSeed seed) {
            starts++;
            return CompletableFuture.completedFuture(new RuntimeLease(seed.getProvisionalRuntimeId(),
                    URI.create("http://127.0.0.1:40000"), seed.getToken(), seed.getLeaseId(), seed.getEpoch()));
        }

        @Override
        public CompletionStage<RuntimeObservation> reconcile(RuntimeProvisionRequest request, RuntimeProvisionSeed seed,
                RuntimeResourceHandle handle, RuntimeLease lease) {
            observations++;
            return CompletableFuture.completedFuture(RuntimeObservation.ready(handle, lease.getEndpoint(),
                    lease.getRuntimeInstanceId(), lease.getLeaseId(), lease.getEpoch()));
        }

        @Override
        public boolean supportsDrainedStop() {
            return durable;
        }

        @Override
        public boolean isUsable(RuntimeLease lease) {
            return live;
        }

        @Override
        public CompletionStage<Void> release(RuntimeProvisionRequest request, RuntimeLease lease) {
            if (!durable) live = false;
            return CompletableFuture.completedFuture(null);
        }

        @Override
        public CompletionStage<RuntimeDrainReceipt> stopDrained(RuntimeBindingRecord binding) {
            if (!badProof) live = false;
            return CompletableFuture.completedFuture(new RuntimeDrainReceipt(
                    badProof ? "wrong-binding" : binding.getBindingId(), binding.getGeneration(),
                    binding.getProvisionSeed().getProvisionRequestId(), binding.getResourceHandle(), Instant.now()));
        }

        @Override
        public boolean supportsStartupRecovery(RuntimeResourceHandle handle) {
            return durable && handle != null && kind.equals(handle.getKind());
        }
    }
}
