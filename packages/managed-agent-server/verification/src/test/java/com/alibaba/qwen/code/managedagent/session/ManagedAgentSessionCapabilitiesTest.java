package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.contracts.workspace.RuntimeWarmer;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.model.ApiModels.SessionRecovery;
import com.alibaba.qwen.code.managedagent.model.ApiModels.SessionRecoveryActions;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellLifecycleOperation;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionLineage;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionPage;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.springframework.beans.factory.support.StaticListableBeanFactory;

import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyCollection;
import static org.mockito.ArgumentMatchers.anyList;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

// 【補足】このファイルの役割: ManagedAgentService が Session の表示用ビュー（Web Shell 向け getWebShellSession /
// listWebShellSessions、公開 API 向け getPublicSession / listPublicSessions）に載せる capabilities
// （＝この Session で今どの操作が可能か: ターン送信・承認モード変更・終了・削除・端末・クライアントファイルなど）の
// 算出ロジックを検証する。UI はこのフラグを見てボタンを出し分けるので、
// 「実際には拒否される操作を可能と表示しない」「1 件の不正データで一覧全体を壊さない」ことが重要。
// 依存はすべて Mockito の mock で、各テストが必要な対応状況（Harness・Workspace・権限）を when(...) で組み立てる。
class ManagedAgentSessionCapabilitiesTest {
    // 【補足】(child, owner) の 4 通りで、単体取得と一覧取得の両方のビューを検証する。
    //   - child: 子エージェントの Session（親 Session から起動されたもの）か。子は直接ターンを送れず、さらに子を作れない
    //   - owner: 閲覧者が承認（approval）の所有者か。終了・削除・承認モード変更・プランモードには所有者権限が必要
    // 期待値は「子であることの制限」と「所有者であることの条件」の AND で決まる（例: 承認モード変更は !child && owner）。
    // 作業ディレクトリ変更（cwdChange）は FILES プロファイルでは常に不可。
    @ParameterizedTest
    @CsvSource({"false,true", "false,false", "true,true", "true,false"})
    void publicChildRestrictionsComposeWithLifecycleOwnership(boolean child, boolean owner) {
        var store = mock(AgentStateStore.class);
        var workspaces = mock(JdbcManagedWorkspaceRegistry.class);
        var harness = mock(HarnessConnector.class);
        var warmer = mock(RuntimeWarmer.class);
        var service = new ManagedAgentService(store, new RequestDigests(),
                mock(HarnessCoordinator.class), harness, workspaces, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        service.setRuntimeWarmer(warmer);
        var workspace = new ContextBinding("tenant", "workspace", 1,
                "storage", ".", WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1);
        var session = new SessionRecord("tenant", "session", "qwen-code", "1", "title",
                "ACTIVE", null, null, 0, 0, 0, 1, 1, null, 1, workspace, "default",
                WorkspaceToolProfiles.FILES, null, 1);
        when(store.workspaceFilesEnabled()).thenReturn(true);
        when(harness.isWorkspaceFilesAvailable()).thenReturn(true);
        when(harness.supportsApprovalSelection()).thenReturn(true);
        when(harness.supportsPublicChildAgents()).thenReturn(true);
        when(harness.supportsPlanMode()).thenReturn(true);
        when(harness.supportsLifecycle(anyString())).thenReturn(true);
        when(warmer.supportsWorkspaceContextChange(workspace)).thenReturn(true);
        when(warmer.supportsWorkspaceClose(workspace)).thenReturn(true);
        when(workspaces.canRead("tenant", "actor", "workspace")).thenReturn(true);
        when(workspaces.findReadable(eq("tenant"), eq("actor"), anyCollection()))
                .thenReturn(Map.of("workspace",
                        new JdbcManagedWorkspaceRegistry.ReadableGrant("workspace", 1, "storage", true)));
        when(store.sessionsWithExecutionRegistryFacts(eq("tenant"), any())).thenReturn(Set.of("session"));
        when(store.findApprovalOwners("tenant", "actor", List.of("session")))
                .thenReturn(owner ? Set.of("session") : Set.of());
        when(store.supportsPlanMode(session)).thenReturn(true);
        when(store.requireSession("tenant", "session")).thenReturn(session);
        when(store.listSessions("tenant", "actor", null, null, 10, "all"))
                .thenReturn(new SessionPage(List.of(session), false));
        when(store.findChildLineage("tenant", "session"))
                .thenReturn(child ? new SessionLineage("parent", "parent", "run", 1) : null);

        var views = List.of(service.getWebShellSession("tenant", "actor", "session"),
                service.listWebShellSessions("tenant", "actor", null, 10).data().getFirst());
        assertThat(views).allSatisfy(view -> {
            assertThat(view.capabilities().workspaceTurns()).isEqualTo(!child);
            assertThat(view.capabilities().cwdChange()).isFalse();
            assertThat(view.capabilities().approvalModeChange()).isEqualTo(!child && owner);
            assertThat(view.planModeSupported()).isEqualTo(!child && owner);
            assertThat(view.capabilities().sessionClose()).isEqualTo(owner);
            assertThat(view.capabilities().sessionDelete()).isEqualTo(owner);
            assertThat(view.capabilities().childAgents()).isEqualTo(!child);
        });
    }

    // 【補足】外部ファイル（EXTERNAL_FILES）プロファイルの Session で、登録情報の読み取りが例外（503）になっても、
    // 一覧は 2 件とも返り、その Session ではモデル変更・承認モード変更を「不可」と表示するだけで済むことを確認する。
    @Test
    void anUnprovableExternalRegistrationDoesNotFailTheWholeSessionPage() {
        var store = mock(AgentStateStore.class);
        var workspaces = mock(JdbcManagedWorkspaceRegistry.class);
        var harness = mock(HarnessConnector.class);
        var service = new ManagedAgentService(store, new RequestDigests(),
                mock(HarnessCoordinator.class), harness, workspaces,
                new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        var workspace = new ContextBinding("tenant", "workspace", 1,
                "storage", ".", WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1);
        var external = new SessionRecord("tenant", "external", "qwen-code", "1", "External",
                "ACTIVE", null, null, 0, 0, 0, 1, 1, null, 1, workspace, "default",
                WorkspaceToolProfiles.EXTERNAL_FILES, null, 1);
        var local = new SessionRecord("tenant", "local", "qwen-code", "1", "Local",
                "ACTIVE", null, null, 0, 0, 0, 1, 1, null, 1, workspace, "default",
                WorkspaceToolProfiles.FILES, null, 1);
        when(store.workspaceFilesEnabled()).thenReturn(true);
        when(harness.isWorkspaceFilesAvailable()).thenReturn(true);
        when(workspaces.canRead("tenant", "actor", "workspace")).thenReturn(true);
        when(workspaces.findReadable(eq("tenant"), eq("actor"), anyCollection()))
                .thenReturn(Map.of("workspace",
                        new JdbcManagedWorkspaceRegistry.ReadableGrant("workspace", 1, "storage", true)));
        when(store.sessionsWithExecutionRegistryFacts(eq("tenant"), any()))
                .thenReturn(Set.of("external", "local"));
        when(store.requireSession("tenant", "external")).thenReturn(external);
        when(store.listSessions("tenant", "actor", null, null, 10, "all"))
                .thenReturn(new SessionPage(List.of(external, local), false));
        // The durable registration read refuses an unreadable or undecodable
        // record by throwing. Rendering a capability flag must not propagate
        // that: one bad row would otherwise fail the listing for every Session.
        // 永続化した登録が読み取れない、または復号できない場合、読み取り処理は例外を投げて拒否する。
        // 利用可否フラグの表示からこの例外を伝播させると、不正な1行だけで全セッションの一覧が失敗する
        // ため、ここでは伝播させない。
        when(workspaces.externalFilesAllowed(workspace)).thenThrow(
                new com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException(503,
                        "managed_runtime_unavailable", "External registration is unreadable", true));

        var page = service.listWebShellSessions("tenant", "actor", null, 10).data();

        assertThat(page).hasSize(2);
        // Unproven eligibility advertises no context change; the mutating path
        // still calls the throwing admission check, so nothing is admitted.
        // 適格性を確認できなければコンテキスト変更を利用可能と表示しない。変更を行う経路は引き続き例外を
        // 投げる受付検査を呼ぶため、何も受け付けない。
        assertThat(page.getFirst().capabilities().modelChange()).isFalse();
        assertThat(page.getFirst().capabilities().approvalModeChange()).isFalse();
    }

    // 【補足】CLOSING 中（終了処理が未完了）の Session を単体取得すると、実行中のライフサイクル操作（op-close）と
    // 復旧情報（SessionRecovery: オペレーター対応が必要など）がビューに含まれ、ターン送信は不可になる。
    // SessionRecoveryService は StaticListableBeanFactory（Spring の簡易 Bean コンテナ）経由で ObjectProvider として渡している。
    @Test
    void recoveryProjectionKeepsAnUnsettledLifecycleOperationOnSingleSessionReads() {
        var store = mock(AgentStateStore.class);
        var service = new ManagedAgentService(store, new RequestDigests(),
                mock(HarnessCoordinator.class), mock(HarnessConnector.class), mock(JdbcManagedWorkspaceRegistry.class), new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        var session = new SessionRecord("tenant", "session", "qwen-code", "title", "CLOSING",
                null, null, 0, 0, 1, 1, null, 1);
        var operation = new WebShellLifecycleOperation("op-close", "close", "running", null);
        var recovery = new SessionRecovery("operator_required", "session_not_active", null, false,
                new SessionRecoveryActions(false, false, false), null);
        var recoveries = mock(SessionRecoveryService.class);
        var services = new StaticListableBeanFactory(Map.of("recovery", recoveries));
        service.setRecoveryServices(services.getBeanProvider(SessionRecoveryService.class));
        when(store.requireSession("tenant", "session")).thenReturn(session);
        when(store.findLatestLifecycleOperations("tenant", List.of("session")))
                .thenReturn(Map.of("session", operation));
        when(recoveries.projection(session, "actor")).thenReturn(recovery);

        var view = service.getWebShellSession("tenant", "actor", "session");

        assertThat(view.lifecycleOperation()).isEqualTo(operation);
        assertThat(view.recovery()).isEqualTo(recovery);
        assertThat(view.capabilities().workspaceTurns()).isFalse();
    }

    // 【補足】同じページに承認選択対応の Session（qwen-code）と非対応の Session（custom-agent）が混在する場合、
    // 一覧で一括計算しても非対応側に承認モード変更・プランモードを付与しないことを確認する。
    // 一括処理で「どれか 1 件が対応していれば全件 true」のような取り違えが起きていないかを見るテスト。
    @Test
    void mixedPageDoesNotGrantApprovalSelectionToAnUnsupportedProfile() {
        var store = mock(AgentStateStore.class);
        var workspaces = mock(JdbcManagedWorkspaceRegistry.class);
        var harness = mock(HarnessConnector.class);
        var warmer = mock(RuntimeWarmer.class);
        var service = new ManagedAgentService(store, new RequestDigests(),
                mock(HarnessCoordinator.class), harness, workspaces, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        service.setRuntimeWarmer(warmer);
        var workspace = new ContextBinding("tenant", "workspace", 1,
                "storage", ".", WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1);
        var supported = new SessionRecord("tenant", "supported", "qwen-code", "1", "Supported",
                "ACTIVE", null, null, 0, 0, 0, 1, 1, null, 1, workspace, "default", WorkspaceToolProfiles.FILES);
        var excluded = new SessionRecord("tenant", "excluded", "custom-agent", "1", "Excluded",
                "ACTIVE", null, null, 0, 0, 0, 1, 1, null, 1, workspace, "default", WorkspaceToolProfiles.FILES);
        when(store.workspaceFilesEnabled()).thenReturn(true);
        when(harness.isWorkspaceFilesAvailable()).thenReturn(true);
        when(harness.supportsApprovalSelection()).thenReturn(true);
        when(harness.supportsPlanMode()).thenReturn(true);
        when(harness.supportsLifecycle(anyString())).thenReturn(true);
        when(warmer.supportsWorkspaceContextChange(workspace)).thenReturn(true);
        when(warmer.supportsWorkspaceClose(workspace)).thenReturn(true);
        when(workspaces.canRead("tenant", "actor", "workspace")).thenReturn(true);
        when(workspaces.findReadable(eq("tenant"), eq("actor"), anyCollection()))
                .thenReturn(Map.of("workspace",
                        new JdbcManagedWorkspaceRegistry.ReadableGrant("workspace", 1, "storage", true)));
        when(store.sessionsWithExecutionRegistryFacts(eq("tenant"), any()))
                .thenReturn(Set.of("supported", "excluded"));
        when(store.findApprovalOwners(eq("tenant"), eq("actor"), anyList()))
                .thenAnswer(call -> new HashSet<String>(call.getArgument(2)));
        when(store.supportsPlanMode(any()))
                .thenAnswer(call -> WorkspaceToolProfiles.supportsApprovalSelection(call.getArgument(0)));
        when(store.requireSession("tenant", "excluded")).thenReturn(excluded);
        when(store.listSessions("tenant", "actor", null, null, 10, "all"))
                .thenReturn(new SessionPage(List.of(supported, excluded), false));

        var views = service.listWebShellSessions("tenant", "actor", null, 10).data();
        assertThat(views.getFirst().capabilities().approvalModeChange()).isTrue();
        var view = views.getLast();
        assertThat(view.capabilities().cwdChange()).isFalse();
        assertThat(view.capabilities().sessionClose()).isTrue();
        assertThat(view.planModeSupported()).isFalse();
        assertThat(service.getWebShellSession("tenant", "actor", "excluded")
                .capabilities().approvalModeChange()).isFalse();
        assertThat(view.capabilities().approvalModeChange()).isFalse();
    }

    @ParameterizedTest
    @CsvSource({
        "hosted-workspace-files/1,ACTIVE,true,true,true", "hosted-workspace-files/1,CLOSED,true,true,true",
        "hosted-workspace-files/1,ACTIVE,false,true,true", "hosted-workspace-files/1,ACTIVE,true,false,true",
        "hosted-workspace-files/1,ACTIVE,true,true,false"
    })
    // 【補足】終了（sessionClose）・削除（sessionDelete）の可否が、全体の対応状況（globalSupport）ではなく
    // その Session のバインディングの対応状況（bindingSupport）と Harness の対応状況で決まることを、
    // 公開ビュー・Web Shell ビューの両方で確認する。期待値:
    //   - close  = bindingSupport && harnessSupport
    //   - delete = 既に CLOSED（終了済み）であるか、または close 可能であること
    void publicAndWebShellViewsUseBindingCloseSupport(String profile, String status,
            boolean globalSupport, boolean bindingSupport, boolean harnessSupport) {
        var store = mock(AgentStateStore.class);
        var workspaces = mock(JdbcManagedWorkspaceRegistry.class);
        var harness = mock(HarnessConnector.class);
        var warmer = mock(RuntimeWarmer.class);
        var service = new ManagedAgentService(store, new RequestDigests(),
                mock(HarnessCoordinator.class), harness, workspaces, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        service.setRuntimeWarmer(warmer);
        when(store.workspaceFilesEnabled()).thenReturn(true);
        when(warmer.supportsWorkspaceClose()).thenReturn(globalSupport);
        when(harness.supportsLifecycle(anyString())).thenReturn(harnessSupport);
        when(workspaces.canRead("tenant", "actor", "workspace")).thenReturn(true);
        var workspace = new ContextBinding("tenant", "workspace", 1,
                "storage", ".", "config", 1);
        when(warmer.supportsWorkspaceClose(workspace)).thenReturn(bindingSupport);
        var session = new SessionRecord("tenant", "session", "agent", "1", "title",
                status, null, null, 0, 0, 0, 1, 1, null, 1, workspace, "default",
                profile);
        when(store.requireSession("tenant", "session")).thenReturn(session);
        when(store.listSessions("tenant", "actor", null, null, 10))
                .thenReturn(new SessionPage(List.of(session), false));
        when(store.listSessions("tenant", "actor", null, null, 10, "all"))
                .thenReturn(new SessionPage(List.of(session), false));
        when(store.findApprovalOwners("tenant", "actor", List.of("session")))
                .thenReturn(Set.of("session"));
        when(store.completedWorkspaceCloses("tenant", List.of("session")))
                .thenReturn("CLOSED".equals(status) ? Set.of("session") : Set.of());

        var publicViews = List.of(service.getPublicSession("tenant", "actor", "session"),
                service.listPublicSessions("tenant", "actor", null, 10).data().getFirst());
        assertThat(publicViews).allSatisfy(view -> {
            assertThat(view.capabilities().sessionClose()).isEqualTo(bindingSupport && harnessSupport);
            assertThat(view.capabilities().sessionDelete())
                    .isEqualTo("CLOSED".equals(status) || bindingSupport && harnessSupport);
        });
        var webShellViews = List.of(service.getWebShellSession("tenant", "actor", "session"),
                service.listWebShellSessions("tenant", "actor", null, 10).data().getFirst());
        assertThat(webShellViews).allSatisfy(view -> {
            assertThat(view.capabilities().sessionClose()).isEqualTo(bindingSupport && harnessSupport);
            assertThat(view.capabilities().sessionDelete())
                    .isEqualTo("CLOSED".equals(status) || bindingSupport && harnessSupport);
        });
    }

    // 【補足】Web 端末（terminal）機能の表示条件は、①設定でのオプトイン（isWebTerminal）、②OPERATOR 権限、
    // ③SHELL プロファイル、④その配置に接続可能（WorkspaceRuntimeResolver.terminalCapable）のすべて。
    // ④が false なら false、①が無効なら「機能自体を出さない」ことを示す null になる（false と null を区別している）。
    @Test
    void terminalCapabilityComposesOptInGrantShellAndPlacement() {
        var store = mock(AgentStateStore.class);
        var workspaces = mock(JdbcManagedWorkspaceRegistry.class);
        var harness = mock(HarnessConnector.class);
        var warmer = mock(RuntimeWarmer.class);
        var service = new ManagedAgentService(store, new RequestDigests(),
                mock(HarnessCoordinator.class), harness, workspaces,
                new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        service.setRuntimeWarmer(warmer);
        var workspace = new ContextBinding("tenant", "workspace", 1,
                "storage", ".", WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1);
        var session = new SessionRecord("tenant", "session", "qwen-code", "1", "title",
                "ACTIVE", null, null, 0, 0, 0, 1, 1, null, 1, workspace, "default",
                WorkspaceToolProfiles.SHELL, null, 1);
        when(store.workspaceFilesEnabled()).thenReturn(true);
        when(store.workspaceShellEnabled()).thenReturn(true);
        when(harness.isWorkspaceFilesAvailable()).thenReturn(true);
        when(harness.isAvailable()).thenReturn(true);
        when(harness.supportsApprovalSelection()).thenReturn(true);
        when(harness.supportsPlanMode()).thenReturn(true);
        when(harness.supportsLifecycle(anyString())).thenReturn(true);
        when(workspaces.canRead("tenant", "actor", "workspace")).thenReturn(true);
        when(workspaces.findReadable(eq("tenant"), eq("actor"), anyCollection()))
                .thenReturn(Map.of("workspace",
                        new JdbcManagedWorkspaceRegistry.ReadableGrant("workspace", 1, "storage", true)));
        when(store.sessionsWithExecutionRegistryFacts(eq("tenant"), any()))
                .thenReturn(Set.of("session"));
        when(store.findApprovalOwners("tenant", "actor", List.of("session")))
                .thenReturn(Set.of("session"));
        when(store.requireSession("tenant", "session")).thenReturn(session);
        when(store.listSessions("tenant", "actor", null, null, 10, "all"))
                .thenReturn(new SessionPage(List.of(session), false));

        var properties = mock(com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings.class);
        var brokerSettings = mock(com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings.RuntimeBroker.class);
        when(properties.getRuntimeBroker()).thenReturn(brokerSettings);
        when(brokerSettings.isWebTerminal()).thenReturn(true);
        service.configureTerminal(properties);
        var resolver = mock(com.alibaba.qwen.code.managedagent.workspace.runtime.WorkspaceRuntimeResolver.class);
        when(resolver.terminalCapable(session)).thenReturn(true);
        var factory = new StaticListableBeanFactory(Map.of("resolver", resolver));
        service.configureTerminalPlacement(factory.getBeanProvider(
                com.alibaba.qwen.code.managedagent.workspace.runtime.WorkspaceRuntimeResolver.class));

        // Opt-in + OPERATOR grant + foreground Shell + attachable placement.
        // オプトイン有効、OPERATOR の許可、フォアグラウンド Shell、接続可能な配置。
        assertThat(service.getWebShellSession("tenant", "actor", "session")
                .capabilities().terminal()).isTrue();

        // A placement that can never attach must not advertise the terminal.
        // 決して接続できない配置では端末を利用可能と表示してはならない。
        when(resolver.terminalCapable(session)).thenReturn(false);
        assertThat(service.getWebShellSession("tenant", "actor", "session")
                .capabilities().terminal()).isFalse();

        // With the opt-in off the capability is omitted entirely (null).
        // オプトインが無効なら機能を完全に省略する（null）。
        when(brokerSettings.isWebTerminal()).thenReturn(false);
        assertThat(service.getWebShellSession("tenant", "actor", "session")
                .capabilities().terminal()).isNull();
    }

    @ParameterizedTest
    @CsvSource({
        "true,true,ACTIVE,true,true,true",
        "true,true,CLOSED,true,false,true",
        "false,true,ACTIVE,true,false,true",
        "true,false,ACTIVE,true,false,false",
        // Registration refuses a Workspace-less Session, so the capability
        // must not advertise it there even with the flag and harness on.
        // 登録は Workspace のないセッションを拒否するため、フラグと Harness が有効でも、そのセッションで
        // 利用可能と表示してはならない。
        "true,true,ACTIVE,false,false,true",
        // foregroundOnly (ssh workspace + extensions off): the flag and the
        // parameterless harness capability are on, but the session-aware
        // predicate refuses because the register route would answer 409, so the
        // capability must be false. Removing the session-aware check reds this.
        // foregroundOnly（SSH Workspace、拡張無効）。フラグと引数なしの Harness の機能判定は有効だが、
        // 登録経路では 409 になるため、セッション固有の判定は拒否する。したがって機能は false でなければ
        // ならず、セッション固有の検査を削るとテストが失敗する。
        "true,true,ACTIVE,true,false,false"
    })
    // 【補足】クライアントファイル（clientFiles）機能の表示条件を CSV の各行で検証する。各列の意味:
    // (enabled=デプロイ設定のフラグ, harnessSupports=Harness 全体の対応, status, hasWorkspace,
    //  expected=期待値, sessionAwareSupports=Session 単位での Harness 対応)。
    // まず configureClientFiles() を呼ぶ前は常に false、設定後は全条件を満たすときだけ true になることを確認する。
    void clientFilesCapabilityRequiresTheDeploymentFlagHarnessSupportAndAnActiveSession(boolean enabled,
            boolean harnessSupports, String status, boolean hasWorkspace, boolean expected,
            boolean sessionAwareSupports) {
        var store = mock(AgentStateStore.class);
        var harness = mock(HarnessConnector.class);
        var workspaces = mock(JdbcManagedWorkspaceRegistry.class);
        var service = new ManagedAgentService(store, new RequestDigests(),
                mock(HarnessCoordinator.class), harness, workspaces,
                new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        var workspace = new ContextBinding("tenant", "workspace", 1,
                "storage", ".", WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1);
        var session = hasWorkspace
                ? new SessionRecord("tenant", "session", "qwen-code", "1", "title", status,
                        null, null, 0, 0, 0, 1, 1, null, 1, workspace, "default",
                        WorkspaceToolProfiles.FILES, null, 1)
                : new SessionRecord("tenant", "session", "qwen-code", "title", status,
                        null, null, 0, 0, 1, 1, null, 1);
        when(store.workspaceFilesEnabled()).thenReturn(true);
        when(harness.isWorkspaceFilesAvailable()).thenReturn(true);
        when(workspaces.canRead("tenant", "actor", "workspace")).thenReturn(true);
        when(workspaces.findReadable(eq("tenant"), eq("actor"), anyCollection()))
                .thenReturn(Map.of("workspace",
                        new JdbcManagedWorkspaceRegistry.ReadableGrant("workspace", 1, "storage", true)));
        when(store.sessionsWithExecutionRegistryFacts(eq("tenant"), any())).thenReturn(Set.of("session"));
        when(store.requireSession("tenant", "session")).thenReturn(session);
        assertThat(service.getWebShellSession("tenant", "actor", "session")
                .capabilities().clientFiles()).isFalse();

        var settings = mock(ManagedAgentSettings.class);
        var clientFiles = mock(ManagedAgentSettings.ClientFiles.class);
        when(settings.getClientFiles()).thenReturn(clientFiles);
        when(clientFiles.isEnabled()).thenReturn(enabled);
        when(harness.supportsClientFiles()).thenReturn(harnessSupports);
        when(harness.supportsClientFiles(any(SessionRecord.class))).thenReturn(sessionAwareSupports);
        service.configureClientFiles(settings);

        assertThat(service.getWebShellSession("tenant", "actor", "session")
                .capabilities().clientFiles()).isEqualTo(expected);
    }
}
