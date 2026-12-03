package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.config.BrokerSecurity;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import jakarta.servlet.http.HttpServletRequest;
import org.junit.jupiter.api.Test;
import org.springframework.core.Ordered;
import org.springframework.mock.web.MockFilterChain;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.mock.web.MockHttpServletResponse;

import static org.assertj.core.api.Assertions.assertThat;

// 【補足】このファイルの役割: api/TrustedActorHeaderFilter のテスト。
// このフィルターは E2E テストなど信頼できる環境向けに、設定（trustedActorHeader）で指定したヘッダー
// （ここでは X-E2E-Trusted-Actor）の値をアクター ID とし、テナントヘッダーと組み合わせて
// AuthenticatedTenantActor（認証済み主体）をリクエストに設定する。署名認証（SignatureAuthFilter）の代用品にあたる。
// 既定では無効（空白の設定）で、ヘッダーが無い・空白のときは匿名のまま後続に渡すことを検証する。
class TrustedActorHeaderFilterTest {
    private static final String HEADER = "X-E2E-Trusted-Actor";

    // 【補足】設定が空白なら無効で Principal を設定しないこと、実行順が HIGHEST_PRECEDENCE + 20
    // （SignatureAuthFilter の +10 より後）であることを検証する。
    @Test
    void isDisabledByDefaultAndRunsAfterSignatureAuth() throws Exception {
        TrustedActorHeaderFilter filter = filter(" ");
        MockHttpServletRequest request = request();
        MockFilterChain chain = new MockFilterChain();
        filter.doFilter(request, new MockHttpServletResponse(), chain);
        assertThat(((HttpServletRequest) chain.getRequest()).getUserPrincipal()).isNull();
        assertThat(filter.getOrder())
                .isEqualTo(Ordered.HIGHEST_PRECEDENCE + 20);
    }

    // 【補足】設定したヘッダーがあれば、テナント tenant-a / アクター actor-a の Principal が設定されることを検証する。
    @Test
    void suppliesThePrincipalFromTheConfiguredHeader() throws Exception {
        MockHttpServletRequest request = request();
        MockFilterChain chain = new MockFilterChain();
        filter(HEADER).doFilter(request, new MockHttpServletResponse(), chain);
        assertThat(((HttpServletRequest) chain.getRequest()).getUserPrincipal())
                .isInstanceOfSatisfying(AuthenticatedTenantActor.class,
                        actor -> {
                            assertThat(actor.tenantId()).isEqualTo("tenant-a");
                            assertThat(actor.actorId()).isEqualTo("actor-a");
                            assertThat(actor.getName()).isEqualTo("actor-a");
                        });
    }

    // 【補足】アクターヘッダーが無い・空白・タブだけの場合は Principal を設定しない（匿名のまま）ことを検証する。
    @Test
    void missingOrBlankActorHeaderStaysAnonymous() throws Exception {
        for (String value : new String[] {null, " ", "\t"}) {
            MockHttpServletRequest request = new MockHttpServletRequest(
                    "POST", "/v1/agents/sessions");
            request.addHeader(TenantContextFilter.HEADER, "tenant-a");
            if (value != null) {
                request.addHeader(HEADER, value);
            }
            MockFilterChain chain = new MockFilterChain();
            filter(HEADER).doFilter(request, new MockHttpServletResponse(),
                    chain);
            assertThat(((HttpServletRequest) chain.getRequest()).getUserPrincipal()).isNull();
        }
    }

    // 【補足】テナントヘッダーが無い場合も、どのテナントの主体か決められないので匿名のままにすることを検証する。
    @Test
    void missingTenantHeaderStaysAnonymous() throws Exception {
        MockHttpServletRequest request = new MockHttpServletRequest(
                "POST", "/v1/agents/sessions");
        request.addHeader(HEADER, "actor-a");
        MockFilterChain chain = new MockFilterChain();
        filter(HEADER).doFilter(request, new MockHttpServletResponse(), chain);
        assertThat(((HttpServletRequest) chain.getRequest()).getUserPrincipal()).isNull();
    }

    // 【補足】以下はテスト対象の生成と、共通のリクエストを作る補助メソッド。
    private static TrustedActorHeaderFilter filter(String configured)
            throws Exception {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.setTrustedActorHeader(configured);
        return new TrustedActorHeaderFilter(properties, security(properties));
    }

    private static BrokerSecurity security(ManagedAgentProperties properties)
            throws Exception {
        org.springframework.boot.autoconfigure.web.ServerProperties server =
                new org.springframework.boot.autoconfigure.web.ServerProperties();
        server.setAddress(java.net.InetAddress.getByName("127.0.0.1"));
        return new BrokerSecurity(properties, server,
                new org.springframework.boot.autoconfigure.web.servlet.WebMvcProperties());
    }

    private static MockHttpServletRequest request() {
        MockHttpServletRequest request = new MockHttpServletRequest(
                "POST", "/v1/agents/sessions");
        request.addHeader(TenantContextFilter.HEADER, "tenant-a");
        request.addHeader(HEADER, "actor-a");
        return request;
    }
}
