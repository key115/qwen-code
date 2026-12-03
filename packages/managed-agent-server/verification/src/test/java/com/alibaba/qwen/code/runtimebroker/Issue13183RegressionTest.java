package com.alibaba.qwen.code.runtimebroker;

import com.alibaba.qwen.code.runtimebroker.adapter.HttpRuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.http.RuntimeBrokerHttpControllerTestFixture;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.protocol.ManagedContextProtocolTest;
import com.alibaba.qwen.code.runtimebroker.provisioning.local.LocalProcessRuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.provisioning.local.LocalProcessRuntimeProvisionerTest;
import com.alibaba.qwen.code.runtimebroker.provisioning.staticruntime.StaticRuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.security.SecretProtector;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerService;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.DisabledOnOs;
import org.junit.jupiter.api.condition.OS;

import javax.sql.DataSource;

import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneId;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashSet;
import java.util.HexFormat;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import java.util.stream.IntStream;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.junit.jupiter.api.Assumptions.assumeTrue;

// 【補足】このファイルの役割: Runtime Broker のコード監査（GitHub issue #13183）で見つかった不具合の回帰テスト集。
// 各テストの Javadoc に「指摘 N」として対象の問題が書かれている。大まかな分類:
//   1. 解放と実行受付の競合: 別プロセス（別 Broker）が同じ DB を使う場合でも、行ロック＋同一トランザクションで
//      「アクティブな実行が無いことの確認」と「解放への遷移」を一体にする（チェックと更新の間の隙間をなくす）
//   2. リース更新（renewal）専用スレッドプール: 1 つのバインディングの更新が止まっても他に波及しない。close で停止する
//   3. UNKNOWN（結果不明）の実行の観測: 一定期間（cooldown）は同じ照会結果を共有し、ワーカーへの問い合わせを抑える
//   4. v3 結果ポーリング: 指数的に間隔を広げ（backoff）、上限時間を過ぎたら UNKNOWN にする
//   5. LOST 世代の回収: 上限付きの走査を繰り返して世代全体のセッションを一度の warm で片付ける
//   6. ローカルワーカー: SIGTERM を無視するワーカーは強制終了。close と provision の競合でもプロセスを残さない
// 補助クラス（ファイル後半）: ReclaimProvisioner / NoopTransport / CountingTransport / UnknownObservationHarness 等は
// Issue13183AdversarialTest からも共有されるため package-private（static class）になっている。
/**
 * Regression coverage for the code-audit findings of issue #13183: the
 * release decision and the no-active-execution check commit in one
 * transaction, renewals run on their own pool, v3 result polling backs off,
 * UNKNOWN observations carry a cooldown, a LOST reclaim drains the whole
 * generation, and a released worker that ignores SIGTERM is destroyed forcibly.
 *
 * issue #13183 のコード監査で見つかった事項の回帰テスト。解放の決定とアクティブな実行がないこと
 * の検査を同じトランザクションでコミットすること、更新が専用プールで動くこと、v3 結果ポーリング
 * が間隔を広げること、UNKNOWN の観測に再照会の抑制期間があること、LOST の回収が世代全体を
 * ドレインすること、解放後も SIGTERM に従わないワーカーを強制終了することを確認する。
 */
@org.junit.jupiter.api.Timeout(180)
class Issue13183RegressionTest {
    // Shared with Issue13183AdversarialTest.
    // Issue13183AdversarialTest と共有する。
    static final RuntimeScope SCOPE = new RuntimeScope("tenant",
            "workspace", "generation", "/workspace", "capability",
            "workspace");
    static final RuntimeResourceHandle HANDLE =
            new RuntimeResourceHandle("test-scheduler", 1,
                    Map.of("resourceId", "runtime-resource"));
    // destroy() is a SIGTERM on POSIX and an outright kill on Windows, so
    // only POSIX has a grace window that --ignore-term can survive.
    // destroy() は POSIX では SIGTERM を送り、Windows では直ちに終了させる。そのため --ignore-term
    // を指定したワーカーが猶予期間を生き延びるのは POSIX だけである。
    static final boolean DESTROY_IS_SIGTERM = !System
            .getProperty("os.name", "")
            .toLowerCase(Locale.ROOT).contains("windows");

    /**
     * Finding 1: an admission committed between another process's snapshot
     * read and its release transition must block the release. The
     * transition takes the Session row lock admission also takes and
     * re-checks executions in the same transaction, so the gap is closed
     * for two Broker processes sharing one database.
     *
     * 指摘 1。別プロセスのスナップショット読み取りと解放遷移の間にコミットされた受付は、解放を阻止
     * する必要がある。遷移側も受付と同じセッション行をロックし、同じトランザクション内で実行を再検査
     * することで、共有データベース上の二つの Broker 間でもその間隙をなくす。
     */
    @Test
    void admissionBetweenCheckAndCasBlocksCrossProcessRelease() {
        DataSource dataSource = dataSource("race");
        JdbcRuntimeBindingRepository bindingsA = new JdbcRuntimeBindingRepository(
                dataSource, protector("race"), () -> "race-binding");
        JdbcRuntimeSessionRepository sessionsA = new JdbcRuntimeSessionRepository(
                dataSource);
        JdbcToolExecutionRepository executionsA = new JdbcToolExecutionRepository(
                dataSource);
        RuntimeRecoveryContract.Fixture fixture = new RuntimeRecoveryContract.Fixture(
                bindingsA, sessionsA, executionsA, "race");
        RuntimeBindingRecord binding = fixture.binding;
        RuntimeSessionRecord session = fixture.session;

        // Process B: a second, independent repository stack over the same
        // database. The service's synchronized(context) does not span it.
        // プロセス B は同じデータベース上に二つ目の独立したリポジトリ一式を持つ。サービスの
        // synchronized(context) はその範囲まで保護しない。
        JdbcRuntimeBindingRepository bindingsB = new JdbcRuntimeBindingRepository(
                dataSource, protector("race"));
        JdbcRuntimeSessionRepository sessionsB = new JdbcRuntimeSessionRepository(
                dataSource);
        JdbcToolExecutionRepository executionsB = new JdbcToolExecutionRepository(
                dataSource);
        RuntimeScope scope = binding.getRequest().getScope();
        String sessionId = session.getRuntimeSessionId();

        // B's snapshot, exactly as releaseSession reads it before the
        // transition.
        // releaseSession が遷移前に読むのと同じ、B のスナップショット。
        RuntimeSessionRecord expected = sessionsB.findById(scope, sessionId);
        assertEquals(RuntimeSessionRecord.State.READY, expected.getState());

        // A admits an execution in the gap.
        // この間に A が実行を受け付ける。
        ToolExecutionRecord admitted = fixture.prepare("racing");
        assertEquals(ToolExecutionRecord.State.PREPARED, admitted.getState());

        // B's transition re-checks executions under the Session row lock
        // and refuses.
        // B の遷移はセッション行をロックした状態で実行を再検査し、解放を拒否する。
        RuntimeBrokerException busy = assertThrows(RuntimeBrokerException.class,
                () -> bindingsB.beginSessionRelease(sessionsB, executionsB,
                        expected));
        assertEquals("runtime_session_busy", busy.getCode());
        assertEquals(RuntimeSessionRecord.State.READY,
                sessionsB.findById(scope, sessionId).getState());
        assertTrue(executionsB.hasActiveByRuntimeSession(
                binding.getBindingId(), binding.getGeneration(), sessionId));

        // Reverse order: once B holds RELEASING, A's admission is refused.
        // 逆の順序。B が RELEASING を保持した後は A の受付が拒否される。
        ToolExecutionRecord claimed = executionsA.claimDispatch(
                admitted.getExecutionCallId(), "dispatcher",
                Duration.ofMinutes(5));
        assertNotNull(claimed);
        ToolExecutionRecord settled = executionsA.compareAndSet(claimed,
                claimed.withResult(Map.of("executionStatus", "success"), 1,
                        Instant.now()),
                "dispatcher", claimed.getDispatchGeneration());
        assertNotNull(settled);
        RuntimeSessionRecord releasing = bindingsB.beginSessionRelease(
                sessionsB, executionsB, expected);
        assertEquals(RuntimeSessionRecord.State.RELEASING, releasing.getState());
        assertEquals(expected.getVersion() + 1, releasing.getVersion());
        RuntimeBrokerException closed = assertThrows(RuntimeBrokerException.class,
                () -> fixture.prepare("late"));
        assertEquals("runtime_admission_closed", closed.getCode());

        // A stale snapshot loses the CAS; the current RELEASING row is
        // handed back idempotently.
        // 古いスナップショットでは CAS に失敗し、現在の RELEASING 行を冪等に返す。
        assertNull(bindingsB.beginSessionRelease(sessionsB, executionsB,
                expected));
        RuntimeSessionRecord again = bindingsB.beginSessionRelease(sessionsB,
                executionsB, releasing);
        assertEquals(RuntimeSessionRecord.State.RELEASING, again.getState());
        assertEquals(releasing.getVersion(), again.getVersion());
    }

    /**
     * Dispatch lease renewals run on the dedicated renewal pool too, so one
     * stalled binding renewal does not starve them. The pool has two
     * threads, which bounds that to two simultaneous stalls and no more.
     *
     * ディスパッチリースも専用プールで更新するため、一つのバインディングの更新が止まっても処理
     * できる。プールは 2 スレッドなので、同時に停滞しうるのは 2 件までである。
     */
    @Test
    void dispatchRenewalsRunOnTheRenewalPool() throws Exception {
        AtomicReference<String> renewalThread = new AtomicReference<>();
        DataSource dataSource = dataSource("dispatch-renewal");
        DelegatingToolExecutionRepository executions =
                new DelegatingToolExecutionRepository(
                        new JdbcToolExecutionRepository(dataSource)) {
                    @Override
                    public ToolExecutionRecord renewDispatch(
                            String executionCallId, String owner,
                            long dispatchGeneration, Duration leaseDuration) {
                        renewalThread.compareAndSet(null,
                                Thread.currentThread().getName());
                        return super.renewDispatch(executionCallId, owner,
                                dispatchGeneration, leaseDuration);
                    }
                };
        CompletableFuture<Map<String, Object>> executing =
                new CompletableFuture<>();
        NoopTransport transport = new NoopTransport() {
            @Override
            public CompletionStage<Map<String, Object>> execute(
                    RuntimeLease lease, RuntimeSession session,
                    Map<String, Object> reference) {
                return executing;
            }
        };
        String runtime = "550e8400-e29b-41d4-a716-446655440399";
        RuntimeBrokerService service = new RuntimeBrokerService(
                harnessId -> CompletableFuture.completedFuture(
                        new RuntimeScope("tenant-dispatch", "workspace",
                                "generation", "/workspace", "capability",
                                "workspace")),
                new StaticRuntimeProvisioner(new RuntimeLease("instance",
                        URI.create("http://127.0.0.1:1234"), "token", // 【補足】テスト用のダミー URL
                        "lease", 1)),
                transport, new JdbcGuardBindings(new JdbcRuntimeBindingRepository(
                        dataSource, protector("dispatch-renewal"))),
                new JdbcRuntimeSessionRepository(dataSource), executions, "broker",
                Duration.ofMinutes(1), Duration.ofSeconds(3));
        try {
            service.acquire("harness", runtime, "bootstrap")
                    .toCompletableFuture().join();
            Map<String, Object> reference = Map.of("sessionId", runtime,
                    "promptId", "turn", "callId", "call", "capabilityDigest",
                    "a".repeat(64), "policyRevision", "policy",
                    "invocationId", "invocation", "argsDigest",
                    "b".repeat(64));
            ToolExecutionRecord prepared = service.prepareExecution("harness",
                    runtime, "key", reference)
                    .toCompletableFuture().join();
            // The dispatch stays in flight, so its lease renewal ticks.
            // ディスパッチは進行中のままなので、リースが定期的に更新される。
            service.startExecution("harness", runtime,
                    prepared.getExecutionCallId());
            await(() -> renewalThread.get() != null, Duration.ofSeconds(10));
            assertEquals("qwen-runtime-broker-lease-renewal",
                    renewalThread.get());
        } finally {
            executing.complete(Map.of("executionStatus", "success"));
            service.close();
        }
    }

    /**
     * close() must shut the renewal pool down, not only cancel its tasks: a
     * renewal tick cancels itself once the service is closed, but a pool's
     * threads exit only on shutdown, so a deployment that rebuilds the
     * service would otherwise leak them per instance.
     *
     * close() は更新タスクをキャンセルするだけでなく、更新プール自体を停止しなければならない。
     * サービス停止後に定期更新は自分をキャンセルするが、プールのスレッドが終了するのはシャットダウン
     * 時だけである。停止しないと、サービスを作り直すデプロイ環境でインスタンスごとにスレッドが残って
     * しまう。
     */
    @Test
    void closeStopsTheRenewalPool() throws Exception {
        Set<Long> before =
                liveThreadIds("qwen-runtime-broker-lease-renewal");
        CompletableFuture<Map<String, Object>> executing =
                new CompletableFuture<>();
        NoopTransport transport = new NoopTransport() {
            @Override
            public CompletionStage<Map<String, Object>> execute(
                    RuntimeLease lease, RuntimeSession session,
                    Map<String, Object> reference) {
                return executing;
            }
        };
        String runtime = "550e8400-e29b-41d4-a716-446655440398";
        DataSource dataSource = dataSource("renewal-pool");
        RuntimeBrokerService service = new RuntimeBrokerService(
                harnessId -> CompletableFuture.completedFuture(SCOPE),
                new StaticRuntimeProvisioner(new RuntimeLease("instance",
                        URI.create("http://127.0.0.1:1234"), "token", "lease", // 【補足】テスト用のダミー URL
                        1)),
                transport, new JdbcRuntimeBindingRepository(dataSource,
                        protector("renewal-pool")),
                new JdbcRuntimeSessionRepository(dataSource),
                new JdbcToolExecutionRepository(dataSource),
                "broker", Duration.ofMinutes(1), Duration.ofSeconds(3));
        Set<Long> started = new HashSet<>();
        try {
            service.acquire("harness", runtime, "bootstrap")
                    .toCompletableFuture().get(10, TimeUnit.SECONDS);
            Map<String, Object> reference = Map.of("sessionId", runtime,
                    "promptId", "turn", "callId", "call", "capabilityDigest",
                    "a".repeat(64), "policyRevision", "policy",
                    "invocationId", "invocation", "argsDigest",
                    "b".repeat(64));
            ToolExecutionRecord prepared = service.prepareExecution("harness",
                    runtime, "key", reference).toCompletableFuture().join();
            // The dispatch stays in flight, so its lease renewal ticks and
            // the pool has a thread to shut down.
            // ディスパッチを進行中に保つとリースの定期更新が動き、プールには停止対象のスレッドが存在する。
            service.startExecution("harness", runtime,
                    prepared.getExecutionCallId());
            await(() -> !startedThreadIds(before,
                    "qwen-runtime-broker-lease-renewal").isEmpty(),
                    Duration.ofSeconds(10));
            started.addAll(startedThreadIds(before,
                    "qwen-runtime-broker-lease-renewal"));
        } finally {
            executing.complete(Map.of("executionStatus", "success"));
            service.close();
        }
        await(() -> Thread.getAllStackTraces().keySet().stream()
                .map(Thread::threadId).noneMatch(started::contains),
                Duration.ofSeconds(10));
    }

    // 【補足】指定名のスレッドで、現在 JVM 内で生きているもののスレッド ID 集合を返す（専用プールのスレッド漏れ検査用）。
    private static Set<Long> liveThreadIds(String name) {
        Set<Long> ids = new HashSet<>();
        for (Thread thread : Thread.getAllStackTraces().keySet()) {
            if (name.equals(thread.getName())) {
                ids.add(thread.threadId());
            }
        }
        return ids;
    }

    /** The live threads with this name that were not there before. （この名前で現在稼働しており、開始時には存在しなかったスレッド。） */
    private static Set<Long> startedThreadIds(Set<Long> before, String name) {
        Set<Long> live = liveThreadIds(name);
        live.removeAll(before);
        return live;
    }

    /**
     * Medium cluster: a LOST generation with more sessions than three
     * bounded 100-row passes could drain must still be reclaimed in one
     * warm. The service loops the bounded passes under a renewed claim
     * instead of answering 503 runtime_broker_runtime_lost.
     *
     * 中規模クラスター。1 回 100 行の走査を 3 回行ってもドレインしきれない数のセッションを持つ LOST
     * 世代でも、1 回の warm で回収する。503 runtime_broker_runtime_lost を返さず、サービスが操作権を
     * 更新しながら上限付きの走査を繰り返す。
     */
    @Test
    void lostReclaimDrainsAWholeGeneration() throws Exception {
        DataSource dataSource = dataSource("reclaim");
        JdbcRuntimeBindingRepository bindings = new JdbcRuntimeBindingRepository(
                dataSource, protector("reclaim"));
        JdbcRuntimeSessionRepository sessions = new JdbcRuntimeSessionRepository(
                dataSource);
        JdbcToolExecutionRepository executions = new JdbcToolExecutionRepository(
                dataSource);

        RuntimeBindingRecord first;
        try (RuntimeBrokerService service = reclaimService(
                new ReclaimProvisioner(), bindings, sessions, executions,
                "broker-one")) {
            first = service.warm("harness").toCompletableFuture()
                    .get(10, TimeUnit.SECONDS);
            assertEquals(RuntimeBindingRecord.State.READY, first.getState());
        }
        for (int index = 0; index < 303; index++) {
            bindings.admitSession(sessions, new RuntimeSessionRecord(
                    new RuntimeSession("harness", "extra-" + index,
                            "bootstrap", first.getRequest().getScope()),
                    first.getBindingId(), first.getGeneration(),
                    RuntimeSessionRecord.State.ACQUIRING, 0, Instant.now()));
        }
        assertEquals(303, sessions.countActiveByBinding(first.getBindingId(),
                first.getGeneration()));

        try (RuntimeBrokerService service = reclaimService(
                new ReclaimProvisioner(), bindings, sessions, executions,
                "broker-two")) {
            RuntimeBindingRecord reclaimed = service.warm("harness")
                    .toCompletableFuture().get(20, TimeUnit.SECONDS);
            assertEquals(RuntimeBindingRecord.State.READY,
                    reclaimed.getState());
            assertEquals(first.getGeneration() + 1, reclaimed.getGeneration());
            assertEquals(0, sessions.countActiveByBinding(
                    first.getBindingId(), first.getGeneration()));
            assertEquals(RuntimeBindingRecord.State.RELEASED,
                    bindings.findById(first.getBindingId()).getState());
        }
    }

    /**
     * Finding 2: renewals run on their own pool, so one binding's stalled
     * renewal fences only that binding — an unrelated binding keeps
     * renewing and provisions.
     *
     * 指摘 2。更新は専用プールで行うため、あるバインディングの更新が止まってもそのバインディングだけ
     * がフェンスされる。無関係なバインディングは更新とプロビジョニングを継続する。
     */
    @Test
    void stalledRenewalDoesNotFenceUnrelatedBinding() throws Exception {
        DataSource dataSource = dataSource("scheduler");
        AtomicBoolean stall = new AtomicBoolean(true);
        CountDownLatch stallEntered = new CountDownLatch(1);
        AtomicReference<String> renewalThread = new AtomicReference<>();
        DelegatingBindingRepository bindings = new DelegatingBindingRepository(
                new JdbcRuntimeBindingRepository(dataSource,
                        protector("scheduler"))) {
            @Override
            public RuntimeBindingRecord renewOperation(String bindingId,
                    String owner, long operationGeneration,
                    Duration leaseDuration) {
                renewalThread.compareAndSet(null,
                        Thread.currentThread().getName());
                if (stall.get()) {
                    stall.set(false);
                    stallEntered.countDown();
                    try {
                        Thread.sleep(6000);
                    } catch (InterruptedException interrupted) {
                        Thread.currentThread().interrupt();
                    }
                }
                return delegate.renewOperation(bindingId, owner,
                        operationGeneration, leaseDuration);
            }
        };
        ScheduledExecutorService delayer = Executors
                .newSingleThreadScheduledExecutor();
        // Session isolation gives each Harness Session its own binding, so
        // the two warms exercise two independent claims.
        // セッションを分離すると Harness セッションごとに専用のバインディングが割り当てられるため、2
        // 回の warm が独立した 2 個の操作権を対象にする。
        RuntimeBrokerService service = new RuntimeBrokerService(
                harnessId -> CompletableFuture.completedFuture(new RuntimeScope(
                        "tenant-scheduler", "workspace", "generation",
                        "/workspace", "capability", "session")),
                new DelayedProvisioner(delayer), new NoopTransport(), bindings,
                new JdbcRuntimeSessionRepository(dataSource),
                new JdbcToolExecutionRepository(dataSource),
                "broker", Duration.ofSeconds(3), Duration.ofSeconds(3));
        try {
            // Binding one's renewal tick at T+1s parks one renewal-pool
            // thread for 6s; its own provisioning fences when its claim
            // lapses.
            // 一つ目のバインディングでは時刻 T+1 秒の定期更新が更新プールの 1 スレッドを 6 秒待機させる。
            // 操作権の失効時にそのバインディング自身のプロビジョニングがフェンスされる。
            CompletionStage<RuntimeBindingRecord> first = service.warm("one");
            assertTrue(stallEntered.await(5, TimeUnit.SECONDS),
                    "first renewal tick never entered the repository");
            assertEquals("qwen-runtime-broker-lease-renewal",
                    renewalThread.get());
            Thread.sleep(300);
            // Binding two's ticks run on the other renewal thread: its
            // claim survives until its provisioning answers at T+8s.
            // 二つ目のバインディングの定期更新はもう一方のスレッドで動き、T+8 秒にプロビジョニングが応答
            // するまで操作権が維持される。
            CompletionStage<RuntimeBindingRecord> second = service.warm("two");
            assertEquals("runtime_provision_fenced", failureCode(first));
            assertEquals(RuntimeBindingRecord.State.READY, second
                    .toCompletableFuture().get(20, TimeUnit.SECONDS)
                    .getState());
        } finally {
            service.close();
            delayer.shutdownNow();
        }
    }

    /**
     * Finding 2 (lookupOnce): sequential UNKNOWN observations inside the
     * cooldown share the one worker lookup instead of fanning through; the
     * next observation after the cooldown asks the worker again.
     *
     * 指摘 2（lookupOnce）。抑制期間内に連続する UNKNOWN の観測は、ワーカーに毎回問い合わせず 1
     * 回の照会結果を共有する。期間後の最初の観測で再び問い合わせる。
     */
    @Test
    void unknownObservationsCooldownAfterFirstLookup() throws Exception {
        try (UnknownObservationHarness harness = new UnknownObservationHarness();
                HttpClient client = HttpClient.newHttpClient()) {
            for (int index = 0; index < 3; index++) {
                assertEquals(409, observeUnknown(harness.server, client,
                        harness.prepared, harness.runtime, index)
                        .statusCode());
            }
            assertEquals(1, harness.transport.statusCalls.get(),
                    "sequential observations inside the cooldown must"
                            + " share the one worker lookup");

            harness.clock.advance(Duration.ofSeconds(2));
            assertEquals(409, observeUnknown(harness.server, client,
                    harness.prepared, harness.runtime, 3).statusCode());
            assertEquals(2, harness.transport.statusCalls.get(),
                    "the first observation past the cooldown asks the"
                            + " worker again");
        }
    }

    /**
     * A lookup that failed (the Runtime was unreachable) cools the same
     * window: hammering a worker that cannot answer changes nothing.
     *
     * Runtime に到達できず照会が失敗した場合も、同じ期間は再照会を抑制する。応答できないワーカーを
     * 繰り返し呼んでも結果は変わらない。
     */
    @Test
    void failedUnknownLookupCoolsDownLikeACompletedOne() throws Exception {
        try (UnknownObservationHarness harness = new UnknownObservationHarness();
                HttpClient client = HttpClient.newHttpClient()) {
            harness.transport.failStatus = true;
            for (int index = 0; index < 3; index++) {
                assertEquals(409, observeUnknown(harness.server, client,
                        harness.prepared, harness.runtime, index)
                        .statusCode());
            }
            assertEquals(1, harness.transport.statusCalls.get(),
                    "a failed lookup also cools sequential observations");

            harness.clock.advance(Duration.ofSeconds(2));
            assertEquals(409, observeUnknown(harness.server, client,
                    harness.prepared, harness.runtime, 3).statusCode());
            assertEquals(2, harness.transport.statusCalls.get());
        }
    }

    /**
     * An Error is not a lookup answer. The takeover path and the HTTP face
     * both refuse to downgrade one, so the cooldown must not cache one
     * either: the next observation asks the Runtime again instead of being
     * served a synthetic UNRESOLVED answer built out of the failure.
     *
     * Error は照会の応答ではない。引き継ぎ経路と HTTP 窓口はいずれも通常の失敗に読み替えないので、
     * 抑制用のキャッシュにも保存しない。次の観測は、失敗から合成した UNRESOLVED を返す代わりに
     * Runtime に再照会する。
     */
    @Test
    void anErrorDoesNotArmTheObservationCooldown() throws Exception {
        try (UnknownObservationHarness harness =
                new UnknownObservationHarness()) {
            String executionId = harness.prepared.getExecutionCallId();
            harness.transport.failStatusWithError = true;
            assertThrows(CompletionException.class, () -> harness.service
                    .observeExecution("harness", harness.runtime, executionId)
                    .toCompletableFuture().join());
            assertEquals(1, harness.transport.statusCalls.get());

            // Still inside the cooldown window: had the Error armed the
            // cache, this observation would be served from it and the worker
            // would never be asked again.
            // まだ抑制期間内である。Error がキャッシュを有効にしていたら、この観測にはキャッシュが使われ、
            // ワーカーには再照会されない。
            harness.transport.failStatusWithError = false;
            harness.service.observeExecution("harness", harness.runtime,
                    executionId).toCompletableFuture().join();
            assertEquals(2, harness.transport.statusCalls.get(),
                    "an Error must not arm the observation cooldown");
        }
    }

    /**
     * An explicit {@code reconcile=true} asks the Runtime every time, even
     * inside the automatic observation's cooldown window.
     *
     * reconcile=true の明示指定は、自動観測の再照会抑制期間内であっても毎回 Runtime に問い合わせる。
     */
    @Test
    void explicitReconcileBypassesTheCooldown() throws Exception {
        try (UnknownObservationHarness harness = new UnknownObservationHarness();
                HttpClient client = HttpClient.newHttpClient()) {
            assertEquals(409, observeUnknown(harness.server, client,
                    harness.prepared, harness.runtime, 0).statusCode());
            assertEquals(1, harness.transport.statusCalls.get());
            URI uri = harness.server.getBaseUri().resolve(
                    RuntimeBrokerHttpControllerTestFixture.ROUTE_PREFIX + "/executions/"
                            + harness.prepared.getExecutionCallId()
                            + "?requestId=explicit&harnessSessionId=harness"
                            + "&runtimeSessionId=" + harness.runtime
                            + "&reconcile=true");
            HttpResponse<String> response = client.send(
                    HttpRequest.newBuilder(uri)
                            .header("Authorization", "Bearer secret").GET()
                            .build(),
                    HttpResponse.BodyHandlers.ofString());
            assertEquals(409, response.statusCode(), response.body());
            assertEquals(2, harness.transport.statusCalls.get(),
                    "an explicit reconcile is never cooled");
        }
    }

    /**
     * A cached lookup whose own record already settled is replayed whole;
     * pairing its terminal answer with a caller's pre-settlement UNKNOWN
     * snapshot would report a settled execution as unknown.
     *
     * キャッシュ済み照会の記録がすでに確定していれば、その結果を記録ごと返す。終端の応答を呼び出し側
     * の確定前の UNKNOWN スナップショットと組み合わせると、確定済み実行を不明として報告してしまう。
     */
    @Test
    void cooledObservationNeverPairsASettledAnswerWithAStaleRecord()
            throws Exception {
        DataSource dataSource = dataSource("cooldown-settled");
        JdbcToolExecutionRepository real =
                new JdbcToolExecutionRepository(dataSource);
        StaleReadExecutions executions = new StaleReadExecutions(real);
        try (UnknownObservationHarness harness =
                new UnknownObservationHarness(dataSource, executions)) {
            String executionId = harness.prepared.getExecutionCallId();
            ToolExecutionRecord unknownSnapshot =
                    real.findByExecutionCallId(executionId);
            assertEquals(ToolExecutionRecord.State.UNKNOWN,
                    unknownSnapshot.getState());

            // Observer A's lookup settles the execution and stamps the
            // cooldown.
            // 観測者 A の照会で実行が確定し、再照会の抑制期間の開始時刻が記録される。
            harness.transport.statusResult = Map.of("state", "settled",
                    "result", Map.of("executionStatus", "success"));
            ExecutionReconciliation first = harness.service
                    .observeExecution("harness", harness.runtime, executionId)
                    .toCompletableFuture().join();
            assertEquals(ExecutionReconciliation.Outcome.RESOLVED,
                    first.getOutcome());
            assertEquals(ToolExecutionRecord.State.SETTLED,
                    first.getRecord().getState());

            // Observer B arrives inside the cooldown holding its
            // pre-settlement snapshot. No repository can produce that pair:
            // both backends refuse a CAS whose expectation is terminal and
            // always bump the version, so a settled record outranks any
            // snapshot taken before it settled and the version comparison
            // below already prefers the cache. B's snapshot is stamped with
            // the settled record's own version to pin the explicit
            // settled-cache branch anyway - it is what still holds the
            // invariant if that comparison is ever narrowed.
            // 観測者 B は抑制期間中に確定前のスナップショットを持って来る。実際にはどちらのリポジトリでも
            // ここで想定する組み合わせは生じない。どちらも期待値が終端状態の CAS を拒否し、常にバージョン
            // を上げるため、確定済み記録は確定前のどのスナップショットよりも新しく、下のバージョン比較だけ
            // でキャッシュが選ばれる。それでも確定済みキャッシュを扱う明示的な分岐を検証するため、B
            // のスナップショットには確定済み記録と同じバージョンを付ける。比較条件が将来狭められても不変
            // 条件を守るのはこの分岐である。
            ExecutionReconciliation second;
            executions.stale = unknownSnapshot.withVersion(
                    first.getRecord().getVersion());
            try {
                second = harness.service
                        .observeExecution("harness", harness.runtime,
                                executionId)
                        .toCompletableFuture().join();
            } finally {
                executions.stale = null;
            }
            assertEquals(ToolExecutionRecord.State.SETTLED,
                    second.getRecord().getState(),
                    "a settled answer must never ride a stale UNKNOWN record");
            assertEquals("success",
                    second.getRecord().getResult().get("executionStatus"));
        }
    }

    /**
     * While the cached record is still UNKNOWN, the replay serves the
     * fresher of the caller's snapshot and the lookup's own re-read — a
     * cancel landing between them must stay visible.
     *
     * キャッシュ上の記録がまだ UNKNOWN の場合、呼び出し側のスナップショットと、照会が読み直した記録
     * のうち新しい方を返す。その間に入ったキャンセルを見失ってはならない。
     */
    @Test
    void cooledObservationServesTheFresherUnknownRecord() throws Exception {
        DataSource dataSource = dataSource("cooldown-fresher");
        JdbcToolExecutionRepository real =
                new JdbcToolExecutionRepository(dataSource);
        StaleReadExecutions executions = new StaleReadExecutions(real);
        try (UnknownObservationHarness harness =
                new UnknownObservationHarness(dataSource, executions)) {
            String executionId = harness.prepared.getExecutionCallId();
            // B's snapshot predates the cancel.
            // B のスナップショットはキャンセルより前のものである。
            ToolExecutionRecord preCancel =
                    real.findByExecutionCallId(executionId);
            assertTrue(!preCancel.isCancelRequested());
            ToolExecutionRecord cancelled = real.requestCancel(executionId,
                    preCancel.getVersion());
            assertNotNull(cancelled);
            assertTrue(cancelled.isCancelRequested());

            // A observes; the lookup's re-read carries the cancel.
            // A が観測し、照会が読み直した記録にはキャンセルが反映される。
            ExecutionReconciliation first = harness.service
                    .observeExecution("harness", harness.runtime, executionId)
                    .toCompletableFuture().join();
            assertEquals(ExecutionReconciliation.Outcome.UNRESOLVED,
                    first.getOutcome());
            assertTrue(first.getRecord().isCancelRequested());

            // B arrives inside the cooldown holding the pre-cancel snapshot.
            // B は抑制期間中にキャンセル前のスナップショットを持って到着する。
            ExecutionReconciliation second;
            executions.stale = preCancel;
            try {
                second = harness.service
                        .observeExecution("harness", harness.runtime,
                                executionId)
                        .toCompletableFuture().join();
            } finally {
                executions.stale = null;
            }
            assertTrue(second.getRecord().isCancelRequested(),
                    "the fresher of the two UNKNOWN records must be served");
            assertEquals(cancelled.getVersion(),
                    second.getRecord().getVersion());
        }
    }

    /**
     * The other arm of the same rule: a cancel that lands after the cached
     * lookup makes the caller's own re-read the fresher UNKNOWN record, so
     * the replay must serve that record with the cached worker answer
     * instead of serving the cache's older record.
     *
     * 同じ規則の逆の場合。キャッシュ済みの照会より後でキャンセルが入ると、呼び出し側が読み直した
     * UNKNOWN 記録の方が新しくなる。キャッシュの古い記録ではなく、新しい記録とキャッシュしたワーカー
     * 応答を組み合わせて返す必要がある。
     */
    @Test
    void cooledObservationServesACancelThatLandsAfterTheCachedLookup()
            throws Exception {
        DataSource dataSource = dataSource("cooldown-late-cancel");
        JdbcToolExecutionRepository real =
                new JdbcToolExecutionRepository(dataSource);
        StaleReadExecutions executions = new StaleReadExecutions(real);
        try (UnknownObservationHarness harness =
                new UnknownObservationHarness(dataSource, executions)) {
            String executionId = harness.prepared.getExecutionCallId();
            // A observes first; the cached record carries no cancel.
            // A が先に観測する。キャッシュした記録にはキャンセルがない。
            ExecutionReconciliation first = harness.service
                    .observeExecution("harness", harness.runtime, executionId)
                    .toCompletableFuture().join();
            assertEquals(ExecutionReconciliation.Outcome.UNRESOLVED,
                    first.getOutcome());
            assertTrue(!first.getRecord().isCancelRequested());

            // The cancel lands inside the cooldown, after that lookup. It
            // keeps the record UNKNOWN, so the replay cannot take the
            // settled-cache branch.
            // その照会より後の抑制期間中にキャンセルが届く。記録は UNKNOWN のままなので、
            // 確定済みキャッシュの分岐には入れない。
            ToolExecutionRecord current =
                    real.findByExecutionCallId(executionId);
            ToolExecutionRecord cancelled = real.requestCancel(executionId,
                    current.getVersion());
            assertNotNull(cancelled);
            assertTrue(cancelled.isCancelRequested());
            assertEquals(ToolExecutionRecord.State.UNKNOWN,
                    cancelled.getState());

            // B observes with nothing injected: its own re-read is the
            // fresher record and must win over the cache.
            // B はテスト用の割り込みを入れずに観測する。B 自身が読み直した記録の方が新しく、キャッシュより
            // 優先される必要がある。
            ExecutionReconciliation second = harness.service
                    .observeExecution("harness", harness.runtime, executionId)
                    .toCompletableFuture().join();
            assertEquals(ExecutionReconciliation.Outcome.UNRESOLVED,
                    second.getOutcome(),
                    "the cached worker answer is still the answer");
            assertTrue(second.getRecord().isCancelRequested(),
                    "a cancel after the cached lookup must stay visible");
            assertEquals(cancelled.getVersion(),
                    second.getRecord().getVersion());
        }
    }

    /** Serves one pre-settlement snapshot to the next reader. （次の読み取り元に確定前のスナップショットを一つ返す。） */
    private static final class StaleReadExecutions
            extends DelegatingToolExecutionRepository {
        private volatile ToolExecutionRecord stale;

        StaleReadExecutions(ToolExecutionRepository delegate) {
            super(delegate);
        }

        @Override
        public ToolExecutionRecord findByExecutionCallId(
                String executionCallId) {
            ToolExecutionRecord snapshot = stale;
            return snapshot != null ? snapshot
                    : super.findByExecutionCallId(executionCallId);
        }
    }

    /**
     * The JDBC transactional admission guards require the raw JDBC execution
     * repository on the same DataSource, so a read-instrumenting double handed
     * to the service is unwrapped back to its JDBC delegate for those calls.
     * The service's own reads still go through the double.
     *
     * JDBC トランザクションの受付ガードは同じ DataSource の素の JDBC 実行リポジトリを必要とする。
     * そこで、読み取りを観測するテストダブルをサービスに渡しても、これらの呼び出しでは内部の JDBC
     * 委譲先を取り出して使う。サービス自身の読み取りは引き続きテストダブルを通る。
     */
    private static ToolExecutionRepository jdbcExecutions(
            ToolExecutionRepository executions) {
        ToolExecutionRepository current = executions;
        while (current instanceof DelegatingToolExecutionRepository delegating) {
            current = delegating.delegate;
        }
        return current;
    }

    /** Unwraps read-instrumenting execution doubles for the JDBC guards.
     * JDBC のガード用に、読み取りを観測する実行リポジトリのテストダブルから委譲先を取り出す。
     */
    private static final class JdbcGuardBindings extends DelegatingBindingRepository {
        JdbcGuardBindings(RuntimeBindingRepository delegate) {
            super(delegate);
        }

        @Override
        public ToolExecutionRecord admitExecution(RuntimeSessionRepository sessions,
                ToolExecutionRepository executions, ToolExecutionRecord candidate) {
            return delegate.admitExecution(sessions, jdbcExecutions(executions),
                    candidate);
        }

        @Override
        public ToolExecutionRecord authorizeDispatch(RuntimeSessionRepository sessions,
                ToolExecutionRepository executions, ToolExecutionRecord expected,
                String owner, long generation) {
            return delegate.authorizeDispatch(sessions, jdbcExecutions(executions),
                    expected, owner, generation);
        }

        @Override
        public RuntimeBindingRecord recoverLost(RuntimeSessionRepository sessions,
                ToolExecutionRepository executions, RuntimeBindingRecord expected) {
            return delegate.recoverLost(sessions, jdbcExecutions(executions),
                    expected);
        }

        @Override
        public RuntimeBindingRecord finishLostRecovery(RuntimeSessionRepository sessions,
                ToolExecutionRepository executions, RuntimeBindingRecord expected) {
            return delegate.finishLostRecovery(sessions, jdbcExecutions(executions),
                    expected);
        }

        @Override
        public RuntimeSessionRecord beginSessionRelease(RuntimeSessionRepository sessions,
                ToolExecutionRepository executions, RuntimeSessionRecord expected) {
            return delegate.beginSessionRelease(sessions, jdbcExecutions(executions),
                    expected);
        }

        @Override
        public RuntimeSessionRecord completeStoppedSessionRelease(
                RuntimeSessionRepository sessions, ToolExecutionRepository executions,
                RuntimeSessionRecord expected, RuntimeBindingRecord claim) {
            return delegate.completeStoppedSessionRelease(sessions,
                    jdbcExecutions(executions), expected, claim);
        }
    }

    /**
     * The cooldown is scoped per execution: a second UNKNOWN execution in
     * the same session is asked of the worker on its own first observation.
     *
     * 抑制期間は実行ごとに適用される。同じセッションでも別の UNKNOWN 実行なら、最初に観測した時点で
     * ワーカーに問い合わせる。
     */
    @Test
    void cooldownIsScopedPerExecution() throws Exception {
        try (UnknownObservationHarness harness = new UnknownObservationHarness();
                HttpClient client = HttpClient.newHttpClient()) {
            ToolExecutionRecord second = harness.prepareUnknown("key-2");
            assertEquals(409, observeUnknown(harness.server, client,
                    harness.prepared, harness.runtime, 0).statusCode());
            assertEquals(1, harness.transport.statusCalls.get());
            // A different execution is not covered by the first one's
            // cooldown.
            // 最初の実行の抑制期間は他の実行に適用しない。
            assertEquals(409, observeUnknown(harness.server, client, second,
                    harness.runtime, 1).statusCode());
            assertEquals(2, harness.transport.statusCalls.get(),
                    "each execution's first observation asks the worker");
            // The first execution is still cooled.
            // 最初の実行は引き続き再照会の抑制期間内である。
            assertEquals(409, observeUnknown(harness.server, client,
                    harness.prepared, harness.runtime, 2).statusCode());
            assertEquals(2, harness.transport.statusCalls.get());
        }
    }

    /**
     * The service's release path must reach the atomic transition: an
     * execution another process admits after the service's own pre-check
     * still blocks the release (issue #13183 item 1 through the service).
     *
     * サービスの解放経路はアトミックな遷移に達する必要がある。他のプロセスがサービス自身の事前検査
     * 後に受け付けた実行も、解放を妨げなければならない（issue #13183 項目 1 のサービス経由の検証）。
     */
    @Test
    void serviceReleaseRejectsARacingCrossProcessAdmission() throws Exception {
        DataSource dataSource = dataSource("wiring");
        JdbcRuntimeSessionRepository sessions = new JdbcRuntimeSessionRepository(
                dataSource);
        JdbcToolExecutionRepository executions = new JdbcToolExecutionRepository(
                dataSource);
        // The second Broker process's stack, sharing the database.
        // 同じデータベースを共有する、二つ目の Broker プロセスのリポジトリ一式。
        JdbcRuntimeBindingRepository bindingsB =
                new JdbcRuntimeBindingRepository(dataSource,
                        protector("wiring"));
        JdbcRuntimeSessionRepository sessionsB =
                new JdbcRuntimeSessionRepository(dataSource);
        JdbcToolExecutionRepository executionsB =
                new JdbcToolExecutionRepository(dataSource);
        DelegatingBindingRepository bindings = new DelegatingBindingRepository(
                new JdbcRuntimeBindingRepository(dataSource,
                        protector("wiring"))) {
            @Override
            public RuntimeSessionRecord beginSessionRelease(
                    RuntimeSessionRepository sessionsArg,
                    ToolExecutionRepository executionsArg,
                    RuntimeSessionRecord expected) {
                // The racing admission lands after the service's pre-check,
                // committed by the other process before this transition's
                // in-transaction re-check reads.
                // 競合する受付はサービスの事前検査より後に起き、遷移側がトランザクション内で再検査する前に別
                // プロセスでコミットされる。
                bindingsB.admitExecution(sessionsB, executionsB,
                        ToolExecutionRecord.prepared("racing-execution",
                                "racing-key", expected.getBindingId(),
                                expected.getRuntimeGeneration(), "harness",
                                expected.getRuntimeSessionId(), "turn",
                                "call", "digest",
                                Map.of("sessionId",
                                        expected.getRuntimeSessionId(),
                                        "promptId", "turn", "callId", "call",
                                        "argsDigest", "digest")));
                return super.beginSessionRelease(sessionsArg, executionsArg,
                        expected);
            }
        };
        RuntimeBrokerService service = new RuntimeBrokerService(
                harnessId -> CompletableFuture.completedFuture(SCOPE),
                new StaticRuntimeProvisioner(new RuntimeLease("instance",
                        URI.create("http://127.0.0.1:1234"), "token", "lease", // 【補足】テスト用のダミー URL
                        1)),
                new NoopTransport(), bindings, sessions, executions,
                "broker", Duration.ofMinutes(1), Duration.ofMinutes(1));
        try {
            service.acquire("harness", "wiring-session", "bootstrap")
                    .toCompletableFuture().get(10, TimeUnit.SECONDS);
            CompletionException failure = assertThrows(
                    CompletionException.class,
                    () -> service.release("harness", "wiring-session")
                            .toCompletableFuture().join());
            assertTrue(failure.getCause() instanceof RuntimeBrokerException);
            assertEquals("runtime_session_busy",
                    ((RuntimeBrokerException) failure.getCause()).getCode());
            RuntimeSessionRecord after = sessions.findById(SCOPE,
                    "wiring-session");
            assertEquals(RuntimeSessionRecord.State.READY, after.getState(),
                    "the racing admission must keep the session READY");
            assertTrue(executions.hasActiveByRuntimeSession(
                    after.getBindingId(), after.getRuntimeGeneration(),
                    "wiring-session"));
            // The refused release must leave the session's release path
            // usable: a retry re-runs the transition and answers the same
            // 409 instead of replaying a half-set release slot.
            // 解放が拒否された後も、そのセッションで再び解放を試せるようにする。再試行は半端に設定された
            // 解放枠を再生せず、遷移処理をやり直して同じ 409 を返す。
            CompletionException retry = assertThrows(
                    CompletionException.class,
                    () -> service.release("harness", "wiring-session")
                            .toCompletableFuture().join());
            assertTrue(retry.getCause() instanceof RuntimeBrokerException);
            assertEquals("runtime_session_busy",
                    ((RuntimeBrokerException) retry.getCause()).getCode());
        } finally {
            service.close();
        }
    }

    // 【補足】（下の Javadoc の訳）既に RELEASING として保存されたセッション行（修正前のバージョンの Broker が、
    // ガードの無い「確認してから実行」で受付を通してしまい、その後ワーカー解放にも失敗した場合に残る状態）は、
    // 実行中の処理が残っている間は解放を完了してはならない。再入時は保護付きの遷移を通らない近道になるため、
    // 実行リポジトリに直接問い合わせる必要がある。アクティブな実行がなくなれば、再試行は冪等に完了する。
    /**
     * A Session row already persisted as RELEASING — what a pre-fix peer
     * leaves behind when its unguarded check-then-act let an admission in
     * and its worker release then failed — must not complete its release
     * over a live execution: the re-entry short-circuits the guarded
     * transition, so it has to ask the execution repository itself. The
     * retry stays idempotent once nothing active is left.
     */
    @Test
    void releaseRetryOverAPersistedReleasingRowRefusesALiveExecution()
            throws Exception {
        DataSource dataSource = dataSource("release-retry");
        JdbcRuntimeBindingRepository bindings =
                new JdbcRuntimeBindingRepository(dataSource,
                        protector("release-retry"));
        JdbcRuntimeSessionRepository sessions =
                new JdbcRuntimeSessionRepository(dataSource);
        JdbcToolExecutionRepository executions =
                new JdbcToolExecutionRepository(dataSource);
        AtomicInteger releaseCalls = new AtomicInteger();
        RuntimeTransport transport = new NoopTransport() {
            @Override
            public CompletionStage<Boolean> release(RuntimeLease lease,
                    RuntimeSession session) {
                releaseCalls.incrementAndGet();
                return CompletableFuture.completedFuture(true);
            }
        };
        RuntimeBrokerService service = new RuntimeBrokerService(
                harnessId -> CompletableFuture.completedFuture(SCOPE),
                new StaticRuntimeProvisioner(new RuntimeLease("instance",
                        URI.create("http://127.0.0.1:1234"), "token", "lease", // 【補足】テスト用のダミー URL
                        1)),
                transport, bindings, sessions, executions, "broker",
                Duration.ofMinutes(1), Duration.ofMinutes(1));
        try {
            service.acquire("harness", "releasing-session", "bootstrap")
                    .toCompletableFuture().get(10, TimeUnit.SECONDS);
            RuntimeSessionRecord ready = sessions.findById(SCOPE,
                    "releasing-session");
            bindings.admitExecution(sessions, executions,
                    ToolExecutionRecord.prepared("live-execution", "live-key",
                            ready.getBindingId(), ready.getRuntimeGeneration(),
                            "harness", ready.getRuntimeSessionId(), "turn",
                            "call", "digest",
                            Map.of("sessionId", ready.getRuntimeSessionId(),
                                    "promptId", "turn", "callId", "call",
                                    "argsDigest", "digest")));
            // The row an older peer persisted before its release failed.
            // 古い実装の相手が、自身の解放に失敗する前に永続化した行。
            RuntimeSessionRecord releasing = sessions.compareAndSet(ready,
                    ready.withState(RuntimeSessionRecord.State.RELEASING,
                            Instant.now()));
            assertEquals(RuntimeSessionRecord.State.RELEASING,
                    releasing.getState());

            CompletionException failure = assertThrows(
                    CompletionException.class,
                    () -> service.release("harness", "releasing-session")
                            .toCompletableFuture().join());
            assertTrue(failure.getCause() instanceof RuntimeBrokerException);
            assertEquals("runtime_session_busy",
                    ((RuntimeBrokerException) failure.getCause()).getCode());
            assertEquals(RuntimeSessionRecord.State.RELEASING,
                    sessions.findById(SCOPE, "releasing-session").getState());
            assertEquals(0, releaseCalls.get(),
                    "the worker must not be released over a live execution");

            // With nothing active left, the same retry completes. Cancelling
            // a never-dispatched execution settles it at once.
            // アクティブな実行がなくなれば同じ再試行は完了する。一度もディスパッチしていない実行は
            // キャンセルすると即座に確定する。
            ToolExecutionRecord live = executions.findByExecutionCallId(
                    "live-execution");
            assertNotNull(executions.requestCancel("live-execution",
                    live.getVersion()));
            assertEquals(Boolean.TRUE, service.release("harness",
                    "releasing-session").toCompletableFuture().join());
            assertEquals(1, releaseCalls.get());
            assertEquals(RuntimeSessionRecord.State.RELEASED,
                    sessions.findById(SCOPE, "releasing-session").getState());
        } finally {
            service.close();
        }
    }

    /**
     * Finding 2 (v3 polling): result polling backs off exponentially from
     * 100ms instead of pinning two repository reads and one worker call at
     * 10/s for the whole window. Gaps are bounded both ways: the doubling
     * is the backoff, the upper bounds keep early polls prompt. The cap
     * itself is pinned deterministically below, so this test does not have
     * to wait for it.
     *
     * 指摘 2（v3 ポーリング）。結果のポーリング間隔は 100 ms を起点に指数的に広げ、期間全体で
     * リポジトリ読み取り 2 回とワーカー呼び出し 1 回を毎秒 10 セットに固定しない。間隔の上下限を検証
     * する。倍増で間隔を広げる一方、初期の照会は上限によって速やかに行える。最終的な上限そのものは下
     * で計算値から検証するため、ここで実時間を待つ必要はない。
     */
    @Test
    void v3ResultPollingBacksOff() throws Exception {
        V3Transport transport = new V3Transport();
        try (RuntimeBrokerService service = v3Service(transport,
                Duration.ofMinutes(30))) {
            startV3Execution(service);
            await(() -> transport.statusV3Nanos.size() >= 4,
                    Duration.ofSeconds(10));
            List<Long> times = transport.statusV3Nanos;
            long firstGap = times.get(1) - times.get(0);
            long secondGap = times.get(2) - times.get(1);
            long thirdGap = times.get(3) - times.get(2);
            assertTrue(firstGap >= Duration.ofMillis(90).toNanos(),
                    "first retry must double from 100ms: " + firstGap);
            assertTrue(firstGap < Duration.ofSeconds(1).toNanos(),
                    "first retry must stay prompt: " + firstGap);
            assertTrue(secondGap >= Duration.ofMillis(190).toNanos(),
                    "second retry must double: " + secondGap);
            assertTrue(secondGap < Duration.ofSeconds(2).toNanos(),
                    "second retry must stay prompt: " + secondGap);
            assertTrue(thirdGap >= Duration.ofMillis(390).toNanos(),
                    "third retry must double again: " + thirdGap);
            assertTrue(thirdGap < Duration.ofSeconds(3).toNanos(),
                    "third retry must stay prompt: " + thirdGap);
        }
    }

    /**
     * The backoff's exact schedule, including the cap: doubling from 100ms
     * and stopping at 2s, so a finished result is never picked up later
     * than the cap allows. Asserted on the computation rather than on the
     * wall clock, which cannot resolve a 2s cap from a 2.5s one without
     * depending on scheduler jitter. The tail is pinned by equality rather
     * than by bounds: an in-bounds schedule that dipped back to 100ms on
     * every other attempt would restore the 10/s polling the backoff exists
     * to remove, and only an exact cap catches it — as does an unclamped
     * shift, which wraps negative at attempt 57.
     *
     * 上限を含む正確な再試行間隔。100 ms から倍増して 2 秒に達したら固定し、完了結果の検出が上限以上
     * に遅れないようにする。実時間ではスケジューラーの揺れに左右され、2 秒と 2.5 秒の上限を区別でき
     * ないので、計算結果を検証する。上限到達後は範囲でなく完全一致を要求する。1 回おきに 100 ms
     * に戻る値も範囲内だが、それでは抑えたい毎秒 10 回のポーリングに戻ってしまう。
     * 上限との完全一致ならこれも、上限を設けずシフトして 57 回目に負に回り込む場合も検出できる。
     */
    @Test
    void v3ResultPollingDelayDoublesToTheCap() {
        assertEquals(List.of(100L, 200L, 400L, 800L, 1600L, 2000L, 2000L,
                        2000L),
                IntStream.rangeClosed(0, 7)
                        .mapToObj(com.alibaba.qwen.code.runtimebroker.service.BrokerServiceTestAccess::pollDelay)
                        .toList());
        // The window has a floor but no ceiling, so the attempt count is
        // unbounded; past the ramp every attempt must sit at the cap.
        // 期間には下限だけがあり上限がないため、試行回数に上限はない。間隔が増加し終われば、それ以降の
        // すべての試行で同じ上限値を維持する。
        IntStream.rangeClosed(8, 100_000).forEach(attempt -> assertEquals(
                2_000L, com.alibaba.qwen.code.runtimebroker.service.BrokerServiceTestAccess.pollDelay(attempt),
                "the backoff left the cap at attempt " + attempt));
    }

    /**
     * The configured window bounds the polling: once it lapses, the
     * dispatch's result watch ends and the execution flips to UNKNOWN
     * instead of polling for the default half hour.
     *
     * ポーリングには設定済み期間の上限を適用する。期限を過ぎるとディスパッチの結果監視を終了し、
     * 既定の 30 分間ポーリングを続けず、実行を UNKNOWN にする。
     */
    @Test
    void v3ResultWindowBoundsThePolling() throws Exception {
        V3Transport transport = new V3Transport();
        try (RuntimeBrokerService service = v3Service(transport,
                RuntimeBrokerService.MIN_V3_RESULT_WINDOW)) {
            ToolExecutionRecord prepared = startV3Execution(service);
            await(() -> {
                ToolExecutionRecord current = service.getExecution("harness",
                        "runtime", prepared.getExecutionCallId())
                        .toCompletableFuture().join();
                return current.getState() == ToolExecutionRecord.State.UNKNOWN;
            }, Duration.ofSeconds(10));
        }
    }

    /**
     * The window is validated against a floor: a sub-second window would
     * silently degrade every v3 execution to UNKNOWN, so construction
     * refuses it. In managed-agent-server a suffix-less override binds as
     * seconds, so the floor no longer catches a stale milliseconds-style
     * override there.
     *
     * 期間には下限を設ける。1 秒未満ではすべての v3 実行が気付かないうちに UNKNOWN になってしまう
     * ため、構築時に拒否する。managed-agent-server の単位なし上書き値は秒として解釈されるので、
     * 古いミリ秒指定のつもりで入力した値はこの下限では検出できない。
     */
    @Test
    void v3ResultWindowBelowTheFloorIsRefused() {
        assertThrows(IllegalArgumentException.class,
                () -> v3Service(new V3Transport(), Duration.ofMillis(30)));
    }

    /**
     * Medium cluster: a released worker that ignores SIGTERM is destroyed
     * forcibly after the grace window instead of leaking. POSIX-only: on
     * Windows destroy() terminates outright, so {@code --ignore-term}
     * cannot wedge a worker and the escalation is unobservable.
     *
     * 中規模クラスター。解放後にも SIGTERM に応じないワーカーは、放置せず猶予期間後に強制終了する。
     * POSIX 専用で、Windows の destroy() は直ちに終了させるため、--ignore-term でワーカーを停止不能
     * にすることはできず、強制停止への切り替えも観測できない。
     */
    @Test
    @DisabledOnOs(OS.WINDOWS)
    void releaseEscalatesToForcibleDestroyWhenWorkerIgnoresSigterm()
            throws Exception {
        LocalProcessRuntimeProvisionerTest.requireNode();
        Set<Long> before = ProcessTrees.childPids();
        Path script = Path.of("src/test/resources/fake-attestation-worker.mjs")
                .toAbsolutePath();
        try (LocalProcessRuntimeProvisioner provisioner =
                new LocalProcessRuntimeProvisioner(
                        List.of("node", script.toString(), "--ignore-term"),
                        Path.of(".").toAbsolutePath(),
                        new HttpRuntimeTransport())) {
            RuntimeLease lease = provisioner.provision(
                    ManagedContextProtocolTest.request(),
                    ManagedContextProtocolTest.seed()).toCompletableFuture()
                    .get(10, TimeUnit.SECONDS);
            long worker = ProcessTrees.childPids().stream()
                    .filter(pid -> !before.contains(pid)).findFirst()
                    .orElseThrow(() -> new AssertionError("no worker child"));
            assertTrue(ProcessHandle.of(worker).orElseThrow().isAlive());
            provisioner.release(ManagedContextProtocolTest.request(), lease)
                    .toCompletableFuture().get(5, TimeUnit.SECONDS);
            await(() -> ProcessHandle.of(worker).map(process -> !process.isAlive())
                    .orElse(true), Duration.ofSeconds(10));
        }
    }

    /**
     * The same escalation runs from close() (a wedged worker that was never
     * released), not only from release(). POSIX-only, like the release arm
     * above: Windows has no SIGTERM for {@code --ignore-term} to swallow.
     *
     * release() だけでなく、まだ解放されていない応答不能のワーカーに対する close() からも同じ段階的
     * な停止処理が動く。上の解放ケースと同じく POSIX 専用で、Windows には --ignore-term
     * で無視できる SIGTERM がない。
     */
    @Test
    @DisabledOnOs(OS.WINDOWS)
    void closeEscalatesToForcibleDestroyWhenWorkerIgnoresSigterm()
            throws Exception {
        LocalProcessRuntimeProvisionerTest.requireNode();
        Set<Long> before = ProcessTrees.childPids();
        Path script = Path.of("src/test/resources/fake-attestation-worker.mjs")
                .toAbsolutePath();
        LocalProcessRuntimeProvisioner provisioner =
                new LocalProcessRuntimeProvisioner(
                        List.of("node", script.toString(), "--ignore-term"),
                        Path.of(".").toAbsolutePath(),
                        new HttpRuntimeTransport());
        provisioner.provision(ManagedContextProtocolTest.request(),
                ManagedContextProtocolTest.seed()).toCompletableFuture()
                .get(10, TimeUnit.SECONDS);
        long worker = ProcessTrees.childPids().stream()
                .filter(pid -> !before.contains(pid)).findFirst()
                .orElseThrow(() -> new AssertionError("no worker child"));
        provisioner.close();
        await(() -> ProcessHandle.of(worker).map(process -> !process.isAlive())
                .orElse(true), Duration.ofSeconds(10));
    }

    /**
     * Provisions a wedged worker, races provisions of {@code racing} against
     * close(), and returns the guard error one of them hit — null when the
     * race never reached the guard. The lingering-children check lives here
     * because it is the platform-independent half of the invariant.
     *
     * 応答不能のワーカーをプロビジョニングし、racing を対象とするプロビジョニングと close()
     * を競合させ、いずれかが受けたガードのエラーを返す。ガードまで競合しなければ null。
     * 子プロセスが残っていないことはプラットフォーム共通の不変条件なので、ここで検証する。
     */
    private static RuntimeBrokerException raceProvisionsAgainstClose(
            RuntimeProvisionRequest racing,
            java.util.function.IntFunction<RuntimeProvisionSeed> racingSeeds)
            throws Exception {
        LocalProcessRuntimeProvisionerTest.requireNode();
        Set<Long> before = ProcessTrees.childPids();
        Path script = Path.of("src/test/resources/fake-attestation-worker.mjs")
                .toAbsolutePath();
        LocalProcessRuntimeProvisioner provisioner =
                new LocalProcessRuntimeProvisioner(
                        List.of("node", script.toString(), "--ignore-term"),
                        Path.of(".").toAbsolutePath(),
                        new HttpRuntimeTransport());
        // A plain (non-managed) request keeps the wedge provision's own
        // startup path out of the way.
        // 応答不能なワーカーのプロビジョニング独自の起動処理が干渉しないよう、通常の非 Managed
        // 要求を使う。
        RuntimeProvisionRequest plain = raceRequest();
        try {
            // A wedged worker stretches close()'s grace window, so the race
            // window is seconds wide instead of nanoseconds.
            // 応答不能のワーカーによって close() の猶予期間が長くなり、競合を観測できる時間がナノ秒単位
            // から秒単位になる。
            provisioner.provision(plain, ManagedContextProtocolTest.seed())
                    .toCompletableFuture().get(10, TimeUnit.SECONDS);
            Thread closer = new Thread(provisioner::close, "closer");
            closer.start();
            RuntimeBrokerException refused = null;
            Instant giveUp = Instant.now().plusSeconds(10);
            int attempt = 0;
            while (refused == null && closer.isAlive()
                    && Instant.now().isBefore(giveUp)) {
                try {
                    provisioner.provision(racing, racingSeeds.apply(attempt++))
                            .toCompletableFuture().join();
                } catch (CompletionException failure) {
                    // Match the guard's exact message; a worker killed
                    // mid-handshake reports "closed before ready".
                    // ガードのメッセージに完全一致することを確認する。ハンドシェイク中に終了したワーカーは
                    // 「closed before ready」と報告する。
                    if (failure.getCause() instanceof RuntimeBrokerException broker
                            && "Managed Runtime provisioner is closed."
                                    .equals(broker.getMessage())) {
                        refused = broker;
                    }
                } catch (java.util.concurrent.RejectedExecutionException
                        poolShutDown) {
                    break;
                }
                Thread.sleep(20);
            }
            closer.join(TimeUnit.SECONDS.toMillis(15));
            assertFalse(closer.isAlive(),
                    "close() never finished, so the lingering-children check"
                            + " below would measure a live teardown");
            // Killed children linger as zombies until the JVM reaper runs, so
            // wait them out rather than snapshot once.
            // 終了した子プロセスは JVM の回収処理が動くまでゾンビとして残る。1 回のスナップショットで判断
            // せず回収を待つ。
            await(() -> {
                Set<Long> lingering = ProcessTrees.childPids();
                lingering.removeAll(before);
                lingering.removeIf(pid -> ProcessHandle.of(pid)
                        .map(process -> !process.isAlive()).orElse(true));
                return lingering.isEmpty();
            }, Duration.ofSeconds(10));
            return refused;
        } finally {
            // A throw anywhere above must not leave the wedged worker
            // alive for the rest of the surefire JVM.
            // 上のどこで例外が出ても、応答不能のワーカーが Surefire の JVM の残りの実行期間ずっと生き残る
            // ことがないようにする。
            provisioner.close();
        }
    }

    /** The plain request the race fixture provisions with. （競合テストのフィクスチャがプロビジョニングに使う通常の要求。） */
    private static RuntimeProvisionRequest raceRequest() {
        return new RuntimeProvisionRequest(
                new RuntimeScope("tenant-race", "workspace", "1", "/workspace",
                        "sha256:" + "a".repeat(64), "workspace"),
                null, "local-process");
    }

    private static RuntimeProvisionSeed raceSeed(int attempt) {
        return RuntimeProvisionSeed.create("racing-" + attempt, 1);
    }

    /**
     * A provision racing close() leaves no worker behind, whichever way the
     * race resolves: refused by the terminated guard, or spawned before it
     * and then torn down with the rest. Spawn-and-register atomicity is
     * structural rather than observable: start() spawns and adds to
     * {@code starting} inside the {@code lifecycle} lock that
     * {@code terminateAll()} also holds, so no teardown snapshot can fall
     * between the two, and nothing outside that lock can interleave there.
     *
     * プロビジョニングと close() が競合しても、終了済みのガードに拒否される場合と、その前に生成され
     * て他とともに後始末される場合のどちらでもワーカーは残らない。生成と登録が不可分なのは構造で保証
     * される。start() は terminateAll() と同じ lifecycle ロックの内側で生成と starting への登録を
     * 行うので、その間に終了処理のスナップショットやロック外の処理が割り込むことはない。
     */
    @Test
    void provisionDuringCloseNeverOrphansAWorker() throws Exception {
        raceProvisionsAgainstClose(raceRequest(),
                Issue13183RegressionTest::raceSeed);
    }

    /**
     * The guard half of the same race: a provision that reaches start()
     * after close() is refused with the closed message. Reaching it needs
     * the wedged worker to hold close() inside its grace window, which only
     * exists where destroy() is a signal — elsewhere close() finishes in
     * milliseconds and the race cannot overlap the teardown at all, so this
     * reports as skipped rather than passing without exercising the guard.
     *
     * 同じ競合でガードによる拒否を検証する。close() 後に start() に到達したプロビジョニングには閉鎖
     * 済みのメッセージを返す。観測には応答しないワーカーが close() を猶予期間内にとどめる必要が
     * あり、これは destroy() がシグナルを送る環境に限られる。他の環境では数ミリ秒で close()
     * が終わって終了処理と重ねられないため、ガードを検証せず合格とはせず、スキップとする。
     */
    @Test
    void provisionAfterCloseHitsTheTerminatedGuard() throws Exception {
        assumeTrue(DESTROY_IS_SIGTERM,
                "destroy() terminates outright here, so close() finishes"
                        + " before the race can reach the guard");
        RuntimeBrokerException refused = raceProvisionsAgainstClose(
                raceRequest(), Issue13183RegressionTest::raceSeed);
        assertNotNull(refused,
                "a provision racing the close must hit the closed guard");
        assertEquals("Managed Runtime provisioner is closed.",
                refused.getMessage());
    }

    /**
     * The same refusal must survive managed-context retyping: start()'s catch
     * turns every other failure into a non-retryable "recovery is blocked"
     * 503, which would tell a caller provisioning directly that recovery is
     * blocked when the provisioner was merely closed. Through the service the
     * turn fails either way — a managed-context provision failure blocks
     * recovery regardless of the flag — so what this pins is the refusal's
     * own message and its retryable flag.
     *
     * Managed コンテキスト用に例外型を変換しても同じ拒否を保つ必要がある。start() の catch
     * は他の失敗をすべて再試行不可の「recovery is blocked」という 503 に変換する。単にプロビジョナー
     * が閉じている場合まで変換すると、直接呼び出した利用側には回復がブロックされたと伝わる。
     * サービス経由では、Managed コンテキストのプロビジョニング失敗はフラグによらず回復をブロックする
     * ため、どちらでもターンは失敗する。ここで検証するのは拒否自身のメッセージと再試行可フラグで
     * ある。
     */
    @Test
    void provisionRacingCloseStaysRetryableForManagedContext()
            throws Exception {
        assumeTrue(DESTROY_IS_SIGTERM,
                "destroy() terminates outright here, so close() finishes"
                        + " before the race can reach the guard");
        RuntimeBrokerException refused = raceProvisionsAgainstClose(
                ManagedContextProtocolTest.request(),
                ignored -> ManagedContextProtocolTest.seed());
        assertNotNull(refused,
                "a managed-context provision racing the close must hit the"
                        + " closed guard, not be retyped by the startup path");
        assertEquals("Managed Runtime provisioner is closed.",
                refused.getMessage());
        assertTrue(refused.isRetryable(),
                "a closed provisioner is a restart, not blocked recovery");
    }

    // 【補足】v3 プロトコル（出力の公開 publication を伴う実行方式）用のサービスを作る。
    // 公開許可の検証（verifier）は常に許可を返すスタブ。v3ResultWindow は結果ポーリングを打ち切るまでの上限時間。
    private static RuntimeBrokerService v3Service(V3Transport transport,
            Duration v3ResultWindow) {
        RuntimePublicationVerifier verifier = new RuntimePublicationVerifier() {
            @Override
            public RuntimePublicationGrant verify(ToolExecutionRecord execution,
                    String id, String token) {
                return new RuntimePublicationGrant(id, token,
                        "https://publisher.test", // 【補足】テスト用のダミー URL
                        Map.of("sessionKey", Map.of("tenantId", "tenant",
                                        "sessionId", "managed"),
                                "turnId", "prompt", "executionCallId",
                                execution.getExecutionCallId(),
                                "bindingGeneration", "1"));
            }
        };
        DataSource dataSource = dataSource("v3");
        return com.alibaba.qwen.code.runtimebroker.service.BrokerServiceTestAccess.create(
                harnessId -> CompletableFuture.completedFuture(SCOPE),
                new StaticRuntimeProvisioner(new RuntimeLease("instance",
                        URI.create("http://127.0.0.1:1234"), "token", "lease", // 【補足】テスト用のダミー URL
                        1)),
                transport, new JdbcRuntimeBindingRepository(dataSource,
                        protector("v3")),
                new JdbcRuntimeSessionRepository(dataSource),
                new JdbcToolExecutionRepository(dataSource),
                "broker", Duration.ofMinutes(1), Duration.ofMinutes(1),
                verifier, v3ResultWindow);
    }

    /** Starts a v3 execution that never settles; the poll loop drives it. （決着しない v3 の実行を開始し、ポーリングループで進める。） */
    private static ToolExecutionRecord startV3Execution(
            RuntimeBrokerService service) throws Exception {
        String payload = "{\"toolName\":\"run_shell_command\",\"input\":{\"command\":\"pwd\"}}";
        String digest = "sha256:" + HexFormat.of().formatHex(
                MessageDigest.getInstance("SHA-256").digest(
                        payload.getBytes(StandardCharsets.UTF_8)));
        service.acquire("harness", "runtime", "bootstrap")
                .toCompletableFuture().join();
        Map<String, Object> reference = Map.of("sessionId", "runtime",
                "promptId", "prompt", "callId", "call", "argsDigest",
                "sha256:" + "a".repeat(64));
        ToolExecutionRecord prepared = service.prepareExecution("harness",
                "runtime", "key", reference, digest, "pub-1")
                .toCompletableFuture().join();
        service.startExecution("harness", "runtime",
                prepared.getExecutionCallId(), payload, "pub-1", "token");
        return prepared;
    }

    // 【補足】HTTP API 経由で実行状態を照会し、応答が runtime_broker_execution_unknown（結果不明）であることを確認する。
    // requestId を毎回変えて、別々の観測要求として扱われるようにする。
    private static HttpResponse<String> observeUnknown(
            RuntimeBrokerHttpControllerTestFixture server, HttpClient client,
            ToolExecutionRecord prepared, String runtime, int index)
            throws IOException, InterruptedException {
        URI uri = server.getBaseUri().resolve(
                RuntimeBrokerHttpControllerTestFixture.ROUTE_PREFIX + "/executions/"
                        + prepared.getExecutionCallId() + "?requestId=obs-"
                        + index + "&harnessSessionId=harness"
                        + "&runtimeSessionId=" + runtime);
        HttpResponse<String> response = client.send(
                HttpRequest.newBuilder(uri)
                        .header("Authorization", "Bearer secret").GET()
                        .build(),
                HttpResponse.BodyHandlers.ofString());
        assertTrue(response.body().contains("runtime_broker_execution_unknown"),
                response.body());
        return response;
    }

    // 【補足】LOST 世代の回収テスト用サービス。操作リースは 3 秒と短く、owner で Broker を区別する。
    private static RuntimeBrokerService reclaimService(
            RuntimeProvisioner provisioner, RuntimeBindingRepository bindings,
            RuntimeSessionRepository sessions,
            ToolExecutionRepository executions, String owner) {
        return new RuntimeBrokerService(
                ignored -> CompletableFuture.completedFuture(SCOPE),
                provisioner, new AttestingTransport(), bindings, sessions,
                executions, owner, Duration.ofSeconds(3),
                Duration.ofSeconds(3));
    }

    // 【補足】非同期処理が RuntimeBrokerException で失敗することを確認し、そのエラーコードを返す。
    private static String failureCode(CompletionStage<?> stage)
            throws Exception {
        // Bounded: a regression that never answers must fail red, not hang.
        // 待ち時間に上限を設け、応答しなくなる回帰があってもテストが停止せず失敗するようにする。
        java.util.concurrent.ExecutionException failure = assertThrows(
                java.util.concurrent.ExecutionException.class,
                () -> stage.toCompletableFuture().get(30,
                        TimeUnit.SECONDS));
        Throwable cause = failure.getCause();
        assertTrue(cause instanceof RuntimeBrokerException,
                () -> "unexpected failure " + cause);
        return ((RuntimeBrokerException) cause).getCode();
    }

    // 【補足】以下 3 つはテスト共通の部品: 名前付きのインメモリ H2（スキーマ初期化済み）、
    // 名前から決まる暗号鍵の SecretProtector（seed から 32 バイトの鍵を作る）。
    static DataSource dataSource(String name) {
        JdbcDataSource dataSource = new JdbcDataSource();
        dataSource.setURL("jdbc:h2:mem:issue13183-" + name + "-"
                + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1");
        com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema.initialize(dataSource);
        return dataSource;
    }

    static SecretProtector protector(String prefix) {
        return new AesGcmSecretProtector("key-" + prefix,
                keyBytes(prefix.hashCode()));
    }

    static byte[] keyBytes(int seed) {
        byte[] key = new byte[32];
        for (int index = 0; index < key.length; index++) {
            key[index] = (byte) (seed + index);
        }
        return key;
    }

    // 【補足】条件が真になるまで 10ms 間隔でポーリングし、期限までに満たされなければテストを失敗させる。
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

    @FunctionalInterface
    // 【補足】例外を投げられる Supplier<Boolean> 相当の関数型インターフェース（java.util.function は検査例外を投げられないため）。
    private interface CheckedCondition {
        boolean evaluate() throws Exception;
    }

    // 【補足】起動に時間がかかるプロビジョナー。1 回目は 2.5 秒後、2 回目以降は 8 秒後にリースを返す。
    // 起動待ちの間もリース更新が専用プールで進むかを確かめるために使う。
    private static final class DelayedProvisioner implements RuntimeProvisioner {
        private final ScheduledExecutorService delayer;
        private final AtomicInteger provisions = new AtomicInteger();

        DelayedProvisioner(ScheduledExecutorService delayer) {
            this.delayer = delayer;
        }

        @Override
        public CompletionStage<RuntimeLease> provision(
                RuntimeProvisionRequest request) {
            int order = provisions.incrementAndGet();
            long delayMillis = order == 1 ? 2500 : 8000;
            CompletableFuture<RuntimeLease> lease = new CompletableFuture<>();
            delayer.schedule(() -> lease.complete(new RuntimeLease(
                    "instance-" + order, URI.create("http://127.0.0.1:1234"), // 【補足】テスト用のダミー URL
                    "token-" + order, "lease-" + order, order)),
                    delayMillis, TimeUnit.MILLISECONDS);
            return lease;
        }

        @Override
        public String kind() {
            return "static";
        }
    }

    // 【補足】LOST 回収テスト用のプロビジョナー。ensure/provision は即成功し、reconcile（状態照合）は
    // 「ランタイムが見つからない（notFound）」＋喪失と書き込み停止の証拠を返す＝バインディングを LOST として回収させる。
    static class ReclaimProvisioner implements RuntimeProvisioner {
        @Override
        public String kind() {
            return "test-scheduler";
        }

        @Override
        public CompletionStage<RuntimeLease> provision(
                RuntimeProvisionRequest request) {
            throw new AssertionError("durable provisioning is used instead");
        }

        @Override
        public CompletionStage<RuntimeResourceHandle> ensureResource(
                RuntimeProvisionRequest request, RuntimeProvisionSeed seed,
                RuntimeResourceHandle knownHandle) {
            return CompletableFuture.completedFuture(HANDLE);
        }

        @Override
        public CompletionStage<RuntimeLease> provision(
                RuntimeProvisionRequest request, RuntimeProvisionSeed seed) {
            return CompletableFuture.completedFuture(new RuntimeLease(
                    seed.getProvisionalRuntimeId(),
                    URI.create("http://127.0.0.1:4190"), seed.getToken(), // 【補足】テスト用のダミー URL
                    seed.getLeaseId(), seed.getEpoch()));
        }

        @Override
        public CompletionStage<RuntimeObservation> reconcile(
                RuntimeProvisionRequest request, RuntimeProvisionSeed seed,
                RuntimeResourceHandle handle, RuntimeLease lastLease) {
            return CompletableFuture.completedFuture(RuntimeObservation.notFound(
                    proof(seed, handle, RuntimeRecoveryEvidence.Fact.JOURNAL_LOST),
                    proof(seed, handle,
                            RuntimeRecoveryEvidence.Fact.WRITERS_STOPPED)));
        }

        private static RuntimeRecoveryEvidence proof(RuntimeProvisionSeed seed,
                RuntimeResourceHandle handle,
                RuntimeRecoveryEvidence.Fact fact) {
            return new RuntimeRecoveryEvidence(UUID.randomUUID().toString(),
                    fact, "test-supervisor", Instant.now(), "test-host/domain",
                    seed.getProvisionRequestId(), seed.getProvisionalRuntimeId(),
                    seed.getGatewayIncarnation(), seed.getLeaseId(),
                    seed.getEpoch(), handle);
        }
    }

    // 【補足】何もしないトランスポート。各操作は即座に成功し、cancel は state=unknown を返す。テストごとに継承して必要部分だけ上書きする。
    static class NoopTransport implements RuntimeTransport {
        @Override
        public CompletionStage<Void> acquire(RuntimeLease lease,
                RuntimeSession session) {
            return CompletableFuture.completedFuture(null);
        }

        @Override
        public CompletionStage<Object> control(RuntimeLease lease,
                RuntimeSession session, Map<String, Object> operation) {
            return CompletableFuture.completedFuture(null);
        }

        @Override
        public CompletionStage<Map<String, Object>> execute(RuntimeLease lease,
                RuntimeSession session, Map<String, Object> reference) {
            return CompletableFuture.completedFuture(
                    Map.of("executionStatus", "success"));
        }

        @Override
        public CompletionStage<Map<String, Object>> cancel(RuntimeLease lease,
                RuntimeSession session, Map<String, Object> reference) {
            return CompletableFuture.completedFuture(Map.of("state",
                    "unknown"));
        }

        @Override
        public CompletionStage<Boolean> release(RuntimeLease lease,
                RuntimeSession session) {
            return CompletableFuture.completedFuture(true);
        }
    }

    // 【補足】実体検証（attest）を常に成功させるトランスポート。
    static final class AttestingTransport extends NoopTransport {
        @Override
        public CompletionStage<RuntimeAttestation> attest(RuntimeLease lease,
                RuntimeProvisionRequest request, RuntimeProvisionSeed seed) {
            return CompletableFuture.completedFuture(new RuntimeAttestation(
                    lease.getRuntimeInstanceId(), seed.getGatewayIncarnation(),
                    lease.getLeaseId(), lease.getEpoch(), request.getScope(),
                    seed.getProvisionRequestId()));
        }
    }

    // 【補足】実行状態の照会（status）の呼び出し回数を数えるトランスポート。volatile フラグで
    // 実行の失敗・照会の失敗（例外 Future / 直接 throw）・照会結果を切り替えられる（別スレッドから読まれるため volatile）。
    static class CountingTransport extends NoopTransport {
        final AtomicInteger statusCalls = new AtomicInteger();
        volatile boolean failExecutions;
        volatile boolean failStatus;
        volatile boolean failStatusWithError;
        volatile Map<String, Object> statusResult = Map.of("state",
                "unknown");

        @Override
        public CompletionStage<Map<String, Object>> execute(RuntimeLease lease,
                RuntimeSession session, Map<String, Object> reference) {
            if (failExecutions) {
                return CompletableFuture.failedFuture(new RuntimeBrokerException(
                        503, "managed_runtime_unavailable",
                        "Runtime is unavailable", true));
            }
            return super.execute(lease, session, reference);
        }

        @Override
        public CompletionStage<Map<String, Object>> status(RuntimeLease lease,
                RuntimeSession session, Map<String, Object> reference,
                long afterSequence) {
            statusCalls.incrementAndGet();
            if (failStatusWithError) {
                // Thrown, not returned, so it reaches the caller through
                // safeStage's Error arm the way a broken JVM would.
                // JVM 障害時と同様に safeStage の Error 分岐から呼び出し元に届くよう、値として返さず送出
                // する。
                throw new AssertionError("worker status blew up");
            }
            if (failStatus) {
                return CompletableFuture.failedFuture(new RuntimeBrokerException(
                        503, "managed_runtime_unavailable",
                        "Runtime is unavailable", true));
            }
            return CompletableFuture.completedFuture(statusResult);
        }
    }

    /**
     * One UNKNOWN execution behind a loopback HTTP face, with a mutable
     * service clock so the cooldown window can lapse without sleeping.
     *
     * ループバック HTTP の窓口の背後に UNKNOWN の実行を一つ用意する。サービスの時計を動かせるよう
     * にし、実時間で待たずに照会抑制期間を終了させる。
     */
    static final class UnknownObservationHarness
            implements AutoCloseable {
        final MutableClock clock = new MutableClock();
        final CountingTransport transport = new CountingTransport();
        final String runtime = "550e8400-e29b-41d4-a716-446655440302";
        final RuntimeBrokerService service;
        final RuntimeBrokerHttpControllerTestFixture server;
        final ToolExecutionRecord prepared;

        UnknownObservationHarness() throws Exception {
            this(dataSource("cooldown"), null);
        }

        UnknownObservationHarness(DataSource dataSource, StaleReadExecutions stale)
                throws Exception {
            JdbcRuntimeBindingRepository jdbcBindings =
                    new JdbcRuntimeBindingRepository(dataSource,
                            protector("cooldown"));
            JdbcRuntimeSessionRepository sessions =
                    new JdbcRuntimeSessionRepository(dataSource);
            JdbcToolExecutionRepository rawExecutions =
                    new JdbcToolExecutionRepository(dataSource);
            // A read-instrumenting double stays the service's execution
            // repository; the JDBC admission guards see the raw delegate.
            // サービスの実行リポジトリには読み取りを観測するテストダブルを使い、JDBC の受付ガードには内部
            // の JDBC 委譲先を渡す。
            RuntimeBindingRepository bindings = stale == null ? jdbcBindings
                    : new JdbcGuardBindings(jdbcBindings);
            ToolExecutionRepository executions = stale == null ? rawExecutions
                    : stale;
            service = com.alibaba.qwen.code.runtimebroker.service.BrokerServiceTestAccess.create(
                    harnessId -> CompletableFuture.completedFuture(
                            new RuntimeScope("tenant-cooldown", "workspace",
                                    "generation", "/workspace", "capability",
                                    "workspace")),
                    new StaticRuntimeProvisioner(new RuntimeLease("instance",
                            URI.create("http://127.0.0.1:1234"), "token", // 【補足】テスト用のダミー URL
                            "lease", 1)),
                    transport, bindings, sessions, executions,
                    "broker", Duration.ofMinutes(1), Duration.ofMinutes(1),
                    clock, () -> UUID.randomUUID().toString());
            server = new RuntimeBrokerHttpControllerTestFixture("secret", service);
            try {
                server.start();
            } catch (Exception failure) {
                server.close();
                throw failure;
            }
            service.acquire("harness", runtime, "bootstrap")
                    .toCompletableFuture().join();
            prepared = prepareUnknown("key");
        }

        /** Prepares another execution and drives it to UNKNOWN. （別の実行を準備し、UNKNOWN に移行させる。） */
        ToolExecutionRecord prepareUnknown(String idempotencyKey) {
            Map<String, Object> reference = Map.of("sessionId", runtime,
                    "promptId", "turn", "callId", "call", "capabilityDigest",
                    "a".repeat(64), "policyRevision", "policy", "invocationId",
                    "invocation", "argsDigest", "b".repeat(64));
            ToolExecutionRecord record = service.prepareExecution("harness",
                    runtime, idempotencyKey, reference).toCompletableFuture()
                    .join();
            transport.failExecutions = true;
            service.startExecution("harness", runtime,
                    record.getExecutionCallId()).toCompletableFuture().join();
            // The dispatch answer was lost, so the record flips to UNKNOWN;
            // markUnknown runs inside the failed invocation's handle.
            // ディスパッチの応答を失ったので記録が UNKNOWN になる。markUnknown は失敗した呼び出しの
            // handle 内で動く。
            Instant giveUp = Instant.now().plusSeconds(5);
            while (service.getExecution("harness", runtime,
                    record.getExecutionCallId()).toCompletableFuture().join()
                    .getState() != ToolExecutionRecord.State.UNKNOWN) {
                if (!Instant.now().isBefore(giveUp)) {
                    throw new IllegalStateException(
                            "execution never went UNKNOWN");
                }
                try {
                    Thread.sleep(20);
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                    throw new IllegalStateException(interrupted);
                }
            }
            return record;
        }

        @Override
        public void close() throws Exception {
            server.close();
        }
    }

    // 【補足】v3 実行用トランスポート。実行は常に "executing" のまま終わらず、statusV3 の呼び出し時刻（nanoTime）を記録して
    // ポーリング間隔が広がっていく（backoff）ことをテストが検証できるようにする。
    private static final class V3Transport extends NoopTransport {
        private final List<Long> statusV3Nanos =
                Collections.synchronizedList(new ArrayList<>());

        @Override
        public CompletionStage<Void> installPublication(RuntimeLease lease,
                RuntimeSession session, RuntimePublicationGrant grant) {
            return CompletableFuture.completedFuture(null);
        }

        @Override
        public CompletionStage<Map<String, Object>> executeV3(RuntimeLease lease,
                RuntimeSession session, Map<String, Object> reference,
                Map<String, Object> payload, Map<String, Object> capture) {
            return CompletableFuture.completedFuture(Map.of("state",
                    "executing"));
        }

        @Override
        public CompletionStage<Map<String, Object>> statusV3(RuntimeLease lease,
                RuntimeSession session, Map<String, Object> reference,
                long afterSequence) {
            statusV3Nanos.add(System.nanoTime());
            return CompletableFuture.completedFuture(Map.of("state",
                    "executing"));
        }
    }

    // 【補足】テストから advance() で進められる時計。実時間を待たずに照会抑制期間（cooldown）を経過させるために使う。
    private static final class MutableClock extends Clock {
        // The test thread advances this while the service reads it from the
        // HTTP handler and the coordination scheduler, so the write has to be
        // published.
        // テストスレッドで値を進め、サービスは HTTP ハンドラーと調整スケジューラーから読むため、
        // 書き込んだ値が他スレッドから見える必要がある。
        private volatile Instant now = Instant.now();

        @Override
        public ZoneId getZone() {
            return ZoneId.of("UTC");
        }

        @Override
        public Clock withZone(ZoneId zone) {
            return this;
        }

        @Override
        public Instant instant() {
            return now;
        }

        void advance(Duration duration) {
            now = now.plus(duration);
        }
    }
}
