package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.persistence.WorkspaceStorageGuard;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import org.apache.commons.codec.digest.DigestUtils;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.api.condition.EnabledOnOs;
import org.junit.jupiter.api.condition.OS;
import org.junit.jupiter.api.io.CleanupMode;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.boot.builder.SpringApplicationBuilder;
import org.springframework.boot.web.servlet.context.ServletWebServerApplicationContext;
import org.springframework.dao.CannotAcquireLockException;
import org.springframework.jdbc.core.JdbcTemplate;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.NoSuchFileException;
import java.nio.file.Path;
import java.nio.file.attribute.FileTime;
import java.nio.file.attribute.PosixFilePermissions;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

import static com.alibaba.qwen.code.managedagent.HostedGateTestSupport.quote;
import static com.alibaba.qwen.code.managedagent.HostedGateTestSupport.reservePort;
import static org.assertj.core.api.Assertions.assertThat;
import static org.awaitility.Awaitility.await;
import static org.junit.jupiter.api.Assertions.assertAll;

// 【補足】このファイルの役割: 「公開済み拡張（MCP サーバーとフック）」が Hosted 環境で正しく動くかを、
// 本物の構成要素を全部起動して確かめる統合テスト（IT = Integration Test、Maven Failsafe で実行）。
// 起動するもの:
//   - Spring Boot の ManagedAgentServerApplication（制御プレーン。DB は使い捨ての MySQL 8.4）
//   - Hosted Harness（qwen の CLI を `serve --profile hosted-harness` で起動した Node.js プロセス）
//   - Runtime Broker（Spring 内蔵。ワーカープロセスを起動し、MCP サーバーやフックを実行させる）
//   - 偽の LLM（JDK の HttpServer で /v1/chat/completions を模倣。modelReply が決め打ちの応答を返す）
//   - フィクスチャー src/test/resources/hosted-extension-process.mjs（MCP サーバーとフックの両役を担い、
//     起動・呼び出しのたびに processes.jsonl へ「証拠（evidence）」を 1 行ずつ書く）
// 検証の主眼: Harness を強制終了・再起動しても、MCP やフックの副作用が二重実行されず、
// Session が固定した拡張のリビジョン（1 か 2）が守られ、キャンセル・クローズで子プロセスが確実に止まること。
// プロンプトは "EXT_..." という合言葉で、偽 LLM とフィクスチャーがその値で振る舞いを変える。
// Linux の cgroup v2 を使ってフックのプロセス群を監視するため、Linux でのみ実行する（@EnabledOnOs）。
@EnabledOnOs(OS.LINUX)
class HostedExtensionsIT {
    private static final String PROFILE = "hosted-workspace-mcp/1";
    private static final String TOKEN = "extension-process-fixture-token";
    private static final String CAPABILITY = "sha256:" + "a".repeat(64);
    private final ObjectMapper json = new ObjectMapper();
    private final HttpClient http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(3)).build();
    private final String tenant = UUID.randomUUID().toString();
    private final List<JsonNode> modelRequests = new CopyOnWriteArrayList<>();
    private final AtomicReference<Throwable> modelFailure = new AtomicReference<>();
    // 【補足】偽 LLM はテストとは別スレッドで動くため、そこで起きたアサーション失敗はここに保存し、
    // waitFor の failFast でテスト側に伝える（別スレッドで投げた例外はテストを失敗させないため）。
    // 下の @TempDir はテストごとの一時ディレクトリ。成功時だけ削除し、失敗時は調査用に残す。
    @TempDir(cleanup = CleanupMode.ON_SUCCESS)
    private Path temporary;
    private Path cli;
    private Path workspace;
    private Path evidence;
    private Path hookRoot;
    private Path canaryRoot;
    private String node;
    private String mcpDigest;
    private String hookDigest;
    private int port;
    private int harnessPort;
    private int brokerPort;
    private int boots;
    private boolean parkApprovals;
    private HttpServer model;
    private ExecutorService modelExecutor;
    private ServletWebServerApplicationContext spring;
    private JdbcTemplate jdbc;
    private Process harness;
    private Process canary;

    // 【補足】メインシナリオ。次の順に進む:
    //   1. EXT_BASE: リビジョン 1 の定義で Session を作り、1 ターン完了。ワーカーと MCP サーバーが起動している
    //   2. エージェント定義をリビジョン 2 に更新（既存 Session はリビジョン 1 のまま固定されるはず）
    //   3. Harness を強制終了・再起動（replaceHarness）→ EXT_COLD を実行。ワーカーも MCP も同じプロセスが
    //      使い続けられ（再起動されない）、DB の agent_revision は "1" のまま
    //   4. EXT_DENY: フックが deny を返すので MCP の副作用（effect）は増えない
    //   5. EXT_CANCEL: フックが子プロセスを作って止まる → ターンをキャンセル → フックと子プロセスが終了し、
    //      cgroup が空になる。関係のない canary プロセスは生き残る（巻き添えで殺さない）
    //   6. Session をクローズし、新しい Session を作るとリビジョン 2 の MCP・フックが使われる
    //   7. すべてのフック・MCP がワークスペース（workspace/child）を作業ディレクトリにして動いた
    @Test
    @Timeout(240)
    void publishedExtensionsSurviveHarnessReplacementCancellationAndCloseOnMySql() throws Exception {
        boot();
        JsonNode definition = api("POST", "/v1/agents", definition(1), "definition", 202);
        String agent = definition.path("id").asText();
        String session = createSession(agent, "initial");
        completeTurn(session, "EXT_BASE");
        JsonNode worker = worker(session);
        JsonNode mcp = events("mcp.start").getFirst();
        assertThat(running(worker)).isTrue();
        assertThat(running(mcp)).isTrue();
        assertEffects("EXT_BASE");
        assertThat(api("POST", "/v1/agents/" + agent, definition(2), "revision-two", 202)
                .path("revision").asText()).isEqualTo("2");

        replaceHarness();
        completeTurn(session, "EXT_COLD");
        assertThat(worker(session)).isEqualTo(worker);
        assertThat(events("mcp.start")).containsExactly(mcp);
        assertThat(jdbc.queryForObject("SELECT agent_revision FROM ma_session WHERE tenant_id = ? AND session_id = ?",
                String.class, tenant, session)).isEqualTo("1");
        assertThat(jdbc.queryForObject("SELECT agent_definition_digest FROM ma_session WHERE tenant_id = ? AND session_id = ?",
                String.class, tenant, session)).isEqualTo(definition.path("digest").asText());
        assertEffects("EXT_BASE", "EXT_COLD");

        completeTurn(session, "EXT_DENY");
        assertEffects("EXT_BASE", "EXT_COLD");
        String cancellation = submit(session, "EXT_CANCEL");
        waitFor(() -> assertThat(events("hook.child")).hasSize(1));
        JsonNode child = events("hook.child").getFirst();
        JsonNode hook = events("hook.hold").getFirst();
        assertThat(running(child)).isTrue();
        assertThat(running(hook)).isTrue();
        assertThat(Files.readString(cgroup(child).resolve("cgroup.events"))).contains("populated 1");
        api("POST", "/v1/agents/sessions/" + session + "/events",
                Map.of("type", "agent.session.cancel", "turn_id", cancellation), "cancel", 202);
        waitFor(() -> {
            assertThat(turnStatus(session, cancellation)).isEqualTo("CANCELLED");
            assertThat(running(child)).isFalse();
            assertThat(running(hook)).isFalse();
            assertHookUnitsEmpty();
        });
        assertThat(canary.isAlive()).isTrue();
        assertEffects("EXT_BASE", "EXT_COLD");
        completeTurn(session, "EXT_AFTER_CANCEL");
        assertEffects("EXT_BASE", "EXT_COLD", "EXT_AFTER_CANCEL");
        close(session, worker, mcp);

        String revised = createSession(agent, "revised");
        completeTurn(revised, "EXT_NEW");
        assertThat(jdbc.queryForObject("SELECT agent_revision FROM ma_session WHERE tenant_id = ? AND session_id = ?",
                String.class, tenant, revised)).isEqualTo("2");
        JsonNode revisedMcp = events("mcp.start").getLast();
        assertThat(revisedMcp.path("revision").asInt()).isEqualTo(2);
        close(revised, worker(revised), revisedMcp);
        assertEffects("EXT_BASE", "EXT_COLD", "EXT_AFTER_CANCEL", "EXT_NEW");
        assertThat(events("hook.call")).allSatisfy(event -> {
            assertThat(event.path("cwd").asText()).isEqualTo(workspace.toString());
            assertThat(event.at("/input/cwd").asText()).isEqualTo(workspace.toString());
        });
        assertThat(events("mcp.start")).allSatisfy(event ->
                assertThat(event.path("cwd").asText()).isEqualTo(workspace.toString()));
        assertThat(events("hook.call").stream().filter(event -> event.path("revision").asInt() == 2).toList())
                .hasSize(2);
        assertThat(canary.isAlive()).isTrue();
        assertThat(modelFailure.get()).isNull();
    }

    // 【補足】承認待ち（パーキング）のシナリオ。approval_mode=default にして MCP ツール呼び出しに
    // ユーザー承認を要求させる。
    //   1. EXT_PARK を送ると、フックは通過（{}）し、MCP 呼び出しの承認待ちで Turn が「保留（parked）」になる
    //   2. Harness を再起動してから、API で承認（allow）を返す
    //   3. 同じワーカー・同じ MCP サーバーで処理が再開され、フックは再実行されず（1 回のまま）、
    //      tools/call も 1 回だけ。LLM への 2 回目のリクエストは 1 回目と同じツール一覧を持つ
    // 「承認待ちの間に Harness が入れ替わっても、二重実行や設定のずれなく続きから再開できる」ことの確認。
    @Test
    @Timeout(150)
    void hooksAndMcpApprovalResumesOnTheSameOwnerAfterParkingAndHarnessReplacementOnMySql() throws Exception {
        parkApprovals = true;
        boot();
        var approvalDefinition = new java.util.LinkedHashMap<>(definition(1));
        approvalDefinition.put("permission_policy", Map.of("approval_mode", "default"));
        String agent = api("POST", "/v1/agents", approvalDefinition, "definition", 202).path("id").asText();
        String session = createSession(agent, "parked-mcp");
        String turn = submit(session, "EXT_PARK");
        var parkedAction = new AtomicReference<HostedParkedAction>();
        waitFor(() -> parkedAction.set(HostedParkedAction.read(jdbc, tenant, session, turn)));
        HostedParkedAction parked = parkedAction.get();
        List<JsonNode> hooks = events("hook.call");
        assertThat(hooks).singleElement().satisfies(hook ->
                assertThat(hook.at("/input/tool_input/value").asText()).isEqualTo("EXT_PARK"));
        List<JsonNode> mcpStarts = events("mcp.start");
        assertThat(mcpStarts).hasSize(1);
        assertThat(running(mcpStarts.getFirst())).isTrue();
        assertEffects();
        assertThat(modelRequests).hasSize(1);

        replaceHarness();
        String route = "/v1/agents/sessions/" + session;
        String actionRoute = route + "/actions/" + parked.actionId();
        JsonNode action = api("GET", actionRoute, null, null, 200);
        assertThat(action.path("tool_name").asText()).startsWith("mcp_");
        String operation = api("POST", actionRoute + "/responses", parked.response(action, "allow"),
                "parked-mcp-allow", 202).path("id").asText();
        waitFor(() -> {
            assertThat(api("GET", route + "/operations/" + operation, null, null, 200)
                    .at("/action_resolution/outcome").asText()).isEqualTo("decided");
            parked.assertSettled(jdbc, tenant, session, turn, "COMPLETED", "turn.completed");
        });
        assertThat(events("hook.call")).containsExactlyElementsOf(hooks);
        assertThat(events("mcp.start")).containsExactlyElementsOf(mcpStarts);
        assertThat(events("mcp.request").stream()
                .filter(event -> "tools/call".equals(event.path("method").asText())).toList()).hasSize(1);
        assertThat(execution(session, turn).path("execution_state").asText()).isEqualTo("SETTLED");
        assertEffects("EXT_PARK");
        assertThat(modelRequests).hasSize(2);
        assertThat(modelRequests.getLast().path("tools")).isEqualTo(modelRequests.getFirst().path("tools"));
        close(session, worker(session), mcpStarts.getFirst());
    }

    // 【補足】結果不明（UNKNOWN）の MCP 実行を安全側に倒すシナリオ。フックなし・MCP のみの定義を使う。
    //   1. EXT_UNKNOWN では、フィクスチャーの MCP サーバーが副作用（mcp-proof.jsonl への書き込み）を行った後に
    //      応答せず終了する。実行状態は UNKNOWN（成功したか分からない）になる
    //   2. Harness を再起動しても、その MCP 呼び出しを再実行してはいけない（副作用が二重になるため）。
    //      代わりに Turn は error_code=hosted_runtime_recovery_blocked で止まり、RUNNING のまま残る
    //   3. 新しい入力やクローズは turn_active（409）で拒否され、LLM への追加リクエストも発生しない
    // 「分からないものは勝手にやり直さず、運用者の判断を待つ」設計を確認している。
    @Test
    @Timeout(300)
    void disconnectedMcpEffectIsNotReplayedAfterHarnessReplacementOnMySql() throws Exception {
        boot();
        Map<String, Object> mcpOnly = new java.util.LinkedHashMap<>(definition(1));
        mcpOnly.remove("hook_catalog");
        String agent = api("POST", "/v1/agents", mcpOnly, "definition", 202).path("id").asText();
        String session = createSession(agent, "unknown");
        String original = submit(session, "EXT_UNKNOWN");
        waitFor(Duration.ofSeconds(90), () -> {
            assertEffects("EXT_UNKNOWN");
            assertThat(running(events("mcp.start").getFirst())).isFalse();
            assertThat(execution(session, original).path("execution_state").asText()).isEqualTo("UNKNOWN");
        });
        JsonNode originalExecution = execution(session, original);
        for (String field : List.of("execution_status", "result_json", "settled_at")) {
            assertThat(originalExecution.path(field).isNull()).as(field).isTrue();
        }
        JsonNode worker = worker(session);
        assertThat(running(worker)).isTrue();
        int requests = modelRequests.size();
        replaceHarness();
        // D7-2 parks a Turn whose parked Runtime execution stays unknown
        // instead of re-driving the takeover load on every backoff, and its
        // recheck is five minutes away, so the daemon no longer logs a
        // refusal inside this window. The durable park marker is what proves
        // the unknown-execution gate ran.
        // D7-2 は保留中の Runtime 実行の結果が不明な Turn を、バックオフのたびに引き継ぎロードし直すこと
        // なく保留する。再確認は 5 分後なので、この観測区間に Daemon は拒否をログ出力しなくなった。
        // 不明な実行に対する判定を通った証拠は、永続化された保留の印である。
        waitFor(Duration.ofSeconds(150), () -> assertThat(jdbc.queryForObject(
                "SELECT error_code FROM ma_turn WHERE tenant_id = ? AND session_id = ? AND turn_id = ?",
                String.class, tenant, session, original))
                .isEqualTo("hosted_runtime_recovery_blocked"));
        assertThat(turnStatus(session, original)).isEqualTo("RUNNING");
        JsonNode retry = api("POST", "/v1/agents/sessions/" + session + "/events",
                Map.of("type", "agent.session.input.message", "input", List.of(Map.of("type", "input_text", "text", "EXT_RETRY_UNKNOWN"))),
                "retry-unknown", 409);
        assertThat(retry.at("/error/code").asText()).isEqualTo("turn_active");
        assertEffects("EXT_UNKNOWN");
        assertThat(events("mcp.start")).hasSize(1);
        assertThat(events("mcp.request").stream().filter(event -> "tools/call".equals(event.path("method").asText())).toList())
                .hasSize(1);
        assertThat(worker(session)).isEqualTo(worker);
        assertThat(running(worker)).isTrue();
        assertThat(execution(session, original)).isEqualTo(originalExecution);
        assertThat(modelRequests).hasSize(requests);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_turn WHERE tenant_id = ? AND session_id = ?",
                Integer.class, tenant, session)).isEqualTo(1);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_tool_execution e JOIN ma_runtime_binding b"
                + " ON b.binding_id = e.binding_id AND b.runtime_generation = e.runtime_generation"
                + " WHERE b.tenant_id = ? AND e.harness_session_id = ?", Integer.class, tenant, session)).isEqualTo(1);
        JsonNode refused = api("POST", "/v1/agents/sessions/" + session + "/close", null, "unsafe-close", 409);
        assertThat(refused.at("/error/code").asText()).isEqualTo("turn_active");
        assertThat(jdbc.queryForObject("SELECT status FROM ma_session WHERE tenant_id = ? AND session_id = ?",
                String.class, tenant, session)).isNotEqualTo("CLOSED");
        assertThat(canary.isAlive()).isTrue();
        assertThat(modelFailure.get()).isNull();
    }

    // 【補足】指定ターンのツール実行レコード（ma_tool_execution）を 1 件取得して JSON にする。
    // Turn → Runtime バインディング → 実行の 3 テーブルを結合し、ちょうど 1 件であることも確認する。
    private JsonNode execution(String session, String turn) {
        var rows = jdbc.queryForList("SELECT e.execution_call_id, e.tool_call_id, e.runtime_session_id, e.binding_id,"
                + " e.runtime_generation, e.execution_state, e.execution_status, e.result_json, e.settled_at, e.reference_json"
                + " FROM ma_tool_execution e JOIN ma_runtime_binding b ON b.binding_id = e.binding_id"
                + " AND b.runtime_generation = e.runtime_generation JOIN ma_turn t ON t.tenant_id = b.tenant_id"
                + " AND t.session_id = e.harness_session_id AND t.prompt_id = e.turn_id"
                + " WHERE t.tenant_id = ? AND t.session_id = ? AND t.turn_id = ? AND b.workspace_id = 'workspace'",
                tenant, session, turn);
        assertThat(rows).hasSize(1);
        return json.valueToTree(rows.getFirst());
    }

    // 【補足】テスト環境一式を起動する。主な手順:
    //   1. 前提確認: -Dmysql.url（使い捨て MySQL）、-Dnode.executable、ビルド済み dist/cli.js があること
    //   2. 一時ディレクトリにワークスペース（workspace/child）、囮ディレクトリ（decoy）、Broker の状態置き場を作る
    //      decoy は「Harness の作業ディレクトリ」で、拡張が誤ってここで動いたら assertEffects で検出できる
    //   3. 委任された cgroup v2 の配下にフック用と canary 用のサブツリーを作り、canary プロセスを入れる
    //      （キャンセル時に無関係なプロセスまで止めていないかを確かめる目印）
    //   4. MCP サーバー定義（mcp.json）とフックカタログ（hooks.json）をリビジョン 1・2 の 2 版作る
    //   5. worker.mjs: 環境変数で上記設定を渡してから CLI を import する、Broker 用ワーカーの入口を書く
    //   6. 偽 LLM サーバーを起動し、Spring をポート競合時の再試行付きで起動する
    //   7. DB にワークスペースとアクセス権を直接登録し、最後に Harness を起動する
    private void boot() throws Exception {
        assertThat(System.getProperty("mysql.url")).as("Extension acceptance requires disposable MySQL 8.4")
                .startsWith("jdbc:mysql:");
        node = System.getProperty("node.executable");
        assertThat(node).isNotBlank();
        cli = Path.of(System.getProperty("qwen.cli.entry", "../../dist/cli.js")).toAbsolutePath().normalize();
        assertThat(cli).isRegularFile();
        temporary = temporary.toRealPath();
        workspace = Files.createDirectories(temporary.resolve("workspace/child"));
        Files.setLastModifiedTime(workspace.getParent(), FileTime.fromMillis(1));
        Files.createDirectory(temporary.resolve("decoy"));
        Files.createDirectory(temporary.resolve("broker"),
                PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString("rwx------")));
        evidence = temporary.resolve("processes.jsonl");
        String delegated = System.getenv("QWEN_MANAGED_HOOK_CGROUP_ROOT");
        assertThat(delegated).as("Run Maven inside a delegated Linux cgroup v2 subtree").isNotBlank();
        hookRoot = Files.createDirectory(Path.of(delegated).resolve("extensions-" + UUID.randomUUID()));
        canaryRoot = Files.createDirectory(Path.of(delegated).resolve("extensions-canary-" + UUID.randomUUID()));
        canary = new ProcessBuilder(node, "-e", "require('fs').writeFileSync(process.argv[1] + '/cgroup.procs',"
                + " String(process.pid)); setInterval(() => {}, 1000)", canaryRoot.toString())
                .redirectError(temporary.resolve("canary.log").toFile()).start();
        waitFor(() -> assertThat(Files.readString(canaryRoot.resolve("cgroup.procs")))
                .contains(Long.toString(canary.pid())));
        Path program = temporary.resolve("extension-process.mjs");
        try (var resource = getClass().getResourceAsStream("/hosted-extension-process.mjs")) {
            assertThat(resource).isNotNull();
            Files.copy(resource, program);
        }
        mcpDigest = DigestUtils.sha256Hex("mcp:" + Files.readString(program));
        hookDigest = DigestUtils.sha256Hex("hook:" + Files.readString(program));
        List<Map<String, Object>> servers = new ArrayList<>();
        List<Map<String, Object>> catalogs = new ArrayList<>();
        for (int revision = 1; revision <= 2; revision++) {
            servers.add(Map.of("tenantId", tenant, "workspaceId", "workspace", "serverId", "fixture",
                    "serverRevision", revision, "definitionDigest", DigestUtils.sha256Hex(mcpDigest + revision), "transport", "stdio", "command", node,
                    "args", List.of(program.toString(), "mcp", evidence.toString(), Integer.toString(revision))));
            Map<String, Object> hook = new java.util.LinkedHashMap<>(Map.of("hookId", "pre", "eventName", "PreToolUse",
                    "sequential", false, "failClosed", true, "async", false, "config", Map.of("type", "command", "command",
                            quote(node) + " " + quote(program.toString()) + " hook " + quote(evidence.toString())
                                    + " " + revision, "timeout", 60000)));
            hook.put("onceKey", null);
            catalogs.add(Map.of("tenantId", tenant, "workspaceId", "workspace", "catalogId", "fixture-hooks",
                    "catalogRevision", revision, "definitionDigest", DigestUtils.sha256Hex(hookDigest + revision), "hooks", List.of(hook)));
        }
        json.writeValue(temporary.resolve("mcp.json").toFile(), Map.of("version", 1, "servers", servers));
        json.writeValue(temporary.resolve("hooks.json").toFile(), Map.of("version", 1, "catalogs", catalogs));
        Path worker = temporary.resolve("worker.mjs");
        Files.writeString(worker, "process.env.QWEN_MANAGED_MCP_CONFIG="
                + json.writeValueAsString(temporary.resolve("mcp.json").toString())
                + "; process.env.QWEN_MANAGED_HOOK_CONFIG="
                + json.writeValueAsString(temporary.resolve("hooks.json").toString())
                + "; process.env.QWEN_MANAGED_HOOK_CGROUP_ROOT=" + json.writeValueAsString(hookRoot.toString())
                + "; process.argv[1]=" + json.writeValueAsString(cli.toString())
                + "; await import(" + json.writeValueAsString(cli.toUri().toString()) + ");\n");
        model = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        modelExecutor = Executors.newVirtualThreadPerTaskExecutor();
        model.setExecutor(modelExecutor);
        model.createContext("/v1/chat/completions", this::modelReply);
        model.start();
        spring = (ServletWebServerApplicationContext) HostedGateTestSupport
                .bootWithFreshPorts(this::probePorts, () -> new SpringApplicationBuilder(ManagedAgentServerApplication.class)
                .run("--server.address=127.0.0.1", "--server.port=" + port,
                        "--spring.datasource.url=" + System.getProperty("mysql.url"),
                        "--spring.datasource.driver-class-name=com.mysql.cj.jdbc.Driver",
                        "--spring.datasource.username=" + System.getProperty("mysql.user"),
                        "--spring.datasource.password=" + System.getProperty("mysql.password", ""),
                        "--qwen.managed-agent.trusted-actor-header=X-Qwen-Actor-Id",
                        "--qwen.managed-agent.definition-tool-profiles=" + PROFILE,
                        "--qwen.managed-agent.session-store.enabled=true",
                        "--qwen.managed-agent.session-store.base-url=http://127.0.0.1:" + port,
                        "--qwen.managed-agent.session-store.workspace-id=unused-global-workspace",
                        "--qwen.managed-agent.session-store.writer-lease-duration=3s",
                        "--qwen.managed-agent.action-parking.enabled=" + parkApprovals,
                        "--qwen.managed-agent.wake-dispatch.enabled=" + parkApprovals,
                        "--qwen.managed-agent.harness.enabled=true",
                        "--qwen.managed-agent.harness.workspace-files-enabled=true",
                        "--qwen.managed-agent.harness.base-url=http://127.0.0.1:" + harnessPort,
                        // 【補足】Spring→Harness の接続先（上）と、Harness 側の起動引数・環境変数と一致させる必要がある
                        // 認証トークンと capability ダイジェスト（下）。不一致だと Harness が接続を拒否する。
                        "--qwen.managed-agent.harness.token=" + TOKEN,
                        "--qwen.managed-agent.harness.capability-digest=" + CAPABILITY,
                        "--qwen.managed-agent.runtime-broker.enabled=true",
                        "--qwen.managed-agent.runtime-broker.token=" + TOKEN,
                        "--qwen.managed-agent.runtime-broker.mcp-parking.enabled=" + parkApprovals,
                        "--qwen.managed-agent.runtime-broker.durable-local-process=true",
                        "--qwen.managed-agent.runtime-broker.trusted-local-reboot-recovery=false",
                        "--qwen.managed-agent.runtime-broker.verified-workspace-recovery-enabled=true",
                        "--qwen.managed-agent.runtime-broker.workspace-cwd=" + temporary.resolve("decoy"),
                        "--qwen.managed-agent.runtime-broker.state-directory=" + temporary.resolve("broker"),
                        "--qwen.managed-agent.runtime-broker.credential-key-id=extensions",
                        "--qwen.managed-agent.runtime-broker.credential-key=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
                        "--qwen.managed-agent.runtime-broker.node-executable=" + node,
                        "--qwen.managed-agent.runtime-broker.worker-entry=" + worker,
                        "--qwen.managed-agent.runtime-broker.workspace-mounts[0].tenant-id=" + tenant,
                        "--qwen.managed-agent.runtime-broker.workspace-mounts[0].storage-id=storage",
                        "--qwen.managed-agent.runtime-broker.workspace-mounts[0].root=" + workspace.getParent()));
        jdbc = spring.getBean(JdbcTemplate.class);
        spring.getBean(WorkspaceStorageGuard.class).register(tenant, "storage", UUID.randomUUID().toString());
        jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation, storage_id,"
                + " display_name, config_ref, policy_ref, state) VALUES (?, 'workspace', 1, 'storage', 'Extensions', ?, ?, 'ACTIVE')",
                tenant, WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF);
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                + " VALUES (?, 'workspace', ?, 'OPERATOR')", tenant, "actor".getBytes(StandardCharsets.UTF_8));
        startHarness();
    }

    // 【補足】エージェント定義（POST /v1/agents の本体）。リビジョン番号に応じて、スキル本文と
    // 参照する MCP サーバー・フックカタログのリビジョン／ダイジェストを切り替える。
    // approval_mode=yolo は「ツール実行を承認なしで許可する」設定。
    private Map<String, Object> definition(int revision) {
        return Map.of("model", Map.of(), "instructions", "Use the explicitly published extension proof.",
                "tools", List.of(Map.of("type", "hosted_profile", "profile", PROFILE)),
                "permission_policy", Map.of("approval_mode", "yolo"),
                "skills", List.of(Map.of("name", "proof", "description", "Load the pinned acceptance instructions.",
                        "body", "EXT_SKILL_REVISION_" + revision, "base_directory", ".")),
                "mcp_servers", List.of(Map.of("server_id", "fixture", "server_revision", revision, "definition_digest", DigestUtils.sha256Hex(mcpDigest + revision))),
                "hook_catalog", Map.of("catalog_id", "fixture-hooks", "catalog_revision", revision, "definition_digest", DigestUtils.sha256Hex(hookDigest + revision)));
    }

    private String createSession(String agent, String key) throws Exception {
        return api("POST", "/v1/agents/sessions", Map.of("agent_id", agent, "input", List.of(),
                "workspace", Map.of("workspace_id", "workspace", "cwd_relative", "child")), key, 202).path("id").asText();
    }

    private String submit(String session, String prompt) throws Exception {
        return api("POST", "/v1/agents/sessions/" + session + "/events", Map.of("type", "agent.session.input.message",
                "input", List.of(Map.of("type", "input_text", "text", prompt))), prompt, 202).path("turn_id").asText();
    }

    // 【補足】プロンプトを送り、ターンが COMPLETED になるまで待ち、公開イベントに偽 LLM の最終応答
    // "EXT_DONE_<プロンプト>" が含まれることを確認する。
    private void completeTurn(String session, String prompt) throws Exception {
        String turn = submit(session, prompt);
        waitFor(() -> assertThat(turnStatus(session, turn)).as("%s, %s", prompt, temporary).isEqualTo("COMPLETED"));
        assertThat(api("GET", "/v1/agents/sessions/" + session + "/events", null, null, 200).toString())
                .contains("EXT_DONE_" + prompt);
    }

    private String turnStatus(String session, String turn) {
        return jdbc.queryForObject("SELECT status FROM ma_turn WHERE tenant_id = ? AND session_id = ? AND turn_id = ?",
                String.class, tenant, session, turn);
    }

    // 【補足】Harness を SIGKILL（destroyForcibly）で強制終了し、別プロセスとして再起動する。
    // 終了コード 137 = 128 + 9（SIGKILL）で、正常終了ではなく強制終了されたことを確認している。
    // クラッシュや Pod の入れ替えを模擬するための操作。
    private void replaceHarness() throws Exception {
        long original = harness.pid();
        harness.destroyForcibly();
        assertThat(harness.waitFor(10, TimeUnit.SECONDS)).isTrue();
        assertThat(harness.exitValue()).isEqualTo(137);
        startHarness();
        assertThat(harness.pid()).isNotEqualTo(original);
    }

    // 【補足】Harness（Node.js の qwen CLI）を子プロセスとして起動する。
    // 起動ごとに新しい HOME を作り（home-1, home-2…）、前回のプロセスの状態を持ち越さないようにする。
    // 環境変数は env.clear() で空にしてから必要なものだけ渡し、開発者の環境設定の影響を受けないようにする。
    private void startHarness() throws Exception {
        Path home = Files.createDirectory(temporary.resolve("home-" + ++boots));
        Path config = Files.createDirectory(home.resolve(".qwen"));
        String modelUrl = "http://127.0.0.1:" + model.getAddress().getPort() + "/v1";
        // 【補足】settings.json で OpenAI 互換プロバイダーを選び、その接続先を上の偽 LLM（modelUrl）に向ける。
        json.writeValue(config.resolve("settings.json").toFile(), Map.of("security", Map.of("auth", Map.of("selectedType", "openai")),
                "telemetry", Map.of("enabled", false), "model", Map.of("name", "extension-fixture"),
                "modelProviders", Map.of("openai", List.of(Map.of("id", "extension-fixture", "envKey", "OPENAI_API_KEY", "baseUrl", modelUrl)))));
        ProcessBuilder builder = new ProcessBuilder(node, cli.toString(), "serve", "--profile", "hosted-harness",
                "--http-bridge", "--hostname", "127.0.0.1", "--port", Integer.toString(harnessPort), "--require-auth",
                "--no-web", "--workspace", temporary.resolve("decoy").toString(), "--managed-runtime-broker-url",
                "http://127.0.0.1:" + brokerPort, "--managed-runtime-broker-token", TOKEN)
                // 【補足】出力はファイルに保存し、失敗時に saveEvidence で回収する。
                .directory(temporary.resolve("decoy").toFile()).redirectErrorStream(true)
                .redirectOutput(temporary.resolve("harness-" + boots + ".log").toFile());
        var env = builder.environment();
        env.clear();
        env.put("PATH", System.getenv("PATH"));
        env.putAll(Map.of("HOME", home.toString(), "QWEN_HOME", config.toString(), "QWEN_RUNTIME_DIR", home.resolve("runtime").toString(),
                "OPENAI_API_KEY", "fixture-only", "OPENAI_BASE_URL", modelUrl, "QWEN_SERVER_TOKEN", TOKEN,
                "QWEN_HOSTED_HARNESS_CAPABILITY_DIGEST", CAPABILITY, "QWEN_HOSTED_LIFECYCLE_V2_PROFILES", PROFILE,
                "QWEN_CODE_MODELS_DEV_REFRESH", "off"));
        // 【補足】承認待ちのテストでは、アイドル状態の Session を 3 秒で一時停止させ、保留（parking）を早く起こす。
        if (parkApprovals) {
            env.put("QWEN_E2E_IDLE_SUSPEND_MS", "3000");
        }
        for (String key : List.of("QWEN_CODE_SYSTEM_SETTINGS_PATH", "QWEN_CODE_SYSTEM_DEFAULTS_PATH", "QWEN_CODE_TRUSTED_FOLDERS_PATH")) {
            env.put(key, home.resolve(key + ".json").toString());
        }
        harness = builder.start();
        waitFor(() -> {
            assertThat(harness.isAlive()).as("Harness log: %s", temporary.resolve("harness-" + boots + ".log")).isTrue();
            assertThat(http.send(HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + harnessPort + "/capabilities"))
                    // 【補足】/capabilities が 200 を返せば Harness の起動完了とみなす。
                    .timeout(Duration.ofSeconds(2)).header("Authorization", "Bearer " + TOKEN).build(),
                    HttpResponse.BodyHandlers.discarding()).statusCode()).isEqualTo(200);
        });
    }

    // 【補足】偽 LLM の応答処理（OpenAI 互換の Chat Completions、ストリーミング形式）。
    // 1. 最後の user メッセージから "EXT_..." を取り出し、それ以降の tool メッセージ（ツール結果）を集める
    // 2. リクエストのツール一覧に skill と MCP ツール（mcp_ で始まる名前）がちょうど 1 つあることを確認する
    // 3. スキルを使うプロンプト（EXT_BASE / EXT_COLD / EXT_NEW）では、1 手目に skill ツール、2 手目に MCP ツールを呼ぶ。
    //    それ以外は 1 手目から MCP ツールを呼ぶ。スキル結果に正しいリビジョンの本文が入っているかも確認する
    // 4. ツール呼び出しが済んだら最終回答 "EXT_DONE_<プロンプト>" を返す
    // 応答は SSE（"data: {...}\n\n" の繰り返し、最後に "data: [DONE]"）で、内容チャンクと終了理由チャンクの 2 つを送る。
    // 例外やアサーション失敗はここでは投げず modelFailure に保存する（HTTP サーバーのスレッドで起きるため）。
    private void modelReply(HttpExchange exchange) throws IOException {
        try {
            JsonNode request = json.readTree(exchange.getRequestBody());
            modelRequests.add(request);
            String prompt = "";
            List<JsonNode> results = new ArrayList<>();
            for (JsonNode message : request.path("messages")) {
                if ("user".equals(message.path("role").asText()) && message.path("content").toString().contains("EXT_")) {
                    String text = message.path("content").toString();
                    prompt = text.substring(text.lastIndexOf("EXT_")).replaceAll("[^A-Z_].*", "");
                    results.clear();
                } else if ("tool".equals(message.path("role").asText())) {
                    results.add(message);
                }
            }
            assertThat(prompt).isNotBlank();
            boolean skill = List.of("EXT_BASE", "EXT_COLD", "EXT_NEW").contains(prompt);
            int revision = "EXT_NEW".equals(prompt) ? 2 : 1;
            List<String> names = new ArrayList<>();
            request.path("tools").forEach(tool -> names.add(tool.at("/function/name").asText()));
            assertThat(names).contains("skill");
            List<JsonNode> mcpTools = new ArrayList<>();
            request.path("tools").forEach(tool -> {
                if (tool.at("/function/name").asText().startsWith("mcp_")) {
                    mcpTools.add(tool);
                }
            });
            assertThat(mcpTools).hasSize(1);
            assertThat(mcpTools.getFirst().at("/function/description").asText())
                    .contains("Append a durable process acceptance proof.");
            String mcpName = mcpTools.getFirst().at("/function/name").asText();
            if (skill && !results.isEmpty()) {
                assertThat(results.getFirst().toString()).contains("EXT_SKILL_REVISION_" + revision)
                        .doesNotContain("EXT_SKILL_REVISION_" + (3 - revision));
            }
            int step = results.size();
            boolean call = step < (skill ? 2 : 1);
            var chunk = json.createObjectNode().put("id", "extensions").put("object", "chat.completion.chunk")
                    .put("created", 0).put("model", "extension-fixture");
            var choice = chunk.putArray("choices").addObject().put("index", 0);
            var delta = choice.putObject("delta").put("role", "assistant");
            if (call) {
                boolean load = skill && step == 0;
                delta.putArray("tool_calls").addObject().put("index", 0).put("id", "call_" + prompt + "_" + step)
                        .put("type", "function").putObject("function").put("name", load ? "skill" : mcpName)
                        .put("arguments", json.writeValueAsString(load ? Map.of("skill", "proof") : Map.of("value", prompt)));
            } else {
                assertThat(results.getLast().toString()).contains("EXT_DENY".equals(prompt)
                        ? "EXT_DENIED" : "EXT_MCP_" + revision + "_" + prompt);
                delta.put("content", "EXT_DONE_" + prompt);
            }
            choice.putNull("finish_reason");
            String first = "data: " + json.writeValueAsString(chunk) + "\n\n";
            choice.putObject("delta");
            choice.put("finish_reason", call ? "tool_calls" : "stop");
            byte[] response = (first + "data: " + json.writeValueAsString(chunk) + "\n\ndata: [DONE]\n\n")
                    .getBytes(StandardCharsets.UTF_8);
            exchange.getResponseHeaders().set("Content-Type", "text/event-stream");
            exchange.sendResponseHeaders(200, response.length);
            exchange.getResponseBody().write(response);
        } catch (Exception | AssertionError failure) {
            modelFailure.compareAndSet(null, failure);
        } finally {
            exchange.close();
        }
    }

    // 【補足】Session をクローズし、後片付けが完全に行われたことを確認する:
    // ワーカーと MCP サーバーのプロセスが止まり、フックの cgroup が空で、Runtime バインディングが RELEASED になり
    // 排出記録（drain receipt）が残り、Runtime Session がすべて終了状態で、canary は生きている。
    private void close(String session, JsonNode worker, JsonNode mcp) throws Exception {
        assertThat(running(worker)).isTrue();
        assertThat(running(mcp)).isTrue();
        String operation = api("POST", "/v1/agents/sessions/" + session + "/close", null, "close-" + session, 202).path("id").asText();
        // A close the daemon answers with its recovery refusal is re-driven
        // on the dispatch backoff, whose cap is 60s; the default 40s window
        // ends mid-backoff and reads the still-recovering operation as a
        // failure.
        // Daemon が復旧中として拒否したクローズは、上限 60 秒のディスパッチのバックオフ後に再試行する。
        // 既定の 40 秒では待機の途中で期限が来るため、まだ復旧中の操作を失敗と誤認する。
        waitFor(Duration.ofSeconds(150), () -> assertThat(api("GET", "/v1/agents/sessions/" + session + "/operations/" + operation,
                null, null, 200).path("status").asText()).isEqualTo("completed"));
        assertThat(running(worker)).isFalse();
        assertThat(running(mcp)).isFalse();
        assertHookUnitsEmpty();
        String binding = worker.path("binding").asText();
        assertThat(jdbc.queryForObject("SELECT binding_state FROM ma_runtime_binding WHERE binding_id = ?",
                String.class, binding)).isEqualTo("RELEASED");
        assertThat(jdbc.queryForObject("SELECT drain_receipt_json FROM ma_runtime_binding WHERE binding_id = ?",
                String.class, binding)).isNotBlank();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_runtime_session WHERE binding_id = ?"
                + " AND session_state NOT IN ('RELEASED', 'FAILED')", Integer.class, binding)).isZero();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_runtime_session WHERE binding_id = ? AND execution_storage_id IS NOT NULL",
                Integer.class, binding)).isZero();
        assertThat(canary.isAlive()).isTrue();
    }

    // 【補足】Session に割り当てられたワーカープロセスの識別情報を作る。DB のバインディングから
    // Broker の登録ファイル（broker/<resourceId>.json）をたどり、PID・起動時刻（ticks）・OS の起動 ID をまとめる。
    // PID だけだと再利用される可能性があるため、起動時刻と起動 ID も合わせて「同じプロセスか」を判定する。
    private JsonNode worker(String session) throws Exception {
        String binding = jdbc.queryForObject("SELECT binding_id FROM ma_runtime_binding WHERE tenant_id = ? AND isolation_key = ?",
                String.class, tenant, session);
        JsonNode handle = json.readTree(jdbc.queryForObject("SELECT resource_handle_json FROM ma_runtime_binding WHERE binding_id = ?",
                String.class, binding));
        JsonNode registration = json.readTree(Files.readString(temporary.resolve("broker").resolve(handle.path("resourceId").asText() + ".json")));
        return json.createObjectNode().put("binding", binding).put("pid", registration.path("pid").asLong())
                .put("startTicks", registration.path("started").asText().replace("ticks:", ""))
                .put("bootId", handle.path("bootId").asText());
    }

    // 【補足】プロセスがまだ動いているかを Linux の /proc から判定する。
    // 1. OS の boot_id が記録時と違えば（再起動後なら）別物なので false
    // 2. /proc/<pid>/stat が無ければ終了済みで false
    // 3. stat の状態が Z（ゾンビ）でなく、22 番目のフィールド（起動時刻）が記録と一致すれば true
    //    ")" の後ろから分割するのは、プロセス名に空白や括弧が含まれても崩れないようにするため
    private boolean running(JsonNode process) throws Exception {
        if (!Files.readString(Path.of("/proc/sys/kernel/random/boot_id")).strip().equals(process.path("bootId").asText())) {
            return false;
        }
        Path stat = Path.of("/proc", process.path("pid").asText(), "stat");
        String value;
        try {
            value = Files.readString(stat);
        } catch (NoSuchFileException stopped) {
            return false;
        }
        String[] fields = value.substring(value.lastIndexOf(')') + 2).split(" ");
        return !"Z".equals(fields[0]) && fields[19].equals(process.path("startTicks").asText());
    }

    // 【補足】/proc/self/cgroup の値（"0::/xxx"）から先頭 3 文字を除き、cgroup のディレクトリを得る。
    // それがフック用サブツリーの配下にあること（＝隔離されて実行された）も確認する。
    private Path cgroup(JsonNode process) {
        Path path = Path.of("/sys/fs/cgroup" + process.path("cgroup").asText().substring(3));
        assertThat(path).startsWith(hookRoot);
        return path;
    }

    // 【補足】フック用 cgroup の各ユニットの cgroup.events が "populated 0"（中にプロセスが残っていない）であることを確認する。
    private void assertHookUnitsEmpty() throws Exception {
        try (var units = Files.list(hookRoot)) {
            for (Path unit : units.filter(Files::isDirectory).toList()) {
                assertThat(Files.readString(unit.resolve("cgroup.events"))).contains("populated 0");
            }
        }
    }

    // 【補足】フィクスチャーが書いた証拠ファイル（JSON Lines 形式）から、指定種別のイベントだけを取り出す。
    // 種別: mcp.start / mcp.request / mcp.effect / hook.call / hook.hold / hook.child など。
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

    // 【補足】MCP ツールの副作用が、期待どおりの値・順番で、ちょうどその回数だけ起きたことを 2 か所で確認する:
    // フィクスチャーの記録（mcp.effect）と、ワークスペースに書かれた mcp-proof.jsonl。
    // decoy 側に mcp-proof.jsonl が無いことで、MCP サーバーが正しい作業ディレクトリで動いたことも確かめる。
    private void assertEffects(String... expected) throws Exception {
        assertThat(events("mcp.effect").stream().map(event -> event.path("value").asText()).toList()).containsExactly(expected);
        List<String> effects = new ArrayList<>();
        Path proof = workspace.resolve("mcp-proof.jsonl");
        if (Files.exists(proof)) {
            for (String line : Files.readAllLines(proof)) {
                effects.add(json.readTree(line).path("value").asText());
            }
        }
        assertThat(effects).containsExactly(expected);
        assertThat(temporary.resolve("decoy/mcp-proof.jsonl")).doesNotExist();
    }

    // 【補足】Spring の公開 API を呼ぶヘルパー。key があれば Idempotency-Key ヘッダーを付ける
    // （同じキーでの再送を 1 回の操作として扱わせるため）。int... expected は可変長引数で、許容するステータスコードの一覧。
    private JsonNode api(String method, String path, Object body, String key, int... expected) throws Exception {
        var request = HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + path))
                // 【補足】trusted-actor-header 設定により、下のテナント／アクターのヘッダーがそのまま呼び出し元として扱われる。
                .timeout(Duration.ofSeconds(10)).header("X-Qwen-Tenant-Id", tenant).header("X-Qwen-Actor-Id", "actor")
                .header("Content-Type", "application/json").method(method, body == null ? HttpRequest.BodyPublishers.noBody()
                        : HttpRequest.BodyPublishers.ofString(json.writeValueAsString(body)));
        if (key != null) {
            request.header("Idempotency-Key", key);
        }
        var response = http.send(request.build(), HttpResponse.BodyHandlers.ofString());
        assertThat(response.statusCode()).as("%s %s: %s", method, path, response.body()).isIn(java.util.Arrays.stream(expected).boxed().toList());
        return json.readTree(response.body());
    }

    // 【補足】非同期に進む処理を待つため、Awaitility でアサーションが通るまで繰り返し試す（既定 40 秒）。
    // 接続拒否や DB のロック競合は一時的なものとして無視し、偽 LLM で失敗が記録されたら即座に打ち切る（failFast）。
    private void waitFor(org.junit.jupiter.api.function.Executable assertion) {
        waitFor(Duration.ofSeconds(40), assertion);
    }

    private void waitFor(Duration timeout,
            org.junit.jupiter.api.function.Executable assertion) {
        await().atMost(timeout)
                .ignoreExceptionsMatching(e -> e instanceof java.net.ConnectException
                        || e instanceof CannotAcquireLockException)
                .failFast(() -> {
                    if (modelFailure.get() != null) {
                        throw new AssertionError("Model fixture: " + temporary, modelFailure.get());
                    }
                })
                .untilAsserted(assertion::execute);
    }

    // 【補足】テストごとの後片付け。assertAll を使うので、途中の 1 つが失敗しても残りの片付けはすべて実行され、
    // 失敗はまとめて報告される。証拠の保存 → 偽 LLM・Harness・canary の停止 → 残った拡張プロセスの強制終了 →
    // Spring の停止 → Broker のワーカー停止 → cgroup ディレクトリの削除（深い順）の順に行う。
    @AfterEach
    void stop() {
        assertAll(this::saveEvidence,
                () -> { if (model != null) {
                    model.stop(0);
                } },
                () -> { if (modelExecutor != null) {
                    modelExecutor.close();
                } },
                () -> { if (harness != null) {
                    harness.destroyForcibly();
                    assertThat(harness.waitFor(10, TimeUnit.SECONDS)).isTrue();
                } },
                () -> { if (canary != null) {
                    canary.destroyForcibly();
                    assertThat(canary.waitFor(10, TimeUnit.SECONDS)).isTrue();
                } },
                () -> { if (evidence != null && Files.exists(evidence)) {
                    for (String kind : List.of("mcp.start", "hook.hold", "hook.child")) {
                        for (JsonNode process : events(kind)) {
                            if (running(process)) {
                                ProcessHandle.of(process.path("pid").asLong()).orElseThrow().destroyForcibly();
                                await().atMost(Duration.ofSeconds(10)).until(() -> !running(process));
                            }
                        }
                    }
                } },
                () -> { if (spring != null) {
                    spring.close();
                } },
                () -> HostedDurableWorkers.stop(temporary.resolve("broker"), json),
                () -> {
                    for (Path root : new Path[]{hookRoot, canaryRoot}) {
                        if (root == null) {
                            continue;
                        }
                        try (var entries = Files.walk(root)) {
                            for (Path entry : entries.filter(Files::isDirectory).sorted(Comparator.reverseOrder()).toList()) {
                                Files.delete(entry);
                            }
                        }
                    }
                }, http::close);
    }

    // 【補足】調査用に、証拠ファイル・Harness のログ・偽 LLM へのリクエスト・DB の主要テーブルを
    // target/failsafe-reports/hosted-extension-evidence/<テナント>/ に保存する。CI で失敗したときの手掛かりになる。
    private void saveEvidence() throws Exception {
        Path destination = Files.createDirectories(Path.of("target/failsafe-reports/hosted-extension-evidence", tenant));
        System.out.println("HOSTED_EXTENSIONS_EVIDENCE " + destination.toAbsolutePath());
        json.writeValue(destination.resolve("model-requests.json").toFile(), modelRequests);
        for (String name : List.of("processes.jsonl", "workspace/child/mcp-proof.jsonl", "harness-1.log", "harness-2.log")) {
            Path source = temporary.resolve(name);
            if (Files.exists(source)) {
                Files.copy(source, destination.resolve(source.getFileName()));
            }
        }
        if (jdbc != null) {
            json.writeValue(destination.resolve("turns.json").toFile(), jdbc.queryForList(
                    "SELECT session_id, turn_id, prompt_id, status, error_code FROM ma_turn WHERE tenant_id = ?", tenant));
            json.writeValue(destination.resolve("bindings.json").toFile(), jdbc.queryForList(
                    "SELECT binding_id, runtime_generation, binding_state, drain_receipt_json FROM ma_runtime_binding WHERE tenant_id = ?", tenant));
            json.writeValue(destination.resolve("executions.json").toFile(), jdbc.queryForList(
                    "SELECT e.execution_call_id, e.tool_call_id, e.runtime_session_id, e.harness_session_id, e.turn_id,"
                            + " e.execution_state, e.execution_status, e.result_json, e.settled_at FROM ma_tool_execution e"
                            + " JOIN ma_runtime_binding b ON b.binding_id = e.binding_id AND b.runtime_generation = e.runtime_generation"
                            + " WHERE b.tenant_id = ?", tenant));
        }
    }

    // The advertised ports are probed and then rebound by the application; a
    // bind conflict there is retried with fresh ports (see
    // HostedGateTestSupport#bootWithFreshPorts).
    // 公開するポートは事前確認の後でアプリケーションが改めてバインドする。そこで競合した場合は、
    // 新しいポートを選んで起動を再試行する（HostedGateTestSupport#bootWithFreshPorts 参照）。
    private void probePorts() {
        port = reservePort();
        harnessPort = reservePort();
        // 【補足】Runtime Broker は Spring に内蔵されているため、Spring と同じポートを使う。
        brokerPort = port;
    }
}
