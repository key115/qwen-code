package com.alibaba.qwen.code.managedagent.maintenance;

import com.fasterxml.jackson.core.StreamReadFeature;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.json.JsonMapper;
import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.net.InetSocketAddress;
import java.net.URI;
import java.net.http.HttpClient;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicReference;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.junit.jupiter.api.Assertions.assertTimeoutPreemptively;

// 【補足】このファイルの役割: WorkspaceCsiHostedMain（オペレーターが Hosted CSI セッションへ
// テキスト（プロンプト）を送ったり退役させたりする保守用コマンド。WorkspaceCsiRuntimeMain の
// "text"/"retire" サブコマンドから委譲される）の HTTP 通信と入力検証を確認するテスト。
// JDK 組み込みの com.sun.net.httpserver.HttpServer をループバックで起動し、Hosted 側の応答を模擬する。
class WorkspaceCsiHostedMainTest {
    // 【補足】検証内容:
    // 1. 正常応答なら JSON を返し、リクエストに Bearer トークン・Content-Type・プロトコル版・Boot ID の
    //    各ヘッダーが正しく付き、本文も送った内容どおりであること。
    // 2. 次の応答はすべて IllegalStateException で拒否すること:
    //    409 などの非 200 / Boot ID が違う（別インスタンスの応答）/ Boot ID なし / Cache-Control なし /
    //    Cache-Control が no-store でない / 1 MiB 超の本文 / JSON オブジェクトでない（[] や null）。
    // 【補足】Boot ID の一致確認は、Pod 再起動などで相手が入れ替わっていたら処理を続けないための仕組み。
    // ローカル record Reply（メソッド内で定義した record）で、模擬サーバーが返す応答を切り替えている。
    @Test
    void authenticatesRequestsAndRejectsInvalidHostedResponses() throws Exception {
        record Reply(int status, String boot, String cache, String body) { }
        var reply = new AtomicReference<>(new Reply(200, "boot", "no-store", "{\"attached\":true}"));
        var headers = new AtomicReference<Map<String, String>>();
        var requestBody = new AtomicReference<String>();
        var receiver = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        receiver.createContext("/text", exchange -> {
            headers.set(Map.of("authorization", exchange.getRequestHeaders().getFirst("Authorization"),
                    "contentType", exchange.getRequestHeaders().getFirst("Content-Type"),
                    "protocol", exchange.getRequestHeaders().getFirst("X-Qwen-Harness-Protocol-Version"),
                    "boot", exchange.getRequestHeaders().getFirst("X-Qwen-Harness-Boot-Id")));
            requestBody.set(new String(exchange.getRequestBody().readAllBytes(), StandardCharsets.UTF_8));
            Reply current = reply.get();
            if (current.boot() != null) {
                exchange.getResponseHeaders().add("X-Qwen-Harness-Boot-Id", current.boot());
            }
            if (current.cache() != null) {
                exchange.getResponseHeaders().add("Cache-Control", current.cache());
            }
            byte[] bytes = current.body().getBytes(StandardCharsets.UTF_8);
            try {
                exchange.sendResponseHeaders(current.status(), bytes.length);
                exchange.getResponseBody().write(bytes);
            } finally {
                exchange.close();
            }
        });
        receiver.start();
        try (var client = HttpClient.newHttpClient()) {
            URI uri = URI.create("http://127.0.0.1:" + receiver.getAddress().getPort() + "/text"); // 【補足】模擬サーバーの /text エンドポイント
            var json = JsonMapper.builder().build();
            assertThat(WorkspaceCsiHostedMain.post(client, uri, "operator", "boot", Map.of("text", "hello"), json)
                    .path("attached").asBoolean()).isTrue();
            assertThat(headers.get()).isEqualTo(Map.of("authorization", "Bearer operator",
                    "contentType", "application/json", "protocol", "1", "boot", "boot"));
            assertThat(json.readTree(requestBody.get()).path("text").textValue()).isEqualTo("hello");
            for (Reply invalid : List.of(new Reply(409, "boot", "no-store", "{}"),
                    new Reply(200, "foreign", "no-store", "{}"), new Reply(200, null, "no-store", "{}"),
                    new Reply(200, "boot", null, "{}"), new Reply(200, "boot", "public", "{}"),
                    new Reply(200, "boot", "no-store", " ".repeat(1024 * 1024 + 1)),
                    new Reply(200, "boot", "no-store", "[]"), new Reply(200, "boot", "no-store", "null"))) {
                reply.set(invalid);
                assertThatThrownBy(() -> WorkspaceCsiHostedMain.post(client, uri, "operator", "boot",
                        Map.of("text", "hello"), json)).isInstanceOf(IllegalStateException.class);
            }
        } finally {
            receiver.stop(0);
        }
    }

    // 【補足】検証内容: サーバーがヘッダーと JSON の途中まで（{"partial":）を送ったまま止まった場合、
    // post() は自身のタイムアウトで TimeoutException を投げ、未完了の応答をキャンセルしてから
    // HttpClient を閉じること（try-with-resources の close がぶら下がったまま待ち続けないこと）。
    // assertTimeoutPreemptively で 40 秒の上限を設け、ハングしたらテストを失敗させる。
    // CountDownLatch release は、テスト終了時にサーバー側のハンドラーを解放するための合図。
    @Test
    void cancelsAnIncompleteResponseBeforeClosingItsClient() throws Exception {
        var release = new CountDownLatch(1);
        var receiver = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        var executor = Executors.newSingleThreadExecutor();
        receiver.setExecutor(executor);
        receiver.createContext("/text", exchange -> {
            try {
                exchange.getRequestBody().readAllBytes();
                exchange.getResponseHeaders().add("Cache-Control", "no-store");
                exchange.getResponseHeaders().add("X-Qwen-Harness-Boot-Id", "boot");
                exchange.sendResponseHeaders(200, 0);
                exchange.getResponseBody().write("{\"partial\":".getBytes(StandardCharsets.UTF_8));
                exchange.getResponseBody().flush();
                release.await(45, TimeUnit.SECONDS);
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
            } finally {
                exchange.close();
            }
        });
        receiver.start();
        try {
            URI uri = URI.create("http://127.0.0.1:" + receiver.getAddress().getPort() + "/text"); // 【補足】途中で応答を止める模擬サーバー
            assertTimeoutPreemptively(Duration.ofSeconds(40), () -> {
                try (var client = HttpClient.newHttpClient()) {
                    assertThatThrownBy(() -> WorkspaceCsiHostedMain.post(client, uri, "operator", "boot",
                            Map.of("text", "hello"), JsonMapper.builder().build()))
                            .isInstanceOf(TimeoutException.class);
                }
            });
        } finally {
            release.countDown();
            receiver.stop(0);
            executor.shutdownNow();
            assertThat(executor.awaitTermination(5, TimeUnit.SECONDS)).isTrue();
        }
    }

    // 【補足】検証内容: テキスト送信要求ファイル（promptId と text の 2 項目だけを持つ「閉じた」形式）を読み、
    // null・末尾の余分な JSON・未知の cwd・promptId の重複・64 KiB 超を固定メッセージで拒否すること。
    // また TextRequest のコンストラクタ自体が空白だけのテキストや長すぎるテキスト（5500 文字の多バイト文字）を拒否すること。
    @Test
    void readsOnlyTheClosedBoundedTextRequest(@TempDir Path directory) throws Exception {
        var json = JsonMapper.builder().enable(StreamReadFeature.STRICT_DUPLICATE_DETECTION)
                .enable(DeserializationFeature.FAIL_ON_UNKNOWN_PROPERTIES)
                .enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS).build();
        String id = "550e8400-e29b-41d4-a716-446655440000";
        Path path = directory.resolve("text.json");
        String valid = json.writeValueAsString(new WorkspaceCsiHostedMain.TextRequest(id, "hello"));
        Files.writeString(path, valid);
        assertThat(WorkspaceCsiHostedMain.readText(path, json)).isEqualTo(
                new WorkspaceCsiHostedMain.TextRequest(id, "hello"));
        for (String rejected : List.of("null", valid + " {}", valid.replaceFirst("\\{", "{\"cwd\":\"/foreign\","),
                valid.replaceFirst("\\{", "{\"promptId\":\"foreign\","), " ".repeat(65537))) {
            Files.writeString(path, rejected);
            assertThatThrownBy(() -> WorkspaceCsiHostedMain.readText(path, json))
                    .isInstanceOf(IllegalArgumentException.class).hasMessage("Private CSI text request could not be read");
        }
        assertThatThrownBy(() -> new WorkspaceCsiHostedMain.TextRequest(id, " ")).isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(() -> new WorkspaceCsiHostedMain.TextRequest(id, "字".repeat(5500)))
                .isInstanceOf(IllegalArgumentException.class);
    }

    // 【補足】検証内容: Hosted 側の接続先として受け付けるのは、ループバックの http（127.0.0.1 / localhost）と
    // 外部ホストの https のみ。外部ホストへの平文 http、ユーザー情報付き、パス・クエリ・フラグメント付き、
    // file スキーム、ポート 0 は拒否する。トークンを平文や想定外の宛先へ送らないための制約。
    @Test
    void acceptsOnlyTrustedHostedOrigins() {
        for (String accepted : List.of("http://127.0.0.1:43190", "http://localhost:43190/", "https://host.example")) { // 【補足】許可されるオリジン
            assertThat(WorkspaceCsiHostedMain.hostedUri(accepted).getHost()).isNotNull();
        }
        for (String rejected : List.of("http://host.example", "https://u:p@host.example", "https://host.example/session", // 【補足】拒否されるオリジン
                "https://host.example?q=1", "https://host.example#f", "file:///host", "http://127.0.0.1:0")) { // 【補足】クエリ / フラグメント / file / ポート 0
            assertThatThrownBy(() -> WorkspaceCsiHostedMain.hostedUri(rejected)).isInstanceOf(IllegalArgumentException.class);
        }
    }
}
