package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.daemon.HarnessSessionRef;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceStorageGuard;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import org.apache.commons.codec.digest.DigestUtils;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.api.io.CleanupMode;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.boot.builder.SpringApplicationBuilder;
import org.springframework.boot.web.servlet.context.ServletWebServerApplicationContext;
import org.springframework.jdbc.core.JdbcTemplate;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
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
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import java.util.stream.LongStream;

import static com.alibaba.qwen.code.managedagent.HostedGateTestSupport.attachment;
import static com.alibaba.qwen.code.managedagent.HostedGateTestSupport.camel;
import static com.alibaba.qwen.code.managedagent.HostedGateTestSupport.reservePort;
import static org.assertj.core.api.Assertions.assertThat;
import static org.awaitility.Awaitility.await;

// FG12f (issue #14447): the Hosted MCP stream-gap gates. One MCP tool call is
// parked inside the stdio fixture while a client reads the Session stream,
// the client is cut mid-call, and the resumed client must continue the same
// ledger exactly once. The public route resumes with Last-Event-ID, the
// WebShell route with afterSequence; a cursor that is ignored replays and
// reddens the union, it does not time out. The FG12e cell replaces the
// Runtime MCP connection itself while the call is held.
// FG12f（#14447）。Hosted MCP のストリーム切断からの継続を検査する。クライアントが Session
// ストリームを読む間、stdio フィクスチャー内で MCP のツール呼び出しを一つ保留し、呼び出しの途中で
// 接続を切る。再開後は同じ台帳を重複なく読み続ける必要がある。公開ルートは Last-Event-ID、WebShell
// は afterSequence で再開する。カーソルが無視されれば、読み取り結果を合わせたときに重複を検出して
// 失敗する。FG12e のケースでは呼び出しを保留したまま Runtime の MCP 接続自体を置き換える。
// 【補足】このファイルの役割（読み方の手引き）: クライアントがイベントストリーム（SSE）を読んでいる最中に接続が切れても、
// 再接続したクライアントが「欠落なし・重複なし」で続きを受け取れることを、MCP ツール呼び出しを保留した状態で検証する。
// テストの基本形:
// 1. Observer（SSE 読み取りクライアント）を開き、ターン（EXT_HOLD）を投入する。
// 2. stdio の MCP フィクスチャー（hosted-extension-process.mjs）がツール呼び出しの途中で停止（mcp.hold）する。
// 3. ツール呼び出し開始フレームを受け取った Observer を切断（abort）し、EXT_HOLD.release を書いて呼び出しを再開させる。
// 4. ターン完了後、最後に受け取った sequence から新しい Observer で再開し、両者を合わせたフレーム列が
//    DB の公開イベント台帳（ma_public_event）と 1 から連番で完全一致することを確認する（continueFrom）。
// 公開 API は Last-Event-ID ヘッダー、WebShell API は本文の afterSequence で再開位置を伝える。
class HostedMcpStreamGapIT {
    private static final String PROFILE = "hosted-workspace-mcp/1";
    private static final String TOKEN = "extension-process-fixture-token";
    private static final String CAPABILITY = "sha256:" + "a".repeat(64);
    // The only prompt sent after the Runtime replacement, so the only call
    // revision 2 answers.
    // Runtime 置換後に送るプロンプトはこれだけなので、リビジョン 2 が応答する呼び出しもこれだけで
    // ある。
    private static final String REPLACED = "EXT_REPLACED";
    private final ObjectMapper json = new ObjectMapper();
    private final HttpClient http = HttpClient.newBuilder()
            .connectTimeout(Duration.ofSeconds(3)).build();
    private final String tenant = UUID.randomUUID().toString();
    private final List<JsonNode> modelRequests = new CopyOnWriteArrayList<>();
    private final AtomicReference<Throwable> modelFailure =
            new AtomicReference<>();
    private final List<Observer> observers = new CopyOnWriteArrayList<>();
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
    private int boots;
    private HttpServer model;
    private ExecutorService modelExecutor;
    private ServletWebServerApplicationContext spring;
    private JdbcTemplate jdbc;
    private Process harness;

    // 【補足】各テスト前の準備: ワークスペース等のディレクトリ作成、MCP フィクスチャーのコピーと rev 1/2 の定義（mcp.json）、
    // ワーカー起動スクリプトの生成、偽モデル・Spring（組み込み Broker 付き）・Harness の起動。
    // HostedMcpStoreFaultGatesIT とほぼ同じ構成だが、Broker プロキシは挟まない（brokerPort = Spring のポート）。
    @BeforeEach
    void boot() throws Exception {
        assertThat(System.getProperty("mysql.url"))
                .as("FG12f requires a disposable MySQL")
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
        Path program = temporary.resolve("extension-process.mjs");
        try (var resource = getClass().getResourceAsStream(
                "/hosted-extension-process.mjs")) {
            assertThat(resource).isNotNull();
            Files.copy(resource, program);
        }
        mcpDigest = DigestUtils.sha256Hex("mcp:" + Files.readString(program));
        List<Map<String, Object>> servers = new ArrayList<>();
        for (int revision = 1; revision <= 2; revision++) {
            servers.add(Map.of("tenantId", tenant, "workspaceId", "workspace",
                    "serverId", "fixture", "serverRevision", revision,
                    "definitionDigest",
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
        brokerPort = port;
        model = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        modelExecutor = Executors.newVirtualThreadPerTaskExecutor();
        model.setExecutor(modelExecutor);
        model.createContext("/v1/chat/completions", this::modelReply);
        model.start();
        startSpring();
        startHarness();
    }

    // 【補足】公開ストリーム（/v1/agents/sessions/<id>/events?stream=true）を Last-Event-ID で再開したとき、
    // ツール結果がちょうど 1 回届き、副作用も 1 回だけであることを検証する。
    @Test
    @Timeout(240)
    void publicStreamResumesTheHeldToolCallWithLastEventIdOnMySql()
            throws Exception {
        String agent = api("POST", "/v1/agents", definition(1), "definition",
                202).path("id").asText();
        String session = createSession(agent, "public");
        Observer cut = new Observer("public", session, 0);
        String turn = submit(session, "EXT_HOLD");
        holdParked();
        cut.awaitToolCall();
        cut.abort();
        release();
        awaitCompleted(session, turn);
        Observer resumed = new Observer("public", session, cut.lastSequence());
        List<JsonNode> union = resumed.continueFrom(cut, session);
        assertOneToolResult(union);
        assertOneEffect();
        assertThat(modelFailure.get()).isNull();
    }

    // 【補足】同じ検証を WebShell 用ストリーム（POST /api/agent/web-shell/v1/events/stream、afterSequence 指定）で行う。
    // WebShell 側はフィールド名が camelCase、created_at がミリ秒という違いがある（served() 参照）。
    @Test
    @Timeout(240)
    void webShellStreamResumesTheHeldToolCallWithAfterSequenceOnMySql()
            throws Exception {
        String agent = api("POST", "/v1/agents", definition(1), "definition",
                202).path("id").asText();
        String session = createSession(agent, "webshell");
        Observer cut = new Observer("webshell", session, 0);
        String turn = submit(session, "EXT_HOLD");
        holdParked();
        cut.awaitToolCall();
        cut.abort();
        release();
        awaitCompleted(session, turn);
        Observer resumed = new Observer("webshell", session,
                cut.lastSequence());
        List<JsonNode> union = resumed.continueFrom(cut, session);
        assertOneToolResult(union);
        assertOneEffect();
        assertThat(modelFailure.get()).isNull();
    }

    // 【補足】呼び出し保留中に Agent 定義を MCP rev 2 に更新しても、実行中のセッションは rev 1 のまま
    // （agent_revision=1、MCP サーバーの起動も 1 回だけ）で、ストリームも欠落・重複なく再開できることを検証する。
    @Test
    @Timeout(240)
    void configurationReplacementDuringTheHeldCallKeepsTheStreamOnMySql()
            throws Exception {
        String agent = api("POST", "/v1/agents", definition(1), "definition",
                202).path("id").asText();
        String session = createSession(agent, "replace");
        Observer cut = new Observer("public", session, 0);
        String turn = submit(session, "EXT_HOLD");
        holdParked();
        cut.awaitToolCall();
        cut.abort();
        // The replacement lands while the call is parked: a new MCP server
        // revision is committed to the Agent, while the running Session
        // stays pinned to revision 1 and the stream it is reading must not
        // gain, lose or reorder a frame.
        // 呼び出し保留中に置換を反映する。新しい MCP サーバーリビジョンを Agent にコミットしても、
        // 実行中の Session はリビジョン 1 に固定されたままで、読み取り中のストリームのフレーム数と順序を
        // 保つ。
        assertThat(api("POST", "/v1/agents/" + agent, definition(2),
                "revision-two", 202).path("revision").asText())
                .isEqualTo("2");
        release();
        awaitCompleted(session, turn);
        Observer resumed = new Observer("public", session, cut.lastSequence());
        List<JsonNode> union = resumed.continueFrom(cut, session);
        assertOneToolResult(union);
        assertOneEffect();
        assertThat(jdbc.queryForObject("SELECT agent_revision FROM ma_session"
                + " WHERE tenant_id = ? AND session_id = ?", String.class,
                tenant, session))
                .as("the running Session keeps the revision it started on")
                .isEqualTo("1");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM"
                + " ma_agent_definition WHERE tenant_id = ? AND agent_id = ?"
                + " AND revision = 2", Integer.class, tenant, agent))
                .as("the replacement is stored once")
                .isEqualTo(1);
        assertThat(events("mcp.start"))
                .as("the held call keeps the server it started on")
                .hasSize(1);
        assertThat(modelFailure.get()).isNull();
    }

    /**
     * FG12e (issue #14447): the Runtime MCP connection itself is replaced
     * while the call is held and both streams are cut. Spring never sends
     * an explicit replacement, so the case sends the Harness-private
     * configure command under the attachment Spring holds for its own
     * Session. The Runtime opens revision 2 beside revision 1 and retires
     * revision 1 only once its held call drains: both streams resume with
     * no gap and no duplicate, the held call is answered once by the
     * connection it started on, and the next call runs on the replacement.
     *
     * FG12e（#14447）。呼び出しを保留し両ストリームを切断した間に Runtime の MCP 接続自体を
     * 置き換える。Spring は明示的な置換を送らないため、自身の Session に保持する接続を使い、
     * テストから Harness 内部の設定コマンドを送る。Runtime はリビジョン 1 と並行して 2 を開き、
     * 保留中の呼び出しを完了してから 1 を廃止する。両ストリームは欠落・重複なく再開し、
     * 保留した呼び出しには開始時の接続が一度だけ応答し、次の呼び出しは後継の接続で実行される。
     */
    // 【補足】確認の流れ: 公開・WebShell の両ストリームを切断 → Harness 内部 API で rev 2 を設定 →
    // rev 2 のサーバープロセスが新たに起動し、rev 1 は保留中の呼び出しのため生存（retiring）していることを確認 →
    // 解放後、保留した呼び出しは rev 1 の PID が応答し、その後 rev 1 は終了 →
    // 次のプロンプト（EXT_REPLACED）は rev 2 で実行され、保留した呼び出しは繰り返されない。
    @Test
    @Timeout(240)
    void runtimeConnectionReplacementDuringTheHeldCallKeepsBothStreamsOnMySql()
            throws Exception {
        String agent = api("POST", "/v1/agents", definition(1), "definition",
                202).path("id").asText();
        String session = createSession(agent, "connection");
        Observer cutPublic = new Observer("public", session, 0);
        Observer cutWebShell = new Observer("webshell", session, 0);
        String turn = submit(session, "EXT_HOLD");
        holdParked();
        cutPublic.awaitToolCall();
        cutWebShell.awaitToolCall();
        cutPublic.abort();
        cutWebShell.abort();
        JsonNode original = events("mcp.start").getFirst();
        long held = events("mcp.hold").getFirst().path("pid").asLong();
        assertThat(held).as("the held call runs on revision 1")
                .isEqualTo(original.path("pid").asLong());

        JsonNode configured = harness("POST", "/session/" + session
                + "/mcp/configurations", Map.of("operationId",
                        UUID.randomUUID().toString(), "expectedRevision", 1,
                        "server", Map.of("serverId", "fixture",
                                "serverRevision", 2, "definitionDigest",
                                DigestUtils.sha256Hex(mcpDigest + 2))),
                session, 202);
        assertThat(configured.path("state").asText()).isEqualTo("settled");
        List<JsonNode> starts = events("mcp.start");
        assertThat(starts.stream().map(start -> start.path("revision")
                .asInt()).toList())
                .as("the replacement starts its own server process")
                .containsExactly(1, 2);
        long replacement = starts.getLast().path("pid").asLong();
        assertThat(replacement).isNotEqualTo(held);
        assertThat(alive(held))
                .as("revision 1 is retiring, not closed, while its call holds")
                .isTrue();
        List<JsonNode> records = configurations(session);
        assertThat(records.stream().map(record -> record.path("configRevision")
                .asInt() + "/" + record.path("serverRevision").asInt() + "/"
                + record.at("/run/state").asText()).toList())
                .as("the replacement is a second settled configuration")
                .containsExactly("1/1/settled", "2/2/settled");
        assertThat(records.getLast().path("connectionGeneration").asLong())
                .as("the replacement is a new connection generation")
                .isGreaterThan(records.getFirst().path("connectionGeneration")
                        .asLong());
        JsonNode catalog = api("GET", "/v1/agents/sessions/" + session
                + "/mcp-catalog", null, null, 200);
        assertThat(catalog.at("/servers/0/server_revision").asInt())
                .as("the public catalog shows the committed replacement")
                .isEqualTo(2);
        assertThat(events("mcp.effect"))
                .as("the replacement neither resends nor settles the call")
                .isEmpty();

        release();
        awaitCompleted(session, turn);
        Observer resumedPublic = new Observer("public", session,
                cutPublic.lastSequence());
        Observer resumedWebShell = new Observer("webshell", session,
                cutWebShell.lastSequence());
        assertOneToolResult(resumedPublic.continueFrom(cutPublic, session));
        assertOneToolResult(resumedWebShell.continueFrom(cutWebShell,
                session));
        assertOneEffect();
        assertThat(events("mcp.effect").getFirst().path("pid").asLong())
                .as("the connection the call started on answers it")
                .isEqualTo(held);
        waitFor(() -> assertThat(alive(held))
                .as("revision 1 closes once its call drained").isFalse());
        assertThat(alive(replacement)).isTrue();

        String next = submit(session, REPLACED);
        awaitCompleted(session, next);
        List<JsonNode> effects = events("mcp.effect");
        assertThat(effects.stream().map(effect -> effect.path("value")
                .asText() + "@" + effect.path("pid").asLong()).toList())
                .as("the next call runs on the replacement, the held one"
                        + " is not repeated")
                .containsExactly("EXT_HOLD@" + held,
                        REPLACED + "@" + replacement);
        assertThat(Files.readAllLines(workspace.resolve("mcp-proof.jsonl")))
                .hasSize(2);
        assertThat(events("mcp.start")).as("no third server process")
                .hasSize(2);
        assertThat(modelFailure.get()).isNull();
    }

    private static boolean alive(long pid) {
        return ProcessHandle.of(pid).map(ProcessHandle::isAlive).orElse(false);
    }

    /** The Session's MCP configuration records by revision. （リビジョン別に並べた Session の MCP 設定レコード。） */
    private List<JsonNode> configurations(String session) {
        return HostedGateTestSupport.extensionRecords(jdbc, tenant, session,
                "mcp_configuration").stream()
                .sorted(java.util.Comparator.comparingInt(record -> record
                        .path("configRevision").asInt()))
                .toList();
    }

    /**
     * A Harness-private command under Spring's attachment to the Session:
     * the client id its attach minted and the boot it attached to.
     *
     * Spring の Session 接続を使って発行する Harness 内部のコマンド。接続時に発行したクライアント
     * ID と接続先の起動インスタンスで識別する。
     */
    private JsonNode harness(String method, String path, Object body,
            String session, int expected) throws Exception {
        HarnessSessionRef attachment = attachment(
                spring.getBean(HarnessConnector.class), session);
        assertThat(attachment).as("Spring's attachment to %s", session)
                .isNotNull();
        var response = http.send(HttpRequest.newBuilder(URI.create(
                "http://127.0.0.1:" + harnessPort + path))
                .timeout(Duration.ofSeconds(60))
                .header("Authorization", "Bearer " + TOKEN)
                .header("X-Qwen-Client-Id", attachment.getHarnessClientId())
                .header("X-Qwen-Harness-Protocol-Version", "1")
                .header("X-Qwen-Harness-Boot-Id",
                        attachment.getHarnessBootId())
                .header("Content-Type", "application/json")
                .method(method, HttpRequest.BodyPublishers.ofString(
                        json.writeValueAsString(body))).build(),
                HttpResponse.BodyHandlers.ofString());
        assertThat(response.statusCode()).as("%s %s: %s", method, path,
                response.body()).isEqualTo(expected);
        return json.readTree(response.body());
    }

    /** All four cases pin the physical side effect, not only the frame. （4 ケースすべてで、受け取ったフレームに加え実際の副作用も確認する。） */
    private void assertOneEffect() throws Exception {
        List<JsonNode> effects = events("mcp.effect");
        assertThat(effects).as("the held call appends exactly once")
                .hasSize(1);
        assertThat(effects.getFirst().path("value").asText())
                .isEqualTo("EXT_HOLD");
        Path proof = workspace.resolve("mcp-proof.jsonl");
        assertThat(proof).as("the fixture effect file").exists();
        assertThat(Files.readAllLines(proof))
                .as("one durable proof row, not one per connection")
                .hasSize(1);
    }

    // 【補足】フィクスチャーがツール呼び出しを保留した（mcp.hold 証跡が 1 件出た）ことを待つ。
    private void holdParked() throws Exception {
        waitFor(() -> assertThat(events("mcp.hold"))
                .as("the fixture parked the call")
                .hasSize(1));
    }

    // 【補足】EXT_HOLD.release ファイルを書き、保留中のツール呼び出しを再開させる合図にする。
    private void release() throws IOException {
        Files.writeString(workspace.resolve("EXT_HOLD.release"), "release");
    }

    /** A Turn that fails reddens here at once instead of at the timeout. （Turn が失敗すれば、タイムアウトを待たずここで直ちにテストを失敗させる。） */
    private void awaitCompleted(String session, String turn) {
        waitFor(() -> assertThat(turnStatus(session, turn)).isIn("COMPLETED",
                "FAILED", "CANCELLED"));
        assertThat(turnStatus(session, turn)).as("Turn %s", turn)
                .isEqualTo("COMPLETED");
    }

    /**
     * The union carries the tool result once. The MCP tool call is the only
     * tool of this turn, so its completion frame is the one the cut client
     * may have missed and the resumed client must deliver exactly once.
     *
     * 切断前後のフレームを合わせた結果にツール結果が一度だけ含まれる。このターンで呼ぶツールは MCP
     * ツール一つだけなので、切断したクライアントが見逃し得る完了フレームを、再開したクライアントが
     * 一度だけ届ける必要がある。
     */
    private void assertOneToolResult(List<JsonNode> union) {
        List<JsonNode> completed = union.stream()
                .filter(frame -> "item.tool_call.updated".equals(
                        frame.path("type").asText()))
                .filter(frame -> "completed".equals(frame.path("data").path(
                        "status").asText()))
                .toList();
        assertThat(completed)
                .as("the held call's result lands exactly once: %s", union)
                .hasSize(1);
    }

    // 【補足】Agent 定義（公開 API の POST /v1/agents 用）。MCP プロファイルのツールと、指定リビジョンの MCP サーバーを使う。
    // approval_mode=yolo でツール実行の承認待ちを省く。
    private Map<String, Object> definition(int revision) {
        return Map.of("model", Map.of(), "instructions",
                "Call the published MCP proof tool.",
                "tools", List.of(Map.of("type", "hosted_profile", "profile",
                        PROFILE)),
                "permission_policy", Map.of("approval_mode", "yolo"),
                "mcp_servers", List.of(Map.of("server_id", "fixture",
                        "server_revision", revision, "definition_digest",
                        DigestUtils.sha256Hex(mcpDigest + revision))));
    }

    private String createSession(String agent, String key) throws Exception {
        return api("POST", "/v1/agents/sessions", Map.of("agent_id", agent,
                "input", List.of(), "workspace", Map.of("workspace_id",
                        "workspace", "cwd_relative", "child")), key, 202)
                .path("id").asText();
    }

    private String submit(String session, String prompt) throws Exception {
        return api("POST", "/v1/agents/sessions/" + session + "/events",
                Map.of("type", "agent.session.input.message", "input",
                        List.of(Map.of("type", "input_text", "text", prompt))),
                prompt, 202).path("turn_id").asText();
    }

    private String turnStatus(String session, String turn) {
        return jdbc.queryForObject("SELECT status FROM ma_turn WHERE"
                + " tenant_id = ? AND session_id = ? AND turn_id = ?",
                String.class, tenant, session, turn);
    }

    // 【補足】偽モデル。会話履歴から最後の EXT_* プロンプトとツール結果を取り出し、
    // - まだツール結果が無ければ: 唯一の mcp_* ツールを value=<プロンプト> で呼ぶ tool_calls を返す
    // - 結果があれば: 結果に EXT_MCP_<rev>_<プロンプト> が含まれる（正しいリビジョンが応答した）ことを確認し、
    //   "FG12F_DONE_<プロンプト>" で終了する
    // 失敗は modelFailure に記録し、waitFor() の failFast で即座にテストを落とす。
    private void modelReply(HttpExchange exchange) throws IOException {
        try {
            JsonNode request = json.readTree(exchange.getRequestBody());
            modelRequests.add(request);
            String prompt = "";
            List<JsonNode> results = new ArrayList<>();
            for (JsonNode message : request.path("messages")) {
                if ("user".equals(message.path("role").asText())
                        && message.path("content").toString().contains(
                                "EXT_")) {
                    String text = message.path("content").toString();
                    prompt = text.substring(text.lastIndexOf("EXT_"))
                            .replaceAll("[^A-Z_].*", "");
                    results.clear();
                } else if ("tool".equals(message.path("role").asText())) {
                    results.add(message);
                }
            }
            assertThat(prompt).isNotBlank();
            List<String> mcpTool = new ArrayList<>();
            request.path("tools").forEach(tool -> {
                if (tool.at("/function/name").asText().startsWith("mcp_")) {
                    mcpTool.add(tool.at("/function/name").asText());
                }
            });
            assertThat(mcpTool).hasSize(1);
            int step = results.size();
            boolean call = step == 0;
            var chunk = json.createObjectNode().put("id", "stream-gap")
                    .put("object", "chat.completion.chunk").put("created", 0)
                    .put("model", "extension-fixture");
            var choice = chunk.putArray("choices").addObject().put("index", 0);
            var delta = choice.putObject("delta").put("role", "assistant");
            if (call) {
                delta.putArray("tool_calls").addObject().put("index", 0)
                        .put("id", "call_" + prompt + "_0").put("type",
                                "function")
                        .putObject("function").put("name", mcpTool.getFirst())
                        .put("arguments", json.writeValueAsString(
                                Map.of("value", prompt)));
            } else {
                assertThat(results.getLast().toString()).contains("EXT_MCP_"
                        + (REPLACED.equals(prompt) ? 2 : 1) + "_" + prompt);
                delta.put("content", "FG12F_DONE_" + prompt);
            }
            choice.putNull("finish_reason");
            String first = "data: " + json.writeValueAsString(chunk) + "\n\n";
            choice.putObject("delta");
            choice.put("finish_reason", call ? "tool_calls" : "stop");
            byte[] response = (first + "data: "
                    + json.writeValueAsString(chunk)
                    + "\n\ndata: [DONE]\n\n").getBytes(
                            StandardCharsets.UTF_8);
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

    // 【補足】テスト JVM 内で Spring サーバーを起動する（Store と組み込み Runtime Broker を有効、Harness 機能は外部プロセス）。
    private void startSpring() {
        spring = (ServletWebServerApplicationContext) new SpringApplicationBuilder(
                ManagedAgentServerApplication.class).run(
                        "--server.address=127.0.0.1",
                        "--server.port=" + port,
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
                        "--qwen.managed-agent.session-store.base-url=http://127.0.0.1:"
                                + port,
                        "--qwen.managed-agent.session-store.workspace-id=unused-global-workspace",
                        "--qwen.managed-agent.session-store.writer-lease-duration=3s",
                        "--qwen.managed-agent.harness.enabled=true",
                        "--qwen.managed-agent.harness.workspace-files-enabled=true",
                        "--qwen.managed-agent.harness.base-url=http://127.0.0.1:"
                                + harnessPort,
                        "--qwen.managed-agent.harness.token=" + TOKEN,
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
                        "--qwen.managed-agent.runtime-broker.credential-key-id=extensions",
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
        spring.getBean(WorkspaceStorageGuard.class).register(tenant, "storage",
                UUID.randomUUID().toString());
        jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id,"
                + " workspace_generation, storage_id, display_name, config_ref,"
                + " policy_ref, state) VALUES (?, 'workspace', 1, 'storage',"
                + " 'Stream gap', ?, ?, 'ACTIVE')", tenant,
                WorkspaceExecutionProfile.CONFIG_REF,
                WorkspaceExecutionProfile.POLICY_REF);
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id,"
                + " workspace_id, actor_id, role) VALUES (?, 'workspace', ?,"
                + " 'OPERATOR')", tenant,
                "actor".getBytes(StandardCharsets.UTF_8));
    }

    // 【補足】qwen CLI を `serve --profile hosted-harness` で別プロセス起動し、/capabilities が 200 になるまで待つ。
    // 起動のたびに HOME を分ける（home-<n>）ので、前回の状態が残らない。
    private void startHarness() throws Exception {
        Path home = Files.createDirectory(temporary.resolve("home-" + ++boots));
        Path config = Files.createDirectory(home.resolve(".qwen"));
        String modelUrl = "http://127.0.0.1:"
                + model.getAddress().getPort() + "/v1";
        json.writeValue(config.resolve("settings.json").toFile(),
                Map.of("security", Map.of("auth", Map.of("selectedType",
                        "openai")), "telemetry", Map.of("enabled", false),
                        "model", Map.of("name", "extension-fixture"),
                        "modelProviders", Map.of("openai", List.of(Map.of(
                                "id", "extension-fixture", "envKey",
                                "OPENAI_API_KEY", "baseUrl", modelUrl)))));
        ProcessBuilder builder = new ProcessBuilder(node, cli.toString(),
                "serve", "--profile", "hosted-harness", "--http-bridge",
                "--hostname", "127.0.0.1", "--port",
                Integer.toString(harnessPort), "--require-auth", "--no-web",
                "--workspace", temporary.resolve("decoy").toString(),
                "--managed-runtime-broker-url", "http://127.0.0.1:"
                        + brokerPort, "--managed-runtime-broker-token", TOKEN)
                .directory(temporary.resolve("decoy").toFile())
                .redirectErrorStream(true)
                .redirectOutput(temporary.resolve("harness-" + boots + ".log")
                        .toFile());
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
            assertThat(harness.isAlive()).as("Harness log: %s",
                    temporary.resolve("harness-" + boots + ".log")).isTrue();
            HttpResponse<String> capabilities = http.send(
                    HttpRequest.newBuilder(URI.create("http://127.0.0.1:"
                            + harnessPort + "/capabilities"))
                            .timeout(Duration.ofSeconds(2))
                            .header("Authorization", "Bearer " + TOKEN)
                            .build(), HttpResponse.BodyHandlers.ofString());
            assertThat(capabilities.statusCode()).isEqualTo(200);
        });
    }

    // 【補足】MCP フィクスチャーの証跡ファイル（processes.jsonl）から、指定種類（mcp.start / mcp.hold / mcp.effect）の行を返す。
    private List<JsonNode> events(String kind) throws Exception {
        if (!Files.exists(evidence)) {
            return List.of();
        }
        List<JsonNode> result = new ArrayList<>();
        for (String line : Files.readAllLines(evidence)) {
            JsonNode event = json.readTree(line);
            if (kind.equals(event.path("event").asText())) {
                result.add(event);
            }
        }
        return result;
    }

    /** The Session stream's committed public events, in sequence. （Session ストリームのコミット済み公開イベントをシーケンス順に並べる。） */
    private List<Map<String, Object>> ledger(String session) {
        return jdbc.queryForList("SELECT schema_version, projection_version,"
                + " sequence_id, CAST(event_id AS CHAR) AS event_id,"
                + " CAST(session_id AS CHAR) AS session_id,"
                + " CAST(turn_id AS CHAR) AS turn_id,"
                + " CAST(item_id AS CHAR) AS item_id,"
                + " CAST(content_part_id AS CHAR) AS content_part_id,"
                + " event_type, gmt_create, data_json, is_terminal"
                + " FROM ma_public_event WHERE tenant_id = ? AND"
                + " session_id = ? AND stream_kind = 'SESSION' AND"
                + " stream_id = '' ORDER BY sequence_id", tenant, session);
    }

    /** One ledger row exactly as the surface serves it. （公開インターフェースの返却形式どおりの台帳行一件。） */
    private JsonNode served(Map<String, Object> row, String surface)
            throws IOException {
        boolean web = "webshell".equals(surface);
        Object created = row.get("gmt_create");
        long millis = created instanceof java.sql.Timestamp stamp
                ? stamp.getTime()
                : ((Number) created).longValue();
        Map<String, Object> fields = new java.util.LinkedHashMap<>();
        fields.put("schema_version", row.get("schema_version"));
        fields.put("projection_version", row.get("projection_version"));
        fields.put("sequence", row.get("sequence_id"));
        fields.put("event_id", row.get("event_id"));
        fields.put("session_id", row.get("session_id"));
        fields.put("turn_id", row.get("turn_id"));
        fields.put("item_id", row.get("item_id"));
        fields.put("content_part_id", row.get("content_part_id"));
        fields.put("type", row.get("event_type"));
        fields.put("created_at", web ? millis : millis / 1000);
        fields.put("data", json.readTree(row.get("data_json").toString()));
        Object terminal = row.get("is_terminal");
        fields.put("terminal", terminal instanceof Boolean flag ? flag
                : ((Number) terminal).intValue() != 0);
        ObjectNode node = json.createObjectNode();
        fields.forEach((key, value) -> {
            if (value != null) {
                node.set(web ? camel(key) : key, json.valueToTree(value));
            }
        });
        return json.readTree(json.writeValueAsString(node));
    }

    // 【補足】Spring の公開 API を呼ぶヘルパー。int... expected は可変長引数（Java の varargs）で、許容するステータスを複数指定できる。
    private JsonNode api(String method, String path, Object body, String key,
            int... expected) throws Exception {
        var request = HttpRequest.newBuilder(URI.create(
                "http://127.0.0.1:" + port + path))
                .timeout(Duration.ofSeconds(10))
                .header("X-Qwen-Tenant-Id", tenant)
                .header("X-Qwen-Actor-Id", "actor")
                .header("Content-Type", "application/json")
                .method(method, body == null
                        ? HttpRequest.BodyPublishers.noBody()
                        : HttpRequest.BodyPublishers.ofString(
                                json.writeValueAsString(body)));
        if (key != null) {
            request.header("Idempotency-Key", key);
        }
        var response = http.send(request.build(),
                HttpResponse.BodyHandlers.ofString());
        assertThat(response.statusCode())
                .as("%s %s: %s", method, path, response.body())
                .isIn(java.util.Arrays.stream(expected).boxed().toList());
        return json.readTree(response.body());
    }

    private void waitFor(org.junit.jupiter.api.function.Executable assertion) {
        await().atMost(Duration.ofSeconds(60))
                .ignoreException(java.net.ConnectException.class)
                .failFast(() -> {
                    if (modelFailure.get() != null) {
                        throw new AssertionError("Model fixture: "
                                + temporary, modelFailure.get());
                    }
                }).untilAsserted(assertion::execute);
    }

    /**
     * One client of a Session's public or WebShell event stream. It owns its
     * HttpClient, so {@link #abort} cuts the connection mid-stream the way a
     * lost client does; {@link #frames} is everything it read.
     *
     * Session の公開イベントストリームまたは WebShell イベントストリームを読むクライアント一つ。
     * 自身の HttpClient を持つため、abort はクライアントを失った場合と同じようにストリームの途中で
     * 接続を切る。frames は読み取った内容すべてを保持する。
     */
    private final class Observer {
        private final List<JsonNode> frames = new CopyOnWriteArrayList<>();
        private final AtomicReference<Throwable> failure =
                new AtomicReference<>();
        private final HttpClient client = HttpClient.newBuilder()
                .version(HttpClient.Version.HTTP_1_1).build();
        private final String surface;
        private final Thread reader;
        private volatile boolean aborted;

        Observer(String surface, String session, long after) throws Exception {
            this.surface = surface;
            HttpRequest.Builder request;
            if ("public".equals(surface)) {
                request = HttpRequest.newBuilder(URI.create("http://127.0.0.1:"
                        + port + "/v1/agents/sessions/" + session
                        + "/events?stream=true")).GET();
                if (after > 0) {
                    request.header("Last-Event-ID", Long.toString(after));
                }
            } else {
                request = HttpRequest.newBuilder(URI.create("http://127.0.0.1:"
                        + port + "/api/agent/web-shell/v1/events/stream"))
                        .header("Content-Type", "application/json")
                        .POST(HttpRequest.BodyPublishers.ofString(
                                json.writeValueAsString(Map.of("sessionId",
                                        session, "afterSequence", after))));
            }
            HttpResponse<InputStream> response = client.send(request
                    .header("X-Qwen-Tenant-Id", tenant)
                    .header("X-Qwen-Actor-Id", "actor")
                    .header("Accept", "text/event-stream").build(),
                    HttpResponse.BodyHandlers.ofInputStream());
            assertThat(response.statusCode()).as("%s stream of %s", surface,
                    session).isEqualTo(200);
            assertThat(response.headers().firstValue("content-type")
                    .orElse("")).contains("text/event-stream");
            reader = new Thread(() -> read(response.body()),
                    "fg12f-" + surface + "-" + session);
            reader.setDaemon(true);
            reader.start();
            observers.add(this);
        }

        // 【補足】SSE の行を読み、空行でイベントを確定させて frames に追加する（id / event / data の組）。
        // id と JSON の sequence、event と type が一致しなければ不正として例外にする。
        // abort() による切断で起きる例外は正常なので記録しない。
        private void read(InputStream body) {
            try (BufferedReader lines = new BufferedReader(
                    new InputStreamReader(body, StandardCharsets.UTF_8))) {
                String id = null;
                String event = null;
                StringBuilder data = new StringBuilder();
                for (String line = lines.readLine(); line != null;
                        line = lines.readLine()) {
                    if (line.startsWith("id:")) {
                        id = line.substring(3).trim();
                    } else if (line.startsWith("event:")) {
                        event = line.substring(6).trim();
                    } else if (line.startsWith("data:")) {
                        data.append(data.length() == 0 ? "" : "\n")
                                .append(line.substring(5).stripLeading());
                    } else if (line.isEmpty() && data.length() > 0) {
                        JsonNode frame = json.readTree(data.toString());
                        if (!frame.path("sequence").asText().equals(id)
                                || !frame.path("type").asText()
                                        .equals(event)) {
                            throw new IllegalStateException("SSE id/event "
                                    + id + "/" + event + " do not name "
                                    + frame);
                        }
                        frames.add(frame);
                        id = null;
                        event = null;
                        data.setLength(0);
                    }
                }
            } catch (IOException | RuntimeException error) {
                if (!aborted) {
                    failure.compareAndSet(null, error);
                }
            }
        }

        long lastSequence() {
            return frames.isEmpty() ? 0
                    : frames.get(frames.size() - 1).path("sequence").asLong();
        }

        /** The stream has delivered the frame that starts the tool call. （ツール呼び出しの開始フレームがストリームに届いた。） */
        void awaitToolCall() {
            await().atMost(Duration.ofSeconds(60))
                    .pollInterval(Duration.ofMillis(250)).untilAsserted(() -> {
                        assertThat(failure.get()).isNull();
                        assertThat(frames.stream().map(frame -> frame.path(
                                "type").asText()).toList())
                                .contains("item.tool_call.updated");
                    });
        }

        // 【補足】HttpClient を強制停止してストリームを途中で切り、読み取りスレッドの終了を確認する。
        void abort() throws InterruptedException {
            aborted = true;
            client.shutdownNow();
            reader.join(10_000);
            assertThat(reader.isAlive()).as("the cut stream stopped").isFalse();
        }

        /**
         * The resumed client's frames after the cut one's, once it read the
         * ledger's tail: one contiguous sequence from 1 with no gap and no
         * duplicate, each frame exactly its committed row. A cursor the
         * server ignores replays the cut client's frames and reddens this on
         * the duplicate, not on a timeout.
         *
         * 再開したクライアントが台帳の末尾まで読んだ後、そのフレームを切断前のフレームに続ける。
         * 全体は 1 から始まる連続したシーケンスで、欠落も重複もなく、各フレームが対応するコミット済み行
         * に完全一致する必要がある。サーバーがカーソルを無視すれば切断前の内容が再生され、待ち時間の満了
         * 前に重複で検査が失敗する。
         */
        List<JsonNode> continueFrom(Observer cut, String session)
                throws Exception {
            long tail = ledger(session).size();
            await().atMost(Duration.ofSeconds(90))
                    .pollInterval(Duration.ofMillis(250)).untilAsserted(() -> {
                        assertThat(failure.get()).isNull();
                        assertThat(lastSequence()).isGreaterThanOrEqualTo(tail);
                    });
            abort();
            List<JsonNode> view = new ArrayList<>(cut.frames);
            view.addAll(frames);
            List<Long> sequences = view.stream()
                    .map(frame -> frame.path("sequence").asLong()).toList();
            assertThat(sequences).as("%s view of %s: no gap, no duplicate",
                    surface, session).isEqualTo(LongStream
                            .rangeClosed(1, sequences.size()).boxed().toList());
            List<JsonNode> expected = new ArrayList<>();
            for (Map<String, Object> row : ledger(session)
                    .subList(0, view.size())) {
                expected.add(served(row, surface));
            }
            assertThat(view).as("%s frames of %s are the ledger", surface,
                    session).isEqualTo(expected);
            return view;
        }
    }

    // 【補足】後片付け: 全 Observer の接続を閉じ、証跡を保存し、偽モデル・Harness・Spring・永続ワーカーを止める。
    @AfterEach
    void stop() {
        for (Observer observer : observers) {
            try {
                observer.client.shutdownNow();
            } catch (RuntimeException ignored) {
                // The client is already closed.
                // クライアントはすでに閉じている。
            }
        }
        saveEvidence();
        if (model != null) {
            model.stop(0);
        }
        if (modelExecutor != null) {
            modelExecutor.close();
        }
        if (harness != null) {
            harness.destroyForcibly();
            try {
                assertThat(harness.waitFor(10, TimeUnit.SECONDS)).isTrue();
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
            }
        }
        if (spring != null) {
            spring.close();
        }
        try {
            HostedDurableWorkers.stop(temporary.resolve("broker"), json);
        } catch (Exception stopped) {
            // The worker directory is already gone.
            // ワーカーのディレクトリはすでに存在しない。
        }
        http.close();
    }

    // 【補足】調査用に、各 Observer が受け取ったフレーム・公開イベント一覧・モデルへのリクエストを
    // target/fg12-cases/fg12f/<tenant>/ に保存する。
    private void saveEvidence() {
        if (jdbc == null) {
            return;
        }
        try {
            Path destination = Files.createDirectories(
                    Path.of("target/fg12-cases", "fg12f", tenant));
            System.out.println("HOSTED_MCP_STREAM_GAP_EVIDENCE "
                    + destination.toAbsolutePath());
            json.writeValue(destination.resolve("frames.json").toFile(),
                    observers.stream().map(observer -> Map.of("surface",
                            observer.surface, "frames", observer.frames))
                            .toList());
            json.writeValue(destination.resolve("events.json").toFile(),
                    jdbc.queryForList("SELECT session_id, turn_id,"
                            + " event_type, is_terminal FROM ma_public_event"
                            + " WHERE tenant_id = ? ORDER BY sequence_id",
                            tenant));
            json.writeValue(destination.resolve("model-requests.json")
                    .toFile(), modelRequests);
        } catch (IOException ignored) {
            // Evidence is best effort; the assertions already reported.
            // 証跡の収集は可能な範囲にとどめる。アサーションの結果はすでに報告されている。
        }
    }
}
