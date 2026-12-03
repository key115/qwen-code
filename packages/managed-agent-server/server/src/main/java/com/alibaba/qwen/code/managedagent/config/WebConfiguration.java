package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.api.TenantContextArgumentResolver;
import org.springframework.context.annotation.Configuration;
import org.springframework.web.method.support.HandlerMethodArgumentResolver;
import org.springframework.web.servlet.config.annotation.WebMvcConfigurer;

import java.util.List;

// 【補足】このファイルの役割: Spring MVC に TenantContextArgumentResolver を登録する。
// これにより、コントローラーのメソッド引数に TenantContext を書くだけで、認証済みリクエストから
// 取り出したテナント ID・操作ユーザー ID が自動で渡される（WebShellAgentController などが利用）。
// Java の Servlet で毎回 request から属性を取り出す処理を、引数注入で共通化する仕組み。
// ManagedAgentWebConfiguration / ManagedAgentInternalConfiguration から @Import される。
@Configuration
public class WebConfiguration implements WebMvcConfigurer {
    private final TenantContextArgumentResolver tenantResolver;

    public WebConfiguration(TenantContextArgumentResolver tenantResolver) {
        this.tenantResolver = tenantResolver;
    }

    @Override
    public void addArgumentResolvers(
            List<HandlerMethodArgumentResolver> resolvers) {
        resolvers.add(tenantResolver);
    }
}
