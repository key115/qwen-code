package com.alibaba.qwen.code.managedagent.workspace;

import com.alibaba.qwen.code.managedagent.adapters.workspace.ChildWorktreeGit;
import com.alibaba.qwen.code.managedagent.adapters.workspace.LocalWorktreeFiles;
import com.alibaba.qwen.code.managedagent.adapters.workspace.SessionWorktreeGit;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.config.ManagedArtifactConfiguration;
import com.alibaba.qwen.code.managedagent.contracts.workspace.SessionWorktreeOperations;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorktreeFiles;
import com.alibaba.qwen.code.managedagent.event.MessageMaterializer;
import com.alibaba.qwen.code.managedagent.persistence.JdbcSessionWorktreeStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcWorkspaceExecutionStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.session.HarnessCoordinator;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.springframework.boot.autoconfigure.task.TaskSchedulingAutoConfiguration;
import org.springframework.context.annotation.AnnotationConfigApplicationContext;
import org.springframework.context.annotation.Configuration;
import org.springframework.scheduling.annotation.EnableScheduling;
import org.springframework.scheduling.concurrent.ThreadPoolTaskScheduler;

import java.time.Instant;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

// 【補足】このファイルの役割: SessionWorktreeService（セッション専用の Git worktree を作成・削除する非同期サービス）の単体テスト。
// サービスは scan()（定期実行）で処理待ちの行を取り出し、drive(row) で 1 件ずつ状態遷移（PREPARING → READY、
// REMOVING → 削除など）を進める。ここでは DB ストア（JdbcSessionWorktreeStore）・ワークスペースの実行権限ストア・
// セッションストアをモックにし、各失敗パターンでどの状態遷移メソッド（defer/retry/complete）が呼ばれるかを検証する。
// holdForMaintenance(...) は「ワークスペースを保守作業用に排他確保する」処理で、git 操作の前に必ず呼ばれる。
class SessionWorktreeServiceTest {
    private final JdbcSessionWorktreeStore store = mock(JdbcSessionWorktreeStore.class);
    private final JdbcWorkspaceExecutionStore execution = mock(JdbcWorkspaceExecutionStore.class);
    private final ManagedAgentStore sessions = mock(ManagedAgentStore.class);
    private final SessionWorktreeService service = com.alibaba.qwen.code.managedagent.VerificationFixtures.configure(new SessionWorktreeService(store, execution, new ManagedAgentProperties(),
            sessions, mock(HarnessCoordinator.class)));

    @AfterEach
    void stop() {
        service.stop();
    }

    // 【補足】@Scheduled を有効にするだけの最小設定クラス。
    @Configuration
    @EnableScheduling
    static class SchedulingHarness { }

    // 【補足】scan 中の resumeStopped() が詰まっても（release ラッチ待ち）、Spring 既定の taskScheduler は別タスクを
    // 実行できることを検証する。scan が専用スレッド（名前が "session-worktree-" で始まる）で動いている証拠も確認する。
    // 共有スケジューラを塞ぐと、他の定期処理（復旧ジョブ等）が全部止まってしまうため重要。
    @Test
    void parkedWorktreeScanDoesNotBlockTheDefaultScheduler() throws Exception {
        var entered = new CountDownLatch(1);
        var release = new CountDownLatch(1);
        var scanThread = new AtomicReference<String>();
        doAnswer(invocation -> {
            scanThread.set(Thread.currentThread().getName());
            entered.countDown();
            release.await(10, TimeUnit.SECONDS);
            return null;
        }).when(store).resumeStopped();
        var context = new AnnotationConfigApplicationContext();
        context.register(SchedulingHarness.class,
                TaskSchedulingAutoConfiguration.class,
                ManagedArtifactConfiguration.class);
        context.registerBean(ManagedAgentProperties.class, ManagedAgentProperties::new);
        context.registerBean(MessageMaterializer.class, () -> mock(MessageMaterializer.class));
        context.registerBean(WorktreeFiles.class, LocalWorktreeFiles::new);
        context.registerBean(SessionWorktreeOperations.Factory.class,
                () -> (git, timeout) -> new SessionWorktreeGit(new ChildWorktreeGit(git, timeout)));
        context.registerBean("worktrees", SessionWorktreeService.class, () -> service);
        try {
            context.refresh();
            assertThat(entered.await(5, TimeUnit.SECONDS)).isTrue();
            var tick = new CountDownLatch(1);
            context.getBean("taskScheduler", ThreadPoolTaskScheduler.class)
                    .schedule(tick::countDown, Instant.now());
            assertThat(tick.await(2, TimeUnit.SECONDS)).isTrue();
            assertThat(scanThread.get()).startsWith("session-worktree-");
        } finally {
            release.countDown();
            context.close();
        }
    }

    // 【補足】ワークスペースが使用中（workspace_busy）なら defer（後回し）にするだけで、再試行回数を消費する retry も、
    // 完了（失敗確定）も、初回ターンの失敗通知もしない。混雑は正常な一時状態なので失敗扱いにしない。
    @Test
    void storageBusyDefersWithoutFailingOrConsumingAnAttempt() {
        var row = preparing();
        when(execution.holdForMaintenance(any(), anyString(), anyLong())).thenThrow(
                new RuntimeBrokerException(409, "workspace_busy", "busy", true));
        service.drive(row);
        verify(store).defer(eq(row), anyString(), eq("workspace_busy"));
        verify(store, never()).retry(any(), anyString(), anyString());
        verify(store, never()).complete(any(), anyString(), anyString(), any(), any());
        verify(sessions, never()).failWorktreeInitialTurns(anyString(), anyString(), anyString());
    }

    // 【補足】再試行可能なマウント失敗（workspace_unavailable, retryable=true）は retry にし、同じ準備内容のまま次回やり直す。
    @Test
    void retryableMountFailureKeepsTheSamePreparation() {
        var row = preparing();
        when(execution.holdForMaintenance(any(), anyString(), anyLong())).thenThrow(
                new RuntimeBrokerException(409, "workspace_unavailable", "temporary", true));
        service.drive(row);
        verify(store).retry(eq(row), anyString(), eq("workspace_unavailable"));
        verify(store, never()).complete(any(), anyString(), anyString(), any(), any());
    }

    // 【補足】以前の git 実行が停止したか確認できない（maintenance_stop_unverified, 再試行不可）場合は BLOCKED で確定し、
    // 保守用の確保も解放しない。止まったか分からないプロセスと並行して git を触る危険を避けるため。
    @Test
    void unknownOriginalGitExecutionStaysBlocked() {
        var row = preparing();
        when(execution.holdForMaintenance(any(), anyString(), anyLong())).thenThrow(
                new RuntimeBrokerException(409, "maintenance_stop_unverified", "unknown", false));
        when(store.maintenanceHeld(row)).thenReturn(true);
        service.drive(row);
        verify(store).complete(eq(row), anyString(), eq("BLOCKED"), eq(null), eq("maintenance_stop_unverified"));
        verify(execution, never()).releaseMaintenance(any(), anyString(), anyLong(), anyString());
    }

    // 【補足】削除（REMOVING）では、保守用の確保を取った「後」にもう一度 cleanupBlocker（書き込み中のセッションや権限）を確認する。
    // 2 回目で worktree_forbidden が出たら確保を解放し、削除せずに READY に戻す（確認と確保の間の競合 TOCTOU 対策）。
    @Test
    void cleanupRechecksWritersAndPermissionAfterTakingMaintenance() {
        var row = operation("REMOVING");
        when(store.cleanupBlocker(row)).thenReturn(null, "worktree_forbidden");
        when(execution.holdForMaintenance(any(), anyString(), anyLong())).thenReturn("step");
        service.drive(row);
        verify(execution).releaseMaintenance(any(), eq(row.operationId()), eq(row.generation()), eq("step"));
        verify(store).complete(eq(row), anyString(), eq("READY"), eq(null), eq("worktree_forbidden"));
    }

    // 【補足】worktree 作成の失敗を DB に確定した後、初回ターンの失敗通知の前にプロセスが中断した場合でも、
    // 次の scan() で failedInitialSessions() から拾い直して failWorktreeInitialTurns を呼ぶ（取りこぼし防止）。
    @Test
    void scanSettlesTheInitialTurnAfterAFailureCommitWasInterrupted() {
        when(store.failedInitialSessions()).thenReturn(java.util.Collections.singletonList(new String[] {"tenant", "session", "worktree_git_failed"}));
        when(store.due()).thenReturn(List.of());
        service.scan();
        verify(sessions).failWorktreeInitialTurns("tenant", "session", "worktree_git_failed");
    }

    private JdbcSessionWorktreeStore.Row preparing() {
        return operation("PREPARING");
    }

    // 【補足】指定状態の worktree 操作行（Row）と計画（Plan）を作り、claim()（処理権取得）と active() が成功するようスタブする。
    // Plan には worktree のパス .qwen-managed-worktrees/<id> とブランチ名 worktree-managed-<id> などが入る。
    private JdbcSessionWorktreeStore.Row operation(String state) {
        String id = "a".repeat(32);
        var plan = new JdbcSessionWorktreeStore.Plan("tenant", "workspace", 1, "storage", "project", "config", 1,
                "/storage", "root", "project", ".", "/storage/project/.git", "git", null, "a".repeat(40),
                id, ".qwen-managed-worktrees/" + id, ".qwen-managed-worktrees/" + id, "worktree-managed-" + id);
        var row = new JdbcSessionWorktreeStore.Row("tenant", "session", "workspace", id, state, plan, null, id,
                null, 1, null, state, 0, 1, null, "actor");
        when(store.claim(eq(row), anyString(), anyLong())).thenReturn(row);
        when(store.active(row)).thenReturn(true);
        return row;
    }
}
