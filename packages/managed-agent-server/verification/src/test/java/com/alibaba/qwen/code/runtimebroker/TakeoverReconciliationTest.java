package com.alibaba.qwen.code.runtimebroker;

import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerService;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;

import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Proxy;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.function.Function;

import static org.junit.jupiter.api.Assertions.*;

// 【補足】このファイルの役割: Broker の引き継ぎ（takeover）時の「照合（reconciliation）」を検証する。
// 想定シナリオ: 元の Broker（"dead-broker"）がツール実行の途中で落ち、別の Broker（"replacement-..."）が
// 同じ Runtime Session を acquire し直す。DB には EXECUTING / CANCEL_REQUESTED / UNKNOWN といった
// 未確定の実行記録が残っている。新しい Broker は:
//   1. 新しい Runtime を作らず（provision 禁止）、元の Runtime を採用（adopt）する
//   2. 元の Runtime に status 問い合わせ（RuntimeTransport.status）をして実行結果の証拠（evidence）を得る
//   3. 証拠が有効なら、dispatch 権の取得（claimDispatch）やフェンスをせず、1 回の直接書き込み
//      （ToolExecutionRepository.resolveUnsettled）で SETTLED にする
//   4. 証拠が得られない・不正なら、ツールを再実行（replay）せず未確定のまま残す
// 対象実装: runtime-broker/.../service/RuntimeBrokerService.java の acquire() / getExecution() 周辺。
// テストでは java.lang.reflect.Proxy で Transport とリポジトリを動的にラップし、
// 「呼ばれてはいけないメソッド」が呼ばれたら記録・失敗させることで副作用がないことを確かめている。
class TakeoverReconciliationTest {
    // 【補足】EXECUTING / CANCEL_REQUESTED / UNKNOWN の 3 件すべてが、acquire 時に status 問い合わせ 1 回ずつで
    // SETTLED になること。version が +1 だけ（直接 1 回の書き込み）で、dispatch の所有者・世代・リース期限・
    // キャンセル要求フラグ・最終シーケンスは元のまま（＝claim し直していない）であることを確認する。
    @Test
    void adoptionSettlesEachDispatchedStateWithoutClaimingOrFencing() throws Exception {
        Fixture fixture = new Fixture();
        List<ToolExecutionRecord> originals = new ArrayList<>();
        for (var state : List.of(ToolExecutionRecord.State.EXECUTING,
                ToolExecutionRecord.State.CANCEL_REQUESTED, ToolExecutionRecord.State.UNKNOWN)) {
            originals.add(fixture.execution(state.name(), state));
        }
        try (RuntimeBrokerService broker = fixture.broker(reference -> settled())) {
            fixture.acquire(broker);
            assertEquals(3, fixture.lookups.size());
            for (ToolExecutionRecord original : originals) {
                ToolExecutionRecord result = fixture.executions.findByExecutionCallId(original.getExecutionCallId());
                assertEquals(ToolExecutionRecord.State.SETTLED, result.getState());
                assertEquals(Map.of("executionStatus", "success", "output", "original result"), result.getResult());
                assertEquals(original.getVersion() + 1, result.getVersion(), "settlement must be one direct write");
                assertEquals(original.getDispatchOwner(), result.getDispatchOwner());
                assertEquals(original.getDispatchGeneration(), result.getDispatchGeneration());
                assertEquals(original.getDispatchLeaseUntil(), result.getDispatchLeaseUntil());
                assertEquals(original.isCancelRequested(), result.isCancelRequested());
                assertEquals(original.getLastSequence(), result.getLastSequence());
            }
        }
    }

    // 【補足】acquire 時点ではワーカーがまだ実行中（executing / cancel_requested）と答えた場合、DB は元の状態のまま。
    // その後 getExecution（状態取得 API）で再度問い合わせ、確定結果が返ってきたらそこで SETTLED にする。
    // @CsvSource は 1 行ごとに「DB の状態, ワーカーの応答, 最終 executionStatus」を渡す JUnit 5 のパラメータ指定。
    @ParameterizedTest
    @CsvSource({"EXECUTING, executing, success", "CANCEL_REQUESTED, cancel_requested, cancelled"})
    void statusSettlesExecutionThatWasStillRunningDuringAdoption(ToolExecutionRecord.State state,
            String workerState, String executionStatus) throws Exception {
        Fixture fixture = new Fixture();
        ToolExecutionRecord original = fixture.execution("running", state);
        Map<String, Object> settledResult = Map.of("executionStatus", executionStatus, "output", "original result");
        try (RuntimeBrokerService broker = fixture.broker(reference -> fixture.lookups.size() == 1
                ? CompletableFuture.completedFuture(Map.of("state", workerState))
                : CompletableFuture.completedFuture(Map.of("state", "settled", "result", settledResult)))) {
            fixture.acquire(broker);
            assertEquals(state, fixture.executions.findByExecutionCallId(original.getExecutionCallId()).getState());
            ToolExecutionRecord result = broker.getExecution(original.getHarnessSessionId(),
                    original.getRuntimeSessionId(), original.getExecutionCallId()).toCompletableFuture()
                    .get(10, TimeUnit.SECONDS);
            assertEquals(2, fixture.lookups.size());
            assertEquals(ToolExecutionRecord.State.SETTLED, result.getState());
            assertEquals(settledResult, result.getResult());
            assertEquals(original.getVersion() + 1, result.getVersion());
            assertEquals(original.getDispatchOwner(), result.getDispatchOwner());
            assertEquals(original.getDispatchGeneration(), result.getDispatchGeneration());
            assertEquals(original.isCancelRequested(), result.isCancelRequested());
            assertTrue(fixture.unexpectedTransportCalls.isEmpty(), fixture.unexpectedTransportCalls.toString());
            assertTrue(fixture.unexpectedRepositoryCalls.isEmpty(), fixture.unexpectedRepositoryCalls.toString());
        }
    }

    // 【補足】元の Runtime が使えなくなった（isUsable=false）後の getExecution は、
    // runtime_execution_evidence_unavailable（409）で拒否し、DB は一切変更しない。
    // 証拠なしに推測で確定させると、実際の実行結果と食い違う危険があるため。
    @Test
    void statusRefusesWhenTheOriginalRuntimeCanNoLongerAnswer() throws Exception {
        Fixture fixture = new Fixture();
        ToolExecutionRecord original = fixture.execution("lost-runtime", ToolExecutionRecord.State.EXECUTING);
        try (RuntimeBrokerService broker = fixture.broker(reference ->
                CompletableFuture.completedFuture(Map.of("state", "executing")))) {
            fixture.acquire(broker);
            fixture.usable = false;
            ExecutionException failure = assertThrows(ExecutionException.class, () -> broker.getExecution(
                    original.getHarnessSessionId(), original.getRuntimeSessionId(), original.getExecutionCallId())
                    .toCompletableFuture().get(10, TimeUnit.SECONDS));
            RuntimeBrokerException refusal = assertInstanceOf(RuntimeBrokerException.class, failure.getCause());
            assertEquals(409, refusal.getStatusCode());
            assertEquals("runtime_execution_evidence_unavailable", refusal.getCode());
            assertEquals(1, fixture.lookups.size());
            ToolExecutionRecord stored = fixture.executions.findByExecutionCallId(original.getExecutionCallId());
            assertEquals(original.getState(), stored.getState());
            assertEquals(original.getVersion(), stored.getVersion());
        }
    }

    // 【補足】自分自身（同じ owner）が dispatch 中の実行は、引き継ぎ対象ではないので status 問い合わせをしない。
    // 台帳（ledger = DB の実行記録）の値をそのまま返す。
    @Test
    void statusKeepsItsOwnDispatchOnTheLedgerPath() throws Exception {
        Fixture fixture = new Fixture();
        String owner = "replacement-" + UUID.randomUUID();
        try (RuntimeBrokerService broker = fixture.broker(owner, reference -> settled())) {
            fixture.acquire(broker);
            ToolExecutionRecord original = fixture.execution("local", ToolExecutionRecord.State.EXECUTING,
                    Duration.ofMinutes(5), owner);
            ToolExecutionRecord result = broker.getExecution(original.getHarnessSessionId(),
                    original.getRuntimeSessionId(), original.getExecutionCallId()).toCompletableFuture()
                    .get(10, TimeUnit.SECONDS);
            assertTrue(fixture.lookups.isEmpty());
            assertEquals(ToolExecutionRecord.State.EXECUTING, result.getState());
            assertEquals(original.getVersion(), result.getVersion());
        }
    }

    // 【補足】ワーカーの status 応答が遅い（pending のまま返らない）場合でも、getExecution が操作リース（30 秒）
    // 満了まで待たされず、現在の状態（EXECUTING）を返すこと。同時に 2 回呼んでも両方すぐ返る。
    // 後から pending が完了すると、その結果で SETTLED になる（応答は捨てられない）。
    @Test
    void aSlowWorkerDoesNotHoldStatusUntilTheOperationLeaseExpires() throws Exception {
        Fixture fixture = new Fixture();
        fixture.operationLease = Duration.ofSeconds(30);
        ToolExecutionRecord original = fixture.execution("slow", ToolExecutionRecord.State.EXECUTING);
        CompletableFuture<Map<String, Object>> pending = new CompletableFuture<>();
        try (RuntimeBrokerService broker = fixture.broker(reference -> fixture.lookups.size() == 1
                ? CompletableFuture.completedFuture(Map.of("state", "executing")) : pending)) {
            fixture.acquire(broker);
            var first = broker.getExecution(original.getHarnessSessionId(), original.getRuntimeSessionId(),
                    original.getExecutionCallId());
            var concurrent = broker.getExecution(original.getHarnessSessionId(), original.getRuntimeSessionId(),
                    original.getExecutionCallId());
            assertEquals(ToolExecutionRecord.State.EXECUTING, first.toCompletableFuture().get(8, TimeUnit.SECONDS).getState());
            assertEquals(ToolExecutionRecord.State.EXECUTING, concurrent.toCompletableFuture().get(8, TimeUnit.SECONDS).getState());
            assertEquals(2, fixture.lookups.size());
            pending.complete(settled().toCompletableFuture().join());
            assertEquals(ToolExecutionRecord.State.SETTLED, fixture.executions
                    .findByExecutionCallId(original.getExecutionCallId()).getState());
        }
    }

    // 【補足】dispatch リースが既に期限切れの実行でも、claim し直さず元 Runtime の証拠から直接 SETTLED にする。
    // awaitLeaseExpiry で実時間待ちをしてリース切れの状態を作っている。
    @Test
    void expiredDispatchesSettleDirectlyFromOriginalRuntimeEvidence() throws Exception {
        Fixture fixture = new Fixture();
        ToolExecutionRecord original = fixture.execution("expired", ToolExecutionRecord.State.EXECUTING,
                Duration.ofSeconds(1));
        awaitLeaseExpiry(List.of(original));
        try (RuntimeBrokerService broker = fixture.broker(reference -> settled())) {
            fixture.acquire(broker);
            ToolExecutionRecord result = fixture.executions.findByExecutionCallId(original.getExecutionCallId());
            assertEquals(ToolExecutionRecord.State.SETTLED, result.getState());
            assertEquals(original.getVersion() + 1, result.getVersion());
            assertEquals(original.getDispatchOwner(), result.getDispatchOwner());
            assertEquals(original.getDispatchLeaseUntil(), result.getDispatchLeaseUntil());
        }
    }

    // 【補足】3 状態 × 3 種類の悪い応答（failure: 通信失敗、malformed: 不正な結果、pending: まだ実行中）の
    // 計 9 件はいずれも状態・version が変わらないこと。
    // 後半は takeoverOnly=false にして、同じ冪等キーで createExecution を呼んでも既存の実行 ID が返るだけで
    // ツールが再実行されない（UNKNOWN のまま、execute 等の Transport 呼び出しもない）ことを確認する。
    @Test
    void unavailableAndInvalidEvidenceStaysBlockedWithoutReplay() throws Exception {
        Fixture fixture = new Fixture();
        List<ToolExecutionRecord> originals = new ArrayList<>();
        for (var state : List.of(ToolExecutionRecord.State.EXECUTING,
                ToolExecutionRecord.State.CANCEL_REQUESTED, ToolExecutionRecord.State.UNKNOWN)) {
            for (String response : List.of("failure", "malformed", "pending")) {
                originals.add(fixture.execution(response + "-" + state, state, Duration.ofSeconds(1)));
            }
        }
        awaitLeaseExpiry(originals);
        try (RuntimeBrokerService broker = fixture.broker(reference -> {
            String call = (String) reference.get("callId");
            if (call.startsWith("failure")) {
                return CompletableFuture.failedFuture(new IllegalStateException("Runtime unavailable"));
            }
            return CompletableFuture.completedFuture(call.startsWith("malformed")
                    ? Map.of("state", "settled", "result", Map.of("executionStatus", "invalid"))
                    : Map.of("state", "executing"));
        })) {
            fixture.acquire(broker);
            assertEquals(originals.size(), fixture.lookups.size());
            for (ToolExecutionRecord original : originals) {
                ToolExecutionRecord stored = fixture.executions.findByExecutionCallId(original.getExecutionCallId());
                assertEquals(original.getState(), stored.getState());
                assertEquals(original.getVersion(), stored.getVersion());
            }
        }
        fixture.takeoverOnly = false;
        try (RuntimeBrokerService broker = fixture.broker(reference ->
                CompletableFuture.completedFuture(Map.of("state", "unknown")))) {
            fixture.acquire(broker);
            for (ToolExecutionRecord original : originals) {
                assertEquals(original.getExecutionCallId(), broker.createExecution(original.getHarnessSessionId(),
                        original.getRuntimeSessionId(), original.getIdempotencyKey(), original.getReference())
                        .toCompletableFuture().get(10, TimeUnit.SECONDS).getExecutionCallId());
                assertEquals(ToolExecutionRecord.State.UNKNOWN,
                        fixture.executions.findByExecutionCallId(original.getExecutionCallId()).getState());
            }
            assertTrue(fixture.unexpectedTransportCalls.isEmpty(), fixture.unexpectedTransportCalls.toString());
        }
    }

    // 【補足】status 応答がハング（pending）した実行はタイムアウトで UNKNOWN のまま残し、他の実行の照合は続ける。
    // その後ハングしていた応答が遅れて届いても、もう書き込まない（version 不変）。
    // 遅延応答で書き込むと、既に別の判断で進んだ状態を上書きしてしまう恐れがあるため。
    @Test
    void hungStatusTimesOutAndCannotSettleFromALateResponse() throws Exception {
        Fixture fixture = new Fixture();
        fixture.execution("hung-a", ToolExecutionRecord.State.UNKNOWN);
        fixture.execution("hung-b", ToolExecutionRecord.State.UNKNOWN);
        var pending = new CompletableFuture<Map<String, Object>>();
        try (RuntimeBrokerService broker = fixture.broker(reference -> fixture.lookups.size() == 1 ? pending : settled())) {
            fixture.acquire(broker);
            assertEquals(2, fixture.lookups.size());
            String pendingId = fixture.saved.id + fixture.lookups.getFirst();
            ToolExecutionRecord unresolved = fixture.executions.findByExecutionCallId(pendingId);
            assertEquals(ToolExecutionRecord.State.UNKNOWN, unresolved.getState());
            assertTrue(fixture.executions.findByExecutionCallId(fixture.saved.id + fixture.lookups.getLast()).isSettled());
            pending.complete(settled().toCompletableFuture().join());
            assertEquals(unresolved.getVersion(), fixture.executions.findByExecutionCallId(pendingId).getVersion());
        }
    }

    // 【補足】2 件目の確定書き込み（resolveUnsettled）で DB 障害を起こすと acquire 全体が失敗し、1 件目だけが確定済み。
    // リトライ時は確定済みの 1 件には問い合わせず、残り 2 件だけを照合して全件確定にする（途中再開が冪等）。
    @Test
    void storageFailureAbortsAcquisitionAndRetrySkipsCommittedSettlements() throws Exception {
        Fixture fixture = new Fixture();
        List<ToolExecutionRecord> originals = new ArrayList<>();
        for (int index = 0; index < 3; index++) {
            originals.add(fixture.execution("storage-" + index, ToolExecutionRecord.State.UNKNOWN));
        }
        fixture.failSettlementNumber = 2;
        try (RuntimeBrokerService broker = fixture.broker(reference -> settled())) {
            assertThrows(java.util.concurrent.ExecutionException.class, () -> fixture.acquire(broker));
            assertEquals(2, fixture.lookups.size());
            assertEquals(1, originals.stream().map(record -> fixture.executions.findByExecutionCallId(
                    record.getExecutionCallId())).filter(ToolExecutionRecord::isSettled).count());
            String committed = fixture.lookups.getFirst();
            fixture.failSettlementNumber = 0;
            fixture.lookups.clear();
            fixture.acquire(broker);
            assertEquals(2, fixture.lookups.size());
            assertFalse(fixture.lookups.contains(committed));
            assertTrue(originals.stream().allMatch(record -> fixture.executions.findByExecutionCallId(
                    record.getExecutionCallId()).isSettled()));
        }
    }

    // 【補足】未確定の実行はページ単位（100 件ずつ）で走査される。最初の 100 件が解決できない（unknown）場合でも
    // 後続の 3 件が飢餓（starvation: 永遠に処理されない）にならず確定されること、
    // 各実行への問い合わせは 1 回ずつ（重複なし）、PREPARED / DISPATCHING は対象外、
    // 別 Session（other-session）の UNKNOWN 実行には触れないことを確認する。
    @Test
    void unresolvedFirstPageDoesNotStarveLaterExecutionsOrScanOtherSessions() throws Exception {
        Fixture fixture = new Fixture();
        List<ToolExecutionRecord> originals = new ArrayList<>();
        for (int index = 0; index < 103; index++) {
            originals.add(fixture.execution("page-" + index, ToolExecutionRecord.State.UNKNOWN));
        }
        fixture.execution("prepared", ToolExecutionRecord.State.PREPARED);
        fixture.execution("dispatching", ToolExecutionRecord.State.DISPATCHING);
        var foreign = new RuntimeRecoveryContract.Fixture(fixture.bindings, fixture.sessions, fixture.executions,
                "other-session");
        ToolExecutionRecord foreignPrepared = foreign.prepare("untouched");
        ToolExecutionRecord foreignClaim = fixture.executions.claimDispatch(foreignPrepared.getExecutionCallId(),
                "other-broker", Duration.ofMinutes(5));
        ToolExecutionRecord foreignUnknown = fixture.executions.compareAndSet(foreignClaim,
                foreignClaim.withState(ToolExecutionRecord.State.UNKNOWN, false),
                foreignClaim.getDispatchOwner(), foreignClaim.getDispatchGeneration());
        try (RuntimeBrokerService broker = fixture.broker(reference -> fixture.lookups.size() <= 100
                ? CompletableFuture.completedFuture(Map.of("state", "unknown")) : settled())) {
            fixture.acquire(broker);
            assertEquals(103, fixture.lookups.size());
            assertEquals(103, new HashSet<>(fixture.lookups).size());
            assertEquals(3, originals.stream().map(record -> fixture.executions.findByExecutionCallId(
                    record.getExecutionCallId())).filter(ToolExecutionRecord::isSettled).count());
            assertEquals(foreignUnknown.getVersion(), fixture.executions.findByExecutionCallId(
                    foreignUnknown.getExecutionCallId()).getVersion());
        }
    }

    // 【補足】照合スキャンの途中で Broker を close したら:
    // - 進行中の acquire は失敗し、close 後に届いた応答では書き込まない（確定は 1 件のまま）
    // - 次の Broker（replacement）は確定済みの行を飛ばし、残り 3 件だけを照合する
    @Test
    void closingMidScanPreventsLateWritesAndReplacementSkipsSettledRows() throws Exception {
        Fixture fixture = new Fixture();
        List<ToolExecutionRecord> originals = new ArrayList<>();
        for (int index = 0; index < 4; index++) {
            originals.add(fixture.execution("interrupted-" + index, ToolExecutionRecord.State.UNKNOWN));
        }
        var pending = new CompletableFuture<Map<String, Object>>();
        var secondLookup = new CompletableFuture<Void>();
        try (RuntimeBrokerService broker = fixture.broker(reference -> {
            if (fixture.lookups.size() == 1) {
                return settled();
            }
            secondLookup.complete(null);
            return pending;
        })) {
            var acquisition = broker.acquire(fixture.saved.session.getSession().getHarnessSessionId(),
                    fixture.saved.session.getRuntimeSessionId(), "bootstrap").toCompletableFuture();
            secondLookup.get(5, TimeUnit.SECONDS);
            assertEquals(2, fixture.lookups.size());
            assertFalse(acquisition.isDone());
            broker.close();
            pending.complete(settled().toCompletableFuture().join());
            assertThrows(java.util.concurrent.ExecutionException.class, () -> acquisition.get(5, TimeUnit.SECONDS));
            assertEquals(2, fixture.lookups.size());
            assertEquals(1, originals.stream().map(record -> fixture.executions.findByExecutionCallId(
                    record.getExecutionCallId())).filter(ToolExecutionRecord::isSettled).count());
        }
        String alreadySettled = fixture.lookups.getFirst();
        fixture.lookups.clear();
        try (RuntimeBrokerService replacement = fixture.broker(reference -> settled())) {
            fixture.acquire(replacement);
            assertEquals(3, fixture.lookups.size());
            assertFalse(fixture.lookups.contains(alreadySettled));
            assertTrue(originals.stream().allMatch(record -> fixture.executions.findByExecutionCallId(
                    record.getExecutionCallId()).isSettled()));
        }
    }

    // 【補足】status 問い合わせ中に、別経路（本来の dispatch 所有者）が先に結果を書き込んだ場合は、その書き込みが勝つ。
    // 照合側は後から上書きしない（version は +1 のみ、結果は "concurrent result" のまま）。
    // compareAndSet の楽観ロックにより、古い version を前提にした書き込みは失敗するため。
    @Test
    void concurrentTerminalWriteWinsOverStatusEvidence() throws Exception {
        Fixture fixture = new Fixture();
        ToolExecutionRecord original = fixture.execution("race", ToolExecutionRecord.State.EXECUTING);
        try (RuntimeBrokerService broker = fixture.broker(reference -> {
            assertNotNull(fixture.executions.compareAndSet(original, original.withResult(
                    Map.of("executionStatus", "error", "output", "concurrent result"), 7, java.time.Instant.now()),
                    original.getDispatchOwner(), original.getDispatchGeneration()));
            return settled();
        })) {
            fixture.acquire(broker);
            ToolExecutionRecord stored = fixture.executions.findByExecutionCallId(original.getExecutionCallId());
            assertEquals(Map.of("executionStatus", "error", "output", "concurrent result"), stored.getResult());
            assertEquals(7, stored.getLastSequence());
            assertEquals(original.getVersion() + 1, stored.getVersion());
        }
    }

    // 【補足】ワーカーが「確定済み（settled）」と答える標準応答。
    private static CompletionStage<Map<String, Object>> settled() {
        return CompletableFuture.completedFuture(Map.of("state", "settled", "result",
                Map.of("executionStatus", "success", "output", "original result")));
    }

    // 【補足】渡した実行記録のうち最も遅い dispatch リース期限 + 20ms まで実時間で待ち、全てが期限切れであることを確認する。
    private static void awaitLeaseExpiry(List<ToolExecutionRecord> records) throws InterruptedException {
        Instant latest = records.stream().map(ToolExecutionRecord::getDispatchLeaseUntil)
                .max(Instant::compareTo).orElseThrow();
        Thread.sleep(Math.max(0, Duration.between(Instant.now(), latest.plusMillis(20)).toMillis()));
        assertTrue(records.stream().noneMatch(record -> record.hasLiveDispatchAt(Instant.now())));
    }

    // 【補足】テスト用の組み立て一式。
    // - lookups: status 問い合わせされた callId の記録（何件・どれに問い合わせたかの検証用）
    // - unexpectedTransportCalls / unexpectedRepositoryCalls: 呼ばれてはいけない呼び出しの記録
    // - usable: Provisioner.isUsable の戻り値（元 Runtime が使えるか）
    // - takeoverOnly: true の間はリポジトリを監視付き Proxy で包み、claim / fence 系の呼び出しを禁止する
    // - failSettlementNumber: 何回目の resolveUnsettled で DB 障害を起こすか（0 なら起こさない）
    // CopyOnWriteArrayList は非同期スレッドから追加されても安全に読めるスレッドセーフなリスト。
    private static final class Fixture {
        final RuntimeBindingRepository bindings;
        final RuntimeSessionRepository sessions;
        final ToolExecutionRepository executions;
        final RuntimeRecoveryContract.Fixture saved;
        final List<String> lookups = new CopyOnWriteArrayList<>();
        final List<String> unexpectedTransportCalls = new CopyOnWriteArrayList<>();
        final List<String> unexpectedRepositoryCalls = new CopyOnWriteArrayList<>();
        Duration operationLease = Duration.ofSeconds(1);
        boolean usable = true;
        boolean takeoverOnly = true;
        int settlements;
        int failSettlementNumber;

        Fixture() {
            var source = new JdbcDataSource();
            source.setURL("jdbc:h2:mem:takeover-" + UUID.randomUUID()
                    + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
            com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema.initialize(source);
            bindings = new JdbcRuntimeBindingRepository(source,
                    new AesGcmSecretProtector("test-key", new byte[32]));
            sessions = new JdbcRuntimeSessionRepository(source);
            executions = new JdbcToolExecutionRepository(source);
            saved = new RuntimeRecoveryContract.Fixture(bindings, sessions, executions, "takeover");
            // 【補足】準備で取った操作リースを手放し、別 Broker が引き継げる状態にする（元 Broker が落ちた状況の再現）。
            bindings.releaseOperation(saved.binding.getBindingId(), "recovery", saved.binding.getOperationGeneration());
        }

        ToolExecutionRecord execution(String id, ToolExecutionRecord.State state) {
            return execution(id, state, Duration.ofMinutes(5));
        }

        ToolExecutionRecord execution(String id, ToolExecutionRecord.State state, Duration duration) {
            return execution(id, state, duration, "dead-broker");
        }

        // 【補足】指定状態の実行記録を作るヘルパー。PREPARED ならそのまま、DISPATCHING なら claim まで、
        // それ以外（EXECUTING / CANCEL_REQUESTED / UNKNOWN）は claim 後に compareAndSet で状態を進める。
        // owner の既定値 "dead-broker" は、落ちた元の Broker を表す。
        ToolExecutionRecord execution(String id, ToolExecutionRecord.State state, Duration duration, String owner) {
            ToolExecutionRecord prepared = saved.prepare(id);
            if (state == ToolExecutionRecord.State.PREPARED) {
                return prepared;
            }
            ToolExecutionRecord claimed = executions.claimDispatch(prepared.getExecutionCallId(), owner,
                    duration);
            if (state == ToolExecutionRecord.State.DISPATCHING) {
                return claimed;
            }
            return executions.compareAndSet(claimed, claimed.withState(state,
                    state == ToolExecutionRecord.State.CANCEL_REQUESTED),
                    claimed.getDispatchOwner(), claimed.getDispatchGeneration());
        }

        void acquire(RuntimeBrokerService broker) throws Exception {
            broker.acquire(saved.session.getSession().getHarnessSessionId(), saved.session.getRuntimeSessionId(),
                    "bootstrap").toCompletableFuture().get(10, TimeUnit.SECONDS);
            assertTrue(unexpectedTransportCalls.isEmpty(), unexpectedTransportCalls.toString());
            assertTrue(unexpectedRepositoryCalls.isEmpty(), unexpectedRepositoryCalls.toString());
        }

        RuntimeBrokerService broker(Function<Map<String, Object>, CompletionStage<Map<String, Object>>> status) {
            return broker("replacement-" + UUID.randomUUID(), status);
        }

        // 【補足】テスト対象の RuntimeBrokerService を組み立てる。status 引数は、ワーカーへの status 問い合わせに
        // どう答えるかを決める関数（reference → 応答）で、テストごとに差し替える。
        RuntimeBrokerService broker(String owner,
                Function<Map<String, Object>, CompletionStage<Map<String, Object>>> status) {
            RuntimeProvisioner provisioner = new RuntimeProvisioner() {
                @Override
                public String kind() { return "test-supervisor"; }

                @Override
                public boolean isUsable(RuntimeLease lease) { return usable; }

                @Override
                public CompletionStage<RuntimeLease> provision(RuntimeProvisionRequest request) {
                    throw new AssertionError("Takeover must adopt the original Runtime");
                }

                @Override
                public CompletionStage<RuntimeObservation> reconcile(RuntimeProvisionRequest request,
                        RuntimeProvisionSeed seed, RuntimeResourceHandle handle, RuntimeLease lease) {
                    assertEquals(saved.binding.getGeneration(), lease.getEpoch());
                    return CompletableFuture.completedFuture(RuntimeObservation.ready(handle, lease.getEndpoint(),
                            lease.getRuntimeInstanceId(), lease.getLeaseId(), lease.getEpoch()));
                }
            };
            // 【補足】java.lang.reflect.Proxy による動的プロキシ（Mockito のようなモックを手書きしたもの）。
            // attest / status / reclaimMount だけ許可し、それ以外（execute 等）が呼ばれたら記録して失敗させる。
            // status では、元のリース ID・エポック・Session に対して問い合わせていることを assert で確認する。
            RuntimeTransport transport = (RuntimeTransport) Proxy.newProxyInstance(
                    RuntimeTransport.class.getClassLoader(), new Class<?>[] {RuntimeTransport.class},
                    (proxy, method, args) -> {
                        if (method.getName().equals("attest")) {
                            RuntimeLease lease = (RuntimeLease) args[0];
                            RuntimeProvisionRequest request = (RuntimeProvisionRequest) args[1];
                            RuntimeProvisionSeed seed = (RuntimeProvisionSeed) args[2];
                            return CompletableFuture.completedFuture(new RuntimeAttestation(
                                    lease.getRuntimeInstanceId(), seed.getGatewayIncarnation(), lease.getLeaseId(),
                                    lease.getEpoch(), request.getScope(), seed.getProvisionRequestId()));
                        }
                        if (method.getName().equals("status")) {
                            RuntimeLease lease = (RuntimeLease) args[0];
                            RuntimeSession session = (RuntimeSession) args[1];
                            assertEquals(saved.binding.getLease().getLeaseId(), lease.getLeaseId());
                            assertEquals(saved.binding.getLease().getEpoch(), lease.getEpoch());
                            assertEquals(saved.session.getRuntimeSessionId(), session.getRuntimeSessionId());
                            @SuppressWarnings("unchecked")
                            Map<String, Object> reference = (Map<String, Object>) args[2];
                            lookups.add((String) reference.get("callId"));
                            return status.apply(reference);
                        }
                        if (method.getName().equals("reclaimMount")) {
                            // A held mount stays as it is; only one a
                            // recovery-block handback freed is claimed again.
                            // 保持中のマウントはそのままとし、回復ブロック時の返却で解放されたものだけを再び取得
                            // する。
                            return CompletableFuture.completedFuture(null);
                        }
                        unexpectedTransportCalls.add(method.getName());
                        throw new AssertionError("Takeover must not invoke transport " + method.getName());
                    });
            // 【補足】本物のリポジトリ（executions）に委譲する監視付きプロキシ。
            // resolveUnsettled の呼び出し回数を数えて指定回で障害を注入し、takeoverOnly 中は claim / fence 系を禁止する。
            // method.invoke の例外は InvocationTargetException に包まれるので、中身（getCause）を投げ直している。
            ToolExecutionRepository observed = (ToolExecutionRepository) Proxy.newProxyInstance(
                    ToolExecutionRepository.class.getClassLoader(), new Class<?>[] {ToolExecutionRepository.class},
                    (proxy, method, args) -> {
                        if (method.getName().equals("resolveUnsettled") && ++settlements == failSettlementNumber) {
                            throw new IllegalStateException("Ledger write unavailable");
                        }
                        if (takeoverOnly) {
                            if (List.of("claimDispatch", "renewDispatch", "requestCancel", "compareAndSet")
                                    .contains(method.getName())) {
                                unexpectedRepositoryCalls.add(method.getName());
                                throw new AssertionError("Takeover must not claim or fence dispatch: " + method.getName());
                            }
                        }
                        try {
                            return method.invoke(executions, args);
                        } catch (InvocationTargetException error) {
                            throw error.getCause();
                        }
                    });
            return new RuntimeBrokerService(id -> CompletableFuture.completedFuture(saved.session.getSession().getScope()),
                    provisioner, transport, bindings, sessions, takeoverOnly ? observed : executions,
                    owner, operationLease, Duration.ofSeconds(1));
        }
    }
}
