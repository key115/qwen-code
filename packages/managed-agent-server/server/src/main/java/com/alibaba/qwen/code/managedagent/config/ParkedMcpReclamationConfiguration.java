package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.persistence.JdbcParkedMcpOwners;
import com.alibaba.qwen.code.managedagent.persistence.JdbcWorkspaceExecutionStore;
import com.alibaba.qwen.code.managedagent.workspace.runtime.ParkedMcpReclamationJob;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerService;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.boot.task.ThreadPoolTaskSchedulerBuilder;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.scheduling.concurrent.ThreadPoolTaskScheduler;

// 【補足】このファイルの役割: 「駐車（parked）中の MCP 接続」を回収する定期ジョブを登録する。
// MCP（Model Context Protocol）サーバーへの接続はセッションが一時停止しても保持（parking）
// しておけるが、一定時間アイドルのままのものは ParkedMcpReclamationJob
// （control-plane/.../workspace/runtime/）が定期的に破棄してリソースを解放する。
// 有効条件: runtime-broker.enabled と runtime-broker.mcp-parking.enabled の両方が true。
@Configuration(proxyBeanMethods = false)
@ConditionalOnProperty(prefix = "qwen.managed-agent.runtime-broker",
        name = {"enabled", "mcp-parking.enabled"}, havingValue = "true")
public class ParkedMcpReclamationConfiguration {
    // 【補足】ジョブ専用のスケジューラ（スレッド 1 本）。ジョブ側の
    // @Scheduled(scheduler = "parkedMcpReclamationScheduler") がこの Bean 名を指定して使う。
    // 専用にすることで、他の定期処理と互いに待たされないようにしている。
    @Bean(defaultCandidate = false)
    public ThreadPoolTaskScheduler parkedMcpReclamationScheduler(ThreadPoolTaskSchedulerBuilder builder) {
        return builder.poolSize(1).threadNamePrefix("parked-mcp-reclamation-").build();
    }

    @Bean
    public ParkedMcpReclamationJob parkedMcpReclamationJob(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
            RuntimeBrokerService broker, JdbcWorkspaceExecutionStore executionStore,
            ManagedAgentProperties properties) {
        // 【補足】ジョブを作り、2 つの連携を設定する:
        // - Workspace ストレージのメンテナンス開始が、まだ所有者（駐車中のセッション等）が残って
        //   いて busy で失敗したら、job.expedite でそのストレージの回収を次の周期に前倒しする
        //   （アイドル時間の経過を待たない）。呼び出し元は JdbcWorkspaceExecutionStore。
        // - Runtime Broker に MCP parking 機能を有効化させる（回収ジョブがあるときだけ有効にする）。
        var job = new ParkedMcpReclamationJob(new JdbcParkedMcpOwners(jdbc), broker, properties);
        executionStore.onMaintenanceBusy(job::expedite);
        broker.enableMcpParking();
        return job;
    }
}
