package com.alibaba.qwen.code.runtimebroker.transport;

import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import org.junit.jupiter.api.Test;

import java.nio.charset.StandardCharsets;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;

// 【補足】このファイルの役割: ManagedShellProtocol（バックグラウンド Shell プロセスの状態照会などを
// Worker に依頼するプロトコル）の応答検証 response() の単体テスト。
// Worker の応答ビューの operationId が、問い合わせた targetOperationId と一致しない場合は
// 502 / managed_shell_response_invalid で拒否することを確認する。Monitor 版は ManagedMonitorProtocolTest。
class ManagedShellProtocolTest {
    private static RuntimeSession session() {
        return new RuntimeSession("harness", "runtime", "bootstrap",
                new RuntimeScope("tenant", "workspace", "gen", "/workspace",
                        "capability", "workspace"));
    }

    private static Map<String, Object> operation() {
        return Map.of("kind", "shell-status", "sessionKey",
                Map.of("tenantId", "tenant", "workspaceId", "workspace",
                        "sessionId", "harness"),
                "operationId", "proc",
                "targetOperationId", "call");
    }

    // 【補足】Worker 応答の封筒を JSON バイト列にするヘルパー。operation に検証対象のビューを入れる。
    private static byte[] envelope(Object operation) {
        String json = "{\"protocolVersion\":1,\"runtimeSessionId\":\"runtime\",\"operation\":"
                + com.alibaba.fastjson2.JSON.toJSONString(operation)
                + "}";
        return json.getBytes(StandardCharsets.UTF_8);
    }

    @Test
    void answersTheViewForTheAskedOperation() {
        Map<String, Object> view = Map.of("operationId", "call", "state",
                "running", "unitName", "qwen-bg-call");
        Map<String, Object> answered = ManagedShellProtocol.response(
                envelope(view), session(), operation());
        assertEquals("call", answered.get("operationId"));
        assertEquals("running", answered.get("state"));
    }

    // 【補足】別の操作（stranger）のビューは 502 で拒否される。
    @Test
    void refusesAViewAnsweringAnotherOperation() {
        Map<String, Object> view = Map.of("operationId", "stranger", "state",
                "running", "unitName", "qwen-bg-stranger");
        RuntimeBrokerException error = assertThrows(RuntimeBrokerException.class,
                () -> ManagedShellProtocol.response(envelope(view), session(),
                        operation()));
        assertEquals(502, error.getStatusCode());
        assertEquals("managed_shell_response_invalid", error.getCode());
    }

    @Test
    void acceptsAMismatchedIdNoLonger() {
        // The coercion the validator once silently allowed: the answer
        // names a stranger operation and still parses everywhere else.
        // かつて検証器が黙って許していた型変換。応答は無関係な操作を指すが、ほかの箇所ではそのまま解析
        // できる。
        // 【補足】終了コード等の証拠は正しく揃っていても、operationId が call2（問い合わせ対象 call と別）なら
        // 拒否されることを確認する回帰テスト。exitSignal に null を入れるため Map.of ではなく LinkedHashMap を使う。
        Map<String, Object> evidence = new java.util.LinkedHashMap<>();
        evidence.put("exitCode", 0);
        evidence.put("exitSignal", null);
        Map<String, Object> view = Map.of("operationId", "call2", "state",
                "exited", "evidence", evidence);
        RuntimeBrokerException error = assertThrows(RuntimeBrokerException.class,
                () -> ManagedShellProtocol.response(envelope(view), session(),
                        operation()));
        assertEquals("managed_shell_response_invalid", error.getCode());
    }
}
