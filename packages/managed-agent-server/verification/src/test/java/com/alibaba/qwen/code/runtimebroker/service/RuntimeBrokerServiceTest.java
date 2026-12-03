package com.alibaba.qwen.code.runtimebroker.service;

import com.alibaba.qwen.code.runtimebroker.BrokerValues;
import com.alibaba.qwen.code.runtimebroker.DelegatingBindingRepository;
import com.alibaba.qwen.code.runtimebroker.ExecutionReconciliation;
import com.alibaba.qwen.code.runtimebroker.HarnessSessionResolver;
import com.alibaba.qwen.code.runtimebroker.RuntimeAttestation;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeLifecycleAuthority;
import com.alibaba.qwen.code.runtimebroker.RuntimeObservation;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.RuntimePublicationGrant;
import com.alibaba.qwen.code.runtimebroker.RuntimePublicationVerifier;
import com.alibaba.qwen.code.runtimebroker.RuntimeRecoveryContract;
import com.alibaba.qwen.code.runtimebroker.RuntimeRecoveryEvidence;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.TerminalHoldAdmission;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.ToolHoldRow;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.provisioning.staticruntime.StaticRuntimeProvisioner;
import org.apache.commons.codec.digest.DigestUtils;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;

import javax.sql.DataSource;

import java.lang.reflect.Proxy;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.SQLException;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.util.HashMap;
import java.util.HashSet;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.BiConsumer;
import java.util.function.BooleanSupplier;
import java.util.function.Supplier;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertSame;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTimeoutPreemptively;
import static org.junit.jupiter.api.Assertions.assertTrue;

// 【補足】このファイルの役割: RuntimeBrokerService
// （runtime-broker/src/main/java/.../service/RuntimeBrokerService.java）の振る舞いを、H2 インメモリ DB 上の
// 本物の JDBC リポジトリ（JdbcRuntimeBindingRepository / JdbcRuntimeSessionRepository /
// JdbcToolExecutionRepository）と、外部依存の偽物（FakeResolver / FakeProvisioner / FakeTransport）を
// 組み合わせて検証する大規模な結合寄りの単体テスト。Broker は Harness（エージェント本体）と、ツールを実際に
// 実行する Managed Runtime（ワーカープロセス）の間に立ち、次の 3 種類の状態を DB に記録しながら調停する。
//   1. バインディング（RuntimeBindingRecord）: Workspace などのスコープ単位で確保した Runtime プロセスとその
//      リース（RuntimeLease）。状態は READY / DRAINING / LOST など。
//   2. Runtime セッション（RuntimeSessionRecord）: Harness セッションが acquire した Runtime 側のセッション。
//      ACQUIRING → READY → RELEASING → RELEASED と遷移する。
//   3. ツール実行（ToolExecutionRecord）: ツール呼び出し 1 件の台帳行。PREPARED → DISPATCHING → EXECUTING →
//      SETTLED（確定）が基本で、応答が失われたら UNKNOWN（結果不明、二重実行を避けるため再送しない）になる。
// テストの大半は「二重実行しない」「書き込み元（writer）が止まった証拠なしに Workspace を手放さない」
// 「失効したリース（lease）を持つ側の書き込みはフェンス（fence）で拒否する」という安全性の約束を、
// 並行実行・プロセス再起動・ワーカー消失などの意地悪な状況で確かめている。
// ファイル内のおおまかな構成（行番号は目安）:
//   - 前半: acquire/release、マウント返却（releaseMount）と回収、ツール実行の予約・開始・キャンセル
//   - 中盤: バックグラウンド Shell・端末（terminal hold）・monitor の保持行、リース更新と回収（reclaim）、
//           ディスパッチ操作権の失効とフェンス、入力検証、再証明（reattestation）、UNKNOWN の照会（reconcile）
//   - 末尾: join/failure などの共通ヘルパー、Fixture、偽物クラス群、MutableClock
// 【補足】Java の JUnit 5 で書かれているが、非同期 API は CompletionStage を返すため、ほぼすべての呼び出しを
// join()（成功値を取り出す）か failure()（失敗の RuntimeBrokerException を取り出す）で同期的に待っている。
class RuntimeBrokerServiceTest {
    // 【補足】releaseMount / acquire に渡す「マウント操作権（mount claim）」の識別子。後続の acquire が別の
    // claim で取り直すと、古い claim での返却は拒否される（mountReleaseRefusesAClaimALaterAcquireSuperseded）。
    private static final String MOUNT_CLAIM = "claim";
    // The broker folds the harness Session into terminal-derived ledger keys.
    // Broker は端末から導出する台帳キーに Harness セッションを組み入れる。
    private static final String TERMINAL_KEY =
            DigestUtils.sha256Hex("harness:term-1");
    // 【補足】プロバイダー経由の実行（prepareExecution/startExecution）では Runtime セッション ID が UUID 形式で
    // ある必要があるため、テスト用の固定 UUID を使う。
    private static final String PROVIDER_SESSION = "550e8400-e29b-41d4-a716-446655440302";
    // 【補足】MutableClock の初期時刻。テスト結果が実時間に左右されないよう固定する。
    private static final Instant START = Instant.parse(
            "2026-09-22T00:00:00Z");
    // 【補足】RuntimeScope の最後の引数が分離単位（isolation）。"workspace" は同じ Workspace の複数 Harness
    // セッションが 1 つのバインディング（Runtime プロセス）を共有し、"session" は Harness セッションごとに
    // 別のバインディングを用意する（workspaceSessionsShareOneProvisionedBinding /
    // sessionIsolationProvisionsOneBindingPerHarnessSession で確認）。
    private static final RuntimeScope WORKSPACE_SCOPE = new RuntimeScope(
            "tenant", "workspace", "generation", "/workspace",
            "capability", "workspace");
    private static final RuntimeScope SESSION_SCOPE = new RuntimeScope(
            "tenant", "workspace", "generation", "/workspace",
            "capability", "session");

    // 【補足】ここから数件は releaseOriginal（元の所有者による後片付け）の検証。warm でバインディングだけ用意し、
    // まだ acquire していない Runtime セッションを解放すると、Runtime に通信せず「墓標（tombstone）」として
    // RELEASED 行を作る。墓標があるので、同じ ID を後から acquire しようとしても runtime_session_not_acquirable
    // で拒否され、片付け済みのセッションが蘇らない。2 回呼んでも true（冪等）であることも確かめている。
    @Test
    void cleanupBeforeAcquireTombstonesTheOriginalOwnerWithoutAcquiringALease() {
        try (Fixture fixture = new Fixture(SESSION_SCOPE)) {
            RuntimeBindingRecord binding = join(fixture.service.warm("harness-a"));
            assertTrue(join(fixture.service.releaseOriginal("harness-a", "runtime-a", binding.getBindingId(), binding.getGeneration())));
            assertTrue(join(fixture.service.releaseOriginal("harness-a", "runtime-a", binding.getBindingId(), binding.getGeneration())));
            assertEquals(RuntimeSessionRecord.State.RELEASED, fixture.sessionRepository.findById(SESSION_SCOPE, "runtime-a").getState());
            assertEquals(0, fixture.transport.acquireCalls.get());
            assertEquals(0, fixture.transport.releaseCalls.get());
            assertEquals("runtime_session_not_acquirable", failure(fixture.service.acquire("harness-a", "runtime-a", "bootstrap")).getCode());
            assertEquals(0, fixture.transport.acquireCalls.get());
        }
    }

    // 【補足】releaseOriginal に渡したライフサイクル操作権（RuntimeLifecycleAuthority）が、リポジトリの
    // requireHarnessRecovery まで同じインスタンスのまま届くかを検証する。java.lang.reflect.Proxy で
    // RuntimeBindingRepository を包み、そのメソッド呼び出しだけを横取りして引数を記録し、他は本物へ委譲している
    // （Mockito を使わない手書きのスパイ）。
    @Test
    void originalCleanupPreservesTheLifecycleClaimForReleaseAdmission() {
        try (Fixture fixture = new Fixture(SESSION_SCOPE)) {
            var authority = new RuntimeLifecycleAuthority("close-operation", 3);
            var observed = new AtomicReference<RuntimeLifecycleAuthority>();
            var repository = (RuntimeBindingRepository) Proxy.newProxyInstance(
                    RuntimeBindingRepository.class.getClassLoader(), new Class<?>[] {RuntimeBindingRepository.class},
                    (proxy, method, args) -> {
                        if ("requireHarnessRecovery".equals(method.getName())) {
                            assertEquals(4, args.length);
                            assertEquals("harness", args[2]);
                            observed.set((RuntimeLifecycleAuthority) args[3]);
                            if (!authority.equals(args[3])) {
                                throw new RuntimeBrokerException(409, "runtime_admission_closed", "Claim required", false);
                            }
                            return false;
                        }
                        try { return method.invoke(fixture.bindingRepository, args); }
                        catch (java.lang.reflect.InvocationTargetException error) { throw error.getCause(); }
                    });
            try (var broker = new RuntimeBrokerService(fixture.resolver, fixture.provisioner, fixture.transport,
                    repository, fixture.sessionRepository, fixture.executionRepository, "claim-test",
                    Duration.ofMinutes(1), Duration.ofMinutes(1))) {
                var original = join(broker.acquire("harness", "runtime", "bootstrap"));
                assertTrue(join(broker.releaseOriginal("harness", "runtime", original.getBindingId(),
                        original.getRuntimeGeneration(), authority)));
                assertSame(authority, observed.get());
                assertEquals(1, fixture.transport.releaseCalls.get());
                assertEquals(RuntimeSessionRecord.State.RELEASED,
                        fixture.sessionRepository.findById(SESSION_SCOPE, "runtime").getState());
            }
        }
    }

    @Test
    void cleanupBeforeAcquireRemainsAvailableAfterAdmissionCloses() {
        for (var state : List.of(RuntimeBindingRecord.State.READY, RuntimeBindingRecord.State.DRAINING)) {
            try (Fixture fixture = new Fixture(SESSION_SCOPE)) {
                RuntimeBindingRecord binding = join(fixture.service.warm("harness-a"));
                binding = fixture.bindingRepository.findById(binding.getBindingId());
                binding = fixture.bindingRepository.compareAndSet(binding,
                        binding.withState(state, binding.getLease(), START).withDrainRequested(true, START));
                assertTrue(join(fixture.service.releaseOriginal("harness-a", "runtime-a",
                        binding.getBindingId(), binding.getGeneration())));
                assertTrue(join(fixture.service.releaseOriginal("harness-a", "runtime-a",
                        binding.getBindingId(), binding.getGeneration())));
                assertEquals(RuntimeSessionRecord.State.RELEASED,
                        fixture.sessionRepository.findById(SESSION_SCOPE, "runtime-a").getState());
                assertEquals(0, fixture.transport.acquireCalls.get());
                assertEquals(0, fixture.transport.releaseCalls.get());
                fixture.bindingRepository.compareAndSet(binding,
                        binding.withState(RuntimeBindingRecord.State.READY, binding.getLease(), START)
                                .withDrainRequested(false, START));
                assertEquals("runtime_session_not_acquirable",
                        failure(fixture.service.acquire("harness-a", "runtime-a", "bootstrap")).getCode());
                assertEquals(0, fixture.transport.acquireCalls.get());
            }
        }
    }

    // 【補足】同じ Harness/Runtime セッション ID の行が別スコープに複数ある（過去の RELEASED 行と現行の READY 行）
    // 状態で、このプロセスがまだ扱っていない（cold な）セッションを release すると、どちらを解放すべきか
    // 決められない。その場合は推測で片方を解放せず、再試行不可の 409 runtime_session_ambiguous を毎回同じく返し、
    // DB も Runtime も一切変更しないことを検証する。
    @Test
    void coldReleaseRejectsHistoricalAmbiguityWithAStableConflict() {
        var target = new RuntimeScope("tenant", "workspace", "generation", "/target",
                "capability", "workspace");
        try (Fixture fixture = new Fixture(target)) {
            var old = fixture.sessionRepository.findOrCreate(new RuntimeSessionRecord(
                    new RuntimeSession("harness", "runtime", "bootstrap", WORKSPACE_SCOPE),
                    "binding-old", 1, RuntimeSessionRecord.State.ACQUIRING, 0, START));
            old = fixture.sessionRepository.compareAndSet(old,
                    old.withState(RuntimeSessionRecord.State.RELEASED, START));
            var current = fixture.sessionRepository.findOrCreate(new RuntimeSessionRecord(
                    new RuntimeSession("harness", "runtime", "bootstrap", target),
                    "binding-new", 1, RuntimeSessionRecord.State.ACQUIRING, 0, START));
            current = fixture.sessionRepository.compareAndSet(current,
                    current.withState(RuntimeSessionRecord.State.READY, START));

            for (int attempt = 0; attempt < 2; attempt++) {
                var ambiguity = failure(fixture.service.release("harness", "runtime"));
                assertEquals(409, ambiguity.getStatusCode());
                assertEquals("runtime_session_ambiguous", ambiguity.getCode());
                assertFalse(ambiguity.isRetryable());
            }
            assertUnchanged(old, fixture.sessionRepository.findById(WORKSPACE_SCOPE, "runtime"));
            assertUnchanged(current, fixture.sessionRepository.findById(target, "runtime"));
            assertEquals(0, fixture.transport.releaseCalls.get());
            assertEquals(0, fixture.provisioner.calls.get());
        }
    }

    // 【補足】分離単位ごとのバインディング共有を確かめる 2 件。workspace スコープでは 2 つの Harness セッションが
    // 同じバインディング（provisioner.calls が 1）を使い、Runtime への acquire は各セッション分 2 回行う。
    @Test
    void workspaceSessionsShareOneProvisionedBinding() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            RuntimeSessionRecord first = join(fixture.service.acquire(
                    "harness-a", "runtime-a", "bootstrap"));
            RuntimeSessionRecord second = join(fixture.service.acquire(
                    "harness-b", "runtime-b", "bootstrap"));

            assertEquals(first.getBindingId(), second.getBindingId());
            assertEquals(1, fixture.provisioner.calls.get());
            assertEquals(2, fixture.transport.acquireCalls.get());
            assertSameLease(fixture.provisioner.issuedLease,
                    fixture.transport.lastLease);
            assertEquals("runtime-b", fixture.transport.lastSession
                    .getRuntimeSessionId());
        }
    }

    @Test
    void sessionIsolationProvisionsOneBindingPerHarnessSession() {
        try (Fixture fixture = new Fixture(SESSION_SCOPE)) {
            RuntimeSessionRecord first = join(fixture.service.acquire(
                    "harness-a", "runtime-a", "bootstrap"));
            RuntimeSessionRecord second = join(fixture.service.acquire(
                    "harness-b", "runtime-b", "bootstrap"));

            assertNotEquals(first.getBindingId(), second.getBindingId());
            assertEquals(2, fixture.provisioner.calls.get());
        }
    }

    // 【補足】acquireRecovery（フック実行のための回復用取得）の検証群。回復は「元のバインディング ID と世代
    // （generation）に完全一致する既存セッション」にだけ許され、Harness・世代・セッション ID のどれかが違えば
    // workspace_close_identity_unverified で拒否する。新しい Runtime を用意（provision）したり acquire し直したり
    // しないことを、provisioner/transport の呼び出し回数が増えないことで確認している。
    // 後続の 2 件は、通常の acquire が処理中でも待たされないこと、ローカルの経路（registry に登録された Future）
    // が失敗・キャンセル済みなら回復を拒否することを確かめる。
    @Test
    void hookRecoveryUsesTheOriginalBindingAndNeverAcquiresAReplacement() {
        try (Fixture fixture = new Fixture(SESSION_SCOPE)) {
            RuntimeSessionRecord original = join(fixture.service.acquire("harness-a", "runtime-a", "bootstrap"));
            int acquires = fixture.transport.acquireCalls.get();
            int provisions = fixture.provisioner.calls.get();
            assertUnchanged(original, join(fixture.service.acquireRecovery("harness-a", "runtime-a",
                    original.getBindingId(), original.getRuntimeGeneration())));
            for (CompletionStage<RuntimeSessionRecord> request : List.of(
                    fixture.service.acquireRecovery("harness-b", "runtime-a", original.getBindingId(), original.getRuntimeGeneration()),
                    fixture.service.acquireRecovery("harness-a", "runtime-a", original.getBindingId(), original.getRuntimeGeneration() + 1),
                    fixture.service.acquireRecovery("harness-a", "missing", original.getBindingId(), original.getRuntimeGeneration()))) {
                assertEquals("workspace_close_identity_unverified", failure(request).getCode());
            }
            join(fixture.service.release("harness-a", "runtime-a"));
            assertEquals("workspace_close_identity_unverified", failure(fixture.service.acquireRecovery("harness-a", "runtime-a",
                    original.getBindingId(), original.getRuntimeGeneration())).getCode());
            assertEquals(acquires, fixture.transport.acquireCalls.get());
            assertEquals(provisions, fixture.provisioner.calls.get());
        }
    }

    @Test
    void hookRecoveryDoesNotWaitForAnOrdinaryAcquireOfTheSameRuntimeId() throws Exception {
        try (Fixture fixture = new Fixture(SESSION_SCOPE)) {
            RuntimeSessionRecord original = join(fixture.service.acquire("harness-a", "runtime-a", "bootstrap"));
            BrokerServiceTestAccess.registry(fixture.service).removeSession("runtime-a");
            fixture.resolver.result = CompletableFuture.completedFuture(new RuntimeScope(
                    "tenant", "other-workspace", "generation", "/other", "other-capability", "session"));
            var pending = new CompletableFuture<Void>();
            fixture.transport.acquireResult = pending;
            var ordinary = fixture.service.acquire("harness-b", "runtime-a", "bootstrap");
            int provisions = fixture.provisioner.calls.get();
            int acquires = fixture.transport.acquireCalls.get();
            try {
                assertTimeoutPreemptively(Duration.ofSeconds(1), () -> assertEquals("workspace_close_identity_unverified",
                        failure(fixture.service.acquireRecovery("harness-a", "runtime-a",
                                original.getBindingId(), original.getRuntimeGeneration())).getCode()));
                assertFalse(ordinary.toCompletableFuture().isDone());
                assertUnchanged(original, fixture.sessionRepository.findById(SESSION_SCOPE, "runtime-a"));
                assertEquals(provisions, fixture.provisioner.calls.get());
                assertEquals(acquires, fixture.transport.acquireCalls.get());
            } finally {
                pending.completeExceptionally(new RuntimeBrokerException(503, "ordinary_failure", "failed", true));
            }
        }
    }

    @Test
    void hookRecoveryRejectsFailedAndCancelledLocalRoutes() throws Exception {
        try (Fixture fixture = new Fixture(SESSION_SCOPE)) {
            RuntimeSessionRecord original = join(fixture.service.acquire("harness-a", "runtime-a", "bootstrap"));
            var registry = BrokerServiceTestAccess.registry(fixture.service);
            var cancelled = new CompletableFuture<RuntimeBindingRegistry.SessionContext>();
            cancelled.cancel(false);
            int provisions = fixture.provisioner.calls.get();
            int acquires = fixture.transport.acquireCalls.get();
            for (var route : List.of(CompletableFuture.<RuntimeBindingRegistry.SessionContext>failedFuture(
                    new RuntimeBrokerException(503, "ordinary_failure", "failed", true)), cancelled)) {
                registry.removeSession("runtime-a");
                registry.registerSession("runtime-a", route);
                assertEquals("workspace_close_identity_unverified", failure(fixture.service.acquireRecovery(
                        "harness-a", "runtime-a", original.getBindingId(), original.getRuntimeGeneration())).getCode());
            }
            assertUnchanged(original, fixture.sessionRepository.findById(SESSION_SCOPE, "runtime-a"));
            assertEquals(provisions, fixture.provisioner.calls.get());
            assertEquals(acquires, fixture.transport.acquireCalls.get());
        }
    }

    // 【補足】同じセッションへの acquire が同時に 2 本来ても、Runtime への acquire 呼び出しは 1 回にまとめる
    // （2 本目は 1 本目の結果を共有する）ことを検証する。transport.acquireResult を未完了の Future にして、
    // 1 本目が終わる前に 2 本目を投げることで並行状態を作っている。
    @Test
    void concurrentAcquireOfOneSessionCallsRuntimeOnce() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            CompletableFuture<Void> acquire = new CompletableFuture<>();
            fixture.transport.acquireResult = acquire;

            CompletionStage<RuntimeSessionRecord> first =
                    fixture.service.acquire("harness", "runtime",
                            "bootstrap");
            CompletionStage<RuntimeSessionRecord> second =
                    fixture.service.acquire("harness", "runtime",
                            "bootstrap");

            assertEquals(1, fixture.transport.acquireCalls.get());
            acquire.complete(null);
            assertUnchanged(join(first), join(second));
        }
    }

    // 【補足】acquire が workspace_busy で失敗して ACQUIRING のまま残った行を、Runtime が使えない
    // （provisioner.usable=false）状態で release すると、バインディングは LOST になる。その後の acquire は
    // 古いセッション受付の判定で止まるのではなく、回収（reclamation）の段階で runtime_broker_runtime_lost として
    // 失敗し、書き込み元が止まった証拠なしに新しい Runtime を用意しないことを確かめる。
    @Test
    void failedAdoptedReleaseLeavesReclamationReachable() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            join(fixture.service.acquire("holder", "holder", "bootstrap"));
            fixture.transport.acquireResult = CompletableFuture.failedFuture(
                    new RuntimeBrokerException(409, "workspace_busy", "busy", false));
            assertEquals("workspace_busy", failure(fixture.service.acquire("blocked", "blocked", "bootstrap")).getCode());
            assertEquals(RuntimeSessionRecord.State.ACQUIRING,
                    fixture.sessionRepository.findById(WORKSPACE_SCOPE, "blocked").getState());
            fixture.provisioner.usable = false;
            RuntimeBrokerException releaseFailure = failure(fixture.service.release("blocked", "blocked"));
            assertEquals("runtime_reconciliation_required", releaseFailure.getCode());
            assertEquals(RuntimeBindingRecord.State.LOST, fixture.bindingRepository.findById("binding-1").getState());
            fixture.provisioner.usable = true;
            fixture.transport.acquireResult = CompletableFuture.completedFuture(null);
            RuntimeBrokerException acquireFailure = failure(fixture.service.acquire("blocked", "blocked", "bootstrap"));
            assertEquals("runtime_broker_runtime_lost", acquireFailure.getCode(),
                    "missing durable stop proof must fail at reclamation, not a stale session admission guard");
            assertEquals(1, fixture.provisioner.calls.get(), "without writer-stop proof no new Runtime may be provisioned");
        }
    }

    @Test
    void releasesAnIncompleteAcquisitionOnlyAfterOriginalTransportConfirmation() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            join(fixture.service.acquire("holder", "holder", "bootstrap"));
            fixture.transport.acquireResult = CompletableFuture.failedFuture(
                    new RuntimeBrokerException(409, "workspace_busy", "busy", false));
            assertEquals("workspace_busy", failure(fixture.service.acquire("blocked", "blocked", "bootstrap")).getCode());
            fixture.transport.releaseResult = CompletableFuture.failedFuture(new IllegalStateException("lost release"));
            assertEquals("runtime_session_release_failed", failure(fixture.service.release("blocked", "blocked")).getCode());
            assertEquals(RuntimeSessionRecord.State.RELEASING,
                    fixture.sessionRepository.findById(WORKSPACE_SCOPE, "blocked").getState());
            fixture.transport.releaseResult = CompletableFuture.completedFuture(true);
            assertTrue(join(fixture.service.release("blocked", "blocked")));
            assertEquals(RuntimeSessionRecord.State.RELEASED,
                    fixture.sessionRepository.findById(WORKSPACE_SCOPE, "blocked").getState());
            assertEquals(RuntimeSessionRecord.State.READY,
                    fixture.sessionRepository.findById(WORKSPACE_SCOPE, "holder").getState());
            assertEquals("blocked", fixture.transport.lastSession.getRuntimeSessionId());
            assertEquals(2, fixture.transport.acquireCalls.get());
            assertEquals(2, fixture.transport.releaseCalls.get());
            assertEquals(1, fixture.provisioner.calls.get());
        }
    }

    // 【補足】ここから releaseMount（マウントだけの返却）と、待機中（parked）の MCP 所有者の回収
    // （reclaimParkedMcp）に関するテストが続く。「マウント」は Workspace のファイルシステムへの書き込み権で、
    // 1 つの Workspace を同時に書き換えるのは 1 セッションだけにするための排他として扱われる。
    // releaseMount はセッション全体の release（transport.releaseCalls）とは別物で、セッション行は READY のまま
    // マウントだけを返す（transport.releaseMountCalls が増える）。返却してよいのは「この Workspace に書き込みうる
    // 処理（実行中のツール、制御要求、バックグラウンドプロセス等）がもう無い」と証明できたときだけで、
    // 証明できなければ runtime_session_busy（再試行可）や workspace_writer_unproven（運用者対応が必要）で拒否する。
    @Test
    void mountReleaseKeepsTheReadyIdentityWithoutAFullRelease() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            join(fixture.service.acquire("holder", "holder", "bootstrap", null, MOUNT_CLAIM));
            // #13800: the recovery-blocked turn hands back only its mount;
            // the READY identity its recovery fleet would adopt is untouched.
            // #13800。回復をブロックされたターンが返すのはマウントだけである。回復担当が引き継ぐ READY
            // の識別情報はそのまま保つ。
            assertTrue(join(fixture.service.releaseMount("holder", "holder", MOUNT_CLAIM, null)));
            assertEquals(RuntimeSessionRecord.State.READY,
                    fixture.sessionRepository.findById(WORKSPACE_SCOPE, "holder").getState());
            assertEquals(1, fixture.transport.releaseMountCalls.get());
            assertEquals(0, fixture.transport.releaseCalls.get());
        }
    }

    @Test
    void reclaimsAParkedOwnerBeforeHandingBackItsMount() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            join(fixture.service.acquire("holder", "holder", "bootstrap", null, MOUNT_CLAIM));
            RuntimeSessionRecord saved = fixture.sessionRepository.findById(WORKSPACE_SCOPE, "holder");
            CompletableFuture<Void> closing = new CompletableFuture<>();
            fixture.transport.reclaimMcpResult = closing;
            CompletionStage<Boolean> reclaim = fixture.service.reclaimParkedMcp(saved.getBindingId(),
                    saved.getRuntimeGeneration(), "holder", () -> true);
            assertEquals(1, fixture.transport.reclaimMcpCalls.get());
            assertEquals(0, fixture.transport.releaseMountCalls.get());
            closing.complete(null);
            assertTrue(join(reclaim));
            assertEquals(1, fixture.transport.releaseMountCalls.get());
            assertEquals(0, fixture.transport.releaseCalls.get());
            assertEquals(RuntimeSessionRecord.State.READY,
                    fixture.sessionRepository.findById(WORKSPACE_SCOPE, "holder").getState());
        }
    }

    @Test
    void reclamationLeavesAReopenedSessionItsMountAndClaim() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            join(fixture.service.acquire("holder", "holder", "bootstrap", null, MOUNT_CLAIM));
            RuntimeSessionRecord saved = fixture.sessionRepository.findById(WORKSPACE_SCOPE, "holder");
            AtomicInteger checks = new AtomicInteger();
            assertFalse(join(fixture.service.reclaimParkedMcp(saved.getBindingId(), saved.getRuntimeGeneration(),
                    "holder", () -> checks.incrementAndGet() == 1)));
            assertEquals(1, fixture.transport.reclaimMcpCalls.get());
            assertEquals(0, fixture.transport.releaseMountCalls.get());
            assertTrue(join(fixture.service.releaseMount("holder", "holder", MOUNT_CLAIM, null)));
        }
    }

    @Test
    void reclamationYieldsToASuccessorThatAcquiresWhileConnectionsClose() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            join(fixture.service.acquire("holder", "holder", "bootstrap", null, MOUNT_CLAIM));
            RuntimeSessionRecord saved = fixture.sessionRepository.findById(WORKSPACE_SCOPE, "holder");
            CompletableFuture<Void> closing = new CompletableFuture<>();
            fixture.transport.reclaimMcpResult = closing;
            CompletionStage<Boolean> reclaim = fixture.service.reclaimParkedMcp(saved.getBindingId(),
                    saved.getRuntimeGeneration(), "holder", () -> true);
            join(fixture.service.acquire("holder", "holder", "bootstrap", null, "successor"));
            closing.complete(null);
            assertEquals("runtime_session_conflict", failure(reclaim).getCode());
            assertEquals(0, fixture.transport.releaseMountCalls.get());
            assertTrue(join(fixture.service.releaseMount("holder", "holder", "successor", null)));
        }
    }

    @Test
    void reclamationKeepsTheMountWhileTheWorkerRefusesForPendingWork() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            join(fixture.service.acquire("holder", "holder", "bootstrap", null, MOUNT_CLAIM));
            RuntimeSessionRecord saved = fixture.sessionRepository.findById(WORKSPACE_SCOPE, "holder");
            fixture.transport.reclaimMcpResult = CompletableFuture.failedFuture(
                    new RuntimeBrokerException(409, "managed_mcp_drain_unknown", "pending", false));
            assertEquals("managed_mcp_drain_unknown", failure(fixture.service.reclaimParkedMcp(
                    saved.getBindingId(), saved.getRuntimeGeneration(), "holder", () -> true)).getCode());
            assertEquals(0, fixture.transport.releaseMountCalls.get());
            assertTrue(join(fixture.service.releaseMount("holder", "holder", MOUNT_CLAIM, null)));
        }
    }

    // Phase 3b §4.10: live background work owns the mount. Reclamation must
    // refuse BEFORE the transport closes any connection, so a suspended
    // Session's running Shell keeps its stdio servers and its storage.
    // フェーズ 3b §4.10。動作中のバックグラウンド処理がマウントを所有する。通信層が接続を閉じる前に
    // 回収を拒否し、一時停止中のセッションで動く Shell が stdio サーバーとストレージを保持できるように
    // する。
    @Test
    void reclamationRefusesWhileABackgroundExecutionIsLiveWithoutClosingConnections() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            join(fixture.service.acquire("holder", "holder", "bootstrap", null, MOUNT_CLAIM));
            RuntimeSessionRecord saved = fixture.sessionRepository.findById(WORKSPACE_SCOPE, "holder");
            String digest = "sha256:" + "b".repeat(64);
            fixture.executionRepository.findOrCreate(new ToolExecutionRecord(
                    "bg-process", "idem-bg-process", saved.getBindingId(), saved.getRuntimeGeneration(),
                    "holder", "holder", "prompt", "call", digest,
                    Map.of("sessionId", "holder", "promptId", "prompt", "callId", "call",
                            "argsDigest", digest, "processOf", "bg", "kind", "shell"),
                    ToolExecutionRecord.State.PREPARED, null, null,
                    0L, false, null, null, 0L, 0L, null));

            assertFalse(join(fixture.service.reclaimParkedMcp(saved.getBindingId(),
                    saved.getRuntimeGeneration(), "holder", () -> true)));
            assertEquals(0, fixture.transport.reclaimMcpCalls.get());
            assertEquals(0, fixture.transport.releaseMountCalls.get());
            assertEquals(RuntimeSessionRecord.State.READY,
                    fixture.sessionRepository.findById(WORKSPACE_SCOPE, "holder").getState());
            // The ordinary handback refuses for the same live work, so the
            // mount stays with the run that still needs it.
            // 同じ処理が動いているときは通常の返却も拒否し、まだマウントを必要とする実行に保持させる。
            assertEquals("runtime_session_busy", failure(fixture.service.releaseMount(
                    "holder", "holder", MOUNT_CLAIM, null)).getCode());
        }
    }

    // Without the observation capability nothing else settles a background
    // row whose run already ended, so reclamation's own observe-only sweep
    // must settle it before the live-work refusal is decided.
    // 観測機能がなければ、すでに終了したバックグラウンド実行の行を確定するものは他にない。
    // 稼働中の処理による拒否を判定する前に、回収自身の観測専用の走査でそれらを確定する必要がある。
    @Test
    void reclamationSettlesAnExitedBackgroundProcessBeforeReclaiming() throws Exception {
        String payload = "{\"toolName\":\"run_shell_command\",\"input\":{\"command\":\"pwd\",\"is_background\":true}}";
        String digest = "sha256:" + HexFormat.of().formatHex(
                MessageDigest.getInstance("SHA-256").digest(payload.getBytes(StandardCharsets.UTF_8)));
        Map<String, Object> detachedCapture = new LinkedHashMap<>();
        detachedCapture.put("captureStatus", "detached");
        detachedCapture.put("captureReason", null);
        detachedCapture.put("manifest", null);
        detachedCapture.put("previewTruncated", false);
        detachedCapture.put("deliveryStatus", "pending");
        Map<String, Object> detachedResult = new LinkedHashMap<>();
        detachedResult.put("executionStatus", "success");
        detachedResult.put("responseParts", java.util.List.of(Map.of("text", "started")));
        detachedResult.put("capture", detachedCapture);
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE, captureVerifier())) {
            join(fixture.service.acquire("holder", "holder", "bootstrap", null, MOUNT_CLAIM));
            Map<String, Object> reference = Map.of("sessionId", "holder", "promptId", "prompt",
                    "callId", "call", "argsDigest", "sha256:" + "a".repeat(64));
            fixture.transport.executeV3Result = CompletableFuture.completedFuture(
                    Map.of("state", "prepared"));
            fixture.transport.statusResult = CompletableFuture.completedFuture(
                    Map.of("state", "settled", "result", detachedResult));
            ToolExecutionRecord prepared = join(fixture.service.prepareExecution(
                    "holder", "holder", "key", reference, digest, "pub-1"));
            join(fixture.service.startExecution("holder", "holder",
                    prepared.getExecutionCallId(), payload, "pub-1", "token"));
            awaitExecution(fixture.executionRepository, prepared.getExecutionCallId(),
                    ToolExecutionRecord.State.SETTLED);
            awaitExecution(fixture.executionRepository, prepared.getExecutionCallId() + ":process",
                    ToolExecutionRecord.State.PREPARED);
            Map<String, Object> exitedAnswer = new LinkedHashMap<>();
            exitedAnswer.put("operationId", "call");
            exitedAnswer.put("state", "exited");
            Map<String, Object> evidence = new LinkedHashMap<>();
            evidence.put("exitCode", 0);
            evidence.put("exitSignal", null);
            exitedAnswer.put("evidence", evidence);
            fixture.transport.controlResult = CompletableFuture.completedFuture(exitedAnswer);
            RuntimeSessionRecord saved = fixture.sessionRepository.findById(WORKSPACE_SCOPE, "holder");

            assertTrue(join(fixture.service.reclaimParkedMcp(saved.getBindingId(),
                    saved.getRuntimeGeneration(), "holder", () -> true)));
            assertEquals(ToolExecutionRecord.State.SETTLED, fixture.executionRepository
                    .findByExecutionCallId(prepared.getExecutionCallId() + ":process").getState());
            assertEquals(1, fixture.transport.reclaimMcpCalls.get());
            assertEquals(1, fixture.transport.releaseMountCalls.get());
        }
    }

    @Test
    void reclamationSkipsAnOwnerOfAnotherGeneration() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            join(fixture.service.acquire("holder", "holder", "bootstrap", null, MOUNT_CLAIM));
            RuntimeSessionRecord saved = fixture.sessionRepository.findById(WORKSPACE_SCOPE, "holder");
            assertFalse(join(fixture.service.reclaimParkedMcp(saved.getBindingId(),
                    saved.getRuntimeGeneration() + 1, "holder", () -> true)));
            assertEquals(0, fixture.transport.reclaimMcpCalls.get());
        }
    }

    // 【補足】mcpParkable は「このセッションの MCP サーバーを一時停止（park）して後で回収できる」と外部に
    // 知らせてよいかの判定。enableMcpParking() を呼ぶ前は常に false、呼んだ後も管理対象のローカルストレージ
    // （WorkspaceExecutionProfile.CAPABILITY_DIGEST を持つスコープ）でなければ false になることを 2 件で確かめる。
    @Test
    void advertisesParkingOnlyOnceEnabledAndOnlyForManagedStorage() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            join(fixture.service.acquire("holder", "holder", "bootstrap", null, MOUNT_CLAIM));
            RuntimeSessionRecord saved = fixture.sessionRepository.findById(WORKSPACE_SCOPE, "holder");
            assertFalse(fixture.service.mcpParkable(saved));
            fixture.service.enableMcpParking();
            assertFalse(fixture.service.mcpParkable(saved));
        }
    }

    @Test
    void advertisesParkingForManagedLocalStorageButNeverExternalStorage() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            fixture.service.enableMcpParking();
            RuntimeScope scope = new RuntimeScope("tenant-m", "workspace-m", "1", "/workspace",
                    WorkspaceExecutionProfile.CAPABILITY_DIGEST, "session");
            RuntimeBindingRecord local = fixture.bindingRepository.findOrCreate(
                    new RuntimeProvisionRequest(scope, "harness-1", "test-supervisor", "storage-a"));
            RuntimeBindingRecord external = fixture.bindingRepository.findOrCreate(new RuntimeProvisionRequest(scope,
                    "harness-2", com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.EXTERNAL_WORKSPACE,
                    scope.getWorkspaceId()));
            for (RuntimeBindingRecord binding : List.of(local, external)) {
                RuntimeSessionRecord record = new RuntimeSessionRecord(
                        new RuntimeSession("harness", "runtime", "bootstrap", scope), binding.getBindingId(),
                        binding.getGeneration(), RuntimeSessionRecord.State.READY, 0, START);
                assertEquals(binding == local, fixture.service.mcpParkable(record));
            }
        }
    }

    @Test
    void mountReleaseRefusesAClaimALaterAcquireSuperseded() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            join(fixture.service.acquire("holder", "holder", "bootstrap", null, MOUNT_CLAIM));
            // A re-drive acquires the same identity again: the blocked
            // turn's handback, still owed, must never free the live mount.
            // 再駆動が同じ識別情報を取り直した後、保留されていたブロック済みターンの返却で稼働中のマウント
            // を解放してはならない。
            join(fixture.service.acquire("holder", "holder", "bootstrap", null, "re-drive"));
            RuntimeBrokerException stale = failure(
                    fixture.service.releaseMount("holder", "holder", MOUNT_CLAIM, null));
            assertEquals("runtime_session_conflict", stale.getCode());
            assertEquals(0, fixture.transport.releaseMountCalls.get());
            assertTrue(join(fixture.service.releaseMount("holder", "holder", "re-drive", null)));
            assertEquals(1, fixture.transport.releaseMountCalls.get());
        }
    }

    @Test
    void mountReleaseHonorsTheLifecycleFence() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            join(fixture.service.acquire("holder", "holder", "bootstrap", null, MOUNT_CLAIM));
            // A lifecycle operation's own release drains the Session; a
            // handback inside its window answers like the sibling release.
            // ライフサイクル操作自身が行う解放ではセッションをドレインする。その操作の期間内にマウント返却
            // を求められた場合は、対応する解放と同じ応答を返す。
            RuntimeBrokerException closed = failure(fixture.service.releaseMount(
                    "holder", "holder", MOUNT_CLAIM, new RuntimeLifecycleAuthority("operation", 1)));
            assertEquals("runtime_admission_closed", closed.getCode());
            assertEquals(0, fixture.transport.releaseMountCalls.get());
        }
    }

    @Test
    void acquireClaimsAHandedBackMountAgain() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            join(fixture.service.acquire("holder", "holder", "bootstrap", null, MOUNT_CLAIM));
            assertTrue(join(fixture.service.releaseMount("holder", "holder", MOUNT_CLAIM, null)));
            int before = fixture.transport.reclaimMountCalls.get();
            join(fixture.service.acquire("holder", "holder", "bootstrap", null, "re-drive"));
            assertEquals(before + 1, fixture.transport.reclaimMountCalls.get());
        }
    }

    @Test
    void mountReleaseCarriesTheTransportAnswer() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            join(fixture.service.acquire("holder", "holder", "bootstrap", null, MOUNT_CLAIM));
            fixture.transport.releaseMountResult = CompletableFuture.failedFuture(
                    new RuntimeBrokerException(503, "workspace_unavailable", "Workspace is unavailable", true));
            assertEquals("workspace_unavailable", failure(
                    fixture.service.releaseMount("holder", "holder", MOUNT_CLAIM, null)).getCode());
            fixture.transport.releaseMountResult = CompletableFuture.completedFuture(false);
            assertFalse(join(fixture.service.releaseMount("holder", "holder", MOUNT_CLAIM, null)));
            assertEquals(RuntimeSessionRecord.State.READY,
                    fixture.sessionRepository.findById(WORKSPACE_SCOPE, "holder").getState());
        }
    }

    @Test
    void mountReleaseRefusesACrossedHarnessAndAColdSession() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            join(fixture.service.acquire("holder", "holder", "bootstrap", null, MOUNT_CLAIM));
            RuntimeBrokerException crossed = failure(
                    fixture.service.releaseMount("other", "holder", MOUNT_CLAIM, null));
            assertEquals("runtime_session_conflict", crossed.getCode());
            RuntimeBrokerException cold = failure(
                    fixture.service.releaseMount("holder", "stranger", MOUNT_CLAIM, null));
            assertEquals("runtime_reconciliation_required", cold.getCode());
            assertEquals(0, fixture.transport.releaseMountCalls.get());
        }
    }

    @Test
    void mountReleaseStaysBusyWhileAnExecutionIsUnsettled() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            join(fixture.service.acquire("holder", "holder", "bootstrap", null, MOUNT_CLAIM));
            fixture.transport.executeResult = new CompletableFuture<>();
            join(fixture.service.createExecution("holder", "holder",
                    "idempotency", reference("holder", "digest")));
            // The fleet's freeze while anything is unproven: the narrow
            // handback refuses instead of clearing an exclusion live work
            // still needs.
            // 回復担当は未確認のものがある間は状態を固定する。対象をマウントだけに絞った返却でも、
            // 稼働中の処理が必要とする排他を解除せず拒否する。
            RuntimeBrokerException busy = failure(
                    fixture.service.releaseMount("holder", "holder", MOUNT_CLAIM, null));
            assertEquals("runtime_session_busy", busy.getCode());
            assertEquals(0, fixture.transport.releaseMountCalls.get());
        }
    }

    @Test
    void mountReleaseStaysBusyWhileAControlIsInFlight() throws Exception {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            join(fixture.service.acquire("holder", "holder", "bootstrap", null, MOUNT_CLAIM));
            fixture.transport.controlEntered = new CountDownLatch(1);
            fixture.transport.continueControl = new CountDownLatch(1);
            CompletableFuture<Object> control = CompletableFuture.supplyAsync(
                    () -> join(fixture.service.control("holder", "holder",
                            Map.of("kind", "manifest"))));
            assertTrue(fixture.transport.controlEntered.await(2,
                    TimeUnit.SECONDS));
            try {
                RuntimeBrokerException busy = failure(
                        fixture.service.releaseMount("holder", "holder", MOUNT_CLAIM, null));
                assertEquals("runtime_session_busy", busy.getCode());
                assertEquals(0, fixture.transport.releaseMountCalls.get());
            } finally {
                fixture.transport.continueControl.countDown();
            }
            join(control);
        }
    }

    @Test
    void mountReleaseStaysBusyBehindASettledExecutionWhoseBackgroundProcessStillRuns()
            throws Exception {
        String payload = "{\"toolName\":\"run_shell_command\",\"input\":{\"command\":\"pwd\",\"is_background\":true}}";
        String digest = "sha256:" + HexFormat.of().formatHex(
                MessageDigest.getInstance("SHA-256").digest(payload.getBytes(StandardCharsets.UTF_8)));
        Map<String, Object> detachedCapture = new LinkedHashMap<>();
        detachedCapture.put("captureStatus", "detached");
        detachedCapture.put("captureReason", null);
        detachedCapture.put("manifest", null);
        detachedCapture.put("previewTruncated", false);
        detachedCapture.put("deliveryStatus", "pending");
        Map<String, Object> detachedResult = new LinkedHashMap<>();
        detachedResult.put("executionStatus", "success");
        detachedResult.put("responseParts",
                java.util.List.of(Map.of("text", "started")));
        detachedResult.put("capture", detachedCapture);
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE, captureVerifier())) {
            join(fixture.service.acquire("holder", "holder", "bootstrap", null, MOUNT_CLAIM));
            Map<String, Object> reference = Map.of("sessionId", "holder",
                    "promptId", "prompt", "callId", "call", "argsDigest",
                    "sha256:" + "a".repeat(64));
            fixture.transport.executeV3Result = CompletableFuture
                    .completedFuture(Map.of("state", "prepared"));
            fixture.transport.statusResult = CompletableFuture
                    .completedFuture(
                            Map.of("state", "settled", "result", detachedResult));
            ToolExecutionRecord prepared = join(fixture.service.prepareExecution(
                    "holder", "holder", "key", reference, digest, "pub-1"));
            join(fixture.service.startExecution("holder", "holder",
                    prepared.getExecutionCallId(), payload, "pub-1", "token"));
            ToolExecutionRecord settled = awaitExecution(
                    fixture.executionRepository,
                    prepared.getExecutionCallId(),
                    ToolExecutionRecord.State.SETTLED);
            assertEquals("detached",
                    ((Map<?, ?>) settled.getResult().get("capture"))
                            .get("captureStatus"));
            // The main row settles on the detached evidence; the process
            // row it admitted stays active — the observe-only sweep stops
            // nothing and cannot prove its exit, so the un-excluded re-read
            // keeps the mount, unlike the drain's excluded set.
            // 主行は切り離し型の証拠で確定しても、同時に受け付けたプロセス行はアクティブなままである。
            // 観測専用の走査は何も停止せず、その終了も確認できない。そこでドレインの除外集合を使う場合と異
            // なり、除外を外して読み直すとマウントは保持される。
            assertTrue(fixture.executionRepository.hasActiveByRuntimeSession(
                    prepared.getBindingId(), prepared.getRuntimeGeneration(),
                    "holder"));
            RuntimeBrokerException busy = failure(
                    fixture.service.releaseMount("holder", "holder", MOUNT_CLAIM, null));
            assertEquals("runtime_session_busy", busy.getCode());
            assertEquals(0, fixture.transport.releaseMountCalls.get());
        }
    }

    @Test
    void mountReleaseRunsBehindACompleteCaptureWhoseDeliveryStaysPending()
            throws Exception {
        // The production shape of a finished foreground Shell: the stored
        // result keeps deliveryStatus "pending" forever (the commit lives in
        // the publication's admission outcome), yet both streams sealed, so
        // the writer is proven stopped and the mount goes back.
        // 完了したフォアグラウンド Shell の本番の記録形式。コミットの記録は公開の受付結果に入るため、
        // 保存結果の deliveryStatus は「pending」のままである。それでも両ストリームのシールが済んでいれ
        // ば書き込み元の終了が確認でき、マウントを返却する。
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE, captureVerifier())) {
            driveCapturedExecution(fixture, "complete", null);
            assertTrue(join(fixture.service.releaseMount("holder", "holder", MOUNT_CLAIM, null)));
            assertEquals(1, fixture.transport.releaseMountCalls.get());
        }
    }

    @Test
    void mountReleaseRefusesTerminallyBehindACaptureThatNeverProvedItsWriterStopped()
            throws Exception {
        assertUnprovenCaptureKeepsTheMount("partial", "producer_lost");
        assertUnprovenCaptureKeepsTheMount("unavailable", "storage_failed");
    }

    private RuntimePublicationVerifier captureVerifier() {
        return new RuntimePublicationVerifier() {
            @Override
            public RuntimePublicationGrant verify(ToolExecutionRecord execution,
                    String publicationId, String token) {
                return new RuntimePublicationGrant(publicationId, token,
                        "https://publisher.test",
                        Map.of("sessionKey", Map.of("tenantId", "tenant",
                                        "sessionId", "managed"),
                                "turnId", "prompt", "executionCallId",
                                execution.getExecutionCallId(),
                                "bindingGeneration", "1"));
            }

            @Override
            public Map<String, Object> receipt(ToolExecutionRecord execution) {
                throw new AssertionError("The mount gate never reads a receipt");
            }
        };
    }

    private void driveCapturedExecution(Fixture fixture, String captureStatus,
            String captureReason) throws Exception {
        String payload = "{\"toolName\":\"run_shell_command\",\"input\":{\"command\":\"pwd\"}}";
        String digest = "sha256:" + HexFormat.of().formatHex(
                MessageDigest.getInstance("SHA-256").digest(payload.getBytes(StandardCharsets.UTF_8)));
        Map<String, Object> capture = new LinkedHashMap<>();
        capture.put("captureStatus", captureStatus);
        capture.put("captureReason", captureReason);
        capture.put("manifest", Map.of("resourceId", "manifest"));
        capture.put("previewTruncated", false);
        capture.put("deliveryStatus", "pending");
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("executionStatus", "success");
        result.put("responseParts", java.util.List.of(Map.of("text", "done")));
        result.put("capture", capture);
        join(fixture.service.acquire("holder", "holder", "bootstrap", null, MOUNT_CLAIM));
        Map<String, Object> reference = Map.of("sessionId", "holder",
                "promptId", "prompt", "callId", "call", "argsDigest",
                "sha256:" + "a".repeat(64));
        ToolExecutionRecord prepared = join(fixture.service.prepareExecution(
                "holder", "holder", "key", reference, digest, "pub-1"));
        // A captured result settles through its publication's finish, not
        // the status poll; the gate only reads the settled row it leaves.
        // キャプチャ済みの結果は状態ポーリングではなく、公開の完了処理で確定する。ゲートはその処理が残
        // した確定済みの行だけを読む。
        ToolExecutionRecord claimed = fixture.executionRepository.claimDispatch(
                prepared.getExecutionCallId(), "dispatcher", Duration.ofMinutes(5));
        fixture.executionRepository.compareAndSet(claimed, claimed.withResult(result, 3,
                Instant.now()), "dispatcher", claimed.getDispatchGeneration());
    }

    private void assertUnprovenCaptureKeepsTheMount(String captureStatus,
            String captureReason) throws Exception {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE, captureVerifier())) {
            driveCapturedExecution(fixture, captureStatus, captureReason);
            // An escaped writer may still touch the Workspace: the
            // operator-recovery family fences it, and settled rows never
            // change, so the refusal is distinct from the retryable busy.
            // 管理を離れた書き込み元がなお Workspace を変更する可能性がある。運用者による回復経路がこの
            // Workspace をフェンスし、確定済みの行は変わらないため、再試行可能な使用中とは別の理由で拒否
            // する。
            RuntimeBrokerException unproven = failure(
                    fixture.service.releaseMount("holder", "holder", MOUNT_CLAIM, null));
            assertEquals("workspace_writer_unproven", unproven.getCode());
            assertEquals(409, unproven.getStatusCode());
            assertEquals(0, fixture.transport.releaseMountCalls.get());
        }
    }

    @Test
    void releaseMountFailsClosedOnATransportWithoutWorkspaceOwnership() {
        RuntimeTransport bare = new RuntimeTransport() {
            @Override
            public CompletionStage<Void> acquire(RuntimeLease lease,
                    RuntimeSession session) {
                throw new UnsupportedOperationException();
            }

            @Override
            public CompletionStage<Object> control(RuntimeLease lease,
                    RuntimeSession session, Map<String, Object> operation) {
                throw new UnsupportedOperationException();
            }

            @Override
            public CompletionStage<Map<String, Object>> execute(
                    RuntimeLease lease, RuntimeSession session,
                    Map<String, Object> reference) {
                throw new UnsupportedOperationException();
            }

            @Override
            public CompletionStage<Map<String, Object>> cancel(
                    RuntimeLease lease, RuntimeSession session,
                    Map<String, Object> reference) {
                throw new UnsupportedOperationException();
            }

            @Override
            public CompletionStage<Boolean> release(RuntimeLease lease,
                    RuntimeSession session) {
                throw new UnsupportedOperationException();
            }
        };
        // A non-Workspace transport can never vouch for a mount: answered
        // 501, so a `mountReleased: true` without a release is impossible.
        // Workspace 以外の通信層ではマウントの解放を証明できない。501 を返すため、実際の解放なしに
        // mountReleased: true を返すことはない。
        RuntimeBrokerException failure = failure(bare.releaseMount(null, null));
        assertEquals("workspace_mount_release_unsupported", failure.getCode());
    }

    // 【補足】Runtime への acquire が通信エラーで失敗しても、同じセッション ID で再試行すれば READY になれる
    // （失敗が恒久的な状態として残らない）ことを検証する。バインディングは使い回すので provision は 1 回のまま。
    @Test
    void failedAcquireCanRetryTheSameSessionIdentity() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            fixture.transport.acquireResult = CompletableFuture.failedFuture(
                    new IllegalStateException("connection lost"));

            RuntimeBrokerException failure = failure(
                    fixture.service.acquire("harness", "runtime",
                            "bootstrap"));
            assertEquals("runtime_session_acquire_failed",
                    failure.getCode());

            fixture.transport.acquireResult =
                    CompletableFuture.completedFuture(null);
            RuntimeSessionRecord ready = join(fixture.service.acquire(
                    "harness", "runtime", "bootstrap"));
            assertEquals(RuntimeSessionRecord.State.READY,
                    ready.getState());
            assertEquals(1, fixture.provisioner.calls.get());
            assertEquals(2, fixture.transport.acquireCalls.get());
        }
    }

    // 【補足】DB には READY と記録されているが、このプロセスが自分で用意したわけではないバインディング（別の
    // 所有者 "other-owner" が作った行）を warm で使おうとすると、本当に生きているか分からないので
    // runtime_reconciliation_required を返し、新たな provision もしないことを確かめる。
    @Test
    void persistedReadyBindingRequiresProcessLocalReconciliation() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            RuntimeProvisionRequest request = new RuntimeProvisionRequest(
                    WORKSPACE_SCOPE, null);
            RuntimeBindingRecord created =
                    fixture.bindingRepository.findOrCreate(request);
            RuntimeBindingRecord claimed = fixture.bindingRepository
                    .claimOperation(created.getBindingId(), "other-owner",
                            Duration.ofMinutes(1));
            fixture.bindingRepository.compareAndSet(claimed,
                    claimed.withState(RuntimeBindingRecord.State.READY,
                            lease(1), START));

            RuntimeBrokerException error = failure(
                    fixture.service.warm("harness"));

            assertEquals("runtime_reconciliation_required",
                    error.getCode());
            assertEquals(0, fixture.provisioner.calls.get());
        }
    }

    // 【補足】ここからツール実行（ToolExecutionRecord）の作成と冪等性の検証。createExecution は
    // 「台帳行の作成 → ディスパッチ操作権の取得 → Runtime へ execute」を一度に行う。同じ冪等キー
    // （idempotency key）で 2 回呼んでも Runtime への execute は 1 回だけで、2 回目は最初の行をそのまま返す。
    // これがないと、Harness 側のリトライでツール（例: シェルコマンド）が二重に実行されてしまう。
    @Test
    void duplicateExecutionDispatchesOnceAndReturnsOriginalRecord() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            join(fixture.service.acquire("harness", "runtime",
                    "bootstrap"));
            Map<String, Object> reference = reference("runtime", "digest");

            ToolExecutionRecord first = join(
                    fixture.service.createExecution("harness", "runtime",
                            "idempotency", reference));
            ToolExecutionRecord second = join(
                    fixture.service.createExecution("harness", "runtime",
                            "idempotency", reference));

            assertEquals(first.getExecutionCallId(),
                    second.getExecutionCallId());
            assertEquals(ToolExecutionRecord.State.SETTLED,
                    second.getState());
            assertEquals("success", second.getExecutionStatus());
            assertEquals(1, fixture.transport.executeCalls.get());
            assertEquals(reference, fixture.transport.lastReference);
        }
    }

    // 【補足】プロバイダー経由の実行は 2 段階: prepareExecution で台帳行を PREPARED として予約するだけ（Runtime
    // には何も送らない）、startExecution で初めて execute する。予約の重複・開始の重複のどちらでも execute は
    // 1 回だけで、プロバイダー用の参照（providerReference）を createExecution に流用すると
    // runtime_reference_invalid で拒否されることも確かめる。
    @Test
    void reservesProviderReferencesWithoutEffectsAndStartsTheOriginalOnce() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            join(fixture.service.acquire("harness", PROVIDER_SESSION, "bootstrap"));
            Map<String, Object> reference = providerReference();
            ToolExecutionRecord first = join(fixture.service.prepareExecution(
                    "harness", PROVIDER_SESSION, "key", reference));
            ToolExecutionRecord duplicate = join(fixture.service.prepareExecution(
                    "harness", PROVIDER_SESSION, "key", reference));
            assertEquals(first.getExecutionCallId(), duplicate.getExecutionCallId());
            assertEquals(ToolExecutionRecord.State.PREPARED, duplicate.getState());
            assertEquals(reference, duplicate.getReference());
            assertEquals(0, fixture.transport.executeCalls.get());
            assertEquals("runtime_reference_invalid", failure(fixture.service.createExecution(
                    "harness", PROVIDER_SESSION, "key", reference)).getCode());
            ToolExecutionRecord started = join(fixture.service.startExecution(
                    "harness", PROVIDER_SESSION, first.getExecutionCallId()));
            join(fixture.service.startExecution("harness", PROVIDER_SESSION, first.getExecutionCallId()));
            join(fixture.service.prepareExecution("harness", PROVIDER_SESSION, "key", reference));
            assertEquals(ToolExecutionRecord.State.SETTLED, started.getState());
            assertEquals(1, fixture.transport.executeCalls.get());
            assertEquals(reference, fixture.transport.lastReference);
        }
    }

    @Test
    void providerStartNeverReplaysAnUnknownExecution() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            join(fixture.service.acquire("harness", PROVIDER_SESSION, "bootstrap"));
            fixture.transport.executeResult = CompletableFuture.failedFuture(
                    new IllegalStateException("lost response"));
            ToolExecutionRecord prepared = join(fixture.service.prepareExecution(
                    "harness", PROVIDER_SESSION, "key", providerReference()));
            ToolExecutionRecord unknown = join(fixture.service.startExecution(
                    "harness", PROVIDER_SESSION, prepared.getExecutionCallId()));
            assertEquals(ToolExecutionRecord.State.UNKNOWN, unknown.getState());
            join(fixture.service.startExecution("harness", PROVIDER_SESSION, prepared.getExecutionCallId()));
            assertEquals(1, fixture.transport.executeCalls.get());
        }
    }

    // 【補足】PREPARED（未開始）のプロバイダー実行をキャンセルする流れの検証。手順:
    //   1. cancelExecution を投げると、ワーカーの応答待ちの間はセッションの release が runtime_session_busy になり、
    //      startExecution しても execute は呼ばれない（キャンセル意図が先に記録されている）。
    //   2. ワーカーへのキャンセルが通信失敗なら runtime_execution_cancel_failed（同時に来た 2 本目も同じ結果）。
    //   3. 再試行でワーカーが settled/cancelled を返すと確定し、以後は release でき、cancel/get/prepare のどれを
    //      呼んでも保存済みの受領記録（receipt）を返すだけでワーカーには問い合わせない（cancelCalls が 3 のまま）。
    @Test
    void preparedProviderCancellationClosesWorkerAdmissionBeforeRelease() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            join(fixture.service.acquire("harness", PROVIDER_SESSION, "bootstrap"));
            ToolExecutionRecord prepared = join(fixture.service.prepareExecution(
                    "harness", PROVIDER_SESSION, "key", providerReference()));
            fixture.transport.cancelResult = new CompletableFuture<>();
            CompletionStage<ToolExecutionRecord> cancellation = fixture.service.cancelExecution(
                    "harness", PROVIDER_SESSION, prepared.getExecutionCallId());
            CompletionStage<ToolExecutionRecord> repeated = fixture.service.cancelExecution(
                    "harness", PROVIDER_SESSION, prepared.getExecutionCallId());
            assertFalse(repeated.toCompletableFuture().isDone());
            assertEquals("runtime_session_busy", failure(fixture.service.release(
                    "harness", PROVIDER_SESSION)).getCode());
            join(fixture.service.startExecution("harness", PROVIDER_SESSION, prepared.getExecutionCallId()));
            assertEquals(0, fixture.transport.executeCalls.get());
            fixture.transport.cancelResult.completeExceptionally(new IllegalStateException("lost cancel"));
            assertEquals("runtime_execution_cancel_failed", failure(cancellation).getCode());
            assertEquals("runtime_execution_cancel_failed", failure(repeated).getCode());
            fixture.transport.cancelResult = CompletableFuture.completedFuture(Map.of(
                    "state", "settled", "result", Map.of("executionStatus", "cancelled")));
            ToolExecutionRecord cancelled = join(fixture.service.cancelExecution(
                    "harness", PROVIDER_SESSION, prepared.getExecutionCallId()));
            assertEquals("cancelled", cancelled.getExecutionStatus());
            assertEquals(3, fixture.transport.cancelCalls.get());
            assertTrue(join(fixture.service.release("harness", PROVIDER_SESSION)));
            assertUnchanged(cancelled, join(fixture.service.cancelExecution(
                    "harness", PROVIDER_SESSION, prepared.getExecutionCallId())));
            assertUnchanged(cancelled, join(fixture.service.getExecution(
                    "harness", PROVIDER_SESSION, prepared.getExecutionCallId())));
            assertUnchanged(cancelled, join(fixture.service.prepareExecution(
                    "harness", PROVIDER_SESSION, "key", providerReference())));
            assertEquals(3, fixture.transport.cancelCalls.get());
        }
    }

    // 【補足】ここから「確定済み（terminal）のプロバイダー実行をキャンセルしたとき、どこまで受領記録だけで答えて
    // よいか」の検証群。RuntimeRecoveryContract.Fixture で LOST（ワーカー消失）や RELEASING などの状態を作り、
    // 新しい RuntimeBrokerService（= Broker プロセスの再起動を模す）から cancelExecution/getExecution を呼ぶ。
    // 基本方針は「ワーカーに聞ける可能性があるうちは引き継ぎ（adoption）を求めて 503 を返し、もう聞けないと
    // 証明できたら保存済みの受領記録で答える」。保存された所有関係（バインディング・世代・Harness）が現在の
    // セッションと食い違う受領記録は使わない。この最初のテストでは resolver が呼ばれたら AssertionError を投げる
    // ようにして、保存済みの所有関係だけで判断し現在のスコープを解決しないことを確かめている。
    @Test
    void abandonedProviderReceiptsKeepTheirSavedOwnershipAfterRestartAndRelease() {
        var source = newDataSource("broker-recovery");
        var bindings = new JdbcRuntimeBindingRepository(source,
                new AesGcmSecretProtector("test", new byte[32]));
        var sessions = new JdbcRuntimeSessionRepository(source);
        var executions = new JdbcToolExecutionRepository(source);
        var recovery = new RuntimeRecoveryContract.Fixture(bindings, sessions, executions,
                "provider-terminal", PROVIDER_SESSION);
        String harness = recovery.session.getSession().getHarnessSessionId();
        Map<String, Object> reference = providerReference();
        var prepared = bindings.admitExecution(sessions, executions,
                ToolExecutionRecord.prepared("provider-call", "provider-key", recovery.binding.getBindingId(),
                        recovery.binding.getGeneration(), harness, PROVIDER_SESSION,
                        (String) reference.get("promptId"), (String) reference.get("callId"),
                        (String) reference.get("argsDigest"), reference));
        RuntimeBindingRecord lost = recovery.lose(false);
        bindings.recoverLost(sessions, executions, lost);
        var transport = new FakeTransport();
        try (var service = new RuntimeBrokerService(
                ignored -> { throw new AssertionError("Saved ownership must not resolve current scope"); },
                new StaticRuntimeProvisioner(recovery.binding.getLease()), transport, bindings, sessions, executions,
                "restarted", Duration.ofSeconds(10), Duration.ofSeconds(10))) {
            for (boolean released : new boolean[] {false, true}) {
                if (released) {
                    var proof = bindings.compareAndSet(lost, lost.withRecoveryEvidence(null,
                            RuntimeRecoveryContract.evidence(lost, RuntimeRecoveryEvidence.Fact.WRITERS_STOPPED),
                            Instant.now()));
                    bindings.recoverLost(sessions, executions, proof);
                }
                ToolExecutionRecord receipt = join(service.prepareExecution(
                        harness, PROVIDER_SESSION, prepared.getIdempotencyKey(), reference));
                assertEquals(ToolExecutionRecord.State.ABANDONED, receipt.getState());
                assertEquals(reference, receipt.getReference());
                assertUnchanged(receipt, join(service.getExecution(harness, PROVIDER_SESSION, receipt.getExecutionCallId())));
                assertUnchanged(receipt, join(service.cancelExecution(harness, PROVIDER_SESSION, receipt.getExecutionCallId())));
                assertEquals("runtime_execution_conflict", failure(service.prepareExecution(
                        "other-harness", PROVIDER_SESSION, prepared.getIdempotencyKey(), reference)).getCode());
                var changed = new HashMap<>(reference);
                changed.put("invocationId", "another-invocation");
                assertEquals("runtime_idempotency_conflict", failure(service.prepareExecution(
                        harness, PROVIDER_SESSION, prepared.getIdempotencyKey(), changed)).getCode());
            }
            assertEquals(0, transport.acquireCalls.get());
            assertEquals(0, transport.executeCalls.get());
            assertEquals(0, transport.cancelCalls.get());
        }
    }

    @Test
    void terminalProviderCancellationAnswersFromTheReceiptWhenTheSessionCannotAnswer() {
        var source = newDataSource("broker-recovery");
        var bindings = new JdbcRuntimeBindingRepository(source,
                new AesGcmSecretProtector("test", new byte[32]));
        var sessions = new JdbcRuntimeSessionRepository(source);
        var executions = new JdbcToolExecutionRepository(source);
        var recovery = new RuntimeRecoveryContract.Fixture(bindings, sessions, executions,
                "provider-terminal-cancel", PROVIDER_SESSION);
        String harness = recovery.session.getSession().getHarnessSessionId();
        Map<String, Object> reference = providerReference();
        var prepared = bindings.admitExecution(sessions, executions,
                ToolExecutionRecord.prepared("provider-call", "provider-key", recovery.binding.getBindingId(),
                        recovery.binding.getGeneration(), harness, PROVIDER_SESSION,
                        (String) reference.get("promptId"), (String) reference.get("callId"),
                        (String) reference.get("argsDigest"), reference));
        ToolExecutionRecord settled = executions.requestCancel(
                prepared.getExecutionCallId(), prepared.getVersion());
        assertEquals(ToolExecutionRecord.State.SETTLED, settled.getState());
        assertTrue(settled.isCancelRequested());
        // A Session the Broker is releasing cannot be re-driven for fresh
        // worker evidence; the terminal receipt must stand alone.
        // Broker が解放中のセッションは新しいワーカーの証拠を得るために再駆動できないので、終端の受領
        // 記録だけで結果を判断する。
        sessions.compareAndSet(recovery.session, recovery.session.withState(
                RuntimeSessionRecord.State.RELEASING, Instant.now()));
        var transport = new FakeTransport();
        try (var service = new RuntimeBrokerService(
                ignored -> { throw new AssertionError("Saved ownership must not resolve current scope"); },
                new StaticRuntimeProvisioner(recovery.binding.getLease()), transport, bindings, sessions, executions,
                "restarted", Duration.ofSeconds(10), Duration.ofSeconds(10))) {
            assertUnchanged(settled, join(service.cancelExecution(
                    harness, PROVIDER_SESSION, settled.getExecutionCallId())));
            assertUnchanged(settled, join(service.cancelExecution(
                    harness, PROVIDER_SESSION, settled.getExecutionCallId())));
            assertUnchanged(settled, join(service.getExecution(
                    harness, PROVIDER_SESSION, settled.getExecutionCallId())));
            assertEquals(0, transport.cancelCalls.get());
        }
    }

    @Test
    void terminalProviderCancellationAsksForAdoptionUntilItsGenerationCannotAnswer() {
        var source = newDataSource("broker-recovery");
        var bindings = new JdbcRuntimeBindingRepository(source,
                new AesGcmSecretProtector("test", new byte[32]));
        var sessions = new JdbcRuntimeSessionRepository(source);
        var executions = new JdbcToolExecutionRepository(source);
        var recovery = new RuntimeRecoveryContract.Fixture(bindings, sessions, executions,
                "provider-terminal-cancel-restart", PROVIDER_SESSION);
        String harness = recovery.session.getSession().getHarnessSessionId();
        Map<String, Object> reference = providerReference();
        var prepared = bindings.admitExecution(sessions, executions,
                ToolExecutionRecord.prepared("provider-call", "provider-key", recovery.binding.getBindingId(),
                        recovery.binding.getGeneration(), harness, PROVIDER_SESSION,
                        (String) reference.get("promptId"), (String) reference.get("callId"),
                        (String) reference.get("argsDigest"), reference));
        // Persisted before the worker heard of it, as when the process
        // dies between the two.
        // 永続化とワーカーへの通知の間にプロセスが終了した場合と同様に、ワーカーが知る前に永続化済みで
        // ある。
        ToolExecutionRecord settled = executions.requestCancel(
                prepared.getExecutionCallId(), prepared.getVersion());
        assertEquals("cancelled", settled.getExecutionStatus());
        // A replaced Broker process finds the stored Session still READY and
        // holds no live Session to ask the worker with.
        // 交代後の Broker プロセスからは保存済みセッションがまだ READY に見えるが、ワーカーに
        // 問い合わせるための稼働中セッションは保持していない。
        assertEquals(RuntimeSessionRecord.State.READY,
                sessions.findById(recovery.binding.getRequest().getScope(), PROVIDER_SESSION).getState());
        var transport = new FakeTransport();
        try (var service = new RuntimeBrokerService(
                ignored -> { throw new AssertionError("Saved ownership must not resolve current scope"); },
                new StaticRuntimeProvisioner(recovery.binding.getLease()), transport, bindings, sessions, executions,
                "restarted", Duration.ofSeconds(10), Duration.ofSeconds(10))) {
            // The worker may still hold the preparation: adopt, then retry.
            // ワーカーがまだ準備状態を保持している可能性がある。引き継いでから再試行する。
            RuntimeBrokerException adopt = failure(service.cancelExecution(
                    harness, PROVIDER_SESSION, settled.getExecutionCallId()));
            assertEquals(503, adopt.getStatusCode());
            assertEquals("runtime_reconciliation_required", adopt.getCode());
            assertTrue(adopt.isRetryable());
            assertUnchanged(settled, join(service.getExecution(
                    harness, PROVIDER_SESSION, settled.getExecutionCallId())));
            // Once that generation can no longer answer, the receipt stands.
            // その世代が応答できなくなった時点で、受領記録だけで結果を判断する。
            recovery.lose(false);
            assertUnchanged(settled, join(service.cancelExecution(
                    harness, PROVIDER_SESSION, settled.getExecutionCallId())));
            assertEquals(0, transport.cancelCalls.get());
        }
    }

    @Test
    void terminalProviderCancellationRefusesAReceiptWhoseSavedOwnershipDiffers() {
        var source = newDataSource("broker-recovery");
        var bindings = new JdbcRuntimeBindingRepository(source,
                new AesGcmSecretProtector("test", new byte[32]));
        var sessions = new JdbcRuntimeSessionRepository(source);
        var executions = new JdbcToolExecutionRepository(source);
        var recovery = new RuntimeRecoveryContract.Fixture(bindings, sessions, executions,
                "provider-terminal-cancel-foreign", PROVIDER_SESSION);
        String harness = recovery.session.getSession().getHarnessSessionId();
        Map<String, Object> reference = providerReference();
        // Saved against another generation of the binding than its Session's.
        // セッションとは異なる世代のバインディングに対応付けて保存された。
        ToolExecutionRecord prepared = executions.findOrCreate(ToolExecutionRecord.prepared(
                "provider-call", "provider-key", recovery.binding.getBindingId(),
                recovery.binding.getGeneration() + 1, harness, PROVIDER_SESSION,
                (String) reference.get("promptId"), (String) reference.get("callId"),
                (String) reference.get("argsDigest"), reference));
        ToolExecutionRecord settled = executions.requestCancel(
                prepared.getExecutionCallId(), prepared.getVersion());
        assertTrue(settled.isTerminal());
        // The Session is releasing, where a receipt it owns would stand alone.
        // セッションは解放中で、自分が所有する受領記録なら単独で結果の根拠になる状態である。
        sessions.compareAndSet(recovery.session, recovery.session.withState(
                RuntimeSessionRecord.State.RELEASING, Instant.now()));
        var transport = new FakeTransport();
        try (var service = new RuntimeBrokerService(
                ignored -> { throw new AssertionError("Saved ownership must not resolve current scope"); },
                new StaticRuntimeProvisioner(recovery.binding.getLease()), transport, bindings, sessions, executions,
                "restarted", Duration.ofSeconds(10), Duration.ofSeconds(10))) {
            RuntimeBrokerException conflict = failure(service.cancelExecution(
                    harness, PROVIDER_SESSION, settled.getExecutionCallId()));
            assertEquals(409, conflict.getStatusCode());
            assertEquals("runtime_execution_conflict", conflict.getCode());
            assertEquals(0, transport.cancelCalls.get());
        }
    }

    @Test
    void terminalProviderCancellationStandsOnceTheWorkerIsLost() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            join(fixture.service.acquire("harness", PROVIDER_SESSION, "bootstrap"));
            ToolExecutionRecord prepared = join(fixture.service.prepareExecution(
                    "harness", PROVIDER_SESSION, "key", providerReference()));
            fixture.transport.cancelResult = CompletableFuture.completedFuture(Map.of(
                    "state", "settled", "result", Map.of("executionStatus", "cancelled")));
            ToolExecutionRecord cancelled = join(fixture.service.cancelExecution(
                    "harness", PROVIDER_SESSION, prepared.getExecutionCallId()));
            assertEquals("cancelled", cancelled.getExecutionStatus());
            // The worker dies: this process still holds the Session, whose
            // record stays READY until recovery, but its binding is lost.
            // ワーカーが終了しても、このプロセスはセッションを保持し続ける。記録は回復まで READY
            // のままだが、バインディングは失われている。
            fixture.provisioner.usable = false;
            RuntimeBrokerException lost = failure(fixture.service.cancelExecution(
                    "harness", PROVIDER_SESSION, prepared.getExecutionCallId()));
            assertTrue(lost.isRetryable(), lost.getCode());
            assertEquals(RuntimeBindingRecord.State.LOST,
                    fixture.bindingRepository.findById(prepared.getBindingId()).getState());
            assertEquals(RuntimeSessionRecord.State.READY,
                    fixture.sessionRepository.findById(WORKSPACE_SCOPE, PROVIDER_SESSION).getState());
            for (int attempt = 0; attempt < 2; attempt++) {
                assertUnchanged(cancelled, join(fixture.service.cancelExecution(
                        "harness", PROVIDER_SESSION, prepared.getExecutionCallId())));
            }
            assertEquals(1, fixture.transport.cancelCalls.get());
        }
    }

    @Test
    void terminalProviderCancellationDoesNotWaitOnAnAcquireStillAdopting() {
        var source = newDataSource("broker-recovery");
        var bindings = new JdbcRuntimeBindingRepository(source,
                new AesGcmSecretProtector("test", new byte[32]));
        var sessions = new JdbcRuntimeSessionRepository(source);
        var executions = new JdbcToolExecutionRepository(source);
        var recovery = new RuntimeRecoveryContract.Fixture(bindings, sessions, executions,
                "provider-terminal-cancel-adopting", PROVIDER_SESSION);
        String harness = recovery.session.getSession().getHarnessSessionId();
        Map<String, Object> reference = providerReference();
        var prepared = bindings.admitExecution(sessions, executions,
                ToolExecutionRecord.prepared("provider-call", "provider-key", recovery.binding.getBindingId(),
                        recovery.binding.getGeneration(), harness, PROVIDER_SESSION,
                        (String) reference.get("promptId"), (String) reference.get("callId"),
                        (String) reference.get("argsDigest"), reference));
        ToolExecutionRecord settled = executions.requestCancel(
                prepared.getExecutionCallId(), prepared.getVersion());
        // A replaced Broker adopts the binding again; the adoption hangs.
        // 交代後の Broker がバインディングを再び引き継ごうとするが、その処理は完了しない。
        bindings.releaseOperation(recovery.binding.getBindingId(), "recovery",
                recovery.binding.getOperationGeneration());
        CompletableFuture<RuntimeObservation> adoption = new CompletableFuture<>();
        RuntimeProvisioner provisioner = new RuntimeProvisioner() {
            @Override
            public CompletionStage<RuntimeLease> provision(RuntimeProvisionRequest request) {
                return CompletableFuture.failedFuture(new AssertionError("no provision"));
            }

            @Override
            public String kind() {
                return "test-supervisor";
            }

            @Override
            public CompletionStage<RuntimeObservation> reconcile(RuntimeProvisionRequest request,
                    RuntimeProvisionSeed seed, RuntimeResourceHandle handle, RuntimeLease lastLease) {
                return adoption;
            }
        };
        var transport = new FakeTransport();
        RuntimeScope scope = recovery.binding.getRequest().getScope();
        try (var service = new RuntimeBrokerService(ignored -> CompletableFuture.completedFuture(scope),
                provisioner, transport, bindings, sessions, executions, "restarted",
                Duration.ofSeconds(10), Duration.ofSeconds(10))) {
            CompletableFuture<RuntimeSessionRecord> acquire = service.acquire(
                    harness, PROVIDER_SESSION, "bootstrap").toCompletableFuture();
            assertFalse(acquire.isDone());
            // Answered at once instead of borrowing the acquire's outcome.
            // 取得処理の結果を流用せず直ちに応答する。
            CompletableFuture<ToolExecutionRecord> cancel = service.cancelExecution(
                    harness, PROVIDER_SESSION, settled.getExecutionCallId()).toCompletableFuture();
            assertTrue(cancel.isDone());
            assertEquals("runtime_reconciliation_required", failure(cancel).getCode());
            adoption.completeExceptionally(new RuntimeBrokerException(409, "adoption_refused",
                    "adoption refused", false));
            assertThrows(CompletionException.class, acquire::join);
            assertEquals(0, transport.cancelCalls.get());
        }
    }

    @Test
    void terminalProviderCancellationReportsAnotherHarnessSessionAsAConflict() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            join(fixture.service.acquire("harness", PROVIDER_SESSION, "bootstrap"));
            ToolExecutionRecord prepared = join(fixture.service.prepareExecution(
                    "harness", PROVIDER_SESSION, "key", providerReference()));
            ToolExecutionRecord settled = fixture.executionRepository.requestCancel(
                    prepared.getExecutionCallId(), prepared.getVersion());
            try (RuntimeBrokerService restarted = restartedService(fixture)) {
                // Another scope reuses the Runtime Session id in this process.
                // このプロセスで別のスコープが同じ Runtime セッション ID を再利用する。
                fixture.resolver.result = CompletableFuture.completedFuture(SESSION_SCOPE);
                join(restarted.acquire("harness-b", PROVIDER_SESSION, "bootstrap"));
                fixture.resolver.result = CompletableFuture.completedFuture(WORKSPACE_SCOPE);
                // Acquiring again cannot help here, so this is no request for
                // adoption.
                // ここでは再取得しても解決できないため、引き継ぎ要求にはならない。
                RuntimeBrokerException conflict = failure(restarted.cancelExecution(
                        "harness", PROVIDER_SESSION, settled.getExecutionCallId()));
                assertEquals("runtime_session_conflict", conflict.getCode());
                assertFalse(conflict.isRetryable());
            }
            assertEquals(0, fixture.transport.cancelCalls.get());
        }
    }

    // 【補足】ここから数件はプロバイダー実行の入力検証と、PREPARED 行のキャンセルで「ワーカーの証拠」をどう扱うかの
    // 検証。キャンセルを確定できるのはワーカーが「未開始（not started）」や「cancelled で確定」と明示したときだけで、
    // unknown や success はキャンセル成功の証拠にならず runtime_execution_cancel_unconfirmed を返す。
    // また観測（observation）には期限があり、ワーカーが答えないまま待ち続けることはない。
    @Test
    void rejectsForeignOrPayloadBearingProviderReservationsAndControls() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            join(fixture.service.acquire("harness", PROVIDER_SESSION, "bootstrap"));
            Map<String, Object> reference = new HashMap<>(providerReference());
            reference.put("input", Map.of());
            RuntimeBrokerException reserveFailure = assertThrows(RuntimeBrokerException.class,
                    () -> fixture.service.prepareExecution(
                            "harness", PROVIDER_SESSION, "key", reference));
            assertEquals("runtime_reference_invalid", reserveFailure.getCode());
            assertNull(fixture.executionRepository.findByIdempotencyKey("key"));
            assertFalse(fixture.executionRepository.hasActiveByRuntimeSession(PROVIDER_SESSION));
            reference.remove("input");
            reference.put("sessionId", "other");
            RuntimeBrokerException controlFailure = assertThrows(RuntimeBrokerException.class,
                    () -> fixture.service.control(
                            "harness", PROVIDER_SESSION, Map.of("kind", "preflight", "reference", reference)));
            assertEquals("runtime_control_operation_invalid", controlFailure.getCode());
            assertNull(fixture.transport.lastControl);
            assertEquals(0, fixture.transport.executeCalls.get());
        }
    }

    @Test
    void rejectsANullValuedDeferredReferenceOnTheStageChannel() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            join(fixture.service.acquire("harness", PROVIDER_SESSION, "bootstrap"));
            Map<String, Object> reference = new HashMap<>();
            reference.put("sessionId", null);
            reference.put("promptId", "turn-1");
            reference.put("callId", "call-1");
            reference.put("argsDigest", "sha256:" + "a".repeat(64));
            // The rejection must arrive on the returned stage, not as a
            // synchronous throw escaping the method.
            // 拒否はメソッドから同期的に例外を投げるのではなく、返した非同期ステージを通して伝える必要が
            // ある。
            CompletionStage<ToolExecutionRecord> stage = fixture.service.prepareExecution(
                    "harness", PROVIDER_SESSION, "key", reference);
            assertEquals("runtime_reference_invalid", failure(stage).getCode());
            assertNull(fixture.executionRepository.findByIdempotencyKey("key"));
        }
    }

    @Test
    void reconcileSettlesAnUnknownProviderExecutionOnTerminalEvidence() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            join(fixture.service.acquire("harness", PROVIDER_SESSION, "bootstrap"));
            fixture.transport.executeResult = CompletableFuture.failedFuture(
                    new IllegalStateException("lost response"));
            ToolExecutionRecord prepared = join(fixture.service.prepareExecution(
                    "harness", PROVIDER_SESSION, "key", providerReference()));
            ToolExecutionRecord unknown = join(fixture.service.startExecution(
                    "harness", PROVIDER_SESSION, prepared.getExecutionCallId()));
            assertEquals(ToolExecutionRecord.State.UNKNOWN, unknown.getState());
            fixture.transport.statusResult = CompletableFuture.completedFuture(Map.of("state", "settled",
                    "result", Map.of("executionStatus", "success", "result", Map.of("llmContent", "done"))));
            ExecutionReconciliation reconciled = join(fixture.service.reconcileExecution(
                    "harness", PROVIDER_SESSION, unknown.getExecutionCallId()));
            assertEquals(ExecutionReconciliation.Outcome.RESOLVED, reconciled.getOutcome());
            assertEquals(ToolExecutionRecord.State.SETTLED, fixture.executionRepository
                    .findByExecutionCallId(unknown.getExecutionCallId()).getState());
            assertEquals(providerReference(), fixture.transport.lastReference);
            assertEquals(1, fixture.transport.statusCalls.get());
        }
    }

    @Test
    void preparedProviderCancellationRejectsUnknownOrSuccessfulEvidence() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            join(fixture.service.acquire("harness", PROVIDER_SESSION, "bootstrap"));
            ToolExecutionRecord prepared = join(fixture.service.prepareExecution(
                    "harness", PROVIDER_SESSION, "key", providerReference()));
            fixture.transport.cancelResult = CompletableFuture.completedFuture(Map.of("state", "unknown"));
            RuntimeBrokerException unknown = failure(fixture.service.cancelExecution(
                    "harness", PROVIDER_SESSION, prepared.getExecutionCallId()));
            assertEquals("runtime_execution_cancel_unconfirmed", unknown.getCode());
            assertFalse(unknown.isRetryable());
            fixture.transport.cancelResult = CompletableFuture.completedFuture(Map.of("state", "settled",
                    "result", Map.of("executionStatus", "success")));
            RuntimeBrokerException executed = failure(fixture.service.cancelExecution(
                    "harness", PROVIDER_SESSION, prepared.getExecutionCallId()));
            assertEquals("runtime_execution_cancel_unconfirmed", executed.getCode());
            assertFalse(executed.isRetryable());
            // Neither failed observation rewrote the cancelled receipt.
            // どちらの観測が失敗しても、キャンセル済みの受領記録は書き換わらなかった。
            assertEquals("cancelled", fixture.executionRepository
                    .findByExecutionCallId(prepared.getExecutionCallId()).getResult().get("executionStatus"));
            fixture.transport.cancelResult = CompletableFuture.completedFuture(Map.of("state", "settled",
                    "result", Map.of("executionStatus", "not_started")));
            assertEquals("cancelled", join(fixture.service.cancelExecution(
                    "harness", PROVIDER_SESSION, prepared.getExecutionCallId())).getExecutionStatus());
        }
    }

    @Test
    void repeatedPreparedProviderCancellationStaysUnconfirmedOnceTheWorkerForgotTheCall() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            join(fixture.service.acquire("harness", PROVIDER_SESSION, "bootstrap"));
            ToolExecutionRecord prepared = join(fixture.service.prepareExecution(
                    "harness", PROVIDER_SESSION, "key", providerReference()));
            fixture.transport.cancelResult = CompletableFuture.completedFuture(Map.of(
                    "state", "settled", "result", Map.of("executionStatus", "not_started")));
            ToolExecutionRecord cancelled = join(fixture.service.cancelExecution(
                    "harness", PROVIDER_SESSION, prepared.getExecutionCallId()));
            // The worker forgets settled calls when the next turn begins; its
            // unknown is no confirmation, on a repeat as on a first cancel.
            // ワーカーは次のターン開始時に確定済みの呼び出しを忘れる。初回も再度のキャンセルも、
            // ワーカーの unknown は確認の証拠にならない。
            fixture.transport.cancelResult = CompletableFuture.completedFuture(Map.of("state", "unknown"));
            RuntimeBrokerException unconfirmed = failure(fixture.service.cancelExecution(
                    "harness", PROVIDER_SESSION, prepared.getExecutionCallId()));
            assertEquals("runtime_execution_cancel_unconfirmed", unconfirmed.getCode());
            assertFalse(unconfirmed.isRetryable());
            assertEquals(2, fixture.transport.cancelCalls.get());
            assertUnchanged(cancelled, join(fixture.service.getExecution(
                    "harness", PROVIDER_SESSION, prepared.getExecutionCallId())));
        }
    }

    @Test
    void repeatedCancellationOfADispatchedProviderExecutionReturnsItsReceipt() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            join(fixture.service.acquire("harness", PROVIDER_SESSION, "bootstrap"));
            CompletableFuture<Map<String, Object>> result = new CompletableFuture<>();
            fixture.transport.executeResult = result;
            ToolExecutionRecord prepared = join(fixture.service.prepareExecution(
                    "harness", PROVIDER_SESSION, "key", providerReference()));
            join(fixture.service.startExecution("harness", PROVIDER_SESSION, prepared.getExecutionCallId()));
            assertEquals(ToolExecutionRecord.State.CANCEL_REQUESTED, join(fixture.service.cancelExecution(
                    "harness", PROVIDER_SESSION, prepared.getExecutionCallId())).getState());
            result.complete(Map.of("executionStatus", "cancelled"));
            ToolExecutionRecord cancelled = awaitExecution(fixture.executionRepository,
                    prepared.getExecutionCallId(), ToolExecutionRecord.State.SETTLED);
            assertEquals("cancelled", cancelled.getExecutionStatus());
            assertTrue(cancelled.isCancelRequested());
            assertTrue(cancelled.getDispatchGeneration() >= 1);
            int cancels = fixture.transport.cancelCalls.get();
            // The execute answer settled it, so the receipt stands on its
            // own; the worker, which forgets settled calls, is not asked.
            // execute の応答ですでに確定しているため、受領記録だけで確認できる。確定済みの呼び出しを忘れる
            // ワーカーには問い合わせない。
            fixture.transport.cancelResult = CompletableFuture.completedFuture(Map.of("state", "unknown"));
            assertUnchanged(cancelled, join(fixture.service.cancelExecution(
                    "harness", PROVIDER_SESSION, prepared.getExecutionCallId())));
            assertEquals(cancels, fixture.transport.cancelCalls.get());
        }
    }

    @Test
    void preparedProviderCancellationWaitsForOriginalNotStartedEvidence() throws Exception {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            join(fixture.service.acquire("harness", PROVIDER_SESSION, "bootstrap"));
            ToolExecutionRecord prepared = join(fixture.service.prepareExecution(
                    "harness", PROVIDER_SESSION, "key", providerReference()));
            fixture.transport.cancelResult = CompletableFuture.completedFuture(Map.of("state", "cancel_requested"));
            fixture.transport.statusResult = new CompletableFuture<>();
            CompletionStage<ToolExecutionRecord> cancellation = fixture.service.cancelExecution(
                    "harness", PROVIDER_SESSION, prepared.getExecutionCallId());
            assertEquals("runtime_session_busy", failure(fixture.service.release(
                    "harness", PROVIDER_SESSION)).getCode());
            fixture.transport.statusResult.complete(Map.of("state", "settled",
                    "result", Map.of("executionStatus", "not_started")));
            assertEquals("cancelled", cancellation.toCompletableFuture().get(2, TimeUnit.SECONDS).getExecutionStatus());
            assertEquals(1, fixture.transport.cancelCalls.get());
            assertEquals(1, fixture.transport.statusCalls.get());
            assertEquals(providerReference(), fixture.transport.lastReference);
            assertEquals(0, fixture.transport.executeCalls.get());
            assertTrue(join(fixture.service.release("harness", PROVIDER_SESSION)));
        }
    }

    @Test
    void preparedProviderCancellationHasABoundedObservationDeadline() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE, new MutableClock(START),
                Duration.ofMillis(100), Duration.ofMinutes(1))) {
            join(fixture.service.acquire("harness", PROVIDER_SESSION, "bootstrap"));
            ToolExecutionRecord prepared = join(fixture.service.prepareExecution(
                    "harness", PROVIDER_SESSION, "key", providerReference()));
            fixture.transport.cancelResult = CompletableFuture.completedFuture(Map.of("state", "cancel_requested"));
            fixture.transport.statusResult = new CompletableFuture<>();
            assertTimeoutPreemptively(Duration.ofSeconds(2), () -> assertEquals("runtime_execution_cancel_failed",
                    failure(fixture.service.cancelExecution("harness", PROVIDER_SESSION,
                            prepared.getExecutionCallId())).getCode()));
            assertEquals(0, fixture.transport.executeCalls.get());
            assertEquals(0, fixture.transport.releaseCalls.get());
        }
    }

    private static Map<String, Object> providerReference() {
        return Map.of("sessionId", PROVIDER_SESSION, "promptId", "turn", "callId", "call",
                "argsDigest", "a".repeat(64), "capabilityDigest", "b".repeat(64),
                "policyRevision", "policy", "invocationId", "invocation");
    }

    // 【補足】ディスパッチ操作権（dispatch claim）を奪われた Broker が実行しないことの検証。TakeoverBindingRepository
    // が authorizeDispatch の直前に broker-a の操作権を失効させ、broker-b に取得・EXECUTING 化させる。broker-a は
    // フェンスで弾かれ execute を呼ばない（executeCalls が 0、行の所有者は broker-b・世代 2）。複数の Broker
    // プロセスが同じ DB を共有する本番環境で、二重実行を防ぐための核心的な仕組み。
    @Test
    void dispatcherThatLosesItsClaimDoesNotExecute() {
        MutableClock clock = new MutableClock(START);
        var source = newDataSource("dispatch-takeover");
        var executions = new JdbcToolExecutionRepository(source);
        FakeTransport transport = new FakeTransport();
        transport.executionRepository = executions;
        var bindings = new TakeoverBindingRepository(
                new JdbcRuntimeBindingRepository(source,
                        new AesGcmSecretProtector("test", new byte[32]),
                        () -> "binding"),
                source, executions);
        try (RuntimeBrokerService service = new RuntimeBrokerService(
                ignored -> CompletableFuture.completedFuture(WORKSPACE_SCOPE),
                new FakeProvisioner(), transport, bindings,
                new JdbcRuntimeSessionRepository(source), executions,
                "broker-a", Duration.ofMinutes(1), Duration.ofSeconds(1),
                clock, () -> "execution")) {
            join(service.acquire("harness", "runtime", "bootstrap"));

            join(service.createExecution("harness", "runtime",
                    "idempotency", reference("runtime", "digest")));

            assertEquals(0, transport.executeCalls.get());
            ToolExecutionRecord current = executions
                    .findByExecutionCallId("execution");
            assertEquals(ToolExecutionRecord.State.EXECUTING,
                    current.getState());
            assertEquals("broker-b", current.getDispatchOwner());
            assertEquals(2, current.getDispatchGeneration());
        }
    }

    // 【補足】同じ冪等キーで中身（argsDigest）が違う要求が来たら、別物として実行も上書きもせず
    // runtime_idempotency_conflict で拒否する。
    @Test
    void changedRequestCannotReuseAnIdempotencyKey() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            join(fixture.service.acquire("harness", "runtime",
                    "bootstrap"));
            join(fixture.service.createExecution("harness", "runtime",
                    "idempotency", reference("runtime", "digest-a")));

            RuntimeBrokerException error = failure(
                    fixture.service.createExecution("harness", "runtime",
                            "idempotency",
                            reference("runtime", "digest-b")));

            assertEquals("runtime_idempotency_conflict", error.getCode());
            assertEquals(1, fixture.transport.executeCalls.get());
        }
    }

    // 【補足】実行中のツールをキャンセルしても、Runtime 上の実際の処理が終わるまでは行を SETTLED にせず
    // CANCEL_REQUESTED（キャンセル要求済み）で保つ。「キャンセルしたつもりで実はまだ動いている」状態で
    // Workspace を手放さないための約束を確かめる。
    @Test
    void cancellationIntentSurvivesUntilPhysicalExecutionSettles() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            CompletableFuture<Map<String, Object>> result =
                    new CompletableFuture<>();
            fixture.transport.executeResult = result;
            join(fixture.service.acquire("harness", "runtime",
                    "bootstrap"));
            ToolExecutionRecord created = join(
                    fixture.service.createExecution("harness", "runtime",
                            "idempotency",
                            reference("runtime", "digest")));
            fixture.transport.observedExecutionId =
                    created.getExecutionCallId();

            ToolExecutionRecord cancelling = join(
                    fixture.service.cancelExecution("harness", "runtime",
                            created.getExecutionCallId()));

            assertEquals(ToolExecutionRecord.State.CANCEL_REQUESTED,
                    cancelling.getState());
            assertTrue(cancelling.isCancelRequested());
            assertEquals(1, fixture.transport.cancelCalls.get());
            assertEquals(ToolExecutionRecord.State.CANCEL_REQUESTED,
                    fixture.transport.recordAtCancel.getState());
            assertTrue(fixture.transport.recordAtCancel
                    .isCancelRequested());
            result.complete(Map.of("executionStatus", "cancelled"));
            ToolExecutionRecord settled = awaitExecution(
                    fixture.executionRepository,
                    created.getExecutionCallId(),
                    ToolExecutionRecord.State.SETTLED);
            assertEquals("cancelled", settled.getExecutionStatus());
        }
    }

    @Test
    void cancellationAcceptsUnknownRuntimeStatus() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            fixture.transport.executeResult = new CompletableFuture<>();
            fixture.transport.cancelResult = CompletableFuture.completedFuture(
                    Map.of("state", "unknown"));
            join(fixture.service.acquire("harness", "runtime",
                    "bootstrap"));
            ToolExecutionRecord created = join(
                    fixture.service.createExecution("harness", "runtime",
                            "idempotency",
                            reference("runtime", "digest")));

            ToolExecutionRecord cancelling = join(
                    fixture.service.cancelExecution("harness", "runtime",
                            created.getExecutionCallId()));

            assertEquals(ToolExecutionRecord.State.CANCEL_REQUESTED,
                    cancelling.getState());
        }
    }

    // 【補足】execute の通信が途中で切れると、Runtime 側で実行されたかどうか分からない。この場合は失敗扱いにも
    // 再送にもせず UNKNOWN とし、後で reconcileExecution（照会）で確定させる。
    @Test
    void ambiguousTransportFailureMarksExecutionUnknown() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            fixture.transport.executeResult = CompletableFuture.failedFuture(
                    new IllegalStateException("connection lost"));
            join(fixture.service.acquire("harness", "runtime",
                    "bootstrap"));

            ToolExecutionRecord record = join(
                    fixture.service.createExecution("harness", "runtime",
                            "idempotency",
                            reference("runtime", "digest")));

            assertEquals(ToolExecutionRecord.State.UNKNOWN,
                    record.getState());
        }
    }

    @Test
    void teardownReleaseStillResolvesTheScopeWhenAdmissionIsFenced() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            // The admission fence gates warm, but the durable release and
            // the unknown-outcome reconciliation share persistedSession and
            // must keep resolving the closed Session's placement, or they
            // die on the fence with a non-retryable 409 forever.
            // warm には受付フェンスを適用する。永続化された解放処理と結果不明時の照合は persistedSession
            // を共有し、終了済みセッションの配置も引き続き解決する必要がある。これができないと、フェンスで
            // 再試行不能の 409 が返り続ける。
            RuntimeBrokerException closed = new RuntimeBrokerException(409,
                    "runtime_broker_session_closed",
                    "Harness Session is closed.", false);
            fixture.resolver.admissionResult =
                    CompletableFuture.failedFuture(closed);
            // persistedSession confirms the historical record's parent
            // binding before it settles anything.
            // persistedSession は何かを確定する前に、過去の記録を親のバインディングと照合する。
            RuntimeBindingRecord binding = fixture.bindingRepository
                    .findOrCreate(new RuntimeProvisionRequest(
                            WORKSPACE_SCOPE, null));
            RuntimeSessionRecord created = fixture.sessionRepository
                    .findOrCreate(new RuntimeSessionRecord(
                            new RuntimeSession("harness", "runtime",
                                    "bootstrap", WORKSPACE_SCOPE),
                            binding.getBindingId(), binding.getGeneration(),
                            RuntimeSessionRecord.State.ACQUIRING, 0,
                            Instant.now()));
            fixture.sessionRepository.compareAndSet(created,
                    created.withState(RuntimeSessionRecord.State.RELEASED,
                            Instant.now()));

            assertTrue(join(fixture.service.release("harness", "runtime")));
            assertEquals("runtime_broker_session_closed",
                    failure(fixture.service.warm("harness")).getCode());
        }
    }

    @Test
    void releaseWaitsForActiveExecutionAndThenRemovesSession() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            CompletableFuture<Map<String, Object>> result =
                    new CompletableFuture<>();
            fixture.transport.executeResult = result;
            join(fixture.service.acquire("harness", "runtime",
                    "bootstrap"));
            ToolExecutionRecord created = join(
                    fixture.service.createExecution("harness", "runtime",
                            "idempotency",
                            reference("runtime", "digest")));

            RuntimeBrokerException busy = failure(
                    fixture.service.release("harness", "runtime"));
            assertEquals("runtime_session_busy", busy.getCode());
            result.complete(Map.of("executionStatus", "success"));
            awaitExecution(fixture.executionRepository,
                    created.getExecutionCallId(),
                    ToolExecutionRecord.State.SETTLED);

            assertTrue(join(fixture.service.release(
                    "harness", "runtime")));
            assertEquals(1, fixture.transport.releaseCalls.get());
            assertTrue(join(fixture.service.release(
                    "harness", "runtime")));
            assertEquals(1, fixture.transport.releaseCalls.get());
            assertEquals(ToolExecutionRecord.State.SETTLED,
                    join(fixture.service.getExecution("harness", "runtime",
                            created.getExecutionCallId())).getState());
        }
    }

    // 【補足】長時間かかる処理の間、Broker はバックグラウンドのスレッドでリースを定期更新し続ける。ここでは
    // ディスパッチのリース（execute 完了まで）と provisioning のリース（provisioner 完了まで）が、MutableClock を
    // 進めても期限切れにならず延長されることを確かめる。更新が止まると、別の Broker に操作権を奪われ実行が
    // UNKNOWN 扱いになってしまう。
    @Test
    void dispatchLeaseIsRenewedUntilExecutionCompletes() {
        // The fake-clock DataSource shim keeps the JDBC dispatch renewals
        // stamping lease ends from the MutableClock. JDBC rounds lease ends
        // up to whole seconds, so the lease and step are whole seconds: only
        // a renewal made after the advance moves the end one step later.
        // テスト用 DataSource を介し、JDBC のディスパッチ更新では MutableClock からリース終了時刻を記録
        // する。JDBC が秒単位に切り上げるため、リース期間も時計を進める幅も整数秒にする。
        // 時刻を進めてから更新した場合だけ、終了時刻がその幅だけ遅くなる。
        MutableClock clock = new MutableClock(START);
        try (FakeClockFixture fixture = new FakeClockFixture(WORKSPACE_SCOPE, clock,
                Duration.ofSeconds(2))) {
            CompletableFuture<Map<String, Object>> result =
                    new CompletableFuture<>();
            fixture.transport.executeResult = result;
            join(fixture.service.acquire("harness", "runtime",
                    "bootstrap"));
            ToolExecutionRecord created = join(
                    fixture.service.createExecution("harness", "runtime",
                            "idempotency",
                            reference("runtime", "digest")));
            long initialVersion = created.getVersion();
            Supplier<ToolExecutionRecord> current =
                    () -> fixture.executionRepository.findByExecutionCallId(
                            created.getExecutionCallId());
            Duration step = Duration.ofSeconds(1);

            await(() -> current.get().getVersion() > initialVersion,
                    () -> "dispatch lease was never renewed");
            advanceAndAwaitRenewal(clock, step,
                    () -> current.get().getDispatchLeaseUntil(),
                    "dispatch lease");
            clock.advance(step);
            result.complete(Map.of("executionStatus", "success"));

            assertEquals(ToolExecutionRecord.State.SETTLED,
                    awaitExecution(fixture.executionRepository,
                            created.getExecutionCallId(),
                            ToolExecutionRecord.State.SETTLED).getState());
        }
    }

    @Test
    void provisioningLeaseIsRenewedUntilProvisionerCompletes() {
        // The fake-clock DataSource shim keeps the JDBC operation renewals
        // stamping lease ends from the MutableClock. JDBC rounds lease ends
        // up to whole seconds, so the lease and step are whole seconds: only
        // a renewal made after the advance moves the end one step later.
        // テスト用 DataSource を介し、JDBC の操作の更新では MutableClock からリース終了時刻を記録する。
        // JDBC が秒単位に切り上げるため、リース期間も時計を進める幅も整数秒にする。時刻を進めてから更新
        // した場合だけ、終了時刻がその幅だけ遅くなる。
        MutableClock clock = new MutableClock(START);
        try (FakeClockFixture fixture = new FakeClockFixture(WORKSPACE_SCOPE, clock,
                Duration.ofSeconds(2), Duration.ofMinutes(1))) {
            CompletableFuture<RuntimeLease> lease = new CompletableFuture<>();
            fixture.provisioner.provisionResult = lease;

            CompletionStage<RuntimeBindingRecord> warm =
                    fixture.service.warm("harness");
            RuntimeProvisionRequest request = new RuntimeProvisionRequest(
                    WORKSPACE_SCOPE, null);
            Supplier<RuntimeBindingRecord> current =
                    () -> fixture.bindingRepository.findActive(request);
            Duration step = Duration.ofSeconds(1);
            await(() -> current.get().getVersion() > 1,
                    () -> "operation lease was never renewed");
            advanceAndAwaitRenewal(clock, step,
                    () -> current.get().getOperationLeaseUntil(),
                    "operation lease");
            clock.advance(step);
            lease.complete(lease(1));

            assertEquals(RuntimeBindingRecord.State.READY,
                    join(warm).getState());
        }
    }

    // 【補足】ここから「処理中のものがあればセッションを解放しない」系と、V3 実行方式の検証。V3 では
    // prepareExecution でペイロードのダイジェストと公開 ID（publicationId）を予約し、startExecution で実際の
    // ペイロード（toolName と input の JSON）と公開トークンを渡す。結果は公開（publication）経由で届けられる
    // （transport.executeV3Calls / statusV3Calls で呼び出し回数を数える）。control（manifest 取得などの制御要求）や
    // V3 の確認応答（acknowledgement）が応答待ちの間、release は runtime_session_busy になり、完了後に成功する。
    // V3 の deferred 実行・shell lane・バックグラウンドの detached handle について、予約の再生（replay）、
    // 「未開始」の明示的な回答だけで確定すること、状態照会の回答で確定することなどを確認する。
    // RuntimePublicationVerifier の無名クラスは、公開トークンを検証して決まった RuntimePublicationGrant を返す
    // テスト用の検証器。
    @Test
    void inFlightControlBlocksRelease() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            join(fixture.service.acquire("harness", "runtime",
                    "bootstrap"));
            CompletableFuture<Object> control = new CompletableFuture<>();
            fixture.transport.controlResult = control;

            CompletionStage<Object> status = fixture.service.control(
                    "harness", "runtime",
                    Map.of("kind", "manifest"));
            RuntimeBrokerException busy = failure(
                    fixture.service.release("harness", "runtime"));

            assertEquals("runtime_session_busy", busy.getCode());
            control.complete("ready");
            assertEquals("ready", join(status));
            assertTrue(join(fixture.service.release(
                    "harness", "runtime")));
        }
    }

    @Test
    void inFlightDeferredV3AcknowledgementBlocksRelease() {
        Map<String, Object> manifest = Map.of("resourceId", "manifest", "kind",
                "managed-tool-result-manifest", "schemaVersion", 1,
                "byteLength", 1, "digest", "a".repeat(64));
        Map<String, Object> receipt = Map.of("executionCallId", "durable-v3",
                "manifest", manifest, "deliveryStatus", "committed",
                "historyRevision", 1);
        RuntimePublicationVerifier verifier = new RuntimePublicationVerifier() {
            @Override
            public RuntimePublicationGrant verify(ToolExecutionRecord execution,
                    String publicationId, String token) {
                throw new AssertionError("No dispatch expected");
            }

            @Override
            public Map<String, Object> receipt(ToolExecutionRecord execution) {
                return receipt;
            }
        };
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE, verifier)) {
            RuntimeSessionRecord session = join(fixture.service.acquire(
                    "harness", "runtime", "bootstrap"));
            ToolExecutionRecord prepared = fixture.executionRepository.findOrCreate(
                    ToolExecutionRecord.prepared("durable-v3", "v3-key",
                            session.getBindingId(), session.getRuntimeGeneration(),
                            "harness", "runtime", "prompt", "call", "digest",
                            Map.of("sessionId", "runtime", "promptId", "prompt",
                                    "callId", "call", "argsDigest", "canonical",
                                    "payloadDigest", "digest", "dispatchMode", "deferred_v3",
                                    "publicationId", "pub-1")));
            ToolExecutionRecord claimed = fixture.executionRepository.claimDispatch(
                    "durable-v3", "other-broker", Duration.ofMinutes(1));
            fixture.executionRepository.compareAndSet(claimed,
                    claimed.withResult(Map.of("executionStatus", "success"), 1, START),
                    "other-broker", claimed.getDispatchGeneration());
            Map<String, Object> conflicting = new HashMap<>(receipt);
            conflicting.put("deliveryStatus", "blocked");
            assertEquals("runtime_execution_conflict", failure(
                    fixture.service.acknowledgeExecution("harness", "runtime",
                            prepared.getExecutionCallId(), conflicting)).getCode());
            CompletableFuture<Map<String, Object>> acknowledgement = new CompletableFuture<>();
            fixture.transport.acknowledgeV3Result = acknowledgement;

            CompletionStage<Map<String, Object>> pending = fixture.service.acknowledgeExecution(
                    "harness", "runtime", prepared.getExecutionCallId(), receipt);
            assertEquals("runtime_session_busy", failure(
                    fixture.service.release("harness", "runtime")).getCode());
            acknowledgement.complete(Map.of("state", "settled"));
            assertEquals("settled", join(pending).get("state"));
            assertTrue(join(fixture.service.release("harness", "runtime")));
        }
    }

    @Test
    void deferredV3SettlesOnlyAnExplicitNotStartedAnswer() throws Exception {
        String payload = "{\"toolName\":\"run_shell_command\",\"input\":{\"command\":\"pwd\"}}";
        String digest = "sha256:" + HexFormat.of().formatHex(
                MessageDigest.getInstance("SHA-256").digest(payload.getBytes(StandardCharsets.UTF_8)));
        RuntimePublicationVerifier verifier = new RuntimePublicationVerifier() {
            @Override
            public RuntimePublicationGrant verify(ToolExecutionRecord execution,
                    String publicationId, String token) {
                return new RuntimePublicationGrant(publicationId, token, "https://publisher.test",
                        Map.of("sessionKey", Map.of("tenantId", "tenant", "sessionId", "managed"),
                                "turnId", "prompt", "executionCallId", execution.getExecutionCallId(),
                                "bindingGeneration", "1"));
            }
        };
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE, verifier)) {
            join(fixture.service.acquire("harness", "runtime", "bootstrap"));
            Map<String, Object> reference = Map.of("sessionId", "runtime", "promptId", "prompt",
                    "callId", "call", "argsDigest", "sha256:" + "a".repeat(64));
            Map<String, Object> notStarted = new java.util.LinkedHashMap<>();
            notStarted.put("executionStatus", "not_started");
            notStarted.put("capture", null);
            fixture.transport.executeV3Result = CompletableFuture.completedFuture(Map.of(
                    "state", "settled", "result", notStarted));
            ToolExecutionRecord prepared = join(fixture.service.prepareExecution(
                    "harness", "runtime", "key", reference, digest, "pub-1"));

            join(fixture.service.startExecution("harness", "runtime",
                    prepared.getExecutionCallId(), payload, "pub-1", "token"));

            ToolExecutionRecord settled = awaitExecution(fixture.executionRepository,
                    prepared.getExecutionCallId(), ToolExecutionRecord.State.SETTLED);
            assertEquals("not_started", settled.getExecutionStatus());
            assertTrue(settled.getResult().containsKey("capture"));
            assertNull(settled.getResult().get("capture"));
            assertEquals(1, fixture.transport.executeV3Calls.get());
            assertEquals(0, fixture.transport.statusV3Calls.get());

            fixture.transport.executeV3Result = CompletableFuture.failedFuture(
                    new RuntimeBrokerException(409, "workspace_unavailable", "remote refusal", false));
            ToolExecutionRecord next = join(fixture.service.prepareExecution(
                    "harness", "runtime", "next-key", reference, digest, "pub-2"));
            join(fixture.service.startExecution("harness", "runtime",
                    next.getExecutionCallId(), payload, "pub-2", "token"));
            assertEquals(ToolExecutionRecord.State.UNKNOWN, awaitExecution(fixture.executionRepository,
                    next.getExecutionCallId(), ToolExecutionRecord.State.UNKNOWN).getState());
            assertEquals(2, fixture.transport.executeV3Calls.get());
            assertEquals(0, fixture.transport.statusV3Calls.get());
        }
    }

    // #18149 Stage 5 pre-start check: a cold-recovered Shell approval
    // re-prepares under its saved key, so a Tool v3 reservation must replay
    // like a native one, never dispatch from prepare, and refuse a changed
    // publication.
    // #18149 のステージ5の開始前検査。コールド復旧した Shell の承認は保存済みのキーで再準備するため、
    // Tool v3 の予約もネイティブの予約と同じように再現できなければならない。準備時にはディスパッチせ
    // ず、公開内容が変わっていれば拒否する。
    @Test
    void shellV3PrepareReplaysTheOriginalReservationUnderItsExactKey() throws Exception {
        String payload = "{\"toolName\":\"run_shell_command\",\"input\":{\"command\":\"pwd\"}}";
        String digest = "sha256:" + HexFormat.of().formatHex(
                MessageDigest.getInstance("SHA-256").digest(payload.getBytes(StandardCharsets.UTF_8)));
        RuntimePublicationVerifier verifier = new RuntimePublicationVerifier() {
            @Override
            public RuntimePublicationGrant verify(ToolExecutionRecord execution,
                    String publicationId, String token) {
                return new RuntimePublicationGrant(publicationId, token, "https://publisher.test",
                        Map.of("sessionKey", Map.of("tenantId", "tenant", "sessionId", "managed"),
                                "turnId", "prompt", "executionCallId", execution.getExecutionCallId(),
                                "bindingGeneration", "1"));
            }
        };
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE, verifier)) {
            join(fixture.service.acquire("harness", "runtime", "bootstrap"));
            Map<String, Object> reference = Map.of("sessionId", "runtime", "promptId", "prompt",
                    "callId", "call", "argsDigest", "sha256:" + "a".repeat(64));
            Map<String, Object> notStarted = new LinkedHashMap<>();
            notStarted.put("executionStatus", "not_started");
            notStarted.put("capture", null);
            fixture.transport.executeV3Result = CompletableFuture.completedFuture(Map.of(
                    "state", "settled", "result", notStarted));
            ToolExecutionRecord first = join(fixture.service.prepareExecution(
                    "harness", "runtime", "key", reference, digest, "pub-1"));

            ToolExecutionRecord replayed = join(fixture.service.prepareExecution(
                    "harness", "runtime", "key", reference, digest, "pub-1"));
            assertEquals(first.getExecutionCallId(), replayed.getExecutionCallId());
            assertEquals(ToolExecutionRecord.State.PREPARED, replayed.getState());
            assertEquals(first.getReference(), replayed.getReference());
            assertEquals(0, fixture.transport.executeV3Calls.get());
            assertEquals("runtime_idempotency_conflict", failure(fixture.service.prepareExecution(
                    "harness", "runtime", "key", reference, digest, "pub-2")).getCode());
            assertEquals("runtime_idempotency_conflict", failure(fixture.service.prepareExecution(
                    "harness", "runtime", "key", reference, "sha256:" + "b".repeat(64), "pub-1")).getCode());

            join(fixture.service.startExecution("harness", "runtime",
                    first.getExecutionCallId(), payload, "pub-1", "token"));
            awaitExecution(fixture.executionRepository, first.getExecutionCallId(),
                    ToolExecutionRecord.State.SETTLED);
            ToolExecutionRecord answered = join(fixture.service.prepareExecution(
                    "harness", "runtime", "key", reference, digest, "pub-1"));
            assertEquals(first.getExecutionCallId(), answered.getExecutionCallId());
            assertEquals(ToolExecutionRecord.State.SETTLED, answered.getState());
            assertEquals(1, fixture.transport.executeV3Calls.get());
        }
    }

    // #18149 S8a pre-start check: without tool publication a Shell call
    // reserves through the deferred runtime-protocol-3 reference, which must
    // replay the same way under its saved key.
    // #18149 S8a の開始前検査。ツールを公開していない場合、Shell 呼び出しは runtime-protocol-3
    // の遅延参照を通じて予約し、保存済みのキーで同じ予約を再現できる必要がある。
    @Test
    void shellLanePrepareReplaysTheOriginalReservationUnderItsExactKey() throws Exception {
        String payload = "{\"toolName\":\"run_shell_command\",\"input\":{\"command\":\"pwd\"}}";
        String digest = "sha256:" + HexFormat.of().formatHex(
                MessageDigest.getInstance("SHA-256").digest(payload.getBytes(StandardCharsets.UTF_8)));
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            join(fixture.service.acquire("harness", "runtime", "bootstrap"));
            Map<String, Object> reference = Map.of("sessionId", "runtime", "promptId", "prompt",
                    "callId", "call", "argsDigest", digest, "runtimeProtocol", 3,
                    "inputDigest", "b".repeat(64));
            ToolExecutionRecord first = join(fixture.service.prepareExecution(
                    "harness", "runtime", "key", reference));
            assertEquals("deferred", first.getReference().get("dispatchMode"));

            ToolExecutionRecord replayed = join(fixture.service.prepareExecution(
                    "harness", "runtime", "key", reference));
            assertEquals(first.getExecutionCallId(), replayed.getExecutionCallId());
            assertEquals(ToolExecutionRecord.State.PREPARED, replayed.getState());
            assertEquals(first.getReference(), replayed.getReference());
            assertEquals(0, fixture.transport.executeCalls.get());
            Map<String, Object> changedInput = new HashMap<>(reference);
            changedInput.put("inputDigest", "c".repeat(64));
            assertEquals("runtime_idempotency_conflict", failure(fixture.service.prepareExecution(
                    "harness", "runtime", "key", changedInput)).getCode());
            Map<String, Object> changedPayload = new HashMap<>(reference);
            changedPayload.put("argsDigest", "sha256:" + "d".repeat(64));
            assertEquals("runtime_idempotency_conflict", failure(fixture.service.prepareExecution(
                    "harness", "runtime", "key", changedPayload)).getCode());

            join(fixture.service.startExecution("harness", "runtime",
                    first.getExecutionCallId(), payload));
            awaitExecution(fixture.executionRepository, first.getExecutionCallId(),
                    ToolExecutionRecord.State.SETTLED);
            ToolExecutionRecord answered = join(fixture.service.prepareExecution(
                    "harness", "runtime", "key", reference));
            assertEquals(first.getExecutionCallId(), answered.getExecutionCallId());
            assertEquals(ToolExecutionRecord.State.SETTLED, answered.getState());
            assertEquals(1, fixture.transport.executeCalls.get());
        }
    }

    @Test
    void backgroundV3DetachedHandleSettlesThroughTheStatusAnswer() throws Exception {
        String payload = "{\"toolName\":\"run_shell_command\",\"input\":{\"command\":\"pwd\",\"is_background\":true}}";
        String digest = "sha256:" + HexFormat.of().formatHex(
                MessageDigest.getInstance("SHA-256").digest(payload.getBytes(StandardCharsets.UTF_8)));
        Map<String, Object> detachedCapture = new LinkedHashMap<>();
        detachedCapture.put("captureStatus", "detached");
        detachedCapture.put("captureReason", null);
        detachedCapture.put("manifest", null);
        detachedCapture.put("previewTruncated", false);
        detachedCapture.put("deliveryStatus", "pending");
        Map<String, Object> detachedResult = new LinkedHashMap<>();
        detachedResult.put("executionStatus", "success");
        detachedResult.put("responseParts", java.util.List.of(Map.of("text", "started")));
        detachedResult.put("capture", detachedCapture);
        RuntimePublicationVerifier verifier = new RuntimePublicationVerifier() {
            @Override
            public RuntimePublicationGrant verify(ToolExecutionRecord execution,
                    String publicationId, String token) {
                return new RuntimePublicationGrant(publicationId, token, "https://publisher.test",
                        Map.of("sessionKey", Map.of("tenantId", "tenant", "sessionId", "managed"),
                                "turnId", "prompt", "executionCallId", execution.getExecutionCallId(),
                                "bindingGeneration", "1"));
            }

            @Override
            public Map<String, Object> receipt(ToolExecutionRecord execution) {
                throw new AssertionError("Detached family has no publication receipt to compare");
            }
        };
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE, verifier)) {
            join(fixture.service.acquire("harness", "runtime", "bootstrap"));
            Map<String, Object> reference = Map.of("sessionId", "runtime", "promptId", "prompt",
                    "callId", "call", "argsDigest", "sha256:" + "a".repeat(64));
            fixture.transport.executeV3Result = CompletableFuture.completedFuture(
                    Map.of("state", "prepared"));
            fixture.transport.statusResult = CompletableFuture.completedFuture(
                    Map.of("state", "settled", "result", detachedResult));
            ToolExecutionRecord prepared = join(fixture.service.prepareExecution(
                    "harness", "runtime", "key", reference, digest, "pub-1"));

            join(fixture.service.startExecution("harness", "runtime",
                    prepared.getExecutionCallId(), payload, "pub-1", "token"));

            ToolExecutionRecord settled = awaitExecution(fixture.executionRepository,
                    prepared.getExecutionCallId(), ToolExecutionRecord.State.SETTLED);
            assertEquals("success", settled.getExecutionStatus());
            assertEquals("detached",
                    ((Map<?, ?>) settled.getResult().get("capture")).get("captureStatus"));
            assertNull(((Map<?, ?>) settled.getResult().get("capture")).get("manifest"));
            assertTrue(fixture.transport.statusV3Calls.get() >= 1);

            Map<String, Object> receipt = new LinkedHashMap<>();
            receipt.put("executionCallId", prepared.getExecutionCallId());
            receipt.put("manifest", null);
            receipt.put("deliveryStatus", "blocked");
            receipt.put("historyRevision", null);
            CompletableFuture<Map<String, Object>> acknowledgement = new CompletableFuture<>();
            fixture.transport.acknowledgeV3Result = acknowledgement;
            CompletionStage<Map<String, Object>> pending = fixture.service.acknowledgeExecution(
                    "harness", "runtime", prepared.getExecutionCallId(), receipt);
            acknowledgement.complete(Map.of("state", "settled"));
            assertEquals("settled", join(pending).get("state"));
            Map<String, Object> wrong = new LinkedHashMap<>(receipt);
            wrong.put("manifest", Map.of("resourceId", "m"));
            assertEquals("runtime_execution_conflict", failure(fixture.service.acknowledgeExecution(
                    "harness", "runtime", prepared.getExecutionCallId(), wrong)).getCode());
        }
    }

    @Test
    void cancellationWhilePublicationInstallIsPendingBlocksLateBackgroundDispatch() throws Exception {
        String payload = "{\"toolName\":\"run_shell_command\",\"input\":{\"command\":\"pwd\",\"is_background\":true}}";
        String digest = "sha256:" + HexFormat.of().formatHex(
                MessageDigest.getInstance("SHA-256").digest(payload.getBytes(StandardCharsets.UTF_8)));
        RuntimePublicationVerifier verifier = new RuntimePublicationVerifier() {
            @Override
            public RuntimePublicationGrant verify(ToolExecutionRecord execution,
                    String publicationId, String token) {
                return new RuntimePublicationGrant(publicationId, token, "https://publisher.test",
                        Map.of("sessionKey", Map.of("tenantId", "tenant", "sessionId", "managed"),
                                "turnId", "prompt", "executionCallId", execution.getExecutionCallId(),
                                "bindingGeneration", "1"));
            }
        };
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE, verifier)) {
            join(fixture.service.acquire("harness", "runtime", "bootstrap"));
            Map<String, Object> reference = Map.of("sessionId", "runtime", "promptId", "prompt",
                    "callId", "call", "argsDigest", "sha256:" + "a".repeat(64));
            CompletableFuture<Void> installed = new CompletableFuture<>();
            fixture.transport.installPublicationResult = installed;
            fixture.transport.executeV3Result = CompletableFuture.completedFuture(
                    Map.of("state", "prepared"));
            ToolExecutionRecord prepared = join(fixture.service.prepareExecution(
                    "harness", "runtime", "key", reference, digest, "pub-1"));

            CompletableFuture<ToolExecutionRecord> starting = fixture.service.startExecution(
                    "harness", "runtime", prepared.getExecutionCallId(), payload, "pub-1", "token")
                    .toCompletableFuture();
            assertFalse(starting.isDone());
            ToolExecutionRecord cancelled = join(fixture.service.cancelExecution(
                    "harness", "runtime", prepared.getExecutionCallId()));
            assertTrue(cancelled.isCancelRequested());
            assertEquals("not_started", cancelled.getExecutionStatus());

            installed.complete(null);
            assertEquals("not_started", join(starting).getExecutionStatus());
            assertNull(fixture.executionRepository.findByExecutionCallId(
                    prepared.getExecutionCallId() + ":process"));
            assertEquals(0, fixture.transport.executeV3Calls.get());
        }
    }

    @Test
    void v3GateAdmitsTheNativeMonitorPayloadAndStillRefusesOthers() throws Exception {
        String payload = "{\"toolName\":\"monitor\",\"input\":{\"command\":\"du -sh .\"}}";
        String digest = "sha256:" + HexFormat.of().formatHex(
                MessageDigest.getInstance("SHA-256").digest(payload.getBytes(StandardCharsets.UTF_8)));
        Map<String, Object> detachedCapture = new LinkedHashMap<>();
        detachedCapture.put("captureStatus", "detached");
        detachedCapture.put("captureReason", null);
        detachedCapture.put("manifest", null);
        detachedCapture.put("previewTruncated", false);
        detachedCapture.put("deliveryStatus", "pending");
        Map<String, Object> detachedResult = new LinkedHashMap<>();
        detachedResult.put("executionStatus", "success");
        detachedResult.put("responseParts", java.util.List.of(Map.of("text", "watch started")));
        detachedResult.put("capture", detachedCapture);
        RuntimePublicationVerifier verifier = new RuntimePublicationVerifier() {
            @Override
            public RuntimePublicationGrant verify(ToolExecutionRecord execution,
                    String publicationId, String token) {
                return new RuntimePublicationGrant(publicationId, token, "https://publisher.test",
                        Map.of("sessionKey", Map.of("tenantId", "tenant", "sessionId", "managed"),
                                "turnId", "prompt", "executionCallId", execution.getExecutionCallId(),
                                "bindingGeneration", "1"));
            }

            @Override
            public Map<String, Object> receipt(ToolExecutionRecord execution) {
                throw new AssertionError("Detached family has no publication receipt to compare");
            }
        };
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE, verifier)) {
            join(fixture.service.acquire("harness", "runtime", "bootstrap"));
            Map<String, Object> reference = Map.of("sessionId", "runtime", "promptId", "prompt",
                    "callId", "call", "argsDigest", "sha256:" + "a".repeat(64));
            fixture.transport.executeV3Result = CompletableFuture.completedFuture(
                    Map.of("state", "prepared"));
            fixture.transport.statusResult = CompletableFuture.completedFuture(
                    Map.of("state", "settled", "result", detachedResult));
            ToolExecutionRecord prepared = join(fixture.service.prepareExecution(
                    "harness", "runtime", "key", reference, digest, "pub-1"));
            join(fixture.service.startExecution("harness", "runtime",
                    prepared.getExecutionCallId(), payload, "pub-1", "token"));
            // The Monitor payload passed the payload validator and the v3 gate,
            // so the dispatch drove exactly one execute call to the worker.
            // Monitor のペイロードは内容の検証と v3 の検査を通過したため、ディスパッチによりワーカーの
            // execute がちょうど1回呼ばれた。
            ToolExecutionRecord settled = awaitExecution(fixture.executionRepository,
                    prepared.getExecutionCallId(), ToolExecutionRecord.State.SETTLED);
            assertEquals("success", settled.getExecutionStatus());
            assertEquals(1, fixture.transport.executeV3Calls.get());

            String editing = "{\"toolName\":\"edit\",\"input\":{\"file_path\":\"a\"}}";
            String editingDigest = "sha256:" + HexFormat.of().formatHex(MessageDigest
                    .getInstance("SHA-256").digest(editing.getBytes(StandardCharsets.UTF_8)));
            ToolExecutionRecord other = join(fixture.service.prepareExecution(
                    "harness", "runtime", "other-key", reference, editingDigest, "pub-2"));
            RuntimeBrokerException refusal = failure(fixture.service.startExecution(
                    "harness", "runtime", other.getExecutionCallId(), editing, "pub-2", "token"));
            assertEquals("runtime_payload_invalid", refusal.getCode());
        }
    }

    // 【補足】ここからバックグラウンド実行（is_background: true のシェルコマンドなど）の「保持行（hold row）」の
    // 検証群。バックグラウンド実行では、ツール呼び出し本体の行（callId）はすぐ確定するが、実際のプロセスは
    // Runtime 上で動き続ける。そこで別に「<callId>:process」という行を作り、プロセスが終了した証拠
    // （exitCode などの evidence）をワーカーから得るまでアクティブのまま残す。この行がある間は通常の release が
    // runtime_session_held / busy で拒否され、動いているプロセスの Workspace を勝手に手放さない。
    // 後続には web 端末（terminal hold）と monitor（ログ監視ツール）の保持、ドレイン時の停止、
    // 再取得（reacquire）時の確定、走査（sweep）が並ぶ。
    @Test
    void settlesTheProcessRowWhenTheRuntimeProvesNoStartAndReleasesCleanly()
            throws Exception {
        String payload = "{\"toolName\":\"run_shell_command\",\"input\":{\"command\":\"pwd\",\"is_background\":true}}";
        String digest = "sha256:" + HexFormat.of().formatHex(
                MessageDigest.getInstance("SHA-256").digest(payload.getBytes(StandardCharsets.UTF_8)));
        RuntimePublicationVerifier verifier = new RuntimePublicationVerifier() {
            @Override
            public RuntimePublicationGrant verify(ToolExecutionRecord execution,
                    String publicationId, String token) {
                return new RuntimePublicationGrant(publicationId, token, "https://publisher.test",
                        Map.of("sessionKey", Map.of("tenantId", "tenant", "sessionId", "managed"),
                                "turnId", "prompt", "executionCallId", execution.getExecutionCallId(),
                                "bindingGeneration", "1"));
            }
        };
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE, verifier)) {
            join(fixture.service.acquire("harness", "runtime", "bootstrap"));
            Map<String, Object> reference = Map.of("sessionId", "runtime", "promptId", "prompt",
                    "callId", "call", "argsDigest", "sha256:" + "a".repeat(64));
            ToolExecutionRecord prepared = join(fixture.service.prepareExecution(
                    "harness", "runtime", "key", reference, digest, "pub-1"));
            // The Runtime proves it never started: the envelope is the
            // admitted refusal's not_started shape with its own error.
            // Runtime 自身が一度も開始しなかったことを証明する。応答には受付後の拒否を表す not_started
            // 形式と、その拒否固有のエラーが入る。
            Map<String, Object> notStarted = new LinkedHashMap<>();
            notStarted.put("executionStatus", "not_started");
            notStarted.put("responseParts", java.util.List.of());
            notStarted.put("capture", null);
            notStarted.put("error", Map.of("message",
                    "Background Shell requires a delegated Linux cgroup v2 root on this Runtime."));
            fixture.transport.executeV3Result = CompletableFuture.completedFuture(
                    Map.of("state", "settled", "result", notStarted));
            fixture.transport.statusResult = CompletableFuture.completedFuture(
                    Map.of("state", "settled", "result", notStarted));
            join(fixture.service.startExecution("harness", "runtime",
                    prepared.getExecutionCallId(), payload, "pub-1", "token"));

            ToolExecutionRecord process = fixture.executionRepository
                    .findByExecutionCallId(prepared.getExecutionCallId() + ":process");
            assertEquals(ToolExecutionRecord.State.SETTLED, process.getState(),
                    "the proven never-started must settle its process row");
            assertEquals("not_started", process.getResult().get("state"));
            assertEquals("not_started", process.getExecutionStatus());
            assertTrue(join(fixture.service.release("harness", "runtime")),
                    "and the hold goes with it, never a permanent busy");
        }
    }

    @Test
    void reconcileOfAnUnansweredBackgroundSettlesTheProcessRowWithTheSameProof() throws Exception {
        String payload = "{\"toolName\":\"run_shell_command\",\"input\":{\"command\":\"pwd\",\"is_background\":true}}";
        String digest = "sha256:" + HexFormat.of().formatHex(
                MessageDigest.getInstance("SHA-256").digest(payload.getBytes(StandardCharsets.UTF_8)));
        RuntimePublicationVerifier verifier = new RuntimePublicationVerifier() {
            @Override
            public RuntimePublicationGrant verify(ToolExecutionRecord execution,
                    String publicationId, String token) {
                return new RuntimePublicationGrant(publicationId, token, "https://publisher.test",
                        Map.of("sessionKey", Map.of("tenantId", "tenant", "sessionId", "managed"),
                                "turnId", "prompt", "executionCallId", execution.getExecutionCallId(),
                                "bindingGeneration", "1"));
            }
        };
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE, verifier)) {
            join(fixture.service.acquire("harness", "runtime", "bootstrap"));
            Map<String, Object> reference = Map.of("sessionId", "runtime", "promptId", "prompt",
                    "callId", "call", "argsDigest", "sha256:" + "a".repeat(64));
            ToolExecutionRecord prepared = join(fixture.service.prepareExecution(
                    "harness", "runtime", "key", reference, digest, "pub-1"));
            // The dispatch went dark before its execute ever flew: the
            // :process row is admitted, the invocation is UNKNOWN.
            // execute を送る前にディスパッチからの応答が途絶えた。:process 行は受付済みで、呼び出しの状態
            // は UNKNOWN。
            fixture.transport.executeV3Result = CompletableFuture.failedFuture(
                    new IllegalStateException("connection lost"));
            join(fixture.service.startExecution("harness", "runtime",
                    prepared.getExecutionCallId(), payload, "pub-1", "token"));
            awaitExecution(fixture.executionRepository,
                    prepared.getExecutionCallId(), ToolExecutionRecord.State.UNKNOWN);

            // The Runtime's own terminal answer later proves the start never
            // happened. The resume that settles the invocation must carry
            // that proof onto the sibling row too, or every release from
            // here on is a permanent runtime_session_busy.
            // その後、Runtime 自身の最終応答で開始しなかったことが判明する。再開処理で呼び出しを確定する
            // ときは、対応するもう一方の行にも証拠を記録する。さもないと、以降の解放は毎回
            // runtime_session_busy になる。
            Map<String, Object> notStarted = new LinkedHashMap<>();
            notStarted.put("executionStatus", "not_started");
            notStarted.put("responseParts", java.util.List.of());
            notStarted.put("capture", null);
            notStarted.put("error", Map.of("message",
                    "Background Shell requires a delegated Linux cgroup v2 root on this Runtime."));
            fixture.transport.statusResult = CompletableFuture.completedFuture(
                    Map.of("state", "settled", "result", notStarted));
            join(fixture.service.reconcileExecution("harness", "runtime",
                    prepared.getExecutionCallId()));
            ToolExecutionRecord process = fixture.executionRepository
                    .findByExecutionCallId(prepared.getExecutionCallId() + ":process");
            assertEquals(ToolExecutionRecord.State.SETTLED, process.getState(),
                    "the reconcile resume must propagate the never-started proof");
            assertEquals("not_started", process.getResult().get("state"));
            assertEquals("not_started", process.getExecutionStatus());
            assertTrue(join(fixture.service.release("harness", "runtime")));
        }
    }

    @Test
    void backgroundStartAdmitsTheProcessRowBesideTheSettledHandle() throws Exception {
        String payload = "{\"toolName\":\"run_shell_command\",\"input\":{\"command\":\"pwd\",\"is_background\":true}}";
        String digest = "sha256:" + HexFormat.of().formatHex(
                MessageDigest.getInstance("SHA-256").digest(payload.getBytes(StandardCharsets.UTF_8)));
        Map<String, Object> detachedCapture = new LinkedHashMap<>();
        detachedCapture.put("captureStatus", "detached");
        detachedCapture.put("captureReason", null);
        detachedCapture.put("manifest", null);
        detachedCapture.put("previewTruncated", false);
        detachedCapture.put("deliveryStatus", "pending");
        Map<String, Object> detachedResult = new LinkedHashMap<>();
        detachedResult.put("executionStatus", "success");
        detachedResult.put("responseParts", java.util.List.of(Map.of("text", "started")));
        detachedResult.put("capture", detachedCapture);
        RuntimePublicationVerifier verifier = new RuntimePublicationVerifier() {
            @Override
            public RuntimePublicationGrant verify(ToolExecutionRecord execution,
                    String publicationId, String token) {
                return new RuntimePublicationGrant(publicationId, token, "https://publisher.test",
                        Map.of("sessionKey", Map.of("tenantId", "tenant", "sessionId", "managed"),
                                "turnId", "prompt", "executionCallId", execution.getExecutionCallId(),
                                "bindingGeneration", "1"));
            }
        };
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE, verifier)) {
            join(fixture.service.acquire("harness", "runtime", "bootstrap"));
            Map<String, Object> reference = Map.of("sessionId", "runtime", "promptId", "prompt",
                    "callId", "call", "argsDigest", "sha256:" + "a".repeat(64));
            fixture.transport.executeV3Result = CompletableFuture.completedFuture(
                    Map.of("state", "prepared"));
            fixture.transport.statusResult = CompletableFuture.completedFuture(
                    Map.of("state", "settled", "result", detachedResult));
            ToolExecutionRecord prepared = join(fixture.service.prepareExecution(
                    "harness", "runtime", "key", reference, digest, "pub-1"));
            join(fixture.service.startExecution("harness", "runtime",
                    prepared.getExecutionCallId(), payload, "pub-1", "token"));

            ToolExecutionRecord process = awaitExecution(fixture.executionRepository,
                    prepared.getExecutionCallId() + ":process",
                    ToolExecutionRecord.State.PREPARED);
            assertEquals("background_v3_process",
                    process.getReference().get("dispatchMode"));
            assertEquals(prepared.getExecutionCallId(), process.getReference().get("processOf"));
            awaitExecution(fixture.executionRepository, prepared.getExecutionCallId(),
                    ToolExecutionRecord.State.SETTLED);
            // A routine release never stops the live run: it answers held,
            // and the run keeps its Runtime until the exit is proven.
            // 通常の解放では実行中の処理を停止せず held を返す。終了を確認できるまで、その処理は Runtime
            // を保持する。
            assertEquals("runtime_session_held",
                    failure(fixture.service.release("harness", "runtime")).getCode());

            Map<String, Object> exited = new LinkedHashMap<>();
            exited.put("operationId", "call");
            exited.put("state", "exited");
            exited.put("unitName", "qwen-bg-call");
            exited.put("evidence", Map.of("exitCode", 0));
            fixture.transport.controlResult = CompletableFuture.completedFuture(exited);
            ToolExecutionRecord settled = join(fixture.service.observeBackgroundProcess(
                    "harness", "runtime", prepared.getExecutionCallId()));
            assertEquals(ToolExecutionRecord.State.SETTLED, settled.getState());
            assertEquals("exited", settled.getResult().get("state"));
            assertTrue(join(fixture.service.release("harness", "runtime")));
        }
    }

    // 【補足】web 端末（ブラウザのターミナル画面）の保持の検証群。admitTerminalHold は端末 ID から
    // "terminal-attach:<TERMINAL_KEY>" の接続行と ":process" の保持行を作る。TERMINAL_KEY は
    // "harness:term-1" の SHA-256 で、同じ端末 ID でも Harness セッションが違えば別のキーになる。
    // 再接続では同じ保持を再利用し（created=false）、接続が失敗したときの破棄（abandonTerminalHold）は
    // 自分が作った保持だけを対象にする。
    @Test
    void terminalHoldAdmitsSettledAttachAndProcessRow() throws Exception {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            TerminalHoldAdmission admission = join(fixture.service.admitTerminalHold(
                    "harness", "term-1"));
            assertTrue(admission.created());
            ToolExecutionRecord hold = admission.hold();
            assertEquals("terminal-attach:" + TERMINAL_KEY + ":process", hold.getExecutionCallId());
            assertEquals("web_terminal_process", hold.getReference().get("dispatchMode"));
            assertEquals("terminal-attach:" + TERMINAL_KEY, hold.getReference().get("processOf"));
            assertEquals("terminal-" + TERMINAL_KEY, hold.getRuntimeSessionId());
            assertEquals(ToolExecutionRecord.State.PREPARED, hold.getState());
            // The attach invocation settles through the never-dispatched path.
            // 接続の呼び出しは、一度もディスパッチしなかった場合の経路で確定する。
            awaitExecution(fixture.executionRepository, "terminal-attach:" + TERMINAL_KEY,
                    ToolExecutionRecord.State.SETTLED);
            // The attach row carries the hold dispatch mode so the lifecycle
            // verifier treats it as a hold, not an unsettled tool-result
            // resource that would block closing the Session.
            // 接続行には保持を表すディスパッチモードがある。ライフサイクルの検証ではこれを保持として扱う
            // ため、未確定のツール結果リソースとしてセッションの終了を妨げることはない。
            assertEquals("web_terminal_process", fixture.executionRepository
                    .findByExecutionCallId("terminal-attach:" + TERMINAL_KEY)
                    .getReference().get("dispatchMode"));
            // Re-admitting the same terminal (a reconnect) reuses the same hold
            // and reports created=false, so a failed reconnect cannot abandon it.
            // 同じ端末を再受付する際（再接続）には同じ保持を使い created=false を返す。
            // 再接続が失敗しても、この保持は破棄できない。
            TerminalHoldAdmission reconnect = join(fixture.service.admitTerminalHold(
                    "harness", "term-1"));
            assertFalse(reconnect.created());
            assertEquals(hold.getExecutionCallId(), reconnect.hold().getExecutionCallId());
            // The hold keeps the terminal's Runtime Session against a routine release.
            // 保持により、通常の解放から端末の Runtime セッションを保護する。
            assertEquals("runtime_session_held",
                    failure(fixture.service.release("harness", "terminal-" + TERMINAL_KEY)).getCode());
            // The worker's exit evidence settles the hold, then release succeeds.
            // ワーカーから終了の証拠を得て保持を確定すると、解放が成功する。
            Map<String, Object> exited = new LinkedHashMap<>();
            exited.put("operationId", "term-1");
            exited.put("state", "exited");
            exited.put("evidence", Map.of("exitCode", 0));
            fixture.transport.controlResult = CompletableFuture.completedFuture(exited);
            ToolExecutionRecord settled = join(fixture.service.observeBackgroundProcess(
                    "harness", "terminal-" + TERMINAL_KEY, "terminal-attach:" + TERMINAL_KEY));
            assertEquals(ToolExecutionRecord.State.SETTLED, settled.getState());
            assertEquals("exited", settled.getResult().get("state"));
            assertTrue(join(fixture.service.release("harness", "terminal-" + TERMINAL_KEY)));
        }
    }

    @Test
    void terminalHoldKeysAreScopedPerHarnessSession() throws Exception {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            ToolExecutionRecord a = join(fixture.service.admitTerminalHold(
                    "harness", "term-1")).hold();
            // A terminal id is only unique within its Session; the same id in
            // another Session must admit its own hold, not collide on the
            // deployment-global ledger keys.
            // 端末 ID が一意なのはセッション内だけ。別のセッションの同一 ID には別の保持を受け付け、
            // デプロイ全体で共通の台帳キーと衝突させない。
            TerminalHoldAdmission bAdmission = join(fixture.service.admitTerminalHold(
                    "harness-b", "term-1"));
            assertTrue(bAdmission.created());
            ToolExecutionRecord b = bAdmission.hold();
            org.junit.jupiter.api.Assertions.assertNotEquals(
                    a.getExecutionCallId(), b.getExecutionCallId());
            org.junit.jupiter.api.Assertions.assertNotEquals(
                    a.getRuntimeSessionId(), b.getRuntimeSessionId());
        }
    }

    @Test
    void terminalHoldRecreateAfterSettlementAdmitsAFreshActiveHold() throws Exception {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            ToolExecutionRecord first = join(fixture.service.admitTerminalHold(
                    "harness", "term-1")).hold();
            assertEquals("terminal-attach:" + TERMINAL_KEY + ":process", first.getExecutionCallId());
            Map<String, Object> exited = new LinkedHashMap<>();
            exited.put("operationId", "term-1");
            exited.put("state", "exited");
            exited.put("evidence", Map.of("exitCode", 0));
            fixture.transport.controlResult = CompletableFuture.completedFuture(exited);
            ToolExecutionRecord settled = join(fixture.service.observeBackgroundProcess(
                    "harness", "terminal-" + TERMINAL_KEY, "terminal-attach:" + TERMINAL_KEY));
            assertEquals(ToolExecutionRecord.State.SETTLED, settled.getState());
            // A reconnect after settlement must admit a fresh ACTIVE hold: the
            // settled one no longer protects a re-created PTY, so handing it
            // back would let the Runtime retire under a live terminal.
            // 確定後に再接続するときは、新たに ACTIVE な保持を受け付ける。確定済みの保持は再作成した PTY
            // を保護しないため、使い回すと端末の稼働中に Runtime を廃止できてしまう。
            TerminalHoldAdmission recreatedAdmission = join(
                    fixture.service.admitTerminalHold("harness", "term-1"));
            assertTrue(recreatedAdmission.created());
            ToolExecutionRecord recreated = recreatedAdmission.hold();
            org.junit.jupiter.api.Assertions.assertNotEquals(
                    first.getExecutionCallId(), recreated.getExecutionCallId());
            assertEquals(ToolExecutionRecord.State.PREPARED, recreated.getState());
            assertEquals("terminal-" + TERMINAL_KEY, recreated.getRuntimeSessionId());
            // A further reconnect reuses the fresh hold instead of leaking another.
            // さらに再接続すると新しい保持を再利用し、余分な保持を残さない。
            TerminalHoldAdmission again = join(fixture.service.admitTerminalHold(
                    "harness", "term-1"));
            assertFalse(again.created());
            assertEquals(recreated.getExecutionCallId(), again.hold().getExecutionCallId());
        }
    }

    @Test
    void terminalHoldAbandonDischargesARefusedAttach() throws Exception {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            TerminalHoldAdmission admission = join(fixture.service.admitTerminalHold(
                    "harness", "term-1"));
            ToolExecutionRecord hold = admission.hold();
            assertEquals(ToolExecutionRecord.State.PREPARED, hold.getState());
            assertEquals("runtime_session_held",
                    failure(fixture.service.release("harness", "terminal-" + TERMINAL_KEY)).getCode());
            // A failed concurrent attach names a different hold: it must not
            // discharge this one, which still protects the pending PTY.
            // 同時に失敗した別の接続が示すのは別の保持である。保留中の PTY を守るこの保持まで解除しては
            // ならない。
            assertNull(join(fixture.service.abandonTerminalHold(
                    "harness", "term-1", "terminal-attach:" + TERMINAL_KEY + ":other")));
            assertEquals(ToolExecutionRecord.State.PREPARED,
                    fixture.executionRepository.findByExecutionCallId(
                            hold.getExecutionCallId()).getState());
            // The worker refused the attach before a PTY existed; the control
            // plane discharges the hold so it never wedges on an unknown answer.
            // PTY が作成される前にワーカーが接続を拒否したため、制御プレーンが保持を解除する。
            // こうして結果不明のまま停止するのを防ぐ。
            ToolExecutionRecord abandoned = join(fixture.service.abandonTerminalHold(
                    "harness", "term-1", hold.getExecutionCallId()));
            assertEquals(ToolExecutionRecord.State.SETTLED, abandoned.getState());
            // The terminal's Runtime Session stays acquirable after abandon: a
            // retry following a transient connect failure re-admits the same
            // deterministic id. Releasing it here would leave a RELEASED row
            // that admit can never reopen, wedging the terminal for the life of
            // the Harness Session.
            // 接続を断念しても、端末の Runtime セッションは再取得できる。一時的な接続失敗後は、同じ決定的
            // な ID で再受付する。ここで解放すると再受付で開き直せない RELEASED 行が残り、Harness
            // セッションが続く限り端末を使えなくなる。
            TerminalHoldAdmission retry = join(fixture.service.admitTerminalHold(
                    "harness", "term-1"));
            assertTrue(retry.created());
            assertEquals(ToolExecutionRecord.State.PREPARED, retry.hold().getState());
            // Abandoning the original settled hold again is a no-op.
            // 確定済みの元の保持を再び破棄しても何も起きない。
            assertNull(join(fixture.service.abandonTerminalHold(
                    "harness", "term-1", hold.getExecutionCallId())));
            join(fixture.service.abandonTerminalHold(
                    "harness", "term-1", retry.hold().getExecutionCallId()));
            assertTrue(join(fixture.service.release("harness", "terminal-" + TERMINAL_KEY)));
        }
    }

    @Test
    void terminalHoldAbandonSparesAHoldAnotherAttachReused() throws Exception {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            // Relay A creates the hold; relay B re-admits the same live row
            // (created=false) and attaches a PTY on it.
            // リレー A が保持を作り、リレー B は同じ有効な行を再受付して（created=false）そこに PTY
            // を接続する。
            TerminalHoldAdmission a = join(fixture.service.admitTerminalHold(
                    "harness", "term-1"));
            assertTrue(a.created());
            TerminalHoldAdmission b = join(fixture.service.admitTerminalHold(
                    "harness", "term-1"));
            assertFalse(b.created());
            assertEquals(a.hold().getExecutionCallId(), b.hold().getExecutionCallId());
            // B's worker terminal connects and establishes the PTY; the relay
            // records that on the hold.
            // B のワーカー側の端末が接続して PTY が確立したことを、リレーが保持に記録する。
            join(fixture.service.markTerminalPtyEstablished("harness", "term-1"));
            // A's worker connect then fails. Its abandon must not settle the
            // hold B's running PTY still depends on.
            // その後 A のワーカー接続が失敗する。A が断念しても、B の稼働中の PTY に必要な保持を確定しては
            // ならない。
            assertNull(join(fixture.service.abandonTerminalHold(
                    "harness", "term-1", a.hold().getExecutionCallId())));
            assertEquals(ToolExecutionRecord.State.PREPARED,
                    fixture.executionRepository.findByExecutionCallId(
                            a.hold().getExecutionCallId()).getState());
            assertEquals("runtime_session_held",
                    failure(fixture.service.release("harness", "terminal-" + TERMINAL_KEY)).getCode());
        }
    }

    @Test
    void terminalHoldAbandonDischargesWhenNoReuseEstablishedAPty() throws Exception {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            // D9-1: relay A creates the hold, relay B re-admits it, but BOTH
            // worker connects fail — no PTY is ever established. The reuse
            // alone must not latch the hold, or A's abandon is refused, B never
            // abandons (created=false), and the row wedges PREPARED forever,
            // refusing the Runtime Session release and the Session close.
            // D9-1。リレー A が作った保持を B が再受付するものの、両方のワーカー接続が失敗し、PTY
            // は一度も確立しない。再利用だけで保持を固定すると、A の破棄は拒否され、B は created=false
            // なので破棄しない。行は PREPARED のまま、Runtime セッションの解放もセッションの終了も拒否され
            // 続ける。
            TerminalHoldAdmission a = join(fixture.service.admitTerminalHold(
                    "harness", "term-1"));
            assertTrue(a.created());
            TerminalHoldAdmission b = join(fixture.service.admitTerminalHold(
                    "harness", "term-1"));
            assertFalse(b.created());
            // Neither attach calls markTerminalPtyEstablished: both connects
            // failed. A's abandon must discharge the hold.
            // 両方の接続が失敗したため、いずれの接続処理も markTerminalPtyEstablished を呼ばない。
            // A の破棄で保持を解除する必要がある。
            ToolExecutionRecord settled = join(fixture.service.abandonTerminalHold(
                    "harness", "term-1", a.hold().getExecutionCallId()));
            assertNotNull(settled);
            assertEquals(ToolExecutionRecord.State.SETTLED,
                    fixture.executionRepository.findByExecutionCallId(
                            a.hold().getExecutionCallId()).getState());
            assertTrue(join(fixture.service.release("harness", "terminal-" + TERMINAL_KEY)));
        }
    }

    @Test
    void terminalHoldStopProvesExitWithTerminalKinds() throws Exception {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            join(fixture.service.admitTerminalHold("harness", "term-1"));
            Map<String, Object> exited = new LinkedHashMap<>();
            exited.put("operationId", "term-1");
            exited.put("state", "exited");
            exited.put("evidence", Map.of("exitCode", 0));
            fixture.transport.controlHandler = operation ->
                    CompletableFuture.completedFuture(
                            "terminal-terminate".equals(operation.get("kind"))
                                    ? exited
                                    : Map.of("operationId", "term-1",
                                            "state", "running"));
            ToolExecutionRecord stopped = join(fixture.service.stopBackgroundProcess(
                    "tenant", "harness", "terminal-attach:" + TERMINAL_KEY));
            assertEquals(ToolExecutionRecord.State.SETTLED, stopped.getState());
            assertEquals(java.util.List.of("terminal-status", "terminal-terminate"),
                    fixture.transport.controls.stream()
                            .map(operation -> operation.get("kind")).toList());
            assertEquals("term-1", fixture.transport.controls.get(1)
                    .get("targetOperationId"));
            assertTrue(join(fixture.service.release("harness", "terminal-" + TERMINAL_KEY)));
        }
    }

    @Test
    void terminalHoldDoesNotAmbiguateTheMcpOwner() throws Exception {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            // The Session's own Runtime Session is the MCP owner.
            // セッション自身の Runtime セッションが MCP の所有者になる。
            RuntimeSessionRecord owner = join(fixture.service.acquire(
                    "harness", "runtime", "bootstrap"));
            // Opening a terminal admits a second, derived Runtime Session
            // under the same Harness Session. Before the fix the MCP owner
            // page counted it and answered 409 (ambiguous owner).
            // 端末を開くと、同じ Harness セッションの下に2つ目の派生 Runtime セッションを受け付ける。
            // 修正前は MCP 所有者の一覧にこれも数えたため、所有者が一意でないとして 409 を返していた。
            TerminalHoldAdmission admission = join(fixture.service.admitTerminalHold(
                    "harness", "term-1"));
            assertTrue(admission.created());
            assertEquals("terminal-" + TERMINAL_KEY,
                    admission.hold().getRuntimeSessionId());
            String tenant = owner.getSession().getScope().getTenantId();
            String terminalRuntime = "terminal-" + TERMINAL_KEY;
            // The unfiltered page (drain and release enumerate through it)
            // still contains the terminal's Runtime Session, so closing the
            // Session cleans it up; the owner page excludes it by turn kind.
            // ドレインと解放が列挙に用いる、絞り込みのないページには端末の Runtime セッションが残り、
            // セッション終了時に片付けられる。所有者のページからはターンの種類によって除外する。
            var unfiltered = fixture.sessionRepository.findActiveByHarnessSession(
                    tenant, "harness", null, 10);
            assertEquals(2, unfiltered.size());
            assertTrue(unfiltered.stream().anyMatch(
                    session -> terminalRuntime.equals(session.getRuntimeSessionId())));
            var ownerPage = fixture.sessionRepository.findActiveByHarnessSession(
                    tenant, "harness", null, 10, TerminalHolds.TERMINAL_TURN_KIND);
            assertEquals(1, ownerPage.size());
            assertEquals("runtime", ownerPage.getFirst().getRuntimeSessionId());
            // The owner page excludes the terminal's persisted turn kind, so
            // MCP listing still resolves the original owner's server list.
            // 所有者のページでは保存されたターンの種類により端末を除外するため、MCP の一覧取得で元の所有者
            // のサーバー一覧を引き続き解決できる。
            List<Map<String, Object>> servers = List.of(Map.of("name", "owner-server"));
            fixture.transport.mcpDefinitionsResult =
                    CompletableFuture.completedFuture(servers);
            assertEquals(servers, join(fixture.service.mcpDefinitions("harness", null)));
        }
    }

    @Test
    void unprovenProcessStatusKeepsItsHold() throws Exception {
        String payload = "{\"toolName\":\"run_shell_command\",\"input\":{\"command\":\"pwd\",\"is_background\":true}}";
        String digest = "sha256:" + HexFormat.of().formatHex(
                MessageDigest.getInstance("SHA-256").digest(payload.getBytes(StandardCharsets.UTF_8)));
        Map<String, Object> detachedCapture = new LinkedHashMap<>();
        detachedCapture.put("captureStatus", "detached");
        detachedCapture.put("captureReason", null);
        detachedCapture.put("manifest", null);
        detachedCapture.put("previewTruncated", false);
        detachedCapture.put("deliveryStatus", "pending");
        Map<String, Object> detachedResult = new LinkedHashMap<>();
        detachedResult.put("executionStatus", "success");
        detachedResult.put("responseParts", java.util.List.of(Map.of("text", "started")));
        detachedResult.put("capture", detachedCapture);
        RuntimePublicationVerifier verifier = new RuntimePublicationVerifier() {
            @Override
            public RuntimePublicationGrant verify(ToolExecutionRecord execution,
                    String publicationId, String token) {
                return new RuntimePublicationGrant(publicationId, token, "https://publisher.test",
                        Map.of("sessionKey", Map.of("tenantId", "tenant", "sessionId", "managed"),
                                "turnId", "prompt", "executionCallId", execution.getExecutionCallId(),
                                "bindingGeneration", "1"));
            }
        };
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE, verifier)) {
            join(fixture.service.acquire("harness", "runtime", "bootstrap"));
            Map<String, Object> reference = Map.of("sessionId", "runtime", "promptId", "prompt",
                    "callId", "call", "argsDigest", "sha256:" + "a".repeat(64));
            fixture.transport.executeV3Result = CompletableFuture.completedFuture(
                    Map.of("state", "prepared"));
            fixture.transport.statusResult = CompletableFuture.completedFuture(
                    Map.of("state", "settled", "result", detachedResult));
            ToolExecutionRecord prepared = join(fixture.service.prepareExecution(
                    "harness", "runtime", "key", reference, digest, "pub-1"));
            join(fixture.service.startExecution("harness", "runtime",
                    prepared.getExecutionCallId(), payload, "pub-1", "token"));
            awaitExecution(fixture.executionRepository, prepared.getExecutionCallId() + ":process",
                    ToolExecutionRecord.State.PREPARED);

            fixture.transport.controlResult = CompletableFuture.completedFuture(
                    Map.of("operationId", "call", "state", "unknown"));
            ToolExecutionRecord answered = join(fixture.service.observeBackgroundProcess(
                    "harness", "runtime", prepared.getExecutionCallId()));
            assertEquals(ToolExecutionRecord.State.PREPARED, answered.getState());
            // The unproven hold is still the designed hold: the routine
            // release refuses held, and nothing was ever stopped.
            // 確証のない保持も設計どおり有効である。通常の解放は held で拒否され、停止されたものはない。
            assertEquals("runtime_session_held",
                    failure(fixture.service.release("harness", "runtime")).getCode());
            assertTrue(fixture.transport.controls.stream()
                    .noneMatch(operation -> "shell-terminate"
                            .equals(operation.get("kind"))));
        }
    }

    // H4f-c: a public task cancel stops exactly one of the Session's own
    // hold rows — status first, then the family's stop — and only the
    // worker's exit evidence settles it; an unproven stop keeps the hold.
    // H4f-c。公開タスクのキャンセルはセッション自身の保持行をちょうど1件だけ停止する。まず状態を調べ、
    // その系統の停止処理を呼ぶ。保持が確定するのはワーカーが終了の証拠を返した場合だけで、証拠がなけれ
    // ば保持を維持する。
    @Test
    void stopBackgroundProcessStopsOnlyTheSessionsOwnProcess() throws Exception {
        String payload = "{\"toolName\":\"run_shell_command\",\"input\":{\"command\":\"pwd\",\"is_background\":true}}";
        String digest = "sha256:" + HexFormat.of().formatHex(
                MessageDigest.getInstance("SHA-256").digest(payload.getBytes(StandardCharsets.UTF_8)));
        Map<String, Object> detachedCapture = new LinkedHashMap<>();
        detachedCapture.put("captureStatus", "detached");
        detachedCapture.put("captureReason", null);
        detachedCapture.put("manifest", null);
        detachedCapture.put("previewTruncated", false);
        detachedCapture.put("deliveryStatus", "pending");
        Map<String, Object> detachedResult = new LinkedHashMap<>();
        detachedResult.put("executionStatus", "success");
        detachedResult.put("responseParts", java.util.List.of(Map.of("text", "started")));
        detachedResult.put("capture", detachedCapture);
        RuntimePublicationVerifier verifier = new RuntimePublicationVerifier() {
            @Override
            public RuntimePublicationGrant verify(ToolExecutionRecord execution,
                    String publicationId, String token) {
                return new RuntimePublicationGrant(publicationId, token, "https://publisher.test",
                        Map.of("sessionKey", Map.of("tenantId", "tenant", "sessionId", "managed"),
                                "turnId", "prompt", "executionCallId", execution.getExecutionCallId(),
                                "bindingGeneration", "1"));
            }
        };
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE, verifier)) {
            join(fixture.service.acquire("harness", "runtime", "bootstrap"));
            Map<String, Object> reference = Map.of("sessionId", "runtime", "promptId", "prompt",
                    "callId", "call", "argsDigest", "sha256:" + "a".repeat(64));
            fixture.transport.executeV3Result = CompletableFuture.completedFuture(
                    Map.of("state", "prepared"));
            fixture.transport.statusResult = CompletableFuture.completedFuture(
                    Map.of("state", "settled", "result", detachedResult));
            ToolExecutionRecord prepared = join(fixture.service.prepareExecution(
                    "harness", "runtime", "key", reference, digest, "pub-1"));
            join(fixture.service.startExecution("harness", "runtime",
                    prepared.getExecutionCallId(), payload, "pub-1", "token"));
            awaitExecution(fixture.executionRepository, prepared.getExecutionCallId() + ":process",
                    ToolExecutionRecord.State.PREPARED);
            String id = prepared.getExecutionCallId();
            fixture.transport.controlHandler = operation ->
                    CompletableFuture.completedFuture(Map.of(
                            "operationId", "call", "state", "running"));

            // Another Harness Session, another tenant, or a call with no
            // hold row names no process this cancel may stop.
            // 別の Harness セッション、別のテナント、保持行のない呼び出しのいずれも、このキャンセルで停止
            // できるプロセスを示していない。
            assertEquals("runtime_execution_not_found", failure(
                    fixture.service.stopBackgroundProcess("tenant",
                            "other-harness", id)).getCode());
            assertEquals("runtime_execution_not_found", failure(
                    fixture.service.stopBackgroundProcess("other-tenant",
                            "harness", id)).getCode());
            assertEquals("runtime_execution_not_found", failure(
                    fixture.service.stopBackgroundProcess("tenant",
                            "harness", id + ":process")).getCode());
            assertTrue(fixture.transport.controls.isEmpty());

            // A stop the worker cannot prove keeps the hold.
            // ワーカーが停止を確認できなければ保持を維持する。
            ToolExecutionRecord unproven = join(fixture.service
                    .stopBackgroundProcess("tenant", "harness", id));
            assertEquals(ToolExecutionRecord.State.PREPARED, unproven.getState());
            assertEquals(java.util.List.of("shell-status", "shell-terminate",
                    "shell-status"), fixture.transport.controls.stream()
                            .map(operation -> operation.get("kind")).toList());
            assertEquals("runtime_session_held",
                    failure(fixture.service.release("harness", "runtime")).getCode());

            Map<String, Object> exited = new LinkedHashMap<>();
            exited.put("operationId", "call");
            exited.put("state", "exited");
            exited.put("unitName", "qwen-bg-call");
            exited.put("evidence", Map.of("exitSignal", "SIGTERM"));
            fixture.transport.controls.clear();
            fixture.transport.controlHandler = operation ->
                    CompletableFuture.completedFuture(
                            "shell-terminate".equals(operation.get("kind"))
                                    ? exited
                                    : Map.of("operationId", "call",
                                            "state", "running"));
            ToolExecutionRecord stopped = join(fixture.service
                    .stopBackgroundProcess("tenant", "harness", id));
            assertEquals(ToolExecutionRecord.State.SETTLED, stopped.getState());
            assertEquals(java.util.List.of("shell-status", "shell-terminate"),
                    fixture.transport.controls.stream()
                            .map(operation -> operation.get("kind")).toList());
            assertEquals("call", fixture.transport.controls.get(1)
                    .get("targetOperationId"));
            // A settled row is not asked again, and the hold is gone.
            // 確定済みの行に再び問い合わせることはなく、保持も解除されている。
            fixture.transport.controls.clear();
            assertEquals(ToolExecutionRecord.State.SETTLED, join(fixture.service
                    .stopBackgroundProcess("tenant", "harness", id)).getState());
            assertTrue(fixture.transport.controls.isEmpty());
            assertTrue(join(fixture.service.release("harness", "runtime")));
        }
    }

    @Test
    void releaseSettlesAnExitedBackgroundProcessBeforeBusy() throws Exception {
        String payload = "{\"toolName\":\"run_shell_command\",\"input\":{\"command\":\"pwd\",\"is_background\":true}}";
        String digest = "sha256:" + HexFormat.of().formatHex(
                MessageDigest.getInstance("SHA-256").digest(payload.getBytes(StandardCharsets.UTF_8)));
        Map<String, Object> detachedCapture = new LinkedHashMap<>();
        detachedCapture.put("captureStatus", "detached");
        detachedCapture.put("captureReason", null);
        detachedCapture.put("manifest", null);
        detachedCapture.put("previewTruncated", false);
        detachedCapture.put("deliveryStatus", "pending");
        Map<String, Object> detachedResult = new LinkedHashMap<>();
        detachedResult.put("executionStatus", "success");
        detachedResult.put("responseParts", java.util.List.of(Map.of("text", "started")));
        detachedResult.put("capture", detachedCapture);
        RuntimePublicationVerifier verifier = new RuntimePublicationVerifier() {
            @Override
            public RuntimePublicationGrant verify(ToolExecutionRecord execution,
                    String publicationId, String token) {
                return new RuntimePublicationGrant(publicationId, token, "https://publisher.test",
                        Map.of("sessionKey", Map.of("tenantId", "tenant", "sessionId", "managed"),
                                "turnId", "prompt", "executionCallId", execution.getExecutionCallId(),
                                "bindingGeneration", "1"));
            }
        };
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE, verifier)) {
            join(fixture.service.acquire("harness", "runtime", "bootstrap"));
            Map<String, Object> reference = Map.of("sessionId", "runtime", "promptId", "prompt",
                    "callId", "call", "argsDigest", "sha256:" + "a".repeat(64));
            fixture.transport.executeV3Result = CompletableFuture.completedFuture(
                    Map.of("state", "prepared"));
            fixture.transport.statusResult = CompletableFuture.completedFuture(
                    Map.of("state", "settled", "result", detachedResult));
            ToolExecutionRecord prepared = join(fixture.service.prepareExecution(
                    "harness", "runtime", "key", reference, digest, "pub-1"));
            join(fixture.service.startExecution("harness", "runtime",
                    prepared.getExecutionCallId(), payload, "pub-1", "token"));
            awaitExecution(fixture.executionRepository, prepared.getExecutionCallId() + ":process",
                    ToolExecutionRecord.State.PREPARED);

            Map<String, Object> exitedAnswer = new LinkedHashMap<>();
            exitedAnswer.put("operationId", "call");
            exitedAnswer.put("state", "exited");
            Map<String, Object> evidence = new LinkedHashMap<>();
            evidence.put("exitCode", 3);
            evidence.put("exitSignal", null);
            exitedAnswer.put("evidence", evidence);
            fixture.transport.controlResult = CompletableFuture.completedFuture(
                    exitedAnswer);
            // The Shell ended on its own: release must learn it from the
            // owner and settle the row, not wedge on busy.
            // Shell は自然終了した。解放時には所有者への問い合わせでこれを把握して行を確定し、busy
            // のまま行き詰まらないようにする。
            assertTrue(join(fixture.service.release("harness", "runtime")));

            ToolExecutionRecord settled = fixture.executionRepository
                    .findByExecutionCallId(prepared.getExecutionCallId() + ":process");
            assertEquals(ToolExecutionRecord.State.SETTLED, settled.getState());
            assertEquals("exited", settled.getResult().get("state"));
            assertEquals("error", settled.getExecutionStatus());
            assertEquals(evidence, settled.getResult().get("evidence"));
        }
    }

    @Test
    void routineReleaseHoldsARunningBackgroundShellUntilProvenExited() throws Exception {
        String payload = "{\"toolName\":\"run_shell_command\",\"input\":{\"command\":\"tail -f\",\"is_background\":true}}";
        String digest = "sha256:" + HexFormat.of().formatHex(
                MessageDigest.getInstance("SHA-256").digest(payload.getBytes(StandardCharsets.UTF_8)));
        Map<String, Object> detachedCapture = new LinkedHashMap<>();
        detachedCapture.put("captureStatus", "detached");
        detachedCapture.put("captureReason", null);
        detachedCapture.put("manifest", null);
        detachedCapture.put("previewTruncated", false);
        detachedCapture.put("deliveryStatus", "pending");
        Map<String, Object> detachedResult = new LinkedHashMap<>();
        detachedResult.put("executionStatus", "success");
        detachedResult.put("responseParts", java.util.List.of(Map.of("text", "started")));
        detachedResult.put("capture", detachedCapture);
        RuntimePublicationVerifier verifier = new RuntimePublicationVerifier() {
            @Override
            public RuntimePublicationGrant verify(ToolExecutionRecord execution,
                    String publicationId, String token) {
                return new RuntimePublicationGrant(publicationId, token, "https://publisher.test",
                        Map.of("sessionKey", Map.of("tenantId", "tenant", "sessionId", "managed"),
                                "turnId", "prompt", "executionCallId", execution.getExecutionCallId(),
                                "bindingGeneration", "1"));
            }
        };
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE, verifier)) {
            join(fixture.service.acquire("harness", "runtime", "bootstrap"));
            Map<String, Object> reference = Map.of("sessionId", "runtime", "promptId", "prompt",
                    "callId", "call", "argsDigest", "sha256:" + "a".repeat(64));
            fixture.transport.executeV3Result = CompletableFuture.completedFuture(
                    Map.of("state", "prepared"));
            fixture.transport.statusResult = CompletableFuture.completedFuture(
                    Map.of("state", "settled", "result", detachedResult));
            ToolExecutionRecord prepared = join(fixture.service.prepareExecution(
                    "harness", "runtime", "key", reference, digest, "pub-1"));
            join(fixture.service.startExecution("harness", "runtime",
                    prepared.getExecutionCallId(), payload, "pub-1", "token"));
            awaitExecution(fixture.executionRepository, prepared.getExecutionCallId() + ":process",
                    ToolExecutionRecord.State.PREPARED);

            // The shell is still running: the routine release observes the
            // hold, stops nothing and answers held — the run outlives its
            // turn by design (#13856).
            // Shell はまだ実行中。通常の解放は保持を確認して何も停止せず、held を返す。処理がターンの終了
            // 後も続くのは設計どおり（#13856）。
            fixture.transport.controlHandler = operation -> CompletableFuture
                    .completedFuture(Map.of("operationId", "call", "state", "running"));
            assertEquals("runtime_session_held",
                    failure(fixture.service.release("harness", "runtime")).getCode());
            assertEquals(java.util.List.of("shell-status"),
                    fixture.transport.controls.stream()
                            .map(each -> (String) each.get("kind")).toList());
            assertEquals(0, fixture.transport.releaseCalls.get());
            assertEquals(ToolExecutionRecord.State.PREPARED,
                    fixture.executionRepository.findByExecutionCallId(
                            prepared.getExecutionCallId() + ":process").getState());

            // The shell then ended on its own: the next routine release
            // learns it from the owner, settles the row, and releases —
            // still without a stop ever being issued.
            // その後 Shell が自然終了すると、次の通常の解放では所有者からそれを確認し、行を確定して解放
            // する。停止要求は一度も出していない。
            Map<String, Object> exited = new LinkedHashMap<>();
            exited.put("operationId", "call");
            exited.put("state", "exited");
            exited.put("evidence", Map.of("exitCode", 143));
            fixture.transport.controlHandler = null;
            fixture.transport.controlResult = CompletableFuture.completedFuture(exited);
            assertTrue(join(fixture.service.release("harness", "runtime")));
            assertEquals(1, fixture.transport.releaseCalls.get());
            assertTrue(fixture.transport.controls.stream()
                    .noneMatch(operation -> "shell-terminate"
                            .equals(operation.get("kind"))));
            ToolExecutionRecord settled = fixture.executionRepository
                    .findByExecutionCallId(prepared.getExecutionCallId() + ":process");
            assertEquals(ToolExecutionRecord.State.SETTLED, settled.getState());
            assertEquals("exited", settled.getResult().get("state"));
        }
    }

    // 【補足】次の 2 件は共通ヘルパー verifyMonitorHoldRelease を引数違いで呼ぶ。false は通常の
    // WORKSPACE_SCOPE、true は SESSION_SCOPE で元の所有者フェンス（original owner fence）がかかった状態を検証する。
    @Test
    void monitorWatchHoldsItsRuntimeLikeABackgroundShell() throws Exception {
        verifyMonitorHoldRelease(false);
    }

    @Test
    void originalOwnerFencePreservesTheHoldAndAllowsOnlyExplicitDrain() throws Exception {
        verifyMonitorHoldRelease(true);
    }

    @Test
    void admitsTheHoldRowForAMonitorPayloadWithoutTheOptionalMarker() throws Exception {
        // #13930 R1-23: the hold family keys on the validated toolName, not
        // on the optional is_monitor marker — a contract-valid monitor
        // payload that omits the marker starts a watch that must still own
        // a ledger row, or a routine release would pass around a live watch.
        // #13930 R1-23。保持の系統は検証済みの toolName で決まり、任意の is_monitor マーカーには依存
        // しない。マーカーを省いた正当な監視要求でも、開始した監視の台帳行が必要である。
        // さもないと監視が続いている間に通常の解放が通ってしまう。
        String payload = "{\"toolName\":\"monitor\",\"input\":{\"command\":\"tail -f build.log\"}}";
        String digest = "sha256:" + HexFormat.of().formatHex(
                MessageDigest.getInstance("SHA-256").digest(payload.getBytes(StandardCharsets.UTF_8)));
        Map<String, Object> detachedCapture = new LinkedHashMap<>();
        detachedCapture.put("captureStatus", "detached");
        detachedCapture.put("captureReason", null);
        detachedCapture.put("manifest", null);
        detachedCapture.put("previewTruncated", false);
        detachedCapture.put("deliveryStatus", "pending");
        Map<String, Object> detachedResult = new LinkedHashMap<>();
        detachedResult.put("executionStatus", "success");
        detachedResult.put("responseParts", java.util.List.of(Map.of("text", "started")));
        detachedResult.put("capture", detachedCapture);
        RuntimePublicationVerifier verifier = new RuntimePublicationVerifier() {
            @Override
            public RuntimePublicationGrant verify(ToolExecutionRecord execution,
                    String publicationId, String token) {
                return new RuntimePublicationGrant(publicationId, token, "https://publisher.test",
                        Map.of("sessionKey", Map.of("tenantId", "tenant", "sessionId", "managed"),
                                "turnId", "prompt", "executionCallId", execution.getExecutionCallId(),
                                "bindingGeneration", "1"));
            }
        };
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE, verifier)) {
            join(fixture.service.acquire("harness", "runtime", "bootstrap"));
            Map<String, Object> reference = Map.of("sessionId", "runtime", "promptId", "prompt",
                    "callId", "call", "argsDigest", "sha256:" + "a".repeat(64));
            fixture.transport.executeV3Result = CompletableFuture.completedFuture(
                    Map.of("state", "prepared"));
            fixture.transport.statusResult = CompletableFuture.completedFuture(
                    Map.of("state", "settled", "result", detachedResult));
            ToolExecutionRecord prepared = join(fixture.service.prepareExecution(
                    "harness", "runtime", "key", reference, digest, "pub-1"));
            join(fixture.service.startExecution("harness", "runtime",
                    prepared.getExecutionCallId(), payload, "pub-1", "token"));
            ToolExecutionRecord watch = awaitExecution(fixture.executionRepository,
                    prepared.getExecutionCallId() + ":process",
                    ToolExecutionRecord.State.PREPARED);
            assertEquals("background_v3_monitor",
                    watch.getReference().get("dispatchMode"));

            // A routine release refuses held by asking monitor-status only,
            // exactly as the marker-carrying case does.
            // マーカーがある場合と同様、通常の解放では monitor-status だけを問い合わせ、held として拒否
            // する。
            fixture.transport.controlHandler = operation -> CompletableFuture
                    .completedFuture(Map.of("operationId", "call", "state", "running",
                            "unitName", "qwen-mon-call"));
            assertEquals("runtime_session_held",
                    failure(fixture.service.release("harness", "runtime")).getCode());
            assertEquals(java.util.List.of("monitor-status"),
                    fixture.transport.controls.stream()
                            .map(each -> (String) each.get("kind")).toList());
            assertEquals(0, fixture.transport.releaseCalls.get());
            assertEquals(ToolExecutionRecord.State.PREPARED,
                    fixture.executionRepository.findByExecutionCallId(
                            prepared.getExecutionCallId() + ":process").getState());
        }
    }

    private void verifyMonitorHoldRelease(boolean originalFence) throws Exception {
        // The Monitor family rides the same hold-row shape as the Shell: a
        // routine release answers held and stops nothing, the drain issues
        // the watch's stop through its own maintenance kinds (#13856).
        // Monitor は Shell と同じ形式の保持行を使う。通常の解放では held を返して何も停止せず、
        // ドレインでは監視固有の保守操作で停止を要求する（#13856）。
        String payload = "{\"toolName\":\"monitor\",\"input\":{\"command\":\"tail -f build.log\",\"is_monitor\":true}}";
        String digest = "sha256:" + HexFormat.of().formatHex(
                MessageDigest.getInstance("SHA-256").digest(payload.getBytes(StandardCharsets.UTF_8)));
        Map<String, Object> detachedCapture = new LinkedHashMap<>();
        detachedCapture.put("captureStatus", "detached");
        detachedCapture.put("captureReason", null);
        detachedCapture.put("manifest", null);
        detachedCapture.put("previewTruncated", false);
        detachedCapture.put("deliveryStatus", "pending");
        Map<String, Object> detachedResult = new LinkedHashMap<>();
        detachedResult.put("executionStatus", "success");
        detachedResult.put("responseParts", java.util.List.of(Map.of("text", "started")));
        detachedResult.put("capture", detachedCapture);
        RuntimePublicationVerifier verifier = new RuntimePublicationVerifier() {
            @Override
            public RuntimePublicationGrant verify(ToolExecutionRecord execution,
                    String publicationId, String token) {
                return new RuntimePublicationGrant(publicationId, token, "https://publisher.test",
                        Map.of("sessionKey", Map.of("tenantId", "tenant", "sessionId", "managed"),
                                "turnId", "prompt", "executionCallId", execution.getExecutionCallId(),
                                "bindingGeneration", "1"));
            }
        };
        try (Fixture fixture = new Fixture(originalFence ? SESSION_SCOPE : WORKSPACE_SCOPE, verifier)) {
            RuntimeSessionRecord owner = join(fixture.service.acquire("harness", "runtime", "bootstrap"));
            Map<String, Object> reference = Map.of("sessionId", "runtime", "promptId", "prompt",
                    "callId", "call", "argsDigest", "sha256:" + "a".repeat(64));
            fixture.transport.executeV3Result = CompletableFuture.completedFuture(
                    Map.of("state", "prepared"));
            fixture.transport.statusResult = CompletableFuture.completedFuture(
                    Map.of("state", "settled", "result", detachedResult));
            ToolExecutionRecord prepared = join(fixture.service.prepareExecution(
                    "harness", "runtime", "key", reference, digest, "pub-1"));
            join(fixture.service.startExecution("harness", "runtime",
                    prepared.getExecutionCallId(), payload, "pub-1", "token"));
            ToolExecutionRecord watch = awaitExecution(fixture.executionRepository,
                    prepared.getExecutionCallId() + ":process",
                    ToolExecutionRecord.State.PREPARED);
            assertEquals("background_v3_monitor",
                    watch.getReference().get("dispatchMode"));

            // Live watch: the routine release holds, asks monitor-status
            // only, and never issues a stop.
            // 稼働中の監視では、通常の解放は保持を維持し、monitor-status だけを問い合わせて停止要求を送ら
            // ない。
            fixture.transport.controlHandler = operation -> CompletableFuture
                    .completedFuture(Map.of("operationId", "call", "state", "running",
                            "unitName", "qwen-mon-call"));
            assertEquals("runtime_session_held",
                    failure(originalFence
                            ? fixture.service.releaseOriginal("harness", "runtime", owner.getBindingId(),
                                    owner.getRuntimeGeneration(), null, false)
                            : fixture.service.release("harness", "runtime")).getCode());
            assertEquals(java.util.List.of("monitor-status"),
                    fixture.transport.controls.stream()
                            .map(each -> (String) each.get("kind")).toList());
            assertEquals(0, fixture.transport.releaseCalls.get());
            assertEquals(ToolExecutionRecord.State.PREPARED,
                    fixture.executionRepository.findByExecutionCallId(
                            prepared.getExecutionCallId() + ":process").getState());

            // The drain asks the watch to stop through monitor-stop; the
            // proven end settles the row and the release completes.
            // ドレインでは monitor-stop で監視の停止を要求する。終了が確認されると行を確定し、解放が完了
            // する。
            fixture.transport.controls.clear();
            fixture.transport.controlHandler = operation -> CompletableFuture
                    .completedFuture("monitor-stop".equals(operation.get("kind"))
                            ? Map.of("operationId", "call", "state", "exited",
                                    "unitName", "qwen-mon-call",
                                    "evidence", Map.of("exitSignal", "SIGTERM"))
                            : Map.of("operationId", "call", "state", "running",
                                    "unitName", "qwen-mon-call"));
            if (originalFence) {
                assertEquals("runtime_session_conflict", failure(fixture.service.releaseOriginal(
                        "harness", "runtime", owner.getBindingId(), owner.getRuntimeGeneration() + 1, null, true)).getCode());
                assertEquals(0, fixture.transport.releaseCalls.get());
            }
            assertTrue(join(originalFence
                    ? fixture.service.releaseOriginal("harness", "runtime", owner.getBindingId(),
                            owner.getRuntimeGeneration(), null, true)
                    : fixture.service.release("harness", "runtime", true)));
            assertEquals(java.util.List.of("monitor-status", "monitor-stop"),
                    fixture.transport.controls.stream()
                            .map(each -> (String) each.get("kind")).toList());
            ToolExecutionRecord settled = fixture.executionRepository
                    .findByExecutionCallId(prepared.getExecutionCallId() + ":process");
            assertEquals(ToolExecutionRecord.State.SETTLED, settled.getState());
            assertEquals("exited", settled.getResult().get("state"));
            assertEquals("error", settled.getExecutionStatus());
            assertEquals(1, fixture.transport.releaseCalls.get());
        }
    }

    @Test
    void harnessMonitorStopSettlesItsWatchAndReleasesTheHoldWithoutAClose() throws Exception {
        // #13896: the Harness's own quota or idle stop rides the client
        // control route; the worker's exit evidence settles the hold row
        // there, so a routine release succeeds with no drain and no close.
        // #13896。Harness 自身がクォータまたはアイドル状態を理由に停止する場合は、クライアントの制御経路
        // を通る。そこでワーカーの終了証拠によって保持行が確定するため、ドレインや終了処理なしで通常の
        // 解放が成功する。
        try (Fixture fixture = monitorFixture()) {
            ToolExecutionRecord invocation = startMonitorWatch(fixture);
            String rowId = invocation.getExecutionCallId() + ":process";
            Map<String, Object> key = Map.of("tenantId", "tenant",
                    "workspaceId", "workspace", "sessionId", "harness");
            Map<String, Object> status = Map.of("kind", "monitor-status",
                    "sessionKey", key, "operationId", invocation.getExecutionCallId(),
                    "targetOperationId", "call");
            Map<String, Object> running = Map.of("operationId", "call",
                    "state", "running", "unitName", "qwen-mon-call");
            fixture.transport.controlResult = CompletableFuture.completedFuture(running);
            assertEquals(running, join(fixture.service.control("harness", "runtime", status)));
            assertEquals(status, fixture.transport.lastControl);
            assertEquals(ToolExecutionRecord.State.PREPARED,
                    fixture.executionRepository.findByExecutionCallId(rowId).getState());

            Map<String, Object> stop = Map.of("kind", "monitor-stop",
                    "sessionKey", key, "operationId", invocation.getExecutionCallId(),
                    "targetOperationId", "call");
            // An unproven stop keeps the hold: the watch may still run.
            // 停止が確認できない場合は保持を維持する。監視がまだ動いている可能性がある。
            Map<String, Object> unknown = Map.of("operationId", "call", "state", "unknown");
            fixture.transport.controlResult = CompletableFuture.completedFuture(unknown);
            assertEquals(unknown, join(fixture.service.control("harness", "runtime", stop)));
            assertEquals(ToolExecutionRecord.State.PREPARED,
                    fixture.executionRepository.findByExecutionCallId(rowId).getState());

            Map<String, Object> exited = Map.of("operationId", "call",
                    "state", "exited", "unitName", "qwen-mon-call",
                    "evidence", Map.of("exitSignal", "SIGTERM"));
            fixture.transport.controlResult = CompletableFuture.completedFuture(exited);
            assertEquals(exited, join(fixture.service.control("harness", "runtime", stop)));
            assertEquals(stop, fixture.transport.lastControl);
            ToolExecutionRecord settled = fixture.executionRepository.findByExecutionCallId(rowId);
            assertEquals(ToolExecutionRecord.State.SETTLED, settled.getState());
            assertEquals("exited", settled.getResult().get("state"));
            assertEquals(Map.of("exitSignal", "SIGTERM"), settled.getResult().get("evidence"));

            fixture.transport.controls.clear();
            assertTrue(join(fixture.service.release("harness", "runtime")));
            assertTrue(fixture.transport.controls.isEmpty());
            assertEquals(1, fixture.transport.releaseCalls.get());
        }
    }

    @Test
    void harnessMonitorStopInFlightLeavesTheTurnReleaseHeldNotBusy() throws Exception {
        // The watch's own turn finishes while its auto-stop still waits on
        // the worker: a busy answer would block the whole Session, so the
        // routine release must answer held, and succeed once the stop's
        // evidence settles the row.
        // 監視の自動停止がワーカーの応答待ちのまま、監視のターンが完了する。busy を返すとセッション全体
        // を塞ぐので、通常の解放は held を返し、停止の証拠で行が確定した後に成功する必要がある。
        try (Fixture fixture = monitorFixture()) {
            ToolExecutionRecord invocation = startMonitorWatch(fixture);
            CompletableFuture<Object> answer = new CompletableFuture<>();
            fixture.transport.controlHandler = operation -> "monitor-stop".equals(operation.get("kind"))
                    ? answer
                    : CompletableFuture.completedFuture(Map.of("operationId", "call",
                            "state", "running", "unitName", "qwen-mon-call"));
            CompletionStage<Object> stop = fixture.service.control("harness", "runtime",
                    Map.of("kind", "monitor-stop", "sessionKey", Map.of("tenantId", "tenant",
                            "workspaceId", "workspace", "sessionId", "harness"),
                            "operationId", invocation.getExecutionCallId(), "targetOperationId", "call"));
            assertEquals("runtime_session_held",
                    failure(fixture.service.release("harness", "runtime")).getCode());
            Map<String, Object> exited = Map.of("operationId", "call", "state", "exited",
                    "unitName", "qwen-mon-call", "evidence", Map.of("exitSignal", "SIGTERM"));
            answer.complete(exited);
            assertEquals(exited, join(stop));
            assertTrue(join(fixture.service.release("harness", "runtime")));
            assertEquals(1, fixture.transport.releaseCalls.get());
        }
    }

    @Test
    void harnessMonitorControlEndsNoControlFenceItNeverBegan() throws Exception {
        // A Monitor control runs unfenced, so its completion ends no fence
        // either: a stray end would hide the next fenced control from the
        // release's busy check and release the Session under it (#13896).
        // Monitor の制御にはフェンスがないため、完了時にもフェンスを終了しない。余分な終了処理が入ると、
        // 次のフェンス付き制御を解放時の busy 検査が見失い、その実行中にセッションを解放してしまう
        // （#13896）。
        try (Fixture fixture = monitorFixture()) {
            ToolExecutionRecord invocation = startMonitorWatch(fixture);
            Map<String, Object> exited = Map.of("operationId", "call", "state", "exited",
                    "unitName", "qwen-mon-call", "evidence", Map.of("exitSignal", "SIGTERM"));
            fixture.transport.controlResult = CompletableFuture.completedFuture(exited);
            assertEquals(exited, join(fixture.service.control("harness", "runtime",
                    Map.of("kind", "monitor-stop", "sessionKey", Map.of("tenantId", "tenant",
                            "workspaceId", "workspace", "sessionId", "harness"),
                            "operationId", invocation.getExecutionCallId(), "targetOperationId", "call"))));
            CompletableFuture<Object> control = new CompletableFuture<>();
            fixture.transport.controlResult = control;
            CompletionStage<Object> manifest = fixture.service.control("harness", "runtime",
                    Map.of("kind", "manifest"));
            assertEquals("runtime_session_busy",
                    failure(fixture.service.release("harness", "runtime")).getCode());
            control.complete("ready");
            assertEquals("ready", join(manifest));
            assertTrue(join(fixture.service.release("harness", "runtime")));
        }
    }

    @Test
    void harnessMonitorStopStillReachesItsWatchAfterNewAdmissionCloses() throws Exception {
        // Both Monitor kinds are recovery kinds: a stop the quota owes must
        // reach the watch even once the Harness is draining, where ordinary
        // controls are refused.
        // Monitor の2種類の操作はどちらも復旧用。通常の制御が拒否される Harness のドレイン中でも、
        // クォータに伴う停止要求が監視へ届く必要がある。
        try (Fixture fixture = monitorFixture()) {
            ToolExecutionRecord invocation = startMonitorWatch(fixture);
            fixture.bindingRepository.requestHarnessDrain("tenant", "harness");
            Map<String, Object> key = Map.of("tenantId", "tenant",
                    "workspaceId", "workspace", "sessionId", "harness");
            assertEquals("runtime_admission_closed", failure(fixture.service.control("harness", "runtime",
                    Map.of("kind", "mcp-configure", "operationId", "ordinary", "sessionKey", key))).getCode());
            Map<String, Object> stop = Map.of("kind", "monitor-stop", "sessionKey", key,
                    "operationId", invocation.getExecutionCallId(), "targetOperationId", "call");
            Map<String, Object> exited = Map.of("operationId", "call", "state", "exited",
                    "unitName", "qwen-mon-call", "evidence", Map.of("exitCode", 0));
            fixture.transport.controlResult = CompletableFuture.completedFuture(exited);
            assertEquals(exited, join(fixture.service.control("harness", "runtime", stop)));
            assertEquals(ToolExecutionRecord.State.SETTLED, fixture.executionRepository
                    .findByExecutionCallId(invocation.getExecutionCallId() + ":process").getState());
        }
    }

    @Test
    void harnessMonitorControlRefusesAWatchItsSessionDoesNotOwn() throws Exception {
        try (Fixture fixture = monitorFixture()) {
            ToolExecutionRecord invocation = startMonitorWatch(fixture);
            String rowId = invocation.getExecutionCallId() + ":process";
            // Another Harness Session's watch on the same binding, and a
            // background Shell of this one: neither is this Session's watch.
            // 同じバインディングにある別の Harness セッションの監視と、このセッションのバックグラウンド
            // Shell。どちらもこのセッションの監視には該当しない。
            fixture.executionRepository.findOrCreate(ToolExecutionRecord.prepared(
                    "foreign:process", "foreign:process", invocation.getBindingId(),
                    invocation.getRuntimeGeneration(), "other", "other-runtime", "prompt",
                    "foreign-call", "digest", Map.of("dispatchMode", "background_v3_monitor",
                            "processOf", "foreign", "sessionId", "other-runtime",
                            "promptId", "prompt", "callId", "foreign-call", "argsDigest", "digest")));
            fixture.executionRepository.findOrCreate(ToolExecutionRecord.prepared(
                    "shell:process", "shell:process", invocation.getBindingId(),
                    invocation.getRuntimeGeneration(), "harness", "runtime", "prompt",
                    "shell-call", "digest", Map.of("dispatchMode", "background_v3_process",
                            "processOf", "shell", "sessionId", "runtime",
                            "promptId", "prompt", "callId", "shell-call", "argsDigest", "digest")));
            // One Monitor watch per ownership field, each differing from
            // this Session's watch in exactly that field.
            // 所有権を示す各フィールドについて、このセッションの監視とそのフィールドだけが異なる Monitor
            // の監視を1つずつ用意する。
            Map<String, ToolExecutionRecord> strangers = Map.of(
                    "other-harness", ToolExecutionRecord.prepared("other-harness:process",
                            "other-harness:process", invocation.getBindingId(),
                            invocation.getRuntimeGeneration(), "other", "runtime", "prompt",
                            "other-harness-call", "digest", monitorRow("other-harness", "runtime")),
                    "other-runtime", ToolExecutionRecord.prepared("other-runtime:process",
                            "other-runtime:process", invocation.getBindingId(),
                            invocation.getRuntimeGeneration(), "harness", "other-runtime", "prompt",
                            "other-runtime-call", "digest", monitorRow("other-runtime", "other-runtime")),
                    "other-binding", ToolExecutionRecord.prepared("other-binding:process",
                            "other-binding:process", "other-binding",
                            invocation.getRuntimeGeneration(), "harness", "runtime", "prompt",
                            "other-binding-call", "digest", monitorRow("other-binding", "runtime")),
                    "stale", ToolExecutionRecord.prepared("stale:process",
                            "stale:process", invocation.getBindingId(),
                            invocation.getRuntimeGeneration() + 1, "harness", "runtime", "prompt",
                            "stale-call", "digest", monitorRow("stale", "runtime")));
            strangers.values().forEach(fixture.executionRepository::findOrCreate);
            Map<String, Object> key = Map.of("tenantId", "tenant",
                    "workspaceId", "workspace", "sessionId", "harness");
            for (String stranger : strangers.keySet()) {
                RuntimeBrokerException error = failure(fixture.service.control("harness", "runtime",
                        Map.of("kind", "monitor-stop", "sessionKey", key, "operationId", stranger,
                                "targetOperationId", stranger + "-call")));
                assertEquals("runtime_control_operation_invalid", error.getCode(), stranger);
            }
            List<Map<String, Object>> refused = List.of(
                    Map.of("kind", "monitor-stop", "operationId", invocation.getExecutionCallId(),
                            "targetOperationId", "call", "sessionKey", Map.of("tenantId", "tenant",
                                    "workspaceId", "workspace", "sessionId", "other")),
                    Map.of("kind", "monitor-stop", "sessionKey", key,
                            "operationId", "foreign", "targetOperationId", "foreign-call"),
                    Map.of("kind", "monitor-stop", "sessionKey", key,
                            "operationId", "shell", "targetOperationId", "shell-call"),
                    Map.of("kind", "monitor-stop", "sessionKey", key,
                            "operationId", invocation.getExecutionCallId(),
                            "targetOperationId", "foreign-call"),
                    Map.of("kind", "monitor-status", "sessionKey", key,
                            "operationId", "missing", "targetOperationId", "call"),
                    // Ids no hold row can carry: the ledger's own id bounds
                    // refused them on the way in.
                    // 台帳への登録時に ID の制約で拒否されるため、どの保持行にも現れない ID。
                    Map.of("kind", "monitor-stop", "sessionKey", key,
                            "operationId", invocation.getExecutionCallId() + "\0",
                            "targetOperationId", "call"),
                    Map.of("kind", "monitor-stop", "sessionKey", key,
                            "operationId", "w".repeat(510), "targetOperationId", "call"));
            for (Map<String, Object> operation : refused) {
                RuntimeBrokerException error = failure(fixture.service.control("harness", "runtime", operation));
                assertEquals(400, error.getStatusCode());
                assertEquals("runtime_control_operation_invalid", error.getCode());
            }
            Map<String, Object> own = Map.of("kind", "monitor-stop", "sessionKey", key,
                    "operationId", invocation.getExecutionCallId(), "targetOperationId", "call");
            assertEquals("runtime_session_not_found",
                    failure(fixture.service.control("harness", "new-runtime", own)).getCode());
            assertTrue(fixture.transport.controls.isEmpty());
            for (String id : List.of(rowId, "foreign:process", "shell:process")) {
                assertEquals(ToolExecutionRecord.State.PREPARED,
                        fixture.executionRepository.findByExecutionCallId(id).getState());
            }
        }
    }

    private static Map<String, Object> monitorRow(String processOf, String runtimeSessionId) {
        return Map.of("dispatchMode", "background_v3_monitor", "processOf", processOf,
                "sessionId", runtimeSessionId, "promptId", "prompt",
                "callId", processOf + "-call", "argsDigest", "digest");
    }

    private static Fixture monitorFixture() {
        RuntimePublicationVerifier verifier = new RuntimePublicationVerifier() {
            @Override
            public RuntimePublicationGrant verify(ToolExecutionRecord execution,
                    String publicationId, String token) {
                return new RuntimePublicationGrant(publicationId, token, "https://publisher.test",
                        Map.of("sessionKey", Map.of("tenantId", "tenant", "sessionId", "managed"),
                                "turnId", "prompt", "executionCallId", execution.getExecutionCallId(),
                                "bindingGeneration", "1"));
            }
        };
        return new Fixture(WORKSPACE_SCOPE, verifier);
    }

    /** Starts one Monitor watch on "runtime"; its hold row is admitted live.
     * 「runtime」で Monitor の監視を1つ開始し、有効な保持行を受け付ける。
     */
    private static ToolExecutionRecord startMonitorWatch(Fixture fixture) throws Exception {
        String payload = "{\"toolName\":\"monitor\",\"input\":{\"command\":\"tail -f build.log\",\"is_monitor\":true}}";
        String digest = "sha256:" + HexFormat.of().formatHex(
                MessageDigest.getInstance("SHA-256").digest(payload.getBytes(StandardCharsets.UTF_8)));
        Map<String, Object> detachedCapture = new LinkedHashMap<>();
        detachedCapture.put("captureStatus", "detached");
        detachedCapture.put("captureReason", null);
        detachedCapture.put("manifest", null);
        detachedCapture.put("previewTruncated", false);
        detachedCapture.put("deliveryStatus", "pending");
        Map<String, Object> detachedResult = new LinkedHashMap<>();
        detachedResult.put("executionStatus", "success");
        detachedResult.put("responseParts", List.of(Map.of("text", "started")));
        detachedResult.put("capture", detachedCapture);
        join(fixture.service.acquire("harness", "runtime", "bootstrap"));
        Map<String, Object> reference = Map.of("sessionId", "runtime", "promptId", "prompt",
                "callId", "call", "argsDigest", "sha256:" + "a".repeat(64));
        fixture.transport.executeV3Result = CompletableFuture.completedFuture(
                Map.of("state", "prepared"));
        fixture.transport.statusResult = CompletableFuture.completedFuture(
                Map.of("state", "settled", "result", detachedResult));
        ToolExecutionRecord prepared = join(fixture.service.prepareExecution(
                "harness", "runtime", "key", reference, digest, "pub-1"));
        join(fixture.service.startExecution("harness", "runtime",
                prepared.getExecutionCallId(), payload, "pub-1", "token"));
        awaitExecution(fixture.executionRepository, prepared.getExecutionCallId() + ":process",
                ToolExecutionRecord.State.PREPARED);
        fixture.transport.controls.clear();
        fixture.transport.lastControl = null;
        return prepared;
    }

    @Test
    void drainReleaseStopsARunningBackgroundShellBeforeRefusingBusy() throws Exception {
        String payload = "{\"toolName\":\"run_shell_command\",\"input\":{\"command\":\"tail -f\",\"is_background\":true}}";
        String digest = "sha256:" + HexFormat.of().formatHex(
                MessageDigest.getInstance("SHA-256").digest(payload.getBytes(StandardCharsets.UTF_8)));
        Map<String, Object> detachedCapture = new LinkedHashMap<>();
        detachedCapture.put("captureStatus", "detached");
        detachedCapture.put("captureReason", null);
        detachedCapture.put("manifest", null);
        detachedCapture.put("previewTruncated", false);
        detachedCapture.put("deliveryStatus", "pending");
        Map<String, Object> detachedResult = new LinkedHashMap<>();
        detachedResult.put("executionStatus", "success");
        detachedResult.put("responseParts", java.util.List.of(Map.of("text", "started")));
        detachedResult.put("capture", detachedCapture);
        RuntimePublicationVerifier verifier = new RuntimePublicationVerifier() {
            @Override
            public RuntimePublicationGrant verify(ToolExecutionRecord execution,
                    String publicationId, String token) {
                return new RuntimePublicationGrant(publicationId, token, "https://publisher.test",
                        Map.of("sessionKey", Map.of("tenantId", "tenant", "sessionId", "managed"),
                                "turnId", "prompt", "executionCallId", execution.getExecutionCallId(),
                                "bindingGeneration", "1"));
            }
        };
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE, verifier)) {
            join(fixture.service.acquire("harness", "runtime", "bootstrap"));
            Map<String, Object> reference = Map.of("sessionId", "runtime", "promptId", "prompt",
                    "callId", "call", "argsDigest", "sha256:" + "a".repeat(64));
            fixture.transport.executeV3Result = CompletableFuture.completedFuture(
                    Map.of("state", "prepared"));
            fixture.transport.statusResult = CompletableFuture.completedFuture(
                    Map.of("state", "settled", "result", detachedResult));
            ToolExecutionRecord prepared = join(fixture.service.prepareExecution(
                    "harness", "runtime", "key", reference, digest, "pub-1"));
            join(fixture.service.startExecution("harness", "runtime",
                    prepared.getExecutionCallId(), payload, "pub-1", "token"));
            awaitExecution(fixture.executionRepository, prepared.getExecutionCallId() + ":process",
                    ToolExecutionRecord.State.PREPARED);

            // The shell is still running: the drain sweep issues the stop
            // through the maintenance route — never a speculative release,
            // whose busy answer the transport layer could never even
            // classify — and an unproven stop still answers busy.
            // Shell はまだ実行中。ドレインの走査は保守経路から停止を要求する。応答の busy をトランスポート
            // 層で分類できないため、見込みで解放を試すことはない。停止が確認できない場合も busy を返す。
            fixture.transport.controlHandler = operation -> CompletableFuture
                    .completedFuture(Map.of("operationId", "call", "state", "running"));
            assertEquals("runtime_session_busy",
                    failure(fixture.service.release("harness", "runtime", true)).getCode());
            assertEquals(java.util.List.of("shell-status", "shell-terminate",
                            "shell-status"),
                    fixture.transport.controls.stream()
                            .map(each -> (String) each.get("kind")).toList());
            assertEquals(prepared.getExecutionCallId() + ":process",
                    fixture.transport.controls.get(0).get("operationId"));
            assertEquals("call",
                    fixture.transport.controls.get(0).get("targetOperationId"));
            assertEquals(0, fixture.transport.releaseCalls.get());
            assertEquals(ToolExecutionRecord.State.PREPARED,
                    fixture.executionRepository.findByExecutionCallId(
                            prepared.getExecutionCallId() + ":process").getState());

            // The stop worked: the owner now answers exited with evidence;
            // the next drain settles that evidence and releases for good.
            // 停止に成功し、所有者が終了の証拠付きで exited を返す。次のドレインは証拠をもとに確定して解放
            // を完了する。
            Map<String, Object> exited = new LinkedHashMap<>();
            exited.put("operationId", "call");
            exited.put("state", "exited");
            exited.put("evidence", Map.of("exitCode", 143));
            fixture.transport.controlHandler = null;
            fixture.transport.controlResult = CompletableFuture.completedFuture(exited);
            assertTrue(join(fixture.service.release("harness", "runtime", true)));
            assertEquals(1, fixture.transport.releaseCalls.get());
            ToolExecutionRecord settled = fixture.executionRepository
                    .findByExecutionCallId(prepared.getExecutionCallId() + ":process");
            assertEquals(ToolExecutionRecord.State.SETTLED, settled.getState());
            assertEquals("exited", settled.getResult().get("state"));
            assertEquals("error", settled.getExecutionStatus());
        }
    }

    @Test
    void releaseSweepsADurableOnlyBackgroundRow() throws Exception {
        // A Broker restart before the release leaves a `:process` row the
        // fresh SessionContext never had in memory: the sweep must rebuild
        // its work list from the repository, not from the in-memory index,
        // or the row answers busy forever (R3-56).
        // 解放前に Broker が再起動すると、新しい SessionContext のメモリには存在しなかった :process
        // 行が残る。走査はメモリ内の索引でなくリポジトリから対象一覧を復元しなければならず、さもないと
        // その行は busy を返し続ける（R3-56）。
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            RuntimeSessionRecord session = join(fixture.service.acquire(
                    "harness", "runtime", "bootstrap"));
            String harness = "harness";
            String digest = "sha256:" + "a".repeat(64);
            Map<String, Object> invocationReference = Map.of("sessionId",
                    "runtime", "promptId", "prompt", "callId", "call-b",
                    "argsDigest", digest);
            ToolExecutionRecord invocation = ToolExecutionRecord.prepared(
                    "call-b", "key-b", session.getBindingId(),
                    session.getRuntimeGeneration(), harness, "runtime",
                    "prompt", "call-b", digest, invocationReference);
            ToolExecutionRecord admitted = fixture.bindingRepository
                    .admitExecution(fixture.sessionRepository,
                            fixture.executionRepository, invocation);
            Map<String, Object> detached = new LinkedHashMap<>();
            detached.put("state", "exited");
            detached.put("executionStatus", "success");
            fixture.executionRepository.settlePrepared(admitted, detached,
                    java.time.Instant.now());
            Map<String, Object> processReference = Map.of("dispatchMode",
                    "background_v3_process", "processOf", "call-b",
                    "sessionId", "runtime", "promptId", "prompt", "callId",
                    "call-b", "argsDigest", digest);
            ToolExecutionRecord process = ToolExecutionRecord.prepared(
                    "call-b:process", "call-b:process", session.getBindingId(),
                    session.getRuntimeGeneration(), harness, "runtime",
                    "prompt", "call-b", digest, processReference);
            fixture.bindingRepository.admitExecution(fixture.sessionRepository,
                    fixture.executionRepository, process);

            Map<String, Object> exited = new LinkedHashMap<>();
            exited.put("operationId", "call-b");
            exited.put("state", "exited");
            exited.put("evidence", Map.of("exitCode", 0));
            fixture.transport.controlResult = CompletableFuture.completedFuture(exited);
            assertTrue(join(fixture.service.release("harness", "runtime")));
            ToolExecutionRecord settled = fixture.executionRepository
                    .findByExecutionCallId("call-b:process");
            assertEquals(ToolExecutionRecord.State.SETTLED, settled.getState());
            assertEquals("exited", settled.getResult().get("state"));
        }
    }

    @Test
    void releaseSweepsADurableOnlyMonitorRow() throws Exception {
        // #13889 review R1-47: the durable-only sweep must discover a
        // Monitor hold row, not just a Shell row. The row is admitted
        // straight through the repository, so the process-local index the
        // other monitor tests rely on stays empty.
        // #13889 レビュー R1-47。永続データのみの走査でも Shell と Monitor の両方の保持行を発見できる
        // 必要がある。この行はリポジトリから直接受け付けるため、ほかの Monitor テストが使うプロセス内の
        // 索引は空のままになる。
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            RuntimeSessionRecord session = join(fixture.service.acquire(
                    "harness", "runtime", "bootstrap"));
            String digest = "sha256:" + "a".repeat(64);
            Map<String, Object> invocationReference = Map.of("sessionId",
                    "runtime", "promptId", "prompt", "callId", "call-m",
                    "argsDigest", digest);
            ToolExecutionRecord invocation = ToolExecutionRecord.prepared(
                    "call-m", "key-m", session.getBindingId(),
                    session.getRuntimeGeneration(), "harness", "runtime",
                    "prompt", "call-m", digest, invocationReference);
            ToolExecutionRecord admitted = fixture.bindingRepository
                    .admitExecution(fixture.sessionRepository,
                            fixture.executionRepository, invocation);
            Map<String, Object> detached = new LinkedHashMap<>();
            detached.put("state", "exited");
            detached.put("executionStatus", "success");
            fixture.executionRepository.settlePrepared(admitted, detached,
                    java.time.Instant.now());
            Map<String, Object> processReference = Map.of("dispatchMode",
                    "background_v3_monitor", "processOf", "call-m",
                    "sessionId", "runtime", "promptId", "prompt", "callId",
                    "call-m", "argsDigest", digest);
            ToolExecutionRecord process = ToolExecutionRecord.prepared(
                    "call-m:process", "call-m:process",
                    session.getBindingId(), session.getRuntimeGeneration(),
                    "harness", "runtime", "prompt", "call-m", digest,
                    processReference);
            fixture.bindingRepository.admitExecution(fixture.sessionRepository,
                    fixture.executionRepository, process);

            Map<String, Object> exited = new LinkedHashMap<>();
            exited.put("operationId", "call-m");
            exited.put("state", "exited");
            exited.put("evidence", Map.of("exitCode", 0));
            fixture.transport.controlHandler = operation -> "monitor-stop"
                    .equals(operation.get("kind"))
                            ? CompletableFuture.completedFuture(exited)
                            : CompletableFuture.completedFuture(
                                    Map.of("operationId", "call-m",
                                            "state", "running"));
            assertEquals("runtime_session_held", failure(fixture.service
                    .release("harness", "runtime")).getCode());
            assertTrue(fixture.transport.controls.stream().anyMatch(operation ->
                    "monitor-status".equals(operation.get("kind"))));
            assertTrue(fixture.transport.controls.stream().noneMatch(operation ->
                    "monitor-stop".equals(operation.get("kind"))));

            assertTrue(join(fixture.service.release("harness", "runtime", true)));
            assertEquals(ToolExecutionRecord.State.SETTLED,
                    fixture.executionRepository.findByExecutionCallId(
                            "call-m:process").getState());
            assertTrue(fixture.transport.controls.stream().anyMatch(operation ->
                    "monitor-stop".equals(operation.get("kind"))));
        }
    }

    @Test
    void listActiveHoldRuntimeSessionIdsSpansEveryRuntimeOfTheHarness()
            throws Exception {
        // #13930 R1-2: a reloaded Harness restores the close's drain
        // obligation from this read — the hold rows across every Runtime
        // Session the Harness ever opened, INCLUDING a settled hold whose
        // Session was never released (the row's terminal state is not the
        // discharge; the Session's RELEASED record is), with discharged
        // holds, plain executions and foreign Harness Sessions left out.
        // #13930 R1-2。再読み込みした Harness はこの読み取りで、終了時に必要なドレインを復元する。
        // 対象は過去に開いた全 Runtime セッションの保持行で、保持が確定していてもセッションが未解放なら
        // 含む。解除の証明は行の終端状態ではなく、セッションの RELEASED 記録である。解除済みの保持、
        // 通常の実行、別の Harness セッションは除く。
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            admitHold(fixture, "harness", "runtime-a", "call-a",
                    "background_v3_process");
            admitHold(fixture, "harness", "runtime-b", "call-b",
                    "background_v3_monitor");
            Map<String, Object> exited = new LinkedHashMap<>();
            exited.put("state", "exited");
            exited.put("executionStatus", "success");
            fixture.executionRepository.settlePrepared(
                    admitHold(fixture, "harness", "runtime-exited",
                            "call-exited", "background_v3_process"),
                    exited, java.time.Instant.now());
            fixture.executionRepository.settlePrepared(
                    admitHold(fixture, "harness", "runtime-drained",
                            "call-drained", "background_v3_process"),
                    exited, java.time.Instant.now());
            assertTrue(join(fixture.service.release("harness",
                    "runtime-drained")));
            RuntimeSessionRecord plain = join(fixture.service.acquire(
                    "harness", "runtime-plain", "bootstrap"));
            String digest = "sha256:" + "a".repeat(64);
            fixture.executionRepository.findOrCreate(ToolExecutionRecord.prepared(
                    "call-plain", "key-plain", plain.getBindingId(),
                    plain.getRuntimeGeneration(), "harness", "runtime-plain",
                    "prompt", "call-plain", digest,
                    Map.of("sessionId", "runtime-plain", "promptId", "prompt",
                            "callId", "call-plain", "argsDigest", digest)));
            admitHold(fixture, "foreign-harness", "runtime-x", "call-x",
                    "background_v3_process");

            assertEquals(Set.of("runtime-a", "runtime-b", "runtime-exited"),
                    Set.copyOf(join(fixture.service
                            .listActiveHoldRuntimeSessionIds("harness"))));
            assertTrue(join(fixture.service
                    .listActiveHoldRuntimeSessionIds("unknown-harness"))
                    .isEmpty());
        }
    }

    @Test
    void listActiveHoldRuntimeSessionIdsPagesPastAHundredHolds()
            throws Exception {
        // The answer must carry every live hold's Runtime Session, not just
        // the first page: a cursor that stops at 100 silently drops the
        // rest, and the restarted close never drains them.
        // 最初のページだけでなく、有効な保持すべてについて Runtime セッションを返す。カーソルが100件で
        // 停止すると残りが黙って除外され、再開した終了処理がそれらをドレインできない。
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            Set<String> expected = new HashSet<>();
            for (int i = 0; i < 101; i++) {
                String runtime = String.format("runtime-%03d", i);
                admitHold(fixture, "harness", runtime, "call-" + i,
                        "background_v3_process");
                expected.add(runtime);
            }
            fixture.sessionRepository.batchReads.set(0);
            fixture.sessionRepository.pointReads.set(0);
            assertEquals(expected, Set.copyOf(join(fixture.service
                    .listActiveHoldRuntimeSessionIds("harness"))));
            // #13986 review R1-9: the release state resolves in one read per
            // hundred candidates, never one point read per candidate.
            // #13986 レビュー R1-9。解放状態の取得は候補100件につき読み取り1回とし、候補ごとの個別読み取り
            // は行わない。
            assertEquals(2, fixture.sessionRepository.batchReads.get());
            assertEquals(0, fixture.sessionRepository.pointReads.get());
        }
    }

    @Test
    void activeHoldsSurviveTheHoldSettlingUntilTheSessionIsReleased()
            throws Exception {
        // #13986 review (doudouOUC): a terminal hold row is not proof the
        // Runtime Session was released — the routine release was refused
        // `runtime_session_held` while the run was live, the run's exit
        // settles the row, and the restart inventory must still owe the
        // drain until the Session's RELEASED record lands.
        // #13986 レビュー（doudouOUC）。保持行が終端状態でも、Runtime セッションの解放は証明されない。
        // 稼働中は通常の解放が runtime_session_held で拒否され、終了時に行が確定する。セッションの
        // RELEASED 記録が入るまで、再起動時の一覧にはドレイン対象として残す必要がある。
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            ToolExecutionRecord hold = admitHold(fixture, "harness",
                    "runtime-held", "call-h", "background_v3_process");
            assertEquals("runtime_session_held", failure(fixture.service
                    .release("harness", "runtime-held")).getCode());
            Map<String, Object> exited = new LinkedHashMap<>();
            exited.put("state", "exited");
            exited.put("executionStatus", "success");
            fixture.executionRepository.settlePrepared(hold, exited,
                    Instant.now());
            assertEquals(List.of("runtime-held"), join(fixture.service
                    .listActiveHoldRuntimeSessionIds("harness")));
            assertTrue(join(fixture.service.release("harness", "runtime-held",
                    true)));
            assertTrue(join(fixture.service
                    .listActiveHoldRuntimeSessionIds("harness")).isEmpty());
        }
    }

    private static ToolExecutionRecord admitHold(Fixture fixture,
            String harness, String runtime, String callId,
            String dispatchMode) throws Exception {
        RuntimeSessionRecord session = join(fixture.service.acquire(
                harness, runtime, "bootstrap"));
        String digest = "sha256:" + "a".repeat(64);
        Map<String, Object> reference = Map.of("dispatchMode", dispatchMode,
                "sessionId", runtime, "promptId", "prompt", "callId", callId,
                "argsDigest", digest);
        return fixture.bindingRepository.admitExecution(
                fixture.sessionRepository, fixture.executionRepository,
                ToolExecutionRecord.prepared(callId + ":process",
                        callId + ":process", session.getBindingId(),
                        session.getRuntimeGeneration(), harness, runtime,
                        "prompt", callId, digest, reference));
    }

    @Test
    void reacquireSettlesAProvablyExitedBackgroundProcess() throws Exception {
        // #13533 B1: a natural exit before a Broker restart must still
        // settle from evidence when the Session is re-acquired — the scan
        // otherwise skips PREPARED `:process` rows forever.
        // #13533 B1。Broker 再起動前に自然終了していれば、セッションを再取得した際も証拠に基づいて確定
        // できる必要がある。さもないと走査は PREPARED の :process 行を以後も無視し続ける。
        var source = newDataSource("broker-recovery");
        var bindings = new JdbcRuntimeBindingRepository(source,
                new AesGcmSecretProtector("test", new byte[32]));
        var sessions = new JdbcRuntimeSessionRepository(source);
        var executions = new JdbcToolExecutionRepository(source);
        var recovery = new RuntimeRecoveryContract.Fixture(bindings, sessions,
                executions, "bg-exit");
        String processId = admitDetachedBackgroundProcess(bindings, sessions,
                executions, recovery, "call");

        Map<String, Object> exited = new LinkedHashMap<>();
        exited.put("operationId", "call");
        exited.put("state", "exited");
        exited.put("evidence", Map.of("exitCode", 0));
        FakeTransport transport = new FakeTransport();
        transport.controlResult = CompletableFuture.completedFuture(exited);
        RuntimeScope scope = recovery.binding.getRequest().getScope();
        try (var service = new RuntimeBrokerService(
                ignored -> CompletableFuture.completedFuture(scope),
                readyAdoptionProvisioner(), transport, bindings, sessions,
                executions, "restarted", Duration.ofSeconds(10),
                Duration.ofSeconds(10))) {
            join(service.acquire(recovery.session.getSession()
                    .getHarnessSessionId(), recovery.session
                    .getRuntimeSessionId(), "bootstrap"));
            ToolExecutionRecord settled = awaitExecution(executions,
                    processId, ToolExecutionRecord.State.SETTLED);
            assertEquals("exited", settled.getResult().get("state"));
            assertTrue(transport.controls.stream().anyMatch(operation ->
                    "shell-status".equals(operation.get("kind"))
                            && processId.equals(operation.get("operationId"))));
        }
    }

    @Test
    void reacquireKeepsAnUnprovableBackgroundProcessHold() throws Exception {
        // The same scan arm must never settle what the owner cannot prove:
        // an unknown answer keeps the row and its hold.
        // 同じ走査処理でも、所有者が確認できないものを確定してはならない。unknown という応答なら行も保持
        // も残す。
        var source = newDataSource("broker-recovery");
        var bindings = new JdbcRuntimeBindingRepository(source,
                new AesGcmSecretProtector("test", new byte[32]));
        var sessions = new JdbcRuntimeSessionRepository(source);
        var executions = new JdbcToolExecutionRepository(source);
        var recovery = new RuntimeRecoveryContract.Fixture(bindings, sessions,
                executions, "bg-hold");
        String processId = admitDetachedBackgroundProcess(bindings, sessions,
                executions, recovery, "call");

        FakeTransport transport = new FakeTransport();
        transport.controlResult = CompletableFuture.completedFuture(
                Map.of("operationId", "call", "state", "unknown"));
        RuntimeScope scope = recovery.binding.getRequest().getScope();
        try (var service = new RuntimeBrokerService(
                ignored -> CompletableFuture.completedFuture(scope),
                readyAdoptionProvisioner(), transport, bindings, sessions,
                executions, "restarted", Duration.ofSeconds(10),
                Duration.ofSeconds(10))) {
            join(service.acquire(recovery.session.getSession()
                    .getHarnessSessionId(), recovery.session
                    .getRuntimeSessionId(), "bootstrap"));
            await(() -> transport.controls.stream().anyMatch(operation ->
                    "shell-status".equals(operation.get("kind"))
                            && processId.equals(operation.get("operationId"))));
            assertEquals(ToolExecutionRecord.State.PREPARED,
                    executions.findByExecutionCallId(processId).getState());
            // The re-acquired hold is unproven: the routine release answers
            // held, and the scan never issued a stop for it.
            // 再取得した保持について終了の確証がない。通常の解放は held を返し、走査は停止要求を出してい
            // ない。
            assertEquals("runtime_session_held",
                    failure(service.release(recovery.session.getSession()
                            .getHarnessSessionId(), recovery.session
                            .getRuntimeSessionId())).getCode());
            assertTrue(transport.controls.stream()
                    .noneMatch(operation -> "shell-terminate"
                            .equals(operation.get("kind"))));
        }
    }

    @Test
    void drainReleaseStopsAReacquiredBackgroundHold() throws Exception {
        // #13889 review R1-48: the backfill that reaches a post-restart hold
        // was pinned only on the routine arm. A drain must issue the stop
        // and settle the row, not merely refuse busy.
        // #13889 レビュー R1-48。再起動後の保持を拾う補完処理は、従来は通常の解放でのみ検証していた。
        // ドレインの場合は busy で拒否するだけでなく、停止を要求して行を確定する必要がある。
        var source = newDataSource("broker-recovery");
        var bindings = new JdbcRuntimeBindingRepository(source,
                new AesGcmSecretProtector("test", new byte[32]));
        var sessions = new JdbcRuntimeSessionRepository(source);
        var executions = new JdbcToolExecutionRepository(source);
        var recovery = new RuntimeRecoveryContract.Fixture(bindings, sessions,
                executions, "bg-drain");
        String processId = admitDetachedBackgroundProcess(bindings, sessions,
                executions, recovery, "call");

        FakeTransport transport = new FakeTransport();
        transport.controlHandler = operation -> "shell-terminate"
                .equals(operation.get("kind"))
                        ? CompletableFuture.completedFuture(
                                Map.of("operationId", processId,
                                        "state", "exited",
                                        "evidence", Map.of("exitCode", 0)))
                        : CompletableFuture.completedFuture(
                                Map.of("operationId", processId,
                                        "state", "running"));
        RuntimeScope scope = recovery.binding.getRequest().getScope();
        try (var service = new RuntimeBrokerService(
                ignored -> CompletableFuture.completedFuture(scope),
                readyAdoptionProvisioner(), transport, bindings, sessions,
                executions, "restarted", Duration.ofSeconds(10),
                Duration.ofSeconds(10))) {
            String harness = recovery.session.getSession()
                    .getHarnessSessionId();
            String runtime = recovery.session.getRuntimeSessionId();
            join(service.acquire(harness, runtime, "bootstrap"));
            assertTrue(join(service.release(harness, runtime, true)));
            assertEquals(ToolExecutionRecord.State.SETTLED,
                    executions.findByExecutionCallId(processId).getState());
            assertTrue(transport.controls.stream().anyMatch(operation ->
                    "shell-status".equals(operation.get("kind"))));
            assertTrue(transport.controls.stream().anyMatch(operation ->
                    "shell-terminate".equals(operation.get("kind"))));
        }
    }

    @Test
    void drainKeepsAReacquiredHoldWhoseStopIsUnproven() throws Exception {
        // #13889 review R1-48: an unproven stop keeps the hold and answers
        // busy; a speculative settle would tear the Runtime down under a
        // live run.
        // #13889 レビュー R1-48。停止の証拠がない場合は保持を残して busy を返す。見込みで確定すると、
        // 処理が稼働している間に Runtime を破棄してしまう。
        var source = newDataSource("broker-recovery");
        var bindings = new JdbcRuntimeBindingRepository(source,
                new AesGcmSecretProtector("test", new byte[32]));
        var sessions = new JdbcRuntimeSessionRepository(source);
        var executions = new JdbcToolExecutionRepository(source);
        var recovery = new RuntimeRecoveryContract.Fixture(bindings, sessions,
                executions, "bg-drain-unknown");
        String processId = admitDetachedBackgroundProcess(bindings, sessions,
                executions, recovery, "call");

        FakeTransport transport = new FakeTransport();
        transport.controlHandler = operation -> "shell-terminate"
                .equals(operation.get("kind"))
                        ? CompletableFuture.completedFuture(
                                Map.of("operationId", processId,
                                        "state", "unknown"))
                        : CompletableFuture.completedFuture(
                                Map.of("operationId", processId,
                                        "state", "running"));
        RuntimeScope scope = recovery.binding.getRequest().getScope();
        try (var service = new RuntimeBrokerService(
                ignored -> CompletableFuture.completedFuture(scope),
                readyAdoptionProvisioner(), transport, bindings, sessions,
                executions, "restarted", Duration.ofSeconds(10),
                Duration.ofSeconds(10))) {
            String harness = recovery.session.getSession()
                    .getHarnessSessionId();
            String runtime = recovery.session.getRuntimeSessionId();
            join(service.acquire(harness, runtime, "bootstrap"));
            assertEquals("runtime_session_busy",
                    failure(service.release(harness, runtime, true)).getCode());
            assertEquals(ToolExecutionRecord.State.PREPARED,
                    executions.findByExecutionCallId(processId).getState());
        }
    }

    @Test
    void reacquireNeverFailsAnAcquireOnAnObservationFailure() throws Exception {
        // The observation is best-effort maintenance: a broken control
        // channel keeps the row's hold and must not fail the acquire.
        // 状態の観測は可能な範囲で行う保守処理。制御チャネルが故障しても行の保持を維持し、取得を失敗させ
        // てはならない。
        var source = newDataSource("broker-recovery");
        var bindings = new JdbcRuntimeBindingRepository(source,
                new AesGcmSecretProtector("test", new byte[32]));
        var sessions = new JdbcRuntimeSessionRepository(source);
        var executions = new JdbcToolExecutionRepository(source);
        var recovery = new RuntimeRecoveryContract.Fixture(bindings, sessions,
                executions, "bg-fault");
        String processId = admitDetachedBackgroundProcess(bindings, sessions,
                executions, recovery, "call");

        FakeTransport transport = new FakeTransport();
        transport.controlError = new AssertionError("control down");
        RuntimeScope scope = recovery.binding.getRequest().getScope();
        try (var service = new RuntimeBrokerService(
                ignored -> CompletableFuture.completedFuture(scope),
                readyAdoptionProvisioner(), transport, bindings, sessions,
                executions, "restarted", Duration.ofSeconds(10),
                Duration.ofSeconds(10))) {
            join(service.acquire(recovery.session.getSession()
                    .getHarnessSessionId(), recovery.session
                    .getRuntimeSessionId(), "bootstrap"));
            await(() -> transport.controls.stream().anyMatch(operation ->
                    "shell-status".equals(operation.get("kind"))
                            && processId.equals(operation.get("operationId"))));
            assertEquals(ToolExecutionRecord.State.PREPARED,
                    executions.findByExecutionCallId(processId).getState());
        }
    }

    @Test
    void reacquireSkipsABackgroundRowWhoseInvocationIsGone() throws Exception {
        // A row whose start invocation is not in the repository is nobody's
        // to observe: the scan skips it without asking the owner anything.
        // 開始時の呼び出しをリポジトリで確認できない行は、観測する所有者を特定できない。
        // 走査は所有者に問い合わせずにその行を飛ばす。
        var source = newDataSource("broker-recovery");
        var bindings = new JdbcRuntimeBindingRepository(source,
                new AesGcmSecretProtector("test", new byte[32]));
        var sessions = new JdbcRuntimeSessionRepository(source);
        var executions = new JdbcToolExecutionRepository(source);
        var recovery = new RuntimeRecoveryContract.Fixture(bindings, sessions,
                executions, "bg-orphan");
        bindings.releaseOperation(recovery.binding.getBindingId(), "recovery",
                recovery.binding.getOperationGeneration());
        String harness = recovery.session.getSession().getHarnessSessionId();
        String runtimeSession = recovery.session.getRuntimeSessionId();
        bindings.admitExecution(sessions, executions,
                ToolExecutionRecord.prepared("orphan:process", "orphan:process",
                        recovery.binding.getBindingId(),
                        recovery.binding.getGeneration(), harness,
                        runtimeSession, "turn", "call", "digest",
                        Map.of("dispatchMode", "background_v3_process",
                                "processOf", "missing", "sessionId",
                                runtimeSession, "promptId", "turn", "callId",
                                "call", "argsDigest", "digest")));

        FakeTransport transport = new FakeTransport();
        RuntimeScope scope = recovery.binding.getRequest().getScope();
        try (var service = new RuntimeBrokerService(
                ignored -> CompletableFuture.completedFuture(scope),
                readyAdoptionProvisioner(), transport, bindings, sessions,
                executions, "restarted", Duration.ofSeconds(10),
                Duration.ofSeconds(10))) {
            join(service.acquire(harness, runtimeSession, "bootstrap"));
            Thread.sleep(200);
            assertEquals(ToolExecutionRecord.State.PREPARED,
                    executions.findByExecutionCallId("orphan:process")
                            .getState());
            assertTrue(transport.controls.stream().noneMatch(operation ->
                    "shell-status".equals(operation.get("kind"))));
        }
    }

    @Test
    void reacquireNeverWaitsOnABackgroundObservation() throws Exception {
        // The scan's observation is maintenance, not a gate: an acquire
        // must complete while the observation's control is still in flight.
        // 走査時の観測は保守処理である。観測用の制御が処理中でも取得は完了できなければならない。
        var source = newDataSource("broker-recovery");
        var bindings = new JdbcRuntimeBindingRepository(source,
                new AesGcmSecretProtector("test", new byte[32]));
        var sessions = new JdbcRuntimeSessionRepository(source);
        var executions = new JdbcToolExecutionRepository(source);
        var recovery = new RuntimeRecoveryContract.Fixture(bindings, sessions,
                executions, "bg-async");
        String processId = admitDetachedBackgroundProcess(bindings, sessions,
                executions, recovery, "call");

        Map<String, Object> exited = new LinkedHashMap<>();
        exited.put("operationId", "call");
        exited.put("state", "exited");
        exited.put("evidence", Map.of("exitCode", 0));
        FakeTransport transport = new FakeTransport();
        transport.controlResult = CompletableFuture.completedFuture(exited);
        transport.controlEntered = new CountDownLatch(1);
        transport.continueControl = new CountDownLatch(1);
        RuntimeScope scope = recovery.binding.getRequest().getScope();
        try (var service = new RuntimeBrokerService(
                ignored -> CompletableFuture.completedFuture(scope),
                readyAdoptionProvisioner(), transport, bindings, sessions,
                executions, "restarted", Duration.ofSeconds(10),
                Duration.ofSeconds(10))) {
            join(service.acquire(recovery.session.getSession()
                    .getHarnessSessionId(), recovery.session
                    .getRuntimeSessionId(), "bootstrap"));
            assertTrue(transport.controlEntered.await(10,
                    TimeUnit.SECONDS));
            assertEquals(ToolExecutionRecord.State.PREPARED,
                    executions.findByExecutionCallId(processId).getState());
            transport.continueControl.countDown();
            awaitExecution(executions, processId,
                    ToolExecutionRecord.State.SETTLED);
        }
    }

    @Test
    void releaseSettlesWhileAScanObservationIsInFlight() throws Exception {
        // A scan observation outstanding at release must not hold
        // activeControls past the sweep's own proof: the sweep settles the
        // row and the release succeeds (#13830 review).
        // 解放時に走査の観測が未完了でも、解放処理自身の走査で証拠を得た後まで activeControls を保持して
        // はならない。走査で行を確定し、解放が成功する（#13830 レビュー）。
        var source = newDataSource("broker-recovery");
        var bindings = new JdbcRuntimeBindingRepository(source,
                new AesGcmSecretProtector("test", new byte[32]));
        var sessions = new JdbcRuntimeSessionRepository(source);
        var executions = new JdbcToolExecutionRepository(source);
        var recovery = new RuntimeRecoveryContract.Fixture(bindings, sessions,
                executions, "bg-overlap");
        String processId = admitDetachedBackgroundProcess(bindings, sessions,
                executions, recovery, "call");

        Map<String, Object> exited = new LinkedHashMap<>();
        exited.put("operationId", "call");
        exited.put("state", "exited");
        exited.put("evidence", Map.of("exitCode", 0));
        FakeTransport transport = new FakeTransport();
        AtomicInteger controlCalls = new AtomicInteger();
        CompletableFuture<Object> neverAnswered = new CompletableFuture<>();
        transport.controlHandler = operation ->
                controlCalls.incrementAndGet() == 1
                        ? neverAnswered
                        : CompletableFuture.completedFuture(exited);
        RuntimeScope scope = recovery.binding.getRequest().getScope();
        try (var service = new RuntimeBrokerService(
                ignored -> CompletableFuture.completedFuture(scope),
                readyAdoptionProvisioner(), transport, bindings, sessions,
                executions, "restarted", Duration.ofSeconds(10),
                Duration.ofSeconds(10))) {
            String harness = recovery.session.getSession()
                    .getHarnessSessionId();
            String runtimeSession = recovery.session.getRuntimeSessionId();
            join(service.acquire(harness, runtimeSession, "bootstrap"));
            await(() -> controlCalls.get() >= 1);
            assertEquals(ToolExecutionRecord.State.PREPARED,
                    executions.findByExecutionCallId(processId).getState());
            assertTrue(join(service.release(harness, runtimeSession)));
            assertEquals(ToolExecutionRecord.State.SETTLED,
                    executions.findByExecutionCallId(processId).getState());
        }
    }

    /** Seeds a settled-detached invocation plus its live `:process` row.
     * 切り離した状態で確定済みの呼び出しと、まだ有効な :process 行を用意する。
     */
    private static String admitDetachedBackgroundProcess(
            RuntimeBindingRepository bindings,
            RuntimeSessionRepository sessions,
            ToolExecutionRepository executions,
            RuntimeRecoveryContract.Fixture recovery, String callSuffix) {
        bindings.releaseOperation(recovery.binding.getBindingId(), "recovery",
                recovery.binding.getOperationGeneration());
        String harness = recovery.session.getSession().getHarnessSessionId();
        String runtimeSession = recovery.session.getRuntimeSessionId();
        ToolExecutionRecord invocation = recovery.prepare(callSuffix);
        Map<String, Object> detached = new LinkedHashMap<>();
        detached.put("state", "exited");
        detached.put("executionStatus", "success");
        executions.settlePrepared(invocation, detached, Instant.now());
        String invocationId = invocation.getExecutionCallId();
        String processId = invocationId + ":process";
        bindings.admitExecution(sessions, executions,
                ToolExecutionRecord.prepared(processId, processId,
                        recovery.binding.getBindingId(),
                        recovery.binding.getGeneration(), harness,
                        runtimeSession, "turn", callSuffix, "digest",
                        Map.of("dispatchMode", "background_v3_process",
                                "processOf", invocationId, "sessionId",
                                runtimeSession, "promptId", "turn", "callId",
                                callSuffix, "argsDigest", "digest")));
        return processId;
    }

    private static RuntimeProvisioner readyAdoptionProvisioner() {
        return new LostDomainProvisioner() {
            @Override
            public CompletionStage<RuntimeObservation> reconcile(
                    RuntimeProvisionRequest request, RuntimeProvisionSeed seed,
                    RuntimeResourceHandle handle, RuntimeLease lastLease) {
                return CompletableFuture.completedFuture(
                        RuntimeObservation.ready(handle,
                                URI.create("http://127.0.0.1:2345"),
                                seed.getProvisionalRuntimeId(),
                                seed.getLeaseId(), seed.getEpoch()));
            }

            @Override
            public boolean supportsStartupRecovery(
                    RuntimeResourceHandle handle) {
                return true;
            }
        };
    }

    @Test
    void drainReleaseSettlesARunningBackgroundShellOnceTheStopProvesIt() throws Exception {
        String payload = "{\"toolName\":\"run_shell_command\",\"input\":{\"command\":\"tail -f\",\"is_background\":true}}";
        String digest = "sha256:" + HexFormat.of().formatHex(
                MessageDigest.getInstance("SHA-256").digest(payload.getBytes(StandardCharsets.UTF_8)));
        Map<String, Object> detachedCapture = new LinkedHashMap<>();
        detachedCapture.put("captureStatus", "detached");
        detachedCapture.put("captureReason", null);
        detachedCapture.put("manifest", null);
        detachedCapture.put("previewTruncated", false);
        detachedCapture.put("deliveryStatus", "pending");
        Map<String, Object> detachedResult = new LinkedHashMap<>();
        detachedResult.put("executionStatus", "success");
        detachedResult.put("responseParts", java.util.List.of(Map.of("text", "started")));
        detachedResult.put("capture", detachedCapture);
        RuntimePublicationVerifier verifier = new RuntimePublicationVerifier() {
            @Override
            public RuntimePublicationGrant verify(ToolExecutionRecord execution,
                    String publicationId, String token) {
                return new RuntimePublicationGrant(publicationId, token, "https://publisher.test",
                        Map.of("sessionKey", Map.of("tenantId", "tenant", "sessionId", "managed"),
                                "turnId", "prompt", "executionCallId", execution.getExecutionCallId(),
                                "bindingGeneration", "1"));
            }
        };
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE, verifier)) {
            join(fixture.service.acquire("harness", "runtime", "bootstrap"));
            Map<String, Object> reference = Map.of("sessionId", "runtime", "promptId", "prompt",
                    "callId", "call", "argsDigest", "sha256:" + "a".repeat(64));
            fixture.transport.executeV3Result = CompletableFuture.completedFuture(
                    Map.of("state", "prepared"));
            fixture.transport.statusResult = CompletableFuture.completedFuture(
                    Map.of("state", "settled", "result", detachedResult));
            ToolExecutionRecord prepared = join(fixture.service.prepareExecution(
                    "harness", "runtime", "key", reference, digest, "pub-1"));
            join(fixture.service.startExecution("harness", "runtime",
                    prepared.getExecutionCallId(), payload, "pub-1", "token"));
            awaitExecution(fixture.executionRepository, prepared.getExecutionCallId() + ":process",
                    ToolExecutionRecord.State.PREPARED);

            // One drain begins while the stop evidence already came back:
            // the swept row settles in the same attempt.
            // ドレイン開始時には停止の証拠がすでに返っているため、その1回の走査で行を確定する。
            fixture.transport.controlHandler = operation -> CompletableFuture
                    .completedFuture("shell-terminate".equals(operation.get("kind"))
                            ? Map.of("operationId", "call", "state", "exited",
                                    "evidence", Map.of("exitCode", 143))
                            : Map.of("operationId", "call", "state", "running"));
            assertTrue(join(fixture.service.release("harness", "runtime", true)));
            assertEquals(java.util.List.of("shell-status", "shell-terminate"),
                    fixture.transport.controls.stream()
                            .map(each -> (String) each.get("kind")).toList());
            ToolExecutionRecord settled = fixture.executionRepository
                    .findByExecutionCallId(prepared.getExecutionCallId() + ":process");
            assertEquals(ToolExecutionRecord.State.SETTLED, settled.getState());
            assertEquals("exited", settled.getResult().get("state"));
            assertEquals(Map.of("exitCode", 143), settled.getResult().get("evidence"));
            assertEquals("error", settled.getExecutionStatus());
            assertEquals(1, fixture.transport.releaseCalls.get());
        }
    }

    @Test
    void cancelRefusesASettleWithoutEvidenceForABackgroundProcess() throws Exception {
        String payload = "{\"toolName\":\"run_shell_command\",\"input\":{\"command\":\"tail -f\",\"is_background\":true}}";
        String digest = "sha256:" + HexFormat.of().formatHex(
                MessageDigest.getInstance("SHA-256").digest(payload.getBytes(StandardCharsets.UTF_8)));
        Map<String, Object> detachedCapture = new LinkedHashMap<>();
        detachedCapture.put("captureStatus", "detached");
        detachedCapture.put("captureReason", null);
        detachedCapture.put("manifest", null);
        detachedCapture.put("previewTruncated", false);
        detachedCapture.put("deliveryStatus", "pending");
        Map<String, Object> detachedResult = new LinkedHashMap<>();
        detachedResult.put("executionStatus", "success");
        detachedResult.put("responseParts", java.util.List.of(Map.of("text", "started")));
        detachedResult.put("capture", detachedCapture);
        RuntimePublicationVerifier verifier = new RuntimePublicationVerifier() {
            @Override
            public RuntimePublicationGrant verify(ToolExecutionRecord execution,
                    String publicationId, String token) {
                return new RuntimePublicationGrant(publicationId, token, "https://publisher.test",
                        Map.of("sessionKey", Map.of("tenantId", "tenant", "sessionId", "managed"),
                                "turnId", "prompt", "executionCallId", execution.getExecutionCallId(),
                                "bindingGeneration", "1"));
            }
        };
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE, verifier)) {
            join(fixture.service.acquire("harness", "runtime", "bootstrap"));
            Map<String, Object> reference = Map.of("sessionId", "runtime", "promptId", "prompt",
                    "callId", "call", "argsDigest", "sha256:" + "a".repeat(64));
            fixture.transport.executeV3Result = CompletableFuture.completedFuture(
                    Map.of("state", "prepared"));
            fixture.transport.statusResult = CompletableFuture.completedFuture(
                    Map.of("state", "settled", "result", detachedResult));
            ToolExecutionRecord prepared = join(fixture.service.prepareExecution(
                    "harness", "runtime", "key", reference, digest, "pub-1"));
            join(fixture.service.startExecution("harness", "runtime",
                    prepared.getExecutionCallId(), payload, "pub-1", "token"));
            awaitExecution(fixture.executionRepository, prepared.getExecutionCallId() + ":process",
                    ToolExecutionRecord.State.PREPARED);

            // Cancelling the derived row must never settle a live process as
            // cancelled: it settles only on the owner's stop evidence.
            // 派生行をキャンセルしても、稼働中のプロセスをキャンセル済みとして確定してはならない。
            // 所有者が停止の証拠を返したときだけ確定する。
            assertEquals("runtime_execution_conflict",
                    failure(fixture.service.cancelExecution("harness", "runtime",
                            prepared.getExecutionCallId() + ":process")).getCode());
            ToolExecutionRecord row = fixture.executionRepository
                    .findByExecutionCallId(prepared.getExecutionCallId() + ":process");
            assertEquals(ToolExecutionRecord.State.PREPARED, row.getState());
            assertFalse(row.isTerminal());
            assertTrue(fixture.executionRepository.hasActiveByRuntimeSession(
                    row.getBindingId(), row.getRuntimeGeneration(), "runtime"));
        }
    }

    @Test
    void acknowledgeOfADetachedHandleNeverPinsItsControl() throws Exception {
        String payload = "{\"toolName\":\"run_shell_command\",\"input\":{\"command\":\"pwd\",\"is_background\":true}}";
        String digest = "sha256:" + HexFormat.of().formatHex(
                MessageDigest.getInstance("SHA-256").digest(payload.getBytes(StandardCharsets.UTF_8)));
        Map<String, Object> detachedCapture = new LinkedHashMap<>();
        detachedCapture.put("captureStatus", "detached");
        detachedCapture.put("captureReason", null);
        detachedCapture.put("manifest", null);
        detachedCapture.put("previewTruncated", false);
        detachedCapture.put("deliveryStatus", "pending");
        Map<String, Object> detachedResult = new LinkedHashMap<>();
        detachedResult.put("executionStatus", "success");
        detachedResult.put("responseParts", java.util.List.of(Map.of("text", "started")));
        detachedResult.put("capture", detachedCapture);
        RuntimePublicationVerifier verifier = new RuntimePublicationVerifier() {
            @Override
            public RuntimePublicationGrant verify(ToolExecutionRecord execution,
                    String publicationId, String token) {
                return new RuntimePublicationGrant(publicationId, token, "https://publisher.test",
                        Map.of("sessionKey", Map.of("tenantId", "tenant", "sessionId", "managed"),
                                "turnId", "prompt", "executionCallId", execution.getExecutionCallId(),
                                "bindingGeneration", "1"));
            }

            @Override
            public Map<String, Object> receipt(ToolExecutionRecord execution) {
                throw new AssertionError("Detached family has no publication receipt to compare");
            }
        };
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE, verifier)) {
            join(fixture.service.acquire("harness", "runtime", "bootstrap"));
            Map<String, Object> reference = Map.of("sessionId", "runtime", "promptId", "prompt",
                    "callId", "call", "argsDigest", "sha256:" + "a".repeat(64));
            fixture.transport.executeV3Result = CompletableFuture.completedFuture(
                    Map.of("state", "prepared"));
            fixture.transport.statusResult = CompletableFuture.completedFuture(
                    Map.of("state", "settled", "result", detachedResult));
            ToolExecutionRecord prepared = join(fixture.service.prepareExecution(
                    "harness", "runtime", "key", reference, digest, "pub-1"));
            join(fixture.service.startExecution("harness", "runtime",
                    prepared.getExecutionCallId(), payload, "pub-1", "token"));
            awaitExecution(fixture.executionRepository,
                    prepared.getExecutionCallId(), ToolExecutionRecord.State.SETTLED);

            Map<String, Object> wrong = new LinkedHashMap<>();
            wrong.put("executionCallId", prepared.getExecutionCallId());
            wrong.put("manifest", null);
            wrong.put("deliveryStatus", "pending");
            wrong.put("historyRevision", null);
            assertEquals("runtime_execution_conflict",
                    failure(fixture.service.acknowledgeExecution("harness",
                            "runtime", prepared.getExecutionCallId(), wrong))
                            .getCode());
            // The refused acknowledge left no control behind: the release
            // afterwards sweeps the row and completes, never answers busy.
            // 確認応答が拒否されても制御操作は残らない。その後の解放は行を走査して完了し、busy
            // を返さない。
            fixture.transport.controlResult = CompletableFuture.completedFuture(
                    Map.of("operationId", "call", "state", "exited",
                            "evidence", Map.of("exitCode", 0)));
            assertTrue(join(fixture.service.release("harness", "runtime")));
        }
    }

    @Test
    void concurrentReleasesJoinOneSweepAndOneRelease() throws Exception {
        String payload = "{\"toolName\":\"run_shell_command\",\"input\":{\"command\":\"tail -f\",\"is_background\":true}}";
        String digest = "sha256:" + HexFormat.of().formatHex(
                MessageDigest.getInstance("SHA-256").digest(payload.getBytes(StandardCharsets.UTF_8)));
        Map<String, Object> detachedCapture = new LinkedHashMap<>();
        detachedCapture.put("captureStatus", "detached");
        detachedCapture.put("captureReason", null);
        detachedCapture.put("manifest", null);
        detachedCapture.put("previewTruncated", false);
        detachedCapture.put("deliveryStatus", "pending");
        Map<String, Object> detachedResult = new LinkedHashMap<>();
        detachedResult.put("executionStatus", "success");
        detachedResult.put("responseParts", java.util.List.of(Map.of("text", "started")));
        detachedResult.put("capture", detachedCapture);
        RuntimePublicationVerifier verifier = new RuntimePublicationVerifier() {
            @Override
            public RuntimePublicationGrant verify(ToolExecutionRecord execution,
                    String publicationId, String token) {
                return new RuntimePublicationGrant(publicationId, token, "https://publisher.test",
                        Map.of("sessionKey", Map.of("tenantId", "tenant", "sessionId", "managed"),
                                "turnId", "prompt", "executionCallId", execution.getExecutionCallId(),
                                "bindingGeneration", "1"));
            }
        };
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE, verifier)) {
            join(fixture.service.acquire("harness", "runtime", "bootstrap"));
            Map<String, Object> reference = Map.of("sessionId", "runtime", "promptId", "prompt",
                    "callId", "call", "argsDigest", "sha256:" + "a".repeat(64));
            fixture.transport.executeV3Result = CompletableFuture.completedFuture(
                    Map.of("state", "prepared"));
            fixture.transport.statusResult = CompletableFuture.completedFuture(
                    Map.of("state", "settled", "result", detachedResult));
            ToolExecutionRecord prepared = join(fixture.service.prepareExecution(
                    "harness", "runtime", "key", reference, digest, "pub-1"));
            join(fixture.service.startExecution("harness", "runtime",
                    prepared.getExecutionCallId(), payload, "pub-1", "token"));
            awaitExecution(fixture.executionRepository, prepared.getExecutionCallId() + ":process",
                    ToolExecutionRecord.State.PREPARED);

            // Two releases of one Session share one sweep and one Runtime
            // release: while the first attempt's status control is in
            // flight, the second must join it, never sweep against it.
            // 同一セッションの2つの解放は、1回の走査と1回の Runtime 解放を共有する。
            // 先の要求が状態を問い合わせている間、後の要求はその結果を待ち、並行して走査しない。
            java.util.concurrent.CountDownLatch entered =
                    new java.util.concurrent.CountDownLatch(1);
            CompletableFuture<Object> firstControl =
                    new CompletableFuture<>();
            java.util.concurrent.atomic.AtomicInteger controlCalls =
                    new java.util.concurrent.atomic.AtomicInteger();
            fixture.transport.controlHandler = operation -> {
                if (controlCalls.getAndIncrement() == 0) {
                    entered.countDown();
                    return firstControl;
                }
                return CompletableFuture.completedFuture(Map.of(
                        "operationId", "call", "state", "exited",
                        "evidence", Map.of("exitCode", 0)));
            };
            CompletableFuture<Boolean> first = fixture.service
                    .release("harness", "runtime").toCompletableFuture();
            assertTrue(entered.await(5, java.util.concurrent.TimeUnit.SECONDS));
            CompletableFuture<Boolean> second = fixture.service
                    .release("harness", "runtime").toCompletableFuture();
            firstControl.complete(Map.of("operationId", "call", "state",
                    "exited", "evidence", Map.of("exitCode", 0)));
            assertTrue(join(first));
            assertTrue(join(second));
            assertEquals(1, fixture.transport.releaseCalls.get());
            assertEquals(1, controlCalls.get());
            assertEquals(ToolExecutionRecord.State.SETTLED,
                    fixture.executionRepository.findByExecutionCallId(
                            prepared.getExecutionCallId() + ":process").getState());
        }
    }

    @Test
    void busyStandsWithoutAWorkerHopForNonBackgroundExecutions() throws Exception {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            RuntimeSessionRecord session = join(fixture.service.acquire(
                    "harness", "runtime", "bootstrap"));
            fixture.executionRepository.findOrCreate(
                    ToolExecutionRecord.prepared("durable-v3", "v3-key",
                            session.getBindingId(), session.getRuntimeGeneration(),
                            "harness", "runtime", "prompt", "call", "digest",
                            Map.of("sessionId", "runtime", "promptId", "prompt",
                                    "callId", "call", "argsDigest", "canonical",
                                    "payloadDigest", "digest", "dispatchMode", "deferred_v3",
                                    "publicationId", "pub-1")));
            // Something besides the Session's background processes still
            // runs: no drain may fire, the refusal stands as-is.
            // セッションのバックグラウンドプロセス以外にも稼働中の処理がある。ドレインは開始せず、
            // 拒否の結果をそのまま返す。
            assertEquals("runtime_session_busy",
                    failure(fixture.service.release("harness", "runtime")).getCode());
            assertEquals(0, fixture.transport.releaseCalls.get());
        }
    }

    @Test
    void cancelUnknownDeferredV3CallsTheOriginalRuntime() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            RuntimeSessionRecord session = join(fixture.service.acquire(
                    "harness", "runtime", "bootstrap"));
            ToolExecutionRecord prepared = fixture.executionRepository.findOrCreate(
                    ToolExecutionRecord.prepared("durable-v3", "v3-key",
                            session.getBindingId(), session.getRuntimeGeneration(),
                            "harness", "runtime", "prompt", "call", "digest",
                            Map.of("sessionId", "runtime", "promptId", "prompt",
                                    "callId", "call", "argsDigest", "canonical",
                                    "payloadDigest", "digest", "dispatchMode", "deferred_v3",
                                    "publicationId", "pub-1")));
            ToolExecutionRecord claimed = fixture.executionRepository.claimDispatch(
                    "durable-v3", "other-broker", Duration.ofMinutes(1));
            ToolExecutionRecord executing = fixture.executionRepository.compareAndSet(claimed,
                    claimed.withState(ToolExecutionRecord.State.EXECUTING, false),
                    "other-broker", claimed.getDispatchGeneration());
            fixture.executionRepository.compareAndSet(executing, executing.withUnknown(),
                    "other-broker", executing.getDispatchGeneration());

            join(fixture.service.cancelExecution("harness", "runtime",
                    prepared.getExecutionCallId()));
            assertEquals(1, fixture.transport.cancelV3Calls.get());
        }
    }

    // 【補足】ここから control（Runtime への制御要求）の検証。control で送れる kind は許可リスト
    // （allowlist）で決まっており、manifest は通るが status のような未許可の kind は Runtime に送る前に
    // 同期例外 runtime_control_operation_invalid で拒否する。MCP・フックの制御は acquire 済みのセッションだけに
    // 送り、宛先を調べるために新しく provision しないこと、不正な文字列を転送前に拒否することも確かめる。
    @Test
    void controlUsesTheExistingPrivateOperationAllowlist() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            join(fixture.service.acquire("harness", "runtime",
                    "bootstrap"));

            assertEquals("ok", join(fixture.service.control(
                    "harness", "runtime",
                    Map.of("kind", "manifest"))));
            assertEquals("manifest",
                    fixture.transport.lastControl.get("kind"));
            RuntimeBrokerException error = assertThrows(
                    RuntimeBrokerException.class,
                    () -> fixture.service.control("harness", "runtime",
                            Map.of("kind", "status")));
            assertEquals("runtime_control_operation_invalid",
                    error.getCode());
        }
    }

    @Test
    void mcpControlsStayWithTheAcquiredSessionAndNeverProvisionForLookup() {
        try (Fixture fixture = new Fixture(SESSION_SCOPE)) {
            RuntimeSessionRecord session = join(fixture.service.acquire("harness", "runtime", "bootstrap"));
            for (String kind : List.of("mcp-configure", "mcp-discover", "mcp-status", "mcp-cancel", "mcp-release")) {
                Map<String, Object> operation = Map.of("kind", kind, "operationId", "operation",
                        "sessionKey", Map.of("tenantId", "tenant", "workspaceId", "workspace", "sessionId", "harness"));
                assertEquals("ok", join(fixture.service.control("harness", "runtime", operation)));
                assertEquals(operation, fixture.transport.lastControl);
            }
            Map<String, Object> foreign = Map.of("kind", "mcp-status", "operationId", "lookup",
                    "sessionKey", Map.of("tenantId", "tenant", "workspaceId", "foreign", "sessionId", "harness"));
            assertEquals("runtime_control_operation_invalid", failure(fixture.service.control("harness", "runtime", foreign)).getCode());
            assertEquals("runtime_session_not_found", failure(fixture.service.control("harness", "new-runtime", foreign)).getCode());
            assertEquals(1, fixture.provisioner.calls.get());
            assertSameSession(session.getSession(), fixture.transport.lastSession);
        }
    }

    @Test
    void hookControlsStayWithTheAcquiredSessionAndNeverProvisionForLookup() {
        try (Fixture fixture = new Fixture(SESSION_SCOPE)) {
            RuntimeSessionRecord session = join(fixture.service.acquire("harness", "runtime", "bootstrap"));
            for (String kind : List.of("hook-catalog", "hook-execute", "hook-status", "hook-cancel")) {
                Map<String, Object> operation = Map.of("kind", kind, "operationId", "operation",
                        "sessionKey", Map.of("tenantId", "tenant", "workspaceId", "workspace", "sessionId", "harness"));
                assertEquals("ok", join(fixture.service.control("harness", "runtime", operation)));
                assertEquals(operation, fixture.transport.lastControl);
            }
            Map<String, Object> foreign = Map.of("kind", "hook-status", "operationId", "lookup",
                    "sessionKey", Map.of("tenantId", "tenant", "workspaceId", "foreign", "sessionId", "harness"));
            assertEquals("runtime_control_operation_invalid", failure(fixture.service.control("harness", "runtime", foreign)).getCode());
            assertEquals("runtime_session_not_found", failure(fixture.service.control("harness", "new-runtime", foreign)).getCode());
            assertEquals(1, fixture.provisioner.calls.get());
            assertSameSession(session.getSession(), fixture.transport.lastSession);
        }
    }

    @Test
    void refusesIllFormedMcpStringsBeforeForwarding() {
        try (Fixture fixture = new Fixture(SESSION_SCOPE)) {
            join(fixture.service.acquire("harness", "runtime", "bootstrap"));
            for (String surrogate : List.of("\uD800", "\uDC00")) {
                for (Map<String, Object> request : List.of(
                        Map.<String, Object>of("kind", "resource_read", "uri", "a" + surrogate + "b"),
                        Map.<String, Object>of("kind", "prompt_get", "name", "prompt",
                                "arguments", Map.of("a" + surrogate + "b", "value")))) {
                    Map<String, Object> operation = Map.of("kind", "mcp-invoke", "operationId", "operation",
                            "sessionKey", Map.of("tenantId", "tenant", "workspaceId", "workspace", "sessionId", "harness"),
                            "request", request);
                    RuntimeBrokerException error = failure(fixture.service.control("harness", "runtime", operation));
                    assertEquals(400, error.getStatusCode());
                    assertEquals("runtime_control_operation_invalid", error.getCode());
                    assertFalse(error.isRetryable());
                    assertNull(fixture.transport.lastControl);
                }
            }
            Map<String, Object> valid = Map.of("kind", "mcp-invoke", "operationId", "operation",
                    "sessionKey", Map.of("tenantId", "tenant", "workspaceId", "workspace", "sessionId", "harness"),
                    "request", Map.of("kind", "resource_read", "uri", "a\uD83D\uDE00b"));
            assertEquals("ok", join(fixture.service.control("harness", "runtime", valid)));
            assertEquals(valid, fixture.transport.lastControl);
        }
    }

    // 【補足】Harness のドレイン（requestHarnessDrain: 終了に向けて新規受付を止める）中の振る舞い。既存
    // セッションへの終了フック（hook-execute）は通すが、通常の制御（mcp-configure）や新しいセッションの acquire は
    // runtime_admission_closed で拒否する。終了処理だけは最後まで走らせ、新しい仕事は受け付けないための区別。
    @Test
    void legacyDrainAllowsOnlyOriginalHookControlAndNoNewOrdinaryAdmission() {
        try (Fixture fixture = new Fixture(SESSION_SCOPE)) {
            RuntimeSessionRecord session = join(fixture.service.acquire("harness", "runtime", "bootstrap"));
            fixture.bindingRepository.requestHarnessDrain("tenant", "harness");
            Map<String, Object> hook = Map.of("kind", "hook-execute", "operationId", "legacy-end",
                    "sessionKey", Map.of("tenantId", "tenant", "workspaceId", "workspace", "sessionId", "harness"));
            assertEquals("ok", join(fixture.service.control("harness", "runtime", hook)));
            assertSameSession(session.getSession(), fixture.transport.lastSession);
            Map<String, Object> ordinary = Map.of("kind", "mcp-configure", "operationId", "ordinary",
                    "sessionKey", Map.of("tenantId", "tenant", "workspaceId", "workspace", "sessionId", "harness"));
            assertEquals("runtime_admission_closed", failure(fixture.service.control("harness", "runtime", ordinary)).getCode());
            assertEquals("runtime_admission_closed", failure(fixture.service.acquire("harness", "new-runtime", "bootstrap")).getCode());
            assertEquals(1, fixture.provisioner.calls.get());
            assertEquals(1, fixture.transport.acquireCalls.get());
        }
    }

    @Test
    void observesTheOriginalOwnerAfterNewAdmissionIsRevoked() {
        try (Fixture fixture = new Fixture(SESSION_SCOPE)) {
            RuntimeSessionRecord original = join(fixture.service.acquire("harness", "runtime", "bootstrap"));
            fixture.resolver.result = CompletableFuture.failedFuture(
                    new RuntimeBrokerException(403, "workspace_access_denied", "Access revoked", false));
            assertUnchanged(original, join(fixture.service.acquire("harness", "runtime", "bootstrap")));
            Map<String, Object> lookup = Map.of("kind", "mcp-status", "operationId", "lookup",
                    "targetOperationId", "original-operation",
                    "sessionKey", Map.of("tenantId", "tenant", "workspaceId", "workspace", "sessionId", "harness"));
            assertEquals("ok", join(fixture.service.control("harness", "runtime", lookup)));
            assertEquals("workspace_access_denied", failure(fixture.service.acquire("harness", "new-runtime", "bootstrap")).getCode());
            assertEquals("runtime_session_conflict", failure(fixture.service.acquire("other", "runtime", "bootstrap")).getCode());
            assertEquals("runtime_session_conflict", failure(fixture.service.acquire("harness", "runtime", "continuation")).getCode());
            RuntimeBindingRecord binding = fixture.bindingRepository.findById(original.getBindingId());
            fixture.bindingRepository.compareAndSet(binding, binding.withState(RuntimeBindingRecord.State.LOST, binding.getLease(), START));
            assertEquals("runtime_admission_closed", failure(fixture.service.acquire("harness", "runtime", "bootstrap")).getCode());
            assertEquals(1, fixture.provisioner.calls.get());
            assertEquals(1, fixture.transport.acquireCalls.get());
        }
    }

    @Test
    void legacyDrainSettlesCancelledDispatchWithoutInvokingTheWorker() {
        try (Fixture fixture = new Fixture(SESSION_SCOPE)) {
            RuntimeSessionRecord session = join(fixture.service.acquire("harness", "runtime", "bootstrap"));
            fixture.executionRepository.findOrCreate(ToolExecutionRecord.prepared("parked", "parked-key",
                    session.getBindingId(), session.getRuntimeGeneration(), "harness", "runtime", "prompt", "call", "digest",
                    reference("runtime", "digest")));
            fixture.executionRepository.claimDispatch("parked", "broker", Duration.ofMinutes(1));
            fixture.bindingRepository.requestHarnessDrain("tenant", "harness");
            ToolExecutionRecord settled = join(fixture.service.cancelExecution("harness", "runtime", "parked"));
            assertEquals(ToolExecutionRecord.State.SETTLED, settled.getState());
            assertEquals("cancelled", settled.getExecutionStatus());
            assertTrue(settled.isCancelRequested());
            assertUnchanged(settled, join(fixture.service.cancelExecution("harness", "runtime", "parked")));
            assertEquals("runtime_admission_closed", failure(fixture.service.createExecution("harness", "runtime",
                    "new-key", reference("runtime", "other"))).getCode());
            assertEquals(0, fixture.transport.executeCalls.get());
            assertEquals(0, fixture.transport.cancelCalls.get());
        }
    }

    @Test
    void settledCancellationWinsOverLateExecutionCompletion() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            CompletableFuture<Map<String, Object>> execution =
                    new CompletableFuture<>();
            fixture.transport.executeResult = execution;
            fixture.transport.cancelResult = CompletableFuture.completedFuture(
                    Map.of("state", "settled", "cancelRequested", true,
                            "result", Map.of(
                                    "executionStatus", "cancelled")));
            join(fixture.service.acquire("harness", "runtime",
                    "bootstrap"));
            ToolExecutionRecord created = join(
                    fixture.service.createExecution("harness", "runtime",
                            "idempotency",
                            reference("runtime", "digest")));

            ToolExecutionRecord cancelled = join(
                    fixture.service.cancelExecution("harness", "runtime",
                            created.getExecutionCallId()));
            execution.complete(Map.of("executionStatus", "success"));

            assertEquals(ToolExecutionRecord.State.SETTLED,
                    cancelled.getState());
            assertEquals("cancelled", join(fixture.service.getExecution(
                    "harness", "runtime", created.getExecutionCallId()))
                            .getExecutionStatus());
        }
    }

    // 【補足】ここから数件は並行実行時の重複排除。release の同時呼び出し・provision の同時呼び出しは、それぞれ
    // Runtime/provisioner への呼び出しを 1 回にまとめ、結果を共有する。古い読み取り（stale read）に基づいて
    // READY のバインディングを再 provision しないこと、同じ Runtime セッション ID を別の Harness セッションへ
    // 移せないことも確かめる。
    @Test
    void concurrentReleaseCallsRuntimeOnce() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            join(fixture.service.acquire("harness", "runtime",
                    "bootstrap"));
            CompletableFuture<Boolean> release = new CompletableFuture<>();
            fixture.transport.releaseResult = release;

            CompletionStage<Boolean> first = fixture.service.release(
                    "harness", "runtime");
            CompletionStage<Boolean> second = fixture.service.release(
                    "harness", "runtime");

            assertEquals(1, fixture.transport.releaseCalls.get());
            release.complete(true);
            assertTrue(join(first));
            assertTrue(join(second));
        }
    }

    @Test
    void runtimeSessionIdentityCannotMoveBetweenHarnessSessions() {
        try (Fixture fixture = new Fixture(SESSION_SCOPE)) {
            join(fixture.service.acquire("harness-a", "runtime",
                    "bootstrap"));

            RuntimeBrokerException error = failure(
                    fixture.service.acquire("harness-b", "runtime",
                            "bootstrap"));

            assertEquals("runtime_session_conflict", error.getCode());
            assertEquals(1, fixture.provisioner.calls.get());
        }
    }

    @Test
    void concurrentProvisioningCallsProvisionerOnce() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            CompletableFuture<RuntimeLease> lease = new CompletableFuture<>();
            fixture.provisioner.provisionResult = lease;

            CompletionStage<RuntimeBindingRecord> first =
                    fixture.service.warm("harness-a");
            CompletionStage<RuntimeBindingRecord> second =
                    fixture.service.warm("harness-b");

            assertEquals(1, fixture.provisioner.calls.get());
            lease.complete(lease(1));
            assertEquals(join(first).getBindingId(),
                    join(second).getBindingId());
        }
    }

    @Test
    void staleProvisioningReadDoesNotReprovisionAReadyBinding() {
        MutableClock clock = new MutableClock(START);
        var source = newDataSource("stale-provisioning");
        StaleBindingRepository bindings = new StaleBindingRepository(source);
        FakeProvisioner provisioner = new FakeProvisioner();
        try (RuntimeBrokerService service = new RuntimeBrokerService(
                ignored -> CompletableFuture.completedFuture(
                        WORKSPACE_SCOPE),
                provisioner, new FakeTransport(), bindings,
                new JdbcRuntimeSessionRepository(source),
                new JdbcToolExecutionRepository(source), "broker",
                Duration.ofMinutes(1), Duration.ofMinutes(1), clock,
                () -> "execution")) {
            RuntimeProvisionRequest request = new RuntimeProvisionRequest(
                    WORKSPACE_SCOPE, null);
            RuntimeBindingRecord stale = bindings.findOrCreate(request);
            RuntimeBindingRecord ready = join(service.warm("harness-a"));
            bindings.nextRead = stale;

            RuntimeBindingRecord second = join(service.warm("harness-b"));

            assertEquals(1, provisioner.calls.get());
            assertEquals(ready.getBindingId(), second.getBindingId());
            assertTrue(ready.hasSameLease(bindings.findById(
                    ready.getBindingId()).getLease()));
        }
    }

    @Test
    void readyBindingStillFinishingInThisProcessIsJoined() {
        MutableClock clock = new MutableClock(START);
        var source = newDataSource("ready-joined");
        StaleBindingRepository bindings = new StaleBindingRepository(source);
        FakeProvisioner provisioner = new FakeProvisioner();
        AtomicReference<CompletionStage<RuntimeBindingRecord>> joined =
                new AtomicReference<>();
        try (RuntimeBrokerService service = new RuntimeBrokerService(
                ignored -> CompletableFuture.completedFuture(
                        WORKSPACE_SCOPE),
                provisioner, new FakeTransport(), bindings,
                new JdbcRuntimeSessionRepository(source),
                new JdbcToolExecutionRepository(source), "broker",
                Duration.ofMinutes(1), Duration.ofMinutes(1), clock,
                () -> "execution")) {
            bindings.afterReady = () -> joined.set(
                    service.warm("harness-b"));

            RuntimeBindingRecord first = join(service.warm("harness-a"));

            assertEquals(first.getBindingId(),
                    join(joined.get()).getBindingId());
            assertEquals(1, provisioner.calls.get());
        }
    }

    // 【補足】ここから LOST バインディングの回収（reclaim / recoverBinding）中に、操作権（operation claim）の
    // リースを切らさないことの検証群。回収は「後片付け（recoverLost）→ 照合（reconcile）→ 資源の回復
    // （recoverResources）」など複数段階からなり、各段階が遅いと合計時間がリース期間を超える。Broker は
    // 段階の合間や長い段階の実行中にも更新し、操作権を保つ必要がある（例: 4 秒のリースに対し 3 秒かかる観測でも
    // 失効しない）。本当に失効した場合はフェンスされ、
    // 打ち切った段階の名前をエラーに含めることも確かめる。SlowRecoveryBindingRepository /
    // SlowWallRecoveryBindings / TickWindowRepository（いずれもファイル末尾）で「遅い DB」を再現している。
    @Test
    void reclaimRenewsItsClaimThroughSlowLostCleanup() {
        // The fake-clock DataSource shim keeps the JDBC claim renewals
        // stamping lease ends from the MutableClock that recoverLost
        // advances, like the slow transactions of a loaded runner.
        // テスト用 DataSource を介し、JDBC で操作権を更新するときは recoverLost が進める MutableClock
        // からリース終了時刻を記録する。負荷の高い実行環境の遅いトランザクションを模している。
        MutableClock clock = new MutableClock(START);
        var source = fakeClockDataSource(newDataSource("slow-cleanup"), clock);
        SlowRecoveryBindingRepository bindings =
                new SlowRecoveryBindingRepository(source, clock,
                        Duration.ofMillis(1200));
        var sessions = new JdbcRuntimeSessionRepository(source);
        var executions = new JdbcToolExecutionRepository(source);
        var fixture = new RuntimeRecoveryContract.Fixture(bindings, sessions,
                executions, "slow-cleanup");
        RuntimeBindingRecord lost = fixture.lose(false);
        bindings.releaseOperation(lost.getBindingId(), "recovery",
                lost.getOperationGeneration());
        RuntimeProvisioner provisioner = new LostDomainProvisioner() {};
        try (RuntimeBrokerService service = new RuntimeBrokerService(
                ignored -> CompletableFuture.completedFuture(
                        lost.getRequest().getScope()),
                provisioner, new FakeTransport(), bindings, sessions,
                executions, "restarted", Duration.ofSeconds(2),
                Duration.ofSeconds(2), clock, () -> "execution")) {
            // Each recoverLost burns 1.2s of the 2s claim, like the slow
            // JDBC transactions of a loaded CI runner; only the inline
            // renewal between cleanup steps keeps the claim live, so this
            // answered runtime_provision_fenced before (#13017).
            // 負荷の高い CI の遅い JDBC トランザクションと同様、recoverLost のたびに有効期間2秒の操作権を
            // 1.2秒消費する。後片付けの各段階の合間に直接更新して初めて操作権を維持できる。
            // 従来は runtime_provision_fenced が返っていた（#13017）。
            assertEquals("runtime_broker_runtime_lost",
                    failure(service.warm("slow-cleanup-harness")).getCode());
            assertEquals(RuntimeBindingRecord.State.LOST,
                    bindings.findById(lost.getBindingId()).getState());
        }
    }

    @Test
    void reclaimStillFencesWhenTheClaimGenuinelyLapses() {
        MutableClock clock = new MutableClock(START);
        var source = newDataSource("lapsed-cleanup");
        StaleBindingRepository bindings = new StaleBindingRepository(source);
        var sessions = new JdbcRuntimeSessionRepository(source);
        var executions = new JdbcToolExecutionRepository(source);
        var fixture = new RuntimeRecoveryContract.Fixture(bindings, sessions,
                executions, "lapsed-cleanup");
        RuntimeBindingRecord lost = fixture.lose(false);
        bindings.releaseOperation(lost.getBindingId(), "recovery",
                lost.getOperationGeneration());
        RuntimeProvisioner provisioner = new LostDomainProvisioner() {
            @Override
            public CompletionStage<RuntimeObservation> reconcile(
                    RuntimeProvisionRequest request,
                    RuntimeProvisionSeed seed, RuntimeResourceHandle handle,
                    RuntimeLease lease) {
                // A single step that outlasts the whole operation lease
                // must still fence rather than march on with a dead claim.
                // The stored claim deadline moves into the past so the
                // repository's own clock judges the lapse.
                // 1段階の処理だけで操作リース全体を超えた場合、期限切れの操作権で続行せずフェンスで止める。
                // 保存済みの操作権の期限を過去に移し、リポジトリの時計で失効を判定する。
                expire(source, "ma_runtime_binding", "operation_lease_until",
                        "binding_id", lost.getBindingId());
                return super.reconcile(request, seed,
                        handle, lease);
            }
        };
        try (RuntimeBrokerService service = new RuntimeBrokerService(
                ignored -> CompletableFuture.completedFuture(
                        lost.getRequest().getScope()),
                provisioner, new FakeTransport(), bindings, sessions,
                executions, "restarted", Duration.ofSeconds(2),
                Duration.ofSeconds(2), clock, () -> "execution")) {
            assertEquals("runtime_provision_fenced",
                    failure(service.warm("lapsed-cleanup-harness")).getCode());
            assertEquals(RuntimeBindingRecord.State.LOST,
                    bindings.findById(lost.getBindingId()).getState());
        }
    }

    @Test
    void reclaimRenewsItsClaimBeforeASlowReconcile() {
        // The fake-clock DataSource shim keeps the JDBC claim renewals
        // stamping lease ends from the MutableClock that the slow
        // recoverLost/reconcile steps advance.
        // テスト用 DataSource を介し、JDBC で操作権を更新するときは、時間のかかる recoverLost と照合の各
        // 段階で進める MutableClock からリース終了時刻を記録する。
        MutableClock clock = new MutableClock(START);
        var source = fakeClockDataSource(newDataSource("slow-reconcile"), clock);
        SlowRecoveryBindingRepository bindings =
                new SlowRecoveryBindingRepository(source, clock,
                        Duration.ofMillis(1200));
        var sessions = new JdbcRuntimeSessionRepository(source);
        var executions = new JdbcToolExecutionRepository(source);
        var fixture = new RuntimeRecoveryContract.Fixture(bindings, sessions,
                executions, "slow-reconcile");
        RuntimeBindingRecord lost = fixture.lose(false);
        bindings.releaseOperation(lost.getBindingId(), "recovery",
                lost.getOperationGeneration());
        RuntimeProvisioner provisioner = new LostDomainProvisioner() {
            @Override
            public CompletionStage<RuntimeObservation> reconcile(
                    RuntimeProvisionRequest request,
                    RuntimeProvisionSeed seed, RuntimeResourceHandle handle,
                    RuntimeLease lease) {
                clock.advance(Duration.ofMillis(1200));
                return super.reconcile(request, seed,
                        handle, lease);
            }
        };
        try (RuntimeBrokerService service = new RuntimeBrokerService(
                ignored -> CompletableFuture.completedFuture(
                        lost.getRequest().getScope()),
                provisioner, new FakeTransport(), bindings, sessions,
                executions, "restarted", Duration.ofSeconds(2),
                Duration.ofSeconds(2), clock, () -> "execution")) {
            // recoverLost burns 1.2s and the reconcile another 1.2s of the
            // 2s claim; without the stretch renew before the provisioner
            // call the post-step renewal at 2.4s meets a claim that lapsed
            // at 2s and this answers runtime_provision_fenced.
            // 有効期間2秒の操作権のうち、recoverLost が1.2秒、照合も1.2秒使う。プロビジョナー呼び出し前の
            // 延長がなければ、2.4秒時点の事後更新ではすでに2秒で失効しており、runtime_provision_fenced
            // を返す。
            assertEquals("runtime_broker_runtime_lost",
                    failure(service.warm("slow-reconcile-harness")).getCode());
            assertEquals(RuntimeBindingRecord.State.LOST,
                    bindings.findById(lost.getBindingId()).getState());
        }
    }

    @Test
    void reclaimReleasesAnObservationAtThreeQuartersOfTheLease()
            throws Exception {
        var source = newDataSource("broker-recovery");
        var bindings = new JdbcRuntimeBindingRepository(source,
                new AesGcmSecretProtector("test", new byte[32]));
        var sessions = new JdbcRuntimeSessionRepository(source);
        var executions = new JdbcToolExecutionRepository(source);
        var fixture = new RuntimeRecoveryContract.Fixture(bindings, sessions,
                executions, "three-quarters");
        RuntimeBindingRecord lost = fixture.lose(false);
        bindings.releaseOperation(lost.getBindingId(), "recovery",
                lost.getOperationGeneration());
        RuntimeProvisioner provisioner = new LostDomainProvisioner() {
            @Override
            public CompletionStage<RuntimeObservation> reconcile(
                    RuntimeProvisionRequest request,
                    RuntimeProvisionSeed seed, RuntimeResourceHandle handle,
                    RuntimeLease lease) {
                // 3000ms of a 4s lease (0.75L) — the latency band the
                // shipped callees' declared waits live in. The step's own
                // renewal keeps the claim alive through it, so the chain
                // must finish RELEASED rather than cut the observation and
                // pin the binding LOST on every attempt. The future must
                // complete asynchronously: a synchronous sleep inside the
                // supplier only delays arming orTimeout instead of tripping
                // it, and MutableClock cannot move the delayer.
                // 4秒のリースのうち 3000ms（0.75L）は、同梱の呼び出し先が宣言する待ち時間に相当する。
                // 各段階で操作権を更新するため、毎回観測を打ち切ってバインディングを LOST のままにせず、
                // 最後まで進んで RELEASED になる必要がある。future は非同期で完了させる。supplier 内で同期的
                // に待つと orTimeout が有効になるのが遅れるだけで、MutableClock では遅延処理の時計を進められ
                // ない。
                return CompletableFuture.supplyAsync(
                        () -> RuntimeObservation.notFound(
                                lost.getLossEvidence(),
                                RuntimeRecoveryContract.evidence(lost,
                                        RuntimeRecoveryEvidence.Fact.WRITERS_STOPPED)),
                        CompletableFuture.delayedExecutor(3000,
                                TimeUnit.MILLISECONDS));
            }

            @Override
            public boolean supportsStartupRecovery(
                    RuntimeResourceHandle handle) {
                return true;
            }
        };
        try (RuntimeBrokerService service = new RuntimeBrokerService(
                ignored -> CompletableFuture.completedFuture(
                        lost.getRequest().getScope()),
                provisioner, new FakeTransport(), bindings, sessions,
                executions, "restarted", Duration.ofSeconds(4),
                Duration.ofSeconds(4), Clock.systemUTC(), () -> "execution")) {
            RuntimeBindingRecord recovered = service.recoverBinding(
                    lost.getBindingId(), lost.getGeneration())
                    .toCompletableFuture().get(15, TimeUnit.SECONDS);
            assertEquals(RuntimeBindingRecord.State.RELEASED,
                    recovered.getState());
            assertEquals(0, sessions.countActiveByBinding(
                    recovered.getBindingId(), recovered.getGeneration()));
        }
    }

    @Test
    void reclaimKeepsItsClaimAliveAcrossAPastLeaseObservation()
            throws Exception {
        var source = newDataSource("broker-recovery");
        var bindings = new JdbcRuntimeBindingRepository(source,
                new AesGcmSecretProtector("test", new byte[32]));
        var sessions = new JdbcRuntimeSessionRepository(source);
        var executions = new JdbcToolExecutionRepository(source);
        var fixture = new RuntimeRecoveryContract.Fixture(bindings, sessions,
                executions, "past-lease");
        RuntimeBindingRecord lost = fixture.lose(false);
        bindings.releaseOperation(lost.getBindingId(), "recovery",
                lost.getOperationGeneration());
        RuntimeProvisioner provisioner = new LostDomainProvisioner() {
            @Override
            public CompletionStage<RuntimeObservation> reconcile(
                    RuntimeProvisionRequest request,
                    RuntimeProvisionSeed seed, RuntimeResourceHandle handle,
                    RuntimeLease lease) {
                // 3.5s of a 3s lease: without the step's own renewal ticks
                // the claim lapses mid-wait and the post-step renewal
                // fences; with them the chain finishes RELEASED.
                // リース3秒に対し待機は3.5秒。段階内で定期更新しないと待機中に操作権が切れ、事後更新は
                // フェンスで止まる。更新があれば一連の処理は RELEASED で終わる。
                return CompletableFuture.supplyAsync(
                        () -> RuntimeObservation.notFound(
                                lost.getLossEvidence(),
                                RuntimeRecoveryContract.evidence(lost,
                                        RuntimeRecoveryEvidence.Fact.WRITERS_STOPPED)),
                        CompletableFuture.delayedExecutor(3500,
                                TimeUnit.MILLISECONDS));
            }

            @Override
            public boolean supportsStartupRecovery(
                    RuntimeResourceHandle handle) {
                return true;
            }
        };
        try (RuntimeBrokerService service = new RuntimeBrokerService(
                ignored -> CompletableFuture.completedFuture(
                        lost.getRequest().getScope()),
                provisioner, new FakeTransport(), bindings, sessions,
                executions, "restarted", Duration.ofSeconds(3),
                Duration.ofSeconds(3), Clock.systemUTC(), () -> "execution")) {
            RuntimeBindingRecord recovered = service.recoverBinding(
                    lost.getBindingId(), lost.getGeneration())
                    .toCompletableFuture().get(15, TimeUnit.SECONDS);
            assertEquals(RuntimeBindingRecord.State.RELEASED,
                    recovered.getState());
            assertEquals(0, sessions.countActiveByBinding(
                    recovered.getBindingId(), recovered.getGeneration()));
        }
    }

    @Test
    void reclaimNamesAStepItCutShort() {
        var source = newDataSource("broker-recovery");
        var bindings = new JdbcRuntimeBindingRepository(source,
                new AesGcmSecretProtector("test", new byte[32]));
        var sessions = new JdbcRuntimeSessionRepository(source);
        var executions = new JdbcToolExecutionRepository(source);
        var fixture = new RuntimeRecoveryContract.Fixture(bindings, sessions,
                executions, "cut-step");
        RuntimeBindingRecord lost = fixture.lose(false);
        bindings.releaseOperation(lost.getBindingId(), "recovery",
                lost.getOperationGeneration());
        RuntimeProvisioner provisioner = new LostDomainProvisioner() {
            @Override
            public CompletionStage<RuntimeObservation> reconcile(
                    RuntimeProvisionRequest request,
                    RuntimeProvisionSeed seed, RuntimeResourceHandle handle,
                    RuntimeLease lease) {
                return new CompletableFuture<>();
            }

            @Override
            public boolean supportsStartupRecovery(
                    RuntimeResourceHandle handle) {
                return true;
            }
        };
        try (RuntimeBrokerService service = new RuntimeBrokerService(
                ignored -> CompletableFuture.completedFuture(
                        lost.getRequest().getScope()),
                provisioner, new FakeTransport(), bindings, sessions,
                executions, "restarted", Duration.ofSeconds(2),
                Duration.ofSeconds(2), Clock.systemUTC(), () -> "execution")) {
            // The reconcile never answers; when the step bound cuts it the
            // caller must hear a named, retryable timeout rather than a raw
            // TimeoutException or a silent "no observation".
            // 照合が応答しない場合、段階ごとの期限で打ち切って、識別可能で再試行できるタイムアウトを
            // 呼び出し元に伝える。生の TimeoutException や暗黙の「観測なし」扱いにはしない。
            assertEquals("runtime_broker_reconcile_timeout",
                    failure(service.recoverBinding(lost.getBindingId(),
                            lost.getGeneration())).getCode());
            assertEquals(RuntimeBindingRecord.State.LOST,
                    bindings.findById(lost.getBindingId()).getState());
        }
    }

    @Test
    void recoverBindingSettlesAStalledObservation() {
        var source = newDataSource("broker-recovery");
        var bindings = new JdbcRuntimeBindingRepository(source,
                new AesGcmSecretProtector("test", new byte[32]));
        var sessions = new JdbcRuntimeSessionRepository(source);
        var executions = new JdbcToolExecutionRepository(source);
        var fixture = new RuntimeRecoveryContract.Fixture(bindings, sessions,
                executions, "stalled-observation");
        bindings.releaseOperation(fixture.binding.getBindingId(), "recovery",
                fixture.binding.getOperationGeneration());
        RuntimeProvisioner provisioner = new LostDomainProvisioner() {
            @Override
            public CompletionStage<RuntimeObservation> reconcile(
                    RuntimeProvisionRequest request,
                    RuntimeProvisionSeed seed, RuntimeResourceHandle handle,
                    RuntimeLease lease) {
                return new CompletableFuture<>();
            }

            @Override
            public boolean supportsStartupRecovery(
                    RuntimeResourceHandle handle) {
                return true;
            }
        };
        try (RuntimeBrokerService service = new RuntimeBrokerService(
                ignored -> CompletableFuture.completedFuture(
                        fixture.binding.getRequest().getScope()),
                provisioner, new FakeTransport(), bindings, sessions,
                executions, "restarted", Duration.ofSeconds(2),
                Duration.ofSeconds(2), Clock.systemUTC(), () -> "execution")) {
            // The observation hangs; the step backstop (2x the 2s lease)
            // must settle the maintenance call with a named timeout well
            // before the 4x-lease outer backstop would.
            // 観測が応答しない。2秒のリースの2倍に設定した段階ごとの制限で、リースの4倍の外側の制限より
            // 早く、保守呼び出しを識別可能なタイムアウトで完了させる。
            RuntimeBrokerException timeout = assertTimeoutPreemptively(
                    Duration.ofMillis(5200),
                    () -> failure(service.recoverBinding(
                            fixture.binding.getBindingId(),
                            fixture.binding.getGeneration())));
            assertEquals("runtime_broker_reconcile_timeout",
                    timeout.getCode());
        }
    }

    @Test
    void reclaimRenewsItsClaimBeforeRecoveringResources() {
        // The fake-clock DataSource shim keeps the JDBC claim renewals
        // stamping lease ends from the MutableClock that the slow
        // cleanup/recoverResources steps advance.
        // テスト用 DataSource を介し、JDBC で操作権を更新するときは、遅い後片付けと recoverResources
        // が進める MutableClock からリース終了時刻を記録する。
        MutableClock clock = new MutableClock(START);
        var source = fakeClockDataSource(newDataSource("slow-resources"), clock);
        SlowRecoveryBindingRepository bindings =
                new SlowRecoveryBindingRepository(source, clock,
                        Duration.ofMillis(1200));
        var sessions = new JdbcRuntimeSessionRepository(source);
        var executions = new JdbcToolExecutionRepository(source);
        RuntimeBindingRecord lost = managedStoppedLostBinding(bindings,
                sessions, clock);
        AtomicInteger recoverResourcesCalls = new AtomicInteger();
        RuntimeProvisioner provisioner = new LostDomainProvisioner() {
            @Override
            public CompletionStage<Void> recoverResources(
                    RuntimeBindingRecord binding) {
                recoverResourcesCalls.incrementAndGet();
                // The stores match the cleanup against record_version, so
                // the provisioner must see the version-current record, not
                // a pre-renewal snapshot.
                // 各ストアは後片付けを record_version と照合する。プロビジョナーには更新前のスナップショット
                // でなく、最新版のレコードを渡す必要がある。
                assertEquals(
                        bindings.findById(binding.getBindingId())
                                .getVersion(),
                        binding.getVersion(),
                        "recoverResources must receive the version-current record");
                clock.advance(Duration.ofMillis(900));
                return CompletableFuture.completedFuture(null);
            }

            @Override
            public boolean supportsStartupRecovery(
                    RuntimeResourceHandle handle) {
                return true;
            }
        };
        try (RuntimeBrokerService service = new RuntimeBrokerService(
                ignored -> CompletableFuture.completedFuture(
                        lost.getRequest().getScope()),
                provisioner, new FakeTransport(), bindings, sessions,
                executions, "restarted", Duration.ofSeconds(2),
                Duration.ofSeconds(2), clock, () -> "execution")) {
            // The managed-context cleanup is the only path that reaches
            // recoverResources: recoverLost twice burns 2.4s and the
            // resource recovery another 0.9s of the 2s claim, so without
            // the renew handed to the provisioner the final renewal meets
            // a lapsed claim and fences AFTER the destructive step ran.
            // recoverResources に到達するのは管理対象コンテキストの後片付けだけである。操作権は2秒だが
            // recoverLost の2回で2.4秒、リソース復旧でさらに0.9秒を使う。プロビジョナーに更新処理を渡さ
            // ないと、破壊的な処理を終えた後の最終更新で期限切れになり、フェンスで止まる。
            RuntimeBindingRecord recovered = join(service.recoverBinding(
                    lost.getBindingId(), lost.getGeneration()));
            assertEquals(RuntimeBindingRecord.State.RELEASED,
                    recovered.getState());
            assertEquals(1, recoverResourcesCalls.get());
            assertEquals(0, sessions.countActiveByBinding(
                    lost.getBindingId(), lost.getGeneration()));
        }
    }

    @Test
    void recoverBindingOutlivesOneLeaseAcrossSlowRepositorySteps()
            throws Exception {
        var source = newDataSource("slow-wall");
        var bindings = new SlowWallRecoveryBindings(
                new JdbcRuntimeBindingRepository(source,
                        new AesGcmSecretProtector("test", new byte[32])), 1800);
        var sessions = new JdbcRuntimeSessionRepository(source);
        var executions = new JdbcToolExecutionRepository(source);
        var fixture = new RuntimeRecoveryContract.Fixture(bindings, sessions,
                executions, "slow-wall");
        RuntimeBindingRecord lost = fixture.lose(false);
        bindings.releaseOperation(lost.getBindingId(), "recovery",
                lost.getOperationGeneration());
        RuntimeProvisioner provisioner = new LostDomainProvisioner() {
            @Override
            public CompletionStage<RuntimeObservation> reconcile(
                    RuntimeProvisionRequest request,
                    RuntimeProvisionSeed seed, RuntimeResourceHandle handle,
                    RuntimeLease lease) {
                // Asynchronous so the chain suspends: only then is the
                // outer backstop armed early enough to fire mid-chain.
                // 一連の処理が中断して待てるよう非同期にする。これにより、処理途中で発動できる時点に外側の
                // 時間制限が有効になる。
                return CompletableFuture.supplyAsync(
                        () -> RuntimeObservation.notFound(
                                lost.getLossEvidence(),
                                RuntimeRecoveryContract.evidence(lost,
                                        RuntimeRecoveryEvidence.Fact.WRITERS_STOPPED)),
                        CompletableFuture.delayedExecutor(1700,
                                TimeUnit.MILLISECONDS));
            }

            @Override
            public boolean supportsStartupRecovery(
                    RuntimeResourceHandle handle) {
                return true;
            }
        };
        try (RuntimeBrokerService service = new RuntimeBrokerService(
                ignored -> CompletableFuture.completedFuture(
                        lost.getRequest().getScope()),
                provisioner, new FakeTransport(), bindings, sessions,
                executions, "restarted", Duration.ofSeconds(3),
                Duration.ofSeconds(3), Clock.systemUTC(), () -> "execution")) {
            // The chain's wall time (~5.3s: 1.8s recoverLost + 1.7s
            // observation + 1.8s recoverLost) spans more than one 3s
            // lease. Every step is renewed and individually bounded, so
            // the 4x-lease outer backstop lets it finish RELEASED; the old
            // whole-lease outer bound would cut it mid-chain with a raw
            // TimeoutException.
            // 全体の実時間は約5.3秒（recoverLost が1.8秒、観測が1.7秒、再度の recoverLost が1.8秒）で、
            // 3秒のリース1回分を超える。各段階で更新し個別に時間を制限するため、リースの4倍の外側の制限内
            // に RELEASED で終わる。旧来のリース1回分の制限では途中で生の TimeoutException が発生した。
            RuntimeBindingRecord recovered = service.recoverBinding(
                    lost.getBindingId(), lost.getGeneration())
                    .toCompletableFuture().get(12, TimeUnit.SECONDS);
            assertEquals(RuntimeBindingRecord.State.RELEASED,
                    recovered.getState());
            assertEquals(0, sessions.countActiveByBinding(
                    lost.getBindingId(), lost.getGeneration()));
        }
    }

    @Test
    void recoverBindingNamesAHungAttestation() {
        var source = newDataSource("broker-recovery");
        var bindings = new JdbcRuntimeBindingRepository(source,
                new AesGcmSecretProtector("test", new byte[32]));
        var sessions = new JdbcRuntimeSessionRepository(source);
        var executions = new JdbcToolExecutionRepository(source);
        var fixture = new RuntimeRecoveryContract.Fixture(bindings, sessions,
                executions, "hung-attest");
        bindings.releaseOperation(fixture.binding.getBindingId(), "recovery",
                fixture.binding.getOperationGeneration());
        RuntimeProvisioner provisioner = new LostDomainProvisioner() {
            @Override
            public CompletionStage<RuntimeObservation> reconcile(
                    RuntimeProvisionRequest request,
                    RuntimeProvisionSeed seed, RuntimeResourceHandle handle,
                    RuntimeLease lease) {
                return CompletableFuture.completedFuture(
                        RuntimeObservation.ready(handle,
                                URI.create("http://127.0.0.1:4190"),
                                seed.getProvisionalRuntimeId(),
                                seed.getLeaseId(), seed.getEpoch()));
            }

            @Override
            public boolean supportsStartupRecovery(
                    RuntimeResourceHandle handle) {
                return true;
            }
        };
        RuntimeTransport hangingAttest = (RuntimeTransport) Proxy.newProxyInstance(
                RuntimeTransport.class.getClassLoader(),
                new Class<?>[] {RuntimeTransport.class}, (proxy, method, args) -> {
                    if ("attest".equals(method.getName())) {
                        return new CompletableFuture<>();
                    }
                    throw new AssertionError("Unexpected transport: " + method);
                });
        try (RuntimeBrokerService service = new RuntimeBrokerService(
                ignored -> CompletableFuture.completedFuture(
                        fixture.binding.getRequest().getScope()),
                provisioner, hangingAttest, bindings, sessions, executions,
                "restarted", Duration.ofSeconds(6), Duration.ofSeconds(6),
                Clock.systemUTC(), () -> "execution")) {
            // The runtime accepts the attest connection and never answers;
            // the step bound (2/3 of the 6s lease) must cut it with a named
            // timeout well before the 4x-lease backstop.
            // Runtime は証明用の接続を受け入れるが応答しない。段階ごとの制限（6秒のリースの3分の2）で、
            // リースの4倍の制限より早く識別可能なタイムアウトを返す必要がある。
            RuntimeBrokerException timeout = assertTimeoutPreemptively(
                    Duration.ofMillis(5200),
                    () -> failure(service.recoverBinding(
                            fixture.binding.getBindingId(),
                            fixture.binding.getGeneration())));
            assertEquals("runtime_broker_reconcile_timeout",
                    timeout.getCode());
            assertEquals(RuntimeBindingRecord.State.READY,
                    bindings.findById(fixture.binding.getBindingId())
                            .getState());
        }
    }

    @Test
    void resourceRecoveryPastOneLeaseKeepsItsClaimAlive() throws Exception {
        var source = newDataSource("broker-recovery");
        var bindings = new JdbcRuntimeBindingRepository(source,
                new AesGcmSecretProtector("test", new byte[32]));
        var sessions = new JdbcRuntimeSessionRepository(source);
        var executions = new JdbcToolExecutionRepository(source);
        RuntimeBindingRecord lost = managedStoppedLostBinding(bindings,
                sessions, Clock.systemUTC());
        RuntimeProvisioner provisioner = new LostDomainProvisioner() {
            @Override
            public CompletionStage<Void> recoverResources(
                    RuntimeBindingRecord binding) {
                // 2.4s of a 1.5s lease: the destructive step outlasts the
                // claim it started with; only the step's own renewal keeps
                // it live for the finishLostRecovery that follows.
                // リース1.5秒に対して2.4秒かかる。破壊的な段階は開始時の操作権の期限を超えるため、
                // その段階自身の更新だけが後続の finishLostRecovery まで操作権を維持する。
                return CompletableFuture.runAsync(() -> { },
                        CompletableFuture.delayedExecutor(2400,
                                TimeUnit.MILLISECONDS));
            }

            @Override
            public boolean supportsStartupRecovery(
                    RuntimeResourceHandle handle) {
                return true;
            }
        };
        try (RuntimeBrokerService service = new RuntimeBrokerService(
                ignored -> CompletableFuture.completedFuture(
                        lost.getRequest().getScope()),
                provisioner, new FakeTransport(), bindings, sessions,
                executions, "restarted", Duration.ofMillis(1500),
                Duration.ofMillis(1500), Clock.systemUTC(),
                () -> "execution")) {
            RuntimeBindingRecord recovered = service.recoverBinding(
                    lost.getBindingId(), lost.getGeneration())
                    .toCompletableFuture().get(10, TimeUnit.SECONDS);
            assertEquals(RuntimeBindingRecord.State.RELEASED,
                    recovered.getState());
        }
    }

    /** Holds the evidence CAS until a renewal-thread tick lands (bounded).
     * 更新スレッドの定期処理が1回入るまで、上限時間内で証拠の CAS を待機させる。
     */
    private static final class TickWindowRepository
            extends DelegatingBindingRepository {
        final AtomicInteger ticks = new AtomicInteger();
        final AtomicBoolean held = new AtomicBoolean();

        TickWindowRepository(DataSource source) {
            super(new JdbcRuntimeBindingRepository(source,
                    new AesGcmSecretProtector("test", new byte[32])));
        }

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

        @Override
        public RuntimeBindingRecord compareAndSet(
                RuntimeBindingRecord expected,
                RuntimeBindingRecord replacement) {
            if (expected.getLossEvidence() == null
                    && replacement.getLossEvidence() != null
                    && held.compareAndSet(false, true)) {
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
    }

    @Test
    void settledStepStopsItsRenewal() throws Exception {
        var source = newDataSource("settled-step");
        var bindings = new TickWindowRepository(source);
        var sessions = new JdbcRuntimeSessionRepository(source);
        var executions = new JdbcToolExecutionRepository(source);
        var fixture = new RuntimeRecoveryContract.Fixture(bindings, sessions,
                executions, "settled-step");
        RuntimeBindingRecord ready = fixture.binding;
        bindings.releaseOperation(ready.getBindingId(), "recovery",
                ready.getOperationGeneration());
        RuntimeProvisioner provisioner = new LostDomainProvisioner() {
            @Override
            public CompletionStage<RuntimeObservation> reconcile(
                    RuntimeProvisionRequest request,
                    RuntimeProvisionSeed seed, RuntimeResourceHandle handle,
                    RuntimeLease lease) {
                return CompletableFuture.supplyAsync(
                        () -> RuntimeObservation.notFound(
                                RuntimeRecoveryContract.evidence(ready,
                                        RuntimeRecoveryEvidence.Fact.JOURNAL_LOST),
                                RuntimeRecoveryContract.evidence(ready,
                                        RuntimeRecoveryEvidence.Fact.WRITERS_STOPPED)),
                        CompletableFuture.delayedExecutor(100,
                                TimeUnit.MILLISECONDS));
            }

            @Override
            public boolean supportsStartupRecovery(
                    RuntimeResourceHandle handle) {
                return true;
            }
        };
        try (RuntimeBrokerService service = new RuntimeBrokerService(
                ignored -> CompletableFuture.completedFuture(
                        ready.getRequest().getScope()),
                provisioner, new FakeTransport(), bindings, sessions,
                executions, "restarted", Duration.ofSeconds(3),
                Duration.ofSeconds(3), Clock.systemUTC(), () -> "execution")) {
            // The reconcile leg settles fast; if its step renewal kept
            // ticking, a tick would land in the held evidence-CAS window
            // and the version bump would fence the write.
            // 照合はすぐに終わる。段階の更新がその後も動くと、証拠の CAS を待たせている間にバージョンが
            // 上がり、書き込みはフェンスで拒否される。
            RuntimeBindingRecord recovered = service.recoverBinding(
                    ready.getBindingId(), ready.getGeneration())
                    .toCompletableFuture().get(10, TimeUnit.SECONDS);
            assertTrue(bindings.held.get());
            assertEquals(RuntimeBindingRecord.State.RELEASED,
                    recovered.getState());
        }
    }

    // 【補足】ここからディスパッチのリース失効とフェンスの検証群。前提となる考え方:
    //   - 実行行を EXECUTING にした Broker は、dispatch_lease_until まで「自分が実行している」と主張できる。
    //   - 期限が切れた（expire() で DB の期限を過去にする）後に execute の結果が返ってきても、その結果は
    //     書き込まず UNKNOWN として扱う（別の Broker が引き継いでいる可能性があるため）。
    //   - キャンセルは、実際にこのプロセスで動いている呼び出しには失効後でも届けるが、ここで何も動いていない
    //     ものやフェンス中のものは Runtime に送らない。
    // 最初の overlappingSameKeyCreatesDispatchOnce は、同じ冪等キーの createExecution を重ねて呼んでも
    // execute が 1 回だけであることを確かめる。
    @Test
    void overlappingSameKeyCreatesDispatchOnce() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            CompletableFuture<Map<String, Object>> result =
                    new CompletableFuture<>();
            fixture.transport.executeResult = result;
            join(fixture.service.acquire("harness", "runtime",
                    "bootstrap"));
            Map<String, Object> reference = reference("runtime", "digest");

            CompletionStage<ToolExecutionRecord> first =
                    fixture.service.createExecution("harness", "runtime",
                            "idempotency", reference);
            CompletionStage<ToolExecutionRecord> second =
                    fixture.service.createExecution("harness", "runtime",
                            "idempotency", reference);

            assertEquals(1, fixture.transport.executeCalls.get());
            assertEquals(join(first).getExecutionCallId(),
                    join(second).getExecutionCallId());
            result.complete(Map.of("executionStatus", "success"));
            awaitExecution(fixture.executionRepository,
                    join(first).getExecutionCallId(),
                    ToolExecutionRecord.State.SETTLED);
        }
    }

    @Test
    void interruptedDispatchIsDrivenOnRetryAndCancellation() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            RuntimeSessionRecord session = join(fixture.service.acquire(
                    "harness", "runtime", "bootstrap"));
            Map<String, Object> firstReference =
                    reference("runtime", "digest-a");
            ToolExecutionRecord first = ToolExecutionRecord.prepared(
                    "manual-1", "key-1", session.getBindingId(),
                    session.getRuntimeGeneration(), "harness", "runtime",
                    "prompt", "call", "digest-a", firstReference);
            fixture.executionRepository.findOrCreate(first);
            fixture.executionRepository.claimDispatch("manual-1", "broker",
                    Duration.ofMinutes(1));

            ToolExecutionRecord retried = join(
                    fixture.service.createExecution("harness", "runtime",
                            "key-1", firstReference));

            assertEquals(ToolExecutionRecord.State.SETTLED,
                    retried.getState());
            assertEquals(1, fixture.transport.executeCalls.get());

            Map<String, Object> secondReference =
                    reference("runtime", "digest-b");
            ToolExecutionRecord second = ToolExecutionRecord.prepared(
                    "manual-2", "key-2", session.getBindingId(),
                    session.getRuntimeGeneration(), "harness", "runtime",
                    "prompt", "call", "digest-b", secondReference);
            fixture.executionRepository.findOrCreate(second);
            fixture.executionRepository.claimDispatch("manual-2", "broker",
                    Duration.ofMinutes(1));

            ToolExecutionRecord cancelled = join(
                    fixture.service.cancelExecution("harness", "runtime",
                            "manual-2"));

            assertEquals(ToolExecutionRecord.State.SETTLED,
                    cancelled.getState());
            assertEquals("cancelled", cancelled.getExecutionStatus());
            assertEquals(0, fixture.transport.cancelCalls.get());
        }
    }

    @Test
    void lapsedDispatchIsFencedAsUnknown() {
        MutableClock clock = new MutableClock(START);
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE, clock,
                Duration.ofMillis(30))) {
            CompletableFuture<Map<String, Object>> result =
                    new CompletableFuture<>();
            fixture.transport.executeResult = result;
            join(fixture.service.acquire("harness", "runtime",
                    "bootstrap"));
            ToolExecutionRecord created = join(
                    fixture.service.createExecution("harness", "runtime",
                            "idempotency",
                            reference("runtime", "digest")));

            expire(fixture.dataSource, "ma_tool_execution",
                    "dispatch_lease_until", "execution_call_id",
                    created.getExecutionCallId());
            ToolExecutionRecord unknown = awaitExecution(
                    fixture.executionRepository,
                    created.getExecutionCallId(),
                    ToolExecutionRecord.State.UNKNOWN);
            result.complete(Map.of("executionStatus", "success"));

            assertEquals(ToolExecutionRecord.State.UNKNOWN,
                    unknown.getState());
            assertEquals(1, fixture.transport.executeCalls.get());
        }
    }

    @Test
    void cancellationAfterALapseStillReachesTheRunningInvocation() {
        MutableClock clock = new MutableClock(START);
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE, clock,
                Duration.ofHours(1))) {
            CompletableFuture<Map<String, Object>> result =
                    new CompletableFuture<>();
            fixture.transport.executeResult = result;
            join(fixture.service.acquire("harness", "runtime",
                    "bootstrap"));
            ToolExecutionRecord created = join(
                    fixture.service.createExecution("harness", "runtime",
                            "idempotency",
                            reference("runtime", "digest")));

            // Renewal first ticks after a third of the lease in wall time,
            // so the lease lapses before renewal notices while this process
            // still serves the invocation.
            // 初回更新は実時間でリース期間の3分の1が経過した後。このプロセスがまだ呼び出しを処理している間
            // に、更新処理が気付くより先にリースが失効する。
            expire(fixture.dataSource, "ma_tool_execution",
                    "dispatch_lease_until", "execution_call_id",
                    created.getExecutionCallId());
            join(fixture.service.cancelExecution("harness", "runtime",
                    created.getExecutionCallId()));

            assertEquals(1, fixture.transport.cancelCalls.get());
            result.complete(Map.of("executionStatus", "success"));
        }
    }

    @Test
    void cancellationOfAFencedRunningInvocationStillReachesTheRuntime() {
        MutableClock clock = new MutableClock(START);
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE, clock,
                Duration.ofMillis(30))) {
            CompletableFuture<Map<String, Object>> result =
                    new CompletableFuture<>();
            fixture.transport.executeResult = result;
            fixture.transport.cancelResult = CompletableFuture.completedFuture(
                    Map.of("state", "unknown"));
            join(fixture.service.acquire("harness", "runtime",
                    "bootstrap"));
            ToolExecutionRecord created = join(
                    fixture.service.createExecution("harness", "runtime",
                            "idempotency",
                            reference("runtime", "digest")));
            expire(fixture.dataSource, "ma_tool_execution",
                    "dispatch_lease_until", "execution_call_id",
                    created.getExecutionCallId());
            awaitExecution(fixture.executionRepository,
                    created.getExecutionCallId(),
                    ToolExecutionRecord.State.UNKNOWN);

            ToolExecutionRecord cancelled = join(
                    fixture.service.cancelExecution("harness", "runtime",
                            created.getExecutionCallId()));

            assertEquals(1, fixture.transport.cancelCalls.get());
            assertEquals(ToolExecutionRecord.State.UNKNOWN,
                    cancelled.getState());
            result.complete(Map.of("executionStatus", "success"));

            ToolExecutionRecord repeated = join(
                    fixture.service.cancelExecution("harness", "runtime",
                            created.getExecutionCallId()));

            assertEquals(ToolExecutionRecord.State.UNKNOWN,
                    repeated.getState());
            assertEquals(1, fixture.transport.cancelCalls.get());
        }
    }

    @Test
    void lapsedCancellationThatNothingHereRunsIsFenced() {
        MutableClock clock = new MutableClock(START);
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE, clock,
                Duration.ofMinutes(1))) {
            RuntimeSessionRecord session = join(fixture.service.acquire(
                    "harness", "runtime", "bootstrap"));
            Map<String, Object> reference = reference("runtime", "digest");
            fixture.executionRepository.findOrCreate(
                    ToolExecutionRecord.prepared("manual", "key",
                            session.getBindingId(),
                            session.getRuntimeGeneration(), "harness",
                            "runtime", "prompt", "call", "digest",
                            reference));
            ToolExecutionRecord claimed = fixture.executionRepository
                    .claimDispatch("manual", "broker",
                            Duration.ofMinutes(1));
            ToolExecutionRecord executing = fixture.executionRepository
                    .compareAndSet(claimed, claimed.withState(
                            ToolExecutionRecord.State.EXECUTING, false),
                            "broker", claimed.getDispatchGeneration());
            fixture.executionRepository.requestCancel("manual",
                    executing.getVersion());

            expire(fixture.dataSource, "ma_tool_execution",
                    "dispatch_lease_until", "execution_call_id", "manual");
            ToolExecutionRecord cancelled = join(
                    fixture.service.cancelExecution("harness", "runtime",
                            "manual"));

            assertEquals(ToolExecutionRecord.State.UNKNOWN,
                    cancelled.getState());
            assertEquals(0, fixture.transport.cancelCalls.get());
            assertEquals(0, fixture.transport.executeCalls.get());

            ToolExecutionRecord repeated = join(
                    fixture.service.cancelExecution("harness", "runtime",
                            "manual"));

            assertEquals(ToolExecutionRecord.State.UNKNOWN,
                    repeated.getState());
            assertEquals(0, fixture.transport.cancelCalls.get());
        }
    }

    @Test
    void cancellationDuringAFenceDoesNotReachTheRuntime() {
        MutableClock clock = new MutableClock(START);
        var source = newDataSource("cancellation-during-fence");
        var jdbcExecutions = new JdbcToolExecutionRepository(source);
        HookedExecutionRepository executions =
                new HookedExecutionRepository(jdbcExecutions);
        var bindings = new JdbcRuntimeBindingRepository(source,
                new AesGcmSecretProtector("test", new byte[32]), () -> "binding");
        var sessions = new JdbcRuntimeSessionRepository(source);
        FakeTransport transport = new FakeTransport();
        try (RuntimeBrokerService service = new RuntimeBrokerService(
                ignored -> CompletableFuture.completedFuture(WORKSPACE_SCOPE),
                new FakeProvisioner(), transport,
                new NativeAdmissionBindings(bindings, sessions, jdbcExecutions),
                sessions, executions,
                "broker", Duration.ofMinutes(1), Duration.ofMinutes(1),
                clock, () -> "execution")) {
            RuntimeSessionRecord session = join(service.acquire("harness",
                    "runtime", "bootstrap"));
            executions.findOrCreate(ToolExecutionRecord.prepared("manual",
                    "key", session.getBindingId(),
                    session.getRuntimeGeneration(), "harness", "runtime",
                    "prompt", "call", "digest",
                    reference("runtime", "digest")));
            ToolExecutionRecord claimed = executions.claimDispatch("manual",
                    "broker", Duration.ofMinutes(1));
            ToolExecutionRecord executing = executions.compareAndSet(
                    claimed, claimed.withState(
                            ToolExecutionRecord.State.EXECUTING, false),
                    "broker", claimed.getDispatchGeneration());
            executions.requestCancel("manual", executing.getVersion());
            expire(source, "ma_tool_execution", "dispatch_lease_until",
                    "execution_call_id", "manual");
            AtomicReference<ToolExecutionRecord> nested =
                    new AtomicReference<>();
            executions.beforeClaim = () -> nested.set(join(
                    service.cancelExecution("harness", "runtime",
                            "manual")));

            ToolExecutionRecord cancelled = join(service.cancelExecution(
                    "harness", "runtime", "manual"));

            assertEquals(ToolExecutionRecord.State.UNKNOWN,
                    nested.get().getState());
            assertEquals(ToolExecutionRecord.State.UNKNOWN,
                    cancelled.getState());
            assertEquals(0, transport.cancelCalls.get());
        }
    }

    @Test
    void lapsedInvocationThatCompletesIsFencedAsUnknown() {
        MutableClock clock = new MutableClock(START);
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE, clock,
                Duration.ofHours(1))) {
            CompletableFuture<Map<String, Object>> result =
                    new CompletableFuture<>();
            fixture.transport.executeResult = result;
            join(fixture.service.acquire("harness", "runtime",
                    "bootstrap"));
            ToolExecutionRecord created = join(
                    fixture.service.createExecution("harness", "runtime",
                            "idempotency",
                            reference("runtime", "digest")));

            expire(fixture.dataSource, "ma_tool_execution",
                    "dispatch_lease_until", "execution_call_id",
                    created.getExecutionCallId());
            result.complete(Map.of("executionStatus", "success"));

            assertEquals(ToolExecutionRecord.State.UNKNOWN,
                    fixture.executionRepository.findByExecutionCallId(
                            created.getExecutionCallId()).getState());
        }
    }

    @Test
    void lapsedInvocationThatFailsIsFencedAsUnknown() {
        MutableClock clock = new MutableClock(START);
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE, clock,
                Duration.ofHours(1))) {
            CompletableFuture<Map<String, Object>> result =
                    new CompletableFuture<>();
            fixture.transport.executeResult = result;
            join(fixture.service.acquire("harness", "runtime",
                    "bootstrap"));
            ToolExecutionRecord created = join(
                    fixture.service.createExecution("harness", "runtime",
                            "idempotency",
                            reference("runtime", "digest")));

            expire(fixture.dataSource, "ma_tool_execution",
                    "dispatch_lease_until", "execution_call_id",
                    created.getExecutionCallId());
            result.completeExceptionally(
                    new IllegalStateException("connection lost"));

            assertEquals(ToolExecutionRecord.State.UNKNOWN,
                    fixture.executionRepository.findByExecutionCallId(
                            created.getExecutionCallId()).getState());
        }
    }

    @Test
    void lapsedCancelledInvocationThatCompletesIsFencedAsUnknown() {
        MutableClock clock = new MutableClock(START);
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE, clock,
                Duration.ofHours(1))) {
            CompletableFuture<Map<String, Object>> result =
                    new CompletableFuture<>();
            fixture.transport.executeResult = result;
            join(fixture.service.acquire("harness", "runtime",
                    "bootstrap"));
            ToolExecutionRecord created = join(
                    fixture.service.createExecution("harness", "runtime",
                            "idempotency",
                            reference("runtime", "digest")));
            expire(fixture.dataSource, "ma_tool_execution",
                    "dispatch_lease_until", "execution_call_id",
                    created.getExecutionCallId());
            ToolExecutionRecord cancelled = join(
                    fixture.service.cancelExecution("harness", "runtime",
                            created.getExecutionCallId()));
            assertEquals(ToolExecutionRecord.State.CANCEL_REQUESTED,
                    cancelled.getState());

            result.complete(Map.of("executionStatus", "cancelled"));

            assertEquals(ToolExecutionRecord.State.UNKNOWN,
                    fixture.executionRepository.findByExecutionCallId(
                            created.getExecutionCallId()).getState());
            assertEquals(1, fixture.transport.cancelCalls.get());
        }
    }

    // 【補足】ここから「失効の判定はどの時計で行うか」の検証群。Broker プロセスの時計（serviceClock）と
    // DB の時計（repositoryClock、fakeClockDataSource で差し替え）を別々の MutableClock にし、わざとずらす
    // （clock skew）。複数の Broker が同じ DB を見るので、リースが生きているか切れているかは常に DB 側の時計で
    // 判断しなければならない。各 Broker の時計で判断すると、時計のずれた Broker 同士で「両方が自分は有効」と
    // 思い込み、二重実行や結果の上書きが起こりうる。
    @Test
    void settledCancellationJudgesTheLapseByTheRepositoryClock() {
        MutableClock serviceClock = new MutableClock(START);
        MutableClock repositoryClock = new MutableClock(START);
        var source = fakeClockDataSource(newDataSource("settled-lapse-repo-clock"), repositoryClock);
        var executions = new JdbcToolExecutionRepository(source);
        FakeTransport transport = new FakeTransport();
        CompletableFuture<Map<String, Object>> result =
                new CompletableFuture<>();
        CompletableFuture<Map<String, Object>> acknowledgement =
                new CompletableFuture<>();
        transport.executeResult = result;
        transport.cancelResult = acknowledgement;
        try (RuntimeBrokerService service = brokerService(serviceClock,
                source, executions, transport)) {
            join(service.acquire("harness", "runtime", "bootstrap"));
            ToolExecutionRecord created = join(service.createExecution(
                    "harness", "runtime", "idempotency",
                    reference("runtime", "digest")));
            CompletionStage<ToolExecutionRecord> cancelled =
                    service.cancelExecution("harness", "runtime",
                            created.getExecutionCallId());

            // Only the repository sees the lease lapse; this broker's clock
            // lags behind it.
            // リースの失効を認識しているのはリポジトリだけで、この Broker の時計は遅れている。
            repositoryClock.advance(Duration.ofHours(2));
            acknowledgement.complete(Map.of("state", "settled", "result",
                    Map.of("executionStatus", "cancelled")));

            assertEquals(ToolExecutionRecord.State.UNKNOWN,
                    join(cancelled).getState());
            result.complete(Map.of("executionStatus", "cancelled"));
        }
    }

    @Test
    void settlementConflictJudgesLivenessByTheRepositoryClock() {
        MutableClock serviceClock = new MutableClock(START);
        MutableClock repositoryClock = new MutableClock(START);
        var source = fakeClockDataSource(newDataSource("settlement-conflict-live"), repositoryClock);
        HookedExecutionRepository executions =
                new HookedExecutionRepository(new JdbcToolExecutionRepository(source));
        FakeTransport transport = new FakeTransport();
        CompletableFuture<Map<String, Object>> result =
                new CompletableFuture<>();
        CompletableFuture<Map<String, Object>> acknowledgement =
                new CompletableFuture<>();
        transport.executeResult = result;
        transport.cancelResult = acknowledgement;
        try (RuntimeBrokerService service = brokerService(serviceClock,
                source, executions, transport)) {
            join(service.acquire("harness", "runtime", "bootstrap"));
            ToolExecutionRecord created = join(service.createExecution(
                    "harness", "runtime", "idempotency",
                    reference("runtime", "digest")));
            CompletionStage<ToolExecutionRecord> cancelled =
                    service.cancelExecution("harness", "runtime",
                            created.getExecutionCallId());

            // This broker's clock runs ahead, but the repository still
            // holds the claim live, so the conflict is real.
            // この Broker の時計は進んでいるが、リポジトリ上の操作権はまだ有効なので、実際に競合している。
            serviceClock.advance(Duration.ofHours(2));
            executions.rejectWrites = true;
            acknowledgement.complete(Map.of("state", "settled", "result",
                    Map.of("executionStatus", "cancelled")));

            assertEquals("runtime_execution_state_conflict",
                    failure(cancelled).getCode());
            executions.rejectWrites = false;
            result.complete(Map.of("executionStatus", "cancelled"));
        }
    }

    @Test
    void lapsedInvocationThatCompletesUnderClockSkewIsFencedAsUnknown() {
        MutableClock serviceClock = new MutableClock(START);
        var source = newDataSource("lapsed-invocation-skew");
        var executions = new JdbcToolExecutionRepository(source);
        FakeTransport transport = new FakeTransport();
        CompletableFuture<Map<String, Object>> result =
                new CompletableFuture<>();
        transport.executeResult = result;
        try (RuntimeBrokerService service = brokerService(serviceClock,
                source, executions, transport)) {
            join(service.acquire("harness", "runtime", "bootstrap"));
            ToolExecutionRecord created = join(service.createExecution(
                    "harness", "runtime", "idempotency",
                    reference("runtime", "digest")));

            // Only the repository sees the lease lapse.
            // リースの失効を認識しているのはリポジトリだけである。
            expire(source, "ma_tool_execution", "dispatch_lease_until",
                    "execution_call_id", created.getExecutionCallId());
            result.complete(Map.of("executionStatus", "success"));

            assertEquals(ToolExecutionRecord.State.UNKNOWN,
                    executions.findByExecutionCallId(
                            created.getExecutionCallId()).getState());
        }
    }

    @Test
    void lapsedCancellationJudgesTheLapseByTheRepositoryClock() {
        MutableClock serviceClock = new MutableClock(START);
        MutableClock repositoryClock = new MutableClock(START);
        var source = fakeClockDataSource(newDataSource("lapsed-cancellation-repo-clock"), repositoryClock);
        var executions = new JdbcToolExecutionRepository(source);
        FakeTransport transport = new FakeTransport();
        try (RuntimeBrokerService service = brokerService(serviceClock,
                source, executions, transport)) {
            RuntimeSessionRecord session = join(service.acquire("harness",
                    "runtime", "bootstrap"));
            ToolExecutionRecord executing = seedExecuting(executions,
                    session, "other", Duration.ofMinutes(1));
            executions.requestCancel("manual", executing.getVersion());

            // This broker's clock lags; the repository sees the lapse.
            // この Broker の時計は遅れているが、リポジトリでは失効を確認できる。
            repositoryClock.advance(Duration.ofHours(2));
            ToolExecutionRecord cancelled = join(service.cancelExecution(
                    "harness", "runtime", "manual"));

            assertEquals(ToolExecutionRecord.State.UNKNOWN,
                    cancelled.getState());
            assertEquals(0, transport.cancelCalls.get());
        }
    }

    @Test
    void cancellationOfALiveClaimJudgesLivenessByTheRepositoryClock() {
        MutableClock serviceClock = new MutableClock(START);
        MutableClock repositoryClock = new MutableClock(START);
        var source = fakeClockDataSource(newDataSource("live-claim-repo-clock"), repositoryClock);
        var executions = new JdbcToolExecutionRepository(source);
        FakeTransport transport = new FakeTransport();
        try (RuntimeBrokerService service = brokerService(serviceClock,
                source, executions, transport)) {
            RuntimeSessionRecord session = join(service.acquire("harness",
                    "runtime", "bootstrap"));
            seedExecuting(executions, session, "other", Duration.ofHours(1));

            // This broker's clock runs ahead, but another broker still holds
            // the claim live, so the stop has to reach the Runtime.
            // この Broker の時計は進んでいるが、別の Broker が有効な操作権を保持しているため、停止要求を
            // Runtime に届ける必要がある。
            serviceClock.advance(Duration.ofHours(2));
            ToolExecutionRecord cancelled = join(service.cancelExecution(
                    "harness", "runtime", "manual"));

            assertEquals(ToolExecutionRecord.State.CANCEL_REQUESTED,
                    cancelled.getState());
            assertEquals(1, transport.cancelCalls.get());
        }
    }

    @Test
    void retriedExecutionJudgesTheLapseByTheRepositoryClock() {
        MutableClock serviceClock = new MutableClock(START);
        MutableClock repositoryClock = new MutableClock(START);
        var source = fakeClockDataSource(newDataSource("retried-lapse-repo-clock"), repositoryClock);
        var executions = new JdbcToolExecutionRepository(source);
        FakeTransport transport = new FakeTransport();
        try (RuntimeBrokerService service = brokerService(serviceClock,
                source, executions, transport)) {
            RuntimeSessionRecord session = join(service.acquire("harness",
                    "runtime", "bootstrap"));
            seedExecuting(executions, session, "other",
                    Duration.ofMinutes(1));

            // This broker's clock lags; the repository sees the lapse.
            // この Broker の時計は遅れているが、リポジトリでは失効を確認できる。
            repositoryClock.advance(Duration.ofHours(2));
            ToolExecutionRecord retried = join(service.createExecution(
                    "harness", "runtime", "key",
                    reference("runtime", "digest")));

            assertEquals(ToolExecutionRecord.State.UNKNOWN,
                    retried.getState());
            assertEquals(0, transport.executeCalls.get());
        }
    }

    @Test
    void cancellationDuringARetryFenceDoesNotReachTheRuntime() {
        MutableClock clock = new MutableClock(START);
        var source = newDataSource("hooked-execution");
        HookedExecutionRepository executions =
                new HookedExecutionRepository(new JdbcToolExecutionRepository(source));
        FakeTransport transport = new FakeTransport();
        try (RuntimeBrokerService service = brokerService(clock,
                source, executions, transport)) {
            RuntimeSessionRecord session = join(service.acquire("harness",
                    "runtime", "bootstrap"));
            seedExecuting(executions, session, "other",
                    Duration.ofMinutes(1));
            expire(source, "ma_tool_execution", "dispatch_lease_until",
                    "execution_call_id", "manual");
            AtomicReference<ToolExecutionRecord> nested =
                    new AtomicReference<>();
            // A retry fencing through beginDispatch holds a dispatches
            // entry for a record nothing here is running.
            // beginDispatch のフェンスで止まった再試行が、ここでは何も実行していないレコードの dispatches
            // エントリを保持している。
            executions.beforeClaim = () -> nested.set(join(
                    service.cancelExecution("harness", "runtime",
                            "manual")));

            ToolExecutionRecord retried = join(service.createExecution(
                    "harness", "runtime", "key",
                    reference("runtime", "digest")));

            assertEquals(ToolExecutionRecord.State.UNKNOWN,
                    nested.get().getState());
            assertEquals(ToolExecutionRecord.State.UNKNOWN,
                    retried.getState());
            assertEquals(0, transport.cancelCalls.get());
            assertEquals(0, transport.executeCalls.get());
        }
    }

    @Test
    void cancellationOfARecordSettledDuringItsFenceSkipsTheRuntime() {
        MutableClock clock = new MutableClock(START);
        var source = newDataSource("hooked-execution");
        HookedExecutionRepository executions =
                new HookedExecutionRepository(new JdbcToolExecutionRepository(source));
        FakeTransport transport = new FakeTransport();
        try (RuntimeBrokerService service = brokerService(clock,
                source, executions, transport)) {
            RuntimeSessionRecord session = join(service.acquire("harness",
                    "runtime", "bootstrap"));
            seedExecuting(executions, session, "other", Duration.ofHours(1));
            // The claim holder settles the record after the cancel request
            // is recorded but before the fence claims it.
            // キャンセル要求を記録した後、フェンスが操作権を取得する前に、それまでの操作権の保持者が
            // レコードを確定する。
            executions.beforeClaim = () -> {
                ToolExecutionRecord current = executions
                        .findByExecutionCallId("manual");
                executions.compareAndSet(current, current.withResult(
                        Map.of("executionStatus", "success"),
                        current.getLastSequence(), clock.instant()),
                        "other", current.getDispatchGeneration());
            };

            ToolExecutionRecord cancelled = join(service.cancelExecution(
                    "harness", "runtime", "manual"));

            assertEquals(ToolExecutionRecord.State.SETTLED,
                    cancelled.getState());
            assertEquals(0, transport.cancelCalls.get());
        }
    }

    @Test
    void cancellationReportsAFailedFenceAsRetryable() {
        MutableClock clock = new MutableClock(START);
        var source = newDataSource("hooked-execution");
        HookedExecutionRepository executions =
                new HookedExecutionRepository(new JdbcToolExecutionRepository(source));
        FakeTransport transport = new FakeTransport();
        try (RuntimeBrokerService service = brokerService(clock,
                source, executions, transport)) {
            RuntimeSessionRecord session = join(service.acquire("harness",
                    "runtime", "bootstrap"));
            seedExecuting(executions, session, "other", Duration.ofHours(1));
            executions.beforeClaim = () -> {
                throw new IllegalStateException("repository unavailable");
            };

            RuntimeBrokerException error = failure(service.cancelExecution(
                    "harness", "runtime", "manual"));

            assertEquals("runtime_execution_cancel_failed", error.getCode());
            assertTrue(error.isRetryable());
            assertEquals(0, transport.cancelCalls.get());
        }
    }

    @Test
    void claimThatLapsesBeforeExecutionIsLeftForRetry() {
        MutableClock clock = new MutableClock(START);
        var source = newDataSource("hooked-execution");
        HookedExecutionRepository executions =
                new HookedExecutionRepository(new JdbcToolExecutionRepository(source));
        FakeTransport transport = new FakeTransport();
        try (RuntimeBrokerService service = brokerService(clock,
                source, executions, transport)) {
            join(service.acquire("harness", "runtime", "bootstrap"));
            executions.afterClaim = () -> expire(source, "ma_tool_execution",
                    "dispatch_lease_until", "execution_call_id", "execution");

            join(service.createExecution("harness", "runtime",
                    "idempotency", reference("runtime", "digest")));

            // Nothing ran, so the lapsed DISPATCHING claim stays as it was
            // for a retry instead of being claimed again with no dispatcher.
            // 何も実行されなかったため、期限切れの DISPATCHING の操作権は再試行用に保持する。
            // ディスパッチする処理がいないまま取り直すことはしない。
            ToolExecutionRecord stalled = executions
                    .findByExecutionCallId("execution");
            assertEquals(ToolExecutionRecord.State.DISPATCHING,
                    stalled.getState());
            assertEquals(1, stalled.getDispatchGeneration());
            assertEquals(0, transport.executeCalls.get());

            ToolExecutionRecord retried = join(service.createExecution(
                    "harness", "runtime", "idempotency",
                    reference("runtime", "digest")));

            assertEquals(ToolExecutionRecord.State.SETTLED,
                    retried.getState());
            assertEquals(1, transport.executeCalls.get());
        }
    }

    @Test
    void settlementConflictResolvedByAnotherWriterIsNotReported() {
        MutableClock clock = new MutableClock(START);
        var source = newDataSource("settlement-conflict-resolved");
        HookedExecutionRepository executions =
                new HookedExecutionRepository(new JdbcToolExecutionRepository(source));
        FakeTransport transport = new FakeTransport();
        CompletableFuture<Map<String, Object>> result =
                new CompletableFuture<>();
        CompletableFuture<Map<String, Object>> acknowledgement =
                new CompletableFuture<>();
        transport.executeResult = result;
        transport.cancelResult = acknowledgement;
        try (RuntimeBrokerService service = brokerService(clock,
                source, executions, transport)) {
            join(service.acquire("harness", "runtime", "bootstrap"));
            ToolExecutionRecord created = join(service.createExecution(
                    "harness", "runtime", "idempotency",
                    reference("runtime", "digest")));
            CompletionStage<ToolExecutionRecord> cancelled =
                    service.cancelExecution("harness", "runtime",
                            created.getExecutionCallId());
            executions.rejectWrites = true;
            // After the cancel's settle gives up, the invocation's own
            // completion settles the record before the fence claims it.
            // キャンセル側が確定を断念した後、フェンスが操作権を取得する前に、呼び出し自身の完了によって
            // レコードが確定する。
            executions.beforeClaim = () -> {
                executions.rejectWrites = false;
                ToolExecutionRecord current = executions
                        .findByExecutionCallId(created.getExecutionCallId());
                executions.compareAndSet(current, current.withResult(
                        Map.of("executionStatus", "success"),
                        current.getLastSequence(), clock.instant()),
                        "broker", current.getDispatchGeneration());
            };

            acknowledgement.complete(Map.of("state", "settled", "result",
                    Map.of("executionStatus", "cancelled")));

            ToolExecutionRecord settled = join(cancelled);
            assertEquals(ToolExecutionRecord.State.SETTLED,
                    settled.getState());
            assertEquals("success", settled.getExecutionStatus());
            result.complete(Map.of("executionStatus", "success"));
        }
    }

    @Test
    void settlementConflictUnderALiveClaimIsReported() {
        MutableClock clock = new MutableClock(START);
        var source = newDataSource("settlement-conflict-live-claim");
        var jdbcExecutions = new JdbcToolExecutionRepository(source);
        HookedExecutionRepository executions =
                new HookedExecutionRepository(jdbcExecutions);
        var bindings = new JdbcRuntimeBindingRepository(source,
                new AesGcmSecretProtector("test", new byte[32]), () -> "binding");
        var sessions = new JdbcRuntimeSessionRepository(source);
        FakeTransport transport = new FakeTransport();
        CompletableFuture<Map<String, Object>> result =
                new CompletableFuture<>();
        CompletableFuture<Map<String, Object>> acknowledgement =
                new CompletableFuture<>();
        transport.executeResult = result;
        transport.cancelResult = acknowledgement;
        try (RuntimeBrokerService service = new RuntimeBrokerService(
                ignored -> CompletableFuture.completedFuture(WORKSPACE_SCOPE),
                new FakeProvisioner(), transport,
                new NativeAdmissionBindings(bindings, sessions, jdbcExecutions),
                sessions, executions,
                "broker", Duration.ofMinutes(1), Duration.ofHours(1),
                clock, () -> "execution")) {
            join(service.acquire("harness", "runtime", "bootstrap"));
            ToolExecutionRecord created = join(service.createExecution(
                    "harness", "runtime", "idempotency",
                    reference("runtime", "digest")));
            CompletionStage<ToolExecutionRecord> cancelled =
                    service.cancelExecution("harness", "runtime",
                            created.getExecutionCallId());

            // The claim is still live, so a settle that cannot land is a
            // real conflict rather than a lapse to fence.
            // 操作権はまだ有効である。確定できないのは実際の競合であり、失効をフェンスで処理する場合とは
            // 異なる。
            executions.rejectWrites = true;
            acknowledgement.complete(Map.of("state", "settled", "result",
                    Map.of("executionStatus", "cancelled")));

            assertEquals("runtime_execution_state_conflict",
                    failure(cancelled).getCode());
            assertEquals(ToolExecutionRecord.State.CANCEL_REQUESTED,
                    executions.findByExecutionCallId(
                            created.getExecutionCallId()).getState());
            executions.rejectWrites = false;
            result.complete(Map.of("executionStatus", "cancelled"));
        }
    }

    @Test
    void cancellationOfAFinishedInvocationDoesNotReachTheRuntime() {
        MutableClock clock = new MutableClock(START);
        var source = newDataSource("cancellation-finished-invocation");
        var jdbcExecutions = new JdbcToolExecutionRepository(source);
        HookedExecutionRepository executions =
                new HookedExecutionRepository(jdbcExecutions);
        var bindings = new JdbcRuntimeBindingRepository(source,
                new AesGcmSecretProtector("test", new byte[32]), () -> "binding");
        var sessions = new JdbcRuntimeSessionRepository(source);
        FakeTransport transport = new FakeTransport();
        CompletableFuture<Map<String, Object>> result =
                new CompletableFuture<>();
        transport.executeResult = result;
        try (RuntimeBrokerService service = new RuntimeBrokerService(
                ignored -> CompletableFuture.completedFuture(WORKSPACE_SCOPE),
                new FakeProvisioner(), transport,
                new NativeAdmissionBindings(bindings, sessions, jdbcExecutions),
                sessions, executions,
                "broker", Duration.ofMinutes(1), Duration.ofHours(1),
                clock, () -> "execution")) {
            join(service.acquire("harness", "runtime", "bootstrap"));
            ToolExecutionRecord created = join(service.createExecution(
                    "harness", "runtime", "idempotency",
                    reference("runtime", "digest")));
            AtomicReference<ToolExecutionRecord> nested =
                    new AtomicReference<>();
            executions.afterUnknown = () -> nested.set(join(
                    service.cancelExecution("harness", "runtime",
                            created.getExecutionCallId())));

            // The failed invocation is written as UNKNOWN; a cancel that
            // observes that write must not treat it as still running.
            // 失敗した呼び出しは UNKNOWN として記録される。これを読み取ったキャンセル処理は、実行中として
            // 扱ってはならない。
            result.completeExceptionally(
                    new IllegalStateException("connection lost"));

            assertEquals(ToolExecutionRecord.State.UNKNOWN,
                    nested.get().getState());
            assertEquals(0, transport.cancelCalls.get());
        }
    }

    @Test
    void settledCancellationAfterALapseIsFencedInsteadOfConflicting() {
        MutableClock clock = new MutableClock(START);
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE, clock,
                Duration.ofHours(1))) {
            CompletableFuture<Map<String, Object>> result =
                    new CompletableFuture<>();
            CompletableFuture<Map<String, Object>> acknowledgement =
                    new CompletableFuture<>();
            fixture.transport.executeResult = result;
            fixture.transport.cancelResult = acknowledgement;
            join(fixture.service.acquire("harness", "runtime",
                    "bootstrap"));
            ToolExecutionRecord created = join(
                    fixture.service.createExecution("harness", "runtime",
                            "idempotency",
                            reference("runtime", "digest")));
            CompletionStage<ToolExecutionRecord> cancelled =
                    fixture.service.cancelExecution("harness", "runtime",
                            created.getExecutionCallId());

            expire(fixture.dataSource, "ma_tool_execution",
                    "dispatch_lease_until", "execution_call_id",
                    created.getExecutionCallId());
            acknowledgement.complete(Map.of("state", "settled", "result",
                    Map.of("executionStatus", "cancelled")));

            assertEquals(ToolExecutionRecord.State.UNKNOWN,
                    join(cancelled).getState());
            result.complete(Map.of("executionStatus", "cancelled"));
        }
    }

    // 【補足】ここから入力検証の検証群。不正な ID（対になっていないサロゲート文字 "\uD800" など、パス区切りや
    // ".." を含むもの、512 文字超）は、スコープ解決（resolver）や Runtime 呼び出しより前に
    // IllegalArgumentException で弾く。ワーカー側がファイルパスとして使う ID の規則と一致させておかないと、
    // Broker は受け付けたのにワーカーが解放を拒否する、といった不整合が起こる。resolver.lastHarness が null のまま
    // であることで「解決まで進んでいない」ことを確認している。
    @Test
    void refusesAnIllFormedRuntimeSessionIdBeforeResolvingTheScope() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            for (String surrogate : List.of("\uD800", "\uDC00")) {
                assertThrows(IllegalArgumentException.class,
                        () -> fixture.service.acquire("harness",
                                "s" + surrogate, "bootstrap"));
            }
            assertNull(fixture.resolver.lastHarness.get());
        }
    }

    @Test
    void acquireRefusesSessionIdsTheWorkerWouldRefuseToRelease() {
        String rule = " must be 1-512 ASCII letters, digits, '.', '_' or '-', without '..'";
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            for (String id : List.of("a/b", "a\\b", "a..b", ".", "..", "a\u0001b",
                    "a\uD83D\uDE00b", "a b", "a:b")) {
                assertEquals("runtimeSessionId" + rule, assertThrows(IllegalArgumentException.class,
                        () -> fixture.service.acquire("harness", id, "bootstrap"), id).getMessage());
                assertEquals("harnessSessionId" + rule, assertThrows(IllegalArgumentException.class,
                        () -> fixture.service.acquire(id, "runtime", "bootstrap"), id).getMessage());
            }
            assertNull(fixture.resolver.lastHarness.get());
            assertEquals(0, fixture.transport.acquireCalls.get());
            // Opaque ids inside the worker's alphabet stay admitted in both positions.
            // ワーカーが許す文字だけを使った不透明な ID は、どちらの位置でも受け付ける。
            for (String id : List.of("harness-1", "runtime-session-1", PROVIDER_SESSION,
                    "turn_0123abcd", "v1.2")) {
                join(fixture.service.acquire(id, id, "bootstrap"));
                assertTrue(join(fixture.service.release(id, id)), id);
            }
            assertEquals(5, fixture.transport.acquireCalls.get());
        }
    }

    @Test
    void warmRefusesHarnessIdsBeforeResolvingOrProvisioning() {
        String rule = " must be 1-512 ASCII letters, digits, '.', '_' or '-', without '..'";
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            for (String id : List.of("a/b", "a\\b", "a..b", ".", "..", "a\u0001b",
                    "a😀b", "a b", "a:b")) {
                assertEquals("harnessSessionId" + rule, assertThrows(IllegalArgumentException.class,
                        () -> fixture.service.warm(id), id).getMessage());
            }
            assertNull(fixture.resolver.lastHarness.get());
            assertEquals(0, fixture.provisioner.calls.get());
            join(fixture.service.warm("harness-1"));
            assertEquals("harness-1", fixture.resolver.lastHarness.get());
            assertEquals(1, fixture.provisioner.calls.get());
        }
    }

    @Test
    void pathSafeIdsAdmitExactlyTheWorkersAsciiAllowList() {
        // The worker's envelope rule, character by character (TypeScript
        // pins the same set in managed-runtime-provider-protocol.test.ts).
        // ワーカーのエンベロープで許す文字を1文字ずつ検証する。TypeScript 側も
        // managed-runtime-provider-protocol.test.ts で同じ集合を検証する。
        StringBuilder admitted = new StringBuilder();
        for (char character = 0; character < 0x80; character++) {
            try {
                BrokerValues.requirePathSafe("a" + character + "b", "id");
                admitted.append(character);
            } catch (IllegalArgumentException refused) {
                // Outside the allow-list.
                // 許可する文字の一覧に含まれない。
            }
        }
        assertEquals("-.0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdefghijklmnopqrstuvwxyz",
                admitted.toString());
        // Letters and digits outside ASCII stay outside it too.
        // ASCII 以外の英数字も許可する文字に含まれない。
        for (String id : List.of("a\u00e9b", "a\u4e2db", "a\u0430b", "a\u0663b", "a\uff11b")) {
            assertThrows(IllegalArgumentException.class,
                    () -> BrokerValues.requirePathSafe(id, "id"), id);
        }
    }

    @Test
    void pathSafeIdsPinTheWorkersLengthBound() {
        // The character set is pinned above; this pins the 512 length bound.
        // The TypeScript half asserts the same boundary in
        // hosted-workspace-broker.test.ts ("accepts exactly the id shape the
        // close drain maps idempotently"): widening one side without the
        // other makes every legitimate Broker answer fail the worker's
        // validator, and the load degrades to restoring nothing (#13986 R1-5).
        // 上では文字集合、ここでは長さの上限512を検証する。TypeScript 側も
        // hosted-workspace-broker.test.ts で、終了時のドレインが冪等に対応付ける ID の形式について同じ
        // 境界を検証する。一方だけを広げると Broker の正当な応答までワーカーの検証に失敗し、読み込みでは
        // 何も復元できなくなる（#13986 R1-5）。
        BrokerValues.requirePathSafe("x".repeat(512), "id");
        assertThrows(IllegalArgumentException.class,
                () -> BrokerValues.requirePathSafe("x".repeat(513), "id"));
    }

    @Test
    void invalidExecutionInputsUseTheCodedErrorChannel() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            join(fixture.service.acquire("harness", "runtime",
                    "bootstrap"));
            Map<String, Object> blank = Map.of("sessionId", "runtime",
                    "promptId", "", "callId", "call", "argsDigest",
                    "digest");

            RuntimeBrokerException invalidReference = failure(
                    fixture.service.createExecution("harness", "runtime",
                            "blank", blank));
            RuntimeBrokerException invalidPayload = failure(
                    fixture.service.createExecution("harness", "runtime",
                            "payload", Map.of("sessionId", "runtime",
                                    "promptId", "prompt", "callId", "call",
                                    "argsDigest", "digest", "extra", START)));

            assertEquals("runtime_reference_invalid",
                    invalidReference.getCode());
            assertEquals(400, invalidReference.getStatusCode());
            assertTrue(!invalidReference.isRetryable());
            assertEquals("runtime_payload_invalid",
                    invalidPayload.getCode());
            assertEquals(400, invalidPayload.getStatusCode());
            assertTrue(!invalidPayload.isRetryable());
            // The JSON writer would send each of these as "p?", whether the
            // lone surrogate is a high or a low one.
            // 単独のサロゲートが上位でも下位でも、JSON ライターはこれらをすべて「p?」として送る。
            for (String surrogate : List.of("\uD800", "\uDC00")) {
                for (String field : List.of("promptId", "callId",
                        "argsDigest")) {
                    Map<String, Object> reference = new HashMap<>(Map.of(
                            "sessionId", "runtime", "promptId", "prompt",
                            "callId", "call", "argsDigest", "digest"));
                    reference.put(field, "p" + surrogate);
                    RuntimeBrokerException refusal = failure(
                            fixture.service.createExecution("harness",
                                    "runtime", "surrogate-" + field
                                            + surrogate, reference));
                    assertEquals("runtime_reference_invalid",
                            refusal.getCode(), field);
                    // The identity check refuses it, before the whole
                    // reference is checked.
                    // 参照全体を検証する前に識別子の検査で拒否する。
                    assertEquals("reference " + field + " is invalid",
                            refusal.getMessage());
                }
                // The Worker would run the rewritten tool name or input.
                // ワーカーは書き換わった後のツール名または入力で実行することになる。
                for (Map<String, Object> call : List.<Map<String, Object>>of(
                        Map.of("toolName", "read" + surrogate,
                                "input", Map.of()),
                        Map.of("toolName", "run_shell_command", "input",
                                Map.of("command", "rm file" + surrogate)),
                        Map.of("toolName", "read_file", "input",
                                Map.of("path" + surrogate, "a")),
                        Map.of("toolName", "read_file", "input",
                                Map.of("args", List.of("y" + surrogate))))) {
                    Map<String, Object> reference = new HashMap<>(Map.of(
                            "sessionId", "runtime", "promptId", "prompt",
                            "callId", "call", "argsDigest", "digest"));
                    reference.putAll(call);
                    assertEquals("runtime_reference_invalid", failure(
                            fixture.service.createExecution("harness",
                                    "runtime", "tool-" + call.hashCode(),
                                    reference)).getCode(), call.toString());
                }
            }
            assertEquals(0, fixture.transport.executeCalls.get());
        }
    }

    @Test
    void refusesADeferredPayloadWithALoneSurrogate()
            throws Exception {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            join(fixture.service.acquire("harness", "runtime",
                    "bootstrap"));
            // A raw one, which the UTF-8 encoder would turn into '?', then
            // plain ASCII text where only the parsed payload shows the
            // surrogates the Worker would receive as '?'.
            // 一方は UTF-8 エンコーダーが「?」に変える生のサロゲート。もう一方は通常の ASCII テキストで、
            // 解析後のペイロードにだけサロゲートが現れ、ワーカーには「?」として届く。
            for (String payload : List.of(
                    "{\"toolName\":\"read_file\",\"input\":{\"path\":\"a\ud800\"}}",
                    "{\"toolName\":\"read\\ud800\",\"input\":{}}",
                    "{\"toolName\":\"read_file\",\"input\":"
                            + "{\"path\":\"a\\udc00\"}}",
                    "{\"toolName\":\"read_file\",\"input\":"
                            + "{\"p\\udfff\":[\"a\"]}}")) {
                String digest = "sha256:" + HexFormat.of().formatHex(
                        MessageDigest.getInstance("SHA-256").digest(
                                payload.getBytes(StandardCharsets.UTF_8)));
                ToolExecutionRecord reserved = join(
                        fixture.service.prepareExecution("harness",
                                "runtime", "deferred-" + payload.hashCode(),
                                Map.of("sessionId", "runtime", "promptId",
                                        "prompt", "callId",
                                        "call-" + payload.hashCode(),
                                        "argsDigest", digest)));
                RuntimeBrokerException refusal = failure(
                        fixture.service.startExecution("harness", "runtime",
                                reserved.getExecutionCallId(), payload));
                assertEquals("runtime_payload_invalid", refusal.getCode(),
                        payload);
                assertEquals(400, refusal.getStatusCode());
            }
            assertEquals(0, fixture.transport.executeCalls.get());
        }
    }

    @Test
    void invalidSettledCancellationKeepsTheStickyIntent() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            CompletableFuture<Map<String, Object>> execution =
                    new CompletableFuture<>();
            fixture.transport.executeResult = execution;
            fixture.transport.cancelResult = CompletableFuture.completedFuture(
                    Map.of("state", "settled", "result", Map.of()));
            join(fixture.service.acquire("harness", "runtime",
                    "bootstrap"));
            ToolExecutionRecord created = join(
                    fixture.service.createExecution("harness", "runtime",
                            "idempotency",
                            reference("runtime", "digest")));

            RuntimeBrokerException error = failure(
                    fixture.service.cancelExecution("harness", "runtime",
                            created.getExecutionCallId()));

            assertEquals("runtime_execution_cancel_failed",
                    error.getCode());
            assertEquals(ToolExecutionRecord.State.CANCEL_REQUESTED,
                    fixture.executionRepository.findByExecutionCallId(
                            created.getExecutionCallId()).getState());
            execution.complete(Map.of("executionStatus", "cancelled"));
        }
    }

    @Test
    void negativeReleaseAcknowledgementCanBeRetried() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            join(fixture.service.acquire("harness", "runtime",
                    "bootstrap"));
            fixture.transport.releaseResult =
                    CompletableFuture.completedFuture(false);

            assertTrue(!join(fixture.service.release(
                    "harness", "runtime")));
            assertEquals(1, fixture.transport.releaseCalls.get());
            fixture.transport.releaseResult =
                    CompletableFuture.completedFuture(true);

            assertTrue(join(fixture.service.release(
                    "harness", "runtime")));
            assertEquals(2, fixture.transport.releaseCalls.get());
            assertEquals(RuntimeSessionRecord.State.RELEASED,
                    fixture.sessionRepository.findById(WORKSPACE_SCOPE,
                            "runtime").getState());
        }
    }

    // 【補足】control が非同期で失敗しても同期例外で失敗しても、そのセッションの「処理中」枠（slot）を必ず解放し、
    // 後の release が busy で止まらないことを確かめる。解放し忘れるとセッションを永久に閉じられなくなる。
    @Test
    void failedControlReleasesItsSessionSlot() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            join(fixture.service.acquire("harness", "runtime",
                    "bootstrap"));
            fixture.transport.controlResult = CompletableFuture.failedFuture(
                    new IllegalStateException("connection lost"));

            RuntimeBrokerException error = failure(fixture.service.control(
                    "harness", "runtime", Map.of("kind", "manifest")));

            assertEquals("runtime_control_failed", error.getCode());
            assertEquals(503, error.getStatusCode());
            assertTrue(error.isRetryable());
            assertTrue(join(fixture.service.release(
                    "harness", "runtime")));
        }
    }

    @Test
    void synchronousControlFailureReleasesItsSessionSlot() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            join(fixture.service.acquire("harness", "runtime",
                    "bootstrap"));
            fixture.transport.controlError = new AssertionError("boom");

            RuntimeBrokerException error = failure(fixture.service.control(
                    "harness", "runtime", Map.of("kind", "manifest")));

            assertEquals("runtime_control_failed", error.getCode());
            assertTrue(join(fixture.service.release(
                    "harness", "runtime")));
        }
    }

    @Test
    void blockingControlDoesNotBlockCancellation() throws Exception {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            CompletableFuture<Map<String, Object>> execution =
                    new CompletableFuture<>();
            fixture.transport.executeResult = execution;
            join(fixture.service.acquire("harness", "runtime",
                    "bootstrap"));
            ToolExecutionRecord created = join(
                    fixture.service.createExecution("harness", "runtime",
                            "idempotency",
                            reference("runtime", "digest")));
            fixture.transport.controlEntered = new CountDownLatch(1);
            fixture.transport.continueControl = new CountDownLatch(1);
            CompletableFuture<Object> control = CompletableFuture.supplyAsync(
                    () -> join(fixture.service.control("harness", "runtime",
                            Map.of("kind", "manifest"))));
            assertTrue(fixture.transport.controlEntered.await(2,
                    TimeUnit.SECONDS));

            CompletableFuture<ToolExecutionRecord> cancel =
                    CompletableFuture.supplyAsync(() -> join(
                            fixture.service.cancelExecution("harness",
                                    "runtime",
                                    created.getExecutionCallId())));
            try {
                await(() -> fixture.transport.cancelCalls.get() == 1);
            } finally {
                fixture.transport.continueControl.countDown();
            }
            join(control);
            join(cancel);
            execution.complete(Map.of("executionStatus", "cancelled"));
        }
    }

    @Test
    void executionCannotCrossWorkspaceSessionOwnership() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            CompletableFuture<Map<String, Object>> execution =
                    new CompletableFuture<>();
            fixture.transport.executeResult = execution;
            join(fixture.service.acquire("harness-a", "runtime-a",
                    "bootstrap"));
            join(fixture.service.acquire("harness-b", "runtime-b",
                    "bootstrap"));
            ToolExecutionRecord created = join(
                    fixture.service.createExecution("harness-a", "runtime-a",
                            "idempotency",
                            reference("runtime-a", "digest")));

            for (CompletionStage<?> stage : List.of(
                    fixture.service.getExecution("harness-b", "runtime-b",
                            created.getExecutionCallId()),
                    fixture.service.cancelExecution("harness-b", "runtime-b",
                            created.getExecutionCallId()))) {
                assertEquals("runtime_execution_conflict",
                        failure(stage).getCode());
            }
            assertEquals(0, fixture.transport.cancelCalls.get());
            execution.complete(Map.of("executionStatus", "success"));
        }
    }

    @Test
    void resolverReceivesHarnessIdentityAndMapsFailures() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            join(fixture.service.warm("harness"));
            assertEquals("harness", fixture.resolver.lastHarness.get());
        }
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            fixture.resolver.result = CompletableFuture.failedFuture(
                    new IllegalStateException("unavailable"));

            RuntimeBrokerException error = failure(
                    fixture.service.warm("harness"));

            assertEquals("runtime_scope_resolution_failed",
                    error.getCode());
            assertEquals(503, error.getStatusCode());
            assertTrue(error.isRetryable());
            assertEquals(0, fixture.provisioner.calls.get());
        }
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            fixture.resolver.result =
                    CompletableFuture.completedFuture(null);

            RuntimeBrokerException error = failure(
                    fixture.service.warm("harness"));

            assertEquals("runtime_scope_resolution_failed",
                    error.getCode());
            assertEquals(0, fixture.provisioner.calls.get());
        }
    }

    @Test
    void failedProvisioningUsesTheCodedChannelAndMarksTheBindingFailed() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            fixture.provisioner.provisionResult =
                    CompletableFuture.failedFuture(
                            new IllegalStateException("unavailable"));

            RuntimeBrokerException error = failure(
                    fixture.service.warm("harness"));

            assertEquals("runtime_provision_failed", error.getCode());
            assertEquals(503, error.getStatusCode());
            assertTrue(error.isRetryable());
            assertEquals(RuntimeBindingRecord.State.FAILED,
                    fixture.bindingRepository.findById("binding-1")
                            .getState());
        }
    }

    @Test
    void changedDurableLeaseRequiresReconciliation() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            RuntimeBindingRecord ready = join(
                    fixture.service.warm("harness"));
            RuntimeBindingRecord changed = fixture.bindingRepository
                    .compareAndSet(ready, ready.withState(
                            RuntimeBindingRecord.State.READY, lease(2),
                            START));
            assertTrue(changed != null);

            RuntimeBrokerException error = failure(
                    fixture.service.warm("harness"));

            assertEquals("runtime_reconciliation_required",
                    error.getCode());
            assertEquals(1, fixture.provisioner.calls.get());
        }
    }

    // 【補足】サービスを close() すると、処理中の provision は結果が後から届いても READY にせず（PROVISIONING の
    // まま残し、後で回収させる）、新しい warm は IllegalStateException で拒否する。シャットダウン中に新しい
    // Runtime を使い始めないための確認。
    @Test
    void closeFencesPendingProvisioningAndRejectsNewWork() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            CompletableFuture<RuntimeLease> lease = new CompletableFuture<>();
            fixture.provisioner.provisionResult = lease;
            CompletionStage<RuntimeBindingRecord> warm =
                    fixture.service.warm("harness");

            fixture.service.close();
            lease.complete(lease(1));

            assertThrows(RuntimeException.class, () -> join(warm));
            assertEquals(RuntimeBindingRecord.State.PROVISIONING,
                    fixture.bindingRepository.findActive(
                            new RuntimeProvisionRequest(WORKSPACE_SCOPE, null))
                            .getState());
            assertThrows(IllegalStateException.class,
                    () -> fixture.service.warm("harness"));
        }
    }

    // 【補足】ここから下はテスト用ヘルパー群。lease(n) は FakeProvisioner が n 回目の provision で返す偽のリース
    // （127.0.0.1 の 4000+n 番ポートを指す URI とトークン。実際には接続しない）を作る。
    private static RuntimeLease lease(int index) {
        return new RuntimeLease("runtime-" + index,
                URI.create("http://127.0.0.1:" + (4000 + index)),
                "token-" + index, "lease-" + index, index);
    }

    // 【補足】execute を「connection lost」で失敗させ、結果不明（UNKNOWN）の実行行を 1 件作って返す。
    // reconcileExecution 系テストの共通の出発点。
    private static ToolExecutionRecord unknownExecution(Fixture fixture) {
        fixture.transport.executeResult = CompletableFuture.failedFuture(
                new IllegalStateException("connection lost"));
        join(fixture.service.acquire("harness", "runtime", "bootstrap"));
        ToolExecutionRecord unknown = join(fixture.service.createExecution(
                "harness", "runtime", "idempotency",
                reference("runtime", "digest")));
        assertEquals(ToolExecutionRecord.State.UNKNOWN, unknown.getState());
        return unknown;
    }

    // 【補足】seedUnknown / seedExecuting は、サービスを通さずリポジトリを直接操作して、別の Broker
    // （"other-broker"）が作った UNKNOWN / EXECUTING の行を DB に用意する。PREPARED → claimDispatch →
    // EXECUTING と本番と同じ順に遷移させるのは、リポジトリの CAS（compareAndSet: 期待したバージョンのときだけ
    // 更新する楽観ロック）が途中の状態を飛ばす更新を受け付けないため。
    private static void seedUnknown(ToolExecutionRepository executions,
            String executionCallId, String bindingId, long generation) {
        seedUnknown(executions, executionCallId, bindingId, generation, 0);
    }

    private static void seedUnknown(ToolExecutionRepository executions,
            String executionCallId, String bindingId, long generation,
            long lastSequence) {
        executions.findOrCreate(ToolExecutionRecord.prepared(executionCallId,
                executionCallId + "-key", bindingId, generation, "harness",
                "runtime", "prompt", executionCallId, "digest",
                Map.of("sessionId", "runtime", "promptId", "prompt",
                        "callId", executionCallId, "argsDigest", "digest")));
        ToolExecutionRecord claimed = executions.claimDispatch(
                executionCallId, "other-broker", Duration.ofMinutes(1));
        ToolExecutionRecord executing = executions.compareAndSet(claimed,
                claimed.withState(ToolExecutionRecord.State.EXECUTING, false),
                "other-broker", claimed.getDispatchGeneration());
        ToolExecutionRecord unknown = new ToolExecutionRecord(
                executing.getExecutionCallId(),
                executing.getIdempotencyKey(), executing.getBindingId(),
                executing.getRuntimeGeneration(),
                executing.getHarnessSessionId(),
                executing.getRuntimeSessionId(), executing.getTurnId(),
                executing.getToolCallId(), executing.getRequestDigest(),
                executing.getReference(), ToolExecutionRecord.State.UNKNOWN,
                null, null, lastSequence, false,
                executing.getDispatchOwner(),
                executing.getDispatchLeaseUntil(),
                executing.getDispatchGeneration(), executing.getVersion(),
                null);
        assertEquals(lastSequence, executions.compareAndSet(executing,
                unknown, "other-broker", executing.getDispatchGeneration())
                .getLastSequence());
    }

    private static void seedExecuting(ToolExecutionRepository executions,
            String executionCallId, String bindingId, long generation) {
        executions.findOrCreate(ToolExecutionRecord.prepared(executionCallId,
                executionCallId + "-key", bindingId, generation, "harness",
                "runtime-settled", "prompt", executionCallId, "digest",
                Map.of("sessionId", "runtime-settled", "promptId", "prompt",
                        "callId", executionCallId, "argsDigest", "digest")));
        ToolExecutionRecord claimed = executions.claimDispatch(
                executionCallId, "other-broker", Duration.ofMinutes(1));
        executions.compareAndSet(claimed, claimed.withState(
                ToolExecutionRecord.State.EXECUTING, false), "other-broker",
                claimed.getDispatchGeneration());
    }

    // 【補足】同じ DB・同じ偽物を共有したまま、所有者名だけ "broker-restarted" の新しいサービスを作る。
    // Broker プロセスの再起動（メモリ上の状態は消え、DB だけが残る）を模すために使う。
    private static RuntimeBrokerService restartedService(Fixture fixture) {
        return new RuntimeBrokerService(fixture.resolver,
                fixture.provisioner, fixture.transport,
                fixture.bindingRepository, fixture.sessionRepository,
                fixture.executionRepository, "broker-restarted",
                Duration.ofMinutes(1), Duration.ofMinutes(1));
    }

    private static void assertUnknownAndNotReplayed(Fixture fixture,
            ToolExecutionRecord unknown) {
        ToolExecutionRecord current = fixture.executionRepository
                .findByExecutionCallId(unknown.getExecutionCallId());
        assertEquals(ToolExecutionRecord.State.UNKNOWN, current.getState());
        assertEquals(unknown.getDispatchGeneration(),
                current.getDispatchGeneration());
        assertEquals(1, fixture.transport.executeCalls.get());
    }

    // 【補足】createExecution に渡す実行参照（reference）。どのセッション・プロンプト・呼び出しの、どの引数
    // （argsDigest: 引数のハッシュ）かを表し、冪等キーとの一致判定にも使われる。
    private static Map<String, Object> reference(String runtimeSessionId,
            String digest) {
        return Map.of("sessionId", runtimeSessionId,
                "promptId", "prompt", "callId", "call",
                "argsDigest", digest);
    }

    private static ToolExecutionRecord seedExecuting(
            ToolExecutionRepository executions, RuntimeSessionRecord session,
            String owner, Duration leaseDuration) {
        executions.findOrCreate(ToolExecutionRecord.prepared("manual", "key",
                session.getBindingId(), session.getRuntimeGeneration(),
                "harness", "runtime", "prompt", "call", "digest",
                reference("runtime", "digest")));
        ToolExecutionRecord claimed = executions.claimDispatch("manual",
                owner, leaseDuration);
        return executions.compareAndSet(claimed, claimed.withState(
                ToolExecutionRecord.State.EXECUTING, false), owner,
                claimed.getDispatchGeneration());
    }

    // 【補足】サービス用の時計と DataSource（リポジトリ用の時計を差し込んだもの）を個別に指定してサービスを作る。
    // 「どちらの時計で失効を判定するか」系のテストで使う。ディスパッチのリースは 1 時間と長めにしてある。
    private static RuntimeBrokerService brokerService(Clock serviceClock,
            DataSource source, ToolExecutionRepository executions,
            FakeTransport transport) {
        JdbcRuntimeBindingRepository bindings =
                new JdbcRuntimeBindingRepository(source,
                        new AesGcmSecretProtector("test", new byte[32]),
                        () -> "binding");
        JdbcRuntimeSessionRepository sessions =
                new JdbcRuntimeSessionRepository(source);
        return new RuntimeBrokerService(
                ignored -> CompletableFuture.completedFuture(WORKSPACE_SCOPE),
                new FakeProvisioner(), transport,
                new NativeAdmissionBindings(bindings, sessions,
                        nativeExecutions(executions)),
                sessions, executions,
                "broker", Duration.ofMinutes(1), Duration.ofHours(1),
                serviceClock, () -> "execution");
    }

    /** The raw JDBC ledger behind an instrumented execution wrapper. （計測用の実行ラッパーの背後にある JDBC 台帳本体。） */
    private static ToolExecutionRepository nativeExecutions(
            ToolExecutionRepository executions) {
        if (executions instanceof HookedExecutionRepository hooked) {
            return hooked.delegate;
        }
        return executions;
    }

    // 【補足】実行行が指定の状態になるまでポーリングで待つ。ディスパッチや確定はサービス内部の別スレッドで非同期に
    // 進むため、呼び出し直後に DB を読むと間に合わないことがある。
    private static ToolExecutionRecord awaitExecution(
            ToolExecutionRepository repository, String executionCallId,
            ToolExecutionRecord.State state) {
        await(() -> {
            ToolExecutionRecord record = repository
                    .findByExecutionCallId(executionCallId);
            return record != null && record.getState() == state;
        });
        return repository.findByExecutionCallId(executionCallId);
    }

    /**
     * Advances the clock by one step and waits for a renewal made at the
     * advanced time. A renewal stamps the lease from the current clock, so
     * while the lease was last stamped at the current reading, every renewal
     * before the advance repeats the current end and only a renewal made
     * after the advance moves the end exactly one step later. Call it only
     * while the lease was last stamped at the current reading, such as before
     * the clock first moves. Keep the step shorter than the lease, or the
     * claim lapses at the advance and cannot be renewed. Waiting for a newer
     * record version instead could be satisfied by a renewal that landed just
     * before the advance.
     *
     * 時計を1刻み進め、進めた時刻で更新が行われるまで待つ。更新は現在時刻からリース期限を記録する
     * ため、最後の記録が現在の読み値による限り、時刻を進める前の更新では期限は変わらず、進めた後の
     * 更新だけが期限をちょうど1刻み延ばす。初めて時計を進める前など、最後に記録した時刻が現在の読み
     * 値と一致するときだけ呼ぶ。刻みはリースより短くする。そうしないと進めた瞬間に操作権が切れ、
     * 更新できない。レコードの版が上がるのを待つだけでは、時刻を進める直前の更新でも条件を満たして
     * しまう。
     */
    private static void advanceAndAwaitRenewal(MutableClock clock,
            Duration step, Supplier<Instant> leaseEnd, String leaseName) {
        Instant renewedEnd = leaseEnd.get().plus(step);
        clock.advance(step);
        await(() -> leaseEnd.get().equals(renewedEnd),
                () -> leaseName + " ends at " + leaseEnd.get() + ", not "
                        + renewedEnd);
    }

    private static void await(BooleanSupplier condition) {
        await(condition, null);
    }

    // 【補足】条件が true になるまで 5ms 間隔で最大 2 秒待ち、間に合わなければ AssertionError で失敗させる
    // 簡易ポーリング。detail は失敗時のメッセージを遅延生成するための Supplier。
    private static void await(BooleanSupplier condition,
            Supplier<String> detail) {
        long deadline = System.nanoTime() + Duration.ofSeconds(2).toNanos();
        while (!condition.getAsBoolean()) {
            if (System.nanoTime() >= deadline) {
                throw new AssertionError(detail == null
                        ? "condition was not met in time"
                        : "condition was not met in time: " + detail.get());
            }
            try {
                Thread.sleep(5);
            } catch (InterruptedException exception) {
                Thread.currentThread().interrupt();
                throw new AssertionError("interrupted while waiting",
                        exception);
            }
        }
    }

    // 【補足】ここから再証明（reattestation: provisioner.confirm で Runtime プロセスがまだ本物で生きているかを
    // 確かめ直す処理）と、死んだリース（dead lease）の扱い。一時的な confirm の失敗なら READY のまま再試行できるが、
    // プロセスが死んでいる（provisioner.usable=false）なら停止の証拠がない限りバインディングを LOST に固定（pin）し、
    // release も Runtime/provisioner への解放も行わない。証拠なしに解放すると、まだ動いているかもしれない
    // 書き込み元と新しい Runtime が同じ Workspace を同時に書き換える恐れがあるため。
    @Test
    void transientReattestationFailureCanRetryTheLiveBinding() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            fixture.provisioner.retryFailedConfirm = true;
            RuntimeBindingRecord ready = join(fixture.service.warm(
                    "harness"));
            assertEquals(RuntimeBindingRecord.State.READY, ready.getState());

            fixture.provisioner.confirmResult = CompletableFuture
                    .failedFuture(new RuntimeBrokerException(503,
                            "runtime_provision_failed",
                            "Managed Runtime process is not alive.", true));

            RuntimeBrokerException error = failure(
                    fixture.service.warm("harness"));
            assertEquals("runtime_provision_failed", error.getCode());
            assertEquals(RuntimeBindingRecord.State.READY,
                    fixture.bindingRepository.findById(ready.getBindingId())
                            .getState());

            fixture.provisioner.confirmResult =
                    CompletableFuture.completedFuture(null);
            assertEquals(ready.getBindingId(), join(fixture.service.warm("harness")).getBindingId());
            fixture.resolver.result = CompletableFuture.completedFuture(new RuntimeScope(
                    "tenant", "another-workspace", "generation", "/another-workspace",
                    "capability", "workspace"));
            assertEquals(RuntimeBindingRecord.State.READY,
                    join(fixture.service.warm("another-harness")).getState());
            assertEquals(2, fixture.provisioner.calls.get());
            assertEquals(0, fixture.provisioner.releaseCalls.get());
        }
    }

    @Test
    void deadProcessReattestationPinsTheBindingWithoutStopEvidence() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            fixture.provisioner.retryFailedConfirm = true;
            RuntimeBindingRecord ready = join(fixture.service.warm("harness"));
            fixture.provisioner.usable = false;
            fixture.provisioner.confirmResult = CompletableFuture.failedFuture(
                    new RuntimeBrokerException(503, "runtime_provision_failed",
                            "Managed Runtime process is not alive.", true));

            assertEquals("runtime_provision_failed", failure(fixture.service.warm("harness")).getCode());
            assertEquals(RuntimeBindingRecord.State.LOST,
                    fixture.bindingRepository.findById(ready.getBindingId()).getState());
            fixture.provisioner.confirmResult = CompletableFuture.completedFuture(null);
            assertEquals("runtime_broker_runtime_lost", failure(fixture.service.warm("harness")).getCode());
            assertEquals(1, fixture.provisioner.calls.get());
            assertEquals(0, fixture.provisioner.releaseCalls.get());
        }
    }

    @Test
    void identityConflictStillPinsTheLiveBinding() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            fixture.provisioner.retryFailedConfirm = true;
            RuntimeBindingRecord ready = join(fixture.service.warm("harness"));
            fixture.provisioner.confirmResult = CompletableFuture.failedFuture(
                    new RuntimeBrokerException(409, "managed_runtime_identity_conflict",
                            "Unexpected Runtime identity", false));

            assertEquals("managed_runtime_identity_conflict",
                    failure(fixture.service.warm("harness")).getCode());
            assertEquals(RuntimeBindingRecord.State.LOST,
                    fixture.bindingRepository.findById(ready.getBindingId()).getState());
            assertEquals(0, fixture.provisioner.releaseCalls.get());
        }
    }

    @Test
    void provisionerWithoutLiveRetryProofPinsAfterFailedConfirm() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            RuntimeBindingRecord ready = join(fixture.service.warm("harness"));
            fixture.provisioner.confirmResult = CompletableFuture.failedFuture(
                    new RuntimeBrokerException(503, "runtime_provision_failed",
                            "Attestation unavailable", true));

            assertEquals("runtime_provision_failed", failure(fixture.service.warm("harness")).getCode());
            assertEquals(RuntimeBindingRecord.State.LOST,
                    fixture.bindingRepository.findById(ready.getBindingId()).getState());
        }
    }

    @Test
    void deadLeaseDoesNotReleaseWithoutStopProof() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            join(fixture.service.acquire("harness", "runtime", "bootstrap"));
            fixture.provisioner.usable = false;
            assertEquals("runtime_reconciliation_required",
                    failure(fixture.service.release("harness", "runtime")).getCode());
            assertEquals(0, fixture.transport.releaseCalls.get());
            assertEquals(0, fixture.provisioner.releaseCalls.get());
            assertEquals(RuntimeSessionRecord.State.READY,
                    fixture.sessionRepository.findById(WORKSPACE_SCOPE, "runtime").getState());
            assertEquals(RuntimeBindingRecord.State.LOST,
                    fixture.bindingRepository.findById("binding-1").getState());
            fixture.provisioner.usable = true;
            assertEquals("runtime_broker_runtime_lost",
                    failure(fixture.service.acquire("harness", "runtime-2", "bootstrap")).getCode());
        }
    }

    @Test
    void deadLeaseReleaseStaysBusyWhileAnExecutionIsUnsettled() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            fixture.transport.executeResult = CompletableFuture.failedFuture(
                    new IllegalStateException("connection lost"));
            join(fixture.service.acquire("harness", "runtime", "bootstrap"));
            join(fixture.service.createExecution("harness", "runtime",
                    "idempotency", reference("runtime", "digest")));
            awaitExecution(fixture.executionRepository, "execution-1",
                    ToolExecutionRecord.State.UNKNOWN);
            fixture.provisioner.usable = false;

            RuntimeBrokerException busy = failure(
                    fixture.service.release("harness", "runtime"));

            assertEquals("runtime_reconciliation_required", busy.getCode());
            assertEquals(0, fixture.transport.releaseCalls.get());
            assertEquals(RuntimeSessionRecord.State.READY,
                    fixture.sessionRepository.findById(WORKSPACE_SCOPE,
                            "runtime").getState());
        }
    }

    @Test
    void deadLeaseSkipsDispatchAndRetiresTheBinding() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            join(fixture.service.acquire("harness", "runtime", "bootstrap"));
            fixture.provisioner.usable = false;

            join(fixture.service.createExecution("harness", "runtime",
                    "idempotency", reference("runtime", "digest")));

            assertEquals(0, fixture.transport.executeCalls.get());
            awaitExecution(fixture.executionRepository, "execution-1",
                    ToolExecutionRecord.State.UNKNOWN);
            assertEquals(RuntimeBindingRecord.State.LOST,
                    fixture.bindingRepository.findById("binding-1")
                            .getState());
        }
    }

    // 【補足】ここから reconcileExecution（UNKNOWN の実行を Runtime に照会して確定させる処理）の検証群。
    // unknownExecution(fixture) で execute の通信失敗を起こし UNKNOWN 行を作ってから、transport.statusResult に
    // Runtime の回答を仕込んで照会する。主な約束:
    //   - Runtime が settled と答えたときだけ結果を書き込み SETTLED にする（RESOLVED）。
    //   - 未確定・不正な回答・照会失敗なら UNKNOWN のまま（再送はしない）。
    //   - 問い合わせ先は元の Runtime 世代・このプロセスで acquire したセッションだけ。死んだ Runtime や解放済み
    //     セッションには聞かない。
    //   - 照会が固まっても時間切れで枠を解放し、同じ実行への同時照会は 1 回の Runtime 呼び出しを共有する。
    @Test
    void settledLookupResolvesUnknownWithTheRuntimeResult() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            ToolExecutionRecord unknown = unknownExecution(fixture);
            fixture.transport.statusResult = CompletableFuture
                    .completedFuture(Map.of("state", "settled", "result",
                            Map.of("executionStatus", "error",
                                    "detail", "exit 1")));

            ExecutionReconciliation reconciled = join(
                    fixture.service.reconcileExecution("harness",
                            "runtime", unknown.getExecutionCallId()));

            assertEquals(ExecutionReconciliation.Outcome.RESOLVED,
                    reconciled.getOutcome());
            assertEquals("settled", reconciled.getRuntimeState());
            ToolExecutionRecord settled = reconciled.getRecord();
            assertEquals(ToolExecutionRecord.State.SETTLED,
                    settled.getState());
            assertEquals("error", settled.getExecutionStatus());
            assertEquals("exit 1", settled.getResult().get("detail"));
            assertEquals(settled.getVersion(), fixture.executionRepository
                    .findByExecutionCallId(unknown.getExecutionCallId())
                    .getVersion());
            assertEquals(unknown.getReference(),
                    fixture.transport.lastReference);
            assertEquals(unknown.getLastSequence(),
                    fixture.transport.lastAfterSequence);
            assertSameLease(fixture.provisioner.issuedLease,
                    fixture.transport.lastLease);
            assertEquals("harness", fixture.transport.lastSession
                    .getHarnessSessionId());
            assertEquals("runtime", fixture.transport.lastSession
                    .getRuntimeSessionId());
            assertEquals(1, fixture.transport.statusCalls.get());
            assertEquals(1, fixture.transport.executeCalls.get());
            assertTrue(join(fixture.service.release("harness",
                    "runtime")));
        }
    }

    @Test
    void finishedV3PublicationAnswersStatusWithoutAWorkerStatusQuery() {
        RuntimePublicationVerifier verifier = new RuntimePublicationVerifier() {
            @Override
            public RuntimePublicationGrant verify(ToolExecutionRecord execution,
                    String publicationId, String token) {
                throw new AssertionError("Reconciliation cannot install another grant");
            }

            @Override
            public Map<String, Object> finished(ToolExecutionRecord execution) {
                assertEquals("durable-v3", execution.getExecutionCallId());
                return Map.of("executionStatus", "success", "responseParts", java.util.List.of());
            }
        };
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE, verifier)) {
            RuntimeSessionRecord session = join(fixture.service.acquire(
                    "harness", "runtime", "bootstrap"));
            var prepared = fixture.executionRepository.findOrCreate(ToolExecutionRecord.prepared(
                    "durable-v3", "v3-key", session.getBindingId(), session.getRuntimeGeneration(),
                    "harness", "runtime", "prompt",
                    "call", "digest", Map.of("sessionId", "runtime", "promptId", "prompt",
                            "callId", "call", "argsDigest", "canonical", "payloadDigest", "digest",
                            "dispatchMode", "deferred_v3",
                            "publicationId", "pub-1")));
            var claimed = fixture.executionRepository.claimDispatch("durable-v3", "other-broker",
                    Duration.ofMinutes(1));
            var executing = fixture.executionRepository.compareAndSet(claimed,
                    claimed.withState(ToolExecutionRecord.State.EXECUTING, false),
                    "other-broker", claimed.getDispatchGeneration());
            assertEquals(prepared.getExecutionCallId(), executing.getExecutionCallId());
            fixture.executionRepository.compareAndSet(executing, executing.withUnknown(),
                    "other-broker", executing.getDispatchGeneration());

            var settled = join(fixture.service.getExecution("harness", "runtime", "durable-v3"));
            assertEquals(ToolExecutionRecord.State.SETTLED, settled.getState());
            assertEquals(ExecutionReconciliation.Outcome.ALREADY_SETTLED,
                    join(fixture.service.reconcileExecution("harness", "runtime", "durable-v3"))
                            .getOutcome());
            assertEquals(0, fixture.transport.statusCalls.get());
        }
    }

    @Test
    void nonTerminalLookupKeepsTheExecutionUnknown() {
        for (String state : List.of("prepared", "executing",
                "cancel_requested", "unknown")) {
            try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
                ToolExecutionRecord unknown = unknownExecution(fixture);
                fixture.transport.statusResult = CompletableFuture
                        .completedFuture(Map.of("state", state));

                ExecutionReconciliation reconciled = join(
                        fixture.service.reconcileExecution("harness",
                                "runtime", unknown.getExecutionCallId()));

                assertEquals(ExecutionReconciliation.Outcome.UNRESOLVED,
                        reconciled.getOutcome(), state);
                assertEquals(state, reconciled.getRuntimeState());
                assertEquals(unknown.getVersion(),
                        reconciled.getRecord().getVersion(), state);
                assertUnknownAndNotReplayed(fixture, unknown);
                assertEquals("runtime_session_busy", failure(
                        fixture.service.release("harness", "runtime"))
                        .getCode(), state);
            }
        }
    }

    @Test
    void invalidLookupResponseKeepsTheExecutionUnknown() {
        Map<String, Object> resultOnPending = new HashMap<>();
        resultOnPending.put("state", "executing");
        resultOnPending.put("result", Map.of("executionStatus", "success"));
        Map<String, Object> nullField = new HashMap<>();
        nullField.put("state", "unknown");
        nullField.put(null, "value");
        Map<String, Object> settledNull = new HashMap<>();
        settledNull.put("state", "settled");
        settledNull.put("result", null);
        Map<String, Object> executingNull = new HashMap<>();
        executingNull.put("state", "executing");
        executingNull.put("result", null);
        List<Map<String, Object>> responses = List.of(
                nullField,
                Map.of(),
                Map.of("state", 1),
                Map.of("state", "done"),
                Map.of("state", "unknown", "reason", "missing"),
                Map.of("state", "settled"),
                Map.of("state", "settled", "result", "success"),
                settledNull,
                executingNull,
                Map.of("state", "settled", "result", Map.of()),
                Map.of("state", "settled", "result",
                        Map.of("executionStatus", "not_executed")),
                resultOnPending);
        for (Map<String, Object> response : responses) {
            try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
                ToolExecutionRecord unknown = unknownExecution(fixture);
                fixture.transport.statusResult =
                        CompletableFuture.completedFuture(response);

                RuntimeBrokerException error = failure(
                        fixture.service.reconcileExecution("harness",
                                "runtime", unknown.getExecutionCallId()));

                assertEquals("runtime_execution_status_invalid",
                        error.getCode(), response.toString());
                assertEquals(502, error.getStatusCode());
                assertFalse(error.isRetryable());
                assertUnknownAndNotReplayed(fixture, unknown);
            }
        }
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            ToolExecutionRecord unknown = unknownExecution(fixture);
            fixture.transport.statusResult =
                    CompletableFuture.completedFuture(null);

            assertEquals("runtime_execution_status_invalid", failure(
                    fixture.service.reconcileExecution("harness", "runtime",
                            unknown.getExecutionCallId())).getCode());
            assertUnknownAndNotReplayed(fixture, unknown);
        }
    }

    @Test
    void lookupFailureKeepsTransportClassificationElseRetries() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            ToolExecutionRecord unknown = unknownExecution(fixture);
            fixture.transport.statusResult = CompletableFuture.failedFuture(
                    new IllegalStateException("connection reset"));

            RuntimeBrokerException lost = failure(
                    fixture.service.reconcileExecution("harness", "runtime",
                            unknown.getExecutionCallId()));
            assertEquals("runtime_execution_reconcile_failed",
                    lost.getCode());
            assertTrue(lost.isRetryable());
            assertUnknownAndNotReplayed(fixture, unknown);

            fixture.transport.statusResult = CompletableFuture.failedFuture(
                    new RuntimeBrokerException(503,
                            "managed_runtime_unavailable", "unavailable",
                            true));
            RuntimeBrokerException unavailable = failure(
                    fixture.service.reconcileExecution("harness", "runtime",
                            unknown.getExecutionCallId()));
            assertEquals("managed_runtime_unavailable",
                    unavailable.getCode());
            assertTrue(unavailable.isRetryable());

            for (int status : new int[] {404, 405, 409}) {
                fixture.transport.statusResult =
                        CompletableFuture.failedFuture(
                                new RuntimeBrokerException(status,
                                        "managed_runtime_incompatible",
                                        "incompatible", false));
                RuntimeBrokerException fatal = failure(
                        fixture.service.reconcileExecution("harness",
                                "runtime", unknown.getExecutionCallId()));
                assertEquals(status, fatal.getStatusCode());
                assertFalse(fatal.isRetryable());
            }

            fixture.transport.statusError = new IllegalStateException(
                    "thrown before a stage");
            assertEquals("runtime_execution_reconcile_failed", failure(
                    fixture.service.reconcileExecution("harness", "runtime",
                            unknown.getExecutionCallId())).getCode());
            assertUnknownAndNotReplayed(fixture, unknown);
            assertEquals(6, fixture.transport.statusCalls.get());
        }
    }

    @Test
    void transportWithoutLookupFailsClosed() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            ToolExecutionRecord unknown = unknownExecution(fixture);
            fixture.transport.defaultStatus = true;

            RuntimeBrokerException error = failure(
                    fixture.service.reconcileExecution("harness", "runtime",
                            unknown.getExecutionCallId()));

            assertEquals("runtime_execution_status_unsupported",
                    error.getCode());
            assertFalse(error.isRetryable());
            assertUnknownAndNotReplayed(fixture, unknown);
        }
    }

    @Test
    void executionThatIsNotUnknownIsNeverLookedUp() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            join(fixture.service.acquire("harness", "runtime",
                    "bootstrap"));
            ToolExecutionRecord settled = join(
                    fixture.service.createExecution("harness", "runtime",
                            "idempotency", reference("runtime", "digest")));
            assertTrue(settled.isSettled());

            ExecutionReconciliation reconciled = join(
                    fixture.service.reconcileExecution("harness", "runtime",
                            settled.getExecutionCallId()));

            assertEquals(ExecutionReconciliation.Outcome.ALREADY_SETTLED,
                    reconciled.getOutcome());
            assertNull(reconciled.getRuntimeState());
            assertEquals(settled.getVersion(),
                    reconciled.getRecord().getVersion());
            assertEquals(0, fixture.transport.statusCalls.get());
        }
    }

    @Test
    void onlyTheOriginalRuntimeGenerationIsAsked() {
        try (Fixture fixture = new Fixture(SESSION_SCOPE)) {
            RuntimeSessionRecord own = join(fixture.service.acquire(
                    "harness", "runtime", "bootstrap"));
            RuntimeSessionRecord other = join(fixture.service.acquire(
                    "harness-b", "runtime-b", "bootstrap"));
            seedUnknown(fixture.executionRepository, "other-binding",
                    other.getBindingId(), other.getRuntimeGeneration());
            seedUnknown(fixture.executionRepository, "missing-generation",
                    own.getBindingId(), own.getRuntimeGeneration() + 1);

            RuntimeBrokerException elsewhere = failure(
                    fixture.service.reconcileExecution("harness", "runtime",
                            "other-binding"));
            assertEquals("runtime_execution_conflict", elsewhere.getCode());
            assertFalse(elsewhere.isRetryable());
            RuntimeBrokerException gone = failure(
                    fixture.service.reconcileExecution("harness", "runtime",
                            "missing-generation"));
            assertEquals("runtime_execution_evidence_unavailable",
                    gone.getCode());
            assertFalse(gone.isRetryable());
            assertEquals(0, fixture.transport.statusCalls.get());
            assertEquals(0, fixture.transport.executeCalls.get());
        }
    }

    @Test
    void deadRuntimeStopsPollingWithoutALookup() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            ToolExecutionRecord unknown = unknownExecution(fixture);
            fixture.provisioner.usable = false;

            RuntimeBrokerException first = failure(
                    fixture.service.reconcileExecution("harness", "runtime",
                            unknown.getExecutionCallId()));
            assertEquals("runtime_execution_evidence_unavailable",
                    first.getCode());
            assertFalse(first.isRetryable());
            assertEquals(RuntimeBindingRecord.State.LOST,
                    fixture.bindingRepository.findById("binding-1")
                            .getState());
            fixture.provisioner.usable = true;
            int releases = fixture.provisioner.releaseCalls.get();
            assertEquals("runtime_execution_evidence_unavailable", failure(
                    fixture.service.reconcileExecution("harness", "runtime",
                            unknown.getExecutionCallId())).getCode());

            fixture.provisioner.usable = false;
            assertEquals("runtime_execution_evidence_unavailable", failure(
                    fixture.service.reconcileExecution("harness", "runtime",
                            unknown.getExecutionCallId())).getCode());
            // A retired binding is not released again on every poll.
            // 廃止済みのバインディングはポーリングのたびに解放し直さない。
            assertEquals(releases, fixture.provisioner.releaseCalls.get());
            assertEquals(0, fixture.transport.statusCalls.get());
            assertUnknownAndNotReplayed(fixture, unknown);
        }
    }

    @Test
    void sessionNotAcquiredInThisProcessRequiresReconciliation() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            ToolExecutionRecord unknown = unknownExecution(fixture);
            join(fixture.service.acquire("harness", "runtime-settled",
                    "bootstrap"));
            fixture.transport.executeResult = CompletableFuture
                    .completedFuture(Map.of("executionStatus", "success"));
            ToolExecutionRecord settled = join(
                    fixture.service.createExecution("harness",
                            "runtime-settled", "settled-key",
                            reference("runtime-settled", "digest")));
            assertTrue(settled.isSettled());
            RuntimeSessionRecord settledSession = fixture.sessionRepository
                    .findById(WORKSPACE_SCOPE, "runtime-settled");
            seedExecuting(fixture.executionRepository, "executing",
                    settledSession.getBindingId(),
                    settledSession.getRuntimeGeneration());
            try (RuntimeBrokerService restarted = restartedService(fixture)) {
                assertEquals(ExecutionReconciliation.Outcome.IN_FLIGHT,
                        join(restarted.reconcileExecution("harness",
                                "runtime-settled", "executing"))
                                .getOutcome());
                assertEquals("runtime_reconciliation_required", failure(
                        restarted.release("harness", "runtime")).getCode());
                fixture.resolver.result = CompletableFuture.failedFuture(
                        new IllegalStateException("resolver down"));
                assertEquals("runtime_scope_resolution_failed", failure(
                        restarted.reconcileExecution("harness", "runtime",
                                unknown.getExecutionCallId())).getCode());
                fixture.resolver.result =
                        CompletableFuture.completedFuture(SESSION_SCOPE);
                assertEquals("runtime_session_not_found", failure(
                        restarted.reconcileExecution("harness", "runtime",
                                unknown.getExecutionCallId())).getCode());
                fixture.resolver.result =
                        CompletableFuture.completedFuture(WORKSPACE_SCOPE);
                assertEquals("runtime_reconciliation_required", failure(
                        restarted.reconcileExecution("harness", "runtime",
                                unknown.getExecutionCallId())).getCode());
                assertEquals(ExecutionReconciliation.Outcome.ALREADY_SETTLED,
                        join(restarted.reconcileExecution("harness",
                                "runtime-settled",
                                settled.getExecutionCallId())).getOutcome());
                assertEquals("runtime_execution_conflict", failure(
                        restarted.reconcileExecution("other-harness",
                                "runtime", unknown.getExecutionCallId()))
                        .getCode());
                assertEquals("runtime_execution_conflict", failure(
                        restarted.reconcileExecution("harness", "missing",
                                unknown.getExecutionCallId())).getCode());
                assertEquals("runtime_execution_conflict", failure(
                        restarted.reconcileExecution("harness",
                                "runtime-settled",
                                unknown.getExecutionCallId())).getCode());
            }
            RuntimeBindingRecord ready = fixture.bindingRepository
                    .findById("binding-1");
            fixture.bindingRepository.compareAndSet(ready, ready.withState(
                    RuntimeBindingRecord.State.LOST, ready.getLease(), START));
            try (RuntimeBrokerService restarted = restartedService(fixture)) {
                assertEquals("runtime_execution_evidence_unavailable",
                        failure(restarted.reconcileExecution("harness",
                                "runtime", unknown.getExecutionCallId()))
                                .getCode());
            }
            assertEquals(0, fixture.transport.statusCalls.get());
            // One failed call for the UNKNOWN record, one for the settled one.
            // UNKNOWN の記録と確定済みの記録について、それぞれ1回の呼び出しが失敗する。
            assertEquals(2, fixture.transport.executeCalls.get());
            assertEquals(ToolExecutionRecord.State.UNKNOWN,
                    fixture.executionRepository.findByExecutionCallId(
                            unknown.getExecutionCallId()).getState());
        }
    }

    @Test
    void pollAfterSettlementAndReleaseEndsWithNotUnknown() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            ToolExecutionRecord unknown = unknownExecution(fixture);
            fixture.transport.statusResult = CompletableFuture
                    .completedFuture(Map.of("state", "settled", "result",
                            Map.of("executionStatus", "success")));
            join(fixture.service.reconcileExecution("harness", "runtime",
                    unknown.getExecutionCallId()));
            assertTrue(join(fixture.service.release("harness", "runtime")));

            ExecutionReconciliation late = join(
                    fixture.service.reconcileExecution("harness", "runtime",
                            unknown.getExecutionCallId()));

            assertEquals(ExecutionReconciliation.Outcome.ALREADY_SETTLED,
                    late.getOutcome());
            assertEquals("success", late.getRecord().getExecutionStatus());
            assertEquals(1, fixture.transport.statusCalls.get());
        }
    }

    @Test
    void sessionThatIsNoLongerReadyIsNotAsked() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            ToolExecutionRecord unknown = unknownExecution(fixture);
            fixture.transport.executeResult = CompletableFuture
                    .completedFuture(Map.of("executionStatus", "success"));
            ToolExecutionRecord settled = join(
                    fixture.service.createExecution("harness", "runtime",
                            "settled-key", Map.of("sessionId", "runtime",
                                    "promptId", "prompt", "callId",
                                    "settled-call", "argsDigest",
                                    "digest")));
            assertTrue(settled.isSettled());
            RuntimeSessionRecord ready = fixture.sessionRepository.findById(
                    WORKSPACE_SCOPE, "runtime");
            fixture.sessionRepository.compareAndSet(ready, ready.withState(
                    RuntimeSessionRecord.State.RELEASING, START));

            assertEquals("runtime_session_not_ready", failure(
                    fixture.service.reconcileExecution("harness", "runtime",
                            unknown.getExecutionCallId())).getCode());
            assertEquals(ExecutionReconciliation.Outcome.ALREADY_SETTLED,
                    join(fixture.service.reconcileExecution("harness",
                            "runtime", settled.getExecutionCallId()))
                            .getOutcome());
            assertEquals(0, fixture.transport.statusCalls.get());
        }
    }

    @Test
    void drainingBindingCanStillAnswer() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            ToolExecutionRecord unknown = unknownExecution(fixture);
            RuntimeBindingRecord ready = fixture.bindingRepository
                    .findById("binding-1");
            RuntimeBindingRecord claimed = fixture.bindingRepository
                    .claimOperation("binding-1", "broker",
                            Duration.ofMinutes(1));
            assertEquals(RuntimeBindingRecord.State.DRAINING,
                    fixture.bindingRepository.compareAndSet(claimed,
                            claimed.withState(
                                    RuntimeBindingRecord.State.DRAINING,
                                    ready.getLease(), START)).getState());

            assertEquals(ExecutionReconciliation.Outcome.UNRESOLVED,
                    join(fixture.service.reconcileExecution("harness",
                            "runtime", unknown.getExecutionCallId()))
                            .getOutcome());
            assertEquals(1, fixture.transport.statusCalls.get());
            assertUnknownAndNotReplayed(fixture, unknown);
        }
    }

    @Test
    void hungLookupTimesOutAndFreesTheSlot() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE,
                new MutableClock(START), Duration.ofMillis(200),
                Duration.ofMinutes(1))) {
            ToolExecutionRecord unknown = unknownExecution(fixture);
            CompletableFuture<Map<String, Object>> hung =
                    new CompletableFuture<>();
            fixture.transport.statusResult = hung;

            // Bounded here too, so a missing service timeout fails the test
            // instead of hanging it.
            // ここにも時間制限を設け、サービスのタイムアウトが欠けていれば、テストが停止したままにならず
            // 失敗するようにする。
            RuntimeBrokerException timedOut = failure(
                    fixture.service.reconcileExecution("harness", "runtime",
                            unknown.getExecutionCallId())
                            .toCompletableFuture()
                            .orTimeout(5, TimeUnit.SECONDS));
            assertEquals("runtime_execution_reconcile_failed",
                    timedOut.getCode());
            assertTrue(timedOut.isRetryable());
            // An answer after the timeout is dropped; the next poll asks.
            // タイムアウト後の応答は捨て、次のポーリングで改めて問い合わせる。
            hung.complete(Map.of("state", "settled", "result",
                    Map.of("executionStatus", "error")));
            assertUnknownAndNotReplayed(fixture, unknown);

            fixture.transport.statusResult = CompletableFuture
                    .completedFuture(Map.of("state", "settled", "result",
                            Map.of("executionStatus", "success")));
            assertEquals(ExecutionReconciliation.Outcome.RESOLVED,
                    join(fixture.service.reconcileExecution("harness",
                            "runtime", unknown.getExecutionCallId()))
                            .getOutcome());
            assertEquals(2, fixture.transport.statusCalls.get());
            assertEquals("success", fixture.executionRepository
                    .findByExecutionCallId(unknown.getExecutionCallId())
                    .getExecutionStatus());
        }
    }

    @Test
    void closingTheServiceAbandonsAnInFlightLookup() {
        Fixture fixture = new Fixture(WORKSPACE_SCOPE);
        ToolExecutionRecord unknown = unknownExecution(fixture);
        CompletableFuture<Map<String, Object>> status =
                new CompletableFuture<>();
        fixture.transport.statusResult = status;
        CompletableFuture<ExecutionReconciliation> lookup =
                fixture.service.reconcileExecution("harness", "runtime",
                        unknown.getExecutionCallId()).toCompletableFuture();

        fixture.close();

        assertEquals("runtime_execution_reconcile_failed",
                failure(lookup.orTimeout(5, TimeUnit.SECONDS)).getCode());
        assertUnknownAndNotReplayed(fixture, unknown);
        assertThrows(IllegalStateException.class,
                () -> fixture.service.reconcileExecution("harness",
                        "runtime", unknown.getExecutionCallId()));
        // A Runtime answer that still arrives is evidence all the same.
        // それでも Runtime の応答が届いたなら、それは証拠として扱える。
        status.complete(Map.of("state", "settled", "result",
                Map.of("executionStatus", "success")));
        assertEquals(ToolExecutionRecord.State.SETTLED,
                fixture.executionRepository.findByExecutionCallId(
                        unknown.getExecutionCallId()).getState());
    }

    @Test
    void runtimeNotStartedAnswerIsTheRuntimesOwnEvidence() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            ToolExecutionRecord unknown = unknownExecution(fixture);
            fixture.transport.statusResult = CompletableFuture
                    .completedFuture(Map.of("state", "settled", "result",
                            Map.of("executionStatus", "not_started")));

            ExecutionReconciliation reconciled = join(
                    fixture.service.reconcileExecution("harness", "runtime",
                            unknown.getExecutionCallId()));

            assertEquals(ExecutionReconciliation.Outcome.RESOLVED,
                    reconciled.getOutcome());
            assertEquals("not_started",
                    reconciled.getRecord().getExecutionStatus());
            assertEquals(1, fixture.transport.executeCalls.get());
        }
    }

    @Test
    void recordSettledElsewhereDuringALookupIsNotOverwritten() {
        for (String state : List.of("settled", "executing")) {
            try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
                ToolExecutionRecord unknown = unknownExecution(fixture);
                CompletableFuture<Map<String, Object>> status =
                        new CompletableFuture<>();
                fixture.transport.statusResult = status;
                CompletionStage<ExecutionReconciliation> lookup =
                        fixture.service.reconcileExecution("harness",
                                "runtime", unknown.getExecutionCallId());

                fixture.executionRepository.resolveUnknown(unknown,
                        Map.of("executionStatus", "success"), START);
                status.complete("settled".equals(state)
                        ? Map.of("state", state, "result",
                                Map.of("executionStatus", "error"))
                        : Map.of("state", state));

                ExecutionReconciliation reconciled = join(lookup);
                assertEquals(ExecutionReconciliation.Outcome.ALREADY_SETTLED,
                        reconciled.getOutcome(), state);
                assertEquals("success",
                        reconciled.getRecord().getExecutionStatus(), state);
                assertEquals(state, reconciled.getRuntimeState());
                assertEquals(1, fixture.transport.executeCalls.get());
            }
        }
    }

    @Test
    void executionStillWithItsDispatchIsReportedInFlight() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            fixture.transport.executeResult = new CompletableFuture<>();
            join(fixture.service.acquire("harness", "runtime",
                    "bootstrap"));
            ToolExecutionRecord executing = join(
                    fixture.service.createExecution("harness", "runtime",
                            "idempotency", reference("runtime", "digest")));

            ExecutionReconciliation reconciled = join(
                    fixture.service.reconcileExecution("harness", "runtime",
                            executing.getExecutionCallId()));

            assertEquals(ExecutionReconciliation.Outcome.IN_FLIGHT,
                    reconciled.getOutcome());
            assertEquals(ToolExecutionRecord.State.EXECUTING,
                    reconciled.getRecord().getState());
            assertEquals(0, fixture.transport.statusCalls.get());
        }
    }

    @Test
    void lookupCarriesTheRecordedSequence() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            RuntimeSessionRecord session = join(fixture.service.acquire(
                    "harness", "runtime", "bootstrap"));
            seedUnknown(fixture.executionRepository, "sequenced",
                    session.getBindingId(), session.getRuntimeGeneration(),
                    7);

            assertEquals(ExecutionReconciliation.Outcome.UNRESOLVED,
                    join(fixture.service.reconcileExecution("harness",
                            "runtime", "sequenced")).getOutcome());
            assertEquals(7, fixture.transport.lastAfterSequence);
            assertEquals(0, fixture.transport.executeCalls.get());
        }
    }

    @Test
    void missingBindingRowCannotAnswer() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            join(fixture.service.acquire("harness", "runtime",
                    "bootstrap"));
            seedUnknown(fixture.executionRepository, "orphan",
                    "binding-missing", 1);

            RuntimeBrokerException error = failure(
                    fixture.service.reconcileExecution("harness", "runtime",
                            "orphan"));

            assertEquals("runtime_execution_evidence_unavailable",
                    error.getCode());
            assertFalse(error.isRetryable());
            assertEquals(0, fixture.transport.statusCalls.get());
            assertEquals(0, fixture.transport.executeCalls.get());
        }
    }

    @Test
    void sameSessionIdHeldByAnotherHarnessIsNotARoute() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            ToolExecutionRecord unknown = unknownExecution(fixture);
            try (RuntimeBrokerService restarted = restartedService(fixture)) {
                // Another scope may reuse the Runtime Session id.
                // 別のスコープで同じ Runtime セッション ID が使われる場合がある。
                fixture.resolver.result =
                        CompletableFuture.completedFuture(SESSION_SCOPE);
                join(restarted.acquire("harness-b", "runtime", "bootstrap"));
                RuntimeSessionRecord other = fixture.sessionRepository
                        .findById(SESSION_SCOPE, "runtime");
                fixture.sessionRepository.compareAndSet(other,
                        other.withState(RuntimeSessionRecord.State.RELEASING,
                                START));
                fixture.resolver.result =
                        CompletableFuture.completedFuture(WORKSPACE_SCOPE);

                RuntimeBrokerException error = failure(
                        restarted.reconcileExecution("harness", "runtime",
                                unknown.getExecutionCallId()));

                assertEquals("runtime_reconciliation_required",
                        error.getCode());
                assertTrue(error.isRetryable());
            }
            assertEquals(0, fixture.transport.statusCalls.get());
            assertUnknownAndNotReplayed(fixture, unknown);
        }
    }

    @Test
    void sessionStillBeingAcquiredIsNotWaitedOn() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            fixture.transport.acquireResult = new CompletableFuture<>();
            CompletionStage<RuntimeSessionRecord> acquiring =
                    fixture.service.acquire("harness", "runtime",
                            "bootstrap");
            RuntimeBindingRecord binding = fixture.bindingRepository
                    .findById("binding-1");
            seedUnknown(fixture.executionRepository, "pending-session",
                    binding.getBindingId(), binding.getGeneration());

            RuntimeBrokerException error = assertTimeoutPreemptively(
                    Duration.ofSeconds(5), () -> failure(
                            fixture.service.reconcileExecution("harness",
                                    "runtime", "pending-session")));

            assertEquals("runtime_reconciliation_required",
                    error.getCode());
            assertFalse(acquiring.toCompletableFuture().isDone());
            assertEquals(0, fixture.transport.statusCalls.get());
            assertEquals(0, fixture.transport.executeCalls.get());
        }
    }

    @Test
    void leaseRetiredInThisProcessIsNeverAsked() {
        MutableClock clock = new MutableClock(START);
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE, clock,
                Duration.ofMinutes(1))) {
            ToolExecutionRecord unknown = unknownExecution(fixture);
            // Another owner holds the binding, so retiring the dead lease
            // here drops the local route but leaves the row READY. The stored
            // operation deadline moves into the past so the claim can be taken.
            // 別の所有者がバインディングを保持しているため、ここで無効なリースを廃止してもローカル経路が
            // 消えるだけで、行は READY のままになる。保存済みの操作期限を過去に移し、操作権を取得できる
            // ようにする。
            expire(fixture.dataSource, "ma_runtime_binding",
                    "operation_lease_until", "binding_id", "binding-1");
            assertEquals("other-broker", fixture.bindingRepository
                    .claimOperation("binding-1", "other-broker",
                            Duration.ofMinutes(10))
                    .getOperationOwner());
            fixture.provisioner.usable = false;
            failure(fixture.service.control("harness", "runtime",
                    Map.of("kind", "manifest")));
            fixture.provisioner.usable = true;
            assertEquals(RuntimeBindingRecord.State.READY,
                    fixture.bindingRepository.findById("binding-1")
                            .getState());

            RuntimeBrokerException error = failure(
                    fixture.service.reconcileExecution("harness", "runtime",
                            unknown.getExecutionCallId()));

            // This process released that worker, so it cannot answer even
            // though the lease still reports usable and the row is READY.
            // このプロセスがそのワーカーを解放したので、リースが引き続き利用可能で行が READY でも、
            // ワーカーは応答できない。
            assertEquals("runtime_execution_evidence_unavailable",
                    error.getCode());
            assertFalse(error.isRetryable());
            fixture.provisioner.usable = false;
            int releases = fixture.provisioner.releaseCalls.get();
            for (int poll = 0; poll < 3; poll++) {
                assertEquals("runtime_execution_evidence_unavailable",
                        failure(fixture.service.reconcileExecution("harness",
                                "runtime", unknown.getExecutionCallId()))
                                .getCode());
            }
            // The worker was released once, when the lease was retired.
            // ワーカーの解放はリースを廃止したときの1回だけである。
            assertEquals(releases, fixture.provisioner.releaseCalls.get());
            assertEquals(0, fixture.transport.statusCalls.get());
            assertUnknownAndNotReplayed(fixture, unknown);
        }
    }

    @Test
    void transportStageThatThrowsDoesNotHoldTheLookupSlot() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            ToolExecutionRecord unknown = unknownExecution(fixture);
            fixture.transport.statusResult =
                    new CompletableFuture<Map<String, Object>>() {
                        @Override
                        public CompletableFuture<Map<String, Object>>
                                whenComplete(BiConsumer<
                                        ? super Map<String, Object>,
                                        ? super Throwable> action) {
                            throw new UnsupportedOperationException();
                        }
                    };

            assertEquals("runtime_execution_reconcile_failed", failure(
                    fixture.service.reconcileExecution("harness", "runtime",
                            unknown.getExecutionCallId())
                            .toCompletableFuture()
                            .orTimeout(5, TimeUnit.SECONDS)).getCode());
            fixture.transport.statusResult = CompletableFuture
                    .completedFuture(Map.of("state", "unknown"));
            assertEquals(ExecutionReconciliation.Outcome.UNRESOLVED,
                    fixture.service.reconcileExecution("harness", "runtime",
                            unknown.getExecutionCallId())
                            .toCompletableFuture()
                            .orTimeout(5, TimeUnit.SECONDS).join()
                            .getOutcome());
            assertEquals(2, fixture.transport.statusCalls.get());
        }
    }

    @Test
    void repositoryFailuresAreRetryableReconcileFailures() {
        MutableClock clock = new MutableClock(START);
        var source = newDataSource("repository-failures-reconcile");
        HookedExecutionRepository executions =
                new HookedExecutionRepository(new JdbcToolExecutionRepository(source));
        FakeTransport transport = new FakeTransport();
        transport.executeResult = CompletableFuture.failedFuture(
                new IllegalStateException("connection lost"));
        try (RuntimeBrokerService service = brokerService(clock, source,
                executions, transport)) {
            join(service.acquire("harness", "runtime", "bootstrap"));
            ToolExecutionRecord unknown = join(service.createExecution(
                    "harness", "runtime", "idempotency",
                    reference("runtime", "digest")));
            assertEquals(ToolExecutionRecord.State.UNKNOWN,
                    unknown.getState());
            transport.statusResult = CompletableFuture.completedFuture(
                    Map.of("state", "settled", "result",
                            Map.of("executionStatus", "success")));

            executions.rejectResolve = true;
            RuntimeBrokerException exhausted = failure(
                    service.reconcileExecution("harness", "runtime",
                            unknown.getExecutionCallId()));
            assertEquals("runtime_execution_reconcile_failed",
                    exhausted.getCode());
            assertTrue(exhausted.isRetryable());

            executions.rejectResolve = false;
            executions.failResolve = true;
            RuntimeBrokerException unwritable = failure(
                    service.reconcileExecution("harness", "runtime",
                            unknown.getExecutionCallId()));
            assertEquals("runtime_execution_reconcile_failed",
                    unwritable.getCode());
            assertTrue(unwritable.isRetryable());
            assertEquals(ToolExecutionRecord.State.UNKNOWN, executions
                    .findByExecutionCallId(unknown.getExecutionCallId())
                    .getState());
            executions.failResolve = false;

            executions.failReads = true;
            RuntimeBrokerException down = failure(
                    service.reconcileExecution("harness", "runtime",
                            unknown.getExecutionCallId()));
            assertEquals("runtime_execution_reconcile_failed",
                    down.getCode());
            assertTrue(down.isRetryable());
            assertEquals(2, transport.statusCalls.get());

            executions.failReads = false;
            executions.rejectResolve = false;
            assertEquals(ExecutionReconciliation.Outcome.RESOLVED,
                    join(service.reconcileExecution("harness", "runtime",
                            unknown.getExecutionCallId())).getOutcome());
            assertEquals(1, transport.executeCalls.get());
        }
    }

    @Test
    void lookupIsScopedToTheCallersSessions() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            ToolExecutionRecord unknown = unknownExecution(fixture);
            join(fixture.service.acquire("harness", "runtime-b",
                    "bootstrap"));

            assertEquals("runtime_execution_conflict", failure(
                    fixture.service.reconcileExecution("other-harness",
                            "runtime", unknown.getExecutionCallId()))
                    .getCode());
            assertEquals("runtime_execution_conflict", failure(
                    fixture.service.reconcileExecution("harness",
                            "runtime-b", unknown.getExecutionCallId()))
                    .getCode());
            assertEquals("runtime_execution_not_found", failure(
                    fixture.service.reconcileExecution("harness", "runtime",
                            "missing")).getCode());
            assertEquals(0, fixture.transport.statusCalls.get());
            assertUnknownAndNotReplayed(fixture, unknown);
        }
    }

    @Test
    void concurrentLookupsOfOneExecutionShareOneRuntimeCall() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            ToolExecutionRecord unknown = unknownExecution(fixture);
            CompletableFuture<Map<String, Object>> status =
                    new CompletableFuture<>();
            fixture.transport.statusResult = status;

            CompletionStage<ExecutionReconciliation> first =
                    fixture.service.reconcileExecution("harness", "runtime",
                            unknown.getExecutionCallId());
            CompletionStage<ExecutionReconciliation> second =
                    fixture.service.reconcileExecution("harness", "runtime",
                            unknown.getExecutionCallId());
            assertEquals(1, fixture.transport.statusCalls.get());

            status.complete(Map.of("state", "settled", "result",
                    Map.of("executionStatus", "success")));
            assertSame(join(first), join(second));
            assertEquals(ExecutionReconciliation.Outcome.RESOLVED,
                    join(first).getOutcome());

            fixture.transport.statusResult = CompletableFuture
                    .completedFuture(Map.of("state", "unknown"));
            assertEquals(ExecutionReconciliation.Outcome.ALREADY_SETTLED,
                    join(fixture.service.reconcileExecution("harness",
                            "runtime", unknown.getExecutionCallId()))
                            .getOutcome());
            assertEquals(1, fixture.transport.statusCalls.get());
            assertEquals(1, fixture.transport.executeCalls.get());
        }
    }

    @Test
    void pollChainedOnACompletedLookupAsksAgain() {
        try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
            ToolExecutionRecord unknown = unknownExecution(fixture);
            CompletableFuture<Map<String, Object>> status =
                    new CompletableFuture<>();
            fixture.transport.statusResult = status;
            CompletableFuture<ExecutionReconciliation> chained =
                    fixture.service.reconcileExecution("harness", "runtime",
                            unknown.getExecutionCallId())
                            .thenCompose(first -> {
                                fixture.transport.statusResult =
                                        CompletableFuture.completedFuture(
                                                Map.of("state", "unknown"));
                                return fixture.service.reconcileExecution(
                                        "harness", "runtime",
                                        unknown.getExecutionCallId());
                            }).toCompletableFuture();

            status.complete(Map.of("state", "executing"));

            assertEquals(ExecutionReconciliation.Outcome.UNRESOLVED,
                    chained.orTimeout(5, TimeUnit.SECONDS).join()
                            .getOutcome());
            assertEquals("unknown", chained.join().getRuntimeState());
            assertEquals(2, fixture.transport.statusCalls.get());
        }
    }

    @Test
    void cancelRacingALookupIsReReadBeforeSettling() {
        for (String state : List.of("settled", "executing")) {
            try (Fixture fixture = new Fixture(WORKSPACE_SCOPE)) {
                ToolExecutionRecord unknown = unknownExecution(fixture);
                CompletableFuture<Map<String, Object>> status =
                        new CompletableFuture<>();
                fixture.transport.statusResult = status;
                CompletionStage<ExecutionReconciliation> lookup =
                        fixture.service.reconcileExecution("harness",
                                "runtime", unknown.getExecutionCallId());

                ToolExecutionRecord cancelled = join(
                        fixture.service.cancelExecution("harness", "runtime",
                                unknown.getExecutionCallId()));
                assertEquals(ToolExecutionRecord.State.UNKNOWN,
                        cancelled.getState());
                assertTrue(cancelled.getVersion() > unknown.getVersion());
                status.complete("settled".equals(state)
                        ? Map.of("state", state, "result",
                                Map.of("executionStatus", "cancelled"))
                        : Map.of("state", state));

                ExecutionReconciliation reconciled = join(lookup);
                assertEquals("settled".equals(state)
                        ? ExecutionReconciliation.Outcome.RESOLVED
                        : ExecutionReconciliation.Outcome.UNRESOLVED,
                        reconciled.getOutcome(), state);
                assertTrue(reconciled.getRecord().isCancelRequested(),
                        state);
                assertTrue(reconciled.getRecord().getVersion()
                        >= cancelled.getVersion(), state);
                assertEquals(0, fixture.transport.cancelCalls.get());
                assertEquals(1, fixture.transport.executeCalls.get());
            }
        }
    }

    @Test
    void closingTheServiceClosesTheProvisioner() {
        Fixture fixture = new Fixture(WORKSPACE_SCOPE);
        fixture.close();
        assertTrue(fixture.provisioner.closed);
    }

    // 【補足】非同期の結果（CompletionStage）が完了するまで待って値を返す。失敗していれば CompletionException が
    // 飛び、テストは失敗する。<T> はジェネリックメソッドの型パラメータで、Java の総称メソッドと同じ。
    private static <T> T join(CompletionStage<T> stage) {
        return stage.toCompletableFuture().join();
    }

    // 【補足】非同期処理が「失敗すること」を確かめ、原因の RuntimeBrokerException を取り出して返す。
    // CompletionException の cause を辿るのは、非同期チェーンの途中で例外が何重にも包まれることがあるため。
    // 呼び出し側は getCode()（"runtime_session_busy" などの安定したエラーコード）、getStatusCode()（HTTP 相当の
    // 409/503 など）、isRetryable()（再試行してよいか）を検証する。
    private static RuntimeBrokerException failure(
            CompletionStage<?> stage) {
        CompletionException exception = assertThrows(
                CompletionException.class,
                () -> stage.toCompletableFuture().join());
        Throwable cause = exception;
        while (cause.getCause() != null
                && !(cause instanceof RuntimeBrokerException)) {
            cause = cause.getCause();
        }
        assertTrue(cause instanceof RuntimeBrokerException);
        return (RuntimeBrokerException) cause;
    }

    /** One UUID-named H2 database per fixture, kept alive for the JVM.
     * フィクスチャごとに UUID を名前とする H2 データベースを1つ作り、JVM の存続中は維持する。
     */
    private static JdbcDataSource newDataSource(String name) {
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:" + name + "-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema.initialize(source);
        return source;
    }

    /**
     * Serves the repository's database clock from the fake clock: JDBC lease
     * stamping reads databaseNowPrecise's UNIX_TIMESTAMP() query, so rewriting
     * exactly that statement to literal fake-clock readings lets renewal loops
     * and slow-recovery steps drive lease ends from the MutableClock. The
     * match is exact because SQL_NOW inlines UNIX_TIMESTAMP() into INSERTs,
     * which must pass through unchanged (their row timestamps stay real time).
     *
     * リポジトリのデータベース時計にはテスト用時計を使う。JDBC がリースを記録するときは
     * databaseNowPrecise の UNIX_TIMESTAMP() クエリを読むので、その文だけをテスト用時計の読み値を
     * 表すリテラルに書き換える。これで更新ループや遅い復旧処理が MutableClock に従ってリース期限を
     * 進める。SQL_NOW が INSERT に埋め込む UNIX_TIMESTAMP() は変更せず、行のタイムスタンプには実時間
     * を残すため、完全一致で判定する。
     */
    private static DataSource fakeClockDataSource(DataSource delegate, Clock clock) {
        return (DataSource) Proxy.newProxyInstance(
                DataSource.class.getClassLoader(),
                new Class<?>[] {DataSource.class}, (proxy, method, args) -> {
            try {
                if (!method.getName().startsWith("getConnection")) {
                    return method.invoke(delegate, args);
                }
                Connection connection = (Connection) method.invoke(delegate, args);
                return Proxy.newProxyInstance(Connection.class.getClassLoader(),
                        new Class<?>[] {Connection.class}, (cp, cm, ca) -> {
                    try {
                        if (cm.getName().equals("prepareStatement")
                                && ca[0] instanceof String sql
                                && sql.equals("SELECT UNIX_TIMESTAMP(),"
                                        + " EXTRACT(MICROSECOND FROM CURRENT_TIMESTAMP(6))")) {
                            Instant now = clock.instant();
                            Object[] rewritten = ca.clone();
                            rewritten[0] = "SELECT " + now.getEpochSecond()
                                    + ", " + now.getNano() / 1000;
                            return cm.invoke(connection, rewritten);
                        }
                        return cm.invoke(connection, ca);
                    } catch (java.lang.reflect.InvocationTargetException error) {
                        throw error.getCause();
                    }
                });
            } catch (java.lang.reflect.InvocationTargetException error) {
                throw error.getCause();
            }
        });
    }

    /**
     * Moves a stored lease/deadline into the past so the repository's own
     * (database) clock judges the claim lapsed. The one-shot expiry analogue
     * of advancing a fake repository clock; continuous renewal loops cannot
     * use it because the database clock does not follow the fake clock.
     *
     * 保存済みリースや期限を過去に移し、リポジトリ自身のデータベース時計で操作権の失効を判定させる。
     * テスト用のリポジトリ時計を進めるのに相当するが、1回限りの失効用である。データベース時計は
     * テスト用時計に追随しないため、連続更新のループには使えない。
     */
    private static void expire(DataSource source, String table,
            String leaseColumn, String idColumn, String id) {
        String sql = "UPDATE " + table + " SET " + leaseColumn
                + " = ? WHERE " + idColumn + " = ?";
        try (Connection connection = source.getConnection();
                PreparedStatement statement = connection.prepareStatement(sql)) {
            statement.setLong(1,
                    Instant.parse("2000-01-01T00:00:00Z").toEpochMilli());
            com.alibaba.qwen.code.runtimebroker.persistence.RuntimeBrokerTestAccess
                    .setIdentity(statement, 2, id);
            assertEquals(1, statement.executeUpdate());
        } catch (SQLException error) {
            throw new AssertionError(
                    "failed to expire " + table + "." + leaseColumn, error);
        }
    }

    /** JDBC reads deserialize a fresh record, so "same" is identity+version+state.
     * JDBC から読むたびに新しいレコードが復元されるので、同一性は識別子、バージョン、状態の一致で
     * 判定する。
     */
    private static void assertUnchanged(RuntimeBindingRecord expected,
            RuntimeBindingRecord actual) {
        assertTrue(expected.sameIdentity(actual));
        assertEquals(expected.getVersion(), actual.getVersion());
        assertEquals(expected.getState(), actual.getState());
    }

    private static void assertUnchanged(RuntimeSessionRecord expected,
            RuntimeSessionRecord actual) {
        assertTrue(expected.sameIdentity(actual));
        assertEquals(expected.getVersion(), actual.getVersion());
        assertEquals(expected.getState(), actual.getState());
    }

    private static void assertUnchanged(ToolExecutionRecord expected,
            ToolExecutionRecord actual) {
        assertTrue(expected.sameIdentity(actual));
        assertEquals(expected.getVersion(), actual.getVersion());
        assertEquals(expected.getState(), actual.getState());
    }

    /** JDBC deserializes a fresh lease, so lease equality is field equality.
     * JDBC は読み取りごとに新しいリースを復元するため、リースの等価性はフィールドの一致で判定
     * する。
     */
    private static void assertSameLease(RuntimeLease expected,
            RuntimeLease actual) {
        assertTrue(actual != null);
        assertEquals(expected.getRuntimeInstanceId(),
                actual.getRuntimeInstanceId());
        assertEquals(expected.getEndpoint(), actual.getEndpoint());
        assertEquals(expected.getToken(), actual.getToken());
        assertEquals(expected.getLeaseId(), actual.getLeaseId());
        assertEquals(expected.getEpoch(), actual.getEpoch());
    }

    /** JDBC deserializes a fresh Session, so identity is field equality.
     * JDBC は読み取りごとに新しいセッションを復元するため、同一性はフィールドの一致で判定する。
     */
    private static void assertSameSession(RuntimeSession expected,
            RuntimeSession actual) {
        assertTrue(actual != null);
        assertEquals(expected.getHarnessSessionId(),
                actual.getHarnessSessionId());
        assertEquals(expected.getRuntimeSessionId(),
                actual.getRuntimeSessionId());
        assertEquals(expected.getTurnKind(), actual.getTurnKind());
        assertEquals(expected.getScope(), actual.getScope());
    }

    // 【補足】ほとんどのテストが try-with-resources（try (Fixture f = ...) {}）で使う標準の組み立て。
    //   - dataSource: テストごとに新しい H2 インメモリ DB（MySQL 互換モード）
    //   - bindingRepository / sessionRepository / executionRepository: 本物の JDBC 実装（一部を計測用ラッパーで包む）
    //   - resolver / provisioner / transport: 外部依存の偽物。各フィールドの値を差し替えて挙動を変える
    //   - service: テスト対象。所有者名は "broker"。verifier なしの場合、実行 ID は "execution-1", "execution-2", ...
    //     と採番し、時計も引数の Clock を使う
    // verifier を渡すコンストラクタは V3 実行（公開トークンの検証）を使うテスト用。AutoCloseable を実装しているので
    // try を抜けると close() でサービスのスレッドなどが止まる。
    private static final class Fixture implements AutoCloseable {
        final AtomicInteger bindingIds = new AtomicInteger();
        final AtomicInteger executionIds = new AtomicInteger();
        final DataSource dataSource;
        final RuntimeBindingRepository bindingRepository;
        final CountingSessionRepository sessionRepository;
        final JdbcToolExecutionRepository executionRepository;
        final FakeResolver resolver;
        final FakeProvisioner provisioner = new FakeProvisioner();
        final FakeTransport transport = new FakeTransport();
        final RuntimeBrokerService service;

        Fixture(RuntimeScope scope) {
            this(scope, new MutableClock(START), Duration.ofMinutes(1));
        }

        Fixture(RuntimeScope scope, RuntimePublicationVerifier verifier) {
            this(scope, new MutableClock(START), Duration.ofMinutes(1),
                    Duration.ofMinutes(1), verifier);
        }

        Fixture(RuntimeScope scope, Clock clock,
                Duration dispatchLeaseDuration) {
            this(scope, clock, Duration.ofMinutes(1),
                    dispatchLeaseDuration);
        }

        Fixture(RuntimeScope scope, Clock clock,
                Duration operationLeaseDuration,
                Duration dispatchLeaseDuration) {
            this(scope, clock, operationLeaseDuration, dispatchLeaseDuration, null);
        }

        private Fixture(RuntimeScope scope, Clock clock,
                Duration operationLeaseDuration,
                Duration dispatchLeaseDuration,
                RuntimePublicationVerifier verifier) {
            dataSource = newDataSource("broker-service");
            JdbcRuntimeBindingRepository bindings =
                    new JdbcRuntimeBindingRepository(dataSource,
                            new AesGcmSecretProtector("test", new byte[32]),
                            () -> "binding-" + bindingIds.incrementAndGet());
            JdbcRuntimeSessionRepository sessions =
                    new JdbcRuntimeSessionRepository(dataSource);
            executionRepository =
                    new JdbcToolExecutionRepository(dataSource, bindings);
            sessionRepository = new CountingSessionRepository(sessions);
            bindingRepository = new NativeAdmissionBindings(bindings,
                    sessions, executionRepository);
            resolver = new FakeResolver(scope);
            transport.executionRepository = executionRepository;
            service = verifier == null
                    ? new RuntimeBrokerService(resolver, provisioner, transport,
                            bindingRepository, sessionRepository, executionRepository,
                            "broker", operationLeaseDuration, dispatchLeaseDuration,
                            clock, () -> "execution-" + executionIds.incrementAndGet())
                    : new RuntimeBrokerService(resolver, provisioner, transport,
                            bindingRepository, sessionRepository, executionRepository,
                            "broker", operationLeaseDuration, dispatchLeaseDuration,
                            verifier);
        }

        @Override
        public void close() {
            service.close();
        }
    }

    /**
     * JDBC fixture whose DataSource serves the repository clock from the
     * test's MutableClock, for the continuous renewal-loop tests whose lease
     * stamping must follow the fake clock.
     *
     * JDBC フィクスチャの DataSource を介して、リポジトリの時計にテストの MutableClock を使う。
     * 継続的に更新するループのテストで、リース記録をテスト用時計に追随させるためのもの。
     */
    private static final class FakeClockFixture implements AutoCloseable {
        final AtomicInteger bindingIds = new AtomicInteger();
        final AtomicInteger executionIds = new AtomicInteger();
        final DataSource dataSource;
        final JdbcRuntimeBindingRepository bindingRepository;
        final JdbcRuntimeSessionRepository sessionRepository;
        final JdbcToolExecutionRepository executionRepository;
        final FakeResolver resolver;
        final FakeProvisioner provisioner = new FakeProvisioner();
        final FakeTransport transport = new FakeTransport();
        final RuntimeBrokerService service;

        FakeClockFixture(RuntimeScope scope, Clock clock,
                Duration dispatchLeaseDuration) {
            this(scope, clock, Duration.ofMinutes(1), dispatchLeaseDuration);
        }

        FakeClockFixture(RuntimeScope scope, Clock clock,
                Duration operationLeaseDuration,
                Duration dispatchLeaseDuration) {
            dataSource = fakeClockDataSource(
                    newDataSource("broker-fake-clock"), clock);
            bindingRepository = new JdbcRuntimeBindingRepository(dataSource,
                    new AesGcmSecretProtector("test", new byte[32]),
                    () -> "binding-" + bindingIds.incrementAndGet());
            sessionRepository = new JdbcRuntimeSessionRepository(dataSource);
            executionRepository =
                    new JdbcToolExecutionRepository(dataSource, bindingRepository);
            resolver = new FakeResolver(scope);
            transport.executionRepository = executionRepository;
            service = new RuntimeBrokerService(resolver, provisioner, transport,
                    bindingRepository, sessionRepository, executionRepository,
                    "broker", operationLeaseDuration, dispatchLeaseDuration,
                    clock, () -> "execution-" + executionIds.incrementAndGet());
        }

        @Override
        public void close() {
            service.close();
        }
    }

    /**
     * Presents the raw same-DataSource JDBC repositories to the binding
     * repository's cross-repository transactions, which require native
     * repositories, while the service and the tests keep reading and writing
     * through the instrumented session/execution wrappers.
     *
     * バインディングリポジトリが複数リポジトリにまたがるトランザクションを行うには、ネイティブの
     * リポジトリが必要である。そこには同じ DataSource を使う JDBC リポジトリ本体を渡し、サービスと
     * テストの読み書きは引き続き計測用のセッション・実行ラッパーを経由する。
     */
    private static final class NativeAdmissionBindings
            extends DelegatingBindingRepository {
        private final RuntimeSessionRepository nativeSessions;
        private final ToolExecutionRepository nativeExecutions;

        NativeAdmissionBindings(RuntimeBindingRepository delegate,
                RuntimeSessionRepository nativeSessions,
                ToolExecutionRepository nativeExecutions) {
            super(delegate);
            this.nativeSessions = nativeSessions;
            this.nativeExecutions = nativeExecutions;
        }

        @Override
        public RuntimeSessionRecord admitSession(
                RuntimeSessionRepository sessions,
                RuntimeSessionRecord candidate) {
            return delegate.admitSession(nativeSessions, candidate);
        }

        @Override
        public RuntimeSessionRecord createSessionTombstone(
                RuntimeSessionRepository sessions,
                RuntimeSessionRecord candidate) {
            return delegate.createSessionTombstone(nativeSessions, candidate);
        }

        @Override
        public RuntimeSessionRecord requireSessionAdmission(
                RuntimeSessionRepository sessions,
                RuntimeSessionRecord expected) {
            return delegate.requireSessionAdmission(nativeSessions, expected);
        }

        @Override
        public ToolExecutionRecord admitExecution(
                RuntimeSessionRepository sessions,
                ToolExecutionRepository executions,
                ToolExecutionRecord candidate) {
            return delegate.admitExecution(nativeSessions, nativeExecutions,
                    candidate);
        }

        @Override
        public ToolExecutionRecord authorizeDispatch(
                RuntimeSessionRepository sessions,
                ToolExecutionRepository executions,
                ToolExecutionRecord expected, String owner,
                long dispatchGeneration) {
            return delegate.authorizeDispatch(nativeSessions, nativeExecutions,
                    expected, owner, dispatchGeneration);
        }

        @Override
        public RuntimeBindingRecord recoverLost(
                RuntimeSessionRepository sessions,
                ToolExecutionRepository executions,
                RuntimeBindingRecord expected) {
            return delegate.recoverLost(nativeSessions, nativeExecutions,
                    expected);
        }

        @Override
        public RuntimeBindingRecord finishLostRecovery(
                RuntimeSessionRepository sessions,
                ToolExecutionRepository executions,
                RuntimeBindingRecord expected) {
            return delegate.finishLostRecovery(nativeSessions, nativeExecutions,
                    expected);
        }

        @Override
        public RuntimeSessionRecord completeSessionRelease(
                RuntimeSessionRepository sessions,
                RuntimeSessionRecord expected) {
            return delegate.completeSessionRelease(nativeSessions, expected);
        }

        @Override
        public RuntimeSessionRecord completeStoppedSessionRelease(
                RuntimeSessionRepository sessions,
                ToolExecutionRepository executions,
                RuntimeSessionRecord expected, RuntimeBindingRecord claim) {
            return delegate.completeStoppedSessionRelease(nativeSessions,
                    nativeExecutions, expected, claim);
        }

        @Override
        public RuntimeSessionRecord beginSessionRelease(
                RuntimeSessionRepository sessions,
                ToolExecutionRepository executions,
                RuntimeSessionRecord expected) {
            return delegate.beginSessionRelease(nativeSessions, nativeExecutions,
                    expected);
        }
    }

    // 【補足】本物のセッションリポジトリへ委譲しつつ、一括読み取り（batchReads）と単発読み取り（pointReads）の
    // 回数を数えるラッパー。DB 読み取りの回数が期待どおりか（無駄な N+1 読み取りをしていないか等）を確かめる
    // テストで使う。
    private static final class CountingSessionRepository
            implements RuntimeSessionRepository {
        final AtomicInteger batchReads = new AtomicInteger();
        final AtomicInteger pointReads = new AtomicInteger();
        private final RuntimeSessionRepository delegate;

        CountingSessionRepository(RuntimeSessionRepository delegate) {
            this.delegate = delegate;
        }

        @Override
        public RuntimeSessionRecord findOrCreate(RuntimeSessionRecord candidate) {
            return delegate.findOrCreate(candidate);
        }

        @Override
        public RuntimeSessionRecord findById(RuntimeScope scope,
                String runtimeSessionId) {
            return delegate.findById(scope, runtimeSessionId);
        }

        @Override
        public RuntimeSessionRecord findHistorical(String tenantId,
                String harnessSessionId, String runtimeSessionId) {
            pointReads.incrementAndGet();
            return delegate.findHistorical(tenantId, harnessSessionId,
                    runtimeSessionId);
        }

        @Override
        public List<RuntimeSessionRecord> findHistoricalByIds(
                String tenantId, String harnessSessionId,
                java.util.Collection<String> runtimeSessionIds) {
            batchReads.incrementAndGet();
            return delegate.findHistoricalByIds(tenantId, harnessSessionId,
                    runtimeSessionIds);
        }

        @Override
        public RuntimeSessionRecord compareAndSet(RuntimeSessionRecord expected,
                RuntimeSessionRecord replacement) {
            return delegate.compareAndSet(expected, replacement);
        }

        @Override
        public List<RuntimeSessionRecord> findByBinding(String bindingId,
                long generation, String afterRuntimeSessionId, int limit) {
            return delegate.findByBinding(bindingId, generation,
                    afterRuntimeSessionId, limit);
        }

        @Override
        public long countActiveByBinding(String bindingId,
                long runtimeGeneration) {
            return delegate.countActiveByBinding(bindingId, runtimeGeneration);
        }

        @Override
        public List<RuntimeSessionRecord> findActiveByHarnessSession(
                String tenantId, String harnessSessionId,
                RuntimeSessionRecord after, int limit) {
            return delegate.findActiveByHarnessSession(tenantId,
                    harnessSessionId, after, limit);
        }

        @Override
        public List<RuntimeSessionRecord> findActiveByHarnessSession(
                String tenantId, String harnessSessionId,
                RuntimeSessionRecord after, int limit, String excludeTurnKind) {
            return delegate.findActiveByHarnessSession(tenantId,
                    harnessSessionId, after, limit, excludeTurnKind);
        }
    }

    // 【補足】HarnessSessionResolver の偽物。本物は Harness セッション ID から、どのテナント・Workspace・分離単位で
    // 動かすか（RuntimeScope）を解決する。result を差し替えると解決結果（別スコープや失敗）を変えられ、
    // admissionResult を設定すると新規受付時の解決だけを別の結果（例: セッション終了済みの 409）にできる。
    // lastHarness は最後に解決を頼まれた ID で、「解決まで進んだか」の確認に使う。
    private static final class FakeResolver
            implements HarnessSessionResolver {
        final AtomicReference<String> lastHarness = new AtomicReference<>();
        volatile CompletionStage<RuntimeScope> result;
        volatile CompletionStage<RuntimeScope> admissionResult;

        FakeResolver(RuntimeScope scope) {
            result = CompletableFuture.completedFuture(scope);
        }

        @Override
        public CompletionStage<RuntimeScope> resolve(
                String harnessSessionId) {
            lastHarness.set(harnessSessionId);
            return result;
        }

        @Override
        public CompletionStage<RuntimeScope> resolveAdmission(
                String harnessSessionId) {
            CompletionStage<RuntimeScope> admission = admissionResult;
            return admission == null ? resolve(harnessSessionId) : admission;
        }
    }

    // 【補足】RuntimeProvisioner の偽物。本物は Runtime プロセス（ワーカー）を起動してリースを発行する。
    //   - provisionResult: null なら即座に lease(n) を返す。未完了の Future を入れると「起動中」を再現できる。
    //   - confirmResult: 再証明（confirm）の結果。失敗させると一時的な確認失敗を再現する。
    //   - usable: false にすると「Runtime プロセスが死んでいる」状態になる（isUsable が false を返す）。
    //   - calls / confirmCalls / releaseCalls: 呼び出し回数。「余計に provision していない」等の確認に使う。
    private static final class FakeProvisioner
            implements RuntimeProvisioner {
        final AtomicInteger calls = new AtomicInteger();
        final AtomicInteger confirmCalls = new AtomicInteger();
        final AtomicInteger releaseCalls = new AtomicInteger();
        volatile CompletableFuture<RuntimeLease> provisionResult;
        volatile RuntimeLease issuedLease;
        volatile RuntimeLease releasedLease;
        volatile CompletableFuture<Void> confirmResult =
                CompletableFuture.completedFuture(null);
        volatile boolean usable = true;
        volatile boolean retryFailedConfirm;
        volatile boolean closed;

        @Override
        public CompletionStage<RuntimeLease> provision(
                RuntimeProvisionRequest request) {
            int call = calls.incrementAndGet();
            if (provisionResult != null) {
                return provisionResult;
            }
            issuedLease = lease(call);
            return CompletableFuture.completedFuture(issuedLease);
        }

        @Override
        public CompletionStage<Void> confirm(RuntimeProvisionRequest request,
                RuntimeLease lease) {
            confirmCalls.incrementAndGet();
            return confirmResult;
        }

        @Override
        public boolean canRetryFailedConfirm(RuntimeLease lease) {
            return retryFailedConfirm && usable;
        }

        @Override
        public CompletionStage<Void> release(RuntimeProvisionRequest request,
                RuntimeLease lease) {
            releaseCalls.incrementAndGet();
            releasedLease = lease;
            return CompletableFuture.completedFuture(null);
        }

        @Override
        public boolean isUsable(RuntimeLease lease) {
            return usable;
        }

        @Override
        public void close() {
            closed = true;
        }
    }

    // 【補足】RuntimeTransport（Broker から Runtime ワーカーへの HTTP 通信）の偽物。ネットワークは使わず、
    // 各操作（acquire / execute / cancel / status / control / release / releaseMount / V3 系）について
    //   - *Calls: 呼び出し回数（AtomicInteger はスレッド安全なカウンタ）
    //   - *Result: 返す結果の Future（完了済み・失敗済み・未完了を差し替えて、成功・通信失敗・応答待ちを再現）
    //   - last*: 最後に渡された引数（リース・セッション・参照など。正しい宛先に送ったかの確認用）
    // を持つ。フィールドが volatile なのは、サービス内部の別スレッドから読まれるため。
    private static final class FakeTransport implements RuntimeTransport {
        final AtomicInteger acquireCalls = new AtomicInteger();
        final AtomicInteger executeCalls = new AtomicInteger();
        final AtomicInteger cancelCalls = new AtomicInteger();
        final AtomicInteger cancelV3Calls = new AtomicInteger();
        final AtomicInteger executeV3Calls = new AtomicInteger();
        final AtomicInteger statusV3Calls = new AtomicInteger();
        final AtomicInteger releaseCalls = new AtomicInteger();
        final AtomicInteger statusCalls = new AtomicInteger();
        volatile long lastAfterSequence = -1;
        volatile boolean defaultStatus;
        volatile RuntimeException statusError;
        volatile CompletableFuture<Map<String, Object>> statusResult =
                CompletableFuture.completedFuture(Map.of("state", "unknown"));
        volatile RuntimeLease lastLease;
        volatile RuntimeSession lastSession;
        volatile Map<String, Object> lastReference;
        volatile ToolExecutionRepository executionRepository;
        volatile String observedExecutionId;
        volatile ToolExecutionRecord recordAtCancel;
        volatile CompletableFuture<Void> acquireResult =
                CompletableFuture.completedFuture(null);
        volatile CompletableFuture<Object> controlResult =
                CompletableFuture.completedFuture("ok");
        volatile Error controlError;
        volatile CountDownLatch controlEntered;
        volatile CountDownLatch continueControl;
        volatile Map<String, Object> lastControl;
        final java.util.List<Map<String, Object>> controls =
                new java.util.ArrayList<>();
        volatile java.util.function.Function<Map<String, Object>,
                CompletionStage<Object>> controlHandler;
        volatile CompletableFuture<Map<String, Object>> executeResult =
                CompletableFuture.completedFuture(
                        Map.of("executionStatus", "success"));
        volatile CompletableFuture<Map<String, Object>> executeV3Result;
        volatile CompletableFuture<Void> installPublicationResult;
        volatile CompletableFuture<Map<String, Object>> cancelResult =
                CompletableFuture.completedFuture(
                        Map.of("state", "cancel_requested"));
        volatile CompletableFuture<Map<String, Object>> acknowledgeV3Result =
                CompletableFuture.completedFuture(Map.of("state", "settled"));
        volatile CompletableFuture<Boolean> releaseResult =
                CompletableFuture.completedFuture(true);
        final AtomicInteger releaseMountCalls = new AtomicInteger();
        final AtomicInteger reclaimMountCalls = new AtomicInteger();
        final AtomicInteger reclaimMcpCalls = new AtomicInteger();
        volatile CompletableFuture<Void> reclaimMcpResult = CompletableFuture.completedFuture(null);
        volatile CompletableFuture<Boolean> releaseMountResult =
                CompletableFuture.completedFuture(true);
        volatile CompletableFuture<List<Map<String, Object>>> mcpDefinitionsResult =
                CompletableFuture.completedFuture(List.of());

        @Override
        public CompletionStage<List<Map<String, Object>>> mcpDefinitions(
                RuntimeBindingRecord runtime) {
            return mcpDefinitionsResult;
        }

        @Override
        public CompletionStage<Void> acquire(RuntimeLease lease,
                RuntimeSession session) {
            acquireCalls.incrementAndGet();
            lastLease = lease;
            lastSession = session;
            return acquireResult;
        }

        @Override
        public CompletionStage<RuntimeAttestation> attest(RuntimeLease lease,
                RuntimeProvisionRequest request, RuntimeProvisionSeed seed) {
            return CompletableFuture.completedFuture(new RuntimeAttestation(
                    lease.getRuntimeInstanceId(), seed.getGatewayIncarnation(),
                    lease.getLeaseId(), lease.getEpoch(), request.getScope(),
                    seed.getProvisionRequestId(), request.getStorageId()));
        }

        @Override
        public CompletionStage<Object> control(RuntimeLease lease,
                RuntimeSession session,
                Map<String, Object> operation) {
            lastLease = lease;
            lastSession = session;
            lastControl = operation;
            controls.add(operation);
            if (controlError != null) {
                throw controlError;
            }
            CountDownLatch entered = controlEntered;
            CountDownLatch proceed = continueControl;
            if (entered != null && proceed != null) {
                entered.countDown();
                try {
                    proceed.await();
                } catch (InterruptedException exception) {
                    Thread.currentThread().interrupt();
                    throw new IllegalStateException(exception);
                }
            }
            return controlHandler == null ? controlResult
                    : controlHandler.apply(operation);
        }

        @Override
        public CompletionStage<Map<String, Object>> execute(
                RuntimeLease lease, RuntimeSession session,
                Map<String, Object> reference) {
            executeCalls.incrementAndGet();
            lastLease = lease;
            lastSession = session;
            lastReference = reference;
            return executeResult;
        }

        @Override
        public CompletionStage<Void> installPublication(RuntimeLease lease,
                RuntimeSession session, RuntimePublicationGrant grant) {
            if (installPublicationResult != null) {
                return installPublicationResult;
            }
            return executeV3Result == null ? RuntimeTransport.super.installPublication(lease, session, grant)
                    : CompletableFuture.completedFuture(null);
        }

        @Override
        public CompletionStage<Map<String, Object>> executeV3(RuntimeLease lease,
                RuntimeSession session, Map<String, Object> reference,
                Map<String, Object> payload, Map<String, Object> capture) {
            executeV3Calls.incrementAndGet();
            return executeV3Result == null ? RuntimeTransport.super.executeV3(lease, session,
                    reference, payload, capture) : executeV3Result;
        }

        @Override
        public CompletionStage<Map<String, Object>> statusV3(RuntimeLease lease,
                RuntimeSession session, Map<String, Object> reference, long afterSequence) {
            statusV3Calls.incrementAndGet();
            return statusResult;
        }

        @Override
        public CompletionStage<Map<String, Object>> cancel(
                RuntimeLease lease,
                RuntimeSession session, Map<String, Object> reference) {
            cancelCalls.incrementAndGet();
            lastLease = lease;
            lastSession = session;
            lastReference = reference;
            if (executionRepository != null
                    && observedExecutionId != null) {
                recordAtCancel = executionRepository
                        .findByExecutionCallId(observedExecutionId);
            }
            return cancelResult;
        }

        @Override
        public CompletionStage<Map<String, Object>> cancelV3(RuntimeLease lease,
                RuntimeSession session, Map<String, Object> reference) {
            cancelV3Calls.incrementAndGet();
            return cancelResult;
        }

        @Override
        public CompletionStage<Map<String, Object>> acknowledgeV3(RuntimeLease lease,
                RuntimeSession session, Map<String, Object> reference,
                Map<String, Object> receipt) {
            return acknowledgeV3Result;
        }

        @Override
        public CompletionStage<Map<String, Object>> status(
                RuntimeLease lease, RuntimeSession session,
                Map<String, Object> reference, long afterSequence) {
            if (defaultStatus) {
                return RuntimeTransport.super.status(lease, session,
                        reference, afterSequence);
            }
            statusCalls.incrementAndGet();
            lastLease = lease;
            lastSession = session;
            lastReference = reference;
            lastAfterSequence = afterSequence;
            if (statusError != null) {
                throw statusError;
            }
            return statusResult;
        }

        @Override
        public CompletionStage<Boolean> release(RuntimeLease lease,
                RuntimeSession session) {
            releaseCalls.incrementAndGet();
            lastLease = lease;
            lastSession = session;
            return releaseResult;
        }

        @Override
        public CompletionStage<Void> reclaimMount(RuntimeLease lease,
                RuntimeSession session) {
            reclaimMountCalls.incrementAndGet();
            return CompletableFuture.completedFuture(null);
        }

        @Override
        public CompletionStage<Void> reclaimMcp(RuntimeLease lease, RuntimeSession session) {
            reclaimMcpCalls.incrementAndGet();
            return reclaimMcpResult;
        }

        @Override
        public CompletionStage<Boolean> releaseMount(RuntimeLease lease,
                RuntimeSession session) {
            releaseMountCalls.incrementAndGet();
            lastLease = lease;
            lastSession = session;
            return releaseMountResult;
        }
    }

    /**
     * Stages a dispatch takeover at the admission that performs the
     * DISPATCHING->EXECUTING write: the first broker-a authorization finds its
     * claim lapsed (the stored deadline moved into the past) and broker-b has
     * already claimed and executed, so broker-a's write fences and nothing here
     * runs. JDBC performs that write inside authorizeDispatch, so the hook lives
     * on the binding repository rather than on an execution compare-and-set.
     *
     * DISPATCHING から EXECUTING へ書き込む受付時のディスパッチの引き継ぎを模す。broker-a
     * が最初に認可を試す時点で、保存した期限が過去となり操作権は失効済みで、broker-b が取得して実行
     * 済みである。そのため broker-a の書き込みはフェンスで拒否され、こちらでは何も実行しない。JDBC
     * ではこの書き込みを authorizeDispatch 内で行うため、フックは実行の CAS
     * でなくバインディングリポジトリに置く。
     */
    private static final class TakeoverBindingRepository
            extends DelegatingBindingRepository {
        private final DataSource source;
        private final ToolExecutionRepository executions;
        private boolean takeoverPending = true;

        TakeoverBindingRepository(RuntimeBindingRepository delegate,
                DataSource source, ToolExecutionRepository executions) {
            super(delegate);
            this.source = source;
            this.executions = executions;
        }

        @Override
        public ToolExecutionRecord authorizeDispatch(
                RuntimeSessionRepository sessions,
                ToolExecutionRepository executions,
                ToolExecutionRecord expected, String owner,
                long dispatchGeneration) {
            if (takeoverPending && "broker-a".equals(owner)) {
                takeoverPending = false;
                expire(source, "ma_tool_execution", "dispatch_lease_until",
                        "execution_call_id", expected.getExecutionCallId());
                ToolExecutionRecord claimed = this.executions.claimDispatch(
                        expected.getExecutionCallId(), "broker-b",
                        Duration.ofMinutes(1));
                this.executions.compareAndSet(claimed, claimed.withState(
                        ToolExecutionRecord.State.EXECUTING, false),
                        "broker-b", claimed.getDispatchGeneration());
            }
            return delegate.authorizeDispatch(sessions, executions, expected,
                    owner, dispatchGeneration);
        }
    }

    // 【補足】本物の JDBC 実行リポジトリを包み、特定のタイミングに処理を差し込む（beforeClaim / afterClaim /
    // afterUnknown）か、書き込み・解決・読み取りをわざと失敗させる（reject* / fail*）ためのラッパー。
    // 「操作権を取った直後に別の書き込みが割り込む」「DB 障害時は再試行可能なエラーになるか」などの競合・障害を
    // 決まった順序で再現するために使う。
    private static final class HookedExecutionRepository
            implements ToolExecutionRepository {
        final JdbcToolExecutionRepository delegate;
        volatile Runnable beforeClaim;
        volatile Runnable afterClaim;
        volatile Runnable afterUnknown;
        volatile boolean rejectWrites;
        volatile boolean rejectResolve;
        volatile boolean failResolve;
        volatile boolean failReads;

        HookedExecutionRepository(JdbcToolExecutionRepository delegate) {
            this.delegate = delegate;
        }

        @Override
        public ToolExecutionRecord settlePrepared(ToolExecutionRecord expected,
                Map<String, Object> result, Instant settlementTime) {
            return delegate.settlePrepared(expected, result, settlementTime);
        }
        @Override
        public boolean hasActiveByRuntimeSession(String bindingId, long generation,
                String runtimeSessionId) {
            return delegate.hasActiveByRuntimeSession(bindingId, generation, runtimeSessionId);
        }

        @Override
        public boolean hasActiveByRuntimeSession(String bindingId, long generation,
                String runtimeSessionId,
                java.util.Set<String> excludingExecutionCallIds) {
            return delegate.hasActiveByRuntimeSession(bindingId, generation,
                    runtimeSessionId, excludingExecutionCallIds);
        }

        @Override
        public ToolExecutionRecord findOrCreate(
                ToolExecutionRecord candidate) {
            return delegate.findOrCreate(candidate);
        }

        @Override
        public ToolExecutionRecord findByExecutionCallId(
                String executionCallId) {
            if (failReads) {
                throw new IllegalStateException("database down");
            }
            return delegate.findByExecutionCallId(executionCallId);
        }

        @Override
        public ToolExecutionRecord findByIdempotencyKey(
                String idempotencyKey) {
            return delegate.findByIdempotencyKey(idempotencyKey);
        }

        @Override
        public ToolExecutionRecord compareAndSet(
                ToolExecutionRecord expected,
                ToolExecutionRecord replacement, String owner,
                long dispatchGeneration) {
            if (rejectWrites) {
                return null;
            }
            ToolExecutionRecord updated = delegate.compareAndSet(expected,
                    replacement, owner, dispatchGeneration);
            Runnable hook = afterUnknown;
            if (hook != null && updated != null && updated.getState()
                    == ToolExecutionRecord.State.UNKNOWN) {
                afterUnknown = null;
                hook.run();
            }
            return updated;
        }

        @Override
        public ToolExecutionRecord claimDispatch(String executionCallId,
                String owner, Duration leaseDuration) {
            Runnable hook = beforeClaim;
            beforeClaim = null;
            if (hook != null) {
                hook.run();
            }
            ToolExecutionRecord claimed = delegate.claimDispatch(
                    executionCallId, owner, leaseDuration);
            Runnable after = afterClaim;
            afterClaim = null;
            if (after != null) {
                after.run();
            }
            return claimed;
        }

        @Override
        public ToolExecutionRecord renewDispatch(String executionCallId,
                String owner, long dispatchGeneration,
                Duration leaseDuration) {
            return delegate.renewDispatch(executionCallId, owner,
                    dispatchGeneration, leaseDuration);
        }

        @Override
        public ToolExecutionRecord requestCancel(String executionCallId,
                long expectedVersion) {
            return delegate.requestCancel(executionCallId, expectedVersion);
        }

        @Override
        public ToolExecutionRecord resolveUnknown(
                ToolExecutionRecord expected,
                Map<String, Object> resolutionResult,
                Instant resolutionTime) {
            if (rejectResolve) {
                return null;
            }
            if (failResolve) {
                throw new IllegalStateException("database down");
            }
            return delegate.resolveUnknown(expected, resolutionResult,
                    resolutionTime);
        }

        @Override
        public boolean hasActiveByRuntimeSession(String runtimeSessionId) {
            return delegate.hasActiveByRuntimeSession(runtimeSessionId);
        }

        @Override
        public ToolExecutionRecord resolveUnsettled(ToolExecutionRecord expected,
                Map<String, Object> result, Instant time) {
            return delegate.resolveUnsettled(expected, result, time);
        }

        @Override
        public List<ToolExecutionRecord> findUnsettled(RuntimeSessionRecord session,
                String afterExecutionCallId, int limit) {
            return delegate.findUnsettled(session, afterExecutionCallId, limit);
        }

        @Override
        public List<ToolExecutionRecord> findBackgroundProcesses(
                RuntimeSessionRecord session, String afterExecutionCallId,
                int limit) {
            return delegate.findBackgroundProcesses(session,
                    afterExecutionCallId, limit);
        }

        @Override
        public List<ToolHoldRow> findHoldRowsByHarnessSession(
                String harnessSessionId, String afterExecutionCallId,
                int limit) {
            return delegate.findHoldRowsByHarnessSession(harnessSessionId,
                    afterExecutionCallId, limit);
        }

        @Override
        public boolean hasActiveByBinding(String bindingId,
                long runtimeGeneration) {
            return delegate.hasActiveByBinding(bindingId,
                    runtimeGeneration);
        }
    }

    // 【補足】findOrCreate の 1 回目だけ、事前に入れておいた古いレコード（nextRead）を返すラッパー。
    // 「読んだ時点では PROVISIONING だったが、実際は別スレッドがすでに READY にしていた」といった古い読み取り
    // （stale read）を再現し、それで再 provision しないことを確かめる。afterReady は READY 化の直後に差し込む処理。
    private static class StaleBindingRepository
            extends DelegatingBindingRepository {
        volatile RuntimeBindingRecord nextRead;
        volatile Runnable afterReady;

        StaleBindingRepository(DataSource source) {
            super(new JdbcRuntimeBindingRepository(source,
                    new AesGcmSecretProtector("test", new byte[32]),
                    () -> "binding"));
        }

        @Override
        public RuntimeBindingRecord findOrCreate(
                RuntimeProvisionRequest request) {
            RuntimeBindingRecord stale = nextRead;
            nextRead = null;
            return stale == null ? delegate.findOrCreate(request) : stale;
        }

        @Override
        public RuntimeBindingRecord compareAndSet(
                RuntimeBindingRecord expected,
                RuntimeBindingRecord replacement) {
            RuntimeBindingRecord updated = delegate.compareAndSet(expected,
                    replacement);
            Runnable hook = afterReady;
            if (updated != null && hook != null
                    && updated.getState()
                            == RuntimeBindingRecord.State.READY) {
                afterReady = null;
                hook.run();
            }
            return updated;
        }
    }

    /**
     * A managed-context binding lost with full stop evidence and one READY
     * session — the fixture shape that drives cleanupLost all the way to
     * the recoverResources leg. The "recovery" claim is released here, so a
     * service can claim it immediately against the returned record.
     *
     * 完全な停止の証拠と1つの READY セッションを持ち、失われた管理対象コンテキストのバインディング。
     * cleanupLost から recoverResources まで進めるためのフィクスチャである。ここで「recovery」の操作
     * 権を解放し、返したレコードに対してサービスがすぐ操作権を取得できるようにする。
     */
    private static RuntimeBindingRecord managedStoppedLostBinding(
            RuntimeBindingRepository bindings,
            RuntimeSessionRepository sessions, Clock clock) {
        RuntimeScope scope = new RuntimeScope("tenant-m", "workspace-m", "1",
                "/workspace", WorkspaceExecutionProfile.CAPABILITY_DIGEST,
                "session");
        RuntimeProvisionRequest request = new RuntimeProvisionRequest(scope,
                "harness-1", "test-supervisor", "storage-a");
        RuntimeBindingRecord created = bindings.findOrCreate(request);
        RuntimeBindingRecord claimed = bindings.claimOperation(
                created.getBindingId(), "recovery", Duration.ofMinutes(5));
        RuntimeProvisionSeed seed = claimed.getProvisionSeed();
        RuntimeBindingRecord ready = bindings.compareAndSet(claimed,
                claimed.withAttestation(
                        new RuntimeLease(seed.getProvisionalRuntimeId(),
                                URI.create("http://127.0.0.1:4190"),
                                seed.getToken(), seed.getLeaseId(),
                                seed.getEpoch()),
                        new RuntimeResourceHandle("test-supervisor", 1,
                                Map.of("resource", "m")),
                        clock.instant(), clock.instant()));
        RuntimeSessionRecord acquiring = bindings.admitSession(sessions,
                new RuntimeSessionRecord(
                        new RuntimeSession("harness-1", "runtime-1",
                                "bootstrap", scope),
                        ready.getBindingId(), ready.getGeneration(),
                        RuntimeSessionRecord.State.ACQUIRING, 0,
                        clock.instant()));
        sessions.compareAndSet(acquiring, acquiring.withState(
                RuntimeSessionRecord.State.READY, clock.instant()));
        RuntimeBindingRecord lost = bindings.compareAndSet(ready,
                ready.withRecoveryEvidence(
                        RuntimeRecoveryContract.evidence(ready,
                                RuntimeRecoveryEvidence.Fact.JOURNAL_LOST),
                        RuntimeRecoveryContract.evidence(ready,
                                RuntimeRecoveryEvidence.Fact.WRITERS_STOPPED),
                        clock.instant()));
        bindings.releaseOperation(lost.getBindingId(), "recovery",
                lost.getOperationGeneration());
        return lost;
    }

    /**
     * The guard every lost/ready-binding reclaim test shares: the writer
     * domain must never be re-provisioned, and the kind matches what the
     * fixtures bake into their requests.
     *
     * lost または ready のバインディングの操作権を再取得する全テストに共通の条件。
     * 書き込み側のドメインを再プロビジョニングしてはならず、種類は各フィクスチャが要求に組み込んだ
     * ものと一致する。
     */
    private abstract static class LostDomainProvisioner
            implements RuntimeProvisioner {
        @Override
        public String kind() {
            return "test-supervisor";
        }

        @Override
        public CompletionStage<RuntimeLease> provision(
                RuntimeProvisionRequest request) {
            throw new AssertionError(
                    "Lost writer domain must not be reprovisioned");
        }
    }

    /**
     * A binding repository whose recovery transactions sleep real wall-clock
     * time: the only clocks the outer backstops and step bounds obey.
     *
     * 復旧トランザクションが実時間で待機するバインディングリポジトリ。外側および段階ごとの時間制限が
     * 従うのは実時間だけである。
     */
    private static final class SlowWallRecoveryBindings
            extends DelegatingBindingRepository {
        private final long millis;

        SlowWallRecoveryBindings(RuntimeBindingRepository delegate,
                long millis) {
            super(delegate);
            this.millis = millis;
        }

        @Override
        public RuntimeBindingRecord recoverLost(
                RuntimeSessionRepository sessions,
                ToolExecutionRepository executions,
                RuntimeBindingRecord expected) {
            sleep();
            return delegate.recoverLost(sessions, executions, expected);
        }

        @Override
        public RuntimeBindingRecord finishLostRecovery(
                RuntimeSessionRepository sessions,
                ToolExecutionRepository executions,
                RuntimeBindingRecord expected) {
            sleep();
            return delegate.finishLostRecovery(sessions, executions,
                    expected);
        }

        private void sleep() {
            try {
                Thread.sleep(millis);
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
            }
        }
    }

    /**
     * A binding repository whose {@code recoverLost} advances the clock
     * first, simulating the slow recovery transactions of a loaded runner.
     * The fake-clock DataSource keeps the JDBC lease stamping on that clock.
     *
     * recoverLost が先に時計を進めるバインディングリポジトリで、負荷の高い実行環境の遅い復旧
     * トランザクションを模す。テスト用 DataSource により、JDBC のリース記録も同じ時計に従う。
     */
    private static final class SlowRecoveryBindingRepository
            extends DelegatingBindingRepository {
        private final MutableClock clock;
        private final Duration advance;

        SlowRecoveryBindingRepository(DataSource source, MutableClock clock,
                Duration advance) {
            super(new JdbcRuntimeBindingRepository(source,
                    new AesGcmSecretProtector("test", new byte[32]),
                    () -> "binding"));
            this.clock = clock;
            this.advance = advance;
        }

        @Override
        public RuntimeBindingRecord recoverLost(
                RuntimeSessionRepository sessions,
                ToolExecutionRepository executions,
                RuntimeBindingRecord expected) {
            clock.advance(advance);
            return delegate.recoverLost(sessions, executions, expected);
        }
    }

    // 【補足】テストから時刻を自由に進められる java.time.Clock。advance() で時間を進め、リースの期限切れや
    // 更新タイミングを実時間を待たずに再現する。本番コードが Clock を引数で受け取る設計なので差し替えられる。
    private static final class MutableClock extends Clock {
        private final AtomicReference<Instant> instant;

        MutableClock(Instant instant) {
            this.instant = new AtomicReference<>(instant);
        }

        void advance(Duration duration) {
            instant.updateAndGet(value -> value.plus(duration));
        }

        @Override
        public ZoneId getZone() {
            return ZoneOffset.UTC;
        }

        @Override
        public Clock withZone(ZoneId zone) {
            return this;
        }

        @Override
        public Instant instant() {
            return instant.get();
        }
    }
}
