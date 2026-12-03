package com.alibaba.qwen.code.managedagent.api;

import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.slf4j.MDC;
import org.springframework.core.Ordered;
import org.springframework.core.annotation.Order;
import org.springframework.stereotype.Component;
import org.springframework.web.filter.OncePerRequestFilter;

import java.io.IOException;
import java.util.UUID;
import java.util.regex.Pattern;

// 【補足】このファイルの役割: すべてのリクエストにリクエスト ID を割り当てるフィルター。
// - クライアントが X-Request-Id ヘッダーで安全な ID を送ればそれを使い、無ければ UUID を採番する。
// - ID は (1) リクエスト属性、(2) 応答ヘッダー X-Request-Id、(3) SLF4J の MDC（ログ出力に自動で
//   付く文脈情報。スレッドローカル）に設定され、ApiExceptionHandler.java のエラー応答 request_id にも入る。
// - HIGHEST_PRECEDENCE（最優先）で、認証などほかのフィルターより先に動く。
// - 本文に requestId を持つ Web Shell 系 API では、コントローラーが useClientId() で ID を差し替える。
@Component
@Order(Ordered.HIGHEST_PRECEDENCE)
public class RequestIdFilter extends OncePerRequestFilter {
    public static final String HEADER = "X-Request-Id";
    private static final String MDC_KEY = "requestId";
    private static final String ATTRIBUTE = RequestIdFilter.class.getName();
    // Header-safe and log-safe: visible ASCII only, up to the contract's 128.
    //
    // 日本語
    // ヘッダーとログで安全に使用できるよう、契約の上限 128 文字までの可視 ASCII 文字に限る。
    private static final Pattern SAFE = Pattern.compile("[\\x21-\\x7E]{1,128}");

    @Override
    protected void doFilterInternal(HttpServletRequest request,
            HttpServletResponse response, FilterChain chain)
            throws ServletException, IOException {
        String supplied = request.getHeader(HEADER);
        use(request, response, supplied != null
                && SAFE.matcher(supplied).matches() ? supplied
                : UUID.randomUUID().toString());
        // 【補足】MDC はスレッドに紐づくため、処理後に必ず消す（スレッドプールで別リクエストに ID が漏れないように）。
        try {
            chain.doFilter(request, response);
        } finally {
            MDC.remove(MDC_KEY);
        }
    }

    // The contract allows any string up to 128 characters, so an id that is
    // unsafe to echo is ignored rather than rejected.
    //
    // 日本語
    // 契約は 128 文字までの任意の文字列を許すため、
    // 応答にそのまま返せない ID はリクエストを拒否せず無視する。
    public static void useClientId(HttpServletRequest request,
            HttpServletResponse response, String requestId) {
        if (requestId != null && SAFE.matcher(requestId).matches()) {
            use(request, response, requestId);
        }
    }

    public static String current(HttpServletRequest request) {
        return (String) request.getAttribute(ATTRIBUTE);
    }

    private static void use(HttpServletRequest request,
            HttpServletResponse response, String requestId) {
        request.setAttribute(ATTRIBUTE, requestId);
        response.setHeader(HEADER, requestId);
        MDC.put(MDC_KEY, requestId);
    }
}
