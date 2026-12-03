package com.alibaba.qwen.code.runtimebroker.transport;

import com.alibaba.qwen.code.runtimebroker.BrokerValues;
import com.alibaba.qwen.code.runtimebroker.ManagedExtensionExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.protocol.ManagedContextProtocol;

import java.util.Map;
import java.util.Set;

/** Extension preprocessing retains the ordinary tool Session and its workspace mount. （拡張機能の前処理は、通常のツール用 Session とその Workspace マウントをそのまま使う。） */
// 【補足】このファイルの役割: 拡張機能（extension）がツール（read_file / shell）をコマンドとして実行する際の
// 制御メッセージ（kind = "extension-command"）の検証と、Runtime からの応答の検証。
// 主な呼び出し元: runtime-broker の RuntimeBrokerService（validateSession / isRecovery）、
// persistence の ManagedExtensionCommandVerifier。
// action は execute（実行）/ status（状態確認）/ cancel（取り消し）。status と cancel は既に始まった操作を
// 追跡・後始末する「復旧（recovery）」系操作として扱う（isRecovery）。
public final class ManagedExtensionCommandProtocol {
    public static final String PATH = "/internal/managed-runtime/v3/extensions/commands";

    private ManagedExtensionCommandProtocol() { }

    public static boolean isOperation(Map<String, Object> operation) {
        return "extension-command".equals(operation.get("kind"));
    }

    public static boolean isRecovery(Map<String, Object> operation) {
        return isOperation(operation) && !"execute".equals(operation.get("action"));
    }

    // 【補足】操作が「いま確保している Session」に属する正当なものかを検証する。主なチェック:
    // - Session の能力ダイジェストが拡張機能実行を許可するプロファイルであること
    // - キー集合の完全一致、operationId（512 文字以下）、action / toolName が許可リスト内であること
    // - revision が 1〜2^53-1 の整数、extensionId が "ext_" + UUID 形式であること
    // - grant（実行許可）の sessionKey・domain（tool_stage）・ownerId・workspaceGeneration が
    //   この Session と一致すること（他 Session 向けの許可を流用させない）
    // 1 つでも外れれば 400 runtime_control_operation_invalid。
    public static void validateSession(RuntimeSession session, Map<String, Object> operation) {
        var scope = session.getScope();
        Long revision = BrokerValues.exactLong(operation.get("revision"));
        Map<String, Object> expected = Map.of("tenantId", scope.getTenantId(), "workspaceId", scope.getWorkspaceId(),
                "sessionId", session.getHarnessSessionId());
        if (!BrokerValues.isWellFormedJson(operation) || !isOperation(operation)
                || !ManagedExtensionExecutionProfile.admits(scope.getCapabilityDigest())
                || !operation.keySet().equals(Set.of("kind", "operationId", "action", "grant", "toolName", "input", "revision", "extensionId"))
                || !(operation.get("operationId") instanceof String id) || id.isBlank() || id.length() > 512
                || !Set.of("execute", "status", "cancel").contains(String.valueOf(operation.get("action")))
                || !Set.of("read_file", "shell").contains(String.valueOf(operation.get("toolName")))
                || !(operation.get("input") instanceof Map) || revision == null || revision < 1 || revision > 9_007_199_254_740_991L
                || !(operation.get("extensionId") instanceof String extensionId) || !extensionId.matches("ext_[a-f0-9-]{36}")
                || !(operation.get("grant") instanceof Map<?, ?> grant) || !expected.equals(grant.get("sessionKey"))
                || !"tool_stage".equals(grant.get("domain")) || !session.getRuntimeSessionId().equals(grant.get("ownerId"))
                || !scope.getWorkspaceGeneration().equals(grant.get("workspaceGeneration"))) {
            throw invalid();
        }
    }

    // 【補足】Runtime からの応答を検証し、result 部分を不変 Map で返す。
    // state は settled（完了）/ running（実行中）/ outcome_unknown（結果不明）で、result を持てるのは settled のときだけ。
    // runtimeSessionId と operationId が要求と一致しない応答（取り違え）は 502 として拒否する。
    public static Map<String, Object> response(byte[] bytes, RuntimeSession session, Map<String, Object> request) {
        var envelope = ManagedContextProtocol.parse(bytes);
        if (!envelope.keySet().equals(Set.of("protocolVersion", "runtimeSessionId", "result"))
                || !Integer.valueOf(1).equals(envelope.get("protocolVersion"))
                || !session.getRuntimeSessionId().equals(envelope.get("runtimeSessionId"))
                || !(envelope.get("result") instanceof Map<?, ?> result)
                || !Set.of("operationId", "state", "result", "receipt").containsAll(result.keySet())
                || !request.get("operationId").equals(result.get("operationId"))
                || !(result.get("state") instanceof String state) || !Set.of("settled", "running", "outcome_unknown").contains(state)
                || result.containsKey("result") && !(result.get("result") instanceof Map)
                || result.containsKey("receipt") && !(result.get("receipt") instanceof Map)
                || !"settled".equals(state) && result.containsKey("result")) {
            throw new RuntimeBrokerException(502, "managed_extension_command_response_invalid", "Invalid extension command response.", false);
        }
        @SuppressWarnings("unchecked")
        var value = (Map<String, Object>) envelope.get("result");
        return BrokerValues.immutableMap(value);
    }

    private static RuntimeBrokerException invalid() {
        return new RuntimeBrokerException(400, "runtime_control_operation_invalid", "Invalid extension command control.", false);
    }
}
