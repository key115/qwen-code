package com.alibaba.qwen.code.runtimebroker.provisioning.external;

import com.alibaba.qwen.code.runtimebroker.JsonCodec;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeObservation;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.adapter.HttpRuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerService;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalRuntimeClient;
import com.sun.net.httpserver.HttpServer;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;

import javax.sql.DataSource;

import java.net.InetSocketAddress;
import java.net.URI;
import java.time.Duration;
import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.CompletionStage;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

// 【補足】このファイルの役割: ExternalRuntimeProvisioner（runtime-external/.../ExternalRuntimeProvisioner.java）の
// テスト。このクラスは、Session 専用の一時ワーカー（Runtime）を外部 HTTP プロバイダーに作らせ、
// その識別・復旧・容量管理を Broker 側で担う（種別 external-scratch）。
// 主な流れ: ensureResource()（論理ハンドルを作り配置枠を確保。プロバイダーはまだ呼ばない）
//   → provision()（プロバイダーへ POST し、observe で RUNNING になるまでポーリング → RuntimeLease を返す）
//   → reconcile()/confirm()（Broker 再起動後や確認時に、同じワーカーかを観測して判定）。
// 外部プロバイダーは下部のフェイク実装 Provider（ExternalRuntimeClient を実装）で置き換え、呼び出し回数や
// 返す状態・失敗を自由に操作できるようにしている。後半の broker* テストは RuntimeBrokerService と
// H2 インメモリ DB（MySQL 互換モード）を組み合わせ、永続化を含めた結合的な振る舞いを検証する。
// 非同期 API（CompletionStage）は join() ヘルパーで待ち、失敗は CompletionException.getCause() で取り出す。
class ExternalRuntimeProvisionerTest {
    // 【補足】1 つ目のプロビジョナーでハンドルとリースを作った後、新しいプロビジョナー（Broker 再起動を模擬）で
    // reconcile すると、プロバイダーへ再度 provision せず（provisions=1 のまま）元のハンドル・エンドポイントを
    // 復元できることを確認する。
    // あわせて、ensureResource の段階ではプロバイダーを呼ばないこと、プロバイダーへ送る boot/scope の内容、
    // ハンドルの JSON にトークンが含まれないこと、release() がワーカーを止めず lease が使える状態のままであることも確認する。
    @Test
    void restoresOriginalHandleWithoutProvisioningOrStoppingWorker() {
        var api = new Provider();
        var seed = RuntimeProvisionSeed.create("binding", 1);
        RuntimeResourceHandle handle;
        RuntimeProvisionRequest request;
        RuntimeLease lease;
        try (var first = provisioner(api)) {
            request = request(first);
            handle = join(first.ensureResource(request, seed, null));
            assertEquals(Map.of("requestId", seed.getProvisionRequestId()), handle.getValue().get("provider"));
            assertEquals(0, api.provisions);
            assertEquals(0, api.observations);
            lease = join(first.provision(request, seed));
            assertEquals(seed.getToken(), lease.getToken());
            assertFalse(handle.toJson().contains(seed.getToken()));
            var boot = (Map<?, ?>) api.provisionRequest.get("boot");
            assertEquals(seed.getToken(), boot.get("token"));
            assertEquals(seed.getLeaseId(), boot.get("leaseId"));
            assertEquals(seed.getGatewayIncarnation(), boot.get("runtimeIncarnation"));
            assertEquals("/workspace", boot.get("workspaceCwd"));
            var scope = (Map<?, ?>) api.provisionRequest.get("scope");
            assertEquals("tenant", scope.get("tenantId"));
            assertEquals("workspace", scope.get("workspaceId"));
            assertEquals("1", scope.get("workspaceGeneration"));
            assertEquals("/workspace", scope.get("workspaceCwd"));
            assertEquals("session", scope.get("isolationClass"));
            assertEquals("harness", scope.get("isolationKey"));
        }
        try (var restored = provisioner(api)) {
            var observed = join(restored.reconcile(request, seed, handle, lease));
            assertEquals(RuntimeObservation.Outcome.READY, observed.getOutcome());
            assertEquals(handle, observed.getHandle());
            assertEquals(lease.getEndpoint(), observed.getEndpoint());
            join(restored.release(request, lease));
            assertTrue(restored.isUsable(lease));
        }
        assertEquals(1, api.provisions);
        assertEquals(seed.getProvisionRequestId(), api.observeRequest.get("provisionRequestId"));
        assertEquals(api.provisionRequest.get("identity"), api.observeRequest.get("identity"));
        assertEquals(api.provisionRequest.get("handle"), api.observeRequest.get("handle"));
    }

    // 【補足】プロバイダーが「別のハンドル」を返したり、ハンドルを返さなかったり（忘れた）した場合に、
    // 409 runtime_broker_resource_conflict・再試行不可で拒否することを確認する（別人のワーカーを掴む事故の防止）。
    // また、同じ seed・ハンドルでもスコープ（テナント）が異なる要求で reconcile すると、プロバイダーに
    // 問い合わせる前（observations=0）に CONFLICT と判定することも確認する。
    @Test
    void refusesReplacementHandleAndScopeDrift() {
        var api = new Provider();
        var seed = RuntimeProvisionSeed.create("binding", 1);
        try (var provider = provisioner(api)) {
            var request = request(provider);
            var handle = join(provider.ensureResource(request, seed, null));
            api.handle = Map.of("requestId", "replacement");
            assertEquals(handle, join(provider.ensureResource(request, seed, handle)));
            var mismatch = (RuntimeBrokerException) assertThrows(CompletionException.class,
                    () -> join(provider.provision(request, seed))).getCause();
            assertEquals(409, mismatch.getStatusCode());
            assertEquals("runtime_broker_resource_conflict", mismatch.getCode());
            assertFalse(mismatch.isRetryable());
            api.handle = null;
            var forgotten = (RuntimeBrokerException) assertThrows(CompletionException.class,
                    () -> join(provider.provision(request, seed))).getCause();
            assertEquals(409, forgotten.getStatusCode());
            assertEquals("runtime_broker_resource_conflict", forgotten.getCode());
            assertFalse(forgotten.isRetryable());
            assertEquals(1, api.provisions);
            var otherScope = provider.createRequest(new RuntimeScope("other-tenant", "workspace", "1", "/workspace",
                    "sha256:" + "a".repeat(64), "session"), "harness");
            assertEquals(RuntimeObservation.Outcome.CONFLICT,
                    join(provider.reconcile(otherScope, seed, handle, null)).getOutcome());
            assertEquals(0, api.observations);
        }
    }

    // 【補足】プロバイダーへの問い合わせが一時障害（503）なら UNKNOWN（判断保留）とし、lease は使える・確認の再試行も可。
    // 障害が直れば READY に戻る。一方、プロバイダーが GONE（ワーカー消滅）を返したら CONFLICT とし、
    // lease を使用不可にする。どの場合も代わりのワーカーを勝手に作らない（provisions=1 のまま）。
    @Test
    void timeoutIsUnknownAndGoneCannotCreateAReplacement() {
        var api = new Provider();
        var seed = RuntimeProvisionSeed.create("binding", 1);
        try (var provider = provisioner(api)) {
            var request = request(provider);
            var handle = join(provider.ensureResource(request, seed, null));
            var lease = join(provider.provision(request, seed));
            api.failure = new RuntimeBrokerException(503, "offline", "offline", true);
            assertEquals(RuntimeObservation.Outcome.UNKNOWN,
                    join(provider.reconcile(request, seed, handle, lease)).getOutcome());
            assertTrue(provider.isUsable(lease));
            assertTrue(provider.canRetryFailedConfirm(lease));
            api.failure = null;
            assertEquals(RuntimeObservation.Outcome.READY,
                    join(provider.reconcile(request, seed, handle, lease)).getOutcome());
            api.state = "GONE";
            assertEquals(RuntimeObservation.Outcome.CONFLICT,
                    join(provider.reconcile(request, seed, handle, lease)).getOutcome());
            assertFalse(provider.isUsable(lease));
            assertFalse(provider.canRetryFailedConfirm(lease));
            assertEquals(1, api.provisions);
        }
    }

    // 【補足】lease がまだ無い（provision 応答が届く前に Broker が落ちた等）状態で reconcile し、
    // プロバイダーも UNKNOWN と答えた場合、観測は 1 回だけ行い、新たに provision（資源の割り当て）はしないことを確認する。
    @Test
    void missingOperationObservationDoesNotAllocate() {
        var api = new Provider();
        api.state = "UNKNOWN";
        var seed = RuntimeProvisionSeed.create("binding", 1);
        try (var provider = provisioner(api)) {
            var request = request(provider);
            var handle = join(provider.ensureResource(request, seed, null));
            var observed = join(provider.reconcile(request, seed, handle, null));
            assertEquals(RuntimeObservation.Outcome.UNKNOWN, observed.getOutcome());
            assertNull(observed.getEndpoint());
            assertEquals(0, api.provisions);
            assertEquals(1, api.observations);
        }
    }

    // 【補足】reattach をサポートする設定（匿名サブクラスで supportsReattach を true に上書き）でも、
    // lease のエンドポイントが記録と食い違えば、プロバイダーへ reattach を送る前に CONFLICT とすることを確認する。
    @Test
    void disagreeingLeaseEndpointConflictsBeforeAnyProviderReattach() {
        var api = new Provider();
        var seed = RuntimeProvisionSeed.create("binding", 1);
        // 【補足】new クラス名(...) { ... } は Java の匿名クラス。テスト用に protected メソッドだけ差し替えている。
        try (var provider = new ExternalRuntimeProvisioner(api, "provider-a", Duration.ofSeconds(1)) {
            @Override
            protected boolean supportsReattach(RuntimeProvisionRequest request) {
                return true;
            }
        }) {
            var request = request(provider);
            var handle = join(provider.ensureResource(request, seed, null));
            var lease = join(provider.provision(request, seed));
            // Same identity, different endpoint: the evidence guard must
            // refuse before reattach mutates the provider at the endpoint
            // the client just declared invalid.
            // 識別情報は同じでもエンドポイントが異なる。クライアントが無効としたばかりのエンドポイントで再
            // アタッチがプロバイダーを変更する前に、証拠の検査が拒否する必要がある。
            var forged = new RuntimeLease(lease.getRuntimeInstanceId(), URI.create("https://other.example/"),
                    // 【補足】↑ 識別情報・トークン・epoch は本物と同じで、エンドポイントだけ別ホストにする。
                    lease.getToken(), lease.getLeaseId(), lease.getEpoch());
            // 【補足】エンドポイントだけ差し替えた偽造 lease。プロバイダーは UNKNOWN を返す設定にしておく。
            api.state = "UNKNOWN";
            var observed = join(provider.reconcile(request, seed, handle, forged));
            assertEquals(RuntimeObservation.Outcome.CONFLICT, observed.getOutcome());
            assertEquals(0, api.reattaches);
            assertEquals(1, api.provisions);
        }
    }

    // 【補足】以下 3 つは「Broker 停止（close）中の処理」のテスト。停止に伴う失敗を CONFLICT（恒久的な不整合）と
    // 誤判定すると、まだ生きているワーカーとの結び付き（binding）が捨てられてしまう。そのため停止中は
    // UNKNOWN または再試行可能な runtime_external_unavailable として扱うことを確認する。
    // api.closing にプロビジョナーの close を仕込み、プロバイダー呼び出しの最中に停止が起きる状況を再現している。
    @Test
    void shutdownDuringReconcileAnswersUnknownInsteadOfConflict() {
        var api = new Provider();
        var provider = provisioner(api);
        var seed = RuntimeProvisionSeed.create("binding", 1);
        var request = request(provider);
        var handle = join(provider.ensureResource(request, seed, null));
        api.closing = provider::close;
        assertEquals(RuntimeObservation.Outcome.UNKNOWN,
                join(provider.reconcile(request, seed, handle, null)).getOutcome());
    }

    @Test
    void shutdownDuringProvisionPollFailsRetryable() {
        var api = new Provider();
        var provider = provisioner(api);
        var seed = RuntimeProvisionSeed.create("binding", 1);
        var request = request(provider);
        join(provider.ensureResource(request, seed, null));
        api.closing = provider::close;
        var failure = (RuntimeBrokerException) assertThrows(CompletionException.class,
                () -> join(provider.provision(request, seed))).getCause();
        assertEquals("runtime_external_unavailable", failure.getCode());
        assertTrue(failure.isRetryable());
    }

    // 【補足】LOST 状態の binding を検証する validateTerminalOriginal() も、停止後に呼ばれたら
    // 恒久的失敗ではなく再試行可能な失敗になることを確認する。
    @Test
    void shutdownMakesTerminalOriginalValidationRetryableInsteadOfPermanent() {
        var api = new Provider();
        var provider = provisioner(api);
        var seed = RuntimeProvisionSeed.create("binding", 1);
        var request = request(provider);
        var binding = new RuntimeBindingRecord("binding", request, seed, 1,
                RuntimeBindingRecord.State.LOST, null, null, 0, false, null,
                null, 0, 1, null, null, Instant.now());
        provider.close();
        var failure = assertThrows(RuntimeBrokerException.class,
                () -> provider.validateTerminalOriginal(binding));
        assertEquals("runtime_external_unavailable", failure.getCode());
        assertTrue(failure.isRetryable());
    }

    // 【補足】provision が恒久的失敗（404・再試行不可）になると、その seed の配置枠（placement）が解放されることを確認する。
    // 2 回目の provision は配置が無いため、プロバイダーを呼ばずに失敗する（provisions=1 のまま）。
    @Test
    void permanentProvisionFailureFreesThePlacement() {
        var api = new Provider();
        api.provisionFailure = new RuntimeBrokerException(404, "runtime_external_provider_failed",
                "Provider path is missing.", false);
        var seed = RuntimeProvisionSeed.create("binding", 1);
        try (var provider = provisioner(api)) {
            var request = request(provider);
            join(provider.ensureResource(request, seed, null));
            assertThrows(CompletionException.class, () -> join(provider.provision(request, seed)));
            assertThrows(CompletionException.class, () -> join(provider.provision(request, seed)));
            assertEquals(1, api.provisions);
        }
    }

    // 【補足】ポーリング（observe）中のプロバイダー失敗が、別のエラーに置き換えられず、元のステータス・コード・
    // 再試行可否のまま呼び出し側に伝わることを確認する。
    @Test
    void providerFailureSurfacesWithItsOwnCodeStatusAndRetryableFlag() {
        var api = new Provider();
        api.failure = new RuntimeBrokerException(404, "runtime_external_provider_failed",
                "Provider path is missing.", false);
        var seed = RuntimeProvisionSeed.create("binding", 1);
        try (var provider = provisioner(api)) {
            var request = request(provider);
            join(provider.ensureResource(request, seed, null));
            var failure = (RuntimeBrokerException) assertThrows(CompletionException.class,
                    () -> join(provider.provision(request, seed))).getCause();
            assertEquals(404, failure.getStatusCode());
            assertEquals("runtime_external_provider_failed", failure.getCode());
            assertFalse(failure.isRetryable());
        }
    }

    // 【補足】reserveResource()（ハンドル作成前の受付）だけ行って放棄された要求が、上限 MAX_PLACEMENTS（1024）+1 件
    // あっても、配置容量を消費せず、後続の ensureResource が成功することを確認する。
    // 放棄された受付が枠を占有し続けると、新しい Session が永久に起動できなくなるため。
    @Test
    void abandonedPreCreateAdmissionsDoNotConsumePlacementCapacity() {
        var api = new Provider();
        try (var provider = provisioner(api)) {
            var request = request(provider);
            var bindings = new JdbcRuntimeBindingRepository(source(), new AesGcmSecretProtector("test", new byte[32]));
            for (int n = 0; n <= ExternalRuntimeProvisioner.MAX_PLACEMENTS; n++) {
                // The durable repository dedupes by request, so each abandoned admission
                // gets its own harness key instead of its own repository.
                // 永続リポジトリは要求ごとに重複を排除するため、放棄する受付ごとに異なるリポジトリを用意せ
                // ず、それぞれ専用の Harness キーを与える。
                var abandoned = provider.createRequest(new RuntimeScope("tenant", "workspace", "1", "/workspace",
                        "sha256:" + "a".repeat(64), "session"), "harness-" + n);
                var binding = bindings.claimOperation(bindings.findOrCreate(abandoned).getBindingId(),
                        "broker", Duration.ofMinutes(1));
                provider.reserveResource(binding);
            }
            var seed = RuntimeProvisionSeed.create("binding", 1);
            join(provider.ensureResource(request, seed, null));
            assertEquals(0, api.provisions);
            assertEquals(0, api.observations);
        }
    }

    // 【補足】配置容量の上限テスト。
    // 1. MAX_PLACEMENTS 件まで ensureResource で枠を埋める
    // 2. 受付済みの seed は上限に関係なく再受付できる（Broker 再起動後の復旧を妨げないため）
    // 3. 新しい seed は reserveResource・ensureResource とも 503 runtime_external_capacity（再試行可能）で拒否
    @Test
    void placementCapacityRejectsFreshSeedsButReadmitsAdmittedOnes() {
        var api = new Provider();
        var seed = RuntimeProvisionSeed.create("binding", 1);
        try (var provider = provisioner(api)) {
            var request = request(provider);
            var admittedHandle = join(provider.ensureResource(request, seed, null));
            for (int n = 0; n < ExternalRuntimeProvisioner.MAX_PLACEMENTS - 1; n++) {
                join(provider.ensureResource(request, RuntimeProvisionSeed.create("binding-" + n, 1), null));
            }
            assertEquals(0, api.provisions);
            assertEquals(0, api.observations);
            // An admitted seed re-admits without rechecking the bound.
            // 受付済みのシードによる再受付では上限を再検査しない。
            assertEquals(admittedHandle, join(provider.ensureResource(request, seed, admittedHandle)));
            var bindings = new JdbcRuntimeBindingRepository(source(), new AesGcmSecretProtector("test", new byte[32]));
            var fresh = bindings.claimOperation(bindings.findOrCreate(request).getBindingId(),
                    "broker", Duration.ofMinutes(1));
            var failure = assertThrows(RuntimeBrokerException.class, () -> provider.reserveResource(fresh));
            assertEquals(503, failure.getStatusCode());
            assertEquals("runtime_external_capacity", failure.getCode());
            assertTrue(failure.isRetryable());
            var lateFailure = (RuntimeBrokerException) assertThrows(CompletionException.class,
                    () -> join(provider.ensureResource(request, fresh.getProvisionSeed(), null))).getCause();
            assertEquals("runtime_external_capacity", lateFailure.getCode());
            assertTrue(lateFailure.isRetryable());
            assertEquals(admittedHandle, join(provider.ensureResource(request, seed, admittedHandle)));
        }
    }

    // 【補足】プロバイダーが 2 回 STARTING を返した後 RUNNING になるとき、provision が 3 回観測して成功することを確認する。
    @Test
    void startingPollsUntilRunning() {
        var api = new Provider();
        api.startingLeft = 2;
        var seed = RuntimeProvisionSeed.create("binding", 1);
        try (var provider = provisioner(api)) {
            var request = request(provider);
            join(provider.ensureResource(request, seed, null));
            var lease = join(provider.provision(request, seed));
            assertEquals(seed.getToken(), lease.getToken());
            assertEquals(3, api.observations);
        }
    }

    // 【補足】ずっと STARTING のままなら、起動タイムアウト（provisioner() で 1 秒）経過後に
    // 再試行可能な runtime_external_unavailable で失敗し、その間に複数回ポーリングしていることを確認する。
    @Test
    void alwaysStartingExhaustsTheStartupTimeoutRetryably() {
        var api = new Provider();
        api.state = "STARTING";
        var seed = RuntimeProvisionSeed.create("binding", 1);
        try (var provider = provisioner(api)) {
            var request = request(provider);
            join(provider.ensureResource(request, seed, null));
            var failure = (RuntimeBrokerException) assertThrows(CompletionException.class,
                    () -> join(provider.provision(request, seed))).getCause();
            assertEquals("runtime_external_unavailable", failure.getCode());
            assertTrue(failure.isRetryable());
            assertTrue(api.observations > 1, "poll loop must not collapse to one observation");
        }
    }

    // 【補足】RuntimeBrokerService を通した結合テスト。provision の応答が失われた（503 timeout）場合:
    // 1. binding は PROVISIONING のまま DB に残り、論理ハンドルは応答待ちの前に永続化済み
    // 2. 再度 warm すると、同じ binding・世代・seed・ハンドルで、まったく同じ POST 本文を再送する（冪等な再試行）
    // 3. 結果として READY になる
    // 応答喪失で新しいハンドルを作ると、プロバイダー側にワーカーが二重に作られる恐れがあるため、この順序が重要。
    @Test
    void brokerPersistsLogicalHandleBeforeLostProvisionReplyAndRetriesSameOperation() throws Exception {
        var api = new Provider();
        var source = source();
        var bindings = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32]));
        var worker = worker(api);
        try (var provider = provisioner(api);
                var broker = broker(provider, bindings, source)) {
            api.provisionFailure = new RuntimeBrokerException(503, "timeout", "reply lost", true);
            var lost = (RuntimeBrokerException) assertThrows(CompletionException.class,
                    () -> join(broker.warm("harness"))).getCause();
            assertEquals(503, lost.getStatusCode());
            assertEquals("timeout", lost.getCode());
            assertTrue(lost.isRetryable());
            var retained = bindings.findOrCreate(request(provider));
            assertEquals(RuntimeBindingRecord.State.PROVISIONING, retained.getState());
            var handle = retained.getResourceHandle();
            assertTrue(provider.supportsStartupRecovery(handle));
            assertEquals(Map.of("requestId", retained.getProvisionSeed().getProvisionRequestId()),
                    handle.getValue().get("provider"));
            var originalPost = api.provisionRequest;
            assertEquals(handle.getValue().get("provider"), originalPost.get("handle"));
            assertEquals(0, api.observations);
            api.provisionFailure = null;
            var ready = join(broker.warm("harness"));
            assertEquals(RuntimeBindingRecord.State.READY, ready.getState());
            assertEquals(retained.getBindingId(), ready.getBindingId());
            assertEquals(retained.getGeneration(), ready.getGeneration());
            assertEquals(retained.getProvisionSeed(), ready.getProvisionSeed());
            assertEquals(handle, ready.getResourceHandle());
            assertEquals(originalPost, api.provisionRequest);
            assertEquals(2, api.provisions);
        } finally {
            worker.stop(0);
        }
    }

    // 【補足】READY 済み binding の確認（2 回目の warm）中に Broker が停止しても、binding を LOST にせず READY のまま残し、
    // 再試行可能なエラーを返すことを確認する。停止後のプロビジョナーでは isUsable=false だが、
    // canRetryFailedConfirm=true（停止中なので再試行で判断すべき）となる。
    @Test
    void brokerShutdownDuringConfirmationDoesNotInvalidateTheReadyBinding() throws Exception {
        var api = new Provider();
        var source = source();
        var bindings = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32]));
        var worker = worker(api);
        try (var provider = provisioner(api);
                var broker = broker(provider, bindings, source)) {
            var ready = join(broker.warm("harness"));
            api.closing = broker::close;
            var failure = (RuntimeBrokerException) assertThrows(CompletionException.class,
                    () -> join(broker.warm("harness"))).getCause();
            assertEquals("runtime_external_unavailable", failure.getCode());
            assertTrue(failure.isRetryable());
            assertEquals(RuntimeBindingRecord.State.READY, bindings.findById(ready.getBindingId()).getState());
            assertFalse(provider.isUsable(ready.getLease()));
            assertTrue(provider.canRetryFailedConfirm(ready.getLease()));
            assertEquals(1, api.provisions);
        } finally {
            worker.stop(0);
        }
    }

    // 【補足】確認結果が不確か（503・UNKNOWN・STARTING）な間は、binding を READY のまま保ち、元の lease で
    // 再試行し続けることを確認する。偽造したエンドポイントの lease は使えない。
    // 最後にプロバイダーが別のエンドポイント（replacement.example）を報告したら、ワーカーが入れ替わったとみなして
    // binding を LOST にし、lease を使用不可にする。どの段階でも新規 provision は 1 回だけ。
    @Test
    void brokerRetriesUncertainConfirmationOnOriginalLeaseAndRejectsEndpointDrift() throws Exception {
        var api = new Provider();
        var source = source();
        var bindings = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32]));
        var worker = worker(api);
        try (var provider = provisioner(api);
                var broker = broker(provider, bindings, source)) {
            var ready = join(broker.warm("harness"));
            var lease = ready.getLease();
            api.failure = new RuntimeBrokerException(503, "timeout", "timeout", true);
            assertThrows(CompletionException.class, () -> join(broker.warm("harness")));
            assertEquals(RuntimeBindingRecord.State.READY, bindings.findById(ready.getBindingId()).getState());
            assertTrue(provider.isUsable(lease));
            assertTrue(provider.canRetryFailedConfirm(lease));
            var forged = new RuntimeLease(lease.getRuntimeInstanceId(), URI.create("https://other.example/"),
                    // 【補足】↑ 識別情報・トークン・epoch は本物と同じで、エンドポイントだけ別ホストにする。
                    lease.getToken(), lease.getLeaseId(), lease.getEpoch());
            // 【補足】エンドポイントだけ異なる偽造 lease は、使用も確認の再試行も認めない。
            assertFalse(provider.isUsable(forged));
            assertFalse(provider.canRetryFailedConfirm(forged));
            api.failure = null;
            assertSameLease(lease, join(broker.warm("harness")).getLease());
            for (String state : new String[] {"UNKNOWN", "STARTING"}) {
                api.state = state;
                var failure = (RuntimeBrokerException) assertThrows(CompletionException.class,
                        () -> join(broker.warm("harness"))).getCause();
                assertEquals("runtime_external_unavailable", failure.getCode());
                assertTrue(failure.isRetryable());
                assertEquals(RuntimeBindingRecord.State.READY, bindings.findById(ready.getBindingId()).getState());
                assertTrue(provider.isUsable(lease));
                assertTrue(provider.canRetryFailedConfirm(lease));
                api.state = "RUNNING";
                assertSameLease(lease, join(broker.warm("harness")).getLease());
            }
            api.endpoint = "https://replacement.example/";
            // 【補足】プロバイダーが別エンドポイントを報告 → ワーカー入れ替わりとして LOST にする。
            assertThrows(CompletionException.class, () -> join(broker.warm("harness")));
            assertEquals(RuntimeBindingRecord.State.LOST, bindings.findById(ready.getBindingId()).getState());
            assertFalse(provider.isUsable(lease));
            assertFalse(provider.canRetryFailedConfirm(lease));
            assertEquals(1, api.provisions);
        } finally {
            worker.stop(0);
        }
    }

    private static void assertSameLease(RuntimeLease expected, RuntimeLease actual) {
        assertEquals(expected.getRuntimeInstanceId(), actual.getRuntimeInstanceId());
        assertEquals(expected.getLeaseId(), actual.getLeaseId());
        assertEquals(expected.getEpoch(), actual.getEpoch());
        assertEquals(expected.getToken(), actual.getToken());
        assertEquals(expected.getEndpoint(), actual.getEndpoint());
    }

    // 【補足】テスト用の RuntimeBrokerService を組み立てる。スコープ解決関数は常に request(provider) のスコープを返し、
    // binding/session/tool 実行の各リポジトリは同じ H2 DataSource を共有する。
    private static RuntimeBrokerService broker(ExternalRuntimeProvisioner provider,
            JdbcRuntimeBindingRepository bindings, DataSource source) {
        return new RuntimeBrokerService(ignored -> CompletableFuture.completedFuture(request(provider).getScope()),
                provider, new HttpRuntimeTransport(), bindings, new JdbcRuntimeSessionRepository(source),
                new JdbcToolExecutionRepository(source), "broker", Duration.ofMinutes(1), Duration.ofMinutes(1));
    }

    // 【補足】テストごとに独立した H2 インメモリ DB（MySQL 互換モード）を作り、ManagedSchema でテーブルを初期化する。
    // DB 名に UUID を含めてテスト間でデータが混ざらないようにし、DB_CLOSE_DELAY=-1 で接続を閉じても DB を保持する。
    private static JdbcDataSource source() {
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:external-" + UUID.randomUUID() + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema.initialize(source);
        return source;
    }

    // 【補足】フェイクのワーカー（Runtime）。Broker は lease を使う前にアテステーション（attest: 本物のワーカーか、
    // 期待した起動情報で動いているかの確認）を行うため、その応答だけを返す HTTP サーバーを立てる。
    // 応答はプロバイダーに渡された boot 文書から type/version/token を除き protocolVersion=2 を付けたもの。
    // 起動後に api.endpoint をこのサーバーの URL にして、プロバイダーがここを報告するようにする。
    private static HttpServer worker(Provider api) throws Exception {
        var server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/internal/managed-runtime/v2/attest", exchange -> {
            exchange.getRequestBody().readAllBytes();
            var boot = (Map<?, ?>) api.provisionRequest.get("boot");
            var response = new LinkedHashMap<String, Object>();
            boot.forEach((key, value) -> response.put((String) key, value));
            response.remove("type");
            response.remove("version");
            response.remove("token");
            response.put("protocolVersion", 2);
            byte[] bytes = JsonCodec.encode(response);
            exchange.getResponseHeaders().set("Cache-Control", "no-store");
            exchange.getResponseHeaders().set("Content-Type", "application/json");
            exchange.sendResponseHeaders(200, bytes.length);
            exchange.getResponseBody().write(bytes);
            exchange.close();
        });
        server.start();
        api.endpoint = "http://127.0.0.1:" + server.getAddress().getPort();
        // 【補足】以降、フェイクのプロバイダーはこのワーカーの URL をエンドポイントとして報告する。
        return server;
    }

    // 【補足】プロバイダー ID "provider-a"、起動タイムアウト 1 秒のプロビジョナーを作る。
    private static ExternalRuntimeProvisioner provisioner(Provider api) {
        return new ExternalRuntimeProvisioner(api, "provider-a", Duration.ofSeconds(1));
    }

    private static RuntimeProvisionRequest request(ExternalRuntimeProvisioner provider) {
        return provider.createRequest(new RuntimeScope("tenant", "workspace", "1", "/workspace",
                "sha256:" + "a".repeat(64), "session"), "harness");
    }

    // 【補足】非同期結果を同期的に待つヘルパー（<T> はジェネリクスの型パラメータ）。失敗時は CompletionException を投げる。
    private static <T> T join(CompletionStage<T> stage) {
        return stage.toCompletableFuture().join();
    }

    // 【補足】外部プロバイダーのフェイク実装。フィールドを書き換えることでテストごとに振る舞いを変えられる:
    // - handle: null なら要求のハンドルをそのまま返す（正常）。値を入れると別ハンドルを返す（異常）
    // - failure / provisionFailure: observe / provision を失敗させる例外
    // - closing: observe 中に実行する処理（停止の割り込みを再現）
    // - endpoint / state / startingLeft: 観測結果として返すエンドポイント・状態・STARTING を返す残り回数
    // - provisions / observations / reattaches: 各 API の呼び出し回数（「余計な呼び出しをしていないか」の検証用）
    // provisionRequest 等は非同期スレッドから書き込まれるため volatile で可視性を保証している。
    private static final class Provider implements ExternalRuntimeClient {
        private Map<String, Object> handle;
        private volatile Map<String, Object> provisionRequest;
        private volatile Map<String, Object> observeRequest;
        private RuntimeBrokerException failure;
        private RuntimeBrokerException provisionFailure;
        private Runnable closing;
        private String endpoint = "https://worker.example/";
        // 【補足】既定では RUNNING（起動済み）を返す。
        private String state = "RUNNING";
        private int startingLeft;
        private int provisions;
        private int observations;
        private int reattaches;

        @Override
        public CompletionStage<Map<String, Object>> provision(Map<String, Object> request) {
            provisions++;
            provisionRequest = request;
            if (provisionFailure != null) {
                return CompletableFuture.failedFuture(provisionFailure);
            }
            return CompletableFuture.completedFuture(Map.of("protocolVersion", 1,
                    "handle", handle == null ? request.get("handle") : handle));
        }

        @Override
        public CompletionStage<Map<String, Object>> reattach(Map<String, Object> request) {
            reattaches++;
            return observe(request);
        }

        @Override
        public CompletionStage<Map<String, Object>> observe(Map<String, Object> request) {
            observations++;
            observeRequest = request;
            if (closing != null) {
                closing.run();
            }
            if (failure != null) {
                return CompletableFuture.failedFuture(failure);
            }
            String observed = state;
            if (startingLeft > 0) {
                startingLeft--;
                observed = "STARTING";
            }
            return CompletableFuture.completedFuture(Map.of("protocolVersion", 1, "state", observed,
                    "endpoint", endpoint));
        }
    }
}
