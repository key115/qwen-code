package com.alibaba.qwen.code.runtimebroker;

import com.alibaba.qwen.code.runtimebroker.Issue13183RegressionTest.AttestingTransport;
import com.alibaba.qwen.code.runtimebroker.Issue13183RegressionTest.ReclaimProvisioner;
import com.alibaba.qwen.code.runtimebroker.adapter.HttpRuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.protocol.ManagedContextProtocolTest;
import com.alibaba.qwen.code.runtimebroker.provisioning.local.LocalProcessRuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.provisioning.local.LocalProcessRuntimeProvisionerTest;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerService;
import org.junit.jupiter.api.Test;

import javax.sql.DataSource;

import java.net.URI;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

import static com.alibaba.qwen.code.runtimebroker.Issue13183RegressionTest.SCOPE;
import static com.alibaba.qwen.code.runtimebroker.Issue13183RegressionTest.dataSource;
import static com.alibaba.qwen.code.runtimebroker.Issue13183RegressionTest.protector;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.junit.jupiter.api.Assertions.fail;

/**
 * Adversarial stress: two independent repository stacks over one database
 * (two Broker processes) race admission against the release transition;
 * the LOST drain loop faces a generation mixing active executions with
 * more sessions than one bounded pass releases.
 *
 * 日本語
 * 敵対的なストレステスト。1 つの DB の上に独立したリポジトリ群を 2 組用意し（= 2 つの Broker プロセス）、
 * 実行の受付（admission）と Session の解放遷移（release）を競合させる。また、LOST 状態のドレインループに、
 * アクティブな実行と「1 回の上限付き走査で解放できる数を超える Session」が混在する世代を処理させる。
 *
 * 【補足】このファイルの役割: issue #13183（受付と解放の競合で状態が矛盾する／LOST 世代の後始末が
 * 終わらない）の再発防止テストのうち、高負荷・多プロセスで攻める側のもの。SCOPE / dataSource() /
 * protector() は Issue13183RegressionTest（通常の回帰テスト）の static メンバーを共有している。
 * 後半の exitHook* テストは、別の JVM（ハーネス）を子プロセスとして起動し、JVM 終了時のシャットダウンフックが
 * ローカルの node ワーカープロセスを取り残さず回収することを確かめる。
 */
@org.junit.jupiter.api.Timeout(180)
class Issue13183AdversarialTest {
    /**
     * Rounds of one thread admitting an execution while another runs
     * beginSessionRelease from a second repository stack. Odd rounds release
     * both from one latch as a tight race: the release wins almost all of
     * them, because admission takes the placement-domain lock and does two
     * reads first, and a missing Session row lock shows up here as the
     * contradictory end state - admission committed AND session RELEASING -
     * in a few percent of rounds. Even rounds hold the release until the
     * admission has committed, the direction a tight race does not reach, so
     * the transition's own re-check must answer runtime_session_busy. The
     * two outcomes must never contradict: a committed admission forces
     * runtime_session_busy; a committed RELEASING transition forces
     * runtime_admission_closed. Neither call may hit a lock failure. The win
     * counters assert that both arms ran, so the exact-error-code checks
     * cover both outcomes; they do not claim a contradictory interleaving
     * was reached, which is what the raced arm is for.
     *
     * 日本語
     * 毎ラウンド、一方のスレッドが実行を受け付け、もう一方のスレッドが別のリポジトリ群から
     * beginSessionRelease を実行する。奇数ラウンドでは 1 つのラッチで両方を同時に開始させ、きわどい競合にする。
     * 受付側は配置ドメイン（placement-domain）のロックを取って 2 回読み取ってから進むため、ほぼ全ラウンドで
     * 解放側が勝つ。Session 行のロックが欠けていると、数パーセントのラウンドで「受付がコミットされ、かつ
     * Session が RELEASING」という矛盾した最終状態として現れる。偶数ラウンドでは受付のコミットが終わるまで
     * 解放を待たせる。これはきわどい競合では到達しない方向なので、遷移側の再確認が runtime_session_busy を
     * 返さなければならない。2 つの結果は決して矛盾してはならない。受付がコミットされたなら解放は
     * runtime_session_busy、RELEASING への遷移がコミットされたなら受付は runtime_admission_closed になる。
     * どちらの呼び出しもロック失敗（デッドロック等）になってはならない。勝利数のカウンターで両方の分岐が実行された
     * ことを確認し、厳密なエラーコード検査が両方の結果をカバーするようにしている。ただし、これは矛盾する
     * 実行順序に到達したことまでは主張しない（それを狙うのが競合させる側のラウンドである）。
     */
    @Test
    void concurrentCrossProcessAdmitAndReleaseNeverContradict()
            throws Exception {
        DataSource dataSource = dataSource("stress");
        JdbcRuntimeSessionRepository sessionsA = new JdbcRuntimeSessionRepository(
                dataSource);
        JdbcToolExecutionRepository executionsA = new JdbcToolExecutionRepository(
                dataSource);
        JdbcRuntimeBindingRepository bindingsB = new JdbcRuntimeBindingRepository(
                dataSource, protector("b"));
        JdbcRuntimeSessionRepository sessionsB = new JdbcRuntimeSessionRepository(
                dataSource);
        JdbcToolExecutionRepository executionsB = new JdbcToolExecutionRepository(
                dataSource);

        // 300 raced rounds: a missing Session row lock contradicts in a few
        // percent of them, so the count sets the odds of catching it.
        // 競合させるラウンドは 300 回（全 600 ラウンドの奇数回）。Session 行のロックが欠けていると
        // 数パーセントで矛盾が起きるので、この回数で検出できる確率が決まる。
        int rounds = 600;
        ExecutorService pool = Executors.newFixedThreadPool(2);
        AtomicInteger contradictions = new AtomicInteger();
        AtomicInteger unexpected = new AtomicInteger();
        AtomicInteger admitWins = new AtomicInteger();
        AtomicInteger releaseWins = new AtomicInteger();
        StringBuilder surprises = new StringBuilder();
        try {
            for (int round = 0; round < rounds; round++) {
                int roundNumber = round;
                JdbcRuntimeBindingRepository bindingsA =
                        new JdbcRuntimeBindingRepository(dataSource,
                                protector("a"), () -> "binding-" + roundNumber
                                        + "-" + UUID.randomUUID());
                RuntimeRecoveryContract.Fixture fixture =
                        new RuntimeRecoveryContract.Fixture(bindingsA,
                                sessionsA, executionsA, "race-" + round);
                RuntimeSessionRecord expected = sessionsB.findById(
                        fixture.binding.getRequest().getScope(),
                        fixture.session.getRuntimeSessionId());
                CountDownLatch gate = new CountDownLatch(1);
                // Odd rounds race; even rounds hold the release until the
                // admission has committed. The release wins a tight race
                // almost every time, so racing alone would leave the
                // committed-admission direction unexercised.
                // 奇数ラウンドは競合させ、偶数ラウンドは受付がコミットされるまで解放を待たせる。きわどい競合では
                // ほぼ毎回解放側が勝つため、競合だけでは「受付がコミットされた」側の経路が検証されないままになる。
                boolean raced = (round & 1) == 1;
                CountDownLatch admitDone = new CountDownLatch(raced ? 0 : 1);
                AtomicReference<Throwable> admitOutcome =
                        new AtomicReference<>();
                AtomicReference<Throwable> releaseOutcome =
                        new AtomicReference<>();
                AtomicReference<Boolean> admitted = new AtomicReference<>(
                        Boolean.FALSE);
                int admitKey = round;
                Future<?> admitThread = pool.submit(() -> {
                    await(gate);
                    try {
                        fixture.prepare("key-" + admitKey);
                        admitted.set(Boolean.TRUE);
                    } catch (Throwable failure) {
                        admitOutcome.set(failure);
                    } finally {
                        admitDone.countDown();
                    }
                });
                Future<?> releaseThread = pool.submit(() -> {
                    await(gate);
                    await(admitDone);
                    try {
                        bindingsB.beginSessionRelease(sessionsB, executionsB,
                                expected);
                    } catch (Throwable failure) {
                        releaseOutcome.set(failure);
                    }
                });
                gate.countDown();
                admitThread.get(30, TimeUnit.SECONDS);
                releaseThread.get(30, TimeUnit.SECONDS);

                // 【補足】ラウンドの判定: 「受付成功 ⇔ Session が RELEASING でない」が成り立たなければ矛盾。
                // さらに負けた側が期待どおりのエラーコードで拒否されたかも確認する。
                boolean admitCommitted = admitted.get();
                RuntimeSessionRecord after = sessionsA.findById(
                        fixture.binding.getRequest().getScope(),
                        fixture.session.getRuntimeSessionId());
                boolean releasing = after.getState()
                        == RuntimeSessionRecord.State.RELEASING;
                if (admitCommitted && releasing) {
                    contradictions.incrementAndGet();
                }
                if (!admitCommitted && !releasing) {
                    contradictions.incrementAndGet();
                }
                if (admitCommitted) {
                    admitWins.incrementAndGet();
                } else {
                    releaseWins.incrementAndGet();
                }
                if (admitCommitted && !(releaseOutcome
                        .get() instanceof RuntimeBrokerException failure
                        && "runtime_session_busy".equals(failure.getCode()))) {
                    unexpected.incrementAndGet();
                    surprises.append("release: ").append(releaseOutcome.get())
                            .append('\n');
                }
                if (!admitCommitted && !(admitOutcome
                        .get() instanceof RuntimeBrokerException failure
                        && "runtime_admission_closed".equals(
                                failure.getCode()))) {
                    unexpected.incrementAndGet();
                    surprises.append("admit: ").append(admitOutcome.get())
                            .append('\n');
                }
            }
        } finally {
            pool.shutdownNow();
        }
        assertEquals(0, contradictions.get(),
                "admission and release contradicted each other");
        assertEquals(0, unexpected.get(),
                () -> "unexpected failure: " + surprises);
        // Both outcomes must have occurred, or the exact error-code checks
        // above only covered one of them. The committed-admission half is
        // guaranteed by the even rounds' latch, so what this really guards
        // is that the raced half still produces committed releases.
        // 両方の結果が出る必要がある。片方しかなければ、上の厳密なエラーコード検査も片方しか検証でき
        // ない。偶数ラウンドのラッチにより受付がコミットされる場合は保証されているので、この検査で実際に
        // 確かめるのは、競合させたラウンドでも解放のコミットが起きることである。
        assertTrue(admitWins.get() > 0 && releaseWins.get() > 0,
                "one outcome never occurred: admission won "
                        + admitWins.get() + " rounds, release won "
                        + releaseWins.get() + " of " + rounds);
    }

    /**
     * 【補足】warm で世代を作り、そこに実行 150 件・Session 250 件を直接投入した後、消失として回収させ、
     * 全件が終端状態（実行は ABANDONED、Session は RELEASED 等）になるまでドレインできるかを確かめる。
     * 進捗判定が「Session 数が減らない = 停滞」と誤判定して途中で諦めないことが要点。
     *
     * The drain loop must terminalize a generation holding 150 active
     * executions AND 250 active sessions - each bounded pass abandons at
     * most 100 executions and releases at most 100 sessions, and sessions
     * only drain once executions are gone, so the progress guard sees a
     * stalled session count while executions still drain.
     *
     * ドレインのループは、アクティブな実行 150 件とアクティブなセッション 250 件を持つ世代を終端に
     * する必要がある。上限付きの走査は 1 回に最大 100 件の実行を放棄し、最大 100 件のセッションを
     * 解放する。セッションのドレインは実行がなくなってから進むため、進捗の判定時には実行数がまだ減
     * っているのにセッション数は変わらない段階がある。
     */
    @Test
    void lostReclaimDrainsExecutionsAndSessionsTogether() throws Exception {
        DataSource dataSource = dataSource("mixed");
        JdbcRuntimeBindingRepository bindings = new JdbcRuntimeBindingRepository(
                dataSource, protector("mixed"));
        JdbcRuntimeSessionRepository sessions = new JdbcRuntimeSessionRepository(
                dataSource);
        JdbcToolExecutionRepository executions = new JdbcToolExecutionRepository(
                dataSource);

        RuntimeBindingRecord first;
        try (RuntimeBrokerService service = service(new ReclaimProvisioner(),
                bindings, sessions, executions, "broker-one")) {
            first = service.warm("harness").toCompletableFuture().get(10,
                    TimeUnit.SECONDS);
        }
        // One READY session carrying 150 still-active (EXECUTING)
        // executions.
        // まだアクティブな EXECUTING の実行 150 件を持つ、READY のセッション一つ。
        RuntimeSessionRecord acquiring = bindings.admitSession(sessions,
                new RuntimeSessionRecord(new RuntimeSession("harness",
                                "runtime", "bootstrap", SCOPE),
                        first.getBindingId(), first.getGeneration(),
                        RuntimeSessionRecord.State.ACQUIRING, 0,
                        Instant.now()));
        sessions.compareAndSet(acquiring, acquiring.withState(
                RuntimeSessionRecord.State.READY, Instant.now()));
        for (int index = 0; index < 150; index++) {
            ToolExecutionRecord prepared = bindings.admitExecution(sessions,
                    executions, ToolExecutionRecord.prepared("exec-" + index,
                            "idem-" + index, first.getBindingId(),
                            first.getGeneration(), "harness", "runtime",
                            "turn", "call-" + index, "digest",
                            Map.of("sessionId", "runtime", "promptId", "turn",
                                    "callId", "call-" + index, "argsDigest",
                                    "digest")));
            ToolExecutionRecord claimed = executions.claimDispatch(
                    prepared.getExecutionCallId(), "dispatcher",
                    Duration.ofMinutes(5));
            executions.compareAndSet(claimed, claimed.withState(
                    ToolExecutionRecord.State.EXECUTING, false), "dispatcher",
                    claimed.getDispatchGeneration());
        }
        // 250 more sessions pinning the same generation.
        // 同じ世代を固定するセッションをさらに 250 件追加する。
        for (int index = 0; index < 250; index++) {
            bindings.admitSession(sessions, new RuntimeSessionRecord(
                    new RuntimeSession("harness", "extra-" + index,
                            "bootstrap", SCOPE), first.getBindingId(),
                    first.getGeneration(),
                    RuntimeSessionRecord.State.ACQUIRING, 0, Instant.now()));
        }
        assertEquals(251, sessions.countActiveByBinding(first.getBindingId(),
                first.getGeneration()));
        RuntimeSessionRecord readySession = sessions.findById(SCOPE,
                "runtime");
        assertEquals(150, countUnsettled(executions, readySession),
                "the execution half of the premise must hold exactly: the"
                        + " multi-pass abandon only engages past 100");

        try (RuntimeBrokerService service = service(new ReclaimProvisioner(),
                bindings, sessions, executions, "broker-two")) {
            RuntimeBindingRecord reclaimed = service.warm("harness")
                    .toCompletableFuture().get(30, TimeUnit.SECONDS);
            assertEquals(RuntimeBindingRecord.State.READY,
                    reclaimed.getState());
            assertEquals(0, sessions.countActiveByBinding(
                    first.getBindingId(), first.getGeneration()));
            assertEquals(0, countUnsettled(executions, readySession));
            assertEquals(RuntimeBindingRecord.State.RELEASED,
                    bindings.findById(first.getBindingId()).getState());
        }
    }

    private static long countUnsettled(ToolExecutionRepository executions,
            RuntimeSessionRecord session) {
        long count = 0;
        String after = null;
        for (;;) {
            List<ToolExecutionRecord> batch = executions.findUnsettled(
                    session, after, 100);
            count += batch.size();
            if (batch.size() < 100) {
                return count;
            }
            after = batch.get(batch.size() - 1).getExecutionCallId();
        }
    }

    /**
     * The drain loop's pass budget caps one reclaim's inline work: a
     * generation larger than the budget answers runtime_broker_runtime_lost
     * within a bounded wait instead of draining to completion inline, and
     * the next reclaim resumes.
     *
     * ドレインループの走査回数の上限により、1 回の回収が同期的に行う作業量を制限する。
     * 上限に収まらない世代に対しては、その場で最後までドレインせず、一定の待ち時間内に
     * runtime_broker_runtime_lost を返し、次の回収で続きを行う。
     */
    // 【補足】1 回の回収でやる作業量に上限（pass budget）がないと、大量の行を抱えた世代の回収で
    // 呼び出し元（warm）が長時間ブロックされる。上限で区切って LOST を返し、次回に続きを行う設計の検証。
    @Test
    void reclaimBeyondThePassBudgetAnswersLost() throws Exception {
        DataSource dataSource = dataSource("budget");
        JdbcRuntimeBindingRepository bindings = new JdbcRuntimeBindingRepository(
                dataSource, protector("budget"));
        JdbcRuntimeSessionRepository sessions = new JdbcRuntimeSessionRepository(
                dataSource);
        JdbcToolExecutionRepository executions = new JdbcToolExecutionRepository(
                dataSource);

        RuntimeBindingRecord first;
        try (RuntimeBrokerService service = service(new ReclaimProvisioner(),
                bindings, sessions, executions, "broker-one")) {
            first = service.warm("harness").toCompletableFuture().get(10,
                    TimeUnit.SECONDS);
        }
        // More sessions than one reclaim's pass budget can release: the
        // first site returns before any release (the loss evidence is not
        // yet written), then two sites drain 16 * 100 rows each, so the
        // ~1.6k that remain must stop the reclaim with LOST instead of
        // looping. The budget answers in about 2s; the 10s lease (a 40s
        // operation deadline) keeps a slow runner from answering on the
        // deadline instead, which the previous 3s lease did.
        // セッション数は、1 回の回収に許された走査回数で解放できる数より多い。最初の処理箇所では消失の
        // 証拠が未記録なので解放する前に戻り、次の 2 か所でそれぞれ 16 × 100 行をドレインする。
        // 残る約 1600 件についてはループを続けず、回収は LOST の状態で止まる必要がある。
        // 予算を使い切って応答するまで約 2 秒である。リースを 10 秒（操作期限 40 秒）にし、遅いランナー
        // で以前の 3 秒リースのように操作期限の方で終了してしまうのを防ぐ。
        int sessionsToCreate = 3 * 16 * 100 + 1;
        for (int index = 0; index < sessionsToCreate; index++) {
            bindings.admitSession(sessions, new RuntimeSessionRecord(
                    new RuntimeSession("harness", "extra-" + index,
                            "bootstrap", SCOPE), first.getBindingId(),
                    first.getGeneration(),
                    RuntimeSessionRecord.State.ACQUIRING, 0, Instant.now()));
        }

        try (RuntimeBrokerService service = service(new ReclaimProvisioner(),
                bindings, sessions, executions, "broker-two",
                Duration.ofSeconds(10))) {
            java.util.concurrent.ExecutionException failure =
                    org.junit.jupiter.api.Assertions.assertThrows(
                            java.util.concurrent.ExecutionException.class,
                            () -> service.warm("harness").toCompletableFuture()
                                    .get(60, TimeUnit.SECONDS));
            RuntimeBrokerException broker = null;
            for (Throwable cause = failure.getCause(); cause != null;
                    cause = cause.getCause()) {
                if (cause instanceof RuntimeBrokerException hit) {
                    broker = hit;
                    break;
                }
            }
            assertEquals("runtime_broker_runtime_lost",
                    broker == null ? null : broker.getCode());
            // The drain made progress and stopped inside the budget.
            // ドレインは進捗があり、定めた作業量の範囲で停止した。
            long remaining = sessions.countActiveByBinding(
                    first.getBindingId(), first.getGeneration());
            assertTrue(remaining > 0 && remaining < sessionsToCreate,
                    "budgeted drain must make progress without finishing: "
                            + remaining);
        }

        // The next reclaim resumes where the budgeted one stopped.
        // 次の回収は、作業量の上限に達した前回の中断地点から再開する。
        try (RuntimeBrokerService service = service(new ReclaimProvisioner(),
                bindings, sessions, executions, "broker-three",
                Duration.ofSeconds(10))) {
            RuntimeBindingRecord reclaimed = service.warm("harness")
                    .toCompletableFuture().get(60, TimeUnit.SECONDS);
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
     * A renewal tick parked inside its JDBC call holds the renewal monitor;
     * close() must still shut the service down within a hard bound - no
     * deadlock between the renewal pool, the coordination scheduler, and
     * the closer.
     *
     * JDBC 呼び出し内で待機する定期更新は更新用モニターを保持する。それでも close() は一定時間内に
     * サービスを停止する必要があり、更新プール、調整スケジューラー、クローズ担当の間でデッドロックし
     * てはならない。
     */
    // 【補足】SlowProvisioner で provision を 5 秒遅らせ、その間に更新 tick を JDBC 呼び出し内で止めた状態で
    // close() を呼び、close() 単体の所要時間が上限内に収まる（デッドロックしない）ことを計測する。
    @Test
    void stalledRenewalTickDoesNotDeadlockClose() throws Exception {
        DataSource dataSource = dataSource("deadlock");
        CountDownLatch entered = new CountDownLatch(1);
        CountDownLatch release = new CountDownLatch(1);
        DelegatingBindingRepository bindings = new DelegatingBindingRepository(
                new JdbcRuntimeBindingRepository(dataSource,
                        protector("deadlock"))) {
            @Override
            public RuntimeBindingRecord renewOperation(String bindingId,
                    String owner, long operationGeneration,
                    Duration leaseDuration) {
                entered.countDown();
                try {
                    if (!release.await(15, TimeUnit.SECONDS)) {
                        throw new AssertionError("test gate stuck");
                    }
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                }
                return delegate.renewOperation(bindingId, owner,
                        operationGeneration, leaseDuration);
            }
        };
        JdbcRuntimeSessionRepository sessions = new JdbcRuntimeSessionRepository(
                dataSource);
        JdbcToolExecutionRepository executions = new JdbcToolExecutionRepository(
                dataSource);
        java.util.concurrent.ScheduledExecutorService delayer =
                Executors.newSingleThreadScheduledExecutor();
        RuntimeBrokerService service = new RuntimeBrokerService(
                ignored -> CompletableFuture.completedFuture(SCOPE),
                new SlowProvisioner(delayer), new AttestingTransport(),
                bindings, sessions, executions, "broker",
                Duration.ofSeconds(2), Duration.ofSeconds(2));
        try {
            CompletionStage<RuntimeBindingRecord> warm = service.warm(
                    "harness");
            assertTrue(entered.await(10, TimeUnit.SECONDS),
                    "no renewal tick entered the repository");
            // The tick is parked inside renewOperation while close() lands;
            // the bracket measures close() alone, not the whole test.
            // close() が呼ばれるとき、定期更新は renewOperation 内で待機中である。区間計測の対象は
            // close() だけで、テスト全体ではない。
            long closeStart = System.nanoTime();
            service.close();
            long closeElapsed = System.nanoTime() - closeStart;
            assertTrue(closeElapsed < TimeUnit.SECONDS.toNanos(5),
                    "close() blocked on the parked renewal tick: "
                            + closeElapsed + "ns");
            release.countDown();
            warm.toCompletableFuture().exceptionally(ignored -> null)
                    .get(15, TimeUnit.SECONDS);
        } finally {
            release.countDown();
            service.close();
            delayer.shutdownNow();
        }
    }

    /** Provisioning that answers slowly, so renewal ticks fire mid-flight. （プロビジョニングの応答を遅らせ、進行中に定期更新が動くようにする。） */
    private static final class SlowProvisioner extends ReclaimProvisioner {
        private final java.util.concurrent.ScheduledExecutorService delayer;

        SlowProvisioner(
                java.util.concurrent.ScheduledExecutorService delayer) {
            this.delayer = delayer;
        }

        @Override
        public CompletionStage<RuntimeLease> provision(
                RuntimeProvisionRequest request, RuntimeProvisionSeed seed) {
            CompletableFuture<RuntimeLease> lease = new CompletableFuture<>();
            delayer.schedule(() -> lease.complete(new RuntimeLease(
                    seed.getProvisionalRuntimeId(),
                    URI.create("http://127.0.0.1:4190"), seed.getToken(),
                    seed.getLeaseId(), seed.getEpoch())), 5,
                    TimeUnit.SECONDS);
            return lease;
        }
    }

    /**
     * The exit hook must reclaim even a worker that is still in its ready
     * handshake when the JVM exits: it is registered in {@code starting}
     * from spawn. This forks a broker JVM that exits on its own mid-provision,
     * at the test's signal, and then checks that the worker did not outlive
     * it. Before the fix, the worker survived: it only entered {@code owned}
     * after the handshake, which the exit never reached. The forked worker
     * obeys SIGTERM, so this covers the hook's {@code destroy()}; the
     * forcible fallback on the exit path is exercised by the close() and
     * release() escalation tests instead.
     *
     * ワーカーは生成時から starting に登録されるので、JVM 終了時にまだ準備完了のハンドシェイク中でも
     * 終了フックが回収する必要がある。別の Broker JVM を起動し、プロビジョニング中にテストの合図で
     * 自ら終了させ、ワーカーだけが残らなかったことを確認する。修正前はハンドシェイク後に初めて
     * owned に登録しており、終了時はそこに到達せずワーカーが残っていた。子ワーカーは SIGTERM
     * に従うので、このテストは終了フックの destroy() を検証する。終了時に強制停止へ移行する場合は
     * close() と release() の段階的停止のテストで扱う。
     */
    // 【補足】手順: 1) ExitHarnessMain を別 JVM で起動 2) その子プロセスの node ワーカーを見つける
    // 3) 合図ファイルを作ってハーネスを自ら終了させる 4) ワーカーも終了したことを確認する。
    @Test
    void exitHookReclaimsAWorkerStillInStartup() throws Exception {
        LocalProcessRuntimeProvisionerTest.requireNode();
        String classpath = System.getProperty("java.class.path");
        Path harnessLog = Files.createTempFile("exit-harness", ".log");
        Path exitSignal = Files.createTempFile("exit-signal", ".flag");
        Files.delete(exitSignal);
        Process harness = new ProcessBuilder(
                Path.of(System.getProperty("java.home"), "bin", "java")
                        .toString(),
                "-cp", classpath, ExitHarnessMain.class.getName(),
                exitSignal.toString())
                .redirectErrorStream(true)
                .redirectOutput(harnessLog.toFile()).start();
        long harnessPid = harness.pid();
        long worker = -1;
        try {
            long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(15);
            while (System.nanoTime() < deadline) {
                java.util.Optional<ProcessHandle> node = ProcessHandle
                        .of(harnessPid).flatMap(process -> process.children()
                                .filter(child -> child.info().command()
                                        .map(command -> command.contains(
                                                "node"))
                                        .orElse(false))
                                .findFirst());
                if (node.isPresent()) {
                    worker = node.get().pid();
                    break;
                }
                Thread.sleep(50);
            }
            assertTrue(worker > 0,
                    "the harness never spawned a worker; harness log: "
                            + logTail(harnessLog));
            // The test, not a timer inside the harness, decides when that
            // JVM exits, so the observation window above is not a race. The
            // harness exits itself rather than being killed from here:
            // System.exit runs the shutdown hooks on every platform, while
            // destroy() would not run them on Windows.
            // ハーネス内のタイマーではなくテストが JVM の終了時刻を決めるので、上の観測期間はタイミングの
            // 競合に依存しない。外から強制終了せずハーネス自身を終了させる。System.exit
            // ならどのプラットフォームでもシャットダウンフックが動くが、Windows で destroy() を使うと動か
            // ないためである。
            Files.createFile(exitSignal);
            assertTrue(harness.waitFor(20, TimeUnit.SECONDS),
                    "the harness never exited; harness log: "
                            + logTail(harnessLog));
            Thread.sleep(1000);
            // running() rather than isAlive(): the JDK counts a zombie as
            // alive, and a worker killed at halt is reaped by whoever adopts
            // it, which a container runner's PID 1 may never do.
            // 生存判定には running() を使う。JDK の isAlive() はゾンビも生存とみなす。停止時に終了させた
            // ワーカーの回収は新しい親プロセスが担うため、コンテナランナーの PID 1 が回収しないことも
            // ある。
            boolean leaked = ProcessHandle.of(worker)
                    .map(ProcessTrees::running).orElse(false);
            assertTrue(!leaked,
                    "worker " + worker
                            + " survived the broker JVM exit mid-handshake;"
                            + " harness log: " + logTail(harnessLog));
        } finally {
            if (harness.isAlive()) {
                harness.destroyForcibly();
            }
            // A failed assertion above must not leave the harness's worker
            // spinning on the runner: nothing else ever stops it. Only kill
            // that pid while it still names a node worker, so a recycled pid
            // cannot take out an unrelated process.
            // 上のアサーションに失敗しても、ランナー上でハーネスのワーカーを動かしたままにしてはならない。
            // 他に停止するものはない。再利用された PID で無関係なプロセスを終了しないよう、その PID
            // がまだ Node ワーカーを指しているときだけ終了する。
            ProcessHandle.of(worker)
                    .filter(handle -> handle.info().command()
                            .map(command -> command.contains("node"))
                            .orElse(false))
                    .ifPresent(ProcessHandle::destroyForcibly);
            Files.deleteIfExists(harnessLog);
            Files.deleteIfExists(exitSignal);
        }
    }

    /**
     * The release grace window is tracked the same way the ready handshake
     * is: a worker that ignores SIGTERM is escalated by a daemon thread, and
     * that thread dies with the JVM, so an exit inside the window can only
     * be saved by the hook finding the worker. POSIX-only, like the other
     * escalation tests: on Windows destroy() terminates outright, so there
     * is no wedged worker to strand.
     *
     * 日本語
     * 解放の猶予期間（release grace window）も、準備完了のハンドシェイクと同じ方法で追跡する。SIGTERM を無視する
     * ワーカーはデーモンスレッドが強制停止へ段階的に移行させるが、そのスレッドは JVM と一緒に消える。
     * そのため猶予期間中に JVM が終了した場合、ワーカーを救えるのは終了フックがワーカーを見つけることだけである。
     * 他の段階的停止のテストと同様に POSIX 専用。Windows の destroy() は即座に終了させるので、取り残される
     * ワーカーが存在しない。
     */
    @Test
    @org.junit.jupiter.api.condition.DisabledOnOs(
            org.junit.jupiter.api.condition.OS.WINDOWS)
    void exitHookReclaimsAWorkerInsideItsReleaseGraceWindow() throws Exception {
        LocalProcessRuntimeProvisionerTest.requireNode();
        String classpath = System.getProperty("java.class.path");
        Path script = Path.of("src/test/resources/fake-attestation-worker.mjs")
                .toAbsolutePath();
        Path harnessLog = Files.createTempFile("release-harness", ".log");
        Process harness = new ProcessBuilder(
                Path.of(System.getProperty("java.home"), "bin", "java")
                        .toString(),
                "-cp", classpath, ReleaseGraceHarnessMain.class.getName(),
                script.toString())
                .redirectErrorStream(true)
                .redirectOutput(harnessLog.toFile()).start();
        long worker = -1;
        try {
            assertTrue(harness.waitFor(60, TimeUnit.SECONDS),
                    "the harness never exited; harness log: "
                            + logTail(harnessLog));
            worker = reportedWorker(harnessLog);
            assertTrue(worker > 0,
                    "the harness never reported its worker; harness log: "
                            + logTail(harnessLog));
            // The harness has exited, and with it the hook's grace window,
            // so this loop only waits out pid reaping. It trusts the pid
            // only while that process still runs and still names a node
            // worker: a zombie counts as dead here, and the pid could be
            // recycled while the loop waits.
            // ハーネスはすでに終了し、フックの猶予期間も過ぎている。このループが待つのは PID の回収だけで
            // ある。プロセスが稼働中で、現在も Node ワーカーを指す場合だけ PID を信頼する。
            // ここではゾンビを終了済みと数え、待機中に PID が再利用される可能性も考慮する。
            long pid = worker;
            boolean alive = true;
            long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(20);
            while (alive && System.nanoTime() < deadline) {
                alive = ProcessHandle.of(pid).map(handle ->
                        ProcessTrees.running(handle)
                                && handle.info().command()
                                        .map(command -> command
                                                .contains("node"))
                                        .orElse(true)).orElse(false);
                Thread.sleep(100);
            }
            assertTrue(!alive,
                    "worker " + worker
                            + " survived a JVM exit inside its release grace"
                            + " window; harness log: " + logTail(harnessLog));
        } finally {
            if (harness.isAlive()) {
                harness.destroyForcibly();
            }
            // A failed assertion must not leave the wedged worker behind -
            // and must not kill an unrelated process holding a recycled pid.
            // アサーションの失敗時に応答しないワーカーを残したり、再利用された PID を持つ無関係なプロセス
            // を終了させたりしてはならない。
            ProcessHandle.of(worker)
                    .filter(handle -> handle.info().command()
                            .map(command -> command.contains("node"))
                            .orElse(false))
                    .ifPresent(ProcessHandle::destroyForcibly);
            Files.deleteIfExists(harnessLog);
        }
    }

    /** The pid the harness printed, or -1 when it never got that far. （ハーネスが出力した PID。出力に至らなかった場合は -1。） */
    private static long reportedWorker(Path log) {
        try {
            return Files.readAllLines(log).stream()
                    .filter(line -> line.startsWith("worker-pid "))
                    .map(line -> line.substring("worker-pid ".length()).trim())
                    .mapToLong(Long::parseLong).findFirst().orElse(-1L);
        } catch (Exception unreadable) {
            return -1;
        }
    }

    /**
     * Harness JVM: releases a worker that ignores SIGTERM and exits at once,
     * inside the escalation's grace window, so only the shutdown hook can
     * still reclaim it.
     *
     * 日本語
     * ハーネス用 JVM。SIGTERM を無視するワーカーを解放した直後、段階的停止の猶予期間内に終了する。
     * そのため、ワーカーを回収できるのはシャットダウンフックだけになる。
     * 【補足】テスト本体から ProcessBuilder で「java -cp ... ReleaseGraceHarnessMain」として起動される main。
     */
    public static final class ReleaseGraceHarnessMain {
        public static void main(String[] args) throws Exception {
            LocalProcessRuntimeProvisioner provisioner =
                    new LocalProcessRuntimeProvisioner(
                            List.of("node", args[0], "--ignore-term"),
                            Path.of(".").toAbsolutePath(),
                            new HttpRuntimeTransport());
            RuntimeLease lease = provisioner
                    .provision(ManagedContextProtocolTest.request(),
                            ManagedContextProtocolTest.seed())
                    .toCompletableFuture().join();
            long worker = ProcessHandle.current().children()
                    .map(ProcessHandle::pid).findFirst().orElse(-1L);
            System.out.println("worker-pid " + worker);
            System.out.flush();
            provisioner.release(ManagedContextProtocolTest.request(), lease)
                    .toCompletableFuture().join();
            // Exit inside the 5s grace window. The hook's snapshot is what
            // keeps this JVM alive until the reclaim completes, and what
            // issues the forcible destroy: with the worker untracked the JVM
            // halts at once, the daemon escalation dies mid-wait, and a
            // worker ignoring SIGTERM keeps running.
            // 5 秒の猶予期間内に終了する。この JVM を回収完了まで生かし、強制 destroy を発行するのは、
            // フックが取ったスナップショットである。ワーカーが追跡対象から外れていると JVM は即座に停止し、
            // デーモンによる段階的停止は待機途中で消え、SIGTERM を無視するワーカーは動き続けてしまう。
            System.exit(0);
        }
    }

    // 【補足】失敗時の診断用に、ハーネスのログ末尾 2000 文字だけを取り出す。
    private static String logTail(Path log) {
        try {
            String content = Files.readString(log);
            return content.substring(Math.max(0, content.length() - 2000));
        } catch (Exception unreadable) {
            return "<unreadable: " + unreadable + ">";
        }
    }

    /**
     * Harness JVM: starts provisioning a silent worker, waits for the test
     * to signal that it has been observed, and then exits mid-handshake on
     * its own so the shutdown hooks run.
     *
     * ハーネス用 JVM は応答しないワーカーのプロビジョニングを開始し、テストがそのワーカーを観測した
     * 合図を待つ。その後、ハンドシェイクの途中で自ら終了してシャットダウンフックを動かす。
     */
    public static final class ExitHarnessMain {
        public static void main(String[] args) throws Exception {
            Path exitSignal = Path.of(args[0]);
            LocalProcessRuntimeProvisioner provisioner =
                    new LocalProcessRuntimeProvisioner(
                            List.of("node", "-e", "setInterval(() => {}, 1000)"),
                            Path.of(".").toAbsolutePath(),
                            new HttpRuntimeTransport());
            provisioner.provision(ManagedContextProtocolTest.request(),
                    ManagedContextProtocolTest.seed());
            // The worker never prints a ready line, so it stays in `starting`
            // for as long as this JVM lives. The deadline only bounds a
            // harness the test abandoned.
            // ワーカーは準備完了行を一度も出力しないため、この JVM の存続中は starting のままである。
            // 期限は、テストが放棄したハーネスの待機に上限を設けるためだけに使う。
            Instant giveUp = Instant.now().plusSeconds(60);
            while (!Files.exists(exitSignal)
                    && Instant.now().isBefore(giveUp)) {
                Thread.sleep(50);
            }
            System.exit(0);
        }
    }

    // 【補足】ラッチを待つ。割り込まれたら割り込みフラグを立て直してテストを失敗させる。
    private static void await(CountDownLatch gate) {
        try {
            gate.await();
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            fail(interrupted);
        }
    }

    private static RuntimeBrokerService service(RuntimeProvisioner provisioner,
            RuntimeBindingRepository bindings,
            RuntimeSessionRepository sessions,
            ToolExecutionRepository executions, String owner) {
        return service(provisioner, bindings, sessions, executions, owner,
                Duration.ofSeconds(3));
    }

    /**
     * A service with explicit operation and dispatch leases. The measured
     * operation deadline is four times the operation lease, so a test that
     * drains thousands of rows needs a lease long enough to keep that
     * deadline ahead of its own wall clock.
     *
     * 操作用とディスパッチ用のリースを明示したサービス。実時間で測る操作期限は操作リースの 4
     * 倍なので、数千行をドレインするテストには、実際の所要時間よりも後に期限が来る長さのリースが必要
     * である。
     */
    private static RuntimeBrokerService service(RuntimeProvisioner provisioner,
            RuntimeBindingRepository bindings,
            RuntimeSessionRepository sessions,
            ToolExecutionRepository executions, String owner,
            Duration lease) {
        return new RuntimeBrokerService(
                ignored -> CompletableFuture.completedFuture(SCOPE),
                provisioner, new AttestingTransport(), bindings, sessions,
                executions, owner, lease, lease);
    }
}
