package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.adapters.artifact.AliyunObjectStoreClient;
import com.alibaba.qwen.code.managedagent.adapters.artifact.AliyunToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.contracts.security.WriterCredentialPolicy;
import com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessRules;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionStore;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationCollector;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationDataStore;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRepository;
import com.aliyun.oss.OSS;
import com.aliyun.oss.model.AccessControlList;
import com.aliyun.oss.model.CannedAccessControlList;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.springframework.beans.factory.config.BeanFactoryPostProcessor;
import org.springframework.beans.factory.support.AbstractBeanDefinition;
import org.springframework.boot.autoconfigure.AutoConfiguration;
import org.springframework.boot.autoconfigure.AutoConfigurations;
import org.springframework.boot.context.annotation.ImportCandidates;
import org.springframework.boot.context.properties.EnableConfigurationProperties;
import org.springframework.boot.task.ThreadPoolTaskSchedulerBuilder;
import org.springframework.boot.test.context.TestConfiguration;
import org.springframework.boot.test.context.runner.ApplicationContextRunner;
import org.springframework.context.annotation.Bean;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.transaction.PlatformTransactionManager;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

// 【補足】このファイルの役割: ツール公開（tool publication）用オブジェクトストレージの Spring 構成を検証するテスト。
// ツール公開は、ツール実行で生成されたファイル等をオブジェクトストレージ（既定は Aliyun OSS）に保存して
// 公開する仕組み。主な構成クラス:
//   - AliyunToolPublicationStorageAutoConfiguration: 既定アダプタ（OSS クライアントと ToolPublicationObjectStore を作る自動構成）
//   - ToolPublicationConfiguration: 容量上限・タイムアウトなど共通設定と ToolPublicationDataStore / Collector を作る
// 検証観点: 自動構成として発見されること、無効時は何も作らないこと、アプリ独自のストアで OSS を置き換えられること、
// 必須設定の不足で起動失敗すること、OSS クライアントのライフサイクル（終了時に shutdown）を自分で管理すること。
class ToolPublicationStorageConfigurationTest {
    private static final String PREFIX = "qwen.managed-agent.tool-publication.";
    private static final String STORAGE_ENABLED = "qwen.managed-agent.object-storage.enabled";

    // 【補足】共通の ApplicationContextRunner。DB・セッションストア・ランタイムのリポジトリなど外部依存はモックにし、
    // ツール公開の共通必須設定（サービス URL、各種バイト上限、並列数、タイムアウト）をあらかじめ埋めておく。
    // 各テストはここに enabled 系のプロパティや独自 Bean を追加して挙動の差を確認する。
    private final ApplicationContextRunner runner = new ApplicationContextRunner()
            .withConfiguration(AutoConfigurations.of(AliyunToolPublicationStorageAutoConfiguration.class))
            .withUserConfiguration(PropertiesConfiguration.class, ToolPublicationConfiguration.class)
            .withBean("managedJdbcTemplate", JdbcTemplate.class, () -> mock(JdbcTemplate.class))
            .withBean("managedAgentTransactionManager", PlatformTransactionManager.class, () -> mock(PlatformTransactionManager.class))
            .withBean(JdbcManagedSessionStore.class, () -> mock(JdbcManagedSessionStore.class))
            .withBean(HarnessRules.class, SdkHarnessRules::new)
            .withBean(WriterCredentialPolicy.class, WriterCredentialPolicy::unbound)
            .withBean(ToolExecutionRepository.class, () -> mock(ToolExecutionRepository.class))
            .withBean(RuntimeBindingRepository.class, () -> mock(RuntimeBindingRepository.class))
            .withBean(ThreadPoolTaskSchedulerBuilder.class, ThreadPoolTaskSchedulerBuilder::new)
            .withPropertyValues(PREFIX + "service-base-url=https://test.invalid",
                    PREFIX + "execution-bytes=1048576", PREFIX + "session-bytes=1073741824",
                    PREFIX + "tenant-bytes=1073741824", PREFIX + "active-captures=4",
                    PREFIX + "entry-concurrency=4", PREFIX + "operation-timeout=10s",
                    PREFIX + "claim-timeout=5s", PREFIX + "verification-bytes-per-second=1048576",
                    PREFIX + "max-verification-timeout=20m");

    // 【補足】既定アダプタが META-INF/spring/...AutoConfiguration.imports に登録され、Spring Boot に
    // 自動構成として発見されることを検証する（登録漏れだと本番で OSS アダプタが一切読み込まれない）。
    @Test
    void bootDiscoversTheDefaultAdapter() {
        assertThat(ImportCandidates.load(AutoConfiguration.class, getClass().getClassLoader()))
                .contains(AliyunToolPublicationStorageAutoConfiguration.class.getName());
    }

    // 【補足】object-storage が無効（既定）のときは OSS クライアントもストアも作られないことを検証する。
    @Test
    void disabledStorageDoesNotCreateStorage() {
        runner.run(context -> assertThat(context).hasNotFailed().doesNotHaveBean(OSS.class)
                .doesNotHaveBean(ToolPublicationObjectStore.class).doesNotHaveBean(ToolPublicationDataStore.class));
    }

    // 【補足】ストレージだけ有効でツール公開自体は無効な場合（他用途の汎用ストレージとして使う）、
    // 公開用の共通設定が無くても ObjectStore は作れ、公開用の DataStore は作られないことを検証する。
    // 手法: BeanFactoryPostProcessor で "toolPublicationOss" Bean の生成関数（InstanceSupplier）を差し替え、
    // 本物の OSS へ接続せずモック OSS を包んだクライアントを注入する。バケット ACL は Private を返すようにし
    // （AliyunToolPublicationObjectStore は Private 以外のバケットを拒否するため）、
    // コンテキスト終了時に client.shutdown() が呼ばれたことも確認する。
    @Test
    void genericStorageDoesNotRequirePublicationConfiguration() {
        var client = mock(OSS.class);
        var managedClient = new AliyunObjectStoreClient(client);
        var acl = new AccessControlList();
        acl.setCannedACL(CannedAccessControlList.Private);
        when(client.getBucketAcl("private-test-bucket")).thenReturn(acl);
        new ApplicationContextRunner()
                .withConfiguration(AutoConfigurations.of(AliyunToolPublicationStorageAutoConfiguration.class))
                .withUserConfiguration(PropertiesConfiguration.class)
                .withPropertyValues(STORAGE_ENABLED + "=true", PREFIX + "oss-bucket=private-test-bucket")
                .withBean(BeanFactoryPostProcessor.class, () -> beanFactory ->
                        ((AbstractBeanDefinition) beanFactory.getBeanDefinition("toolPublicationOss"))
                                .setInstanceSupplier(() -> managedClient))
                .run(context -> assertThat(context).hasNotFailed()
                        .hasSingleBean(ToolPublicationObjectStore.class)
                        .doesNotHaveBean(ToolPublicationDataStore.class));
        verify(client).shutdown();
    }

    // 【補足】アプリ側が独自の ToolPublicationObjectStore Bean を定義すると、既定の OSS アダプタは丸ごと退き
    // （自動構成クラス自体が登録されない）、OSS 設定が無くても起動できることを検証する。
    // さらに DataStore と Collector の内部フィールド "objects" がその独自ストアを参照していることを
    // ReflectionTestUtils（private フィールドを読むテスト用ユーティリティ）で確認する。
    @Test
    void anApplicationStoreReplacesOssWithoutAnyOssSettings() {
        runner.withUserConfiguration(CustomStorageConfiguration.class)
                .withPropertyValues(STORAGE_ENABLED + "=true", PREFIX + "enabled=true")
                .run(context -> {
                    assertThat(context).hasNotFailed().hasSingleBean(ToolPublicationObjectStore.class)
                            .doesNotHaveBean(OSS.class).doesNotHaveBean(AliyunToolPublicationStorageAutoConfiguration.class);
                    var objects = context.getBean("alternativeStorage", ToolPublicationObjectStore.class);
                    assertThat(ReflectionTestUtils.getField(context.getBean(ToolPublicationDataStore.class), "objects"))
                            .isSameAs(objects);
                    assertThat(ReflectionTestUtils.getField(context.getBean(ToolPublicationCollector.class), "objects"))
                            .isSameAs(objects);
                });
    }

    // 【補足】独自ストアを使っても、ストレージ非依存の共通設定（サービス URL・実行あたりのバイト上限・タイムアウト）は
    // 必須であることを検証する。@CsvSource の各行は「空にする設定キー, 期待するエラーメッセージの一部」。
    @ParameterizedTest
    @CsvSource({"service-base-url,service URL", "execution-bytes,execution byte capacity",
            "operation-timeout,deadlines are required"})
    void aCustomStoreStillRequiresCommonPublicationSettings(String missing, String failure) {
        runner.withUserConfiguration(CustomStorageConfiguration.class)
                .withPropertyValues(PREFIX + "enabled=true", PREFIX + missing + "=")
                .run(context -> assertThat(context).hasFailed().getFailure().hasStackTraceContaining(failure));
    }

    // 【補足】独自ストアが無く既定アダプタを使う場合は、OSS の endpoint 等の設定が必須であることを検証する。
    @Test
    void theDefaultAdapterStillRequiresOssConfiguration() {
        runner.withPropertyValues(STORAGE_ENABLED + "=true", PREFIX + "enabled=true")
                .run(context -> assertThat(context).hasFailed()
                        .getFailure().hasRootCauseInstanceOf(IllegalStateException.class)
                        .hasStackTraceContaining("OSS endpoint"));
    }

    // 【補足】既定アダプタは自前の OSS クライアント（AliyunObjectStoreClient 型の "toolPublicationOss"）を持ち、
    // アプリ側に無関係な OSS Bean（unrelatedOss）があってもそれを横取りしない・型 OSS の Bean として公開しないこと、
    // そしてコンテキスト終了時に自分のクライアントを shutdown することを検証する。
    @Test
    void theDefaultAdapterOwnsAndClosesItsOssClient() {
        var client = mock(OSS.class);
        var managedClient = new AliyunObjectStoreClient(client);
        var acl = new AccessControlList();
        acl.setCannedACL(CannedAccessControlList.Private);
        when(client.getBucketAcl("private-test-bucket")).thenReturn(acl);
        runner.withPropertyValues(STORAGE_ENABLED + "=true", PREFIX + "enabled=true",
                        PREFIX + "oss-bucket=private-test-bucket")
                .withBean("unrelatedOss", OSS.class, () -> mock(OSS.class))
                .withBean(BeanFactoryPostProcessor.class, () -> beanFactory ->
                        ((AbstractBeanDefinition) beanFactory.getBeanDefinition("toolPublicationOss"))
                                .setInstanceSupplier(() -> managedClient))
                .run(context -> {
                    assertThat(context).hasNotFailed().hasSingleBean(ToolPublicationObjectStore.class);
                    assertThat(context.getBeansOfType(OSS.class)).containsOnlyKeys("unrelatedOss");
                    assertThat(context.getBean("toolPublicationOss", AliyunObjectStoreClient.class))
                            .isSameAs(managedClient);
                    assertThat(context.getBean(ToolPublicationObjectStore.class))
                            .isInstanceOf(AliyunToolPublicationObjectStore.class);
                });
        verify(client).shutdown();
    }

    // 【補足】ManagedAgentProperties をバインドさせるためだけのテスト用設定。
    @TestConfiguration(proxyBeanMethods = false)
    @EnableConfigurationProperties(ManagedAgentProperties.class)
    static class PropertiesConfiguration {}

    // 【補足】「アプリが独自のオブジェクトストアを提供する」状況を再現する設定。モックの ToolPublicationObjectStore を登録する。
    @TestConfiguration(proxyBeanMethods = false)
    static class CustomStorageConfiguration {
        @Bean
        ToolPublicationObjectStore alternativeStorage() {
            return mock(ToolPublicationObjectStore.class);
        }
    }
}
