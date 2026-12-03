package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.adapter.memory.Mem0MemoryProvider;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

// 【補足】このファイルの役割: ManagedMemoryConfiguration.managedMemoryProvider()（server の config パッケージ）の単体テスト。
// このメソッドは、エージェントの長期記憶（memory）機能の提供元を設定から選んで作る Bean ファクトリー。
// 有効なら外部サービス Mem0 を使う Mem0MemoryProvider、無効なら常に unavailable を返すプロバイダーになる。
// 有効時は endpoint の指定とセッションストアの有効化が必須で、欠けていれば IllegalArgumentException で起動を止める。
class ManagedMemoryConfigurationTest {
    private final ManagedMemoryConfiguration configuration = new ManagedMemoryConfiguration();
    private final ObjectMapper json = new ObjectMapper();

    // 【補足】無効な間は endpoint に不正な値があっても検証せず、プロバイダーは unavailable を返すだけ。
    // 使わない機能の設定ミスでサーバー全体の起動を止めないため。
    @Test
    void disabledMemoryDoesNotValidateOrUseProviderConfiguration() {
        var properties = new ManagedAgentProperties();
        properties.getMemory().setEndpoint("invalid endpoint");
        var provider = configuration.managedMemoryProvider(properties, json);
        assertThat(provider.execute("synthetic-scope", null).status()).isEqualTo("unavailable");
    }

    @Test
    void enabledMemoryRequiresSessionStore() {
        var properties = new ManagedAgentProperties();
        properties.getMemory().setEnabled(true);
        properties.getMemory().setEndpoint("https://mem0.internal");
        // 【補足】endpoint・API キーは揃っているが、セッションストアが無効なので拒否される。
        properties.getMemory().setApiKey("synthetic-key");
        properties.getSessionStore().setEnabled(false);
        assertThatThrownBy(() -> configuration.managedMemoryProvider(properties, json))
                .isInstanceOf(IllegalArgumentException.class).hasMessageContaining("Session Store");
    }

    // 【補足】有効なのに endpoint が無い場合は、endpoint を名指しして拒否する。
    @Test
    void enabledMemoryRequiresEndpoint() {
        var properties = new ManagedAgentProperties();
        properties.getMemory().setEnabled(true);
        properties.getMemory().setApiKey("synthetic-key");
        properties.getSessionStore().setEnabled(true);
        assertThatThrownBy(() -> configuration.managedMemoryProvider(properties, json))
                .isInstanceOf(IllegalArgumentException.class).hasMessageContaining("endpoint");
    }

    @Test
    void validEnabledConfigurationCreatesTheMem0Provider() {
        var properties = new ManagedAgentProperties();
        properties.getMemory().setEnabled(true);
        properties.getMemory().setEndpoint("https://mem0.internal");
        // 【補足】必要な設定がすべて揃っていれば Mem0MemoryProvider が作られる。
        properties.getMemory().setApiKey("synthetic-key");
        properties.getSessionStore().setEnabled(true);
        assertThat(configuration.managedMemoryProvider(properties, json)).isInstanceOf(Mem0MemoryProvider.class);
    }
}
