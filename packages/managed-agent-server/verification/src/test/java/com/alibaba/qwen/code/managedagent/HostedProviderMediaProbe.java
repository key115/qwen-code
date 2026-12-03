package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.config.runtime.EmbeddedRuntimeBroker;
import com.alibaba.qwen.code.runtimebroker.adapter.HttpRuntimeTransport;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import org.springframework.boot.web.servlet.context.ServletWebServerApplicationContext;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.util.ReflectionTestUtils;

import java.net.ProxySelector;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.time.Duration;
import java.util.Arrays;
import java.util.HexFormat;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Supplier;

import static org.assertj.core.api.Assertions.assertThat;

// 【補足】このファイルの役割: HostedWorkspaceToolTurnIT の provider-media シナリオ（M4）で使う Java 側の検査器（probe）。
// Node 側ドライバー integration-tests/helpers/hosted-provider-media-driver.ts と組になり、
// read_file が返す画像・PDF などのメディア結果が「一度だけ実行され、DB に不変のまま記録され、
// 応答喪失や Runtime Broker の再起動を経ても同じ結果が返る」ことを検証する。
// 仕組みは 2 つの HTTP コンテキスト（gateServer 上）で構成される:
// 1. "/"       : Broker → ワーカー（managed-runtime-worker）への HTTP をこのサーバー経由のプロキシにし、
//                execute 呼び出しの回数・参照（reference）を記録する。lost-execute ケースでは応答を 1 回だけ捨てる。
// 2. "/media/" : ドライバーが /media/<sessionId>/<phase> を呼ぶと、その時点の MySQL 上の状態を検査して JSON で返す。
// さらにワーカー起動コマンドに provider-media-read-probe.mjs を --import で差し込み、
// ファイル読み取り回数（.provider-media-reads.json）を記録させる。
// 内部フィールドの差し替えは ReflectionTestUtils（Spring のテスト用リフレクションヘルパー）で行う。
final class HostedProviderMediaProbe implements AutoCloseable {
    // 【補足】主な状態:
    // - dispatches / executed : ランタイムセッション ID ごとの、プロキシを通った execute の回数と参照 JSON
    // - references / hashes / lengths : prepared / settled 時点で記録した値。以降のフェーズで不変かを比べる
    // - processes : 後片付けで止めるワーカープロセス群、finished : execute 応答が返った Harness セッション
    // - failure : HTTP ハンドラ内で起きた最初の失敗（ハンドラのスレッドでは例外がテストに届かないため保存する）
    // - dropped : lost-execute で捨てた応答の数（1 回だけ捨てる）
    // スレッドをまたいで読み書きされるため ConcurrentHashMap / volatile を使っている。
    private static final ObjectMapper JSON = new ObjectMapper();
    private final JdbcTemplate jdbc;
    private final String tenant;
    private final List<Map<String, Object>> sessions;
    private final EmbeddedRuntimeBroker original;
    private final Supplier<ServletWebServerApplicationContext> restart;
    private volatile Object provisioner;
    private final HttpClient upstream = HttpClient.newBuilder().version(HttpClient.Version.HTTP_1_1).build();
    private final HttpClient forwarded;
    private final Map<String, Integer> dispatches = new ConcurrentHashMap<>();
    private final Map<String, JsonNode> executed = new ConcurrentHashMap<>();
    private final Map<String, JsonNode> references = new ConcurrentHashMap<>();
    private final Map<String, String> hashes = new ConcurrentHashMap<>();
    private final Map<String, Integer> lengths = new ConcurrentHashMap<>();
    private final Set<ProcessHandle> processes = ConcurrentHashMap.newKeySet();
    private final Set<String> finished = ConcurrentHashMap.newKeySet();
    private final ExecutorService executor = Executors.newVirtualThreadPerTaskExecutor();
    private final AtomicReference<Throwable> failure = new AtomicReference<>();
    private volatile EmbeddedRuntimeBroker restarted;
    private volatile ServletWebServerApplicationContext restartedSpring;
    private volatile int dropped;

    HostedProviderMediaProbe(JdbcTemplate jdbc, String tenant, List<Map<String, Object>> sessions,
            EmbeddedRuntimeBroker broker, HttpServer server,
            Supplier<ServletWebServerApplicationContext> restart) {
        this.jdbc = jdbc;
        this.tenant = tenant;
        this.sessions = sessions;
        original = broker;
        this.restart = restart;
        // 【補足】コンストラクターの処理:
        // 1. HTTP サーバーのハンドラを仮想スレッド（Java 21 の軽量スレッド）で実行させる。
        // 2. ワーカー起動コマンドに読み取り計測プローブを差し込む（injectReadProbe）。
        // 3. Broker の HTTP トランスポートを「このサーバーを HTTP プロキシとして使うクライアント」に差し替える。
        //    これで Broker → ワーカーの全リクエストが下の "/" ハンドラ（forward）を通る。
        // 4. "/" と "/media/" のハンドラを登録する。
        server.setExecutor(executor);
        Object service = ReflectionTestUtils.getField(broker, "service");
        Object transport = ReflectionTestUtils.getField(service, "transport");
        provisioner = injectReadProbe(broker);
        forwarded = HttpClient.newBuilder().version(HttpClient.Version.HTTP_1_1)
                .proxy(ProxySelector.of(server.getAddress())).build();
        ReflectionTestUtils.setField(transport, "delegate", new HttpRuntimeTransport(forwarded));
        server.createContext("/", exchange -> {
            try {
                forward(exchange);
            } catch (Throwable cause) {
                // Payloads are private evidence: do not print JsonNode assertion diffs.
                // ペイロードは非公開の証跡であるため、JsonNode のアサーションの差分を出力しない。
                recordFailure(cause, "worker proxy");
            } finally {
                exchange.close();
            }
        });
        server.createContext("/media/", exchange -> {
            try {
                assertThat(failure.get()).as("M4 worker proxy").isNull();
                String[] route = exchange.getRequestURI().getPath().split("/");
                assertThat(route).hasSize(4);
                var session = sessions.stream().filter(value -> value.get("sessionId").equals(route[2]))
                        .findFirst().orElseThrow();
                JsonNode fields = JSON.readTree(exchange.getRequestBody());
                Map<String, Object> answer = check(session, route[3], fields);
                byte[] body = JSON.writeValueAsBytes(answer);
                exchange.sendResponseHeaders(200, body.length);
                exchange.getResponseBody().write(body);
            } catch (Throwable cause) {
                recordFailure(cause, "ledger probe");
                exchange.sendResponseHeaders(500, -1);
            } finally {
                exchange.close();
            }
        });
    }

    // 【補足】ローカルプロセス用プロビジョナーの起動コマンド [node, <cli.js>, managed-runtime-worker] を
    // [node, --import, <read-probe.mjs の file URL>, <cli.js>, managed-runtime-worker] に書き換える。
    // read-probe.mjs のパスは cli.js（<repo>/dist/cli.js）の 2 階層上＝リポジトリルートから解決する。
    // Broker 再起動後も新しいプロビジョナーに同じ差し込みが必要なので、check("restart") からも呼ばれる。
    private Object injectReadProbe(EmbeddedRuntimeBroker broker) {
        Object service = ReflectionTestUtils.getField(broker, "service");
        Object provisioner = ReflectionTestUtils.getField(ReflectionTestUtils.getField(service, "provisioner"), "delegate");
        List<?> command = (List<?>) ReflectionTestUtils.getField(provisioner, "command");
        assertThat(command.size()).isEqualTo(3);
        assertThat(command.get(2)).isEqualTo("managed-runtime-worker");
        Path cli = Path.of(command.get(1).toString());
        Path readProbe = cli.getParent().getParent().resolve("integration-tests/helpers/provider-media-read-probe.mjs");
        ReflectionTestUtils.setField(provisioner, "command", List.of(command.get(0).toString(), "--import",
                readProbe.toUri().toString(), cli.toString(), "managed-runtime-worker"));
        return provisioner;
    }

    // 【補足】失敗を最初の 1 件だけ保存し、標準エラーにも出す。メッセージには例外の型とこのクラス内の
    // 発生メソッド・行番号だけを含め、ペイロード（メディアの中身など）は含めない。
    private void recordFailure(Throwable cause, String stage) {
        String site = Arrays.stream(cause.getStackTrace())
                .filter(frame -> frame.getClassName().equals(HostedProviderMediaProbe.class.getName()))
                .findFirst().map(frame -> frame.getMethodName() + ":" + frame.getLineNumber()).orElse("unknown");
        String message = "M4_MEDIA_PROBE " + stage + " " + cause.getClass().getSimpleName() + " at " + site;
        if (failure.compareAndSet(null, new IllegalStateException(message))) {
            System.err.println(message);
        }
    }

    // 【補足】プロキシとして受けたリクエストを本来の宛先へ転送し、応答を返す。
    // - v2 API が使われていないこと、provider 制御エンドポイントならプロトコル名が正しいことを確認する。
    // - execute の場合は、参照（7 フィールド）を記録し実行回数を数え、ワーカープロセスを捕捉する。
    // - 認証・リース関連ヘッダー（Authorization, X-Qwen-Managed-Lease-*）だけを引き継いで転送する。
    // - execute 応答には responseParts が無く result.llmContent があることを確認する（メディアの載せ方の契約）。
    // - lost-execute ケースの初回は、ディスク上の proof.pdf を別内容に差し替えたうえで応答を返さずに捨てる。
    //   再試行時に再実行されていれば内容が変わって検出できる（＝結果が DB から再生されたかを判別できる）。
    private void forward(HttpExchange exchange) throws Exception {
        assertThat(exchange.getRequestMethod()).isEqualTo("POST");
        assertThat(exchange.getRequestURI().getHost()).isEqualTo("127.0.0.1");
        String path = exchange.getRequestURI().getPath();
        assertThat(path).doesNotContain("/v2/");
        byte[] bytes = exchange.getRequestBody().readAllBytes();
        JsonNode body = JSON.readTree(bytes);
        String kind = body.path("operation").path("kind").asText();
        boolean provider = path.equals("/internal/managed-runtime/provider/v1/control");
        if (provider) {
            assertThat(body.path("providerProtocol").asText()).isEqualTo("managed-runtime-provider/1");
        }
        if (kind.equals("execute")) {
            assertThat(provider).isTrue();
            JsonNode reference = body.path("operation").path("reference");
            assertThat(reference.size()).isEqualTo(7);
            String runtimeId = reference.path("sessionId").asText();
            dispatches.merge(runtimeId, 1, Integer::sum);
            executed.put(runtimeId, reference);
            captureProcesses();
        }
        HttpRequest.Builder request = HttpRequest.newBuilder(exchange.getRequestURI())
                .timeout(Duration.ofSeconds(40)).POST(HttpRequest.BodyPublishers.ofByteArray(bytes));
        for (String header : List.of("Authorization", "Cache-Control", "Content-Type",
                "X-Qwen-Managed-Lease-Id", "X-Qwen-Managed-Lease-Epoch")) {
            String value = exchange.getRequestHeaders().getFirst(header);
            if (value != null) {
                request.header(header, value);
            }
        }
        var response = upstream.send(request.build(), HttpResponse.BodyHandlers.ofByteArray());
        if (kind.equals("execute")) {
            assertThat(response.statusCode()).isEqualTo(200);
            JsonNode result = JSON.readTree(response.body()).path("result");
            assertThat(result.has("responseParts")).isFalse();
            assertThat(result.path("result").has("llmContent")).isTrue();
            String harness = body.path("session").path("harnessSessionId").asText();
            finished.add(harness);
            var session = sessions.stream().filter(value -> value.get("sessionId").equals(harness))
                    .findFirst().orElseThrow();
            if (session.get("fault").equals("lost-execute") && dropped == 0) {
                Path file = Path.of(session.get("directory").toString()).resolve("proof.pdf");
                Files.write(file, Files.readAllBytes(file.resolveSibling("proof.pdf.replacement")));
                dropped++;
                return;
            }
        }
        for (String header : List.of("Content-Type", "Cache-Control")) {
            response.headers().firstValue(header).ifPresent(value -> exchange.getResponseHeaders().set(header, value));
        }
        exchange.sendResponseHeaders(response.statusCode(), response.body().length);
        exchange.getResponseBody().write(response.body());
    }

    // 【補足】ma_tool_execution からこのセッションのツール実行行を取得する。各セッションで実行は 1 回だけのはず。
    private Map<String, Object> execution(Map<String, Object> session) {
        var rows = jdbc.queryForList("SELECT * FROM ma_tool_execution WHERE harness_session_id = ?",
                session.get("sessionId"));
        assertThat(rows.size()).as("one SQL invocation per Session").isEqualTo(1);
        return rows.getFirst();
    }

    // 【補足】ドライバーから /media/<sessionId>/<phase> で呼ばれる検査本体。phase ごとの意味:
    // - worker-done : execute 応答がプロキシを通過したか（待機用）
    // - dropped     : lost-execute の応答を捨て終えたか
    // - restart     : 全セッションが released であることを確かめてから、元の Broker を閉じ、ワーカー停止を待ち、
    //                 Spring アプリを再起動して新しい Broker の URL を返す
    // - prepared    : 実行前（PREPARED、dispatch_generation=0、execute 0 回）で参照が記録どおり
    // - settled 以降: SETTLED・execute ちょうど 1 回・結果 JSON の SHA-256 とバイト長が初回と同一
    // - released / restarted : ランタイムセッションが RELEASED で実行ストレージの紐付けが外れていること。
    //                 さらに再起動後もファイル読み取り回数が増えていない（＝メディアを読み直していない）こと
    private Map<String, Object> check(Map<String, Object> session, String phase, JsonNode fields) throws Exception {
        String harness = session.get("sessionId").toString();
        if (phase.equals("worker-done")) {
            return Map.of("done", finished.contains(harness));
        }
        if (phase.equals("dropped")) {
            assertThat(session.get("fault")).isEqualTo("lost-execute");
            return Map.of("done", dropped == 1);
        }
        if (phase.equals("restart")) {
            assertThat(restarted).isNull();
            for (var value : sessions) {
                check(value, "released", JSON.createObjectNode());
            }
            original.close();
            for (var process : processes) {
                if (process.isAlive()) {
                    process.onExit().get(10, TimeUnit.SECONDS);
                }
                assertThat(process.isAlive()).as("original media worker stopped").isFalse();
            }
            restartedSpring = restart.get();
            restarted = restartedSpring.getBean(EmbeddedRuntimeBroker.class);
            provisioner = injectReadProbe(restarted);
            return Map.of("brokerUrl", "http://127.0.0.1:"
                    + restartedSpring.getWebServer().getPort());
        }
        var row = execution(session);
        String runtimeId = row.get("runtime_session_id").toString();
        JsonNode reference = JSON.readTree(row.get("reference_json").toString());
        if (phase.equals("prepared")) {
            assertThat(reference.size()).isEqualTo(7);
            assertThat(reference.equals(fields.path("reference"))).as("original seven-field reference").isTrue();
            references.put(harness, reference);
            assertThat(row.get("execution_call_id")).isEqualTo(fields.path("executionCallId").asText());
        }
        assertThat(reference.equals(references.get(harness))).as("immutable SQL reference").isTrue();
        boolean prepared = phase.equals("prepared");
        assertThat(row.get("execution_state")).isEqualTo(prepared ? "PREPARED" : "SETTLED");
        assertThat(((Number) row.get("dispatch_generation")).longValue()).isEqualTo(prepared ? 0 : 1);
        assertThat(dispatches.getOrDefault(runtimeId, 0)).as("physical provider execute count").isEqualTo(prepared ? 0 : 1);
        if (!prepared) {
            assertThat(reference.equals(executed.get(runtimeId))).as("executed original reference").isTrue();
            assertThat(row.get("execution_status")).isEqualTo(session.get("fault").equals("pdf-too-large") ? "error" : "success");
            byte[] encoded = JSON.writeValueAsBytes(JSON.readTree(row.get("result_json").toString()));
            String hash = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(encoded));
            if (phase.equals("settled")) {
                hashes.put(harness, hash);
                lengths.put(harness, encoded.length);
            }
            assertThat(hash).isEqualTo(hashes.get(harness));
            assertThat(encoded.length).isEqualTo(lengths.get(harness));
            if (fields.has("resultHash")) {
                assertThat(hash).isEqualTo(fields.path("resultHash").asText());
            }
            if (fields.has("resultBytes")) {
                assertThat(encoded.length).isEqualTo(fields.path("resultBytes").asInt());
            }
        }
        String storageId = "storage-" + sessions.indexOf(session);
        String physical = jdbc.queryForObject("SELECT physical_id FROM ma_storage"
                + " WHERE tenant_id = ? AND storage_id = ?", String.class,
                tenant, storageId);
        assertThat(physical).isNotBlank();
        var member = jdbc.queryForMap("SELECT binding_id, runtime_generation, session_state,"
                + " execution_storage_id, is_rewind_pending FROM ma_runtime_session"
                + " WHERE tenant_id = ? AND harness_session_id = ? AND runtime_session_id = ?",
                tenant, harness, runtimeId);
        boolean released = phase.equals("released") || phase.equals("restarted");
        assertThat(member.get("binding_id")).as("original runtime binding").isEqualTo(row.get("binding_id"));
        assertThat(member.get("runtime_generation")).as("original runtime generation").isEqualTo(row.get("runtime_generation"));
        assertThat(member.get("execution_storage_id")).as("physical execution membership")
                .isEqualTo(released ? null : physical);
        assertThat(member.get("is_rewind_pending")).as("shared execution membership").isEqualTo(false);
        assertThat(member.get("session_state")).isEqualTo(released ? "RELEASED" : "READY");
        if (phase.equals("restarted")) {
            assertThat(restarted).isNotNull();
            assertThat(Files.readString(Path.of(session.get("directory").toString())
                    .resolve(".provider-media-reads.json"))).isEqualTo(readCounts.get(harness));
        }
        if (phase.equals("released")) {
            readCounts.put(harness, Files.readString(Path.of(session.get("directory").toString())
                    .resolve(".provider-media-reads.json")));
        }
        return Map.of("checked", phase);
    }

    private final Map<String, String> readCounts = new ConcurrentHashMap<>();

    // 【補足】ドライバーの最終レポートを受けて、プローブ内部で失敗が起きていないこと、再起動後の状態、
    // 応答を 1 回だけ捨てたことを確認し、ログに M4_MEDIA_LEDGER 行を出す。HostedWorkspaceToolTurnIT から呼ばれる。
    void assertReport(Map<String, Object> session, JsonNode report) throws Exception {
        assertThat(failure.get()).as("M4 probe").isNull();
        check(session, "restarted", report);
        assertThat(dropped).isEqualTo(1);
        assertThat(execution(session).get("execution_call_id")).isEqualTo(report.path("executionCallId").asText());
        System.out.println("M4_MEDIA_LEDGER " + session.get("fault") + " dispatch=1 restarted=true owner=released");
    }

    // 【補足】プロビジョナーが所有するワーカープロセス（とその子孫）を記録する。生きているものは
    // --import 付きで、パッケージ済みの dist/cli.js から起動されていることも確認する。
    private void captureProcesses() {
        for (Object value : ((Map<?, ?>) ReflectionTestUtils.getField(provisioner, "owned")).values()) {
            Process process = (Process) ReflectionTestUtils.getField(value, "process");
            if (process.isAlive()) {
                String[] arguments = process.info().arguments().orElseThrow();
                assertThat(List.of(arguments)).contains("--import", "managed-runtime-worker");
                assertThat(List.of(arguments).stream().anyMatch(argument -> argument.endsWith("/dist/cli.js")))
                        .as("packaged worker entry").isTrue();
            }
            processes.add(process.toHandle());
            processes.addAll(process.descendants().toList());
        }
    }

    // 【補足】テスト終了時の後片付け: スレッドプール・再起動した Spring・HTTP クライアントを閉じ、
    // 記録したワーカープロセスを強制終了して終了を待つ。
    @Override
    public void close() throws Exception {
        executor.shutdownNow();
        if (restartedSpring != null) {
            restartedSpring.close();
        }
        forwarded.shutdownNow();
        upstream.shutdownNow();
        captureProcesses();
        processes.forEach(ProcessHandle::destroyForcibly);
        for (var process : processes) {
            if (process.isAlive()) {
                process.onExit().get(10, TimeUnit.SECONDS);
            }
        }
    }
}
