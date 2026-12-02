package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.api.TerminalTicketController;
import com.alibaba.qwen.code.managedagent.api.TerminalTicketStore;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerService;
import jakarta.websocket.server.ServerContainer;
import org.junit.jupiter.api.Test;
import org.springframework.core.env.MapPropertySource;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.mock.web.MockServletContext;
import org.springframework.web.context.support.AnnotationConfigWebApplicationContext;

import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.mock;

/**
 * The terminal endpoint must actually boot when the Runtime Broker is
 * enabled. The ticket store is a singleton shared by the ticket controller
 * (which mints) and the handshake interceptor (which consumes); a config that
 * injects its own @Bean product through its constructor forms a creation cycle
 * and fails the whole context at startup.
 *
 * Runtime Broker を有効にしたとき、ターミナルのエンドポイントが実際に起動する必要がある。
 * チケットストアは発行側のチケットコントローラーと消費側のハンドシェイクインターセプターが共有
 * する単一インスタンスである。設定クラスのコンストラクターに自分自身の @Bean が生成する値を注入
 * すると生成が循環し、起動時にコンテキスト全体が失敗する。
 */
class TerminalWebSocketConfigTest {
    private static AnnotationConfigWebApplicationContext terminalContext(
            Class<?>... extra) {
        AnnotationConfigWebApplicationContext ctx =
                new AnnotationConfigWebApplicationContext();
        // ServletServerContainerFactoryBean reads the container the servlet
        // initializer would have published; a bare MockServletContext has none.
        // ServletServerContainerFactoryBean はサーブレット初期化処理が公開するコンテナを読むが、素の
        // MockServletContext にはそれがない。
        MockServletContext servletContext = new MockServletContext();
        servletContext.setAttribute("jakarta.websocket.server.ServerContainer",
                mock(ServerContainer.class));
        ctx.setServletContext(servletContext);
        ctx.getEnvironment().getPropertySources().addFirst(new MapPropertySource(
                "terminal-test",
                Map.of("qwen.managed-agent.runtime-broker.enabled", "true")));
        // Manual singletons: a Mockito mock of a class with @Autowired methods
        // must not go through bean creation, or Spring re-injects those methods.
        // シングルトンは手動で登録する。@Autowired メソッドを持つクラスの Mockito モックを Bean
        // 生成に通すと、Spring がそれらのメソッドへの注入を再実行してしまう。
        ctx.addBeanFactoryPostProcessor(factory -> {
            factory.registerSingleton("runtimeBrokerService",
                    mock(RuntimeBrokerService.class));
            factory.registerSingleton("managedAgentService",
                    mock(ManagedAgentService.class));
            factory.registerSingleton("managedAgentSettings",
                    mock(ManagedAgentSettings.class));
            factory.registerSingleton("managedJdbcTemplate", mock(JdbcTemplate.class));
        });
        Class<?>[] configs = new Class<?>[extra.length + 1];
        configs[0] = TerminalWebSocketConfig.class;
        System.arraycopy(extra, 0, configs, 1, extra.length);
        ctx.register(configs);
        return ctx;
    }

    @Test
    void contextLoadsWithoutACreationCycle() {
        try (AnnotationConfigWebApplicationContext ctx = terminalContext()) {
            ctx.refresh();
            assertThat(ctx.getBean(TerminalTicketStore.class)).isNotNull();
        }
    }

    @Test
    void onlyOneTicketStoreSingletonExists() {
        try (AnnotationConfigWebApplicationContext ctx =
                terminalContext(TerminalTicketController.class)) {
            ctx.refresh();
            // The controller mints and the interceptor consumes; both must
            // resolve the very same store, or every upgrade is refused.
            // コントローラーがチケットを発行し、インターセプターが消費する。両者が同一のストアを取得しない
            // と、すべてのアップグレードが拒否される。
            assertThat(ctx.getBeansOfType(TerminalTicketStore.class)).hasSize(1);
            assertThat(ctx.getBean(TerminalTicketController.class)).isNotNull();
        }
    }

    @Test
    void raisesTheContainerBufferToTheSharedTerminalCeiling() {
        try (AnnotationConfigWebApplicationContext ctx = terminalContext()) {
            ctx.refresh();
            // The browser leg must accept a whole paste as one message; the
            // container ceiling is the worker's 8 MiB bound, not Tomcat's
            // 8 KiB default. The factory bean applies these to the concrete
            // container at startup; assert the configured values against the
            // literal ceiling (not the shared constant, so halving the
            // constant reds this assertion).
            // ブラウザー側は一度の貼り付けを 1 メッセージとして受け付ける必要がある。コンテナの上限は
            // Tomcat の既定値 8 KiB でなくワーカーと同じ 8 MiB である。ファクトリー Bean が起動時に実
            // コンテナへ適用する設定値を、共有定数を参照せず具体的な上限値と照合する。これにより定数が半分
            // になれば検査が失敗する。
            Object factory = ctx.getBean(
                    org.springframework.web.socket.server.standard
                            .ServletServerContainerFactoryBean.class);
            assertThat(org.springframework.test.util.ReflectionTestUtils
                    .getField(factory, "maxBinaryMessageBufferSize"))
                    .isEqualTo(8 * 1024 * 1024);
            assertThat(org.springframework.test.util.ReflectionTestUtils
                    .getField(factory, "maxTextMessageBufferSize"))
                    .isEqualTo(8 * 1024 * 1024);
        }
    }
}
