package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.adapters.extensions.DirectoryExtensionArchiveStorage;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ExtensionArchiveStorage;
import org.springframework.boot.autoconfigure.AutoConfiguration;
import org.springframework.boot.autoconfigure.condition.ConditionalOnBean;
import org.springframework.boot.autoconfigure.condition.ConditionalOnMissingBean;
import org.springframework.context.annotation.Bean;

// 【補足】このファイルの役割: 拡張機能パッケージ（extension）のアーカイブ（zip 等）の保存先
// ExtensionArchiveStorage の既定実装を登録する自動構成。
// - ManagedAgentProperties（Managed Agent の設定 Bean）が存在するときだけ有効。
// - 他に ExtensionArchiveStorage の Bean が無ければ、ローカルディレクトリに保存する
//   DirectoryExtensionArchiveStorage を使う（OSS 等の別実装を定義すればそちらが優先される）。
@AutoConfiguration
@ConditionalOnBean(ManagedAgentProperties.class)
public class ExtensionArchiveStorageAutoConfiguration {
    @Bean
    @ConditionalOnMissingBean(ExtensionArchiveStorage.class)
    public ExtensionArchiveStorage extensionArchiveStorage(ManagedAgentProperties properties) {
        return new DirectoryExtensionArchiveStorage(properties);
    }
}
