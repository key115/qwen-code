package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.adapter.memory.Mem0MemoryProvider;
import com.alibaba.qwen.code.managedagent.contracts.memory.MemoryModels.Result;
import com.alibaba.qwen.code.managedagent.contracts.memory.MemoryProvider;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

// 【補足】このファイルの役割: エージェントの「個人メモリ（personal memory）」機能の提供元
// MemoryProvider を Bean として登録する。メモリは会話をまたいで覚えておく情報で、
// 外部サービス Mem0 に保存・検索を委ねる（Mem0MemoryProvider）。
// - memory.enabled が false → 常に status "unavailable" を返すラムダ実装（機能オフ）。
//   MemoryProvider は関数型インターフェースなので (namespace, query) -> ... で実装できる。
// - 有効なのに Session Store が無効、または Mem0 のエンドポイント未設定 → 起動時エラー。
@Configuration(proxyBeanMethods = false)
public class ManagedMemoryConfiguration {
    @Bean
    MemoryProvider managedMemoryProvider(ManagedAgentProperties properties,
            @Qualifier("managedAgentObjectMapper") ObjectMapper json) {
        var memory = properties.getMemory();
        if (!memory.isEnabled()) {
            return (namespace, query) -> Result.status("unavailable");
        }
        if (!properties.getSessionStore().isEnabled() || memory.getEndpoint() == null) {
            throw new IllegalArgumentException("Personal memory requires Session Store and a Mem0 endpoint.");
        }
        return new Mem0MemoryProvider(memory.getEndpoint(), memory.getApiKey(), json);
    }
}
