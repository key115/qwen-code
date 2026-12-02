package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.config.BrokerSecurity;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletRequestWrapper;
import jakarta.servlet.http.HttpServletResponse;
import org.apache.commons.lang3.StringUtils;
import org.springframework.core.Ordered;
import org.springframework.stereotype.Component;
import org.springframework.web.filter.OncePerRequestFilter;

import java.io.IOException;
import java.security.Principal;

/**
 * Local stand-in for the trusted gateway that supplies the actor principal,
 * for single-host and E2E deployments without one. Disabled unless
 * qwen.managed-agent.trusted-actor-header names a header; never enable it
 * where untrusted clients can reach the server. Only active when the
 * resolved authentication mode is open: signed mode authenticates the actor
 * header itself and refuses this stand-in at startup.
 *
 * 日本語
 * 信頼済みゲートウェイを使わない単一ホスト構成や E2E デプロイ向けに、操作主体のプリンシパルを供給するローカルの代替手段。
 * qwen.managed-agent.trusted-actor-header にヘッダー名を指定しない限り無効であり、
 * 信頼できないクライアントがサーバーへ到達できる環境では有効にしない。解決後の認証モードが open の場合だけ有効。
 * signed モードでは操作主体のヘッダー自体を認証し、この代替手段が指定されていれば起動を拒否する。
 */
@Component
public class TrustedActorHeaderFilter extends OncePerRequestFilter
        implements Ordered {
    private final String header;
    private final BrokerSecurity security;

    public TrustedActorHeaderFilter(ManagedAgentProperties properties,
            BrokerSecurity security) {
        String configured = properties.getTrustedActorHeader();
        this.header = configured == null ? "" : configured.trim();
        this.security = security;
    }

    @Override
    public int getOrder() {
        return Ordered.HIGHEST_PRECEDENCE + 20;
    }

    @Override
    protected boolean shouldNotFilter(HttpServletRequest request) {
        return security.getMode() != BrokerSecurity.Mode.OPEN;
    }

    @Override
    protected void doFilterInternal(HttpServletRequest request,
            HttpServletResponse response, FilterChain chain)
            throws ServletException, IOException {
        String actorId = header.isEmpty() ? null : request.getHeader(header);
        String tenantId = request.getHeader(TenantContextFilter.HEADER);
        // Stand in only for a missing principal: an upstream-authenticated
        // identity always wins over the header.
        //
        // 日本語
        // 代替するのはプリンシパルがない場合だけである。
        // 上流で認証された識別情報があれば常にヘッダーより優先する。
        if (request.getUserPrincipal() != null
                || StringUtils.isBlank(actorId)
                || StringUtils.isBlank(tenantId)) {
            chain.doFilter(request, response);
            return;
        }
        chain.doFilter(new HttpServletRequestWrapper(request) {
            @Override
            public Principal getUserPrincipal() {
                return new AuthenticatedTenantActor() {
                    @Override
                    public String tenantId() {
                        return tenantId;
                    }

                    @Override
                    public String actorId() {
                        return actorId;
                    }

                    @Override
                    public String getName() {
                        return actorId;
                    }
                };
            }
        }, response);
    }
}
