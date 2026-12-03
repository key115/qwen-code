package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.harness.HarnessDiscovery;
import com.alibaba.qwen.code.managedagent.harness.HarnessPoolConnector;
import com.alibaba.qwen.code.managedagent.harness.QwenHostedHarnessConnector;
import com.alibaba.qwen.code.managedagent.harness.SdkHarnessBoundary;
import com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules;
import com.alibaba.qwen.code.managedagent.harness.UnavailableHarnessConnector;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessRules;
import com.alibaba.qwen.code.managedagent.persistence.JdbcHarnessPlacementStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedActionStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedAgentDefinitionStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedExtensionRecordStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionSkills;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcSshWorkspaceStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcWorkspaceExecutionStore;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnMissingBean;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

import java.net.URI;
import java.util.ArrayList;
import java.util.HashSet;

// 【補足】このファイルの役割: Hosted Harness（実際に Qwen Code エージェントを動かす実行側
// プロセス）へ接続するための HarnessConnector を組み立てる Spring 設定。
// 制御プレーン（この Managed Agent サーバー）は、セッションのターン実行をこの Connector 経由で
// Harness に依頼する。構成は設定値によって次の 3 通りに分かれる:
// 1. qwen.managed-agent.harness.enabled=true かつ pool.enabled=true
//    → 複数 Harness インスタンスにセッションを割り振る HarnessPoolConnector
// 2. harness.enabled=true だがプール無効 → 単一の QwenHostedHarnessConnector
// 3. harness.enabled が true でない → UnavailableHarnessConnector（呼ぶとエラーになる代替実装）
// どの場合も SdkHarnessBoundary で包み、SDK 側との境界の約束事を一括で守らせる。
@Configuration
public class HarnessConfiguration {
    @Bean
    public HarnessRules managedHarnessRules() {
        return new SdkHarnessRules();
    }

    @Bean(destroyMethod = "close")
    @ConditionalOnProperty(
            prefix = "qwen.managed-agent.harness",
            name = "enabled",
            havingValue = "true")
    public HarnessConnector hostedHarnessConnector(
            ManagedAgentProperties properties,
            AgentStateStore sessions,
            JdbcWorkspaceExecutionStore workspaceExecution,
            JdbcManagedActionStore actions, JdbcManagedAgentDefinitionStore definitions,
            JdbcManagedSessionStore resources, JdbcSshWorkspaceStore ssh, JdbcHarnessPlacementStore placements,
            HarnessRequestStore requests,
            JdbcManagedSessionSkills skills, @Qualifier("managedAgentObjectMapper") ObjectMapper json,
            JdbcManagedExtensionRecordStore extensionRecords,
            @Value("${qwen.managed-agent.harness-pull.enabled:false}") boolean workPull,
            @Value("${qwen.managed-agent.harness-pull.first-placement.enabled:false}") boolean firstPlacement,
            @Value("${qwen.managed-agent.event-ingest.enabled:false}") boolean eventIngest) {
        // 【補足】起動時の検証。Harness への通信設定が安全か（BrokerSecurity）を確認し、
        // さらに「work pull（Harness 側から仕事を取りに来る方式）はプール有効時のみ」という
        // 組み合わせ制約を守らない設定なら、起動を失敗させて誤設定に早く気づけるようにする。
        BrokerSecurity.checkHarnessTransport(properties, new ArrayList<>());
        var pool = properties.getHarness().getPool();
        if (workPull && !pool.isEnabled()) {
            throw new IllegalStateException(
                    "qwen.managed-agent.harness-pull.enabled requires qwen.managed-agent.harness.pool.enabled");
        }
        if (pool.isEnabled()) {
            // 【補足】プールに属する Harness インスタンスの発見（discovery）方法。現状は設定ファイルに
            // 列挙する "static" のみ対応。インスタンス数は 1〜256、instanceId の重複は不可。
            // discovery はラムダで HarnessDiscovery（関数型インターフェース）を実装しており、
            // 毎回同じ固定リストのスナップショットを返す。
            HarnessDiscovery discovery;
            if ("static".equals(pool.getDiscovery())) {
                if (pool.getInstances().isEmpty() || pool.getInstances().size() > 256) {
                    throw new IllegalStateException("Static Harness pool requires 1..256 instances");
                }
                var identities = new HashSet<String>();
                var endpoints = pool.getInstances().stream().map(instance -> {
                    if (!identities.add(instance.getInstanceId())) {
                        throw new IllegalStateException("Duplicate Harness instance identity");
                    }
                    return new HarnessDiscovery.Endpoint(instance.getInstanceId(), URI.create(instance.getBaseUrl()), true);
                }).toList();
                discovery = () -> new HarnessDiscovery.Snapshot(endpoints, true);
            } else {
                throw new IllegalStateException("Harness pool discovery must be static");
            }
            // 【補足】プール版 Connector を作る。第 4 引数のラムダは「エンドポイント（各インスタンス）
            // ごとに個別の QwenHostedHarnessConnector を作るファクトリ」。placements は
            // どのセッションをどのインスタンスに置いたか（配置）を DB に記録するストア。
            // 途中で例外が出たら discovery を閉じてリソースを漏らさないようにしてから再送出する。
            try {
                var pooled = new HarnessPoolConnector(properties, placements, discovery,
                        endpoint -> {
                            var connector = new QwenHostedHarnessConnector(properties, sessions, workspaceExecution,
                                    actions, definitions, resources, ssh);
                            connector.configureExtensionResources(extensionRecords, json);
                            return connector;
                        }, skills);
                if (workPull) {
                    // A poller outside the pool claims only with ingest, which serves its Sessions' Turns.
                    //
                    // 日本語
                    // プール外のポーラーが作業を引き受けるのは、その Session の Turn を処理する受け付け経路がある場合だけである。
                    pooled.enableWorkPull(eventIngest);
                    if (firstPlacement) {
                        pooled.enableFirstPlacement();
                    }
                }
                // Whatever the flag says now, a Session a poller holds is reached only through its poll.
                //
                // 日本語
                // 現在のフラグの値にかかわらず、ポーラーの保持する Session にアクセスできるのは、そのポーリング経路だけである。
                pooled.useHolderChannel(requests);
                return new SdkHarnessBoundary(pooled);
            } catch (RuntimeException error) {
                discovery.close();
                throw error;
            }
        }
        // 【補足】プールを使わない単一 Harness 構成。
        var connector = new QwenHostedHarnessConnector(properties, sessions, workspaceExecution, actions, definitions, resources, ssh);
        connector.configureSessionSkills(skills);
        connector.configureExtensionResources(extensionRecords, json);
        return new SdkHarnessBoundary(connector);
    }

    // 【補足】Harness 無効時のフォールバック。HarnessConnector を必要とする他の Bean が
    // 起動時に注入エラーにならないよう、「利用不可」を返すだけの実装を置いておく。
    @Bean
    @ConditionalOnMissingBean(HarnessConnector.class)
    public HarnessConnector unavailableHarnessConnector() {
        return new UnavailableHarnessConnector();
    }
}
