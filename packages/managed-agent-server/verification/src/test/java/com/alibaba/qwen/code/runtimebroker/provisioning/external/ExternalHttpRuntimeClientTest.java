package com.alibaba.qwen.code.runtimebroker.provisioning.external;

import com.alibaba.qwen.code.runtimebroker.JsonCodec;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

import java.net.InetSocketAddress;
import java.net.URI;
import java.net.http.HttpClient;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.Map;
import java.util.concurrent.CompletionException;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

// 【補足】このファイルの役割: ExternalHttpRuntimeClient（runtime-external/.../ExternalHttpRuntimeClient.java）の
// テスト。このクライアントは、Runtime（エージェント実行環境）の起動・監視・再接続を外部プロバイダー
// （別サービスのサンドボックス管理 API）へ委譲するときに使う HTTP クライアントで、
// ExternalRuntimeProviderFactory から生成される。
// テストでは JDK 内蔵の com.sun.net.httpserver.HttpServer を 127.0.0.1 のランダムポート（0 指定）で立て、
// 実際の HTTP 通信で次を検証する:
// - 認証ヘッダー・Content-Type などの付与、エンドポイントのパス（/provision, /reattach, /observe）
// - リダイレクト非追従とエラー本文（秘密情報を含み得る）の非公開
// - ステータスコードによる再試行可否の分類、要求/応答サイズ上限（64 KiB）、本文停止時のタイムアウト
// - コンストラクタでの不正な URL・トークン・HttpClient・タイムアウトの拒否
// クライアントのメソッドは CompletionStage（Java の非同期結果。JS の Promise に相当）を返すため、
// テストでは toCompletableFuture().join() で完了を待つ。失敗は CompletionException に包まれて届く。
class ExternalHttpRuntimeClientTest {
    // 【補足】Bearer トークン。エラーメッセージに漏れていないかの検査にも使う。
    private static final String TOKEN = "provider-test-token";

    // 【補足】provision 要求が「Bearer 認証・no-store・JSON の POST」として、
    // 設定したベース URL（/runtime）配下の /runtime/provision へ送られることを確認する。
    // AtomicReference はハンドラー（サーバースレッド）で受け取った値をテストスレッドへ安全に渡すための入れ物。
    @Test
    void sendsAuthenticatedBoundedJsonToConfiguredPrefix() throws Exception {
        var received = new AtomicReference<Map<String, Object>>();
        var authorization = new AtomicReference<String>();
        var cacheControl = new AtomicReference<String>();
        var contentType = new AtomicReference<String>();
        var accept = new AtomicReference<String>();
        var method = new AtomicReference<String>();
        var server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/runtime/provision", exchange -> {
            try (exchange) {
                authorization.set(exchange.getRequestHeaders().getFirst("Authorization"));
                cacheControl.set(exchange.getRequestHeaders().getFirst("Cache-Control"));
                contentType.set(exchange.getRequestHeaders().getFirst("Content-Type"));
                accept.set(exchange.getRequestHeaders().getFirst("Accept"));
                method.set(exchange.getRequestMethod());
                received.set(JsonCodec.parseObject(exchange.getRequestBody().readAllBytes(), "request"));
                byte[] body = JsonCodec.encode(Map.of("protocolVersion", 1, "handle", Map.of("sandboxId", "worker")));
                exchange.sendResponseHeaders(200, body.length);
                exchange.getResponseBody().write(body);
            }
        });
        server.start();
        try {
            var client = client(server);
            var request = Map.<String, Object>of("protocolVersion", 1, "provisionRequestId", "request-1");
            var result = client.provision(request).toCompletableFuture().join();
            assertEquals(request, received.get());
            assertEquals("Bearer " + TOKEN, authorization.get());
            assertEquals("no-store", cacheControl.get());
            assertEquals("application/json", contentType.get());
            assertEquals("application/json", accept.get());
            assertEquals("POST", method.get());
            assertEquals(Map.of("sandboxId", "worker"), result.get("handle"));
        } finally {
            server.stop(0);
        }
    }

    // 【補足】reattach（Broker 再起動後などに、既存の Runtime へ再接続できるか問い合わせる）要求が
    // 専用パス /runtime/reattach へ認証付きで送られ、応答の state をそのまま返すことを確認する。
    @Test
    void sendsAuthenticatedReattachToTheDedicatedPath() throws Exception {
        var received = new AtomicReference<Map<String, Object>>();
        var authorization = new AtomicReference<String>();
        var server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/runtime/reattach", exchange -> {
            try (exchange) {
                authorization.set(exchange.getRequestHeaders().getFirst("Authorization"));
                received.set(JsonCodec.parseObject(exchange.getRequestBody().readAllBytes(), "request"));
                byte[] body = JsonCodec.encode(Map.of("protocolVersion", 1, "state", "UNKNOWN"));
                exchange.sendResponseHeaders(200, body.length);
                exchange.getResponseBody().write(body);
            }
        });
        server.start();
        try {
            var request = Map.<String, Object>of("protocolVersion", 1,
                    "provisionRequestId", "request-1", "endpoint", "https://worker.example/");
            // 【補足】送った JSON がそのまま届き、応答 state（UNKNOWN）が呼び出し側に返ることを確認する。
            var result = client(server).reattach(request).toCompletableFuture().join();
            assertEquals(request, received.get());
            assertEquals("Bearer " + TOKEN, authorization.get());
            assertEquals("UNKNOWN", result.get("state"));
        } finally {
            server.stop(0);
        }
    }

    // 【補足】セキュリティ上の検証。プロバイダーが 302 で /credential-sink へ誘導しても追従しない
    // （追従すると Authorization ヘッダー付きの要求が意図しない宛先へ送られ、トークンが盗まれ得る）。
    // また、エラー応答本文（ここではトークンを含む）を例外メッセージに含めないことも確認する。
    // 3xx は恒久的失敗（retryable=false）として扱われる。
    @Test
    void doesNotFollowRedirectsOrExposeProviderErrorBody() throws Exception {
        var server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        var redirected = new AtomicReference<Boolean>(false);
        server.createContext("/runtime/observe", exchange -> {
            try (exchange) {
                byte[] body = ("private details " + TOKEN).getBytes(StandardCharsets.UTF_8);
                exchange.getResponseHeaders().set("Location", "/credential-sink");
                exchange.sendResponseHeaders(302, body.length);
                exchange.getResponseBody().write(body);
            }
        });
        server.createContext("/credential-sink", exchange -> {
            redirected.set(true);
            exchange.close();
        });
        server.start();
        try {
            var error = assertThrows(CompletionException.class,
                    () -> client(server).observe(Map.of("protocolVersion", 1)).toCompletableFuture().join());
            var failure = (RuntimeBrokerException) error.getCause();
            assertEquals("runtime_external_provider_failed", failure.getCode());
            assertFalse(failure.isRetryable());
            assertFalse(failure.getMessage().contains(TOKEN));
            assertFalse(redirected.get());
        } finally {
            server.stop(0);
        }
    }

    // The retryable set is exactly 408/429/5xx; every other non-200 is
    // permanent. 3xx is already pinned above (302 must not be retried).
    // 再試行可能なのは 408、429、5xx だけで、それ以外の 200 以外の応答は恒久的な失敗とする。
    // 3xx については、302 を再試行してはならないことを上で検証している。
    // 【補足】@ParameterizedTest + @ValueSource で、列挙したステータスごとに同じテストを繰り返す
    // （JUnit 5 のパラメータ化テスト）。再試行可否は呼び出し側（ExternalRuntimeProvisioner）の
    // リトライ判断に直結するため、境界をはっきり固定している。
    @ParameterizedTest
    @ValueSource(ints = {503, 429, 408, 404, 409})
    void classifiesProviderStatusesIntoTheRetryableSet(int status) throws Exception {
        var server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/runtime/observe", exchange -> {
            try (exchange) {
                byte[] body = "{}".getBytes(StandardCharsets.UTF_8);
                exchange.sendResponseHeaders(status, body.length);
                exchange.getResponseBody().write(body);
            }
        });
        server.start();
        try {
            var error = assertThrows(CompletionException.class,
                    () -> client(server).observe(Map.of("protocolVersion", 1)).toCompletableFuture().join());
            var failure = (RuntimeBrokerException) error.getCause();
            assertEquals("runtime_external_provider_failed", failure.getCode());
            assertEquals(status, failure.getStatusCode());
            assertEquals(status == 408 || status == 429 || status >= 500, failure.isRetryable());
        } finally {
            server.stop(0);
        }
    }

    // 【補足】応答本文が上限（64 KiB）を超えたら、JSON として正しくても 502・再試行不可で拒否することを確認する。
    // 悪意ある/壊れたプロバイダーが巨大な応答を返して Broker のメモリを圧迫するのを防ぐため。
    @Test
    void refusesAnOversizedResponseEvenWhenItIsValidJson() throws Exception {
        byte[] oversized = JsonCodec.encode(Map.of("data", "A".repeat(64 * 1024)));
        var server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/runtime/provision", exchange -> {
            try (exchange) {
                exchange.sendResponseHeaders(200, oversized.length);
                exchange.getResponseBody().write(oversized);
            }
        });
        server.start();
        try {
            var error = assertThrows(CompletionException.class,
                    () -> client(server).provision(Map.of("protocolVersion", 1)).toCompletableFuture().join());
            var failure = (RuntimeBrokerException) error.getCause();
            assertEquals("runtime_external_provider_failed", failure.getCode());
            assertEquals(502, failure.getStatusCode());
            assertFalse(failure.isRetryable());
        } finally {
            server.stop(0);
        }
    }

    // 【補足】サイズ上限の境界値テスト。
    // 1. 要求が 64 KiB を超えると送信前に 400 で失敗し、サーバーには 1 件も届かない（requests=0）
    // 2. 応答がちょうど 64 KiB なら成功（overhead は padding 以外の JSON 部分のバイト数）
    // 3. 応答が 64 KiB + 1 バイトなら 502・再試行不可で失敗
    @Test
    void boundsRequestAndValidJsonResponseBytes() throws Exception {
        var response = new AtomicReference<byte[]>();
        var requests = new java.util.concurrent.atomic.AtomicInteger();
        var server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/runtime/provision", exchange -> {
            try (exchange) {
                requests.incrementAndGet();
                byte[] body = response.get();
                exchange.sendResponseHeaders(200, body.length);
                exchange.getResponseBody().write(body);
            }
        });
        server.start();
        try {
            var client = client(server);
            var oversized = assertThrows(CompletionException.class,
                    () -> client.provision(Map.of("padding", "x".repeat(64 * 1024))).toCompletableFuture().join());
            assertEquals(400, ((RuntimeBrokerException) oversized.getCause()).getStatusCode());
            assertEquals(0, requests.get());
            int overhead = JsonCodec.encode(Map.of("protocolVersion", 1, "padding", "")).length;
            response.set(JsonCodec.encode(Map.of("protocolVersion", 1, "padding", "x".repeat(64 * 1024 - overhead))));
            client.provision(Map.of("protocolVersion", 1)).toCompletableFuture().join();
            response.set(JsonCodec.encode(Map.of("protocolVersion", 1, "padding", "x".repeat(64 * 1024 + 1 - overhead))));
            var overflow = assertThrows(CompletionException.class,
                    () -> client.provision(Map.of("protocolVersion", 1)).toCompletableFuture().join());
            var failure = (RuntimeBrokerException) overflow.getCause();
            assertEquals(502, failure.getStatusCode());
            assertFalse(failure.isRetryable());
        } finally {
            server.stop(0);
        }
    }

    // The request-level timeout is satisfied once headers arrive; a body
    // that then stalls past the deadline is what .orTimeout exists for.
    // The handler needs its own dispatch thread or this test deadlocks.
    // 要求単位のタイムアウトはヘッダーの到着で役目を終える。その後、本文が期限を過ぎても進まない場合を
    // 扱うのが .orTimeout である。このテストのハンドラーには専用の実行スレッドが必要で、共有すると
    // デッドロックする。
    // 【補足】手順: ハンドラーはヘッダーだけ先に返し、本文の書き込みを releaseBody（CountDownLatch）で止める。
    // クライアントは timeout=2 秒（client() 参照）経過で 503・再試行可能として失敗するはず。
    // 仮想スレッド（Executors.newVirtualThreadPerTaskExecutor、Java 21）を executor にして
    // 待機中のハンドラーが他の処理を塞がないようにし、finally で latch を解放して後始末する。
    @Test
    void timesOutAStalledResponseBodyAsRetryable() throws Exception {
        var releaseBody = new CountDownLatch(1);
        var server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        var executor = Executors.newVirtualThreadPerTaskExecutor();
        server.setExecutor(executor);
        server.createContext("/runtime/observe", exchange -> {
            try {
                byte[] body = "{}".getBytes(StandardCharsets.UTF_8);
                exchange.sendResponseHeaders(200, body.length);
                releaseBody.await(30, TimeUnit.SECONDS);
                exchange.getResponseBody().write(body);
            } catch (InterruptedException error) {
                Thread.currentThread().interrupt();
            } finally {
                exchange.close();
            }
        });
        server.start();
        try {
            var error = assertThrows(CompletionException.class,
                    () -> client(server).observe(Map.of("protocolVersion", 1)).toCompletableFuture().join());
            var failure = (RuntimeBrokerException) error.getCause();
            assertEquals("runtime_external_provider_failed", failure.getCode());
            assertEquals(503, failure.getStatusCode());
            assertTrue(failure.isRetryable());
        } finally {
            releaseBody.countDown();
            server.stop(0);
            executor.shutdownNow();
        }
    }

    // 【補足】設定ミスを起動時（コンストラクタ）に検出することを確認する。実行中に初めて失敗するより安全。
    // - URL: HTTP(S) 以外・ユーザー情報付き・クエリ付き・フラグメント付きは曖昧なので拒否
    // - トークン: 短すぎる/安全でない文字を含むものは拒否
    // - HttpClient: リダイレクトを追従する設定のものは拒否（トークン漏えい防止）
    // - タイムアウト: 0 以下は拒否
    @Test
    void refusesAmbiguousUrlsTokensClientsAndTimeoutsAtConstruction() {
        for (URI url : new URI[] {URI.create("ftp://provider.invalid"),
                // 【補足】↑ HTTP(S) 以外のスキーム
                URI.create("http://user@provider.invalid"),
                // 【補足】↑ ユーザー情報（user@）付き
                URI.create("http://provider.invalid/?x=1"),
                // 【補足】↑ クエリ付き。下はフラグメント（#）付き
                URI.create("http://provider.invalid/#section")}) {
            // 【補足】どの URL もエラーメッセージに「HTTP(S)」を含む IllegalArgumentException になるはず。
            var error = assertThrows(IllegalArgumentException.class,
                    () -> new ExternalHttpRuntimeClient(url, TOKEN, Duration.ofSeconds(1)));
            assertTrue(error.getMessage().contains("HTTP(S)"), url + " -> " + error.getMessage());
        }
        var tokenError = assertThrows(IllegalArgumentException.class, () -> new ExternalHttpRuntimeClient(
                URI.create("http://provider.invalid"), "short-token", Duration.ofSeconds(1)));
        // 【補足】"short-token" は 11 文字で、必要な 16 文字に満たないため拒否される。
        assertTrue(tokenError.getMessage().contains("safe characters"), tokenError.getMessage());
        var clientError = assertThrows(IllegalArgumentException.class, () -> new ExternalHttpRuntimeClient(
                URI.create("http://provider.invalid"), TOKEN,
                // 【補足】リダイレクトを常に追従する HttpClient を渡すケース。
                HttpClient.newBuilder().followRedirects(HttpClient.Redirect.ALWAYS).build(),
                Duration.ofSeconds(1)));
        assertTrue(clientError.getMessage().contains("Non-redirecting"), clientError.getMessage());
        var timeoutError = assertThrows(IllegalArgumentException.class, () -> new ExternalHttpRuntimeClient(
                URI.create("http://provider.invalid"), TOKEN,
                // 【補足】HttpClient は正しい（NEVER）が、タイムアウトが 0 のケース。
                HttpClient.newBuilder().followRedirects(HttpClient.Redirect.NEVER).build(), Duration.ZERO));
        assertTrue(timeoutError.getMessage().contains("positive timeout"), timeoutError.getMessage());
    }

    // 【補足】テスト用サーバーのポートを使い、ベース URL「http://127.0.0.1:<port>/runtime」・タイムアウト 2 秒で
    // クライアントを作る。各メソッドはこのベースの下の /provision・/observe・/reattach へ POST する。
    private static ExternalHttpRuntimeClient client(HttpServer server) {
        return new ExternalHttpRuntimeClient(URI.create("http://127.0.0.1:"
                + server.getAddress().getPort() + "/runtime"), TOKEN, Duration.ofSeconds(2));
    }
}
