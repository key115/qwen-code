package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.servlet.http.HttpServletRequest;
import org.junit.jupiter.api.Test;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.mock.web.MockHttpServletResponse;

import java.nio.charset.StandardCharsets;
import java.util.concurrent.atomic.AtomicBoolean;

import static org.assertj.core.api.Assertions.assertThat;

// 【補足】このファイルの役割: api/ClientFilesMcpBodyLimitFilter（サーブレットフィルター）のテスト。
// このフィルターは内部 API「/internal/managed-client-files/v1/sessions/{id}/mcp」（クライアント側ファイルを扱う
// MCP エンドポイント）へのリクエスト本文サイズを、コントローラーが本文をメモリに読み込む前に制限する。
// 上限（maxPayloadBytes）超過なら 400 と client_files_payload_too_large を返し、コントローラー（FilterChain の先）に渡さない。
// 上限内なら読み取った本文を再生（replay）できるラッパーに包んで渡す。巨大な本文によるメモリ枯渇（DoS）対策。
// FilterChain はラムダで代用し、AtomicBoolean reached で「コントローラーまで到達したか」を記録している。
public class ClientFilesMcpBodyLimitFilterTest {
    private static final String MCP_PATH =
            "/internal/managed-client-files/v1/sessions/session-1/mcp";
    private static final ObjectMapper JSON = new ObjectMapper();

    // 【補足】client-files 機能を有効にし、本文上限を指定してフィルターを生成する。
    private ClientFilesMcpBodyLimitFilter filter(int maxPayloadBytes) {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getClientFiles().setEnabled(true);
        properties.getClientFiles().setMaxPayloadBytes(maxPayloadBytes);
        return new ClientFilesMcpBodyLimitFilter(properties, JSON);
    }

    // 【補足】テスト用 POST リクエストを作る。declareLength=false のときは Content-Length を -1（不明）として返すよう
    // 匿名サブクラスでメソッドをオーバーライドし、chunked 転送（長さを事前申告しない送信）を模擬する。
    private MockHttpServletRequest request(String path, byte[] body, boolean declareLength) {
        MockHttpServletRequest request = new MockHttpServletRequest("POST", path) {
            @Override
            public long getContentLengthLong() {
                return declareLength ? super.getContentLengthLong() : -1;
            }

            @Override
            public int getContentLength() {
                return declareLength ? super.getContentLength() : -1;
            }
        };
        request.setContentType("application/json");
        request.setContent(body);
        return request;
    }

    // 【補足】Content-Length で 65 バイトと申告された本文（上限 64）は、コントローラーに届く前に 400 で拒否されることを検証する。
    @Test
    void refusesAnOversizedDeclaredBodyBeforeTheControllerBuffersIt() throws Exception {
        ClientFilesMcpBodyLimitFilter filter = filter(64);
        byte[] body = "x".repeat(65).getBytes(StandardCharsets.UTF_8);
        MockHttpServletResponse response = new MockHttpServletResponse();
        AtomicBoolean reached = new AtomicBoolean(false);
        filter.doFilter(request(MCP_PATH, body, true), response,
                (wrapped, result) -> reached.set(true));
        assertThat(reached).isFalse();
        assertThat(response.getStatus()).isEqualTo(400);
        assertThat(JSON.readTree(response.getContentAsString()).at("/error/code").asText())
                .isEqualTo("client_files_payload_too_large");
    }

    // 【補足】長さ未申告（chunked）の 4096 バイト本文でも、読み取りながら上限超過を検出して拒否することを検証する。
    @Test
    void refusesAnOversizedChunkedBodyWithoutAContentLength() throws Exception {
        ClientFilesMcpBodyLimitFilter filter = filter(64);
        byte[] body = "x".repeat(4096).getBytes(StandardCharsets.UTF_8);
        MockHttpServletResponse response = new MockHttpServletResponse();
        AtomicBoolean reached = new AtomicBoolean(false);
        // No declared length: the read itself must stay bounded, so the refusal
        // cannot be turned into an unbounded buffer either.
        // 長さの申告がないので、読み取り自体に上限を設ける必要がある。拒否応答を返す経路も無制限に
        // バッファリングしてはいけない。
        filter.doFilter(request(MCP_PATH, body, false), response,
                (wrapped, result) -> reached.set(true));
        assertThat(reached).isFalse();
        assertThat(response.getStatus()).isEqualTo(400);
        assertThat(JSON.readTree(response.getContentAsString()).at("/error/code").asText())
                .isEqualTo("client_files_payload_too_large");
    }

    // 【補足】上限内の本文は、フィルターが一度読んだ後でもコントローラー側で同じバイト列として読み直せることを検証する。
    // InputStream は通常 1 回しか読めないため、フィルターは読んだ内容を保持して再生するラッパーを渡す必要がある。
    @Test
    void replaysAWithinBoundBodyToTheController() throws Exception {
        ClientFilesMcpBodyLimitFilter filter = filter(64);
        byte[] body = "{\"jsonrpc\":\"2.0\",\"id\":\"1\"}".getBytes(StandardCharsets.UTF_8);
        MockHttpServletResponse response = new MockHttpServletResponse();
        AtomicBoolean reached = new AtomicBoolean(false);
        filter.doFilter(request(MCP_PATH, body, true), response, (wrapped, result) -> {
            assertThat(((HttpServletRequest) wrapped).getInputStream().readAllBytes())
                    .isEqualTo(body);
            reached.set(true);
        });
        assertThat(reached).isTrue();
        assertThat(response.getStatus()).isEqualTo(200);
    }

    // 【補足】境界値: ちょうど上限（64 バイト）の本文は許可されることを検証する（「超過」のみ拒否）。
    @Test
    void admitsABodyExactlyAtTheBound() throws Exception {
        ClientFilesMcpBodyLimitFilter filter = filter(64);
        byte[] body = "x".repeat(64).getBytes(StandardCharsets.UTF_8);
        MockHttpServletResponse response = new MockHttpServletResponse();
        AtomicBoolean reached = new AtomicBoolean(false);
        filter.doFilter(request(MCP_PATH, body, false), response,
                (wrapped, result) -> reached.set(true));
        assertThat(reached).isTrue();
    }

    // 【補足】"%69nternal"（%69 は "i"）のような URL エンコード表記でも制限がかかることを検証する。
    // 生の URI 文字列で判定すると、この表記ゆれで制限をすり抜けられてしまうため。
    @Test
    void boundsAnEncodedSpellingOfTheMcpPath() throws Exception {
        ClientFilesMcpBodyLimitFilter filter = filter(64);
        byte[] body = "x".repeat(4096).getBytes(StandardCharsets.UTF_8);
        // A percent-encoded spelling still routes to the MCP handler, so the
        // body bound must decide on the normalized path, not the raw URI.
        // パーセントエンコードされた表記でも同じ MCP ハンドラーに到達するため、本体長の制限は正規化済み
        // のパスで判定する。
        MockHttpServletRequest request = new MockHttpServletRequest(
                "POST", "/%69nternal/managed-client-files/v1/sessions/session-1/mcp");
        request.setContentType("application/json");
        request.setContent(body);
        MockHttpServletResponse response = new MockHttpServletResponse();
        AtomicBoolean reached = new AtomicBoolean(false);
        filter.doFilter(request, response, (wrapped, result) -> reached.set(true));
        assertThat(reached).isFalse();
        assertThat(response.getStatus()).isEqualTo(400);
        assertThat(JSON.readTree(response.getContentAsString()).at("/error/code").asText())
                .isEqualTo("client_files_payload_too_large");
    }

    // 【補足】MCP パス以外（公開 API の client-files 登録）には、このフィルターの制限を適用しないことを検証する。
    @Test
    void doesNotBoundOtherRoutes() throws Exception {
        ClientFilesMcpBodyLimitFilter filter = filter(8);
        byte[] body = "x".repeat(4096).getBytes(StandardCharsets.UTF_8);
        MockHttpServletResponse response = new MockHttpServletResponse();
        AtomicBoolean reached = new AtomicBoolean(false);
        filter.doFilter(request("/api/agent/web-shell/v1/client-files/register", body, true),
                response, (wrapped, result) -> reached.set(true));
        assertThat(reached).isTrue();
    }
}
