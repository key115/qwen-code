package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.api.TerminalRelayHandler;
import com.alibaba.qwen.code.managedagent.api.TerminalRelayHandshakeInterceptor;
import com.alibaba.qwen.code.managedagent.api.TerminalTicketStore;
import com.alibaba.qwen.code.managedagent.security.PublicSurface;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.managedagent.workspace.runtime.WorkspaceTerminalRelayService;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerService;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.web.socket.config.annotation.EnableWebSocket;
import org.springframework.web.socket.config.annotation.WebSocketConfigurer;
import org.springframework.web.socket.config.annotation.WebSocketHandlerRegistry;
import org.springframework.web.socket.server.standard.ServletServerContainerFactoryBean;

/**
 * The Managed Web Terminal endpoint. Registered only when the Runtime Broker
 * is enabled, because a terminal-capable binding only exists there. The full
 * terminal admission runs on the authenticated ticket endpoint; the upgrade
 * consumes the short-lived ticket, so the endpoint answers a typed refusal
 * until the opt-in is turned on and a valid ticket is offered.
 *
 * 日本語
 * Managed Web Terminal のエンドポイント。端末に対応する紐付けは Runtime Broker を通じての
 * み存在するため、Broker が有効なときだけ登録する。端末アクセスの検証は認証済みのチケット発行経路で行い、
 * アップグレード時に短命のチケットを消費する。機能を明示的に有効にして有効なチケットを提示するまでは、種別の分かる拒否応答を返す。
 */
@Configuration
@EnableWebSocket
@ConditionalOnProperty(prefix = "qwen.managed-agent.runtime-broker",
        name = "enabled", havingValue = "true")
public class TerminalWebSocketConfig implements WebSocketConfigurer {
    private final RuntimeBrokerService broker;
    private final ManagedAgentService sessions;
    private final ManagedAgentSettings settings;
    private final JdbcTemplate jdbc;

    public TerminalWebSocketConfig(RuntimeBrokerService broker,
            ManagedAgentService sessions, ManagedAgentSettings settings,
            @Qualifier("managedJdbcTemplate") JdbcTemplate jdbc) {
        this.broker = broker;
        this.sessions = sessions;
        this.settings = settings;
        this.jdbc = jdbc;
    }

    @Bean
    public TerminalTicketStore terminalTicketStore() {
        return new TerminalTicketStore(jdbc);
    }

    @Bean
    public WorkspaceTerminalRelayService workspaceTerminalRelayService() {
        return new WorkspaceTerminalRelayService(sessions, broker, settings);
    }

    /**
     * The browser leg must accept a whole paste as one message. Tomcat's
     * default 8 KiB buffer would close a larger frame with 1009 before the
     * relay ever sees it. Raise the container ceiling to the relay's own
     * pending-byte bound (8 MiB); a larger buffer would only move the
     * rejection into the relay's send() accounting.
     *
     * 日本語
     * ブラウザー側は貼り付けた内容全体を 1 メッセージとして受け取る必要がある。Tomcat の既定の 8 KiB の
     * バッファーでは、それを超えるフレームは中継に届く前に 1009 で切断される。コンテナの上限を中継側の送信待ちバイト数の
     * 上限（8 MiB）まで引き上げる。さらに増やしても拒否する場所が中継の send() の集計に移るだけである。
     */
    @Bean
    public ServletServerContainerFactoryBean terminalWebSocketContainer() {
        ServletServerContainerFactoryBean container =
                new ServletServerContainerFactoryBean();
        int maxMessageBytes = TerminalRelayHandler.MAX_TERMINAL_MESSAGE_BYTES;
        container.setMaxBinaryMessageBufferSize(maxMessageBytes);
        container.setMaxTextMessageBufferSize(maxMessageBytes);
        return container;
    }

    @Override
    public void registerWebSocketHandlers(WebSocketHandlerRegistry registry) {
        // The intercepted @Bean calls return the singletons the ticket
        // controller also injects; mint and consume must share one store.
        //
        // 日本語
        // インターセプトされた @Bean の呼び出しはチケットコントローラーにも
        // 注入する同じシングルトンを返す。発行と消費は同じストアを使う必要がある。
        registry.addHandler(new TerminalRelayHandler(broker),
                        PublicSurface
                                .TERMINAL_UPGRADE_PATH)
                .addInterceptors(new TerminalRelayHandshakeInterceptor(
                        terminalTicketStore(), workspaceTerminalRelayService()));
    }
}
