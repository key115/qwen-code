package com.alibaba.qwen.code.runtimebroker.transport;

import com.alibaba.qwen.code.runtimebroker.BrokerValues;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.protocol.ManagedContextProtocol;

import java.util.Map;
import java.util.Set;

/**
 * The wire envelope both hold families share for their maintenance
 * controls: the Session ownership preconditions, the bounded view the
 * transport answer must carry, and the evidence an exited end must prove.
 * Only the family label, its kinds, and its response error code differ —
 * those stay per-family parameters, and the kinds derive from {@link
 * ManagedHoldFamily} instead of being re-typed here (#13930 R1-21).
 *
 * 日本語
 * 保持（hold）系ファミリーが保守用制御で共有する通信エンベロープ。具体的には、Session 所有権の前提条件、
 * 通信応答が持つべき限定されたビュー、そして終了（exited）した側が証明すべき証拠（終了コード等）を定める。
 * ファミリーごとに異なるのはファミリー名、その kind 群、応答エラーコードだけで、それらはファミリーごとの引数として渡す。
 * kind 群はここで書き直さず {@link ManagedHoldFamily} から導出する（#13930 R1-21）。
 *
 * 【補足】このファイルの役割: バックグラウンド Shell / Monitor / Web ターミナルという「長時間動き続けるプロセス」
 * に対する状態確認・停止操作の共通検証ロジック。ManagedShellProtocol / ManagedMonitorProtocol /
 * ManagedTerminalProtocol がそれぞれ自分用のインスタンスを static に持って委譲している（継承ではなく委譲で共通化）。
 */
public final class ManagedHoldControlProtocol {
    private static final Set<String> VIEW_FIELDS = Set.of("operationId",
            "state", "unitName", "evidence");
    private static final Set<String> STATES = Set.of("running", "exited",
            "unknown");
    private static final Set<String> EVIDENCE_FIELDS = Set.of("exitCode",
            "exitSignal");

    private final Set<String> kinds;
    private final String family;
    private final String responseErrorCode;

    public ManagedHoldControlProtocol(Set<String> kinds, String family,
            String responseErrorCode) {
        this.kinds = kinds;
        this.family = family;
        this.responseErrorCode = responseErrorCode;
    }

    public boolean isOperation(Map<String, Object> operation) {
        return operation.get("kind") instanceof String kind
                && kinds.contains(kind);
    }

    // 【補足】hold 系の操作（status / stop）はすべて既存プロセスの追跡・後始末なので、復旧系として扱う。
    public boolean isRecovery(Map<String, Object> operation) {
        return isOperation(operation);
    }

    // 【補足】操作の sessionKey（テナント/Workspace/Session）が確保中の Session と一致し、
    // operationId と対象の targetOperationId が空でない 512 文字以下の文字列であることを確認する。
    public void validateSession(RuntimeSession session,
            Map<String, Object> operation) {
        if (!BrokerValues.isWellFormedJson(operation)) {
            throw invalid(family + " operation is invalid.");
        }
        RuntimeScope scope = session.getScope();
        Map<String, Object> expected = Map.of("tenantId", scope.getTenantId(),
                "workspaceId", scope.getWorkspaceId(), "sessionId",
                session.getHarnessSessionId());
        if (!isOperation(operation)
                || !expected.equals(operation.get("sessionKey"))
                || !(operation.get("operationId") instanceof String id)
                || id.isBlank() || id.length() > 512
                || !(operation.get("targetOperationId") instanceof String target)
                || target.isBlank() || target.length() > 512) {
            throw invalid(family
                    + " operation does not belong to the acquired Session.");
        }
    }

    // 【補足】Runtime の応答を検証し、operation ビューを返す。state ごとのルール:
    // - running: unitName（プロセスの実行単位名）が必須、evidence は不可
    // - exited: evidence（exitCode か exitSignal の少なくとも一方）が必須
    // - unknown: unitName も evidence も不可
    // operationId が要求の targetOperationId と一致しなければ、別プロセスの応答とみなして 502。
    public Map<String, Object> response(byte[] bytes, RuntimeSession session,
            Map<String, Object> request) {
        Map<String, Object> envelope = ManagedContextProtocol.parse(bytes);
        Object expectedId = request.get("targetOperationId");
        if (!envelope.keySet().equals(Set.of("protocolVersion",
                "runtimeSessionId", "operation"))
                || !Integer.valueOf(1).equals(envelope.get("protocolVersion"))
                || !session.getRuntimeSessionId()
                        .equals(envelope.get("runtimeSessionId"))
                || !(envelope.get("operation") instanceof Map<?, ?> view)
                || !VIEW_FIELDS.containsAll(view.keySet())
                || expectedId == null
                || !(view.get("operationId") instanceof String id)
                || id.isBlank()
                || !expectedId.equals(view.get("operationId"))
                || !(view.get("state") instanceof String state)
                || !STATES.contains(state)
                || "exited".equals(state)
                        && !validEvidence(view.get("evidence"))
                || "running".equals(state)
                        && !(view.get("unitName") instanceof String)
                || !"exited".equals(state) && view.containsKey("evidence")
                || "unknown".equals(state) && view.containsKey("unitName")) {
            throw new RuntimeBrokerException(502, responseErrorCode,
                    "Managed " + family + " response is invalid.", false);
        }
        @SuppressWarnings("unchecked")
        Map<String, Object> result = (Map<String, Object>) view;
        return result;
    }

    private static boolean validEvidence(Object value) {
        if (!(value instanceof Map<?, ?> evidence)
                || !EVIDENCE_FIELDS.containsAll(evidence.keySet())) {
            return false;
        }
        Object code = evidence.get("exitCode");
        Object signal = evidence.get("exitSignal");
        return (code == null || code instanceof Integer)
                && (signal == null || signal instanceof String)
                && !(code == null && signal == null);
    }

    private static RuntimeBrokerException invalid(String message) {
        return new RuntimeBrokerException(400,
                "runtime_control_operation_invalid", message, false);
    }
}
