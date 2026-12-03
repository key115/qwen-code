package com.alibaba.qwen.code.runtimebroker.service;

import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.RuntimePublicationVerifier;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBindingRegistry.SessionContext;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.argThat;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

// 【補足】このファイルの役割: RuntimeExecutionDispatcher の単体テスト。
// RuntimeExecutionDispatcher は Runtime Broker 内で「DB に予約済み（PREPARED）のツール実行を、
// ワークスペース側ランタイム（Worker）へ実際に送る」担当。RuntimeBrokerService から beginDispatch() で
// 呼ばれ、次の流れで動く:
//   1. claimDispatch / claimValidatedDispatch で実行行の操作権（dispatch claim）を DB 上で取得（DISPATCHING）
//   2. authorizeDispatch でバインディングの世代・所有者を確認して EXECUTING に進める
//   3. RuntimeTransport.execute / executeV3 で Worker に送信し、結果を RuntimeExecutionState に確定（settle）
//   4. 送信失敗時は markUnknown（結果不明）として記録
// 共有ワークスペース（workspace 単位分離）では、同じ実行行を別の試行が掴んでいることがあり、その場合は
// SharedDispatchWait が scheduler で定期的に再確認（tick）しながら待つ。
// テストの主眼は「どの終了経路でも PREPARED 行を取り残さない（settlePrepared で確定する）」ことと、
// 「確認応答（acknowledge）が正しい所有者・プロトコル版に届く」こと。
// モックの意図: DB リポジトリ・トランスポート・スケジューラはすべて Mockito のモック。scheduler.schedule()
// に渡された Runnable を ticks リストに溜め、テストから手動で run() することで、実時間を待たずに
// 定期処理を 1 回ずつ進めている。Clock も固定または可変（AtomicReference）にして期限を操作する。
// また private フィールド dispatches / sharedDispatchWait.awaiting をリフレクションで覗き、
// 内部の登録状態（待機中か、解除されたか）を検証している。
class RuntimeExecutionDispatcherTest {
    // 【補足】計測付き（MEASURED）プロファイルの共有ワークスペースで、確認応答 acknowledgeV4 が
    // 「ランタイムセッションの所有者（harness セッション）と実行行の所有者が一致するとき」だけ送られることを確認。
    // foreignOwner=true（別 harness のセッション）なら RuntimeBrokerException で失敗し、
    // Worker への acknowledgeV4 は一度も呼ばれない。共有ワークスペースで他人の実行を確認してしまうのを防ぐ。
    // @ParameterizedTest + @ValueSource で同じテストを true/false の 2 通り実行している。
    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void measuredAcknowledgementHonorsTheSessionOwnerOnSharedWorkspace(boolean foreignOwner) {
        var fixture = new Fixture();
        var scope = new RuntimeScope("tenant", "workspace", "1", "/workspace",
                WorkspaceExecutionProfile.MEASURED_CAPABILITY_DIGEST, "workspace");
        var request = new RuntimeProvisionRequest(scope, null, "local-process", "storage");
        when(fixture.binding.getRequest()).thenReturn(request);
        when(fixture.binding.getLease()).thenReturn(fixture.lease);
        when(fixture.binding.getBindingId()).thenReturn("binding");
        when(fixture.binding.getGeneration()).thenReturn(1L);
        var session = new RuntimeSession(foreignOwner ? "other-harness" : "harness", "runtime", "bootstrap", scope);
        when(fixture.sessions.findById(scope, "runtime")).thenReturn(new RuntimeSessionRecord(session,
                "binding", 1, RuntimeSessionRecord.State.READY, 0, Instant.now()));
        Map<String, Object> reference = Map.of("sessionId", "runtime", "promptId", "turn", "callId", "call",
                "argsDigest", "sha256:" + "a".repeat(64), "resultProtocol", 4);
        var result = Map.<String, Object>of("executionStatus", "success", "responseParts", java.util.List.of());
        var execution = new ToolExecutionRecord("execution", "idempotency", "binding", 1,
                "harness", "runtime", "turn", "call", "sha256:" + "a".repeat(64), reference,
                ToolExecutionRecord.State.SETTLED, "success", result, 1, false, null, null, 0, 0, Instant.now());
        when(fixture.transport.acknowledgeV4(fixture.lease, session, reference, result, null))
                .thenReturn(CompletableFuture.completedFuture(null));
        var acknowledged = fixture.dispatcher.acknowledgePersistedTools(fixture.binding, execution).toCompletableFuture();
        if (foreignOwner) {
            var failure = assertThrows(java.util.concurrent.CompletionException.class, acknowledged::join);
            assertTrue(failure.getCause() instanceof RuntimeBrokerException);
            verify(fixture.transport, never()).acknowledgeV4(any(), any(), any(), any(), any());
        } else {
            acknowledged.join();
            verify(fixture.transport).acknowledgeV4(fixture.lease, session, reference, result, null);
        }
    }

    // 【補足】同じ実行に対して beginDispatch() が並行に 2 回呼ばれた場合の確認。
    // 1. 1 本目のスレッドが claimDispatch() の中で止まる（CountDownLatch で意図的にブロック）
    // 2. その間に 2 本目の beginDispatch() を呼ぶ → 予約（dispatches の登録）を共有するので、
    //    claimDispatch() は 1 回しか呼ばれず、transport.execute() もまだ呼ばれない
    // 3. ラッチを解放すると 1 本目が進み、execute() がちょうど 1 回呼ばれる
    // 二重送信（同じツールが Worker で 2 回実行される）を防ぐための検証。
    @Test
    @Timeout(15)
    void concurrentDispatchesShareReservationWhileClaimIsPending() throws Exception {
        var fixture = new Fixture();
        var entered = new CountDownLatch(1);
        var release = new CountDownLatch(1);
        var failure = new AtomicReference<Throwable>();
        when(fixture.executions.claimDispatch("execution", "broker", Fixture.LEASE)).thenAnswer(call -> {
            entered.countDown();
            assertTrue(release.await(5, TimeUnit.SECONDS), "claim was not released");
            return fixture.prepared;
        });
        Thread first = Thread.ofPlatform().start(() -> {
            try {
                fixture.dispatcher.beginDispatch(fixture.context, fixture.prepared);
            } catch (Throwable error) {
                failure.set(error);
            }
        });
        try {
            assertTrue(entered.await(5, TimeUnit.SECONDS), "dispatch never reached its claim");
            assertFalse(fixture.dispatcher.isInvoking("execution"));
            fixture.dispatcher.beginDispatch(fixture.context, fixture.prepared);
            verify(fixture.executions).claimDispatch("execution", "broker", Fixture.LEASE);
            verify(fixture.transport, never()).execute(any(), any(), any());
            release.countDown();
            first.join(2000);
            assertFalse(first.isAlive());
            assertNull(failure.get());
            assertTrue(fixture.dispatcher.isInvoking("execution"));
            verify(fixture.transport).execute(fixture.lease, fixture.session, Fixture.REFERENCE);
        } finally {
            release.countDown();
            first.join(2000);
            fixture.answer.complete(Fixture.RESULT);
        }
    }

    // 【補足】Worker 呼び出し完了後、結果を DB に永続化する（settleExecution / markUnknown）時点では、
    // 既に isInvoking()（呼び出し中集合 invocations）から外れていることを確認する。
    // doAnswer() で永続化メソッドが呼ばれた瞬間の isInvoking() を記録して検証している。
    // 永続化側が「まだ実行中」と誤認すると、状態の突き合わせ（reconcile）が誤判定するため。
    // failed=true は Worker 失敗 → markUnknown、false は成功 → settleExecution と
    // settleUnstartedBackgroundSiblings の経路。どちらでもリース更新タスク（renewal）が cancel される。
    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void invocationMembershipIsRemovedBeforeOutcomePersistence(boolean failed) {
        var fixture = new Fixture();
        var invokingAtPersistence = new AtomicBoolean(true);
        if (failed) {
            doAnswer(call -> {
                invokingAtPersistence.set(fixture.dispatcher.isInvoking("execution"));
                return null;
            }).when(fixture.state).markUnknown(fixture.executing);
        } else {
            doAnswer(call -> {
                invokingAtPersistence.set(fixture.dispatcher.isInvoking("execution"));
                return null;
            }).when(fixture.state).settleExecution(fixture.executing, Fixture.RESULT);
        }
        fixture.dispatcher.beginDispatch(fixture.context, fixture.prepared);
        assertTrue(fixture.dispatcher.isInvoking("execution"));
        if (failed) {
            fixture.answer.completeExceptionally(new IllegalStateException("worker unavailable"));
            verify(fixture.state).markUnknown(fixture.executing);
            verify(fixture.state, never()).settleExecution(any(), any());
        } else {
            fixture.answer.complete(Fixture.RESULT);
            verify(fixture.state).settleExecution(fixture.executing, Fixture.RESULT);
            verify(fixture.state).settleUnstartedBackgroundSiblings("execution", Fixture.RESULT);
            verify(fixture.state, never()).markUnknown(any());
        }
        assertFalse(invokingAtPersistence.get(), "persistence observed a completed invocation as running");
        assertFalse(fixture.dispatcher.isInvoking("execution"));
        verify(fixture.renewal).cancel(false);
    }

    // 【補足】claimDispatch() が同期的に例外を投げた場合、runtime_execution_dispatch_failed で失敗しつつ
    // 予約を解放し、次の beginDispatch() で再試行できることを確認する（予約が残ると永久に送れなくなる）。
    // thenThrow(...).thenReturn(...) で「1 回目は失敗、2 回目は成功」を表現している。
    @Test
    void synchronousClaimFailureReleasesReservationForRetry() {
        var fixture = new Fixture();
        when(fixture.executions.claimDispatch("execution", "broker", Fixture.LEASE))
                .thenThrow(new IllegalStateException("repository unavailable"))
                .thenReturn(fixture.prepared);
        var failure = assertThrows(RuntimeBrokerException.class,
                () -> fixture.dispatcher.beginDispatch(fixture.context, fixture.prepared));
        assertEquals("runtime_execution_dispatch_failed", failure.getCode());
        assertFalse(fixture.dispatcher.isInvoking("execution"));
        fixture.dispatcher.beginDispatch(fixture.context, fixture.prepared);
        verify(fixture.executions, times(2)).claimDispatch("execution", "broker", Fixture.LEASE);
        verify(fixture.transport).execute(fixture.lease, fixture.session, Fixture.REFERENCE);
        assertTrue(fixture.dispatcher.isInvoking("execution"));
        fixture.answer.complete(Fixture.RESULT);
    }

    // 【補足】cancelPendingOperations()（Broker の close() 時に呼ばれる）は「待機中の予約」だけを取り消し、
    // 既に Worker に送った呼び出し（answer の future）や、借りているスケジューラ・プロビジョナーを
    // 停止・close しないことを確認する。これらの所有者は Broker 本体なので、ここで閉じると二重解放になる。
    // 実行中の呼び出しはその後も正常に完了し、結果が settleExecution で確定される。
    @Test
    void cancellingReservationsKeepsPhysicalInvocationAndBorrowedResources() {
        var fixture = new Fixture();
        fixture.dispatcher.beginDispatch(fixture.context, fixture.prepared);
        fixture.dispatcher.cancelPendingOperations();
        assertFalse(fixture.answer.isCancelled());
        assertTrue(fixture.dispatcher.isInvoking("execution"));
        assertFalse(fixture.closed.get());
        verify(fixture.scheduler, never()).shutdown();
        verify(fixture.scheduler, never()).shutdownNow();
        verify(fixture.renewalScheduler, never()).shutdown();
        verify(fixture.renewalScheduler, never()).shutdownNow();
        verify(fixture.provisioner, never()).close();
        fixture.answer.complete(Fixture.RESULT);
        assertFalse(fixture.dispatcher.isInvoking("execution"));
        verify(fixture.state).settleExecution(fixture.executing, Fixture.RESULT);
        verify(fixture.renewal).cancel(false);
    }

    @Test
    void workspaceSharedAcknowledgementToleratesANullIsolationKey() {
        // R1-25: a workspace-isolated binding carries a null isolationKey by
        // construction. The acknowledgement identity check must skip the
        // session-equality arm for shared bindings (ownership still rests on
        // belongsTo + bindingId + generation + scope) instead of throwing an
        // NPE before acknowledgeV2 ever runs.
        // R1-25。Workspace 単位で分離されたバインディングは、構造上 isolationKey が null になる。
        // 確認応答の識別子検査では共有バインディングの場合にセッション等価判定を省き、acknowledgeV2
        // に入る前の NPE を防ぐ。所有権の判定には引き続き belongsTo、bindingId、generation、scope
        // を使う。
        var fixture = new Fixture();
        var scope = new RuntimeScope("tenant", "workspace", "1", "/workspace",
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "workspace");
        var request = new RuntimeProvisionRequest(scope, null,
                com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.EXTERNAL_WORKSPACE,
                "workspace");
        when(fixture.binding.getRequest()).thenReturn(request);
        when(fixture.binding.getLease()).thenReturn(fixture.lease);
        when(fixture.binding.getBindingId()).thenReturn("binding");
        when(fixture.binding.getGeneration()).thenReturn(7L);
        when(fixture.session.getScope()).thenReturn(scope);
        var record = mock(com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord.class);
        when(record.getSession()).thenReturn(fixture.session);
        when(fixture.sessions.findById(scope, "runtime")).thenReturn(record);
        var execution = mock(ToolExecutionRecord.class);
        var reference = Map.<String, Object>of("sessionId", "runtime", "promptId", "prompt",
                "callId", "call", "argsDigest", "digest", "dispatchMode", "deferred");
        when(execution.isSettled()).thenReturn(true);
        when(execution.getResult()).thenReturn(Map.<String, Object>of("executionStatus", "success"));
        when(execution.getReference()).thenReturn(reference);
        when(execution.belongsTo(record)).thenReturn(true);
        when(execution.getBindingId()).thenReturn("binding");
        when(execution.getRuntimeGeneration()).thenReturn(7L);
        when(execution.getRuntimeSessionId()).thenReturn("runtime");
        when(execution.getHarnessSessionId()).thenReturn("harness");
        when(fixture.transport.acknowledgeV2(fixture.lease, fixture.session, reference))
                .thenReturn(CompletableFuture.completedFuture(null));

        fixture.dispatcher.acknowledgePersistedTools(fixture.binding, execution)
                .toCompletableFuture().join();

        verify(fixture.transport).acknowledgeV2(fixture.lease, fixture.session, reference);
    }

    // R5-1/R1-10 second half: the drain's acknowledgement judged the Shell
    // placement by its publication type alone, so a deferred file Tool that
    // settled through the file arm could never be acknowledged or released.
    // R5-1/R1-10 の後半。ドレイン時の確認応答は Shell の配置を公開種別だけで判定していたため、
    // ファイル処理で確定した遅延ファイルツールは確認も解放もできなかった。
    @Test
    void deferredFileToolAcknowledgementOnTheExternalShellPlacementReachesV2() {
        var fixture = new Fixture();
        var scope = new RuntimeScope("tenant", "workspace", "1", "/workspace",
                WorkspaceExecutionProfile.EXTERNAL_SHELL_CAPABILITY_DIGEST, "session");
        var request = new RuntimeProvisionRequest(scope, "harness", "external-workspace", "workspace");
        when(fixture.binding.getRequest()).thenReturn(request);
        when(fixture.binding.getLease()).thenReturn(fixture.lease);
        when(fixture.binding.getBindingId()).thenReturn("binding");
        when(fixture.binding.getGeneration()).thenReturn(7L);
        when(fixture.session.getScope()).thenReturn(scope);
        assertTrue(WorkspaceExecutionProfile.isExternalShellRequest(request),
                "The request must be an external Shell");
        var record = mock(com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord.class);
        when(record.getSession()).thenReturn(fixture.session);
        when(fixture.sessions.findById(scope, "runtime")).thenReturn(record);
        var execution = mock(ToolExecutionRecord.class);
        var reference = Map.<String, Object>of("sessionId", "runtime", "promptId", "prompt",
                "callId", "call", "argsDigest", "digest", "dispatchMode", "deferred");
        when(execution.isSettled()).thenReturn(true);
        when(execution.getResult()).thenReturn(Map.<String, Object>of("executionStatus", "success"));
        when(execution.getReference()).thenReturn(reference);
        when(execution.belongsTo(record)).thenReturn(true);
        when(execution.getBindingId()).thenReturn("binding");
        when(execution.getRuntimeGeneration()).thenReturn(7L);
        when(execution.getRuntimeSessionId()).thenReturn("runtime");
        when(execution.getHarnessSessionId()).thenReturn("harness");
        when(fixture.transport.acknowledgeV2(fixture.lease, fixture.session, reference))
                .thenReturn(CompletableFuture.completedFuture(null));

        fixture.dispatcher.acknowledgePersistedTools(fixture.binding, execution)
                .toCompletableFuture().join();

        verify(fixture.transport).acknowledgeV2(fixture.lease, fixture.session, reference);
    }

    // 【補足】共有ワークスペースで実行行のスロットが他の試行に占有され続ける場合の待機動作を確認する。
    // claimValidatedDispatch() が常に null（取得できない）を返すようモックし、ticks を手動で回す。
    // - 待機間隔は初回 250ms、その後 100→200→400ms… と倍増し、上限 2000ms（指数バックオフ）
    // - 期限（コンストラクタ引数 v3ResultWindow ＝ このテストでは 10 秒）を過ぎると再登録をやめ、runtime_execution_conflict で終わる
    // - さらに PREPARED 行を dispatch_timeout の not_started で確定し、呼び出し元のポーリングに拒否を伝える
    // 匿名クラスの Clock は now（AtomicReference）を返すので、now.set() で時刻を進められる。
    @Test
    @Timeout(15)
    @SuppressWarnings("unchecked")
    void sharedDispatchWaitBacksOffAndAnswersConflictAtTheDeadline() throws Exception {
        var registry = mock(RuntimeBindingRegistry.class);
        var bindings = mock(RuntimeBindingRepository.class);
        var sessions = mock(RuntimeSessionRepository.class);
        var executions = mock(ToolExecutionRepository.class);
        var scheduler = mock(ScheduledExecutorService.class);
        var context = mock(SessionContext.class);
        var binding = mock(RuntimeBindingRecord.class);
        var session = mock(RuntimeSession.class);
        var prepared = mock(ToolExecutionRecord.class);
        var scope = new RuntimeScope("tenant", "workspace", "1", "/workspace",
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "workspace");
        var request = new RuntimeProvisionRequest(scope, null,
                com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.EXTERNAL_WORKSPACE,
                "workspace");
        when(binding.getRequest()).thenReturn(request);
        when(context.binding()).thenReturn(binding);
        when(context.session()).thenReturn(session);
        when(session.getScope()).thenReturn(scope);
        when(session.getHarnessSessionId()).thenReturn("harness");
        when(prepared.getExecutionCallId()).thenReturn("execution");
        when(prepared.getState()).thenReturn(ToolExecutionRecord.State.PREPARED);
        when(prepared.sameIdentity(prepared)).thenReturn(true);
        when(prepared.getReference()).thenReturn(Map.of("sessionId", "runtime", "dispatchMode", "deferred"));
        when(executions.findByExecutionCallId("execution")).thenReturn(prepared);
        when(executions.claimValidatedDispatch(eq("execution"), eq("broker"), any(Duration.class), any()))
                .thenReturn(null);
        var now = new AtomicReference<>(Instant.parse("2026-11-01T00:00:00Z"));
        var clock = new Clock() {
            @Override
            public java.time.ZoneId getZone() {
                return ZoneOffset.UTC;
            }

            @Override
            public Clock withZone(java.time.ZoneId zone) {
                return this;
            }

            @Override
            public Instant instant() {
                return now.get();
            }
        };
        var delays = new java.util.ArrayList<Long>();
        var ticks = new java.util.ArrayList<Runnable>();
        when(scheduler.schedule(any(Runnable.class), anyLong(), eq(TimeUnit.MILLISECONDS))).thenAnswer(call -> {
            ticks.add(call.getArgument(0));
            delays.add(call.getArgument(1));
            return mock(ScheduledFuture.class);
        });
        var dispatcher = new RuntimeExecutionDispatcher(registry, mock(RuntimeExecutionState.class), bindings,
                sessions, executions, mock(RuntimeProvisioner.class), mock(RuntimeTransport.class),
                mock(RuntimePublicationVerifier.class), "broker", Duration.ofSeconds(60),
                Duration.ofSeconds(10), clock, scheduler, mock(ScheduledExecutorService.class),
                new AtomicBoolean());
        dispatcher.beginDispatch(context, prepared, Map.of("toolName", "read_file", "input", Map.of()), null,
                com.alibaba.qwen.code.runtimebroker.VerifiedDispatchPayload.of("digest", "read_file"));
        // 【補足】private フィールド dispatches をリフレクションで取り出し、この実行の待機 future を得る。
        // future は外部に返されない（書き込み専用）ため、テストではこの方法でしか完了状態を観測できない。
        var field = RuntimeExecutionDispatcher.class.getDeclaredField("dispatches");
        field.setAccessible(true);
        var dispatches = (java.util.concurrent.ConcurrentMap<String, CompletableFuture<Void>>) field.get(dispatcher);
        var queued = dispatches.get("execution");
        assertNotNull(queued);

        // The occupant never settles: the wait must back off instead of
        // hammering the coordination thread at a fixed interval.
        // スロットの占有者は確定しない。待機側は固定間隔で調整用スレッドに負荷を掛け続けず、再試行間隔を
        // 延ばす必要がある。
        for (int index = 0; index < 8; index++) {
            assertFalse(queued.isDone());
            ticks.get(ticks.size() - 1).run();
        }
        assertEquals(250L, delays.get(0));
        assertEquals(100L, delays.get(1));
        assertEquals(200L, delays.get(2));
        assertEquals(400L, delays.get(3));
        assertEquals(2000L, delays.get(delays.size() - 1));
        assertFalse(queued.isDone());

        // Past the deadline the next tick answers a conflict instead of
        // rescheduling forever.
        // 期限を過ぎた後の次の定期処理は、再登録を続けず競合を返す。
        now.set(now.get().plus(Duration.ofSeconds(11)));
        int scheduled = ticks.size();
        ticks.get(ticks.size() - 1).run();
        assertEquals(scheduled, ticks.size());
        var error = assertThrows(java.util.concurrent.ExecutionException.class,
                () -> queued.get(1, TimeUnit.SECONDS));
        assertTrue(error.getCause() instanceof RuntimeBrokerException);
        assertEquals("runtime_execution_conflict", ((RuntimeBrokerException) error.getCause()).getCode());
        // The dispatch future is write-only (consumed solely by
        // cancelPendingOperations), so the conflict above never reaches the
        // caller on its own. The refusal must also be written through the
        // record: the stranded PREPARED execution is settled not_started with a
        // dispatch_timeout error, so the record the caller polls carries the
        // refusal instead of hanging PREPARED with no dispatch owner.
        // ディスパッチの future は cancelPendingOperations だけが使う書き込み専用のため、上記の競合は
        // それだけでは呼び出し元に届かない。拒否はレコードにも記録する。取り残された PREPARED の実行を
        // dispatch_timeout エラー付きの not_started で確定し、呼び出し元がポーリングするレコードに拒否を
        // 残す。配送担当のない PREPARED のままにはしない。
        verify(executions).settlePrepared(eq(prepared), argThat(result ->
                "not_started".equals(result.get("executionStatus"))
                        && result.get("error") instanceof Map<?, ?> refusal
                        && "dispatch_timeout".equals(refusal.get("type"))),
                any(Instant.class));
    }

    // 【補足】共有ディスパッチの待機中（tick の中）で、バインディングの受付検査 requireHarnessAdmission()
    // が runtime_binding_not_ready で失敗した場合の確認。待機 future はその例外で終わり、
    // 取り残された PREPARED 行は dispatch_failed の not_started で確定されなければならない。
    @Test
    void anExceptionalSharedDispatchExitSettlesTheStrandedPreparedRecord() throws Exception {
        var registry = mock(RuntimeBindingRegistry.class);
        var bindings = mock(RuntimeBindingRepository.class);
        var sessions = mock(RuntimeSessionRepository.class);
        var executions = mock(ToolExecutionRepository.class);
        var scheduler = mock(ScheduledExecutorService.class);
        var context = mock(SessionContext.class);
        var binding = mock(RuntimeBindingRecord.class);
        var session = mock(RuntimeSession.class);
        var prepared = mock(ToolExecutionRecord.class);
        var scope = new RuntimeScope("tenant", "workspace", "1", "/workspace",
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "workspace");
        var request = new RuntimeProvisionRequest(scope, null,
                com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.EXTERNAL_WORKSPACE,
                "workspace");
        when(binding.getRequest()).thenReturn(request);
        when(context.binding()).thenReturn(binding);
        when(context.session()).thenReturn(session);
        when(session.getScope()).thenReturn(scope);
        when(session.getHarnessSessionId()).thenReturn("harness");
        when(prepared.getExecutionCallId()).thenReturn("execution");
        when(prepared.getState()).thenReturn(ToolExecutionRecord.State.PREPARED);
        when(prepared.sameIdentity(prepared)).thenReturn(true);
        when(prepared.getReference()).thenReturn(Map.of("sessionId", "runtime", "dispatchMode", "deferred"));
        when(executions.findByExecutionCallId("execution")).thenReturn(prepared);
        var ticks = new java.util.ArrayList<Runnable>();
        when(scheduler.schedule(any(Runnable.class), anyLong(), eq(TimeUnit.MILLISECONDS))).thenAnswer(call -> {
            ticks.add(call.getArgument(0));
            return mock(ScheduledFuture.class);
        });
        var dispatcher = new RuntimeExecutionDispatcher(registry, mock(RuntimeExecutionState.class), bindings,
                sessions, executions, mock(RuntimeProvisioner.class), mock(RuntimeTransport.class),
                mock(RuntimePublicationVerifier.class), "broker", Duration.ofSeconds(60),
                Duration.ofSeconds(10), Clock.fixed(Instant.parse("2026-11-01T00:00:00Z"), ZoneOffset.UTC),
                scheduler, mock(ScheduledExecutorService.class), new AtomicBoolean());
        dispatcher.beginDispatch(context, prepared, Map.of("toolName", "read_file", "input", Map.of()), null,
                com.alibaba.qwen.code.runtimebroker.VerifiedDispatchPayload.of("digest", "read_file"));
        var field = RuntimeExecutionDispatcher.class.getDeclaredField("dispatches");
        field.setAccessible(true);
        var dispatches = (java.util.concurrent.ConcurrentMap<String, CompletableFuture<Void>>) field.get(dispatcher);
        var queued = dispatches.get("execution");
        assertNotNull(queued);
        // The admission gate passes at beginDispatch and fails inside the
        // wait, so the exceptional exit under test is the tick's own.
        // 受付の検査は beginDispatch では通るが待機中に失敗するため、ここで検証する例外終了は定期処理
        // 自身から発生する。
        org.mockito.Mockito.doThrow(new RuntimeBrokerException(409,
                "runtime_binding_not_ready", "Binding is not ready.", false))
                .when(bindings).requireHarnessAdmission(eq(request), eq(scope),
                        eq("harness"), org.mockito.ArgumentMatchers.isNull());
        ticks.getFirst().run();
        var error = assertThrows(java.util.concurrent.ExecutionException.class,
                () -> queued.get(1, TimeUnit.SECONDS));
        assertEquals("runtime_binding_not_ready",
                ((RuntimeBrokerException) error.getCause()).getCode());
        // The write-only future never surfaces this refusal to the caller, so
        // the stranded PREPARED row must settle here — otherwise it hangs the
        // caller's poll and fences the binding's release forever.
        // 書き込み専用の future からは拒否が呼び出し元に届かないので、取り残された PREPARED 行をここで
        // 確定する必要がある。さもないとポーリングもバインディングの解放も永遠に進まない。
        verify(executions).settlePrepared(eq(prepared), argThat(result ->
                "not_started".equals(result.get("executionStatus"))
                        && result.get("error") instanceof Map<?, ?> refusal
                        && "dispatch_failed".equals(refusal.get("type"))),
                any(Instant.class));
    }

    // A store read that fails while the shared dispatch waits is transient:
    // the claim is retried under the same deadline instead of settling the
    // PREPARED row, which would fail a dispatch another attempt can still
    // drive.
    // 共有ディスパッチの待機中にストアの読み取りが失敗しても一時的な障害として扱い、同じ期限内で操作権
    // の取得を再試行する。PREPARED 行を確定すると、別の試行でまだ配送できるものまで失敗させてしまう。
    @Test
    void aRetryableStoreFailureReschedulesTheWaitInsteadOfSettlingTheRecord()
            throws Exception {
        var registry = mock(RuntimeBindingRegistry.class);
        var bindings = mock(RuntimeBindingRepository.class);
        var sessions = mock(RuntimeSessionRepository.class);
        var executions = mock(ToolExecutionRepository.class);
        var scheduler = mock(ScheduledExecutorService.class);
        var context = mock(SessionContext.class);
        var binding = mock(RuntimeBindingRecord.class);
        var session = mock(RuntimeSession.class);
        var prepared = mock(ToolExecutionRecord.class);
        var scope = new RuntimeScope("tenant", "workspace", "1", "/workspace",
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "workspace");
        var request = new RuntimeProvisionRequest(scope, null,
                com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.EXTERNAL_WORKSPACE,
                "workspace");
        when(binding.getRequest()).thenReturn(request);
        when(context.binding()).thenReturn(binding);
        when(context.session()).thenReturn(session);
        when(session.getScope()).thenReturn(scope);
        when(session.getHarnessSessionId()).thenReturn("harness");
        when(prepared.getExecutionCallId()).thenReturn("execution");
        when(prepared.getState()).thenReturn(ToolExecutionRecord.State.PREPARED);
        when(prepared.sameIdentity(prepared)).thenReturn(true);
        when(prepared.getReference()).thenReturn(Map.of("sessionId", "runtime", "dispatchMode", "deferred"));
        when(executions.findByExecutionCallId("execution")).thenReturn(prepared);
        var ticks = new java.util.ArrayList<Runnable>();
        when(scheduler.schedule(any(Runnable.class), anyLong(), eq(TimeUnit.MILLISECONDS))).thenAnswer(call -> {
            ticks.add(call.getArgument(0));
            return mock(ScheduledFuture.class);
        });
        var now = new AtomicReference<>(Instant.parse("2026-11-01T00:00:00Z"));
        var mutableClock = new Clock() {
            @Override
            public java.time.ZoneId getZone() {
                return ZoneOffset.UTC;
            }

            @Override
            public Clock withZone(java.time.ZoneId zone) {
                return this;
            }

            @Override
            public Instant instant() {
                return now.get();
            }
        };
        var dispatcher = new RuntimeExecutionDispatcher(registry, mock(RuntimeExecutionState.class), bindings,
                sessions, executions, mock(RuntimeProvisioner.class), mock(RuntimeTransport.class),
                mock(RuntimePublicationVerifier.class), "broker", Duration.ofSeconds(60),
                Duration.ofSeconds(10), mutableClock,
                scheduler, mock(ScheduledExecutorService.class), new AtomicBoolean());
        dispatcher.beginDispatch(context, prepared, Map.of("toolName", "read_file", "input", Map.of()), null,
                com.alibaba.qwen.code.runtimebroker.VerifiedDispatchPayload.of("digest", "read_file"));
        var field = RuntimeExecutionDispatcher.class.getDeclaredField("dispatches");
        field.setAccessible(true);
        var dispatches = (java.util.concurrent.ConcurrentMap<String, CompletableFuture<Void>>) field.get(dispatcher);
        var queued = dispatches.get("execution");
        assertNotNull(queued);
        when(executions.claimValidatedDispatch(eq("execution"), eq("broker"),
                any(Duration.class), any())).thenThrow(new com.alibaba.qwen.code.runtimebroker.StoreFailureException(
                        "lock wait timeout exceeded",
                        new java.sql.SQLException("timeout")));
        ticks.getFirst().run();
        verify(executions, never()).settlePrepared(any(), any(), any());
        assertFalse(queued.isDone());
        assertEquals(2, ticks.size());
        // Still inside the same deadline: the next attempt retries too rather
        // than answering the caller a terminal failure.
        // まだ同じ期限内なので、次の試行でも終端エラーを呼び出し元に返さず再試行する。
        ticks.get(1).run();
        verify(executions, never()).settlePrepared(any(), any(), any());
        assertFalse(queued.isDone());
        assertEquals(3, ticks.size());
        // The deadline is the retry's ceiling too: once the window closes the
        // next tick stops retrying and answers the same timeout refusal the
        // occupied-slot path uses, settling the row it can no longer dispatch.
        // この期限は再試行の上限でもある。時間切れ後の次の定期処理は再試行を止め、スロットが占有されてい
        // た場合と同じタイムアウトによる拒否を返し、配送できなくなった行を確定する。
        now.set(now.get().plus(Duration.ofSeconds(11)));
        ticks.get(2).run();
        assertEquals(3, ticks.size());
        verify(executions).settlePrepared(eq(prepared), argThat(result ->
                "not_started".equals(result.get("executionStatus"))
                        && result.get("error") instanceof Map<?, ?> refusal
                        && "dispatch_timeout".equals(refusal.get("type"))),
                any(Instant.class));
        var error = assertThrows(java.util.concurrent.ExecutionException.class,
                () -> queued.get(1, TimeUnit.SECONDS));
        assertTrue(error.getCause() instanceof RuntimeBrokerException);
        assertEquals("runtime_execution_conflict",
                ((RuntimeBrokerException) error.getCause()).getCode());
        dispatcher.cancelPendingOperations();
        scheduler.shutdownNow();
    }

    // The wait's success exit: by the next tick another attempt already moved
    // the row out of PREPARED, so the wait completes instead of rescheduling
    // and deregisters its awaiting entry. Without it the caller's request
    // would hang until the deadline even though the slot is free.
    // 待機が成功して終わる場合。次の定期処理までに別の試行が行を PREPARED から進めているため、
    // 再登録せずに待機を完了し、待機中の登録を解除する。これがなければスロットが空いても呼び出し元は
    // 期限まで待つことになる。
    @Test
    @Timeout(15)
    @SuppressWarnings("unchecked")
    void aRowReleasedByAnotherAttemptCompletesTheWaitAndLeavesTheAwaitingSet()
            throws Exception {
        var registry = mock(RuntimeBindingRegistry.class);
        var bindings = mock(RuntimeBindingRepository.class);
        var sessions = mock(RuntimeSessionRepository.class);
        var executions = mock(ToolExecutionRepository.class);
        var scheduler = mock(ScheduledExecutorService.class);
        var context = mock(SessionContext.class);
        var binding = mock(RuntimeBindingRecord.class);
        var session = mock(RuntimeSession.class);
        var prepared = mock(ToolExecutionRecord.class);
        var scope = new RuntimeScope("tenant", "workspace", "1", "/workspace",
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "workspace");
        var request = new RuntimeProvisionRequest(scope, null,
                com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.EXTERNAL_WORKSPACE,
                "workspace");
        when(binding.getRequest()).thenReturn(request);
        when(context.binding()).thenReturn(binding);
        when(context.session()).thenReturn(session);
        when(session.getScope()).thenReturn(scope);
        when(session.getHarnessSessionId()).thenReturn("harness");
        when(prepared.getExecutionCallId()).thenReturn("execution");
        when(prepared.getState()).thenReturn(ToolExecutionRecord.State.PREPARED);
        when(prepared.sameIdentity(prepared)).thenReturn(true);
        when(prepared.getReference()).thenReturn(Map.of("sessionId", "runtime", "dispatchMode", "deferred"));
        when(executions.findByExecutionCallId("execution")).thenReturn(prepared);
        var ticks = new java.util.ArrayList<Runnable>();
        when(scheduler.schedule(any(Runnable.class), anyLong(), eq(TimeUnit.MILLISECONDS))).thenAnswer(call -> {
            ticks.add(call.getArgument(0));
            return mock(ScheduledFuture.class);
        });
        var dispatcher = new RuntimeExecutionDispatcher(registry, mock(RuntimeExecutionState.class), bindings,
                sessions, executions, mock(RuntimeProvisioner.class), mock(RuntimeTransport.class),
                mock(RuntimePublicationVerifier.class), "broker", Duration.ofSeconds(60),
                Duration.ofSeconds(10), Clock.fixed(Instant.parse("2026-11-01T00:00:00Z"), ZoneOffset.UTC),
                scheduler, mock(ScheduledExecutorService.class), new AtomicBoolean());
        dispatcher.beginDispatch(context, prepared, Map.of("toolName", "read_file", "input", Map.of()), null,
                com.alibaba.qwen.code.runtimebroker.VerifiedDispatchPayload.of("digest", "read_file"));
        var field = RuntimeExecutionDispatcher.class.getDeclaredField("dispatches");
        field.setAccessible(true);
        var dispatches = (java.util.concurrent.ConcurrentMap<String, CompletableFuture<Void>>) field.get(dispatcher);
        var queued = dispatches.get("execution");
        assertNotNull(queued);
        var waitField = RuntimeExecutionDispatcher.class.getDeclaredField("sharedDispatchWait");
        waitField.setAccessible(true);
        var awaitingField = SharedDispatchWait.class.getDeclaredField("awaiting");
        awaitingField.setAccessible(true);
        var awaiting = (java.util.Map<String, ?>) awaitingField.get(waitField.get(dispatcher));
        assertTrue(awaiting.containsKey("execution"));

        // Still occupied: another tick is scheduled and the caller keeps
        // waiting.
        // まだ占有されているので、次の定期処理を登録し、呼び出し元は待機を続ける。
        ticks.getFirst().run();
        assertFalse(queued.isDone());
        assertTrue(awaiting.containsKey("execution"));
        assertEquals(2, ticks.size());

        // The occupant finishes elsewhere; the row is no longer PREPARED, so
        // this tick is the wait's successful exit.
        // 占有していた処理は別の場所で完了した。行はもう PREPARED ではないため、今回の定期処理で待機が
        // 成功して終わる。
        var released = mock(ToolExecutionRecord.class);
        when(released.getState()).thenReturn(ToolExecutionRecord.State.EXECUTING);
        when(executions.findByExecutionCallId("execution")).thenReturn(released);
        ticks.get(1).run();
        queued.get(1, TimeUnit.SECONDS);
        assertFalse(awaiting.containsKey("execution"));
        assertEquals(2, ticks.size());
        verify(executions, never()).settlePrepared(any(), any(), any());
    }

    // R5-2: a claim this wait committed, whose dispatch then failed retryably
    // before the row reached EXECUTING, leaves a DISPATCHING row owned by this
    // broker. The next tick must re-drive it: completing the wait there would
    // report a call that never ran as successful.
    // R5-2。この待機が操作権を確定した後、EXECUTING に進む前に再試行可能なディスパッチ障害が起きると、
    // この Broker が所有する DISPATCHING 行が残る。次の定期処理でこれを再実行する。
    // ここで待機を完了すると、実際には動かなかった呼び出しを成功と報告してしまう。
    @Test
    @Timeout(15)
    @SuppressWarnings("unchecked")
    void aClaimWhoseDispatchFailedRetryablyIsRedrivenInsteadOfCompleted()
            throws Exception {
        var registry = mock(RuntimeBindingRegistry.class);
        var bindings = mock(RuntimeBindingRepository.class);
        var sessions = mock(RuntimeSessionRepository.class);
        var executions = mock(ToolExecutionRepository.class);
        var scheduler = mock(ScheduledExecutorService.class);
        var context = mock(SessionContext.class);
        var binding = mock(RuntimeBindingRecord.class);
        var session = mock(RuntimeSession.class);
        var prepared = mock(ToolExecutionRecord.class);
        var claimed = mock(ToolExecutionRecord.class);
        var executing = mock(ToolExecutionRecord.class);
        var provisioner = mock(RuntimeProvisioner.class);
        var transport = mock(RuntimeTransport.class);
        var state = mock(RuntimeExecutionState.class);
        var scope = new RuntimeScope("tenant", "workspace", "1", "/workspace",
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "workspace");
        var request = new RuntimeProvisionRequest(scope, null,
                com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.EXTERNAL_WORKSPACE,
                "workspace");
        when(binding.getRequest()).thenReturn(request);
        when(binding.getBindingId()).thenReturn("binding");
        when(binding.getGeneration()).thenReturn(1L);
        when(context.binding()).thenReturn(binding);
        when(context.session()).thenReturn(session);
        when(context.lease()).thenReturn(mock(RuntimeLease.class));
        when(session.getScope()).thenReturn(scope);
        when(session.getHarnessSessionId()).thenReturn("harness");
        when(prepared.getExecutionCallId()).thenReturn("execution");
        when(prepared.getState()).thenReturn(ToolExecutionRecord.State.PREPARED);
        when(prepared.sameIdentity(prepared)).thenReturn(true);
        when(prepared.getReference()).thenReturn(Map.of("sessionId", "runtime", "dispatchMode", "deferred"));
        when(claimed.getExecutionCallId()).thenReturn("execution");
        when(claimed.getState()).thenReturn(ToolExecutionRecord.State.DISPATCHING);
        when(claimed.getDispatchOwner()).thenReturn("broker");
        when(claimed.getDispatchGeneration()).thenReturn(7L);
        when(claimed.getReference()).thenReturn(Map.of("sessionId", "runtime"));
        when(claimed.sameIdentity(prepared)).thenReturn(true);
        when(claimed.isCancelRequested()).thenReturn(false);
        when(executing.getExecutionCallId()).thenReturn("execution");
        when(executing.getState()).thenReturn(ToolExecutionRecord.State.EXECUTING);
        when(executing.getDispatchOwner()).thenReturn("broker");
        when(executing.getDispatchGeneration()).thenReturn(7L);
        when(executing.getReference()).thenReturn(Map.of("sessionId", "runtime"));
        // First the slot is occupied; the first tick takes it and its dispatch
        // fails retryably; the next tick re-reads the DISPATCHING row.
        // 最初はスロットが占有されている。初回の定期処理が取得するが、ディスパッチは再試行可能な失敗に
        // 終わる。次の定期処理が DISPATCHING 行を読み直す。
        when(executions.findByExecutionCallId("execution")).thenReturn(prepared, claimed);
        when(executions.claimValidatedDispatch(eq("execution"), eq("broker"), any(Duration.class), any()))
                .thenReturn(null, claimed);
        when(bindings.authorizeDispatch(sessions, executions, claimed, "broker", 7L))
                .thenReturn(executing);
        // The first dispatch cannot even read the provisioner: a transient
        // store failure after the claim committed. The second tick, re-driving
        // the same claim, succeeds.
        // 操作権の確定直後にストアの一時障害が起き、初回のディスパッチではプロビジョナーの読み取りにも
        // 失敗する。2回目の定期処理は同じ操作権で再実行して成功する。
        org.mockito.Mockito.doThrow(new com.alibaba.qwen.code.runtimebroker.StoreFailureException(
                        "connection reset", new java.sql.SQLException("reset")))
                .doReturn(true).when(provisioner).isUsable(any());
        Map<String, Object> result = Map.of("executionStatus", "success");
        Map<String, Object> payload = Map.of("toolName", "read_file", "input", Map.of());
        when(transport.execute(any(), any(), any(), eq(payload)))
                .thenReturn(CompletableFuture.completedFuture(result));
        var ticks = new java.util.ArrayList<Runnable>();
        when(scheduler.schedule(any(Runnable.class), anyLong(), eq(TimeUnit.MILLISECONDS))).thenAnswer(call -> {
            ticks.add(call.getArgument(0));
            return mock(ScheduledFuture.class);
        });
        var renewalScheduler = mock(ScheduledExecutorService.class);
        when(renewalScheduler.scheduleWithFixedDelay(any(Runnable.class), anyLong(), anyLong(),
                eq(TimeUnit.MILLISECONDS))).thenReturn(mock(ScheduledFuture.class));
        var dispatcher = new RuntimeExecutionDispatcher(registry, state, bindings,
                sessions, executions, provisioner, transport,
                mock(RuntimePublicationVerifier.class), "broker", Duration.ofSeconds(60),
                Duration.ofSeconds(10), Clock.fixed(Instant.parse("2026-11-01T00:00:00Z"), ZoneOffset.UTC),
                scheduler, renewalScheduler, new AtomicBoolean());
        dispatcher.beginDispatch(context, prepared, payload, null,
                com.alibaba.qwen.code.runtimebroker.VerifiedDispatchPayload.of("digest", "read_file"));
        var field = RuntimeExecutionDispatcher.class.getDeclaredField("dispatches");
        field.setAccessible(true);
        var dispatches = (java.util.concurrent.ConcurrentMap<String, CompletableFuture<Void>>) field.get(dispatcher);
        var queued = dispatches.get("execution");
        assertNotNull(queued);

        // Tick 1 claims, then the dispatch fails retryably: the row stays
        // DISPATCHING under this broker and the wait reschedules.
        // 1回目で操作権を取得した後、ディスパッチが再試行可能な失敗に終わる。行はこの Broker が所有する
        // DISPATCHING のままで、待機処理が次回を登録する。
        ticks.getFirst().run();
        assertFalse(queued.isDone());
        assertEquals(2, ticks.size());

        // Tick 2 re-reads the claim this wait owns and drives it, instead of
        // treating "not PREPARED" as another attempt's success.
        // 2回目はこの待機自身が持つ操作権を読み直し、その処理を進める。PREPARED でないというだけで別の
        // 試行の成功とはみなさない。
        ticks.get(1).run();
        queued.get(1, TimeUnit.SECONDS);
        verify(transport).execute(any(), any(), any(), eq(payload));
        verify(state).settleExecution(executing, result);
        verify(state, never()).markUnknown(any());
    }

    // 【補足】Broker が閉じかけている時に共有ディスパッチの待機を始めようとした場合の確認（2 通り）:
    // - alreadyClosed=true: closed フラグが既に立っている → runtime_admission_closed で拒否、
    //   scheduler には何も登録しない
    // - alreadyClosed=false: scheduler.schedule() が RejectedExecutionException（executor 停止済み）を投げる
    //   → runtime_execution_dispatch_failed で拒否
    // どちらでも PREPARED 行は dispatch_failed の not_started で確定される（取り残さない）。
    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void aClosingBrokerSettlesTheStrandedPreparedRecord(boolean alreadyClosed) {
        var registry = mock(RuntimeBindingRegistry.class);
        var bindings = mock(RuntimeBindingRepository.class);
        var sessions = mock(RuntimeSessionRepository.class);
        var executions = mock(ToolExecutionRepository.class);
        var scheduler = mock(ScheduledExecutorService.class);
        if (!alreadyClosed) {
            when(scheduler.schedule(any(Runnable.class), anyLong(), eq(TimeUnit.MILLISECONDS)))
                    .thenThrow(new RejectedExecutionException());
        }
        var context = mock(SessionContext.class);
        var binding = mock(RuntimeBindingRecord.class);
        var session = mock(RuntimeSession.class);
        var prepared = mock(ToolExecutionRecord.class);
        var scope = new RuntimeScope("tenant", "workspace", "1", "/workspace",
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "workspace");
        var request = new RuntimeProvisionRequest(scope, null,
                com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.EXTERNAL_WORKSPACE,
                "workspace");
        when(binding.getRequest()).thenReturn(request);
        when(context.binding()).thenReturn(binding);
        when(context.session()).thenReturn(session);
        when(session.getScope()).thenReturn(scope);
        when(session.getHarnessSessionId()).thenReturn("harness");
        when(prepared.getExecutionCallId()).thenReturn("execution");
        when(prepared.getState()).thenReturn(ToolExecutionRecord.State.PREPARED);
        when(prepared.sameIdentity(prepared)).thenReturn(true);
        when(prepared.getReference()).thenReturn(Map.of("sessionId", "runtime", "dispatchMode", "deferred"));
        when(executions.findByExecutionCallId("execution")).thenReturn(prepared);
        when(executions.claimValidatedDispatch(eq("execution"), eq("broker"), any(Duration.class), any()))
                .thenReturn(null);
        var dispatcher = new RuntimeExecutionDispatcher(registry, mock(RuntimeExecutionState.class), bindings,
                sessions, executions, mock(RuntimeProvisioner.class), mock(RuntimeTransport.class),
                mock(RuntimePublicationVerifier.class), "broker", Duration.ofSeconds(60),
                Duration.ofSeconds(10), Clock.fixed(Instant.parse("2026-11-01T00:00:00Z"), ZoneOffset.UTC),
                scheduler, mock(ScheduledExecutorService.class), new AtomicBoolean(alreadyClosed));
        var failure = assertThrows(RuntimeBrokerException.class, () -> dispatcher.beginDispatch(
                context, prepared, Map.of("toolName", "read_file", "input", Map.of()), null,
                com.alibaba.qwen.code.runtimebroker.VerifiedDispatchPayload.of("digest", "read_file")));
        if (alreadyClosed) {
            assertEquals("runtime_admission_closed", failure.getCode());
            verify(scheduler, never()).schedule(any(Runnable.class), anyLong(), eq(TimeUnit.MILLISECONDS));
        } else {
            assertEquals("runtime_execution_dispatch_failed", failure.getCode());
            assertTrue(failure.getCause() instanceof RejectedExecutionException);
        }
        verify(executions).settlePrepared(eq(prepared), argThat(result ->
                "not_started".equals(result.get("executionStatus"))
                        && result.get("error") instanceof Map<?, ?> refusal
                        && "dispatch_failed".equals(refusal.get("type"))),
                any(Instant.class));
    }

    // R4-6 second exit: the schedule is accepted, then close() shuts the
    // executor down and discards the queued tick. The wait must still settle
    // its PREPARED row and end, or the row stays active forever.
    // R4-6 の2つ目の終了経路。登録は受理されたが、close() で executor が終了し、キュー内の定期処理は
    // 破棄される。それでも待機側で PREPARED 行を確定して終了しなければならない。さもないと行は有効な
    // まま残り続ける。
    @Test
    void aShutdownAfterTheInitialScheduleSettlesTheStrandedPreparedRecord() throws Exception {
        var registry = mock(RuntimeBindingRegistry.class);
        var bindings = mock(RuntimeBindingRepository.class);
        var sessions = mock(RuntimeSessionRepository.class);
        var executions = mock(ToolExecutionRepository.class);
        var scheduler = new java.util.concurrent.ScheduledThreadPoolExecutor(1);
        var context = mock(SessionContext.class);
        var binding = mock(RuntimeBindingRecord.class);
        var session = mock(RuntimeSession.class);
        var prepared = mock(ToolExecutionRecord.class);
        var scope = new RuntimeScope("tenant", "workspace", "1", "/workspace",
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "workspace");
        var request = new RuntimeProvisionRequest(scope, null,
                com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.EXTERNAL_WORKSPACE,
                "workspace");
        when(binding.getRequest()).thenReturn(request);
        when(context.binding()).thenReturn(binding);
        when(context.session()).thenReturn(session);
        when(session.getScope()).thenReturn(scope);
        when(session.getHarnessSessionId()).thenReturn("harness");
        when(prepared.getExecutionCallId()).thenReturn("execution");
        when(prepared.getState()).thenReturn(ToolExecutionRecord.State.PREPARED);
        when(prepared.sameIdentity(prepared)).thenReturn(true);
        when(prepared.getReference()).thenReturn(Map.of("sessionId", "runtime", "dispatchMode", "deferred"));
        when(executions.findByExecutionCallId("execution")).thenReturn(prepared);
        when(executions.claimValidatedDispatch(eq("execution"), eq("broker"), any(Duration.class), any()))
                .thenReturn(null);
        var dispatcher = new RuntimeExecutionDispatcher(registry, mock(RuntimeExecutionState.class), bindings,
                sessions, executions, mock(RuntimeProvisioner.class), mock(RuntimeTransport.class),
                mock(RuntimePublicationVerifier.class), "broker", Duration.ofSeconds(60),
                Duration.ofSeconds(10), Clock.fixed(Instant.parse("2026-11-01T00:00:00Z"), ZoneOffset.UTC),
                scheduler, mock(ScheduledExecutorService.class), new AtomicBoolean());
        dispatcher.beginDispatch(context, prepared, Map.of("toolName", "read_file", "input", Map.of()), null,
                com.alibaba.qwen.code.runtimebroker.VerifiedDispatchPayload.of("digest", "read_file"));
        // close(): the dispatch wait is settled and ended before the executor
        // discards the queued tick.
        // close() では executor がキュー内の定期処理を破棄する前に、ディスパッチの待機を確定して終える。
        dispatcher.cancelPendingOperations();
        scheduler.shutdownNow();
        verify(executions).settlePrepared(eq(prepared), argThat(result ->
                "not_started".equals(result.get("executionStatus"))
                        && result.get("error") instanceof Map<?, ?> refusal
                        && "dispatch_failed".equals(refusal.get("type"))),
                any(Instant.class));
        var field = RuntimeExecutionDispatcher.class.getDeclaredField("dispatches");
        field.setAccessible(true);
        var dispatches = (java.util.concurrent.ConcurrentMap<String, CompletableFuture<Void>>) field.get(dispatcher);
        assertTrue(dispatches.isEmpty());
    }

    // R5-1 third exit: close() sets closed, sweeps awaiting, then shuts the
    // executor down. A wait that registers after that sweep would have its
    // first tick discarded unrun, so it must refuse and settle its PREPARED
    // row itself.
    // R5-1 の3つ目の終了経路。close() は closed を設定し、待機中の処理を走査して executor を終了する。
    // 走査後に登録された待機は初回の定期処理を実行前に破棄されるため、自ら拒否して PREPARED
    // 行を確定する必要がある。
    @Test
    void aWaitRegisteredAfterTheCloseSweepSettlesItsPreparedRecord() throws Exception {
        var registry = mock(RuntimeBindingRegistry.class);
        var bindings = mock(RuntimeBindingRepository.class);
        var sessions = mock(RuntimeSessionRepository.class);
        var executions = mock(ToolExecutionRepository.class);
        var scheduler = new java.util.concurrent.ScheduledThreadPoolExecutor(1);
        var context = mock(SessionContext.class);
        var binding = mock(RuntimeBindingRecord.class);
        var session = mock(RuntimeSession.class);
        var prepared = mock(ToolExecutionRecord.class);
        var scope = new RuntimeScope("tenant", "workspace", "1", "/workspace",
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "workspace");
        var request = new RuntimeProvisionRequest(scope, null,
                com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.EXTERNAL_WORKSPACE,
                "workspace");
        when(binding.getRequest()).thenReturn(request);
        when(context.binding()).thenReturn(binding);
        when(context.session()).thenReturn(session);
        when(session.getScope()).thenReturn(scope);
        when(session.getHarnessSessionId()).thenReturn("harness");
        when(prepared.getExecutionCallId()).thenReturn("execution");
        when(prepared.getState()).thenReturn(ToolExecutionRecord.State.PREPARED);
        when(prepared.sameIdentity(prepared)).thenReturn(true);
        when(prepared.getReference()).thenReturn(Map.of("sessionId", "runtime", "dispatchMode", "deferred"));
        when(executions.findByExecutionCallId("execution")).thenReturn(prepared);
        when(executions.claimValidatedDispatch(eq("execution"), eq("broker"), any(Duration.class), any()))
                .thenReturn(null);
        var closed = new AtomicBoolean();
        var dispatcher = new RuntimeExecutionDispatcher(registry, mock(RuntimeExecutionState.class), bindings,
                sessions, executions, mock(RuntimeProvisioner.class), mock(RuntimeTransport.class),
                mock(RuntimePublicationVerifier.class), "broker", Duration.ofSeconds(60),
                Duration.ofSeconds(10), Clock.fixed(Instant.parse("2026-11-01T00:00:00Z"), ZoneOffset.UTC),
                scheduler, mock(ScheduledExecutorService.class), closed);
        // close(): the flag is set, the sweep finds nothing registered, and the
        // executor goes down - all before this dispatch registers its wait.
        // close() はフラグを設定する。走査時には何も登録されておらず、executor も終了する。
        // これらはすべて、このディスパッチが待機を登録する前に起きる。
        closed.set(true);
        dispatcher.cancelPendingOperations();
        scheduler.shutdownNow();
        var refused = assertThrows(com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException.class,
                () -> dispatcher.beginDispatch(context, prepared,
                        Map.of("toolName", "read_file", "input", Map.of()), null,
                        com.alibaba.qwen.code.runtimebroker.VerifiedDispatchPayload.of("digest", "read_file")));
        assertEquals("runtime_admission_closed", refused.getCode());
        verify(executions).settlePrepared(eq(prepared), argThat(result ->
                "not_started".equals(result.get("executionStatus"))
                        && result.get("error") instanceof Map<?, ?> refusal
                        && "dispatch_failed".equals(refusal.get("type"))),
                any(Instant.class));
        var dispatchField = RuntimeExecutionDispatcher.class.getDeclaredField("dispatches");
        dispatchField.setAccessible(true);
        var dispatches = (java.util.concurrent.ConcurrentMap<String, CompletableFuture<Void>>)
                dispatchField.get(dispatcher);
        assertTrue(dispatches.isEmpty());
        var waitField = RuntimeExecutionDispatcher.class.getDeclaredField("sharedDispatchWait");
        waitField.setAccessible(true);
        var awaitingField = SharedDispatchWait.class.getDeclaredField("awaiting");
        awaitingField.setAccessible(true);
        var awaiting = (java.util.Map<String, ?>) awaitingField.get(waitField.get(dispatcher));
        assertTrue(awaiting.isEmpty());
    }

    // 【補足】多くのテストで共通に使う「正常系」のモック一式。
    // - claimDispatch() は DISPATCHING 状態の prepared を返し、authorizeDispatch() は EXECUTING の executing を返す
    // - transport.execute() は未完了の CompletableFuture（answer）を返すので、テスト側が
    //   answer.complete(...) / completeExceptionally(...) を呼んだ時点で Worker 応答が届いたことになる
    // - renewalScheduler はリース更新タスク（renewal）を返し、完了時に cancel されたかを検証できる
    // スコープは CAPABILITY_DIGEST（標準プロファイル）・セッション単位分離。
    private static final class Fixture {
        private static final Duration LEASE = Duration.ofSeconds(60);
        private static final Map<String, Object> REFERENCE = Map.of("sessionId", "runtime");
        private static final Map<String, Object> RESULT = Map.of("executionStatus", "success");

        private final RuntimeExecutionState state = mock(RuntimeExecutionState.class);
        private final ToolExecutionRepository executions = mock(ToolExecutionRepository.class);
        private final RuntimeProvisioner provisioner = mock(RuntimeProvisioner.class);
        private final RuntimeTransport transport = mock(RuntimeTransport.class);
        private final RuntimeSessionRepository sessions = mock(RuntimeSessionRepository.class);
        private final RuntimeBindingRecord binding = mock(RuntimeBindingRecord.class);
        private final ScheduledExecutorService scheduler = mock(ScheduledExecutorService.class);
        private final ScheduledExecutorService renewalScheduler = mock(ScheduledExecutorService.class);
        private final ScheduledFuture<?> renewal = mock(ScheduledFuture.class);
        private final RuntimePublicationVerifier verifier = mock(RuntimePublicationVerifier.class);
        private final AtomicBoolean closed = new AtomicBoolean();
        private final SessionContext context = mock(SessionContext.class);
        private final RuntimeSession session = mock(RuntimeSession.class);
        private final RuntimeLease lease = mock(RuntimeLease.class);
        private final ToolExecutionRecord prepared = mock(ToolExecutionRecord.class);
        private final ToolExecutionRecord executing = mock(ToolExecutionRecord.class);
        private final CompletableFuture<Map<String, Object>> answer = new CompletableFuture<>();
        private final RuntimeExecutionDispatcher dispatcher;

        private Fixture() {
            var registry = mock(RuntimeBindingRegistry.class);
            var bindings = mock(RuntimeBindingRepository.class);
            var scope = new RuntimeScope("tenant", "workspace", "1", "/workspace",
                    WorkspaceExecutionProfile.CAPABILITY_DIGEST, "session");
            when(binding.getRequest()).thenReturn(new RuntimeProvisionRequest(scope, "harness", "local"));
            when(context.binding()).thenReturn(binding);
            when(context.session()).thenReturn(session);
            when(context.lease()).thenReturn(lease);
            when(session.getScope()).thenReturn(scope);
            when(session.getHarnessSessionId()).thenReturn("harness");
            for (var record : new ToolExecutionRecord[] {prepared, executing}) {
                when(record.getExecutionCallId()).thenReturn("execution");
                when(record.getReference()).thenReturn(REFERENCE);
                when(record.getDispatchOwner()).thenReturn("broker");
                when(record.getDispatchGeneration()).thenReturn(7L);
            }
            when(prepared.getState()).thenReturn(ToolExecutionRecord.State.DISPATCHING);
            when(executing.getState()).thenReturn(ToolExecutionRecord.State.EXECUTING);
            when(executions.claimDispatch("execution", "broker", LEASE)).thenReturn(prepared);
            when(bindings.authorizeDispatch(sessions, executions, prepared, "broker", 7L)).thenReturn(executing);
            when(provisioner.isUsable(lease)).thenReturn(true);
            when(transport.execute(lease, session, REFERENCE)).thenReturn(answer);
            when(renewalScheduler.scheduleWithFixedDelay(any(Runnable.class), anyLong(), anyLong(),
                    eq(TimeUnit.MILLISECONDS))).thenAnswer(call -> renewal);
            dispatcher = new RuntimeExecutionDispatcher(registry, state, bindings, sessions, executions,
                    provisioner, transport, verifier, "broker", LEASE,
                    Duration.ofMinutes(30), Clock.fixed(Instant.parse("2026-11-01T00:00:00Z"), ZoneOffset.UTC),
                    scheduler, renewalScheduler, closed);
        }
    }

    // 【補足】外部 Shell 配置での Tool v3 Shell ディスパッチが、ファイル用の検査（files gate）で
    // 誤って拒否されず、executeV3 まで届くことを確認する（共通処理は dispatchExternalShell()）。
    @Test
    void anExternalShellDispatchPassesTheFilesGate() {
        dispatchExternalShell(Map.of("command", "printf hi"));
    }

    @Test
    void anExplicitForegroundMarkerDoesNotRefuseTheExternalShellDispatch() {
        // The control plane validates `is_background` as any boolean and keeps
        // the key, so a foreground command can carry an explicit `false`.
        // Judging the key's presence settled a runnable command as
        // workspace_tool_unsupported instead of dispatching it.
        // 制御プレーンでは is_background が真偽値なら受け付け、キーを保持するので、
        // フォアグラウンドコマンドにも false を明示できる。キーの有無で判定していた際は、実行可能な
        // コマンドがディスパッチされず workspace_tool_unsupported で確定していた。
        dispatchExternalShell(Map.of("command", "pwd", "is_background", false));
    }

    private void dispatchExternalShell(Map<String, Object> input) {
        var fixture = new Fixture();
        // Bind the external Shell placement: same provisioner, session
        // isolation and storage identity as files, but the Shell digest.
        // 外部 Shell の配置をバインドする。プロビジョナー、セッション分離、ストレージの識別情報は
        // ファイルと共通で、ダイジェストは Shell のものを使う。
        var scope = new RuntimeScope("tenant", "workspace", "1", "/workspace",
                WorkspaceExecutionProfile.EXTERNAL_SHELL_CAPABILITY_DIGEST, "session");
        var request = new RuntimeProvisionRequest(scope, "harness", "external-workspace", "workspace");
        when(fixture.binding.getRequest()).thenReturn(request);
        when(fixture.binding.getBindingId()).thenReturn("binding");
        when(fixture.binding.getGeneration()).thenReturn(1L);
        when(fixture.prepared.isCancelRequested()).thenReturn(false);
        // The test premise: the placement is admitted as an external Shell.
        // テストの前提として、この配置は外部 Shell として受け付けられる。
        assertTrue(WorkspaceExecutionProfile.isExternalWorkspaceRequest(request),
                "The request must be an external Workspace");
        assertTrue(WorkspaceExecutionProfile.isExternalShellRequest(request),
                "The request must be an external Shell");
        // A Tool v3 Shell dispatch carries the publication grant and names
        // run_shell_command — the exact shape the files gate used to refuse.
        // Tool v3 の Shell ディスパッチには公開許可があり、run_shell_command を指定する。
        // これは以前ファイル用の検査で拒否されていた形式そのものである。
        Map<String, Object> reference = Map.of("sessionId", "runtime", "promptId", "turn",
                "callId", "call", "argsDigest", "sha256:" + "a".repeat(64),
                "dispatchMode", "deferred_v3");
        when(fixture.prepared.getReference()).thenReturn(reference);
        Map<String, Object> payload = Map.of("toolName", "run_shell_command",
                "input", input);
        // The capture map the dispatcher derives from the grant's binding.
        // ディスパッチャーが公開許可のバインディングから導くキャプチャ用のマップ。
        var grant = new com.alibaba.qwen.code.runtimebroker.RuntimePublicationGrant(
                "pub-1", "token", "http://127.0.0.1:1",
                Map.of("sessionKey", Map.of("tenantId", "tenant", "sessionId", "runtime"),
                        "turnId", "turn", "executionCallId", "execution", "bindingGeneration", 1L),
                System.currentTimeMillis() + 60_000);
        // The Broker opens the worker's own capture channel for this lane; a
        // missing producer is refused before the dispatch, so the fixture must
        // answer one. The channel ID feeds the drain, which this not-started
        // settle never reaches.
        // Broker はこのレーン用にワーカー自身のキャプチャチャネルを開く。生成元がなければ配送前に拒否さ
        // れるため、フィクスチャはそれを1つ返す必要がある。チャネル ID はドレインで使うが、ここでは開始
        // 前に確定するためそこまで進まない。
        var producer = mock(com.alibaba.qwen.code.runtimebroker.spi.ExternalShellPublication.class);
        when(fixture.verifier.externalShell()).thenReturn(producer);
        when(producer.begin(eq(fixture.lease), eq(fixture.binding), eq(fixture.executing), eq(grant)))
                .thenReturn(CompletableFuture.completedFuture("shell-channel"));
        // The executing record carries the Shell dispatch's own reference;
        // settle synchronously so the dispatch never reaches result polling.
        // 実行中の記録は Shell ディスパッチ自身の参照を持つ。同期的に確定して、ディスパッチが結果の
        // ポーリングに進まないようにする。
        when(fixture.executing.getReference()).thenReturn(reference);
        Map<String, Object> settled = Map.of("state", "settled",
                "result", Map.of("executionStatus", "not_started"));
        when(fixture.transport.executeV3(eq(fixture.lease), eq(fixture.session), eq(reference),
                eq(payload), any())).thenReturn(CompletableFuture.completedFuture(settled));

        try {
            fixture.dispatcher.beginDispatch(fixture.context, fixture.prepared, payload, grant);
            // The dispatch reached the transport, not the files-gate refusal.
            // ディスパッチはファイル用の検査で拒否されず、トランスポートに届いた。
            verify(fixture.transport).executeV3(eq(fixture.lease), eq(fixture.session), eq(reference),
                    eq(payload), any());
            // The synchronous settle completes the dispatch before
            // beginDispatch returns, so the outcome — not the membership —
            // is the assertion.
            // 同期的な確定によって beginDispatch が戻る前にディスパッチが完了するため、登録の有無ではなく
            // 結果を検証する。
            verify(fixture.state).settleExecution(fixture.executing,
                    Map.of("executionStatus", "not_started"));
        } catch (RuntimeException failure) {
            throw new AssertionError("The files gate refused the Shell dispatch: "
                    + failure.getMessage(), failure);
        }
    }

    // R5-1/R1-10: the external Shell profile advertises the file Tools as well
    // as the foreground Shell. Those calls are ordinary Tool v2 reservations
    // (deferred, no grant), so the Shell lane must not demand a publication
    // for them; refusing here made every advertised file Tool unusable.
    // R5-1/R1-10。外部 Shell のプロファイルはフォアグラウンド Shell とファイルツールを公開する。
    // ファイル呼び出しは通常の Tool v2 の遅延予約で許可情報を持たないため、Shell レーンで公開を要求し
    // てはならない。以前はここで拒否されたため、公開済みのファイルツールを一つも使用できなかった。
    @Test
    @Timeout(15)
    void aDeferredFileToolDispatchesOnTheExternalShellPlacement() {
        var fixture = new Fixture();
        var scope = new RuntimeScope("tenant", "workspace", "1", "/workspace",
                WorkspaceExecutionProfile.EXTERNAL_SHELL_CAPABILITY_DIGEST, "session");
        var request = new RuntimeProvisionRequest(scope, "harness", "external-workspace", "workspace");
        when(fixture.binding.getRequest()).thenReturn(request);
        when(fixture.binding.getBindingId()).thenReturn("binding");
        when(fixture.binding.getGeneration()).thenReturn(1L);
        when(fixture.prepared.isCancelRequested()).thenReturn(false);
        assertTrue(WorkspaceExecutionProfile.isExternalShellRequest(request),
                "The request must be an external Shell");
        Map<String, Object> reference = Map.of("sessionId", "runtime", "promptId", "turn",
                "callId", "call", "argsDigest", "sha256:" + "a".repeat(64),
                "dispatchMode", "deferred");
        when(fixture.prepared.getReference()).thenReturn(reference);
        when(fixture.executing.getReference()).thenReturn(reference);
        Map<String, Object> payload = Map.of("toolName", "read_file",
                "input", Map.of("absolute_path", "/workspace/witness"));
        Map<String, Object> result = Map.of("executionStatus", "success",
                "responseParts", List.of());
        when(fixture.transport.execute(eq(fixture.lease), eq(fixture.session), eq(reference),
                eq(payload))).thenReturn(CompletableFuture.completedFuture(result));

        fixture.dispatcher.beginDispatch(fixture.context, fixture.prepared, payload);

        verify(fixture.transport).execute(eq(fixture.lease), eq(fixture.session), eq(reference),
                eq(payload));
        verify(fixture.state).settleExecution(fixture.executing, result);
        verify(fixture.state, never()).markUnknown(any());
    }
}
