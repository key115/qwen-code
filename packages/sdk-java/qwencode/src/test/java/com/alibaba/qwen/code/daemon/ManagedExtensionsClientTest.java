package com.alibaba.qwen.code.daemon;

import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;

import java.net.InetSocketAddress;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Base64;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CopyOnWriteArrayList;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

// 【補足】このファイルの役割: マネージド拡張機能（extensions / skills）を管理する REST API のクライアント
// ManagedExtensionsClient のテスト。パッケージの公開（publish）、設定保存、セッションへの適用（apply）、
// 操作の継続・復旧、ソースからの取り込み（import）といった各 API について、
//   - 正しい HTTP メソッドとパスで呼んでいるか
//   - 全リクエストに HMAC-SHA256 の署名ヘッダー（X-Qwen-Signature）とテナント・アクターヘッダーが付くか
// を偽 HttpServer 側で検証する。偽サーバーのハンドラー内で起きた assert 失敗は別スレッドなので
// テストに伝わらない。そのため errors リストに集め、最後にメインスレッドで空であることを確認している。
class ManagedExtensionsClientTest {
    // 【補足】JUnit 5 が各テストごとに作って後で削除する一時ディレクトリ。
    @TempDir Path directory;

    // 【補足】署名の正しさと API 呼び出し順を一括検証する。サーバー側で次の正規化文字列（canonical string）
    // を自前で組み立て、同じ鍵で HMAC を計算してクライアントの署名と比較する:
    //   "qwen-broker-auth-v1" / メソッド / 生パス / 生クエリ / テナント / アクター / タイムスタンプ /
    //   本文の SHA-256 / Idempotency-Key（各要素を改行区切り）
    // バイナリのアーカイブ（0,1,2,255）が改変されずにそのまま送られること、マニフェストが base64url で
    // クエリに載ることも確認する。署名鍵に改行を含めているのは、鍵をテキストとして扱って壊さないかを見るため。
    @Test
    void streamsAndSignsArchiveBytesAndKeepsConfigurationRecoveryOnTheOriginalOperation() throws Exception {
        byte[] signingKey = "fixture-key-with-newline\n".getBytes(StandardCharsets.UTF_8);
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        List<String> paths = new CopyOnWriteArrayList<>();
        List<Throwable> errors = new CopyOnWriteArrayList<>();
        List<byte[]> bodies = new CopyOnWriteArrayList<>();
        server.createContext("/prefix/", exchange -> {
            byte[] body = exchange.getRequestBody().readAllBytes();
            bodies.add(body);
            paths.add(exchange.getRequestMethod() + " " + exchange.getRequestURI().getPath());
            try {
                var headers = exchange.getRequestHeaders();
                String canonical = "qwen-broker-auth-v1\n" + exchange.getRequestMethod() + "\n"
                        + exchange.getRequestURI().getRawPath() + "\n"
                        + (exchange.getRequestURI().getRawQuery() == null ? "" : exchange.getRequestURI().getRawQuery())
                        + "\ntenant\nactor\n" + headers.getFirst("X-Qwen-Signature-Timestamp")
                        + "\n" + hex(MessageDigest.getInstance("SHA-256").digest(body)) + "\n"
                        + (headers.getFirst("Idempotency-Key") == null ? "" : headers.getFirst("Idempotency-Key"));
                Mac hmac = Mac.getInstance("HmacSHA256");
                hmac.init(new SecretKeySpec(signingKey, "HmacSHA256"));
                assertEquals("v1=" + hex(hmac.doFinal(canonical.getBytes(StandardCharsets.UTF_8))), headers.getFirst("X-Qwen-Signature"));
                assertEquals("tenant", headers.getFirst("X-Qwen-Tenant-Id"));
                assertEquals("actor", headers.getFirst("X-Qwen-Actor-Id"));
                if ("application/octet-stream".equals(headers.getFirst("Content-Type"))) {
                    assertTrue(exchange.getRequestURI().getRawQuery().contains("manifest="
                            + Base64.getUrlEncoder().withoutPadding().encodeToString("{\"schemaVersion\":1}".getBytes(StandardCharsets.UTF_8))));
                }
            } catch (Throwable error) {
                errors.add(error);
            }
            byte[] result = "{\"operationId\":\"original\"}".getBytes(StandardCharsets.UTF_8);
            exchange.sendResponseHeaders(200, result.length);
            exchange.getResponseBody().write(result);
            exchange.close();
        });
        server.start();
        try {
            var client = new ManagedExtensionsClient(URI.create("http://127.0.0.1:" + server.getAddress().getPort() + "/prefix"),
                    "tenant", "actor", signingKey);
            Path archive = directory.resolve("package.tar.gz");
            byte[] binary = new byte[] {0, 1, 2, (byte) 255};
            Files.write(archive, binary);
            client.publish("workspace", null, archive, Map.of("schemaVersion", 1), "publish-original");
            assertTrue(java.util.Arrays.equals(binary, bodies.get(0)));
            client.saveSettings("workspace", "extension", 0, Map.of("TOKEN", "fixture"), "settings-original");
            client.apply("session", 2, new ArrayList<>(), "apply-original");
            client.configurationOperation("session", "original");
            client.continueOperation("session", "original");
            client.recoverPrevious("session", "original");
            client.importSource("workspace", "dataworks", "skill", "skill_1", "2", Map.of("platform", "linux", "arch", "any"), "source-original");
            client.sourceImportReceipt("workspace", "original");
            client.lookupSourceImport("workspace", "source-original");
            assertEquals(List.of("POST /prefix/v1/agents/workspaces/workspace/extensions",
                    "POST /prefix/v1/agents/workspaces/workspace/extensions/extension/settings",
                    "POST /prefix/v1/agents/sessions/session/extensions",
                    "GET /prefix/v1/agents/sessions/session/extensions/operations/original",
                    "POST /prefix/v1/agents/sessions/session/extensions/operations/original/continue",
                    "POST /prefix/v1/agents/sessions/session/extensions/operations/original/recover-previous",
                    "POST /prefix/v1/agents/workspaces/workspace/extensions/source-imports",
                    "GET /prefix/v1/agents/workspaces/workspace/extensions/source-imports/original",
                    "GET /prefix/v1/agents/workspaces/workspace/extensions/source-imports"), paths);
            assertTrue(errors.isEmpty(), errors.toString());
        } finally {
            server.stop(0);
        }
    }

    // 【補足】取り込み（import）系 API の検証:
    //   1. preview と本番 import の両方で、クエリ metadata に入力ファイルの SHA-256（sourceDigest）が入り、
    //      実際に送った本文のハッシュと一致する（＝プレビューした入力と同一物を取り込んだと保証できる）
    //   2. preview と import の metadata が同一
    //   3. apply の本文に expectedConfigRevision（楽観的排他制御のための期待リビジョン）が入る
    @Test
    void importsSignTheFrozenInputDigestAndKeepVersionedSelections() throws Exception {
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        List<String> paths = new CopyOnWriteArrayList<>();
        List<Map<String, Object>> metadata = new CopyOnWriteArrayList<>();
        List<Map<String, Object>> commands = new CopyOnWriteArrayList<>();
        List<Throwable> errors = new CopyOnWriteArrayList<>();
        server.createContext("/v1/agents/", exchange -> {
            try {
                byte[] bytes = exchange.getRequestBody().readAllBytes();
                paths.add(exchange.getRequestURI().getPath());
                String query = exchange.getRequestURI().getRawQuery();
                if (query != null && query.startsWith("metadata=")) {
                    String encoded = query.substring("metadata=".length()).split("&")[0];
                    var input = JsonSupport.parseObject(java.net.URLDecoder.decode(encoded, StandardCharsets.UTF_8), "import metadata");
                    assertEquals(hex(MessageDigest.getInstance("SHA-256").digest(bytes)), input.get("sourceDigest"));
                    metadata.add(input);
                } else if (bytes.length > 0) {
                    commands.add(JsonSupport.parseObject(new String(bytes, StandardCharsets.UTF_8), "command"));
                }
            } catch (Throwable error) { errors.add(error); }
            byte[] result = "{\"operationId\":\"saved\"}".getBytes(StandardCharsets.UTF_8);
            exchange.sendResponseHeaders(200, result.length);
            exchange.getResponseBody().write(result);
            exchange.close();
        });
        server.start();
        try {
            var client = new ManagedExtensionsClient(URI.create("http://127.0.0.1:" + server.getAddress().getPort()),
                    "tenant", "actor", new byte[] {1});
            Path input = directory.resolve("skill.zip");
            Files.writeString(input, "frozen input");
            var spec = Map.<String, Object>of("sourceKind", "skill", "compilerVersion", 1,
                    "target", Map.of("platform", "linux", "arch", "any"));
            client.previewImport("workspace", input, spec);
            client.importPackage("workspace", null, input, spec, "publish-key");
            client.lookupPackageOperation("workspace", "publish", "publish-key");
            client.lookupConfigurationOperation("session", "apply-key");
            client.apply("session", 2, List.of(), "apply-key");
            assertEquals(metadata.get(0), metadata.get(1));
            assertEquals(2, commands.get(2).get("expectedConfigRevision"));
            assertTrue(paths.get(0).endsWith("/imports/preview"));
            assertTrue(paths.get(1).endsWith("/imports"));
            assertTrue(errors.isEmpty(), errors.toString());
        } finally { server.stop(0); }
    }

    // 【補足】100MiB + 1 バイトのファイル（setLength で中身を書かずに作る疎ファイル）を publish しようとすると、
    // 通信を始める前に IllegalArgumentException になることを検証する。接続先はポート 1（誰も待ち受けていない）
    // なので、もしリクエストを送ろうとすれば別の例外になり、事前チェックが効いていることが分かる。
    @Test
    void refusesOversizedArchivesBeforeMakingAnyRequest() throws Exception {
        Path archive = directory.resolve("large");
        try (var file = new java.io.RandomAccessFile(archive.toFile(), "rw")) {
            file.setLength(100L * 1024 * 1024 + 1);
        }
        var client = new ManagedExtensionsClient(URI.create("http://127.0.0.1:1"), "tenant", "actor", new byte[] {1});
        assertThrows(IllegalArgumentException.class, () -> client.publish("workspace", null, archive, Map.of(), "key"));
    }

    // 【補足】バイト列を小文字 16 進文字列に変換するヘルパー（署名・digest の比較用）。
    private static String hex(byte[] bytes) {
        StringBuilder value = new StringBuilder();
        for (byte item : bytes) {
            value.append(Character.forDigit((item >>> 4) & 15, 16)).append(Character.forDigit(item & 15, 16));
        }
        return value.toString();
    }
}
