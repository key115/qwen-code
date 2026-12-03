package com.alibaba.qwen.code.runtimebroker;

import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

// 【補足】このファイルの役割: HarnessOwnership.sharesRuntimeSessions()（contracts モジュール）の判定表を固定するテスト。
// この判定が true のとき、1 つの Runtime の紐付け（binding）を複数の Harness Session が共有でき、
// Harness の所有権（fence）検査は紐付け単位ではなく Runtime Session / 実行ごとに行われる。
// 誤って true を返すと別 Session の Runtime に入り込める恐れがあり、誤って false だと共有すべき
// Workspace 実行環境が Session ごとに分断されるため、両方向をここで押さえている。
class HarnessOwnershipTest {
    private static final String PROFILE = WorkspaceExecutionProfile.CAPABILITY_DIGEST;

    @Test
    void sharesOnlyWorkspaceIsolatedLocalWorkspaceBindings() {
        // 【補足】共有を許すのは「Workspace 分離 + 管理コンテキスト（storage あり）+ local-process +
        // 許可済みの capability digest」の組み合わせだけ。
        assertTrue(HarnessOwnership.sharesRuntimeSessions(request("workspace", null, "local-process", "storage", PROFILE)));

        // 【補足】以下はいずれか 1 条件だけを崩したケースで、すべて共有不可（false）になることを確認する。
        // 順に: Session 分離 / storage なし（非管理コンテキスト）/ legacy・static プロバイダー /
        // external-workspace だが外部 Workspace 要求の条件を満たさない / 未知の capability digest / null 要求。
        assertFalse(HarnessOwnership.sharesRuntimeSessions(request("session", "harness", "local-process", "storage", PROFILE)));
        assertFalse(HarnessOwnership.sharesRuntimeSessions(request("workspace", null, "local-process", null, PROFILE)));
        assertFalse(HarnessOwnership.sharesRuntimeSessions(request("workspace", null, "legacy", null, PROFILE)));
        assertFalse(HarnessOwnership.sharesRuntimeSessions(request("workspace", null, "static", null, PROFILE)));
        assertFalse(HarnessOwnership.sharesRuntimeSessions(request("workspace", null, "external-workspace", "storage", PROFILE)));
        assertFalse(HarnessOwnership.sharesRuntimeSessions(
                request("workspace", null, "local-process", "storage", "sha256:" + "b".repeat(64))));
        assertFalse(HarnessOwnership.sharesRuntimeSessions(null));
    }

    // 【補足】テスト用の RuntimeProvisionRequest を組み立てるヘルパー。
    // isolation=分離クラス（workspace/session）、key=分離キー、kind=プロビジョナー種別、
    // storage=ストレージ ID（null なら非管理コンテキスト）、digest=capability digest。
    private static RuntimeProvisionRequest request(String isolation, String key, String kind, String storage,
            String digest) {
        return new RuntimeProvisionRequest(new RuntimeScope("tenant", "workspace", "1", "/workspace", digest, isolation),
                key, kind, storage);
    }
}
