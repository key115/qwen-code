package com.alibaba.qwen.code.runtimebroker.transport;

import com.alibaba.qwen.code.runtimebroker.RuntimeSession;

import java.util.Map;
import java.util.Set;

/**
 * Session ownership and bounded wire envelope for background Shell
 * maintenance controls: status and terminate about one supervised process,
 * never about a new model turn. Both kinds are recovery kinds — the
 * model-facing surface is a different shape. The envelope itself lives in
 * {@link ManagedHoldControlProtocol}, parameterized with the Shell
 * family's kinds and response error code (#13930 R1-21).
 *
 * 日本語
 * バックグラウンド Shell の保守用制御における、Session 所有権の確認と限定された通信エンベロープ。
 * 対象は監督下の 1 つのプロセスに対する状態確認（status）と終了（terminate）で、新しいモデルのターンに関するものではない。
 * 両 kind とも復旧系で、モデル（LLM）から見える操作面は別の形をしている。エンベロープ本体は
 * {@link ManagedHoldControlProtocol} にあり、Shell ファミリーの kind と応答エラーコードを引数として与えている（#13930 R1-21）。
 *
 * 【補足】このファイルの役割: kind "shell-status" / "shell-terminate" の制御を ManagedHoldControlProtocol に委譲する薄いラッパー。
 * ManagedMonitorProtocol / ManagedTerminalProtocol も同じ構造。
 */
public final class ManagedShellProtocol {
    public static final String PATH = "/internal/managed-runtime/v3/shells";
    private static final ManagedHoldControlProtocol PROTOCOL = new ManagedHoldControlProtocol(
            Set.of(ManagedHoldFamily.SHELL.statusKind(),
                    ManagedHoldFamily.SHELL.stopKind()),
            "Shell", "managed_shell_response_invalid");

    private ManagedShellProtocol() {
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
