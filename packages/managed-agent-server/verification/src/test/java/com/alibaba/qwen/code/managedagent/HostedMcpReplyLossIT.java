package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.contracts.session.SessionCreationCommand;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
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
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

import static com.alibaba.qwen.code.managedagent.HostedGateTestSupport.reservePort;
import static org.assertj.core.api.Assertions.assertThat;
import static org.awaitility.Awaitility.await;

// FG12a (issues #14054/#14447): lost replies on the Hosted MCP control
// path. A reply is forwarded upstream and then dropped before it reaches
// the Harness, so every retry must resolve through a status lookup on the
// original operation id rather than a second configure or invoke. The
// fixture counts physical effects; the Broker-proxy wire counts controls.
// Real packaged Harness, durable worker, real stdio MCP server on MySQL.
// FG12a（#14054、#14447）。Hosted MCP の制御経路で応答が失われるケース。上流が応答した後 Harness
// に到達する前に破棄するので、再試行は最初の操作 ID で状態を調べ、再設定や再呼び出しを避ける必要が
// ある。フィクスチャーが実際の副作用の回数を数え、Broker のプロキシ上で制御要求数を数える。MySQL
// に対して同梱の Harness、永続ワーカー、実際の stdio MCP サーバーを使う。
//
// 【補足】このファイルの役割: Hosted MCP の「応答消失（reply loss）」障害ゲート FG12a の統合テスト（IT）。
// 構成（すべて同一マシン上で起動する）:
//   テスト ──HTTP──▶ Harness（dist/cli.js を `serve --profile hosted-harness` で起動した Node プロセス）
//   Harness ──HTTP──▶ brokerProxy（このクラスの relay()。通信を記録し、指定した応答だけ破棄する）
//   brokerProxy ──▶ Spring の ManagedAgentServer（制御プレーン＋組み込み Runtime Broker。同一ポート）
//   Runtime Broker ──▶ 永続ワーカー（worker.mjs → cli.js）──stdio──▶ MCP サーバー（hosted-mcp-fault-process.mjs）
//   Harness ──HTTP──▶ model（このクラスの modelReply()。OpenAI 互換のチャット API スタブ）
// MCP サーバーは実行した副作用を processes.jsonl（evidence）に追記するので、テストは
// 「実際に何回処理されたか」を数えられる。一方 brokerProxy は「制御要求が何回送られたか」を数える。
// 両者を突き合わせ、応答が失われても再試行で処理が二重実行されない（冪等である）ことを検証する。
// 実行には使い捨ての MySQL（システムプロパティ mysql.url 等）とビルド済み CLI（qwen.cli.entry）が必要。
class HostedMcpReplyLossIT {
    // 【補足】ツールプロファイル名（Spring 側の definition-tool-profiles と Harness 側の環境変数で一致させる）。
    private static final String PROFILE = "hosted-workspace-mcp/1";
    private static final String TOKEN = "extension-process-fixture-token";
    private static final String CAPABILITY = "sha256:" + "a".repeat(64);
    private final ObjectMapper json = new ObjectMapper();
    private final HttpClient http = HttpClient.newBuilder()
            .connectTimeout(Duration.ofSeconds(3)).build();
    private final String tenant = UUID.randomUUID().toString();
    private final List<ProxyCall> proxyCalls =
            java.util.Collections.synchronizedList(new java.util.ArrayList<>());
    // 【補足】応答破棄のスイッチ群。dropXxx（volatile）が「この種類の要求を破棄対象にするか」、
    // xxxDropArmed（AtomicBoolean）が「次の 1 回だけ破棄する」ための使い捨てフラグ。
    // relay() は compareAndSet(true, false) で消費するので、再試行の 2 回目以降は素通しになる。
    //   dropControls       : MCP 制御要求（mcp-configure / invoke / cancel / release）
    //   dropOwnerRelease   : 所有者（ストレージ保持）の解放 POST ...:release
    //   dropExecutionPrepare: ツール実行の予約 POST .../executions:prepare
    //   dropExecutionStart : ツール実行の開始 POST ...:start
    private volatile boolean dropControls;
    private final java.util.concurrent.atomic.AtomicBoolean dropArmed =
            new java.util.concurrent.atomic.AtomicBoolean();
    private volatile boolean dropOwnerRelease;
    private final java.util.concurrent.atomic.AtomicBoolean ownerDropArmed =
            new java.util.concurrent.atomic.AtomicBoolean();
    private volatile boolean dropExecutionPrepare;
    private final java.util.concurrent.atomic.AtomicBoolean prepareDropArmed =
            new java.util.concurrent.atomic.AtomicBoolean();
    private volatile boolean dropExecutionStart;
    private final java.util.concurrent.atomic.AtomicBoolean startDropArmed =
            new java.util.concurrent.atomic.AtomicBoolean();
    // 【補足】proxyCalls は中継したリクエストの要約（ProxyCall）、wire は要求本文・応答本文まで含む生ログ。
    // wire は assertLookupFollows() での順序検証と、失敗時の証跡保存（saveEvidence()）に使う。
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

    // 【補足】本テスト本体。1 つのテストの中で、次の応答消失を順に再現して検証する:
    //   1. mcp-configure（MCP サーバー設定の更新）の応答消失
    //   2. mcp-invoke（resource_read）の応答消失
    //   3. mcp-invoke（prompt_get）の応答消失
    //   4. mcp-cancel（実行中操作のキャンセル）の応答消失
    //   5. ツール実行予約（executions:prepare）の応答消失
    //   6. ツール実行開始（:start）の応答消失（ツールは実際に開始済み）
    //   7. mcp-release（セッション終了時の MCP 解放）の応答消失
    //   8. 所有者解放（owner release）の受領確認の消失
    // いずれも「再試行は元の操作 ID で状態照会（mcp-status など）して決着させ、副作用は 1 回だけ」が合格条件。
    @Test
    @Timeout(600)
    void fg12aLostRepliesResolveThroughTheOriginalIdentityOnMySql()
            throws Exception {
        boot();
        SessionRef session = createSession();
        baseline(session);
        // 【補足】ここまでの準備（セッション作成・初回プロンプト）の通信記録を捨て、以降の検証だけを数える。
        proxyCalls.clear();
        wire.clear();
        // 【補足】ケース 1: 設定（revision 1 → 2）の応答を 1 回だけ破棄する。202 で settled（確定）になり、
        // configure は 1 回しか送られず、その後に同じ操作 ID への mcp-status 照会が続いていればよい。
        String configuration = uuid();
        dropControls = true;
        dropArmed.set(true);
        JsonNode configured = privateRequest("POST", "/session/" + session.id()
                + "/mcp/configurations", Map.of("operationId", configuration,
                "expectedRevision", 1, "server", mcpPin(2)), session, 202);
        assertThat(configured.path("state").asText()).isEqualTo("settled");
        assertThat(controls("mcp-configure")).hasSize(1);
        ProxyCall configureCall = controls("mcp-configure").getFirst();
        assertThat(configureCall.dropped())
                .as("configure control %s expected drop id %s", configureCall,
                        configuration)
                .isTrue();
        assertThat(configureCall.status())
                .as("the dropped control keeps its upstream status")
                .isEqualTo(200);
        assertThat(controls("mcp-status")).isNotEmpty();
        assertLookupFollows("mcp-configure", configuration);
        dropControls = false;
        assertThat(configuration(session.id()).path("configRevision").asInt())
                .isEqualTo(2);
        assertThat(configuration(session.id()).at("/run/state").asText())
                .isEqualTo("settled");

        // 【補足】ケース 2: resource_read の invoke 応答を破棄。MCP サーバー側の副作用（effects）は
        // 1 回だけで、結果は ma_resource テーブルに公開（published）されていることまで確認する。
        String read = uuid();
        dropControls = true;
        dropArmed.set(true);
        JsonNode readAnswer = privateRequest("POST", "/session/" + session.id()
                + "/mcp/operations", Map.of("operationId", read, "serverId",
                "fixture", "request", Map.of("kind", "resource_read", "uri",
                "ext://proof")), session, 202); // 【補足】MCP フィクスチャーのリソース URI を読む
        assertThat(readAnswer.path("state").asText()).isEqualTo("settled");
        assertThat(controls("mcp-invoke")).hasSize(1);
        assertThat(controls("mcp-invoke").getFirst().dropped()).isTrue();
        assertThat(controls("mcp-status").size()).isGreaterThanOrEqualTo(2);
        assertThat(effects("resource_read")).containsExactly("ext://proof");
        assertThat(operations(session.id()).getLast().at("/run/state").asText())
                .isEqualTo("settled");
        assertLookupFollows("mcp-invoke", read);
        dropControls = false;
        assertThat(operations(session.id()).getLast().path("resultRef").isNull())
                .isFalse();
        JsonNode resourceResult = published(session.id(),
                operations(session.id()).getLast().path("resultRef"));
        assertThat(resourceResult.path("response").path("contents").get(0)
                .path("text").asText()).isEqualTo("EXT_RESOURCE_2");

        // 【補足】ケース 3: prompt_get の invoke 応答を破棄。検証の観点はケース 2 と同じ。
        String prompt = uuid();
        dropControls = true;
        dropArmed.set(true);
        JsonNode promptAnswer = privateRequest("POST", "/session/" + session.id()
                + "/mcp/operations", Map.of("operationId", prompt,
                "serverId", "fixture", "request", Map.of("kind", "prompt_get",
                "name", "proof", "arguments", Map.of())), session, 202);
        assertThat(promptAnswer.path("state").asText()).isEqualTo("settled");
        assertThat(controls("mcp-invoke")).hasSize(2);
        assertThat(controls("mcp-invoke").getLast().dropped()).isTrue();
        dropControls = false;
        assertLookupFollows("mcp-invoke", prompt);
        assertThat(effects("prompt_get")).containsExactly("proof");
        assertThat(operations(session.id())).hasSize(2);
        assertThat(operations(session.id()).getLast().at("/run/state").asText())
                .isEqualTo("settled");
        JsonNode promptResult = published(session.id(),
                operations(session.id()).getLast().path("resultRef"));
        assertThat(promptResult.path("response").path("messages").get(0)
                .path("content").path("text").asText())
                .isEqualTo("EXT_PROMPT_2");

        // FG12a: a lost mcp-cancel reply. The held read keeps the operation
        // in flight; the first cancel loses its reply, and the client retry
        // joins the same cancel id without a second invoke.
        // FG12a。mcp-cancel の応答消失。読み取りを保留して操作を進行中に保ち、最初のキャンセルの応答を
        // 破棄する。クライアントの再試行は同じキャンセル ID に合流し、実処理を再度呼び出さない。
        String held = uuid();
        dropControls = false;
        dropArmed.set(false);
        CompletableFuture<HttpResponse<String>> heldFuture =
                harnessRequestAsync("POST", "/session/" + session.id()
                        + "/mcp/operations", Map.of("operationId", held,
                        "serverId", "fixture", "request", Map.of("kind",
                        "resource_read", "uri", "ext://hold")),
                        session.clientId());
        // 【補足】MCP サーバーが ext://hold の処理に入り、<evidence>.release ファイルを待って止まるまで待つ。
        waitFor(() -> assertThat(fixtureEvents("mcp.hold")).isNotEmpty());
        dropControls = true;
        dropArmed.set(true);
        // 【補足】1 回目のキャンセルは応答が失われるので、Harness は 503 hosted_mcp_cancel_failed を返す。
        // 2 回目（クライアントの再試行）は同じキャンセル ID で送られ成功する。invoke は 3 回目（held 分）のまま増えない。
        JsonNode refused = harnessRequest("POST", "/session/" + session.id()
                + "/mcp/operations/" + held + "/cancel", Map.of(),
                session.clientId(), 503);
        assertThat(refused.path("code").asText())
                .isEqualTo("hosted_mcp_cancel_failed");
        assertThat(controls("mcp-cancel")).hasSize(1);
        assertThat(controls("mcp-cancel").getFirst().dropped()).isTrue();
        assertThat(controls("mcp-cancel").getFirst().status()).isEqualTo(200);
        privateRequest("POST", "/session/" + session.id()
                + "/mcp/operations/" + held + "/cancel", Map.of(), session,
                202);
        assertThat(controls("mcp-cancel")).hasSize(2);
        assertThat(controls("mcp-cancel").getLast().dropped()).isFalse();
        assertThat(controls("mcp-invoke")).hasSize(3);
        // 【補足】.release ファイルを作って保留中の読み取りを再開させ、元のリクエストの完了を待つ。
        Files.writeString(Path.of(evidence + ".release"), "1");
        HttpResponse<String> heldAnswer = heldFuture.get(60,
                TimeUnit.SECONDS);
        assertThat(heldAnswer.statusCode()).isEqualTo(202);
        JsonNode heldView = json.readTree(heldAnswer.body());
        assertThat(heldView.path("state").asText()).isEqualTo("settled");
        assertThat(operations(session.id())).hasSize(3);
        assertThat(operations(session.id()).getLast().at("/run/state").asText())
                .isEqualTo("settled");
        assertThat(operations(session.id()).getLast().path("cancelRequested")
                .asBoolean()).isTrue();
        assertThat(effects("resource_read"))
                .containsExactly("ext://proof", "ext://hold"); // 【補足】ext://hold の読み取りも 1 回だけ

        // FG12a: a lost tool-start reply. The model calls the MCP tool; the
        // execution reservation loses its reply, and the retry reuses the
        // same idempotency key, so the tool effect happens once.
        // FG12a。ツール開始の応答消失。モデルが MCP ツールを呼び、実行予約の応答を失う。
        // 再試行が同じ冪等性キーを使うので、実際のツール処理は一度だけ行われる。
        String toolPromptId = uuid();
        List<Map<String, Object>> toolPrompt = List.of(Map.of("type", "text",
                "text", "FG12_TOOL"));
        String toolPayload = json.writeValueAsString(toolPrompt);
        dropExecutionPrepare = true;
        prepareDropArmed.set(true);
        // 【補足】プロンプトに "FG12_TOOL" を含めると、モデルスタブ（modelReply）が MCP ツール呼び出しを返す。
        // payloadDigest はプロンプト本文（JSON）の SHA-256 で、Harness が改ざん・取り違えを検出するのに使う。
        harnessRequest("POST", "/session/" + session.id() + "/prompt",
                Map.of("promptId", toolPromptId, "prompt", toolPrompt,
                        "payloadDigest",
                        "sha256:" + DigestUtils.sha256Hex(toolPayload)),
                session.clientId(), 202);
        waitFor(() -> assertThat(harnessRequest("GET", "/session/"
                + session.id() + "/status", null, session.clientId(), 200)
                        .path("hasActivePrompt").asBoolean()).isFalse());
        // 【補足】prepare は「破棄された 1 回目」と「再試行の 2 回目」の計 2 回。ツールの副作用は 1 回だけ。
        assertThat(prepareCalls()).hasSize(2);
        assertThat(prepareCalls().getFirst().dropped()).isTrue();
        assertThat(prepareCalls().getLast().dropped()).isFalse();
        assertThat(effects("tool_call")).containsExactly("FG12_TOOL");

        // FG12a: a lost tool-start reply after the tool actually started.
        // The first :start is forwarded and its reply dropped; the Harness
        // must read the original execution instead of starting it again.
        // FG12a。実際にツールが開始した後の開始応答消失。最初の :start を転送後に応答を破棄する。
        // Harness は元の実行を照会し、再起動しない。
        String startPromptId = uuid();
        List<Map<String, Object>> startPrompt = List.of(Map.of("type",
                "text", "text", "FG12_TOOL_2"));
        String startPayload = json.writeValueAsString(startPrompt);
        int startsBefore = startCalls().size();
        dropExecutionStart = true;
        startDropArmed.set(true);
        harnessRequest("POST", "/session/" + session.id() + "/prompt",
                Map.of("promptId", startPromptId, "prompt", startPrompt,
                        "payloadDigest",
                        "sha256:" + DigestUtils.sha256Hex(startPayload)),
                session.clientId(), 202);
        waitFor(() -> assertThat(harnessRequest("GET", "/session/"
                + session.id() + "/status", null, session.clientId(), 200)
                        .path("hasActivePrompt").asBoolean()).isFalse());
        assertThat(startCalls()).hasSize(startsBefore + 1);
        ProxyCall lostStart = startCalls().getLast();
        assertThat(lostStart.dropped()).isTrue();
        assertThat(lostStart.status()).isEqualTo(200);
        // 【補足】パス ".../executions/<executionId>:start" から実行 ID を切り出し、
        // (a) その ID への :start は 1 回だけ、(b) 失われた :start の後に同じ ID の GET（実行状態の照会）が
        // 続いている、の 2 点で「再開始せず元の実行を読みに行った」ことを確認する。
        String executionId = lostStart.path().substring(
                lostStart.path().lastIndexOf("/executions/")
                        + "/executions/".length(),
                lostStart.path().length() - ":start".length());
        assertThat(executionId).isNotBlank();
        assertThat(startCalls().stream()
                .filter(call -> call.path().contains(executionId)).count())
                .isEqualTo(1);
        int lostStartIndex = -1;
        for (int index = 0; index < proxyCalls.size(); index++) {
            if (proxyCalls.get(index) == lostStart) {
                lostStartIndex = index;
                break;
            }
        }
        assertThat(lostStartIndex).isGreaterThanOrEqualTo(0);
        int readIndex = lostStartIndex;
        for (int index = lostStartIndex + 1; index < proxyCalls.size();
                index++) {
            ProxyCall call = proxyCalls.get(index);
            if ("GET".equals(call.method())
                    && call.path().contains("/executions/" + executionId)) {
                readIndex = index;
                break;
            }
        }
        assertThat(readIndex).isGreaterThan(lostStartIndex);
        assertThat(effects("tool_call"))
                .containsExactly("FG12_TOOL", "FG12_TOOL_2");

        // FG12a: a lost mcp-release reply. The close resolves the release
        // through a status lookup; a same-id release is re-sent only when
        // that lookup cannot settle it, and the server still exits once.
        // FG12a。mcp-release の応答消失。クローズは状態照会で解放を確認し、照会で確定できなければ同じ
        // ID で解放を再送する。サーバーが終了するのは一度だけである。
        int invokesBeforeClose = controls("mcp-invoke").size();
        int configuresBeforeClose = controls("mcp-configure").size();
        dropControls = true;
        dropArmed.set(true);
        // 【補足】セッション削除（DELETE）で MCP の解放（release）が走る。解放の操作 ID は ":release" で終わる。
        // invoke / configure が増えていないこと、MCP プロセスの start と exit の回数が一致することも確認する。
        harnessRequest("DELETE", "/session/" + session.id(), null,
                session.clientId(), 204);
        assertThat(controls("mcp-release")).isNotEmpty();
        assertThat(controls("mcp-release")).allMatch(call ->
                call.operationId() != null
                        && call.operationId().endsWith(":release"));
        assertThat(controls("mcp-release").getFirst().dropped()).isTrue();
        assertLookupFollows("mcp-release",
                controls("mcp-release").getFirst().operationId());
        assertThat(controls("mcp-invoke")).hasSize(invokesBeforeClose);
        assertThat(controls("mcp-configure")).hasSize(configuresBeforeClose);
        assertThat(configuration(session.id()).path("releaseState").asText())
                .isEqualTo("released");
        waitFor(() -> assertThat(fixtureEvents("mcp.exit"))
                .hasSameSizeAs(fixtureEvents("mcp.start")));

        // FG12a: a lost owner-release acknowledgement. The release reached
        // the Broker; only its ack was lost, so the next detach confirms it
        // without acquiring or sending another control.
        // FG12a。所有者の解放に対する受領確認の消失。解放要求は Broker に到達済みで、失われたのは受領
        // 確認だけである。次の切り離しでは、再取得も追加の制御要求の送信も行わず解放を確認する。
        SessionRef second = createSession();
        baseline(second);
        privateRequest("POST", "/session/" + second.id()
                + "/mcp/configurations", Map.of("operationId", uuid(),
                "expectedRevision", 1, "server", mcpPin(2)), second, 202);
        assertThat(configuration(second.id()).path("releaseState").asText())
                .isEqualTo("active");
        int ownerReleasesBefore = ownerReleaseCalls().size();
        dropOwnerRelease = true;
        ownerDropArmed.set(true);
        HttpResponse<String> refusedClose = harnessRequestAsync("DELETE",
                "/session/" + second.id(), null, second.clientId())
                .get(30, TimeUnit.SECONDS);
        // 【補足】受領確認が失われた 1 回目のクローズはエラーになるが、Broker 側では解放済み
        // （storageHolders が 0 ＝実行ストレージを握るランタイムセッションが無い）。
        // 2 回目のクローズは解放 POST を 1 回送るだけで、MCP 制御要求（kind 付きの要求）は一切送らない。
        assertThat(refusedClose.statusCode()).isGreaterThanOrEqualTo(400);
        assertThat(ownerReleaseCalls()).hasSize(ownerReleasesBefore + 1);
        assertThat(ownerReleaseCalls().getLast().dropped()).isTrue();
        assertThat(ownerReleaseCalls().getLast().status()).isEqualTo(200);
        assertThat(storageHolders(second)).isZero();
        dropOwnerRelease = false;
        int callsBeforeRetry = proxyCalls.size();
        harnessRequest("DELETE", "/session/" + second.id(), null,
                second.clientId(), 204);
        assertThat(ownerReleaseCalls()).hasSize(ownerReleasesBefore + 2);
        assertThat(ownerReleaseCalls().getLast().dropped()).isFalse();
        assertThat(configuration(second.id()).path("releaseState").asText())
                .isEqualTo("released");
        assertThat(proxyCalls.subList(callsBeforeRetry, proxyCalls.size()))
                .noneMatch(call -> call.kind() != null);
    }

    // 【補足】MCP サーバー定義の「ピン」（serverId・revision・定義ダイジェスト）。boot() で書いた mcp.json の
    // 各 revision のダイジェストと一致させることで、Harness が要求したサーバー定義をワーカー側で特定できる。
    private Map<String, Object> mcpPin(int revision) {
        return Map.of("serverId", "fixture", "serverRevision", revision,
                "definitionDigest", DigestUtils.sha256Hex(mcpDigest + revision));
    }

    // 【補足】セッションに通常のプロンプトを 1 回流し、MCP 設定レコード（mcp_configuration）が DB に作られ、
    // プロンプトが終わる（hasActivePrompt=false）まで待つ。以降の障害注入の前提となる初期状態を作る。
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

    // 【補足】DB の拡張レコードから、セッションの最新の MCP 設定（configRevision・releaseState など）を読む。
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

    // 【補足】MCP フィクスチャーが processes.jsonl に追記したイベント（mcp.start / mcp.hold / mcp.exit 等）のうち、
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
    private JsonNode published(String session, JsonNode ref) {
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

    // 【補足】wire ログ上で「指定 kind・operationId の制御要求」の最後の出現位置を探し、それより後に
    // 同じ ID を targetOperationId とする mcp-status（状態照会）があることを確認する。
    // ＝応答を失った Harness が、要求を再送する代わりに元の ID で結果を問い合わせたことの証明。
    private void assertLookupFollows(String kind, String operationId) {
        int control = -1;
        for (int index = 0; index < wire.size(); index++) {
            JsonNode operation = (JsonNode) wire.get(index).get("request");
            if (operation == null) {
                continue;
            }
            operation = operation.path("operation");
            if (kind.equals(operation.path("kind").asText())
                    && operationId.equals(
                            operation.path("operationId").asText())) {
                control = index;
            }
        }
        assertThat(control).as("%s control for %s", kind, operationId)
                .isGreaterThanOrEqualTo(0);
        for (int index = control + 1; index < wire.size(); index++) {
            JsonNode operation = (JsonNode) wire.get(index).get("request");
            if (operation == null) {
                continue;
            }
            operation = operation.path("operation");
            if ("mcp-status".equals(operation.path("kind").asText())
                    && operationId.equals(
                            operation.path("targetOperationId").asText())) {
                return;
            }
        }
        throw new AssertionError("No status lookup follows the " + kind
                + " for " + operationId);
    }

    // 【補足】MCP サーバーが実際に行った副作用（mcp.effect）のうち、指定種別（resource_read / prompt_get /
    // tool_call）の値を順に返す。二重実行があれば同じ値が 2 回現れる。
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

    // 【補足】以下は proxyCalls を種類別に絞り込む補助メソッド群。controls は本文の operation.kind で、
    // startCalls / prepareCalls / ownerReleaseCalls は HTTP メソッドとパス末尾で判定する。
    private List<ProxyCall> controls(String kind) {
        return proxyCalls.stream().filter(call -> kind.equals(call.kind()))
                .toList();
    }

    private List<ProxyCall> startCalls() {
        return proxyCalls.stream()
                .filter(call -> "POST".equals(call.method())
                        && call.path().endsWith(":start"))
                .toList();
    }

    // 【補足】現在の世代のランタイムバインディングに紐づき、実行ストレージ（execution_storage_id）を
    // まだ保持しているランタイムセッションの数。0 なら Broker 側で解放済み。
    private int storageHolders(SessionRef session) {
        return jdbc.queryForObject("SELECT COUNT(*) FROM ma_runtime_session s"
                + " JOIN ma_runtime_binding b ON s.binding_id = b.binding_id"
                + " AND s.runtime_generation = b.runtime_generation"
                + " WHERE s.tenant_id = ? AND b.tenant_id = ? AND"
                + " s.harness_session_id = ? AND s.execution_storage_id IS NOT NULL",
                Integer.class, tenant, tenant, session.id());
    }

    private List<ProxyCall> prepareCalls() {
        return proxyCalls.stream()
                .filter(call -> "POST".equals(call.method())
                        && call.path().endsWith("/executions:prepare"))
                .toList();
    }

    private List<ProxyCall> ownerReleaseCalls() {
        return proxyCalls.stream()
                .filter(call -> "POST".equals(call.method())
                        && call.path().endsWith(":release"))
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
    // 認証トークン・プロトコル版・boot ID（Harness プロセスの起動ごとに変わる ID。再起動後の古い要求を弾く）を付ける。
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

    // 【補足】非同期版。完了を待たずに CompletableFuture（Java の非同期結果）を返すので、保留中の操作や
    // エラーになるクローズなど、ステータスを後で調べたい呼び出しに使う。
    private CompletableFuture<HttpResponse<String>> harnessRequestAsync(
            String method, String path, Object body, String clientId)
            throws Exception {
        HttpRequest.Builder builder = HttpRequest.newBuilder(URI.create(
                "http://127.0.0.1:" + harnessPort + path)) // 【補足】Harness の URL
                .timeout(Duration.ofSeconds(120))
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
        return http.sendAsync(builder.build(),
                HttpResponse.BodyHandlers.ofString());
    }

    // 【補足】テスト環境一式の起動。手順:
    //   1. 前提（MySQL URL・node 実行ファイル・ビルド済み cli.js）を確認する
    //   2. 一時ディレクトリにワークスペース（workspace/child）、decoy（Harness の作業ディレクトリ用のダミー）、
    //      broker（所有者のみ rwx の状態ディレクトリ）を作る
    //   3. MCP フィクスチャー（hosted-mcp-fault-process.mjs）をコピーし、revision 1/2 の 2 定義を mcp.json に書く
    //   4. worker.mjs（環境変数で mcp.json を指定してから cli.js を import する起動スクリプト）を書く
    //   5. モデルスタブ → Spring → Broker プロキシ → Harness の順に起動する
    //      （Harness は起動時に Broker プロキシへ接続するので、プロキシを先に立てておく）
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

    // 【補足】ManagedAgentServer（Spring Boot アプリ）を同一 JVM 内で起動する。主な設定:
    //   - 使い捨て MySQL を接続先にする
    //   - session-store: Harness がセッション履歴を書き込む先として自身を公開する
    //   - harness.enabled=false: Harness はテストが別プロセスで起動するので、Spring からは起動しない
    //   - runtime-broker: 永続ローカルプロセス（durable-local-process）としてワーカー（worker.mjs）を起動し、
    //     テナントのストレージ "storage" を workspace の親ディレクトリにマウントする
    // 起動後、ストレージの登録と ma_workspace / ma_workspace_access への行挿入でワークスペースを用意する。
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

    // 【補足】OpenAI 互換 /v1/chat/completions のスタブ。ストリーミング（SSE）形式で 2 チャンク＋[DONE] を返す。
    // 判定ロジック:
    //   - user メッセージに "FG12_TOOL..." があり、まだ tool ロールの結果が無く、tools に "mcp_" で始まる
    //     MCP ツールが提示されていれば、そのツールを value=<マーカー文字列> で呼ぶ tool_calls を返す
    //   - それ以外（ツール結果が返ってきた後や通常のプロンプト）は本文 "FG12_DONE" で終了する
    // これにより「モデルが MCP ツールを 1 回呼び、結果を受けて終わる」という 1 ターンを決定的に再現する。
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
            var chunk = json.createObjectNode().put("id", "fg12a")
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
            // 【補足】1 チャンク目は delta（本文または tool_calls）、2 チャンク目は空 delta ＋ finish_reason。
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

    // 【補足】Harness と Runtime Broker の間に挟む記録・障害注入用プロキシを起動する（空きポート）。
    private void startBrokerProxy() throws IOException {
        brokerProxy = HttpServer.create(new InetSocketAddress("127.0.0.1", 0),
                0);
        brokerProxy.createContext("/", this::relay);
        brokerProxy.start();
    }

    // 【補足】Broker プロキシの 1 リクエスト分の処理:
    //   1. 本文を読み、JSON なら operation.kind / operationId を取り出して ProxyCall として記録する
    //   2. 有効なスイッチと使い捨てフラグに応じて、この要求の応答を破棄するか（drop）を決める
    //   3. 破棄する場合でも上流（Broker）には必ず転送する（＝副作用は起きる）
    //   4. drop なら応答を返さず接続を閉じる。そうでなければ上流の応答をそのまま返す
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
        boolean drop = dropControls
                && ("mcp-configure".equals(kind)
                        || "mcp-invoke".equals(kind)
                        || "mcp-cancel".equals(kind)
                        || "mcp-release".equals(kind))
                && dropArmed.compareAndSet(true, false);
        drop = drop || (dropOwnerRelease
                && "POST".equals(exchange.getRequestMethod())
                && path.endsWith(":release")
                && ownerDropArmed.compareAndSet(true, false));
        drop = drop || (dropExecutionPrepare
                && "POST".equals(exchange.getRequestMethod())
                && path.endsWith("/executions:prepare")
                && prepareDropArmed.compareAndSet(true, false));
        drop = drop || (dropExecutionStart
                && "POST".equals(exchange.getRequestMethod())
                && path.endsWith(":start")
                && startDropArmed.compareAndSet(true, false));
        URI upstream = URI.create("http://127.0.0.1:" + brokerPort + path // 【補足】転送先は Broker（Spring）
                + (query == null ? "" : "?" + query));
        HttpRequest.Builder builder = HttpRequest.newBuilder(upstream)
                .timeout(Duration.ofSeconds(120));
        // 【補足】hop-by-hop ヘッダーや HttpClient が自前で付けるヘッダー（host, content-length 等）は
        // 転送しない（HttpClient が制限ヘッダーとして例外を投げるため）。認証などそれ以外はそのまま渡す。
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
            if (drop) {
                // The upstream answered and the effect happened; the reply
                // never reaches the Harness — a connection-level loss, not
                // an HTTP refusal it could mistake for a rejection.
                // 上流では要求に応答し、副作用も発生したが、Harness には応答が届かない。接続レベルの消失を起
                // こし、Harness が実処理の拒否と解釈できる HTTP エラーを返さない。
                proxyCalls.set(index, call.markDropped(response.statusCode()));
                exchange.close();
                return;
            }
            exchange.getResponseHeaders().set("Content-Type",
                    "application/json");
            exchange.sendResponseHeaders(response.statusCode(),
                    response.body().length);
            exchange.getResponseBody().write(response.body());
        } catch (IOException failure) {
            // 【補足】上流に繋がらない場合は 502 Bad Gateway を返す（Broker 停止などの経路障害の表現）。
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
    //   - HOME / QWEN_HOME を一時ディレクトリにし、settings.json でモデル接続先をスタブ（openai 互換）にする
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
    // 最後に証跡を保存する。永続ワーカーや MCP プロセスは Harness とは独立して生き残るため個別に止める必要がある
    // （放置すると次のテストやマシンにプロセスが残る）。各段階は失敗しても後続を止めないよう try で囲む。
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
    // target/fg12-cases/fg12a/<tenant>/ にコピーし、パスを標準出力に出す。CI 失敗時の解析に使う。
    private void saveEvidence() {
        try {
            Path destination = Files.createDirectories(Path.of(
                    "target/fg12-cases/fg12a", tenant));
            System.out
                    .println("FG12A_EVIDENCE " + destination.toAbsolutePath());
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
    // record は不変なので、ステータス確定時や破棄時は complete() / markDropped() で新しいインスタンスを作り、
    // proxyCalls の同じ位置に置き換える。status は破棄した場合も上流が返した値を保持する。
    private record ProxyCall(String method, String path, String kind,
            int status, boolean dropped, String operationId) {
        ProxyCall complete(int value) {
            return new ProxyCall(method, path, kind, value, dropped,
                    operationId);
        }

        ProxyCall markDropped(int value) {
            return new ProxyCall(method, path, kind, value, true,
                    operationId);
        }
    }
}
