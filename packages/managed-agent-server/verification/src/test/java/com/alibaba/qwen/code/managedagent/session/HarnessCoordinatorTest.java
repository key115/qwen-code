package com.alibaba.qwen.code.managedagent.session;

import ch.qos.logback.classic.Level;
import ch.qos.logback.classic.spi.ILoggingEvent;
import ch.qos.logback.core.read.ListAppender;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector.Admission;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector.Attachment;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector.SourceEvent;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector.SourceStream;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessDisabledException;
import com.alibaba.qwen.code.managedagent.contracts.harness.HostedHarnessRecoveryDeclinedException;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.contracts.workspace.RuntimeWarmer;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.UnavailableHarnessConnector;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessAttachmentLostFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessGenerationFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessHttpFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessProtocolFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessRuntimeRecovery;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessSessionRefusedFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessStreamIdleFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessTransportFailure;
import com.alibaba.qwen.code.managedagent.model.StoreModels.DispatchTarget;
import com.alibaba.qwen.code.managedagent.model.StoreModels.HarnessEvent;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnRecord;
import com.alibaba.qwen.code.managedagent.persistence.JdbcSessionWorktreeStore;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceExecutionStore;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.host.MacOsIdentityProbeTimeoutException;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.ValueSource;
import org.mockito.ArgumentCaptor;
import org.mockito.InOrder;
import org.slf4j.LoggerFactory;

import java.io.IOException;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyBoolean;
import static org.mockito.ArgumentMatchers.anyList;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.argThat;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.ArgumentMatchers.isNull;
import static org.mockito.Mockito.after;
import static org.mockito.Mockito.atLeast;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.inOrder;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.timeout;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.verifyNoMoreInteractions;
import static org.mockito.Mockito.when;

// 【補足】このファイルの役割: control-plane の HarnessCoordinator（ターン＝利用者の 1 回の依頼に対する
// エージェント実行を、外部ランタイム Hosted Harness 上で最後まで見届ける調整役）の単体テスト。
// AgentStateStore（DB 永続化）・HarnessConnector（Harness との通信）・RuntimeWarmer（作業環境の事前起動）を
// Mockito でモックし、coordinator.dispatch()/cancel()/warmSession()/recheckRecovery() を呼んだ結果、
// 「ストアのどのメソッドが、どの順序・どの引数で呼ばれたか（verify / InOrder）」で振る舞いを検証する。
// 主な検証テーマ:
//   1. 設定値（再試行上限・リース更新間隔）の起動時検証
//   2. セッション作成時の事前ウォームアップ（warm）とワークツリー状態による抑止
//   3. 受付（admission）前/後の失敗分類: 再試行（scheduleTurnRetry/deferTurnRetry）・最終失敗（failTurn）・
//      復旧待ち（parkTurnForRuntimeRecovery）のどれに振り分けるか
//   4. キャンセル（CANCELLING）の処理経路、ランタイム復旧（recoverManagedRuntime）後の継続・ストリーム再接続
// 【補足】Java の JUnit 5 と同じ書き方だが、Executor は directExecutor()（呼び出しスレッドで即実行）を使い、
// 非同期処理を同期的に実行してテストを決定的にしている。
// 関連: HarnessCoordinatorPullHeldTest.java（同じクラスの別観点のテスト）。
class HarnessCoordinatorTest {
    // Pins the fail-fast validation of the dispatch retry budgets: any
    // negative budget — and a post-admission budget below the
    // pre-admission one, which would silently strip late-admitted turns of
    // their retries — is a startup error.
    // ディスパッチの再試行上限が不正なら起動時に検出する。負の回数と、受付後の上限が受付前の上限を
    // 下回る設定を拒否する。後者を許すと、遅れて受け付けたターンが再試行できる回数を黙って失う。
    @ParameterizedTest(name = "pre = {0}, post = {1}, operations = {2}")
    @CsvSource({"-1, 10, 10", "5, -1, 10", "5, 10, -1"})
    void rejectsInvalidDispatchRetryBudgets(int pre, int post,
            int operations) {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getDispatch().setMaxPreAdmissionRetries(pre);
        properties.getDispatch().setMaxPostAdmissionRetries(post);
        properties.getDispatch().setMaxOperationRetries(operations);
        assertThrows(IllegalStateException.class, () ->
                new HarnessCoordinator(mock(AgentStateStore.class),
                        mock(HarnessConnector.class),
                        new HarnessEventProjector(), mock(RuntimeWarmer.class),
                        directExecutor(), Clock.systemUTC(), properties));
    }

    // The cross-field guard rejects a configuration that was legal before
    // the budgets existed, so its message must name the offending pair and
    // both values — an operator deploying onto an external config gets no
    // other pointer.
    // 上限導入前は有効だった設定を複数フィールドの検査で拒否するため、メッセージには該当する設定の組と
    // 両方の値を明記する。外部設定でデプロイした運用者にはほかに手がかりがない。
    @Test
    void rejectsAPostAdmissionBudgetBelowThePreAdmissionOne() {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getDispatch().setMaxPreAdmissionRetries(5);
        properties.getDispatch().setMaxPostAdmissionRetries(4);
        properties.getDispatch().setMaxOperationRetries(10);
        IllegalStateException error = assertThrows(IllegalStateException.class,
                () -> new HarnessCoordinator(mock(AgentStateStore.class),
                        mock(HarnessConnector.class),
                        new HarnessEventProjector(), mock(RuntimeWarmer.class),
                        directExecutor(), Clock.systemUTC(), properties));
        org.assertj.core.api.Assertions.assertThat(error.getMessage())
                .contains("max-pre-admission-retries=5")
                .contains("max-post-admission-retries=4");
    }

    // Positive control for the ordering guard: equal budgets are a
    // legitimate "no extra retries after admission" policy, and zero budgets
    // disable retries entirely.
    // 回数の順序検査が有効な値を通すことも確認する。両方が同じ値なら受付後の追加再試行なし、両方がゼロ
    // なら再試行を完全に無効にする正当な設定である。
    @ParameterizedTest(name = "pre = {0}, post = {1}, operations = {2}")
    @CsvSource({"5, 5, 10", "0, 0, 0"})
    void acceptsValidDispatchRetryBudgets(int pre, int post, int operations) {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getDispatch().setMaxPreAdmissionRetries(pre);
        properties.getDispatch().setMaxPostAdmissionRetries(post);
        properties.getDispatch().setMaxOperationRetries(operations);
        new HarnessCoordinator(mock(AgentStateStore.class),
                mock(HarnessConnector.class), new HarnessEventProjector(),
                mock(RuntimeWarmer.class), directExecutor(),
                Clock.systemUTC(), properties).close();
    }

    // 【補足】ここから warmSession()（セッション作成直後にランタイムを先行起動して初回ターンの待ち時間を
    // 減らす最適化）のテスト群。ウォームアップは利用者に見える処理ではないため、成功しても失敗しても
    // 公開イベント（appendPublicEventIfAbsent）を出さないことが共通の検証点。
    // 正常系: 全ゲート（設定 ON・Warmer 有効・ファイル利用可・ワークツリー ready）が開いていれば、
    // executor 経由で warm("session") を 1 回呼ぶ。findSessionWorktree が 2 回なのは、投入前と
    // executor 内での実行直前の 2 回ワークツリー状態を確認するため（間に状態が変わる可能性への備え）。
    @Test
    void sessionCreateWarmWarmsTheSessionWithoutAPublicEvent() {
        AgentStateStore store = mock(AgentStateStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
        when(harness.isWorkspaceFilesAvailable()).thenReturn(true);
        when(runtimeWarmer.isEnabled()).thenReturn(true);
        when(runtimeWarmer.warm("session"))
                .thenReturn(CompletableFuture.completedFuture(null));
        ExecutorService executor = directExecutor();
        HarnessCoordinator coordinator = sessionCreateWarmCoordinator(store,
                harness, runtimeWarmer, executor, true);
        try {
            coordinator.warmSession("tenant", "session");
        } finally {
            coordinator.close();
        }
        verify(executor).execute(any(Runnable.class));
        verify(runtimeWarmer).warm("session");
        verify(store, times(2)).findSessionWorktree("tenant", "session");
        verifyNoMoreInteractions(store);
    }

    // 【補足】3 つのゲート（設定 sessionCreateWarm・RuntimeWarmer.isEnabled()・Workspace ファイル利用可否）の
    // どれか 1 つでも閉じていれば warm を呼ばず、ストアにも一切触れない（安価な判定で早期 return する）ことを、
    // CSV の各行で 1 つずつゲートを閉じて検証する。
    @ParameterizedTest(name = "setting = {0}, warmer = {1}, files = {2}")
    @CsvSource({"false, true, true", "true, false, true", "true, true, false"})
    void sessionCreateWarmIsSkippedUnlessEveryGateIsOpen(boolean setting,
            boolean warmerEnabled, boolean filesAvailable) {
        AgentStateStore store = mock(AgentStateStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
        when(harness.isWorkspaceFilesAvailable()).thenReturn(filesAvailable);
        when(runtimeWarmer.isEnabled()).thenReturn(warmerEnabled);
        HarnessCoordinator coordinator = sessionCreateWarmCoordinator(store,
                harness, runtimeWarmer, directExecutor(), setting);
        try {
            coordinator.warmSession("tenant", "session");
        } finally {
            coordinator.close();
        }
        verify(runtimeWarmer, never()).warm(anyString());
        verifyNoInteractions(store);
    }

    // 【補足】ウォームアップ失敗の 2 形態（warm() が同期的に例外を投げる / 失敗済みの CompletableFuture を返す）の
    // どちらでも、WARN ログを出すだけで公開イベントやターン失敗にしないことを検証する。
    // ログ検証には Logback の ListAppender をロガーに一時的に付け、記録されたイベントを直接調べる
    // （finally で必ず外し、他テストへの影響を防ぐ）。
    @ParameterizedTest(name = "thrown = {0}")
    @ValueSource(booleans = {true, false})
    void aFailedSessionCreateWarmIsLoggedWithoutAPublicEvent(boolean thrown) {
        AgentStateStore store = mock(AgentStateStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
        when(harness.isWorkspaceFilesAvailable()).thenReturn(true);
        when(runtimeWarmer.isEnabled()).thenReturn(true);
        IllegalStateException failure = new IllegalStateException("down");
        if (thrown) {
            when(runtimeWarmer.warm("session")).thenThrow(failure);
        } else {
            when(runtimeWarmer.warm("session"))
                    .thenReturn(CompletableFuture.failedFuture(failure));
        }
        ch.qos.logback.classic.Logger coordinatorLog =
                (ch.qos.logback.classic.Logger) LoggerFactory.getLogger(HarnessCoordinator.class);
        ListAppender<ILoggingEvent> logged = new ListAppender<>();
        logged.start();
        coordinatorLog.addAppender(logged);
        HarnessCoordinator coordinator = sessionCreateWarmCoordinator(store,
                harness, runtimeWarmer, directExecutor(), true);
        try {
            coordinator.warmSession("tenant", "session");
        } finally {
            coordinator.close();
            coordinatorLog.detachAppender(logged);
            logged.stop();
        }
        assertThat(logged.list).anySatisfy(event -> {
            assertThat(event.getLevel()).isEqualTo(Level.WARN);
            assertThat(event.getFormattedMessage())
                    .contains("create warm failed")
                    .contains("session=session");
        });
        verify(store, times(2)).findSessionWorktree("tenant", "session");
        verifyNoMoreInteractions(store);
    }

    // 【補足】セッション用 Git ワークツリーが ready 以外（準備中・失敗・ブロック・削除中・削除済み）の間は、
    // ウォームアップもディスパッチもしない。さらに再試行回数を消費せず（deferTurnRetry しない）、
    // 失敗にもせず（failTurn しない）、リースだけ解放して後で再度拾われるのを待つことを検証する。
    // 準備待ちで再試行上限を使い切ってターンが失敗するのを防ぐため。
    @ParameterizedTest
    @ValueSource(strings = {"preparing", "failed", "blocked", "removing", "removed"})
    void unreadyWorktreesNeverWarmOrSpendDispatchRetries(String state) {
        AgentStateStore store = mock(AgentStateStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        RuntimeWarmer runtime = mock(RuntimeWarmer.class);
        when(harness.isWorkspaceFilesAvailable()).thenReturn(true);
        when(runtime.isEnabled()).thenReturn(true);
        when(store.findSessionWorktree("tenant", "session")).thenReturn(worktree(state));
        TurnRecord claimed = turn("tenant", "session", "turn",
                "11111111-1111-4111-8111-111111111111", null, 0, "ACCEPTED", false, 0);
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn"), anyString(), any(Duration.class)))
                .thenReturn(Optional.of(claimed));
        when(store.requireSession("tenant", "session")).thenReturn(boundSessionRecord());
        HarnessCoordinator coordinator = sessionCreateWarmCoordinator(store, harness, runtime, directExecutor(), true);
        try {
            coordinator.warmSession("tenant", "session");
            coordinator.dispatch("tenant", "session", "turn");
        } finally {
            coordinator.close();
        }
        verify(runtime, never()).warm(anyString());
        verify(harness, never()).createOrLoad(anyString(), anyString(), anyBoolean());
        verify(store, never()).deferTurnRetry(anyString(), anyString(), anyString(), anyString(), anyLong());
        verify(store, never()).failTurn(anyString(), anyString(), anyString(), anyString(), anyString(), anyString());
        verify(store).releaseTurnLease(eq("tenant"), eq("session"), eq("turn"), anyString());
    }

    // 【補足】ワークツリーが準備中でも、キャンセル中（CANCELLING）のターンは Harness に何も送っていないので、
    // ランタイムを起動せず cancelBeforeAdmission（受付前キャンセル）で即座に決着させることを検証する。
    @Test
    void cancellingAnUnpreparedWorktreeNeedsNoRuntime() {
        AgentStateStore store = mock(AgentStateStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        RuntimeWarmer runtime = mock(RuntimeWarmer.class);
        when(harness.isWorkspaceFilesAvailable()).thenReturn(true);
        when(store.findSessionWorktree("tenant", "session")).thenReturn(worktree("preparing"));
        TurnRecord claimed = turn("tenant", "session", "turn",
                "11111111-1111-4111-8111-111111111111", null, 0, "CANCELLING", false, 0);
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn"), anyString(), any(Duration.class)))
                .thenReturn(Optional.of(claimed));
        when(store.requireSession("tenant", "session")).thenReturn(boundSessionRecord());
        HarnessCoordinator coordinator = sessionCreateWarmCoordinator(store, harness, runtime, directExecutor(), true);
        try {
            coordinator.dispatch("tenant", "session", "turn");
        } finally {
            coordinator.close();
        }
        verify(store).cancelBeforeAdmission(eq("tenant"), eq("session"), eq("turn"), anyString());
        verify(runtime, never()).warm(anyString());
        verify(harness, never()).createOrLoad(anyString(), anyString(), anyBoolean());
    }

    // 【補足】runtimeWarmResult() は、ランタイム起動（ウォーム）の結果を受け取る内部コールバック。
    // macOS ホストのストレージ同一性確認（identity probe）がタイムアウトしただけの場合は一時的な問題とみなし、
    // 利用者向けの environment.failed イベントを出さないことを検証する。
    @Test
    void identityProbeTimeoutDoesNotFailTheEnvironment() {
        AgentStateStore store = mock(AgentStateStore.class);
        HarnessCoordinator coordinator = new HarnessCoordinator(store,
                mock(HarnessConnector.class), new HarnessEventProjector(),
                mock(RuntimeWarmer.class), directExecutor(), Clock.systemUTC(),
                new ManagedAgentProperties());
        Throwable timeout = new CompletionException(
                new MacOsIdentityProbeTimeoutException(
                        "macOS native identity probe timed out"));
        try {
            coordinator.runtimeWarmResult(boundSessionRecord(),
                    turn("tenant", "session", "turn",
                            "11111111-1111-4111-8111-111111111111", null, 0),
                    timeout);
        } finally {
            coordinator.close();
        }
        verify(store, never()).appendPublicEventIfAbsent(anyString(), anyString(),
                anyString(), eq("environment.failed"), any(), anyBoolean(), anyString());
    }

    // 【補足】上と対になる検証。ストレージの同一性が変わった・確認できない（IOException）場合は本物の環境異常として、
    // コード runtime_warm_failed の environment.failed 公開イベントを 1 回だけ（IfAbsent・冪等キー付き）記録する。
    @Test
    void identityMismatchFailsTheEnvironment() {
        AgentStateStore store = mock(AgentStateStore.class);
        HarnessCoordinator coordinator = new HarnessCoordinator(store,
                mock(HarnessConnector.class), new HarnessEventProjector(),
                mock(RuntimeWarmer.class), directExecutor(), Clock.systemUTC(),
                new ManagedAgentProperties());
        try {
            coordinator.runtimeWarmResult(boundSessionRecord(),
                    turn("tenant", "session", "turn",
                            "11111111-1111-4111-8111-111111111111", null, 0),
                    new IOException("macOS storage identity changed or is unavailable"));
        } finally {
            coordinator.close();
        }
        verify(store).appendPublicEventIfAbsent(eq("tenant"), eq("session"), eq("turn"),
                eq("environment.failed"), eq(Map.of("code", "runtime_warm_failed")),
                eq(false), eq("runtime:failed:turn"));
    }

    // 【補足】テスト用ヘルパー: 指定した状態（"ready"・"preparing" など）のワークツリー記述子を作る。
    private static JdbcSessionWorktreeStore.Descriptor worktree(String state) {
        return new JdbcSessionWorktreeStore.Descriptor("worktree", "session", "workspace", state,
                "qwen/session", "a".repeat(40), ".qwen-managed-worktrees/worktree", "operation", 1, null);
    }

    // 【補足】テスト用ヘルパー: runtimeBroker.sessionCreateWarm 設定だけを切り替えたコーディネーターを作る。
    private static HarnessCoordinator sessionCreateWarmCoordinator(
            AgentStateStore store, HarnessConnector harness,
            RuntimeWarmer runtimeWarmer, ExecutorService executor,
            boolean sessionCreateWarm) {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getRuntimeBroker().setSessionCreateWarm(sessionCreateWarm);
        return new HarnessCoordinator(store, harness,
                new HarnessEventProjector(), runtimeWarmer, executor,
                Clock.systemUTC(), properties);
    }

    // 【補足】Workspace に接続済み（ContextBinding あり）で、送信試行が記録済み（submitted=true）のターンを
    // 拾い直した場合の検証。送信済みかもしれないため、旧来の Harness 呼び出し（createOrLoad/submit 等）は
    // 一切せず、inspectRecovery で状況確認だけ行い、
    //   - ACCEPTED なら parkTurnForRuntimeRecovery（復旧待ちに置く）
    //   - CANCELLING なら scheduleTurnRetry（キャンセル経路で再試行）
    // に回し、失敗にも通常の延期にもしないことを、両状態についてループで確認する。
    @Test
    void recoveredBoundTurnParksBeforeAnyLegacyHarnessCall() {
        String tenantId = "tenant-bound";
        String sessionId = "session-bound";
        String turnId = "turn-bound";
        ContextBinding binding = new ContextBinding(tenantId, "ws-a", 1,
                "storage-a", ".", "config-a", 1);
        SessionRecord session = new SessionRecord(tenantId, sessionId,
                "qwen-code", null, null, "ACTIVE", null, null, 0,
                0, 0, 1, 1, null, 1, binding, "yolo", "hosted-workspace-files/1");
        for (String status : List.of("ACCEPTED", "CANCELLING")) {
            AgentStateStore store = mock(AgentStateStore.class);
            when(store.markTurnFailureRecovery(anyString(), anyString(), anyString(),
                    anyString(), anyString())).thenReturn(true);
            when(store.parkTurnForRuntimeRecovery(anyString(), anyString(), anyString(),
                    anyString(), anyString(), anyLong())).thenReturn(true);
            HarnessConnector harness = mock(HarnessConnector.class);
            RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
            TurnRecord claimed = turn(tenantId, sessionId, turnId,
                    "11111111-1111-4111-8111-111111111111", null, 0,
                    status, true, 0);
            when(store.claimTurn(eq(tenantId), eq(sessionId), eq(turnId),
                    anyString(), any(Duration.class)))
                    .thenReturn(Optional.of(claimed));
            when(store.findTurn(tenantId, sessionId, turnId)).thenReturn(Optional.of(claimed));
            when(store.requireSession(tenantId, sessionId))
                    .thenReturn(session);
            HarnessCoordinator coordinator = new HarnessCoordinator(store,
                    harness, new HarnessEventProjector(), runtimeWarmer,
                    directExecutor(), Clock.systemUTC(),
                    new ManagedAgentProperties());
            try {
                coordinator.dispatch(tenantId, sessionId, turnId);
            } finally {
                coordinator.close();
            }
            if ("CANCELLING".equals(status)) {
                verify(store).scheduleTurnRetry(eq(tenantId), eq(sessionId), eq(turnId),
                        anyString(), anyLong(), eq(true));
            } else {
                verify(store).parkTurnForRuntimeRecovery(eq(tenantId), eq(sessionId), eq(turnId),
                        anyString(), anyString(), anyLong());
            }
            verify(store, never()).failTurn(anyString(), anyString(), anyString(),
                    anyString(), anyString(), anyString());
            verify(store, never()).deferTurnRetry(anyString(), anyString(),
                    anyString(), anyString(), anyLong());
            verify(harness).isWorkspaceFilesAvailable();
            verify(harness).inspectRecovery(tenantId, sessionId,
                    "11111111-1111-4111-8111-111111111111");
            verifyNoMoreInteractions(harness);
            verifyNoInteractions(runtimeWarmer);
        }
    }

    // The CANCELLING cell of the files gate: it sits above the cancel fast
    // path, so a never-submitted bound Turn being cancelled parks like an
    // ACCEPTED one — deferred, never cancelBeforeAdmission — and the cancel
    // is honoured once the files return.
    // ファイルの可用性検査の CANCELLING ケース。これはキャンセルの速い経路より先に判定するため、
    // 接続先が決まっていても未送信のターンは、キャンセル中も ACCEPTED と同様に延期する。
    // cancelBeforeAdmission には進まず、ファイルが復旧してからキャンセルを処理する。
    @Test
    void defersABoundCancellationWhileWorkspaceFilesAreUnavailable() {
        SessionRecord session = boundSessionRecord();
        AgentStateStore store = mock(AgentStateStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        TurnRecord claimed = turn("tenant", "session", "turn",
                "11111111-1111-4111-8111-111111111111", null, 0, "CANCELLING",
                false, 0);
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn"),
                anyString(), any(Duration.class)))
                .thenReturn(Optional.of(claimed));
        when(store.requireSession("tenant", "session")).thenReturn(session);
        when(harness.isWorkspaceFilesAvailable()).thenReturn(false);
        HarnessCoordinator coordinator = new HarnessCoordinator(store,
                harness, new HarnessEventProjector(), mock(RuntimeWarmer.class),
                directExecutor(), Clock.systemUTC(),
                new ManagedAgentProperties());
        try {
            coordinator.dispatch("tenant", "session", "turn");
            verify(store).deferTurnRetry(eq("tenant"), eq("session"),
                    eq("turn"), anyString(), anyLong());
            verify(store, never()).cancelBeforeAdmission(anyString(),
                    anyString(), anyString(), anyString());
            verify(store, never()).failTurn(anyString(), anyString(),
                    anyString(), anyString(), anyString(), anyString());

            when(harness.isWorkspaceFilesAvailable()).thenReturn(true);
            coordinator.dispatch("tenant", "session", "turn");
        } finally {
            coordinator.close();
        }
        verify(store).cancelBeforeAdmission(eq("tenant"), eq("session"),
                eq("turn"), anyString());
    }

    // Before any submission a Workspace-files outage holds the Turn like a
    // Harness outage: a replay may already have answered 202 for it, and the
    // availability-gated sweep re-offers it once the files are back.
    // 送信前に Workspace のファイルが使えない場合は、Harness 障害時と同じようにターンを保留する。
    // 再送への応答で既に 202 を返している可能性があり、可用性を確認する走査がファイル復旧後に再び処理
    // 対象にする。
    @Test
    void defersABoundTurnWhileWorkspaceFilesAreUnavailable() {
        SessionRecord session = boundSessionRecord();
        AgentStateStore store = mock(AgentStateStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
        TurnRecord claimed = turn("tenant", "session", "turn",
                "11111111-1111-4111-8111-111111111111", null, 0, "ACCEPTED",
                false, 0);
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn"),
                anyString(), any(Duration.class)))
                .thenReturn(Optional.of(claimed));
        when(store.requireSession("tenant", "session")).thenReturn(session);
        HarnessCoordinator coordinator = new HarnessCoordinator(store,
                harness, new HarnessEventProjector(), runtimeWarmer,
                directExecutor(), Clock.systemUTC(),
                new ManagedAgentProperties());
        try {
            coordinator.dispatch("tenant", "session", "turn");
        } finally {
            coordinator.close();
        }
        verify(store).deferTurnRetry(eq("tenant"), eq("session"), eq("turn"),
                anyString(), anyLong());
        verify(store, never()).failTurn(anyString(), anyString(), anyString(),
                anyString(), anyString(), anyString());
        verify(harness).isWorkspaceFilesAvailable();
        verifyNoMoreInteractions(harness);
        verifyNoInteractions(runtimeWarmer);
    }

    // The hold is bounded by the pre-admission budget: a Workspace-files
    // outage that outlasts it terminates with an actionable code instead of
    // an eternal ACCEPTED.
    // 保留の上限は受付前の再試行回数で決まる。Workspace のファイル障害がそれより長引いたら、永久に
    // ACCEPTED にせず、対応方法を判断できるコードで終了する。
    @Test
    void failsABoundTurnAfterTheWorkspaceOutageBudgetIsExhausted() {
        SessionRecord session = boundSessionRecord();
        AgentStateStore store = mock(AgentStateStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        TurnRecord claimed = turn("tenant", "session", "turn",
                "11111111-1111-4111-8111-111111111111", null, 0, "ACCEPTED",
                false, 5);
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn"),
                anyString(), any(Duration.class)))
                .thenReturn(Optional.of(claimed));
        when(store.requireSession("tenant", "session")).thenReturn(session);
        HarnessCoordinator coordinator = new HarnessCoordinator(store,
                harness, new HarnessEventProjector(), mock(RuntimeWarmer.class),
                directExecutor(), Clock.systemUTC(),
                new ManagedAgentProperties());
        try {
            coordinator.dispatch("tenant", "session", "turn");
        } finally {
            coordinator.close();
        }
        verify(store).failTurn(eq("tenant"), eq("session"), eq("turn"),
                anyString(), eq("workspace_unavailable"), anyString());
        verify(store, never()).deferTurnRetry(anyString(), anyString(),
                anyString(), anyString(), anyLong());
    }

    // Before submission, the only RuntimeBrokerException that reaches the
    // coordinator is WorkspaceExecutionStore.unavailable() (409,
    // workspace_unavailable, not retryable), raised by the connector's
    // authorization in createOrLoad. Broker lease contention (workspace_busy)
    // is raised inside the Broker's tool-execution transport and is consumed
    // there: it ends the turn as a turn_error event and never reaches this arm.
    // 送信前にコーディネーターに届く RuntimeBrokerException は、createOrLoad のコネクター認可で発生
    // する WorkspaceExecutionStore.unavailable() だけである（409、workspace_unavailable、
    // 再試行不能）。Broker のリース競合 workspace_busy は Broker のツール実行トランスポート内で処理さ
    // れ、ターンを turn_error イベントで終了するため、この分岐には届かない。
    @ParameterizedTest
    @ValueSource(ints = {0, 5})
    void failsOnWorkspaceAuthorizationRefusalBeforeSubmission(int retryCount) {
        RuntimeBrokerException refusal = WorkspaceExecutionStore.unavailable();
        AgentStateStore store = dispatchWithCreateOrLoadFailure(refusal,
                false, retryCount,
                boundSessionRecord());
        verify(store).failTurn(eq("tenant"), eq("session"), eq("turn"),
                anyString(), eq("workspace_unavailable"),
                eq(refusal.getMessage()));
        verify(store, never()).scheduleTurnRetry(anyString(), anyString(),
                anyString(), anyString(), anyLong(), anyBoolean());
    }

    // An outage defers instead of terminally failing: a replay answered 202
    // relies on this hold. The Harness-disabled arm is not budget-bounded —
    // the sweep and the replay dispatch both gate on isAvailable(), so the
    // first defer parks the Turn with its retry count frozen until
    // availability returns; failsAfterTheHarnessOutageBudgetIsExhausted
    // reaches the budget branch only because it drives coordinator.dispatch
    // directly, past both gates. The Session is unbound: the only
    // HarnessDisabledException producer also answers
    // isWorkspaceFilesAvailable() false, so a bound Session meets the files
    // gate first (defersABoundTurnWhileWorkspaceFilesAreUnavailable) and
    // never reaches createOrLoad.
    // 障害時は最終失敗とせず延期する。202 を返した再送はこの保留に依存する。Harness 無効の分岐では、
    // 走査も再送ディスパッチも isAvailable() を確認するため、最初の延期で利用可能に戻るまで回数を凍結
    // する。failsAfterTheHarnessOutageBudgetIsExhausted が上限の分岐に届くのは、両方の検査を経ず
    // coordinator.dispatch を直接呼ぶからである。セッションは未接続とする。HarnessDisabledException
    // を投げる唯一の実装は isWorkspaceFilesAvailable() も false にするため、接続済みなら先にファイルの
    // 検査（defersABoundTurnWhileWorkspaceFilesAreUnavailable）で延期し、createOrLoad に届かない。
    @Test
    void defersWhileTheHarnessIsDisabled() {
        AgentStateStore store = dispatchWithCreateOrLoadFailure(
                disabledHarnessFailure(), false, 0,
                unboundSessionRecord());
        verify(store).deferTurnRetry(eq("tenant"), eq("session"), eq("turn"),
                anyString(), anyLong());
        verify(store, never()).scheduleTurnRetry(anyString(), anyString(),
                anyString(), anyString(), anyLong(), anyBoolean());
        verify(store, never()).failTurn(anyString(), anyString(), anyString(),
                anyString(), anyString(), anyString());
    }

    // Past the pre-admission budget the same outage ends the Turn with an
    // actionable code instead of holding it ACCEPTED forever.
    // 同じ障害でも受付前の上限を超えたら、永久に ACCEPTED のまま保留せず、対応方法を判断できるコードで
    // ターンを終える。
    @Test
    void failsAfterTheHarnessOutageBudgetIsExhausted() {
        AgentStateStore store = dispatchWithCreateOrLoadFailure(
                disabledHarnessFailure(), false, 5,
                unboundSessionRecord());
        verify(store).failTurn(eq("tenant"), eq("session"), eq("turn"),
                anyString(), eq("hosted_harness_unavailable"), anyString());
        verify(store, never()).deferTurnRetry(anyString(), anyString(),
                anyString(), anyString(), anyLong());
        verify(store, never()).scheduleTurnRetry(anyString(), anyString(),
                anyString(), anyString(), anyLong(), anyBoolean());
    }

    // The outage deferral reads the same charged budget as every other
    // pre-admission retry: exempt waits (a predecessor's lease-bounded
    // conflict) do not count, so a Turn that already waited out five of
    // them still defers instead of failing on its first outage.
    // 障害時の延期も、ほかの受付前再試行と同じく算入対象の回数を使う。先行者のリース期間に限った競合
    // 待ちは除外するため、この待機を5回経たターンも初めての障害では失敗せず延期する。
    @Test
    void harnessOutageDeferralDoesNotChargeBudgetExemptWaits() {
        TurnRecord base = turn("tenant", "session", "turn", "prompt", null, 0,
                false, 5);
        TurnRecord claimed = new TurnRecord(base.tenantId(),
                base.sessionId(), base.turnId(), base.promptId(),
                base.input(), base.payloadDigest(), base.status(),
                base.submissionAttempted(), base.harnessEventEpoch(),
                base.harnessLastEventId(), base.dispatchOwner(),
                base.dispatchLeaseUntil(), 5, 5, 5, base.retryAfter(),
                base.errorCode(), base.errorMessage(), base.createdAt(),
                base.updatedAt(), base.completedAt(), base.version());
        AgentStateStore store = dispatchWithCreateOrLoadFailure(
                disabledHarnessFailure(), claimed, unboundSessionRecord());
        verify(store).deferTurnRetry(eq("tenant"), eq("session"), eq("turn"),
                anyString(), anyLong());
        verify(store, never()).failTurn(anyString(), anyString(), anyString(),
                anyString(), anyString(), anyString());
    }

    // The outage signal comes from the real connector: if the disabled
    // connector ever throws something else, this test — and the deferral
    // path it drives — turns red instead of silently shifting the load.
    // 障害の通知には実際のコネクターを使う。無効なコネクターが別の例外を投げるようになれば、
    // 処理先の変化が見過ごされず、このテストと対象の延期経路が失敗する。
    private static HarnessDisabledException disabledHarnessFailure() {
        try {
            new UnavailableHarnessConnector().createOrLoad("tenant",
                    "session", false);
            throw new AssertionError("the disabled connector must throw");
        } catch (HarnessDisabledException error) {
            return error;
        }
    }

    // A claim that already recorded a submission attempt may have been
    // admitted, so even a permanent authorization refusal must not end it
    // before the pre-admission retry budget (retryCount 5 would otherwise be
    // terminal, see failsPreAdmissionTurnAfterRetryBudgetIsExhausted).
    // 送信試行をすでに記録したターンは受付済みかもしれない。したがって、永続的な認可拒否でも受付前の
    // 回数上限を前に終了してはならない（通常 retryCount が5なら終端となる。
    // failsPreAdmissionTurnAfterRetryBudgetIsExhausted を参照）。
    @Test
    void retriesWorkspaceAuthorizationRefusalAfterARecordedSubmission() {
        AgentStateStore store = dispatchWithCreateOrLoadFailure(
                WorkspaceExecutionStore.unavailable(), true, 5,
                boundSessionRecord());
        verify(store).scheduleTurnRetry(eq("tenant"), eq("session"),
                eq("turn"), anyString(), anyLong(), eq(false));
        verify(store, never()).failTurn(anyString(), anyString(),
                anyString(), anyString(), anyString(), anyString());
    }

    // Defensive coverage only: no current producer reaches the coordinator
    // with a retryable RuntimeBrokerException before submission. This pins
    // the isRetryable() clause so a future retryable refusal is retried, not
    // failed; it does not model Broker lease contention.
    // 将来の変更に備えた検証。現状、送信前に再試行可能な RuntimeBrokerException をコーディネーターまで
    // 伝える実装はない。isRetryable() の条件を固定し、将来このような拒否が生じても失敗にせず再試行する
    // ことを検証する。Broker のリース競合を模すものではない。
    @Test
    void retriesARetryableBrokerRefusalBeforeSubmissionDefensively() {
        AgentStateStore store = dispatchWithCreateOrLoadFailure(
                new RuntimeBrokerException(409, "defensive_retryable",
                        "Retryable refusal with no current producer.", true),
                false, 0,
                boundSessionRecord());
        verify(store).scheduleTurnRetry(eq("tenant"), eq("session"),
                eq("turn"), anyString(), anyLong(), eq(false));
        verify(store, never()).failTurn(anyString(), anyString(),
                anyString(), anyString(), anyString(), anyString());
    }

    // Pins the 409 cell of the HarnessHttpFailure arm: a conflict the Harness
    // itself reports (hosted_turn_active, hosted_prompt_conflict,
    // hosted_event_epoch_mismatch, ...) is transient, so it is retried rather
    // than failed. A create-time 409 never reaches here: the connector answers
    // it by loading the existing authority.
    // HarnessHttpFailure の 409 分岐を検証する。Harness 自身が報告した競合（hosted_turn_active、
    // hosted_prompt_conflict、hosted_event_epoch_mismatch など）は一時的なので再試行する。作成時の
    // 409 はコネクターが既存の権限主体を読み込んで処理するため、ここには届かない。
    @Test
    void retriesAConflictReportedByTheHarness() {
        HarnessHttpFailure conflict = mock(HarnessHttpFailure.class);
        when(conflict.getStatusCode()).thenReturn(409);
        AgentStateStore store = dispatchWithCreateOrLoadFailure(conflict,
                false, 0,
                boundSessionRecord());
        verify(store).scheduleTurnRetry(eq("tenant"), eq("session"),
                eq("turn"), anyString(), anyLong(), eq(false));
        verify(store, never()).failTurn(anyString(), anyString(),
                anyString(), anyString(), anyString(), anyString());
    }

    // A permanent rejection after a possible submission still needs proof
    // that the original native input cannot continue executing.
    // 送信した可能性が残る場合、永続的な拒否を受けても、元のネイティブ入力がそれ以上実行されないことを
    // 示す証拠が必要である。
    @Test
    void parksAPermanentHarnessRejectionAfterSubmission() {
        HarnessHttpFailure rejected = mock(HarnessHttpFailure.class);
        when(rejected.getStatusCode()).thenReturn(400);
        AgentStateStore store = dispatchWithCreateOrLoadFailure(rejected,
                true, 5,
                boundSessionRecord());
        verify(store).markTurnFailureRecovery(eq("tenant"), eq("session"), eq("turn"),
                anyString(), argThat(message -> message.startsWith("hosted_harness_rejected:")));
        verify(store).parkTurnForRuntimeRecovery(eq("tenant"), eq("session"), eq("turn"),
                anyString(), anyString(), anyLong());
        verify(store, never()).failTurn(anyString(), anyString(), anyString(),
                anyString(), anyString(), anyString());
        verify(store, never()).scheduleTurnRetry(anyString(), anyString(),
                anyString(), anyString(), anyLong(), anyBoolean());
    }

    // The outage-exhaustion log replaces the branch log it suppresses, so
    // it must carry that branch's failure label and its throwable — the only
    // error the path emits.
    // 障害で回数を使い切ったときのログは、抑制する分岐のログに代わる。この経路で唯一のエラー出力になる
    // ため、元の分岐の失敗ラベルと例外を記録する必要がある。
    @Test
    void logsTheFailureLabelWhenTheOutageBudgetRunsOut() {
        ch.qos.logback.classic.Logger coordinatorLog =
                (ch.qos.logback.classic.Logger) LoggerFactory.getLogger(
                        HarnessCoordinator.class);
        ListAppender<ILoggingEvent> logged = new ListAppender<>();
        logged.start();
        coordinatorLog.addAppender(logged);
        try {
            dispatchWithCreateOrLoadFailure(
                    new HarnessDisabledException("disabled"), false, 5,
                    unboundSessionRecord());
        } finally {
            coordinatorLog.detachAppender(logged);
        }
        assertThat(logged.list).anySatisfy(event -> {
            assertThat(event.getLevel()).isEqualTo(Level.ERROR);
            assertThat(event.getFormattedMessage())
                    .contains("failure=HarnessDisabledException");
            assertThat(event.getThrowableProxy()).isNotNull();
        });
    }

    // A 5xx from the Harness or a proxy is transient, so a Turn whose
    // submission may have been admitted is retried, not failed.
    // Harness またはプロキシからの 5xx は一時障害なので、送信が受け付けられた可能性のあるターンは失敗
    // とせず再試行する。
    @Test
    void retriesATransientHarnessFailureAfterSubmission() {
        HarnessHttpFailure unavailable = mock(HarnessHttpFailure.class);
        when(unavailable.getStatusCode()).thenReturn(503);
        AgentStateStore store = dispatchWithCreateOrLoadFailure(unavailable,
                true, 5,
                boundSessionRecord());
        verify(store).scheduleTurnRetry(eq("tenant"), eq("session"),
                eq("turn"), anyString(), anyLong(), eq(false));
        verify(store, never()).failTurn(anyString(), anyString(),
                anyString(), anyString(), anyString(), anyString());
    }

    // A pool wait spends no admission budget — 10 charged failures outlive
    // both budgets (pre 5, post 10) — but it ages out at the churn cap
    // (4 × the phase budget) like a generation wait: an ownership handoff
    // that never resolves must not keep the Turn retrying forever.
    // プールの待機では受付の回数を消費しない。10回の失敗を算入すれば受付前5回、受付後10回の両上限に
    // 達するが、この待機は世代待ちと同様、変動回数の上限（段階の上限の4倍）で打ち切る。
    // 解決しない所有権の引き継ぎで永久に再試行してはならない。
    @ParameterizedTest
    @CsvSource({"503,harness_pool_unavailable", "409,harness_owner_still_live",
            "409,harness_placement_changed", "409,harness_placement_quiescing", "409,harness_placement_released"})
    void poolCapacityAndOwnershipWaitsOutliveTheChargedBudgetsButAgeOut(int status, String code) {
        for (boolean submitted : List.of(false, true)) {
            var failure = new ManagedAgentException(status, code, "Waiting for a Harness owner");
            AgentStateStore store = dispatchWithCreateOrLoadFailure(failure, submitted, 10, unboundSessionRecord());
            verify(store).scheduleTurnRetry(eq("tenant"), eq("session"), eq("turn"),
                    anyString(), anyLong(), eq(true));
            verify(store, never()).failTurn(anyString(), anyString(), anyString(), anyString(), anyString(), anyString());
            verify(store, never()).markTurnFailureRecovery(anyString(), anyString(), anyString(), anyString(), anyString());
            AgentStateStore aged = dispatchWithCreateOrLoadFailure(failure, submitted, 100, unboundSessionRecord());
            verify(aged).failTurn(eq("tenant"), eq("session"), eq("turn"), anyString(),
                    eq(submitted ? "hosted_harness_unavailable_after_admission" : "hosted_harness_unavailable"),
                    anyString());
            verify(aged, never()).scheduleTurnRetry(anyString(), anyString(), anyString(), anyString(), anyLong(), anyBoolean());
        }
    }

    // The drain cutoff and a closing Session wait the same way: exempt
    // below the churn cap, terminal with the phase's unavailable code at it.
    // ドレインの締め切りと終了中のセッションも同じ条件で待つ。変動回数の上限未満は例外扱いとし、
    // 上限ではその段階の利用不能コードで終了する。
    @ParameterizedTest
    @ValueSource(strings = {"hosted_harness_quiescing", "hosted_session_closing"})
    void hostedDrainCutoffOutlivesTheChargedBudgetsButAgesOut(String code) {
        for (boolean submitted : List.of(false, true)) {
            var failure = mock(HarnessHttpFailure.class);
            when(failure.getStatusCode()).thenReturn(409);
            when(failure.getErrorCode()).thenReturn(code);
            AgentStateStore store = dispatchWithCreateOrLoadFailure(failure, submitted, 10, unboundSessionRecord());
            verify(store).scheduleTurnRetry(eq("tenant"), eq("session"), eq("turn"),
                    anyString(), anyLong(), eq(true));
            verify(store, never()).failTurn(anyString(), anyString(), anyString(), anyString(), anyString(), anyString());
            verify(store, never()).markTurnFailureRecovery(anyString(), anyString(), anyString(), anyString(), anyString());
            AgentStateStore aged = dispatchWithCreateOrLoadFailure(failure, submitted, 100, unboundSessionRecord());
            verify(aged).failTurn(eq("tenant"), eq("session"), eq("turn"), anyString(),
                    eq(submitted ? "hosted_harness_unavailable_after_admission" : "hosted_harness_unavailable"),
                    anyString());
            verify(aged, never()).scheduleTurnRetry(anyString(), anyString(), anyString(), anyString(), anyLong(), anyBoolean());
        }
    }

    // 【補足】上のドレイン系とは逆に、プール構成の問題や分類できない失敗（503・403・各種 409・400）は
    // 例外扱いにならず、通常どおり受付前の再試行上限（ここでは retryCount=100 で上限超過）に達したら
    // hosted_harness_unavailable で失敗させることを検証する。例外扱いを広げすぎて永久に再試行し続けるのを防ぐ。
    @ParameterizedTest
    @CsvSource({"503,other_unavailable", "403,writer_credential_invalid", "409,harness_session_scope_ambiguous",
            "409,harness_placement_not_admitted", "409,harness_placement_epoch_exhausted", "400,harness_pool_unavailable"})
    void poolConfigurationAndUnclassifiedFailuresStillMeetTheAdmissionBudget(int status, String code) {
        var failure = new ManagedAgentException(status, code, "Cannot admit this Harness owner");
        AgentStateStore store = dispatchWithCreateOrLoadFailure(failure, false, 100, unboundSessionRecord());
        verify(store).failTurn(eq("tenant"), eq("session"), eq("turn"),
                anyString(), eq("hosted_harness_unavailable"), anyString());
        verify(store, never()).scheduleTurnRetry(anyString(), anyString(), anyString(), anyString(), anyLong(), anyBoolean());
    }

    // A permanent transport failure meets the pre-admission budget even on
    // a bound Session — only the writer lease's own code use the
    // lease-window exemption, never any other failure kind (its takeover
    // arm now lives beside durableRecoveryRequired409MeetsRetryBudget).
    // 永続的なトランスポート障害には、接続済みのセッションでも受付前の上限を適用する。
    // リース期間の例外は書き込み側のリース固有のコードだけに適用し、ほかの障害には適用しない（引き継ぎ
    // の分岐は現在 durableRecoveryRequired409MeetsRetryBudget のそばにある）。
    @Test
    void boundSessionMeetsRetryBudgetExceptOnWriterConflict() {
        AgentStateStore store = mock(AgentStateStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
        when(runtimeWarmer.isEnabled()).thenReturn(false);
        TurnRecord claimed = turn("tenant", "session", "turn", "prompt",
                null, 0, "RUNNING", false, 5);
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn"),
                anyString(), any(Duration.class)))
                .thenReturn(Optional.of(claimed));
        when(store.requireSession("tenant", "session")).thenReturn(
                new SessionRecord("tenant", "session", "qwen-code", null,
                        "ACTIVE", "boot-old", null, 0, 0, 1, 1, null, 1));
        when(harness.recoverManagedRuntime("tenant", "session", false))
                .thenThrow(new RuntimeException("connect refused"));
        HarnessCoordinator coordinator = new HarnessCoordinator(store, harness,
                new HarnessEventProjector(), runtimeWarmer,
                directExecutor(), Clock.systemUTC(),
                new ManagedAgentProperties());
        try {
            coordinator.dispatch("tenant", "session", "turn");
        } finally {
            coordinator.close();
        }
        verify(store).failTurn(eq("tenant"), eq("session"), eq("turn"),
                anyString(), eq("hosted_harness_unavailable"), anyString());
        verify(store, never()).scheduleTurnRetry(anyString(), anyString(),
                anyString(), anyString(), anyLong(), anyBoolean());
    }

    // A lease-shaped 409 exempts only on a bound Session; on an unbound
    // one the wait names no predecessor's lease and meets the budget.
    // リースによる 409 を例外とするのは接続済みのセッションだけ。未接続では先行者のリースと結び付く
    // 待機がないため、回数に算入する。
    @Test
    void unboundSessionMeetsRetryBudgetOnLeaseBounded409() {
        HarnessHttpFailure conflict = mock(HarnessHttpFailure.class);
        when(conflict.getStatusCode()).thenReturn(409);
        when(conflict.getErrorCode())
                .thenReturn("hosted_turn_recovery_required");
        AgentStateStore store = dispatchWithCreateOrLoadFailure(conflict,
                false, 5,
                boundSessionRecord());
        verify(store).failTurn(eq("tenant"), eq("session"), eq("turn"),
                anyString(), eq("hosted_harness_unavailable"), anyString());
        verify(store, never()).scheduleTurnRetry(anyString(), anyString(),
                anyString(), anyString(), anyLong(), anyBoolean());
    }

    // Issue #13320: a load refused with a machine-readable code (e.g. a
    // journal newer than the Harness reader in a mixed fleet) still retries
    // — a compatible Harness may take over — but the refusal code, not
    // hosted_harness_unavailable, is what the terminal failure records once
    // the pre-admission budget runs out.
    // #13320。機械判読可能なコードで読み込みを拒否された場合（混在環境でジャーナルが Harness
    // の読み取り側より新しい場合など）も、互換性のある Harness が引き継げるため再試行する。
    // 受付前の上限に達した際の失敗には hosted_harness_unavailable ではなく元の拒否コードを記録する。
    @Test
    void retriesANamedLoadRefusalBeforeTheBudgetRunsOut() {
        HarnessSessionRefusedFailure refusal = mock(
                HarnessSessionRefusedFailure.class);
        when(refusal.getCode()).thenReturn("managed_session_open_failed");
        AgentStateStore store = dispatchWithCreateOrLoadFailure(refusal,
                false, 0,
                boundSessionRecord());
        verify(store).scheduleTurnRetry(eq("tenant"), eq("session"),
                eq("turn"), anyString(), anyLong(), eq(false));
        verify(store, never()).failTurn(anyString(), anyString(),
                anyString(), anyString(), anyString(), anyString());
    }

    // 【補足】上のテストの続き。retryCount=5（既定の受付前上限）で同じ拒否を受けたら再試行せず、
    // 失敗コードとして拒否元のコード managed_session_open_failed をそのまま記録する（原因を運用者が追えるように）。
    @Test
    void recordsTheLoadRefusalCodeWhenRetriesRunOut() {
        HarnessSessionRefusedFailure refusal = mock(
                HarnessSessionRefusedFailure.class);
        when(refusal.getCode()).thenReturn("managed_session_open_failed");
        AgentStateStore store = dispatchWithCreateOrLoadFailure(refusal,
                false, 5,
                boundSessionRecord());
        verify(store).failTurn(eq("tenant"), eq("session"), eq("turn"),
                anyString(), eq("managed_session_open_failed"), anyString());
        verify(store, never()).scheduleTurnRetry(anyString(), anyString(),
                anyString(), anyString(), anyLong(), anyBoolean());
    }

    // A configuration-shaped 409 (its code is durable, no lease semantics)
    // meets the pre-admission budget even on a bound Session.
    // リースと無関係な永続コードを持つ設定上の 409 には、接続済みのセッションでも受付前の上限を適用
    // する。
    @Test
    void boundSessionMeetsRetryBudgetOnConfiguration409() {
        AgentStateStore store = mock(AgentStateStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
        when(runtimeWarmer.isEnabled()).thenReturn(false);
        TurnRecord claimed = turn("tenant", "session", "turn", "prompt",
                null, 0, "RUNNING", false, 5);
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn"),
                anyString(), any(Duration.class)))
                .thenReturn(Optional.of(claimed));
        when(store.requireSession("tenant", "session")).thenReturn(
                new SessionRecord("tenant", "session", "qwen-code", null,
                        "ACTIVE", "boot-old", null, 0, 0, 1, 1, null, 1));
        HarnessHttpFailure conflict = mock(HarnessHttpFailure.class);
        when(conflict.getStatusCode()).thenReturn(409);
        when(conflict.getErrorCode())
                .thenReturn("hosted_tool_profile_conflict");
        when(harness.recoverManagedRuntime("tenant", "session", false))
                .thenThrow(conflict);
        HarnessCoordinator coordinator = new HarnessCoordinator(store, harness,
                new HarnessEventProjector(), runtimeWarmer,
                directExecutor(), Clock.systemUTC(),
                new ManagedAgentProperties());
        try {
            coordinator.dispatch("tenant", "session", "turn");
        } finally {
            coordinator.close();
        }
        verify(store).failTurn(eq("tenant"), eq("session"), eq("turn"),
                anyString(), eq("hosted_harness_unavailable"), anyString());
        verify(store, never()).scheduleTurnRetry(anyString(), anyString(),
                anyString(), anyString(), anyLong(), anyBoolean());
    }

    // `hosted_session_already_attached` reads like a transient conflict but
    // is permanent: the daemon drops an attachment only on an explicit
    // detach or delete, and this control plane never detaches. A Spring
    // restart against a surviving Harness must end the Turn, not spin.
    // hosted_session_already_attached は一時的な競合のように見えるが永続的である。デーモンが接続を解除
    // するのは明示的な切断または削除のときだけで、この制御プレーンは切断しない。Harness が存続する状態
    // で Spring が再起動した場合は、際限なく繰り返さずターンを終了する必要がある。
    @Test
    void boundSessionMeetsRetryBudgetOnAlreadyAttached409() {
        AgentStateStore store = mock(AgentStateStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
        when(runtimeWarmer.isEnabled()).thenReturn(false);
        TurnRecord claimed = turn("tenant", "session", "turn", "prompt",
                null, 0, "RUNNING", false, 5);
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn"),
                anyString(), any(Duration.class)))
                .thenReturn(Optional.of(claimed));
        when(store.requireSession("tenant", "session")).thenReturn(
                new SessionRecord("tenant", "session", "qwen-code", null,
                        "ACTIVE", "boot-old", null, 0, 0, 1, 1, null, 1));
        HarnessHttpFailure attached = mock(HarnessHttpFailure.class);
        when(attached.getStatusCode()).thenReturn(409);
        when(attached.getErrorCode())
                .thenReturn("hosted_session_already_attached");
        when(harness.recoverManagedRuntime("tenant", "session", false))
                .thenThrow(attached);
        HarnessCoordinator coordinator = new HarnessCoordinator(store, harness,
                new HarnessEventProjector(), runtimeWarmer,
                directExecutor(), Clock.systemUTC(),
                new ManagedAgentProperties());
        try {
            coordinator.dispatch("tenant", "session", "turn");
        } finally {
            coordinator.close();
        }
        verify(store).failTurn(eq("tenant"), eq("session"), eq("turn"),
                anyString(), eq("hosted_harness_unavailable"), anyString());
        verify(store, never()).scheduleTurnRetry(anyString(), anyString(),
                anyString(), anyString(), anyLong(), anyBoolean());
    }

    // Issue #14387: a workflow Turn runs deterministically in-process under
    // node:vm, and a Harness crash leaves no witness to its in-process
    // subagents. The recovery must never re-drive it: the takeover load's
    // parked snapshot would be continued — re-running the script and
    // re-dispatching the subagents, spending the work twice while the
    // first run's outcome stayed unobserved. The drive instead marks the
    // Turn durably and ends without settling it; the child result relay
    // reads the code off the Turn line and settles the record blocked.
    // Found by the FG10d fault gate.
    // #14387。ワークフローのターンは node:vm を使いプロセス内で決定的に実行される。Harness
    // が停止すると、プロセス内のサブエージェントの証跡も失われる。引き継ぎで保留したスナップショット
    // から再開すると、最初の結果を観測しないままスクリプトとサブエージェントを二重に実行するので、
    // 復旧でやり直してはならない。ターンに永続的な印を付けて未確定のまま処理を終え、子結果のリレーが
    // ターンの行からコードを読み、レコードを blocked として確定する。FG10d の障害検査で判明した。
    @Test
    void neverRedrivesAWorkflowTurnOnARecoveryPath() {
        AgentStateStore store = mock(AgentStateStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
        when(runtimeWarmer.isEnabled()).thenReturn(false);
        // A workflow Turn that was being driven on a Harness that died:
        // bound session (harnessBootId set), the Turn's input carries the
        // workflow_launch block, it was submitted and admitted, and the
        // takeover load on the new generation parks a recovery snapshot
        // whose continue would re-run the script.
        // 停止した Harness で処理していたワークフローのターン。セッションは接続済み（harnessBootId
        // 設定済み）で、入力には workflow_launch ブロックがあり、送信・受付済みである。
        // 新世代が引き継ぎ時に読み込んで保留した復旧スナップショットを再開すると、スクリプトが再実行さ
        // れる。
        TurnRecord claimed = new TurnRecord("tenant", "session", "turn",
                "prompt",
                List.of(Map.of("type", "workflow_launch", "script",
                        "return 1;")),
                "sha256:" + "a".repeat(64), "RUNNING", true, "epoch-old", 1L,
                "previous-owner", Long.MAX_VALUE, 0, 0, 0, null, null, null,
                1, 1, null, 1);
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn"),
                anyString(), any(Duration.class)))
                .thenReturn(Optional.of(claimed));
        when(store.requireSession("tenant", "session")).thenReturn(
                new SessionRecord("tenant", "session", "qwen-code", null,
                        "ACTIVE", "boot-old", null, 0, 0, 1, 1, null, 1));
        HarnessRuntimeRecovery recovery = mock(HarnessRuntimeRecovery.class);
        when(harness.recoverManagedRuntime("tenant", "session", false))
                .thenReturn(new Attachment("boot-new", recovery, 1L,
                        "epoch-new"));
        HarnessCoordinator coordinator = new HarnessCoordinator(store,
                harness, new HarnessEventProjector(), runtimeWarmer,
                directExecutor(), Clock.systemUTC(),
                new ManagedAgentProperties());
        try {
            coordinator.dispatch("tenant", "session", "turn");
        } finally {
            coordinator.close();
        }
        // The continuation that would re-run the script never fires; the
        // Turn is marked for the relay and never settled as if observed.
        // スクリプトを再実行する継続処理は起動しない。リレー用の印を付け、結果を観測したかのようにターン
        // を確定することもない。
        verify(store).markTurnRecoveryBlocked(eq("tenant"), eq("session"),
                eq("turn"), anyString(),
                eq(AgentStateStore.WORKFLOW_RECOVERY_BLOCKED),
                anyString());
        verify(harness, never()).continueManagedRuntime(anyString(),
                anyString(), anyString(), anyString(), anyString());
        verify(store, never()).failTurn(anyString(), anyString(),
                anyString(), anyString(), anyString(), anyString());
    }

    // The #14387 refusal keys on the recovery path alone. A workflow
    // Turn's first launch rides an unbound Session — harness_boot_id is
    // written only by the first attach (ManagedAgentStore.bindHarness; the
    // creation INSERT has no such column) — so the refusal cannot fire and
    // the launch is driven like any other Turn's.
    // #14387 の拒否は復旧経路だけに適用する。ワークフローの初回起動ではセッションは未接続であり、
    // harness_boot_id は最初の接続時に ManagedAgentStore.bindHarness だけが書く（作成時の INSERT
    // にこの列はない）。したがって拒否には該当せず、ほかのターンと同じように起動する。
    @Test
    void drivesAWorkflowTurnsFirstLaunchOnAnUnboundSession() {
        AgentStateStore store = mock(AgentStateStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
        when(runtimeWarmer.isEnabled()).thenReturn(false);
        TurnRecord claimed = new TurnRecord("tenant", "session", "turn",
                "prompt",
                List.of(Map.of("type", "workflow_launch", "script",
                        "return 1;")),
                "sha256:" + "a".repeat(64), "RUNNING", false, null, null,
                "previous-owner", Long.MAX_VALUE, 0, 0, 0, null, null, null,
                1, 1, null, 1);
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn"),
                anyString(), any(Duration.class)))
                .thenReturn(Optional.of(claimed));
        when(store.requireSession("tenant", "session")).thenReturn(
                unboundSessionRecord());
        when(store.bindHarness(eq("tenant"), eq("session"), eq("turn"),
                anyString(), eq("boot-new"))).thenReturn(true);
        when(store.findTurn("tenant", "session", "turn"))
                .thenReturn(Optional.of(claimed));
        when(harness.createOrLoad("tenant", "session", false))
                .thenReturn(new Attachment("boot-new", null, null, null));
        when(harness.submit(eq("tenant"), eq("session"), eq("prompt"),
                any(), anyString()))
                .thenThrow(new IllegalStateException("response lost"));
        HarnessCoordinator coordinator = new HarnessCoordinator(store,
                harness, new HarnessEventProjector(), runtimeWarmer,
                directExecutor(), Clock.systemUTC(),
                new ManagedAgentProperties());
        try {
            coordinator.dispatch("tenant", "session", "turn");
        } finally {
            coordinator.close();
        }
        // The launch was driven: attached through createOrLoad (never the
        // takeover load) and submitted to the Harness.
        // 起動は実行された。引き継ぎの読み込みは使わず createOrLoad で接続し、Harness に送信した。
        verify(harness).createOrLoad("tenant", "session", false);
        verify(harness).submit(eq("tenant"), eq("session"), eq("prompt"),
                any(), anyString());
        verify(harness, never()).recoverManagedRuntime(anyString(),
                anyString(), anyBoolean());
    }

    // The #14387 refusal may only bite an unwitnessed re-execution. A
    // transient stream drop re-claims the admitted workflow Turn with the
    // Harness healthy: the same boot answers the recovery attach from its
    // cache and the drive is observation-only — no submit, no continue,
    // just the stream resumed (the P1 review finding on #14461).
    // #14387 の拒否は観測できない再実行だけに適用する。ストリームが一時的に切れても Harness
    // が正常なら、受付済みのワークフローターンを取り直した際、同じ起動インスタンスがキャッシュから復旧
    // 接続に応答する。ここでは送信や継続処理を行わず、観測用のストリームだけを再開する（#14461 の P1
    // 指摘）。
    @Test
    void resumesTheStreamOfAHealthyWorkflowTurnOnTheSameBoot() {
        AgentStateStore store = mock(AgentStateStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
        when(runtimeWarmer.isEnabled()).thenReturn(false);
        TurnRecord claimed = new TurnRecord("tenant", "session", "turn",
                "prompt",
                List.of(Map.of("type", "workflow_launch", "script",
                        "return 1;")),
                "sha256:" + "a".repeat(64), "RUNNING", true, "epoch-old", 3L,
                "previous-owner", Long.MAX_VALUE, 0, 0, 0, null, null, null,
                1, 1, null, 1);
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn"),
                anyString(), any(Duration.class)))
                .thenReturn(Optional.of(claimed));
        when(store.requireSession("tenant", "session")).thenReturn(
                new SessionRecord("tenant", "session", "qwen-code", null,
                        "ACTIVE", "boot-old", null, 0, 0, 1, 1, null, 1));
        when(harness.recoverManagedRuntime("tenant", "session", false))
                .thenReturn(new Attachment("boot-old", null, 3L,
                        "epoch-old"));
        when(store.bindHarness(eq("tenant"), eq("session"), eq("turn"),
                anyString(), eq("boot-old"))).thenReturn(true);
        when(store.findTurn("tenant", "session", "turn"))
                .thenReturn(Optional.of(claimed));
        when(harness.stream("tenant", "session", 3, "epoch-old"))
                .thenReturn(cancelledStream("prompt"));
        HarnessCoordinator coordinator = new HarnessCoordinator(store,
                harness, new HarnessEventProjector(), runtimeWarmer,
                directExecutor(), Clock.systemUTC(),
                new ManagedAgentProperties());
        try {
            coordinator.dispatch("tenant", "session", "turn");
        } finally {
            coordinator.close();
        }
        verify(harness).stream("tenant", "session", 3, "epoch-old");
        verify(harness, never()).submit(anyString(), anyString(),
                anyString(), any(), anyString());
        verify(harness, never()).continueManagedRuntime(anyString(),
                anyString(), anyString(), anyString(), anyString());
    }

    // A workflow Turn whose submission went out on a generation that was
    // then lost — never recording an admission — may have been admitted by
    // the dead generation (R10-4): re-submitting on the replacement
    // generation re-runs the script unwitnessed. The refusal marks the
    // Turn instead, even when the takeover load parked nothing (no
    // recovery snapshot, plain re-attach arm). The generation change is
    // the evidence: the attach's boot differs from the Session's.
    // 送信後に世代を失い、受付が未記録でも、失われた世代がそのワークフローを受け付けた可能性がある
    // （R10-4）。代替世代に再送すると確認できないままスクリプトを再実行するので、引き継ぎで何も保留し
    // ていない場合（復旧スナップショットのない通常の再接続分岐）も拒否してターンに印を付ける。
    // 世代交代の証拠は、接続先とセッションの起動識別子の違いである。
    @Test
    void neverResubmitsAWorkflowTurnWhoseAdmissionWasLostWithTheGeneration() {
        AgentStateStore store = mock(AgentStateStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
        when(runtimeWarmer.isEnabled()).thenReturn(false);
        TurnRecord claimed = new TurnRecord("tenant", "session", "turn",
                "prompt",
                List.of(Map.of("type", "workflow_launch", "script",
                        "return 1;")),
                "sha256:" + "a".repeat(64), "RUNNING", true, null, null,
                "previous-owner", Long.MAX_VALUE, 0, 0, 0, null, null, null,
                1, 1, null, 1);
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn"),
                anyString(), any(Duration.class)))
                .thenReturn(Optional.of(claimed));
        when(store.requireSession("tenant", "session")).thenReturn(
                new SessionRecord("tenant", "session", "qwen-code", null,
                        "ACTIVE", "boot-old", null, 0, 0, 1, 1, null, 1));
        when(harness.recoverManagedRuntime("tenant", "session", false))
                .thenReturn(new Attachment("boot-new", null, 0L,
                        "epoch-new"));
        HarnessCoordinator coordinator = new HarnessCoordinator(store,
                harness, new HarnessEventProjector(), runtimeWarmer,
                directExecutor(), Clock.systemUTC(),
                new ManagedAgentProperties());
        try {
            coordinator.dispatch("tenant", "session", "turn");
        } finally {
            coordinator.close();
        }
        verify(store).markTurnRecoveryBlocked(eq("tenant"), eq("session"),
                eq("turn"), anyString(),
                eq(AgentStateStore.WORKFLOW_RECOVERY_BLOCKED),
                anyString());
        verify(harness, never()).submit(anyString(), anyString(),
                anyString(), any(), anyString());
        verify(store, never()).failTurn(anyString(), anyString(),
                anyString(), anyString(), anyString(), anyString());
    }

    // The same shape on the SAME live boot is not a loss: the submit
    // response was lost but the Harness is healthy, so re-submitting the
    // same prompt id and payload is an admission replay the daemon
    // dedupes, not a second workflow execution (P1 review finding on
    // #14461 — require evidence of generation loss before refusing).
    // 同じ状態でも、同じ起動インスタンスが生きていれば世代喪失ではない。失われたのは送信への応答だけ
    // なので、同じプロンプト ID とペイロードの再送はデーモンが重複排除する受付の再現となり、
    // ワークフローを二重に実行しない（#14461 の P1 指摘。拒否には世代喪失の証拠が必要）。
    @Test
    void replaysALostSubmitAdmissionOnTheSameLiveBoot() {
        AgentStateStore store = mock(AgentStateStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
        when(runtimeWarmer.isEnabled()).thenReturn(false);
        TurnRecord claimed = new TurnRecord("tenant", "session", "turn",
                "prompt",
                List.of(Map.of("type", "workflow_launch", "script",
                        "return 1;")),
                "sha256:" + "a".repeat(64), "RUNNING", true, null, null,
                "previous-owner", Long.MAX_VALUE, 0, 0, 0, null, null, null,
                1, 1, null, 1);
        TurnRecord admitted = new TurnRecord("tenant", "session", "turn",
                "prompt",
                List.of(Map.of("type", "workflow_launch", "script",
                        "return 1;")),
                "sha256:" + "a".repeat(64), "RUNNING", true, "epoch-boot",
                5L, "previous-owner", Long.MAX_VALUE, 0, 0, 0, null, null,
                null, 1, 1, null, 1);
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn"),
                anyString(), any(Duration.class)))
                .thenReturn(Optional.of(claimed));
        when(store.requireSession("tenant", "session")).thenReturn(
                new SessionRecord("tenant", "session", "qwen-code", null,
                        "ACTIVE", "boot-old", null, 0, 0, 1, 1, null, 1));
        when(harness.recoverManagedRuntime("tenant", "session", false))
                .thenReturn(new Attachment("boot-old", null, 0L,
                        "epoch-boot"));
        when(store.bindHarness(eq("tenant"), eq("session"), eq("turn"),
                anyString(), eq("boot-old"))).thenReturn(true);
        when(store.findTurn("tenant", "session", "turn"))
                .thenReturn(Optional.of(claimed), Optional.of(admitted));
        when(harness.submit(eq("tenant"), eq("session"), eq("prompt"),
                any(), anyString()))
                .thenReturn(new Admission(5, "epoch-boot"));
        when(harness.stream("tenant", "session", 5, "epoch-boot"))
                .thenReturn(cancelledStream("prompt"));
        HarnessCoordinator coordinator = new HarnessCoordinator(store,
                harness, new HarnessEventProjector(), runtimeWarmer,
                directExecutor(), Clock.systemUTC(),
                new ManagedAgentProperties());
        try {
            coordinator.dispatch("tenant", "session", "turn");
        } finally {
            coordinator.close();
        }
        // The replay drives: submitted again (the daemon dedupes it), the
        // stream resumes at the adopted watermark — and never parked.
        // 再送は処理される。再び送信し（デーモンが重複排除する）、採用したウォーターマークからストリーム
        // を再開する。保留にはならない。
        verify(harness).submit(eq("tenant"), eq("session"), eq("prompt"),
                any(), anyString());
        verify(harness).stream("tenant", "session", 5, "epoch-boot");
        verify(store, never()).markTurnRecoveryBlocked(anyString(),
                anyString(), anyString(), anyString(), anyString(),
                anyString());
        verify(store, never()).failTurn(anyString(), anyString(),
                anyString(), anyString(), anyString(), anyString());
    }

    // A takeover load can refuse before returning any snapshot: the
    // decline is terminal for a workflow Turn — the in-process executor
    // died with the generation — so it parks blocked, never FAILED as if
    // its outcome were observed (P1 review finding on #14461).
    // 引き継ぎの読み込みはスナップショットを返す前にも拒否されうる。ワークフローのターンではプロセス内
    // の実行主体が世代とともに失われているので、この拒否で処理を終える。結果を観測したかのように
    // FAILED にせず blocked で保留する（#14461 の P1 指摘）。
    @Test
    void blocksAWorkflowTurnWhenTheTakeoverLoadDeclines() {
        AgentStateStore store = mock(AgentStateStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
        when(runtimeWarmer.isEnabled()).thenReturn(false);
        TurnRecord claimed = new TurnRecord("tenant", "session", "turn",
                "prompt",
                List.of(Map.of("type", "workflow_launch", "script",
                        "return 1;")),
                "sha256:" + "a".repeat(64), "RUNNING", true, "epoch-old", 1L,
                "previous-owner", Long.MAX_VALUE, 0, 0, 0, null, null, null,
                1, 1, null, 1);
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn"),
                anyString(), any(Duration.class)))
                .thenReturn(Optional.of(claimed));
        when(store.requireSession("tenant", "session")).thenReturn(
                new SessionRecord("tenant", "session", "qwen-code", null,
                        "ACTIVE", "boot-old", null, 0, 0, 1, 1, null, 1));
        when(harness.recoverManagedRuntime("tenant", "session", false))
                .thenThrow(new HostedHarnessRecoveryDeclinedException(
                        "model_start"));
        HarnessCoordinator coordinator = new HarnessCoordinator(store,
                harness, new HarnessEventProjector(), runtimeWarmer,
                directExecutor(), Clock.systemUTC(),
                new ManagedAgentProperties());
        try {
            coordinator.dispatch("tenant", "session", "turn");
        } finally {
            coordinator.close();
        }
        verify(store).markTurnRecoveryBlocked(eq("tenant"), eq("session"),
                eq("turn"), anyString(),
                eq(AgentStateStore.WORKFLOW_RECOVERY_BLOCKED),
                anyString());
        verify(store, never()).failTurn(anyString(), anyString(),
                anyString(), anyString(), anyString(), anyString());
    }

    // The retriable takeover refusal is terminal in effect for a workflow
    // Turn — retrying never re-creates the lost generation's in-process
    // executor — so it parks blocked instead of retrying into a
    // budget-exhausted FAILED (P1 review finding on #14461).
    // 引き継ぎの拒否が再試行可能でも、失われた世代のプロセス内の実行主体は再試行では戻らない。
    // ワークフローターンでは実質的な終端なので、上限まで再試行して FAILED にせず blocked で保留する
    // （#14461 の P1 指摘）。
    @Test
    void blocksAWorkflowTurnWhenTheTakeoverLoadRefuses() {
        AgentStateStore store = mock(AgentStateStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
        when(runtimeWarmer.isEnabled()).thenReturn(false);
        TurnRecord claimed = new TurnRecord("tenant", "session", "turn",
                "prompt",
                List.of(Map.of("type", "workflow_launch", "script",
                        "return 1;")),
                "sha256:" + "a".repeat(64), "RUNNING", true, "epoch-old", 1L,
                "previous-owner", Long.MAX_VALUE, 0, 0, 0, null, null, null,
                1, 1, null, 1);
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn"),
                anyString(), any(Duration.class)))
                .thenReturn(Optional.of(claimed));
        when(store.requireSession("tenant", "session")).thenReturn(
                new SessionRecord("tenant", "session", "qwen-code", null,
                        "ACTIVE", "boot-old", null, 0, 0, 1, 1, null, 1));
        HarnessHttpFailure refused = mock(HarnessHttpFailure.class);
        when(refused.getStatusCode()).thenReturn(409);
        when(refused.getErrorCode())
                .thenReturn("hosted_turn_recovery_required");
        when(refused.getBodyField("reason")).thenReturn("takeover_unrecovered");
        when(harness.recoverManagedRuntime("tenant", "session", false))
                .thenThrow(refused);
        HarnessCoordinator coordinator = new HarnessCoordinator(store,
                harness, new HarnessEventProjector(), runtimeWarmer,
                directExecutor(), Clock.systemUTC(),
                new ManagedAgentProperties());
        try {
            coordinator.dispatch("tenant", "session", "turn");
        } finally {
            coordinator.close();
        }
        verify(store).markTurnRecoveryBlocked(eq("tenant"), eq("session"),
                eq("turn"), anyString(),
                eq(AgentStateStore.WORKFLOW_RECOVERY_BLOCKED),
                anyString());
        verify(store, never()).failTurn(anyString(), anyString(),
                anyString(), anyString(), anyString(), anyString());
        verify(store, never()).scheduleTurnRetry(anyString(), anyString(),
                anyString(), anyString(), anyLong(), anyBoolean());
    }

    // The same coded refusal with a transient reason (a restore read
    // hiccup, not a lost generation) is NOT evidence the workflow cannot
    // be observed — a completed result may already sit journaled behind
    // it. The Turn keeps retrying instead of parking blocked (P1 review
    // finding on #14461: keep transient restore errors out of the
    // workflow-loss verdict).
    // 同じ拒否コードでも、理由が復元時の一時的な読み取り障害なら、世代喪失やワークフローを観測できない
    // ことの証拠にはならない。その先のジャーナルには完了結果が既にあるかもしれない。blocked で保留せず
    // 再試行する（#14461 の P1 指摘。一時的な復元エラーをワークフロー喪失の判定から除く）。
    @Test
    void retriesAWorkflowTurnWhenTheTakeoverRefusalIsTransient() {
        AgentStateStore store = mock(AgentStateStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
        when(runtimeWarmer.isEnabled()).thenReturn(false);
        TurnRecord claimed = new TurnRecord("tenant", "session", "turn",
                "prompt",
                List.of(Map.of("type", "workflow_launch", "script",
                        "return 1;")),
                "sha256:" + "a".repeat(64), "RUNNING", true, "epoch-old", 1L,
                "previous-owner", Long.MAX_VALUE, 0, 0, 0, null, null, null,
                1, 1, null, 1);
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn"),
                anyString(), any(Duration.class)))
                .thenReturn(Optional.of(claimed));
        when(store.requireSession("tenant", "session")).thenReturn(
                new SessionRecord("tenant", "session", "qwen-code", null,
                        "ACTIVE", "boot-old", null, 0, 0, 1, 1, null, 1));
        when(store.findTurn("tenant", "session", "turn"))
                .thenReturn(Optional.of(claimed));
        HarnessHttpFailure refused = mock(HarnessHttpFailure.class);
        when(refused.getStatusCode()).thenReturn(409);
        when(refused.getErrorCode())
                .thenReturn("hosted_turn_recovery_required");
        when(refused.getBodyField("reason"))
                .thenReturn("restore_verification_failed");
        when(harness.recoverManagedRuntime("tenant", "session", false))
                .thenThrow(refused);
        HarnessCoordinator coordinator = new HarnessCoordinator(store,
                harness, new HarnessEventProjector(), runtimeWarmer,
                directExecutor(), Clock.systemUTC(),
                new ManagedAgentProperties());
        try {
            coordinator.dispatch("tenant", "session", "turn");
        } finally {
            coordinator.close();
        }
        // The transient refusal retries — the Turn is never parked
        // blocked and never settled as if observed.
        // 一時的な拒否では再試行し、ターンを blocked として保留することも、結果を観測したかのように確定
        // することもない。
        verify(store, never()).markTurnRecoveryBlocked(anyString(),
                anyString(), anyString(), anyString(), anyString(),
                anyString());
        verify(store, never()).failTurn(anyString(), anyString(),
                anyString(), anyString(), anyString(), anyString());
        verify(store).scheduleTurnRetry(eq("tenant"), eq("session"),
                eq("turn"), anyString(), anyLong(), anyBoolean());
    }

    // A CANCELLING workflow Turn whose takeover load declines keeps the
    // cancel's bounded path: the block sites never write the mark for it
    // — the mark cannot park a CANCELLING row (findDispatchable re-admits
    // it by design), so writing it would re-open the claim-refuse-release
    // spin this fix exists to close (P1 review finding on #14461).
    // CANCELLING のワークフローターンで引き継ぎの読み込みを拒否された場合は、回数に上限のある
    // キャンセル経路を維持し、ブロック用の印を書かない。findDispatchable は設計上この状態を再受付する
    // ため、印では行を保留できない。書き込むと今回解消する取得・拒否・解放の繰り返しが再発する
    // （#14461 の P1 指摘）。
    @ParameterizedTest
    @org.junit.jupiter.params.provider.NullSource
    @ValueSource(strings = AgentStateStore.HARNESS_RECOVERY_BLOCKED)
    void aCancellingWorkflowTurnKeepsItsBoundedPathWhenTheTakeoverDeclines(String recoveryCode) {
        AgentStateStore store = mock(AgentStateStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
        when(runtimeWarmer.isEnabled()).thenReturn(false);
        TurnRecord claimed = new TurnRecord("tenant", "session", "turn",
                "prompt",
                List.of(Map.of("type", "workflow_launch", "script",
                        "return 1;")),
                "sha256:" + "a".repeat(64), "CANCELLING", true, "epoch-old",
                1L, "previous-owner", Long.MAX_VALUE, 0, 0, 0, null, recoveryCode,
                null, 1, 1, null, 1);
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn"),
                anyString(), any(Duration.class)))
                .thenReturn(Optional.of(claimed));
        when(store.requireSession("tenant", "session")).thenReturn(
                new SessionRecord("tenant", "session", "qwen-code", null,
                        "ACTIVE", "boot-old", null, 0, 0, 1, 1, null, 1));
        when(harness.recoverManagedRuntime("tenant", "session", true))
                .thenThrow(new HostedHarnessRecoveryDeclinedException(
                        "model_start"));
        when(store.findTurn("tenant", "session", "turn"))
                .thenReturn(Optional.of(claimed));
        HarnessCoordinator coordinator = new HarnessCoordinator(store,
                harness, new HarnessEventProjector(), runtimeWarmer,
                directExecutor(), Clock.systemUTC(),
                new ManagedAgentProperties());
        try {
            coordinator.dispatch("tenant", "session", "turn");
        } finally {
            coordinator.close();
        }
        verify(harness).recoverManagedRuntime("tenant", "session", true);
        verify(harness, never()).observeStream(anyString(), anyString(), anyString(), anyLong(), anyString());
        // The cancel keeps its bounded retry path — the mark that cannot
        // park a CANCELLING row is never written, and no terminal is forged.
        // キャンセルは上限付きの再試行を続ける。CANCELLING 行を保留できない印は書かず、終端状態を見込み
        // で作らない。
        verify(store, never()).markTurnRecoveryBlocked(anyString(),
                anyString(), anyString(), anyString(), anyString(),
                anyString());
        verify(store, never()).failTurn(anyString(), anyString(),
                anyString(), anyString(), anyString(), anyString());
        verify(store).scheduleTurnRetry(eq("tenant"), eq("session"),
                eq("turn"), anyString(), anyLong(), eq(true));
    }

    // The same guard on the coded 409 arm: a CANCELLING workflow Turn
    // keeps its bounded retry, never the mark.
    // コード付き 409 の分岐にも同じ条件を適用する。CANCELLING のワークフローターンは上限付きで再試行
    // し、印は書かない。
    @Test
    void aCancellingWorkflowTurnKeepsItsBoundedPathWhenTheTakeoverRefuses() {
        AgentStateStore store = mock(AgentStateStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
        when(runtimeWarmer.isEnabled()).thenReturn(false);
        TurnRecord claimed = new TurnRecord("tenant", "session", "turn",
                "prompt",
                List.of(Map.of("type", "workflow_launch", "script",
                        "return 1;")),
                "sha256:" + "a".repeat(64), "CANCELLING", true, "epoch-old",
                1L, "previous-owner", Long.MAX_VALUE, 0, 0, 0, null, null,
                null, 1, 1, null, 1);
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn"),
                anyString(), any(Duration.class)))
                .thenReturn(Optional.of(claimed));
        when(store.requireSession("tenant", "session")).thenReturn(
                new SessionRecord("tenant", "session", "qwen-code", null,
                        "ACTIVE", "boot-old", null, 0, 0, 1, 1, null, 1));
        HarnessHttpFailure refused = mock(HarnessHttpFailure.class);
        when(refused.getStatusCode()).thenReturn(409);
        when(refused.getErrorCode())
                .thenReturn("hosted_turn_recovery_required");
        when(refused.getBodyField("reason")).thenReturn("takeover_unrecovered");
        when(harness.recoverManagedRuntime("tenant", "session", true))
                .thenThrow(refused);
        when(store.findTurn("tenant", "session", "turn"))
                .thenReturn(Optional.of(claimed));
        HarnessCoordinator coordinator = new HarnessCoordinator(store,
                harness, new HarnessEventProjector(), runtimeWarmer,
                directExecutor(), Clock.systemUTC(),
                new ManagedAgentProperties());
        try {
            coordinator.dispatch("tenant", "session", "turn");
        } finally {
            coordinator.close();
        }
        verify(store, never()).markTurnRecoveryBlocked(anyString(),
                anyString(), anyString(), anyString(), anyString(),
                anyString());
        verify(store).scheduleTurnRetry(eq("tenant"), eq("session"),
                eq("turn"), anyString(), anyLong(), anyBoolean());
    }

    // A mark lost to its lease CAS still ends the drive, but never
    // silently: the lost durable guard leaves a searchable warning (review
    // finding on #14461).
    // リースの CAS に失敗し印を永続化できなくても、処理はそこで終える。保護用の印が失われたことを後
    // から検索できる警告に残す（#14461 のレビュー指摘）。
    @Test
    void warnsWhenTheRecoveryBlockedMarkIsLostToALeaseCas() {
        ch.qos.logback.classic.Logger coordinatorLog =
                (ch.qos.logback.classic.Logger) LoggerFactory.getLogger(
                        HarnessCoordinator.class);
        ListAppender<ILoggingEvent> logged = new ListAppender<>();
        logged.start();
        coordinatorLog.addAppender(logged);
        try {
            AgentStateStore store = mock(AgentStateStore.class);
            HarnessConnector harness = mock(HarnessConnector.class);
            RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
            when(runtimeWarmer.isEnabled()).thenReturn(false);
            TurnRecord claimed = new TurnRecord("tenant", "session", "turn",
                    "prompt",
                    List.of(Map.of("type", "workflow_launch", "script",
                            "return 1;")),
                    "sha256:" + "a".repeat(64), "RUNNING", true, "epoch-old",
                    1L, "previous-owner", Long.MAX_VALUE, 0, 0, 0, null,
                    null, null, 1, 1, null, 1);
            when(store.claimTurn(eq("tenant"), eq("session"), eq("turn"),
                    anyString(), any(Duration.class)))
                    .thenReturn(Optional.of(claimed));
            when(store.requireSession("tenant", "session")).thenReturn(
                    new SessionRecord("tenant", "session", "qwen-code", null,
                            "ACTIVE", "boot-old", null, 0, 0, 1, 1, null,
                            1));
            HarnessRuntimeRecovery recovery =
                    mock(HarnessRuntimeRecovery.class);
            when(harness.recoverManagedRuntime("tenant", "session", false))
                    .thenReturn(new Attachment("boot-new", recovery, 1L,
                            "epoch-new"));
            // The lease lapsed between the attach and the mark: the fenced
            // CAS misses.
            // 接続と印の書き込みの間にリースが失効したため、フェンス付き CAS は成立しない。
            when(store.markTurnRecoveryBlocked(anyString(), anyString(),
                    anyString(), anyString(), anyString(), anyString()))
                    .thenReturn(false);
            HarnessCoordinator coordinator = new HarnessCoordinator(store,
                    harness, new HarnessEventProjector(), runtimeWarmer,
                    directExecutor(), Clock.systemUTC(),
                    new ManagedAgentProperties());
            try {
                coordinator.dispatch("tenant", "session", "turn");
            } finally {
                coordinator.close();
            }
            verify(store).markTurnRecoveryBlocked(eq("tenant"),
                    eq("session"), eq("turn"), anyString(),
                    eq(AgentStateStore.WORKFLOW_RECOVERY_BLOCKED),
                    anyString());
            assertThat(logged.list).anySatisfy(event -> {
                assertThat(event.getLevel()).isEqualTo(Level.WARN);
                assertThat(event.getFormattedMessage())
                        .contains("recovery-blocked mark lost");
            });
        } finally {
            coordinatorLog.detachAppender(logged);
        }
    }

    // Once refused, the durable mark ends every later re-claim before any
    // attach: the scan stays a cheap claim-skip-release until the child
    // Session's close settles the Turn.
    // 一度拒否された後は、永続化した印により、以降は操作権を取り直しても接続前に処理を終える。
    // 子セッションの終了でターンが確定するまで、走査では取得・スキップ・解放だけを行う。
    @Test
    void aMarkedWorkflowTurnEndsItsDriveBeforeAnyAttach() {
        String errorCode = AgentStateStore.WORKFLOW_RECOVERY_BLOCKED;
        AgentStateStore store = mock(AgentStateStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
        when(runtimeWarmer.isEnabled()).thenReturn(false);
        TurnRecord claimed = new TurnRecord("tenant", "session", "turn",
                "prompt",
                List.of(Map.of("type", "workflow_launch", "script", "return 1;")),
                "sha256:" + "a".repeat(64), "RUNNING", true, "epoch-old", 1L,
                "previous-owner", Long.MAX_VALUE, 0, 0, 0, null,
                errorCode,
                "The Harness generation running this workflow was lost.",
                1, 1, null, 1);
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn"),
                anyString(), any(Duration.class)))
                .thenReturn(Optional.of(claimed));
        when(store.requireSession("tenant", "session")).thenReturn(
                new SessionRecord("tenant", "session", "qwen-code", null,
                        "ACTIVE", "boot-old", null, 0, 0, 1, 1, null, 1));
        HarnessCoordinator coordinator = new HarnessCoordinator(store,
                harness, new HarnessEventProjector(), runtimeWarmer,
                directExecutor(), Clock.systemUTC(),
                new ManagedAgentProperties());
        try {
            coordinator.dispatch("tenant", "session", "turn");
        } finally {
            coordinator.close();
        }
        verifyNoInteractions(harness);
        verify(store, never()).markTurnRecoveryBlocked(anyString(),
                anyString(), anyString(), anyString(), anyString(),
                anyString());
        verify(store, never()).failTurn(anyString(), anyString(),
                anyString(), anyString(), anyString(), anyString());
    }

    // 【補足】HARNESS_RECOVERY_BLOCKED（Harness 側の復旧待ち）で保留中のターンを拾い直したとき、コーディネーターは
    // 元の実行を「観察するだけ」（pullHolderBoot と observeStream のみ。submit や cancel はしない）であることを検証する。
    // mode ごとの期待:
    //   - terminal: ストリームに完了イベントが届く → recordHarnessEvents で終端イベントを 1 件記録して決着
    //   - それ以外（まだブロック中・ストリーム取得不可・epoch 変化・CAS 競合負け・トランスポート障害）
    //     → markTurnRecoveryBlocked で保留状態を維持し、イベント記録も失敗も再試行もしない
    // 二重実行や誤った失敗確定を避けるため、確証が得られるまで保留し続ける設計。
    @ParameterizedTest
    @ValueSource(strings = {"blocked", "terminal", "unavailable", "epoch-changed", "park-cas-lost", "transport-error"})
    void aHarnessParkOnlyObservesTheOriginalExecution(String mode) {
        AgentStateStore store = boundCancellingStore();
        TurnRecord parked = new TurnRecord("tenant", "session", "turn", "prompt",
                List.of(Map.of("type", "text", "text", "recover")),
                "sha256:" + "a".repeat(64), "RUNNING", true, "epoch", 1L,
                "previous-owner", Long.MAX_VALUE, 0, 0, 0, null,
                AgentStateStore.HARNESS_RECOVERY_BLOCKED, "Awaiting journal", 1, 1, null, 1);
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn"),
                anyString(), any(Duration.class))).thenReturn(Optional.of(parked));
        when(store.markTurnRecoveryBlocked(anyString(), anyString(), anyString(),
                anyString(), anyString(), anyString())).thenReturn(true);
        HarnessConnector harness = mock(HarnessConnector.class);
        SourceStream stream = mock(SourceStream.class);
        when(stream.eventEpoch()).thenReturn("epoch-changed".equals(mode) ? "other" : "epoch");
        when(stream.recoveryBlocked(1)).thenReturn("blocked".equals(mode));
        if ("park-cas-lost".equals(mode)) {
            when(stream.recoveryBlocked(1)).thenThrow(new IllegalStateException("journal unavailable"));
            when(store.markTurnRecoveryBlocked(anyString(), anyString(), anyString(),
                    anyString(), anyString(), anyString())).thenReturn(false);
        } else if ("transport-error".equals(mode)) {
            when(stream.recoveryBlocked(1)).thenThrow(mock(HarnessTransportFailure.class));
        }
        when(stream.next()).thenReturn(new SourceEvent(2L, "turn_complete",
                Map.of("stopReason", "end_turn"), "prompt", Map.of()), null);
        if ("unavailable".equals(mode)) {
            when(harness.observeStream("tenant", "session", "boot", 1, "epoch"))
                    .thenThrow(new IllegalStateException("journal unavailable"));
        } else {
            when(harness.observeStream("tenant", "session", "boot", 1, "epoch")).thenReturn(stream);
        }
        HarnessCoordinator coordinator = new HarnessCoordinator(store, harness,
                new HarnessEventProjector(), mock(RuntimeWarmer.class), directExecutor(),
                Clock.systemUTC(), new ManagedAgentProperties());
        try {
            coordinator.dispatch("tenant", "session", "turn");
        } finally {
            coordinator.close();
        }
        verify(harness).pullHolderBoot("tenant", "session");
        verify(harness).observeStream("tenant", "session", "boot", 1, "epoch");
        verifyNoMoreInteractions(harness);
        if ("terminal".equals(mode)) {
            verify(store).recordHarnessEvents(eq("tenant"), eq("session"), eq("turn"),
                    anyString(), eq("epoch"), argThat(events -> events.size() == 1
                            && events.get(0).sourceId() == 2 && events.get(0).projection().terminal()));
            verify(store, never()).markTurnRecoveryBlocked(anyString(), anyString(), anyString(),
                    anyString(), anyString(), anyString());
        } else {
            verify(store).markTurnRecoveryBlocked(eq("tenant"), eq("session"), eq("turn"),
                    anyString(), eq(AgentStateStore.HARNESS_RECOVERY_BLOCKED), anyString());
            verify(store, never()).recordHarnessEvents(anyString(), anyString(), anyString(),
                    anyString(), anyString(), anyList());
        }
        verify(store, never()).failTurn(anyString(), anyString(), anyString(),
                anyString(), anyString(), anyString());
        verify(store, never()).scheduleTurnRetry(anyString(), anyString(), anyString(),
                anyString(), anyLong(), anyBoolean());
    }

    // `managed_session_writer_conflict` is the only wait that ends on its
    // own when the fenced predecessor's lease lapses, so a bound Session's
    // recovery attach escapes the pre-admission budget on that code.
    // フェンスで止めた先行者のリースが切れれば自然解消する待機は managed_session_writer_conflict
    // だけである。このコードに限り、接続済みセッションの復旧接続は受付前の上限を免除される。
    @Test
    void boundSessionEscapesRetryBudgetOnWriterConflict409() {
        AgentStateStore store = mock(AgentStateStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
        when(runtimeWarmer.isEnabled()).thenReturn(false);
        TurnRecord claimed = turn("tenant", "session", "turn", "prompt",
                null, 0, "RUNNING", false, 5);
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn"),
                anyString(), any(Duration.class)))
                .thenReturn(Optional.of(claimed));
        when(store.requireSession("tenant", "session")).thenReturn(
                new SessionRecord("tenant", "session", "qwen-code", null,
                        "ACTIVE", "boot-old", null, 0, 0, 1, 1, null, 1));
        HarnessHttpFailure conflict = mock(HarnessHttpFailure.class);
        when(conflict.getStatusCode()).thenReturn(409);
        when(conflict.getErrorCode())
                .thenReturn("managed_session_writer_conflict");
        when(harness.recoverManagedRuntime("tenant", "session", false))
                .thenThrow(conflict);
        HarnessCoordinator coordinator = new HarnessCoordinator(store, harness,
                new HarnessEventProjector(), runtimeWarmer,
                directExecutor(), Clock.systemUTC(),
                new ManagedAgentProperties());
        try {
            coordinator.dispatch("tenant", "session", "turn");
        } finally {
            coordinator.close();
        }
        verify(store).scheduleTurnRetry(eq("tenant"), eq("session"),
                eq("turn"), anyString(), anyLong(), eq(true));
        verify(store, never()).failTurn(anyString(), anyString(),
                anyString(), anyString(), anyString(), anyString());
    }

    // The exemption is keyed on the lease's own wire code only: a durable
    // refusal arriving as hosted_turn_recovery_required is NOT a
    // lease-shaped wait, so it meets the pre-admission budget like every
    // other body shape — exempting it wedged these Turns.
    // 例外は通信上のリース固有コードだけで判定する。hosted_turn_recovery_required で届く永続的な拒否は
    // リース待ちではないため、ほかの応答形式と同じ受付前の上限を適用する。これを例外にしたときは該当
    // ターンが進まなくなった。
    @Test
    void durableRecoveryRequired409MeetsRetryBudget() {
        AgentStateStore store = mock(AgentStateStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
        when(runtimeWarmer.isEnabled()).thenReturn(false);
        TurnRecord claimed = turn("tenant", "session", "turn", "prompt",
                null, 0, "RUNNING", false, 5);
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn"),
                anyString(), any(Duration.class)))
                .thenReturn(Optional.of(claimed));
        when(store.requireSession("tenant", "session")).thenReturn(
                new SessionRecord("tenant", "session", "qwen-code", null,
                        "ACTIVE", "boot-old", null, 0, 0, 1, 1, null, 1));
        HarnessHttpFailure durable = mock(HarnessHttpFailure.class);
        when(durable.getStatusCode()).thenReturn(409);
        when(durable.getErrorCode())
                .thenReturn("hosted_turn_recovery_required");
        when(harness.recoverManagedRuntime("tenant", "session", false))
                .thenThrow(durable);
        HarnessCoordinator coordinator = new HarnessCoordinator(store, harness,
                new HarnessEventProjector(), runtimeWarmer,
                directExecutor(), Clock.systemUTC(),
                new ManagedAgentProperties());
        try {
            coordinator.dispatch("tenant", "session", "turn");
        } finally {
            coordinator.close();
        }
        verify(store).failTurn(eq("tenant"), eq("session"), eq("turn"),
                anyString(), eq("hosted_harness_unavailable"), anyString());
        verify(store, never()).scheduleTurnRetry(anyString(), anyString(),
                anyString(), anyString(), anyLong(), anyBoolean());
    }

    // The transient-window code clears under the daemon's own wake pump:
    // a Turn whose wait already spent the whole budget on it survives a
    // wake park behind the window refusal, exactly because the durable
    // meaning stayed behind on the old code.
    // 一時的な待機期間を示すコードは、デーモン自身の起床処理が解消する。このコードで既に回数上限まで待
    // っていても、拒否が続く間に再び起床待ちになっただけではターンを終了しない。永続的な拒否の意味は旧
    // コードに残っているためである。
    @Test
    void transientRecoveryWindow409SurvivesASpentRetryBudget() {
        AgentStateStore store = mock(AgentStateStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
        when(runtimeWarmer.isEnabled()).thenReturn(false);
        TurnRecord claimed = turn("tenant", "session", "turn", "prompt",
                null, 0, "RUNNING", false, 5);
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn"),
                anyString(), any(Duration.class)))
                .thenReturn(Optional.of(claimed));
        when(store.requireSession("tenant", "session")).thenReturn(
                new SessionRecord("tenant", "session", "qwen-code", null,
                        "ACTIVE", "boot-old", null, 0, 0, 1, 1, null, 1));
        when(harness.recoverManagedRuntime("tenant", "session", false))
                .thenReturn(new Attachment("boot-new", null, 4L,
                        "epoch-new"));
        when(store.bindHarness(anyString(), anyString(), anyString(),
                anyString(), anyString())).thenReturn(true);
        when(store.findTurn("tenant", "session", "turn"))
                .thenReturn(Optional.of(claimed));
        HarnessHttpFailure window = mock(HarnessHttpFailure.class);
        when(window.getStatusCode()).thenReturn(409);
        when(window.getErrorCode())
                .thenReturn("hosted_turn_recovery_in_progress");
        when(harness.submit(eq("tenant"), eq("session"), anyString(),
                any(), anyString())).thenThrow(window);
        HarnessCoordinator coordinator = new HarnessCoordinator(store, harness,
                new HarnessEventProjector(), runtimeWarmer,
                directExecutor(), Clock.systemUTC(),
                new ManagedAgentProperties());
        try {
            coordinator.dispatch("tenant", "session", "turn");
        } finally {
            coordinator.close();
        }
        verify(store).scheduleTurnRetry(eq("tenant"), eq("session"),
                eq("turn"), anyString(), anyLong(), eq(true));
        verify(store, never()).failTurn(anyString(), anyString(),
                anyString(), anyString(), anyString(), anyString());
    }

    // A codeless error body must never take the contains() NPE hostage:
    // getErrorCode() is null by contract, and the Turn meets the budget
    // instead of dying in a claim/NPE/release loop with no terminal state.
    // コードのないエラーでは契約上 getErrorCode() が null になる。contains() で NPE にせず回数上限を
    // 適用し、取得・NPE・解放を繰り返して終端状態に届かないのを防ぐ。
    @Test
    void codeless503MeetsRetryBudgetWithoutNpe() {
        AgentStateStore store = mock(AgentStateStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
        when(runtimeWarmer.isEnabled()).thenReturn(false);
        TurnRecord claimed = turn("tenant", "session", "turn", "prompt",
                null, 0, "RUNNING", false, 5);
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn"),
                anyString(), any(Duration.class)))
                .thenReturn(Optional.of(claimed));
        when(store.requireSession("tenant", "session")).thenReturn(
                new SessionRecord("tenant", "session", "qwen-code", null,
                        "ACTIVE", "boot-old", null, 0, 0, 1, 1, null, 1));
        HarnessHttpFailure badGateway = mock(HarnessHttpFailure.class);
        when(badGateway.getStatusCode()).thenReturn(503);
        when(badGateway.getErrorCode()).thenReturn(null);
        when(harness.recoverManagedRuntime("tenant", "session", false))
                .thenThrow(badGateway);
        HarnessCoordinator coordinator = new HarnessCoordinator(store, harness,
                new HarnessEventProjector(), runtimeWarmer,
                directExecutor(), Clock.systemUTC(),
                new ManagedAgentProperties());
        try {
            coordinator.dispatch("tenant", "session", "turn");
        } finally {
            coordinator.close();
        }
        verify(store).failTurn(eq("tenant"), eq("session"), eq("turn"),
                anyString(), eq("hosted_harness_unavailable"), anyString());
        verify(store, never()).scheduleTurnRetry(anyString(), anyString(),
                anyString(), anyString(), anyLong(), anyBoolean());
    }

    // An approval wait is bounded by the approval timeout, never by a
    // durable verdict: a decline with this reason stays retriable — the
    // Turn must not die while the Action is still requested. 10 is exactly
    // the spent post-admission budget and 42 is far past it: no constant
    // retry budget tracks the 1s-to-24h operator-settable approval timeout,
    // so the wait is exempt (review R3-9).
    // 承認待ちを制限するのは承認タイムアウトであり、永続的な拒否ではない。この理由による拒否は再試行
    // でき、アクションが要求中のうちにターンを終えてはならない。10は受付後の上限を使い切った値で、
    // 42はそれを大きく超える。運用者が1秒から24時間の範囲で設定できる承認タイムアウトは固定の再試行
    // 回数では表せないため、この待機は例外とする（レビュー R3-9）。
    @ParameterizedTest(name = "retryCount = {0}")
    @ValueSource(ints = {5, 10, 42})
    void awaitActionDeclineStaysRetriableWhileActionRequested(
            int retryCount) {
        AgentStateStore store = mock(AgentStateStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
        when(runtimeWarmer.isEnabled()).thenReturn(false);
        // submissionAttempted = true: the wait the retry beats the human
        // over happens after admission, where the budget is bypassed.
        // submissionAttempted = true。再試行の期限が人の応答より先に来得るこの待機は受付後に生じ、
        // 回数上限を免除される。
        TurnRecord claimed = turn("tenant", "session", "turn", "prompt",
                "epoch-1", 3, "RUNNING", true, retryCount);
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn"),
                anyString(), any(Duration.class)))
                .thenReturn(Optional.of(claimed));
        when(store.requireSession("tenant", "session")).thenReturn(
                new SessionRecord("tenant", "session", "qwen-code", null,
                        "ACTIVE", "boot-old", null, 0, 0, 1, 1, null, 1));
        // Keep the terminal path's reconcile observable: without the
        // exemption the post-admission budget arm cancels through the bound
        // Harness before recording the terminal failure.
        // 終了経路の照合を観測できるようにする。例外がなければ、受付後の上限の分岐で、最終失敗を記録する
        // 前に接続先の Harness を通じてキャンセルする。
        when(store.bindHarness(eq("tenant"), eq("session"), eq("turn"),
                anyString(), eq("boot-old"))).thenReturn(true);
        when(harness.recoverManagedRuntime("tenant", "session", false))
                .thenThrow(new HostedHarnessRecoveryDeclinedException(
                        "await_action"));
        HarnessCoordinator coordinator = new HarnessCoordinator(store, harness,
                new HarnessEventProjector(), runtimeWarmer,
                directExecutor(), Clock.systemUTC(),
                new ManagedAgentProperties());
        try {
            coordinator.dispatch("tenant", "session", "turn");
        } finally {
            coordinator.close();
        }
        verify(store).scheduleTurnRetry(eq("tenant"), eq("session"),
                eq("turn"), anyString(), anyLong(), eq(true));
        verify(store, never()).failTurn(anyString(), anyString(),
                anyString(), anyString(), anyString(), anyString());
        verify(harness, never()).cancel(anyString(), anyString());
    }

    // The daemon now answers a cancellation-only takeover plain when the
    // parked Turn needs no Runtime bookkeeping: declining would have
    // written the user's CANCEL as a harness failure (R5-36).
    // 保留中のターンで Runtime の記録更新が不要なら、デーモンはキャンセル限定の引き継ぎに通常の接続
    // 結果を返すようになった。拒否を返すとユーザーの CANCEL が Harness 障害として記録されていた
    // （R5-36）。
    @Test
    void cancellingTurnWithPlainRecoverCancelsNotFails() {
        String promptId = "11111111-1111-4111-8111-111111111111";
        AgentStateStore store = mock(AgentStateStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
        when(runtimeWarmer.isEnabled()).thenReturn(false);
        TurnRecord claimed = turn("tenant", "session", "turn", promptId,
                "epoch-old", 4, "CANCELLING");
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn"),
                anyString(), any(Duration.class)))
                .thenReturn(Optional.of(claimed));
        when(store.requireSession("tenant", "session")).thenReturn(
                new SessionRecord("tenant", "session", "qwen-code", null,
                        "ACTIVE", "boot-old", null, 0, 0, 1, 1, null, 1));
        // Inapplicable on the wire: a plain Attachment with no recovery —
        // and bindHarness deliberately UNFALSE: the real store denies the
        // CAS on boot-old != boot-new, which is exactly the wedge R4a
        // reported (generation_mismatch was stamped while the cancel was
        // never issued). The cancel arm must not ask for a bind at all.
        // 通信形式上は復旧情報のない通常の Attachment で、この判定は適用できない。bindHarness は意図的に
        // 成功させない。本物のストアは boot-old と boot-new が異なる CAS を拒否する。これは R4a
        // で報告された、キャンセルを送らないまま generation_mismatch を記録する停止状態そのものである。
        // キャンセルの分岐からバインドを要求してはならない。
        when(harness.recoverManagedRuntime("tenant", "session", true))
                .thenReturn(new Attachment("boot-new", null, 4L,
                        "epoch-old"));
        when(store.findTurn("tenant", "session", "turn"))
                .thenReturn(Optional.of(claimed));
        when(harness.stream("tenant", "session", 4, "epoch-old"))
                .thenReturn(cancelledStream(promptId));
        HarnessCoordinator coordinator = new HarnessCoordinator(store, harness,
                new HarnessEventProjector(), runtimeWarmer,
                directExecutor(), Clock.systemUTC(),
                new ManagedAgentProperties());
        try {
            coordinator.dispatch("tenant", "session", "turn");
        } finally {
            coordinator.close();
        }
        verify(harness).cancel("tenant", "session");
        verify(harness, times(1)).cancel(anyString(), anyString());
        verify(harness, never()).cancelManagedRuntime(anyString(),
                anyString(), anyString(), anyString(), anyString());
        verify(store, never()).bindHarness(anyString(), anyString(),
                anyString(), anyString(), anyString());
        verify(store, never()).withdrawSubmissionAttempted(anyString(),
                anyString(), anyString(), anyString());
        verify(store, never()).failTurn(anyString(), anyString(),
                anyString(), anyString(), anyString(),
                eq("managed_runtime_recovery_blocked"));
        verify(store, never()).failTurn(anyString(), anyString(),
                anyString(), anyString(), anyString(),
                eq("hosted_harness_generation_mismatch"));
    }

    // An epoch-posted Turn landing on a plain attach has nothing to rebind
    // through — and bindHarness provably refuses that shape. Moving the
    // Session's generation first with its own CAS is the only adoption
    // that does not false-terminal the Turn (R8-1).
    // epoch を送信済みのターンが通常の接続に到達しても再バインドに使えるものはなく、この形では
    // bindHarness が確実に拒否される。ターンを誤って終了せずに引き継ぐには、セッション自身の CAS
    // で先に世代を移す必要がある（R8-1）。
    @Test
    void plainAttachAfterAdoptionRebindsBeforeItSubmits() {
        AgentStateStore store = mock(AgentStateStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
        when(runtimeWarmer.isEnabled()).thenReturn(false);
        TurnRecord claimed = turn("tenant", "session", "turn", "prompt",
                "epoch-old", 3, "RUNNING", true, 5);
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn"),
                anyString(), any(Duration.class)))
                .thenReturn(Optional.of(claimed));
        SessionRecord bound = new SessionRecord("tenant", "session",
                "qwen-code", null, "ACTIVE", "boot-old", null, 0, 0, 1, 1,
                null, 1);
        when(store.requireSession("tenant", "session")).thenReturn(bound);
        when(harness.recoverManagedRuntime("tenant", "session", false))
                .thenReturn(new Attachment("boot-new", null, 3L,
                        "epoch-old"));
        when(store.bindRecoveredHarness(eq("tenant"), eq("session"),
                eq("turn"), anyString(), eq("boot-old"), eq("boot-new")))
                .thenReturn(true);
        when(store.bindHarness(eq("tenant"), eq("session"), eq("turn"),
                anyString(), eq("boot-new"))).thenReturn(true);
        when(store.findTurn("tenant", "session", "turn"))
                .thenReturn(Optional.of(claimed));
        when(harness.stream("tenant", "session", 3, "epoch-old"))
                .thenReturn(cancelledStream("prompt"));
        HarnessCoordinator coordinator = new HarnessCoordinator(store, harness,
                new HarnessEventProjector(), runtimeWarmer,
                directExecutor(), Clock.systemUTC(),
                new ManagedAgentProperties());
        try {
            coordinator.dispatch("tenant", "session", "turn");
        } finally {
            coordinator.close();
        }
        verify(store).bindRecoveredHarness(eq("tenant"), eq("session"),
                eq("turn"), anyString(), eq("boot-old"), eq("boot-new"));
        verify(store, atLeast(2)).requireSession("tenant", "session");
        verify(store, never()).failTurn(anyString(), anyString(),
                anyString(), anyString(), anyString(),
                eq("hosted_harness_generation_mismatch"));
        verify(harness, never()).cancel(anyString(), anyString());
    }

    // The plain attach minted its own epoch: the follow-up SSE must stream
    // the adopted generation's epoch, not the claimed one (R8-1'). The
    // watermark does NOT ride the migration to the attach's journal tail
    // (lastEventId=5): anything the prior generation committed but never
    // delivered — including this Turn's own turn.settled — would be skipped
    // forever, and nothing left can produce another terminal event (R10-3).
    // The stream opens at the consumed watermark 3 and replays the tail.
    // 通常の接続は独自の epoch を発行する。後続の SSE が読むのは操作権取得時ではなく採用した世代の
    // epoch である（R8-1'）。移行時にウォーターマークを接続先のジャーナル末尾（lastEventId=5）に進め
    // ない。旧世代がコミットし未配送のものには、このターンの turn.settled も含まれ、飛ばすと次の終端
    // イベントを生成できない（R10-3）。消費済みの3から開いて末尾を再生する。
    @Test
    void plainAttachMovesTheStreamEpochToTheAdoptedGeneration() {
        AgentStateStore store = mock(AgentStateStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
        when(runtimeWarmer.isEnabled()).thenReturn(false);
        TurnRecord claimed = turn("tenant", "session", "turn", "prompt",
                "epoch-old", 3, "RUNNING", true, 5);
        TurnRecord adopted = turn("tenant", "session", "turn", "prompt",
                "epoch-new", 3, "RUNNING", true, 5);
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn"),
                anyString(), any(Duration.class)))
                .thenReturn(Optional.of(claimed));
        SessionRecord bound = new SessionRecord("tenant", "session",
                "qwen-code", null, "ACTIVE", "boot-old", null, 0, 0, 1, 1,
                null, 1);
        when(store.requireSession("tenant", "session")).thenReturn(bound);
        when(harness.recoverManagedRuntime("tenant", "session", false))
                .thenReturn(new Attachment("boot-new", null, 5L,
                        "epoch-new"));
        when(store.bindRecoveredHarness(eq("tenant"), eq("session"),
                eq("turn"), anyString(), eq("boot-old"), eq("boot-new")))
                .thenReturn(true);
        when(store.bindHarness(eq("tenant"), eq("session"), eq("turn"),
                anyString(), eq("boot-new"))).thenReturn(true);
        when(store.findTurn("tenant", "session", "turn"))
                .thenReturn(Optional.of(claimed), Optional.of(adopted),
                        Optional.of(adopted));
        when(harness.stream("tenant", "session", 3, "epoch-new"))
                .thenReturn(cancelledStream("prompt"));
        HarnessCoordinator coordinator = new HarnessCoordinator(store, harness,
                new HarnessEventProjector(), runtimeWarmer,
                directExecutor(), Clock.systemUTC(),
                new ManagedAgentProperties());
        try {
            coordinator.dispatch("tenant", "session", "turn");
        } finally {
            coordinator.close();
        }
        verify(store).recordRecoveryAdmission(eq("tenant"), eq("session"),
                eq("turn"), anyString(), eq("epoch-old"), eq("epoch-old"), eq("epoch-new"),
                eq(3L));
        verify(harness).stream("tenant", "session", 3, "epoch-new");
        verify(store, never()).failTurn(anyString(), anyString(),
                anyString(), anyString(), anyString(), anyString());
    }

    // A CANCELLING Turn under a plain attach cancels at the attach's epoch:
    // the SSE that follows streams the adopted epoch, not the claimed one
    // (R8-1'). The watermark again stays at the consumed 4 rather than
    // jumping to the attach's tail 5, so a committed-but-undelivered
    // turn.settled in the tail still replays (R10-3).
    // 通常の接続で CANCELLING のターンをキャンセルするときはその接続の epoch を使い、後続の SSE
    // も取得時でなく採用した epoch を読む（R8-1'）。ウォーターマークは接続先の末尾5に飛ばさず、
    // 消費済みの4を維持する。これで末尾にコミット済み・未配送の turn.settled があれば再生できる
    // （R10-3）。
    @Test
    void cancelOnAttachStreamsTheAdoptedEpoch() {
        AgentStateStore store = mock(AgentStateStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
        when(runtimeWarmer.isEnabled()).thenReturn(false);
        TurnRecord claimed = turn("tenant", "session", "turn", "prompt",
                "epoch-old", 4, "CANCELLING");
        TurnRecord adopted = turn("tenant", "session", "turn", "prompt",
                "epoch-new", 4, "CANCELLING");
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn"),
                anyString(), any(Duration.class)))
                .thenReturn(Optional.of(claimed));
        when(store.requireSession("tenant", "session")).thenReturn(
                new SessionRecord("tenant", "session", "qwen-code", null,
                        "ACTIVE", "boot-old", null, 0, 0, 1, 1, null, 1));
        when(harness.recoverManagedRuntime("tenant", "session", true))
                .thenReturn(new Attachment("boot-new", null, 5L,
                        "epoch-new"));
        when(store.findTurn("tenant", "session", "turn"))
                .thenReturn(Optional.of(adopted));
        when(harness.stream("tenant", "session", 4, "epoch-new"))
                .thenReturn(cancelledStream("prompt"));
        HarnessCoordinator coordinator = new HarnessCoordinator(store, harness,
                new HarnessEventProjector(), runtimeWarmer,
                directExecutor(), Clock.systemUTC(),
                new ManagedAgentProperties());
        try {
            coordinator.dispatch("tenant", "session", "turn");
        } finally {
            coordinator.close();
        }
        verify(harness).cancel("tenant", "session");
        verify(store).recordRecoveryAdmission(eq("tenant"), eq("session"),
                eq("turn"), anyString(), eq("epoch-old"), isNull(), eq("epoch-new"),
                eq(4L));
        verify(harness).stream("tenant", "session", 4, "epoch-new");
        verify(store, never()).failTurn(anyString(), anyString(),
                anyString(), anyString(), anyString(), anyString());
    }

    // A plain cancel that honestly refuses (no live Turn on the freshly
    // attached Session, the parked Turn's owner died with its generation)
    // is not retried into the same no-op: the arm adopts the attach epoch
    // and streams instead — the replay surfaces the parked Action whose
    // durable resolution a later redispatch settles as the cancel (R10-3).
    // 新しく接続したセッションに実行中のターンがなく、保留中ターンの所有者が世代ごと失われた場合、
    // 通常のキャンセルからの拒否は正しい。同じ無効な要求を繰り返さず、接続先の epoch を採用して
    // ストリームを開く。再生で保留中のアクションが現れ、その永続的な解決を後続の再ディスパッチが
    // キャンセルとして確定する（R10-3）。
    @Test
    void cancelRefusedOnAttachStillStreamsTheAdoptedEpoch() {
        AgentStateStore store = mock(AgentStateStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
        when(runtimeWarmer.isEnabled()).thenReturn(false);
        TurnRecord claimed = turn("tenant", "session", "turn", "prompt",
                "epoch-old", 4, "CANCELLING");
        TurnRecord adopted = turn("tenant", "session", "turn", "prompt",
                "epoch-new", 4, "CANCELLING");
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn"),
                anyString(), any(Duration.class)))
                .thenReturn(Optional.of(claimed));
        when(store.requireSession("tenant", "session")).thenReturn(
                new SessionRecord("tenant", "session", "qwen-code", null,
                        "ACTIVE", "boot-old", null, 0, 0, 1, 1, null, 1));
        when(harness.recoverManagedRuntime("tenant", "session", true))
                .thenReturn(new Attachment("boot-new", null, 5L,
                        "epoch-new"));
        HarnessHttpFailure noLiveTurn = mock(HarnessHttpFailure.class);
        when(noLiveTurn.getStatusCode()).thenReturn(409);
        when(noLiveTurn.getErrorCode())
                .thenReturn("hosted_turn_recovery_required");
        doThrow(noLiveTurn).when(harness).cancel("tenant", "session");
        when(store.findTurn("tenant", "session", "turn"))
                .thenReturn(Optional.of(adopted));
        when(harness.stream("tenant", "session", 4, "epoch-new"))
                .thenReturn(cancelledStream("prompt"));
        HarnessCoordinator coordinator = new HarnessCoordinator(store, harness,
                new HarnessEventProjector(), runtimeWarmer,
                directExecutor(), Clock.systemUTC(),
                new ManagedAgentProperties());
        try {
            coordinator.dispatch("tenant", "session", "turn");
        } finally {
            coordinator.close();
        }
        // Exactly one cancel attempt, no silent re-issue afterwards.
        // キャンセルの試行はちょうど1回で、その後暗黙に送り直すことはない。
        verify(harness, times(1)).cancel("tenant", "session");
        verify(store).recordRecoveryAdmission(eq("tenant"), eq("session"),
                eq("turn"), anyString(), eq("epoch-old"), isNull(), eq("epoch-new"),
                eq(4L));
        verify(harness).stream("tenant", "session", 4, "epoch-new");
        verify(store, never()).failTurn(anyString(), anyString(),
                anyString(), anyString(), anyString(), anyString());
        verify(store, never()).scheduleTurnRetry(anyString(), anyString(),
                anyString(), anyString(), anyLong(), anyBoolean());
    }

    // The admitted-coordination sibling of the arm above: the Turn sits on
    // a live plain attach (an approval died with the old generation), so
    // the plain cancel is the coded refusal — and retrying that same
    // cancel forever settles nothing (the round-9 wedge). The coordinator
    // must send the cancellation takeover load over the same attachment;
    // a plain-settled park (no Runtime recovery to report) needs no
    // admission, and the already-running stream lands the settle.
    // 上と対になる受付済みターンの調整分岐。ターンは有効な通常の接続上にあるが、承認は旧世代とともに失
    // われたため、通常のキャンセルはコード付きで拒否される。同じキャンセルを繰り返しても確定しない（第
    // 9回の停止問題）。同じ接続からキャンセル用の引き継ぎ読み込みを送り、Runtime の復旧を伴わず通常
    // どおり確定した保留なら追加の受付は不要で、動作中のストリームで確定を受け取る。
    @Test
    void cancelRefusedOnAdmittedTurnDrivesTheTakeoverLoad() {
        AgentStateStore store = mock(AgentStateStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
        when(runtimeWarmer.isEnabled()).thenReturn(false);
        TurnRecord cancelling = turn("tenant", "session", "turn", "prompt",
                "epoch-new", 4, "CANCELLING");
        when(store.findTurn("tenant", "session", "turn"))
                .thenReturn(Optional.of(cancelling));
        when(store.requireSession("tenant", "session")).thenReturn(
                new SessionRecord("tenant", "session", "qwen-code", null,
                        "ACTIVE", "boot-new", null, 0, 0, 1, 1, null, 1));
        when(store.bindHarness(eq("tenant"), eq("session"), eq("turn"),
                anyString(), eq("boot-new"))).thenReturn(true);
        HarnessHttpFailure refused = mock(HarnessHttpFailure.class);
        when(refused.getStatusCode()).thenReturn(409);
        when(refused.getErrorCode())
                .thenReturn("hosted_turn_recovery_required");
        doThrow(refused).when(harness).cancel("tenant", "session");
        when(harness.recoverManagedCancellation("tenant", "session"))
                .thenReturn(new Attachment("boot-new", null, 5L,
                        "epoch-new"));
        HarnessCoordinator coordinator = new HarnessCoordinator(store, harness,
                new HarnessEventProjector(), runtimeWarmer,
                directExecutor(), Clock.systemUTC(),
                new ManagedAgentProperties());
        try {
            coordinator.cancel("tenant", "session", "turn");
        } finally {
            coordinator.close();
        }
        // Exactly one plain cancel attempt, then the takeover load — never
        // the same no-op cancel again, and nothing is failed.
        // 通常のキャンセルをちょうど1回試した後、引き継ぎの読み込みを行う。同じ効果のないキャンセルは繰
        // り返さず、失敗として扱うものもない。
        verify(harness, times(1)).cancel("tenant", "session");
        verify(harness).recoverManagedCancellation("tenant", "session");
        verify(harness, never()).cancelManagedRuntime(anyString(),
                anyString(), anyString(), anyString(), anyString());
        verify(store, never()).failTurn(anyString(), anyString(),
                anyString(), anyString(), anyString(), anyString());
    }

    // Same refusal, but the takeover load reports a recovered Runtime
    // park: the cancellation admission for its checkpoint goes out over
    // the same attachment too.
    // 同じ拒否でも、引き継ぎの読み込みで Runtime の保留状態が復元された場合は、そのチェックポイントを
    // キャンセルするための受付も同じ接続を通して送る。
    @Test
    void cancelRefusedOnAdmittedTurnAdmitsTheRecoveredCancel() {
        AgentStateStore store = mock(AgentStateStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
        when(runtimeWarmer.isEnabled()).thenReturn(false);
        TurnRecord cancelling = turn("tenant", "session", "turn", "prompt",
                "epoch-new", 4, "CANCELLING");
        when(store.findTurn("tenant", "session", "turn"))
                .thenReturn(Optional.of(cancelling));
        when(store.requireSession("tenant", "session")).thenReturn(
                new SessionRecord("tenant", "session", "qwen-code", null,
                        "ACTIVE", "boot-new", null, 0, 0, 1, 1, null, 1));
        when(store.bindHarness(eq("tenant"), eq("session"), eq("turn"),
                anyString(), eq("boot-new"))).thenReturn(true);
        HarnessHttpFailure refused = mock(HarnessHttpFailure.class);
        when(refused.getStatusCode()).thenReturn(409);
        when(refused.getErrorCode())
                .thenReturn("hosted_turn_recovery_required");
        doThrow(refused).when(harness).cancel("tenant", "session");
        HarnessRuntimeRecovery recovery = mock(HarnessRuntimeRecovery.class);
        when(recovery.isCancellationReady()).thenReturn(true);
        when(recovery.getCheckpointId()).thenReturn("checkpoint-1");
        when(recovery.getActivationId()).thenReturn("activation-1");
        when(harness.recoverManagedCancellation("tenant", "session"))
                .thenReturn(new Attachment("boot-new", recovery, 5L,
                        "epoch-new"));
        when(harness.cancelManagedRuntime("tenant", "session", "prompt",
                "checkpoint-1", "activation-1"))
                .thenReturn(new Admission(5, "epoch-new"));
        HarnessCoordinator coordinator = new HarnessCoordinator(store, harness,
                new HarnessEventProjector(), runtimeWarmer,
                directExecutor(), Clock.systemUTC(),
                new ManagedAgentProperties());
        try {
            coordinator.cancel("tenant", "session", "turn");
        } finally {
            coordinator.close();
        }
        verify(harness, times(1)).cancel("tenant", "session");
        verify(harness).recoverManagedCancellation("tenant", "session");
        verify(harness).cancelManagedRuntime("tenant", "session", "prompt",
                "checkpoint-1", "activation-1");
        verify(store, never()).failTurn(anyString(), anyString(),
                anyString(), anyString(), anyString(), anyString());
    }

    // The coded refusal paces its takeover loads per Turn:
    // cancelAdmittedTurn reruns on every ~500ms lease-renewal tick, and a
    // wedged requested wait must not pay ~4 requests/s of daemon work for
    // it (the round-10 hot loop). Within the interval only the cheap
    // plain cancel retries; the next paced window forces the load again.
    // コード付きの拒否による引き継ぎ読み込みの間隔をターンごとに制御する。cancelAdmittedTurn
    // はリースを更新する約500msごとに再び動くが、要求中の待機が進まないときにデーモンへ毎秒約4件の作業
    // を発生させてはならない（第10回の過密なループ）。間隔内は軽量な通常キャンセルだけを再試行し、
    // 次の時間枠で再び読み込みを強制する。
    @Test
    void cancelRefusedOnAdmittedTurnPacesTheTakeoverLoads() {
        AgentStateStore store = mock(AgentStateStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
        when(runtimeWarmer.isEnabled()).thenReturn(false);
        java.util.concurrent.atomic.AtomicLong now =
                new java.util.concurrent.atomic.AtomicLong(1_000_000L);
        Clock clock = mock(Clock.class);
        when(clock.millis()).thenAnswer(invocation -> now.get());
        TurnRecord cancelling = turn("tenant", "session", "turn", "prompt",
                "epoch-new", 4, "CANCELLING");
        when(store.findTurn("tenant", "session", "turn"))
                .thenReturn(Optional.of(cancelling));
        when(store.requireSession("tenant", "session")).thenReturn(
                new SessionRecord("tenant", "session", "qwen-code", null,
                        "ACTIVE", "boot-new", null, 0, 0, 1, 1, null, 1));
        when(store.bindHarness(eq("tenant"), eq("session"), eq("turn"),
                anyString(), eq("boot-new"))).thenReturn(true);
        HarnessHttpFailure refused = mock(HarnessHttpFailure.class);
        when(refused.getStatusCode()).thenReturn(409);
        when(refused.getErrorCode())
                .thenReturn("hosted_turn_recovery_required");
        doThrow(refused).when(harness).cancel("tenant", "session");
        when(harness.recoverManagedCancellation("tenant", "session"))
                .thenReturn(new Attachment("boot-new", null, 5L,
                        "epoch-new"));
        HarnessCoordinator coordinator = new HarnessCoordinator(store, harness,
                new HarnessEventProjector(), runtimeWarmer,
                directExecutor(), clock, new ManagedAgentProperties());
        try {
            coordinator.cancel("tenant", "session", "turn");
            // The next ~500ms tick meets the same coded refusal — and
            // pays only the cheap plain cancel for it.
            // 約500ms後の次回も同じコードで拒否されるが、軽量な通常キャンセルだけで済む。
            now.addAndGet(500);
            coordinator.cancel("tenant", "session", "turn");
            // The paced window over, the load is forced once more: a wait
            // that ended meanwhile settles without burning the tick.
            // 待機間隔が過ぎたので再度読み込みを強制する。その間に終了した待機は定期処理を浪費せず確定
            // する。
            now.addAndGet(4_600);
            coordinator.cancel("tenant", "session", "turn");
        } finally {
            coordinator.close();
        }
        verify(harness, times(3)).cancel("tenant", "session");
        verify(harness, times(2)).recoverManagedCancellation("tenant",
                "session");
        verify(store, never()).failTurn(anyString(), anyString(),
                anyString(), anyString(), anyString(), anyString());
    }

    // Only the coded park refusal earns the takeover load: any other
    // cancel failure stays on the lease-renewal retry, so a transient
    // daemon answer never mints one.
    // 引き継ぎ読み込みが必要になるのは保留を示すコード付きの拒否だけ。それ以外のキャンセル失敗はリース
    // 更新時に再試行するため、デーモンの一時的な応答だけで読み込みは発生しない。
    @Test
    void cancelRefusedWithAnyOtherAnswerAwaitsLeaseRenewal() {
        AgentStateStore store = mock(AgentStateStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
        when(runtimeWarmer.isEnabled()).thenReturn(false);
        TurnRecord cancelling = turn("tenant", "session", "turn", "prompt",
                "epoch-new", 4, "CANCELLING");
        when(store.findTurn("tenant", "session", "turn"))
                .thenReturn(Optional.of(cancelling));
        when(store.requireSession("tenant", "session")).thenReturn(
                new SessionRecord("tenant", "session", "qwen-code", null,
                        "ACTIVE", "boot-new", null, 0, 0, 1, 1, null, 1));
        when(store.bindHarness(eq("tenant"), eq("session"), eq("turn"),
                anyString(), eq("boot-new"))).thenReturn(true);
        HarnessHttpFailure refused = mock(HarnessHttpFailure.class);
        when(refused.getStatusCode()).thenReturn(409);
        when(refused.getErrorCode())
                .thenReturn("hosted_prompt_recovery_required");
        doThrow(refused).when(harness).cancel("tenant", "session");
        HarnessCoordinator coordinator = new HarnessCoordinator(store, harness,
                new HarnessEventProjector(), runtimeWarmer,
                directExecutor(), Clock.systemUTC(),
                new ManagedAgentProperties());
        try {
            coordinator.cancel("tenant", "session", "turn");
        } finally {
            coordinator.close();
        }
        verify(harness, times(1)).cancel("tenant", "session");
        verify(harness, never()).recoverManagedCancellation(anyString(),
                anyString());
        verify(store, never()).failTurn(anyString(), anyString(),
                anyString(), anyString(), anyString(), anyString());
    }

    // A lost G1 admission whose 202 never landed leaves the mark without an
    // epoch; the adopted generation's resubmit meets the coded 409. The
    // code proves the daemon durably holds THIS prompt unsettled, so the
    // arm adopts the attach's epoch with the consumed watermark kept and
    // streams — the replay surfaces the parked Turn (R10-4) — instead of
    // re-marking and re-POSTing the identical refusal forever.
    // G1 の受付応答 202 が届かなかった場合、印は残るが epoch はない。採用した世代への再送はコード付き
    // 409 となる。そのコードはまさにこのプロンプトがデーモンに未確定のまま永続化されている証拠なので、
    // 消費済みウォーターマークを維持して接続先の epoch を採用し、ストリームで保留中のターンを再生する
    // （R10-4）。印と同一の POST を際限なく繰り返さない。
    @Test
    void duplicateAdmissionAdoptsTheEpochAndStreamsTheParkedTurn() {
        AgentStateStore store = mock(AgentStateStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
        when(runtimeWarmer.isEnabled()).thenReturn(false);
        TurnRecord claimed = turn("tenant", "session", "turn", "prompt",
                null, 0, "RUNNING", true, 0);
        TurnRecord adopted = turn("tenant", "session", "turn", "prompt",
                "epoch-new", 0, "RUNNING", true, 0);
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn"),
                anyString(), any(Duration.class)))
                .thenReturn(Optional.of(claimed));
        // The Session still carries an EARLIER Turn's epoch: the adoption
        // must expect the Turn's epoch (null — the lost reply) and the
        // Session's epoch (epoch-0) as the two different values they are.
        // セッションが保持しているのは先行ターンの epoch である。引き継ぎ時にはこのターンの epoch（応答
        // 喪失により null）と、セッションの epoch（epoch-0）を別の期待値として扱う必要がある。
        when(store.requireSession("tenant", "session")).thenReturn(
                new SessionRecord("tenant", "session", "qwen-code", null,
                        "ACTIVE", "boot-old", "epoch-0", 0, 0, 1, 1, null,
                        1));
        when(harness.recoverManagedRuntime("tenant", "session", false))
                .thenReturn(new Attachment("boot-new", null, 5L,
                        "epoch-new"));
        when(store.bindHarness(eq("tenant"), eq("session"), eq("turn"),
                anyString(), eq("boot-new"))).thenReturn(false, true);
        when(store.withdrawSubmissionAttempted(eq("tenant"), eq("session"),
                eq("turn"), anyString())).thenReturn(true);
        HarnessHttpFailure duplicate = mock(HarnessHttpFailure.class);
        when(duplicate.getStatusCode()).thenReturn(409);
        when(duplicate.getErrorCode())
                .thenReturn("hosted_prompt_recovery_required");
        when(harness.submit(eq("tenant"), eq("session"), eq("prompt"),
                any(), anyString())).thenThrow(duplicate);
        // Read order: the withdraw arm's post-withdraw recheck, the
        // pre-submit read (still epoch-less — the first generation's lost
        // reply is what this arm bridges), then the post-adoption read.
        // 読み取り順は、取り消し後の再確認、送信前の読み取り（まだ epoch はない。この分岐は初代での応答
        // 喪失を補う）、採用後の読み取りである。
        when(store.findTurn("tenant", "session", "turn"))
                .thenReturn(Optional.of(claimed), Optional.of(claimed),
                        Optional.of(adopted));
        when(harness.stream("tenant", "session", 0, "epoch-new"))
                .thenReturn(cancelledStream("prompt"));
        HarnessCoordinator coordinator = new HarnessCoordinator(store, harness,
                new HarnessEventProjector(), runtimeWarmer,
                directExecutor(), Clock.systemUTC(),
                new ManagedAgentProperties());
        try {
            coordinator.dispatch("tenant", "session", "turn");
        } finally {
            coordinator.close();
        }
        // One withdraw, one submit, no second attempt — then the epoch is
        // adopted from the attach with the consumed watermark (0) kept,
        // and the stream replays the parked Turn's journal.
        // 取り消し1回、送信1回で、2回目の試行はない。その後、消費済みウォーターマーク0を維持して接続先
        // の epoch を採用し、ストリームで保留中のターンのジャーナルを再生する。
        verify(store, times(1)).withdrawSubmissionAttempted(eq("tenant"),
                eq("session"), eq("turn"), anyString());
        verify(harness, times(1)).submit(eq("tenant"), eq("session"),
                eq("prompt"), any(), anyString());
        verify(store).recordRecoveryAdmission(eq("tenant"), eq("session"),
                eq("turn"), anyString(), isNull(), eq("epoch-0"),
                eq("epoch-new"), eq(0L));
        verify(store, never()).recordAdmission(anyString(), anyString(),
                anyString(), anyString(), anyString(), anyLong());
        verify(harness).stream("tenant", "session", 0, "epoch-new");
        verify(store, never()).failTurn(anyString(), anyString(),
                anyString(), anyString(), anyString(), anyString());
        verify(store, never()).scheduleTurnRetry(anyString(), anyString(),
                anyString(), anyString(), anyLong(), anyBoolean());
    }

    // The same coded 409 without a prior mark names a different Turn's
    // unsettled input on the Session, not this Turn's lost admission — no
    // adoption may be forged from it. The mark this pass recorded is not an
    // admission, so the failure meets the pre-admission retry budget like
    // any refusal before admission; at exhaustion the recorded code is the
    // daemon's own (R10-4's honest failure).
    // 同じコード付き 409 でも、それ以前の印がなければセッション上の別ターンの未確定入力を表し、
    // このターンの受付応答喪失を示さない。そこから epoch の採用を作り出してはならない。
    // 今回記録した印自体は受付ではないので、ほかの受付前の拒否と同じ回数上限を適用し、使い切ったら
    // デーモン自身のコードを記録する（R10-4）。
    @Test
    void duplicateAdmissionWithoutPriorMarkMeetsTheRetryBudget() {
        AgentStateStore store = mock(AgentStateStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
        when(runtimeWarmer.isEnabled()).thenReturn(false);
        TurnRecord claimed = turn("tenant", "session", "turn", "prompt",
                null, 0, "RUNNING", false, 5);
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn"),
                anyString(), any(Duration.class)))
                .thenReturn(Optional.of(claimed));
        when(store.requireSession("tenant", "session")).thenReturn(
                new SessionRecord("tenant", "session", "qwen-code", null,
                        "ACTIVE", "boot-old", null, 0, 0, 1, 1, null, 1));
        when(harness.recoverManagedRuntime("tenant", "session", false))
                .thenReturn(new Attachment("boot-new", null, 5L,
                        "epoch-new"));
        when(store.bindHarness(eq("tenant"), eq("session"), eq("turn"),
                anyString(), eq("boot-new"))).thenReturn(true);
        when(store.findTurn("tenant", "session", "turn"))
                .thenReturn(Optional.of(claimed));
        HarnessHttpFailure duplicate = mock(HarnessHttpFailure.class);
        when(duplicate.getStatusCode()).thenReturn(409);
        when(duplicate.getErrorCode())
                .thenReturn("hosted_prompt_recovery_required");
        when(harness.submit(eq("tenant"), eq("session"), eq("prompt"),
                any(), anyString())).thenThrow(duplicate);
        HarnessCoordinator coordinator = new HarnessCoordinator(store, harness,
                new HarnessEventProjector(), runtimeWarmer,
                directExecutor(), Clock.systemUTC(),
                new ManagedAgentProperties());
        try {
            coordinator.dispatch("tenant", "session", "turn");
        } finally {
            coordinator.close();
        }
        verify(store, never()).recordRecoveryAdmission(anyString(),
                anyString(), anyString(), anyString(), any(), any(),
                anyString(), anyLong());
        verify(store, never()).recordAdmission(anyString(), anyString(),
                anyString(), anyString(), anyString(), anyLong());
        verify(store).failTurn(eq("tenant"), eq("session"), eq("turn"),
                anyString(), eq("hosted_prompt_recovery_required"),
                anyString());
        verify(store, never()).scheduleTurnRetry(anyString(), anyString(),
                anyString(), anyString(), anyLong(), anyBoolean());
    }

    // The session-level wedge code names SOMEONE ELSE's parked Turn, not
    // this one's lost admission — no adoption may be forged from it even
    // with the mark standing (R11-1). It is also a pre-admission failure:
    // the epoch-null Turn provably admitted nothing, so the budget fires
    // and the exhaustion records the wedge's own code, not the generic
    // unavailable.
    // セッション単位の停止コードは別のターンの保留を示し、このターンの受付喪失を意味しないので、
    // 印が残っていても採用の根拠にはできない（R11-1）。これは受付前の失敗でもある。この場合 epoch が
    // null のターンは何も受け付けられていないことが明らかなので上限を適用し、使い切った時点では汎用の
    // 利用不能コードでなく停止固有のコードを記録する。
    @Test
    void sessionBusyRefusalMeetsTheRetryBudgetWithoutBridging() {
        AgentStateStore store = mock(AgentStateStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
        when(runtimeWarmer.isEnabled()).thenReturn(false);
        TurnRecord claimed = turn("tenant", "session", "turn", "prompt",
                null, 0, "RUNNING", true, 5);
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn"),
                anyString(), any(Duration.class)))
                .thenReturn(Optional.of(claimed));
        when(store.requireSession("tenant", "session")).thenReturn(
                new SessionRecord("tenant", "session", "qwen-code", null,
                        "ACTIVE", "boot-old", null, 0, 0, 1, 1, null, 1));
        when(harness.recoverManagedRuntime("tenant", "session", false))
                .thenReturn(new Attachment("boot-new", null, 5L,
                        "epoch-new"));
        when(store.bindHarness(eq("tenant"), eq("session"), eq("turn"),
                anyString(), eq("boot-new"))).thenReturn(true);
        when(store.findTurn("tenant", "session", "turn"))
                .thenReturn(Optional.of(claimed));
        HarnessHttpFailure busy = mock(HarnessHttpFailure.class);
        when(busy.getStatusCode()).thenReturn(409);
        when(busy.getErrorCode())
                .thenReturn("hosted_turn_recovery_required");
        when(harness.submit(eq("tenant"), eq("session"), eq("prompt"),
                any(), anyString())).thenThrow(busy);
        HarnessCoordinator coordinator = new HarnessCoordinator(store, harness,
                new HarnessEventProjector(), runtimeWarmer,
                directExecutor(), Clock.systemUTC(),
                new ManagedAgentProperties());
        try {
            coordinator.dispatch("tenant", "session", "turn");
        } finally {
            coordinator.close();
        }
        verify(store, never()).recordRecoveryAdmission(anyString(),
                anyString(), anyString(), anyString(), any(), anyString(),
                any(), anyLong());
        verify(store, never()).recordAdmission(anyString(), anyString(),
                anyString(), anyString(), anyString(), anyLong());
        verify(store).failTurn(eq("tenant"), eq("session"), eq("turn"),
                anyString(), eq("hosted_turn_recovery_required"),
                anyString());
        verify(store, never()).scheduleTurnRetry(anyString(), anyString(),
                anyString(), anyString(), anyLong(), anyBoolean());
    }

    // The withdrawal is a CAS: losing it (the mark is gone, or the lease
    // was lost) must end the Turn terminally rather than resubmit a prompt
    // another owner may already have admitted.
    // 取り消しには CAS を使う。印の消失やリース喪失で CAS が成立しなければ、別の所有者がすでに受け付け
    // たかもしれないプロンプトを再送せず、ターンを終端状態にする。
    @Test
    void lostWithdrawalCasFailsTheTurnTerminally() {
        AgentStateStore store = mock(AgentStateStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
        when(runtimeWarmer.isEnabled()).thenReturn(false);
        TurnRecord claimed = turn("tenant", "session", "turn", "prompt",
                null, 0, "RUNNING", true, 0);
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn"),
                anyString(), any(Duration.class)))
                .thenReturn(Optional.of(claimed));
        when(store.requireSession("tenant", "session")).thenReturn(
                new SessionRecord("tenant", "session", "qwen-code", null,
                        "ACTIVE", "boot-old", null, 0, 0, 1, 1, null, 1));
        when(harness.recoverManagedRuntime("tenant", "session", false))
                .thenReturn(new Attachment("boot-new", null, 0L,
                        "epoch-new"));
        when(store.bindHarness(eq("tenant"), eq("session"), eq("turn"),
                anyString(), eq("boot-new"))).thenReturn(false);
        when(store.withdrawSubmissionAttempted(eq("tenant"), eq("session"),
                eq("turn"), anyString())).thenReturn(false);
        HarnessCoordinator coordinator = new HarnessCoordinator(store, harness,
                new HarnessEventProjector(), runtimeWarmer,
                directExecutor(), Clock.systemUTC(),
                new ManagedAgentProperties());
        try {
            coordinator.dispatch("tenant", "session", "turn");
        } finally {
            coordinator.close();
        }
        // The CAS is load-bearing: it must be attempted exactly once, and
        // the rebind must NOT happen after it was lost — re-submitting
        // would double-admit a prompt the journal may already hold.
        // CAS はちょうど1回試し、失敗後は再バインドしてはならない。再送すると、既にジャーナルにあるかも
        // しれないプロンプトを二重に受け付けることになる。
        InOrder order = inOrder(store, harness);
        order.verify(store).bindHarness(eq("tenant"), eq("session"),
                eq("turn"), anyString(), eq("boot-new"));
        order.verify(store).withdrawSubmissionAttempted(eq("tenant"),
                eq("session"), eq("turn"), anyString());
        verify(store, times(1)).bindHarness(anyString(), anyString(),
                anyString(), anyString(), anyString());
        verify(store).failTurn(eq("tenant"), eq("session"), eq("turn"),
                anyString(), eq("hosted_harness_generation_mismatch"),
                anyString());
        verify(harness, never()).submit(anyString(), anyString(),
                anyString(), any(), anyString());
    }

    // An unbound Session has no prior generation whose lease bounds the
    // wait, so even a generation exception meets the pre-admission budget.
    // 未接続のセッションには、待ち時間の上限となるリースを持つ旧世代がない。そのため世代に関する例外
    // でも受付前の上限を適用する。
    @Test
    void unboundSessionMeetsRetryBudgetOnGenerationException() {
        AgentStateStore store = mock(AgentStateStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
        when(runtimeWarmer.isEnabled()).thenReturn(false);
        TurnRecord claimed = turn("tenant", "session", "turn", "prompt",
                null, 0, "RUNNING", false, 5);
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn"),
                anyString(), any(Duration.class)))
                .thenReturn(Optional.of(claimed));
        when(store.requireSession("tenant", "session")).thenReturn(
                new SessionRecord("tenant", "session", "qwen-code", null,
                        "ACTIVE", null, null, 0, 0, 1, 1, null, 1));
        when(harness.createOrLoad("tenant", "session", false)).thenThrow(
                mock(HarnessGenerationFailure.class));
        HarnessCoordinator coordinator = new HarnessCoordinator(store, harness,
                new HarnessEventProjector(), runtimeWarmer,
                directExecutor(), Clock.systemUTC(),
                new ManagedAgentProperties());
        try {
            coordinator.dispatch("tenant", "session", "turn");
        } finally {
            coordinator.close();
        }
        verify(store).failTurn(eq("tenant"), eq("session"), eq("turn"),
                anyString(), eq("hosted_harness_unavailable"), anyString());
        verify(store, never()).scheduleTurnRetry(anyString(), anyString(),
                anyString(), anyString(), anyLong(), anyBoolean());
    }

    // The decline reason is remote-supplied, so the terminal message stays
    // inside managed_agent_turn.error_message VARCHAR(2048) no matter how
    // long the body's reason runs.
    // 拒否理由はリモートから受け取る。応答本文の理由がどれほど長くても、最終メッセージを
    // managed_agent_turn.error_message の VARCHAR(2048) に収める。
    @Test
    void recoveryDeclineReasonIsBoundedToTheErrorColumn() {
        AgentStateStore store = mock(AgentStateStore.class);
        when(store.failRecoveryBlockedTurn(anyString(), anyString(), anyString(),
                anyString(), anyString())).thenReturn(true);
        HarnessConnector harness = mock(HarnessConnector.class);
        RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
        when(runtimeWarmer.isEnabled()).thenReturn(false);
        TurnRecord claimed = turn("tenant", "session", "turn", "prompt",
                null, 0, "RUNNING", true, 0);
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn"),
                anyString(), any(Duration.class)))
                .thenReturn(Optional.of(claimed));
        when(store.requireSession("tenant", "session")).thenReturn(
                new SessionRecord("tenant", "session", "qwen-code", null,
                        "ACTIVE", "boot-old", null, 0, 0, 1, 1, null, 1));
        when(harness.recoverManagedRuntime("tenant", "session", false))
                .thenThrow(new HostedHarnessRecoveryDeclinedException(
                        "x".repeat(4000)));
        HarnessCoordinator coordinator = new HarnessCoordinator(store, harness,
                new HarnessEventProjector(), runtimeWarmer,
                directExecutor(), Clock.systemUTC(),
                new ManagedAgentProperties());
        try {
            coordinator.dispatch("tenant", "session", "turn");
        } finally {
            coordinator.close();
        }
        verify(store).failRecoveryBlockedTurn(eq("tenant"), eq("session"), eq("turn"),
                anyString(),
                argThat(message -> message.length() <= 2048));
        verify(store, never()).scheduleTurnRetry(anyString(), anyString(),
                anyString(), anyString(), anyLong(), anyBoolean());
    }

    // A cancelled Turn whose never-admitted mark was withdrawn is exactly
    // the case the early gate fast-cancels: it must not be re-dispatched
    // into a live execution at the adopted generation first.
    // 受付に至らなかった印を取り消したキャンセル済みターンは、早期判定で直ちにキャンセルするケースで
    // ある。先に採用先の世代へ再ディスパッチして実行を開始してはならない。
    @Test
    void withdrawnCancellationIsFastCancelledNotResubmitted() {
        AgentStateStore store = mock(AgentStateStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
        when(runtimeWarmer.isEnabled()).thenReturn(false);
        TurnRecord claimed = turn("tenant", "session", "turn", "prompt",
                null, 0, "RUNNING", true, 0);
        // The cancel lands after the claim: only the re-read row shows it,
        // so this pins the decision on fresh state rather than on `claimed`.
        // キャンセルが届くのは操作権取得後なので、読み直した行にだけ反映される。claimed でなく最新状態で
        // 判定することを検証する。
        TurnRecord cancelledAfterClaim = turn("tenant", "session", "turn",
                "prompt", null, 0, "CANCELLING", false, 0);
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn"),
                anyString(), any(Duration.class)))
                .thenReturn(Optional.of(claimed));
        when(store.requireSession("tenant", "session")).thenReturn(
                new SessionRecord("tenant", "session", "qwen-code", null,
                        "ACTIVE", "boot-old", null, 0, 0, 1, 1, null, 1));
        when(harness.recoverManagedRuntime("tenant", "session", false))
                .thenReturn(new Attachment("boot-new", null, 0L,
                        "epoch-new"));
        when(store.bindHarness(eq("tenant"), eq("session"), eq("turn"),
                anyString(), eq("boot-new"))).thenReturn(false);
        when(store.withdrawSubmissionAttempted(eq("tenant"), eq("session"),
                eq("turn"), anyString())).thenReturn(true);
        when(store.findTurn("tenant", "session", "turn"))
                .thenReturn(Optional.of(cancelledAfterClaim));
        HarnessCoordinator coordinator = new HarnessCoordinator(store, harness,
                new HarnessEventProjector(), runtimeWarmer,
                directExecutor(), Clock.systemUTC(),
                new ManagedAgentProperties());
        try {
            coordinator.dispatch("tenant", "session", "turn");
        } finally {
            coordinator.close();
        }
        InOrder order = inOrder(store, harness);
        order.verify(store).bindHarness(eq("tenant"), eq("session"),
                eq("turn"), anyString(), eq("boot-new"));
        order.verify(store).withdrawSubmissionAttempted(eq("tenant"),
                eq("session"), eq("turn"), anyString());
        order.verify(store).cancelBeforeAdmission(eq("tenant"),
                eq("session"), eq("turn"), anyString());
        verify(harness, never()).submit(anyString(), anyString(),
                anyString(), any(), anyString());
        verify(store, never()).markSubmissionAttempted(anyString(),
                anyString(), anyString(), anyString());
        verify(store, never()).failTurn(anyString(), anyString(),
                anyString(), anyString(), anyString(), anyString());
    }

    // G3: a Harness process generation change is adopted, not failed. The
    // retry is exempt from the pre-admission budget (claimed here at its
    // cap of 5): the wait is bounded by the prior generation's lease, and
    // the next attempt re-attaches through the takeover load.
    // G3。Harness プロセスの世代交代は失敗とせず採用する。待機は先行世代のリース期間に限られ、
    // 次の試行が引き継ぎの読み込みで再接続するため、受付前の上限（ここでは上限5回の状態で取得）は適用
    // しない。
    @Test
    void adoptsNextHarnessGenerationInsteadOfFailing() {
        AgentStateStore store = mock(AgentStateStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
        when(runtimeWarmer.isEnabled()).thenReturn(false);
        TurnRecord claimed = turn("tenant", "session", "turn", "prompt",
                null, 0, "RUNNING", false, 5);
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn"),
                anyString(), any(Duration.class)))
                .thenReturn(Optional.of(claimed));
        when(store.requireSession("tenant", "session")).thenReturn(
                new SessionRecord("tenant", "session", "qwen-code", null,
                        "ACTIVE", "boot-old", null, 0, 0, 1, 1, null, 1));
        HarnessGenerationFailure mismatch =
                mock(HarnessGenerationFailure.class);
        when(harness.recoverManagedRuntime("tenant", "session", false))
                .thenThrow(mismatch);
        HarnessCoordinator coordinator = new HarnessCoordinator(store, harness,
                new HarnessEventProjector(), runtimeWarmer,
                directExecutor(), Clock.systemUTC(),
                new ManagedAgentProperties());
        try {
            coordinator.dispatch("tenant", "session", "turn");
        } finally {
            coordinator.close();
        }
        verify(store).scheduleTurnRetry(eq("tenant"), eq("session"),
                eq("turn"), anyString(), anyLong(), eq(true));
        verify(store, never()).failTurn(anyString(), anyString(),
                anyString(), anyString(), anyString(), anyString());
    }

    // The generation exemption is bounded before admission too: a Harness
    // that restarts between every attempt would otherwise keep a Turn that
    // never reached it retrying forever. 19 consecutive exempt failures is
    // the last run below the churn cap (4 × the pre-admission budget of 5)
    // and still retries exempt; at the cap the Turn fails with the
    // pre-admission unavailable code (review round 3, R3-6). The cap reads
    // consecutive_failures, not budget_exempt_failures: a run of 20 with
    // four charged failures in it is at the cap although only 16 of its
    // waits were exempt. A zero budget is floored to one, so its cap is 4
    // and the first change still re-attaches (review round 1, R1-1, R1-6).
    // 世代変更の例外は受付前も無制限ではない。毎回 Harness が再起動しても、未到達のターンを永遠に再
    // 試行させない。連続19回は変動回数の上限（受付前5回の4倍）未満の最後の値で、まだ例外として再試行
    // する。上限では受付前の利用不能コードで失敗する（レビュー第3回、R3-6）。
    // 基準は budget_exempt_failures でなく consecutive_failures で、20回中4回が算入対象なら例外は16回
    // でも上限に達する。ゼロ設定時も基準は最低1、上限は4なので、最初の交代では再接続する（レビュー第1
    // 回、R1-1、R1-6）。
    @ParameterizedTest(name = "budget {0}, consecutive {1}, exempt {2}")
    @CsvSource({"5, 19, 19, false", "5, 20, 20, true", "5, 33, 33, true",
            "5, 20, 16, true", "0, 0, 0, false", "0, 3, 3, false",
            "0, 4, 4, true"})
    void boundsTheGenerationExemptionBeforeAdmission(int budget,
            int consecutiveFailures, int budgetExemptFailures,
            boolean terminal) {
        AgentStateStore store = mock(AgentStateStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
        when(runtimeWarmer.isEnabled()).thenReturn(false);
        TurnRecord claimed = new TurnRecord("tenant", "session", "turn",
                "prompt", List.of(Map.of("type", "text", "text", "recover")),
                "sha256:" + "a".repeat(64), "RUNNING", false, null, 0L,
                "previous-owner", Long.MAX_VALUE, consecutiveFailures,
                consecutiveFailures, budgetExemptFailures, null, null, null,
                1, 1, null, 1);
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getDispatch().setMaxPreAdmissionRetries(budget);
        if (budget == 0) {
            properties.getDispatch().setMaxPostAdmissionRetries(0);
            properties.getDispatch().setMaxOperationRetries(0);
        }
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn"),
                anyString(), any(Duration.class)))
                .thenReturn(Optional.of(claimed));
        when(store.requireSession("tenant", "session")).thenReturn(
                new SessionRecord("tenant", "session", "qwen-code", null,
                        "ACTIVE", "boot-old", null, 0, 0, 1, 1, null, 1));
        when(harness.recoverManagedRuntime("tenant", "session", false))
                .thenThrow(mock(HarnessGenerationFailure.class));
        HarnessCoordinator coordinator = new HarnessCoordinator(store, harness,
                new HarnessEventProjector(), runtimeWarmer,
                directExecutor(), Clock.systemUTC(), properties);
        try {
            coordinator.dispatch("tenant", "session", "turn");
        } finally {
            coordinator.close();
        }
        if (terminal) {
            verify(store).failTurn(eq("tenant"), eq("session"), eq("turn"),
                    anyString(), eq("hosted_harness_unavailable"), anyString());
            verify(store, never()).scheduleTurnRetry(anyString(), anyString(),
                    anyString(), anyString(), anyLong(), anyBoolean());
        } else {
            verify(store).scheduleTurnRetry(eq("tenant"), eq("session"),
                    eq("turn"), anyString(), anyLong(), eq(true));
            verify(store, never()).failTurn(anyString(), anyString(),
                    anyString(), anyString(), anyString(), anyString());
        }
    }

    // Pool waits age out like generation waits: a closing Session, a full
    // cold-open slot or a drain cutoff that never resolves must not keep a
    // Turn retrying forever — a caller can fill an instance's cold-open
    // slots with its own suspended Sessions. The cap is 4 × the phase's
    // budget (pre 5, post 10): the last run below it still retries exempt,
    // and at it the Turn fails with its phase's unavailable code.
    // プール待ちにも世代待ちと同じ期限を設ける。セッション終了中、コールドオープン枠が満杯、ドレインの
    // 締め切りといった状況が解消しなくても、ターンを永遠に再試行しない。呼び出し元自身の休止セッション
    // でインスタンスの枠は埋まりうる。上限は各段階の回数（受付前5、受付後10）の4倍で、直前までは例外
    // として再試行し、到達時はその段階の利用不能コードで失敗する。
    @ParameterizedTest(name = "{0} submitted={1} consecutive={2} terminal={3}")
    @CsvSource({
            "hosted_session_closing, false, 19, false",
            "hosted_session_closing, false, 20, true",
            "hosted_session_open_busy, false, 19, false",
            "hosted_session_open_busy, false, 20, true",
            "hosted_harness_quiescing, false, 20, true",
            "hosted_session_closing, true, 39, false",
            "hosted_session_closing, true, 40, true",
            "hosted_session_open_busy, true, 40, true"})
    void boundsPoolWaitsAtTheChurnCap(String code, boolean submitted,
            int consecutiveFailures, boolean terminal) {
        AgentStateStore store = mock(AgentStateStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
        when(runtimeWarmer.isEnabled()).thenReturn(false);
        TurnRecord claimed = new TurnRecord("tenant", "session", "turn",
                "prompt", List.of(Map.of("type", "text", "text", "wait")),
                "sha256:" + "a".repeat(64), "RUNNING", submitted, null, 0L,
                "previous-owner", Long.MAX_VALUE, consecutiveFailures,
                consecutiveFailures, consecutiveFailures, null, null, null,
                1, 1, null, 1);
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn"),
                anyString(), any(Duration.class)))
                .thenReturn(Optional.of(claimed));
        when(store.findTurn("tenant", "session", "turn"))
                .thenReturn(Optional.of(claimed));
        when(store.requireSession("tenant", "session"))
                .thenReturn(unboundSessionRecord());
        HarnessHttpFailure wait = new HarnessHttpFailure("wait", null, 409,
                "{\"code\":\"" + code + "\"}", Map.of("code", code));
        when(harness.createOrLoad("tenant", "session", false))
                .thenThrow(wait);
        HarnessCoordinator coordinator = new HarnessCoordinator(store, harness,
                new HarnessEventProjector(), runtimeWarmer,
                directExecutor(), Clock.systemUTC(),
                new ManagedAgentProperties());
        try {
            coordinator.dispatch("tenant", "session", "turn");
        } finally {
            coordinator.close();
        }
        if (terminal) {
            verify(store).failTurn(eq("tenant"), eq("session"), eq("turn"),
                    anyString(), eq(submitted
                            ? "hosted_harness_unavailable_after_admission"
                            : "hosted_harness_unavailable"), anyString());
            verify(store, never()).scheduleTurnRetry(anyString(), anyString(),
                    anyString(), anyString(), anyLong(), anyBoolean());
        } else {
            verify(store).scheduleTurnRetry(eq("tenant"), eq("session"),
                    eq("turn"), anyString(), anyLong(), eq(true));
            verify(store, never()).failTurn(anyString(), anyString(),
                    anyString(), anyString(), anyString(), anyString());
        }
    }

    // A wedged teardown is a refusal, not a wait: the Turn fails at once
    // under the code that names the operator recovery it needs, before
    // and after admission alike, without spending a retry.
    // 終了処理が進めなくなった場合は待機でなく拒否である。受付前後とも再試行回数を消費せず、
    // 運用者に必要な復旧を示すコードで直ちにターンを失敗とする。
    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void teardownBlockedFailsImmediatelyWithItsOwnCode(boolean submitted) {
        HarnessHttpFailure wedged = new HarnessHttpFailure("wedged", null, 409,
                "{\"code\":\"hosted_session_teardown_blocked\"}",
                Map.of("code", "hosted_session_teardown_blocked"));
        AgentStateStore store = dispatchWithCreateOrLoadFailure(wedged,
                submitted, 0, unboundSessionRecord());
        verify(store).failTurn(eq("tenant"), eq("session"), eq("turn"),
                anyString(), eq("hosted_session_teardown_blocked"),
                anyString());
        verify(store, never()).scheduleTurnRetry(anyString(), anyString(),
                anyString(), anyString(), anyLong(), anyBoolean());
    }

    // Missing admission acknowledgement does not prove this prompt never ran.
    // Retain its cancellation entry rather than orphaning native input.
    // 受付の確認応答がないだけでは、このプロンプトが実行されなかったことを証明できない。
    // ネイティブ入力を取り残さないよう、キャンセル用のエントリを維持する。
    @Test
    void declinedTakeoverWithoutAcknowledgementRemainsCancellable() {
        AgentStateStore store = mock(AgentStateStore.class);
        when(store.markTurnFailureRecovery(anyString(), anyString(), anyString(),
                anyString(), anyString())).thenReturn(true);
        when(store.parkTurnForRuntimeRecovery(anyString(), anyString(), anyString(),
                anyString(), anyString(), anyLong())).thenReturn(true);
        HarnessConnector harness = mock(HarnessConnector.class);
        RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
        when(runtimeWarmer.isEnabled()).thenReturn(false);
        TurnRecord claimed = turn("tenant", "session", "turn", "prompt",
                null, 0, "RUNNING", true, 0);
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn"),
                anyString(), any(Duration.class)))
                .thenReturn(Optional.of(claimed));
        when(store.findTurn("tenant", "session", "turn"))
                .thenReturn(Optional.of(claimed));
        when(store.requireSession("tenant", "session")).thenReturn(
                new SessionRecord("tenant", "session", "qwen-code", null,
                        null, "ACTIVE", "boot-old", null, 0, 0, 0, 1, 1, null, 1,
                        new ContextBinding("tenant", "ws-a", 1, "storage-a", ".", "config-a", 1),
                        "default", "hosted-workspace-shell/1"));
        when(harness.isWorkspaceFilesAvailable()).thenReturn(true);
        when(harness.recoverManagedRuntime("tenant", "session", false))
                .thenThrow(new HostedHarnessRecoveryDeclinedException(
                        "shell_in_flight"));
        HarnessCoordinator coordinator = new HarnessCoordinator(store, harness,
                new HarnessEventProjector(), runtimeWarmer,
                directExecutor(), Clock.systemUTC(),
                new ManagedAgentProperties());
        try {
            coordinator.dispatch("tenant", "session", "turn");
        } finally {
            coordinator.close();
        }
        verify(store, never()).failTurn(anyString(), anyString(), anyString(),
                anyString(), anyString(), anyString());
        verify(store).parkTurnForRuntimeRecovery(eq("tenant"), eq("session"), eq("turn"),
                anyString(), anyString(), anyLong());
        verify(store, never()).scheduleTurnRetry(anyString(), anyString(), anyString(),
                anyString(), anyLong(), anyBoolean());
        verify(harness, never()).cancel(anyString(), anyString());
        verifyWorkspaceCancellationIsTargeted(harness);
    }

    // 【補足】Workspace 非接続（旧来 legacy 方式）のセッションで、Harness がランタイム復旧を拒否した
    // （HostedHarnessRecoveryDeclinedException("model_start")）場合の検証。
    //   - 復旧できないので failRecoveryBlockedTurn で「復旧不能」として確定し、拒否理由をメッセージに含める
    //   - 通常の failTurn・再試行・リース解放は行わず、プロンプトの再送（submit）もしない
    //   - 受付済み（admitted=true）なら、元の実行を止めるため cancel → recoverManagedCancellation を試みる
    // テスト名の意味: ネイティブ側のキャンセル再試行予算に頼って待ち続けず、その場で決着させる。
    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void unsupportedLegacyRecoveryDoesNotUseNativeCancellationBudget(boolean admitted) {
        AgentStateStore store = mock(AgentStateStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
        when(runtimeWarmer.isEnabled()).thenReturn(false);
        TurnRecord claimed = turn("tenant", "session", "legacy-turn", "legacy-prompt",
                admitted ? "epoch-old" : null, admitted ? 4 : 0, "RUNNING", true, 0);
        when(store.claimTurn(eq("tenant"), eq("session"), eq("legacy-turn"),
                anyString(), any(Duration.class))).thenReturn(Optional.of(claimed));
        when(store.findTurn("tenant", "session", "legacy-turn"))
                .thenReturn(Optional.of(claimed));
        when(store.requireSession("tenant", "session")).thenReturn(
                new SessionRecord("tenant", "session", "qwen-code", null,
                        "ACTIVE", "boot-old", null, 0, 0, 1, 1, null, 1));
        when(harness.recoverManagedRuntime("tenant", "session", false))
                .thenThrow(new HostedHarnessRecoveryDeclinedException("model_start"));
        when(store.failRecoveryBlockedTurn(eq("tenant"), eq("session"), eq("legacy-turn"),
                anyString(), anyString())).thenReturn(true);
        if (admitted) {
            when(store.bindHarness(eq("tenant"), eq("session"), eq("legacy-turn"),
                    anyString(), eq("boot-old"))).thenReturn(true);
            HarnessHttpFailure parked = mock(HarnessHttpFailure.class);
            when(parked.getStatusCode()).thenReturn(409);
            when(parked.getErrorCode()).thenReturn("hosted_turn_recovery_required");
            doThrow(parked).when(harness).cancel("tenant", "session");
            when(harness.recoverManagedCancellation("tenant", "session"))
                    .thenThrow(new HostedHarnessRecoveryDeclinedException("model_start"));
        }
        HarnessCoordinator coordinator = new HarnessCoordinator(store, harness,
                new HarnessEventProjector(), runtimeWarmer, directExecutor(), Clock.systemUTC(),
                new ManagedAgentProperties());
        try {
            coordinator.dispatch("tenant", "session", "legacy-turn");
        } finally {
            coordinator.close();
        }
        verify(store).failRecoveryBlockedTurn(eq("tenant"), eq("session"), eq("legacy-turn"),
                anyString(), argThat(message -> message.contains("model_start")));
        verify(store, never()).failTurn(anyString(), anyString(), anyString(),
                anyString(), anyString(), anyString());
        verify(store, never()).scheduleTurnRetry(anyString(), anyString(), anyString(),
                anyString(), anyLong(), anyBoolean());
        verify(store, never()).releaseTurnLease(anyString(), anyString(), anyString(), anyString());
        verify(harness, never()).submit(anyString(), anyString(), anyString(), any(), anyString());
        if (admitted) {
            verify(harness).cancel("tenant", "session");
            verify(harness).recoverManagedCancellation("tenant", "session");
        } else {
            verify(harness, never()).cancel(anyString(), anyString());
        }
    }

    // 【補足】送信試行は記録済みだが、Harness からの受付（epoch）が無いままキャンセル中になったターンは、
    // Harness に一切問い合わせず cancelUnadmittedTurn で決着させることを検証する。
    // cancelBeforeAdmission（送信前キャンセル）とは別経路である点、リースも解放しない点（決着でリースも消えるため）に注意。
    @Test
    void settlesUnadmittedCancellationWithoutContactingHarness() {
        AgentStateStore store = mock(AgentStateStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
        TurnRecord claimed = turn("tenant", "session", "turn", "prompt",
                null, 0, "CANCELLING", true, 0);
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn"),
                anyString(), any(Duration.class))).thenReturn(Optional.of(claimed));
        when(store.requireSession("tenant", "session")).thenReturn(
                new SessionRecord("tenant", "session", "qwen-code", null,
                        "ACTIVE", "boot-old", null, 0, 0, 1, 1, null, 1));
        when(store.cancelUnadmittedTurn(eq("tenant"), eq("session"), eq("turn"), anyString()))
                .thenReturn(true);
        HarnessCoordinator coordinator = new HarnessCoordinator(store, harness,
                new HarnessEventProjector(), runtimeWarmer, directExecutor(), Clock.systemUTC(),
                new ManagedAgentProperties());
        try {
            coordinator.dispatch("tenant", "session", "turn");
        } finally {
            coordinator.close();
        }
        verify(store).cancelUnadmittedTurn(eq("tenant"), eq("session"), eq("turn"), anyString());
        verify(store, never()).cancelBeforeAdmission(anyString(), anyString(), anyString(), anyString());
        verify(store, never()).scheduleTurnRetry(anyString(), anyString(), anyString(),
                anyString(), anyLong(), anyBoolean());
        verify(store, never()).releaseTurnLease(anyString(), anyString(), anyString(), anyString());
        verifyNoInteractions(harness, runtimeWarmer);
    }

    // 【補足】Workspace 接続済みセッションで復旧が決着しない（未確定のまま再試行・保留になる）4 つの経路で、
    // 「Managed Turn failed terminally」という最終失敗ログを誤って出さないことを検証する。
    //   - missing-admission: 受付記録がない RUNNING ターン
    //   - failure-takeover: 失敗時キャンセルの引き継ぎ（recoverManagedFailureCancellation）も拒否された
    //   - cancel-takeover: キャンセル中ターンの復旧が拒否された
    //   - unknown-cancellation: 復旧結果が不明（hasUnknownOutcome）なキャンセル中ターン
    // 期待: キャンセル中なら scheduleTurnRetry、そうでなければ parkTurnForRuntimeRecovery に回し、
    // failTurn/failRecoveryBlockedTurn は呼ばない。ログは運用者が障害判断に使うため、誤報は避けたい。
    @ParameterizedTest
    @ValueSource(strings = {"missing-admission", "failure-takeover", "cancel-takeover",
            "unknown-cancellation"})
    void unsettledRecoveryRetryDoesNotLogTerminalFailure(String lane) {
        AgentStateStore store = mock(AgentStateStore.class);
        when(store.markTurnFailureRecovery(anyString(), anyString(), anyString(),
                anyString(), anyString())).thenReturn(true);
        when(store.parkTurnForRuntimeRecovery(anyString(), anyString(), anyString(),
                anyString(), anyString(), anyLong())).thenReturn(true);
        HarnessConnector harness = mock(HarnessConnector.class);
        RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
        when(runtimeWarmer.isEnabled()).thenReturn(false);
        boolean unknownCancellation = "unknown-cancellation".equals(lane);
        boolean missingAdmission = "missing-admission".equals(lane) || unknownCancellation;
        boolean workspaceFailure = "failure-takeover".equals(lane);
        boolean cancelling = unknownCancellation || "cancel-takeover".equals(lane);
        TurnRecord claimed = turn("tenant", "session", "turn", "prompt",
                missingAdmission ? null : "epoch-old", missingAdmission ? 0 : 4,
                cancelling ? "CANCELLING" : "RUNNING", true, 0);
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn"),
                anyString(), any(Duration.class))).thenReturn(Optional.of(claimed));
        when(store.findTurn("tenant", "session", "turn"))
                .thenReturn(Optional.of(claimed));
        SessionRecord session = new SessionRecord("tenant", "session", "qwen-code", null,
                null, "ACTIVE", "boot-old", "epoch-old", 4, 4, 0, 1, 1, null, 1,
                new ContextBinding("tenant", "ws-a", 1, "storage-a", ".", "config-a", 1),
                "default", "hosted-workspace-shell/1");
        when(store.requireSession("tenant", "session")).thenReturn(session);
        when(harness.isWorkspaceFilesAvailable()).thenReturn(true);
        if (unknownCancellation) {
            HarnessRuntimeRecovery recovery = mock(HarnessRuntimeRecovery.class);
            when(recovery.hasUnknownOutcome()).thenReturn(true);
            when(harness.recoverManagedRuntime("tenant", "session", true, "prompt"))
                    .thenReturn(new Attachment("boot-new", recovery, 4L, "epoch-new"));
        } else if (cancelling) {
            when(harness.recoverManagedRuntime("tenant", "session", true, claimed.promptId()))
                    .thenThrow(new HostedHarnessRecoveryDeclinedException("shell_in_flight"));
        } else {
            when(harness.recoverManagedRuntime("tenant", "session", false))
                    .thenThrow(new HostedHarnessRecoveryDeclinedException("shell_in_flight"));
        }
        if (workspaceFailure) {
            when(harness.recoverManagedFailureCancellation(eq("tenant"), eq("session"),
                    eq("turn"), anyString(), eq("prompt")))
                    .thenThrow(new HostedHarnessRecoveryDeclinedException("generation_gone"));
        } else if (!missingAdmission) {
            when(store.bindHarness(eq("tenant"), eq("session"), eq("turn"),
                    anyString(), eq("boot-old"))).thenReturn(true);
            HarnessHttpFailure parked = mock(HarnessHttpFailure.class);
            when(parked.getStatusCode()).thenReturn(409);
            when(parked.getErrorCode()).thenReturn("hosted_turn_recovery_required");
            doThrow(parked).when(harness).cancelOriginalTurn("tenant", "session", "prompt");
            when(harness.recoverManagedCancellation("tenant", "session", "prompt"))
                    .thenThrow(new HostedHarnessRecoveryDeclinedException("generation_gone"));
        }
        ch.qos.logback.classic.Logger coordinatorLog =
                (ch.qos.logback.classic.Logger) LoggerFactory.getLogger(HarnessCoordinator.class);
        ListAppender<ILoggingEvent> logged = new ListAppender<>();
        logged.start();
        coordinatorLog.addAppender(logged);
        HarnessCoordinator coordinator = new HarnessCoordinator(store, harness,
                new HarnessEventProjector(), runtimeWarmer, directExecutor(), Clock.systemUTC(),
                new ManagedAgentProperties());
        try {
            coordinator.dispatch("tenant", "session", "turn");
        } finally {
            coordinator.close();
            coordinatorLog.detachAppender(logged);
            logged.stop();
        }
        if (cancelling) {
            verify(store).scheduleTurnRetry(eq("tenant"), eq("session"), eq("turn"),
                    anyString(), anyLong(), eq(true));
            verify(store, never()).parkTurnForRuntimeRecovery(anyString(), anyString(),
                    anyString(), anyString(), anyString(), anyLong());
        } else {
            verify(store).parkTurnForRuntimeRecovery(eq("tenant"), eq("session"), eq("turn"),
                    anyString(), anyString(), anyLong());
            verify(store, never()).scheduleTurnRetry(anyString(), anyString(), anyString(),
                    anyString(), anyLong(), anyBoolean());
        }
        verify(store, never()).failTurn(anyString(), anyString(), anyString(),
                anyString(), anyString(), anyString());
        verify(store, never()).failRecoveryBlockedTurn(anyString(), anyString(), anyString(),
                anyString(), anyString());
        verify(store, never()).releaseTurnLease(anyString(), anyString(), anyString(), anyString());
        verify(harness, never()).submit(anyString(), anyString(), anyString(), any(), anyString());
        if (unknownCancellation) {
            verify(store).cancelUnadmittedTurn(eq("tenant"), eq("session"), eq("turn"), anyString());
        } else {
            verify(store, never()).cancelUnadmittedTurn(anyString(), anyString(), anyString(), anyString());
        }
        assertThat(logged.list).noneSatisfy(event ->
                assertThat(event.getFormattedMessage()).contains("Managed Turn failed terminally"));
        verifyWorkspaceCancellationIsTargeted(harness);
    }

    // 【補足】最終失敗ログは、DB への終端書き込み（failRecoveryBlockedTurn）が成功した場合だけ出すことを検証する。
    //   - doAnswer 内で「書き込み時点ではまだログが 0 件」を確認し、ログが書き込みより後であることを保証
    //   - written=true: WARN ログ 1 件（例外スタック付き）、リース解放なし
    //   - written=false（他者が先に決着させた等で書き込み不成立）: ログなし、リースを解放して他者に任せる
    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void terminalFailureLogRequiresSuccessfulTerminalWrite(boolean written) {
        AgentStateStore store = mock(AgentStateStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
        when(runtimeWarmer.isEnabled()).thenReturn(false);
        TurnRecord claimed = turn("tenant", "session", "turn", "prompt",
                null, 0, "RUNNING", false, 0);
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn"),
                anyString(), any(Duration.class))).thenReturn(Optional.of(claimed));
        when(store.findTurn("tenant", "session", "turn"))
                .thenReturn(Optional.of(claimed));
        when(store.requireSession("tenant", "session")).thenReturn(
                new SessionRecord("tenant", "session", "qwen-code", null,
                        "ACTIVE", "boot-old", null, 0, 0, 1, 1, null, 1));
        when(harness.recoverManagedRuntime("tenant", "session", false))
                .thenThrow(new HostedHarnessRecoveryDeclinedException("generation_gone"));
        ch.qos.logback.classic.Logger coordinatorLog =
                (ch.qos.logback.classic.Logger) LoggerFactory.getLogger(HarnessCoordinator.class);
        ListAppender<ILoggingEvent> logged = new ListAppender<>();
        logged.start();
        coordinatorLog.addAppender(logged);
        doAnswer(invocation -> {
            assertThat(logged.list).isEmpty();
            return written;
        }).when(store).failRecoveryBlockedTurn(eq("tenant"), eq("session"), eq("turn"),
                anyString(), anyString());
        HarnessCoordinator coordinator = new HarnessCoordinator(store, harness,
                new HarnessEventProjector(), runtimeWarmer, directExecutor(), Clock.systemUTC(),
                new ManagedAgentProperties());
        try {
            coordinator.dispatch("tenant", "session", "turn");
        } finally {
            coordinator.close();
            coordinatorLog.detachAppender(logged);
            logged.stop();
        }
        verify(store).failRecoveryBlockedTurn(eq("tenant"), eq("session"), eq("turn"),
                anyString(), anyString());
        verify(store, never()).scheduleTurnRetry(anyString(), anyString(), anyString(),
                anyString(), anyLong(), anyBoolean());
        verify(store, times(written ? 0 : 1)).releaseTurnLease(anyString(), anyString(),
                anyString(), anyString());
        assertThat(logged.list).hasSize(written ? 1 : 0);
        if (written) {
            ILoggingEvent event = logged.list.getFirst();
            assertThat(event.getLevel()).isEqualTo(Level.WARN);
            assertThat(event.getFormattedMessage()).contains("Managed Turn failed terminally");
            assertThat(event.getThrowableProxy()).isNotNull();
        }
    }

    // 【補足】旧来方式で受付済みターンの復旧が拒否されても、終端書き込みの前に必ず元の実行の停止
    // （cancel → 409 hosted_turn_recovery_required → recoverManagedCancellation による引き継ぎ）を試みることを、
    // InOrder で順序まで検証する。引き継ぎ自体が失敗しても（cancellationFails=true）復旧不能として確定する。
    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void legacyRecoveryFailureStillAttemptsCancellationTakeover(
            boolean cancellationFails) {
        AgentStateStore store = mock(AgentStateStore.class);
        when(store.failRecoveryBlockedTurn(anyString(), anyString(), anyString(),
                anyString(), anyString())).thenReturn(true);
        HarnessConnector harness = mock(HarnessConnector.class);
        RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
        when(runtimeWarmer.isEnabled()).thenReturn(false);
        TurnRecord claimed = turn("tenant", "session", "turn", "prompt",
                "epoch-old", 4, "RUNNING", true, 0);
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn"),
                anyString(), any(Duration.class)))
                .thenReturn(Optional.of(claimed));
        when(store.findTurn("tenant", "session", "turn"))
                .thenReturn(Optional.of(claimed));
        when(store.requireSession("tenant", "session")).thenReturn(
                new SessionRecord("tenant", "session", "qwen-code", null,
                        "ACTIVE", "boot-old", null, 0, 0, 1, 1, null, 1));
        when(store.bindHarness(eq("tenant"), eq("session"), eq("turn"),
                anyString(), eq("boot-old"))).thenReturn(true);
        when(harness.recoverManagedRuntime("tenant", "session", false))
                .thenThrow(new HostedHarnessRecoveryDeclinedException(
                        "model_start"));
        HarnessHttpFailure parked = mock(HarnessHttpFailure.class);
        when(parked.getStatusCode()).thenReturn(409);
        when(parked.getErrorCode())
                .thenReturn("hosted_turn_recovery_required");
        doThrow(parked).when(harness).cancel("tenant", "session");
        when(harness.recoverManagedCancellation("tenant", "session"))
                .thenReturn(new Attachment("boot-new", null, 4L,
                        "epoch-old"));
        if (cancellationFails) {
            when(harness.recoverManagedCancellation("tenant", "session"))
                    .thenThrow(new IllegalStateException("Runtime unavailable"));
        }
        HarnessCoordinator coordinator = new HarnessCoordinator(store, harness,
                new HarnessEventProjector(), runtimeWarmer,
                directExecutor(), Clock.systemUTC(),
                new ManagedAgentProperties());
        try {
            coordinator.dispatch("tenant", "session", "turn");
        } finally {
            coordinator.close();
        }
        InOrder order = inOrder(harness, store);
        order.verify(harness).cancel("tenant", "session");
        order.verify(harness).recoverManagedCancellation("tenant", "session");
        order.verify(store).failRecoveryBlockedTurn(eq("tenant"), eq("session"), eq("turn"),
                anyString(), argThat(message -> message.contains("model_start")));
        verify(store, never()).failTurn(anyString(), anyString(),
                anyString(), anyString(), anyString(), anyString());
        verify(store, never()).scheduleTurnRetry(anyString(), anyString(), anyString(),
                anyString(), anyLong(), anyBoolean());
        verify(harness, never()).submit(anyString(), anyString(),
                anyString(), any(), anyString());
    }

    // 【補足】Workspace 接続済みセッションで復旧が拒否されたとき、ターンの状態に応じて「正しい権限主体」で
    // 元の実行を止めに行くことを検証する。
    //   - RUNNING: recoverManagedFailureCancellation（失敗時キャンセルの引き継ぎ）→ cancelManagedRuntime
    //     → parkTurnForRuntimeRecovery（停止を確認できるまで保留）
    //   - CANCELLING: cancelOriginalTurn → 409 → recoverManagedCancellation（利用者キャンセルの引き継ぎ）
    //     → cancelManagedRuntime → scheduleTurnRetry
    // cancelManagedRuntime が失敗しても（cancellationFails=true）最終失敗にはしない。
    // 停止できたか不明なまま失敗確定すると、裏で実行が続いてしまう恐れがあるため。
    @ParameterizedTest
    @CsvSource({"RUNNING,false", "RUNNING,true", "CANCELLING,false"})
    void workspaceRecoveryFailureUsesTheMatchingCancellationAuthority(
            String turnStatus, boolean cancellationFails) {
        AgentStateStore store = mock(AgentStateStore.class);
        when(store.markTurnFailureRecovery(anyString(), anyString(), anyString(),
                anyString(), anyString())).thenReturn(true);
        when(store.parkTurnForRuntimeRecovery(anyString(), anyString(), anyString(),
                anyString(), anyString(), anyLong())).thenReturn(true);
        HarnessConnector harness = mock(HarnessConnector.class);
        RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
        when(runtimeWarmer.isEnabled()).thenReturn(false);
        when(harness.isWorkspaceFilesAvailable()).thenReturn(true);
        TurnRecord claimed = turn("tenant", "session", "turn", "original-prompt",
                "epoch-old", 4, turnStatus, true, 0);
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn"),
                anyString(), any(Duration.class))).thenReturn(Optional.of(claimed));
        when(store.findTurn("tenant", "session", "turn")).thenReturn(Optional.of(claimed));
        when(store.requireSession("tenant", "session")).thenReturn(
                new SessionRecord("tenant", "session", "qwen-code", null,
                        null, "ACTIVE", "boot-old", "epoch-old", 4, 4, 0, 1, 1, null, 1,
                        new ContextBinding("tenant", "ws-a", 1, "storage-a", ".", "config-a", 1),
                        "default", "hosted-workspace-shell/1"));
        when(harness.recoverManagedRuntime("tenant", "session", false))
                .thenThrow(new HostedHarnessRecoveryDeclinedException("shell_in_flight"));
        HarnessRuntimeRecovery recovery = mock(HarnessRuntimeRecovery.class);
        when(recovery.isCancellationReady()).thenReturn(true);
        when(recovery.getCheckpointId()).thenReturn("original-checkpoint");
        when(recovery.getActivationId()).thenReturn("original-activation");
        when(harness.recoverManagedFailureCancellation(eq("tenant"), eq("session"),
                eq("turn"), anyString(), eq("original-prompt"))).thenReturn(new Attachment("boot-new", recovery, 4L, "epoch-new"));
        boolean cancelling = "CANCELLING".equals(turnStatus);
        if (cancelling) {
            HarnessRuntimeRecovery blocked = mock(HarnessRuntimeRecovery.class);
            when(blocked.hasUnknownOutcome()).thenReturn(true);
            when(harness.recoverManagedRuntime("tenant", "session", true, "original-prompt"))
                    .thenReturn(new Attachment("boot-new", blocked, 4L, "epoch-new"));
            when(store.bindHarness(eq("tenant"), eq("session"), eq("turn"),
                    anyString(), eq("boot-old"))).thenReturn(true);
            HarnessHttpFailure parked = mock(HarnessHttpFailure.class);
            when(parked.getStatusCode()).thenReturn(409);
            when(parked.getErrorCode()).thenReturn("hosted_turn_recovery_required");
            doThrow(parked).when(harness).cancelOriginalTurn("tenant", "session", "original-prompt");
            when(harness.recoverManagedCancellation("tenant", "session", "original-prompt"))
                    .thenReturn(new Attachment("boot-new", recovery, 4L, "epoch-new"));
        }
        if (cancellationFails) {
            doThrow(new IllegalStateException("Stop is not observed"))
                    .when(harness).cancelManagedRuntime("tenant", "session", "original-prompt",
                            "original-checkpoint", "original-activation");
        }
        when(store.failRecoveryBlockedTurn(anyString(), anyString(), anyString(),
                anyString(), anyString())).thenReturn(true);
        HarnessCoordinator coordinator = new HarnessCoordinator(store, harness,
                new HarnessEventProjector(), runtimeWarmer, directExecutor(), Clock.systemUTC(),
                new ManagedAgentProperties());
        try {
            coordinator.dispatch("tenant", "session", "turn");
        } finally {
            coordinator.close();
        }
        InOrder order = inOrder(store, harness);
        if (cancelling) {
            order.verify(harness).cancelOriginalTurn("tenant", "session", "original-prompt");
            order.verify(harness).recoverManagedCancellation("tenant", "session", "original-prompt");
            verify(harness, never()).recoverManagedFailureCancellation(anyString(), anyString(),
                    anyString(), anyString(), anyString());
        } else {
            order.verify(harness).recoverManagedFailureCancellation(eq("tenant"), eq("session"),
                    eq("turn"), anyString(), eq("original-prompt"));
            verify(harness, never()).cancel(anyString(), anyString());
            verify(harness, never()).recoverManagedCancellation(anyString(), anyString());
        }
        order.verify(harness).cancelManagedRuntime("tenant", "session", "original-prompt",
                "original-checkpoint", "original-activation");
        if (cancelling) {
            order.verify(store).scheduleTurnRetry(eq("tenant"), eq("session"),
                    eq("turn"), anyString(), anyLong(), eq(true));
        } else {
            order.verify(store).parkTurnForRuntimeRecovery(eq("tenant"), eq("session"), eq("turn"),
                    anyString(), anyString(), anyLong());
            verify(store, never()).scheduleTurnRetry(anyString(), anyString(), anyString(),
                    anyString(), anyLong(), anyBoolean());
        }
        verify(store, never()).failRecoveryBlockedTurn(anyString(), anyString(), anyString(),
                anyString(), anyString());
        if (!cancelling) {
            verify(store, never()).failTurn(anyString(), anyString(), anyString(),
                    anyString(), anyString(), anyString());
        }
        verify(harness, never()).continueManagedRuntime(anyString(), anyString(), anyString(),
                anyString(), anyString());
        verifyWorkspaceCancellationIsTargeted(harness);
    }

    // 【補足】復旧結果が不明（hasUnknownOutcome）で、キャンセルの準備もできていない（isCancellationReady=false）
    // 場合、再試行せずに復旧待ちとして保留することを検証する。Clock.fixed で現在時刻を 1000ms に固定し、
    // 次回確認時刻が「現在時刻 + OperationReconciler.RECHECK」になることまで確認している。
    @Test
    void parksARuntimeRecoveryThatCannotBeProvedInsteadOfRetryingIt() {
        AgentStateStore store = mock(AgentStateStore.class);
        when(store.markTurnFailureRecovery(anyString(), anyString(), anyString(),
                anyString(), anyString())).thenReturn(true);
        when(store.parkTurnForRuntimeRecovery(anyString(), anyString(), anyString(),
                anyString(), anyString(), anyLong())).thenReturn(true);
        HarnessConnector harness = mock(HarnessConnector.class);
        RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
        when(runtimeWarmer.isEnabled()).thenReturn(false);
        when(harness.isWorkspaceFilesAvailable()).thenReturn(true);
        TurnRecord claimed = turn("tenant", "session", "turn", "original-prompt",
                "epoch-old", 4, "RUNNING", true, 0);
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn"),
                anyString(), any(Duration.class))).thenReturn(Optional.of(claimed));
        when(store.findTurn("tenant", "session", "turn")).thenReturn(Optional.of(claimed));
        when(store.requireSession("tenant", "session")).thenReturn(workspaceSession());
        HarnessRuntimeRecovery unknown = mock(HarnessRuntimeRecovery.class);
        when(unknown.hasUnknownOutcome()).thenReturn(true);
        when(harness.recoverManagedRuntime("tenant", "session", false))
                .thenReturn(new Attachment("boot-new", unknown, 4L, "epoch-new"));
        HarnessRuntimeRecovery blocked = mock(HarnessRuntimeRecovery.class);
        when(blocked.isCancellationReady()).thenReturn(false);
        when(harness.recoverManagedFailureCancellation(eq("tenant"), eq("session"),
                eq("turn"), anyString(), eq("original-prompt")))
                .thenReturn(new Attachment("boot-new", blocked, 4L, "epoch-new"));
        when(store.parkTurnForRuntimeRecovery(eq("tenant"), eq("session"),
                eq("turn"), anyString(), anyString(), anyLong())).thenReturn(true);
        long expectedRetryAfter = 1_000 + OperationReconciler.RECHECK.toMillis();
        HarnessCoordinator coordinator = new HarnessCoordinator(store, harness,
                new HarnessEventProjector(), runtimeWarmer, directExecutor(),
                Clock.fixed(Instant.ofEpochMilli(1_000), ZoneOffset.UTC),
                new ManagedAgentProperties());
        try {
            coordinator.dispatch("tenant", "session", "turn");
        } finally {
            coordinator.close();
        }
        // The Turn stays active on its own park code; it is never terminally
        // failed and never enters the budget-exempt retry lane.
        // ターンは固有の保留コードで有効なまま残る。最終失敗にはせず、回数に算入しない再試行経路にも入ら
        // ない。
        verify(store).parkTurnForRuntimeRecovery(eq("tenant"), eq("session"),
                eq("turn"), anyString(), anyString(), eq(expectedRetryAfter));
        verify(store, never()).scheduleTurnRetry(anyString(), anyString(),
                anyString(), anyString(), anyLong(), anyBoolean());
        verify(store, never()).failRecoveryBlockedTurn(anyString(), anyString(),
                anyString(), anyString(), anyString());
        verify(store, never()).failTurn(anyString(), anyString(), anyString(),
                anyString(), anyString(), anyString());
        verifyWorkspaceCancellationIsTargeted(harness);
    }

    // 【補足】定期回収 recoverExpiredTurns() が、保留中（findRuntimeRecoveryParked）のターンを再確認する経路の検証。
    // findDispatchable は空にして、保留ターンの処理だけを切り出している。
    @Test
    void rechecksAParkedRuntimeRecoveryWithAFreshCancellationLoad() {
        AgentStateStore store = mock(AgentStateStore.class);
        when(store.markTurnFailureRecovery(anyString(), anyString(), anyString(),
                anyString(), anyString())).thenReturn(true);
        when(store.parkTurnForRuntimeRecovery(anyString(), anyString(), anyString(),
                anyString(), anyString(), anyLong())).thenReturn(true);
        HarnessConnector harness = mock(HarnessConnector.class);
        RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
        when(harness.isAvailable()).thenReturn(true);
        when(harness.isWorkspaceFilesAvailable()).thenReturn(true);
        when(store.findDispatchable(anyLong(), eq(50))).thenReturn(List.of());
        when(store.findRuntimeRecoveryParked(anyLong(), eq(50)))
                .thenReturn(List.of(new DispatchTarget("tenant", "session", "turn")));
        TurnRecord claimed = turn("tenant", "session", "turn", "original-prompt",
                "epoch-old", 4, "RUNNING", true, 0);
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn"),
                anyString(), any(Duration.class))).thenReturn(Optional.of(claimed));
        when(store.findTurn("tenant", "session", "turn")).thenReturn(Optional.of(claimed));
        when(store.requireSession("tenant", "session")).thenReturn(workspaceSession());
        HarnessRuntimeRecovery blocked = mock(HarnessRuntimeRecovery.class);
        when(blocked.isCancellationReady()).thenReturn(false);
        when(harness.recoverManagedFailureCancellation(eq("tenant"), eq("session"),
                eq("turn"), anyString(), eq("original-prompt")))
                .thenReturn(new Attachment("boot-new", blocked, 4L, "epoch-new"));
        when(store.parkTurnForRuntimeRecovery(eq("tenant"), eq("session"),
                eq("turn"), anyString(), anyString(), anyLong())).thenReturn(true);
        HarnessCoordinator coordinator = new HarnessCoordinator(store, harness,
                new HarnessEventProjector(), runtimeWarmer, directExecutor(),
                Clock.systemUTC(), new ManagedAgentProperties());
        try {
            coordinator.recoverExpiredTurns();
        } finally {
            coordinator.close();
        }
        // The recheck discards the cached snapshot and asks the Broker again;
        // an outcome still unproved parks the Turn for the next cadence.
        // 再確認ではキャッシュしたスナップショットを破棄し、Broker に改めて問い合わせる。
        // 結果の証拠がまだなければ、次の確認周期までターンを保留する。
        verify(harness).discardManagedRecovery("tenant", "session");
        verify(harness).recoverManagedFailureCancellation(eq("tenant"), eq("session"),
                eq("turn"), anyString(), eq("original-prompt"));
        verify(store).parkTurnForRuntimeRecovery(eq("tenant"), eq("session"),
                eq("turn"), anyString(), anyString(), anyLong());
        verify(store, never()).failRecoveryBlockedTurn(anyString(), anyString(),
                anyString(), anyString(), anyString());
        verifyWorkspaceCancellationIsTargeted(harness);
    }

    // 【補足】保留中の復旧ターンを、ネイティブ側（Harness 内部）で停止が確定した証拠を得てから決着させる流れの検証。
    //   1. recoverManagedFailureCancellation でキャンセル準備完了（checkpoint/activation ID 付き）を得る
    //   2. cancelManagedRuntime で停止を指示
    //   3. inspectRecovery は 1 回目「証拠待ち」、2 回目「ready」を返す（thenReturn に複数値を渡すと呼ぶたびに順に返る）
    //   4. ストリームから stopReason=cancelled の turn_complete を受け取り、CANCELLED の終端イベントとして記録
    // 期待: 復旧不能の失敗にも再保留にもせず、通常のキャンセル完了として終わる。
    // SourceStream は匿名クラスで 1 件だけイベントを返す簡易実装にしている。
    @Test
    void settlesAParkedRuntimeRecoveryOnlyAfterNativeSettlementEvidence() {
        AgentStateStore store = mock(AgentStateStore.class);
        when(store.markTurnFailureRecovery(anyString(), anyString(), anyString(),
                anyString(), anyString())).thenReturn(true);
        when(store.parkTurnForRuntimeRecovery(anyString(), anyString(), anyString(),
                anyString(), anyString(), anyLong())).thenReturn(true);
        HarnessConnector harness = mock(HarnessConnector.class);
        RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
        when(harness.isAvailable()).thenReturn(true);
        when(harness.isWorkspaceFilesAvailable()).thenReturn(true);
        when(store.findDispatchable(anyLong(), eq(50))).thenReturn(List.of());
        when(store.findRuntimeRecoveryParked(anyLong(), eq(50)))
                .thenReturn(List.of(new DispatchTarget("tenant", "session", "turn")));
        TurnRecord claimed = turn("tenant", "session", "turn", "original-prompt",
                "epoch-old", 4, "RUNNING", true, 0);
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn"),
                anyString(), any(Duration.class))).thenReturn(Optional.of(claimed));
        when(store.findTurn("tenant", "session", "turn")).thenReturn(Optional.of(claimed));
        when(store.requireSession("tenant", "session")).thenReturn(workspaceSession());
        HarnessRuntimeRecovery ready = mock(HarnessRuntimeRecovery.class);
        when(ready.isCancellationReady()).thenReturn(true);
        when(ready.getCheckpointId()).thenReturn("checkpoint");
        when(ready.getActivationId()).thenReturn("activation");
        when(harness.recoverManagedFailureCancellation(eq("tenant"), eq("session"),
                eq("turn"), anyString(), eq("original-prompt")))
                .thenReturn(new Attachment("boot-new", ready, 4L, "epoch-new"));
        when(harness.cancelManagedRuntime("tenant", "session", "original-prompt",
                "checkpoint", "activation")).thenReturn(new Admission(5L, "epoch-new"));
        when(harness.inspectRecovery("tenant", "session", "original-prompt"))
                .thenReturn(new HarnessConnector.RecoveryStatus("awaiting_evidence", "unconfirmed",
                                "original-prompt", false, false, false),
                        new HarnessConnector.RecoveryStatus("ready", null,
                                "original-prompt", true, true, true));
        when(harness.cachedRecoveryAttachment("tenant", "session"))
                .thenReturn(new Attachment("boot-old", null, 5L, "epoch-old"));
        when(store.bindRecoveredHarness(eq("tenant"), eq("session"), eq("turn"), anyString(),
                eq("boot-old"), eq("boot-old"))).thenReturn(true);
        when(harness.stream("tenant", "session", 4L, "epoch-old")).thenReturn(new SourceStream() {
            private boolean emitted;
            public String eventEpoch() { return "epoch-old"; }
            public SourceEvent next() {
                if (emitted) {
                    return null;
                }
                emitted = true;
                return new SourceEvent(5L, "turn_complete", Map.of("stopReason", "cancelled"),
                        "original-prompt", Map.of());
            }
            public void close() { }
        });
        when(store.failRecoveryBlockedTurn(eq("tenant"), eq("session"), eq("turn"),
                anyString(), anyString())).thenReturn(true);
        HarnessCoordinator coordinator = new HarnessCoordinator(store, harness,
                new HarnessEventProjector(), runtimeWarmer, directExecutor(),
                Clock.systemUTC(), new ManagedAgentProperties());
        try {
            coordinator.recoverExpiredTurns();
        } finally {
            coordinator.close();
        }
        verify(harness).discardManagedRecovery("tenant", "session");
        verify(harness).cancelManagedRuntime("tenant", "session", "original-prompt",
                "checkpoint", "activation");
        verify(store).recordHarnessEvents(eq("tenant"), eq("session"), eq("turn"), anyString(),
                eq("epoch-old"), argThat(events -> events.size() == 1
                        && "CANCELLED".equals(events.getFirst().projection().terminalStatus())));
        verify(store, never()).failRecoveryBlockedTurn(anyString(), anyString(), anyString(),
                anyString(), anyString());
        verify(store, never()).parkTurnForRuntimeRecovery(anyString(), anyString(),
                anyString(), anyString(), anyString(), anyLong());
        verifyWorkspaceCancellationIsTargeted(harness);
    }

    // 【補足】保留中ターンの再確認を始めたら、利用者のキャンセルが先に入って CANCELLING になっていた、という
    // 競合状態の検証。この場合は復旧経路を使わず、キャンセル経路（別の処理）に任せる。
    @Test
    void leavesAConcurrentUserCancelToTheCancellationLane() {
        AgentStateStore store = mock(AgentStateStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
        when(harness.isAvailable()).thenReturn(true);
        when(store.findDispatchable(anyLong(), eq(50))).thenReturn(List.of());
        when(store.findRuntimeRecoveryParked(anyLong(), eq(50)))
                .thenReturn(List.of(new DispatchTarget("tenant", "session", "turn")));
        TurnRecord claimed = turn("tenant", "session", "turn", "prompt",
                "epoch-old", 4, "CANCELLING", true, 0);
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn"),
                anyString(), any(Duration.class))).thenReturn(Optional.of(claimed));
        HarnessCoordinator coordinator = new HarnessCoordinator(store, harness,
                new HarnessEventProjector(), runtimeWarmer, directExecutor(),
                Clock.systemUTC(), new ManagedAgentProperties());
        try {
            coordinator.recoverExpiredTurns();
        } finally {
            coordinator.close();
        }
        // The cancel that raced the recheck keeps the cancellation lane: the
        // lease is released and the recovery path is never entered.
        // 再確認と競合したキャンセルはキャンセル経路に残る。リースを解放し、復旧経路には入らない。
        verify(store).releaseTurnLease(eq("tenant"), eq("session"), eq("turn"),
                anyString());
        verify(harness, never()).discardManagedRecovery(anyString(), anyString());
        verify(harness, never()).recoverManagedFailureCancellation(anyString(), anyString(),
                anyString(), anyString(), anyString());
        verify(store, never()).parkTurnForRuntimeRecovery(anyString(), anyString(),
                anyString(), anyString(), anyString(), anyLong());
        verify(store, never()).failTurn(anyString(), anyString(), anyString(),
                anyString(), anyString(), anyString());
        verifyWorkspaceCancellationIsTargeted(harness);
    }

    // 【補足】テスト用ヘルパー: Workspace に接続済み（ContextBinding あり）で、boot-old/epoch-old に紐づいた
    // ACTIVE なセッション。復旧系テストの共通前提として使う。
    private static SessionRecord workspaceSession() {
        return new SessionRecord("tenant", "session", "qwen-code", null,
                null, "ACTIVE", "boot-old", "epoch-old", 4, 4, 0, 1, 1, null, 1,
                new ContextBinding("tenant", "ws-a", 1, "storage-a", ".", "config-a", 1),
                "default", "hosted-workspace-shell/1");
    }

    // G3: a Turn marked by a generation that never admitted it withdraws the
    // mark so the adopted generation may bind and submit it. The journal's
    // commandId idempotency absorbs a lost old-generation admission.
    // G3。ターンを受け付けなかった世代が付けた印は取り消す。これで採用先の世代はバインドして送信
    // できる。旧世代の受付について応答を失っていても、ジャーナルの commandId による冪等性が重複を吸収
    // する。
    @Test
    void withdrawsSubmissionMarkAndSubmitsOnAdoptedGeneration() {
        AgentStateStore store = mock(AgentStateStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
        when(runtimeWarmer.isEnabled()).thenReturn(false);
        TurnRecord claimed = turn("tenant", "session", "turn", "prompt",
                null, 0, "RUNNING", true, 0);
        TurnRecord admitted = turn("tenant", "session", "turn", "prompt",
                "epoch-new", 5);
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn"),
                anyString(), any(Duration.class)))
                .thenReturn(Optional.of(claimed));
        when(store.requireSession("tenant", "session")).thenReturn(
                new SessionRecord("tenant", "session", "qwen-code", null,
                        "ACTIVE", "boot-old", null, 0, 0, 1, 1, null, 1));
        when(harness.recoverManagedRuntime("tenant", "session", false))
                .thenReturn(new Attachment("boot-new", null, 0L,
                        "epoch-new"));
        when(store.bindHarness(eq("tenant"), eq("session"), eq("turn"),
                anyString(), eq("boot-new"))).thenReturn(false, true);
        when(store.withdrawSubmissionAttempted(eq("tenant"), eq("session"),
                eq("turn"), anyString())).thenReturn(true);
        when(store.findTurn("tenant", "session", "turn"))
                // Three reads: the withdraw branch re-reads the status, the
                // post-bind read must still see no epoch so the submit runs,
                // then the post-admission read sees the admitted row.
                // 読み取りは3回。取り消し分岐で状態を読み直し、バインド後にはまだ epoch がないことを確認して
                // 送信し、受付後に受付済みの行を読む。
                .thenReturn(Optional.of(claimed), Optional.of(claimed),
                        Optional.of(admitted));
        when(harness.submit(eq("tenant"), eq("session"), eq("prompt"),
                any(), anyString())).thenReturn(new Admission(5,
                        "epoch-new"));
        when(harness.stream("tenant", "session", 5, "epoch-new"))
                .thenReturn(terminalStream("prompt"));
        HarnessCoordinator coordinator = new HarnessCoordinator(store, harness,
                new HarnessEventProjector(), runtimeWarmer,
                directExecutor(), Clock.systemUTC(),
                new ManagedAgentProperties());
        try {
            coordinator.dispatch("tenant", "session", "turn");
        } finally {
            coordinator.close();
        }
        InOrder order = inOrder(store, harness);
        order.verify(store).bindHarness(eq("tenant"), eq("session"),
                eq("turn"), anyString(), eq("boot-new"));
        order.verify(store).withdrawSubmissionAttempted(eq("tenant"),
                eq("session"), eq("turn"), anyString());
        order.verify(store).bindHarness(eq("tenant"), eq("session"),
                eq("turn"), anyString(), eq("boot-new"));
        order.verify(store).markSubmissionAttempted(eq("tenant"),
                eq("session"), eq("turn"), anyString());
        order.verify(harness).submit(eq("tenant"), eq("session"),
                eq("prompt"), any(), anyString());
        verify(store).recordHarnessEvents(eq("tenant"), eq("session"),
                eq("turn"), anyString(), eq("epoch-new"), any());
        verify(store, never()).failTurn(anyString(), anyString(),
                anyString(), anyString(), anyString(), anyString());
        verify(store, never()).bindRecoveredHarness(anyString(), anyString(),
                anyString(), anyString(), anyString(), anyString());
    }

    // The bound and unbound shapes differ only in the SessionRecord: the
    // unbound shape is the one that can drive the isHarnessDisabled arm in
    // production.
    // 接続済みと未接続のケースは SessionRecord だけが異なる。本番で isHarnessDisabled の分岐に入れるの
    // は未接続のケースである。
    private static SessionRecord boundSessionRecord() {
        return new SessionRecord("tenant", "session", "qwen-code", null,
                null, "ACTIVE", null, null, 0, 0, 0, 1, 1, null, 1,
                new ContextBinding("tenant", "ws-a", 1, "storage-a", ".",
                        "config-a", 1), "yolo", "hosted-workspace-files/1");
    }

    private static SessionRecord unboundSessionRecord() {
        return new SessionRecord("tenant", "session", "qwen-code", null,
                "ACTIVE", null, null, 0, 0, 0, 0, null, 1);
    }

    // The files-availability stub stays bound-only: the files gate
    // short-circuits on workspace == null, so an unbound stub would be dead
    // code under strict stubs.
    // ファイル可用性のスタブは接続済みの場合だけ使う。workspace == null なら事前判定で打ち切るため、
    // 未接続で設定しても厳密なスタブでは未使用になる。
    private AgentStateStore dispatchWithCreateOrLoadFailure(
            RuntimeException failure, boolean submitted, int retryCount,
            SessionRecord session) {
        return dispatchWithCreateOrLoadFailure(failure, turn("tenant",
                "session", "turn", "prompt", null, 0, submitted, retryCount),
                session);
    }

    // 【補足】失敗分類テストの共通ドライバー。手順:
    //   1. ストアのモックが claimed のターンとセッションを返すよう設定する
    //   2. harness.createOrLoad()（Harness セッションへの接続）が指定の例外 failure を投げるようにする
    //   3. dispatch() を 1 回実行し、submit が呼ばれていない（接続段階で止まった）ことを確認する
    //   4. ストアのモックを返し、呼び出し側が failTurn/scheduleTurnRetry/deferTurnRetry のどれが
    //      呼ばれたかを verify する
    private AgentStateStore dispatchWithCreateOrLoadFailure(
            RuntimeException failure, TurnRecord claimed,
            SessionRecord session) {
        AgentStateStore store = mock(AgentStateStore.class);
        when(store.markTurnFailureRecovery(anyString(), anyString(), anyString(),
                anyString(), anyString())).thenReturn(true);
        when(store.parkTurnForRuntimeRecovery(anyString(), anyString(), anyString(),
                anyString(), anyString(), anyLong())).thenReturn(true);
        when(store.findTurn("tenant", "session", "turn")).thenReturn(Optional.of(claimed));
        HarnessConnector harness = mock(HarnessConnector.class);
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn"),
                anyString(), any(Duration.class)))
                .thenReturn(Optional.of(claimed));
        when(store.requireSession("tenant", "session")).thenReturn(session);
        if (session.workspace() != null) {
            when(harness.isWorkspaceFilesAvailable()).thenReturn(true);
        }
        when(harness.createOrLoad("tenant", "session", false))
                .thenThrow(failure);
        HarnessCoordinator coordinator = new HarnessCoordinator(store, harness,
                new HarnessEventProjector(), mock(RuntimeWarmer.class),
                directExecutor(), Clock.systemUTC(),
                new ManagedAgentProperties());
        try {
            coordinator.dispatch("tenant", "session", "turn");
        } finally {
            coordinator.close();
        }
        verify(harness, never()).submit(anyString(), anyString(), anyString(),
                any(), anyString());
        return store;
    }

    // 【補足】Workspace 接続済みターンのキャンセルは、Workspace ファイルが利用可能（isWorkspaceFilesAvailable が true）に
    // なるまで待つことを検証する。モックの既定値 false のままなので、セッション確認と可用性確認だけで止まり、
    // Harness への接続やキャンセル指示、ランタイム起動は一切行わない。
    @Test
    void boundCancellationWaitsForTheWorkspaceOptIn() {
        AgentStateStore store = boundCancellingStore();
        HarnessConnector harness = mock(HarnessConnector.class);
        RuntimeWarmer warmer = mock(RuntimeWarmer.class);
        HarnessCoordinator coordinator = new HarnessCoordinator(store, harness,
                new HarnessEventProjector(), warmer, directExecutor(),
                Clock.systemUTC(), new ManagedAgentProperties());
        try {
            coordinator.cancel("tenant", "session", "turn");
            verify(store).requireSession("tenant", "session");
            verify(harness).isWorkspaceFilesAvailable();
            verifyNoMoreInteractions(harness);
            verifyNoInteractions(warmer);
        } finally {
            coordinator.close();
        }
    }

    // 【補足】上と対になる検証。ファイルが利用可能なら、接続し直さずに cancelOriginalTurn で元のプロンプトだけを
    // ピンポイントに止める（セッション全体を止める旧来の cancel は使わない）。
    @Test
    void cancelsABoundTurnThroughTheHarnessWithTheWorkspaceOptIn() {
        AgentStateStore store = boundCancellingStore();
        HarnessConnector harness = mock(HarnessConnector.class);
        when(harness.isWorkspaceFilesAvailable()).thenReturn(true);
        when(store.bindHarness(eq("tenant"), eq("session"), eq("turn"),
                anyString(), eq("boot"))).thenReturn(true);
        HarnessCoordinator coordinator = coordinator(store, harness);
        try {
            coordinator.cancel("tenant", "session", "turn");
            // The admitted Turn's boot is already bound, so the cancel never
            // attaches: an attach re-runs the Workspace authorization, which
            // a revoked grant or a draining Workspace would refuse.
            // 受付済みターンの起動インスタンスはすでにバインド済みなので、キャンセルで接続し直さない。
            // 接続すると Workspace の認可をやり直し、許可が取り消されている場合や Workspace がドレイン中の
            // 場合は拒否される。
            verify(harness, never()).createOrLoad(anyString(), anyString(),
                    anyBoolean());
            verify(harness, never()).createOrLoad(anyString(), anyString(),
                    anyBoolean(), anyBoolean());
            verify(harness).cancelOriginalTurn("tenant", "session", "prompt");
        } finally {
            coordinator.close();
        }
        verifyWorkspaceCancellationIsTargeted(harness);
    }

    // 【補足】実スレッド（newCachedThreadPool）で動かす並行処理テスト。ターンを実行中の所有者が、ストリーム受信中に
    // 別レプリカが DB に書いた CANCELLING を、リース更新（renewTurn、20ms 間隔に短縮）のついでに読み取って
    // キャンセルを Harness に伝えることを検証する。
    // CountDownLatch で「ストリーム開始」「キャンセル完了」を同期し、AtomicReference で DB の現在値を模擬している。
    // mode ごとの期待:
    //   - accepted: cancelOriginalTurn を 1 回呼ぶ
    //   - retry: 1 回目の送信が失敗（lost）するので 2 回呼ぶ（次の更新周期で再送）
    //   - lease-lost: リース更新に失敗 = もう所有者ではないので呼ばない
    //   - completed: ターンが既に完了しているので呼ばない
    @ParameterizedTest
    @ValueSource(strings = {"accepted", "retry", "lease-lost", "completed"})
    void runningOwnerObservesCancellationAfterStreamingStarts(String mode)
            throws Exception {
        AgentStateStore store = boundCancellingStore();
        TurnRecord running = turn("tenant", "session", "turn", "prompt",
                "epoch", 1);
        AtomicReference<TurnRecord> current = new AtomicReference<>(running);
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn"),
                anyString(), any(Duration.class)))
                .thenReturn(Optional.of(running));
        when(store.findTurn("tenant", "session", "turn"))
                .thenAnswer(invocation -> Optional.of(current.get()));
        when(store.renewTurn(eq("tenant"), eq("session"), eq("turn"),
                anyString(), any(Duration.class)))
                .thenReturn(!"lease-lost".equals(mode));
        HarnessConnector harness = mock(HarnessConnector.class);
        when(harness.isWorkspaceFilesAvailable()).thenReturn(true);
        when(store.bindHarness(eq("tenant"), eq("session"), eq("turn"),
                anyString(), eq("boot"))).thenReturn(true);
        when(harness.recoverManagedRuntime("tenant", "session", false))
                .thenReturn(new Attachment("boot"));
        CountDownLatch streaming = new CountDownLatch(1);
        CountDownLatch cancelled = new CountDownLatch(1);
        SourceStream stream = mock(SourceStream.class);
        when(stream.eventEpoch()).thenReturn("epoch");
        when(stream.next()).thenAnswer(invocation -> {
            cancelled.await();
            return new SourceEvent(2L, "turn_complete",
                    Map.of("stopReason", "cancelled"), "prompt", Map.of());
        }).thenReturn(null);
        when(harness.stream("tenant", "session", 1, "epoch"))
                .thenAnswer(invocation -> {
                    streaming.countDown();
                    return stream;
                });
        AtomicBoolean loseDelivery = new AtomicBoolean("retry".equals(mode));
        doAnswer(invocation -> {
            if (loseDelivery.getAndSet(false)) {
                throw new IllegalStateException("lost");
            }
            current.set(turn("tenant", "session", "turn", "prompt",
                    "epoch", 2, "CANCELLED"));
            cancelled.countDown();
            return null;
        }).when(harness).cancelOriginalTurn("tenant", "session", "prompt");
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getDispatch().setLeaseRenewInterval(Duration.ofMillis(20));
        ExecutorService executor = Executors.newCachedThreadPool();
        HarnessCoordinator coordinator = new HarnessCoordinator(store, harness,
                new HarnessEventProjector(), mock(RuntimeWarmer.class),
                executor, Clock.systemUTC(), properties);
        try {
            coordinator.dispatch("tenant", "session", "turn");
            assertTrue(streaming.await(2, TimeUnit.SECONDS));
            // Another API replica persists this state without calling the
            // running owner's coordinator directly.
            // 別の API レプリカが、処理中の所有者のコーディネーターを直接呼ばずにこの状態を永続化する。
            current.set(turn("tenant", "session", "turn", "prompt",
                    "epoch", 1, "completed".equals(mode)
                            ? "COMPLETED" : "CANCELLING"));
            verify(store, timeout(2_000).atLeastOnce()).renewTurn(eq("tenant"),
                    eq("session"), eq("turn"), anyString(),
                    any(Duration.class));
            if ("accepted".equals(mode) || "retry".equals(mode)) {
                assertTrue(cancelled.await(2, TimeUnit.SECONDS));
                verify(harness, timeout(2_000).times(
                        "retry".equals(mode) ? 2 : 1))
                        .cancelOriginalTurn("tenant", "session", "prompt");
            } else {
                verify(harness, after(200).never()).cancelOriginalTurn(anyString(),
                        anyString(), anyString());
            }
            verify(harness, never()).cancel(anyString(), anyString());
        } finally {
            cancelled.countDown();
            coordinator.close();
            executor.shutdownNow();
        }
    }

    // 【補足】テスト用ヘルパー: 既定設定・即時実行 Executor・Warmer モックでコーディネーターを作る。
    private static HarnessCoordinator coordinator(AgentStateStore store,
            HarnessConnector harness) {
        return new HarnessCoordinator(store, harness,
                new HarnessEventProjector(), mock(RuntimeWarmer.class),
                directExecutor(), Clock.systemUTC(),
                new ManagedAgentProperties());
    }

    // #14135: a half-open stream ends with the typed idle outcome. That is a
    // transient stream failure: the admitted Turn waits for a retry that
    // re-attaches, and the silence alone never settles or cancels it.
    // #14135。半開きのストリームは型で識別できるアイドル結果で終わる。これは一時的なストリーム障害
    // なので、受付済みターンは再試行による再接続を待つ。無応答だけで確定もキャンセルもしない。
    @Test
    void anIdleStreamRetriesTheAdmittedTurnWithoutSettlingIt() {
        AgentStateStore store = boundCancellingStore();
        TurnRecord running = turn("tenant", "session", "turn", "prompt",
                "epoch", 1);
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn"),
                anyString(), any(Duration.class)))
                .thenReturn(Optional.of(running));
        when(store.findTurn("tenant", "session", "turn"))
                .thenReturn(Optional.of(running));
        HarnessConnector harness = mock(HarnessConnector.class);
        when(harness.isWorkspaceFilesAvailable()).thenReturn(true);
        when(store.bindHarness(eq("tenant"), eq("session"), eq("turn"),
                anyString(), eq("boot"))).thenReturn(true);
        when(harness.recoverManagedRuntime("tenant", "session", false))
                .thenReturn(new Attachment("boot"));
        SourceStream stream = mock(SourceStream.class);
        when(stream.eventEpoch()).thenReturn("epoch");
        when(stream.next()).thenThrow(
                mock(HarnessStreamIdleFailure.class));
        when(harness.stream("tenant", "session", 1, "epoch"))
                .thenReturn(stream);
        ch.qos.logback.classic.Logger coordinatorLog =
                (ch.qos.logback.classic.Logger) LoggerFactory.getLogger(
                        HarnessCoordinator.class);
        ListAppender<ILoggingEvent> logged = new ListAppender<>();
        logged.start();
        coordinatorLog.addAppender(logged);
        HarnessCoordinator coordinator = new HarnessCoordinator(store, harness,
                new HarnessEventProjector(), mock(RuntimeWarmer.class),
                directExecutor(), Clock.systemUTC(),
                new ManagedAgentProperties());
        try {
            coordinator.dispatch("tenant", "session", "turn");
        } finally {
            coordinator.close();
            coordinatorLog.detachAppender(logged);
        }
        verify(stream).close();
        verify(store).scheduleTurnRetry(eq("tenant"), eq("session"),
                eq("turn"), anyString(), anyLong(), eq(false));
        verify(store, never()).failTurn(anyString(), anyString(),
                anyString(), anyString(), anyString(), anyString());
        verify(harness, never()).cancel(anyString(), anyString());
        // Operators tell the liveness timeout from a reset socket or a
        // server that ended the stream by the failure the retry names.
        // 再試行が示す障害の種類により、運用者は生存確認のタイムアウトとソケットのリセットやサーバー側の
        // ストリーム終了を区別できる。
        assertThat(logged.list).anySatisfy(event -> {
            assertThat(event.getLevel()).isEqualTo(Level.WARN);
            assertThat(event.getFormattedMessage())
                    .contains("will retry")
                    .contains("failure=HarnessStreamIdleFailure");
        });
    }

    // 【補足】ストリームが終端イベントなしで閉じ、ストア側が「アクション待ち（例: 利用者の承認待ち）として保留できる」
    // と判定した（parkTurnForAction が true）場合、一時障害扱いの再試行や失敗にせず、そこで処理を終えることを検証する。
    // ArgumentCaptor で claimTurn に渡したリース所有者 ID を捕まえ、保留時に同じ ID を使っていることを確認する。
    @Test
    void aCertifiedActionParkEndsTheDriveWithoutATransientRetry() {
        AgentStateStore store = boundCancellingStore();
        TurnRecord running = turn("tenant", "session", "turn", "prompt", "epoch", 1);
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn"),
                anyString(), any(Duration.class))).thenReturn(Optional.of(running));
        when(store.findTurn("tenant", "session", "turn")).thenReturn(Optional.of(running));
        when(store.bindHarness(eq("tenant"), eq("session"), eq("turn"),
                anyString(), eq("boot"))).thenReturn(true);
        when(store.parkTurnForAction(eq("tenant"), eq("session"), eq("turn"), anyString()))
                .thenReturn(true);
        HarnessConnector harness = mock(HarnessConnector.class);
        when(harness.isWorkspaceFilesAvailable()).thenReturn(true);
        when(harness.recoverManagedRuntime("tenant", "session", false))
                .thenReturn(new Attachment("boot"));
        SourceStream stream = mock(SourceStream.class);
        when(stream.eventEpoch()).thenReturn("epoch");
        when(stream.next()).thenReturn(null);
        when(harness.stream("tenant", "session", 1, "epoch")).thenReturn(stream);
        HarnessCoordinator coordinator = coordinator(store, harness);
        try {
            coordinator.dispatch("tenant", "session", "turn");
        } finally {
            coordinator.close();
        }

        // The park presents the lease this drive claimed, never the stale row's owner.
        // 保留処理は、この処理が取得したリースを提示する。古い行の所有者を使わない。
        ArgumentCaptor<String> owner = ArgumentCaptor.forClass(String.class);
        verify(store).claimTurn(eq("tenant"), eq("session"), eq("turn"),
                owner.capture(), any(Duration.class));
        verify(store).parkTurnForAction("tenant", "session", "turn", owner.getValue());
        verify(store, never()).scheduleTurnRetry(anyString(), anyString(),
                anyString(), anyString(), anyLong(), anyBoolean());
        verify(store, never()).failTurn(anyString(), anyString(), anyString(),
                anyString(), anyString(), anyString());
        verify(stream).close();
    }

    // 【補足】ストリームが静かになった（新しいイベントが来ない）とき、Harness 側の復旧ブロック状態
    // （stream.recoveryBlocked）を確認し、ブロック中なら HARNESS_RECOVERY_BLOCKED として保留することを検証する。
    // 仮想スレッド（newVirtualThreadPerTaskExecutor）で実際に並行実行し、複数の CountDownLatch で順序を制御する。
    //   - idle: イベントが来ない → 保留
    //   - controls: 制御用イベント（managed_journal_event）だけが流れ続ける → 実質無活動とみなし保留
    //   - terminal / transport-error: 確認中に終端イベントが届く → 保留せず終端として記録
    // どの場合も再試行・失敗・キャンセル・プロンプト再送・継続（continueManagedRuntime）はしない。
    @org.junit.jupiter.params.ParameterizedTest
    @org.junit.jupiter.params.provider.ValueSource(strings = {"idle", "controls", "terminal", "transport-error"})
    void anInactiveRecoveryBlockedStreamParksWithoutSettlingOrReplaying(String mode) throws Exception {
        boolean terminalAtProbe = "terminal".equals(mode) || "transport-error".equals(mode);
        AgentStateStore store = boundCancellingStore();
        TurnRecord running = turn("tenant", "session", "turn", "prompt", "epoch", 1);
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn"),
                anyString(), any(Duration.class))).thenReturn(Optional.of(running));
        when(store.findTurn("tenant", "session", "turn")).thenReturn(Optional.of(running));
        when(store.renewTurn(anyString(), anyString(), anyString(), anyString(), any(Duration.class)))
                .thenReturn(true);
        when(store.bindHarness(eq("tenant"), eq("session"), eq("turn"), anyString(), eq("boot")))
                .thenReturn(true);
        HarnessConnector harness = mock(HarnessConnector.class);
        when(harness.isWorkspaceFilesAvailable()).thenReturn(true);
        when(harness.recoverManagedRuntime("tenant", "session", false)).thenReturn(new Attachment("boot"));
        SourceStream stream = mock(SourceStream.class);
        when(stream.eventEpoch()).thenReturn("epoch");
        CountDownLatch closed = new CountDownLatch(1);
        CountDownLatch emitTerminal = new CountDownLatch(1);
        CountDownLatch terminalQueued = new CountDownLatch(1);
        var sequence = new java.util.concurrent.atomic.AtomicLong(1);
        when(stream.next()).thenAnswer(ignored -> {
            if ("controls".equals(mode) && !closed.await(2, TimeUnit.SECONDS)) {
                return new SourceEvent(sequence.incrementAndGet(), "managed_journal_event",
                        Map.of(), null, Map.of());
            }
            if (terminalAtProbe) {
                if (sequence.getAndIncrement() == 1) {
                    emitTerminal.await();
                    return new SourceEvent(2L, "turn_complete", Map.of("stopReason", "end_turn"),
                            "prompt", Map.of());
                }
                terminalQueued.countDown();
            }
            closed.await();
            return null;
        });
        when(stream.recoveryBlocked(anyLong())).thenAnswer(ignored -> {
            if (terminalAtProbe) {
                emitTerminal.countDown();
                assertThat(terminalQueued.await(5, TimeUnit.SECONDS)).isTrue();
            }
            if ("transport-error".equals(mode)) {
                throw mock(HarnessTransportFailure.class);
            }
            return true;
        });
        doAnswer(ignored -> {
            closed.countDown();
            return null;
        }).when(stream).close();
        when(harness.stream("tenant", "session", 1, "epoch")).thenReturn(stream);
        when(store.markTurnRecoveryBlocked(anyString(), anyString(), anyString(),
                anyString(), anyString(), anyString())).thenReturn(true);
        ExecutorService executor = Executors.newVirtualThreadPerTaskExecutor();
        HarnessCoordinator coordinator = new HarnessCoordinator(store, harness,
                new HarnessEventProjector(), mock(RuntimeWarmer.class), executor,
                Clock.systemUTC(), new ManagedAgentProperties());
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(20);
        try {
            coordinator.dispatch("tenant", "session", "turn");
            if (terminalAtProbe) {
                verify(store, timeout(20_000)).recordHarnessEvents(eq("tenant"), eq("session"),
                        eq("turn"), anyString(), eq("epoch"), argThat(events -> events.size() == 1
                                && events.get(0).sourceId() == 2 && events.get(0).projection().terminal()));
                verify(store, never()).markTurnRecoveryBlocked(anyString(), anyString(), anyString(),
                        anyString(), anyString(), anyString());
            } else {
                verify(store, timeout(20_000)).markTurnRecoveryBlocked(eq("tenant"), eq("session"),
                        eq("turn"), anyString(), eq(AgentStateStore.HARNESS_RECOVERY_BLOCKED), anyString());
            }
            assertThat(closed.await(Math.max(0, deadline - System.nanoTime()),
                    TimeUnit.NANOSECONDS)).isTrue();
        } finally {
            coordinator.close();
            executor.shutdownNow();
        }
        verify(stream).close();
        verify(store, never()).scheduleTurnRetry(anyString(), anyString(), anyString(),
                anyString(), anyLong(), anyBoolean());
        verify(store, never()).failTurn(anyString(), anyString(), anyString(),
                anyString(), anyString(), anyString());
        verify(harness, never()).cancel(anyString(), anyString());
        verify(harness, never()).submit(anyString(), anyString(), anyString(), any(), anyString());
        verify(harness, never()).continueManagedRuntime(anyString(), anyString(), anyString(), anyString(), anyString());
    }

    // 【補足】共通検証ヘルパー: Workspace 接続済みセッションでは、セッション全体を止める旧来のキャンセル系 API
    // （cancel・引数 2 個の recoverManagedCancellation 等）を使わず、プロンプト単位のキャンセルだけを使ったことを確認する。
    private static void verifyWorkspaceCancellationIsTargeted(HarnessConnector harness) {
        verify(harness, never()).cancel(anyString(), anyString());
        verify(harness, never()).recoverManagedCancellation(anyString(), anyString());
        verify(harness, never()).recoverManagedFailureCancellation(anyString(), anyString(), anyString(), anyString());
        verify(harness, never()).recoverManagedRuntime(anyString(), anyString(), eq(true));
    }

    // 【補足】テスト用ヘルパー: CANCELLING のターン（epoch 受付済み）と、Workspace 接続済みセッションを返す
    // ストアのモック。キャンセル・ストリーム系テストの共通前提。
    private static AgentStateStore boundCancellingStore() {
        AgentStateStore store = mock(AgentStateStore.class);
        when(store.findTurn("tenant", "session", "turn")).thenReturn(Optional.of(
                turn("tenant", "session", "turn", "prompt", "epoch", 1,
                        "CANCELLING")));
        when(store.requireSession("tenant", "session")).thenReturn(
                new SessionRecord("tenant", "session", "qwen-code", null,
                        null, "ACTIVE", "boot", "epoch", 1, 1, 0, 1, 1, null, 1,
                        new ContextBinding("tenant", "ws-a", 1,
                                "storage-a", ".", "config-a", 1), "yolo", "hosted-workspace-files/1"));
        return store;
    }

    // 【補足】旧来方式のセッションで、ランタイム復旧の結果が確定しておりキャンセル準備も完了している場合の
    // キャンセル処理を検証する。流れ:
    //   1. recoverManagedRuntime(..., true) で新しい起動インスタンス（boot-new / epoch-new）に復旧
    //   2. bindRecoveredHarness で DB 上の接続先を boot-old → boot-new に付け替え
    //   3. recordRecoveryAdmission で旧 epoch → 新 epoch の対応とイベント位置（7）を記録してから
    //      cancelManagedRuntime（checkpoint/activation 指定）を呼ぶ（InOrder で順序確認）
    //   4. ストリームから turn.cancelled（CANCELLED）イベントを受け取り記録する
    // ウォームアップ・環境準備イベント・プロンプト継続は行わない（キャンセルが目的なので）。
    @Test
    void cancelsKnownSettledRecoveredRuntimeAndStreamsCancellation() {
        String tenantId = "tenant-recovery-cancel";
        String sessionId = "session-recovery-cancel";
        String turnId = "turn-recovery-cancel";
        String promptId = "11111111-1111-4111-8111-111111111111";
        SessionRecord session = new SessionRecord(tenantId, sessionId,
                "qwen-code", null, "ACTIVE", "boot-old", "epoch-old", 7,
                0, 1, 1, null, 1);
        TurnRecord claimed = turn(tenantId, sessionId, turnId, promptId,
                "epoch-old", 7, "CANCELLING");
        TurnRecord recovered = turn(tenantId, sessionId, turnId, promptId,
                "epoch-new", 7, "CANCELLING");

        AgentStateStore store = mock(AgentStateStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
        ExecutorService executor = directExecutor();
        HarnessRuntimeRecovery recovery = mock(HarnessRuntimeRecovery.class);
        when(recovery.hasUnknownOutcome()).thenReturn(false);
        when(recovery.isCancellationReady()).thenReturn(true);
        when(recovery.getCheckpointId()).thenReturn("checkpoint-1");
        when(recovery.getActivationId()).thenReturn("activation-1");
        when(runtimeWarmer.isEnabled()).thenReturn(true);
        when(store.claimTurn(eq(tenantId), eq(sessionId), eq(turnId),
                anyString(), any(Duration.class)))
                .thenReturn(Optional.of(claimed));
        when(store.requireSession(tenantId, sessionId)).thenReturn(session);
        when(harness.recoverManagedRuntime(tenantId, sessionId, true))
                .thenReturn(new Attachment("boot-new", recovery, 2L,
                        "epoch-new"));
        when(store.bindRecoveredHarness(eq(tenantId), eq(sessionId),
                eq(turnId), anyString(), eq("boot-old"), eq("boot-new")))
                .thenReturn(true);
        when(store.findTurn(tenantId, sessionId, turnId))
                .thenReturn(Optional.of(claimed), Optional.of(recovered));
        when(harness.cancelManagedRuntime(tenantId, sessionId, promptId,
                "checkpoint-1", "activation-1"))
                .thenReturn(new Admission(4, "epoch-new"));
        when(harness.stream(tenantId, sessionId, 7, "epoch-new"))
                .thenReturn(cancelledStream(promptId));

        HarnessCoordinator coordinator = new HarnessCoordinator(store,
                harness, new HarnessEventProjector(), runtimeWarmer, executor,
                Clock.systemUTC(), new ManagedAgentProperties());
        try {
            coordinator.dispatch(tenantId, sessionId, turnId);
        } finally {
            coordinator.close();
        }

        verify(harness).cancelManagedRuntime(tenantId, sessionId, promptId,
                "checkpoint-1", "activation-1");
        verify(harness, never()).continueManagedRuntime(anyString(),
                anyString(), anyString(), anyString(), anyString());
        verify(harness, never()).cancel(anyString(), anyString());
        verify(runtimeWarmer, never()).warm(anyString());
        verify(store, never()).appendPublicEventIfAbsent(eq(tenantId),
                eq(sessionId), eq(turnId), eq("environment.provisioning"),
                any(), eq(false), anyString());
        InOrder recoveryOrder = inOrder(store, harness);
        recoveryOrder.verify(store).recordRecoveryAdmission(eq(tenantId),
                eq(sessionId), eq(turnId), anyString(), eq("epoch-old"),
                eq("epoch-old"), eq("epoch-new"), eq(7L));
        recoveryOrder.verify(harness).cancelManagedRuntime(tenantId,
                sessionId, promptId, "checkpoint-1", "activation-1");
        verify(store).recordHarnessEvents(eq(tenantId), eq(sessionId),
                eq(turnId), anyString(), eq("epoch-new"),
                argThat(events -> {
                    HarnessEvent event = events.get(0);
                    return event.projection() != null
                            && "turn.cancelled".equals(
                                    event.projection().type())
                            && "CANCELLED".equals(
                                    event.projection().terminalStatus());
                }));
        verify(store, never()).failTurn(anyString(), anyString(), anyString(),
                anyString(), anyString(), anyString());
    }

    // 【補足】上と同様だが、セッションにまだ epoch が無い（初回のターン）状態からの復旧キャンセル。
    // 旧 epoch は null として recordRecoveryAdmission を記録し、イベント位置 0 からストリームを読むことを検証する。
    @Test
    void cancelsInitialResultsReadyRecoveryAndStreamsCancellation() {
        String tenantId = "tenant-results-ready-cancel";
        String sessionId = "session-results-ready-cancel";
        String turnId = "turn-results-ready-cancel";
        String promptId = "11111111-1111-4111-8111-111111111111";
        SessionRecord session = new SessionRecord(tenantId, sessionId,
                "qwen-code", null, "ACTIVE", "boot-old", null, 0,
                0, 1, 1, null, 1);
        TurnRecord claimed = turn(tenantId, sessionId, turnId, promptId,
                null, 0, "CANCELLING");
        TurnRecord recovered = turn(tenantId, sessionId, turnId, promptId,
                "epoch-new", 0, "CANCELLING");

        AgentStateStore store = mock(AgentStateStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
        ExecutorService executor = directExecutor();
        HarnessRuntimeRecovery recovery = mock(HarnessRuntimeRecovery.class);
        when(recovery.hasUnknownOutcome()).thenReturn(false);
        when(recovery.isCancellationReady()).thenReturn(true);
        when(recovery.getCheckpointId()).thenReturn("checkpoint-1");
        when(recovery.getActivationId()).thenReturn("activation-1");
        when(runtimeWarmer.isEnabled()).thenReturn(false);
        when(store.claimTurn(eq(tenantId), eq(sessionId), eq(turnId),
                anyString(), any(Duration.class)))
                .thenReturn(Optional.of(claimed));
        when(store.requireSession(tenantId, sessionId)).thenReturn(session);
        when(harness.recoverManagedRuntime(tenantId, sessionId, true))
                .thenReturn(new Attachment("boot-new", recovery, 2L,
                        "epoch-new"));
        when(store.bindRecoveredHarness(eq(tenantId), eq(sessionId),
                eq(turnId), anyString(), eq("boot-old"), eq("boot-new")))
                .thenReturn(true);
        when(store.findTurn(tenantId, sessionId, turnId))
                .thenReturn(Optional.of(claimed), Optional.of(recovered));
        when(harness.cancelManagedRuntime(tenantId, sessionId, promptId,
                "checkpoint-1", "activation-1"))
                .thenReturn(new Admission(4, "epoch-new"));
        when(harness.stream(tenantId, sessionId, 0, "epoch-new"))
                .thenReturn(cancelledStream(promptId));

        HarnessCoordinator coordinator = new HarnessCoordinator(store,
                harness, new HarnessEventProjector(), runtimeWarmer, executor,
                Clock.systemUTC(), new ManagedAgentProperties());
        try {
            coordinator.dispatch(tenantId, sessionId, turnId);
        } finally {
            coordinator.close();
        }

        verify(store).recordRecoveryAdmission(eq(tenantId), eq(sessionId),
                eq(turnId), anyString(), eq(null), eq(null), eq("epoch-new"),
                eq(0L));
        verify(harness).stream(tenantId, sessionId, 0, "epoch-new");
        verify(harness).cancelManagedRuntime(tenantId, sessionId, promptId,
                "checkpoint-1", "activation-1");
        verify(harness, never()).continueManagedRuntime(anyString(),
                anyString(), anyString(), anyString(), anyString());
        verify(store).recordHarnessEvents(eq(tenantId), eq(sessionId),
                eq(turnId), anyString(), eq("epoch-new"),
                argThat(events -> "turn.cancelled".equals(
                        events.get(0).projection().type())));
    }

    // 【補足】復旧後も epoch が変わらない（同じ epoch-new のまま）場合のキャンセル。epoch の付け替えが不要なので
    // recordRecoveryAdmission は呼ばず、DB に保存済みの操作前カーソル（イベント位置 2）からストリームを読む。
    // Harness が返した位置（5）ではなく保存済みの位置から読むことで、その間のイベントを取りこぼさない。
    // 復旧結果が不明（unknownOutcome=true）でも、キャンセル準備が完了していれば同じく処理できることも確認する。
    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void cancelsSameEpochInitialResultsReadyFromStoredPreOperationCursor(
            boolean unknownOutcome) {
        String tenantId = "tenant-results-ready-same-epoch";
        String sessionId = "session-results-ready-same-epoch";
        String turnId = "turn-results-ready-same-epoch";
        String promptId = "11111111-1111-4111-8111-111111111111";
        SessionRecord session = new SessionRecord(tenantId, sessionId,
                "qwen-code", null, "ACTIVE", "boot-new", "epoch-new", 2,
                0, 1, 1, null, 1);
        TurnRecord claimed = turn(tenantId, sessionId, turnId, promptId,
                "epoch-new", 2, "CANCELLING");

        AgentStateStore store = mock(AgentStateStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
        ExecutorService executor = directExecutor();
        HarnessRuntimeRecovery recovery = mock(HarnessRuntimeRecovery.class);
        when(recovery.hasUnknownOutcome()).thenReturn(unknownOutcome);
        when(recovery.isCancellationReady()).thenReturn(true);
        when(recovery.getCheckpointId()).thenReturn("checkpoint-1");
        when(recovery.getActivationId()).thenReturn("activation-1");
        when(runtimeWarmer.isEnabled()).thenReturn(false);
        when(store.claimTurn(eq(tenantId), eq(sessionId), eq(turnId),
                anyString(), any(Duration.class)))
                .thenReturn(Optional.of(claimed));
        when(store.requireSession(tenantId, sessionId)).thenReturn(session);
        when(harness.recoverManagedRuntime(tenantId, sessionId, true))
                .thenReturn(new Attachment("boot-new", recovery, 5L,
                        "epoch-new"));
        when(store.bindRecoveredHarness(eq(tenantId), eq(sessionId),
                eq(turnId), anyString(), eq("boot-new"), eq("boot-new")))
                .thenReturn(true);
        when(store.findTurn(tenantId, sessionId, turnId))
                .thenReturn(Optional.of(claimed));
        when(harness.cancelManagedRuntime(tenantId, sessionId, promptId,
                "checkpoint-1", "activation-1"))
                .thenReturn(new Admission(2, "epoch-new"));
        when(harness.stream(tenantId, sessionId, 2, "epoch-new"))
                .thenReturn(cancelledStream(promptId));

        HarnessCoordinator coordinator = new HarnessCoordinator(store,
                harness, new HarnessEventProjector(), runtimeWarmer, executor,
                Clock.systemUTC(), new ManagedAgentProperties());
        try {
            coordinator.dispatch(tenantId, sessionId, turnId);
        } finally {
            coordinator.close();
        }

        verify(harness).cancelManagedRuntime(tenantId, sessionId, promptId,
                "checkpoint-1", "activation-1");
        verify(store, never()).recordRecoveryAdmission(anyString(), anyString(),
                anyString(), anyString(), anyString(), anyString(),
                anyString(), anyLong());
        verify(harness).stream(tenantId, sessionId, 2, "epoch-new");
        verify(store).recordHarnessEvents(eq(tenantId), eq(sessionId),
                eq(turnId), anyString(), eq("epoch-new"),
                argThat(events -> "turn.cancelled".equals(
                        events.get(0).projection().type())));
    }

    // 【補足】復旧結果が不明（hasUnknownOutcome=true）でキャンセル準備も無い場合、Harness に何も指示せず、
    // 偽の終端イベント（「キャンセル済み」等）も作らずに、上限付きのキャンセル再試行へ回すことを検証する。
    @Test
    void blocksUnknownRecoveredRuntimeCancellationWithoutForgingTerminal() {
        String tenantId = "tenant-recovery-unknown";
        String sessionId = "session-recovery-unknown";
        String turnId = "turn-recovery-unknown";
        String promptId = "11111111-1111-4111-8111-111111111111";
        SessionRecord session = new SessionRecord(tenantId, sessionId,
                "qwen-code", null, "ACTIVE", "boot-old", "epoch-old", 7,
                0, 1, 1, null, 1);
        TurnRecord claimed = turn(tenantId, sessionId, turnId, promptId,
                "epoch-old", 7, "CANCELLING");

        AgentStateStore store = mock(AgentStateStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
        ExecutorService executor = directExecutor();
        HarnessRuntimeRecovery recovery = mock(HarnessRuntimeRecovery.class);
        when(recovery.hasUnknownOutcome()).thenReturn(true);
        when(runtimeWarmer.isEnabled()).thenReturn(false);
        when(store.claimTurn(eq(tenantId), eq(sessionId), eq(turnId),
                anyString(), any(Duration.class)))
                .thenReturn(Optional.of(claimed));
        when(store.requireSession(tenantId, sessionId)).thenReturn(session);
        when(harness.recoverManagedRuntime(tenantId, sessionId, true))
                .thenReturn(new Attachment("boot-new", recovery, 2L,
                        "epoch-new"));

        HarnessCoordinator coordinator = new HarnessCoordinator(store,
                harness, new HarnessEventProjector(), runtimeWarmer, executor,
                Clock.systemUTC(), new ManagedAgentProperties());
        try {
            coordinator.dispatch(tenantId, sessionId, turnId);
        } finally {
            coordinator.close();
        }

        // The pending cancel keeps its bounded retry; no terminal is forged.
        // 保留中のキャンセルは上限付きの再試行を続け、終端状態を見込みで作らない。
        verify(store).scheduleTurnRetry(eq(tenantId), eq(sessionId), eq(turnId),
                anyString(), anyLong(), eq(true));
        verify(store, never()).failTurn(eq(tenantId), eq(sessionId), eq(turnId),
                anyString(), anyString(), anyString());
        verify(harness, never()).cancelManagedRuntime(anyString(), anyString(),
                anyString(), anyString(), anyString());
        verify(harness, never()).continueManagedRuntime(anyString(),
                anyString(), anyString(), anyString(), anyString());
        verify(harness, never()).cancel(anyString(), anyString());
        verify(harness, never()).stream(anyString(), anyString(), anyLong(),
                anyString());
        verify(store, never()).recordHarnessEvents(anyString(), anyString(),
                anyString(), anyString(), anyString(), any());
    }

    // 【補足】送信（submit）または継続（continueManagedRuntime）の途中で Harness 側のセッションが消えた
    // （404 hosted_session_not_found → HarnessAttachmentLostFailure）場合に、復旧をやり直して新しい
    // 起動インスタンス（boot-new / epoch-new）とイベント位置（watermark=9）に正しく付け替えることを検証する。
    // このテストはモックで DB の状態遷移を模擬している（AtomicReference の current/sessionBoot/sessionEpoch が
    // DB の行に相当し、bindHarness 等の thenAnswer が条件付き更新（CAS）のルールを再現する）。
    //   - path=submit: 未受付ターン。1 回目の submit が消失 → 再復旧 → 2 回目は 409（受付済みで復旧が必要）
    //     → コード付き 409 の分岐が継続処理を行う
    //   - path=continue: 受付済みターン。旧 checkpoint での継続が消失 → 再復旧 → 新 checkpoint で継続
    //   - vanishesAgain=true: 2 回目も消失 → 通常の再試行（scheduleTurnRetry）に回しストリームは開かない
    // どの場合も最終失敗（failTurn）にはしない。
    @ParameterizedTest
    @CsvSource({"submit,false", "continue,false", "submit,true", "continue,true"})
    void vanishedAdmissionReentersRecoveryAndBindsTheNewWatermark(String path, boolean vanishesAgain) {
        boolean continuing = "continue".equals(path);
        var claimed = turn("tenant", "session", "turn", "prompt", continuing ? "epoch-old" : null, 0,
                continuing, 0);
        var current = new AtomicReference<>(claimed);
        var sessionBoot = new AtomicReference<>("boot-old");
        var sessionEpoch = new AtomicReference<>("epoch-old");
        var store = mock(AgentStateStore.class);
        var harness = mock(HarnessConnector.class);
        var runtime = mock(RuntimeWarmer.class);
        var recovered = mock(HarnessRuntimeRecovery.class);
        when(recovered.isContinuationReady()).thenReturn(true);
        when(recovered.getCheckpointId()).thenReturn("checkpoint-new");
        when(recovered.getActivationId()).thenReturn("activation-new");
        var oldRecovery = mock(HarnessRuntimeRecovery.class);
        when(oldRecovery.isContinuationReady()).thenReturn(true);
        when(oldRecovery.getCheckpointId()).thenReturn("checkpoint-old");
        when(oldRecovery.getActivationId()).thenReturn("activation-old");
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn"), anyString(), any(Duration.class)))
                .thenReturn(Optional.of(claimed));
        when(store.requireSession("tenant", "session")).thenAnswer(call -> new SessionRecord("tenant", "session",
                "qwen-code", null, "ACTIVE", sessionBoot.get(), sessionEpoch.get(), 0, 0, 1, 1, null, 1));
        when(store.findTurn("tenant", "session", "turn")).thenAnswer(call -> Optional.of(current.get()));
        when(store.bindHarness(eq("tenant"), eq("session"), eq("turn"), anyString(), anyString()))
                .thenAnswer(call -> {
                    String boot = call.getArgument(4);
                    if (boot.equals(sessionBoot.get())) {
                        return true;
                    }
                    if (current.get().submissionAttempted() || current.get().harnessEventEpoch() != null) {
                        return false;
                    }
                    sessionBoot.set(boot);
                    return true;
                });
        when(store.bindRecoveredHarness(eq("tenant"), eq("session"), eq("turn"), anyString(),
                anyString(), anyString())).thenAnswer(call -> {
                    if (!current.get().submissionAttempted() || current.get().harnessEventEpoch() == null
                            || !sessionBoot.get().equals(call.getArgument(4))) {
                        return false;
                    }
                    sessionBoot.set(call.getArgument(5));
                    return true;
                });
        when(store.withdrawSubmissionAttempted(eq("tenant"), eq("session"), eq("turn"), anyString()))
                .thenAnswer(call -> {
                    assertThat(current.get().harnessEventEpoch()).isNull();
                    current.set(turn("tenant", "session", "turn", "prompt", null, 0, false, 0));
                    return true;
                });
        doAnswer(call -> {
            assertThat(current.get().harnessEventEpoch()).isNull();
            current.set(turn("tenant", "session", "turn", "prompt", null, 0, true, 0));
            return null;
        }).when(store).markSubmissionAttempted(eq("tenant"), eq("session"), eq("turn"), anyString());
        doAnswer(call -> {
            TurnRecord row = current.get();
            assertThat(row.submissionAttempted()).isTrue();
            assertThat((String) call.getArgument(4)).isEqualTo(row.harnessEventEpoch());
            assertThat((String) call.getArgument(5)).isEqualTo(sessionEpoch.get());
            current.set(turn("tenant", "session", "turn", "prompt", call.getArgument(6), call.getArgument(7),
                    row.status(), row.submissionAttempted(), row.retryCount()));
            sessionEpoch.set(call.getArgument(6));
            return null;
        }).when(store).recordRecoveryAdmission(eq("tenant"), eq("session"), eq("turn"), anyString(),
                any(), any(), anyString(), anyLong());
        when(harness.recoverManagedRuntime("tenant", "session", false))
                .thenReturn(new Attachment("boot-old", continuing ? oldRecovery : null, 0L, "epoch-old"),
                        new Attachment("boot-new", recovered, 9L, "epoch-new"));
        var lost = new HarnessAttachmentLostFailure(new HarnessHttpFailure("gone", null, 404,
                "{\"code\":\"hosted_session_not_found\"}", Map.of("code", "hosted_session_not_found")));
        var submits = new AtomicInteger();
        when(harness.submit(eq("tenant"), eq("session"), eq("prompt"), any(), anyString())).thenAnswer(call -> {
            assertThat(current.get().submissionAttempted()).isTrue();
            if (submits.getAndIncrement() == 0 || vanishesAgain) {
                throw lost;
            }
            throw new HarnessHttpFailure("already admitted", null, 409,
                    "{\"code\":\"hosted_prompt_recovery_required\"}", Map.of("code", "hosted_prompt_recovery_required"));
        });
        when(harness.continueManagedRuntime("tenant", "session", "prompt", "checkpoint-old", "activation-old"))
                .thenThrow(lost);
        when(harness.continueManagedRuntime("tenant", "session", "prompt", "checkpoint-new", "activation-new"))
                .thenAnswer(call -> {
                    if (vanishesAgain) {
                        throw lost;
                    }
                    return new Admission(9, "epoch-new");
                });
        var stream = mock(SourceStream.class);
        when(stream.eventEpoch()).thenReturn("epoch-new");
        when(stream.next()).thenReturn(new SourceEvent(10L, "turn_complete", Map.of("stopReason", "end_turn"),
                "prompt", Map.of())).thenReturn(null);
        // F1: both arms consume from the continuation's admission — the
        // epoch-less arm drives the continuation-ready park itself.
        // F1。両分岐とも継続処理の受付から読み始める。epoch のない分岐は継続可能な保留を自ら処理する。
        when(harness.stream("tenant", "session", 9L, "epoch-new")).thenReturn(stream);
        var coordinator = new HarnessCoordinator(store, harness, new HarnessEventProjector(), runtime,
                directExecutor(), Clock.systemUTC(), new ManagedAgentProperties());
        try {
            coordinator.dispatch("tenant", "session", "turn");
        } finally {
            coordinator.close();
        }
        verify(harness, times(2)).recoverManagedRuntime("tenant", "session", false);
        verify(harness, times(continuing ? 0 : 2)).submit(eq("tenant"), eq("session"), eq("prompt"), any(), anyString());
        var order = inOrder(store, harness);
        if (continuing) {
            order.verify(store).bindRecoveredHarness(eq("tenant"), eq("session"), eq("turn"), anyString(),
                    eq("boot-old"), eq("boot-new"));
            order.verify(store).recordRecoveryAdmission(eq("tenant"), eq("session"), eq("turn"), anyString(),
                    eq("epoch-old"), eq("epoch-old"), eq("epoch-new"), eq(0L));
            order.verify(harness).continueManagedRuntime("tenant", "session", "prompt", "checkpoint-new", "activation-new");
        } else {
            // The recovery arm still never takes an epoch-less Turn; the
            // coded-409 arm drives the continuation-ready park itself (F1).
            // 復旧分岐は引き続き epoch のないターンを受け取らない。コード付き 409 の分岐が継続可能な保留を
            // 自ら処理する（F1）。
            verify(harness, times(vanishesAgain ? 0 : 1)).continueManagedRuntime(
                    "tenant", "session", "prompt", "checkpoint-new", "activation-new");
            verify(store, never()).bindRecoveredHarness(anyString(), anyString(), anyString(), anyString(),
                    anyString(), anyString());
        }
        if (vanishesAgain) {
            verify(store).scheduleTurnRetry(eq("tenant"), eq("session"), eq("turn"),
                    anyString(), anyLong(), eq(false));
            verify(harness, never()).stream(anyString(), anyString(), anyLong(), anyString());
        } else {
            order.verify(store).recordRecoveryAdmission(eq("tenant"), eq("session"), eq("turn"), anyString(),
                    eq(continuing ? "epoch-new" : null), eq(continuing ? "epoch-new" : "epoch-old"),
                    eq("epoch-new"), eq(continuing ? 9L : 0L));
            if (!continuing) {
                order.verify(harness).continueManagedRuntime("tenant", "session", "prompt",
                        "checkpoint-new", "activation-new");
                order.verify(store).recordRecoveryAdmission(eq("tenant"), eq("session"), eq("turn"), anyString(),
                        eq("epoch-new"), eq("epoch-new"), eq("epoch-new"), eq(9L));
            }
            order.verify(harness).stream("tenant", "session", 9L, "epoch-new");
        }
        verify(store, never()).failTurn(anyString(), anyString(), anyString(), anyString(), anyString(), anyString());
    }

    // #17521 F1: an epoch-less resubmission whose attach surfaces a
    // continuation-ready park must drive the continue route — opening the
    // stream alone never settles such a park. A park that is not
    // continuation-ready keeps the stream semantics.
    // #17521 F1。epoch のない再送が接続時に継続可能な保留を見つけたら、continue 経路を動かす必要が
    // ある。ストリームを開くだけでは確定しない。継続可能でない保留は従来どおりストリームで扱う。
    @ParameterizedTest
    @ValueSource(booleans = {true, false})
    void epochlessResubmissionDrivesOnlyAContinuationReadyPark(boolean ready) {
        var claimed = turn("tenant", "session", "turn", "prompt", null, 0, true, 0);
        var current = new AtomicReference<>(claimed);
        var sessionBoot = new AtomicReference<String>(null);
        var sessionEpoch = new AtomicReference<String>(null);
        var store = mock(AgentStateStore.class);
        var harness = mock(HarnessConnector.class);
        var runtime = mock(RuntimeWarmer.class);
        when(runtime.isEnabled()).thenReturn(false);
        var recovered = mock(HarnessRuntimeRecovery.class);
        when(recovered.hasUnknownOutcome()).thenReturn(false);
        when(recovered.isContinuationReady()).thenReturn(ready);
        when(recovered.getCheckpointId()).thenReturn("checkpoint-new");
        when(recovered.getActivationId()).thenReturn("activation-new");
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn"), anyString(), any(Duration.class)))
                .thenReturn(Optional.of(claimed));
        when(store.requireSession("tenant", "session")).thenAnswer(call -> new SessionRecord("tenant", "session",
                "qwen-code", null, "ACTIVE", sessionBoot.get(), sessionEpoch.get(), 0, 0, 1, 1, null, 1));
        when(store.findTurn("tenant", "session", "turn")).thenAnswer(call -> Optional.of(current.get()));
        when(store.bindHarness(eq("tenant"), eq("session"), eq("turn"), anyString(), anyString()))
                .thenAnswer(call -> {
                    sessionBoot.set(call.getArgument(4));
                    return true;
                });
        doAnswer(call -> {
            current.set(turn("tenant", "session", "turn", "prompt", null, 0, true, 0));
            return null;
        }).when(store).markSubmissionAttempted(eq("tenant"), eq("session"), eq("turn"), anyString());
        doAnswer(call -> {
            TurnRecord row = current.get();
            assertThat(row.submissionAttempted()).isTrue();
            assertThat((String) call.getArgument(4)).isEqualTo(row.harnessEventEpoch());
            assertThat((String) call.getArgument(5)).isEqualTo(sessionEpoch.get());
            current.set(turn("tenant", "session", "turn", "prompt", call.getArgument(6), call.getArgument(7),
                    row.status(), row.submissionAttempted(), row.retryCount()));
            sessionEpoch.set(call.getArgument(6));
            return null;
        }).when(store).recordRecoveryAdmission(eq("tenant"), eq("session"), eq("turn"), anyString(),
                any(), any(), anyString(), anyLong());
        when(harness.createOrLoad("tenant", "session", false))
                .thenReturn(new Attachment("boot-new", recovered, 9L, "epoch-new"));
        when(harness.submit(eq("tenant"), eq("session"), eq("prompt"), any(), anyString()))
                .thenThrow(new HarnessHttpFailure("already admitted", null, 409,
                        "{\"code\":\"hosted_prompt_recovery_required\"}",
                        Map.of("code", "hosted_prompt_recovery_required")));
        when(harness.continueManagedRuntime("tenant", "session", "prompt", "checkpoint-new", "activation-new"))
                .thenReturn(new Admission(9, "epoch-new"));
        var stream = mock(SourceStream.class);
        when(stream.eventEpoch()).thenReturn("epoch-new");
        when(stream.next()).thenReturn(new SourceEvent(10L, "turn_complete", Map.of("stopReason", "end_turn"),
                "prompt", Map.of())).thenReturn(null);
        when(harness.stream("tenant", "session", ready ? 9L : 0L, "epoch-new")).thenReturn(stream);
        var coordinator = new HarnessCoordinator(store, harness, new HarnessEventProjector(), runtime,
                directExecutor(), Clock.systemUTC(), new ManagedAgentProperties());
        try {
            coordinator.dispatch("tenant", "session", "turn");
        } finally {
            coordinator.close();
        }
        if (ready) {
            verify(harness).continueManagedRuntime("tenant", "session", "prompt", "checkpoint-new", "activation-new");
            verify(store, times(2)).recordRecoveryAdmission(eq("tenant"), eq("session"), eq("turn"), anyString(),
                    any(), any(), anyString(), anyLong());
            verify(store).recordRecoveryAdmission(eq("tenant"), eq("session"), eq("turn"), anyString(),
                    eq("epoch-new"), eq("epoch-new"), eq("epoch-new"), eq(9L));
            verify(harness).stream("tenant", "session", 9L, "epoch-new");
        } else {
            verify(harness, never()).continueManagedRuntime(anyString(), anyString(), anyString(), anyString(),
                    anyString());
            verify(store, times(1)).recordRecoveryAdmission(eq("tenant"), eq("session"), eq("turn"), anyString(),
                    any(), any(), anyString(), anyLong());
            verify(harness).stream("tenant", "session", 0L, "epoch-new");
        }
        verify(store, never()).failTurn(anyString(), anyString(), anyString(), anyString(), anyString(), anyString());
    }

    // #14387 consistency: the epoch-less continuation drive must refuse a
    // workflow Turn the same way the bound recovery arm does — continuing
    // re-runs the deterministic script while the first run stays
    // unwitnessed. Same-boot attach so the pre-submit generation check
    // passes and the resubmission reaches the coded-409 arm.
    // #14387 との整合性。epoch のない継続処理でも、接続済みの復旧分岐と同様にワークフローターンを拒否
    // する。継続すると初回の結果を観測しないまま決定的なスクリプトを再実行する。同じ起動インスタンスに
    // 接続し、送信前の世代検査を通ってコード付き 409 の分岐まで再送を進める。
    @Test
    void epochlessWorkflowResubmissionBlocksInsteadOfContinuing() {
        var claimed = new TurnRecord("tenant", "session", "turn", "prompt",
                List.of(Map.of("type", "workflow_launch", "script", "run")),
                "sha256:" + "a".repeat(64), "RUNNING", true, null, 0L,
                "previous-owner", Long.MAX_VALUE, 0, 0, 0, null, null, null,
                1, 1, null, 1);
        var current = new AtomicReference<>(claimed);
        var sessionEpoch = new AtomicReference<String>(null);
        var store = mock(AgentStateStore.class);
        var harness = mock(HarnessConnector.class);
        var runtime = mock(RuntimeWarmer.class);
        when(runtime.isEnabled()).thenReturn(false);
        var recovered = mock(HarnessRuntimeRecovery.class);
        when(recovered.hasUnknownOutcome()).thenReturn(false);
        when(recovered.isContinuationReady()).thenReturn(true);
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn"), anyString(), any(Duration.class)))
                .thenReturn(Optional.of(claimed));
        when(store.requireSession("tenant", "session")).thenAnswer(call -> new SessionRecord("tenant", "session",
                "qwen-code", null, "ACTIVE", "boot-new", sessionEpoch.get(), 0, 0, 1, 1, null, 1));
        when(store.findTurn("tenant", "session", "turn")).thenAnswer(call -> Optional.of(current.get()));
        when(store.bindHarness(eq("tenant"), eq("session"), eq("turn"), anyString(), anyString()))
                .thenReturn(true);
        when(store.markTurnRecoveryBlocked(eq("tenant"), eq("session"), eq("turn"), anyString(),
                eq(AgentStateStore.WORKFLOW_RECOVERY_BLOCKED), anyString())).thenReturn(true);
        doAnswer(call -> {
            current.set(turn("tenant", "session", "turn", "prompt", null, 0, true, 0));
            return null;
        }).when(store).markSubmissionAttempted(eq("tenant"), eq("session"), eq("turn"), anyString());
        doAnswer(call -> {
            TurnRecord row = current.get();
            current.set(turn("tenant", "session", "turn", "prompt", call.getArgument(6), call.getArgument(7),
                    row.status(), row.submissionAttempted(), row.retryCount()));
            sessionEpoch.set(call.getArgument(6));
            return null;
        }).when(store).recordRecoveryAdmission(eq("tenant"), eq("session"), eq("turn"), anyString(),
                any(), any(), anyString(), anyLong());
        when(harness.recoverManagedRuntime("tenant", "session", false))
                .thenReturn(new Attachment("boot-new", recovered, 9L, "epoch-new"));
        when(harness.submit(eq("tenant"), eq("session"), eq("prompt"), any(), anyString()))
                .thenThrow(new HarnessHttpFailure("already admitted", null, 409,
                        "{\"code\":\"hosted_prompt_recovery_required\"}",
                        Map.of("code", "hosted_prompt_recovery_required")));
        var coordinator = new HarnessCoordinator(store, harness, new HarnessEventProjector(), runtime,
                directExecutor(), Clock.systemUTC(), new ManagedAgentProperties());
        try {
            coordinator.dispatch("tenant", "session", "turn");
        } finally {
            coordinator.close();
        }
        verify(store).markTurnRecoveryBlocked(eq("tenant"), eq("session"), eq("turn"), anyString(),
                eq(AgentStateStore.WORKFLOW_RECOVERY_BLOCKED), anyString());
        verify(harness, never()).continueManagedRuntime(anyString(), anyString(), anyString(), anyString(),
                anyString());
        verify(harness, never()).stream(anyString(), anyString(), anyLong(), anyString());
    }

    // 【補足】受付済みターンのランタイムが落ちて復旧できた（継続準備完了 isContinuationReady=true）場合、
    // プロンプトを再送（submit）せず、checkpoint/activation を指定した continueManagedRuntime で途中から続けることを検証する。
    // 再送すると同じ依頼を二重に実行してしまう（ツール実行の重複など）ため。
    // InOrder で「旧→新 epoch の対応記録 → 継続指示 → 継続の受付記録」の順序と、旧出力の取り消し
    // （retractContinuationOutput）が行われることを確認する。
    @Test
    void continuesRecoveredRuntimeWithoutReplayingThePrompt() {
        String tenantId = "tenant-recovery";
        String sessionId = "session-recovery";
        String turnId = "turn-recovery";
        String promptId = "11111111-1111-4111-8111-111111111111";
        SessionRecord session = new SessionRecord(tenantId, sessionId,
                "qwen-code", null, "ACTIVE", "boot-old", "epoch-old", 7,
                0, 1, 1, null, 1);
        TurnRecord claimed = turn(tenantId, sessionId, turnId, promptId,
                "epoch-old", 7);
        TurnRecord recovered = turn(tenantId, sessionId, turnId, promptId,
                "epoch-new", 7);

        AgentStateStore store = mock(AgentStateStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
        ExecutorService executor = directExecutor();
        HarnessRuntimeRecovery recovery = mock(HarnessRuntimeRecovery.class);
        when(recovery.hasUnknownOutcome()).thenReturn(false);
        when(recovery.isContinuationReady()).thenReturn(true);
        when(recovery.getCheckpointId()).thenReturn("checkpoint-1");
        when(recovery.getActivationId()).thenReturn("activation-1");
        when(runtimeWarmer.isEnabled()).thenReturn(false);
        when(store.claimTurn(eq(tenantId), eq(sessionId), eq(turnId),
                anyString(), any(Duration.class)))
                .thenReturn(Optional.of(claimed));
        when(store.requireSession(tenantId, sessionId)).thenReturn(session);
        when(harness.recoverManagedRuntime(tenantId, sessionId, false))
                .thenReturn(new Attachment("boot-new", recovery, 0L,
                        "epoch-new"));
        when(store.bindRecoveredHarness(eq(tenantId), eq(sessionId),
                eq(turnId), anyString(), eq("boot-old"), eq("boot-new")))
                .thenReturn(true);
        when(store.findTurn(tenantId, sessionId, turnId))
                .thenReturn(Optional.of(claimed), Optional.of(recovered));
        when(harness.continueManagedRuntime(tenantId, sessionId, promptId,
                "checkpoint-1", "activation-1"))
                .thenReturn(new Admission(0, "epoch-new"));
        when(harness.stream(tenantId, sessionId, 7, "epoch-new"))
                .thenReturn(terminalStream(promptId));

        HarnessCoordinator coordinator = new HarnessCoordinator(store,
                harness, new HarnessEventProjector(), runtimeWarmer, executor,
                Clock.systemUTC(), new ManagedAgentProperties());
        try {
            coordinator.dispatch(tenantId, sessionId, turnId);
        } finally {
            coordinator.close();
        }

        verify(harness, never()).submit(anyString(), anyString(), anyString(),
                any(), anyString());
        InOrder recoveryOrder = inOrder(store, harness);
        recoveryOrder.verify(store).recordRecoveryAdmission(eq(tenantId),
                eq(sessionId), eq(turnId), anyString(), eq("epoch-old"),
                eq("epoch-old"), eq("epoch-new"), eq(7L));
        recoveryOrder.verify(harness).continueManagedRuntime(tenantId,
                sessionId, promptId, "checkpoint-1", "activation-1");
        recoveryOrder.verify(store).recordRecoveryAdmission(eq(tenantId),
                eq(sessionId), eq(turnId), anyString(), eq("epoch-new"),
                eq("epoch-new"), eq("epoch-new"), eq(0L));
        verify(store).recordHarnessEvents(eq(tenantId), eq(sessionId),
                eq(turnId), anyString(), eq("epoch-new"), any());
        verify(store, never()).releaseTurnLease(eq(tenantId), eq(sessionId),
                eq(turnId), anyString());
        verify(store).retractContinuationOutput(eq(tenantId), eq(sessionId),
                eq(turnId), anyString(), eq("boot-old"), eq("epoch-old"));
    }

    // 【補足】上と同じ状況で、旧ランタイムが途中まで出力した文章（未確定のテキスト）を、継続指示より「前に」
    // retractContinuationOutput で取り消すことを順序検証する。後だと、新旧の出力が混ざって利用者に見える恐れがある。
    @Test
    void retractsAdmittedContinuationTextBeforeReplacingTheStream() {
        String tenantId = "tenant-recovery";
        String sessionId = "session-recovery";
        String turnId = "turn-recovery";
        String promptId = "11111111-1111-4111-8111-111111111111";
        SessionRecord session = new SessionRecord(tenantId, sessionId,
                "qwen-code", null, "ACTIVE", "boot-old", "epoch-old", 7,
                0, 1, 1, null, 1);
        TurnRecord claimed = turn(tenantId, sessionId, turnId, promptId,
                "epoch-old", 7);
        TurnRecord recovered = turn(tenantId, sessionId, turnId, promptId,
                "epoch-new", 7);

        AgentStateStore store = mock(AgentStateStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
        ExecutorService executor = directExecutor();
        HarnessRuntimeRecovery recovery = mock(HarnessRuntimeRecovery.class);
        when(recovery.hasUnknownOutcome()).thenReturn(false);
        when(recovery.isContinuationReady()).thenReturn(true);
        when(recovery.getCheckpointId()).thenReturn("checkpoint-1");
        when(recovery.getActivationId()).thenReturn("activation-1");
        when(runtimeWarmer.isEnabled()).thenReturn(false);
        when(store.claimTurn(eq(tenantId), eq(sessionId), eq(turnId),
                anyString(), any(Duration.class)))
                .thenReturn(Optional.of(claimed));
        when(store.requireSession(tenantId, sessionId)).thenReturn(session);
        when(harness.recoverManagedRuntime(tenantId, sessionId, false))
                .thenReturn(new Attachment("boot-new", recovery, 0L,
                        "epoch-new"));
        when(store.bindRecoveredHarness(eq(tenantId), eq(sessionId),
                eq(turnId), anyString(), eq("boot-old"), eq("boot-new")))
                .thenReturn(true);
        when(store.findTurn(tenantId, sessionId, turnId))
                .thenReturn(Optional.of(claimed), Optional.of(recovered));
        when(harness.continueManagedRuntime(tenantId, sessionId, promptId,
                "checkpoint-1", "activation-1"))
                .thenReturn(new Admission(0, "epoch-new"));
        when(harness.stream(tenantId, sessionId, 7, "epoch-new"))
                .thenReturn(terminalStream(promptId));

        HarnessCoordinator coordinator = new HarnessCoordinator(store,
                harness, new HarnessEventProjector(), runtimeWarmer, executor,
                Clock.systemUTC(), new ManagedAgentProperties());
        try {
            coordinator.dispatch(tenantId, sessionId, turnId);
        } finally {
            coordinator.close();
        }

        InOrder recoveryOrder = inOrder(store, harness);
        recoveryOrder.verify(store).retractContinuationOutput(eq(tenantId),
                eq(sessionId), eq(turnId), anyString(), eq("boot-old"),
                eq("epoch-old"));
        recoveryOrder.verify(harness).continueManagedRuntime(tenantId,
                sessionId, promptId, "checkpoint-1", "activation-1");
    }

    // 【補足】一時的な失敗（ここでは DB 読み込み失敗）で、次回の再試行時刻を DB に永続化した指数バックオフ
    // （exponential backoff）で予約することを検証する。メモリ上のタイマーではなく DB に書くので、
    // プロセスが再起動しても再試行が失われない。
    // 計算例: 初期遅延 2 秒、retryCount=2 → 2 秒 × 2^2 = 8 秒（上限 30 秒以内）。
    // 固定時刻 10,000ms + 8,000ms = 18,000ms が再試行時刻になる。
    @Test
    void schedulesPersistentBackoffForTransientFailure() {
        String tenantId = "tenant-retry";
        String sessionId = "session-retry";
        String turnId = "turn-retry";
        TurnRecord claimed = turn(tenantId, sessionId, turnId,
                "11111111-1111-4111-8111-111111111111", null, 0, false,
                2);
        AgentStateStore store = mock(AgentStateStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
        ExecutorService executor = directExecutor();
        when(store.claimTurn(eq(tenantId), eq(sessionId), eq(turnId),
                anyString(), any(Duration.class)))
                .thenReturn(Optional.of(claimed));
        when(runtimeWarmer.isEnabled()).thenReturn(false);
        when(store.requireSession(tenantId, sessionId))
                .thenThrow(new IllegalStateException("database unavailable"));
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getDispatch().setRetryInitialDelay(Duration.ofSeconds(2));
        properties.getDispatch().setRetryMaxDelay(Duration.ofSeconds(30));
        Clock clock = Clock.fixed(Instant.ofEpochMilli(10_000), ZoneOffset.UTC);

        HarnessCoordinator coordinator = new HarnessCoordinator(store,
                harness, new HarnessEventProjector(), runtimeWarmer, executor,
                clock, properties);
        try {
            coordinator.dispatch(tenantId, sessionId, turnId);
        } finally {
            coordinator.close();
        }

        verify(store).scheduleTurnRetry(eq(tenantId), eq(sessionId),
                eq(turnId), anyString(), eq(18_000L), eq(false));
        verify(store, never()).releaseTurnLease(eq(tenantId), eq(sessionId),
                eq(turnId), anyString());
        verify(store, never()).failTurn(anyString(), anyString(), anyString(),
                anyString(), anyString(), anyString());
    }

    // Protects the post-submission uncertainty invariant: once submit may
    // have been admitted, neither a lost response nor a permanent Workspace
    // refusal ends the Turn while its post-admission retry budget lasts
    // (retryCount 5 is past the pre-admission budget but below the
    // post-admission one; exhaustion is covered by
    // AdmittedTurnRetryTerminalStateTest). The refusal row is not redundant
    // with the generic catch: deleting the RuntimeBrokerException arm keeps
    // it green by design, so the negative control is weakening that arm's
    // guard to drop !submissionAttempted, which would make this row
    // terminal.
    // 送信後の不確実性に関する不変条件を検証する。受付の可能性があれば、応答喪失でも永続的な
    // Workspace の拒否でも、受付後の再試行枠が残る間はターンを終了しない（retryCount 5 は受付前の上限
    // に達するが受付後の上限未満。使い切った場合は AdmittedTurnRetryTerminalStateTest が検証）。
    // この拒否ケースは汎用の catch と重複しない。RuntimeBrokerException 分岐を削除しても設計上テストは
    // 通る。逆に、その分岐から !submissionAttempted の条件を外すとこのケースが終端となり、検査の効き目
    // を確認できる。
    @ParameterizedTest(name = "workspace refusal = {0}")
    @ValueSource(booleans = {false, true})
    void neverTerminatesOnceSubmissionMayHaveBeenAdmitted(
            boolean workspaceRefusal) {
        String tenantId = "tenant-retry-submitted";
        String sessionId = "session-retry-submitted";
        String turnId = "turn-retry-submitted";
        String promptId = "11111111-1111-4111-8111-111111111111";
        SessionRecord session = new SessionRecord(tenantId, sessionId,
                "qwen-code", null, "ACTIVE", null, null, 0,
                0, 1, 1, null, 1);
        TurnRecord claimed = turn(tenantId, sessionId, turnId, promptId,
                null, 0, false, 5);
        AgentStateStore store = mock(AgentStateStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
        ExecutorService executor = directExecutor();
        when(store.claimTurn(eq(tenantId), eq(sessionId), eq(turnId),
                anyString(), any(Duration.class)))
                .thenReturn(Optional.of(claimed));
        when(store.requireSession(tenantId, sessionId)).thenReturn(session);
        when(store.bindHarness(eq(tenantId), eq(sessionId), eq(turnId),
                anyString(), eq("boot-new"))).thenReturn(true);
        when(store.findTurn(tenantId, sessionId, turnId))
                .thenReturn(Optional.of(claimed));
        when(harness.createOrLoad(tenantId, sessionId, false))
                .thenReturn(new Attachment("boot-new", null, null, null));
        when(harness.submit(eq(tenantId), eq(sessionId), eq(promptId), any(),
                anyString())).thenThrow(
                        workspaceRefusal ? WorkspaceExecutionStore.unavailable()
                                : new IllegalStateException("response lost"));
        when(runtimeWarmer.isEnabled()).thenReturn(false);

        HarnessCoordinator coordinator = new HarnessCoordinator(store,
                harness, new HarnessEventProjector(), runtimeWarmer, executor,
                Clock.systemUTC(), new ManagedAgentProperties());
        try {
            coordinator.dispatch(tenantId, sessionId, turnId);
        } finally {
            coordinator.close();
        }

        verify(store).markSubmissionAttempted(eq(tenantId), eq(sessionId),
                eq(turnId), anyString());
        verify(store).scheduleTurnRetry(eq(tenantId), eq(sessionId),
                eq(turnId), anyString(), anyLong(), eq(false));
        verify(store, never()).failTurn(anyString(), anyString(), anyString(),
                anyString(), anyString(), anyString());
    }

    // 【補足】上の schedulesPersistentBackoffForTransientFailure と同じ失敗でも、未送信のターンが受付前の
    // 再試行上限（既定 5）に達していれば、再試行せず hosted_harness_unavailable で最終失敗にすることを検証する。
    @Test
    void failsPreAdmissionTurnAfterRetryBudgetIsExhausted() {
        String tenantId = "tenant-retry";
        String sessionId = "session-retry";
        String turnId = "turn-retry";
        TurnRecord claimed = turn(tenantId, sessionId, turnId,
                "11111111-1111-4111-8111-111111111111", null, 0, false,
                5);
        AgentStateStore store = mock(AgentStateStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
        ExecutorService executor = directExecutor();
        when(store.claimTurn(eq(tenantId), eq(sessionId), eq(turnId),
                anyString(), any(Duration.class)))
                .thenReturn(Optional.of(claimed));
        when(runtimeWarmer.isEnabled()).thenReturn(false);
        when(store.requireSession(tenantId, sessionId))
                .thenThrow(new IllegalStateException("database unavailable"));

        HarnessCoordinator coordinator = new HarnessCoordinator(store,
                harness, new HarnessEventProjector(), runtimeWarmer, executor,
                Clock.systemUTC(), new ManagedAgentProperties());
        try {
            coordinator.dispatch(tenantId, sessionId, turnId);
        } finally {
            coordinator.close();
        }

        verify(store).failTurn(eq(tenantId), eq(sessionId), eq(turnId),
                anyString(), eq("hosted_harness_unavailable"), anyString());
        verify(store, never()).scheduleTurnRetry(anyString(), anyString(),
                anyString(), anyString(), anyLong(), anyBoolean());
        verify(store, never()).releaseTurnLease(eq(tenantId), eq(sessionId),
                eq(turnId), anyString());
    }

    // 【補足】復旧結果（Attachment）にイベント位置（watermark＝どこまでイベントを読んだか）と epoch が無い場合、
    // どこから続ければよいか判断できないので、接続先の付け替え・継続・再送のいずれもせず
    // managed_runtime_recovery_watermark_missing で最終失敗にすることを検証する。
    @Test
    void rejectsRecoveredRuntimeWithoutAnEventWatermark() {
        String tenantId = "tenant-recovery";
        String sessionId = "session-recovery";
        String turnId = "turn-recovery";
        String promptId = "11111111-1111-4111-8111-111111111111";
        SessionRecord session = new SessionRecord(tenantId, sessionId,
                "qwen-code", null, "ACTIVE", "boot-old", "epoch-old", 7,
                0, 1, 1, null, 1);
        TurnRecord claimed = turn(tenantId, sessionId, turnId, promptId,
                "epoch-old", 7);

        AgentStateStore store = mock(AgentStateStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
        ExecutorService executor = directExecutor();
        HarnessRuntimeRecovery recovery = mock(HarnessRuntimeRecovery.class);
        when(recovery.hasUnknownOutcome()).thenReturn(false);
        when(recovery.isContinuationReady()).thenReturn(true);
        when(runtimeWarmer.isEnabled()).thenReturn(false);
        when(store.claimTurn(eq(tenantId), eq(sessionId), eq(turnId),
                anyString(), any(Duration.class)))
                .thenReturn(Optional.of(claimed));
        when(store.requireSession(tenantId, sessionId)).thenReturn(session);
        when(harness.recoverManagedRuntime(tenantId, sessionId, false))
                .thenReturn(new Attachment("boot-new", recovery));

        HarnessCoordinator coordinator = new HarnessCoordinator(store,
                harness, new HarnessEventProjector(), runtimeWarmer, executor,
                Clock.systemUTC(), new ManagedAgentProperties());
        try {
            coordinator.dispatch(tenantId, sessionId, turnId);
        } finally {
            coordinator.close();
        }

        verify(store).failTurn(eq(tenantId), eq(sessionId), eq(turnId),
                anyString(), eq("managed_runtime_recovery_watermark_missing"),
                anyString());
        verify(store, never()).bindRecoveredHarness(anyString(), anyString(),
                anyString(), anyString(), anyString(), anyString());
        verify(harness, never()).continueManagedRuntime(anyString(),
                anyString(), anyString(), anyString(), anyString());
        verify(harness, never()).submit(anyString(), anyString(), anyString(),
                any(), anyString());
    }

    // 【補足】復旧はできたが継続の準備が整っていない（isContinuationReady=false）場合の検証。
    // 期待するコードは managed_runtime_recovery_incomplete。
    @Test
    void failsTurnWhenARecoveredRuntimeIsNotReadyForContinuation() {
        String tenantId = "tenant-recovery-not-ready";
        String sessionId = "session-recovery-not-ready";
        String turnId = "turn-recovery-not-ready";
        String promptId = "11111111-1111-4111-8111-111111111111";
        SessionRecord session = new SessionRecord(tenantId, sessionId,
                "qwen-code", null, "ACTIVE", "boot-old", "epoch-old", 7,
                0, 1, 1, null, 1);
        TurnRecord claimed = turn(tenantId, sessionId, turnId, promptId,
                "epoch-old", 7);

        AgentStateStore store = mock(AgentStateStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
        ExecutorService executor = directExecutor();
        HarnessRuntimeRecovery recovery = mock(HarnessRuntimeRecovery.class);
        when(recovery.hasUnknownOutcome()).thenReturn(false);
        when(recovery.isContinuationReady()).thenReturn(false);
        when(runtimeWarmer.isEnabled()).thenReturn(false);
        when(store.claimTurn(eq(tenantId), eq(sessionId), eq(turnId),
                anyString(), any(Duration.class)))
                .thenReturn(Optional.of(claimed));
        when(store.requireSession(tenantId, sessionId)).thenReturn(session);
        when(harness.recoverManagedRuntime(tenantId, sessionId, false))
                .thenReturn(new Attachment("boot-new", recovery));

        HarnessCoordinator coordinator = new HarnessCoordinator(store,
                harness, new HarnessEventProjector(), runtimeWarmer, executor,
                Clock.systemUTC(), new ManagedAgentProperties());
        try {
            coordinator.dispatch(tenantId, sessionId, turnId);
        } finally {
            coordinator.close();
        }

        // A recovered-but-not-ready execution must fail terminally with the
        // fence's own code, not drive a second execution.
        // 復旧できても準備が整っていない実行は、再実行せずフェンス固有のコードで最終失敗とする必要が
        // ある。
        verify(store).failTurn(eq(tenantId), eq(sessionId), eq(turnId),
                anyString(), eq("managed_runtime_recovery_incomplete"),
                anyString());
        verify(harness, never()).continueManagedRuntime(anyString(),
                anyString(), anyString(), anyString(), anyString());
        verify(harness, never()).submit(anyString(), anyString(), anyString(),
                any(), anyString());
        verify(store, never()).scheduleTurnRetry(anyString(), anyString(),
                anyString(), anyString(), anyLong(), anyBoolean());
    }

    // 【補足】復旧後に bindRecoveredHarness（boot-old → boot-new の条件付き付け替え）が false を返した
    // ＝DB 上の接続先世代が既に別の値に動いていた場合、hosted_harness_recovery_generation_mismatch で最終失敗にする。
    @Test
    void failsTerminallyWhenTheRecoveredGenerationMoved() {
        String tenantId = "tenant-recovery-generation";
        String sessionId = "session-recovery-generation";
        String turnId = "turn-recovery-generation";
        String promptId = "11111111-1111-4111-8111-111111111111";
        SessionRecord session = new SessionRecord(tenantId, sessionId,
                "qwen-code", null, "ACTIVE", "boot-old", "epoch-old", 7,
                0, 1, 1, null, 1);
        TurnRecord claimed = turn(tenantId, sessionId, turnId, promptId,
                "epoch-old", 7);

        AgentStateStore store = mock(AgentStateStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
        ExecutorService executor = directExecutor();
        HarnessRuntimeRecovery recovery = mock(HarnessRuntimeRecovery.class);
        when(recovery.hasUnknownOutcome()).thenReturn(false);
        when(recovery.isContinuationReady()).thenReturn(true);
        when(runtimeWarmer.isEnabled()).thenReturn(false);
        when(store.claimTurn(eq(tenantId), eq(sessionId), eq(turnId),
                anyString(), any(Duration.class)))
                .thenReturn(Optional.of(claimed));
        when(store.requireSession(tenantId, sessionId)).thenReturn(session);
        when(harness.recoverManagedRuntime(tenantId, sessionId, false))
                .thenReturn(new Attachment("boot-new", recovery, 9L,
                        "epoch-new"));
        when(store.bindRecoveredHarness(eq(tenantId), eq(sessionId),
                eq(turnId), anyString(), eq("boot-old"), eq("boot-new")))
                .thenReturn(false);

        HarnessCoordinator coordinator = new HarnessCoordinator(store,
                harness, new HarnessEventProjector(), runtimeWarmer, executor,
                Clock.systemUTC(), new ManagedAgentProperties());
        try {
            coordinator.dispatch(tenantId, sessionId, turnId);
        } finally {
            coordinator.close();
        }

        // A generation mismatch is terminal, not retryable: another owner
        // may already hold the stopped Turn's effects.
        // 世代不一致は再試行せず最終失敗とする。停止したターンが残した効果を別の所有者が既に保持している
        // 可能性がある。
        verify(store).failTurn(eq(tenantId), eq(sessionId), eq(turnId),
                anyString(),
                eq("hosted_harness_recovery_generation_mismatch"),
                anyString());
        verify(harness, never()).continueManagedRuntime(anyString(),
                anyString(), anyString(), anyString(), anyString());
        verify(harness, never()).cancelManagedRuntime(anyString(),
                anyString(), anyString(), anyString(), anyString());
        verify(store, never()).scheduleTurnRetry(anyString(), anyString(),
                anyString(), anyString(), anyLong(), anyBoolean());
    }

    // 【補足】継続指示（continueManagedRuntime）の応答 epoch が、復旧時に通知された epoch と食い違う場合の検証。
    // 継続は 1 回だけ呼び、それ以上進めず（ストリームを読まず）通常の再試行（scheduleTurnRetry）に回す。
    // 世代不一致（上のテスト）と違い、こちらは DB をまだ書き換えていないので再試行で安全にやり直せる。
    @Test
    void retriesTheTurnWhenTheRecoveryWatermarkMoved() {
        String tenantId = "tenant-recovery-watermark";
        String sessionId = "session-recovery-watermark";
        String turnId = "turn-recovery-watermark";
        String promptId = "11111111-1111-4111-8111-111111111111";
        SessionRecord session = new SessionRecord(tenantId, sessionId,
                "qwen-code", null, "ACTIVE", "boot-old", "epoch-new", 7,
                0, 1, 1, null, 1);
        TurnRecord claimed = turn(tenantId, sessionId, turnId, promptId,
                "epoch-new", 7);

        AgentStateStore store = mock(AgentStateStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
        ExecutorService executor = directExecutor();
        HarnessRuntimeRecovery recovery = mock(HarnessRuntimeRecovery.class);
        when(recovery.hasUnknownOutcome()).thenReturn(false);
        when(recovery.isContinuationReady()).thenReturn(true);
        when(recovery.getCheckpointId()).thenReturn("checkpoint-1");
        when(recovery.getActivationId()).thenReturn("activation-1");
        when(runtimeWarmer.isEnabled()).thenReturn(false);
        when(store.claimTurn(eq(tenantId), eq(sessionId), eq(turnId),
                anyString(), any(Duration.class)))
                .thenReturn(Optional.of(claimed));
        when(store.requireSession(tenantId, sessionId)).thenReturn(session);
        when(harness.recoverManagedRuntime(tenantId, sessionId, false))
                .thenReturn(new Attachment("boot-new", recovery, 9L,
                        "epoch-new"));
        when(store.bindRecoveredHarness(eq(tenantId), eq(sessionId),
                eq(turnId), anyString(), eq("boot-old"), eq("boot-new")))
                .thenReturn(true);
        when(store.findTurn(tenantId, sessionId, turnId))
                .thenReturn(Optional.of(claimed));
        // The continuation answers under a different epoch than the
        // takeover advertised: drive must stop here, not double-execute.
        // 継続処理が引き継ぎ時に通知されたものと異なる epoch で応答した。二重実行を避け、ここで処理を
        // 止める必要がある。
        when(harness.continueManagedRuntime(tenantId, sessionId, promptId,
                "checkpoint-1", "activation-1"))
                .thenReturn(new Admission(9, "epoch-moved"));

        HarnessCoordinator coordinator = new HarnessCoordinator(store,
                harness, new HarnessEventProjector(), runtimeWarmer, executor,
                Clock.systemUTC(), new ManagedAgentProperties());
        try {
            coordinator.dispatch(tenantId, sessionId, turnId);
        } finally {
            coordinator.close();
        }
        verify(store).scheduleTurnRetry(eq(tenantId), eq(sessionId),
                eq(turnId), anyString(), anyLong(), eq(false));
        verify(store, never()).recordRecoveryAdmission(anyString(),
                anyString(), anyString(), anyString(), anyString(),
                anyString(), anyString(), anyLong());
        verify(harness, times(1)).continueManagedRuntime(tenantId, sessionId,
                promptId, "checkpoint-1", "activation-1");
        verify(harness, never()).submit(anyString(), anyString(), anyString(),
                any(), anyString());
        verify(store, never()).failTurn(anyString(), anyString(), anyString(),
                anyString(), anyString(), anyString());
    }

    // 【補足】継続指示の応答 epoch は同じだが、イベント位置が復旧時（9）より小さい（7）＝後退している場合も、
    // カーソルを保存せず再試行に回すことを検証する。後退した位置を保存すると、既に記録したイベントを
    // 重複して読み込んでしまうため。
    @Test
    void retriesTheTurnWhenTheRecoveredWatermarkRegresses() {
        String tenantId = "tenant-recovery-regression";
        String sessionId = "session-recovery-regression";
        String turnId = "turn-recovery-regression";
        String promptId = "11111111-1111-4111-8111-111111111111";
        SessionRecord session = new SessionRecord(tenantId, sessionId,
                "qwen-code", null, "ACTIVE", "boot-old", "epoch-new", 7,
                0, 1, 1, null, 1);
        TurnRecord claimed = turn(tenantId, sessionId, turnId, promptId,
                "epoch-new", 7);

        AgentStateStore store = mock(AgentStateStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
        ExecutorService executor = directExecutor();
        HarnessRuntimeRecovery recovery = mock(HarnessRuntimeRecovery.class);
        when(recovery.hasUnknownOutcome()).thenReturn(false);
        when(recovery.isContinuationReady()).thenReturn(true);
        when(recovery.getCheckpointId()).thenReturn("checkpoint-1");
        when(recovery.getActivationId()).thenReturn("activation-1");
        when(runtimeWarmer.isEnabled()).thenReturn(false);
        when(store.claimTurn(eq(tenantId), eq(sessionId), eq(turnId),
                anyString(), any(Duration.class)))
                .thenReturn(Optional.of(claimed));
        when(store.requireSession(tenantId, sessionId)).thenReturn(session);
        when(harness.recoverManagedRuntime(tenantId, sessionId, false))
                .thenReturn(new Attachment("boot-new", recovery, 9L,
                        "epoch-new"));
        when(store.bindRecoveredHarness(eq(tenantId), eq(sessionId),
                eq(turnId), anyString(), eq("boot-old"), eq("boot-new")))
                .thenReturn(true);
        when(store.findTurn(tenantId, sessionId, turnId))
                .thenReturn(Optional.of(claimed));
        // The continuation answers on the takeover's epoch but from a lower
        // watermark: the epoch comparison cannot see the backward step, so
        // only the lastEventId operand can stop this drive before the
        // regressed cursor is persisted.
        // 継続処理の epoch は引き継ぎと同じだが、ウォーターマークがより小さい。epoch の比較では後退を
        // 検出できないため、後退したカーソルを書き込む前に処理を止められるのは lastEventId の比較だけで
        // ある。
        when(harness.continueManagedRuntime(tenantId, sessionId, promptId,
                "checkpoint-1", "activation-1"))
                .thenReturn(new Admission(7, "epoch-new"));

        HarnessCoordinator coordinator = new HarnessCoordinator(store,
                harness, new HarnessEventProjector(), runtimeWarmer, executor,
                Clock.systemUTC(), new ManagedAgentProperties());
        try {
            coordinator.dispatch(tenantId, sessionId, turnId);
        } finally {
            coordinator.close();
        }
        verify(store).scheduleTurnRetry(eq(tenantId), eq(sessionId),
                eq(turnId), anyString(), anyLong(), eq(false));
        verify(store, never()).recordRecoveryAdmission(anyString(),
                anyString(), anyString(), anyString(), anyString(),
                anyString(), anyString(), anyLong());
        verify(harness, times(1)).continueManagedRuntime(tenantId, sessionId,
                promptId, "checkpoint-1", "activation-1");
        verify(harness, never()).submit(anyString(), anyString(), anyString(),
                any(), anyString());
        verify(store, never()).failTurn(anyString(), anyString(), anyString(),
                anyString(), anyString(), anyString());
    }

    // A restarted model attempt retracts the prefix it published (#13319):
    // the deltas it covers are flushed before the store blanks their range,
    // and the cursor passes the retraction event itself.
    // 再開したモデルの試行は公開済みの先頭部分を撤回する（#13319）。ストアが範囲を空にする前に対象の
    // 差分をフラッシュし、カーソルは撤回イベント自身も通過する。
    @Test
    void retractsInBandRetryOutputBeforeRecordingTheReplay() {
        String tenantId = "tenant-inband-retract";
        String sessionId = "session-inband-retract";
        String turnId = "turn-inband-retract";
        String promptId = "11111111-1111-4111-8111-111111111111";
        SessionRecord session = new SessionRecord(tenantId, sessionId,
                "qwen-code", null, "ACTIVE", "boot-new", "epoch-new", 2,
                0, 1, 1, null, 1);
        TurnRecord claimed = turn(tenantId, sessionId, turnId, promptId,
                "epoch-new", 2);

        AgentStateStore store = mock(AgentStateStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
        ExecutorService executor = directExecutor();
        when(runtimeWarmer.isEnabled()).thenReturn(false);
        when(store.claimTurn(eq(tenantId), eq(sessionId), eq(turnId),
                anyString(), any(Duration.class)))
                .thenReturn(Optional.of(claimed));
        when(store.requireSession(tenantId, sessionId)).thenReturn(session);
        when(harness.recoverManagedRuntime(tenantId, sessionId, false))
                .thenReturn(new Attachment("boot-new", null, 2L, "epoch-new"));
        when(store.bindHarness(eq(tenantId), eq(sessionId), eq(turnId),
                anyString(), eq("boot-new"))).thenReturn(true);
        when(store.findTurn(tenantId, sessionId, turnId))
                .thenReturn(Optional.of(claimed));
        List<SourceEvent> frames = List.of(
                new SourceEvent(3L, "session_update", Map.of("update",
                        Map.of("sessionUpdate", "agent_message_chunk",
                                "content", Map.of("type", "text",
                                        "text", "orphaned "))),
                        promptId, Map.of()),
                // A second delta stays batched (it is not the first visible
                // text), so only a correct flush-before-retract records it
                // ahead of the retraction.
                // 2つ目の差分は最初に表示するテキストではなくバッチ内に残る。撤回前のフラッシュが正しけれ
                // ば、この差分も撤回より先に記録される。
                new SourceEvent(4L, "session_update", Map.of("update",
                        Map.of("sessionUpdate", "agent_message_chunk",
                                "content", Map.of("type", "text",
                                        "text", "prefix"))),
                        promptId, Map.of()),
                new SourceEvent(5L, "message_retracted",
                        Map.of("turnId", turnId, "messageId", "message-1",
                                "fromSequence", 3),
                        promptId, Map.of()),
                new SourceEvent(6L, "session_update", Map.of("update",
                        Map.of("sessionUpdate", "agent_message_chunk",
                                "content", Map.of("type", "text",
                                        "text", "recovered"))),
                        promptId, Map.of()),
                new SourceEvent(7L, "turn_complete",
                        Map.of("stopReason", "end_turn"), promptId,
                        Map.of()));
        when(harness.stream(tenantId, sessionId, 2, "epoch-new"))
                .thenReturn(new SourceStream() {
                    private int index;

                    @Override
                    public String eventEpoch() {
                        return "epoch-new";
                    }

                    @Override
                    public SourceEvent next() {
                        return index < frames.size() ? frames.get(index++)
                                : null;
                    }

                    @Override
                    public void close() {
                    }
                });

        HarnessCoordinator coordinator = new HarnessCoordinator(store,
                harness, new HarnessEventProjector(), runtimeWarmer, executor,
                Clock.systemUTC(), new ManagedAgentProperties());
        try {
            coordinator.dispatch(tenantId, sessionId, turnId);
        } finally {
            coordinator.close();
        }
        InOrder order = inOrder(store);
        // The orphaned deltas are recorded before the retraction they fall
        // under: the first as the first visible text, the second by the
        // branch's flush. The replay's delta is recorded after it.
        // 取り残された差分は対象の撤回より先に記録する。最初の差分は最初の表示テキストとして、
        // 2つ目はこの分岐でのフラッシュによって記録し、再生時の差分は撤回の後に記録する。
        order.verify(store).recordHarnessEvents(eq(tenantId), eq(sessionId),
                eq(turnId), anyString(), eq("epoch-new"),
                argThat(events -> events.size() == 1
                        && events.get(0).sourceId() == 3L));
        order.verify(store).recordHarnessEvents(eq(tenantId), eq(sessionId),
                eq(turnId), anyString(), eq("epoch-new"),
                argThat(events -> events.size() == 1
                        && events.get(0).sourceId() == 4L));
        order.verify(store).retractHarnessTurnOutput(eq(tenantId),
                eq(sessionId), eq(turnId), anyString(), eq("epoch-new"),
                eq(3L), eq(5L));
        order.verify(store).recordHarnessEvents(eq(tenantId), eq(sessionId),
                eq(turnId), anyString(), eq("epoch-new"),
                argThat(events -> events.size() == 1
                        && events.get(0).sourceId() == 6L));
        order.verify(store).recordHarnessEvents(eq(tenantId), eq(sessionId),
                eq(turnId), anyString(), eq("epoch-new"),
                argThat(events -> events.size() == 1
                        && "turn.completed".equals(
                                events.get(0).projection().type())));
        verify(store, never()).failTurn(anyString(), anyString(), anyString(),
                anyString(), anyString(), anyString());
    }

    // A retraction without a usable fromSequence fails closed: the Turn is
    // retried, never silently completed over a prefix that stays published.
    // 有効な fromSequence のない撤回は安全側で失敗させる。ターンを再試行し、先頭部分が公開されたまま黙
    // って完了させない。
    @Test
    void refusesAMalformedRetractionEvent() {
        String tenantId = "tenant-inband-retract-bad";
        String sessionId = "session-inband-retract-bad";
        String turnId = "turn-inband-retract-bad";
        String promptId = "11111111-1111-4111-8111-111111111111";
        SessionRecord session = new SessionRecord(tenantId, sessionId,
                "qwen-code", null, "ACTIVE", "boot-new", "epoch-new", 2,
                0, 1, 1, null, 1);
        TurnRecord claimed = turn(tenantId, sessionId, turnId, promptId,
                "epoch-new", 2);

        AgentStateStore store = mock(AgentStateStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
        ExecutorService executor = directExecutor();
        when(runtimeWarmer.isEnabled()).thenReturn(false);
        when(store.claimTurn(eq(tenantId), eq(sessionId), eq(turnId),
                anyString(), any(Duration.class)))
                .thenReturn(Optional.of(claimed));
        when(store.requireSession(tenantId, sessionId)).thenReturn(session);
        when(harness.recoverManagedRuntime(tenantId, sessionId, false))
                .thenReturn(new Attachment("boot-new", null, 2L, "epoch-new"));
        when(store.bindHarness(eq(tenantId), eq(sessionId), eq(turnId),
                anyString(), eq("boot-new"))).thenReturn(true);
        when(store.findTurn(tenantId, sessionId, turnId))
                .thenReturn(Optional.of(claimed));
        when(harness.stream(tenantId, sessionId, 2, "epoch-new"))
                .thenReturn(new SourceStream() {
                    private boolean emitted;

                    @Override
                    public String eventEpoch() {
                        return "epoch-new";
                    }

                    @Override
                    public SourceEvent next() {
                        if (emitted) {
                            return null;
                        }
                        emitted = true;
                        return new SourceEvent(3L, "message_retracted",
                                Map.of("turnId", turnId, "messageId",
                                        "message-1"),
                                promptId, Map.of());
                    }

                    @Override
                    public void close() {
                    }
                });

        HarnessCoordinator coordinator = new HarnessCoordinator(store,
                harness, new HarnessEventProjector(), runtimeWarmer, executor,
                Clock.systemUTC(), new ManagedAgentProperties());
        try {
            coordinator.dispatch(tenantId, sessionId, turnId);
        } finally {
            coordinator.close();
        }

        verify(store, never()).retractHarnessTurnOutput(anyString(),
                anyString(), anyString(), anyString(), anyString(), anyLong(),
                anyLong());
        verify(store, never()).recordHarnessEvents(anyString(), anyString(),
                anyString(), anyString(), anyString(),
                argThat(events -> events.stream().anyMatch(
                        event -> event.projection() != null
                                && event.projection().terminal())));
        verify(store).scheduleTurnRetry(eq(tenantId), eq(sessionId),
                eq(turnId), anyString(), anyLong(), eq(false));
        verify(store, never()).failTurn(anyString(), anyString(), anyString(),
                anyString(), anyString(), anyString());
    }

    // The reconcile gate on a terminal fail must read the row, not the
    // claim-time record: a prior owner's admission that landed after the
    // claim leaves the claim-time flag false while the row shows the mark
    // and its epoch, and an immediate-terminal route must reconcile that
    // execution before clearing the dispatch owner exactly like the
    // budget-exhaustion route does (review round 12, R12-3; the epoch
    // precondition itself is R6-3's).
    // 最終失敗時に照合が必要かどうかは、操作権取得時のレコードではなく現在の行を見る。
    // 取得後に前の所有者の受付が記録されると、取得時のフラグは false でも、現在の行には印と epoch
    // がある。直ちに終了する経路も回数を使い切った経路と同様、ディスパッチ所有者を消す前にその実行を
    // 照合する必要がある（レビュー第12回、R12-3。epoch の前提自体は R6-3）。
    @Test
    void terminalFailReconcilesAnAdmissionPostedAfterTheClaim() {
        AgentStateStore store = mock(AgentStateStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
        when(runtimeWarmer.isEnabled()).thenReturn(false);
        TurnRecord claimed = turn("tenant", "session", "turn", "prompt",
                null, 0, "RUNNING", false, 0);
        // The durable record advanced past the claim: the submission and
        // its recorded admission landed between the claim and the attach.
        // 永続レコードは操作権取得時より先に進み、取得から接続までの間に送信とその受付が記録された。
        TurnRecord admitted = turn("tenant", "session", "turn", "prompt",
                "epoch-1", 3, "RUNNING", true, 0);
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn"),
                anyString(), any(Duration.class)))
                .thenReturn(Optional.of(claimed));
        when(store.requireSession("tenant", "session")).thenReturn(
                new SessionRecord("tenant", "session", "qwen-code", null,
                        "ACTIVE", "boot-old", null, 0, 0, 1, 1, null, 1));
        when(store.findTurn("tenant", "session", "turn"))
                .thenReturn(Optional.of(admitted));
        when(store.bindHarness(eq("tenant"), eq("session"), eq("turn"),
                anyString(), eq("boot-old"))).thenReturn(true);
        when(harness.recoverManagedRuntime("tenant", "session", false))
                .thenThrow(mock(HarnessProtocolFailure.class));
        HarnessCoordinator coordinator = new HarnessCoordinator(store, harness,
                new HarnessEventProjector(), runtimeWarmer,
                directExecutor(), Clock.systemUTC(),
                new ManagedAgentProperties());
        try {
            coordinator.dispatch("tenant", "session", "turn");
        } finally {
            coordinator.close();
        }
        InOrder order = inOrder(store, harness);
        order.verify(harness).cancel("tenant", "session");
        order.verify(store).failTurn(eq("tenant"), eq("session"),
                eq("turn"), anyString(), eq("hosted_harness_protocol_error"),
                anyString());
    }

    // 【補足】ここから TurnRecord（ターンの DB 行）を作るテスト用ヘルパー。Java のオーバーロードで引数を省略でき、
    // 省略時の既定値は status="RUNNING"・submissionAttempted=true（送信試行済み）・retryCount=0。
    //   - eventEpoch: Harness が受け付けたときのイベント世代 ID（null = まだ受付されていない）
    //   - lastEventId: どこまでイベントを取り込んだか（ストリーム再開位置 = watermark）
    //   - submissionAttempted: Harness に送信を試みた印（true なら「受付済みかもしれない」扱い）
    //   - retryCount: 消費した再試行回数（再試行上限の判定に使う）
    // 4 番目の最終形だけが実際に new TurnRecord(...) を呼び、それ以外はこれに委譲する。
    private static TurnRecord turn(String tenantId, String sessionId,
            String turnId, String promptId, String eventEpoch,
            long lastEventId) {
        return turn(tenantId, sessionId, turnId, promptId, eventEpoch,
                lastEventId, true, 0);
    }

    private static TurnRecord turn(String tenantId, String sessionId,
            String turnId, String promptId, String eventEpoch,
            long lastEventId, boolean submissionAttempted, int retryCount) {
        return turn(tenantId, sessionId, turnId, promptId, eventEpoch,
                lastEventId, "RUNNING", submissionAttempted, retryCount);
    }

    private static TurnRecord turn(String tenantId, String sessionId,
            String turnId, String promptId, String eventEpoch,
            long lastEventId, String status) {
        return turn(tenantId, sessionId, turnId, promptId, eventEpoch,
                lastEventId, status, true, 0);
    }

    private static TurnRecord turn(String tenantId, String sessionId,
            String turnId, String promptId, String eventEpoch,
            long lastEventId, String status, boolean submissionAttempted,
            int retryCount) {
        return new TurnRecord(tenantId, sessionId, turnId, promptId,
                List.of(Map.of("type", "text", "text", "recover")),
                "sha256:" + "a".repeat(64), status, submissionAttempted,
                eventEpoch, lastEventId, "previous-owner", Long.MAX_VALUE,
                retryCount, retryCount, 0, null, null, null, 1, 1, null, 1);
    }

    // 【補足】テスト用の SourceStream（Harness からのイベントストリーム）実装。匿名クラスで、
    // 1 回目の next() で stopReason=cancelled の turn_complete（キャンセル完了）を 1 件返し、2 回目以降は null（終端）を返す。
    private static SourceStream cancelledStream(String promptId) {
        return new SourceStream() {
            private boolean emitted;

            @Override
            public String eventEpoch() {
                return "epoch-new";
            }

            @Override
            public SourceEvent next() {
                if (emitted) {
                    return null;
                }
                emitted = true;
                return new SourceEvent(5L, "turn_complete",
                        Map.of("stopReason", "cancelled"), promptId,
                        Map.of());
            }

            @Override
            public void close() {
            }
        };
    }

    // 【補足】上と同様だが、stopReason=end_turn（正常完了）の turn_complete を 1 件だけ返すストリーム。
    private static SourceStream terminalStream(String promptId) {
        return new SourceStream() {
            private boolean emitted;

            @Override
            public String eventEpoch() {
                return "epoch-new";
            }

            @Override
            public SourceEvent next() {
                if (emitted) {
                    return null;
                }
                emitted = true;
                return new SourceEvent(1L, "turn_complete",
                        Map.of("stopReason", "end_turn"), promptId,
                        Map.of());
            }

            @Override
            public void close() {
            }
        };
    }

    // 【補足】リース（ターン処理権の有効期間）の設定値を、コンストラクタ（起動時）で検証することを確認する。
    // 更新間隔がゼロ・リース期間以上・1ms 未満などの不正値は IllegalStateException で起動を止める。
    // 実行時に初めて壊れるより、起動時に失敗したほうが原因が分かりやすい（fail-fast）。
    @Test
    void rejectsInvalidLeaseRenewConfiguration() {
        AgentStateStore store = mock(AgentStateStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        ManagedAgentProperties zeroRenew = new ManagedAgentProperties();
        zeroRenew.getDispatch().setLeaseRenewInterval(Duration.ZERO);
        // A zero renew interval used to die on the worker thread holding
        // the claimed turn; a renew >= duration kept losing the lease at
        // the first renewal and read as hosted_harness_unavailable.
        // 以前は更新間隔ゼロで、取得したターンを保持していたワーカースレッドが停止した。
        // 更新間隔がリース期間以上だと初回更新で毎回リースを失い、hosted_harness_unavailable として報告
        // されていた。
        assertThatThrownBy(() -> new HarnessCoordinator(store, harness,
                new HarnessEventProjector(), mock(RuntimeWarmer.class),
                directExecutor(), Clock.systemUTC(), zeroRenew))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("lease");

        ManagedAgentProperties inverted = new ManagedAgentProperties();
        inverted.getDispatch().setLeaseDuration(Duration.ofSeconds(10));
        inverted.getDispatch().setLeaseRenewInterval(Duration.ofSeconds(10));
        assertThatThrownBy(() -> new HarnessCoordinator(store, harness,
                new HarnessEventProjector(), mock(RuntimeWarmer.class),
                directExecutor(), Clock.systemUTC(), inverted))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("lease");

        // A sub-millisecond renew is positive, so only validating the
        // truncated millis rejects it; the scheduler would otherwise receive
        // period 0 and die on the worker thread holding the claimed turn.
        // 1ミリ秒未満でも正の更新間隔なので、ミリ秒に切り捨てた後の値を検証しなければ拒否できない。
        // そのままではスケジューラーが周期0を受け取り、操作権を保持したワーカースレッドで停止する。
        ManagedAgentProperties subMillis = new ManagedAgentProperties();
        subMillis.getDispatch()
                .setLeaseRenewInterval(Duration.ofNanos(999_999));
        assertThatThrownBy(() -> new HarnessCoordinator(store, harness,
                new HarnessEventProjector(), mock(RuntimeWarmer.class),
                directExecutor(), Clock.systemUTC(), subMillis))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("lease");

        // With the default 60 s duration a negative renew passes the
        // renew >= duration comparison, so only the renew-side bound rejects
        // it.
        // リース期間が既定の60秒の場合、負の更新間隔は「更新間隔がリース期間以上」の検査を通過するため、
        // 更新間隔側の範囲検査でのみ拒否できる。
        ManagedAgentProperties negativeRenew = new ManagedAgentProperties();
        negativeRenew.getDispatch()
                .setLeaseRenewInterval(Duration.ofSeconds(-1));
        assertThatThrownBy(() -> new HarnessCoordinator(store, harness,
                new HarnessEventProjector(), mock(RuntimeWarmer.class),
                directExecutor(), Clock.systemUTC(), negativeRenew))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("lease");

        // A renew just under the duration orders below it but leaves no
        // margin for the renewal's own execution.
        // 更新間隔がリース期間をわずかに下回れば大小関係は満たすが、更新処理自体を実行する余裕がない。
        ManagedAgentProperties tightRenew = new ManagedAgentProperties();
        tightRenew.getDispatch().setLeaseRenewInterval(Duration.ofSeconds(59));
        assertThatThrownBy(() -> new HarnessCoordinator(store, harness,
                new HarnessEventProjector(), mock(RuntimeWarmer.class),
                directExecutor(), Clock.systemUTC(), tightRenew))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("lease");

        // A sub-millisecond pair whose truncated margin is zero: both sides
        // round to 1 ms, so the renewal period equals the lease on the
        // scheduler's clock.
        // 切り捨てると余裕がゼロになる、差が1ミリ秒未満の組。両方とも1msになるため、スケジューラーの時計
        // では更新周期がリース期間に等しくなる。
        ManagedAgentProperties zeroMargin = new ManagedAgentProperties();
        zeroMargin.getDispatch().setLeaseDuration(Duration.ofNanos(1_900_000));
        zeroMargin.getDispatch()
                .setLeaseRenewInterval(Duration.ofNanos(1_500_000));
        assertThatThrownBy(() -> new HarnessCoordinator(store, harness,
                new HarnessEventProjector(), mock(RuntimeWarmer.class),
                directExecutor(), Clock.systemUTC(), zeroMargin))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("lease");

        // The defaults (60 s lease / 20 s renew) keep passing.
        // 既定値（リース60秒、更新20秒）は引き続き検証を通る。
        new HarnessCoordinator(store, harness, new HarnessEventProjector(),
                mock(RuntimeWarmer.class), directExecutor(),
                Clock.systemUTC(), new ManagedAgentProperties()).close();
    }

    // 【補足】CoordinatorTestSupport.directExecutor() は ExecutorService のモックで、execute()/submit() に渡された
    // Runnable をその場（呼び出しスレッド）で実行する。非同期処理を同期化し、dispatch() から戻った時点で
    // すべての処理が終わっているようにして、verify を待ち時間なしで書けるようにしている。
    private static ExecutorService directExecutor() {
        return CoordinatorTestSupport.directExecutor();
    }
}
