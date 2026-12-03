package com.alibaba.qwen.code.managedagent;

// 【補足】このファイルの役割: 実際の Qwen Code CLI（dist/cli.js）を "serve --profile hosted-harness"
// で子プロセスとして起動し、Java SDK（HostedHarnessClient）から「サイドクエリ（side query）」を
// 投入・状態確認・キャンセルできることを検証する結合テスト（IT = Integration Test）。
// サイドクエリとは、Session に attach せずに（＝本来のターンを開始せずに）モデルへ単発の質問
// （例: /btw のような横道の質問）を投げる機能。検証の要点は次のとおり。
// - 同じクエリを再投入しても冪等（idempotent）で、モデル呼び出しは各クエリ 1 回だけ（失敗時もリトライしない）。
// - キャンセルすると結果が "interrupted" になり、それまでのストリーム出力は保持される。
// - 実行中も Instance のカウンター（attachedSessions など）は 0 のまま＝Session を開かない（cold のまま）。
// - Runtime Broker への呼び出しは 0 回（サイドクエリは Runtime を使わない）。
// コールバック用の HttpServer 1 つで、Session Store 役（/sessions/...）とモデル API 役（/model-...）を兼ねる。
import com.alibaba.qwen.code.daemon.HostedHarnessClient;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import org.apache.commons.codec.digest.DigestUtils;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.BooleanSupplier;

import static org.assertj.core.api.Assertions.assertThat;

class HostedSideQueryProcessIT {
    // 【補足】テスト用の固定値と、HTTP コールバック（別スレッド）から記録される観測結果。
    // - submissions: クエリ ID → 投入したリクエスト本文。コールバックで claim 等を照合するのに使う。
    // - results: クエリ ID → Hosted Harness が "result" コールバックで送ってきた最新の状態。
    // - attempts: クエリ ID → モデル API が呼ばれた回数（リトライが無いことの確認用）。
    // - staged: 入力 Resource を stage したクエリ ID の一覧。
    // - brokerCalls: 想定外（Runtime Broker 宛て）のリクエスト数。0 であるべき。
    // - releaseModel: "cancel" クエリのモデル応答をストリームの途中で止めておくためのラッチ（CountDownLatch）。
    private static final String DIGEST = "sha256:" + "a".repeat(64);
    private static final String MODEL = "same-explicit-model";
    private static final String TOKEN = "ephemeral-side-query-fixture-token";
    private final ObjectMapper json = new ObjectMapper();
    private final Map<String, Map<String, Object>> submissions = new ConcurrentHashMap<>();
    private final Map<String, JsonNode> results = new ConcurrentHashMap<>();
    private final Map<String, AtomicInteger> attempts = new ConcurrentHashMap<>();
    private final List<String> staged = new CopyOnWriteArrayList<>();
    private final AtomicInteger brokerCalls = new AtomicInteger();
    private final AtomicReference<Throwable> failure = new AtomicReference<>();
    private final CountDownLatch releaseModel = new CountDownLatch(1);

    @Test
    @Timeout(60)
    void javaSdkRunsAndCancelsInstanceQueriesWithoutAttachingSessions() throws Exception {
        // 【補足】準備: 一時ディレクトリ配下に workspace / config を作り、Node の --import で読み込ませる
        // isolated-home.mjs で os.homedir() を一時ディレクトリに差し替える（開発者の ~/.qwen 設定を読まないため）。
        Path cli = Path.of(System.getProperty("qwen.cli.entry", "../../../dist/cli.js")).toAbsolutePath();
        assertThat(cli).isRegularFile();
        Path temporary = Files.createTempDirectory(Path.of("/tmp"), "qwen-managed-side-query-process-");
        Path workspace = Files.createDirectory(temporary.resolve("workspace"));
        Path config = Files.createDirectory(temporary.resolve("config"));
        Files.writeString(config.resolve("settings.json"), "{\"telemetry\":{\"enabled\":false}}");
        Path isolation = temporary.resolve("isolated-home.mjs");
        Files.writeString(isolation, "import os from 'node:os';\n"
                + "import { syncBuiltinESMExports } from 'node:module';\n"
                + "os.homedir = () => " + json.writeValueAsString(temporary.toString()) + ";\n"
                + "syncBuiltinESMExports();\n");
        // 【補足】Hosted Harness の待ち受けポートを予約し、コールバック先の HttpServer を仮想スレッド
        // （Java 21 の virtual thread）で起動する。--managed-runtime-broker-url にもこの URL を渡すが、
        // サイドクエリでは Broker が呼ばれないことを brokerCalls で確認する。
        int harnessPort = HostedGateTestSupport.reservePort();
        HttpServer callback = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        ExecutorService callbackExecutor = Executors.newVirtualThreadPerTaskExecutor();
        callback.setExecutor(callbackExecutor);
        String callbackUrl = "http://127.0.0.1:" + callback.getAddress().getPort();
        // 【補足】全パス（"/"）を handle() に集約し、パスの接頭辞で Store 役・モデル役・想定外（Broker 宛て）を振り分ける。
        callback.createContext("/", exchange -> handle(exchange, callbackUrl));
        callback.start();
        Path log = temporary.resolve("harness.log");
        Process process = null;
        try {
            ProcessBuilder builder = new ProcessBuilder(System.getProperty("qwen.node", "node"),
                    "--import", isolation.toString(), cli.toString(), "serve", "--profile", "hosted-harness", "--http-bridge",
                    "--hosted-harness-capability-digest", DIGEST, "--hostname", "127.0.0.1",
                    "--port", Integer.toString(harnessPort), "--no-web", "--safe-mode", "--bare",
                    "--managed-runtime-broker-url", callbackUrl)
                    .directory(workspace.toFile()).redirectErrorStream(true).redirectOutput(log.toFile());
            // 【補足】環境変数は一旦すべて消し、PATH 等の最低限だけ引き継ぐ。開発者環境の API キーや設定が
            // 混入してテスト結果が変わるのを防ぐため。トークン類はすべてテスト用の使い捨て値。
            Map<String, String> environment = builder.environment();
            environment.clear();
            for (String name : List.of("PATH", "SystemRoot", "WINDIR", "COMSPEC", "PATHEXT")) {
                if (System.getenv(name) != null) {
                    environment.put(name, System.getenv(name));
                }
            }
            environment.put("QWEN_HOME", config.toString());
            environment.put("QWEN_RUNTIME_DIR", temporary.resolve("runtime").toString());
            environment.put("QWEN_SERVER_TOKEN", TOKEN);
            environment.put("QWEN_MANAGED_RUNTIME_BROKER_TOKEN", "ephemeral-broker-token");
            environment.put("QWEN_HOSTED_HARNESS_INSTANCE_ID", "side-query-process-fixture");
            environment.put("QWEN_CODE_SYSTEM_SETTINGS_PATH", temporary.resolve("system.json").toString());
            environment.put("QWEN_CODE_SYSTEM_DEFAULTS_PATH", temporary.resolve("defaults.json").toString());
            environment.put("QWEN_CODE_TRUSTED_FOLDERS_PATH", temporary.resolve("trust.json").toString());
            environment.put("TMPDIR", temporary.toString());
            process = builder.start();
            Process child = process;
            String harnessUrl = "http://127.0.0.1:" + harnessPort;
            // 【補足】Harness が起動し、capabilities に "side-query/1" 機能を広告するまでポーリングで待つ。
            // 起動途中の接続失敗（RuntimeException）は「まだ準備中」とみなして false を返す。
            await(() -> {
                assertThat(child.isAlive()).as("Hosted process output: %s", read(log)).isTrue();
                try (var client = client(harnessUrl)) {
                    return client.capabilities().getFeatures().contains("side-query/1");
                } catch (RuntimeException starting) {
                    return false;
                }
            });
            try (var client = client(harnessUrl)) {
                // 【補足】claim はこの Harness インスタンスを所有していることを示す情報（instanceId + bootId + generation +
                // token）。すべてのサイドクエリ API とコールバックに同じ claim が付くことを検証する。
                Map<String, Object> claim = Map.of("instanceId", "side-query-process-fixture",
                        "bootId", client.capabilities().getBootId(), "generation", 1, "token", TOKEN);
                assertCold(client);
                // 【補足】シナリオ 1: 正常系 "a" と "b"。完了後に同じ本文で再投入しても同じ queryId が返り、
                // モデル呼び出し回数が 1 のまま（冪等）であることを確認する。
                for (String query : List.of("a", "b")) {
                    Map<String, Object> body = submission(query, claim, callbackUrl);
                    assertThat(client.submitSideQuery(body).get("queryId")).isEqualTo(query);
                    await(() -> results.containsKey(query));
                    assertThat(results.get(query).path("status").asText()).isEqualTo("completed");
                    assertThat(results.get(query).path("text").asText()).isEqualTo("answer-" + query);
                    assertThat(client.submitSideQuery(body).get("queryId")).isEqualTo(query);
                    await(() -> Boolean.FALSE.equals(client.readSideQuery(query, claim).get("active")));
                    assertThat(attempts.get(query).get()).isEqualTo(1);
                }
                // 【補足】シナリオ 2: モデル API が 503 を返す "failure"。結果は "failed" になり、リトライされない（attempts=1）。
                client.submitSideQuery(submission("failure", claim, callbackUrl));
                await(() -> results.containsKey("failure"));
                assertThat(results.get("failure").path("status").asText()).isEqualTo("failed");
                await(() -> Boolean.FALSE.equals(client.readSideQuery("failure", claim).get("active")));
                assertThat(attempts.get("failure").get()).isEqualTo(1);

                // 【補足】シナリオ 3: "cancel"。モデル応答を途中で止めた状態（status=running で部分テキストあり）で
                // 再投入しても新規実行されないこと、キャンセル後に "interrupted" となり部分テキストが残ることを確認する。
                Map<String, Object> cancellation = submission("cancel", claim, callbackUrl);
                client.submitSideQuery(cancellation);
                await(() -> results.containsKey("cancel")
                        && results.get("cancel").path("status").asText().equals("running")
                        && results.get("cancel").path("text").asText().equals("answer-cancel"));
                assertThat(client.readSideQuery("cancel", claim).get("active")).isEqualTo(true);
                assertThat(client.submitSideQuery(cancellation).get("active")).isEqualTo(true);
                assertThat(attempts.get("cancel").get()).isEqualTo(1);
                assertCold(client);
                assertThat(client.cancelSideQuery("cancel", claim).get("queryId")).isEqualTo("cancel");
                await(() -> results.containsKey("cancel")
                        && results.get("cancel").path("status").asText().equals("interrupted"));
                assertThat(results.get("cancel").path("text").asText()).isEqualTo("answer-cancel");
                await(() -> Boolean.FALSE.equals(client.readSideQuery("cancel", claim).get("active")));
                assertThat(attempts.get("cancel").get()).isEqualTo(1);
                releaseModel.countDown();
                assertCold(client);
                assertThat(brokerCalls.get()).isZero();
                assertThat(staged).containsExactlyInAnyOrder("a", "b", "failure", "cancel");
                assertThat(failure.get()).isNull();
                System.out.println("SIDE_QUERY_PROCESS_EVIDENCE capability=side-query/1"
                        + " sdkSubmitStatusCancel=true sameModelSeparateEndpoints=true"
                        + " modelAttemptsPerQuery=1 failureRetries=0 attachedSessions=0 brokerCalls=0");
            }
        // 【補足】後片付け: 止めているモデル応答を解放し、子プロセスを通常終了→5 秒で強制終了の順に止める。
        } finally {
            releaseModel.countDown();
            if (process != null) {
                process.destroy();
                if (!process.waitFor(5, TimeUnit.SECONDS)) {
                    process.destroyForcibly();
                    assertThat(process.waitFor(3, TimeUnit.SECONDS)).isTrue();
                }
            }
            callback.stop(0);
            callbackExecutor.shutdownNow();
        }
    }

    // 【補足】Java SDK のクライアントを生成する。heartbeatInterval=0 でハートビートを無効化している。
    private HostedHarnessClient client(String baseUrl) {
        return HostedHarnessClient.builder().baseUri(URI.create(baseUrl)).bearerToken(TOKEN)
                .capabilityDigest(DIGEST).requestTimeout(Duration.ofSeconds(2))
                .connectTimeout(Duration.ofSeconds(1)).heartbeatInterval(Duration.ZERO).build();
    }

    // 【補足】サイドクエリ投入リクエストを組み立てる。store.baseUrl はこのテストのコールバック URL で、
    // Harness はそこへ input / model-config / stage / running / heartbeat / result を問い合わせ・報告してくる。
    private Map<String, Object> submission(String query, Map<String, Object> claim, String callbackUrl) {
        Map<String, Object> body = Map.of("queryId", query, "sessionId", "cold-session-" + query,
                "claim", claim, "modelConfigDigest", "sha256:" + DigestUtils.sha256Hex(query),
                "deadlineAt", System.currentTimeMillis() + 30_000,
                "store", Map.of("baseUrl", callbackUrl + "/sessions/cold-session-" + query + "/side-queries/" + query,
                        "token", TOKEN, "tenantId", "tenant"));
        submissions.put(query, body);
        return body;
    }

    // 【補足】コールバック HttpServer の全リクエストを処理する:
    // 1. /sessions/ と /model- 以外（＝Runtime Broker 宛て）は呼ばれてはいけないので記録して 500 を返す。
    // 2. /model-{query}/... はモデル API の模擬として model() に委譲する。
    // 3. /sessions/cold-session-{query}/side-queries/{query}/{operation} は Session Store の模擬。
    //    認証ヘッダー・テナント・claim を検証したうえで、operation ごとの固定応答を返す。
    //    segments[4] がクエリ ID、末尾要素が operation（例: "input", "result"）。
    // 例外はすべて failure に記録して 500 を返し、テスト本体の最後で failure が null か確認する。
    private void handle(HttpExchange exchange, String callbackUrl) throws IOException {
        try {
            String path = exchange.getRequestURI().getPath();
            if (!path.startsWith("/sessions/") && !path.startsWith("/model-")) {
                brokerCalls.incrementAndGet();
                respond(exchange, 500, Map.of("error", "Runtime must not be used"));
                return;
            }
            JsonNode request = json.readTree(exchange.getRequestBody());
            if (path.startsWith("/model-")) {
                model(exchange, path.split("/")[1].substring("model-".length()), request);
                return;
            }
            String[] segments = path.split("/");
            String query = segments[4];
            String operation = segments[segments.length - 1];
            Map<String, Object> submission = submissions.get(query);
            assertThat(exchange.getRequestHeaders().getFirst("Authorization")).isEqualTo("Bearer " + TOKEN);
            assertThat(exchange.getRequestHeaders().getFirst("X-Qwen-Tenant-Id")).isEqualTo("tenant");
            assertThat(request.path("claim")).isEqualTo(json.valueToTree(submission.get("claim")));
            Object result = switch (operation) {
                // 【補足】"input": サイドクエリの入力（質問文、空の privateHistory、モデル設定ダイジェスト、期限、
                // 参照元ジャーナル位置）を返す。Java の switch 式（->、yield）で値を返している。
                case "input" -> Map.ofEntries(Map.entry("queryId", query),
                        Map.entry("sessionId", "cold-session-" + query), Map.entry("tenantId", "tenant"),
                        Map.entry("workspaceId", "workspace"), Map.entry("kind", "btw"),
                        Map.entry("question", "question-" + query), Map.entry("privateHistory", List.of()),
                        Map.entry("processingVersion", "side-query/1"),
                        Map.entry("modelConfigDigest", submission.get("modelConfigDigest")),
                        Map.entry("deadlineAt", submission.get("deadlineAt")),
                        Map.entry("source", json.readTree("{\"journalRevision\":0,\"committedSequence\":0,"
                                + "\"lastCommitDigest\":null,\"completedTurnSequence\":0}")));
                // 【補足】"model-config": OpenAI 互換プロトコルのモデル設定を返す。base_url はクエリごとに別のパスにして、
                // 同じモデル名でもクエリごとに独立したエンドポイントが使われることを検証できるようにしている。
                case "model-config" -> Map.of("digest", submission.get("modelConfigDigest"), "config", Map.of("protocol", "openai",
                        "model", MODEL, "base_url", callbackUrl + "/model-" + query + "/v1",
                        "api_key", "fixture-key-" + query, "generation_config", Map.of("max_tokens", 100)));
                case "stage" -> {
                    assertThat(request.path("resource").path("kind").asText()).isEqualTo("managed-side-query-input");
                    staged.add(query);
                    yield Map.of();
                }
                case "input-ready" -> Map.of();
                case "running" -> Map.of("started", true);
                case "heartbeat" -> Map.of("active", true);
                case "result" -> {
                    results.put(query, request.path("update"));
                    yield Map.of();
                }
                default -> throw new AssertionError("Unexpected callback: " + operation);
            };
            respond(exchange, 200, result);
        } catch (Throwable error) {
            failure.compareAndSet(null, error);
            respond(exchange, 500, Map.of("error", error.getClass().getSimpleName()));
        } finally {
            exchange.close();
        }
    }

    // 【補足】OpenAI 互換 Chat Completions API の模擬。検証内容:
    // - パス・API キー・モデル名がクエリごとの設定どおりであること。
    // - messages に自分の質問だけが含まれ、他のクエリの質問が混ざっていないこと（クエリ間の分離）。
    // - tools が付いていないこと（サイドクエリではツール呼び出しをさせない）。
    // "failure" は 503 を返す。それ以外は SSE（text/event-stream）で "answer-{query}" を 1 チャンク送り、
    // "cancel" はそこで releaseModel が解放されるまで応答を止めたままにする（キャンセル対象を実行中に保つため）。
    private void model(HttpExchange exchange, String query, JsonNode request) throws Exception {
        attempts.computeIfAbsent(query, ignored -> new AtomicInteger()).incrementAndGet();
        assertThat(exchange.getRequestURI().getPath()).isEqualTo("/model-" + query + "/v1/chat/completions");
        assertThat(exchange.getRequestHeaders().getFirst("Authorization")).isEqualTo("Bearer fixture-key-" + query);
        assertThat(request.path("model").asText()).isEqualTo(MODEL);
        assertThat(request.path("messages").toString()).contains("question-" + query);
        for (String other : List.of("a", "b", "failure", "cancel")) {
            if (!other.equals(query)) {
                assertThat(request.path("messages").toString()).doesNotContain("question-" + other + "\"");
            }
        }
        assertThat(request.has("tools")).isFalse();
        if (query.equals("failure")) {
            respond(exchange, 503, Map.of("error", Map.of("message", "deterministic fixture failure")));
            return;
        }
        exchange.getResponseHeaders().set("Content-Type", "text/event-stream");
        exchange.sendResponseHeaders(200, 0);
        String chunk = "data: {\"id\":\"fixture\",\"object\":\"chat.completion.chunk\",\"created\":0,"
                + "\"model\":\"" + MODEL + "\",\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\","
                + "\"content\":\"answer-" + query + "\"},\"finish_reason\":null}]}\n\n";
        exchange.getResponseBody().write(chunk.getBytes(StandardCharsets.UTF_8));
        exchange.getResponseBody().flush();
        if (query.equals("cancel")) {
            assertThat(releaseModel.await(30, TimeUnit.SECONDS)).isTrue();
            return;
        }
        String done = "data: {\"id\":\"fixture\",\"object\":\"chat.completion.chunk\",\"created\":0,"
                + "\"model\":\"" + MODEL + "\",\"choices\":[{\"index\":0,\"delta\":{},"
                + "\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n";
        exchange.getResponseBody().write(done.getBytes(StandardCharsets.UTF_8));
    }

    // 【補足】JSON 応答を書き出す共通ヘルパー。
    private void respond(HttpExchange exchange, int status, Object body) throws IOException {
        byte[] bytes = json.writeValueAsBytes(body);
        exchange.getResponseHeaders().set("Content-Type", "application/json");
        exchange.sendResponseHeaders(status, bytes.length);
        exchange.getResponseBody().write(bytes);
    }

    // 【補足】Instance のカウンターがすべて 0（Session を attach しておらず、ターンもリソース保持も無い）
    // であることを確認する。サイドクエリが Session を開かないことの主要な検証。
    private static void assertCold(HostedHarnessClient client) {
        Map<?, ?> counters = (Map<?, ?>) client.readInstance().get("counters");
        for (String name : List.of("attachedSessions", "activeTurns", "openingSessions", "heldResources")) {
            assertThat(((Number) counters.get(name)).intValue()).as(name).isZero();
        }
    }

    // 【補足】条件が真になるまで 25ms 間隔で最大 15 秒待つ簡易ポーリング。
    private static void await(BooleanSupplier predicate) throws InterruptedException {
        long deadline = System.nanoTime() + Duration.ofSeconds(15).toNanos();
        while (!predicate.getAsBoolean()) {
            assertThat(System.nanoTime()).as("Timed out awaiting Hosted side-query state").isLessThan(deadline);
            Thread.sleep(25);
        }
    }

    // 【補足】ログファイルを読む。まだ作られていない場合はアサーションメッセージ用の代替文字列を返す。
    private static String read(Path path) {
        try {
            return Files.readString(path);
        } catch (IOException notReady) {
            return "No Hosted output yet";
        }
    }
}
