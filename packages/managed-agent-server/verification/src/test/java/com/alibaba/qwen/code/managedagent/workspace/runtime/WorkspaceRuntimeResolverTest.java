package com.alibaba.qwen.code.managedagent.workspace.runtime;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.persistence.JdbcWorkspaceExecutionStore;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalStorageRegistry;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalStorageRegistry.RegisteredExternalStorage;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

import java.util.Optional;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

// 【補足】このファイルの役割: WorkspaceRuntimeResolver の「外部ストレージ（external storage）」上のワークスペース
// に関する単体テスト。Resolver はセッション ID から、ランタイムを動かすスコープ（RuntimeScope: テナント・
// ワークスペース・世代・cwd・プロファイル・隔離クラス）を解決し、同時に権限（authority）チェックを行う。
// 外部ストレージは ExternalStorageRegistry に登録されたマウントを使い、cwd は登録された worker 側パスになる。
// 拒否時は HTTP 409 / workspace_unavailable / 再試行不可 の RuntimeBrokerException を投げるのが仕様（refused() で検査）。
// モック: セッションストア・実行権限ストア・登録レジストリをすべてモックにし、setUp で「外部ワークスペースに
// 紐づく session」を用意している。
class WorkspaceRuntimeResolverTest {
    private final AgentStateStore sessions = mock(AgentStateStore.class);
    private final JdbcWorkspaceExecutionStore authority = mock(JdbcWorkspaceExecutionStore.class);
    private final ExternalStorageRegistry registrations = mock(ExternalStorageRegistry.class);
    private final ManagedAgentProperties properties = new ManagedAgentProperties();
    private final SessionRecord session = mock(SessionRecord.class);
    private final ContextBinding binding = new ContextBinding("tenant", "workspace", 7, "workspace", ".",
            WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1);

    @BeforeEach
    void setUp() {
        properties.getRuntimeBroker().setBoundSessionIsolationClass("session");
        when(sessions.findSessionById("session")).thenReturn(Optional.of(session));
        when(session.tenantId()).thenReturn("tenant");
        when(session.workspace()).thenReturn(binding);
        when(authority.isExternal(binding)).thenReturn(true);
        when(registrations.find("tenant", "workspace")).thenReturn(Optional.of(registration("workspace")));
    }

    // 【補足】正常系。登録済みマウントの worker 側パス（/worker/registered-root）が cwd になり、
    // 認可は外部用の authorizeExternal() で行われ、通常の authorize() は呼ばれないことを確認する。
    @Test
    void externalScopeUsesRegisteredMountAndAuthorizesSavedSession() {
        var resolved = resolver().resolve("session");
        assertThat(resolved.binding()).isEqualTo(binding);
        assertThat(resolved.scope().getTenantId()).isEqualTo("tenant");
        assertThat(resolved.scope().getWorkspaceId()).isEqualTo("workspace");
        assertThat(resolved.scope().getWorkspaceGeneration()).isEqualTo("7");
        assertThat(resolved.scope().getCanonicalCwd()).isEqualTo("/worker/registered-root");
        assertThat(resolved.scope().getCapabilityDigest()).isEqualTo(WorkspaceExecutionProfile.CAPABILITY_DIGEST);
        assertThat(resolved.scope().getIsolationClass()).isEqualTo("session");
        verify(authority).authorizeExternal(session, null);
        verify(authority, never()).authorize(session);
    }

    // 【補足】外部ワークスペースではフック（hook）実行を許可しない。認可やレジストリ参照より前に拒否されること
    // （＝余計な副作用を起こさないこと）を確認する。
    @Test
    void externalHooksAreRefusedBeforeAuthorizationOrRegistrationLookup() {
        refused(() -> resolver().resolveHook("session", null));
        verify(authority, never()).authorizeExternal(session, null);
        verifyNoInteractions(registrations);
    }

    // 【補足】拡張機能（extensions / managed extensions）が有効な設定でも、外部ワークスペースでは使えないので拒否される。
    @Test
    void externalManagedExtensionsAreRefusedEvenWhenExtensionsAreConfigured() {
        properties.getExtensions().setEnabled(true);
        properties.getManagedExtensions().setEnabled(true);
        refused(() -> resolver().resolve("session"));
        verify(authority, never()).authorizeExternal(session, null);
        verifyNoInteractions(registrations);
    }

    // 【補足】レジストリが返した登録が別のワークスペース（other-workspace）を指していたら拒否する。
    // 他人のストレージを誤ってマウントしないための防御。
    @Test
    void externalRegistrationCannotResolveAnotherWorkspace() {
        when(registrations.find("tenant", "workspace")).thenReturn(Optional.of(registration("other-workspace")));
        refused(() -> resolver().resolve("session"));
        verify(authority).authorizeExternal(session, null);
    }

    private WorkspaceRuntimeResolver resolver() {
        return new WorkspaceRuntimeResolver(sessions, authority, properties, null, registrations);
    }

    private static RegisteredExternalStorage registration(String workspace) {
        return new RegisteredExternalStorage("provider", "physical", 1, workspace,
                "/aliases/registered-root", "/worker/registered-root");
    }

    private static void refused(Runnable action) {
        assertThatThrownBy(action::run).isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
            assertThat(error.getStatusCode()).isEqualTo(409);
            assertThat(error.getCode()).isEqualTo("workspace_unavailable");
            assertThat(error.isRetryable()).isFalse();
        });
    }
}
