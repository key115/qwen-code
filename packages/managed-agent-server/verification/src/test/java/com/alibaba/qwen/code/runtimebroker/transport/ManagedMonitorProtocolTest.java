package com.alibaba.qwen.code.runtimebroker.transport;

import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import org.junit.jupiter.api.Test;

import java.nio.charset.StandardCharsets;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;

// 【補足】このファイルの役割: ManagedMonitorProtocol（Monitor ツール＝バックグラウンド監視プロセスの
// 状態照会・停止を Worker に依頼するプロトコル）の応答検証の単体テスト。
// Broker は monitor-status / monitor-stop 操作を Worker に送り、Worker の応答（ビュー）が
// 「問い合わせた操作のもの」で「状態に見合った証拠を持つ」かを ManagedMonitorProtocol.response() で検証する。
// 同じ形のテストが ManagedShellProtocolTest（バックグラウンド Shell 版）にもある。
class ManagedMonitorProtocolTest {
    // 【補足】harness セッション "harness"・ランタイムセッション "runtime" のテスト用セッションを作る。
    private static RuntimeSession session() {
        return new RuntimeSession("harness", "runtime", "bootstrap",
                new RuntimeScope("tenant", "workspace", "gen", "/workspace",
                        "capability", "workspace"));
    }

    // 【補足】操作 ID "watch" で、監視対象 "call" の状態を問い合わせる monitor-status 操作。
    private static Map<String, Object> operation() {
        return Map.of("kind", "monitor-status", "sessionKey",
                Map.of("tenantId", "tenant", "workspaceId", "workspace",
                        "sessionId", "harness"),
                "operationId", "watch",
                "targetOperationId", "call");
    }

    // 【補足】Worker 応答の封筒（protocolVersion・runtimeSessionId・operation）を JSON バイト列にする。
    // operation 部分に検証したいビューを入れる。
    private static byte[] envelope(Object operation) {
        String json = "{\"protocolVersion\":1,\"runtimeSessionId\":\"runtime\",\"operation\":"
                + com.alibaba.fastjson2.JSON.toJSONString(operation)
                + "}";
        return json.getBytes(StandardCharsets.UTF_8);
    }

    // 【補足】正常系: 問い合わせ対象 "call" のビューならそのまま返る。
    @Test
    void answersTheViewForTheAskedOperation() {
        Map<String, Object> view = Map.of("operationId", "call", "state",
                "running", "unitName", "qwen-mon-call");
        Map<String, Object> answered = ManagedMonitorProtocol.response(
                envelope(view), session(), operation());
        assertEquals("call", answered.get("operationId"));
        assertEquals("running", answered.get("state"));
    }

    // 【補足】別の操作（stranger）のビューが返ってきたら 502（Worker 応答不正）で拒否する。
    // 取り違えた状態を呼び出し元に見せないため。
    @Test
    void refusesAViewAnsweringAnotherOperation() {
        Map<String, Object> view = Map.of("operationId", "stranger", "state",
                "running", "unitName", "qwen-mon-stranger");
        RuntimeBrokerException error = assertThrows(RuntimeBrokerException.class,
                () -> ManagedMonitorProtocol.response(envelope(view), session(),
                        operation()));
        assertEquals(502, error.getStatusCode());
        assertEquals("managed_monitor_response_invalid", error.getCode());
    }

    // 【補足】state=exited（終了済み）なのに終了コード等の証拠（evidence）が無い応答は拒否する。
    @Test
    void refusesAnExitWithoutEvidence() {
        Map<String, Object> view = Map.of("operationId", "call", "state",
                "exited", "unitName", "qwen-mon-call");
        RuntimeBrokerException error = assertThrows(RuntimeBrokerException.class,
                () -> ManagedMonitorProtocol.response(envelope(view), session(),
                        operation()));
        assertEquals("managed_monitor_response_invalid", error.getCode());
    }

    // 【補足】validateSession() は送信前の操作の sessionKey が自セッション（harness）と一致するか検査する。
    // 他セッション（other）の監視を止めようとする操作は 400 / runtime_control_operation_invalid で拒否される。
    @Test
    void validateSessionPinsTheSessionScope() {
        Map<String, Object> stranger = Map.of("kind", "monitor-stop",
                "sessionKey", Map.of("tenantId", "tenant", "workspaceId",
                        "workspace", "sessionId", "other"),
                "operationId", "watch",
                "targetOperationId", "call");
        RuntimeBrokerException error = assertThrows(RuntimeBrokerException.class,
                () -> ManagedMonitorProtocol.validateSession(session(), stranger));
        assertEquals(400, error.getStatusCode());
        assertEquals("runtime_control_operation_invalid", error.getCode());
    }
}
