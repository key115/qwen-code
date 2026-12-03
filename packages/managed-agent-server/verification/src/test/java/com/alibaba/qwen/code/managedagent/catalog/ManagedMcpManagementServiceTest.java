package com.alibaba.qwen.code.managedagent.catalog;

import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessHttpFailure;
import com.alibaba.qwen.code.managedagent.model.ApiModels.ManagedMcpManagementCommand;
import com.alibaba.qwen.code.managedagent.model.ApiModels.ManagedMcpServerPin;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;

import java.util.List;
import java.util.Map;
import java.util.Set;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyBoolean;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

// 【補足】このファイルの役割: ManagedMcpManagementService（control-plane の catalog パッケージ）の単体テスト。
// このサービスは公開 API から受けた MCP サーバー管理コマンド（add / restart など）や状態取得を、
// HarnessConnector 経由で Harness（セッションを実際に動かすエージェント実行プロセス）へ中継する。
// AgentStateStore（権限・セッション確認）、ManagedAgentService、HarnessConnector はすべて Mockito の
// モックで、Harness に送られるリクエストの中身と「呼ぶ/呼ばない」の順序を検証する。
class ManagedMcpManagementServiceTest {
    private final AgentStateStore store = mock(AgentStateStore.class);
    private final ManagedAgentService sessions = mock(ManagedAgentService.class);
    private final HarnessConnector harness = mock(HarnessConnector.class);
    private final ManagedMcpManagementService service = new ManagedMcpManagementService(sessions, store, harness, new ObjectMapper());
    private final SessionRecord session = mock(SessionRecord.class);

    // 【補足】各テスト前の共通設定: MCP 管理を許可したセッションを返し、Harness は MCP 管理と
    // ライフサイクル操作に対応している、という「正常系」の前提を作る。個々のテストで必要な部分だけ上書きする。
    @BeforeEach
    void setUp() {
        when(session.toolProfile()).thenReturn("hosted-workspace-shell/1");
        when(store.requireMcpManagement(eq("tenant"), anyString(), eq("session"), any())).thenReturn(session);
        when(harness.supportsMcpManagement()).thenReturn(true);
        when(harness.supportsLifecycle("hosted-workspace-shell/1")).thenReturn(true);
        when(harness.manageMcp(eq("tenant"), eq("session"), any())).thenReturn(snapshot());
    }

    // 【補足】冪等性（idempotency）キーの扱いを確認する。
    // 1. 同じ actor・session・キーで 2 回送ると、Harness へのリクエストは完全に同一（同じ operationId）。
    //    Harness 側で重複実行を防げる。
    // 2. actor が違えば（"second"）同じキーでも別の operationId になり、他人の操作と衝突しない。
    // 3. リクエストには決まったキーだけが入り、server もピン情報（ID・リビジョン・定義のダイジェスト）だけで
    //    構成の中身（recipe）はコピーしない。
    // ArgumentCaptor は、モックに渡された引数を後から取り出して検査する Mockito の仕組み。
    @Test
    void keysOneCommandByActorSessionAndIdempotencyKeyWithoutCopyingRecipes() {
        var command = new ManagedMcpManagementCommand("add", "docs", 0L,
                new ManagedMcpServerPin("docs", 2, "a".repeat(64)));
        service.submit("tenant", "actor", "session", "key", command);
        service.submit("tenant", "actor", "session", "key", command);
        service.submit("tenant", "second", "session", "key", command);
        @SuppressWarnings("unchecked")
        ArgumentCaptor<Map<String, Object>> requests = ArgumentCaptor.forClass(Map.class);
        verify(harness, org.mockito.Mockito.times(3)).manageMcp(eq("tenant"), eq("session"), requests.capture());
        var values = requests.getAllValues();
        assertThat(values.get(0)).isEqualTo(values.get(1));
        assertThat(values.get(2).get("operationId")).isNotEqualTo(values.get(0).get("operationId"));
        assertThat(values.get(0)).containsOnlyKeys("operationId", "actorKey", "action", "serverId", "expectedRevision", "server");
        assertThat(((Map<?, ?>) values.get(0).get("server")).keySet()).isEqualTo(Set.of("serverId", "serverRevision", "definitionDigest"));
    }

    // 【補足】MCP 管理に未対応の古い Harness の場合: 取得は supported=false を返すだけで Harness に問い合わせず、
    // コマンド送信は unsupported_feature で拒否する。未対応の相手にセッションを作らせたり読み込ませたりしない。
    @Test
    void oldHarnessAnswersUnsupportedWithoutCreatingOrLoadingASession() {
        when(harness.supportsMcpManagement()).thenReturn(false);
        assertThat(service.get("tenant", "actor", "session").path("supported").asBoolean()).isFalse();
        verify(harness, never()).mcpManagement(anyString(), anyString());
        assertThatThrownBy(() -> service.submit("tenant", "actor", "session", "key",
                new ManagedMcpManagementCommand("restart", "docs", 0L, null)))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("unsupported_feature"));
    }

    // 【補足】2 点を確認する。
    // - 操作権限の確認（403 を投げる requireMcpManagement）が、Harness への一覧問い合わせより先に行われる。
    // - 既存操作の状態取得（operation()）は読み取り専用で、新しいコマンド（manageMcp）を送信しない。
    @Test
    void operatorAdmissionPrecedesInventoryAndAStatusReadNeverSubmits() {
        when(store.requireMcpManagement("tenant", "reader", "session", null)).thenThrow(
                new ManagedAgentException(403, "session_operation_forbidden", "Forbidden"));
        assertThatThrownBy(() -> service.get("tenant", "reader", "session")).isInstanceOf(ManagedAgentException.class);
        verify(harness, never()).mcpManagement(anyString(), anyString());
        String operation = "11111111-1111-4111-8111-111111111111";
        when(harness.mcpManagementOperation("tenant", "session", operation)).thenReturn(snapshot());
        assertThat(service.operation("tenant", "actor", "session", operation).path("sessionId").asText()).isEqualTo("session");
        verify(harness, never()).manageMcp(anyString(), anyString(), any());
    }

    // 【補足】Harness が「先にセッションを明示的にロードせよ」（409 hosted_mcp_session_load_required）と
    // 答えた場合、サービスは勝手にセッションをロード（createOrLoad）して再試行したりせず、
    // 利用者向けメッセージ付きの 409 をそのまま返す。暗黙のロードは利用者の意図しない再開につながるため。
    @Test
    void reportsTheRequiredExplicitLoadWithoutRetryingTheOriginalOperation() {
        var refusal = mock(HarnessHttpFailure.class);
        when(refusal.getStatusCode()).thenReturn(409);
        when(refusal.getErrorCode()).thenReturn("hosted_mcp_session_load_required");
        when(harness.mcpManagement("tenant", "session")).thenThrow(refusal);
        assertThatThrownBy(() -> service.get("tenant", "actor", "session"))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(409);
                    assertThat(error.getCode()).isEqualTo("hosted_mcp_session_load_required");
                    assertThat(error.getMessage()).isEqualTo("Continue or recover the Session before managing MCP servers.");
                });
        verify(harness).mcpManagement("tenant", "session");
        verify(harness, never()).createOrLoad(anyString(), anyString(), anyBoolean());
        verify(harness, never()).manageMcp(anyString(), anyString(), any());
    }

    // 【補足】Harness が返す MCP 管理状態のスナップショット（サーバー 0 件）を模したヘルパー。
    private static Map<String, Object> snapshot() {
        return Map.of("sessionId", "session", "revision", 0, "supported", true,
                "servers", List.of(), "availableServers", List.of());
    }
}
