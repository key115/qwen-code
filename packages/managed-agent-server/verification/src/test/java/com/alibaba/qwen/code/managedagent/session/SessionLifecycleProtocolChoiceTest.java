package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.contracts.workspace.RuntimeWarmer;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationAdmission;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationKind;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.anyBoolean;
import static org.mockito.ArgumentMatchers.anyInt;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

// 【補足】このファイルの役割: SessionLifecycleService が Session の終了（CLOSE）・削除（DELETE）などの
// ライフサイクル操作で、どのプロトコル版（v1/v2、新しいライフサイクルプロトコルか従来方式か）を選ぶかを検証する。
// 判定の材料は「その Session に紐づくツールプロファイル（toolProfile）」と「その Session が実際に使っている
// Workspace バインディング（ContextBinding）が対応しているか」であり、プロセス全体の対応状況ではない、という点が肝。
class SessionLifecycleProtocolChoiceTest {
    // 【補足】@CsvSource で (activeLifecycle, supported) の 4 通りを総当たりする。
    //   - activeLifecycle: toolProfile が "hosted-workspace-files/1"（新プロトコル対象）か "legacy-workspace/1" か
    //   - supported: この Session のバインディングが Workspace の close に対応しているか
    // warmer.supportsWorkspaceClose()（引数なし＝全体の対応）にはわざと逆の値（!supported）を返させ、
    // サービスがそちらではなく binding 指定版の結果を使っていることを確かめる。
    // 最後の verify で、beginWorkspaceLifecycle() に渡るフラグが supported と一致し、
    // プロトコル版が新プロトコル対象なら 2、そうでなければ 0 であることを確認する。
    @ParameterizedTest
    @CsvSource({"true,true", "true,false", "false,true", "false,false"})
    void closeAdmissionUsesTheSelectedBindingInsteadOfGlobalSupport(boolean activeLifecycle, boolean supported) {
        var store = mock(AgentStateStore.class);
        var sessions = mock(ManagedAgentService.class);
        var coordinator = mock(SessionLifecycleCoordinator.class);
        var warmer = mock(RuntimeWarmer.class);
        var binding = new ContextBinding("tenant", "workspace", 1, "storage", ".", "config", 1);
        var session = new SessionRecord("tenant", "session", "agent", "1", null,
                "ACTIVE", null, null, 0, 0, 0, 0, 0, null, 0, binding, "default",
                activeLifecycle ? "hosted-workspace-files/1" : "legacy-workspace/1");
        when(store.requireSession("tenant", "session")).thenReturn(session);
        when(sessions.lifecycleDigest("session", "CLOSE_SESSION")).thenReturn("digest");
        when(warmer.supportsWorkspaceClose()).thenReturn(!supported);
        when(warmer.supportsWorkspaceClose(binding)).thenReturn(supported);
        when(coordinator.supportsWorkspaceLifecycle(session)).thenReturn(supported);
        var operation = new OperationRecord("tenant", "session", "operation", OperationKind.CLOSE,
                "digest", "COMPLETED", "ACCEPTED", "DELIVERED", "ACTIVE", "receipt", null, 0, 0);
        when(store.beginWorkspaceLifecycle(anyString(), anyString(), eq(OperationKind.CLOSE), anyString(),
                anyString(), anyString(), anyString(), anyBoolean(), anyInt()))
                .thenReturn(new OperationAdmission(operation, false));
        var service = new SessionLifecycleService(store, sessions, new RequestDigests(), coordinator);
        service.setRuntimeWarmer(warmer);

        assertThat(service.admitPublic("tenant", "actor", "key", "session", OperationKind.CLOSE).id())
                .isEqualTo("operation");
        // D3: ordinary files closes on v2 (external-files keeps v1).
        // D3。通常のファイルの終了には v2 を使い、外部ファイルは v1 を維持する。
        verify(store).beginWorkspaceLifecycle(eq("tenant"), eq("session"), eq(OperationKind.CLOSE), eq("actor"),
                anyString(), eq("key"), eq("digest"), eq(supported), eq(activeLifecycle ? 2 : 0));
    }

    // 【補足】テスト用ヘルパー: 状態とツールプロファイルだけを変えた SessionRecord を作る。
    private static SessionRecord session(String status, String toolProfile) {
        return new SessionRecord("tenant", "session", "agent", "1", null,
                status, null, null, 0, 0, 0, 0, 0, null, 0, null, "yolo",
                toolProfile);
    }

    // 【補足】files プロファイルの ACTIVE な Session では CLOSE と DELETE がライフサイクルプロトコルを使う。
    @Test
    void filesProfileActiveCloseAndDeleteUseTheLifecycleProtocol() {
        SessionRecord files = session("ACTIVE", "hosted-workspace-files/1");
        assertThat(SessionLifecycleService.usesLifecycleProtocol(files,
                OperationKind.CLOSE)).isTrue();
        assertThat(SessionLifecycleService.usesLifecycleProtocol(files,
                OperationKind.DELETE)).isTrue();
    }

    // 【補足】shell/mcp プロファイルはバージョン 1 と完全一致するときだけ対象になる。
    // "/2" や team-lead など、名前が似ていても未知のプロファイルは対象外（前方一致で誤判定しないことを保証）。
    @Test
    void onlyExactShellAndMcpProfilesUseV2() {
        for (String profile : java.util.List.of("hosted-workspace-shell/1", "hosted-workspace-mcp/1")) {
            SessionRecord active = session("ACTIVE", profile);
            assertThat(SessionLifecycleService.usesLifecycleProtocol(active, OperationKind.CLOSE)).isTrue();
            assertThat(SessionLifecycleService.usesLifecycleProtocol(active, OperationKind.DELETE)).isTrue();
        }
        for (String profile : java.util.List.of("hosted-workspace-shell/2", "hosted-workspace-mcp/2", "hosted-workspace-team-lead/1")) {
            assertThat(SessionLifecycleService.usesLifecycleProtocol(session("ACTIVE", profile), OperationKind.CLOSE)).isFalse();
        }
    }

    // 【補足】対象は ACTIVE な Session の CLOSE/DELETE のみ。CLOSED 状態の DELETE や、ARCHIVE 操作は対象外。
    @Test
    void onlyActiveCloseAndDeleteQualify() {
        assertThat(SessionLifecycleService.usesLifecycleProtocol(
                session("CLOSED", "hosted-workspace-files/1"),
                OperationKind.DELETE)).isFalse();
        assertThat(SessionLifecycleService.usesLifecycleProtocol(
                session("ACTIVE", "hosted-workspace-files/1"),
                OperationKind.ARCHIVE)).isFalse();
    }
}
