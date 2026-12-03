package com.alibaba.qwen.code.managedagent.persistence;
// 【補足】このファイルの役割: テストから Private CSI セッション（ワークスペース CSI 用の専用セッション）を
// 作成するための小さなヘルパー（fixture）。本番の WorkspaceCsiSessionCommands.create() は
// SdkHarnessRules（ハーネスの検証ルール）を引数に要求するため、テスト側で毎回 new しなくて済むよう
// 既定の SdkHarnessRules を渡すラッパーになっている。
// 主な呼び出し元: WorkspaceCsiSessionGuardTest、ManagedAgentCsiMutationMySqlIT、
// WorkspaceCsiNativeActivationGateTest、WorkspaceCsiRuntimeConstructionFixture。
// 【補足】同じパッケージ（persistence）に置いているのは、パッケージプライベートな
// WorkspaceCsiSessionCommands を他パッケージのテストからも呼べるようにする窓口だから【推測】。
// なお本アーカイブ（managed-kubernetes-archive）は Maven/CI に組み込まれていない保管用ソース（README.md 参照）。
public final class PrivateCsiFixture {
    private PrivateCsiFixture() { }
    public static com.alibaba.qwen.code.managedagent.contracts.workspace.PrivateCsiSession.Created create(
            org.springframework.jdbc.core.JdbcTemplate jdbc, org.springframework.transaction.PlatformTransactionManager manager,
            com.fasterxml.jackson.databind.ObjectMapper json, com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings settings,
            com.alibaba.qwen.code.managedagent.contracts.workspace.PrivateCsiSession.Request request) {
        return WorkspaceCsiSessionCommands.create(jdbc, manager, json, settings, request, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
    }
}
