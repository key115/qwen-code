package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.event.CommittedEventPublisher;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ExtensionPackages;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorktreeFiles;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessRules;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.aop.framework.Advised;
import org.springframework.aop.support.AopUtils;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.support.DefaultListableBeanFactory;
import org.springframework.boot.test.context.runner.ApplicationContextRunner;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.context.annotation.Import;
import org.springframework.context.annotation.Lazy;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.test.util.AopTestUtils;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.annotation.EnableTransactionManagement;

import javax.sql.DataSource;

import java.lang.reflect.Modifier;
import java.time.Clock;
import java.util.Arrays;
import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.mock;

// 【補足】このファイルの役割: ManagedAgentStore（セッション・ターン・イベントを DB に保存する中心的なストア）の
// Spring での組み立て（DI 配線）を検証するテスト。DB には接続せず、ApplicationContextRunner（Spring Boot の
// 軽量なコンテキスト起動ヘルパー）と Mockito のモックで依存 Bean を用意する。確認する点:
//   - 必須の協力オブジェクトが揃えば起動でき、@Transactional の AOP プロキシとして登録される
//   - 必須の協力オブジェクトが欠けたら起動に失敗する（別のコンストラクタに黙って切り替わらない）
//   - 循環参照を禁止（setAllowCircularReferences(false)）しても、@Lazy の逆参照で循環を解決できる
//   - 依存フィールドはすべて final で、setter/フィールドインジェクションが無い（コンストラクタインジェクションのみ）
class ManagedAgentStoreWiringTest {
    // 【補足】テスト用コンテキストの組み立て。missing に名前を渡すと、その協力オブジェクトだけ登録しない。
    private ApplicationContextRunner runner(String missing) {
        ApplicationContextRunner runner = new ApplicationContextRunner()
                .withInitializer(context -> ((DefaultListableBeanFactory) context.getBeanFactory())
                        .setAllowCircularReferences(false))
                .withUserConfiguration(StoreConfiguration.class)
                .withBean("managedJdbcTemplate", JdbcTemplate.class, () -> new JdbcTemplate(mock(DataSource.class)))
                .withBean("managedAgentObjectMapper", ObjectMapper.class, ObjectMapper::new)
                .withBean("managedAgentClock", Clock.class, Clock::systemUTC)
                .withBean(CommittedEventPublisher.class, () -> events -> {})
                .withBean(JdbcManagedWorkspaceRegistry.class, () -> mock(JdbcManagedWorkspaceRegistry.class))
                .withBean(ManagedAgentSettings.class, ManagedAgentProperties::new)
                .withBean(HarnessRules.class, () -> mock(HarnessRules.class));
        if (!"worktreeFiles".equals(missing)) {
            runner = runner.withBean(WorktreeFiles.class, () -> mock(WorktreeFiles.class));
        }
        if (!"creationSkills".equals(missing)) {
            runner = runner.withBean(JdbcManagedSessionSkills.class, () -> mock(JdbcManagedSessionSkills.class));
        }
        if (!"extensionPackages".equals(missing)) {
            runner = runner.withBean(ExtensionPackages.class, () -> mock(ExtensionPackages.class));
        }
        if (!"modelConfigs".equals(missing)) {
            runner = runner.withBean(ManagedSessionModelConfigs.class, () -> mock(ManagedSessionModelConfigs.class));
        }
        return runner;
    }

    // 【補足】全部揃った状態で起動し、プロキシの中身（実体）の各フィールドにコンテキストの Bean が注入されていること、
    // 任意の協力オブジェクト（lifecycle 等）は null のままでもよいこと、configRecords は遅延解決用のプロキシであることを確認する。
    // 「standalone constructor」はテスト等で使う簡易コンストラクタで、Spring がそちらを選んでしまうと注入が抜けるため。
    @Test
    void optionalCollaboratorsCanBeAbsentWithoutSelectingTheStandaloneConstructor() {
        runner("").run(context -> {
            assertThat(context).hasNotFailed();
            var store = context.getBean(ManagedAgentStore.class);
            assertThat(AopUtils.isAopProxy(store)).isTrue();
            Object target = AopTestUtils.getUltimateTargetObject(store);
            assertThat(com.alibaba.qwen.code.managedagent.VerificationFixtures.agentStoreField(target, "creationSkills"))
                    .isSameAs(context.getBean(JdbcManagedSessionSkills.class));
            assertThat(com.alibaba.qwen.code.managedagent.VerificationFixtures.agentStoreField(target, "worktreeFiles"))
                    .isSameAs(context.getBean(WorktreeFiles.class));
            assertThat(com.alibaba.qwen.code.managedagent.VerificationFixtures.agentStoreField(target, "extensionPackages"))
                    .isSameAs(context.getBean(ExtensionPackages.class));
            assertThat(com.alibaba.qwen.code.managedagent.VerificationFixtures.agentStoreField(target, "modelConfigs"))
                    .isSameAs(context.getBean(ManagedSessionModelConfigs.class));
            for (String name : List.of("lifecycle", "definitions", "sessionWorktrees")) {
                assertThat(com.alibaba.qwen.code.managedagent.VerificationFixtures.agentStoreField(target, name)).as(name).isNull();
            }
            assertThat(AopUtils.isAopProxy(com.alibaba.qwen.code.managedagent.VerificationFixtures.agentStoreField(target, "configRecords"))).isTrue();
        });
    }

    // 【補足】必須の 4 つのうち 1 つを欠かすと、起動が "No qualifying bean of type <その型>" で失敗することを確認する。
    // 欠けたまま起動できてしまうと、本番で機能が黙って無効になる。
    @ParameterizedTest
    @ValueSource(strings = {"worktreeFiles", "creationSkills", "extensionPackages", "modelConfigs"})
    void missingRequiredCollaboratorsStillFailSpringStartup(String missing) {
        runner(missing).run(context -> {
            assertThat(context).hasFailed();
            assertThat(context.getStartupFailure()).hasStackTraceContaining("No qualifying bean of type");
            String type = switch (missing) {
                case "worktreeFiles" -> WorktreeFiles.class.getName();
                case "creationSkills" -> JdbcManagedSessionSkills.class.getName();
                case "modelConfigs" -> ManagedSessionModelConfigs.class.getName();
                default -> ExtensionPackages.class.getName();
            };
            assertThat(context.getStartupFailure()).hasStackTraceContaining(type);
        });
    }

    // 【補足】recordStore（拡張レコードストア）は ManagedAgentStore を逆参照する循環関係にある。@Lazy により
    // 起動時点では生成されず（containsSingleton が false）、初めて使うときに生成され、その逆参照 sessions が
    // 完成済みのトランザクションプロキシ（store）を指すことを確認する。生の実体を指すとトランザクションが効かない。
    @Test
    void lazyRecordStoreResolvesItsBackReferenceToTheCompletedTransactionProxy() {
        runner("").withUserConfiguration(RecordConfiguration.class).run(context -> {
            assertThat(context).hasNotFailed();
            var store = context.getBean(ManagedAgentStore.class);
            Object target = AopTestUtils.getUltimateTargetObject(store);
            var records = (Advised) com.alibaba.qwen.code.managedagent.VerificationFixtures.agentStoreField(target, "configRecords");
            assertThat(context.getBeanFactory().containsSingleton("recordStore")).isFalse();
            Object resolved = records.getTargetSource().getTarget();
            assertThat(context.getBeanFactory().containsSingleton("recordStore")).isTrue();
            assertThat(resolved).isSameAs(context.getBean(JdbcManagedExtensionRecordStore.class));
            assertThat(ReflectionTestUtils.getField(resolved, "sessions")).isSameAs(store);
            assertThat(AopUtils.isAopProxy(store)).isTrue();
        });
    }

    // 【補足】リフレクションで構造を検査する: 依存フィールドがすべて final で @Autowired が付いていないこと、
    // 旧来の setter 系メソッド（configureWorktreeFiles 等）が残っていないこと、@Autowired コンストラクタがちょうど 1 つであること。
    // 生成後に依存が差し替えられる余地をなくし、注入漏れを起動時に必ず検出するための構造的な保証。
    @Test
    void dependencyReferencesAreFinalAndHaveNoPostConstructionInjection() throws Exception {
        var store = new ManagedAgentStore(new JdbcTemplate(mock(DataSource.class)), new ObjectMapper(),
                Clock.systemUTC(), events -> {}, mock(JdbcManagedWorkspaceRegistry.class),
                new ManagedAgentProperties(), mock(HarnessRules.class));
        for (String name : List.of("worktreeFiles", "creationSkills", "extensionPackages", "lifecycle",
                "definitions", "sessionWorktrees", "configRecords", "modelConfigs")) {
            for (Object owner : com.alibaba.qwen.code.managedagent.VerificationFixtures.agentStoreOwners(store, name)) {
                var field = owner.getClass().getDeclaredField(name);
                assertThat(Modifier.isFinal(field.getModifiers())).as(name).isTrue();
                assertThat(field.isAnnotationPresent(Autowired.class)).as(name).isFalse();
            }
        }
        assertThat(Arrays.stream(ManagedAgentStore.class.getDeclaredMethods())
                .filter(method -> method.isAnnotationPresent(Autowired.class))).isEmpty();
        assertThat(Arrays.stream(ManagedAgentStore.class.getDeclaredMethods()).map(java.lang.reflect.Method::getName))
                .doesNotContain("configureWorktreeFiles", "setWorkspaceLifecycleStore", "setManagedAgentDefinitionStore",
                        "setSessionWorktrees", "setExtensionPackages", "setManagedSessionSkills", "setJournalEventTransport");
        assertThat(Arrays.stream(ManagedAgentStore.class.getDeclaredConstructors())
                .filter(constructor -> constructor.isAnnotationPresent(Autowired.class))).hasSize(1);
    }

    // 【補足】StoreConfiguration: ManagedAgentStore を登録し、トランザクション管理（CGLIB によるクラスプロキシ）を有効にする。
    // RecordConfiguration: 循環参照を @Lazy で解く recordStore Bean を追加する（lazy テストでのみ使用）。
    @Configuration(proxyBeanMethods = false)
    @EnableTransactionManagement(proxyTargetClass = true)
    @Import(ManagedAgentStore.class)
    static class StoreConfiguration {
        @Bean
        PlatformTransactionManager managedAgentTransactionManager(JdbcTemplate jdbc) {
            return new DataSourceTransactionManager(jdbc.getDataSource());
        }
    }

    @Configuration(proxyBeanMethods = false)
    static class RecordConfiguration {
        @Bean
        @Lazy
        JdbcManagedExtensionRecordStore recordStore(JdbcTemplate jdbc, AgentStateStore sessions) {
            return new JdbcManagedExtensionRecordStore(jdbc, sessions, new JdbcManagedTaskEventStore(jdbc));
        }
    }
}
