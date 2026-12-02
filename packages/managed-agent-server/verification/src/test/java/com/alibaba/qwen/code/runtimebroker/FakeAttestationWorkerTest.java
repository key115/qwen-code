package com.alibaba.qwen.code.runtimebroker;

import com.alibaba.qwen.code.runtimebroker.provisioning.local.LocalProcessRuntimeProvisionerTest;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.junit.jupiter.api.Test;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.TimeUnit;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.junit.jupiter.api.Assumptions.assumeTrue;

/**
 * Pins the fake worker that the provisioner tests start to both closed boot
 * key sets, and its boot v2 answers to the managed-context/1 fixtures, so
 * that Broker tests of boot v2 can rely on it.
 *
 * プロビジョナーのテストで起動する模擬ワーカーが、どちらの起動形式でも定められたキー集合に従い、
 * 起動 v2 の応答が managed-context/1 のフィクスチャに一致することを確認する。これにより Broker
 * の起動 v2 テストでこの模擬ワーカーを使える。
 */
class FakeAttestationWorkerTest {
    private static final ObjectMapper JSON = new ObjectMapper();

    @Test
    void servesBootV2AsTheSharedFixturesDescribe() throws Exception {
        LocalProcessRuntimeProvisionerTest.requireNode();
        JsonNode fixtures = fixtures();
        Process worker = start(JSON.writeValueAsBytes(fixtures.get("boot")));
        try {
            BufferedReader stdout = new BufferedReader(new InputStreamReader(
                    worker.getInputStream(), StandardCharsets.UTF_8));
            JsonNode ready = JSON.readTree(stdout.readLine());
            JsonNode expected = fixtures.get("ready");
            assertEquals(fieldNames(expected), fieldNames(ready));
            for (String field : fieldNames(expected)) {
                if (!"url".equals(field)) {
                    assertEquals(expected.get(field), ready.get(field), field);
                }
            }
            URI origin = URI.create(ready.get("url").asText());
            assertEquals("127.0.0.1", origin.getHost());

            JsonNode attestation = fixtures.get("attestationCases").get(0);
            assertEquals("canonical", attestation.get("id").asText());
            HttpResponse<String> attested = post(origin,
                    "/internal/managed-runtime/v3/attest",
                    attestation.get("body"));
            assertEquals(200, attested.statusCode());
            assertEquals(fixtures.get("attestationResponse"),
                    JSON.readTree(attested.body()));

            JsonNode step = fixtures.get("installationSequences").get(0)
                    .get("steps").get(0);
            HttpResponse<String> installed = post(origin,
                    "/internal/managed-runtime/v3/context",
                    step.get("request"));
            assertEquals(200, installed.statusCode());
            assertEquals(step.get("expected").get("body"),
                    JSON.readTree(installed.body()));
            assertEquals(400, post(origin,
                    "/internal/managed-runtime/v3/context", "{".getBytes(
                            StandardCharsets.UTF_8)).statusCode());

            assertEquals(404, post(origin,
                    "/internal/managed-runtime/v2/attest",
                    attestation.get("body")).statusCode());
        } finally {
            worker.destroyForcibly().waitFor(10, TimeUnit.SECONDS);
        }
    }

    @Test
    void refusesABootOutsideBothClosedKeySets() throws Exception {
        LocalProcessRuntimeProvisionerTest.requireNode();
        ObjectNode v2 = (ObjectNode) fixtures().get("boot");
        ObjectNode v1 = v2.deepCopy();
        v1.remove(List.of("managedContext", "mountRoot", "storageId"));
        v1.put("workspaceCwd", "/runtime/workspace").put("version", 1);
        // Each refused document changes one thing in a document the fake
        // accepts.
        // 拒否される文書はそれぞれ、模擬ワーカーが受け付ける文書から 1 か所だけ変更している。
        assertEquals(List.of(1, 2), List.of(readyVersion(v1),
                readyVersion(v2)));
        List<JsonNode> refused = new ArrayList<>();
        for (ObjectNode boot : List.of(v1, v2)) {
            refused.add(boot.deepCopy().put("extra", true));
            refused.add(boot.deepCopy().put("type", "ready"));
            refused.add(boot.deepCopy().put("version",
                    3 - boot.get("version").asInt()));
            refused.add(boot.deepCopy().put("version",
                    boot.get("version").asText()));
            ObjectNode missing = boot.deepCopy();
            missing.remove(boot.get("version").asInt() == 1 ? "workspaceCwd"
                    : "mountRoot");
            refused.add(missing);
        }
        refused.add(v2.deepCopy().put("managedContext", "managed-context/2"));
        // Two keys joined by a comma must not pass for both.
        // コンマで結合した二つのキーを、別々の二つのキーとして受け入れてはならない。
        ObjectNode joined = v1.deepCopy();
        joined.remove(List.of("tenantId", "token"));
        refused.add(joined.put("tenantId,token", "fixture-token"));

        List<byte[]> inputs = new ArrayList<>();
        for (JsonNode document : refused) {
            inputs.add(JSON.writeValueAsBytes(document));
        }
        // Not JSON, and a parse error would quote the unquoted token.
        // JSON ではなく、構文エラーにすると引用符なしのトークンがエラー文中に引用される。
        String token = "leak1";
        inputs.add(JSON.writeValueAsString(v2.deepCopy().put("token", token))
                .replace('"' + token + '"', token)
                .getBytes(StandardCharsets.UTF_8));
        for (byte[] input : inputs) {
            String label = new String(input, StandardCharsets.UTF_8);
            Process worker = start(input);
            try {
                assertTrue(worker.waitFor(30, TimeUnit.SECONDS), label);
                assertNotEquals(0, worker.exitValue(), label);
                assertEquals("", new String(
                        worker.getInputStream().readAllBytes(),
                        StandardCharsets.UTF_8), label);
                String stderr = new String(
                        worker.getErrorStream().readAllBytes(),
                        StandardCharsets.UTF_8);
                assertFalse(stderr.contains(token)
                        || stderr.contains(v2.get("token").asText()), label);
            } finally {
                worker.destroyForcibly().waitFor(10, TimeUnit.SECONDS);
            }
        }
    }

    /** The version of the fake's ready line for an accepted document. （文書を受け入れた場合に模擬ワーカーが返す準備完了行のバージョン。） */
    private static int readyVersion(JsonNode boot) throws Exception {
        Process worker = start(JSON.writeValueAsBytes(boot));
        try {
            BufferedReader stdout = new BufferedReader(new InputStreamReader(
                    worker.getInputStream(), StandardCharsets.UTF_8));
            return JSON.readTree(stdout.readLine()).get("version").asInt();
        } finally {
            worker.destroyForcibly().waitFor(10, TimeUnit.SECONDS);
        }
    }

    /**
     * The {@code --ignore-term} wedge the provisioner's escalation tests
     * rely on: SIGTERM lands but the worker keeps running, so only a
     * forcible destroy reclaims it.
     *
     * プロビジョナーの段階的な停止テストが使う --ignore-term の状態。SIGTERM が届いても模擬ワーカー
     * は実行を続け、強制終了して初めて回収できる。
     */
    @Test
    @org.junit.jupiter.api.condition.DisabledOnOs(
            org.junit.jupiter.api.condition.OS.WINDOWS)
    void ignoreTermSurvivesSigterm() throws Exception {
        LocalProcessRuntimeProvisionerTest.requireNode();
        Path script = Path.of("src/test/resources/fake-attestation-worker.mjs")
                .toAbsolutePath();
        assumeTrue(Files.isRegularFile(script));
        Process worker = new ProcessBuilder("node", script.toString(),
                "--ignore-term").start();
        try {
            try (OutputStream stdin = worker.getOutputStream()) {
                stdin.write(JSON.writeValueAsBytes(fixtures().get("boot")));
            }
            BufferedReader stdout = new BufferedReader(new InputStreamReader(
                    worker.getInputStream(), StandardCharsets.UTF_8));
            assertTrue(stdout.readLine() != null,
                    "worker never became ready");
            // POSIX-only semantics: on Windows destroy() terminates
            // outright; there is no SIGTERM to swallow.
            // POSIX 固有の挙動。Windows の destroy() は直ちに終了させるため、無視できる SIGTERM
            // は存在しない。
            worker.toHandle().destroy();
            Thread.sleep(500);
            assertTrue(worker.isAlive(),
                    "--ignore-term must swallow SIGTERM");
        } finally {
            worker.destroyForcibly().waitFor(10, TimeUnit.SECONDS);
        }
    }

    /**
     * The mirror arm: without {@code --ignore-term} the fake worker's
     * default SIGTERM handler must let destroy() stop it — otherwise the
     * escalation tests prove nothing. The ready line must be read first:
     * it is written from the listen callback, so it reaches this process
     * only after the top-level handler installation has run, and
     * destroying earlier would kill the worker through SIGTERM's default
     * disposition and prove nothing about the handler. POSIX-only, like the
     * arm it mirrors: on Windows destroy() terminates outright.
     *
     * 対になる検査。--ignore-term の指定がなければ、模擬ワーカーの通常の SIGTERM ハンドラーにより
     * destroy() で停止できる必要がある。そうでなければ段階的な停止のテストは何も証明しない。
     * 待ち受けのコールバックが出す準備完了行は、トップレベルのハンドラーの設定後にしか届かないので、
     * 先にその行を読む。早く停止すると SIGTERM の既定動作で終了し、ハンドラーを検証できない。
     * 対になる分岐と同じく POSIX 限定で、Windows の destroy() は即座に終了させる。
     */
    @Test
    @org.junit.jupiter.api.condition.DisabledOnOs(
            org.junit.jupiter.api.condition.OS.WINDOWS)
    void defaultWorkerExitsOnSigterm() throws Exception {
        LocalProcessRuntimeProvisionerTest.requireNode();
        Process worker = start(JSON.writeValueAsBytes(fixtures().get("boot")));
        try {
            BufferedReader stdout = new BufferedReader(new InputStreamReader(
                    worker.getInputStream(), StandardCharsets.UTF_8));
            assertTrue(stdout.readLine() != null,
                    "worker never became ready");
            worker.toHandle().destroy();
            assertTrue(worker.waitFor(2, TimeUnit.SECONDS),
                    "a default worker must exit on SIGTERM");
        } finally {
            worker.destroyForcibly().waitFor(10, TimeUnit.SECONDS);
        }
    }

    private static Process start(byte[] boot) throws IOException {
        Path script = Path.of("src/test/resources/fake-attestation-worker.mjs")
                .toAbsolutePath();
        assumeTrue(Files.isRegularFile(script));
        Process worker = new ProcessBuilder("node", script.toString()).start();
        try (OutputStream stdin = worker.getOutputStream()) {
            stdin.write(boot);
        }
        return worker;
    }

    private static HttpResponse<String> post(URI origin, String path,
            JsonNode body) throws IOException, InterruptedException {
        return post(origin, path, JSON.writeValueAsBytes(body));
    }

    private static HttpResponse<String> post(URI origin, String path,
            byte[] body) throws IOException, InterruptedException {
        return HttpClient.newHttpClient().send(
                HttpRequest.newBuilder(origin.resolve(path))
                        .header("Content-Type", "application/json")
                        .POST(HttpRequest.BodyPublishers.ofByteArray(body))
                        .build(),
                HttpResponse.BodyHandlers.ofString());
    }

    private static List<String> fieldNames(JsonNode node) {
        List<String> names = new ArrayList<>();
        node.fieldNames().forEachRemaining(names::add);
        names.sort(null);
        return names;
    }

    private static JsonNode fixtures() throws IOException {
        Path current = Path.of(System.getProperty("user.dir"))
                .toAbsolutePath();
        for (int depth = 0; depth < 6 && current != null; depth++) {
            Path candidate = current.resolve(Path.of("packages", "cli", "src",
                    "serve", "contracts", "managed-context-v1.fixtures.json"));
            if (Files.isRegularFile(candidate)) {
                return JSON.readTree(candidate.toFile());
            }
            current = current.getParent();
        }
        throw new AssertionError("cannot locate the shared contract fixtures");
    }
}
