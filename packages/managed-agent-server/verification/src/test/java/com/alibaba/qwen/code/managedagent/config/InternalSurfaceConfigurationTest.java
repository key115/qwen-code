package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.config.InternalSurfaceConfiguration.RoutingFilter;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.springframework.core.Ordered;
import org.springframework.mock.web.MockFilterChain;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.mock.web.MockHttpServletResponse;

import static org.assertj.core.api.Assertions.assertThat;

// 【補足】このファイルの役割: InternalSurfaceConfiguration（server の config パッケージ）の単体テスト。
// このサーバーは 1 つのプロセスで「公開 API（/v1/...）」と「内部 API（/internal/...: セッションストアや
// ランタイムブローカーなど Harness 向け）」の 2 つの面（surface）を持つ。内部ポート（internal-server.port）を
// 設定すると、Tomcat にもう 1 つのリスナーを追加し、RoutingFilter（サーブレットフィルター）が
// 「受信したポート」と「パス」を見て、違う面へのリクエストを 404 で門前払いする。
// テストは Spring を起動せず、MockHttpServletRequest の setLocalPort() で受信ポートを偽装してフィルターを直接呼ぶ。
// MockFilterChain.getRequest() が null でなければ「フィルターを通過して次へ渡された」ことを意味する。
class InternalSurfaceConfigurationTest {
    private static final int INTERNAL = 4183;
    private static final int PUBLIC = 8080;

    // 【補足】内部ポートが 0（未設定）ならフィルターは何もせず全リクエストを通す。
    // また、他のフィルター（認証など）より先に動くよう最優先（HIGHEST_PRECEDENCE）の順序であることも確認する。
    @Test
    void staysInactiveWithoutADedicatedPort() throws Exception {
        RoutingFilter filter = new RoutingFilter(properties(0),
                new ObjectMapper());
        MockHttpServletRequest request = request(
                "/internal/managed-session-store/v1/sessions/s/restore",
                PUBLIC);
        MockFilterChain chain = new MockFilterChain();
        filter.doFilter(request, new MockHttpServletResponse(), chain);
        assertThat(chain.getRequest()).isNotNull();
        assertThat(filter.getOrder()).isEqualTo(Ordered.HIGHEST_PRECEDENCE);
    }

    // 【補足】4 通りの組み合わせを確認する:
    // 内部パス × 公開ポート → 404 / 公開パス × 内部ポート → 404 / 内部パス × 内部ポート → 通過 / 公開パス × 公開ポート → 通過
    @Test
    void keepsEachSurfaceOnItsOwnListener() throws Exception {
        RoutingFilter filter = new RoutingFilter(properties(INTERNAL),
                new ObjectMapper());

        MockHttpServletResponse internalOnPublic = new MockHttpServletResponse();
        MockFilterChain first = new MockFilterChain();
        filter.doFilter(request(
                "/internal/managed-session-store/v1/sessions/s/restore",
                PUBLIC), internalOnPublic, first);
        assertThat(internalOnPublic.getStatus()).isEqualTo(404);
        assertThat(first.getRequest()).isNull();

        MockHttpServletResponse publicOnInternal = new MockHttpServletResponse();
        MockFilterChain second = new MockFilterChain();
        filter.doFilter(request("/v1/agents/sessions", INTERNAL),
                publicOnInternal, second);
        assertThat(publicOnInternal.getStatus()).isEqualTo(404);
        assertThat(second.getRequest()).isNull();

        MockHttpServletResponse internalOk = new MockHttpServletResponse();
        MockFilterChain third = new MockFilterChain();
        filter.doFilter(request(
                "/internal/managed-session-store/v1/sessions/s/restore",
                INTERNAL), internalOk, third);
        assertThat(internalOk.getStatus()).isEqualTo(200);
        assertThat(third.getRequest()).isNotNull();

        MockHttpServletResponse publicOk = new MockHttpServletResponse();
        MockFilterChain fourth = new MockFilterChain();
        filter.doFilter(request("/v1/agents/sessions", PUBLIC), publicOk,
                fourth);
        assertThat(publicOk.getStatus()).isEqualTo(200);
        assertThat(fourth.getRequest()).isNotNull();
    }

    // 【補足】パスの別表記によるすり抜け対策。%69（= "i" の URL エンコード）や ";"・";x=1"（パスパラメーター）を
    // 混ぜても、Spring が実際にルーティングする正規化後のパスで内部 API と判定し、公開ポートでは 404 にする。
    // 判定が生の文字列比較だと "/internal" で始まらないと誤認され、内部 API が公開側から呼べてしまう。
    @Test
    void classifiesNormalizedSpellingsOnTheRoutedPath() throws Exception {
        RoutingFilter filter = new RoutingFilter(properties(INTERNAL),
                new ObjectMapper());
        for (String spelling : new String[] {
                "/%69nternal/managed-session-store/v1/sessions/s/restore",
                "/internal;/managed-session-store/v1/sessions/s/restore",
                "/internal;x=1/managed-session-store/v1/sessions/s/restore",
                "/%69nternal/runtime-broker/v1/tool-sessions:acquire",
                "/internal;/runtime-broker/v1/tool-sessions:acquire",
                "/internal;x=1/runtime-broker/v1/tool-sessions:acquire"}) {
            MockHttpServletResponse onPublic = new MockHttpServletResponse();
            MockFilterChain publicChain = new MockFilterChain();
            filter.doFilter(request(spelling, PUBLIC), onPublic,
                    publicChain);
            assertThat(onPublic.getStatus()).as(spelling).isEqualTo(404);
            assertThat(publicChain.getRequest()).as(spelling).isNull();

            MockHttpServletResponse onInternal = new MockHttpServletResponse();
            MockFilterChain internalChain = new MockFilterChain();
            filter.doFilter(request(spelling, INTERNAL), onInternal,
                    internalChain);
            assertThat(internalChain.getRequest()).as(spelling).isNotNull();
        }
    }

    @Test
    void theClassifierIgnoresTheRequestContentCharset() throws Exception {
        // The router decodes the URI as UTF-8; a Content-Type charset must
        // not give the classifier a different view.
        // ルーターは URI を UTF-8 でデコードする。Content-Type の文字セットによって分類器の解釈がそれと
        // 異なってはならない。
        RoutingFilter filter = new RoutingFilter(properties(INTERNAL),
                new ObjectMapper());
        MockHttpServletRequest encoded = request(
                "/%69%6Eternal/managed-session-store/v1/sessions/s/restore",
                PUBLIC);
        encoded.setCharacterEncoding("UTF-16");
        MockHttpServletResponse onPublic = new MockHttpServletResponse();
        MockFilterChain publicChain = new MockFilterChain();
        filter.doFilter(encoded, onPublic, publicChain);
        assertThat(onPublic.getStatus()).isEqualTo(404);
        assertThat(publicChain.getRequest()).isNull();

        MockHttpServletRequest internal = request(
                "/%69%6Eternal/managed-session-store/v1/sessions/s/restore",
                INTERNAL);
        internal.setCharacterEncoding("UTF-16");
        MockFilterChain internalChain = new MockFilterChain();
        filter.doFilter(internal, new MockHttpServletResponse(),
                internalChain);
        assertThat(internalChain.getRequest()).isNotNull();
    }

    // 【補足】次の 2 テストは警告ログの確認。内部リスナーをループバック以外（10.0.0.8）で待ち受けると、
    // 内部 API の認証情報が平文（cleartext）でネットワークを流れるため警告を出す。
    // 2 つ目は、公開リスナーに TLS（SSL）を設定していても内部リスナーには適用されないので、やはり警告することを確認する。
    // ログは Logback の ListAppender をロガーに一時的に付けてメモリ上に集めて検査する。
    @Test
    void warnsWhenTheInternalListenerLeavesLoopbackWithoutTls() {
        ch.qos.logback.classic.Logger logger =
                (ch.qos.logback.classic.Logger) org.slf4j.LoggerFactory
                        .getLogger(InternalSurfaceConfiguration.class);
        ch.qos.logback.core.read.ListAppender<ch.qos.logback.classic.spi.ILoggingEvent> appender =
                new ch.qos.logback.core.read.ListAppender<>();
        appender.start();
        logger.addAppender(appender);
        try {
            ManagedAgentProperties properties = properties(INTERNAL);
            properties.getInternalServer().setAddress("10.0.0.8");
            new InternalSurfaceConfiguration(properties).customize(
                    new org.springframework.boot.web.embedded.tomcat.TomcatServletWebServerFactory());
            assertThat(appender.list).anySatisfy(event -> assertThat(
                    event.getFormattedMessage())
                    .contains("non-loopback")
                    .contains("cleartext"));
        } finally {
            logger.detachAppender(appender);
        }
    }

    @Test
    void warnsAboutCleartextCredentialsEvenWhenThePublicConnectorHasTls() {
        ch.qos.logback.classic.Logger logger =
                (ch.qos.logback.classic.Logger) org.slf4j.LoggerFactory
                        .getLogger(InternalSurfaceConfiguration.class);
        ch.qos.logback.core.read.ListAppender<ch.qos.logback.classic.spi.ILoggingEvent> appender =
                new ch.qos.logback.core.read.ListAppender<>();
        appender.start();
        logger.addAppender(appender);
        try {
            ManagedAgentProperties properties = properties(INTERNAL);
            properties.getInternalServer().setAddress("10.0.0.8");
            var factory =
                    new org.springframework.boot.web.embedded.tomcat.TomcatServletWebServerFactory();
            var ssl = new org.springframework.boot.web.server.Ssl();
            ssl.setEnabled(true);
            factory.setSsl(ssl);
            new InternalSurfaceConfiguration(properties).customize(factory);
            assertThat(appender.list).anySatisfy(event -> assertThat(
                    event.getFormattedMessage())
                    .contains("non-loopback")
                    .contains("cleartext"));
        } finally {
            logger.detachAppender(appender);
        }
    }

    private static ManagedAgentProperties properties(int port) {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getInternalServer().setPort(port);
        return properties;
    }

    // 【補足】指定パスへの GET を、指定ポートで受信したことにした模擬リクエストを作る。
    private static MockHttpServletRequest request(String path, int port) {
        MockHttpServletRequest request = new MockHttpServletRequest("GET",
                path);
        request.setLocalPort(port);
        return request;
    }
}
