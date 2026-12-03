package com.alibaba.qwen.code.runtimebroker.http;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerService;
import jakarta.servlet.AsyncContext;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.context.annotation.DependsOn;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.URI;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicBoolean;

// 【補足】このファイルの役割: Runtime Broker の内部 HTTP API（/internal/runtime-broker/v1 配下の全パス）を
// 受け付ける Spring コントローラー。リクエスト内容の解釈は RuntimeBrokerHttpProtocol に任せ、
// このクラスは Servlet のリクエスト/レスポンスを BrokerHttpExchange に包んで渡すだけの橋渡し役。
// - Servlet の非同期処理（request.startAsync）を使い、リクエスト処理スレッドを即座に解放する。
//   実際の応答は Protocol 側が別スレッドで書き、ServletExchange.close() で完了させる。
// - 認証は手前の RuntimeBrokerAuthenticationFilter が済ませている。
// - @DependsOn("embeddedRuntimeBroker") で、Broker 本体（RuntimeBrokerConfiguration で定義）より後に
//   生成させる（＝終了時は先に閉じられる）。
// - close()（AutoCloseable、Spring がアプリ終了時に呼ぶ）では、新規受付を止め、処理中のやり取りに
//   「利用不可（unavailable）」を返して打ち切る。
@RestController
@DependsOn("embeddedRuntimeBroker")
@ConditionalOnProperty(prefix = "qwen.managed-agent.runtime-broker", name = "enabled", havingValue = "true")
public final class RuntimeBrokerHttpController implements AutoCloseable {
    public static final String ROUTE_PREFIX = RuntimeBrokerHttpProtocol.ROUTE_PREFIX;
    private final RuntimeBrokerHttpProtocol protocol;
    private final Set<BrokerHttpExchange> exchanges = ConcurrentHashMap.newKeySet();
    private final AtomicBoolean closing = new AtomicBoolean();

    public RuntimeBrokerHttpController(ManagedAgentProperties properties,
            RuntimeBrokerService service) {
        this.protocol = new RuntimeBrokerHttpProtocol(
                properties.getRuntimeBroker().getToken(), service);
    }

    @RequestMapping({ROUTE_PREFIX, ROUTE_PREFIX + "/**"})
    public void accept(HttpServletRequest request, HttpServletResponse response) throws IOException {
        AsyncContext async = request.startAsync();
        // Existing client and operation deadlines govern completion; do not
        // introduce the container's shorter default asynchronous timeout.
        //
        // 日本語
        // 完了期限は既存のクライアントと操作の期限に従う。
        // コンテナが既定で持つ、より短い非同期タイムアウトは適用しない。
        async.setTimeout(0);
        // 【補足】処理中のやり取りを exchanges（スレッドセーフな Set）に登録しておき、
        // 終了処理 close() で一括して打ち切れるようにする。終了処理中に来たリクエストは即座に unavailable。
        ServletExchange exchange = new ServletExchange(request, response, async);
        exchanges.add(exchange);
        if (closing.get()) {
            RuntimeBrokerHttpProtocol.unavailable(exchange);
        } else {
            protocol.accept(exchange);
        }
    }

    @Override
    public void close() {
        closing.set(true);
        for (BrokerHttpExchange exchange : exchanges) {
            RuntimeBrokerHttpProtocol.unavailable(exchange);
        }
        protocol.close();
    }

    static String wireState(ToolExecutionRecord.State state) {
        return RuntimeBrokerHttpProtocol.wireState(state);
    }

    // 【補足】BrokerHttpExchange の Servlet 実装。closed フラグ（AtomicBoolean）で、完了後に
    // ヘッダー設定や本文の読み書きをしないよう防ぐ（完了済みのレスポンスに触ると例外や不正応答になるため）。
    // close() は compareAndSet で「最初の 1 回だけ」実行され、複数スレッドから同時に呼ばれても安全。
    private final class ServletExchange implements BrokerHttpExchange {
        private final HttpServletRequest request;
        private final HttpServletResponse response;
        private final AsyncContext async;
        private final AtomicBoolean closed = new AtomicBoolean();

        private ServletExchange(HttpServletRequest request,
                HttpServletResponse response, AsyncContext async) {
            this.request = request;
            this.response = response;
            this.async = async;
        }

        @Override
        public URI getRequestURI() {
            String query = request.getQueryString();
            return URI.create(request.getRequestURI()
                    + (query == null ? "" : "?" + query));
        }

        @Override
        public String getRequestMethod() {
            return request.getMethod();
        }

        @Override
        public String getRequestHeader(String name) {
            return request.getHeader(name);
        }

        @Override
        public void setResponseHeader(String name, String value) {
            if (!closed.get()) {
                response.setHeader(name, value);
            }
        }

        @Override
        public InputStream getRequestBody() throws IOException {
            if (closed.get()) {
                throw new IOException("Response is closed");
            }
            return request.getInputStream();
        }

        @Override
        public OutputStream getResponseBody() throws IOException {
            if (closed.get()) {
                throw new IOException("Response is closed");
            }
            return response.getOutputStream();
        }

        @Override
        public void sendResponseHeaders(int status, long contentLength) throws IOException {
            if (closed.get()) {
                throw new IOException("Response is closed");
            }
            response.setStatus(status);
            response.setContentLengthLong(contentLength);
        }

        @Override
        public void close() {
            if (closed.compareAndSet(false, true)) {
                exchanges.remove(this);
                try {
                    async.complete();
                } catch (IllegalStateException ignored) {
                    // The container has already completed or failed the exchange.
                    //
                    // 日本語
                    // コンテナがこのやり取りをすでに完了させたか、エラーとして終了している。
                }
            }
        }
    }
}
