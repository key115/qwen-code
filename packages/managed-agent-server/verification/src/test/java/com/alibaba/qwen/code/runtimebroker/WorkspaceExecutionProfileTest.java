package com.alibaba.qwen.code.runtimebroker;

import org.apache.commons.codec.digest.DigestUtils;
import org.junit.jupiter.api.Test;

import java.nio.charset.StandardCharsets;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

// 【補足】このファイルの役割: WorkspaceExecutionProfile の定数ダイジェストと判定ヘルパーを検証する。
// ダイジェスト値は TypeScript 側（managed-workspace-activation.ts）でも同じ文字列から計算されるため、
// 「固定で書いた 16 進値」と「実際に SHA-256 を計算した値」が一致することをテストで保証している
// （片方だけ書き換えると言語間の契約が壊れるのを防ぐ）。
class WorkspaceExecutionProfileTest {
    // 【補足】受け付ける分離クラス（isolation class）は "session" のみ。大文字小文字も区別し、null も拒否する。
    @Test
    void admitsOnlySessionIsolation() {
        assertTrue(WorkspaceExecutionProfile.admitsIsolationClass("session"));
        assertFalse(WorkspaceExecutionProfile.admitsIsolationClass("workspace"));
        assertFalse(WorkspaceExecutionProfile.admitsIsolationClass("Session"));
        assertFalse(WorkspaceExecutionProfile.admitsIsolationClass(null));
    }

    // 【補足】ターミナル用ダイジェストが "managed-workspace-execution/2;web-terminal/1" の SHA-256 と一致すること。
    @Test
    void terminalDigestIsTheCanonicalCapabilityHash() {
        assertEquals("sha256:" + DigestUtils.sha256Hex(
                        "managed-workspace-execution/2;web-terminal/1"
                                .getBytes(StandardCharsets.UTF_8)),
                WorkspaceExecutionProfile.TERMINAL_CAPABILITY_DIGEST);
    }

    // 【補足】外部 Shell 用ダイジェストが EXTERNAL_SHELL_PROFILE 文字列の SHA-256 と一致すること。
    @Test
    void externalShellDigestIsTheCanonicalCapabilityHash() {
        assertEquals("sha256:" + DigestUtils.sha256Hex(
                        WorkspaceExecutionProfile.EXTERNAL_SHELL_PROFILE
                                .getBytes(StandardCharsets.UTF_8)),
                WorkspaceExecutionProfile.EXTERNAL_SHELL_CAPABILITY_DIGEST);
    }

    // 【補足】ターミナル用ダイジェストは受け付け可能かつ「計測付き（measured, 結果プロトコル v4 対応）」扱い。
    // 基本プロファイル（CAPABILITY_DIGEST）は計測なし、null はどちらの判定でも false。
    @Test
    void terminalDigestIsAMeasuredWorkspaceCapability() {
        assertTrue(WorkspaceExecutionProfile.admitsCapabilityDigest(
                WorkspaceExecutionProfile.TERMINAL_CAPABILITY_DIGEST));
        assertTrue(WorkspaceExecutionProfile.isMeasured(
                WorkspaceExecutionProfile.TERMINAL_CAPABILITY_DIGEST));
        assertTrue(WorkspaceExecutionProfile.isMeasured(
                WorkspaceExecutionProfile.MEASURED_CAPABILITY_DIGEST));
        assertFalse(WorkspaceExecutionProfile.isMeasured(
                WorkspaceExecutionProfile.CAPABILITY_DIGEST));
        assertFalse(WorkspaceExecutionProfile.isMeasured(null));
        assertFalse(WorkspaceExecutionProfile.admitsCapabilityDigest(null));
    }
}
