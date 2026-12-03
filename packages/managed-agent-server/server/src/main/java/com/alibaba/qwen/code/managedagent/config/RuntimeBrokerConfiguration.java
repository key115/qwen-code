package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.config.runtime.EmbeddedRuntimeBroker;
import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.contracts.workspace.RuntimeWarmer;
import com.alibaba.qwen.code.managedagent.extensions.ManagedExtensionPackageService;
import com.alibaba.qwen.code.managedagent.persistence.JdbcJournalPacks;
import com.alibaba.qwen.code.managedagent.persistence.JdbcWorkspaceExecutionStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedExtensionCommandVerifier;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationDataStore;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationStore;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.managedagent.workspace.SshWorkspaceService;
import com.alibaba.qwen.code.managedagent.workspace.runtime.WorkspaceRuntimeResolver;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.security.SecretProtector;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerService;
import org.apache.commons.lang3.StringUtils;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.autoconfigure.condition.ConditionalOnMissingBean;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.PlatformTransactionManager;

import javax.sql.DataSource;

import java.util.concurrent.CompletableFuture;

// 【補足】このファイルの役割: Runtime Broker（エージェントの実行環境＝ランタイムの割り当て・
// 起動・紐付けを管理する部品）を、この Managed Agent サーバーのプロセス内に「埋め込み」で
// 立ち上げるための Bean 群を定義する。qwen.managed-agent.runtime-broker.enabled=true のときだけ有効。
// 組み立ての流れ:
// 1. runtimeCredentialProtector: ランタイム用の資格情報を AES-GCM で暗号化して DB に保存するための鍵管理。
// 2. 各リポジトリ（RuntimeBinding / RuntimeSession / ToolExecution）: Broker の状態を DB に保存する。
// 3. embeddedRuntimeBroker: 上記をまとめて Broker 本体（EmbeddedRuntimeBroker）を作る。
// 4. runtimeBrokerService / workspaceRuntimeResolver: Broker 内部の部品を他の Bean からも
//    注入できるよう公開する。
// 5. runtimeWarmer: ランタイムの事前起動（warm-up）を行う実装が無いときの何もしない既定実装。
// ParkedMcpReclamationConfiguration / RuntimeRetentionConfiguration もここで作った Bean を使う。
@Configuration
public class RuntimeBrokerConfiguration {
    // 【補足】資格情報の暗号鍵。鍵 ID と Base64 の鍵は必須。previousCredentialKeys は
    // 鍵のローテーション（入れ替え）時に、古い鍵で暗号化済みのデータを復号するために使う。
    @Bean
    @ConditionalOnProperty(prefix = "qwen.managed-agent.runtime-broker",
            name = "enabled", havingValue = "true")
    public SecretProtector runtimeCredentialProtector(
            ManagedAgentProperties properties) {
        ManagedAgentProperties.RuntimeBroker broker =
                properties.getRuntimeBroker();
        require(broker.getCredentialKeyId(),
                "Runtime Broker credential key ID");
        require(broker.getCredentialKey(),
                "Runtime Broker credential key");
        return AesGcmSecretProtector.fromBase64(
                broker.getCredentialKeyId(), broker.getCredentialKey(),
                broker.getPreviousCredentialKeys());
    }

    @Bean
    @ConditionalOnProperty(prefix = "qwen.managed-agent.runtime-broker",
            name = "enabled", havingValue = "true")
    public RuntimeBindingRepository runtimeBindingRepository(
            @Qualifier("managedAgentDataSource") DataSource dataSource, SecretProtector secretProtector,
            @Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
            ObjectProvider<ToolPublicationObjectStore> objects,
            ObjectProvider<ManagedAgentSettings> settings) {
        // Same bundle construction as JdbcManagedSessionStore: without session-resource
        // settings the bundle stays null and CSI admission keeps its fail-closed behavior.
        //
        // 日本語
        // JdbcManagedSessionStore と同じ方法でバンドルを作成する。Session リソースの
        // 設定がなければ null のままとし、CSI の受け入れは従来どおり安全を確認できない場合に拒否する。
        // 【補足】ObjectProvider は「その Bean があれば取得し、無ければ null」を許す遅延取得の仕組み。
        // getIfAvailable() は Bean が存在しない場合に例外ではなく null を返す。
        var sessionResourceSettings = settings.getIfAvailable();
        return new JdbcRuntimeBindingRepository(dataSource, secretProtector,
                sessionResourceSettings == null ? null
                        : new JdbcJournalPacks(
                                jdbc, objects.getIfAvailable(), sessionResourceSettings));
    }

    @Bean
    @ConditionalOnProperty(prefix = "qwen.managed-agent.runtime-broker",
            name = "enabled", havingValue = "true")
    public RuntimeSessionRepository runtimeSessionRepository(
            @Qualifier("managedAgentDataSource") DataSource dataSource) {
        return new JdbcRuntimeSessionRepository(dataSource);
    }

    @Bean
    @ConditionalOnProperty(prefix = "qwen.managed-agent.runtime-broker",
            name = "enabled", havingValue = "true")
    public ToolExecutionRepository toolExecutionRepository(
            @Qualifier("managedAgentDataSource") DataSource dataSource, RuntimeBindingRepository bindings) {
        // 【補足】bindings が JDBC 実装のときだけ渡す（パターンマッチング instanceof）。
        // テスト等で別実装に差し替えられている場合は null を渡し、連携機能を使わない。
        return new JdbcToolExecutionRepository(dataSource,
                bindings instanceof JdbcRuntimeBindingRepository original ? original : null);
    }

    @Bean(destroyMethod = "close")
    @ConditionalOnProperty(prefix = "qwen.managed-agent.runtime-broker",
            name = "enabled", havingValue = "true")
    public EmbeddedRuntimeBroker embeddedRuntimeBroker(
            AgentStateStore store, ManagedAgentProperties properties,
            RuntimeBindingRepository bindingRepository,
            RuntimeSessionRepository sessionRepository,
            ToolExecutionRepository executionRepository,
            JdbcWorkspaceExecutionStore workspaceExecutionStore,
            ObjectProvider<ToolPublicationStore> publications,
            ObjectProvider<ToolPublicationDataStore> publicationData,
            @Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
            @Qualifier("managedAgentTransactionManager") PlatformTransactionManager manager,
            SshWorkspaceService ssh,
            ManagedExtensionPackageService extensions,
            ManagedExtensionCommandVerifier extensionCommands) {
        // 【補足】Broker 本体を作り、拡張機能パッケージの管理と拡張コマンドの検証器を後から設定する。
        // destroyMethod = "close" により、アプリ終了時に Broker（とその内部サービス）を閉じる。
        var broker = new EmbeddedRuntimeBroker(store, properties,
                bindingRepository, sessionRepository, executionRepository,
                workspaceExecutionStore, publications.getIfAvailable(),
                publicationData.getIfAvailable(), jdbc, manager, ssh);
        broker.configureExtensions(extensions);
        broker.service().configureExtensionCommandVerifier(extensionCommands);
        return broker;
    }

    // The child result relay and the close cascade probe bindings across
    // this Broker: it must be a bean, but its lifecycle stays with the
    // owning EmbeddedRuntimeBroker — destroyMethod "" keeps Spring from
    // closing the same service a second time.
    //
    // 日本語
    // 子の結果の中継とクローズの連鎖処理がこの Broker を介して紐付けを
    // 調べるため、Bean として公開する。ライフサイクルは所有者の
    // EmbeddedRuntimeBroker が管理し、destroyMethod を
    // "" にして Spring が同じサービスをもう一度閉じるのを防ぐ。
    @Bean(destroyMethod = "")
    @ConditionalOnProperty(prefix = "qwen.managed-agent.runtime-broker",
            name = "enabled", havingValue = "true")
    public RuntimeBrokerService runtimeBrokerService(
            EmbeddedRuntimeBroker broker) {
        return broker.service();
    }

    // The terminal capability hint must resolve placement through the same
    // authority the Broker uses. Expose the resolver the Broker already built
    // (null when there is no workspace execution store) so the ObjectProvider
    // in ManagedAgentService finds it instead of always yielding null and
    // pinning capabilities.terminal to false.
    //
    // 日本語
    // 端末機能のヒントは、Broker と同じ判断元を使って配置を解決する必要がある。
    // Broker が構築済みのリゾルバー（ワークスペース実行ストアがなければ
    // null）を公開し、ManagedAgentService の ObjectProvider
    // から取得できるようにする。これがなければ常に null が返り、
    // capabilities.terminal が false に固定されてしまう。
    @Bean
    @ConditionalOnProperty(prefix = "qwen.managed-agent.runtime-broker",
            name = "enabled", havingValue = "true")
    public WorkspaceRuntimeResolver workspaceRuntimeResolver(
            EmbeddedRuntimeBroker broker) {
        return broker.workspaceRuntimeResolver();
    }

    // 【補足】RuntimeWarmer の既定実装（無名クラス）。isEnabled() が false で、warm / drain は
    // 何もせず即完了した CompletableFuture を返す。別の実装 Bean があればそちらが使われる。
    @Bean
    @ConditionalOnMissingBean(RuntimeWarmer.class)
    public RuntimeWarmer runtimeWarmer() {
        return new RuntimeWarmer() {
            @Override
            public boolean isEnabled() {
                return false;
            }

            @Override
            public CompletableFuture<Void> warm(String sessionId) {
                return CompletableFuture.completedFuture(null);
            }

            @Override
            public CompletableFuture<Void> drain(String sessionId) {
                return CompletableFuture.completedFuture(null);
            }
        };
    }

    private static void require(String value, String name) {
        if (StringUtils.isBlank(value)) {
            throw new IllegalStateException(name + " is required");
        }
    }
}
