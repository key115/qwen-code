package com.alibaba.qwen.code.runtimebroker.http;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.security.PublicSurface;
import com.alibaba.qwen.code.runtimebroker.BrokerValues;
import com.alibaba.qwen.code.runtimebroker.JsonCodec;
import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletRequestWrapper;
import jakarta.servlet.http.HttpServletResponse;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.core.Ordered;
import org.springframework.web.filter.OncePerRequestFilter;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.LinkedHashMap;
import java.util.Map;

// 【補足】このファイルの役割: Runtime Broker の内部 HTTP API（/internal/runtime-broker/v1 配下）への
// リクエストを、共有トークンによる Bearer 認証で守る Servlet フィルター。
// - OncePerRequestFilter: 1 リクエストにつき 1 回だけ実行されることを Spring が保証する基底クラス。
// - shouldNotFilter で対象パス以外は素通しにする。
// - Authorization ヘッダーが "Bearer <設定のトークン>" と完全一致すれば後続（RuntimeBrokerHttpController）へ進め、
//   不一致なら 401 と JSON のエラー本文を返して打ち切る。
// - getOrder() で HIGHEST_PRECEDENCE + 1（ほぼ最優先）にし、他のフィルターより先に認証する。
// runtime-broker.enabled=true のときだけ有効。
@ConditionalOnProperty(prefix = "qwen.managed-agent.runtime-broker", name = "enabled", havingValue = "true")
public final class RuntimeBrokerAuthenticationFilter extends OncePerRequestFilter
        implements Ordered {
    private final byte[] authorization;

    public RuntimeBrokerAuthenticationFilter(ManagedAgentProperties properties) {
        this.authorization = ("Bearer "
                + BrokerValues.requireId(properties.getRuntimeBroker().getToken(), "token"))
                .getBytes(StandardCharsets.UTF_8);
    }

    @Override
    public int getOrder() {
        return Ordered.HIGHEST_PRECEDENCE + 1;
    }

    @Override
    protected boolean shouldNotFilter(HttpServletRequest request) {
        String path = PublicSurface.pathWithinApplication(request);
        return !path.equals(RuntimeBrokerHttpProtocol.ROUTE_PREFIX)
                && !path.startsWith(RuntimeBrokerHttpProtocol.ROUTE_PREFIX + "/");
    }

    @Override
    protected void doFilterInternal(HttpServletRequest request,
            HttpServletResponse response, FilterChain chain)
            throws ServletException, IOException {
        if (authorized(authorization, request.getHeader("Authorization"))) {
            // Broker consumes raw JSON in its bounded executor. Suppress the
            // servlet multipart resolver, which would otherwise read the body
            // eagerly on the shared connector thread.
            //
            // 日本語
            // Broker はサイズ制限のあるエグゼキューターで生の
            // JSON を処理する。共用コネクターのスレッドで本文を先読みしないよう、
            // サーブレットのマルチパートリゾルバーを無効にする。
            chain.doFilter(new HttpServletRequestWrapper(request) {
                @Override
                public String getContentType() {
                    return "application/octet-stream";
                }
            }, response);
            return;
        }
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("error", "Runtime Broker authentication failed.");
        body.put("code", "runtime_broker_unauthorized");
        body.put("retryable", false);
        byte[] bytes = JsonCodec.encode(body);
        response.setStatus(HttpServletResponse.SC_UNAUTHORIZED);
        response.setContentType("application/json; charset=utf-8");
        response.setContentLengthLong(bytes.length);
        response.getOutputStream().write(bytes);
    }

    // 【補足】MessageDigest.isEqual は定数時間（constant-time）比較。String.equals のように
    // 最初の不一致で即 return すると、応答時間の差からトークンを 1 文字ずつ推測される
    // タイミング攻撃の恐れがあるため、こちらを使う。
    static boolean authorized(byte[] authorization, String provided) {
        return provided != null && MessageDigest.isEqual(authorization,
                provided.getBytes(StandardCharsets.UTF_8));
    }
}
