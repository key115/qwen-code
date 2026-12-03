package com.alibaba.qwen.code.runtimebroker.transport;

import com.alibaba.qwen.code.runtimebroker.RuntimeSession;

import java.util.Map;
import java.util.Set;

/**
 * Session ownership and bounded wire envelope for user-terminal maintenance
 * controls: status and terminate about one open terminal, never about a new
 * model turn. Both kinds are recovery kinds, mirroring the background Shell
 * and Monitor families. The envelope itself lives in
 * {@link ManagedHoldControlProtocol}, parameterized with the Terminal
 * family's kinds and response error code.
 *
 * 日本語
 * ユーザーターミナル（Web Shell 等から開く対話端末）の保守用制御における、Session 所有権の確認と限定された通信エンベロープ。
 * 対象は開いている 1 つのターミナルに対する状態確認（status）と終了（terminate）で、新しいモデルのターンに関するものではない。
 * 両 kind とも復旧系で、バックグラウンド Shell / Monitor ファミリーと同じ形。エンベロープ本体は
 * {@link ManagedHoldControlProtocol} にあり、Terminal ファミリーの kind と応答エラーコードを引数として与えている。
 *
 * 【補足】このファイルの役割: kind "terminal-status" / "terminal-terminate" の制御を ManagedHoldControlProtocol に委譲する薄いラッパー。
 */
public final class ManagedTerminalProtocol {
    public static final String PATH = "/internal/managed-runtime/v3/terminals";
    private static final ManagedHoldControlProtocol PROTOCOL = new ManagedHoldControlProtocol(
            Set.of(ManagedHoldFamily.TERMINAL.statusKind(),
                    ManagedHoldFamily.TERMINAL.stopKind()),
            "Terminal", "managed_terminal_response_invalid");

    private ManagedTerminalProtocol() {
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
