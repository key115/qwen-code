package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.persistence.ManagedRuntimeRetentionGuard;
import com.alibaba.qwen.code.managedagent.workspace.runtime.RuntimeRetentionJob;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeRetention;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.boot.task.ThreadPoolTaskSchedulerBuilder;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.scheduling.concurrent.ThreadPoolTaskScheduler;

import javax.sql.DataSource;

// 【補足】このファイルの役割: Runtime Broker が DB に残した古い記録（ランタイムの紐付け・
// セッション・ツール実行履歴など）を、保持期間（retention）を過ぎたら定期的に削除する
// RuntimeRetentionJob を登録する。runtime-broker.enabled と runtime-broker.retention.enabled の
// 両方が true のときだけ有効。DB が際限なく肥大化するのを防ぐための仕組み。
@Configuration(proxyBeanMethods = false)
@ConditionalOnProperty(prefix = "qwen.managed-agent.runtime-broker",
        name = {"enabled", "retention.enabled"}, havingValue = "true")
public class RuntimeRetentionConfiguration {
    // 【補足】このジョブ専用のスケジューラ（スレッド 1 本）。ジョブ側の @Scheduled がこの名前で参照する。
    @Bean(defaultCandidate = false)
    public ThreadPoolTaskScheduler runtimeRetentionScheduler(ThreadPoolTaskSchedulerBuilder builder) {
        return builder.poolSize(1).threadNamePrefix("runtime-retention-").build();
    }

    @Bean
    public RuntimeRetentionJob runtimeRetentionJob(@Qualifier("managedAgentDataSource") DataSource source,
            RuntimeBindingRepository bindings, RuntimeSessionRepository sessions,
            ToolExecutionRepository executions, ManagedAgentProperties properties) {
        // 【補足】削除は複数テーブルにまたがって SQL で直接行うため、3 つのリポジトリが
        // すべて JDBC 実装で、かつ同じ DataSource（同じ DB）を使っていることを起動時に確認する。
        // 条件を満たさない構成で走らせると整合性を壊しかねないので、起動自体を止める。
        if (!(bindings instanceof JdbcRuntimeBindingRepository jdbcBindings)
                || !(sessions instanceof JdbcRuntimeSessionRepository jdbcSessions)
                || !(executions instanceof JdbcToolExecutionRepository jdbcExecutions)
                || !jdbcBindings.usesDataSource(source) || !jdbcSessions.usesDataSource(source)
                || !jdbcExecutions.usesDataSource(source)) {
            throw new IllegalStateException("Runtime retention requires native JDBC repositories on one DataSource");
        }
        return new RuntimeRetentionJob(new JdbcRuntimeRetention(source, jdbcBindings,
                new ManagedRuntimeRetentionGuard()), properties);
    }
}
