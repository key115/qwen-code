package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.adapters.artifact.AliyunObjectStoreClient;
import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import org.springframework.boot.autoconfigure.AutoConfiguration;
import org.springframework.boot.autoconfigure.condition.ConditionalOnMissingBean;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.context.annotation.Bean;

// 【補足】このファイルの役割: 「ツール公開（tool publication）」の成果物を保存する
// オブジェクトストア（ToolPublicationObjectStore）を、Alibaba Cloud OSS（Aliyun Object
// Storage Service）で実装して Spring Bean として登録する自動構成（Spring Boot AutoConfiguration）。
// 有効になる条件:
// - qwen.managed-agent.object-storage.enabled=true のとき（@ConditionalOnProperty）
// - かつ、他の場所で ToolPublicationObjectStore が定義されていないとき（@ConditionalOnMissingBean）
//   → テストや別実装で差し替えられるようにするため。
// 使用側は ToolPublicationConfiguration.java など ToolPublicationObjectStore を注入するクラス。
@AutoConfiguration
@ConditionalOnProperty(prefix = "qwen.managed-agent.object-storage",
        name = "enabled", havingValue = "true")
@ConditionalOnMissingBean(ToolPublicationObjectStore.class)
public class AliyunToolPublicationStorageAutoConfiguration {
    // 【補足】OSS クライアント本体。接続情報は設定と環境（environment）から組み立てる。
    // destroyMethod = "shutdown" により、アプリ終了時に Spring がクライアントの接続を閉じる。
    // その下の Bean で、設定されたバケット（toolPublication.ossBucket）向けのストアを切り出す。
    @Bean(destroyMethod = "shutdown")
    public AliyunObjectStoreClient toolPublicationOss(ManagedAgentProperties properties) throws Exception {
        return AliyunObjectStoreClient.environment(properties);
    }
    @Bean
    public ToolPublicationObjectStore toolPublicationObjects(AliyunObjectStoreClient toolPublicationOss,
            ManagedAgentProperties properties) {
        return toolPublicationOss.objects(properties.getToolPublication().getOssBucket());
    }
}
