package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.daemon.HarnessSessionRef;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.persistence.FaultingExtensionRecordStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedExtensionRecordStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedTaskEventStore;
import com.alibaba.qwen.code.managedagent.persistence.StoreFaultGate;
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
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.context.annotation.Primary;
import org.springframework.jdbc.core.JdbcTemplate;

import java.io.IOException;
import java.io.InputStream;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.SocketTimeoutException;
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
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

import static com.alibaba.qwen.code.managedagent.HostedGateTestSupport.attachment;
import static com.alibaba.qwen.code.managedagent.HostedGateTestSupport.quote;
import static com.alibaba.qwen.code.managedagent.HostedGateTestSupport.reservePort;
import static org.assertj.core.api.Assertions.assertThat;
import static org.awaitility.Awaitility.await;
import static org.junit.jupiter.api.Assertions.assertAll;

// FG13a (issues #14054/#14449): lost replies for the managed Hook.
// The dispatch reply is dropped after the worker admitted the operation, so
// the retry must resolve the same operation through the owner's status, keep
// exactly one physical call, and apply its single result. The catalog reply
// is dropped before the registration commits, so the retried admission must
// register the pinned catalog once instead of appending a second record. The
// HTTP endpoint consumes the request and drops its reply, so the receipt stays
// unknown and the endpoint is never called again.
// FG13a（#14054、#14449）。管理対象 Hook の応答消失を確認する。ワーカーによる操作の受け入れ後に
// ディスパッチ応答が失われても、再試行は所有者の状態から同じ操作を解決し、実際の呼び出しも結果の適用
// も一度だけにする。カタログの応答は登録のコミット前に失われるため、再試行は固定済みカタログを一度
// だけ登録し、二つ目のレコードを追記しない。HTTP エンドポイントがリクエストを消費して応答を失う場合
// は、受領記録は結果不明のままとし、エンドポイントを再度呼び出さない。
//
// 【補足】このファイルの役割: フック実行に関わる通信や DB コミットの「応答だけが失われる」「コミットが拒否される」
// 障害を注入し、フックが二重実行されず、結果を推測で確定せず、後から正しく回復できるかを検証する統合テスト。
// 【補足】障害の注入方法は 2 種類:
//   A. HostedSessionRelayForwardingProxy（Harness と Runtime Broker の間のプロキシ）で特定の応答を捨てる
//      - Rule.drop(条件, 名前): 条件に合う要求の応答を捨てる（要求自体は Broker に届き、処理される）
//      - Rule.dropResponse(要求条件, 応答条件, 名前): 応答の中身も条件にして捨てる
//      要求の "kind" で対象を選ぶ: hook-execute（実行依頼）/ hook-status（状態照会）/ hook-catalog（カタログ登録）
//   B. StoreFaultGate（persistence パッケージのテスト用部品）で DB への拡張レコードのコミットに失敗を起こす
//      - arm(段階): その段階のコミットをトランザクションごと拒否（ロールバック）する
//      - armAck(段階): コミットは成功させ、呼び出し元への成功応答（ack）だけを失わせる
//      下の StoreFaultConfiguration が本物のレコードストア Bean を FaultingExtensionRecordStore に差し替える。
// 【補足】テスト名の FG13a = 応答消失、FG13b = ストアの拒否、FG13f = 拒否／失敗判定の応答消失。
// いずれも「実際のフック呼び出し回数（events("hook.call")）が 1 回のまま」であることが共通の確認点。
@EnabledOnOs(OS.LINUX)
class HostedHookReplyLossFaultGatesIT {
    private static final String PROFILE = "hosted-workspace-files/1";
    private static final String TOKEN = "hook-fault-fixture-token";
    private static final String CAPABILITY = "sha256:" + "a".repeat(64);
    private static final String PROOF = "FG13_HOOK_TOOL_PROOF";
    private final ObjectMapper json = new ObjectMapper();
    private final HttpClient http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(3)).build();
    private final String tenant = UUID.randomUUID().toString();
    private final List<JsonNode> modelRequests = new CopyOnWriteArrayList<>();
    private final AtomicReference<Throwable> modelFailure = new AtomicReference<>();
    private final AtomicInteger hookRequests = new AtomicInteger();
    private final List<String> hookRequestLog = new CopyOnWriteArrayList<>();
    // 【補足】上の 2 つは HTTP フック用の偽エンドポイント（startHookEndpoint）が受けた要求の回数と記録。
    // 「応答が失われても HTTP フックが再送されない」ことを数で確認するのに使う。
    @TempDir(cleanup = CleanupMode.ON_SUCCESS)
    private Path temporary;
    private Path cli;
    private Path workspace;
    private Path evidence;
    private Path hookRoot;
    private String node;
    private String hookDigest;
    private int port;
    private int harnessPort;
    private int brokerPort;
    private int boots;
    private HttpServer model;
    private ServerSocket hookEndpoint;
    private ExecutorService modelExecutor;
    private ServletWebServerApplicationContext spring;
    private JdbcTemplate jdbc;
    private Process harness;
    private HostedSessionRelayForwardingProxy proxy;

    // 【補足】実行依頼（hook-execute）の応答を捨てるケース。ワーカーは依頼を受け付けて実際にフックを動かしているが、
    // Harness には応答が届かない。Harness が再試行しても、ワーカーの状態から同じ操作を見つけるので
    // フックは 1 回しか動かず、許可も 1 回、ツール結果も LLM に 1 件だけ届くことを確認する。
    @Test
    @Timeout(300)
    void fg13aExecuteReplyLossKeepsOnePhysicalCallOnMySql() throws Exception {
        boot("60000", "1000", "hook-solo");
        proxy.arm(HostedSessionRelayForwardingProxy.Rule.drop(
                (method, path, body) -> path.contains("/control") && body.contains("\"kind\":\"hook-execute\""),
                "hook-execute-reply"));
        JsonNode definition = api("POST", "/v1/agents", definition(), "definition", 202);
        String session = createSession(definition.path("id").asText(), "initial");
        submit(session, "FG13_EXECUTE_LOSS");
        waitFor(() -> assertThat(events("hook.call")).hasSize(1));
        // The dispatch reply is gone, but the retry resolves the same
        // operation through the owner's status: one physical call, one allow.
        // ディスパッチの応答は失われたが、再試行は所有者の状態から同じ操作を解決する。
        // 実際の呼び出しは一度、許可も一度である。
        waitFor(() -> {
            JsonNode execution = hookExecution(session);
            assertThat(execution.at("/run/state").asText()).isEqualTo("settled");
            assertThat(execution.at("/run/execution").asText()).isEqualTo("settled");
        });
        assertThat(events("hook.call")).hasSize(1);
        assertThat(events("hook.allow")).hasSize(1);
        assertThat(hookResult(session).path("outcome").asText()).isEqualTo("success");
        waitFor(() -> assertThat(modelRequests.toString()).contains(PROOF));
        // The completion request must carry exactly one result for the call
        // the fixture emitted; a duplicate delivery would otherwise pass.
        // 完了リクエストに、フィクスチャーが生成した呼び出しの結果をちょうど一つ含むことを確認する。
        // 件数を確認しないと重複配送でも通ってしまう。
        long results = 0;
        for (JsonNode message : modelRequests.getLast().path("messages")) {
            if ("tool".equals(message.path("role").asText())
                    && "call_FG13_EXECUTE_LOSS".equals(message.path("tool_call_id").asText())) {
                results++;
            }
        }
        assertThat(results).as("tool results for the emitted call").isEqualTo(1);
        assertThat(Files.readString(temporary.resolve("proxy.log"))).contains("PROXY dropped hook-execute-reply");
        assertThat(modelFailure.get()).isNull();
    }

    // 【補足】HTTP フック用の偽エンドポイントを起動する。要求を受けたら最後まで読み、応答を返さずに接続を閉じる
    // （＝「要求は処理されたかもしれないが応答が失われた」状況）。受けた回数を hookRequests で数える。
    // 素の ServerSocket を使うのは、HTTP サーバーライブラリだと必ず何らかの応答を返してしまうため。
    // Thread.ofVirtual() は Java 21 の仮想スレッド（軽量スレッド）。
    private String startHookEndpoint() throws IOException {
        hookEndpoint = new ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"));
        Thread.ofVirtual().name("hook-endpoint").start(() -> {
            while (!hookEndpoint.isClosed()) {
                try (Socket client = hookEndpoint.accept()) {
                    hookRequests.incrementAndGet();
                    hookRequestLog.add("request " + hookRequests.get() + " accepted");
                    client.setSoTimeout(2000);
                    try (InputStream input = client.getInputStream()) {
                        byte[] buffer = new byte[8192];
                        while (input.read(buffer) >= 0) {
                            // Drain the request; the client waits for a reply.
                            // リクエストを最後まで読む。クライアントは応答を待っている。
                        }
                    } catch (SocketTimeoutException complete) {
                        // The request is complete once the client stops writing.
                        // クライアントが書き込みを終えた時点で、リクエストはすべて届いている。
                    }
                    // Closing without a response drops the reply.
                    // 応答を送らずに接続を閉じて、応答の消失を再現する。
                } catch (IOException closed) {
                    return;
                }
            }
        });
        return "http://127.0.0.1:" + hookEndpoint.getLocalPort() + "/hook";
        // 【補足】戻り値の URL は boot() の httpUrl 引数に渡され、フックの種別が command ではなく http になる。
    }

    private void boot(String timeoutMs, String holdMs, String signalMode) throws Exception {
        boot(timeoutMs, holdMs, signalMode, null);
    }

    // 【補足】テスト環境を起動する。引数:
    //   timeoutMs: フックのタイムアウト、holdMs: フィクスチャーが判定を返すまでの待ち時間
    //   signalMode: フィクスチャーの動作（hook-solo=子プロセスなしで許可、hook-deny=拒否、hook-fail=判定なしで異常終了）
    //   httpUrl: null 以外なら、コマンドフックの代わりにその URL を呼ぶ HTTP フックを登録する
    // Spring は .sources(StoreFaultConfiguration.class) を追加して起動し、レコードストアを障害注入可能なものに差し替える。
    // Harness と Broker の間には HostedSessionRelayForwardingProxy を挟む。
    private void boot(String timeoutMs, String holdMs, String signalMode, String httpUrl) throws Exception {
        assertThat(System.getProperty("mysql.url")).as("Hook fault gates require disposable MySQL 8.4")
                .startsWith("jdbc:mysql:");
        node = System.getProperty("node.executable");
        assertThat(node).isNotBlank();
        cli = Path.of(System.getProperty("qwen.cli.entry", "../../dist/cli.js")).toAbsolutePath().normalize();
        assertThat(cli).isRegularFile();
        temporary = temporary.toRealPath();
        workspace = Files.createDirectories(temporary.resolve("workspace/child"));
        Files.writeString(workspace.resolve("proof.txt"), PROOF);
        Files.setLastModifiedTime(workspace.getParent(), FileTime.fromMillis(1));
        Files.createDirectory(temporary.resolve("decoy"));
        Files.createDirectory(temporary.resolve("broker"),
                PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString("rwx------")));
        evidence = temporary.resolve("processes.jsonl");
        String delegated = System.getenv("QWEN_MANAGED_HOOK_CGROUP_ROOT");
        assertThat(delegated).as("Run Maven inside a delegated Linux cgroup v2 subtree").isNotBlank();
        hookRoot = Files.createDirectory(Path.of(delegated).resolve("hook-fault-" + UUID.randomUUID()));
        Path program = temporary.resolve("hook-fault-process.mjs");
        try (var resource = getClass().getResourceAsStream("/hosted-hook-fault-process.mjs")) {
            assertThat(resource).isNotNull();
            Files.copy(resource, program);
        }
        hookDigest = DigestUtils.sha256Hex("hook:" + Files.readString(program));
        Map<String, Object> config = httpUrl == null
                ? Map.of("type", "command", "command",
                        quote(node) + " " + quote(program.toString()) + " hook " + quote(evidence.toString())
                                + " " + quote(holdMs) + " " + quote(signalMode), "timeout", Integer.parseInt(timeoutMs))
                : Map.of("type", "http", "url", httpUrl, "timeout", Integer.parseInt(timeoutMs));
        Map<String, Object> hook = new java.util.LinkedHashMap<>(Map.of("hookId", "pre", "eventName", "PreToolUse",
                "sequential", false, "failClosed", true, "async", false, "config", config));
        hook.put("onceKey", null);
        json.writeValue(temporary.resolve("hooks.json").toFile(), Map.of("version", 1, "catalogs", List.of(
                Map.of("tenantId", tenant, "workspaceId", "workspace", "catalogId", "fg13-hooks",
                        "catalogRevision", 1, "definitionDigest", catalogDigest(), "hooks", List.of(hook)))));
        Path worker = temporary.resolve("worker.mjs");
        Files.writeString(worker, "process.env.QWEN_MANAGED_HOOK_CONFIG="
                + json.writeValueAsString(temporary.resolve("hooks.json").toString())
                + "; process.env.QWEN_MANAGED_HOOK_CGROUP_ROOT=" + json.writeValueAsString(hookRoot.toString())
                + "; process.argv[1]=" + json.writeValueAsString(cli.toString())
                + "; await import(" + json.writeValueAsString(cli.toUri().toString()) + ");\n");
        port = reservePort();
        harnessPort = reservePort();
        brokerPort = port;
        model = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        modelExecutor = Executors.newVirtualThreadPerTaskExecutor();
        model.setExecutor(modelExecutor);
        model.createContext("/v1/chat/completions", this::modelReply);
        model.start();
        spring = (ServletWebServerApplicationContext) new SpringApplicationBuilder(ManagedAgentServerApplication.class)
                .sources(StoreFaultConfiguration.class)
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
                        "--qwen.managed-agent.harness.enabled=true",
                        "--qwen.managed-agent.harness.workspace-files-enabled=true",
                        "--qwen.managed-agent.harness.base-url=http://127.0.0.1:" + harnessPort,
                        // 【補足】Harness への接続先（上）と、Harness 側の起動設定と一致させるトークン・ダイジェスト（下）。
                        "--qwen.managed-agent.harness.token=" + TOKEN,
                        "--qwen.managed-agent.harness.capability-digest=" + CAPABILITY,
                        "--qwen.managed-agent.runtime-broker.enabled=true",
                        "--qwen.managed-agent.runtime-broker.token=" + TOKEN,
                        "--qwen.managed-agent.runtime-broker.durable-local-process=true",
                        "--qwen.managed-agent.runtime-broker.trusted-local-reboot-recovery=false",
                        "--qwen.managed-agent.runtime-broker.verified-workspace-recovery-enabled=true",
                        "--qwen.managed-agent.runtime-broker.workspace-cwd=" + temporary.resolve("decoy"),
                        "--qwen.managed-agent.runtime-broker.state-directory=" + temporary.resolve("broker"),
                        "--qwen.managed-agent.runtime-broker.credential-key-id=hook-fault",
                        "--qwen.managed-agent.runtime-broker.credential-key=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
                        "--qwen.managed-agent.runtime-broker.node-executable=" + node,
                        "--qwen.managed-agent.runtime-broker.worker-entry=" + worker,
                        "--qwen.managed-agent.runtime-broker.workspace-mounts[0].tenant-id=" + tenant,
                        "--qwen.managed-agent.runtime-broker.workspace-mounts[0].storage-id=storage",
                        "--qwen.managed-agent.runtime-broker.workspace-mounts[0].root=" + workspace.getParent());
        jdbc = spring.getBean(JdbcTemplate.class);
        spring.getBean(WorkspaceStorageGuard.class).register(tenant, "storage", UUID.randomUUID().toString());
        jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation, storage_id,"
                + " display_name, config_ref, policy_ref, state) VALUES (?, 'workspace', 1, 'storage', 'Hooks', ?, ?, 'ACTIVE')",
                tenant, WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF);
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                + " VALUES (?, 'workspace', ?, 'OPERATOR')", tenant, "actor".getBytes(StandardCharsets.UTF_8));
        proxy = HostedSessionRelayForwardingProxy.start("hook-broker", temporary.resolve("proxy.log"));
        proxy.forwardTo(URI.create("http://127.0.0.1:" + brokerPort));
        // 【補足】プロキシの転送先は Spring 内蔵の Runtime Broker。Harness は startHarness でプロキシの URL を受け取る。
        startHarness();
    }

    private String catalogDigest() {
        return DigestUtils.sha256Hex(hookDigest + 1);
    }

    private Map<String, Object> definition() {
        return Map.of("model", Map.of(), "instructions", "Exercise the pinned Hook gate.",
                "tools", List.of(Map.of("type", "hosted_profile", "profile", PROFILE)),
                "permission_policy", Map.of("approval_mode", "yolo"),
                "hook_catalog", Map.of("catalog_id", "fg13-hooks", "catalog_revision", 1,
                        "definition_digest", catalogDigest()));
    }

    private String createSession(String agent, String key) throws Exception {
        return api("POST", "/v1/agents/sessions", Map.of("agent_id", agent, "input", List.of(),
                "workspace", Map.of("workspace_id", "workspace", "cwd_relative", "child")), key, 202)
                .path("id").asText();
    }

    private String submit(String session, String prompt) throws Exception {
        return api("POST", "/v1/agents/sessions/" + session + "/events", Map.of("type", "agent.session.input.message",
                "input", List.of(Map.of("type", "input_text", "text", prompt))), prompt, 202).path("turn_id").asText();
    }

    // 【補足】Harness の内部ルート GET /session/<id>/status で Session の状態（実行中のプロンプトの有無、
    // 復旧ブロック中か）を照会する。内部ルートなので、Spring の接続情報（attach）のクライアント ID と起動 ID を付ける。
    private HttpResponse<String> harnessStatus(String session, HarnessSessionRef attach) throws Exception {
        var request = HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + harnessPort
                        + "/session/" + session + "/status"))
                // 【補足】ステータスコードの判定は呼び出し元が行うので、ここでは応答をそのまま返す。
                .timeout(Duration.ofSeconds(10)).header("Authorization", "Bearer " + TOKEN)
                .header("X-Qwen-Client-Id", attach.getHarnessClientId())
                .header("X-Qwen-Harness-Protocol-Version", "1")
                .header("X-Qwen-Harness-Boot-Id", attach.getHarnessBootId()).GET().build();
        return http.send(request, HttpResponse.BodyHandlers.ofString());
    }

    // 【補足】PreToolUse フックの実行レコードがちょうど 1 件であることを確認して返す。
    private JsonNode hookExecution(String session) {
        List<JsonNode> records = hookExecutions(session);
        assertThat(records).as("hook execution records").hasSize(1);
        assertThat(records.getFirst().path("eventName").asText()).isEqualTo("PreToolUse");
        return records.getFirst();
    }

    // 【補足】DB の拡張レコード（domain=hook_execution）から、管理用の "__plan__" マーカーを除いた実行レコードを返す。
    private List<JsonNode> hookExecutions(String session) {
        return HostedGateTestSupport.extensionRecords(jdbc, tenant, session, "hook_execution").stream()
                .filter(record -> !"__plan__".equals(record.path("hookId").asText()))
                .toList();
    }

    // 【補足】実行レコードの resultRef が指すリソースから、フック結果（outcome、output など）の JSON を読む。
    private JsonNode hookResult(String session) throws Exception {
        JsonNode ref = hookExecution(session).path("resultRef");
        assertThat(ref.isNull()).as("hook result ref").isFalse();
        String body = jdbc.queryForObject("SELECT CONVERT(inline_bytes USING utf8mb4) FROM ma_resource"
                + " WHERE tenant_id = ? AND session_id = ? AND resource_id = ? AND tenant_id = ? AND session_id = ?",
                String.class, tenant, session,
                ref.path("resourceId").asText(), tenant, session);
        return json.readTree(body);
    }

    // 【補足】状態照会（hook-status）の応答を 1 回捨てるケース。
    // 期待: 1) まず recovery_blocked / outcome_unknown（結果不明）になる
    //       2) 後でもう一度状態ルートを照会すると、ワーカーの受領記録から settled・success に確定する
    //       3) その間フックの実呼び出しは 1 回だけ
    @Test
    @Timeout(300)
    void fg13aStatusReplyLossStaysUnknownUntilTheNextPollOnMySql() throws Exception {
        boot("60000", "1000", "hook-solo");
        proxy.arm(HostedSessionRelayForwardingProxy.Rule.drop(
                (method, path, body) -> path.contains("/control") && body.contains("\"kind\":\"hook-status\""),
                "hook-status-reply"));
        JsonNode definition = api("POST", "/v1/agents", definition(), "definition", 202);
        String session = createSession(definition.path("id").asText(), "initial");
        submit(session, "FG13_STATUS_LOSS");
        waitFor(() -> assertThat(events("hook.call")).hasSize(1));
        // The dropped poll answer cannot prove the end, so the gate records
        // the honest unknown instead of guessing.
        // ポーリング応答の消失から終了したことは証明できないため、ゲートは推測せず結果不明を記録する。
        waitFor(() -> {
            JsonNode execution = hookExecution(session);
            assertThat(execution.at("/run/state").asText()).isEqualTo("recovery_blocked");
            assertThat(execution.at("/run/execution").asText()).isEqualTo("outcome_unknown");
        });
        assertThat(events("hook.call")).hasSize(1);
        // A later poll of the same owner resolves the receipt the worker
        // still holds, without a second physical call.
        // 後で同じ所有者にポーリングすると、実処理を二度呼ばずにワーカーがまだ保持する受領記録を解決
        // できる。
        String executionId = hookExecution(session).path("hookExecutionId").asText();
        HarnessSessionRef attach = attachment(spring.getBean(HarnessConnector.class), session);
        assertThat(attach).as("Session attachment").isNotNull();
        waitFor(() -> {
            var status = hookStatus(session, executionId, attach);
            assertThat(status.statusCode()).as("hook status: %s", status.body()).isEqualTo(200);
            assertThat(json.readTree(status.body()).path("state").asText()).isEqualTo("settled");
        });
        waitFor(() -> assertThat(hookExecution(session).at("/run/state").asText()).isEqualTo("settled"));
        assertThat(hookResult(session).path("outcome").asText()).isEqualTo("success");
        // The allow lands when the one-second hold ends, after the first
        // unknown observation, so it is asserted only past the settlement.
        // 許可が届くのは 1 秒の保留が終わり、最初の結果不明を観測した後である。許可を確認するのは確定後
        // とする。
        waitFor(() -> assertThat(events("hook.allow")).hasSize(1));
        assertThat(events("hook.call")).hasSize(1);
        assertThat(Files.readString(temporary.resolve("proxy.log"))).contains("PROXY dropped hook-status-reply");
        assertThat(modelFailure.get()).isNull();
    }

    // 【補足】フックカタログ登録（hook-catalog）の応答を捨てるケース。
    // 期待: 最初の受け入れは失敗して Turn が再試行される（retry_count >= 1）が、登録 ID は決定的に決まるので
    // hook_registration レコードは 1 件だけ（二重登録しない）で、フックもツール結果も 1 回だけ。
    @Test
    @Timeout(300)
    void fg13aCatalogReplyLossRegistersThePinnedCatalogOnceOnMySql()
            throws Exception {
        boot("60000", "1000", "hook-solo");
        // The reply is lost before the registration commits, so the first
        // admission fails and the coordinator retries the same Turn. The
        // retry must register the pinned catalog once, at its own revision.
        // 登録をコミットする前に応答が失われたため、初回の受け入れが失敗し、コーディネーターは同じ Turn
        // を再試行する。再試行は固定済みカタログを、そのカタログ自身のリビジョンで一度だけ登録する。
        proxy.arm(HostedSessionRelayForwardingProxy.Rule.drop(
                (method, path, body) -> path.contains("/control")
                        && body.contains("\"kind\":\"hook-catalog\""),
                "hook-catalog-reply"));
        JsonNode definition = api("POST", "/v1/agents", definition(), "definition", 202);
        String session = createSession(definition.path("id").asText(), "initial");
        String turn = submit(session, "FG13_CATALOG_LOSS");
        waitFor(() -> assertThat(events("hook.call")).hasSize(1));
        waitFor(() -> {
            JsonNode execution = hookExecution(session);
            assertThat(execution.at("/run/state").asText()).isEqualTo("settled");
            assertThat(execution.at("/run/execution").asText()).isEqualTo("settled");
        });
        assertThat(events("hook.allow")).hasSize(1);
        assertThat(hookResult(session).path("outcome").asText()).isEqualTo("success");
        // The retry reuses the deterministic registration id, so a lost
        // reply leaves one settled record at the pin from the definition.
        // 再試行は決定的に求まる同じ登録 ID を使う。応答消失後も、定義が固定した版について確定する
        // レコードは一つである。
        List<JsonNode> registrations = HostedGateTestSupport.extensionRecords(
                jdbc, tenant, session, "hook_registration");
        assertThat(registrations).as("hook registration records").hasSize(1);
        JsonNode registration = registrations.getFirst();
        assertThat(registration.path("registrationId").asText())
                .startsWith("hook-catalog-");
        assertThat(registration.path("catalogId").asText()).isEqualTo("fg13-hooks");
        assertThat(registration.path("catalogRevision").asInt()).isEqualTo(1);
        assertThat(registration.at("/run/state").asText()).isEqualTo("settled");
        // The lost reply failed the first admission: the Turn carries the
        // retry the coordinator scheduled, so a silently tolerated loss
        // would leave this at zero.
        // 応答消失によって最初の受け入れは失敗したため、Turn にはコーディネーターが予定した再試行が記録
        // される。消失を黙って許容しただけならこの値は 0 のままである。
        assertThat(jdbc.queryForObject("SELECT retry_count FROM ma_turn"
                + " WHERE tenant_id = ? AND session_id = ? AND turn_id = ?",
                Integer.class, tenant, session, turn))
                .as("retries after the lost catalog reply")
                .isGreaterThanOrEqualTo(1);
        assertThat(Files.readString(temporary.resolve("proxy.log")))
                .contains("PROXY dropped hook-catalog-reply");
        waitFor(() -> assertThat(modelRequests.toString()).contains(PROOF));
        long results = 0;
        for (JsonNode message : modelRequests.getLast().path("messages")) {
            if ("tool".equals(message.path("role").asText())
                    && "call_FG13_CATALOG_LOSS".equals(message.path("tool_call_id").asText())) {
                results++;
            }
        }
        assertThat(results).as("tool results for the emitted call").isEqualTo(1);
        assertThat(modelFailure.get()).isNull();
    }

    // 【補足】HTTP フックの応答が失われるケース（偽エンドポイントが応答せず切断）。
    // HTTP の要求は外部で副作用を起こした可能性があるため、再送してはいけない。
    // 期待: 結果不明のまま止まり、エンドポイントへの要求は 1 回だけ、ツール（read_file）も実行されない。
    @Test
    @Timeout(300)
    void fg13aHttpReplyLossStaysUnknownAndIsNeverResentOnMySql() throws Exception {
        String url = startHookEndpoint();
        boot("60000", "1000", "hook-solo", url);
        JsonNode definition = api("POST", "/v1/agents", definition(), "definition", 202);
        String session = createSession(definition.path("id").asText(), "initial");
        submit(session, "FG13_HTTP_LOSS");
        // The endpoint receives the POST once and drops the reply, so the
        // worker's receipt stays unknown and the tool is never dispatched.
        // エンドポイントは POST を一度受けて応答を送らないため、ワーカーの受領記録は結果不明のまま
        // となり、ツールはディスパッチされない。
        waitFor(() -> {
            JsonNode execution = hookExecution(session);
            assertThat(execution.at("/run/state").asText()).isEqualTo("recovery_blocked");
            assertThat(execution.at("/run/execution").asText()).isEqualTo("outcome_unknown");
        });
        // Give a late retry the chance to land before proving none did.
        // 再試行がなかったことを示す前に、遅れた再試行が届き得る時間を確保する。
        await().pollDelay(Duration.ofSeconds(3)).atMost(Duration.ofSeconds(5))
                .until(() -> true);
        assertThat(hookRequests.get()).as("HTTP hook requests").isEqualTo(1);
        // The unknown receipt blocks the turn: the tool never reads the file.
        // 結果不明の受領記録がターンをブロックするため、ツールはファイルを読まない。
        assertThat(modelRequests.toString()).doesNotContain(PROOF);
        assertThat(modelFailure.get()).isNull();
    }

    // 【補足】フックが「拒否（deny）」を確定した後、その確定応答だけを捨てるケース。
    // 期待: 一時的に結果不明になるが、再照会で同じ拒否判定（FG13_DENIED）が得られ、ツールは実行されない。
    // 応答消失を理由に「許可」へ化けないことが重要。
    @Test
    @Timeout(300)
    void fg13fDenyReplyLossReplaysTheBlockedDecisionOnMySql() throws Exception {
        boot("60000", "1000", "hook-deny");
        // The reply is lost once the worker has already settled the deny:
        // only a settled reply carrying the deny decision may consume the
        // drop, so the running receipt cannot stand in for the decision.
        // ワーカーが拒否を確定した後に応答が失われる。破棄するのは拒否判定を持つ確定済みの応答だけとし、
        // 実行中の受領記録が判定の代わりになることを防ぐ。
        proxy.arm(HostedSessionRelayForwardingProxy.Rule.dropResponse(
                (method, path, body) -> path.contains("/control")
                        && body.contains("\"kind\":\"hook-status\""),
                reply -> reply.contains("\"state\":\"settled\"")
                        && reply.contains("\"permissionDecision\":\"deny\""),
                "hook-deny-settled-reply"));
        JsonNode definition = api("POST", "/v1/agents", definition(), "definition", 202);
        String session = createSession(definition.path("id").asText(), "initial");
        submit(session, "FG13_DENY_LOSS");
        waitFor(() -> assertThat(events("hook.call")).hasSize(1));
        // The dropped settled reply leaves the honest unknown first.
        // 確定済みの応答が失われた直後は、まず結果不明になる。
        waitFor(() -> {
            JsonNode execution = hookExecution(session);
            assertThat(execution.at("/run/state").asText()).isEqualTo("recovery_blocked");
            assertThat(execution.at("/run/execution").asText()).isEqualTo("outcome_unknown");
        });
        assertThat(events("hook.deny")).hasSize(1);
        assertThat(events("hook.allow")).isEmpty();
        // A later read of the same operation returns the same decision.
        // 後で同じ操作を読み直すと同じ判定が返る。
        String executionId = hookExecution(session).path("hookExecutionId").asText();
        HarnessSessionRef attach = attachment(spring.getBean(HarnessConnector.class), session);
        assertThat(attach).as("Session attachment").isNotNull();
        waitFor(() -> {
            var status = hookStatus(session, executionId, attach);
            assertThat(status.statusCode()).as("hook status: %s", status.body()).isEqualTo(200);
            assertThat(json.readTree(status.body()).path("state").asText()).isEqualTo("settled");
        });
        waitFor(() -> assertThat(hookExecution(session).at("/run/state").asText()).isEqualTo("settled"));
        assertThat(events("hook.call")).hasSize(1);
        JsonNode denied = hookResult(session);
        assertThat(denied.path("outcome").asText()).isEqualTo("success");
        assertThat(denied.at("/output/hookSpecificOutput/permissionDecision").asText()).isEqualTo("deny");
        assertThat(denied.at("/output/hookSpecificOutput/permissionDecisionReason").asText())
                .isEqualTo("FG13_DENIED");
        assertThat(modelRequests.toString()).doesNotContain(PROOF);
        assertThat(Files.readString(temporary.resolve("proxy.log")))
                .contains("PROXY dropped hook-deny-settled-reply");
        assertThat(modelFailure.get()).isNull();
    }

    // 【補足】フックのコマンドが判定を返さずに異常終了（hook-fail）し、その確定応答を捨てるケース。
    // failClosed=true なので、再照会後の結果は success=false・decision=block・"Hook evaluation failed." になり、
    // ツールは実行されない。
    @Test
    @Timeout(300)
    void fg13fFailClosedReplyLossReplaysTheBlockedFailureOnMySql() throws Exception {
        boot("60000", "1000", "hook-fail");
        // The failure is settled before the reply is dropped. The wrapped
        // decision is the harness's, so the rule matches the worker's raw
        // settled failure rather than the reason text it has not added yet.
        // 応答が失われる前に失敗は確定している。判定を包むのは Harness なので、規則はまだ追加されてい
        // ない理由文ではなく、ワーカーが返した加工前の確定済み失敗に一致させる。
        proxy.arm(HostedSessionRelayForwardingProxy.Rule.dropResponse(
                (method, path, body) -> path.contains("/control")
                        && body.contains("\"kind\":\"hook-status\""),
                reply -> reply.contains("\"state\":\"settled\"")
                        && reply.contains("\"success\":false"),
                "hook-fail-settled-reply"));
        JsonNode definition = api("POST", "/v1/agents", definition(), "definition", 202);
        String session = createSession(definition.path("id").asText(), "initial");
        submit(session, "FG13_FAILCLOSED_LOSS");
        waitFor(() -> assertThat(events("hook.call")).hasSize(1));
        // The dropped settled reply leaves the honest unknown first.
        // 確定済みの応答が失われた直後は、まず結果不明になる。
        waitFor(() -> {
            JsonNode execution = hookExecution(session);
            assertThat(execution.at("/run/state").asText()).isEqualTo("recovery_blocked");
            assertThat(execution.at("/run/execution").asText()).isEqualTo("outcome_unknown");
        });
        assertThat(events("hook.fail")).hasSize(1);
        assertThat(events("hook.allow")).isEmpty();
        // A later read of the same operation settles the wrapped failure.
        // 後で同じ操作を読み直すと、ラップされた失敗が確定する。
        String executionId = hookExecution(session).path("hookExecutionId").asText();
        HarnessSessionRef attach = attachment(spring.getBean(HarnessConnector.class), session);
        assertThat(attach).as("Session attachment").isNotNull();
        waitFor(() -> {
            var status = hookStatus(session, executionId, attach);
            assertThat(status.statusCode()).as("hook status: %s", status.body()).isEqualTo(200);
            assertThat(json.readTree(status.body()).path("state").asText()).isEqualTo("settled");
        });
        waitFor(() -> assertThat(hookExecution(session).at("/run/state").asText()).isEqualTo("settled"));
        assertThat(events("hook.call")).hasSize(1);
        JsonNode failed = hookResult(session);
        assertThat(failed.path("success").asBoolean()).isFalse();
        assertThat(failed.at("/output/continue").asBoolean()).isFalse();
        assertThat(failed.at("/output/decision").asText()).isEqualTo("block");
        assertThat(failed.at("/output/reason").asText()).isEqualTo("Hook evaluation failed.");
        assertThat(modelRequests.toString()).doesNotContain(PROOF);
        assertThat(Files.readString(temporary.resolve("proxy.log")))
                .contains("PROXY dropped hook-fail-settled-reply");
        assertThat(modelFailure.get()).isNull();
    }

    // 【補足】ここから StoreFaultGate による DB 障害のケース。
    // HOOK_INTENT（フック実行の「意図」を記録する最初のコミット）を拒否する。
    // 期待: ワーカーには何も依頼されず（hook.call なし）、実行レコードも残らない。
    // 「記録してから実行する」順序が守られていることの確認。
    @Test
    @Timeout(300)
    void fg13bHookIntentStoreRejectionDispatchesNothingOnMySql() throws Exception {
        boot("60000", "1000", "hook-solo");
        StoreFaultGate.INSTANCE.clear();
        StoreFaultGate.INSTANCE.arm(StoreFaultGate.Phase.HOOK_INTENT, null);
        JsonNode definition = api("POST", "/v1/agents", definition(), "definition", 202);
        String session = createSession(definition.path("id").asText(), "initial");
        submit(session, "FG13_STORE_INTENT");
        // The injection fires inside the real commit transaction; the rejected
        // intent never reaches the worker and leaves no record behind.
        // 障害は実際のコミットトランザクション内で発生する。拒否された意図はワーカーに届かず、レコードも
        // 残らない。
        waitFor(() -> assertThat(StoreFaultGate.INSTANCE.attempts()).isGreaterThanOrEqualTo(1));
        await().pollDelay(Duration.ofSeconds(2)).atMost(Duration.ofSeconds(3))
                .until(() -> true);
        assertThat(events("hook.call")).isEmpty();
        assertThat(hookExecutions(session)).as("rejected intent commit").isEmpty();
        StoreFaultGate.INSTANCE.clear();
    }

    // 【補足】HOOK_DISPATCH_STARTED（「ワーカーへ依頼を出した」と記録するコミット）を拒否する。
    // 期待: ワーカーには依頼されず、レコードは intent 段階のまま残る（後で再試行できる）。
    @Test
    @Timeout(300)
    void fg13bHookDispatchStoreRejectionDispatchesNothingOnMySql() throws Exception {
        boot("60000", "1000", "hook-solo");
        StoreFaultGate.INSTANCE.clear();
        StoreFaultGate.INSTANCE.arm(StoreFaultGate.Phase.HOOK_DISPATCH_STARTED, null);
        JsonNode definition = api("POST", "/v1/agents", definition(), "definition", 202);
        String session = createSession(definition.path("id").asText(), "initial");
        submit(session, "FG13_STORE_DISPATCH");
        // The dispatch commit is refused before the worker is reached, so the
        // command never runs and the intent stays retryable.
        // ワーカーに到達する前にディスパッチのコミットが拒否されるため、コマンドは実行されず、
        // 意図は再試行できる状態に残る。
        waitFor(() -> assertThat(StoreFaultGate.INSTANCE.attempts()).isGreaterThanOrEqualTo(1));
        await().pollDelay(Duration.ofSeconds(2)).atMost(Duration.ofSeconds(3))
                .until(() -> true);
        assertThat(events("hook.call")).isEmpty();
        List<JsonNode> records = hookExecutions(session);
        assertThat(records).as("records after the refused dispatch").hasSize(1);
        assertThat(records.getFirst().at("/run/execution").asText()).isEqualTo("intent");
        StoreFaultGate.INSTANCE.clear();
    }

    // 【補足】HOOK_SETTLED（フック結果を記録するコミット）を拒否する。フックはすでに 1 回実行済み。
    // 期待: Turn は復旧ブロック状態になり、障害を解除してから状態ルートを照会すると、
    // ワーカーが持つ受領記録から結果がコミットされる（フックを再実行しない）。
    @Test
    @Timeout(300)
    void fg13bHookResultStoreRejectionSettlesFromTheReceiptOnMySql() throws Exception {
        boot("60000", "1000", "hook-solo");
        StoreFaultGate.INSTANCE.clear();
        StoreFaultGate.INSTANCE.arm(StoreFaultGate.Phase.HOOK_SETTLED, null);
        JsonNode definition = api("POST", "/v1/agents", definition(), "definition", 202);
        String session = createSession(definition.path("id").asText(), "initial");
        submit(session, "FG13_STORE_SETTLE");
        // The worker already ran the Hook. An exhausted append leaves the
        // Turn recovery-blocked rather than failed, so quiescence is the
        // end-of-attempt barrier: the read below then has to recover from
        // the receipt rather than watch the original attempt land late.
        // ワーカーはすでに Hook を実行している。追記の再試行回数を使い切った Turn は失敗ではなく復旧
        // ブロックになるため、処理が静止した時点をその試行の終了とする。続く読み取りは遅れて反映された
        // 最初の試行を見ているのではなく、受領記録から復旧する必要がある。
        waitFor(() -> assertThat(StoreFaultGate.INSTANCE.attempts()).isGreaterThanOrEqualTo(1));
        // submit() returns 202 before the connector's background attach, so
        // the lookup waits for the dispatch that the fired fault proves ran.
        // submit() はコネクターがバックグラウンドで接続する前に 202 を返す。このため照会は、設定した障害
        // の発生によって実行が証明されるディスパッチを待つ。
        HarnessSessionRef attach = attachment(spring.getBean(HarnessConnector.class), session);
        assertThat(attach).as("Session attachment").isNotNull();
        waitFor(() -> {
            var probe = harnessStatus(session, attach);
            assertThat(probe.statusCode()).as("harness status: %s", probe.body()).isEqualTo(200);
            JsonNode body = json.readTree(probe.body());
            assertThat(body.path("hasActivePrompt").asBoolean()).isFalse();
            assertThat(body.path("recoveryBlocked").asBoolean()).isTrue();
        });
        assertThat(events("hook.call")).as("physical calls").hasSize(1);
        JsonNode parked = hookExecution(session);
        assertThat(parked.path("resultRef").isNull()).as("unsettled record").isTrue();
        String executionId = parked.path("hookExecutionId").asText();
        StoreFaultGate.INSTANCE.clear();
        // A later read takes the receipt the worker still holds and commits
        // the result without a second physical call.
        // 後の読み取りは、実処理を再び呼び出すことなく、ワーカーが保持している受領記録を使って結果を
        // コミットする。
        waitFor(() -> {
            var status = hookStatus(session, executionId, attach);
            assertThat(status.statusCode()).as("hook status: %s", status.body()).isEqualTo(200);
            assertThat(json.readTree(status.body()).path("state").asText()).isEqualTo("settled");
        });
        waitFor(() -> assertThat(hookExecution(session).at("/run/state").asText()).isEqualTo("settled"));
        assertThat(events("hook.call")).as("physical calls").hasSize(1);
        StoreFaultGate.INSTANCE.clear();
    }

    // 【補足】HOOK_SETTLED のコミットは成功させ、成功応答（ack）だけを失わせる。
    // 期待: レコードはすでに settled で、再照会しても確定済みのレコードが返り、フックは 1 回だけ。
    @Test
    @Timeout(300)
    void fg13aHookResultStoreAckLossSettlesWithoutASecondCallOnMySql()
            throws Exception {
        boot("60000", "1000", "hook-solo");
        StoreFaultGate.INSTANCE.clear();
        StoreFaultGate.INSTANCE.armAck(
                StoreFaultGate.Phase.HOOK_SETTLED, null);
        JsonNode definition = api("POST", "/v1/agents", definition(),
                "definition", 202);
        String session = createSession(definition.path("id").asText(),
                "initial");
        submit(session, "FG13_ACK_SETTLE");
        waitFor(() -> assertThat(StoreFaultGate.INSTANCE.attempts())
                .isGreaterThanOrEqualTo(1));
        // The commit landed; only its acknowledgement was lost.
        // コミットは成立しており、失われたのは受領確認だけである。
        waitFor(() -> assertThat(hookExecution(session).at("/run/state")
                .asText()).isEqualTo("settled"));
        assertThat(events("hook.call")).as("physical calls").hasSize(1);
        HarnessSessionRef attach = attachment(
                spring.getBean(HarnessConnector.class), session);
        assertThat(attach).as("Session attachment").isNotNull();
        String executionId = hookExecution(session)
                .path("hookExecutionId").asText();
        StoreFaultGate.INSTANCE.clear();
        // A later read returns the settled record without a second call.
        // 後で読み直すと二度目の呼び出しなしに確定済みレコードが返る。
        waitFor(() -> {
            var status = hookStatus(session, executionId, attach);
            assertThat(status.statusCode())
                    .as("hook status: %s", status.body()).isEqualTo(200);
            assertThat(json.readTree(status.body()).path("state").asText())
                    .isEqualTo("settled");
        });
        assertThat(events("hook.call")).as("physical calls").hasSize(1);
        assertThat(hookResult(session).path("outcome").asText())
                .isEqualTo("success");
        StoreFaultGate.INSTANCE.clear();
    }

    // 【補足】HOOK_DISPATCH_STARTED のコミットは成功させ、ack だけを失わせる。
    // 期待: ストアクライアントの再試行はコミット済みの結果を再生（replay）するだけなので障害は 1 回しか発火せず
    // （attempts == 1）、フックはそのまま進んで settled・success になる。
    @Test
    @Timeout(300)
    void fg13aHookDispatchStoreAckLossLeavesTheDurableDispatchOnMySql()
            throws Exception {
        boot("60000", "1000", "hook-solo");
        StoreFaultGate.INSTANCE.clear();
        StoreFaultGate.INSTANCE.armAck(
                StoreFaultGate.Phase.HOOK_DISPATCH_STARTED, null);
        JsonNode definition = api("POST", "/v1/agents", definition(),
                "definition", 202);
        String session = createSession(definition.path("id").asText(),
                "initial");
        submit(session, "FG13_ACK_DISPATCH");
        waitFor(() -> assertThat(StoreFaultGate.INSTANCE.attempts())
                .isGreaterThanOrEqualTo(1));
        // The store client retries the rejected commit, and the retry replays
        // the committed command instead of re-running the record store. The
        // fault therefore fires exactly once; a rollback would make the retry
        // commit the dispatch again and fire it a second time. The Hook then
        // proceeds from that durable dispatch and settles.
        // ストアクライアントが拒否されたコミットを再試行するとき、ストアはレコード処理をやり直さず
        // コミット済みコマンドを再生する。そのため障害は一度だけ発生する。ロールバックされていたなら再
        // 試行で再度ディスパッチをコミットして障害も二度発生する。Hook は永続済みのディスパッチから続行
        // して確定する。
        waitFor(() -> {
            JsonNode execution = hookExecution(session);
            assertThat(execution.at("/run/state").asText())
                    .isEqualTo("settled");
            assertThat(execution.path("resultRef").isNull()).isFalse();
        });
        assertThat(StoreFaultGate.INSTANCE.attempts())
                .as("the replay must not re-commit the dispatch")
                .isEqualTo(1);
        assertThat(events("hook.call")).as("physical calls").hasSize(1);
        assertThat(events("hook.allow")).as("allow decisions").hasSize(1);
        assertThat(hookResult(session).path("outcome").asText())
                .isEqualTo("success");
        assertThat(modelFailure.get()).isNull();
        StoreFaultGate.INSTANCE.clear();
    }

    // 【補足】HOOK_REGISTRATION_SETTLED（カタログ登録の確定コミット）の ack だけを失わせる。
    // 期待: 再試行は再生で済み（attempts == 1）、登録レコードは 1 件、フック・ツール結果も 1 回だけ。
    @Test
    @Timeout(300)
    void fg13aRegistrationStoreAckLossReusesThePinnedRegistrationOnMySql()
            throws Exception {
        boot("60000", "1000", "hook-solo");
        StoreFaultGate.INSTANCE.clear();
        StoreFaultGate.INSTANCE.armAck(
                StoreFaultGate.Phase.HOOK_REGISTRATION_SETTLED, null);
        JsonNode definition = api("POST", "/v1/agents", definition(),
                "definition", 202);
        String session = createSession(definition.path("id").asText(),
                "initial");
        submit(session, "FG13_ACK_REGISTRATION");
        waitFor(() -> assertThat(StoreFaultGate.INSTANCE.attempts())
                .isGreaterThanOrEqualTo(1));
        // The store client retries the rejected commit with the same body,
        // and the server replays the committed command instead of re-running
        // the record store. The loss therefore never reaches admission: the
        // turn proceeds and reuses the durable registration. The single fault
        // is what proves the retry replayed rather than re-applied; a second
        // apply would fire it again.
        // ストアクライアントは拒否されたコミットを同じ本体で再試行し、サーバーはストア処理の再実行では
        // なくコミット済みコマンドを再生する。このため消失は受け入れ側に伝わらず、ターンは永続済みの登録
        // を再利用して続行する。障害が一度だけという事実が再適用でなく再生の証拠になる。
        // 再適用なら障害がもう一度発生する。
        waitFor(() -> assertThat(events("hook.call")).hasSize(1));
        waitFor(() -> {
            JsonNode execution = hookExecution(session);
            assertThat(execution.at("/run/state").asText())
                    .isEqualTo("settled");
            assertThat(execution.at("/run/execution").asText())
                    .isEqualTo("settled");
        });
        assertThat(StoreFaultGate.INSTANCE.attempts())
                .as("the replay must not re-apply the settle")
                .isEqualTo(1);
        assertThat(events("hook.allow")).hasSize(1);
        assertThat(hookResult(session).path("outcome").asText())
                .isEqualTo("success");
        List<JsonNode> registrations = HostedGateTestSupport.extensionRecords(
                jdbc, tenant, session, "hook_registration");
        assertThat(registrations).as("hook registration records").hasSize(1);
        JsonNode registration = registrations.getFirst();
        assertThat(registration.path("registrationId").asText())
                .startsWith("hook-catalog-");
        assertThat(registration.path("catalogId").asText())
                .isEqualTo("fg13-hooks");
        assertThat(registration.path("catalogRevision").asInt()).isEqualTo(1);
        assertThat(registration.at("/run/state").asText())
                .isEqualTo("settled");
        waitFor(() -> assertThat(modelRequests.toString()).contains(PROOF));
        long results = 0;
        for (JsonNode message : modelRequests.getLast().path("messages")) {
            if ("tool".equals(message.path("role").asText())
                    && "call_FG13_ACK_REGISTRATION".equals(
                            message.path("tool_call_id").asText())) {
                results++;
            }
        }
        assertThat(results).as("tool results for the emitted call")
                .isEqualTo(1);
        assertThat(modelFailure.get()).isNull();
        StoreFaultGate.INSTANCE.clear();
    }

    // 【補足】HOOK_PLAN_SETTLED（PreToolUse イベント全体の「__plan__ マーカー」の確定コミット）を拒否する。
    // 個々のフック（子）の結果は確定済みで、マーカーだけが未確定になる。
    // 期待: 障害解除後にマーカーの ID で状態ルートを照会すると、保存済みの受領記録からマーカーが再構成されて settled になる。
    @Test
    @Timeout(300)
    void fg13bHookPlanResultStoreRejectionRebuildsTheMarkerOnMySql() throws Exception {
        boot("60000", "1000", "hook-solo");
        StoreFaultGate.INSTANCE.clear();
        StoreFaultGate.INSTANCE.arm(StoreFaultGate.Phase.HOOK_PLAN_SETTLED, null);
        JsonNode definition = api("POST", "/v1/agents", definition(), "definition", 202);
        String session = createSession(definition.path("id").asText(), "initial");
        submit(session, "FG13_STORE_PLAN_SETTLE");
        // The child settled; only the PreToolUse marker's own commit is
        // refused. Quiescence is the end-of-attempt barrier, after which the
        // marker is rebuilt from the saved receipts.
        // 子は確定済みで、拒否されるのは PreToolUse マーカー自身のコミットだけである。処理が静止した時点
        // で試行が終わり、その後は保存された受領記録からマーカーを再構成する。
        waitFor(() -> assertThat(StoreFaultGate.INSTANCE.attempts()).isGreaterThanOrEqualTo(1));
        // submit() returns 202 before the connector's background attach, so
        // the lookup waits for the dispatch that the fired fault proves ran.
        // submit() はコネクターがバックグラウンドで接続する前に 202 を返す。このため照会は、設定した障害
        // の発生によって実行が証明されるディスパッチを待つ。
        HarnessSessionRef attach = attachment(spring.getBean(HarnessConnector.class), session);
        assertThat(attach).as("Session attachment").isNotNull();
        waitFor(() -> {
            var probe = harnessStatus(session, attach);
            assertThat(probe.statusCode()).as("harness status: %s", probe.body()).isEqualTo(200);
            JsonNode body = json.readTree(probe.body());
            assertThat(body.path("hasActivePrompt").asBoolean()).isFalse();
            assertThat(body.path("recoveryBlocked").asBoolean()).isTrue();
        });
        assertThat(events("hook.call")).as("physical calls").hasSize(1);
        JsonNode marker = HostedGateTestSupport.extensionRecords(jdbc, tenant, session, "hook_execution").stream()
                .filter(record -> "__plan__".equals(record.path("hookId").asText()))
                .filter(record -> "PreToolUse".equals(record.path("eventName").asText()))
                .findFirst()
                .orElseThrow();
        assertThat(marker.path("resultRef").isNull()).as("unsettled marker").isTrue();
        // Without this the cell also passes when the child's own commit was
        // the one refused: both leave the marker unsettled and the receipt
        // replayable, so only a settled child proves which commit was hit.
        // hookExecution() pins hasSize(1) and the PreToolUse event, so a
        // second child cannot satisfy this on the wrong record.
        // この確認がないと、子自身のコミットを拒否した場合にもテストが通る。どちらもマーカーは未確定で
        // 受領記録を再生できるため、拒否したコミットを区別できるのは確定済みの子だけである。
        // hookExecution() は hasSize(1) と PreToolUse イベントを確認するので、別のレコード上の二番目の子
        // で誤って成立することもない。
        assertThat(hookExecution(session).path("resultRef").isNull()).as("child settled before the marker").isFalse();
        String occurrenceId = marker.path("hookExecutionId").asText();
        StoreFaultGate.INSTANCE.clear();
        waitFor(() -> {
            var status = hookStatus(session, occurrenceId, attach);
            assertThat(status.statusCode()).as("hook status: %s", status.body()).isEqualTo(200);
            assertThat(json.readTree(status.body()).path("state").asText()).isEqualTo("settled");
        });
        assertThat(events("hook.call")).as("physical calls").hasSize(1);
        StoreFaultGate.INSTANCE.clear();
    }

    // 【補足】Harness の内部ルート GET /session/<id>/hooks/operations/<実行ID> でフック実行の状態を照会する。
    // この照会が「元の所有者（ワーカー）に問い合わせて結果を確定させる」きっかけにもなる。
    private HttpResponse<String> hookStatus(String session, String executionId, HarnessSessionRef attach) throws Exception {
        var request = HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + harnessPort
                        + "/session/" + session + "/hooks/operations/" + executionId))
                // 【補足】内部ルートは接続時のクライアント ID と Harness の起動 ID で呼び出し元を識別する。
                .timeout(Duration.ofSeconds(10)).header("Authorization", "Bearer " + TOKEN)
                .header("X-Qwen-Client-Id", attach.getHarnessClientId())
                .header("X-Qwen-Harness-Protocol-Version", "1")
                .header("X-Qwen-Harness-Boot-Id", attach.getHarnessBootId()).GET().build();
        return http.send(request, HttpResponse.BodyHandlers.ofString());
    }

    // 【補足】Harness（qwen CLI の serve）を起動する。--managed-runtime-broker-url にプロキシの URL を渡すのが要点。
    private void startHarness() throws Exception {
        Path home = Files.createDirectory(temporary.resolve("home-" + ++boots));
        Path config = Files.createDirectory(home.resolve(".qwen"));
        String modelUrl = "http://127.0.0.1:" + model.getAddress().getPort() + "/v1";
        // 【補足】settings.json で OpenAI 互換プロバイダーを選び、接続先を偽 LLM（modelUrl）に向ける。
        json.writeValue(config.resolve("settings.json").toFile(), Map.of("security", Map.of("auth", Map.of("selectedType", "openai")),
                "telemetry", Map.of("enabled", false), "model", Map.of("name", "hook-fault-fixture"),
                "modelProviders", Map.of("openai", List.of(Map.of("id", "hook-fault-fixture", "envKey", "OPENAI_API_KEY", "baseUrl", modelUrl)))));
        ProcessBuilder builder = new ProcessBuilder(node, cli.toString(), "serve", "--profile", "hosted-harness",
                "--http-bridge", "--hostname", "127.0.0.1", "--port", Integer.toString(harnessPort), "--require-auth",
                "--no-web", "--workspace", temporary.resolve("decoy").toString(), "--managed-runtime-broker-url",
                proxy.baseUrl(), "--managed-runtime-broker-token", TOKEN)
                .directory(temporary.resolve("decoy").toFile()).redirectErrorStream(true)
                .redirectOutput(temporary.resolve("harness-" + boots + ".log").toFile());
        var env = builder.environment();
        env.clear();
        env.put("PATH", System.getenv("PATH"));
        env.putAll(Map.of("HOME", home.toString(), "QWEN_HOME", config.toString(), "QWEN_RUNTIME_DIR", home.resolve("runtime").toString(),
                "OPENAI_API_KEY", "fixture-only", "OPENAI_BASE_URL", modelUrl, "QWEN_SERVER_TOKEN", TOKEN,
                "QWEN_HOSTED_HARNESS_CAPABILITY_DIGEST", CAPABILITY,
                "QWEN_CODE_MODELS_DEV_REFRESH", "off"));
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

    // 【補足】偽 LLM。最後の "FG13_..." プロンプトを取り出し、一覧にあるプロンプトでまだツール結果が無ければ
    // read_file(proof.txt) を呼ぶ（tool_call の ID は "call_<プロンプト>"）。それ以外は "FG13_DONE_<プロンプト>" で終える。
    private void modelReply(HttpExchange exchange) throws IOException {
        try {
            JsonNode request = json.readTree(exchange.getRequestBody());
            modelRequests.add(request);
            String prompt = "";
            List<JsonNode> results = new ArrayList<>();
            for (JsonNode message : request.path("messages")) {
                if ("user".equals(message.path("role").asText()) && message.path("content").toString().contains("FG13_")) {
                    String text = message.path("content").toString();
                    var matcher = java.util.regex.Pattern.compile("FG13_[A-Z_]+").matcher(text);
                    prompt = "";
                    while (matcher.find()) {
                        prompt = matcher.group();
                    }
                    results.clear();
                } else if ("tool".equals(message.path("role").asText())) {
                    results.add(message);
                }
            }
            assertThat(prompt).isNotBlank();
            List<String> names = new ArrayList<>();
            request.path("tools").forEach(tool -> names.add(tool.at("/function/name").asText()));
            assertThat(names).contains("read_file");
            boolean call = results.isEmpty()
                    && List.of("FG13_EXECUTE_LOSS", "FG13_STATUS_LOSS",
                            "FG13_CATALOG_LOSS", "FG13_HTTP_LOSS",
                            "FG13_DENY_LOSS", "FG13_FAILCLOSED_LOSS",
                            "FG13_STORE_INTENT", "FG13_STORE_DISPATCH",
                            "FG13_STORE_SETTLE", "FG13_ACK_SETTLE",
                            "FG13_ACK_DISPATCH", "FG13_ACK_REGISTRATION",
                            "FG13_STORE_PLAN_SETTLE").contains(prompt);
            var chunk = json.createObjectNode().put("id", "hook-fault").put("object", "chat.completion.chunk")
                    .put("created", 0).put("model", "hook-fault-fixture");
            var choice = chunk.putArray("choices").addObject().put("index", 0);
            var delta = choice.putObject("delta").put("role", "assistant");
            if (call) {
                delta.putArray("tool_calls").addObject().put("index", 0).put("id", "call_" + prompt)
                        .put("type", "function").putObject("function").put("name", "read_file")
                        .put("arguments", json.writeValueAsString(Map.of("file_path", "proof.txt")));
            } else {
                delta.put("content", "FG13_DONE_" + prompt);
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

    // 【補足】/proc/<pid>/stat を読み、同じプロセス（OS 起動 ID と起動時刻が一致）がゾンビでなく生きているかを判定する。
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

    // 【補足】プロセスの cgroup ディレクトリを求め、フック用サブツリーの配下であることを確認する。
    private Path cgroup(JsonNode process) {
        Path path = Path.of("/sys/fs/cgroup" + process.path("cgroup").asText().substring(3));
        assertThat(path).startsWith(hookRoot);
        return path;
    }

    // 【補足】フィクスチャーの証拠ファイル（JSON Lines）から指定種別（hook.call / hook.allow / hook.deny / hook.fail など）の行を取り出す。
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

    private JsonNode api(String method, String path, Object body, String key, int... expected) throws Exception {
        var request = HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + path))
                // 【補足】trusted-actor-header 設定により、下のテナント／アクターのヘッダーが呼び出し元として扱われる。
                .timeout(Duration.ofSeconds(60)).header("X-Qwen-Tenant-Id", tenant).header("X-Qwen-Actor-Id", "actor")
                .header("Content-Type", "application/json").method(method, body == null ? HttpRequest.BodyPublishers.noBody()
                        : HttpRequest.BodyPublishers.ofString(json.writeValueAsString(body)));
        if (key != null) {
            request.header("Idempotency-Key", key);
        }
        var response = http.send(request.build(), HttpResponse.BodyHandlers.ofString());
        assertThat(response.statusCode()).as("%s %s: %s", method, path, response.body()).isIn(java.util.Arrays.stream(expected).boxed().toList());
        return json.readTree(response.body());
    }

    // 【補足】Awaitility で最大 60 秒、アサーションが通るまで繰り返す。偽 LLM の失敗があれば即打ち切る。
    private void waitFor(org.junit.jupiter.api.function.Executable assertion) {
        await().atMost(Duration.ofSeconds(60)).ignoreException(java.net.ConnectException.class).failFast(() -> {
            if (modelFailure.get() != null) {
                throw new AssertionError("Model fixture: " + temporary, modelFailure.get());
            }
        }).untilAsserted(assertion::execute);
    }

    // 【補足】後片付け。StoreFaultGate はシングルトン（INSTANCE）で次のテストに持ち越されるため、最初に解除する。
    // その後 assertAll で、証拠の保存・各プロセスの停止・cgroup の削除・プロキシと偽エンドポイントの停止をすべて実行する。
    @AfterEach
    void stop() {
        StoreFaultGate.INSTANCE.clear();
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
                () -> { if (evidence != null && Files.exists(evidence)) {
                    for (String kind : List.of("hook.call", "hook.child")) {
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
                    if (hookRoot == null) {
                        return;
                    }
                    try (var units = Files.list(hookRoot)) {
                        for (Path unit : units.toList()) {
                            if (Files.exists(unit.resolve("cgroup.kill"))) {
                                Files.writeString(unit.resolve("cgroup.kill"), "1");
                            }
                        }
                    }
                    try (var entries = Files.walk(hookRoot)) {
                        for (Path entry : entries.filter(Files::isDirectory).sorted(Comparator.reverseOrder()).toList()) {
                            Files.delete(entry);
                        }
                    }
                }, () -> {
                    if (proxy != null) {
                        proxy.close();
                    }
                }, () -> { if (hookEndpoint != null) {
                    hookEndpoint.close();
                } }, http::close);
    }

    // 【補足】失敗調査用に、証拠・ログ・プロキシのログ・HTTP フックの受信記録・DB の状態を保存する。
    private void saveEvidence() throws Exception {
        if (temporary == null) {
            return;
        }
        Path destination = Files.createDirectories(Path.of("target/failsafe-reports/hosted-hook-fault-evidence", tenant));
        System.out.println("HOSTED_HOOK_FAULT_EVIDENCE " + destination.toAbsolutePath());
        json.writeValue(destination.resolve("model-requests.json").toFile(), modelRequests);
        for (String name : List.of("processes.jsonl", "harness-1.log", "harness-2.log", "proxy.log")) {
            Path source = temporary.resolve(name);
            if (Files.exists(source)) {
                Files.copy(source, destination.resolve(source.getFileName()));
            }
        }
        if (!hookRequestLog.isEmpty()) {
            Files.write(destination.resolve("http-hook.log"), hookRequestLog);
        }
        if (jdbc != null) {
            json.writeValue(destination.resolve("bindings.json").toFile(), jdbc.queryForList(
                    "SELECT binding_id, runtime_generation, binding_state, isolation_key FROM ma_runtime_binding WHERE tenant_id = ?", tenant));
            json.writeValue(destination.resolve("hook-executions.json").toFile(),
                    jdbc.queryForList("SELECT record_id, domain, state, runtime_state FROM ma_session_record"
                            + " WHERE tenant_id = ? AND domain = 'hook_execution'", tenant));
        }
    }

    // Test-only: replaces the record store bean with the faulting wrapper.
    // The store's own constructor wiring is unchanged, so every commit still
    // runs in the real transaction.
    // テスト専用に、レコードストアの Bean を障害を起こすラッパーで置き換える。ストアのコンストラクター
    // への依存注入は従来どおりなので、すべてのコミットは実際のトランザクション内で実行される。
    // 【補足】@Primary を付けた Bean は、同じ型の Bean が複数あるときに優先して注入される（Spring の仕組み）。
    // これにより本番のレコードストアの代わりに FaultingExtensionRecordStore が使われる。
    @Configuration(proxyBeanMethods = false)
    static class StoreFaultConfiguration {
        @Bean
        @Primary
        JdbcManagedExtensionRecordStore faultingExtensionRecordStore(
                JdbcTemplate jdbc, AgentStateStore sessions,
                JdbcManagedTaskEventStore taskEvents) {
            return new FaultingExtensionRecordStore(jdbc, sessions, taskEvents,
                    StoreFaultGate.INSTANCE);
        }
    }
}
