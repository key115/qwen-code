package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.model.TenantContext;
import jakarta.servlet.http.HttpServletRequest;
import org.springframework.core.MethodParameter;
import org.springframework.stereotype.Component;
import org.springframework.web.bind.support.WebDataBinderFactory;
import org.springframework.web.context.request.NativeWebRequest;
import org.springframework.web.method.support.HandlerMethodArgumentResolver;
import org.springframework.web.method.support.ModelAndViewContainer;

// 【補足】このファイルの役割: コントローラーのメソッド引数に TenantContext 型があれば、
// TenantContextFilter.java がリクエスト属性に保存した値を自動で渡す Spring MVC の引数リゾルバー。
// config/WebConfiguration.java（および内部サーバー用の ManagedAgentInternalConfiguration.java）で登録される。
// これにより各コントローラーは `TenantContext tenant` と書くだけで tenantId/actorId を受け取れる。
// 属性が無い（＝フィルターが適用されていない経路で使った）場合は、設定ミスとして IllegalStateException にする。
@Component
public class TenantContextArgumentResolver
        implements HandlerMethodArgumentResolver {
    @Override
    public boolean supportsParameter(MethodParameter parameter) {
        return TenantContext.class.equals(parameter.getParameterType());
    }

    @Override
    public Object resolveArgument(MethodParameter parameter,
            ModelAndViewContainer container, NativeWebRequest request,
            WebDataBinderFactory binderFactory) {
        HttpServletRequest servletRequest = request.getNativeRequest(
                HttpServletRequest.class);
        if (servletRequest == null) {
            throw new IllegalStateException("HTTP request is unavailable");
        }
        Object context = servletRequest.getAttribute(
                TenantContextFilter.ATTRIBUTE);
        if (!(context instanceof TenantContext)) {
            throw new IllegalStateException("Tenant context is unavailable");
        }
        return context;
    }
}
