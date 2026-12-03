package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.contracts.event.JournalEventTransport;
import com.alibaba.qwen.code.managedagent.contracts.security.WriterCredentialPolicy;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionQueryStore;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessRules;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.aop.support.AopUtils;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.runner.ApplicationContextRunner;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.context.annotation.Import;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.lang.Nullable;
import org.springframework.test.util.AopTestUtils;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.annotation.EnableTransactionManagement;

import javax.sql.DataSource;

import java.util.Arrays;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.mock;

// 【補足】このファイルの役割: JdbcManagedSessionStore（セッションのジャーナル書き込みを担う JDBC ストア）が
// Spring の DI（依存性注入）で正しく組み立てられるかを検証する「配線（wiring）テスト」。
// 2 通りの組み立て方を同じ条件で比べる:
// - Imported: @Import でクラスを直接 Bean 登録し、Spring に @Autowired コンストラクタを選ばせる方法
// - Factory : @Bean メソッドで new JdbcManagedSessionStore(...) を明示的に呼ぶ方法
// 確認点: 必須依存が欠けると起動失敗すること、任意依存（@Nullable）は内部の担当コンポーネント
// （lifecycleAuthorization / fencing / resourceReads / commits など）に正しく届くこと、
// @Transactional 用の AOP プロキシが付くこと。DB には接続しないので DataSource は Mockito のモックで足りる。
class ManagedSessionStoreWiringTest {
    private final DataSource source = mock(DataSource.class);

    // 【補足】ApplicationContextRunner は Spring Boot のテスト用ユーティリティで、小さな ApplicationContext を
    // その場で起動して検証できる。missing に "records"/"actions"/"rules"/"credentials" を渡すと、
    // その必須依存だけ Bean 登録を省き、起動失敗を再現できる。
    private ApplicationContextRunner runner(boolean factory, String missing) {
        var runner = new ApplicationContextRunner()
                .withUserConfiguration(Transactions.class, factory ? Factory.class : Imported.class)
                .withBean("managedJdbcTemplate", JdbcTemplate.class, () -> new JdbcTemplate(source));
        if (!missing.equals("records")) {
            runner = runner.withBean(JdbcManagedExtensionRecordStore.class, () -> mock(JdbcManagedExtensionRecordStore.class));
        }
        if (!missing.equals("actions")) {
            runner = runner.withBean(JdbcManagedActionStore.class, () -> mock(JdbcManagedActionStore.class));
        }
        if (!missing.equals("rules")) {
            runner = runner.withBean(HarnessRules.class, () -> mock(HarnessRules.class));
        }
        if (!missing.equals("credentials")) {
            runner = runner.withBean(WriterCredentialPolicy.class, WriterCredentialPolicy::unbound);
        }
        return runner;
    }

    // 【補足】両方式とも起動に成功し、ストアが AOP プロキシ（トランザクション境界を張るラッパー）になっていること。
    // プロキシの中の本体（getUltimateTargetObject）を取り出し、必須依存は渡した Bean と同一、任意依存は未登録なので null であることを
    // リフレクションで確認する。
    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void springAndFactoryConstructionKeepRequiredDependenciesAndTransactionProxy(boolean factory) {
        runner(factory, "").run(context -> {
            assertThat(context).hasNotFailed();
            var store = context.getBean(JdbcManagedSessionStore.class);
            assertThat(AopUtils.isAopProxy(store)).isTrue();
            Object target = AopTestUtils.getUltimateTargetObject(store);
            assertThat(field(target, "lifecycleAuthorization", "harnessRules")).isSameAs(context.getBean(HarnessRules.class));
            assertThat(field(target, "fencing", "credentials")).isSameAs(context.getBean(WriterCredentialPolicy.class));
            assertThat(field(target, "lifecycleAuthorization", "lifecycleExecution")).isNull();
            assertThat(field(target, "lifecycleAuthorization", "lifecycleSessions")).isNull();
            assertThat(field(target, "resourceReads", "publicationObjects")).isNull();
            assertThat(field(target, "commits", "toolResults")).isNull();
            assertThat(field(target, "commits", "journalEventTransport")).isNull();
        });
    }

    // 【補足】任意依存（ツール結果の公開オブジェクトストア、ツール結果ストア、イベント転送）を登録すると、
    // それぞれを使う内部コンポーネントのフィールドにちゃんと届くことを確認する。
    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void optionalDependenciesReachTheirOwners(boolean factory) {
        var objects = mock(ToolPublicationObjectStore.class);
        var results = mock(JdbcManagedToolResultStore.class);
        var transport = mock(JournalEventTransport.class);
        runner(factory, "")
                .withBean(ToolPublicationObjectStore.class, () -> objects)
                .withBean(JdbcManagedToolResultStore.class, () -> results)
                .withBean(JournalEventTransport.class, () -> transport)
                .run(context -> {
                    assertThat(context).hasNotFailed();
                    Object target = AopTestUtils.getUltimateTargetObject(context.getBean(JdbcManagedSessionStore.class));
                    assertThat(field(target, "resourceReads", "publicationObjects")).isSameAs(objects);
                    assertThat(field(target, "commits", "toolResults")).isSameAs(results);
                    assertThat(field(target, "commits", "journalEventTransport")).isSameAs(transport);
                });
    }

    // 【補足】必須依存のどれか 1 つでも欠けたら、両方式ともコンテキスト起動が失敗すること
    // （null のまま動き出して実行時に NPE になるのを防ぐ）。
    @ParameterizedTest
    @ValueSource(strings = {"records", "actions", "rules", "credentials"})
    void requiredDependenciesStillFailStartup(String missing) {
        for (boolean factory : new boolean[] {false, true}) {
            runner(factory, missing).run(context -> assertThat(context).hasFailed());
        }
    }

    // 【補足】present はビットフラグ（bit0 = 実行ストア、bit1 = セッション照会ストア）。0〜3 の全組み合わせで、
    // 両方そろったとき（present == 3）だけライフサイクル認可に渡され、片方だけなら両方 null になることを確認する。
    // 片方だけ設定された中途半端な状態で動かさないための仕様。
    @ParameterizedTest
    @ValueSource(ints = {0, 1, 2, 3})
    void lifecycleDependenciesAreEnabledOnlyAsAPair(int present) {
        for (boolean factory : new boolean[] {false, true}) {
            var runner = runner(factory, "");
            var execution = mock(JdbcWorkspaceExecutionStore.class);
            var sessions = mock(SessionQueryStore.class);
            if ((present & 1) != 0) {
                runner = runner.withBean(JdbcWorkspaceExecutionStore.class, () -> execution)
                        .withBean(com.alibaba.qwen.code.managedagent.contracts.workspace.WorktreeFiles.class,
                                () -> mock(com.alibaba.qwen.code.managedagent.contracts.workspace.WorktreeFiles.class));
            }
            if ((present & 2) != 0) {
                runner = runner.withBean(SessionQueryStore.class, () -> sessions);
            }
            runner.run(context -> {
                assertThat(context).hasNotFailed();
                Object target = AopTestUtils.getUltimateTargetObject(context.getBean(JdbcManagedSessionStore.class));
                assertThat(field(target, "lifecycleAuthorization", "lifecycleExecution")).isSameAs(present == 3 ? execution : null);
                assertThat(field(target, "lifecycleAuthorization", "lifecycleSessions")).isSameAs(present == 3 ? sessions : null);
            });
        }
    }

    // 【補足】Spring を使わず JdbcTemplate だけで new した場合のデフォルト値を確認する（harnessRules は null、
    // 資格情報ポリシーは何でも通す unbound）。また、@Autowired が付いたメソッド（後からのセッター注入）が無く、
    // @Autowired コンストラクタがちょうど 1 つであること＝依存はコンストラクタでのみ受け取る設計を固定する。
    @Test
    void standaloneDefaultsRemainAndPostConstructionInjectionIsGone() {
        var store = new JdbcManagedSessionStore(new JdbcTemplate(source));
        assertThat(field(store, "lifecycleAuthorization", "harnessRules")).isNull();
        ((WriterCredentialPolicy) field(store, "fencing", "credentials")).require("tenant", "workspace", "session", "token");
        assertThat(Arrays.stream(JdbcManagedSessionStore.class.getDeclaredMethods()))
                .noneMatch(method -> method.isAnnotationPresent(Autowired.class));
        assertThat(Arrays.stream(JdbcManagedSessionStore.class.getDeclaredConstructors())
                .filter(constructor -> constructor.isAnnotationPresent(Autowired.class))).hasSize(1);
    }

    // 【補足】store.component.name という 2 段のプライベートフィールドをリフレクションで読むヘルパー。
    private static Object field(Object store, String component, String name) {
        return ReflectionTestUtils.getField(ReflectionTestUtils.getField(store, component), name);
    }

    // 【補足】テスト用のトランザクション設定。proxyTargetClass = true で CGLIB による
    // クラスベースのプロキシを使う（インターフェースではなく具象クラスとして getBean できるようにするため）。
    @Configuration(proxyBeanMethods = false)
    @EnableTransactionManagement(proxyTargetClass = true)
    static class Transactions {
        @Bean
        PlatformTransactionManager managedAgentTransactionManager(JdbcTemplate jdbc) {
            return new DataSourceTransactionManager(jdbc.getDataSource());
        }
    }

    // 【補足】@Import 方式。Spring がコンストラクタを選んで依存を注入する。
    @Configuration(proxyBeanMethods = false)
    @Import(JdbcManagedSessionStore.class)
    static class Imported { }

    // 【補足】@Bean ファクトリメソッド方式。@Nullable の引数は Bean が無ければ null が渡される。
    @Configuration(proxyBeanMethods = false)
    static class Factory {
        @Bean
        JdbcManagedSessionStore journal(JdbcTemplate jdbc, JdbcManagedExtensionRecordStore records, JdbcManagedActionStore actions,
                HarnessRules rules, WriterCredentialPolicy credentials,
                @Nullable JdbcWorkspaceExecutionStore execution, @Nullable SessionQueryStore sessions,
                @Nullable ToolPublicationObjectStore objects, @Nullable JdbcManagedToolResultStore results,
                @Nullable JournalEventTransport transport) {
            return new JdbcManagedSessionStore(jdbc, records, actions, rules, execution, sessions,
                    objects, results, transport, credentials, null);
        }
    }
}
