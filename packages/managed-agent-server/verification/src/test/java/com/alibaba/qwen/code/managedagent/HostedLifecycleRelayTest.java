package com.alibaba.qwen.code.managedagent;

import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

// 【補足】このファイルの役割: 統合テスト用の故障注入 HTTP 中継 HostedLifecycleRelay の単体テスト。
// 多数の *IT がこの中継を前提に「応答消失」「再起動後の宛先切り替え」「SSE の逐次中継」を再現するので、
// 中継そのものが正しく動くこと（ヘッダーの扱い、Fault による応答破棄、ストリーミングの途中経過の転送）を
// 先に保証しておく。バックエンドは JDK 内蔵の HttpServer で用意した最小のスタブ。
class HostedLifecycleRelayTest {
    // 【補足】ヘッダー中継のテスト。認証（Authorization）やライフサイクル世代番号などの
    // エンドツーエンドヘッダーは上流まで届き、Connection に列挙された hop-by-hop ヘッダー
    // （X-Request-Hop / X-Response-Hop）は要求・応答の両方向で落とされることを確認する。
    // HttpClient は Connection ヘッダーを自由に設定できないため、生の Socket で HTTP/1.1 を手書きして送っている。
    @Test
    @Timeout(15)
    void preservesEndToEndHeadersAndDropsConnectionNominatedHeaders() throws Exception {
        var backend = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        var calls = new AtomicInteger();
        backend.createContext("/", exchange -> {
            assertThat(exchange.getRequestURI().toString()).isEqualTo("/session/s/lifecycle?claim=2");
            assertThat(exchange.getRequestHeaders().getFirst("Authorization")).isEqualTo("Bearer fixture");
            assertThat(exchange.getRequestHeaders().getFirst("X-Qwen-Lifecycle-Claim-Generation")).isEqualTo("2");
            assertThat(exchange.getRequestHeaders().getFirst("X-Request-Hop")).isNull();
            assertThat(new String(exchange.getRequestBody().readAllBytes(), StandardCharsets.UTF_8)).isEqualTo("body");
            calls.incrementAndGet();
            exchange.getResponseHeaders().set("Connection", "X-Response-Hop");
            exchange.getResponseHeaders().set("X-Response-Hop", "hidden");
            exchange.getResponseHeaders().set("X-Qwen-Harness-Boot-Id", "original");
            exchange.sendResponseHeaders(200, 4);
            exchange.getResponseBody().write("done".getBytes(StandardCharsets.UTF_8));
            exchange.close();
        });
        backend.start();
        try (var relay = new HostedLifecycleRelay(); var socket = new Socket("127.0.0.1", relay.uri().getPort())) {
            relay.backend(URI.create("http://127.0.0.1:" + backend.getAddress().getPort())); // 【補足】中継先をスタブに向ける
            socket.setSoTimeout(5000);
            socket.getOutputStream().write(("POST /session/s/lifecycle?claim=2 HTTP/1.1\r\nHost: fixture\r\n"
                    + "Authorization: Bearer fixture\r\nX-Qwen-Lifecycle-Claim-Generation: 2\r\n"
                    + "Connection: close, X-Request-Hop\r\nX-Request-Hop: hidden\r\nContent-Length: 4\r\n\r\nbody")
                    .getBytes(StandardCharsets.UTF_8));
            // 【補足】中継は長さ不明（chunked）で応答するので、終端チャンク "0\r\n\r\n" が来るまで 1 バイトずつ読む。
            var bytes = new java.io.ByteArrayOutputStream();
            for (int value; (value = socket.getInputStream().read()) != -1;) {
                bytes.write(value);
                if (bytes.toString(StandardCharsets.UTF_8).endsWith("\r\n0\r\n\r\n")) {
                    break;
                }
            }
            String response = bytes.toString(StandardCharsets.UTF_8).toLowerCase(java.util.Locale.ROOT);
            assertThat(response).contains("200 ok", "x-qwen-harness-boot-id: original", "done").doesNotContain("x-response-hop");
            assertThat(calls.get()).isEqualTo(1);
            assertThat(relay.failure()).isNull();
        } finally {
            backend.stop(0);
        }
    }

    // 【補足】応答消失と宛先切り替えのテスト。
    //   1. Fault.after() が false を返すと、上流（first）は処理済み（applied=1）なのに呼び出し元は
    //      IOException（接続切断）を受け取る ＝「処理は適用されたが応答だけ失われた」状態を再現できる。
    //   2. 中継は失敗したリクエストを勝手に再送しない（applied が 1 のまま）。
    //   3. Fault を素通しに戻して backend を second に切り替えると、同じ中継 URI で新しい宛先に届く
    //      （プロセス再起動で相手のポートが変わる状況を IT で再現するため）。
    @Test
    @Timeout(15)
    void dropsAnAppliedReplyWithoutReplayingAndThenSwitchesBackend() throws Exception {
        var first = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        var second = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        var applied = new AtomicInteger();
        first.createContext("/", exchange -> {
            applied.incrementAndGet();
            exchange.sendResponseHeaders(204, -1);
            exchange.close();
        });
        second.createContext("/", exchange -> {
            exchange.sendResponseHeaders(200, 3);
            exchange.getResponseBody().write("new".getBytes(StandardCharsets.UTF_8));
            exchange.close();
        });
        first.start();
        second.start();
        try (var relay = new HostedLifecycleRelay(); var client = HttpClient.newHttpClient()) {
            relay.backend(URI.create("http://127.0.0.1:" + first.getAddress().getPort())); // 【補足】最初は first へ中継
            relay.fault(new HostedLifecycleRelay.Fault() {
                public boolean after(HostedLifecycleRelay.Request request, int status) {
                    assertThat(status).isEqualTo(204);
                    return false;
                }
            });
            var request = HttpRequest.newBuilder(relay.uri().resolve("/detach")).timeout(Duration.ofSeconds(5))
                    .POST(HttpRequest.BodyPublishers.ofString("{}")).build();
            assertThatThrownBy(() -> client.send(request, HttpResponse.BodyHandlers.ofString())).isInstanceOf(IOException.class);
            assertThat(applied.get()).isEqualTo(1);
            relay.fault(new HostedLifecycleRelay.Fault() { });
            relay.backend(URI.create("http://127.0.0.1:" + second.getAddress().getPort())); // 【補足】second へ切り替え
            assertThat(client.send(request, HttpResponse.BodyHandlers.ofString()).body()).isEqualTo("new");
            assertThat(applied.get()).isEqualTo(1);
            assertThat(relay.failure()).isNull();
        } finally {
            first.stop(0);
            second.stop(0);
        }
    }

    // 【補足】ストリーミング中継のテスト。上流が "first" を送った後ラッチで止まっている間に、
    // クライアントが "first" を受け取れること（＝中継が上流の完了を待たずに逐次 flush している）を確認する。
    // SSE（text/event-stream）のイベントストリームを中継する IT が、途中のイベントを観測できる前提になる。
    @Test
    @Timeout(15)
    void forwardsAStreamingPrefixBeforeTheBackendCloses() throws Exception {
        var finish = new CountDownLatch(1);
        var backend = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        backend.createContext("/", exchange -> {
            exchange.getResponseHeaders().set("Content-Type", "text/event-stream");
            exchange.sendResponseHeaders(200, 0);
            exchange.getResponseBody().write("first".getBytes(StandardCharsets.UTF_8));
            exchange.getResponseBody().flush();
            try {
                finish.await(10, TimeUnit.SECONDS);
            }
            catch (InterruptedException error) {
                Thread.currentThread().interrupt();
            }
            exchange.getResponseBody().write("last".getBytes(StandardCharsets.UTF_8));
            exchange.close();
        });
        backend.start();
        try (var relay = new HostedLifecycleRelay(); var client = HttpClient.newHttpClient()) {
            relay.backend(URI.create("http://127.0.0.1:" + backend.getAddress().getPort())); // 【補足】中継先をスタブに向ける
            var response = client.sendAsync(HttpRequest.newBuilder(relay.uri().resolve("/stream")).build(),
                    HttpResponse.BodyHandlers.ofInputStream()).get(5, TimeUnit.SECONDS);
            try (var body = response.body()) {
                assertThat(new String(body.readNBytes(5), StandardCharsets.UTF_8)).isEqualTo("first");
                assertThat(finish.getCount()).isEqualTo(1);
                finish.countDown();
                assertThat(new String(body.readAllBytes(), StandardCharsets.UTF_8)).isEqualTo("last");
            }
            assertThat(relay.failure()).isNull();
        } finally {
            finish.countDown();
            backend.stop(0);
        }
    }
}
