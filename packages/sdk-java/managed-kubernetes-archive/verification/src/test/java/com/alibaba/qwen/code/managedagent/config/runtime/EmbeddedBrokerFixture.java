package com.alibaba.qwen.code.managedagent.config.runtime;

import com.alibaba.qwen.code.managedagent.persistence.JdbcWorkspaceExecutionStore;

// 【補足】このファイルの役割: テスト専用の生成ヘルパー。EmbeddedRuntimeBroker（サーバープロセス内に
// 組み込まれたランタイムブローカー。セッションとランタイム/ツール実行の結び付けを管理する）の
// コンストラクタはパッケージプライベートと思われるため【推測】、同じパッケージ
// （config.runtime）に置いたこのクラス経由で別パッケージのテストから生成できるようにしている。
// 主な呼び出し元: workspace/runtime/ResidentHostedRuntimeFixture.java。
// 引数はブローカーが依存するストア/リポジトリ群をそのまま受け渡すだけで、ロジックは持たない。
public final class EmbeddedBrokerFixture {
    private EmbeddedBrokerFixture() { }
    public static EmbeddedRuntimeBroker create(com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore store,
            com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties properties,
            com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository bindings,
            com.alibaba.qwen.code.runtimebroker.RuntimeSessionRepository sessions,
            com.alibaba.qwen.code.runtimebroker.ToolExecutionRepository executions,
            JdbcWorkspaceExecutionStore workspaces,
            com.alibaba.qwen.code.managedagent.persistence.ToolPublicationStore publications,
            com.alibaba.qwen.code.managedagent.persistence.ToolPublicationDataStore data,
            org.springframework.jdbc.core.JdbcTemplate jdbc,
            org.springframework.transaction.PlatformTransactionManager manager,
            com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner provisioner) {
        return new EmbeddedRuntimeBroker(store, properties, bindings, sessions, executions, workspaces, publications, data, jdbc, manager, provisioner);
    }
}
