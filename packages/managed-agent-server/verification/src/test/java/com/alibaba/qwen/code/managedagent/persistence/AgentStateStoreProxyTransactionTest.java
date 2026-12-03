package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import org.junit.jupiter.api.Test;
import org.springframework.aop.framework.ProxyFactory;
import org.springframework.beans.factory.support.DefaultListableBeanFactory;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.transaction.annotation.AnnotationTransactionAttributeSource;
import org.springframework.transaction.interceptor.TransactionInterceptor;
import org.springframework.transaction.support.TransactionSynchronizationManager;

import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.util.Arrays;
import java.util.List;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicBoolean;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.CALLS_REAL_METHODS;
import static org.mockito.Mockito.mock;

// 【補足】このファイルの役割: セッション作成系の入口（AgentStateStore の insertSessionCommand /
// insertWorkspaceSessionCommand）が、Spring の @Transactional プロキシ経由で呼ばれたときに
// 「managed-agent 専用の DB 接続（managedAgentTransactionManager）」のトランザクションで実行され、
// 例外時には途中の書き込みがすべてロールバックされることを検証する。
// 背景: ホストアプリ側にも別の業務用 DataSource（business）があり得る。既定のトランザクション
// マネージャがそちらを向いていても、ストアは自分専用の接続を使わなければならない。
// 間違えると、作成処理の一部だけがコミットされて不整合なセッションが残る。
class AgentStateStoreProxyTransactionTest {
    @Test
    void creationBoundariesCommitAndRollbackOnTheDedicatedConnection() throws Exception {
        var source = new DriverManagerDataSource("jdbc:h2:mem:transaction-boundaries-" + UUID.randomUUID() + ";DB_CLOSE_DELAY=-1", "sa", "");
        var business = new DriverManagerDataSource("jdbc:h2:mem:host-business-" + UUID.randomUUID(), "sa", "");
        var jdbc = new JdbcTemplate(source);
        jdbc.execute("CREATE TABLE probe (step INTEGER NOT NULL)");
        var fail = new AtomicBoolean();
        // 【補足】Mockito の mock に独自の Answer（ラムダ）を渡し、作成系メソッドの「実装本体」だけを
        // 差し替える。本体では (1) トランザクションが有効で、(2) 専用 DataSource の接続が束縛され、
        // (3) 業務用 DataSource は束縛されていないことを確認し、probe テーブルに 2 行書き込む。
        // fail=true のときは 2 行書いた後に例外を投げ、ロールバックされるかを見る。
        // それ以外のメソッド（インターフェースの default メソッド等）は CALLS_REAL_METHODS で本物を呼ぶ。
        var target = mock(ManagedAgentStore.class, invocation -> {
            var method = invocation.getMethod();
            if (method.getName().equals("insertSessionCommand") && Set.of(10, 11).contains(method.getParameterCount())
                    || method.getName().equals("insertWorkspaceSessionCommand") && method.getParameterCount() == 1) {
                assertThat(TransactionSynchronizationManager.isActualTransactionActive()).isTrue();
                assertThat(TransactionSynchronizationManager.hasResource(source)).isTrue();
                assertThat(TransactionSynchronizationManager.hasResource(business)).isFalse();
                jdbc.update("INSERT INTO probe VALUES (1)");
                jdbc.update("INSERT INTO probe VALUES (2)");
                if (fail.get()) {
                    throw new IllegalStateException("after both writes");
                }
                return null;
            }
            return CALLS_REAL_METHODS.answer(invocation);
        });
        var beans = new DefaultListableBeanFactory();
        beans.registerSingleton("managedAgentTransactionManager", new DataSourceTransactionManager(source));
        beans.registerSingleton("businessTransactionManager", new DataSourceTransactionManager(business));
        var interceptor = new TransactionInterceptor();
        interceptor.setBeanFactory(beans);
        interceptor.setTransactionAttributeSource(new AnnotationTransactionAttributeSource());
        // 【補足】わざと既定のトランザクションマネージャを業務用にしておく。ManagedAgentStore 側の
        // @Transactional が専用マネージャ名を明示していれば、こちらの既定値は使われないはず。
        interceptor.setTransactionManagerBeanName("businessTransactionManager");
        interceptor.afterPropertiesSet();
        var factory = new ProxyFactory(target);
        factory.setProxyTargetClass(true);
        factory.addAdvice(interceptor);
        var proxy = (AgentStateStore) factory.getProxy();
        // 【補足】リフレクションで公開インターフェース上の作成系の入口（オーバーロード 3 種）を集め、
        // それぞれについて「実装クラス側に @Transactional が付いていること」「成功時は 2 行とも
        // コミット」「失敗時は 0 行（全ロールバック）」を確認する。引数は型ごとの無難なダミー値で埋める。
        List<Method> entries = Arrays.stream(AgentStateStore.class.getMethods()).filter(method ->
                method.getName().equals("insertSessionCommand") && Set.of(9, 11).contains(method.getParameterCount())
                || method.getName().equals("insertWorkspaceSessionCommand") && method.getParameterCount() == 1).toList();
        assertThat(entries).hasSize(3);
        for (var entry : entries) {
            assertThat(ManagedAgentStore.class.getDeclaredMethod(entry.getName(), entry.getParameterTypes())
                    .getAnnotation(org.springframework.transaction.annotation.Transactional.class)).isNotNull();
            Object[] arguments =
                    Arrays.stream(entry.getParameterTypes())
                            .map(
                                    type -> {
                                        if (type == boolean.class) {
                                            return false;
                                        }
                                        if (type == List.class) {
                                            return List.of();
                                        }
                                        if (type == Set.class) {
                                            return Set.of();
                                        }
                                        return null;
                                    })
                            .toArray();
            fail.set(false);
            entry.invoke(proxy, arguments);
            assertThat(jdbc.queryForList("SELECT step FROM probe ORDER BY step", Integer.class)).containsExactly(1, 2);
            jdbc.update("DELETE FROM probe");
            fail.set(true);
            assertThatThrownBy(() -> entry.invoke(proxy, arguments)).isInstanceOf(InvocationTargetException.class)
                    .hasCauseInstanceOf(IllegalStateException.class);
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM probe", Integer.class)).isZero();
        }
    }
}
