package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.artifact.ToolPublicationRetentionObserver;
import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ToolPublicationContract;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionStore;
import com.alibaba.qwen.code.managedagent.persistence.SessionResourceCollectionCollector;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationAdmissionStore;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationCollector;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationDataStore;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationRetentionStore;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationStore;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationVerifier;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRepository;
import org.apache.commons.lang3.StringUtils;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.boot.task.ThreadPoolTaskSchedulerBuilder;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.scheduling.concurrent.ThreadPoolTaskScheduler;
import org.springframework.transaction.PlatformTransactionManager;

// 【補足】このファイルの役割: 「ツール公開（tool publication）」機能の Bean 群を定義する。
// ツール公開とは、エージェントのツール実行が生成した出力（ファイル等）を、オブジェクトストア
// （AliyunToolPublicationStorageAutoConfiguration が提供する OSS など）に保存し、後から
// 取得・保持・削除できるようにする仕組み。tool-publication.enabled=true のときだけ有効。
// 主な部品:
// - ToolPublicationStore: 公開の許可（grant）と容量上限（実行/セッション/テナント単位）の管理
// - ToolPublicationDataStore: 実データの保存と、保存したデータの検証（検証時間の予算付き）
// - ToolPublicationAdmissionStore: 公開要求の受付
// - ToolPublicationRetentionStore / RetentionObserver / Collector: 保持期間の管理と削除（GC）
// - ToolPublicationVerifier: 検証を並行実行するワーカー
// - SessionResourceCollectionCollector: 終了セッションのリソース回収
// 設定値が欠けていたら、各 Bean の生成時に例外を投げて起動を止める（誤設定の早期発見）。
@Configuration
@ConditionalOnProperty(prefix = "qwen.managed-agent.tool-publication",
        name = "enabled", havingValue = "true")
public class ToolPublicationConfiguration {
    @Bean
    public ToolPublicationStore toolPublicationStore(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
            @Qualifier("managedAgentTransactionManager") PlatformTransactionManager manager, JdbcManagedSessionStore sessions,
            ToolExecutionRepository executions, RuntimeBindingRepository bindings,
            ManagedAgentProperties properties) {
        var settings = properties.getToolPublication();
        required(settings.getServiceBaseUrl(), "publication service URL");
        var capacity = new ToolPublicationStore.Capacity(
                required(settings.getExecutionBytes(), "execution byte capacity"),
                required(settings.getSessionBytes(), "Session byte capacity"),
                required(settings.getTenantBytes(), "tenant byte capacity"),
                required(settings.getActiveCaptures(), "active capture capacity"));
        if (settings.getEntryConcurrency() == null || settings.getEntryConcurrency() < 1) {
            throw new IllegalStateException("Tool publication entry concurrency is required");
        }
        return new ToolPublicationStore(jdbc, manager, sessions, executions,
                bindings, capacity);
    }

    @Bean
    public ToolPublicationDataStore toolPublicationDataStore(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
            @Qualifier("managedAgentTransactionManager") PlatformTransactionManager manager, ToolPublicationStore grants,
            JdbcManagedSessionStore sessions, ToolPublicationObjectStore objects,
            ManagedAgentProperties properties) {
        var settings = properties.getToolPublication();
        if (settings.getOperationTimeout() == null || settings.getClaimTimeout() == null
                || settings.getMaxVerificationTimeout() == null) {
            throw new IllegalStateException("Tool publication operation and verification deadlines are required");
        }
        // 【補足】検証予算: 「最低スループット（バイト/秒）」と「検証時間の上限」から成る。
        // 直後の budget.timeout(...) は、1 実行の最大サイズ（実行容量 + 生成側の付加分 PRODUCER_BYTES）を
        // その速度で検証した場合の所要時間を計算させ、設定と矛盾しないかを起動時に確かめるための呼び出し
        // （【推測】戻り値は使っておらず、矛盾時に例外を投げさせるのが目的）。
        // Math.addExact は桁あふれ（オーバーフロー）時に黙って負の値にならず例外を投げる加算。
        var budget = new ToolPublicationDataStore.VerificationBudget(
                required(settings.getVerificationBytesPerSecond(), "verification throughput floor"),
                settings.getMaxVerificationTimeout());
        budget.timeout(settings.getOperationTimeout(), Math.addExact(
                required(settings.getExecutionBytes(), "execution byte capacity"), ToolPublicationContract.PRODUCER_BYTES));
        return new ToolPublicationDataStore(jdbc, manager, grants, sessions, objects,
                settings.getOperationTimeout(), settings.getClaimTimeout(), budget);
    }

    @Bean
    public ToolPublicationAdmissionStore toolPublicationAdmissionStore(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
            @Qualifier("managedAgentTransactionManager") PlatformTransactionManager manager, JdbcManagedSessionStore sessions,
            ToolPublicationDataStore data) {
        return new ToolPublicationAdmissionStore(jdbc, manager, sessions, data);
    }

    @Bean
    public ToolPublicationRetentionStore toolPublicationRetentionStore(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
            @Qualifier("managedAgentTransactionManager") PlatformTransactionManager manager, ManagedAgentProperties properties) {
        var grace = properties.getToolPublication().getDeletionGrace();
        if (grace == null || grace.isNegative()) {
            throw new IllegalStateException("Tool output deletion grace must be nonnegative");
        }
        return new ToolPublicationRetentionStore(jdbc, manager);
    }

    @Bean
    public ToolPublicationRetentionObserver toolPublicationRetentionObserver(ToolPublicationRetentionStore retention,
            ManagedAgentProperties properties) {
        return new ToolPublicationRetentionObserver(retention, properties);
    }

    // 【補足】ツール出力の削除処理用と、検証スキャン用の専用スケジューラ（各 1 スレッド）。
    // 対応するジョブ側の @Scheduled(scheduler = "...") がこの Bean 名で参照する。
    @Bean(defaultCandidate = false)
    public ThreadPoolTaskScheduler managedToolOutputScheduler(ThreadPoolTaskSchedulerBuilder builder) {
        return builder.poolSize(1).threadNamePrefix("managed-tool-output-").build();
    }

    @Bean(defaultCandidate = false)
    public ThreadPoolTaskScheduler managedToolVerificationScheduler(ThreadPoolTaskSchedulerBuilder builder) {
        return builder.poolSize(1).threadNamePrefix("managed-tool-verification-scan-").build();
    }

    @Bean(destroyMethod = "close")
    public ToolPublicationVerifier toolPublicationVerifier(ToolPublicationDataStore data,
            ManagedAgentProperties properties) {
        return new ToolPublicationVerifier(data, properties.getToolPublication().getVerificationConcurrency());
    }

    @Bean
    public ToolPublicationCollector toolPublicationCollector(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc, @Qualifier("managedAgentTransactionManager") PlatformTransactionManager manager,
            ToolPublicationRetentionStore retention, ToolPublicationObjectStore objects, ManagedAgentProperties properties) {
        return new ToolPublicationCollector(jdbc, manager, retention, objects, properties);
    }

    @Bean
    public SessionResourceCollectionCollector sessionResourceCollectionCollector(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
            @Qualifier("managedAgentTransactionManager") PlatformTransactionManager manager, ManagedAgentProperties properties) {
        return new SessionResourceCollectionCollector(jdbc, manager, properties);
    }

    // 【補足】必須設定の検査ヘルパー。文字列は空白のみも未設定扱い、数値は 1 以上を必須とする。
    private static String required(String value, String label) {
        if (StringUtils.isBlank(value)) {
            throw new IllegalStateException("Tool publication " + label + " is required");
        }
        return value;
    }

    private static long required(Long value, String label) {
        if (value == null || value < 1) {
            throw new IllegalStateException("Tool publication " + label + " is required");
        }
        return value;
    }
}
