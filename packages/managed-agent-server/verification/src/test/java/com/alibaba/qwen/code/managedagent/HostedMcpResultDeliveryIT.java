package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.contracts.session.SessionCreationCommand;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceStorageGuard;
import com.alibaba.qwen.code.managedagent.repository.ManagedSessionStore;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import org.apache.commons.codec.digest.DigestUtils;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.api.io.CleanupMode;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.boot.builder.SpringApplicationBuilder;
import org.springframework.boot.web.servlet.context.ServletWebServerApplicationContext;
import org.springframework.jdbc.core.JdbcTemplate;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.FileTime;
import java.nio.file.attribute.PosixFilePermissions;
import java.time.Duration;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

import static com.alibaba.qwen.code.managedagent.HostedGateTestSupport.reservePort;
import static org.assertj.core.api.Assertions.assertThat;
import static org.awaitility.Awaitility.await;

// FG12f (issues #14054/#14447): result and catalog delivery on the Hosted
// MCP path. A settled result must replay from the committed record without
// a second Runtime call, an oversized result must settle at the output
// limit without leaving a hold, a catalog change announced while a call is
// in flight must not resend that call, and a late conclusive reply after an
// unknown outcome must settle from the receipt rather than call again. The
// fixture counts physical
// effects; the Broker-proxy wire counts controls.
// Real packaged Harness, durable worker, real stdio MCP server on MySQL.
// FG12f（#14054、#14447）。Hosted MCP 経路での結果とカタログの配送。確定結果は Runtime を再度呼ばず
// コミット済みレコードから再生する。過大な結果は出力上限で確定し、保持を残さない。
// 呼び出し中のカタログ変更通知でその呼び出しを再送しない。結果不明の後に決定的な応答が遅れて届い
// たら、再呼び出しをせずに受領記録から確定する。実際の副作用数はフィクスチャー、制御要求数は Broker
// プロキシで数える。MySQL に対し同梱 Harness、永続ワーカー、実際の stdio MCP サーバーを使う。
//
// 【補足】このファイルの役割: Hosted MCP の「結果・カタログ配送」障害ゲート FG12f の統合テスト（IT）。
// 構成は HostedMcpReplyLossIT（FG12a）と同じで、テスト → Harness（dist/cli.js を hosted-harness で起動）→
// Broker プロキシ（relay()。通信を記録するだけで、こちらは応答を破棄しない）→ Spring（制御プレーン＋
// Runtime Broker）→ 永続ワーカー → stdio MCP サーバー（hosted-mcp-fault-process.mjs）と繋ぐ。
// MCP フィクスチャーは特別な URI ごとに異常系を演じる:
//   ext://big    … 61KB の巨大な結果（出力上限超過）
//   ext://notify … 読み取り中に notifications/tools/list_changed（カタログ変更通知）を送る
//   ext://late   … 1 回目は不正な形式の結果、1.5 秒後に同じ要求 ID で正しい結果を送り直す
// 4 つの @Test はそれぞれ独立して環境を起動する（boot()）。実行には使い捨て MySQL とビルド済み CLI が必要。
class HostedMcpResultDeliveryIT {
    private static final String PROFILE = "hosted-workspace-mcp/1";
    private static final String TOKEN = "extension-process-fixture-token";
    private static final String CAPABILITY = "sha256:" + "a".repeat(64);
    private final ObjectMapper json = new ObjectMapper();
    private final HttpClient http = HttpClient.newBuilder()
            .connectTimeout(Duration.ofSeconds(3)).build();
    private final String tenant = UUID.randomUUID().toString();
    private final List<ProxyCall> proxyCalls =
            java.util.Collections.synchronizedList(new java.util.ArrayList<>());
    // 【補足】proxyCalls は Broker プロキシが中継した要求の要約、wire は本文まで含む生ログ。
    // 「Broker への通信が増えていない」ことの検証と、失敗時の証跡保存に使う。
    private final List<Map<String, Object>> wire = new CopyOnWriteArrayList<>();
    // 【補足】モデルスタブのスレッド内で起きた例外。waitFor() の failFast で即座にテスト失敗にする。
    private final AtomicReference<Throwable> modelFailure = new AtomicReference<>();
    // 【補足】JUnit が用意する一時ディレクトリ。成功時のみ削除し、失敗時は調査用に残す。
    @TempDir(cleanup = CleanupMode.ON_SUCCESS)
    private Path temporary;
    private Path cli;
    private Path workspace;
    private Path evidence;
    private String node;
    private String mcpDigest;
    private int port;
    private int harnessPort;
    private int brokerPort;
    private String bootId;
    private HttpServer model;
    private ExecutorService modelExecutor;
    private HttpServer brokerProxy;
    private ServletWebServerApplicationContext spring;
    private JdbcTemplate jdbc;
    private ManagedAgentStore store;
    private Process harness;

    // 【補足】確定済み結果の再生（replay）。同じ operationId で同じ操作を 2 回送ると、2 回目は
    // DB にコミット済みの結果をそのまま返し、Runtime（Broker）には一切問い合わせない
    // （invoke 回数も wire の件数も増えない）。クライアントの再送で MCP の処理が二重実行されないことの保証。
    @Test
    @Timeout(300)
    void committedResultReplaysWithoutTouchingTheRuntimeOnMySql()
            throws Exception {
        boot();
        SessionRef session = createSession();
        baseline(session);
        proxyCalls.clear();
        wire.clear();
        String operation = uuid();
        Map<String, Object> request = Map.of("operationId", operation,
                "serverId", "fixture", "request", Map.of("kind",
                        "resource_read", "uri", "ext://proof")); // 【補足】通常の読み取り
        JsonNode first = privateRequest("POST", "/session/" + session.id()
                + "/mcp/operations", request, session, 202);
        assertThat(first.path("state").asText()).isEqualTo("settled");
        assertThat(controls("mcp-invoke")).hasSize(1);
        JsonNode committed = operations(session.id()).getLast();
        assertThat(committed.path("resultRef").isNull()).isFalse();
        JsonNode stored = published(session.id(), committed.path("resultRef"));
        int invokes = controls("mcp-invoke").size();
        int exchanges = wire.size();

        JsonNode replay = privateRequest("POST", "/session/" + session.id()
                + "/mcp/operations", request, session, 202);

        assertThat(replay.path("state").asText()).isEqualTo("settled");
        assertThat(replay.path("response")).isEqualTo(stored.path("response"));
        assertThat(controls("mcp-invoke"))
                .as("a settled id replays from the committed record")
                .hasSize(invokes);
        assertThat(wire).as("no Broker exchange for the replay")
                .hasSize(exchanges);
        assertThat(operations(session.id())).hasSize(1);
        assertThat(operations(session.id()).getLast().path("resultRef")
                .toString()).isEqualTo(committed.path("resultRef").toString());
    }

    // 【補足】過大な結果。ext://big の 61KB の結果は出力上限を超えるので、操作は
    // error.code=managed_mcp_output_limit で「失敗（failed）」として確定する。ただし実行自体は
    // settled（決着済み）で、再開待ちの呼び出し（hold）を残さないため、セッション削除時の解放でも
    // invoke が再送されないことを確認する。
    @Test
    @Timeout(300)
    void oversizedResultSettlesAtTheOutputLimitWithoutAHoldOnMySql()
            throws Exception {
        boot();
        SessionRef session = createSession();
        baseline(session);
        proxyCalls.clear();
        wire.clear();
        JsonNode answer = privateRequest("POST", "/session/" + session.id()
                + "/mcp/operations", Map.of("operationId", uuid(),
                        "serverId", "fixture", "request", Map.of("kind",
                                "resource_read", "uri", "ext://big")), // 【補足】巨大な結果を返す URI
                session, 202);
        assertThat(answer.at("/error/code").asText())
                .isEqualTo("managed_mcp_output_limit");
        assertThat(operations(session.id()).getLast().at("/run/state").asText())
                .isEqualTo("failed");
        assertThat(operations(session.id()).getLast()
                .at("/run/execution").asText())
                .isEqualTo("settled");
        assertThat(effects("resource_read")).containsExactly("ext://big");
        assertThat(operations(session.id())).hasSize(1);
        int invokes = controls("mcp-invoke").size();
        harnessRequest("DELETE", "/session/" + session.id(), null,
                session.clientId(), 204);
        assertThat(configuration(session.id()).path("releaseState").asText())
                .isEqualTo("released");
        assertThat(controls("mcp-invoke"))
                .as("the oversized result leaves no call to resume")
                .hasSize(invokes);
    }

    // 【補足】呼び出し中のカタログ変更通知。ext://notify の読み取り中に MCP サーバーが
    // tools/list_changed を送っても、
    //   (a) 進行中の呼び出しは再送されない（invoke 1 回、副作用 1 回）
    //   (b) その呼び出しは開始時のカタログ revision のまま記録される
    //   (c) 通知は無視されず、次の操作の前に tools/list の再取得（re-discovery）が起きる
    // の 3 点を確認する。
    @Test
    @Timeout(300)
    void listChangeDuringTheCallDoesNotResendItOnMySql() throws Exception {
        boot();
        SessionRef session = createSession();
        baseline(session);
        proxyCalls.clear();
        wire.clear();
        int catalog = configuration(session.id()).path("catalogRevision")
                .asInt();
        long discoversBefore = fixtureEvents("mcp.request").stream()
                .filter(event -> "tools/list".equals(
                        event.path("method").asText()))
                .count();
        JsonNode answer = privateRequest("POST", "/session/" + session.id()
                + "/mcp/operations", Map.of("operationId", uuid(),
                        "serverId", "fixture", "request", Map.of("kind",
                                "resource_read", "uri", "ext://notify")), // 【補足】読み取り中に変更通知を送る URI
                session, 202);
        assertThat(answer.path("state").asText()).isEqualTo("settled");
        assertThat(answer.at("/response/contents/0/text").asText())
                .isEqualTo("EXT_RESOURCE_1");
        assertThat(controls("mcp-invoke"))
                .as("the in-flight call is never resent")
                .hasSize(1);
        assertThat(effects("resource_read")).containsExactly("ext://notify"); // 【補足】副作用は 1 回だけ
        assertThat(operations(session.id()).getLast().path("catalogRevision")
                .asInt()).as("the call keeps the catalog it started on")
                .isEqualTo(catalog);
        // The next operation reads through the session's refreshed catalog, so
        // its committed revision proves the notification was processed rather
        // than merely ignored.
        // 次の操作は Session の更新済みカタログを読む。そのコミット済みリビジョンから、通知が無視されず
        // に処理されたと分かる。
        JsonNode follower = privateRequest("POST", "/session/" + session.id()
                + "/mcp/operations", Map.of("operationId", uuid(),
                        "serverId", "fixture", "request", Map.of("kind",
                                "resource_read", "uri", "ext://proof")), // 【補足】後続の通常読み取り
                session, 202);
        assertThat(follower.path("state").asText()).isEqualTo("settled");
        long discoversAfter = fixtureEvents("mcp.request").stream()
                .filter(event -> "tools/list".equals(
                        event.path("method").asText()))
                .count();
        assertThat(discoversAfter).as("the notification forced a re-discovery")
                .isGreaterThan(discoversBefore);
    }

    // 【補足】遅れて届く決定的な応答。ext://late の 1 回目の応答は不正形式なので、操作はいったん
    // outcome_unknown（結果不明）で返る。その後、MCP サーバーが同じ JSON-RPC 要求 ID で正しい結果を送ると、
    // Runtime が保留中の要求表（pending map）から元の操作に結び付けて確定（settled）させる。
    // テストは GET で最大 40 回（約 4 秒）ポーリングし、再呼び出しなしに 1 回だけ確定したことを確認する。
    @Test
    @Timeout(300)
    void lateConclusiveReplySettlesTheUnknownOperationOnceOnMySql()
            throws Exception {
        boot();
        SessionRef session = createSession();
        baseline(session);
        proxyCalls.clear();
        wire.clear();
        String operation = uuid();
        JsonNode answer = privateRequest("POST", "/session/" + session.id()
                + "/mcp/operations", Map.of("operationId", operation,
                        "serverId", "fixture", "request", Map.of("kind",
                                "resource_read", "uri", "ext://late")), // 【補足】応答が遅れて正しくなる URI
                session, 202);
        assertThat(answer.path("state").asText())
                .as("the unparseable answer leaves the operation unknown")
                .isEqualTo("outcome_unknown");
        JsonNode settled = null;
        for (int attempt = 0; attempt < 40; attempt++) {
            JsonNode view = privateRequest("GET", "/session/" + session.id()
                    + "/mcp/operations/" + operation, null, session, 200);
            if ("settled".equals(view.path("state").asText())) {
                settled = view;
                break;
            }
            Thread.sleep(100);
        }
        assertThat(settled).as("the late reply settles the original")
                .isNotNull();
        assertThat(settled.at("/response/contents/0/text").asText())
                .isEqualTo("EXT_RESOURCE_1");
        assertThat(effects("resource_read")).containsExactly("ext://late");
        assertThat(controls("mcp-invoke"))
                .as("the late reply is not a second invoke")
                .hasSize(1);
        assertThat(operations(session.id())).hasSize(1);
        assertThat(operations(session.id()).getLast().at("/run/state").asText())
                .as("the committed record settles")
                .isEqualTo("settled");
    }

    // 【補足】MCP サーバー定義の「ピン」（serverId・revision・定義ダイジェスト）。boot() で書いた mcp.json の
    // 各 revision のダイジェストと一致させることで、Harness が要求したサーバー定義をワーカー側で特定できる。
    private Map<String, Object> mcpPin(int revision) {
        return Map.of("serverId", "fixture", "serverRevision", revision,
                "definitionDigest", DigestUtils.sha256Hex(mcpDigest + revision));
    }

    // 【補足】セッションに通常のプロンプトを 1 回流し、MCP 設定レコード（mcp_configuration）が DB に作られ、
    // プロンプトが終わる（hasActivePrompt=false）まで待つ。各テストの前提となる初期状態を作る。
    private void baseline(SessionRef session) throws Exception {
        List<Map<String, Object>> prompt = List.of(
                Map.of("type", "text", "text", "FG12_BASE"));
        String payload = json.writeValueAsString(prompt);
        harnessRequest("POST", "/session/" + session.id() + "/prompt",
                Map.of("promptId", uuid(), "prompt", prompt, "payloadDigest",
                        "sha256:" + DigestUtils.sha256Hex(payload)),
                session.clientId(), 202);
        waitFor(() -> assertThat(HostedGateTestSupport.extensionRecords(jdbc,
                tenant, session.id(), "mcp_configuration")).hasSize(1));
        waitFor(() -> assertThat(harnessRequest("GET", "/session/"
                + session.id() + "/status", null, session.clientId(), 200)
                        .path("hasActivePrompt").asBoolean()).isFalse());
    }

    // 【補足】DB の拡張レコードから、セッションの最新の MCP 設定（catalogRevision・releaseState など）を読む。
    private JsonNode configuration(String session) {
        List<JsonNode> records = HostedGateTestSupport.extensionRecords(jdbc,
                tenant, session, "mcp_configuration");
        assertThat(records).isNotEmpty();
        return records.getLast();
    }

    private List<JsonNode> operations(String session) {
        return HostedGateTestSupport.extensionRecords(jdbc, tenant, session,
                "mcp_operation");
    }

    // 【補足】MCP フィクスチャーが processes.jsonl に追記したイベント（mcp.start / mcp.request 等）のうち、
    // 指定種別のものを返す。1 行 1 JSON（JSON Lines）形式。
    private List<JsonNode> fixtureEvents(String kind) {
        if (evidence == null || !Files.exists(evidence)) {
            return List.of();
        }
        try {
            return Files.readAllLines(evidence).stream().map(line -> {
                try {
                    return json.readTree(line);
                } catch (IOException error) {
                    throw new IllegalStateException(error);
                }
            }).filter(event -> kind.equals(event.path("event").asText()))
                    .toList();
        } catch (IOException error) {
            throw new IllegalStateException(error);
        }
    }

    // 【補足】操作結果の参照（resultRef.resourceId）から、ma_resource テーブルに公開された結果本文を読む。
    // 【補足】先頭で計算している scope は以降のクエリでは使われていない（tenant/session で直接絞り込む）。
    private JsonNode published(String session, JsonNode ref) {
        String scope = ManagedSessionStore.sessionScopeKey(tenant, session);
        String body = jdbc.queryForObject(
                "SELECT CONVERT(inline_bytes USING utf8mb4) FROM ma_resource"
                        + " WHERE tenant_id = ? AND session_id = ? AND resource_id = ?"
                        + " AND tenant_id = ? AND session_id = ?",
                String.class, tenant, session, ref.path("resourceId").asText(), tenant,
                session);
        assertThat(body).as("published response body").isNotBlank();
        try {
            return json.readTree(body);
        } catch (IOException error) {
            throw new IllegalStateException(error);
        }
    }

    // 【補足】MCP サーバーが実際に行った副作用（mcp.effect）のうち、指定種別の値を順に返す。
    // 二重実行があれば同じ値が 2 回現れる。
    private List<String> effects(String kind) {
        if (!Files.exists(evidence)) {
            return List.of();
        }
        try {
            return Files.readAllLines(evidence).stream()
                    .map(line -> {
                        try {
                            return json.readTree(line);
                        } catch (IOException error) {
                            throw new IllegalStateException(error);
                        }
                    })
                    .filter(event -> "mcp.effect"
                            .equals(event.path("event").asText()))
                    .filter(event -> kind.equals(event.path("kind").asText()))
                    .map(event -> event.path("value").asText())
                    .toList();
        } catch (IOException error) {
            throw new IllegalStateException(error);
        }
    }

    // 【補足】Broker プロキシが中継した要求のうち、本文の operation.kind が指定値（mcp-invoke 等）のもの。
    private List<ProxyCall> controls(String kind) {
        return proxyCalls.stream().filter(call -> kind.equals(call.kind()))
                .toList();
    }

    private String uuid() {
        return UUID.randomUUID().toString();
    }

    // 【補足】作成したセッションの ID と、Harness が払い出したクライアント ID の組。
    private record SessionRef(String id, String clientId) {
    }

    // 【補足】セッション作成の 2 段階:
    //   1. 制御プレーンの DB（ManagedAgentStore）にワークスペースセッション作成コマンドを直接登録して ID を得る
    //   2. その ID で Harness に POST /session し、管理型セッションストア（Spring 側）の接続情報・
    //      ツールプロファイル・MCP サーバー（revision 1）を渡してセッションを開く
    // approvalMode=yolo はツール実行の承認を自動で通す設定（テストで人の承認を待たないため）。
    private SessionRef createSession() throws Exception {
        String key = uuid();
        String session = store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor")
                .idempotencyKey("create-" + key)
                .requestDigest("sha256:" + "a".repeat(64))
                .agentId("qwen-code")
                .selection(new WorkspaceSelection("workspace", "child"))
                .build()).sessionId();
        Map<String, Object> store = new LinkedHashMap<>();
        store.put("baseUrl", "http://127.0.0.1:" + port); // 【補足】Spring（セッションストア API）の URL
        store.put("tenantId", tenant);
        store.put("workspaceId", "workspace");
        store.put("writerId", bootId);
        store.put("leaseDurationMs", 60_000);
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("sessionId", session);
        body.put("sessionScope", "thread");
        body.put("toolProfile", PROFILE);
        body.put("approvalMode", "yolo");
        body.put("mcpServers", List.of(mcpPin(1)));
        body.put("managedSessionStore", store);
        JsonNode created = harnessRequest("POST", "/session", body, null, 200);
        assertThat(created.path("sessionId").asText()).isEqualTo(session);
        String clientId = created.path("clientId").asText();
        assertThat(clientId).isNotBlank();
        return new SessionRef(session, clientId);
    }

    private JsonNode privateRequest(String method, String path, Object body,
            SessionRef session, int expected) throws Exception {
        return harnessRequest(method, path, body, session.clientId(), expected);
    }

    // 【補足】Harness の HTTP API を同期で呼び、期待ステータスを検証して JSON を返す。
    // 認証トークン・プロトコル版・boot ID（Harness プロセスの起動ごとに変わる ID）を付ける。
    private JsonNode harnessRequest(String method, String path, Object body,
            String clientId, int expected) throws Exception {
        HttpRequest.Builder builder = HttpRequest.newBuilder(URI.create(
                "http://127.0.0.1:" + harnessPort + path)) // 【補足】Harness の URL
                .timeout(Duration.ofSeconds(30))
                .header("Authorization", "Bearer " + TOKEN)
                .header("X-Qwen-Harness-Protocol-Version", "1")
                .header("X-Qwen-Harness-Boot-Id", bootId)
                .header("Content-Type", "application/json")
                .method(method, body == null
                        ? HttpRequest.BodyPublishers.noBody()
                        : HttpRequest.BodyPublishers
                                .ofString(json.writeValueAsString(body)));
        if (clientId != null) {
            builder.header("X-Qwen-Client-Id", clientId);
        }
        HttpResponse<String> response = http.send(builder.build(),
                HttpResponse.BodyHandlers.ofString());
        assertThat(response.statusCode()).as("%s %s: %s", method, path,
                response.body()).isEqualTo(expected);
        return response.body().isEmpty() ? json.createObjectNode()
                : json.readTree(response.body());
    }

    // 【補足】テスト環境一式の起動（HostedMcpReplyLossIT.boot() と同じ手順）:
    //   1. 前提（MySQL URL・node 実行ファイル・ビルド済み cli.js）を確認する
    //   2. 一時ディレクトリにワークスペース、decoy（Harness の作業ディレクトリ用ダミー）、broker 状態ディレクトリを作る
    //   3. MCP フィクスチャーをコピーし、revision 1/2 の 2 定義を mcp.json に書く
    //   4. worker.mjs（環境変数で mcp.json を指定してから cli.js を import する起動スクリプト）を書く
    //   5. モデルスタブ → Spring → Broker プロキシ → Harness の順に起動する
    private void boot() throws Exception {
        assertThat(System.getProperty("mysql.url"))
                .as("FG12 requires a disposable MySQL")
                .startsWith("jdbc:mysql:");
        node = System.getProperty("node.executable");
        assertThat(node).isNotBlank();
        cli = Path.of(System.getProperty("qwen.cli.entry",
                "../../dist/cli.js")).toAbsolutePath().normalize();
        assertThat(cli).isRegularFile();
        temporary = temporary.toRealPath();
        workspace = Files.createDirectories(
                temporary.resolve("workspace/child"));
        Files.setLastModifiedTime(workspace.getParent(),
                FileTime.fromMillis(1));
        Files.createDirectory(temporary.resolve("decoy"));
        Files.createDirectory(temporary.resolve("broker"),
                PosixFilePermissions.asFileAttribute(
                        PosixFilePermissions.fromString("rwx------")));
        evidence = temporary.resolve("processes.jsonl");
        Path program = temporary.resolve("mcp-fault.mjs");
        try (var resource = getClass().getResourceAsStream(
                "/hosted-mcp-fault-process.mjs")) {
            assertThat(resource).isNotNull();
            Files.copy(resource, program);
        }
        mcpDigest = DigestUtils.sha256Hex("mcp:" + Files.readString(program));
        List<Map<String, Object>> servers = new java.util.ArrayList<>();
        for (int revision = 1; revision <= 2; revision++) {
            servers.add(Map.of("tenantId", tenant, "workspaceId",
                    "workspace", "serverId", "fixture", "serverRevision",
                    revision, "definitionDigest",
                    DigestUtils.sha256Hex(mcpDigest + revision), "transport",
                    "stdio", "command", node, "args",
                    List.of(program.toString(), "mcp", evidence.toString(),
                            Integer.toString(revision))));
        }
        json.writeValue(temporary.resolve("mcp.json").toFile(),
                Map.of("version", 1, "servers", servers));
        Path worker = temporary.resolve("worker.mjs");
        Files.writeString(worker, "process.env.QWEN_MANAGED_MCP_CONFIG="
                + json.writeValueAsString(
                        temporary.resolve("mcp.json").toString())
                + "; process.argv[1]="
                + json.writeValueAsString(cli.toString())
                + "; await import("
                + json.writeValueAsString(cli.toUri().toString()) + ");\n");
        port = reservePort();
        harnessPort = reservePort();
        brokerPort = port; // 【補足】Runtime Broker は Spring に組み込みなので同じポート
        model = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        modelExecutor = Executors.newVirtualThreadPerTaskExecutor();
        model.setExecutor(modelExecutor);
        model.createContext("/v1/chat/completions", this::modelReply);
        model.start();
        startSpring();
        startBrokerProxy();
        startHarness();
    }

    // 【補足】ManagedAgentServer（Spring Boot アプリ）を同一 JVM 内で起動する。使い捨て MySQL に接続し、
    // セッションストアを有効化、Harness の自動起動は無効（テストが別プロセスで起動する）、
    // Runtime Broker は worker.mjs を永続ローカルプロセスとして起動する設定にする。
    // 起動後、ストレージ登録と ma_workspace / ma_workspace_access への行挿入でワークスペースを用意する。
    private void startSpring() {
        spring = (ServletWebServerApplicationContext) new SpringApplicationBuilder(
                ManagedAgentServerApplication.class)
                .run("--server.address=127.0.0.1", "--server.port=" + port,
                        "--spring.datasource.url="
                                + System.getProperty("mysql.url"),
                        "--spring.datasource.driver-class-name=com.mysql.cj.jdbc.Driver",
                        "--spring.datasource.username="
                                + System.getProperty("mysql.user"),
                        "--spring.datasource.password="
                                + System.getProperty("mysql.password", ""),
                        "--qwen.managed-agent.trusted-actor-header=X-Qwen-Actor-Id",
                        "--qwen.managed-agent.definition-tool-profiles="
                                + PROFILE,
                        "--qwen.managed-agent.session-store.enabled=true",
                        "--qwen.managed-agent.session-store.base-url=http://127.0.0.1:" // 【補足】自分自身の URL
                                + port,
                        "--qwen.managed-agent.session-store.workspace-id=unused-global-workspace",
                        "--qwen.managed-agent.session-store.writer-lease-duration=3s",
                        "--qwen.managed-agent.harness.enabled=false",
                        "--qwen.managed-agent.harness.capability-digest="
                                + CAPABILITY,
                        "--qwen.managed-agent.runtime-broker.enabled=true",
                        "--qwen.managed-agent.runtime-broker.token=" + TOKEN,
                        "--qwen.managed-agent.runtime-broker.durable-local-process=true",
                        "--qwen.managed-agent.runtime-broker.trusted-local-reboot-recovery=false",
                        "--qwen.managed-agent.runtime-broker.verified-workspace-recovery-enabled=true",
                        "--qwen.managed-agent.runtime-broker.workspace-cwd="
                                + temporary.resolve("decoy"),
                        "--qwen.managed-agent.runtime-broker.state-directory="
                                + temporary.resolve("broker"),
                        "--qwen.managed-agent.runtime-broker.credential-key-id=loss",
                        "--qwen.managed-agent.runtime-broker.credential-key=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
                        "--qwen.managed-agent.runtime-broker.node-executable="
                                + node,
                        "--qwen.managed-agent.runtime-broker.worker-entry="
                                + temporary.resolve("worker.mjs"),
                        "--qwen.managed-agent.runtime-broker.workspace-mounts[0].tenant-id="
                                + tenant,
                        "--qwen.managed-agent.runtime-broker.workspace-mounts[0].storage-id=storage",
                        "--qwen.managed-agent.runtime-broker.workspace-mounts[0].root="
                                + workspace.getParent());
        jdbc = spring.getBean(JdbcTemplate.class);
        store = spring.getBean(ManagedAgentStore.class);
        WorkspaceStorageGuard guard = spring
                .getBean(WorkspaceStorageGuard.class);
        guard.register(tenant, "storage", UUID.randomUUID().toString());
        jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id,"
                + " workspace_generation, storage_id, display_name,"
                + " config_ref, policy_ref, state) VALUES (?, 'workspace',"
                + " 1, 'storage', 'Loss', ?, ?, 'ACTIVE')", tenant,
                WorkspaceExecutionProfile.CONFIG_REF,
                WorkspaceExecutionProfile.POLICY_REF);
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id,"
                + " workspace_id, actor_id, role) VALUES (?, 'workspace',"
                + " ?, 'OPERATOR')", tenant,
                "actor".getBytes(StandardCharsets.UTF_8));
    }

    // 【補足】OpenAI 互換 /v1/chat/completions のスタブ（SSE で 2 チャンク＋[DONE]）。
    // user メッセージに "FG12_TOOL..." があり MCP ツール（mcp_ で始まる名前）が提示されていればツール呼び出しを、
    // それ以外は本文 "FG12_DONE" を返す。このファイルのテストは baseline の通常プロンプトでのみ使う。
    private void modelReply(HttpExchange exchange) throws IOException {
        try {
            JsonNode request = json.readTree(exchange.getRequestBody());
            boolean toolResult = false;
            String toolValue = null;
            for (JsonNode message : request.path("messages")) {
                if ("tool".equals(message.path("role").asText())) {
                    toolResult = true;
                }
                if ("user".equals(message.path("role").asText())) {
                    String text = message.path("content").toString();
                    int marker = text.indexOf("FG12_TOOL");
                    if (marker >= 0) {
                        String tail = text.substring(marker);
                        int end = 0;
                        while (end < tail.length()
                                && (Character.isLetterOrDigit(tail.charAt(end))
                                        || tail.charAt(end) == '_')) {
                            end++;
                        }
                        toolValue = tail.substring(0, end);
                        toolResult = false;
                    }
                }
            }
            String mcpName = null;
            for (JsonNode tool : request.path("tools")) {
                String name = tool.at("/function/name").asText();
                if (name.startsWith("mcp_")) {
                    mcpName = name;
                }
            }
            boolean call = toolValue != null && !toolResult && mcpName != null;
            var chunk = json.createObjectNode().put("id", "fg12f")
                    .put("object", "chat.completion.chunk").put("created", 0)
                    .put("model", "loss-fixture");
            var choice = chunk.putArray("choices").addObject()
                    .put("index", 0);
            var delta = choice.putObject("delta").put("role", "assistant");
            if (call) {
                delta.putArray("tool_calls").addObject().put("index", 0)
                        .put("id", "call_fg12_tool").put("type", "function")
                        .putObject("function").put("name", mcpName)
                        .put("arguments", json.writeValueAsString(
                                Map.of("value", toolValue)));
            } else {
                delta.put("content", "FG12_DONE");
            }
            choice.putNull("finish_reason");
            String first = "data: " + json.writeValueAsString(chunk) + "\n\n";
            choice.putObject("delta");
            choice.put("finish_reason", call ? "tool_calls" : "stop");
            byte[] response = (first + "data: "
                    + json.writeValueAsString(chunk)
                    + "\n\ndata: [DONE]\n\n")
                    .getBytes(StandardCharsets.UTF_8);
            exchange.getResponseHeaders().set("Content-Type",
                    "text/event-stream");
            exchange.sendResponseHeaders(200, response.length);
            exchange.getResponseBody().write(response);
        } catch (Exception | AssertionError failure) {
            modelFailure.compareAndSet(null, failure);
        } finally {
            exchange.close();
        }
    }

    // 【補足】Harness と Runtime Broker の間に挟む記録用プロキシを起動する（空きポート）。
    private void startBrokerProxy() throws IOException {
        brokerProxy = HttpServer.create(new InetSocketAddress("127.0.0.1", 0),
                0);
        brokerProxy.createContext("/", this::relay);
        brokerProxy.start();
    }

    // 【補足】Broker プロキシの 1 リクエスト分の処理。本文から operation.kind / operationId を取り出して
    // ProxyCall と wire に記録し、要求を Broker にそのまま転送して応答をそのまま返す（FG12a と違い破棄はしない）。
    private void relay(HttpExchange exchange) throws IOException {
        byte[] body = exchange.getRequestBody().readAllBytes();
        String path = exchange.getRequestURI().getPath();
        String query = exchange.getRequestURI().getQuery();
        JsonNode parsed = null;
        if (body.length > 0) {
            try {
                parsed = json.readTree(body);
            } catch (IOException ignored) {
                parsed = null;
            }
        }
        String kind = parsed == null ? null
                : parsed.at("/operation/kind").isTextual()
                        ? parsed.at("/operation/kind").asText()
                        : null;
        String operationId = parsed == null ? null
                : parsed.at("/operation/operationId").isTextual()
                        ? parsed.at("/operation/operationId").asText()
                        : null;
        ProxyCall call = new ProxyCall(exchange.getRequestMethod(), path, kind,
                0, false, operationId);
        int index;
        synchronized (proxyCalls) {
            index = proxyCalls.size();
            proxyCalls.add(call);
        }
        Map<String, Object> entry = new LinkedHashMap<>();
        entry.put("method", exchange.getRequestMethod());
        entry.put("path", path);
        if (parsed != null) {
            entry.put("request", parsed);
        }
        URI upstream = URI.create("http://127.0.0.1:" + brokerPort + path // 【補足】転送先は Broker（Spring）
                + (query == null ? "" : "?" + query));
        HttpRequest.Builder builder = HttpRequest.newBuilder(upstream)
                .timeout(Duration.ofSeconds(120));
        // 【補足】hop-by-hop ヘッダーや HttpClient が自前で付けるヘッダー（host, content-length 等）は転送しない
        // （HttpClient が制限ヘッダーとして例外を投げるため）。認証などそれ以外はそのまま渡す。
        for (var header : exchange.getRequestHeaders().entrySet()) {
            String name = header.getKey();
            if (List.of("host", "connection", "content-length",
                    "transfer-encoding", "upgrade", "expect", "keep-alive",
                    "proxy-connection").contains(name.toLowerCase(
                            java.util.Locale.ROOT))) {
                continue;
            }
            for (String value : header.getValue()) {
                builder.header(name, value);
            }
        }
        HttpRequest request = builder.method(exchange.getRequestMethod(),
                body.length == 0 ? HttpRequest.BodyPublishers.noBody()
                        : HttpRequest.BodyPublishers.ofByteArray(body))
                .build();
        try {
            HttpResponse<byte[]> response = http.send(request,
                    HttpResponse.BodyHandlers.ofByteArray());
            proxyCalls.set(index, call.complete(response.statusCode()));
            entry.put("status", response.statusCode());
            try {
                entry.put("answer", json.readTree(response.body()));
            } catch (IOException unparsable) {
                entry.put("answer", new String(response.body(),
                        StandardCharsets.UTF_8));
            }
            wire.add(entry);
            exchange.getResponseHeaders().set("Content-Type",
                    "application/json");
            exchange.sendResponseHeaders(response.statusCode(),
                    response.body().length);
            exchange.getResponseBody().write(response.body());
        } catch (IOException failure) {
            proxyCalls.set(index, call.complete(502));
            exchange.sendResponseHeaders(502, -1);
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            exchange.sendResponseHeaders(502, -1);
        } finally {
            exchange.close();
        }
    }

    // 【補足】Harness（Node 製 qwen CLI）を `serve --profile hosted-harness --http-bridge` で別プロセス起動する。
    //   - HOME / QWEN_HOME を一時ディレクトリにし、settings.json でモデル接続先をスタブにする
    //   - 環境変数をいったん全消去してから必要なものだけ渡す（開発者の設定や API キーの混入を防ぐ）
    //   - --managed-runtime-broker-url に Broker プロキシを指定し、Broker 通信を必ずプロキシ経由にする
    //   - 起動完了は GET /capabilities が bootId を返すまでポーリングして判定する
    private void startHarness() throws Exception {
        Path home = Files.createDirectory(temporary.resolve("home"));
        Path config = Files.createDirectory(home.resolve(".qwen"));
        String modelUrl = "http://127.0.0.1:" + model.getAddress().getPort() // 【補足】モデルスタブの URL
                + "/v1";
        json.writeValue(config.resolve("settings.json").toFile(), Map.of(
                "security", Map.of("auth", Map.of("selectedType", "openai")),
                "telemetry", Map.of("enabled", false),
                "model", Map.of("name", "loss-fixture"),
                "modelProviders", Map.of("openai",
                        List.of(Map.of("id", "loss-fixture", "envKey",
                                "OPENAI_API_KEY", "baseUrl", modelUrl)))));
        ProcessBuilder builder = new ProcessBuilder(node, cli.toString(),
                "serve", "--profile", "hosted-harness", "--http-bridge",
                "--hostname", "127.0.0.1", "--port",
                Integer.toString(harnessPort), "--require-auth", "--no-web",
                "--workspace", temporary.resolve("decoy").toString(),
                "--managed-runtime-broker-url", "http://127.0.0.1:" // 【補足】Broker プロキシの URL
                        + brokerProxy.getAddress().getPort(),
                "--managed-runtime-broker-token", TOKEN)
                .directory(temporary.resolve("decoy").toFile())
                .redirectErrorStream(true)
                .redirectOutput(temporary.resolve("harness.log").toFile());
        var env = builder.environment();
        env.clear();
        env.put("PATH", System.getenv("PATH"));
        env.putAll(Map.of("HOME", home.toString(), "QWEN_HOME",
                config.toString(), "QWEN_RUNTIME_DIR",
                home.resolve("runtime").toString(), "OPENAI_API_KEY",
                "fixture-only", "OPENAI_BASE_URL", modelUrl,
                "QWEN_SERVER_TOKEN", TOKEN,
                "QWEN_HOSTED_HARNESS_CAPABILITY_DIGEST", CAPABILITY,
                "QWEN_HOSTED_LIFECYCLE_V2_PROFILES", PROFILE,
                "QWEN_CODE_MODELS_DEV_REFRESH", "off"));
        for (String key : List.of("QWEN_CODE_SYSTEM_SETTINGS_PATH",
                "QWEN_CODE_SYSTEM_DEFAULTS_PATH",
                "QWEN_CODE_TRUSTED_FOLDERS_PATH")) {
            env.put(key, home.resolve(key + ".json").toString());
        }
        harness = builder.start();
        waitFor(() -> {
            assertThat(harness.isAlive())
                    .as("Harness log: %s", temporary.resolve("harness.log"))
                    .isTrue();
            JsonNode capabilities = json.readTree(http.send(
                    HttpRequest.newBuilder(URI.create("http://127.0.0.1:" // 【補足】Harness の能力情報 API
                            + harnessPort + "/capabilities"))
                            .timeout(Duration.ofSeconds(2))
                            .header("Authorization", "Bearer " + TOKEN)
                            .build(),
                    HttpResponse.BodyHandlers.ofString()).body());
            bootId = capabilities.at("/hostedHarness/bootId").asText();
            assertThat(bootId).isNotBlank();
        });
    }

    // 【補足】Awaitility で最大 120 秒、アサーションが通るまで繰り返す。起動途中の ConnectException は無視し、
    // モデルスタブで例外が起きていたら待たずに即失敗させる（failFast）。
    private void waitFor(org.junit.jupiter.api.function.Executable assertion) {
        await().atMost(Duration.ofSeconds(120)).ignoreException(
                java.net.ConnectException.class).failFast(() -> {
                    if (modelFailure.get() != null) {
                        throw new AssertionError("Model fixture: "
                                + modelFailure.get(), modelFailure.get());
                    }
                }).untilAsserted(assertion::execute);
    }

    // 【補足】後片付け。Spring → プロキシ → モデル → Harness（強制終了）→ 永続ワーカー → MCP プロセスの順に止め、
    // 最後に証跡を保存する。永続ワーカーや MCP プロセスは Harness とは独立して生き残るので個別に止める。
    // 各段階は失敗しても後続を止めないよう try で囲む。
    @AfterEach
    void stop() {
        try {
            if (spring != null) {
                spring.close();
            }
        } finally {
            if (brokerProxy != null) {
                brokerProxy.stop(0);
            }
            if (model != null) {
                model.stop(0);
            }
            if (modelExecutor != null) {
                modelExecutor.close();
            }
            if (harness != null) {
                harness.destroyForcibly();
                try {
                    harness.waitFor(10, TimeUnit.SECONDS);
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                }
            }
            http.close();
            try {
                HostedDurableWorkers.stop(
                        temporary.resolve("broker"), json);
            } catch (Exception ignored) {
                // Best-effort teardown: a worker that refuses to stop must
                // not mask the case's own failure.
                // 停止できないワーカーによってケース本来の失敗を隠さないよう、後片付けは可能な範囲で行う。
            }
            try {
                for (JsonNode event : fixtureEvents("mcp.start")) {
                    ProcessHandle.of(event.path("pid").asLong())
                            .filter(handle -> handle.info().commandLine()
                                    .map(command -> command
                                            .contains("mcp-fault.mjs"))
                                    .orElse(false))
                            .ifPresent(handle -> {
                                handle.destroyForcibly();
                                try {
                                    handle.onExit().get(10, TimeUnit.SECONDS);
                                } catch (Exception ignored) {
                                    // Best-effort teardown.
                                    // 後片付けは可能な範囲で行う。
                                }
                            });
                }
            } catch (Exception ignored) {
                // Best-effort teardown for the stdio fixture.
                // stdio フィクスチャーの後片付けは可能な範囲で行う。
            }
            saveEvidence();
        }
    }

    // 【補足】調査用の証跡（proxy.json, wire.json, harness.log, processes.jsonl）を
    // target/fg12-cases/fg12f/<tenant>/ にコピーし、パスを標準出力に出す。CI 失敗時の解析に使う。
    private void saveEvidence() {
        try {
            Path destination = Files.createDirectories(Path.of(
                    "target/fg12-cases/fg12f", tenant));
            System.out
                    .println("FG12F_EVIDENCE " + destination.toAbsolutePath());
            json.writeValue(destination.resolve("proxy.json").toFile(),
                    proxyCalls);
            json.writeValue(destination.resolve("wire.json").toFile(), wire);
            for (String name : List.of("harness.log", "processes.jsonl")) {
                Path source = temporary.resolve(name);
                if (Files.exists(source)) {
                    Files.copy(source, destination.resolve(source.getFileName()));
                }
            }
        } catch (Exception ignored) {
            // Evidence collection must not hide the case's own failure.
            // 証跡の収集でケース本来の失敗を隠してはいけない。
        }
    }

    // 【補足】プロキシが中継した 1 リクエストの記録。kind / operationId は MCP 制御要求のときだけ入る。
    // このファイルでは応答を破棄しないので dropped は常に false（FG12a と共通の形を保っている）。
    private record ProxyCall(String method, String path, String kind,
            int status, boolean dropped, String operationId) {
        ProxyCall complete(int value) {
            return new ProxyCall(method, path, kind, value, dropped,
                    operationId);
        }
    }
}
