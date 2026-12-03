package com.alibaba.qwen.code.runtimebroker.service;

import com.alibaba.qwen.code.runtimebroker.ExecutionReconciliation;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.RuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBindingRegistry.SessionContext;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.spy;
import static org.mockito.Mockito.when;

// 【補足】このファイルの役割: RuntimeExecutionReconciler の単体テスト。
// RuntimeExecutionReconciler は、Broker の DB に記録されたツール実行の状態と、ワークスペース側 Worker が
// 持つ実際の状態を突き合わせる（reconcile）クラス。Worker に status / statusV4 で問い合わせ、
// 結果不明（UNKNOWN）の実行を解決したり、計測付き結果（resultProtocol=4）を待ったりする。
// ここでは次の 2 点を検証する:
//   - Broker 終了でリトライが捨てられても、待ち合わせが操作予算内でタイムアウトとして必ず終わること
//   - 同じ実行への観測（observeExecution）が重なっても Worker への問い合わせは 1 回に集約されること
// ExecutionObservationCooldown は「直近に問い合わせた実行をしばらく再問い合わせしない」ための仕組み。
class RuntimeExecutionReconcilerTest {
    // 【補足】計測付き結果の待機 measuredResult() は、Worker が executing を返す間 scheduler で再問い合わせを
    // 予約する。ここでは scheduler をモック（予約しても何も実行しない＝リトライが捨てられた状態）にし、
    // さらに closed=true・cancelPendingOperations()・shutdownNow() で Broker 終了を模擬する。
    // それでも待機 future が操作予算（Duration.ofMillis(100)）経過後に TimeoutException で終わり、
    // 呼び出し元が永遠に待たされないことを確認する（@Timeout(5) はテスト自体のハング防止）。
    @Test
    @Timeout(5)
    void droppedMeasurementRetryAfterSchedulerShutdownStillCompletesWithinTheOperationBudget() {
        var scheduler = mock(ScheduledExecutorService.class);
        var registry = mock(RuntimeBindingRegistry.class);
        var state = mock(RuntimeExecutionState.class);
        var executions = mock(ToolExecutionRepository.class);
        var transport = mock(RuntimeTransport.class);
        var original = mock(ToolExecutionRecord.class);
        var context = mock(SessionContext.class);
        var session = mock(RuntimeSession.class);
        var lease = mock(RuntimeLease.class);
        var closed = new AtomicBoolean();
        Clock clock = Clock.systemUTC();
        when(original.isSettled()).thenReturn(true);
        when(original.getReference()).thenReturn(Map.of("resultProtocol", 4));
        when(original.getResult()).thenReturn(Map.of("executionStatus", "success"));
        when(original.getExecutionCallId()).thenReturn("execution");
        when(original.getHarnessSessionId()).thenReturn("harness");
        when(original.getRuntimeSessionId()).thenReturn("runtime");
        when(registry.requireReadySession("harness", "runtime")).thenReturn(CompletableFuture.completedFuture(context));
        when(state.requireExecution(context, "execution")).thenReturn(original);
        when(context.session()).thenReturn(session);
        when(context.lease()).thenReturn(lease);
        when(transport.statusV4(eq(lease), eq(session), any(), eq(0L)))
                .thenReturn(CompletableFuture.completedFuture(Map.of("state", "executing", "lastSequence", 1L)));
        var reconciler = new RuntimeExecutionReconciler(registry, state, executions,
                mock(RuntimeProvisioner.class), transport, null, Duration.ofMillis(100), clock, scheduler,
                closed, new ExecutionObservationCooldown(clock, scheduler));
        var waiting = reconciler.measuredResult(original, 0).toCompletableFuture();
        closed.set(true);
        reconciler.cancelPendingOperations();
        scheduler.shutdownNow();
        var failure = assertThrows(ExecutionException.class, () -> waiting.get(2, TimeUnit.SECONDS));
        assertTrue(failure.getCause() instanceof TimeoutException);
    }

    // 【補足】クールダウンの刻印（stamp）中に来た 2 人目の観測者が、Worker を再度呼ばずに進行中の問い合わせに
    // 合流（join）することを確認する。@CsvSource で failed（Worker 失敗か）× measured（statusV4 か status か）
    // の 4 通りを実行する。手順:
    //   1. 1 人目の observeExecution() が Worker に問い合わせ、応答後に cooldown.stamp() に入る
    //      （spy + doAnswer で stamp の中をラッチで止める）
    //   2. その隙間に 2 人目の observeExecution() を呼ぶ → 問い合わせ回数 lookups は 1 のまま、結果は未完了
    //   3. ラッチを解放 → 2 人とも同じ結果（または同じ例外）を受け取る
    //   4. その後の 3 人目は完了済みクールダウンに当たり、Worker を呼ばず UNRESOLVED を返す
    // 「予約の削除」と「クールダウンの刻印」の間に呼び出し元がすり抜けて Worker を二重に叩く競合を防ぐ検証。
    @ParameterizedTest
    @CsvSource({"false,false", "false,true", "true,false", "true,true"})
    @Timeout(15)
    void anObserverDuringCooldownStampJoinsTheLookupInsteadOfCallingTheWorkerAgain(boolean failed, boolean measured) throws Exception {
        var scheduler = Executors.newSingleThreadScheduledExecutor();
        var entered = new CountDownLatch(1);
        var release = new CountDownLatch(1);
        var closed = new AtomicBoolean();
        Clock clock = Clock.fixed(Instant.parse("2026-11-01T00:00:00Z"), ZoneOffset.UTC);
        var cooldown = spy(new ExecutionObservationCooldown(clock, scheduler));
        doAnswer(call -> {
            entered.countDown();
            assertTrue(release.await(5, TimeUnit.SECONDS), "cooldown stamp was not released");
            return call.callRealMethod();
        }).when(cooldown).stamp(eq("execution"), any());

        var registry = mock(RuntimeBindingRegistry.class);
        var state = mock(RuntimeExecutionState.class);
        var executions = mock(ToolExecutionRepository.class);
        var provisioner = mock(RuntimeProvisioner.class);
        var transport = mock(RuntimeTransport.class);
        var unknown = mock(ToolExecutionRecord.class);
        var context = mock(SessionContext.class);
        var binding = mock(RuntimeBindingRecord.class);
        var session = mock(RuntimeSession.class);
        var lease = mock(RuntimeLease.class);
        when(unknown.getExecutionCallId()).thenReturn("execution");
        when(unknown.getState()).thenReturn(ToolExecutionRecord.State.UNKNOWN);
        when(unknown.getBindingId()).thenReturn("binding");
        when(unknown.getRuntimeGeneration()).thenReturn(7L);
        when(unknown.getReference()).thenReturn(measured ? Map.of("callId", "call", "resultProtocol", 4) : Map.of("callId", "call"));
        when(state.requireOwnedExecution("harness", "runtime", "execution")).thenReturn(unknown);
        when(executions.findByExecutionCallId("execution")).thenReturn(unknown);
        when(registry.session("runtime")).thenReturn(CompletableFuture.completedFuture(context));
        when(registry.hasBinding("binding")).thenReturn(true);
        when(context.session()).thenReturn(session);
        when(context.binding()).thenReturn(binding);
        when(context.lease()).thenReturn(lease);
        when(session.getHarnessSessionId()).thenReturn("harness");
        when(binding.getBindingId()).thenReturn("binding");
        when(binding.getGeneration()).thenReturn(7L);
        when(provisioner.isUsable(lease)).thenReturn(true);
        var answer = new CompletableFuture<Map<String, Object>>();
        var lookups = new AtomicInteger();
        if (measured) {
            when(transport.statusV4(eq(lease), eq(session), any(), eq(0L))).thenAnswer(call -> {
                lookups.incrementAndGet();
                return answer;
            });
        } else {
            when(transport.status(eq(lease), eq(session), any(), eq(0L))).thenAnswer(call -> {
                lookups.incrementAndGet();
                return answer;
            });
        }
        var reconciler = new RuntimeExecutionReconciler(registry, state, executions, provisioner, transport,
                null, Duration.ofSeconds(10), clock, scheduler, closed, cooldown);
        Thread completer = null;
        try {
            var first = reconciler.observeExecution("harness", "runtime", "execution").toCompletableFuture();
            completer = Thread.ofPlatform().start(() -> {
                if (failed) {
                    answer.completeExceptionally(new IllegalStateException("worker unavailable"));
                } else {
                    answer.complete(measured ? Map.of("state", "executing", "lastSequence", 1L) : Map.of("state", "executing"));
                }
            });
            assertTrue(entered.await(5, TimeUnit.SECONDS), "lookup never reached cooldown stamp");
            var submitted = CompletableFuture.supplyAsync(() -> reconciler.observeExecution(
                    "harness", "runtime", "execution").toCompletableFuture());
            var joined = submitted.get(1, TimeUnit.SECONDS);
            assertEquals(1, lookups.get(), "a caller escaped between reservation removal and cooldown stamp");
            assertFalse(joined.isDone());
            release.countDown();
            completer.join(2000);
            assertFalse(completer.isAlive());
            if (failed) {
                assertThrows(CompletionException.class, first::join);
                assertThrows(CompletionException.class, joined::join);
            } else {
                assertEquals("executing", first.get(2, TimeUnit.SECONDS).getRuntimeState());
                assertEquals("executing", joined.get(2, TimeUnit.SECONDS).getRuntimeState());
            }
            assertEquals(ExecutionReconciliation.Outcome.UNRESOLVED,
                    reconciler.observeExecution("harness", "runtime", "execution").toCompletableFuture()
                            .get(2, TimeUnit.SECONDS).getOutcome());
            assertEquals(1, lookups.get(), "a sequential observer missed the completed cooldown");
        } finally {
            release.countDown();
            closed.set(true);
            reconciler.cancelPendingOperations();
            scheduler.shutdownNow();
            if (completer != null) {
                completer.join(2000);
            }
        }
    }
}
