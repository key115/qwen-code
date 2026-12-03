package com.alibaba.qwen.code.runtimebroker;

import com.alibaba.qwen.code.runtimebroker.adapter.HttpRuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.protocol.ManagedContextProtocol;
import com.alibaba.qwen.code.runtimebroker.protocol.ManagedContextProtocolTest;
import com.alibaba.qwen.code.runtimebroker.provisioning.local.LocalProcessRuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.security.SecretProtector;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerService;
import com.sun.net.httpserver.HttpServer;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;

import javax.sql.DataSource;

import java.net.InetSocketAddress;
import java.net.URI;
import java.nio.file.Path;
import java.sql.Connection;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

// 【補足】このファイルの役割: managed-context（新しい起動プロトコル）のランタイム起動が失敗・タイムアウトしたときに、
// バインディングを RECOVERY_BLOCKED（自動復旧停止＝人手の確認が必要）にする仕組みを検証する単体テスト。
// 背景: リソースハンドル（外部リソース作成済みの印）を保存した後に起動が「失敗したか成功したか分からない」状態になると、
// 実はワーカーが動いていて作業領域に書き込んでいるかもしれない。そこで再起動を自動で試みず、ブロックして止める。
// 主な論点:
//   - 期限（deadline: 起動タイムアウト 1.5 秒）処理と、起動失敗ハンドラーのどちらが先に応答するかの競合（race）
//   - ブロックの DB 書き込み自体が失敗した場合でも、応答を返し、例外情報を suppressed（抑制例外）として添付する
//   - Broker の再起動（リポジトリを作り直し）後もブロックが維持され、二度と起動（launch）しない
//   - 従来（legacy）の起動方式ではブロックせずタイムアウト応答のまま、という互換性
// テストの多くは JDK 動的プロキシでリポジトリを包み、「RECOVERY_BLOCKED への書き込み」だけを狙って失敗/遅延させる。
// FailingProvisioner（末尾）は起動を失敗させる、または pending を完了させるまで返さない（hang）スタブ。
class ManagedContextRecoveryTest {
    private static final RuntimeProvisionRequest REQUEST = ManagedContextProtocolTest.request();
    private static final RuntimeResourceHandle HANDLE = new RuntimeResourceHandle(
            "local-process", 1, Map.of("provider", "local-process"));
    private static final SecretProtector PROTECTOR = new AesGcmSecretProtector(
            "test-key", new byte[32]);

    // 【補足】起動がハングして期限切れになり、期限処理がブロックを書こうとしたら DB 書き込みが一時的に失敗するケース。
    // それでも warm は provision_timeout で応答し、書き込み失敗は suppressed として添付される。
    // 2 回目以降のブロック書き込みは成功し、操作所有者は解放され、以後の warm はブロック応答になる。起動は 1 回だけ。
    @Test
    void deadlineStillCompletesWhenPersistingTheBlockFails() throws Exception {
        DataSource source = database();
        ManagedSchema.initialize(source);
        JdbcRuntimeBindingRepository delegate = repository(source);
        AtomicInteger blockWrites = new AtomicInteger();
        RuntimeBindingRepository bindings = (RuntimeBindingRepository) java.lang.reflect.Proxy
                .newProxyInstance(getClass().getClassLoader(),
                        new Class<?>[] {RuntimeBindingRepository.class}, (proxy, method, args) -> {
                            if ("compareAndSet".equals(method.getName())
                                    && ((RuntimeBindingRecord) args[1]).getState()
                                            == RuntimeBindingRecord.State.RECOVERY_BLOCKED
                                    && blockWrites.getAndIncrement() == 0) {
                                throw new IllegalStateException("transient database failure");
                            }
                            try {
                                return method.invoke(delegate, args);
                            } catch (java.lang.reflect.InvocationTargetException failure) {
                                throw failure.getCause();
                            }
                        });
        FailingProvisioner provisioner = new FailingProvisioner(true);
        try (RuntimeBrokerService service = service(source, bindings, provisioner)) {
            ExecutionException error = assertThrows(ExecutionException.class,
                    () -> service.warm("harness").toCompletableFuture().get(8, TimeUnit.SECONDS));
            RuntimeBrokerException timeout = (RuntimeBrokerException) error.getCause();
            assertEquals("runtime_broker_provision_timeout", timeout.getCode());
            // The failed block write rides on the answer.
            // ブロックを書き込めなかった失敗は、応答とともに伝わる。
            assertEquals(List.of("transient database failure"), messages(timeout.getSuppressed()));
            assertEquals(1, blockWrites.get());
            org.junit.jupiter.api.Assertions.assertNull(delegate.findActive(REQUEST).getOperationOwner());
            assertBlocked(service);
            assertEquals(1, provisioner.launches.get());
        }
    }

    // 【補足】起動が失敗した後、同じ Broker で何度 warm してもブロック応答で、Broker を作り直しても同様。
    // DB 上のバインディングは RECOVERY_BLOCKED・世代 1・元の要求・ハンドルありのまま。起動は合計 1 回だけ。
    @Test
    void failedLaunchRemainsBlockedAcrossWarmAndDatabaseReconstruction() throws Exception {
        DataSource source = database();
        ManagedSchema.initialize(source);
        FailingProvisioner provisioner = new FailingProvisioner(false);
        JdbcRuntimeBindingRepository first = repository(source);
        try (RuntimeBrokerService service = service(source, first, provisioner)) {
            assertThrows(ExecutionException.class,
                    () -> service.warm("harness").toCompletableFuture().get(8, TimeUnit.SECONDS));
            for (int index = 0; index < 3; index++) {
                assertBlocked(service);
            }
        }
        JdbcRuntimeBindingRepository restored = repository(source);
        try (RuntimeBrokerService service = service(source, restored, provisioner)) {
            assertBlocked(service);
        }
        assertEquals(1, provisioner.launches.get());
        RuntimeBindingRecord blocked = restored.findActive(REQUEST);
        assertEquals(RuntimeBindingRecord.State.RECOVERY_BLOCKED, blocked.getState());
        assertEquals(1, blocked.getGeneration());
        assertEquals(REQUEST, blocked.getRequest());
        assertNotNull(blocked.getResourceHandle());
    }

    // 【補足】ブロック済みバインディングが、他の要求（別の分離キー harness-N）の新規作成をどこまで妨げるかを確認する。
    //   1. 起動前（受付前・リースなし）にブロックされたバインディングは、同じ要求なら同じものが返り、別要求（second）は新規作成できる
    //   2. 一度 READY（リースあり）になってからブロックされたものがあると、さらに別の要求（third）は
    //      runtime_placement_recovery_required で拒否される（実際に動いた可能性のあるランタイムがあるため）
    //   3. その後リースを null にしても（fourth）拒否は続く
    //   4. 未知のプロビジョナー種別（custom）のブロックも、安全側に倒して拒否する
    @Test
    void unadmittedManagedStartupDoesNotBlockAnotherWorkspaceSession() {
        RuntimeScope base = REQUEST.getScope();
        RuntimeScope scope = new RuntimeScope(base.getTenantId(), base.getWorkspaceId(),
                base.getWorkspaceGeneration(), base.getCanonicalCwd(),
                base.getCapabilityDigest(), "session");
        RuntimeProvisionRequest first = new RuntimeProvisionRequest(scope, "harness-1",
                "local-process", REQUEST.getStorageId());
        RuntimeProvisionRequest second = new RuntimeProvisionRequest(scope, "harness-2",
                "local-process", REQUEST.getStorageId());
        RuntimeProvisionRequest third = new RuntimeProvisionRequest(scope, "harness-3",
                "local-process", REQUEST.getStorageId());
        RuntimeProvisionRequest fourth = new RuntimeProvisionRequest(scope, "harness-4",
                "local-process", REQUEST.getStorageId());
        RuntimeScope customScope = new RuntimeScope("tenant-b", base.getWorkspaceId(),
                base.getWorkspaceGeneration(), base.getCanonicalCwd(),
                base.getCapabilityDigest(), "session");
        RuntimeProvisionRequest customFirst = new RuntimeProvisionRequest(customScope,
                "harness-1", "custom", REQUEST.getStorageId());
        RuntimeProvisionRequest customSecond = new RuntimeProvisionRequest(customScope,
                "harness-2", "custom", REQUEST.getStorageId());
        DataSource source = database();
        ManagedSchema.initialize(source);
        for (RuntimeBindingRepository bindings : List.of(repository(source))) {
            RuntimeBindingRecord initial = bindings.findOrCreate(first);
            RuntimeBindingRecord claimed = bindings.claimOperation(initial.getBindingId(),
                    "owner", Duration.ofMinutes(1));
            RuntimeBindingRecord handle = bindings.compareAndSet(claimed,
                    claimed.withResourceHandle(HANDLE, Instant.now()));
            RuntimeBindingRecord blocked = bindings.compareAndSet(handle,
                    handle.withState(RuntimeBindingRecord.State.RECOVERY_BLOCKED,
                            null, Instant.now()));

            assertEquals(blocked.getBindingId(), bindings.findOrCreate(first).getBindingId());
            RuntimeBindingRecord next = bindings.findOrCreate(second);
            assertNotEquals(blocked.getBindingId(), next.getBindingId());

            RuntimeBindingRecord nextClaim = bindings.claimOperation(next.getBindingId(),
                    "owner", Duration.ofMinutes(1));
            RuntimeProvisionSeed seed = nextClaim.getProvisionSeed();
            RuntimeLease lease = new RuntimeLease(seed.getProvisionalRuntimeId(),
                    URI.create("http://127.0.0.1:12345"), seed.getToken(), // 【補足】テスト用のローカルアドレス
                    seed.getLeaseId(), seed.getEpoch());
            RuntimeBindingRecord ready = bindings.compareAndSet(nextClaim,
                    nextClaim.withAttestation(lease, HANDLE, Instant.now(), Instant.now()));
            RuntimeBindingRecord blockedReady = bindings.compareAndSet(ready, ready.withState(
                    RuntimeBindingRecord.State.RECOVERY_BLOCKED, lease, Instant.now()));
            RuntimeBrokerException refusal = assertThrows(RuntimeBrokerException.class,
                    () -> bindings.findOrCreate(third));
            assertEquals("runtime_placement_recovery_required", refusal.getCode());
            bindings.compareAndSet(blockedReady, blockedReady.withState(
                    RuntimeBindingRecord.State.RECOVERY_BLOCKED, null, Instant.now()));
            RuntimeBrokerException missingLease = assertThrows(RuntimeBrokerException.class,
                    () -> bindings.findOrCreate(fourth));
            assertEquals("runtime_placement_recovery_required", missingLease.getCode());

            RuntimeBindingRecord custom = bindings.findOrCreate(customFirst);
            RuntimeBindingRecord customClaim = bindings.claimOperation(custom.getBindingId(),
                    "owner", Duration.ofMinutes(1));
            bindings.compareAndSet(customClaim, customClaim.withState(
                    RuntimeBindingRecord.State.RECOVERY_BLOCKED, null, Instant.now()));
            RuntimeBrokerException unknownProvisioner = assertThrows(RuntimeBrokerException.class,
                    () -> bindings.findOrCreate(customSecond));
            assertEquals("runtime_placement_recovery_required", unknownProvisioner.getCode());
        }
    }

    // 【補足】従来方式（ストレージ ID なし）の要求でも、上と同様の判定になることを確認する（ワークスペース単位）。
    @Test
    void unadmittedLegacyStartupDoesNotBlockAnotherWorkspace() {
        RuntimeScope base = REQUEST.getScope();
        RuntimeScope firstScope = new RuntimeScope(base.getTenantId(),
                "legacy-workspace-a", base.getWorkspaceGeneration(),
                base.getCanonicalCwd(), base.getCapabilityDigest(), "session");
        RuntimeScope secondScope = new RuntimeScope(base.getTenantId(),
                "legacy-workspace-b", base.getWorkspaceGeneration(),
                base.getCanonicalCwd(), base.getCapabilityDigest(), "session");
        RuntimeProvisionRequest first = new RuntimeProvisionRequest(firstScope,
                "legacy-harness-a", "local-process");
        RuntimeProvisionRequest second = new RuntimeProvisionRequest(secondScope,
                "legacy-harness-b", "local-process");
        RuntimeScope thirdScope = new RuntimeScope(base.getTenantId(),
                "legacy-workspace-c", base.getWorkspaceGeneration(),
                base.getCanonicalCwd(), base.getCapabilityDigest(), "session");
        RuntimeProvisionRequest third = new RuntimeProvisionRequest(thirdScope,
                "legacy-harness-c", "local-process");
        DataSource source = database();
        ManagedSchema.initialize(source);
        for (RuntimeBindingRepository bindings : List.of(repository(source))) {
            RuntimeBindingRecord initial = bindings.findOrCreate(first);
            RuntimeBindingRecord claimed = bindings.claimOperation(
                    initial.getBindingId(), "owner", Duration.ofMinutes(1));
            RuntimeBindingRecord handle = bindings.compareAndSet(claimed,
                    claimed.withResourceHandle(HANDLE, Instant.now()));
            RuntimeBindingRecord blocked = bindings.compareAndSet(handle,
                    handle.withState(RuntimeBindingRecord.State.RECOVERY_BLOCKED,
                            null, Instant.now()));

            assertEquals(blocked.getBindingId(),
                    bindings.findOrCreate(first).getBindingId());
            RuntimeBindingRecord next = bindings.findOrCreate(second);
            assertNotEquals(blocked.getBindingId(), next.getBindingId());

            RuntimeBindingRecord nextClaim = bindings.claimOperation(
                    next.getBindingId(), "owner", Duration.ofMinutes(1));
            RuntimeProvisionSeed seed = nextClaim.getProvisionSeed();
            RuntimeLease lease = new RuntimeLease(seed.getProvisionalRuntimeId(),
                    URI.create("http://127.0.0.1:12345"), seed.getToken(), // 【補足】テスト用のローカルアドレス
                    seed.getLeaseId(), seed.getEpoch());
            RuntimeBindingRecord ready = bindings.compareAndSet(nextClaim,
                    nextClaim.withAttestation(lease, HANDLE, Instant.now(),
                            Instant.now()));
            bindings.compareAndSet(ready, ready.withState(
                    RuntimeBindingRecord.State.RECOVERY_BLOCKED, null,
                    Instant.now()));
            RuntimeBrokerException refusal = assertThrows(
                    RuntimeBrokerException.class,
                    () -> bindings.findOrCreate(third));
            assertEquals("runtime_placement_recovery_required",
                    refusal.getCode());
        }
    }

    // 【補足】起動（spawn）前にハンドル（＝起動に着手した印）だけが保存され、Broker が落ちて再起動したケース。
    // 再起動後の最初の warm から即ブロック応答になり、プロビジョナーの起動は一度も呼ばれない。
    @Test
    void persistedMarkerBeforeSpawnBlocksTheFirstCallAfterRestart() throws Exception {
        DataSource source = database();
        ManagedSchema.initialize(source);
        JdbcRuntimeBindingRepository first = repository(source);
        RuntimeBindingRecord initial = first.findOrCreate(REQUEST);
        RuntimeBindingRecord saved = first.claimOperation(initial.getBindingId(), "setup", Duration.ofMinutes(1));
        assertNotNull(first.compareAndSet(saved, saved.withResourceHandle(HANDLE, Instant.now())));
        first.releaseOperation(saved.getBindingId(), "setup", saved.getOperationGeneration());
        FailingProvisioner provisioner = new FailingProvisioner(false);
        try (RuntimeBrokerService service = service(source, repository(source), provisioner)) {
            assertBlocked(service);
            assertBlocked(service);
        }
        assertEquals(0, provisioner.launches.get());
    }

    // 【補足】起動がタイムアウトしてブロックされた後で、遅れて起動が成功したケース。
    // 偽ワーカー（正しい attest 応答を返す HttpServer）を立ててから pending を成功で完了させても、
    // バインディングは READY に戻らず RECOVERY_BLOCKED のまま。遅れて来たリースは release で返却される。
    // 無いと困ること: ブロック後に READY を公開すると、人が確認中のランタイムに新しい作業が流れ込む。
    @Test
    void timedOutLaunchIsBlockedAndLateCompletionCannotPublishReady() throws Exception {
        DataSource source = database();
        ManagedSchema.initialize(source);
        FailingProvisioner provisioner = new FailingProvisioner(true);
        try (RuntimeBrokerService service = service(source, repository(source), provisioner)) {
            assertBlocked(service);
            assertBlocked(service);
            RuntimeProvisionSeed seed = repository(source).findActive(REQUEST).getProvisionSeed();
            HttpServer worker = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
            worker.createContext(ManagedContextProtocol.ATTEST_PATH, exchange -> {
                exchange.getRequestBody().readAllBytes();
                byte[] proof = JsonCodec.encode(ManagedContextProtocol.attestationResponse(
                        ManagedContextProtocol.boot(REQUEST, seed).toWire()));
                exchange.getResponseHeaders().set("Cache-Control", "no-store");
                exchange.getResponseHeaders().set("Content-Type", "application/json");
                exchange.sendResponseHeaders(200, proof.length);
                exchange.getResponseBody().write(proof);
                exchange.close();
            });
            worker.start();
            try {
                provisioner.pending.complete(new RuntimeLease(seed.getProvisionalRuntimeId(),
                        URI.create("http://127.0.0.1:" + worker.getAddress().getPort()), // 【補足】テスト用のローカルアドレス
                        seed.getToken(), seed.getLeaseId(), seed.getEpoch()));
                assertTrue(provisioner.released.await(5, TimeUnit.SECONDS));
                assertBlocked(service);
                assertEquals(RuntimeBindingRecord.State.RECOVERY_BLOCKED,
                        repository(source).findActive(REQUEST).getState());
            } finally {
                worker.stop(0);
            }
        }
        assertEquals(1, provisioner.launches.get());
    }

    // 【補足】新規スキーマでバインディングの識別情報が正しく保存・復元されることを確認する。
    //   1. 従来方式の要求は、initialize を再実行しても同じバインディングが返る
    //   2. managed の要求を READY まで進め、別インスタンスで読み直しても要求・状態・seed が一致する
    //   3. ストレージ ID が違えば別バインディングになる
    //   4. DB 上の storage_id を直接改ざんすると、読み込み時に IllegalStateException で検出される（整合性検査）
    @Test
    void freshSchemaRoundtripsUnboundAndManagedReadyIdentity() throws Exception {
        {
            DataSource source = database();
            ManagedSchema.initialize(source);
            RuntimeProvisionRequest legacy = new RuntimeProvisionRequest(
                    REQUEST.getScope(), null, REQUEST.getProvisionerKind());
            RuntimeBindingRecord old = repository(source).findOrCreate(legacy);
            ManagedSchema.initialize(source);
            assertEquals(old.getBindingId(), repository(source).findOrCreate(legacy).getBindingId());
            JdbcRuntimeBindingRepository repo = repository(source);
            RuntimeBindingRecord initial = repo.findOrCreate(REQUEST);
            RuntimeBindingRecord created = repo.claimOperation(initial.getBindingId(), "setup", Duration.ofMinutes(1));
            RuntimeProvisionSeed seed = created.getProvisionSeed();
            RuntimeLease lease = new RuntimeLease(seed.getProvisionalRuntimeId(),
                    URI.create("http://127.0.0.1:12345"), seed.getToken(), seed.getLeaseId(), seed.getEpoch()); // 【補足】テスト用のローカルアドレス
            RuntimeBindingRecord ready = repo.compareAndSet(created,
                    created.withAttestation(lease, HANDLE, Instant.now(), Instant.now()));
            assertNotNull(ready);
            RuntimeBindingRecord restored = repository(source).findById(ready.getBindingId());
            assertEquals(REQUEST, restored.getRequest());
            assertEquals(RuntimeBindingRecord.State.READY, restored.getState());
            assertEquals(seed.getProvisionRequestId(), restored.getProvisionSeed().getProvisionRequestId());
            RuntimeProvisionRequest other = new RuntimeProvisionRequest(REQUEST.getScope(), null,
                    REQUEST.getProvisionerKind(), "other-storage");
            assertNotEquals(created.getBindingId(), repo.findOrCreate(other).getBindingId());
            try (Connection connection = source.getConnection(); var statement = connection.prepareStatement(
                    "UPDATE ma_runtime_binding SET storage_id = ? WHERE binding_id = ?")) {
                statement.setString(1, "tampered-storage");
                statement.setString(2, ready.getBindingId());
                statement.executeUpdate();
            }
            assertThrows(IllegalStateException.class, () -> repository(source).findById(ready.getBindingId()));
        }
    }

    // 【補足】warm が runtime_broker_recovery_blocked（再試行不可）で失敗することを確認する共通ヘルパー。
    private static void assertBlocked(RuntimeBrokerService service) {
        ExecutionException failure = assertThrows(ExecutionException.class,
                () -> service.warm("harness").toCompletableFuture().get(8, TimeUnit.SECONDS));
        assertTrue(failure.getCause() instanceof RuntimeBrokerException);
        assertEquals("runtime_broker_recovery_blocked", ((RuntimeBrokerException) failure.getCause()).getCode());
        assertFalse(((RuntimeBrokerException) failure.getCause()).isRetryable());
    }

    // 【補足】起動が再試行可能な理由で失敗しても、ハンドル保存後の失敗なので最初の応答からブロックになる。
    @Test
    void aRetryableFailedLaunchReportsTheBlock() throws Exception {
        DataSource source = database();
        ManagedSchema.initialize(source);
        JdbcRuntimeBindingRepository bindings = repository(source);
        FailingProvisioner provisioner = new FailingProvisioner(false);
        try (RuntimeBrokerService service = service(source, bindings, provisioner)) {
            assertBlocked(service);
            assertEquals(RuntimeBindingRecord.State.RECOVERY_BLOCKED,
                    bindings.findActive(REQUEST).getState());
        }
        assertEquals(1, provisioner.launches.get());
    }

    // 【補足】期限処理のブロック書き込みが楽観ロック競合（compareAndSet が null）で負けた場合も、
    // warm はタイムアウトで応答し、その後の呼び出しはブロック応答になる。
    @Test
    void aDeadlineWhoseBlockLosesItsWriteStillAnswersTheTimeout() throws Exception {
        DataSource source = database();
        ManagedSchema.initialize(source);
        JdbcRuntimeBindingRepository delegate = repository(source);
        AtomicInteger blockWrites = new AtomicInteger();
        RuntimeBindingRepository bindings = (RuntimeBindingRepository) java.lang.reflect.Proxy
                .newProxyInstance(getClass().getClassLoader(),
                        new Class<?>[] {RuntimeBindingRepository.class}, (proxy, method, args) -> {
                            if ("compareAndSet".equals(method.getName())
                                    && ((RuntimeBindingRecord) args[1]).getState()
                                            == RuntimeBindingRecord.State.RECOVERY_BLOCKED
                                    && blockWrites.getAndIncrement() == 0) {
                                return null;
                            }
                            return invoke(method, delegate, args);
                        });
        FailingProvisioner provisioner = new FailingProvisioner(true);
        try (RuntimeBrokerService service = service(source, bindings, provisioner)) {
            ExecutionException error = assertThrows(ExecutionException.class,
                    () -> service.warm("harness").toCompletableFuture().get(8, TimeUnit.SECONDS));
            assertEquals("runtime_broker_provision_timeout",
                    ((RuntimeBrokerException) error.getCause()).getCode());
            assertBlocked(service);
        }
        assertEquals(1, provisioner.launches.get());
    }

    // 【補足】失敗ハンドラーが先にブロックを書き込み、その DB 通信がまだ終わらないうちに期限処理もブロックを書こうとする競合。
    // 期限処理は「既にブロック済み」を見つけるので、タイムアウトではなくブロックとして応答する。書き込み試行は計 2 回。
    @Test
    void aDeadlineThatFindsTheBindingAlreadyBlockedReportsTheBlock() throws Exception {
        DataSource source = database();
        ManagedSchema.initialize(source);
        JdbcRuntimeBindingRepository delegate = repository(source);
        AtomicInteger blockWrites = new AtomicInteger();
        java.util.concurrent.CountDownLatch deadlineTried = new java.util.concurrent.CountDownLatch(1);
        // The failure handler records the block, then is still in that
        // database round trip when the deadline tries to record its own.
        // 失敗ハンドラーはブロックを記録する。期限処理が自分でもブロックを記録しようとした時点で、
        // ハンドラーはまだそのデータベース通信の途中にいる。
        RuntimeBindingRepository bindings = (RuntimeBindingRepository) java.lang.reflect.Proxy
                .newProxyInstance(getClass().getClassLoader(),
                        new Class<?>[] {RuntimeBindingRepository.class}, (proxy, method, args) -> {
                            if ("compareAndSet".equals(method.getName())
                                    && ((RuntimeBindingRecord) args[1]).getState()
                                            == RuntimeBindingRecord.State.RECOVERY_BLOCKED) {
                                if (blockWrites.getAndIncrement() == 0) {
                                    Object written = invoke(method, delegate, args);
                                    deadlineTried.await(8, TimeUnit.SECONDS);
                                    return written;
                                }
                                deadlineTried.countDown();
                            }
                            return invoke(method, delegate, args);
                        });
        FailingProvisioner provisioner = new FailingProvisioner(false);
        try (RuntimeBrokerService service = service(source, bindings, provisioner)) {
            assertBlocked(service);
            assertEquals(2, blockWrites.get());
        }
        assertEquals(1, provisioner.launches.get());
    }

    // 【補足】期限処理がブロックを書いた直後（まだ応答前）に起動が失敗するケース。失敗ハンドラーが先にブロック応答を返す。
    @Test
    void aLateFailureAfterTheDeadlineBlockedReportsTheBlock() throws Exception {
        DataSource source = database();
        ManagedSchema.initialize(source);
        JdbcRuntimeBindingRepository delegate = repository(source);
        AtomicInteger blockWrites = new AtomicInteger();
        FailingProvisioner provisioner = new FailingProvisioner(true);
        // The launch fails after the deadline recorded the block but before
        // the deadline answered, so the failure handler answers first.
        // 期限処理がブロックを記録してから応答するまでの間に起動が失敗するので、失敗ハンドラーが先に応答
        // する。
        RuntimeBindingRepository bindings = (RuntimeBindingRepository) java.lang.reflect.Proxy
                .newProxyInstance(getClass().getClassLoader(),
                        new Class<?>[] {RuntimeBindingRepository.class}, (proxy, method, args) -> {
                            Object result = invoke(method, delegate, args);
                            if ("compareAndSet".equals(method.getName())
                                    && ((RuntimeBindingRecord) args[1]).getState()
                                            == RuntimeBindingRecord.State.RECOVERY_BLOCKED
                                    && blockWrites.getAndIncrement() == 0) {
                                provisioner.pending.completeExceptionally(new RuntimeBrokerException(
                                        503, "runtime_provision_failed", "late failure", true));
                            }
                            return result;
                        });
        try (RuntimeBrokerService service = service(source, bindings, provisioner)) {
            assertBlocked(service);
            assertEquals(2, blockWrites.get());
        }
        assertEquals(1, provisioner.launches.get());
    }

    // 【補足】再試行不可の失敗（attestation_conflict: 別のランタイムが応答した）は、その失敗コードを最初の応答として返す。
    // ただしバインディングはブロックされ、以後の呼び出しはブロック応答になる。
    @Test
    void aNonRetryableFailedLaunchKeepsItsOwnAnswer() throws Exception {
        DataSource source = database();
        ManagedSchema.initialize(source);
        JdbcRuntimeBindingRepository bindings = repository(source);
        FailingProvisioner provisioner = new FailingProvisioner(new RuntimeBrokerException(409,
                "runtime_broker_attestation_conflict", "another Runtime answered", false));
        try (RuntimeBrokerService service = service(source, bindings, provisioner)) {
            ExecutionException error = assertThrows(ExecutionException.class,
                    () -> service.warm("harness").toCompletableFuture().get(8, TimeUnit.SECONDS));
            assertEquals("runtime_broker_attestation_conflict",
                    ((RuntimeBrokerException) error.getCause()).getCode());
            assertEquals(RuntimeBindingRecord.State.RECOVERY_BLOCKED,
                    bindings.findActive(REQUEST).getState());
            assertBlocked(service);
        }
        assertEquals(1, provisioner.launches.get());
    }

    // 【補足】期限前に再試行不可の失敗が起き、その失敗ハンドラーがブロックを書いた後、期限処理が応答するまで待つ競合。
    // 再試行不可の失敗コードが応答として維持される。
    @Test
    void aDeadlineThatFindsTheBlockKeepsANonRetryableAnswer() throws Exception {
        assertEquals("runtime_broker_attestation_conflict",
                failBeforeTheDeadline(REQUEST).getCode());
        // The failure handler's block write, then the deadline's.
        // 先に失敗ハンドラーがブロックを書き込み、その後に期限処理が書き込む。
        assertEquals(2, raceBlockWrites.get());
    }

    // 【補足】同じ競合を従来方式の要求で実行すると、ブロック書き込みは失敗ハンドラーの 1 回だけで、応答はタイムアウトのまま。
    @Test
    void aLegacyDeadlineKeepsItsTimeoutAnswer() throws Exception {
        // Legacy startup is unchanged: its deadline records no block and
        // answers the timeout, even after a non-retryable failure.
        // 従来の起動処理の挙動は変わらない。再試行できない失敗の後でも、期限処理はブロックを記録せず
        // タイムアウトを返す。
        assertEquals("runtime_broker_provision_timeout", failBeforeTheDeadline(
                new RuntimeProvisionRequest(REQUEST.getScope(), null,
                        REQUEST.getProvisionerKind())).getCode());
        assertEquals(1, raceBlockWrites.get());
    }

    // 【補足】failBeforeTheDeadline() 内で発生したブロック書き込みの回数。テストごとにインスタンスが作られるので共有されない。
    private final AtomicInteger raceBlockWrites = new AtomicInteger();

    /**
     * The launch fails before the deadline, and its handler records the
     * block but does not answer until the deadline has. Returns the answer.
     *
     * 期限前に起動が失敗し、失敗ハンドラーはブロックを記録するが、期限処理が応答するまでは応答
     * しない。その結果を返す。
     */
    // 【補足】手順: (1) warm を開始（起動はハング）→ (2) 直ちに起動を ATTESTATION_CONFLICT で失敗させる
    // → (3) 失敗ハンドラーの最初のブロック書き込みは、warm が応答する（answered）まで戻らないよう止める
    // → (4) その間に期限処理が応答する → (5) 応答の例外を返す。
    private RuntimeBrokerException failBeforeTheDeadline(RuntimeProvisionRequest request)
            throws Exception {
        DataSource source = database();
        ManagedSchema.initialize(source);
        JdbcRuntimeBindingRepository delegate = repository(source);
        CompletableFuture<Void> answered = new CompletableFuture<>();
        java.util.concurrent.CountDownLatch held = new java.util.concurrent.CountDownLatch(1);
        RuntimeBindingRepository bindings = (RuntimeBindingRepository) java.lang.reflect.Proxy
                .newProxyInstance(getClass().getClassLoader(),
                        new Class<?>[] {RuntimeBindingRepository.class}, (proxy, method, args) -> {
                            Object result = invoke(method, delegate, args);
                            if (isBlockWrite(method, args) && raceBlockWrites.getAndIncrement() == 0) {
                                answered.get(30, TimeUnit.SECONDS);
                                held.countDown();
                            }
                            return result;
                        });
        FailingProvisioner provisioner = new FailingProvisioner(request);
        try (RuntimeBrokerService service = service(source, bindings, provisioner)) {
            CompletableFuture<RuntimeBindingRecord> warm = service.warm("harness").toCompletableFuture();
            warm.whenComplete((ignored, error) -> answered.complete(null));
            provisioner.pending.completeExceptionally(ATTESTATION_CONFLICT);
            ExecutionException error = assertThrows(ExecutionException.class,
                    () -> warm.get(30, TimeUnit.SECONDS));
            assertTrue(held.await(30, TimeUnit.SECONDS));
            assertEquals(RuntimeBindingRecord.State.RECOVERY_BLOCKED,
                    delegate.findActive(request).getState());
            return (RuntimeBrokerException) error.getCause();
        } finally {
            assertEquals(1, provisioner.launches.get());
        }
    }

    // 【補足】期限処理が先にブロックを書き、その最中に別スレッドで再試行不可の失敗が起きる競合。
    // published / answered / held で両スレッドの進行順を固定している。期待される応答はブロック。
    @Test
    void aNonRetryableFailureAfterTheDeadlineFiredReportsTheBlock() throws Exception {
        DataSource source = database();
        ManagedSchema.initialize(source);
        JdbcRuntimeBindingRepository delegate = repository(source);
        AtomicInteger blockWrites = new AtomicInteger();
        CompletableFuture<Void> answered = new CompletableFuture<>();
        CompletableFuture<Void> published = new CompletableFuture<>();
        java.util.concurrent.CountDownLatch held = new java.util.concurrent.CountDownLatch(2);
        FailingProvisioner provisioner = new FailingProvisioner(true);
        // The deadline records the block, then the launch fails on another
        // thread, whose handler has published the failure but not answered
        // when the deadline answers. The deadline fired first, so it keeps
        // its own answer, as it did before failures were published.
        // 期限処理がブロックを記録した後、別スレッドで起動に失敗する。期限処理の応答時には、
        // 失敗ハンドラーが失敗を公開したもののまだ応答していない。先に発火したのは期限処理なので、
        // 失敗が公開されるようになる以前と同様に、期限処理自身の応答を維持する。
        RuntimeBindingRepository bindings = (RuntimeBindingRepository) java.lang.reflect.Proxy
                .newProxyInstance(getClass().getClassLoader(),
                        new Class<?>[] {RuntimeBindingRepository.class}, (proxy, method, args) -> {
                            Object result = invoke(method, delegate, args);
                            if (isBlockWrite(method, args)) {
                                if (blockWrites.getAndIncrement() == 0) {
                                    new Thread(() -> provisioner.pending
                                            .completeExceptionally(ATTESTATION_CONFLICT)).start();
                                    published.get(30, TimeUnit.SECONDS);
                                } else {
                                    published.complete(null);
                                    answered.get(30, TimeUnit.SECONDS);
                                }
                                held.countDown();
                            }
                            return result;
                        });
        try (RuntimeBrokerService service = service(source, bindings, provisioner)) {
            CompletableFuture<RuntimeBindingRecord> warm = service.warm("harness").toCompletableFuture();
            warm.whenComplete((ignored, error) -> answered.complete(null));
            ExecutionException error = assertThrows(ExecutionException.class,
                    () -> warm.get(30, TimeUnit.SECONDS));
            assertTrue(held.await(30, TimeUnit.SECONDS));
            assertEquals("runtime_broker_recovery_blocked",
                    ((RuntimeBrokerException) error.getCause()).getCode());
            assertEquals(2, blockWrites.get());
            assertBlocked(service);
        }
        assertEquals(1, provisioner.launches.get());
    }

    private static final RuntimeBrokerException ATTESTATION_CONFLICT = new RuntimeBrokerException(
            409, "runtime_broker_attestation_conflict", "another Runtime answered", false);

    // 【補足】RECOVERY_BLOCKED への compareAndSet 呼び出しかどうかを判定する。
    private static boolean isBlockWrite(java.lang.reflect.Method method, Object[] args) {
        return "compareAndSet".equals(method.getName())
                && ((RuntimeBindingRecord) args[1]).getState()
                        == RuntimeBindingRecord.State.RECOVERY_BLOCKED;
    }

    private static List<String> messages(Throwable[] failures) {
        return java.util.Arrays.stream(failures).map(Throwable::getMessage).toList();
    }

    // 【補足】起動失敗時のブロック書き込みが DB エラーになった場合、応答は元の失敗（provision_failed・再試行可）のまま、
    // DB エラーは suppressed として添付される。ハンドルは保存済みなので、次の呼び出しで改めてブロックになる。
    @Test
    void aBlockThatCannotBeRecordedKeepsTheFailuresAnswer() throws Exception {
        DataSource source = database();
        ManagedSchema.initialize(source);
        JdbcRuntimeBindingRepository delegate = repository(source);
        AtomicInteger blockWrites = new AtomicInteger();
        RuntimeBindingRepository bindings = (RuntimeBindingRepository) java.lang.reflect.Proxy
                .newProxyInstance(getClass().getClassLoader(),
                        new Class<?>[] {RuntimeBindingRepository.class}, (proxy, method, args) -> {
                            if ("compareAndSet".equals(method.getName())
                                    && ((RuntimeBindingRecord) args[1]).getState()
                                            == RuntimeBindingRecord.State.RECOVERY_BLOCKED
                                    && blockWrites.getAndIncrement() == 0) {
                                throw new IllegalStateException("transient database failure");
                            }
                            return invoke(method, delegate, args);
                        });
        FailingProvisioner provisioner = new FailingProvisioner(false);
        try (RuntimeBrokerService service = service(source, bindings, provisioner)) {
            ExecutionException error = assertThrows(ExecutionException.class,
                    () -> service.warm("harness").toCompletableFuture().get(8, TimeUnit.SECONDS));
            RuntimeBrokerException failure = (RuntimeBrokerException) error.getCause();
            assertEquals("runtime_provision_failed", failure.getCode());
            assertTrue(failure.isRetryable());
            assertEquals(List.of("transient database failure"), messages(failure.getSuppressed()));
            // The resource handle was persisted, so the next call blocks.
            // リソースハンドルが永続化されたため、次の呼び出しはブロックする。
            assertBlocked(service);
        }
        assertEquals(1, provisioner.launches.get());
    }

    // 【補足】期限切れに当たった呼び出し自体がブロックとして応答し、DB も RECOVERY_BLOCKED になっている。
    @Test
    void theCallThatHitsTheDeadlineReportsTheBlock() throws Exception {
        DataSource source = database();
        ManagedSchema.initialize(source);
        JdbcRuntimeBindingRepository bindings = repository(source);
        FailingProvisioner provisioner = new FailingProvisioner(true);
        try (RuntimeBrokerService service = service(source, bindings, provisioner)) {
            assertBlocked(service);
            assertEquals(RuntimeBindingRecord.State.RECOVERY_BLOCKED,
                    bindings.findActive(REQUEST).getState());
            assertBlocked(service);
        }
        assertEquals(1, provisioner.launches.get());
    }

    // 【補足】配置先を決められないスコープ（配置関数が null を返す）は、400・runtime_placement_invalid・再試行不可の
    // 型付きエラーで拒否される（汎用の 500 エラーにしない）。
    @Test
    void unplaceableScopeIsATypedRefusal() throws Exception {
        DataSource source = database();
        ManagedSchema.initialize(source);
        try (RuntimeBrokerService service = service(source, repository(source),
                new LocalProcessRuntimeProvisioner(List.of("node"), Path.of("."),
                        new HttpRuntimeTransport(), scope -> null))) {
            ExecutionException failure = assertThrows(ExecutionException.class,
                    () -> service.warm("harness").toCompletableFuture().get(8, TimeUnit.SECONDS));
            RuntimeBrokerException refusal = (RuntimeBrokerException) failure.getCause();
            assertEquals(400, refusal.getStatusCode());
            assertEquals("runtime_placement_invalid", refusal.getCode());
            assertFalse(refusal.isRetryable());
        }
    }

    // 【補足】既に初期化済みのスキーマに initialize を再度呼んでも、検証のみで ALTER TABLE を一切実行しないことを、
    // Connection/Statement をプロキシで包んで発行 SQL を監視して確認する。
    @Test
    void repeatInitializationValidatesWithoutAlteringTables() throws Exception {
        DataSource source = database();
        ManagedSchema.initialize(source);
        AtomicInteger stale = new AtomicInteger();
        DataSource racing = (DataSource) java.lang.reflect.Proxy.newProxyInstance(
                getClass().getClassLoader(), new Class<?>[] {DataSource.class},
                (proxy, method, args) -> {
                    Object result = invoke(method, source, args);
                    return result instanceof Connection connection
                            ? staleConnection(connection, stale) : result;
                });
        ManagedSchema.initialize(racing);
        assertEquals(0, stale.get());
    }

    private static Connection staleConnection(Connection connection, AtomicInteger stale) {
        return (Connection) java.lang.reflect.Proxy.newProxyInstance(
                Connection.class.getClassLoader(), new Class<?>[] {Connection.class},
                (proxy, method, args) -> {
                    Object result = invoke(method, connection, args);
                    return "createStatement".equals(method.getName())
                            ? staleStatement((java.sql.Statement) result, stale) : result;
                });
    }

    private static java.sql.Statement staleStatement(java.sql.Statement statement,
            AtomicInteger stale) {
        return (java.sql.Statement) java.lang.reflect.Proxy.newProxyInstance(
                java.sql.Statement.class.getClassLoader(),
                new Class<?>[] {java.sql.Statement.class}, (proxy, method, args) -> {
                    if ("execute".equals(method.getName()) && ((String) args[0]).startsWith("ALTER TABLE")) {
                        stale.incrementAndGet();
                    }
                    return invoke(method, statement, args);
                });
    }

    // 【補足】リフレクション呼び出しで包まれた例外（InvocationTargetException）を解いて元の例外を投げ直す。
    private static Object invoke(java.lang.reflect.Method method, Object target, Object[] args)
            throws Throwable {
        try {
            return method.invoke(target, args);
        } catch (java.lang.reflect.InvocationTargetException failure) {
            throw failure.getCause();
        }
    }

    // 【補足】テスト対象サービスを作る。起動タイムアウト（期限）と操作リースを 1.5 秒と短くし、期限切れを早く起こす。
    private static RuntimeBrokerService service(DataSource source, RuntimeBindingRepository bindings,
            RuntimeProvisioner provisioner) {
        return new RuntimeBrokerService(ignored -> CompletableFuture.completedFuture(REQUEST.getScope()),
                provisioner, new HttpRuntimeTransport(), bindings,
                new JdbcRuntimeSessionRepository(source), new JdbcToolExecutionRepository(source),
                UUID.randomUUID().toString(), Duration.ofMillis(1500), Duration.ofMillis(1500));
    }

    private static JdbcRuntimeBindingRepository repository(DataSource source) {
        return new JdbcRuntimeBindingRepository(source, PROTECTOR);
    }

    private static DataSource database() {
        JdbcDataSource source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:managed-context-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        return source;
    }

    // 【補足】起動を失敗させるプロビジョナーのスタブ。
    //   - hang=true: provision が pending（テストが完了させるまで終わらない Future）を返す＝起動がハングする
    //   - hang=false: 指定の failure で即失敗する
    // ensureResource は常に HANDLE を返し（＝ハンドルが保存される）、launches は起動回数、released はリース返却の通知。
    private static final class FailingProvisioner implements RuntimeProvisioner {
        private final AtomicInteger launches = new AtomicInteger();
        private final CompletableFuture<RuntimeLease> pending = new CompletableFuture<>();
        private final java.util.concurrent.CountDownLatch released =
                new java.util.concurrent.CountDownLatch(1);
        private final boolean hang;
        private final RuntimeBrokerException failure;
        private final RuntimeProvisionRequest request;

        private FailingProvisioner(boolean hang) {
            this.hang = hang;
            this.failure = new RuntimeBrokerException(503, "runtime_provision_failed",
                    "ambiguous launch", true);
            this.request = REQUEST;
        }

        private FailingProvisioner(RuntimeBrokerException failure) {
            this.hang = false;
            this.failure = failure;
            this.request = REQUEST;
        }

        /** Places {@code request} and hangs until the test settles {@link #pending}.
         * request を配置し、テストが pending を完了させるまで待機する。
         */
        private FailingProvisioner(RuntimeProvisionRequest request) {
            this.hang = true;
            this.failure = null;
            this.request = request;
        }

        @Override
        public String kind() {
            return "local-process";
        }

        @Override
        public RuntimeProvisionRequest createRequest(RuntimeScope scope, String isolationKey) {
            return request;
        }

        @Override
        public CompletionStage<RuntimeResourceHandle> ensureResource(RuntimeProvisionRequest request,
                RuntimeProvisionSeed seed, RuntimeResourceHandle knownHandle) {
            return CompletableFuture.completedFuture(HANDLE);
        }

        @Override
        public CompletionStage<Void> release(RuntimeProvisionRequest request, RuntimeLease lease) {
            released.countDown();
            return CompletableFuture.completedFuture(null);
        }

        @Override
        public CompletionStage<RuntimeLease> provision(RuntimeProvisionRequest request) {
            launches.incrementAndGet();
            return hang ? pending : CompletableFuture.failedFuture(failure);
        }
    }
}
