package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.event.CommittedEventPublisher;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ExtensionPackages;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorktreeFiles;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedAgentDefinitionStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedExtensionRecordStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionSkills;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedTaskEventStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.JdbcSessionWorktreeStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcWorkspaceLifecycleStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceProfileLifecycleVerifier;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.MethodSource;
import org.springframework.aop.framework.Advised;
import org.springframework.aop.support.AopUtils;
import org.springframework.beans.factory.support.DefaultListableBeanFactory;
import org.springframework.boot.test.context.runner.ApplicationContextRunner;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.context.annotation.Lazy;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.test.util.AopTestUtils;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.annotation.EnableTransactionManagement;

import javax.sql.DataSource;

import java.time.Clock;
import java.util.Map;
import java.util.stream.Stream;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.mock;

// 【補足】このファイルの役割: 複数のテスト用 Spring 設定クラス（WorkspaceSessionCloseTest 等の内部 Configuration）が
// ManagedAgentStore を組み立てるとき、依存オブジェクト（collaborator）を正しく注入しているかを検証する配線テスト。
// ApplicationContextRunner は Spring Boot のテスト補助で、軽量なアプリケーションコンテキストを
// その場で起動して Bean の構成を確認できる（@SpringBootTest よりはるかに速い）。
// 検証の観点:
// 1. 循環参照を禁止（setAllowCircularReferences(false)）しても起動に失敗しないこと。
// 2. ManagedAgentStore が AOP プロキシ（@Transactional を効かせるためのラッパー）になっていること。
// 3. プロキシの中の実体が、コンテキスト上の各 Bean と同一インスタンスを保持していること。
// 4. configRecords（拡張レコードストア）は @Lazy の遅延プロキシ経由で参照され、生成時点では
//    まだ実体化されていない（containsSingleton が false）こと。ストア同士が相互に参照し合うため、
//    遅延解決にしないと循環参照で起動できない。
class ManagedAgentStoreFactoryWiringTest {
    static Stream<Class<?>> factoryConfigurations() {
        return Stream.of(WorkspaceSessionCloseTest.Configuration.class,
                WorkspaceSessionRetentionTest.Configuration.class, ManagedActionsTest.Configuration.class);
    }

    // 【補足】@ParameterizedTest + @MethodSource で、上の factoryConfigurations() が返す各設定クラスごとに
    // 同じ検証を繰り返す（JUnit 5 のパラメータ化テスト）。DataSource はモックなので実 DB 接続は発生しない。
    @ParameterizedTest
    @MethodSource("factoryConfigurations")
    void springFactoriesKeepTheirCollaboratorsAndLazyTransactionProxy(Class<?> factory) {
        var source = mock(DataSource.class);
        new ApplicationContextRunner()
                .withInitializer(context -> ((DefaultListableBeanFactory) context.getBeanFactory())
                        .setAllowCircularReferences(false))
                .withUserConfiguration(TransactionConfiguration.class, factory)
                .withBean(DataSource.class, () -> source)
                .withBean("managedJdbcTemplate", JdbcTemplate.class, () -> new JdbcTemplate(source))
                .withBean("managedAgentObjectMapper", ObjectMapper.class, ObjectMapper::new)
                .withBean("managedAgentClock", Clock.class, Clock::systemUTC)
                .withBean(ManagedAgentSettings.class, ManagedAgentProperties::new)
                .withBean(CommittedEventPublisher.class, () -> events -> {})
                .withBean(JdbcManagedWorkspaceRegistry.class, () -> mock(JdbcManagedWorkspaceRegistry.class))
                .withBean(WorktreeFiles.class, () -> mock(WorktreeFiles.class))
                .withBean(JdbcManagedSessionSkills.class, () -> mock(JdbcManagedSessionSkills.class))
                .withBean(ExtensionPackages.class, () -> mock(ExtensionPackages.class))
                .withBean(JdbcWorkspaceLifecycleStore.class, () -> mock(JdbcWorkspaceLifecycleStore.class))
                .withBean(WorkspaceProfileLifecycleVerifier.class, () -> mock(WorkspaceProfileLifecycleVerifier.class))
                .withBean(JdbcManagedAgentDefinitionStore.class, () -> mock(JdbcManagedAgentDefinitionStore.class))
                .withBean(JdbcSessionWorktreeStore.class, () -> mock(JdbcSessionWorktreeStore.class))
                .run(context -> {
                    assertThat(context).hasNotFailed();
                    var store = context.getBean(ManagedAgentStore.class);
                    assertThat(AopUtils.isAopProxy(store)).isTrue();
                    Object target = AopTestUtils.getUltimateTargetObject(store);
                    Map.of("worktreeFiles", WorktreeFiles.class,
                            "creationSkills", JdbcManagedSessionSkills.class,
                            "extensionPackages", ExtensionPackages.class,
                            "lifecycle", JdbcWorkspaceLifecycleStore.class,
                            "definitions", JdbcManagedAgentDefinitionStore.class,
                            "sessionWorktrees", JdbcSessionWorktreeStore.class)
                            .forEach((field, type) -> assertThat(com.alibaba.qwen.code.managedagent.VerificationFixtures.agentStoreField(target, field))
                                    .as(field).isSameAs(context.getBean(type)));
                    var records = (Advised) com.alibaba.qwen.code.managedagent.VerificationFixtures.agentStoreField(target, "configRecords");
                    assertThat(records).isNotNull();
                    assertThat(context.getBeanFactory().containsSingleton("factoryRecordStore")).isFalse();
                    Object resolved = records.getTargetSource().getTarget();
                    assertThat(resolved).isSameAs(context.getBean(JdbcManagedExtensionRecordStore.class));
                    assertThat(ReflectionTestUtils.getField(resolved, "sessions")).isSameAs(store);
                });
    }

    // 【補足】テスト用のトランザクション設定。proxyTargetClass = true でインターフェースではなく
    // クラスを継承した CGLIB プロキシを作らせる（ManagedAgentStore をクラス型のまま getBean できるようにするため）。
    // factoryRecordStore は @Lazy なので、最初に実際のメソッド呼び出しが起きるまで生成されない。
    @Configuration(proxyBeanMethods = false)
    @EnableTransactionManagement(proxyTargetClass = true)
    static class TransactionConfiguration {
        @Bean
        PlatformTransactionManager managedAgentTransactionManager(JdbcTemplate jdbc) {
            return new DataSourceTransactionManager(jdbc.getDataSource());
        }

        @Bean
        @Lazy
        JdbcManagedExtensionRecordStore factoryRecordStore(JdbcTemplate jdbc, AgentStateStore sessions) {
            return new JdbcManagedExtensionRecordStore(jdbc, sessions, new JdbcManagedTaskEventStore(jdbc));
        }
    }
}
