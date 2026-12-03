package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.model.ApiModels.InputBlock;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.model.StoreModels.Admission;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.JdbcSessionWorktreeStore;
import com.alibaba.qwen.code.managedagent.workspace.SessionWorktreeService;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

import java.util.List;
import java.util.Optional;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.argThat;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

// 【補足】このファイルの役割: ManagedAgentService.createWorkspaceSession()（Workspace 上で Session を作る API の
// サービス層）が、セッション専用の Git worktree（作業用の別チェックアウト）を伴う作成要求をどう扱うかを検証する。
// 主な関心は「順序」:
//   - worktree の事前確認（preflight）を DB への作成コマンド挿入より先に行うこと
//   - worktree の準備が終わるまでは Harness（エージェント実行環境）の起動・ターン配信をしないこと
//   - 同じ冪等キー（idempotency key）での再送は、preflight や実行環境の確認より前に記録済み結果を返すこと
// 依存（AgentStateStore, HarnessConnector, HarnessCoordinator, SessionWorktreeService）はすべて Mockito の mock。
class ManagedAgentServiceWorktreeTest {
    private final AgentStateStore store = mock(AgentStateStore.class);
    private final HarnessConnector harness = mock(HarnessConnector.class);
    private final HarnessCoordinator coordinator = mock(HarnessCoordinator.class);
    private final SessionWorktreeService worktrees = mock(SessionWorktreeService.class);
    private final WorkspaceSelection selection = new WorkspaceSelection("workspace", ".");
    private final SessionWorktreeService.Request request = new SessionWorktreeService.Request("main");
    // 【補足】RequestDigests と SdkHarnessRules は実物を使い、DB・Harness 連携部分だけを mock にしている。
    private final ManagedAgentService service = new ManagedAgentService(store, new RequestDigests(),
            coordinator, harness, mock(JdbcManagedWorkspaceRegistry.class), new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());

    // 【補足】@ParameterizedTest + @ValueSource で、初回プロンプトあり（true）/なし（false）の 2 通りを実行する
    // （JUnit 5 のパラメータ化テスト）。どちらの場合も:
    //   1. preflight が呼ばれ、その結果の Plan が作成コマンド（command.worktree()）にそのまま渡ること
    //   2. 作成コマンドの各フィールドが入力どおりであること（argThat で中身を照合）
    //   3. HarnessCoordinator に一切触れないこと（verifyNoInteractions）
    // を確認する。3 が崩れると、worktree がまだ "preparing" の状態でエージェントが起動し、
    // 存在しないディレクトリでツールを実行してしまう。
    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void creationDoesNotWarmOrDispatchBeforeTheWorktreeIsReady(boolean prompted) {
        service.setSessionWorktrees(worktrees);
        var plan = mock(JdbcSessionWorktreeStore.Plan.class);
        when(worktrees.preflight("tenant", "actor", selection, request)).thenReturn(plan);
        when(harness.isAvailable()).thenReturn(true);
        when(harness.isWorkspaceFilesAvailable()).thenReturn(true);
        when(store.findSessionWorktree("tenant", "session")).thenReturn(descriptor());
        when(store.insertWorkspaceSessionCommand(argThat(command -> command != null
                && "tenant".equals(command.tenantId()) && "actor".equals(command.actorId())
                && "key".equals(command.idempotencyKey()) && "qwen-code".equals(command.agentId())
                && command.requestedRevision() == null && "title".equals(command.title())
                && selection.equals(command.selection()) && command.requestedApprovalMode() == null
                && command.requestedPlanMode() == null && command.modelId() == null
                && command.extensionPins() == null && plan.equals(command.worktree()))))
                .thenReturn(new Admission("session", prompted ? "turn" : null, false, true));

        var result = service.createWorkspaceSession("tenant", "actor", "key", "qwen-code", null,
                "title", null, prompted ? List.of(new InputBlock("text", "go")) : List.of(), selection,
                null, null, List.of(), null, null, request);

        assertThat(result.sessionId()).isEqualTo("session");
        verify(worktrees).preflight("tenant", "actor", selection, request);
        verifyNoInteractions(coordinator);
    }

    // 【補足】同じ冪等キーで既に作成済みの要求（findWorkspaceCreateReplay が Admission を返す）は、
    // worktree の preflight もコーディネーターも呼ばずに記録済み結果を replayed=true で返すことを検証する。
    // 再送のたびに preflight を走らせると、二重に worktree を準備したり、一時的な障害で再送が失敗したりするため。
    @Test
    void recordedCreationReplaysBeforeWorktreePreflightOrRuntimeAvailability() {
        service.setSessionWorktrees(worktrees);
        when(store.findWorkspaceCreateReplay(eq("tenant"), eq("actor"), eq("key"), anyString()))
                .thenReturn(Optional.of(new Admission("session", "turn", true, false)));
        when(harness.isAvailable()).thenReturn(true);
        when(harness.isWorkspaceFilesAvailable()).thenReturn(true);
        when(store.findSessionWorktree("tenant", "session")).thenReturn(descriptor());

        var result = service.createWorkspaceSession("tenant", "actor", "key", "qwen-code", null,
                "title", null, List.of(new InputBlock("text", "go")), selection,
                null, null, List.of(), null, null, request);

        assertThat(result.replayed()).isTrue();
        assertThat(result.sessionId()).isEqualTo("session");
        verifyNoInteractions(worktrees, coordinator);
    }

    // 【補足】テスト用の worktree 記述子。状態 "preparing"、ブランチ "qwen/session"、40 桁の SHA-1 風コミット ID を持つ。
    private static JdbcSessionWorktreeStore.Descriptor descriptor() {
        return new JdbcSessionWorktreeStore.Descriptor("worktree", "session", "workspace", "preparing",
                "qwen/session", "a".repeat(40), ".qwen-managed-worktrees/worktree", "operation", 1, null);
    }
}
