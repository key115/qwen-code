package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.druid.pool.DruidDataSource;
import com.alibaba.qwen.code.managedagent.persistence.JdbcHostedCleanupDebtStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedAgentDefinitionStore;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.springframework.boot.autoconfigure.AutoConfigurations;
import org.springframework.boot.autoconfigure.jackson.JacksonAutoConfiguration;
import org.springframework.boot.autoconfigure.task.TaskSchedulingAutoConfiguration;
import org.springframework.boot.test.context.runner.ApplicationContextRunner;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;

import java.time.Clock;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

import static org.assertj.core.api.Assertions.assertThat;

// 【補足】このファイルの役割: managed-agent を「既存の業務アプリ（ホスト）に組み込む（embedding）」構成の
// 結合テスト。ManagedAgentConfiguration を、独自の DataSource・JdbcTemplate・トランザクション管理・Clock・
// ExecutorService を持つホスト（下の Host クラス）と同じ Spring コンテキストに載せたとき:
//   - managed-agent は専用 DB（qwen.managed-agent.datasource.url）と専用 Bean を使い、ホストの Bean を奪わない
//   - ホスト側の「型による注入」（@Autowired DataSource など）に managed-agent の Bean が割り込まない
//     （defaultCandidate=false: 型だけでの注入候補から外す Spring の指定）
//   - 危険な設定（非ループバックの平文 http）は起動時に拒否する
// ことを確認する。ApplicationContextRunner は、テストごとに小さな Spring コンテキストを起動して検査できる
// Spring Boot のテスト用ユーティリティ（サーバーは立てない）。
class ManagedAgentEmbeddingTest {
    // 【補足】Jackson とタスクスケジューリングの自動構成 + ManagedAgentConfiguration + ホスト構成を載せたランナー。
    private ApplicationContextRunner runner() {
        return new ApplicationContextRunner()
                .withConfiguration(AutoConfigurations.of(JacksonAutoConfiguration.class, TaskSchedulingAutoConfiguration.class))
                .withUserConfiguration(ManagedAgentConfiguration.class, Host.class);
    }

    // 【補足】Harness の URL が非ループバックの平文 http（192.0.2.1 はドキュメント用の予約アドレス）なら起動失敗にし、
    // しかも Harness コネクター Bean を作る前に止めることを確認する。BeanPostProcessor（Bean 生成後に呼ばれる
    // フック）で hostedHarnessConnector の生成回数を数え、0 回であることを見る。
    // 作ってから失敗すると、接続処理やスレッドが始動してしまう恐れがあるため。
    @Test
    void coreRejectsRemotePlaintextHarnessBeforeCreatingTheConnector() {
        var connectorsCreated = new java.util.concurrent.atomic.AtomicInteger();
        runner().withInitializer(context -> context.getBeanFactory().addBeanPostProcessor(
                new org.springframework.beans.factory.config.BeanPostProcessor() {
                    @Override
                    public Object postProcessAfterInitialization(Object bean, String name) {
                        if ("hostedHarnessConnector".equals(name)) {
                            connectorsCreated.incrementAndGet();
                        }
                        return bean;
                    }
                })).withPropertyValues("qwen.managed-agent.datasource.url=" + url(),
                        "qwen.managed-agent.harness.enabled=true",
                        "qwen.managed-agent.harness.base-url=http://192.0.2.1:9",
                        "qwen.managed-agent.harness.token=test-harness-token",
                        "qwen.managed-agent.harness.capability-digest=sha256:" + "a".repeat(64),
                        "qwen.managed-agent.session-store.enabled=true",
                        "qwen.managed-agent.session-store.base-url=https://callbacks.example.invalid",
                        // 【補足】セッションストアの URL は https なので問題なく、拒否理由は Harness の URL だけになる。
                        "qwen.managed-agent.session-store.binding-key=" + "k".repeat(32))
                .run(context -> {
                    assertThat(context).hasFailed();
                    assertThat(context.getStartupFailure()).hasStackTraceContaining(
                            "qwen.managed-agent.harness.base-url uses plaintext http on a non-loopback host");
                    assertThat(connectorsCreated).hasValue(0);
                });
    }

    // 【補足】組み込み構成でも、ツール公開サービスの URL が非ループバックの平文 http なら起動失敗にする。
    @Test
    void coreRejectsRemotePlaintextPublicationEndpoint() {
        runner().withPropertyValues("qwen.managed-agent.datasource.url=" + url(),
                        "qwen.managed-agent.tool-publication.enabled=true",
                        "qwen.managed-agent.tool-publication.service-base-url=http://192.0.2.1:8080")
                .run(context -> {
                    assertThat(context).hasFailed();
                    assertThat(context.getStartupFailure()).hasStackTraceContaining(
                            "qwen.managed-agent.tool-publication.service-base-url uses plaintext http");
                });
    }

    // 【補足】組み込みの基本形の確認:
    // 1. ホストが型で受け取る DataSource・JdbcTemplate・トランザクション管理・Clock はホスト自身の Bean のまま
    //    （ObjectMapper だけは managed-agent 専用のものと別インスタンス）
    // 2. managed-agent は専用の DB 接続プール（Druid）を持ち、スキーマ（ma_agent_definition）を作成済み
    // 3. 公開 API の @RestController は組み込み時には登録されない（ホストの URL 空間を汚さない）
    // 4. コンテキストを閉じると専用プールも閉じられる（接続リークしない）
    @Test
    void ownsDedicatedPoolAndLeavesUnqualifiedHostBeansAlone() {
        runner().withPropertyValues("qwen.managed-agent.datasource.url=" + url()).run(context -> {
            assertThat(context).hasNotFailed();
            assertThat(context.getBean(ManagedAgentService.class)).isNotNull();
            var host = context.getBean(HostDependencies.class);
            assertThat(host.source()).isSameAs(context.getBean("businessSource"));
            assertThat(host.jdbc()).isSameAs(context.getBean("businessJdbc"));
            assertThat(host.manager()).isSameAs(context.getBean("businessTransaction"));
            assertThat(host.mapper()).isNotSameAs(context.getBean("managedAgentObjectMapper"));
            assertThat(host.clock()).isSameAs(context.getBean("businessClock"));
            var managed = context.getBean("managedJdbcTemplate", JdbcTemplate.class);
            assertThat(managed.queryForObject("SELECT COUNT(*) FROM ma_agent_definition", Integer.class)).isZero();
            assertThat(context.getBeansWithAnnotation(org.springframework.web.bind.annotation.RestController.class)).isEmpty();
            assertThat(context.getBean("businessJdbc", JdbcTemplate.class).queryForObject("SELECT COUNT(*) FROM business_record", Integer.class)).isZero();
            var source = context.getBean("managedAgentDataSource", DruidDataSource.class);
            context.close();
            assertThat(source.isClosed()).isTrue();
        });
    }

    // 【補足】起動したコンテキスト上の ThreadPoolTaskScheduler Bean を実際に列挙し、Spring Boot 自身の
    // taskScheduler 以外（managed-agent 専用のもの）がすべて defaultCandidate=false であることを確認する。
    @Test
    void dedicatedSchedulersAreNotDefaultCandidates() {
        runner().withPropertyValues("qwen.managed-agent.datasource.url=" + url()).run(context -> {
            assertThat(context).hasNotFailed();
            var beanFactory = context.getBeanFactory();
            var managed = new java.util.ArrayList<String>();
            for (String name : context.getBeanNamesForType(
                    org.springframework.scheduling.concurrent.ThreadPoolTaskScheduler.class, false, false)) {
                // Boot's own taskScheduler (TaskSchedulingAutoConfiguration) is the
                // legitimate by-type candidate in an embedded host; every managed pool
                // must back off so it cannot win the host's by-type TaskScheduler injection.
                // 組み込み先のホストで型による注入の候補となるのは、Spring Boot 自身の taskScheduler
                // （TaskSchedulingAutoConfiguration）である。ホストの型指定による TaskScheduler 注入で選ばれ
                // ないよう、すべての managed 専用プールを既定候補から外す必要がある。
                if (name.equals("taskScheduler") || !beanFactory.containsBeanDefinition(name)) {
                    continue;
                }
                var definition = (org.springframework.beans.factory.support.AbstractBeanDefinition)
                        beanFactory.getBeanDefinition(name);
                assertThat(definition.isDefaultCandidate())
                        .as("scheduler %s must not be a default candidate in embedded mode", name)
                        .isFalse();
                managed.add(name);
            }
            // Enumerate the pools the context actually holds rather than a fixed roster,
            // so dropping defaultCandidate=false from any managed scheduler turns this red.
            // 固定リストでなく、コンテキストに実在するプールを列挙する。どの managed スケジューラーでも
            // defaultCandidate=false を外せば失敗する。
            assertThat(managed).contains("managedAgentScheduler", "sessionWorktreeScheduler",
                    "childRelayScheduler", "messageRelayScheduler", "messageMaterializerScheduler");
        });
    }

    // 【補足】前のテストを静的に補完する。ManagedAgentConfiguration の @Import に列挙された構成クラスを
    // リフレクションで走査し、TaskScheduler / TaskExecutor / ExecutorService を返す @Bean メソッドすべてに
    // defaultCandidate = false が宣言されていることを確認する（条件付きで起動時に作られない Bean も検査できる）。
    @Test
    void declaredManagedSchedulerAndExecutorBeansAreNotDefaultCandidates() {
        var imported = ManagedAgentConfiguration.class.getAnnotation(org.springframework.context.annotation.Import.class);
        assertThat(imported).isNotNull();
        var checked = new java.util.ArrayList<String>();
        for (Class<?> config : imported.value()) {
            Class<?> target = config == ManagedAgentConfiguration.PersistenceImport.class
                    ? ManagedAgentPersistenceConfiguration.class : config;
            for (var method : target.getDeclaredMethods()) {
                var bean = method.getAnnotation(Bean.class);
                if (bean == null) {
                    continue;
                }
                Class<?> returnType = method.getReturnType();
                if (org.springframework.scheduling.TaskScheduler.class.isAssignableFrom(returnType)
                        || org.springframework.core.task.TaskExecutor.class.isAssignableFrom(returnType)
                        || ExecutorService.class.isAssignableFrom(returnType)) {
                    assertThat(bean.defaultCandidate())
                            .as("@Bean %s.%s must declare defaultCandidate = false",
                                    target.getSimpleName(), method.getName())
                            .isFalse();
                    checked.add(method.getName());
                }
            }
        }
        assertThat(checked).contains(
                "managedAgentExecutor",
                "automationScannerExecutor",
                "managedToolOutputScheduler",
                "managedToolVerificationScheduler",
                "eventTransportScheduler",
                "runtimeRetentionScheduler",
                "runtimeRecoveryScheduler",
                "sessionWorktreeScheduler");
    }

    @Test
    void cleanupDebtStoreQueriesTheDedicatedDatabaseNotTheHostOne() {
        runner().withPropertyValues("qwen.managed-agent.datasource.url=" + url()).run(context -> {
            assertThat(context).hasNotFailed();
            var store = context.getBean(JdbcHostedCleanupDebtStore.class);
            // The host business database has no ma_resource_ref. An unqualified
            // JdbcTemplate would bind it and throw "Table not found" here; the
            // dedicated database carries the schema, so the scan returns an
            // empty page instead of failing every tick against the wrong DB.
            // ホストの業務データベースには ma_resource_ref がない。修飾されていない JdbcTemplate
            // がそちらに結び付くと、ここで「Table not found」になる。専用データベースにはスキーマがある
            // ため、正しい走査なら空ページを返し、毎回誤った DB に接続して失敗することはない。
            assertThat(store.findOwed(20, -1, "").debts()).isEmpty();
        });
    }

    // 【補足】専用 DB の URL を設定しない場合、ホストの業務 DB を勝手に流用せず、起動失敗にして設定キーを示す。
    @Test
    void failsWithoutDedicatedConfigurationInsteadOfUsingBusinessDatabase() {
        runner().run(context -> {
            assertThat(context).hasFailed();
            assertThat(context.getStartupFailure()).hasStackTraceContaining("qwen.managed-agent.datasource.url");
        });
    }

    // 【補足】ホストが managedAgentDataSource という名前で DataSource を明示的に渡した場合（借用）、managed-agent は
    // それを使い、コンテキスト終了時に勝手に close しない（所有者はホストなので）。
    @Test
    void usesExplicitBorrowedSourceWithoutAnAdditionalCloseRegistration() {
        var source = new DruidDataSource();
        source.setUrl(url());
        try {
            runner().withBean("managedAgentDataSource", DataSource.class, () -> source,
                    definition -> {
                        ((org.springframework.beans.factory.support.AbstractBeanDefinition) definition).setDefaultCandidate(false);
                        definition.setDestroyMethodName("");
                    })
                    .run(context -> {
                        assertThat(context).hasNotFailed();
                        assertThat(context.getBean("managedJdbcTemplate", JdbcTemplate.class).getDataSource()).isSameAs(source);
                    });
            assertThat(source.isClosed()).isFalse();
        } finally {
            source.close();
        }
    }

    // 【補足】トランザクション管理の分離の確認。managed-agent のリポジトリで失敗（長すぎる値で DataAccessException）
    // すると専用 DB 側の書き込みはすべてロールバックされ（定義・受領記録とも 0 件）、ホストの業務トランザクションは
    // 影響を受けずに通常どおりコミットできる。
    @Test
    void selectedManagerRollsBackManagedRepositoryWithoutTouchingBusinessTransaction() {
        runner().withPropertyValues("qwen.managed-agent.datasource.url=" + url()).run(context -> {
            assertThat(context).hasNotFailed();
            var managed = context.getBean("managedJdbcTemplate", JdbcTemplate.class);
            var repository = context.getBean(JdbcManagedAgentDefinitionStore.class);
            org.assertj.core.api.Assertions.assertThatThrownBy(() -> repository.create(
                    "tenant", "key", "x".repeat(1000), "agent", "digest", "{}", 1))
                    .isInstanceOf(org.springframework.dao.DataAccessException.class);
            assertThat(managed.queryForObject("SELECT COUNT(*) FROM ma_agent_definition", Integer.class)).isZero();
            assertThat(managed.queryForObject("SELECT COUNT(*) FROM ma_request_receipt", Integer.class)).isZero();
            var business = context.getBean("businessJdbc", JdbcTemplate.class);
            new TransactionTemplate(context.getBean("businessTransaction", DataSourceTransactionManager.class))
                    .executeWithoutResult(status -> business.update("INSERT INTO business_record VALUES (1)"));
            assertThat(business.queryForObject("SELECT COUNT(*) FROM business_record", Integer.class)).isEqualTo(1);
        });
    }

    // 【補足】テストごとに名前の異なる H2 インメモリ DB（MySQL 互換モード）の URL を作る。DB を共有しないため。
    private static String url() {
        return "jdbc:h2:mem:embedding-" + UUID.randomUUID() + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1";
    }

    // 【補足】HostDependencies: ホストが「型だけ」で注入を受けたら何が届くかを記録する入れ物。
    // Host: 典型的な業務アプリを模した構成。業務用 DataSource（business_record テーブル付き）・JdbcTemplate・
    // トランザクション管理・Clock・ExecutorService を、修飾子なしの通常 Bean として定義する。
    record HostDependencies(DataSource source, JdbcTemplate jdbc, DataSourceTransactionManager manager,
            ObjectMapper mapper, Clock clock) { }

    @Configuration(proxyBeanMethods = false)
    static class Host {
        @Bean
        HostDependencies hostDependencies(DataSource source, JdbcTemplate jdbc, DataSourceTransactionManager manager,
                ObjectMapper mapper, Clock clock) {
            return new HostDependencies(source, jdbc, manager, mapper, clock);
        }

        @Bean(destroyMethod = "close")
        DruidDataSource businessSource() {
            var source = new DruidDataSource();
            source.setUrl(url());
            new JdbcTemplate(source).execute("CREATE TABLE business_record (id INTEGER PRIMARY KEY)");
            return source;
        }

        @Bean
        JdbcTemplate businessJdbc(DataSource source) {
            return new JdbcTemplate(source);
        }

        @Bean
        DataSourceTransactionManager businessTransaction(DataSource source) {
            return new DataSourceTransactionManager(source);
        }

        @Bean
        Clock businessClock() {
            return Clock.systemUTC();
        }

        @Bean(destroyMethod = "close")
        ExecutorService businessExecutor() {
            return Executors.newVirtualThreadPerTaskExecutor();
        }
    }
}
