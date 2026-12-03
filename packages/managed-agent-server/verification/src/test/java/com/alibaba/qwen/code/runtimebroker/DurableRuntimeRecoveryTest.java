package com.alibaba.qwen.code.runtimebroker;

import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerService;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;

import javax.sql.DataSource;

import java.net.URI;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.Consumer;
import java.util.function.Supplier;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

// 【補足】このファイルの役割: RuntimeBrokerService の「永続（durable）プロビジョニング」と障害復旧の振る舞いを
// 網羅的に検証する単体テスト（H2 インメモリ DB を MySQL 互換モードで使用）。
// 前提となる用語:
//   - バインディング（binding）: Harness と Runtime（エージェント実行環境）の紐付けを DB に記録したもの。
//     状態は PROVISIONING → READY →（LOST / RECOVERY_BLOCKED / RELEASED）と遷移し、作り直すたびに世代（generation）が増える。
//   - reconcile: Broker の再起動後などに、プロビジョナーへ「その Runtime は今どうなっているか」を問い合わせること。
//     結果は READY / STARTING / UNKNOWN / CONFLICT / NOT_FOUND のいずれか。
//   - attestation: Runtime 自身に識別情報（Runtime ID・リース・エポック・スコープ等）を証明させること。
//   - 操作権（operation claim）: 1 つのバインディングを同時に操作できる Broker を 1 つに限る期限付きロック。
//     バックグラウンドの更新スレッド（qwen-runtime-broker-lease-renewal）が定期的に延長する。
// 基本パターン: broker-one で warm/acquire して DB に記録を残す → try-with-resources で閉じる（= プロセス終了を模擬）
// → 振る舞いを変えたテスト用プロビジョナー/トランスポートで broker-two を起動し、復旧時の判断を確かめる。
// 共通する設計方針は「確証がなければ推測で作り直さない（fail closed）」「古い結果で新しい記録を上書きしない」。
class DurableRuntimeRecoveryTest {
    private static final RuntimeScope SCOPE = new RuntimeScope("tenant",
            "workspace", "generation", "/workspace", "capability",
            "workspace");
    private static final RuntimeResourceHandle HANDLE =
            new RuntimeResourceHandle("test-scheduler", 1,
                    Map.of("resourceId", "runtime-resource"));

    // 【補足】Broker 再起動後（broker-two）、DB 上は READY のバインディングでも、すぐには使わず
// 「reconcile（プロビジョナーに実体の状態を問い合わせる）」と「attestation（Runtime 自身に識別情報を
// 証明させる）」が済むまで acquire を待たせることを確認する。新規作成（ensures）や transport.acquire は
// 実体検証が完了するまで 0 回のまま。完了後は元のリース（ID・インスタンス・エポック）を引き継ぐ。
    @Test
    void restoredReadyBindingWaitsForReconcileAndAttestation()
            throws Exception {
        Fixture fixture = new Fixture();
        var bindings = fixture.bindings;
        var sessions = fixture.sessions;
        var executions = fixture.executions;
        DurableProvisioner initial = new DurableProvisioner();
        try (RuntimeBrokerService service = service(initial,
                new TestTransport(), bindings, sessions, executions,
                "broker-one")) {
            service.warm("harness").toCompletableFuture()
                    .get(2, TimeUnit.SECONDS);
        }

        DurableProvisioner restored = new DurableProvisioner();
        CompletableFuture<Void> attestationGate = new CompletableFuture<>();
        TestTransport transport = new TestTransport(attestationGate, false);
        try (RuntimeBrokerService service = service(restored, transport,
                bindings, sessions, executions, "broker-two")) {
            CompletableFuture<RuntimeSessionRecord> acquired =
                    service.acquire("harness", "runtime-session",
                            "bootstrap").toCompletableFuture();

            await(() -> restored.reconciliations.get() > 0,
                    Duration.ofSeconds(1));
            assertFalse(acquired.isDone());
            assertEquals(0, restored.ensures.get());
            assertEquals(0, transport.acquisitions.get());

            attestationGate.complete(null);
            acquired.get(1, TimeUnit.SECONDS);
            assertEquals(1, transport.acquisitions.get());
            RuntimeBindingRecord record = bindings.findActive(
                    request(restored));
            assertEquals(RuntimeBindingRecord.State.READY,
                    record.getState());
            assertTrue(record.getAttestationGeneration() >= 2);
            assertEquals(HANDLE, restored.lastReconcileHandle);
            assertEquals(initial.provisionedLease.getLeaseId(),
                    restored.lastReconcileLease.getLeaseId());
            assertEquals(initial.provisionedLease.getRuntimeInstanceId(),
                    restored.lastReconcileLease.getRuntimeInstanceId());
            assertEquals(initial.provisionedLease.getEpoch(),
                    restored.lastReconcileLease.getEpoch());
        }
    }

    // 【補足】実体の状態が UNKNOWN（分からない）と観測された場合、推測でリソースを
// 作り直したり置き換えたりせず、READY の記録・ハンドルをそのまま残し、操作権も手放すことを確認する。
    @Test
    void unknownObservationNeverCreatesOrReplacesAReadyResource()
            throws Exception {
        Fixture fixture = new Fixture();
        var bindings = fixture.bindings;
        var sessions = fixture.sessions;
        var executions = fixture.executions;
        DurableProvisioner initial = new DurableProvisioner();
        try (RuntimeBrokerService service = service(initial,
                new TestTransport(), bindings, sessions, executions,
                "broker-one")) {
            service.warm("harness").toCompletableFuture()
                    .get(2, TimeUnit.SECONDS);
        }

        DurableProvisioner unknown = new DurableProvisioner();
        unknown.outcome = RuntimeObservation.Outcome.UNKNOWN;
        // The deadline is four leases, so it must stay clear of the 50 ms
        // first backoff by more than a loaded runner can consume.
        // 期限はリース期間の 4 倍である。最初の再試行待ち 50 ms との差は、高負荷のランナーの処理時間でも
        // 埋まらないほど大きく取る。
        try (RuntimeBrokerService service = new RuntimeBrokerService(
                ignored -> CompletableFuture.completedFuture(SCOPE),
                unknown, new TestTransport(), bindings, sessions,
                executions, "broker-two", Duration.ofMillis(100),
                Duration.ofSeconds(1))) {
            Exception failure = assertThrows(Exception.class,
                    () -> service.warm("harness").toCompletableFuture()
                            .get(2, TimeUnit.SECONDS));

            assertEquals("runtime_broker_reconcile_timeout",
                    brokerFailure(failure).getCode());
            assertTrue(unknown.reconciliations.get() >= 2,
                    "unknown observation must be retried");
            assertEquals(0, unknown.ensures.get());
            RuntimeBindingRecord untouched = bindings.findActive(
                    request(unknown));
            assertEquals(RuntimeBindingRecord.State.READY,
                    untouched.getState());
            assertEquals(HANDLE, untouched.getResourceHandle());
            assertNull(untouched.getOperationOwner());
        }
    }

    // 【補足】UNKNOWN が続くと reconcile は期限切れ（runtime_broker_reconcile_timeout）に
// なるが、操作権は解放されるので、別の Broker（broker-three）が後から正常に復旧を再開できることを確認する。
    @Test
    void unknownObservationTimesOutAndAnewRequestCanResume()
            throws Exception {
        Fixture fixture = new Fixture();
        var bindings = fixture.bindings;
        var sessions = fixture.sessions;
        var executions = fixture.executions;
        DurableProvisioner initial = new DurableProvisioner();
        try (RuntimeBrokerService service = service(initial,
                new TestTransport(), bindings, sessions, executions,
                "broker-one")) {
            service.warm("harness").toCompletableFuture()
                    .get(2, TimeUnit.SECONDS);
        }

        DurableProvisioner unavailable = new DurableProvisioner();
        unavailable.outcome = RuntimeObservation.Outcome.UNKNOWN;
        try (RuntimeBrokerService service = new RuntimeBrokerService(
                ignored -> CompletableFuture.completedFuture(SCOPE),
                unavailable, new TestTransport(), bindings, sessions,
                executions, "broker-two", Duration.ofMillis(20),
                Duration.ofSeconds(1))) {
            Exception failure = assertThrows(Exception.class,
                    () -> service.warm("harness").toCompletableFuture()
                            .get(2, TimeUnit.SECONDS));
            assertEquals("runtime_broker_reconcile_timeout",
                    brokerFailure(failure).getCode());
            assertNull(bindings.findActive(request(unavailable))
                    .getOperationOwner());
        }

        DurableProvisioner recovered = new DurableProvisioner();
        try (RuntimeBrokerService service = service(recovered,
                new TestTransport(), bindings, sessions, executions,
                "broker-three")) {
            service.warm("harness").toCompletableFuture()
                    .get(2, TimeUnit.SECONDS);
            assertEquals(RuntimeBindingRecord.State.READY,
                    bindings.findActive(request(recovered)).getState());
        }
    }

    // 【補足】応答が返らない reconcile（reconcileGate が未完了）も操作期限で打ち切られること、
// その後に遅れて届いた結果が後続の Broker の復旧を妨げないことを確認する。
    @Test
    void anInFlightReconcileIsBoundedByTheOperationDeadline()
            throws Exception {
        Fixture fixture = new Fixture();
        var bindings = fixture.bindings;
        var sessions = fixture.sessions;
        var executions = fixture.executions;
        DurableProvisioner initial = new DurableProvisioner();
        try (RuntimeBrokerService service = service(initial,
                new TestTransport(), bindings, sessions, executions,
                "broker-one")) {
            service.warm("harness").toCompletableFuture()
                    .get(2, TimeUnit.SECONDS);
        }

        DurableProvisioner unavailable = new DurableProvisioner();
        unavailable.reconcileGate = new CompletableFuture<>();
        try (RuntimeBrokerService service = new RuntimeBrokerService(
                ignored -> CompletableFuture.completedFuture(SCOPE),
                unavailable, new TestTransport(), bindings, sessions,
                executions, "broker-two", Duration.ofMillis(20),
                Duration.ofSeconds(1))) {
            Exception failure = assertThrows(Exception.class,
                    () -> service.warm("harness").toCompletableFuture()
                            .get(2, TimeUnit.SECONDS));
            assertEquals("runtime_broker_reconcile_timeout",
                    brokerFailure(failure).getCode());
            assertNull(bindings.findActive(request(unavailable))
                    .getOperationOwner());
        }

        unavailable.reconcileGate.complete(RuntimeObservation.ready(HANDLE,
                URI.create("http://127.0.0.1:4190"), "late-runtime",
                "late-lease", 1));
        DurableProvisioner recovered = new DurableProvisioner();
        try (RuntimeBrokerService service = service(recovered,
                new TestTransport(), bindings, sessions, executions,
                "broker-three")) {
            service.warm("harness").toCompletableFuture()
                    .get(2, TimeUnit.SECONDS);
            assertEquals(RuntimeBindingRecord.State.READY,
                    bindings.findActive(request(recovered)).getState());
        }
    }

    // 【補足】期限切れ後に遅れて完了した attestation が、バインディングの
// attestationGeneration や状態を書き換えないこと（古い結果による上書きの防止）を確認する。
    @Test
    void lateAttestationCannotOverwriteARestoredReadyBinding()
            throws Exception {
        Fixture fixture = new Fixture();
        var bindings = fixture.bindings;
        var sessions = fixture.sessions;
        var executions = fixture.executions;
        DurableProvisioner initial = new DurableProvisioner();
        try (RuntimeBrokerService service = service(initial,
                new TestTransport(), bindings, sessions, executions,
                "broker-one")) {
            service.warm("harness").toCompletableFuture()
                    .get(2, TimeUnit.SECONDS);
        }

        DurableProvisioner restored = new DurableProvisioner();
        CompletableFuture<Void> attestationGate = new CompletableFuture<>();
        try (RuntimeBrokerService service = new RuntimeBrokerService(
                ignored -> CompletableFuture.completedFuture(SCOPE),
                restored, new TestTransport(attestationGate, false),
                bindings, sessions, executions, "broker-two",
                Duration.ofMillis(20), Duration.ofSeconds(1))) {
            Exception failure = assertThrows(Exception.class,
                    () -> service.warm("harness").toCompletableFuture()
                            .get(2, TimeUnit.SECONDS));
            assertEquals("runtime_broker_reconcile_timeout",
                    brokerFailure(failure).getCode());
            RuntimeBindingRecord timedOut = bindings.findActive(
                    request(restored));
            long attestationGeneration = timedOut
                    .getAttestationGeneration();

            attestationGate.complete(null);
            Thread.sleep(100);

            RuntimeBindingRecord unchanged = bindings.findActive(
                    request(restored));
            assertEquals(RuntimeBindingRecord.State.READY,
                    unchanged.getState());
            assertEquals(attestationGeneration,
                    unchanged.getAttestationGeneration());
            assertNull(unchanged.getOperationOwner());
        }
    }

    // 【補足】attestation で別の Runtime ID が返った（なりすまし・取り違えの疑い）場合、
// バインディングを RECOVERY_BLOCKED にして自動復旧を止め、プロビジョナーにはリースの解放を 1 回依頼することを確認する。
    @Test
    void attestationMismatchMarksTheBindingRecoveryBlocked()
            throws Exception {
        Fixture fixture = new Fixture();
        var bindings = fixture.bindings;
        DurableProvisioner provisioner = new DurableProvisioner();
        try (RuntimeBrokerService service = service(provisioner,
                new TestTransport(CompletableFuture.completedFuture(null),
                        true), bindings,
                fixture.sessions,
                fixture.executions, "broker-one")) {
            assertThrows(Exception.class, () -> service.warm("harness")
                    .toCompletableFuture().get(2, TimeUnit.SECONDS));

            assertEquals(RuntimeBindingRecord.State.RECOVERY_BLOCKED,
                    bindings.findActive(request(provisioner)).getState());
            assertEquals(1, provisioner.releaseCalls.get());
            assertEquals(provisioner.provisionedLease,
                    provisioner.releasedLease);
        }
    }

    // 【補足】同じ Broker で warm が同時に 2 回来ても、reconcile は 1 回だけ実行され
// （single-flight: 実行中の処理に相乗りする）、両者が同じバインディング・世代を受け取ることを確認する。
    @Test
    void concurrentRestoredWarmReconcilesOnce() throws Exception {
        Fixture fixture = new Fixture();
        var bindings = fixture.bindings;
        var sessions = fixture.sessions;
        var executions = fixture.executions;
        DurableProvisioner initial = new DurableProvisioner();
        try (RuntimeBrokerService service = service(initial,
                new TestTransport(), bindings, sessions, executions,
                "broker-one")) {
            service.warm("harness").toCompletableFuture()
                    .get(2, TimeUnit.SECONDS);
        }

        DurableProvisioner restored = new DurableProvisioner();
        CompletableFuture<Void> attestationGate = new CompletableFuture<>();
        try (RuntimeBrokerService service = service(restored,
                new TestTransport(attestationGate, false), bindings,
                sessions, executions, "broker-two")) {
            CompletableFuture<RuntimeBindingRecord> firstWarm =
                    CompletableFuture.supplyAsync(
                            () -> service.warm("harness")
                                    .toCompletableFuture().join());
            await(() -> restored.reconciliations.get() == 1,
                    Duration.ofSeconds(1));
            CompletableFuture<RuntimeBindingRecord> secondWarm =
                    service.warm("harness").toCompletableFuture();
            attestationGate.complete(null);

            RuntimeBindingRecord firstRecord = firstWarm.get(2,
                    TimeUnit.SECONDS);
            RuntimeBindingRecord secondRecord = secondWarm.get(2,
                    TimeUnit.SECONDS);
            assertEquals(1, restored.reconciliations.get());
            assertEquals(firstRecord.getBindingId(),
                    secondRecord.getBindingId());
            assertEquals(firstRecord.getGeneration(),
                    secondRecord.getGeneration());
            assertEquals(RuntimeBindingRecord.State.READY,
                    secondRecord.getState());
        }
    }

    // 【補足】永続化された識別情報（Runtime ID・リース ID・エポック・リソースハンドル・
// インカネーション・スコープ・プロビジョン要求 ID）のどれか 1 つでも観測結果や attestation と食い違えば、
// 復旧を RECOVERY_BLOCKED で止めることを、項目ごとに確認する。実際の判定は下のヘルパーで行う。
    @Test
    void persistedIdentityMismatchesBlockRecovery() throws Exception {
        assertIdentityMismatchBlocksRecovery(
                provisioner -> provisioner.observedRuntimeId =
                        "wrong-runtime",
                transport -> { });
        assertIdentityMismatchBlocksRecovery(
                provisioner -> provisioner.observedLeaseId = "wrong-lease",
                transport -> { });
        assertIdentityMismatchBlocksRecovery(
                provisioner -> provisioner.observedEpoch = 999L,
                transport -> { });
        assertIdentityMismatchBlocksRecovery(
                provisioner -> provisioner.observedHandle =
                        new RuntimeResourceHandle("other-scheduler", 1,
                                Map.of("resourceId", "untrusted")),
                transport -> { });
        assertIdentityMismatchBlocksRecovery(provisioner -> { },
                transport -> transport.attestedIncarnation =
                        "wrong-incarnation");
        assertIdentityMismatchBlocksRecovery(provisioner -> { },
                transport -> transport.attestedLeaseId = "wrong-lease");
        assertIdentityMismatchBlocksRecovery(provisioner -> { },
                transport -> transport.attestedEpoch = 999L);
        assertIdentityMismatchBlocksRecovery(provisioner -> { },
                transport -> transport.attestedScope = new RuntimeScope(
                        "other-tenant", "workspace", "generation",
                        "/workspace", "capability", "workspace"));
        assertIdentityMismatchBlocksRecovery(provisioner -> { },
                transport -> transport.attestedProvisionRequestId =
                        "wrong-request");
    }

    private void assertIdentityMismatchBlocksRecovery(
            Consumer<DurableProvisioner> observationMismatch,
            Consumer<TestTransport> attestationMismatch) throws Exception {
        Fixture fixture = new Fixture();
        var bindings = fixture.bindings;
        var sessions = fixture.sessions;
        var executions = fixture.executions;
        DurableProvisioner initial = new DurableProvisioner();
        try (RuntimeBrokerService service = service(initial,
                new TestTransport(), bindings, sessions, executions,
                "broker-one")) {
            service.warm("harness").toCompletableFuture()
                    .get(2, TimeUnit.SECONDS);
        }

        DurableProvisioner restored = new DurableProvisioner();
        observationMismatch.accept(restored);
        TestTransport transport = new TestTransport();
        attestationMismatch.accept(transport);
        try (RuntimeBrokerService service = service(restored, transport,
                bindings, sessions, executions, "broker-two")) {
            assertThrows(Exception.class, () -> service.warm("harness")
                    .toCompletableFuture().get(2, TimeUnit.SECONDS));

            RuntimeBindingRecord blocked = bindings.findActive(
                    request(restored));
            assertEquals(RuntimeBindingRecord.State.RECOVERY_BLOCKED,
                    blocked.getState());
            assertEquals(HANDLE, blocked.getResourceHandle());
        }
    }

    // 【補足】ensureResource を実装していない（インターフェースの既定実装のままの）
// プロビジョナーでは、推測で進めず安全側に失敗し（fail closed）、バインディングを RECOVERY_BLOCKED にすることを確認する。
    @Test
    void defaultEnsureResourceFailsClosedForADurableKind() throws Exception {
        AtomicInteger bindingIds = new AtomicInteger();
        Fixture fixture = new Fixture(
                () -> "binding-" + bindingIds.incrementAndGet());
        var bindings = fixture.bindings;
        DefaultsOnlyProvisioner provisioner = new DefaultsOnlyProvisioner();
        try (RuntimeBrokerService service = service(provisioner,
                new BareTransport(), bindings,
                fixture.sessions,
                fixture.executions, "broker-one")) {
            Exception failure = assertThrows(Exception.class,
                    () -> service.warm("harness").toCompletableFuture()
                            .get(2, TimeUnit.SECONDS));

            assertEquals("runtime_provision_failed",
                    brokerFailure(failure).getCode());
            assertTrue(brokerFailure(failure).isRetryable());
            assertEquals(RuntimeBindingRecord.State.RECOVERY_BLOCKED,
                    bindings.findById("binding-1").getState());
        }
    }

    // 【補足】reconcile が既定実装のままのプロビジョナーでは、状態を推測せず待ち続けて期限切れになり、
// READY の記録はそのまま残すことを確認する。
    @Test
    void defaultReconcileWaitsInsteadOfGuessing() throws Exception {
        Fixture fixture = new Fixture();
        var bindings = fixture.bindings;
        var sessions = fixture.sessions;
        var executions = fixture.executions;
        DurableProvisioner initial = new DurableProvisioner();
        try (RuntimeBrokerService service = service(initial,
                new TestTransport(), bindings, sessions, executions,
                "broker-one")) {
            service.warm("harness").toCompletableFuture()
                    .get(2, TimeUnit.SECONDS);
        }

        DefaultsOnlyProvisioner restored = new DefaultsOnlyProvisioner();
        try (RuntimeBrokerService service = new RuntimeBrokerService(
                ignored -> CompletableFuture.completedFuture(SCOPE),
                restored, new BareTransport(), bindings, sessions,
                executions, "broker-two", Duration.ofMillis(20),
                Duration.ofSeconds(1))) {
            Exception failure = assertThrows(Exception.class,
                    () -> service.warm("harness").toCompletableFuture()
                            .get(2, TimeUnit.SECONDS));

            assertEquals("runtime_broker_reconcile_timeout",
                    brokerFailure(failure).getCode());
            assertEquals(RuntimeBindingRecord.State.READY,
                    bindings.findActive(request(restored)).getState());
        }
    }

    // 【補足】attest を実装していないトランスポート（BareTransport）で永続プロビジョニングを
// 行うと、再試行不可の runtime_broker_attestation_unavailable で失敗し、RECOVERY_BLOCKED になることを確認する。
    @Test
    void defaultAttestFailsClosedForDurableProvisioning() throws Exception {
        AtomicInteger bindingIds = new AtomicInteger();
        Fixture fixture = new Fixture(
                () -> "binding-" + bindingIds.incrementAndGet());
        var bindings = fixture.bindings;
        DurableProvisioner provisioner = new DurableProvisioner();
        try (RuntimeBrokerService service = service(provisioner,
                new BareTransport(), bindings,
                fixture.sessions,
                fixture.executions, "broker-one")) {
            Exception failure = assertThrows(Exception.class,
                    () -> service.warm("harness").toCompletableFuture()
                            .get(2, TimeUnit.SECONDS));

            assertEquals("runtime_broker_attestation_unavailable",
                    brokerFailure(failure).getCode());
            assertFalse(brokerFailure(failure).isRetryable());
            assertEquals(RuntimeBindingRecord.State.RECOVERY_BLOCKED,
                    bindings.findById("binding-1").getState());
        }
    }

    // 【補足】再試行不可の attestation 失敗（識別情報の衝突）で RECOVERY_BLOCKED になり、
// 以後の warm では attestation を再実行しない（attestations が 1 回のまま）ことを確認する。
    @Test
    void nonRetryableAttestationFailureBlocksRecovery() throws Exception {
        Fixture fixture = new Fixture();
        var bindings = fixture.bindings;
        DurableProvisioner initial = new DurableProvisioner();
        try (RuntimeBrokerService service = service(initial,
                new TestTransport(), bindings,
                fixture.sessions,
                fixture.executions, "broker-one")) {
            service.warm("harness").toCompletableFuture()
                    .get(2, TimeUnit.SECONDS);
        }

        DurableProvisioner restored = new DurableProvisioner();
        TestTransport transport = new TestTransport(
                new RuntimeBrokerException(409,
                        "managed_runtime_identity_conflict", "conflict",
                        false));
        try (RuntimeBrokerService service = service(restored, transport,
                bindings, fixture.sessions,
                fixture.executions, "broker-two")) {
            assertThrows(Exception.class, () -> service.warm("harness")
                    .toCompletableFuture().get(2, TimeUnit.SECONDS));
            assertEquals(RuntimeBindingRecord.State.RECOVERY_BLOCKED,
                    bindings.findActive(request(restored)).getState());

            assertThrows(Exception.class, () -> service.warm("harness")
                    .toCompletableFuture().get(2, TimeUnit.SECONDS));
            assertEquals(1, transport.attestations.get());
        }
    }

    // 【補足】流量制限（throttle）のように識別情報の証拠を伴わない失敗では、RECOVERY_BLOCKED に
// せず READY のまま待機し、後から別の Broker が正常に引き継げることを確認する。
    @Test
    void aTransientAttestationFailureDoesNotBlockRecovery() throws Exception {
        Fixture fixture = new Fixture();
        var bindings = fixture.bindings;
        var sessions = fixture.sessions;
        var executions = fixture.executions;
        DurableProvisioner initial = new DurableProvisioner();
        try (RuntimeBrokerService service = service(initial,
                new TestTransport(), bindings, sessions, executions,
                "broker-one")) {
            service.warm("harness").toCompletableFuture()
                    .get(2, TimeUnit.SECONDS);
        }

        // What HttpRuntimeTransport reports for a throttled attestation: a
        // non-retryable incompatibility that carries no identity evidence.
        // 実体検証が流量制限されたときの HttpRuntimeTransport の応答。再試行不可の非互換を示し、
        // 相手の識別情報についての証拠は含まない。
        DurableProvisioner throttled = new DurableProvisioner();
        try (RuntimeBrokerService service = service(throttled,
                new TestTransport(new RuntimeBrokerException(502,
                        "managed_runtime_incompatible", "throttled", false)),
                bindings, sessions, executions, "broker-two")) {
            Exception failure = assertThrows(Exception.class,
                    () -> service.warm("harness").toCompletableFuture()
                            .get(2, TimeUnit.SECONDS));

            assertEquals("managed_runtime_incompatible",
                    brokerFailure(failure).getCode());
            RuntimeBindingRecord waiting = bindings.findActive(
                    request(throttled));
            assertEquals(RuntimeBindingRecord.State.READY,
                    waiting.getState());
            assertNull(waiting.getOperationOwner());
        }

        DurableProvisioner recovered = new DurableProvisioner();
        try (RuntimeBrokerService service = service(recovered,
                new TestTransport(), bindings, sessions, executions,
                "broker-three")) {
            service.warm("harness").toCompletableFuture()
                    .get(2, TimeUnit.SECONDS);

            RuntimeBindingRecord adopted = bindings.findActive(
                    request(recovered));
            assertEquals(RuntimeBindingRecord.State.READY,
                    adopted.getState());
            assertTrue(adopted.getAttestationGeneration() >= 2);
        }
    }

    // 【補足】Broker が acquire/release の途中で落ちて ACQUIRING / RELEASING のまま残った
// Session も「まだ動いている可能性がある」とみなし、Runtime 停止の証拠がない限り release で勝手に片付けず、
// 新しいリソースも作らない（ensures == 0）ことを確認する。
    @Test
    void sessionsLeftAcquiringOrReleasingStillNeedStopProof()
            throws Exception {
        Fixture fixture = new Fixture();
        var bindings = fixture.bindings;
        var sessions = fixture.sessions;
        var executions = fixture.executions;
        DurableProvisioner initial = new DurableProvisioner();
        try (RuntimeBrokerService service = service(initial,
                new TestTransport(), bindings, sessions, executions,
                "broker-one")) {
            service.acquire("harness", "sess-acquiring", "bootstrap")
                    .toCompletableFuture().get(2, TimeUnit.SECONDS);
            service.acquire("harness", "sess-releasing", "bootstrap")
                    .toCompletableFuture().get(2, TimeUnit.SECONDS);
        }

        // A Broker killed mid-acquire and mid-release leaves these behind.
        // 取得または解放の途中で Broker が終了すると、これらが残る。
        RuntimeSessionRecord acquired = sessions.findById(SCOPE,
                "sess-acquiring");
        sessions.compareAndSet(acquired, acquired.withState(
                RuntimeSessionRecord.State.ACQUIRING, Instant.now()));
        RuntimeSessionRecord releasing = sessions.findById(SCOPE,
                "sess-releasing");
        sessions.compareAndSet(releasing, releasing.withState(
                RuntimeSessionRecord.State.RELEASING, Instant.now()));

        DurableProvisioner recovered = new DurableProvisioner();
        recovered.notFoundOnce = true;
        try (RuntimeBrokerService service = service(recovered,
                new TestTransport(), bindings, sessions, executions,
                "broker-two")) {
            Exception lost = assertThrows(Exception.class,
                    () -> service.warm("harness").toCompletableFuture()
                            .get(2, TimeUnit.SECONDS));
            assertEquals("runtime_broker_runtime_lost",
                    brokerFailure(lost).getCode());

            for (String sessionId : List.of("sess-acquiring", "sess-releasing")) {
                assertThrows(Exception.class, () -> service.release("harness", sessionId)
                        .toCompletableFuture().join());
            }
            assertEquals(RuntimeSessionRecord.State.ACQUIRING,
                    sessions.findById(SCOPE, "sess-acquiring").getState());
            assertEquals(RuntimeSessionRecord.State.RELEASING,
                    sessions.findById(SCOPE, "sess-releasing").getState());
            assertEquals(0, recovered.ensures.get());
        }
    }

    // 【補足】再起動後の Broker は、Runtime が消えたと証明できない限り、ローカルの記録だけで
// Session を RELEASED にしない（runtime_reconciliation_required を返す）ことを確認する。
    @Test
    void releaseDoesNotSettleLocallyWhileTheRuntimeIsNotProvenGone()
            throws Exception {
        Fixture fixture = new Fixture();
        var bindings = fixture.bindings;
        var sessions = fixture.sessions;
        var executions = fixture.executions;
        DurableProvisioner initial = new DurableProvisioner();
        try (RuntimeBrokerService service = service(initial,
                new TestTransport(), bindings, sessions, executions,
                "broker-one")) {
            service.acquire("harness", "live-session", "bootstrap")
                    .toCompletableFuture().get(2, TimeUnit.SECONDS);
        }

        DurableProvisioner restored = new DurableProvisioner();
        try (RuntimeBrokerService service = service(restored,
                new TestTransport(), bindings, sessions, executions,
                "broker-two")) {
            Exception failure = assertThrows(Exception.class,
                    () -> service.release("harness", "live-session")
                            .toCompletableFuture().get(2, TimeUnit.SECONDS));

            assertEquals("runtime_reconciliation_required",
                    brokerFailure(failure).getCode());
            assertEquals(RuntimeSessionRecord.State.READY,
                    sessions.findById(SCOPE, "live-session").getState());
            assertEquals(RuntimeBindingRecord.State.READY,
                    bindings.findActive(request(restored)).getState());
        }
    }

    // 【補足】CONFLICT（別のリソースが見つかった）という観測では、信頼できない新しいハンドルで
// 上書きせず、最後に信頼したハンドルを保持したまま RECOVERY_BLOCKED にすることを確認する。
    @Test
    void conflictObservationRetainsTheLastTrustedResourceHandle()
            throws Exception {
        Fixture fixture = new Fixture();
        var bindings = fixture.bindings;
        DurableProvisioner initial = new DurableProvisioner();
        try (RuntimeBrokerService service = service(initial,
                new TestTransport(), bindings,
                fixture.sessions,
                fixture.executions, "broker-one")) {
            service.warm("harness").toCompletableFuture()
                    .get(2, TimeUnit.SECONDS);
        }

        DurableProvisioner conflicted = new DurableProvisioner();
        conflicted.outcome = RuntimeObservation.Outcome.CONFLICT;
        conflicted.conflictHandle = new RuntimeResourceHandle(
                "test-scheduler", 1,
                Map.of("resourceId", "untrusted-replacement"));
        try (RuntimeBrokerService service = service(conflicted,
                new TestTransport(), bindings,
                fixture.sessions,
                fixture.executions, "broker-two")) {
            assertThrows(Exception.class, () -> service.warm("harness")
                    .toCompletableFuture().get(2, TimeUnit.SECONDS));

            RuntimeBindingRecord blocked = bindings.findActive(
                    request(conflicted));
            assertEquals(RuntimeBindingRecord.State.RECOVERY_BLOCKED,
                    blocked.getState());
            assertEquals(HANDLE, blocked.getResourceHandle());
        }
    }

    // 【補足】再試行不可の ensureResource 失敗で無限ループせず、1 回で RECOVERY_BLOCKED に
// なることを確認する。
    @Test
    void nonRetryableEnsureFailureDoesNotLoopForever() throws Exception {
        Fixture fixture = new Fixture();
        var bindings = fixture.bindings;
        DurableProvisioner provisioner = new DurableProvisioner();
        provisioner.ensureFailure = new RuntimeBrokerException(409,
                "runtime_broker_resource_conflict", "conflict", false);
        try (RuntimeBrokerService service = service(provisioner,
                new TestTransport(), bindings,
                fixture.sessions,
                fixture.executions, "broker-one")) {
            assertThrows(Exception.class, () -> service.warm("harness")
                    .toCompletableFuture().get(2, TimeUnit.SECONDS));

            assertEquals(1, provisioner.ensures.get());
            assertEquals(RuntimeBindingRecord.State.RECOVERY_BLOCKED,
                    bindings.findActive(request(provisioner)).getState());
        }
    }

    // 【補足】provision の一時的な失敗では、確保済みのリソースハンドルを PROVISIONING 状態で
// 保持し、次の warm で同じバインディング・同じ世代のまま再利用（knownHandle として渡す）することを確認する。
    @Test
    void retryableProvisionFailureKeepsTheEnsuredResource()
            throws Exception {
        Fixture fixture = new Fixture();
        var bindings = fixture.bindings;
        DurableProvisioner provisioner = new DurableProvisioner();
        provisioner.provisionFailure = new RuntimeBrokerException(503,
                "runtime_provision_failed", "transient", true);
        try (RuntimeBrokerService service = service(provisioner,
                new TestTransport(), bindings,
                fixture.sessions,
                fixture.executions, "broker-one")) {
            assertThrows(Exception.class, () -> service.warm("harness")
                    .toCompletableFuture().get(2, TimeUnit.SECONDS));

            RuntimeBindingRecord pending = bindings.findActive(
                    request(provisioner));
            assertEquals(RuntimeBindingRecord.State.PROVISIONING,
                    pending.getState());
            assertEquals(HANDLE, pending.getResourceHandle());
            String bindingId = pending.getBindingId();
            long generation = pending.getGeneration();

            service.warm("harness").toCompletableFuture()
                    .get(2, TimeUnit.SECONDS);

            RuntimeBindingRecord ready = bindings.findActive(
                    request(provisioner));
            assertEquals(bindingId, ready.getBindingId());
            assertEquals(generation, ready.getGeneration());
            assertEquals(HANDLE, provisioner.lastKnownHandle);
        }
    }

    // 【補足】claimOperation が同期的に例外を投げても single-flight の状態が壊れず
// （失敗したまま固まらず）、次の warm で正常に reconcile できることを確認する。
    @Test
    void synchronousReconcileFailureDoesNotPoisonSingleFlight()
            throws Exception {
        Fixture fixture = new Fixture();
        var bindings = fixture.bindings;
        DurableProvisioner initial = new DurableProvisioner();
        try (RuntimeBrokerService service = service(initial,
                new TestTransport(), bindings,
                fixture.sessions,
                fixture.executions, "broker-one")) {
            service.warm("harness").toCompletableFuture()
                    .get(2, TimeUnit.SECONDS);
        }

        RuntimeBindingRepository failingOnce =
                new ClaimFailureRepository(bindings);
        DurableProvisioner restored = new DurableProvisioner();
        try (RuntimeBrokerService service = service(restored,
                new TestTransport(), failingOnce,
                fixture.sessions,
                fixture.executions, "broker-two")) {
            assertThrows(Exception.class, () -> service.warm("harness")
                    .toCompletableFuture().get(2, TimeUnit.SECONDS));

            service.warm("harness").toCompletableFuture()
                    .get(2, TimeUnit.SECONDS);
            assertEquals(1, restored.reconciliations.get());
        }
    }

    // 【補足】STARTING（起動中）の観測では、操作期限までバックオフしながら reconcile を
// 再試行し続けることを確認する。
    @Test
    void startingObservationRetriesUntilTheOperationDeadline()
            throws Exception {
        Fixture fixture = new Fixture();
        var bindings = fixture.bindings;
        var sessions = fixture.sessions;
        var executions = fixture.executions;
        DurableProvisioner initial = new DurableProvisioner();
        try (RuntimeBrokerService service = service(initial,
                new TestTransport(), bindings, sessions, executions,
                "broker-one")) {
            service.warm("harness").toCompletableFuture()
                    .get(2, TimeUnit.SECONDS);
        }

        DurableProvisioner starting = new DurableProvisioner();
        starting.outcome = RuntimeObservation.Outcome.STARTING;
        // The deadline is four leases, so it must stay clear of the 50 ms
        // first backoff by more than a loaded runner can consume.
        // 期限はリース期間の 4 倍である。最初の再試行待ち 50 ms との差は、高負荷のランナーの処理時間でも
        // 埋まらないほど大きく取る。
        try (RuntimeBrokerService service = new RuntimeBrokerService(
                ignored -> CompletableFuture.completedFuture(SCOPE),
                starting, new TestTransport(), bindings, sessions,
                executions, "broker-two", Duration.ofMillis(100),
                Duration.ofSeconds(1))) {
            Exception failure = assertThrows(Exception.class,
                    () -> service.warm("harness").toCompletableFuture()
                            .get(2, TimeUnit.SECONDS));

            assertEquals("runtime_broker_reconcile_timeout",
                    brokerFailure(failure).getCode());
            assertTrue(starting.reconciliations.get() >= 2,
                    "starting observation must be retried");
            assertEquals(RuntimeBindingRecord.State.READY,
                    bindings.findActive(request(starting)).getState());
        }
    }

    // 【補足】再試行可能な reconcile 失敗が続いても期限切れで終わるだけで、RECOVERY_BLOCKED には
// しない（後から復旧できる余地を残す）ことを確認する。
    @Test
    void retryableReconcileFailureTimesOutWithoutBlockingRecovery()
            throws Exception {
        Fixture fixture = new Fixture();
        var bindings = fixture.bindings;
        var sessions = fixture.sessions;
        var executions = fixture.executions;
        DurableProvisioner initial = new DurableProvisioner();
        try (RuntimeBrokerService service = service(initial,
                new TestTransport(), bindings, sessions, executions,
                "broker-one")) {
            service.warm("harness").toCompletableFuture()
                    .get(2, TimeUnit.SECONDS);
        }

        DurableProvisioner failing = new DurableProvisioner();
        failing.reconcileFailure = new RuntimeBrokerException(503,
                "runtime_broker_reconcile_failed", "transient", true);
        try (RuntimeBrokerService service = new RuntimeBrokerService(
                ignored -> CompletableFuture.completedFuture(SCOPE),
                failing, new TestTransport(), bindings, sessions,
                executions, "broker-two", Duration.ofMillis(20),
                Duration.ofSeconds(1))) {
            Exception failure = assertThrows(Exception.class,
                    () -> service.warm("harness").toCompletableFuture()
                            .get(2, TimeUnit.SECONDS));

            assertEquals("runtime_broker_reconcile_timeout",
                    brokerFailure(failure).getCode());
            assertEquals(RuntimeBindingRecord.State.READY,
                    bindings.findActive(request(failing)).getState());
        }
    }

    // 【補足】再試行不可の reconcile 失敗（識別情報の衝突）は runtime_broker_recovery_failed とし、
// RECOVERY_BLOCKED にすることを確認する。
    @Test
    void nonRetryableReconcileFailureBlocksRecovery() throws Exception {
        Fixture fixture = new Fixture();
        var bindings = fixture.bindings;
        var sessions = fixture.sessions;
        var executions = fixture.executions;
        DurableProvisioner initial = new DurableProvisioner();
        try (RuntimeBrokerService service = service(initial,
                new TestTransport(), bindings, sessions, executions,
                "broker-one")) {
            service.warm("harness").toCompletableFuture()
                    .get(2, TimeUnit.SECONDS);
        }

        DurableProvisioner failing = new DurableProvisioner();
        failing.reconcileFailure = new RuntimeBrokerException(409,
                "managed_runtime_identity_conflict", "conflict", false);
        try (RuntimeBrokerService service = service(failing,
                new TestTransport(), bindings, sessions, executions,
                "broker-two")) {
            Exception failure = assertThrows(Exception.class,
                    () -> service.warm("harness").toCompletableFuture()
                            .get(2, TimeUnit.SECONDS));

            assertEquals("runtime_broker_recovery_failed",
                    brokerFailure(failure).getCode());
            assertEquals(RuntimeBindingRecord.State.RECOVERY_BLOCKED,
                    bindings.findActive(request(failing)).getState());
        }
    }

    // 【補足】ensureResource の結果があいまい（作られたかどうか分からない一時的失敗）な場合、
// その世代を固定（pin）して RECOVERY_BLOCKED にし、後から新しいバインディング（binding-2）を作って
// リソースを二重に確保しないことを確認する。
    @Test
    void ambiguousEnsureFailurePinsTheGeneration()
            throws Exception {
        AtomicInteger bindingIds = new AtomicInteger();
        Fixture fixture = new Fixture(
                () -> "binding-" + bindingIds.incrementAndGet());
        var bindings = fixture.bindings;
        DurableProvisioner provisioner = new DurableProvisioner();
        provisioner.ensureFailure = new RuntimeBrokerException(503,
                "runtime_provision_failed", "transient", true);
        try (RuntimeBrokerService service = service(provisioner,
                new TestTransport(), bindings,
                fixture.sessions,
                fixture.executions, "broker-one")) {
            assertThrows(Exception.class, () -> service.warm("harness")
                    .toCompletableFuture().get(2, TimeUnit.SECONDS));
            assertEquals(RuntimeBindingRecord.State.RECOVERY_BLOCKED,
                    bindings.findById("binding-1").getState());

            provisioner.ensureFailure = null;
            assertThrows(Exception.class, () -> service.warm("harness").toCompletableFuture().join());
            assertNull(bindings.findById("binding-2"));
            assertEquals(1, provisioner.ensures.get());
        }
    }

    // 【補足】ensureResource が返ってこない場合も操作期限で打ち切られ、操作権を手放すこと、
// さらに期限後に遅れて届いた結果で状態が進まないことを確認する。
    @Test
    void parkedProvisionIsBoundedByTheOperationDeadline() throws Exception {
        Fixture fixture = new Fixture();
        var bindings = fixture.bindings;
        DurableProvisioner provisioner = new DurableProvisioner();
        provisioner.ensureGate = new CompletableFuture<>();
        try (RuntimeBrokerService service = new RuntimeBrokerService(
                ignored -> CompletableFuture.completedFuture(SCOPE),
                provisioner, new TestTransport(), bindings,
                fixture.sessions,
                fixture.executions, "broker-one",
                Duration.ofMillis(20), Duration.ofSeconds(1))) {
            Exception failure = assertThrows(Exception.class,
                    () -> service.warm("harness").toCompletableFuture()
                            .get(2, TimeUnit.SECONDS));
            assertEquals("runtime_broker_provision_timeout",
                    brokerFailure(failure).getCode());

            RuntimeBindingRecord timedOut = bindings.findActive(
                    request(provisioner));
            assertEquals(RuntimeBindingRecord.State.PROVISIONING,
                    timedOut.getState());
            assertNull(timedOut.getOperationOwner());

            provisioner.ensureGate.complete(HANDLE);
            Thread.sleep(100);

            RuntimeBindingRecord afterLateResult = bindings.findActive(
                    request(provisioner));
            assertEquals(RuntimeBindingRecord.State.PROVISIONING,
                    afterLateResult.getState());
            assertNull(afterLateResult.getOperationOwner());
        }
    }

    // 【補足】Session が RELEASED でも、その世代に未完了のツール実行が 1 つでも残っていれば、
// Runtime 消失（NOT_FOUND）後もその世代を LOST のまま固定し、新しい世代を作らないことを確認する。
    @Test
    void activeExecutionAloneKeepsALostGenerationPinned() throws Exception {
        Fixture fixture = new Fixture();
        var bindings = fixture.bindings;
        var sessions = fixture.sessions;
        var executions = fixture.executions;
        DurableProvisioner initial = new DurableProvisioner();
        try (RuntimeBrokerService service = service(initial,
                new TestTransport(), bindings, sessions, executions,
                "broker-one")) {
            service.acquire("harness", "pinned-session", "bootstrap")
                    .toCompletableFuture().get(2, TimeUnit.SECONDS);
        }

        RuntimeBindingRecord first = bindings.findActive(request(initial));
        executions.findOrCreate(ToolExecutionRecord.prepared("execution",
                "key", first.getBindingId(), first.getGeneration(),
                "harness", "pinned-session", "prompt", "call", "digest",
                Map.of("sessionId", "pinned-session", "promptId", "prompt",
                        "callId", "call", "argsDigest", "digest")));
        RuntimeSessionRecord acquired = sessions.findById(SCOPE,
                "pinned-session");
        sessions.compareAndSet(acquired, acquired.withState(
                RuntimeSessionRecord.State.RELEASED, Instant.now()));

        DurableProvisioner recovered = new DurableProvisioner();
        recovered.notFoundOnce = true;
        try (RuntimeBrokerService service = service(recovered,
                new TestTransport(), bindings, sessions, executions,
                "broker-two")) {
            Exception failure = assertThrows(Exception.class,
                    () -> service.warm("harness").toCompletableFuture()
                            .get(2, TimeUnit.SECONDS));
            assertEquals("runtime_broker_runtime_lost",
                    brokerFailure(failure).getCode());

            RuntimeBindingRecord pinned = bindings.findActive(
                    request(recovered));
            assertEquals(first.getBindingId(), pinned.getBindingId());
            assertEquals(1, pinned.getGeneration());
            assertEquals(RuntimeBindingRecord.State.LOST,
                    pinned.getState());
            assertEquals(0, recovered.ensures.get());
        }
    }

    // 【補足】消失証拠（JOURNAL_LOST）と書き込み停止証拠（WRITERS_STOPPED）が揃った
// アイドルなバインディングに warm が同時に 2 回来ても、回収（reclaim）して世代 2 を作るのは 1 回だけであることを確認する。
    @Test
    void concurrentWarmOnAnIdleLostBindingReclaimsOnce() throws Exception {
        Fixture fixture = new Fixture();
        var bindings = fixture.bindings;
        var sessions = fixture.sessions;
        var executions = fixture.executions;
        DurableProvisioner initial = new DurableProvisioner();
        try (RuntimeBrokerService service = service(initial,
                new TestTransport(), bindings, sessions, executions,
                "broker-one")) {
            service.warm("harness").toCompletableFuture()
                    .get(2, TimeUnit.SECONDS);
        }

        DurableProvisioner recovered = new DurableProvisioner();
        recovered.reconcileGate = new CompletableFuture<>();
        try (RuntimeBrokerService service = service(recovered,
                new TestTransport(), bindings, sessions, executions,
                "broker-two")) {
            CompletableFuture<RuntimeBindingRecord> firstWarm = service.warm("harness").toCompletableFuture();
            CompletableFuture<RuntimeBindingRecord> secondWarm = service.warm("harness").toCompletableFuture();
            RuntimeBindingRecord original = bindings.findActive(request(initial));
            recovered.reconcileGate.complete(RuntimeObservation.notFound(
                    RuntimeRecoveryContract.evidence(original, RuntimeRecoveryEvidence.Fact.JOURNAL_LOST),
                    RuntimeRecoveryContract.evidence(original, RuntimeRecoveryEvidence.Fact.WRITERS_STOPPED)));
            RuntimeBindingRecord firstRecord = firstWarm.get(2,
                    TimeUnit.SECONDS);
            RuntimeBindingRecord secondRecord = secondWarm.get(2,
                    TimeUnit.SECONDS);
            assertEquals(firstRecord.getBindingId(),
                    secondRecord.getBindingId());
            assertEquals(2, secondRecord.getGeneration());
            assertEquals(RuntimeBindingRecord.State.READY,
                    secondRecord.getState());
            assertEquals(1, recovered.ensures.get());
        }
    }

    // 【補足】LOST 分岐（消失処理）の最中にバックグラウンドの操作権更新（renewal tick）が
// 割り込んでも、行バージョンの競合で失敗せず回収を完了できることを確認する。
    @Test
    void lostBranchSurvivesAnInFlightRenewalTick() throws Exception {
        Fixture fixture = new Fixture();
        ReclaimWatchRepository bindings = new ReclaimWatchRepository(
                fixture.bindings);
        var sessions = fixture.sessions;
        var executions = fixture.executions;
        DurableProvisioner initial = new DurableProvisioner();
        try (RuntimeBrokerService service = service(initial,
                new TestTransport(), bindings, sessions, executions,
                "broker-one")) {
            service.warm("harness").toCompletableFuture()
                    .get(2, TimeUnit.SECONDS);
        }

        DurableProvisioner recovered = new DurableProvisioner();
        recovered.reconcileGate = new CompletableFuture<>();
        // A 2s lease so the 1.5s evidence-write hold below still fits
        // inside the branch's just-renewed claim.
        // リースを 2 秒にし、下で証拠の書き込みを 1.5 秒待たせても、この分岐が更新したばかりの操作権が
        // まだ有効であるようにする。
        try (RuntimeBrokerService service = new RuntimeBrokerService(
                ignored -> CompletableFuture.completedFuture(SCOPE),
                recovered, new TestTransport(), bindings, sessions,
                executions, "broker-two", Duration.ofSeconds(2),
                Duration.ofSeconds(2))) {
            CompletableFuture<RuntimeBindingRecord> warm =
                    service.warm("harness").toCompletableFuture();
            RuntimeBindingRecord original = bindings.findActive(
                    request(initial));
            await(() -> recovered.reconciliations.get() > 0,
                    Duration.ofSeconds(2));
            // Hold the branch's evidence write until a background tick
            // lands in the renewal window; with the renewal stopped on
            // branch entry no tick comes and the write proceeds.
            // バックグラウンドの定期更新が更新期間に入るまで、この分岐の証拠の書き込みを待たせる。
            // 分岐に入るときに更新を停止した場合は定期更新が来ず、書き込みが先に進む。
            bindings.holdEvidenceCas.set(true);
            recovered.reconcileGate.complete(RuntimeObservation.notFound(
                    RuntimeRecoveryContract.evidence(original,
                            RuntimeRecoveryEvidence.Fact.JOURNAL_LOST),
                    RuntimeRecoveryContract.evidence(original,
                            RuntimeRecoveryEvidence.Fact.WRITERS_STOPPED)));
            RuntimeBindingRecord reclaimed = warm.get(5, TimeUnit.SECONDS);
            assertEquals(2, reclaimed.getGeneration());
            assertEquals(RuntimeBindingRecord.State.READY,
                    reclaimed.getState());
            assertEquals(1, recovered.ensures.get());
        }
    }

    // 【補足】LOST 分岐が証拠を書き込む前に操作権を更新（行を読み直す）し、古い findById の結果で
// CAS（compare-and-set: 期待値が一致した場合だけ更新）して失敗しないことを確認する。
    @Test
    void lostBranchRenewsBeforeItsEvidenceWrite() throws Exception {
        Fixture fixture = new Fixture();
        ReclaimWatchRepository bindings = new ReclaimWatchRepository(
                fixture.bindings);
        var sessions = fixture.sessions;
        var executions = fixture.executions;
        DurableProvisioner initial = new DurableProvisioner();
        try (RuntimeBrokerService service = service(initial,
                new TestTransport(), bindings, sessions, executions,
                "broker-one")) {
            service.warm("harness").toCompletableFuture()
                    .get(2, TimeUnit.SECONDS);
        }

        DurableProvisioner recovered = new DurableProvisioner();
        recovered.reconcileGate = new CompletableFuture<>();
        try (RuntimeBrokerService service = service(recovered,
                new TestTransport(), bindings, sessions, executions,
                "broker-two")) {
            CompletableFuture<RuntimeBindingRecord> warm =
                    service.warm("harness").toCompletableFuture();
            RuntimeBindingRecord original = bindings.findActive(
                    request(initial));
            await(() -> recovered.reconciliations.get() > 0,
                    Duration.ofSeconds(2));
            // The claim and its ticks have moved the row past this read;
            // the branch must renew — re-reading and refreshing its
            // snapshot — rather than CAS from the stale findById result.
            // 操作権とその定期更新により、行のバージョンはこの読み取り以降に進んでいる。分岐では古い
            // findById の結果で CAS を行わず、更新する際に行を読み直してスナップショットを取り直す必要が
            // ある。
            RuntimeBindingRecord stale = bindings.findById(
                    original.getBindingId());
            await(() -> bindings.ticks.get() > 0, Duration.ofSeconds(2));
            bindings.staleRead = stale;
            recovered.reconcileGate.complete(RuntimeObservation.notFound(
                    RuntimeRecoveryContract.evidence(original,
                            RuntimeRecoveryEvidence.Fact.JOURNAL_LOST),
                    RuntimeRecoveryContract.evidence(original,
                            RuntimeRecoveryEvidence.Fact.WRITERS_STOPPED)));
            RuntimeBindingRecord reclaimed = warm.get(5, TimeUnit.SECONDS);
            assertEquals(2, reclaimed.getGeneration());
            assertEquals(RuntimeBindingRecord.State.READY,
                    reclaimed.getState());
            assertEquals(1, recovered.ensures.get());
        }
    }

    // 【補足】消失の確認に時間がかかって reconcile の期限を超えても、引き継ぎ時に新しい期限が
// 設定され、回収を最後までやり遂げられることを確認する。
    @Test
    void lostBranchReclaimsBeyondTheReconcileDeadline() throws Exception {
        Fixture fixture = new Fixture();
        var bindings = fixture.bindings;
        var sessions = fixture.sessions;
        var executions = fixture.executions;
        DurableProvisioner initial = new DurableProvisioner();
        try (RuntimeBrokerService service = service(initial,
                new TestTransport(), bindings, sessions, executions,
                "broker-one")) {
            service.warm("harness").toCompletableFuture()
                    .get(2, TimeUnit.SECONDS);
        }

        DurableProvisioner recovered = new DurableProvisioner();
        // The eighth call starts no earlier than 5.15s of the 8s deadline
        // (2s lease, 4x), leaving 2.85s for loss discovery. The cleanup's
        // 3s observation then finishes after 8.15s, past that deadline
        // but within its own 4s step bound. This checks the fresh handoff
        // window without relying on a 0.85s discovery margin.
        // 8 回目の呼び出しは、8 秒の期限（リース 2 秒の 4 倍）のうち少なくとも 5.15 秒経過してから
        // 始まり、消失の確認には 2.85 秒残る。後始末の観測に 3 秒かかると 8.15 秒を過ぎ、元の期限は
        // 超えるが観測自身の上限 4 秒には収まる。消失確認の 0.85 秒の余裕に頼らず、引き継ぎ時に新しい
        // 期限を設定することを検証する。
        recovered.startingBeforeNotFound = 7;
        recovered.notFoundOnce = true;
        recovered.reconcileDelayMillis = 3000;
        try (RuntimeBrokerService service = new RuntimeBrokerService(
                ignored -> CompletableFuture.completedFuture(SCOPE),
                recovered, new TestTransport(), bindings, sessions,
                executions, "broker-two", Duration.ofSeconds(2),
                Duration.ofSeconds(2))) {
            RuntimeBindingRecord original = bindings.findActive(
                    request(initial));
            long started = System.nanoTime();
            Exception failure = assertThrows(Exception.class,
                    () -> service.warm("harness").toCompletableFuture()
                            .get(20, TimeUnit.SECONDS));
            assertEquals("runtime_broker_runtime_lost",
                    brokerFailure(failure).getCode());
            assertTrue(System.nanoTime() - started >= TimeUnit.SECONDS.toNanos(8));
            RuntimeBindingRecord pinned = bindings.findActive(
                    request(initial));
            assertEquals(original.getBindingId(), pinned.getBindingId());
            assertEquals(RuntimeBindingRecord.State.LOST,
                    pinned.getState());
        }
    }

    /**
     * The LOST handoff runs the evidence CAS, the reclaim's claimOperation
     * (a same-owner no-op that does not extend the lease) and the first
     * recoverLost on one renewal; slow handoff steps must not lapse it.
     *
     * LOST の引き継ぎでは、証拠の CAS、回収の claimOperation（同じ所有者なら何もせずリースを延長
     * しない）、最初の recoverLost を、1 回の更新期間内で実行する。引き継ぎの各段階が遅れても操作権
     * が失効してはならない。
     */
    @Test
    void lostHandoffRenewsBeforeTheFirstRecoverLost() throws Exception {
        Fixture fixture = new Fixture();
        ReclaimWatchRepository bindings = new ReclaimWatchRepository(
                fixture.bindings);
        var sessions = fixture.sessions;
        var executions = fixture.executions;
        DurableProvisioner initial = new DurableProvisioner();
        try (RuntimeBrokerService service = service(initial,
                new TestTransport(), bindings, sessions, executions,
                "broker-one")) {
            service.warm("harness").toCompletableFuture()
                    .get(2, TimeUnit.SECONDS);
        }
        DurableProvisioner recovered = new DurableProvisioner();
        recovered.reconcileGate = new CompletableFuture<>();
        try (RuntimeBrokerService service = new RuntimeBrokerService(
                ignored -> CompletableFuture.completedFuture(SCOPE),
                recovered, new TestTransport(), bindings, sessions,
                executions, "broker-two", Duration.ofSeconds(2),
                Duration.ofSeconds(2))) {
            CompletableFuture<RuntimeBindingRecord> warm =
                    service.warm("harness").toCompletableFuture();
            RuntimeBindingRecord original = bindings.findActive(
                    request(initial));
            await(() -> recovered.reconciliations.get() > 0,
                    Duration.ofSeconds(2));
            bindings.handoffSleepMillis = 800;
            recovered.reconcileGate.complete(RuntimeObservation.notFound(
                    RuntimeRecoveryContract.evidence(original,
                            RuntimeRecoveryEvidence.Fact.JOURNAL_LOST),
                    RuntimeRecoveryContract.evidence(original,
                            RuntimeRecoveryEvidence.Fact.WRITERS_STOPPED)));
            RuntimeBindingRecord reclaimed = warm.get(10, TimeUnit.SECONDS);
            assertTrue(bindings.casSlept.get() && bindings.claimSlept.get()
                    && bindings.recoverSlept.get(),
                    "all three handoff steps slept");
            assertEquals(2, reclaimed.getGeneration());
            assertEquals(RuntimeBindingRecord.State.READY,
                    reclaimed.getState());
        }
    }

    /**
     * A restored Broker adopting a live worker through reconcileLoop's
     * default branch: one background renewal tick lands between
     * adoptObservation's findById and its attestation CAS.
     *
     * 復元された Broker が reconcileLoop の既定分岐で稼働中のワーカーを引き継ぐ場合。
     * adoptObservation の findById と実体検証の CAS の間にバックグラウンドの定期更新が 1 回入る。
     */
    @Test
    void adoptCasSurvivesARenewalTickInItsWindow() throws Exception {
        Fixture fixture = new Fixture();
        ReclaimWatchRepository bindings = new ReclaimWatchRepository(
                fixture.bindings);
        var sessions = fixture.sessions;
        var executions = fixture.executions;
        DurableProvisioner initial = new DurableProvisioner();
        try (RuntimeBrokerService service = service(initial,
                new TestTransport(), bindings, sessions, executions,
                "broker-one")) {
            service.warm("harness").toCompletableFuture()
                    .get(2, TimeUnit.SECONDS);
        }
        DurableProvisioner restored = new DurableProvisioner();
        bindings.tickInAdoptWindow = true;
        try (RuntimeBrokerService service = new RuntimeBrokerService(
                ignored -> CompletableFuture.completedFuture(SCOPE),
                restored, new TestTransport(), bindings, sessions,
                executions, "broker-two", Duration.ofSeconds(3),
                Duration.ofSeconds(3))) {
            RuntimeBindingRecord adopted = service.warm("harness")
                    .toCompletableFuture().get(10, TimeUnit.SECONDS);
            assertTrue(bindings.adoptTickFired.get(), "the window was held");
            assertEquals(RuntimeBindingRecord.State.READY, adopted.getState());
            assertEquals(1, adopted.getGeneration());
            assertEquals(0, restored.ensures.get());
        }
    }

    // 【補足】close() の後ろに並んでいた更新 tick が、停止フラグを見て操作権を更新しない
// （閉じた後に操作権を延命しない）ことを確認する。
    @Test
    void stoppedFlagRetractsATickQueuedBehindClose() throws Exception {
        Fixture fixture = new Fixture();
        ReclaimWatchRepository bindings = new ReclaimWatchRepository(
                fixture.bindings);
        var sessions = fixture.sessions;
        var executions = fixture.executions;
        DurableProvisioner provisioner = new DurableProvisioner();
        // persistResourceHandle's write holds the renewal monitor for 2.5s
        // of the 3s lease, so the tick dispatched at 1s queues on the
        // monitor; the write then fails, and persistResourceHandle calls
        // close() reentrantly. The queued tick must see the stopped flag
        // and never call renewOperation — without the flag it renews here.
        //
        // 日本語
        // persistResourceHandle の書き込みは、3 秒のリースのうち 2.5 秒間、更新用モニター（renewal monitor）を
        // 保持する。そのため 1 秒時点で発行された tick はモニター待ちの列に並ぶ。その後書き込みが失敗し、
        // persistResourceHandle は close() を再入的に呼ぶ。列に並んでいた tick は停止フラグを見て
        // renewOperation を呼んではならない。フラグがなければ、ここで更新してしまう。
        bindings.holdResourceHandleCasMillis = 2500;
        try (RuntimeBrokerService service = new RuntimeBrokerService(
                ignored -> CompletableFuture.completedFuture(SCOPE),
                provisioner, new TestTransport(), bindings, sessions,
                executions, "broker", Duration.ofSeconds(3),
                Duration.ofSeconds(3))) {
            Exception failure = assertThrows(Exception.class,
                    () -> service.warm("harness").toCompletableFuture()
                            .get(15, TimeUnit.SECONDS));
            assertEquals("runtime_provision_fenced",
                    brokerFailure(failure).getCode());
            assertEquals(0, bindings.ticks.get(),
                    "a tick queued behind close() renewed the claim");
        }
    }

    // 【補足】操作権が失効して別の Broker（broker-two）が引き継いだ後、元の Broker の遅れた
// ensureResource の結果が、新しい所有者の記録（ハンドル・操作世代）を上書きしないことを確認する。
    @Test
    void lateEnsureResultCannotOverwriteANewOperationOwner()
            throws Exception {
        Fixture fixture = new Fixture(() -> "binding");
        var bindings = fixture.bindings;
        var sessions = fixture.sessions;
        var executions = fixture.executions;
        DurableProvisioner first = new DurableProvisioner();
        first.ensureGate = new CompletableFuture<>();
        RuntimeBrokerService firstService = service(first,
                new TestTransport(), bindings, sessions, executions,
                "broker-one");
        try {
            firstService.warm("harness");
            await(() -> first.ensures.get() == 1, Duration.ofSeconds(1));
            expireOperationLease(fixture.source, "binding");

            DurableProvisioner second = new DurableProvisioner();
            try (RuntimeBrokerService secondService = service(second,
                    new TestTransport(), bindings, sessions, executions,
                    "broker-two")) {
                secondService.warm("harness").toCompletableFuture()
                        .get(2, TimeUnit.SECONDS);
                RuntimeBindingRecord current = bindings.findActive(
                        request(second));
                assertEquals(HANDLE, current.getResourceHandle());
                assertEquals(2, current.getOperationGeneration());

                first.ensureGate.complete(new RuntimeResourceHandle(
                        "test-scheduler", 1,
                        Map.of("resourceId", "stale-resource")));
                Thread.sleep(50);

                RuntimeBindingRecord afterLateResult = bindings.findActive(
                        request(second));
                assertEquals(HANDLE, afterLateResult.getResourceHandle());
                assertEquals(RuntimeBindingRecord.State.READY,
                        afterLateResult.getState());
                assertEquals(2, afterLateResult.getOperationGeneration());
            }
        } finally {
            firstService.close();
        }
    }

    // 【補足】消失と停止の両方の証拠が揃えば、新しいバインディング（世代 2）を作って READY に
// できることを確認する（逆に言えば、証拠が欠けると新世代は作れない）。
    @Test
    void lossAndStopEvidencePermitANewGeneration()
            throws Exception {
        Fixture fixture = new Fixture();
        var bindings = fixture.bindings;
        var sessions = fixture.sessions;
        var executions = fixture.executions;
        DurableProvisioner initial = new DurableProvisioner();
        String initialBinding;
        try (RuntimeBrokerService service = service(initial,
                new TestTransport(), bindings, sessions, executions,
                "broker-one")) {
            service.warm("harness").toCompletableFuture()
                    .get(2, TimeUnit.SECONDS);
            initialBinding = bindings.findActive(request(initial))
                    .getBindingId();
        }

        DurableProvisioner recovered = new DurableProvisioner();
        recovered.notFoundOnce = true;
        recovered.stopProved = true;
        try (RuntimeBrokerService service = service(recovered,
                new TestTransport(), bindings, sessions, executions,
                "broker-two")) {
            service.warm("harness").toCompletableFuture()
                    .get(2, TimeUnit.SECONDS);

            RuntimeBindingRecord replacement = bindings.findActive(
                    request(recovered));
            assertFalse(initialBinding.equals(replacement.getBindingId()));
            assertEquals(2, replacement.getGeneration());
            assertEquals(RuntimeBindingRecord.State.READY,
                    replacement.getState());
            assertEquals(1, recovered.ensures.get());
        }
    }

    // 【補足】確定的な消失（NOT_FOUND）でも、アクティブな Session や実行が残っている間は
// LOST のまま固定し release も拒否する。実行をキャンセルし、停止の証拠が揃ってから初めて Session を
// 解放して世代 2 を作れる、という一連の流れを確認する。
    @Test
    void authoritativeLossStaysBlockedWithAnActiveRuntimeSession()
            throws Exception {
        Fixture fixture = new Fixture();
        var bindings = fixture.bindings;
        var sessions = fixture.sessions;
        var executions = fixture.executions;
        DurableProvisioner initial = new DurableProvisioner();
        try (RuntimeBrokerService service = service(initial,
                new TestTransport(), bindings, sessions, executions,
                "broker-one")) {
            service.acquire("harness", "active-session", "bootstrap")
                    .toCompletableFuture().get(2, TimeUnit.SECONDS);
        }

        DurableProvisioner recovered = new DurableProvisioner();
        recovered.notFoundOnce = true;
        try (RuntimeBrokerService service = service(recovered,
                new TestTransport(), bindings, sessions, executions,
                "broker-two")) {
            Exception lost = assertThrows(Exception.class,
                    () -> service.warm("harness").toCompletableFuture()
                            .get(2, TimeUnit.SECONDS));
            assertEquals("runtime_broker_runtime_lost",
                    brokerFailure(lost).getCode());

            RuntimeBindingRecord blocked = bindings.findActive(
                    request(recovered));
            assertEquals(1, blocked.getGeneration());
            assertEquals(RuntimeBindingRecord.State.LOST,
                    blocked.getState());
            assertEquals(0, recovered.ensures.get());

            ToolExecutionRecord active = executions.findOrCreate(
                    ToolExecutionRecord.prepared("execution", "key",
                            blocked.getBindingId(), blocked.getGeneration(),
                            "harness", "active-session", "prompt", "call",
                            "digest", Map.of("sessionId", "active-session",
                                    "promptId", "prompt", "callId", "call",
                                    "argsDigest", "digest")));
            Exception pinned = assertThrows(Exception.class,
                    () -> service.release("harness", "active-session")
                            .toCompletableFuture()
                            .get(2, TimeUnit.SECONDS));
            assertEquals("runtime_reconciliation_required",
                    brokerFailure(pinned).getCode());
            executions.requestCancel(active.getExecutionCallId(),
                    active.getVersion());

            assertThrows(Exception.class, () -> service.release("harness", "active-session")
                    .toCompletableFuture().join());
            recovered.notFoundOnce = true;
            recovered.stopProved = true;
            service.warm("harness").toCompletableFuture().get(2, TimeUnit.SECONDS);
            assertTrue(service.release("harness", "active-session").toCompletableFuture().join());
            assertEquals(RuntimeSessionRecord.State.RELEASED,
                    sessions.findById(SCOPE, "active-session").getState());
            RuntimeBindingRecord replacement = bindings.findActive(
                    request(recovered));
            assertEquals(2, replacement.getGeneration());
            assertEquals(RuntimeBindingRecord.State.READY,
                    replacement.getState());
            assertEquals(1, recovered.ensures.get());
        }
    }

    // 【補足】メモリ上にキャッシュされた Session の release でも DB 上の消失状態を尊重し、
// 復旧（RELEASED）が完了した後は Runtime に問い合わせず（transport.releases == 0）成功を返すことを確認する。
    @Test
    void cachedReleaseHonorsLossAndAcknowledgesCompletedRecovery() {
        Fixture fixture = new Fixture();
        var bindings = fixture.bindings;
        var sessions = fixture.sessions;
        var executions = fixture.executions;
        var provisioner = new DurableProvisioner();
        var transport = new TestTransport();
        try (RuntimeBrokerService service = service(provisioner, transport, bindings, sessions, executions, "broker")) {
            RuntimeSessionRecord session = service.acquire("harness", "cached", "bootstrap").toCompletableFuture().join();
            ToolExecutionRecord execution = executions.findOrCreate(ToolExecutionRecord.prepared(
                    "call", "key", session.getBindingId(), session.getRuntimeGeneration(), "harness", "cached",
                    "turn", "call", "digest", Map.of("sessionId", "cached", "promptId", "turn",
                            "callId", "call", "argsDigest", "digest")));
            RuntimeBindingRecord claimed = bindings.claimOperation(session.getBindingId(), "recovery", Duration.ofMinutes(1));
            RuntimeBindingRecord lost = bindings.compareAndSet(claimed, claimed.withRecoveryEvidence(
                    RuntimeRecoveryContract.evidence(claimed, RuntimeRecoveryEvidence.Fact.JOURNAL_LOST), null, Instant.now()));
            bindings.recoverLost(sessions, executions, lost);
            assertEquals(ToolExecutionRecord.State.ABANDONED,
                    executions.findByExecutionCallId(execution.getExecutionCallId()).getState());
            assertEquals("runtime_reconciliation_required", brokerFailure(assertThrows(Exception.class,
                    () -> service.release("harness", "cached").toCompletableFuture().join())).getCode());
            assertEquals(RuntimeSessionRecord.State.READY, sessions.findById(SCOPE, "cached").getState());
            assertEquals(0, transport.releases.get());
            RuntimeBindingRecord stopped = bindings.compareAndSet(lost, lost.withRecoveryEvidence(null,
                    RuntimeRecoveryContract.evidence(lost, RuntimeRecoveryEvidence.Fact.WRITERS_STOPPED), Instant.now()));
            assertEquals(RuntimeBindingRecord.State.RELEASED, bindings.recoverLost(sessions, executions, stopped).getState());
            provisioner.usable = false;
            assertTrue(service.release("harness", "cached").toCompletableFuture().join());
            assertTrue(service.release("harness", "cached").toCompletableFuture().join());
            assertEquals(0, transport.releases.get());
        }
    }

    @Test
    void aLostGenerationsAbandonedExecutionStaysReadableWithoutAdoption() {
        // #17542: the escape hatch the Harness takeover relies on. A loss-only
        // reclaim abandons the generation's executions but cannot release the
        // binding (writer-stop is unproven), so acquire keeps refusing
        // runtime_broker_runtime_lost. The status route must still answer the
        // terminally abandoned record from the durable ledger without an
        // adopted Session, so a passive load can settle the park instead of
        // parking forever; re-provisioning still waits for writer-stop proof.
        // #17542。Harness の引き継ぎが頼る回復経路。消失の証拠だけで回収するとその世代の実行は放棄される
        // が、書き込み元の停止が未確認なのでバインディングは解放できず、取得は
        // runtime_broker_runtime_lost で拒否され続ける。状態ルートは、セッションを引き継いでいなくても、
        // 終端の放棄記録を永続台帳から返す必要がある。これで受動的な読み込みによって待機を解消できる。
        // 再プロビジョニングには引き続き書き込み元の停止の証拠が必要である。
        Fixture fixture = new Fixture();
        var bindings = fixture.bindings;
        var sessions = fixture.sessions;
        var executions = fixture.executions;
        var provisioner = new DurableProvisioner();
        String bindingId;
        try (RuntimeBrokerService service = service(provisioner,
                new TestTransport(), bindings, sessions, executions,
                "broker-one")) {
            RuntimeSessionRecord session = service
                    .acquire("harness", "lost-session", "bootstrap")
                    .toCompletableFuture().join();
            bindingId = session.getBindingId();
            ToolExecutionRecord execution = executions.findOrCreate(
                    ToolExecutionRecord.prepared("call", "key", bindingId,
                            session.getRuntimeGeneration(), "harness",
                            "lost-session", "turn", "call", "digest",
                            Map.of("sessionId", "lost-session",
                                    "promptId", "turn", "callId", "call",
                                    "argsDigest", "digest")));
            RuntimeBindingRecord claimed = bindings.claimOperation(bindingId,
                    "recovery", Duration.ofMinutes(1));
            RuntimeBindingRecord lost = bindings.compareAndSet(claimed,
                    claimed.withRecoveryEvidence(RuntimeRecoveryContract.evidence(
                            claimed, RuntimeRecoveryEvidence.Fact.JOURNAL_LOST),
                            null, Instant.now()));
            bindings.recoverLost(sessions, executions, lost);
            // The real loss path (invalidateBinding / the reconcile loop)
            // releases its operation claim; do the same so a replacement
            // Broker can claim the reclaim rather than meet a live claim.
            // 実際の消失処理（invalidateBinding または照合ループ）は操作権を解放する。交代する Broker
            // がまだ有効な操作権に阻まれず回収の権利を取得できるよう、ここでも同じようにする。
            bindings.releaseOperation(bindingId, "recovery",
                    claimed.getOperationGeneration());
            assertEquals(ToolExecutionRecord.State.ABANDONED,
                    executions.findByExecutionCallId(
                            execution.getExecutionCallId()).getState());
            assertEquals(RuntimeBindingRecord.State.LOST,
                    bindings.findById(bindingId).getState());
        }

        // A replacement Broker process holds no in-memory Session for the lost
        // generation; the durable record must still answer the status read.
        // 交代後の Broker プロセスは失われた世代に対応するセッションをメモリ内に持たないが、状態照会には
        // 永続記録から答えられる必要がある。
        DurableProvisioner replacement = new DurableProvisioner();
        replacement.notFoundOnce = true;
        try (RuntimeBrokerService service = service(replacement,
                new TestTransport(), bindings, sessions, executions,
                "broker-two")) {
            ToolExecutionRecord read = service
                    .getExecution("harness", "lost-session", "call")
                    .toCompletableFuture().join();
            assertEquals(ToolExecutionRecord.State.ABANDONED, read.getState());
            // No replacement may be provisioned without writer-stop proof.
            // 書き込み元の停止を証明しない限り、代わりのリソースをプロビジョニングしてはならない。
            Exception lost = assertThrows(Exception.class,
                    () -> service.acquire("harness", "lost-session", "bootstrap")
                            .toCompletableFuture().join());
            assertEquals("runtime_broker_runtime_lost",
                    brokerFailure(lost).getCode());
            assertEquals(RuntimeBindingRecord.State.LOST,
                    bindings.findById(bindingId).getState());
        }
    }

    // 【補足】キャンセル要求を永続化した直後に Broker が落ちた場合、交代した Broker は
// Session を引き継ぐ（acquire）までは Runtime にキャンセルを送らず、引き継ぎ後に 1 回だけ送って結果を確定させることを確認する。
    @Test
    void aReplacedBrokerConfirmsAPreparedCancellationAfterAdoptingTheSession() {
        Fixture fixture = new Fixture();
        var bindings = fixture.bindings;
        var sessions = fixture.sessions;
        var executions = fixture.executions;
        String runtime = "550e8400-e29b-41d4-a716-446655440302";
        Map<String, Object> reference = Map.of("sessionId", runtime, "promptId", "turn",
                "callId", "call", "argsDigest", "a".repeat(64), "capabilityDigest", "b".repeat(64),
                "policyRevision", "policy", "invocationId", "invocation");
        ToolExecutionRecord settled;
        try (RuntimeBrokerService service = service(new DurableProvisioner(), new TestTransport(),
                bindings, sessions, executions, "broker-one")) {
            service.acquire("harness", runtime, "bootstrap").toCompletableFuture().join();
            ToolExecutionRecord prepared = service.prepareExecution("harness", runtime, "key", reference)
                    .toCompletableFuture().join();
            // The process dies after persisting the cancellation and before
            // the worker, which still holds the preparation, hears of it.
            // キャンセルを永続化した後、まだ準備状態を持つワーカーにキャンセルが届く前にプロセスが終了
            // する。
            settled = executions.requestCancel(prepared.getExecutionCallId(), prepared.getVersion());
        }
        var transport = new TestTransport();
        transport.cancelAnswer = Map.of("state", "settled", "result", Map.of("executionStatus", "cancelled"));
        try (RuntimeBrokerService replaced = service(new DurableProvisioner(), transport,
                bindings, sessions, executions, "broker-two")) {
            RuntimeBrokerException adopt = brokerFailure(assertThrows(Exception.class,
                    () -> replaced.cancelExecution("harness", runtime, settled.getExecutionCallId())
                            .toCompletableFuture().join()));
            assertEquals("runtime_reconciliation_required", adopt.getCode());
            assertTrue(adopt.isRetryable());
            assertEquals(0, transport.cancels.get());
            replaced.acquire("harness", runtime, "bootstrap").toCompletableFuture().join();
            ToolExecutionRecord confirmed = replaced.cancelExecution("harness", runtime,
                    settled.getExecutionCallId()).toCompletableFuture().join();
            assertEquals("cancelled", confirmed.getExecutionStatus());
            assertEquals(1, transport.cancels.get());
        }
    }

    // 【補足】release の応答を待つ間にバインディングへ消失の証拠が書かれた場合、遅れて届いた
// 「解放成功」の応答で Session を RELEASED にせず、RELEASING のまま固定することを確認する。
    @Test
    void lateReleaseReplyKeepsALostSessionPinned() {
        Fixture fixture = new Fixture();
        var bindings = fixture.bindings;
        var sessions = fixture.sessions;
        var executions = fixture.executions;
        var provisioner = new DurableProvisioner();
        var transport = new TestTransport();
        transport.releaseResult = new CompletableFuture<>();
        try (RuntimeBrokerService service = service(provisioner, transport, bindings, sessions, executions, "broker")) {
            RuntimeSessionRecord session = service.acquire("harness", "cached", "bootstrap").toCompletableFuture().join();
            var releasing = service.release("harness", "cached").toCompletableFuture();
            RuntimeBindingRecord claimed = bindings.claimOperation(session.getBindingId(), "recovery", Duration.ofMinutes(1));
            bindings.compareAndSet(claimed, claimed.withRecoveryEvidence(
                    RuntimeRecoveryContract.evidence(claimed, RuntimeRecoveryEvidence.Fact.JOURNAL_LOST), null, Instant.now()));
            transport.releaseResult.complete(true);
            assertEquals("runtime_reconciliation_required", brokerFailure(assertThrows(Exception.class,
                    releasing::join)).getCode());
            assertEquals(RuntimeSessionRecord.State.RELEASING, sessions.findById(SCOPE, "cached").getState());
        }
    }

    // 【補足】以下はテスト共通のヘルパー。service() は既定の期限（操作 1 秒・リース 1 秒）で Broker を組み立てる。
    private static RuntimeBrokerService service(
            RuntimeProvisioner provisioner, RuntimeTransport transport,
            RuntimeBindingRepository bindings,
            RuntimeSessionRepository sessions,
            ToolExecutionRepository executions, String owner) {
        return new RuntimeBrokerService(
                ignored -> CompletableFuture.completedFuture(SCOPE),
                provisioner, transport, bindings, sessions, executions,
                owner, Duration.ofSeconds(1), Duration.ofSeconds(1));
    }

    private static RuntimeProvisionRequest request(
            RuntimeProvisioner provisioner) {
        return new RuntimeProvisionRequest(SCOPE, null, provisioner.kind());
    }

    private static void await(CheckedCondition condition, Duration timeout)
            throws Exception {
        long deadline = System.nanoTime() + timeout.toNanos();
        while (System.nanoTime() < deadline) {
            if (condition.evaluate()) {
                return;
            }
            Thread.sleep(10);
        }
        assertTrue(condition.evaluate(), "condition did not become true");
    }

    // 【補足】CompletableFuture の ExecutionException/CompletionException などの包み（cause チェーン）を
    // たどり、中にある RuntimeBrokerException を取り出す。エラーコードを検証するために使う。
    private static RuntimeBrokerException brokerFailure(Throwable failure) {
        Throwable current = failure;
        while (current.getCause() != null
                && !(current instanceof RuntimeBrokerException)) {
            current = current.getCause();
        }
        return (RuntimeBrokerException) current;
    }

    @FunctionalInterface
    private interface CheckedCondition {
        boolean evaluate() throws Exception;
    }

    // 【補足】kind と旧方式 provision 以外を実装しないプロビジョナー。ensureResource/reconcile が
    // インターフェースの既定実装（default メソッド）のときに、Broker が安全側に倒れるかを試すために使う。
    private static final class DefaultsOnlyProvisioner
            implements RuntimeProvisioner {
        @Override
        public String kind() {
            return "test-scheduler";
        }

        @Override
        public CompletionStage<RuntimeLease> provision(
                RuntimeProvisionRequest request) {
            throw new UnsupportedOperationException(
                    "durable provisioning is not used by this test");
        }
    }

    // 【補足】attest を実装しない（既定実装のままの）トランスポート。acquire 以外は呼ばれない前提。
    private static final class BareTransport implements RuntimeTransport {
        @Override
        public CompletionStage<Void> acquire(RuntimeLease lease,
                RuntimeSession session) {
            return CompletableFuture.completedFuture(null);
        }

        @Override
        public CompletionStage<Object> control(RuntimeLease lease,
                RuntimeSession session, Map<String, Object> operation) {
            throw new UnsupportedOperationException("unused");
        }

        @Override
        public CompletionStage<Map<String, Object>> execute(
                RuntimeLease lease, RuntimeSession session,
                Map<String, Object> reference) {
            throw new UnsupportedOperationException("unused");
        }

        @Override
        public CompletionStage<Map<String, Object>> cancel(
                RuntimeLease lease, RuntimeSession session,
                Map<String, Object> reference) {
            throw new UnsupportedOperationException("unused");
        }

        @Override
        public CompletionStage<Boolean> release(RuntimeLease lease,
                RuntimeSession session) {
            throw new UnsupportedOperationException("unused");
        }
    }

    // 【補足】countActiveByBinding の初回呼び出しだけをラッチで最大 5 秒止められる Session リポジトリのラッパー。
    // 他のメソッドはそのまま委譲する。【推測】競合状態の再現用に用意された補助クラス。
    private static final class GatedSessionRepository
            implements RuntimeSessionRepository {
        @Override
        public RuntimeSessionRecord findHistorical(String tenant, String harness, String runtime) {
            return delegate.findHistorical(tenant, harness, runtime);
        }

        @Override
        public java.util.List<RuntimeSessionRecord> findByBinding(String id, long generation, String after, int limit) {
            return delegate.findByBinding(id, generation, after, limit);
        }

        private final RuntimeSessionRepository delegate;
        private final CountDownLatch gate;
        private final AtomicInteger counts = new AtomicInteger();

        GatedSessionRepository(RuntimeSessionRepository delegate,
                CountDownLatch gate) {
            this.delegate = delegate;
            this.gate = gate;
        }

        @Override
        public RuntimeSessionRecord findOrCreate(
                RuntimeSessionRecord candidate) {
            return delegate.findOrCreate(candidate);
        }

        @Override
        public RuntimeSessionRecord findById(RuntimeScope scope,
                String runtimeSessionId) {
            return delegate.findById(scope, runtimeSessionId);
        }

        @Override
        public RuntimeSessionRecord compareAndSet(
                RuntimeSessionRecord expected,
                RuntimeSessionRecord replacement) {
            return delegate.compareAndSet(expected, replacement);
        }

        @Override
        public long countActiveByBinding(String bindingId,
                long runtimeGeneration) {
            if (counts.incrementAndGet() == 1) {
                try {
                    gate.await(5, TimeUnit.SECONDS);
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                    throw new IllegalStateException(interrupted);
                }
            }
            return delegate.countActiveByBinding(bindingId,
                    runtimeGeneration);
        }
    }

    // 【補足】claimOperation の初回だけ一時的な DB 障害の例外を投げ、2 回目以降は正常に委譲するリポジトリ。
    private static final class ClaimFailureRepository
            extends DelegatingBindingRepository {
        private final AtomicBoolean fail = new AtomicBoolean(true);

        ClaimFailureRepository(RuntimeBindingRepository delegate) {
            super(delegate);
        }

        @Override
        public RuntimeBindingRecord claimOperation(String bindingId,
                String owner, Duration leaseDuration) {
            if (fail.compareAndSet(true, false)) {
                throw new IllegalStateException("transient database failure");
            }
            return delegate.claimOperation(bindingId, owner, leaseDuration);
        }
    }

    // 【補足】テストから振る舞いを細かく切り替えられる永続方式のプロビジョナー。
    //   - フィールド（outcome, *Failure, *Gate, observed*, notFoundOnce, stopProved など）で
    //     reconcile/ensureResource/provision の結果を差し替える。
    //   - *Gate（CompletableFuture）は「テスト側が complete するまで結果を返さない」ための仕掛け。
    //   - ensures/reconciliations/releaseCalls などのカウンターで、Broker が何回呼んだかを検証する。
    private static final class DurableProvisioner
            implements RuntimeProvisioner {
        private final AtomicInteger ensures = new AtomicInteger();
        private final AtomicInteger reconciliations = new AtomicInteger();
        private final AtomicInteger releaseCalls = new AtomicInteger();
        private RuntimeObservation.Outcome outcome =
                RuntimeObservation.Outcome.READY;
        private RuntimeResourceHandle conflictHandle = HANDLE;
        private RuntimeException ensureFailure;
        private RuntimeException provisionFailure;
        private RuntimeException reconcileFailure;
        private CompletableFuture<RuntimeResourceHandle> ensureGate;
        private CompletableFuture<RuntimeObservation> reconcileGate;
        private RuntimeResourceHandle lastKnownHandle;
        private RuntimeResourceHandle lastReconcileHandle;
        private RuntimeLease lastReconcileLease;
        private RuntimeResourceHandle observedHandle;
        private String observedRuntimeId;
        private String observedLeaseId;
        private Long observedEpoch;
        private RuntimeLease provisionedLease;
        private RuntimeLease releasedLease;
        private boolean notFoundOnce;
        private boolean stopProved;
        private int startingBeforeNotFound;
        private long reconcileDelayMillis;
        private boolean usable = true;

        @Override
        public boolean isUsable(RuntimeLease lease) {
            return usable;
        }

        private RuntimeRecoveryEvidence proof(RuntimeProvisionSeed seed, RuntimeResourceHandle handle,
                RuntimeRecoveryEvidence.Fact fact) {
            return new RuntimeRecoveryEvidence(java.util.UUID.randomUUID().toString(), fact,
                    "test-supervisor", Instant.now(), "test-host/domain", seed.getProvisionRequestId(),
                    seed.getProvisionalRuntimeId(), seed.getGatewayIncarnation(), seed.getLeaseId(),
                    seed.getEpoch(), handle);
        }

        @Override
        public CompletionStage<RuntimeLease> provision(
                RuntimeProvisionRequest request) {
            throw new AssertionError("legacy provision must not be used");
        }

        @Override
        public String kind() {
            return "test-scheduler";
        }

        @Override
        public CompletionStage<RuntimeResourceHandle> ensureResource(
                RuntimeProvisionRequest request, RuntimeProvisionSeed seed,
                RuntimeResourceHandle knownHandle) {
            ensures.incrementAndGet();
            lastKnownHandle = knownHandle;
            if (ensureFailure != null) {
                return CompletableFuture.failedFuture(ensureFailure);
            }
            if (ensureGate != null) {
                return ensureGate;
            }
            return CompletableFuture.completedFuture(HANDLE);
        }

        @Override
        public CompletionStage<RuntimeLease> provision(
                RuntimeProvisionRequest request, RuntimeProvisionSeed seed) {
            if (provisionFailure != null) {
                RuntimeException failure = provisionFailure;
                provisionFailure = null;
                return CompletableFuture.failedFuture(failure);
            }
            provisionedLease = new RuntimeLease(seed.getProvisionalRuntimeId(),
                    URI.create("http://127.0.0.1:4190"), seed.getToken(),
                    seed.getLeaseId(), seed.getEpoch());
            return CompletableFuture.completedFuture(provisionedLease);
        }

        @Override
        public CompletionStage<Void> release(RuntimeProvisionRequest request,
                RuntimeLease lease) {
            releaseCalls.incrementAndGet();
            releasedLease = lease;
            return CompletableFuture.completedFuture(null);
        }

        // 【補足】判定の優先順位: STARTING を返す残り回数 → 失敗 → ゲート → 一度だけの NOT_FOUND
        // （stopProved なら消失・停止の証拠付き）→ 遅延付き UNKNOWN → outcome に応じた観測結果。
        @Override
        public CompletionStage<RuntimeObservation> reconcile(
                RuntimeProvisionRequest request, RuntimeProvisionSeed seed,
                RuntimeResourceHandle handle, RuntimeLease lastLease) {
            reconciliations.incrementAndGet();
            lastReconcileHandle = handle;
            lastReconcileLease = lastLease;
            if (startingBeforeNotFound > 0) {
                startingBeforeNotFound--;
                return CompletableFuture.completedFuture(
                        RuntimeObservation.starting(HANDLE));
            }
            if (reconcileFailure != null) {
                return CompletableFuture.failedFuture(reconcileFailure);
            }
            if (reconcileGate != null) {
                return reconcileGate;
            }
            if (notFoundOnce) {
                notFoundOnce = false;
                if (stopProved) {
                    return CompletableFuture.completedFuture(RuntimeObservation.notFound(
                            proof(seed, handle, RuntimeRecoveryEvidence.Fact.JOURNAL_LOST),
                            proof(seed, handle, RuntimeRecoveryEvidence.Fact.WRITERS_STOPPED)));
                }
                return CompletableFuture.completedFuture(RuntimeObservation.notFound());
            }
            if (reconcileDelayMillis > 0) {
                return CompletableFuture.supplyAsync(
                        () -> RuntimeObservation.unknown(HANDLE),
                        CompletableFuture.delayedExecutor(
                                reconcileDelayMillis, TimeUnit.MILLISECONDS));
            }
            if (outcome == RuntimeObservation.Outcome.READY) {
                return CompletableFuture.completedFuture(
                        RuntimeObservation.ready(
                                observedHandle == null ? HANDLE
                                        : observedHandle,
                                URI.create("http://127.0.0.1:4190"),
                                observedRuntimeId == null
                                        ? seed.getProvisionalRuntimeId()
                                        : observedRuntimeId,
                                observedLeaseId == null ? seed.getLeaseId()
                                        : observedLeaseId,
                                observedEpoch == null ? seed.getEpoch()
                                        : observedEpoch));
            }
            if (outcome == RuntimeObservation.Outcome.STARTING) {
                return CompletableFuture.completedFuture(
                        RuntimeObservation.starting(HANDLE));
            }
            if (outcome == RuntimeObservation.Outcome.UNKNOWN) {
                return CompletableFuture.completedFuture(
                        RuntimeObservation.unknown(HANDLE));
            }
            if (outcome == RuntimeObservation.Outcome.CONFLICT) {
                return CompletableFuture.completedFuture(
                        RuntimeObservation.conflict(conflictHandle));
            }
            throw new AssertionError("unsupported test outcome");
        }
    }

    /**
     * A binding repository double that watches background renewal ticks and
     * can hold the reconcile loop's loss-evidence write until one lands.
     *
     * バックグラウンドの定期更新を観測するバインディングリポジトリのテストダブル。定期更新が入るまで
     * 照合ループの消失証拠の書き込みを待機させられる。
     */
    private static final class ReclaimWatchRepository
            extends DelegatingBindingRepository {
        final AtomicInteger ticks = new AtomicInteger();
        final AtomicBoolean holdEvidenceCas = new AtomicBoolean();
        volatile RuntimeBindingRecord staleRead;
        volatile long holdResourceHandleCasMillis;
        /** Real-time sleep injected once into each LOST-handoff step. （LOST の引き継ぎの各段階に一度ずつ入れる、実時間での待機。） */
        volatile long handoffSleepMillis;
        final AtomicBoolean casSlept = new AtomicBoolean();
        final AtomicBoolean claimSlept = new AtomicBoolean();
        final AtomicBoolean recoverSlept = new AtomicBoolean();
        /** Hold the attestation CAS until a renewal tick lands in its window. （更新されるタイミングまで実体検証の CAS を待機させる。） */
        volatile boolean tickInAdoptWindow;
        final AtomicBoolean adoptTickFired = new AtomicBoolean();

        private void handoffSleep(AtomicBoolean once) {
            if (handoffSleepMillis > 0 && once.compareAndSet(false, true)) {
                try {
                    Thread.sleep(handoffSleepMillis);
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                }
            }
        }

        @Override
        public RuntimeBindingRecord claimOperation(String bindingId,
                String owner, Duration leaseDuration) {
            handoffSleep(claimSlept);
            return delegate.claimOperation(bindingId, owner, leaseDuration);
        }

        @Override
        public RuntimeBindingRecord recoverLost(
                RuntimeSessionRepository sessions,
                ToolExecutionRepository executions,
                RuntimeBindingRecord expected) {
            handoffSleep(recoverSlept);
            return delegate.recoverLost(sessions, executions, expected);
        }

        ReclaimWatchRepository(RuntimeBindingRepository delegate) {
            super(delegate);
        }

        @Override
        public RuntimeBindingRecord findById(String bindingId) {
            RuntimeBindingRecord stale = staleRead;
            if (stale != null && stale.getBindingId().equals(bindingId)) {
                staleRead = null;
                return stale;
            }
            return delegate.findById(bindingId);
        }

        @Override
        public RuntimeBindingRecord compareAndSet(
                RuntimeBindingRecord expected,
                RuntimeBindingRecord replacement) {
            if (tickInAdoptWindow
                    && replacement.getAttestationGeneration()
                            > expected.getAttestationGeneration()
                    && adoptTickFired.compareAndSet(false, true)) {
                // A slow attestation CAS: give a live background renewal
                // one tick to land between findById and this write; a
                // stopped renewal never arrives (bounded wait, 3s lease).
                // 遅い実体検証の CAS。findById とこの書き込みの間に、動作中のバックグラウンド更新に 1
                // 周期の猶予を与える。更新を停止していれば届かない（待機には上限があり、リースは 3 秒）。
                int baseline = ticks.get();
                long deadline = System.nanoTime()
                        + Duration.ofMillis(1500).toNanos();
                try {
                    while (ticks.get() == baseline
                            && System.nanoTime() < deadline) {
                        Thread.sleep(10);
                    }
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                }
            }
            if (expected.getLossEvidence() == null
                    && replacement.getLossEvidence() != null) {
                handoffSleep(casSlept);
            }
            if (holdResourceHandleCasMillis > 0
                    && expected.getResourceHandle() == null
                    && replacement.getResourceHandle() != null) {
                // persistResourceHandle runs this write on the renewal
                // monitor; holding it queues a dispatched tick behind the
                // monitor, and failing it makes persistResourceHandle call
                // close() reentrantly — the only deterministic staging of
                // the stopped flag's window.
                // persistResourceHandle はこの書き込みを更新用モニターの上で実行する。ここで書き込みを止めると、
                // 発行済みの tick がモニターの後ろに並ぶ。さらに書き込みを失敗させると persistResourceHandle が
                // close() を再入的に呼ぶ。停止フラグが効く時間帯を決定的に再現できる方法はこれしかない。
                long millis = holdResourceHandleCasMillis;
                holdResourceHandleCasMillis = 0;
                try {
                    Thread.sleep(millis);
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                }
                return null;
            }
            if (holdEvidenceCas.get() && expected.getLossEvidence() == null
                    && replacement.getLossEvidence() != null) {
                // Give a live background renewal one tick to land in the
                // renewal window; a stopped one never arrives. Only ticks
                // newer than the hold count — a tick that fired while the
                // reconcile was still gated must not pre-satisfy the wait.
                // 動作中のバックグラウンド更新に、対象期間内で 1 回進む機会を与える。停止済みの更新は届か
                // ない。待機開始後の更新だけを数える。照合がまだゲートで待機中に起きた更新で条件がすでに満た
                // されたことにしてはならない。
                int baseline = ticks.get();
                long deadline = System.nanoTime()
                        + Duration.ofMillis(1500).toNanos();
                try {
                    while (ticks.get() == baseline
                            && System.nanoTime() < deadline) {
                        Thread.sleep(10);
                    }
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                }
            }
            return delegate.compareAndSet(expected, replacement);
        }

        // 【補足】バックグラウンドの更新スレッドから呼ばれた renewOperation だけを tick として数える。
        @Override
        public RuntimeBindingRecord renewOperation(String bindingId,
                String owner, long operationGeneration,
                Duration leaseDuration) {
            if (Thread.currentThread().getName()
                    .equals("qwen-runtime-broker-lease-renewal")) {
                ticks.incrementAndGet();
            }
            return delegate.renewOperation(bindingId, owner,
                    operationGeneration, leaseDuration);
        }
    }

    // 【補足】テスト用トランスポート。attestation の結果をゲートで遅らせたり、attested* フィールドで
    // 識別情報の一部だけを食い違わせたり、失敗させたりできる。呼び出し回数もカウントする。
    private static final class TestTransport implements RuntimeTransport {
        private final CompletableFuture<Void> attestationGate;
        private final RuntimeException attestationFailure;
        private volatile boolean mismatch;
        private String attestedIncarnation;
        private String attestedLeaseId;
        private Long attestedEpoch;
        private RuntimeScope attestedScope;
        private String attestedProvisionRequestId;
        private final AtomicInteger attestations = new AtomicInteger();
        private final AtomicInteger acquisitions = new AtomicInteger();
        private final AtomicInteger releases = new AtomicInteger();
        private final AtomicInteger cancels = new AtomicInteger();
        private CompletableFuture<Boolean> releaseResult = CompletableFuture.completedFuture(true);
        private Map<String, Object> cancelAnswer = Map.of();

        TestTransport() {
            this(CompletableFuture.completedFuture(null), false, null);
        }

        TestTransport(CompletableFuture<Void> attestationGate,
                boolean mismatch) {
            this(attestationGate, mismatch, null);
        }

        TestTransport(RuntimeException attestationFailure) {
            this(CompletableFuture.completedFuture(null), false,
                    attestationFailure);
        }

        private TestTransport(CompletableFuture<Void> attestationGate,
                boolean mismatch, RuntimeException attestationFailure) {
            this.attestationGate = attestationGate;
            this.mismatch = mismatch;
            this.attestationFailure = attestationFailure;
        }

        @Override
        public CompletionStage<RuntimeAttestation> attest(
                RuntimeLease lease, RuntimeProvisionRequest request,
                RuntimeProvisionSeed seed) {
            attestations.incrementAndGet();
            if (attestationFailure != null) {
                return CompletableFuture.failedFuture(attestationFailure);
            }
            return attestationGate.thenApply(ignored ->
                    new RuntimeAttestation(
                            mismatch ? "wrong-runtime"
                                    : lease.getRuntimeInstanceId(),
                            attestedIncarnation == null
                                    ? seed.getGatewayIncarnation()
                                    : attestedIncarnation,
                            attestedLeaseId == null ? lease.getLeaseId()
                                    : attestedLeaseId,
                            attestedEpoch == null ? lease.getEpoch()
                                    : attestedEpoch,
                            attestedScope == null ? request.getScope()
                                    : attestedScope,
                            attestedProvisionRequestId == null
                                    ? seed.getProvisionRequestId()
                                    : attestedProvisionRequestId));
        }

        @Override
        public CompletionStage<Void> acquire(RuntimeLease lease,
                RuntimeSession session) {
            acquisitions.incrementAndGet();
            return CompletableFuture.completedFuture(null);
        }

        @Override
        public CompletionStage<Object> control(RuntimeLease lease,
                RuntimeSession session, Map<String, Object> operation) {
            return CompletableFuture.completedFuture(operation);
        }

        @Override
        public CompletionStage<Map<String, Object>> execute(
                RuntimeLease lease, RuntimeSession session,
                Map<String, Object> reference) {
            return CompletableFuture.completedFuture(Map.of());
        }

        @Override
        public CompletionStage<Map<String, Object>> cancel(
                RuntimeLease lease, RuntimeSession session,
                Map<String, Object> reference) {
            cancels.incrementAndGet();
            return CompletableFuture.completedFuture(cancelAnswer);
        }

        @Override
        public CompletionStage<Boolean> release(RuntimeLease lease,
                RuntimeSession session) {
            releases.incrementAndGet();
            return releaseResult;
        }
    }

    /** Fresh UUID-named H2 database per fixture, mirroring the JDBC contract.
     * JDBC の契約を再現するため、フィクスチャごとに新しい UUID 名の H2 データベースを使う。
     */
    private static final class Fixture {
        final JdbcDataSource source;
        final JdbcRuntimeBindingRepository bindings;
        final JdbcRuntimeSessionRepository sessions;
        final JdbcToolExecutionRepository executions;

        Fixture() {
            this(null);
        }

        Fixture(Supplier<String> bindingIds) {
            source = new JdbcDataSource();
            source.setURL("jdbc:h2:mem:durable-recovery-" + UUID.randomUUID()
                    + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
            ManagedSchema.initialize(source);
            AesGcmSecretProtector protector =
                    new AesGcmSecretProtector("test", new byte[32]);
            bindings = bindingIds == null
                    ? new JdbcRuntimeBindingRepository(source, protector)
                    : new JdbcRuntimeBindingRepository(source, protector,
                            bindingIds);
            sessions = new JdbcRuntimeSessionRepository(source);
            executions = new JdbcToolExecutionRepository(source);
        }
    }

    /**
     * One-shot expiry of a binding's operation claim, the JDBC analogue of
     * advancing a mutable clock past the lease end. The repository reads the
     * database clock, so the deadline column is moved into the past instead.
     *
     * バインディングの操作権を 1 回だけ失効させる。変更可能な時計をリース期限より先に進めることに
     * 相当する JDBC 版の処理。リポジトリはデータベースの時計を読むので、ここでは期限列を過去の時刻に
     * 変更する。
     */
    private static void expireOperationLease(DataSource source,
            String bindingId) throws Exception {
        try (Connection connection = source.getConnection();
                PreparedStatement statement = connection.prepareStatement(
                        "UPDATE ma_runtime_binding SET operation_lease_until = ?"
                                + " WHERE binding_id = ?")) {
            statement.setLong(1,
                    Instant.parse("2000-01-01T00:00:00Z").toEpochMilli());
            statement.setString(2, bindingId);
            assertEquals(1, statement.executeUpdate());
        }
    }
}
