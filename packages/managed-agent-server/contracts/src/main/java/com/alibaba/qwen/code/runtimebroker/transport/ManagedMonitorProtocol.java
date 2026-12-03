package com.alibaba.qwen.code.runtimebroker.transport;

import com.alibaba.qwen.code.runtimebroker.RuntimeSession;

import java.util.Map;
import java.util.Set;

/**
 * Session ownership and bounded wire envelope for Monitor watch maintenance
 * controls: status and stop about one supervised watch, never about a new
 * model turn. The mirror of {@link ManagedShellProtocol}: both kinds are
 * recovery kinds, and the answer shapes are the same bounded view. The
 * envelope itself lives in {@link ManagedHoldControlProtocol},
 * parameterized with the Monitor family's kinds and response error code
 * (#13930 R1-21).
 *
 * 日本語
 * Monitor の監視（watch）に対する保守用制御の、Session 所有権の確認と限定された通信エンベロープ。
 * 対象は監督下にある 1 つの監視に対する状態確認（status）と停止（stop）で、新しいモデルのターンに関するものではない。
 * {@link ManagedShellProtocol} と対になる形で、両 kind とも復旧系であり、応答の形も同じ限定ビュー。
 * エンベロープ本体は {@link ManagedHoldControlProtocol} にあり、Monitor ファミリーの kind と応答エラーコードを
 * 引数として与えている（#13930 R1-21）。
 *
 * 【補足】このクラスの public static メソッドはすべて PROTOCOL インスタンスへの委譲のみ。
 * 呼び出し元: runtime-broker の RuntimeBrokerService。
 */
public final class ManagedMonitorProtocol {
    public static final String PATH = "/internal/managed-runtime/v3/monitors";
    private static final ManagedHoldControlProtocol PROTOCOL = new ManagedHoldControlProtocol(
            Set.of(ManagedHoldFamily.MONITOR.statusKind(),
                    ManagedHoldFamily.MONITOR.stopKind()),
            "Monitor", "managed_monitor_response_invalid");

    private ManagedMonitorProtocol() {
    }

    public static boolean isOperation(Map<String, Object> operation) {
        return PROTOCOL.isOperation(operation);
    }

    public static boolean isRecovery(Map<String, Object> operation) {
        return PROTOCOL.isRecovery(operation);
    }

    public static void validateSession(RuntimeSession session,
            Map<String, Object> operation) {
        PROTOCOL.validateSession(session, operation);
    }

    public static Map<String, Object> response(byte[] bytes, RuntimeSession session,
            Map<String, Object> request) {
        return PROTOCOL.response(bytes, session, request);
    }
}
