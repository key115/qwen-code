package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.config.runtime.EmbeddedRuntimeBroker;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionCreationCommand;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationRecord;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceStorageGuard;
import com.alibaba.qwen.code.runtimebroker.RuntimeLifecycleAuthority;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import org.apache.commons.codec.digest.DigestUtils;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.TestInfo;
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
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

import static com.alibaba.qwen.code.managedagent.HostedGateTestSupport.reservePort;
import static org.assertj.core.api.Assertions.assertThat;
import static org.awaitility.Awaitility.await;

// FG12c (issue #14447): the Hosted MCP restart matrix. Each case kills one
// process — the packaged Harness, the durable Runtime worker or the stdio MCP
// server — and proves that the surviving generation never mints a second
// owner, never resends a control and never fabricates a settled result. The
// control hold at the Broker proxy keeps the record at `dispatch_started`
// until the kill, so the injection is deterministic rather than a race
// against a fast Runtime. Real Harness, worker, fixtures and MySQL.
// FG12d adds the release-state cell deferred by FG12c: the Harness dies
// after `releaseState: releasing`, and the replacement finishes the
// original `${configurationId}:release` operation instead of minting one.
// Its pre-dispatch cancel cell parks the owner acquire between `intent` and
// `dispatch_started` instead of killing a process.
// Its two-server release cell configures a second fixture server and requires
// the first configuration's same-id retry to release it before the second.
// Its R1-1 cell refuses the owner release after `drained` and replaces
// Spring, and with it the embedded Broker, before the retry.
// Its stopped-worker cell kills the durable worker after `drained` and
// requires the close to retire the binding through the coordinator's
// stop-proof recovery and the persisted drain receipt.
// Its parking cells suspend an idle Session with MCP parking enabled: the
// reopen reuses the original connection, idle reclamation closes it for a
// replacement, and a killed worker stays recovery-required.
// FG12c（#14447）の Hosted MCP 再起動パターン。各ケースで同梱 Harness、永続 Runtime ワーカー、stdio
// MCP サーバーのいずれか一つを強制終了し、存続する世代が二つ目の所有者を作らず、制御要求を再送せず、
// 根拠なしに確定結果を作らないことを確認する。Broker プロキシで制御を保留して強制終了までレコードを
// dispatch_started に保ち、高速な Runtime との処理速度の競争に依存せず障害を起こす。実際の Harness、
// ワーカー、フィクスチャー、MySQL を使う。FG12d は FG12c が先送りした解放状態のケースを補う。
// releaseState が releasing に達した後に Harness を停止し、後継が元の ${configurationId}:release
// 操作を完了する。ディスパッチ前のキャンセルでは、プロセスを終了せず intent と dispatch_started
// の間で所有者の取得を保留する。2 サーバーの解放では二つ目のフィクスチャーサーバーを設定し、
// 最初の設定の同一 ID での再試行を先に解放してから二つ目を解放する。R1-1 は drained 後の所有者解放を
// 拒否し、再試行前に Spring と組み込み Broker を置き換える。停止済みワーカーのケースでは drained
// 後にワーカーを強制終了し、コーディネーターの停止証明を使う復旧と永続化済みのドレイン受領記録
// によってクローズがバインディングを廃止することを確認する。保留のケースでは MCP の保留を有効にした
// アイドル Session を一時停止する。再開は元の接続を使い、アイドル回収は後継のために閉じ、
// 強制終了したワーカーは復旧が必要な状態に残る。
//
// 【補足】このファイルの役割: Hosted MCP の「プロセス再起動・強制終了」障害ゲート（FG12c / FG12d /
// MCP 接続の保留＝parking）をまとめた統合テスト（IT）。構成は HostedMcpReplyLossIT と同様で、
//   テスト → Harness（dist/cli.js を hosted-harness で起動した Node プロセス）
//          → Broker プロキシ（relay()。記録・保留・拒否を注入）→ Spring（制御プレーン＋組み込み Runtime Broker）
//          → 永続ワーカー（worker.mjs）→ stdio MCP サーバー（hosted-mcp-fault-process.mjs）
// を同一マシンで起動する。各 @Test の前に @BeforeEach boot() が環境を一から立ち上げる。
// 主な用語:
//   - 世代（generation）/ Runtime identity: MCP 接続を所有する Runtime 側の実体。再起動後も「同じ世代」を
//     引き継ぐべきで、新しい所有者を勝手に作る（mint）と、二重接続・副作用の二重実行につながる
//   - run.execution: 操作の永続状態。intent（意図を記録）→ dispatch_started（送信開始）→
//     settled / outcome_unknown（結果確定 / 結果不明）と進む
//   - releaseState: MCP 設定の解放状態。active → releasing → released
//   - 書き込みリース（writer lease）: セッション履歴に書けるのは 1 つの Harness だけにするための期限付きロック
// 障害の注入方法は 3 種類: (1) プロセスの強制終了（kill / killHarness）、(2) Broker プロキシでの要求・応答の
// 保留（holdNextControl / holdSettledReply / holdAcquireAtIntent）、(3) 要求の拒否（refuseNext*）。
// 保留を使うことで「レコードが dispatch_started の瞬間に殺す」といった状態を競合なしに再現できる。
class HostedMcpRestartFaultGatesIT {
    private static final String PROFILE = "hosted-workspace-mcp/1";
    // Per-case evidence letter: FG12c keeps its directory, FG12d's release
    // cell lands under its own so the two letters' artefacts never mix.
    // 証跡用の文字をケースごとに分ける。FG12c は自身のディレクトリを使い続け、FG12d の解放ケースは別の
    // ディレクトリを使うので、双方の成果物が混ざらない。
    private String caseLetter;
    private String parkingIdle;
    // 【補足】テストメソッド名 → 証跡ディレクトリ名（target/fg12-cases/<letter>/）の対応表。
    // boot() で TestInfo からメソッド名を引いて caseLetter に入れ、saveEvidence() が使う。
    private static final Map<String, String> CASE_LETTERS = Map.ofEntries(
            Map.entry("harnessKillDuringConfigureResolvesThroughStatusOnMySql",
                    "fg12c"),
            Map.entry("harnessKillDuringOperationLooksUpTheOriginalInvokeOnMySql",
                    "fg12c"),
            Map.entry("workerKillWhileIdleNeverMintsAFreshOwnerOnMySql",
                    "fg12c"),
            Map.entry("workerKillDuringOperationSettlesOutcomeUnknownOnMySql",
                    "fg12c"),
            Map.entry("stdioKillDuringRequestSettlesOutcomeUnknownOnMySql",
                    "fg12c"),
            Map.entry("detachRefusedWhileToolResultUnknownOnMySql", "fg12d"),
            Map.entry("harnessKillDuringReleaseResumesTheOriginalReleaseOnMySql",
                    "fg12d"),
            Map.entry("firstReleaseRefusedBeforeForwardingResumesUnderTheSameId",
                    "fg12d"),
            Map.entry("firstReleaseRefusedWithTwoServersReleasesBothOnMySql",
                    "fg12d"),
            Map.entry("cancelBeforeDispatchIsNotStartedProvenOnMySql",
                    "fg12d"),
            Map.entry("ownerReleaseRefusedThenSpringRestartReleasesTheHolderOnMySql",
                    "fg12d"),
            Map.entry("closeWithStoppedWorkerReleasesThroughTheStopProofOnMySql",
                    "fg12d"),
            Map.entry("parkedSessionReopensOnItsOriginalConnectionOnMySql",
                    "parking"),
            Map.entry("idleReclamationClosesAParkedConnectionForAReplacementOnMySql",
                    "parking"),
            Map.entry("workerKillWhileParkedNeverMintsAFreshOwnerOnMySql",
                    "parking"));
    // The idle duration each parking cell runs with; the others never park.
    // 各保留ケースで使うアイドル時間。その他のケースでは保留しない。
    private static final Map<String, String> PARKING_IDLE = Map.of(
            "parkedSessionReopensOnItsOriginalConnectionOnMySql", "10m",
            "idleReclamationClosesAParkedConnectionForAReplacementOnMySql", "1s",
            "workerKillWhileParkedNeverMintsAFreshOwnerOnMySql", "10m");
    private static final String TOKEN = "extension-process-fixture-token";
    private static final String CAPABILITY = "sha256:" + "a".repeat(64);
    private final ObjectMapper json = new ObjectMapper();
    private final HttpClient http = HttpClient.newBuilder()
            .connectTimeout(Duration.ofSeconds(3)).build();
    private final String tenant = UUID.randomUUID().toString();
    // 【補足】Broker プロキシの記録。proxyCalls は要約、wire は本文と応答まで含む生ログ。
    // proxySequence / wireSequence は各記録に振る通し番号（seq）で、「ある時点以降の通信」だけを数えるのに使う。
    // controlBaseline / wireBaseline は baseline() 完了時点の番号で、それ以前（準備段階）の通信を検証から除外する。
    private final List<ProxyCall> proxyCalls = new CopyOnWriteArrayList<>();
    private final java.util.concurrent.atomic.AtomicInteger proxySequence =
            new java.util.concurrent.atomic.AtomicInteger();
    private final java.util.concurrent.atomic.AtomicInteger wireSequence =
            new java.util.concurrent.atomic.AtomicInteger();
    private int controlBaseline;
    private int wireBaseline;
    private final List<Map<String, Object>> wire = new CopyOnWriteArrayList<>();
    private final AtomicReference<Throwable> modelFailure = new AtomicReference<>();
    // 【補足】完了を待たずに投げておく Harness 呼び出し（保留中の操作など）を実行するスレッドプール。
    // 仮想スレッド（Java 21 の軽量スレッド）を 1 タスク 1 本で使う。
    private final ExecutorService caseExecutor =
            Executors.newVirtualThreadPerTaskExecutor();
    // 【補足】Broker プロキシでの障害注入の状態。テストスレッドが設定し、プロキシのスレッドが読むので volatile。
    //   controlHold / controlHoldKind : 指定 kind の次の制御要求を、上流へ転送する前にラッチで止める
    //   replyHold / replyHoldKind / replyHoldTarget / replyParked : 上流が settled を返した応答を、
    //       Harness へ返す前に止める（replyParked は「止まった」ことをテストへ知らせるラッチ）
    //   refuseNextKind / refuseArmed : 指定 kind の次の制御要求を転送せずに拒否する（1 回だけ）
    //   ownerReleaseRefuseArmed : 次の所有者解放（:release）を拒否する（1 回だけ）
    private volatile CountDownLatch controlHold;
    private volatile String controlHoldKind;
    private volatile CountDownLatch replyHold;
    private volatile String replyHoldKind;
    private volatile String replyHoldTarget;
    private volatile CountDownLatch replyParked;
    private volatile String refuseNextKind;
    private final java.util.concurrent.atomic.AtomicBoolean refuseArmed =
            new java.util.concurrent.atomic.AtomicBoolean();
    private final java.util.concurrent.atomic.AtomicBoolean
            ownerReleaseRefuseArmed =
                    new java.util.concurrent.atomic.AtomicBoolean();
    private boolean springSeeded;
    // Once a v2 close is admitted the store fences ordinary writer renewals,
    // and the Harness renews under the claim only when the first lifecycle
    // phase reaches it (#15011). A short lease can lapse in that gap, so
    // every case uses a long one; killHarness() expires the dead writer's
    // lease instead of making the replacement wait it out.
    // v2 のクローズを受け入れるとストアが通常の書き込みリース更新を制限し、Harness が取得権のもとで
    // 更新できるのは最初のライフサイクルフェーズが届いた時点になる（#15011）。短いリースはその間に失効
    // し得るため、すべてのケースで長いリースを使う。killHarness() が停止した書き込み側のリースを
    // 期限切れにし、後継が自然失効を待たずに済むようにする。
    private static final long WRITER_LEASE_MS = 30_000;
    // 【補足】所有者取得（acquire）を intent 状態で止めるための状態（holdAcquireAtIntent() 参照）。
    // acquireParkedSeq は止めた要求の wire 上の通し番号、acquireProbeFailure は DB 読み取り失敗の記録。
    private volatile String acquireHoldSession;
    private volatile String acquireHoldOperation;
    private volatile CountDownLatch acquireHold;
    private volatile CountDownLatch acquireParked;
    private volatile int acquireParkedSeq;
    private volatile Throwable acquireProbeFailure;
    private final java.util.concurrent.atomic.AtomicBoolean acquireArmed =
            new java.util.concurrent.atomic.AtomicBoolean();
    @TempDir(cleanup = CleanupMode.ON_SUCCESS)
    private Path temporary;
    private Path cli;
    private Path workspace;
    private Path evidence;
    private Path home;
    private Path configHome;
    private String node;
    private String mcpDigest;
    private int port;
    private int harnessPort;
    private int brokerPort;
    private String bootId;
    private HttpServer model;
    private ExecutorService modelExecutor;
    private HttpServer brokerProxy;
    private ExecutorService brokerExecutor;
    private ServletWebServerApplicationContext spring;
    private JdbcTemplate jdbc;
    private ManagedAgentStore store;
    private Process harness;

    // 【補足】各テストの前に環境一式を起動する。手順:
    //   1. メソッド名から証跡ディレクトリ名と parking 用アイドル時間を決める（2 サーバーのケースは追加設定あり）
    //   2. 前提（MySQL・node・ビルド済み cli.js）を確認し、一時ディレクトリにワークスペース等を作る
    //   3. MCP フィクスチャーをコピーし、fixture（revision 1/2）と、必要なら fixture2（revision 3）を mcp.json に書く
    //   4. worker.mjs（環境変数で mcp.json を指定してから cli.js を import する起動スクリプト）を書く
    //   5. モデルスタブ → Spring（空きポートが取れるまで再試行）→ Broker プロキシ → Harness の順に起動する
    @BeforeEach
    void boot(TestInfo info) throws Exception {
        String methodName = info.getTestMethod()
                .map(method -> method.getName()).orElse("");
        caseLetter = CASE_LETTERS.get(methodName);
        parkingIdle = PARKING_IDLE.get(methodName);
        boolean twoServers = "firstReleaseRefusedWithTwoServersReleasesBothOnMySql"
                .equals(methodName);
        assertThat(System.getProperty("mysql.url"))
                .as("FG12c requires a disposable MySQL")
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
                    serverDigest("fixture", revision), "transport",
                    "stdio", "command", node, "args",
                    List.of(program.toString(), "mcp", evidence.toString(),
                            Integer.toString(revision))));
        }
        if (twoServers) {
            servers.add(Map.of("tenantId", tenant, "workspaceId",
                    "workspace", "serverId", "fixture2", "serverRevision",
                    3, "definitionDigest", serverDigest("fixture2", 3),
                    "transport", "stdio", "command", node, "args",
                    List.of(program.toString(), "mcp", evidence.toString(),
                            "3")));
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
        model = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        modelExecutor = Executors.newVirtualThreadPerTaskExecutor();
        model.setExecutor(modelExecutor);
        model.createContext("/v1/chat/completions", this::modelReply);
        model.start();
        // 【補足】選んだポートが起動までの間に他に取られることがあるため、
        // probePorts() でポートを選び直しながら Spring の起動を再試行する。
        spring = (ServletWebServerApplicationContext) HostedGateTestSupport
                .bootWithFreshPorts(this::probePorts, () -> {
                    startSpring();
                    return spring;
                });
        startBrokerProxy();
        startHarness();
    }

    // 【補足】FG12c: 設定（mcp-configure）の送信中に Harness を強制終了するケース。手順:
    //   1. configure を Broker プロキシで止め、レコードが dispatch_started になるまで待つ
    //   2. Harness を殺してから止めていた configure を流す（Broker は処理するが、受け取る Harness はいない）
    //   3. 後継の Harness でセッションを読み込み直し（reload）、ターンを起こして状態照会（mcp-status）を促す
    //   4. 照会結果が settled / outcome_unknown のどちらでも、DB レコードがそれと矛盾しないこと、
    //      Runtime identity（世代）が変わらないこと、configure が 1 回だけ、MCP サーバー起動が 2 つだけ
    //      （baseline の rev1 と今回の rev2）であることを確認する
    @Test
    @Timeout(600)
    void harnessKillDuringConfigureResolvesThroughStatusOnMySql()
            throws Exception {
        SessionRef session = createSession();
        baseline(session);
        String configuration = uuid();
        holdNextControl("mcp-configure");
        Future<JsonNode> pending = caseExecutor.submit(
                () -> privateRequest("POST", "/session/" + session.id()
                        + "/mcp/configurations", Map.of("operationId",
                        configuration, "expectedRevision", 1, "server",
                        mcpPin(2)), session, 202));
        waitFor(() -> {
            JsonNode record = configuration(session.id());
            assertThat(record.path("configRevision").asInt()).isEqualTo(2);
            assertThat(record.path("run").path("execution").asText())
                    .as("configure must be in dispatch_started")
                    .isEqualTo("dispatch_started");
            assertThat(controls("mcp-configure")).anyMatch(call ->
                    configuration.equals(call.operationId())
                            && call.status() == 0);
        });
        JsonNode identity = configuration(session.id()).path("run")
                .path("runtime");
        assertThat(identity.isObject()).isTrue();
        killHarness();
        releaseControl();
        await().atMost(Duration.ofSeconds(60))
                .ignoreExceptions()
                .until(() -> control("mcp-configure").status() != 0);
        SessionRef reloaded = reload(session);
        pending.cancel(true);
        // 【補足】照会はターンの宣言処理の中で行われるので、ターンを起こしては最大 5 秒待つ、を最大 10 回繰り返す。
        Map<String, Object> statusEntry = null;
        for (int attempt = 0; attempt < 10 && statusEntry == null; attempt++) {
            triggerTurn(reloaded);
            long deadline = System.nanoTime()
                    + Duration.ofSeconds(5).toNanos();
            while (System.nanoTime() < deadline && statusEntry == null) {
                statusEntry = terminalStatus(configuration);
                if (statusEntry == null) {
                    Thread.sleep(100);
                }
            }
        }
        assertThat(statusEntry).as("a terminal status lookup").isNotNull();
        JsonNode statusAnswer = (JsonNode) statusEntry.get("answer");
        String answerState = statusAnswer.path("result").path("state")
                .asText();
        assertThat(answerState).isIn("settled", "outcome_unknown");
        String recordState = configuration(session.id()).path("run")
                .path("state").asText();
        if ("settled".equals(answerState)) {
            assertThat(recordState).isEqualTo("settled");
        } else {
            assertThat(recordState).isIn("outcome_unknown",
                    "recovery_blocked");
        }
        assertThat(configuration(session.id()).path("run").path("runtime"))
                .as("the replacement keeps the original generation")
                .isEqualTo(identity);
        assertThat(controls("mcp-configure")).hasSize(1);
        assertThat(controls("mcp-status")).anyMatch(call -> configuration
                .equals(call.operationId()));
        assertThat(configuration(session.id()).path("configRevision").asInt())
                .isEqualTo(2);
        assertThat(configuration(session.id()).path("run").path("state")
                .asText()).isIn("settled", "outcome_unknown");
        assertThat(fixtureEvents("mcp.start"))
                .as("baseline rev 1 plus this case's rev 2; no third server")
                .hasSize(2);
    }

    // 【補足】FG12c: 操作（resource_read の ext://hold）の実行中に Harness を強制終了するケース。
    // MCP サーバー側で処理が止まっている（mcp.hold）間に Harness を殺し、後継で読み込み直す。
    // 後継は invoke を再送せず元の ID を状態照会し、保留中は決して settled に見せない。
    // .release ファイルで保留を解くと、元の 1 回の副作用から結果（EXT_HELD）が確定・公開されることを確認する。
    @Test
    @Timeout(600)
    void harnessKillDuringOperationLooksUpTheOriginalInvokeOnMySql()
            throws Exception {
        SessionRef session = createSession();
        baseline(session);
        String operation = uuid();
        Future<JsonNode> pending = caseExecutor.submit(
                () -> privateRequest("POST", "/session/" + session.id()
                        + "/mcp/operations", Map.of("operationId", operation,
                        "serverId", "fixture", "request", Map.of("kind",
                                "resource_read", "uri", "ext://hold")),
                        session, 202));
        waitFor(() -> assertThat(fixtureEvents("mcp.hold")).hasSize(1));
        assertThat(operations(session.id()).getLast().path("run")
                .path("execution").asText()).isEqualTo("dispatch_started");
        killHarness();
        SessionRef reloaded = reload(session);
        pending.cancel(true);
        HttpResponse<String> held = rawStatus(reloaded, operation);
        assertThat(held.statusCode()).isIn(200, 503);
        if (held.statusCode() == 200) {
            JsonNode body = json.readTree(held.body());
            assertThat(body.path("state").asText())
                    .as("a held read must never look settled")
                    .isIn("running", "recovery_blocked", "outcome_unknown");
        }
        JsonNode heldRecord = operations(session.id()).getLast();
        assertThat(heldRecord.path("run").path("execution").asText())
                .isIn("dispatch_started", "outcome_unknown");
        assertThat(heldRecord.path("run").path("state").asText())
                .isNotEqualTo("settled");
        assertThat(controls("mcp-invoke")).hasSize(1);
        assertThat(controls("mcp-status")).anyMatch(call -> operation
                .equals(call.operationId()));
        assertThat(effects("resource_read")).doesNotContain("ext://hold");
        writeRelease();
        waitFor(() -> assertThat(effects("resource_read"))
                .containsExactly("ext://hold"));
        await().atMost(Duration.ofSeconds(60)).untilAsserted(() -> {
            HttpResponse<String> settled = rawStatus(reloaded, operation);
            assertThat(settled.statusCode()).isEqualTo(200);
            assertThat(json.readTree(settled.body()).path("state").asText())
                    .isEqualTo("settled");
        });
        JsonNode finalRecord = operations(session.id()).getLast();
        assertThat(finalRecord.path("run").path("state").asText())
                .isEqualTo("settled");
        assertThat(finalRecord.path("resultRef").isNull()).isFalse();
        JsonNode result = published(session.id(),
                finalRecord.path("resultRef"));
        assertThat(result.path("response").path("contents").get(0)
                .path("text").asText()).isEqualTo("EXT_HELD");
    }

    // FG12d (issue #14447): the release-state cell FG12c deferred. The close
    // sequence commits `releasing` before it dispatches mcp-release, so the
    // proxy holds that dispatch and the Harness dies with the record on
    // disk. The replacement loads the same Runtime Session and finishes the
    // same `${configurationId}:release` operation; it never configures or
    // invokes again, and it can only reach `released` through the dispatch
    // that the original generation already issued.
    // FG12d（#14447）。FG12c が先送りした解放状態を検査する。クローズは mcp-release をディスパッチする
    // 前に releasing をコミットする。プロキシがそのディスパッチを保留し、レコードがディスクに残った
    // 状態で Harness を強制終了する。後継は同じ Runtime Session をロードし、同一の ${configurationId}:
    // release 操作を完了する。再設定・再呼び出しは行わず、元の世代が送信済みのディスパッチを通して
    // だけ released に達する。
    @Test
    @Timeout(600)
    void harnessKillDuringReleaseResumesTheOriginalReleaseOnMySql()
            throws Exception {
        // 【補足】手順の概要:
        //   1. Harness の通常のクローズを使わず、テストがライフサイクル（v2）の close 操作を直接受け付けさせ、
        //      effects → (DRAINING へ手動で進める) → prepare_resources → settle_resources の順に駆動する
        //   2. settle_resources が送る mcp-release をプロキシで止め、releasing がコミットされたことを確認して Harness を殺す
        //   3. 止めていた release を流し、後継の Harness で同じ close 操作・同じ取得世代（claimGeneration）で読み込み直す
        //   4. 後継の settle_resources が行う mcp-status 照会の settled 応答をプロキシで止め、
        //      Harness が受け取るまで released がコミットされないこと（順序の証明）を確認する
        //   5. release は 1 回だけ、configure / invoke なし、MCP サーバーは 1 回起動・1 回終了で、プロセスも消えていること
        SessionRef session = createSession();
        baseline(session);
        JsonNode configuration = configuration(session.id());
        String configurationId = configuration.path("configurationId")
                .asText();
        String releaseId = configurationId + ":release";
        JsonNode identity = configuration.path("run").path("runtime");
        assertThat(identity.isObject()).isTrue();
        assertThat(configuration.path("releaseState").asText())
                .isEqualTo("active");
        // The Harness create route pins the session's MCP profile; this
        // fixture seeds the row directly, so admit the lifecycle close under
        // the same profile the Harness actually runs.
        // Harness の作成ルートは Session の MCP プロファイルを固定する。このフィクスチャーは行を直接作る
        // ため、実際に Harness が使うものと同じプロファイルでライフサイクルのクローズを受け入れる。
        jdbc.update("UPDATE ma_session SET tool_profile = ? WHERE tenant_id ="
                + " ? AND session_id = ?", PROFILE, tenant, session.id());

        OperationRecord close = admitClose(session);
        String closeId = close.operationId();
        long claimGeneration = close.claimGeneration();
        driveLifecycle(session, closeId, claimGeneration, "effects");
        // The Java lifecycle coordinator moves the fence to DRAINING after
        // it accepts the Harness effects; driving the route directly plays
        // that half, exactly as the store's saveEffects does.
        // Java のライフサイクルコーディネーターは Harness の副作用を受け入れた後、書き込み制限の状態を
        // DRAINING に進める。ルートを直接呼び出すテストでは、ストアの saveEffects と同じくこの部分を
        // 担う。
        jdbc.update("UPDATE ma_session_head SET phase = 'DRAINING' WHERE"
                + " tenant_id = ? AND harness_session_id = ? AND"
                + " operation_id = ?", tenant, session.id(), closeId);
        driveLifecycle(session, closeId, claimGeneration,
                "prepare_resources");

        holdNextControl("mcp-release");
        Future<HttpResponse<String>> settle = caseExecutor.submit(
                () -> rawLifecycle(session, closeId, claimGeneration,
                        "settle_resources"));
        waitFor(() -> {
            assertThat(settle.isDone())
                    .as("settle finished before the hold: %s",
                            earlyBody(settle))
                    .isFalse();
            assertThat(configuration(session.id()).path("releaseState")
                    .asText())
                    .as("the release must be committed before its dispatch: %s",
                            earlyBody(settle))
                    .isEqualTo("releasing");
            assertThat(controls("mcp-release")).anyMatch(call ->
                    releaseId.equals(call.operationId())
                            && call.status() == 0);
        });
        assertThat(configuration(session.id()).path("run").path("execution")
                .asText()).isEqualTo("settled");
        killHarness();
        releaseControl();
        Map<String, Object> dispatched = awaitWireControl("mcp-release",
                releaseId, "running");
        JsonNode dispatchRequest = (JsonNode) dispatched.get("request");
        String runtimeSessionId = dispatchRequest.path("runtimeSessionId")
                .asText();
        assertThat(runtimeSessionId).isNotBlank();
        settle.cancel(true);

        SessionRef reloaded = reload(session, closeId, claimGeneration);
        // The conclusive answer is the settled `mcp-status`, not the release
        // dispatch, which legally answers `running`. Park that reply inside
        // the proxy: the record must stay `releasing` and the close route
        // must stay unanswered until the Harness receives it.
        // 決定的な結果は確定済みの mcp-status が返す。解放のディスパッチは running を返してもよい。
        // この最終応答をプロキシ内で保留し、Harness が受け取るまでレコードを releasing のまま、
        // クローズルートを未応答のままにする。
        holdSettledReply("mcp-status", releaseId);
        // 【補足】settle_resources を再試行するループ（最大 60 回）。各回で次のどれかになる:
        //   - 照会応答がプロキシで止まった（replyParked=0）→ その間 settle が未完了・releasing のままを確認し、
        //     応答を流して完了を待つ（本命の経路）
        //   - 200 → 完了。409 hosted_turn_active（ターン実行中）や 503 → 1 秒待って再試行
        HttpResponse<String> settled = null;
        for (int attempt = 0; attempt < 60 && settled == null; attempt++) {
            Future<HttpResponse<String>> pending = caseExecutor.submit(
                    () -> rawLifecycle(reloaded, closeId, claimGeneration,
                            "settle_resources"));
            await().atMost(Duration.ofSeconds(60)).until(() ->
                    replyParked.getCount() == 0 || pending.isDone());
            if (replyParked.getCount() == 0) {
                try {
                    assertThat(pending.isDone())
                            .as("settle must wait for the held status reply")
                            .isFalse();
                    assertThat(configuration(session.id()).path("releaseState")
                            .asText())
                            .as("released must not be committed before the "
                                    + "settled answer reaches the Harness")
                            .isEqualTo("releasing");
                } finally {
                    releaseReply();
                }
                settled = pending.get(30, TimeUnit.SECONDS);
                break;
            }
            HttpResponse<String> response = pending.get(30,
                    TimeUnit.SECONDS);
            if (response.statusCode() == 200) {
                settled = response;
                break;
            }
            if (response.statusCode() == 409) {
                JsonNode refusal = json.readTree(response.body());
                String code = refusal.path("error").asText(
                        refusal.path("code").asText());
                if ("hosted_turn_active".equals(code)) {
                    Thread.sleep(1_000);
                    continue;
                }
            }
            assertThat(response.statusCode()).as("settle: %s",
                    response.body()).isEqualTo(503);
            Thread.sleep(1_000);
        }
        assertThat(settled).as("settle must complete").isNotNull();
        assertThat(settled.statusCode()).as("settle: %s", settled.body())
                .isEqualTo(200);
        assertThat(replyParked.getCount())
                .as("the settled status reply must be parked, or the ordering "
                        + "witness never ran")
                .isZero();

        JsonNode released = configuration(session.id());
        assertThat(released.path("releaseState").asText())
                .isEqualTo("released");
        assertThat(released.path("run").path("runtime"))
                .as("the replacement keeps the original generation")
                .isEqualTo(identity);
        assertThat(controls("mcp-release"))
                .as("the resumption looks the original release up; it does "
                        + "not mint a second release")
                .hasSize(1);
        assertThat(controls("mcp-configure")).isEmpty();
        assertThat(controls("mcp-invoke")).isEmpty();
        // 【補足】baseline 以降の wire から「元の release ID を、元の Runtime Session 宛てに照会し、
        // 200 で settled が返った mcp-status」が 1 件以上あることを確認する。
        assertThat(wire.stream()
                .filter(entry -> ((Number) entry.get("seq")).intValue()
                        > wireBaseline)
                .filter(entry -> {
                    JsonNode request = (JsonNode) entry.get("request");
                    return request != null
                            && "mcp-status".equals(request.at(
                                    "/operation/kind").asText())
                            && releaseId.equals(request.at(
                                    "/operation/targetOperationId").asText())
                            && runtimeSessionId.equals(request.path(
                                    "runtimeSessionId").asText());
                })
                .filter(entry -> Integer.valueOf(200)
                        .equals(entry.get("status")))
                .filter(entry -> {
                    JsonNode answer = (JsonNode) entry.get("answer");
                    return answer != null && "settled".equals(
                            answer.path("result").path("state").asText());
                })
                .count())
                .as("a settled status lookup for the original release")
                .isPositive();
        assertThat(fixtureEvents("mcp.start"))
                .as("the release does not start a second server")
                .hasSize(1);
        assertThat(fixtureEvents("mcp.exit"))
                .as("the released stdio server exits once")
                .hasSize(1);
        ProcessHandle.of(fixturePid()).ifPresent(handle -> {
            try {
                handle.onExit().get(10, TimeUnit.SECONDS);
            } catch (Exception ignored) {
                // The fixture records mcp.exit just before it exits.
                // フィクスチャーは終了直前に mcp.exit を記録する。
            }
        });
        assertThat(ProcessHandle.of(fixturePid()).map(
                ProcessHandle::isAlive).orElse(false))
                .as("the released stdio server is gone")
                .isFalse();
        assertThat(controlRequests("mcp-status").stream()
                .filter(request -> releaseId.equals(request.at(
                        "/operation/operationId").asText()))
                .map(request -> request.path("runtimeSessionId").asText())
                .filter(runtimeSessionId::equals).count())
                .as("the replacement addresses the original Runtime Session")
                .isPositive();
    }

    // 【補足】FG12c: アイドル中に永続ワーカーを強制終了するケース。ワーカーが死ぬと stdin が閉じて
    // stdio MCP サーバーも終了する。その後のプロンプトで MCP の再取得（recovery acquire）が走るが、
    // 死んだ世代として拒否されるべきで、新しい世代（2 つ目の MCP サーバー）を作ってはいけない。
    // プロンプトは 202（受理後に内部で拒否）か 409/503（復旧が必要という明示的な拒否）のどちらでもよい。
    @Test
    @Timeout(600)
    void workerKillWhileIdleNeverMintsAFreshOwnerOnMySql() throws Exception {
        SessionRef session = createSession();
        baseline(session);
        JsonNode identity = configuration(session.id()).path("run")
                .path("runtime");
        assertThat(identity.isObject())
                .as("the baseline must record a Runtime identity").isTrue();
        kill(awaitWorkerPid());
        waitFor(() -> assertThat(fixtureEvents("mcp.exit"))
                .as("the stdio fixture exits on worker stdin EOF")
                .hasSize(1));
        ProcessHandle.of(fixturePid()).ifPresent(handle -> {
            try {
                handle.onExit().get(10, TimeUnit.SECONDS);
            } catch (Exception ignored) {
                // The fixture records mcp.exit just before it exits.
                // フィクスチャーは終了直前に mcp.exit を記録する。
            }
        });
        assertThat(ProcessHandle.of(fixturePid()).map(
                ProcessHandle::isAlive).orElse(false)).isFalse();
        // A 202 only admits the prompt; the MCP refresh/acquire runs later
        // in the turn's declarations. Require the recovery acquire itself
        // to be refused by the dead generation before reading the identity,
        // or a fast assertion would only observe the pre-crash state.
        // 202 はプロンプトを受け入れたことだけを示し、MCP の更新・取得はターンの宣言処理で後から行う。
        // 識別情報を読む前に、元の世代が失われたために復旧用の取得自体が拒否されたことを確認する。
        // 早く読みすぎると異常終了前の状態が見える。
        assertThat(harnessRequest("GET", "/session/" + session.id()
                + "/status", null, session.clientId(), 200)
                .path("recoveryBlocked").asBoolean()).isFalse();
        int wireBefore = wireSequence.get();
        HttpResponse<String> recovery = promptRaw(session,
                "FG12C_RECOVER_IDLE");
        assertThat(recovery.statusCode()).isIn(202, 409, 503);
        if (recovery.statusCode() == 202) {
            assertThat(json.readTree(recovery.body()).path("promptId")
                    .asText()).isNotBlank();
            waitFor(() -> {
                assertThat(wire.stream()
                        .filter(entry -> ((Number) entry.get("seq"))
                                .intValue() > wireBefore)
                        .anyMatch(this::deadAcquireRefused))
                        .as("the recovery acquire must be refused by the "
                                + "dead generation")
                        .isTrue();
                assertThat(harnessRequest("GET", "/session/" + session.id()
                        + "/status", null, session.clientId(), 200)
                        .path("hasActivePrompt").asBoolean()).isFalse();
            });
        } else {
            JsonNode refused = json.readTree(recovery.body());
            String code = refused.path("error").asText(
                    refused.path("code").asText());
            assertThat(code).as("a refusal must name the recovery failure")
                    .isIn("hosted_mcp_recovery_required",
                            "hosted_turn_recovery_required");
        }
        JsonNode after = configuration(session.id());
        assertThat(after.path("run").path("runtime"))
                .as("the replacement keeps the original generation")
                .isEqualTo(identity);
        assertThat(after.path("run").path("state").asText())
                .isEqualTo("settled");
        assertThat(fixtureEvents("mcp.start"))
                .as("no fresh Runtime generation starts a second server")
                .hasSize(1);
    }

    // 【補足】parking: アイドル時間 10 分で MCP 接続の保留を有効にしたケース。セッションが一時停止
    // （ma_session_head.state=SEALED）しても stdio サーバーは動き続け、ストレージの保持（storageHolders=1）も残る。
    // 再オープンしてプロンプトを送ると、mcp-discover はするが configure はせず、元の接続をそのまま再利用する。
    @Test
    @Timeout(600)
    void parkedSessionReopensOnItsOriginalConnectionOnMySql() throws Exception {
        SessionRef session = createSession();
        baseline(session);
        awaitSealed(session);
        assertThat(fixtureEvents("mcp.exit"))
                .as("suspension keeps the stdio server running").isEmpty();
        assertThat(controls("mcp-release")).isEmpty();
        assertThat(storageHolders(session))
                .as("the parked owner keeps its storage membership").isEqualTo(1);

        SessionRef reopened = load(session, null, 0);
        assertThat(promptRaw(reopened, "PARKING_REOPEN").statusCode()).isEqualTo(202);
        awaitSealed(session);
        assertThat(controls("mcp-discover")).isNotEmpty();
        assertThat(controls("mcp-configure"))
                .as("the reopen reuses the parked connection").isEmpty();
        assertThat(fixtureEvents("mcp.start")).hasSize(1);
        assertThat(configurations(session.id())).singleElement()
                .satisfies(row -> assertThat(row.path("releaseState").asText())
                        .isEqualTo("active"));
    }

    // 【補足】parking: アイドル時間 1 秒のケース。保留中の接続は Broker のアイドル回収で閉じられ
    // （stdio サーバー終了、ストレージ保持の返却）、Harness からの mcp-release は送られない。
    // DB の設定行は active のまま残り、再オープン時に新しい接続（2 つ目の mcp.start）で置き換えられ、
    // 古い行は released、新しい行 1 つだけが active になる。
    @Test
    @Timeout(600)
    void idleReclamationClosesAParkedConnectionForAReplacementOnMySql()
            throws Exception {
        SessionRef session = createSession();
        baseline(session);
        waitFor(() -> assertThat(fixtureEvents("mcp.exit"))
                .as("idle reclamation closes the stdio server").hasSize(1));
        waitFor(() -> assertThat(storageHolders(session))
                .as("reclamation hands the storage membership back").isZero());
        assertThat(controls("mcp-release"))
                .as("the Broker reclaimed it, not a Harness drain").isEmpty();
        assertThat(configuration(session.id()).path("releaseState").asText())
                .as("reclamation leaves the journal row for the next load")
                .isEqualTo("active");
        assertThat(runtimeState(session)).anySatisfy(row -> assertThat(
                row.get("session_state")).isEqualTo("READY"));
        String parked = configuration(session.id()).path("configurationId").asText();

        SessionRef reopened = load(session, null, 0);
        assertThat(promptRaw(reopened, "PARKING_REPLACE").statusCode()).isEqualTo(202);
        waitFor(() -> assertThat(fixtureEvents("mcp.start"))
                .as("the reopen replaces the reclaimed connection").hasSize(2));
        waitFor(() -> {
            List<JsonNode> rows = configurations(session.id());
            assertThat(rows).filteredOn(row -> parked.equals(
                    row.path("configurationId").asText())).singleElement()
                    .satisfies(row -> assertThat(row.path("releaseState").asText())
                            .isEqualTo("released"));
            assertThat(rows).filteredOn(row -> "active".equals(
                    row.path("releaseState").asText())).hasSize(1);
        });
    }

    // 【補足】parking: 保留中にワーカーを強制終了するケース。再オープン後のプロンプトでの再取得は
    // 死んだ世代として拒否され、設定行は元の世代のまま、MCP サーバーも新しく起動しない（復旧が必要な状態に留まる）。
    @Test
    @Timeout(600)
    void workerKillWhileParkedNeverMintsAFreshOwnerOnMySql() throws Exception {
        SessionRef session = createSession();
        baseline(session);
        JsonNode identity = configuration(session.id()).path("run").path("runtime");
        awaitSealed(session);
        assertThat(fixtureEvents("mcp.exit"))
                .as("the owner is parked when its worker dies").isEmpty();
        kill(awaitWorkerPid());
        waitFor(() -> assertThat(fixtureEvents("mcp.exit")).hasSize(1));

        SessionRef reopened = load(session, null, 0);
        int wireBefore = wireSequence.get();
        HttpResponse<String> recovery = promptRaw(reopened, "PARKING_WORKER_LOST");
        assertThat(recovery.statusCode()).isIn(202, 409, 503);
        if (recovery.statusCode() == 202) {
            waitFor(() -> assertThat(wire.stream()
                    .filter(entry -> ((Number) entry.get("seq")).intValue() > wireBefore)
                    .anyMatch(this::deadAcquireRefused))
                    .as("the dead generation refuses the recovery acquire").isTrue());
        }
        assertThat(configuration(session.id()).path("run").path("runtime"))
                .as("the parked row keeps the original generation").isEqualTo(identity);
        assertThat(fixtureEvents("mcp.start"))
                .as("no fresh Runtime generation starts a second server").hasSize(1);
    }

    // 【補足】セッションがアイドルで一時停止（ma_session_head.state = SEALED）されるまで待つ。
    private void awaitSealed(SessionRef session) {
        waitFor(() -> assertThat(jdbc.queryForObject("SELECT state FROM ma_session_head"
                + " WHERE tenant_id = ? AND session_id = ?", String.class, tenant,
                session.id())).isEqualTo("SEALED"));
    }

    // 【補足】FG12c: 操作の実行中（ext://hold で停止中）にワーカーを強制終了するケース。
    // 結果は誰にも分からないので、操作は outcome_unknown / recovery_blocked で記録され、
    // 副作用（mcp.effect）は記録されず、invoke の再送も新しい MCP サーバー起動もないことを確認する。
    @Test
    @Timeout(600)
    void workerKillDuringOperationSettlesOutcomeUnknownOnMySql()
            throws Exception {
        SessionRef session = createSession();
        baseline(session);
        String operation = uuid();
        Future<JsonNode> pending = caseExecutor.submit(
                () -> privateRequest("POST", "/session/" + session.id()
                        + "/mcp/operations", Map.of("operationId", operation,
                        "serverId", "fixture", "request", Map.of("kind",
                                "resource_read", "uri", "ext://hold")),
                        session, 202));
        waitFor(() -> assertThat(fixtureEvents("mcp.hold")).hasSize(1));
        kill(awaitWorkerPid());
        waitFor(() -> assertThat(fixtureEvents("mcp.exit")).hasSize(1));
        waitFor(() -> assertThat(operations(session.id()).getLast()
                .path("run").path("execution").asText())
                .isEqualTo("outcome_unknown"));
        assertThat(operations(session.id()).getLast().path("run").path("state")
                .asText()).isEqualTo("recovery_blocked");
        assertThat(effects("resource_read")).doesNotContain("ext://hold");
        assertThat(controls("mcp-invoke")).hasSize(1);
        assertThat(fixtureEvents("mcp.start")).hasSize(1);
        pending.cancel(true);
    }

    // 【補足】FG12c: 操作の実行中に stdio MCP サーバー自体を強制終了するケース。検証の観点は
    // ワーカー強制終了のケースと同じ（勝手に settled にしない・再送しない・再起動しない）。
    @Test
    @Timeout(600)
    void stdioKillDuringRequestSettlesOutcomeUnknownOnMySql() throws Exception {
        SessionRef session = createSession();
        baseline(session);
        String operation = uuid();
        Future<JsonNode> pending = caseExecutor.submit(
                () -> privateRequest("POST", "/session/" + session.id()
                        + "/mcp/operations", Map.of("operationId", operation,
                        "serverId", "fixture", "request", Map.of("kind",
                                "resource_read", "uri", "ext://hold")),
                        session, 202));
        waitFor(() -> assertThat(fixtureEvents("mcp.hold")).hasSize(1));
        kill(fixturePid());
        waitFor(() -> assertThat(operations(session.id()).getLast()
                .path("run").path("execution").asText())
                .isEqualTo("outcome_unknown"));
        assertThat(operations(session.id()).getLast().path("run").path("state")
                .asText()).isEqualTo("recovery_blocked");
        assertThat(effects("resource_read")).doesNotContain("ext://hold");
        assertThat(controls("mcp-invoke")).hasSize(1);
        assertThat(fixtureEvents("mcp.start")).hasSize(1);
        pending.cancel(true);
    }

    // FG12d (issue #14447): a tool result is unknown, so detach must refuse
    // before it releases anything. The Session stays attached and the
    // operation stays recovery_blocked; a later generation owns the only
    // conclusive answer for its original id.
    // FG12d（#14447）。ツール結果が不明なら、切り離しは何かを解放する前に拒否する。Session は接続され
    // たままで、操作は recovery_blocked のままになる。元の ID に対する決定的な結果を保持するのは後の
    // 世代だけである。
    @Test
    @Timeout(600)
    void detachRefusedWhileToolResultUnknownOnMySql() throws Exception {
        SessionRef session = createSession();
        baseline(session);
        String operation = uuid();
        Future<JsonNode> pending = caseExecutor.submit(
                () -> privateRequest("POST", "/session/" + session.id()
                        + "/mcp/operations", Map.of("operationId", operation,
                        "serverId", "fixture", "request", Map.of("kind",
                                "resource_read", "uri", "ext://hold")),
                        session, 202));
        waitFor(() -> assertThat(fixtureEvents("mcp.hold")).hasSize(1));
        kill(fixturePid());
        waitFor(() -> assertThat(operations(session.id()).getLast()
                .path("run").path("execution").asText())
                .isEqualTo("outcome_unknown"));
        assertThat(operations(session.id()).getLast().path("run").path("state")
                .asText()).isEqualTo("recovery_blocked");
        HttpResponse<String> detach = rawRequest("POST",
                "/session/" + session.id() + "/detach", "{}",
                session.clientId());
        assertThat(detach.statusCode()).as("detach: %s", detach.body())
                .isIn(409, 503);
        JsonNode refusal = json.readTree(detach.body());
        assertThat(refusal.path("error").asText(
                refusal.path("code").asText()))
                .isIn("hosted_turn_active", "managed_session_close_failed",
                        "hosted_mcp_recovery_required");
        assertThat(controls("mcp-release")).isEmpty();
        assertThat(operations(session.id()).getLast().path("run").path("execution")
                .asText()).isEqualTo("outcome_unknown");
        pending.cancel(true);
    }

    // 【補足】最初に起動した stdio MCP サーバーの PID（フィクスチャーが mcp.start に記録したもの）。
    private long fixturePid() {
        return fixtureEvents("mcp.start").getFirst().path("pid").asLong();
    }

    // 【補足】Broker の状態ディレクトリにある *.json（ワーカーの登録情報）から、生きているワーカーの PID を探す。
    private long workerPid() throws IOException {
        try (var files = Files.list(temporary.resolve("broker"))) {
            for (Path file : files.filter(path -> path.getFileName()
                    .toString().endsWith(".json")).toList()) {
                long pid = json.readTree(Files.readString(file))
                        .path("pid").asLong();
                if (pid > 0 && ProcessHandle.of(pid)
                        .map(ProcessHandle::isAlive).orElse(false)) {
                    return pid;
                }
            }
        }
        throw new AssertionError("No durable Runtime worker registered");
    }

    private long awaitWorkerPid() {
        java.util.concurrent.atomic.AtomicLong pid =
                new java.util.concurrent.atomic.AtomicLong();
        await().atMost(Duration.ofSeconds(30)).ignoreExceptions()
                .untilAsserted(() -> pid.set(workerPid()));
        return pid.get();
    }

    private void kill(long pid) throws Exception {
        ProcessHandle handle = ProcessHandle.of(pid)
                .orElseThrow(() -> new AssertionError("pid " + pid));
        handle.destroyForcibly();
        handle.onExit().get(10, TimeUnit.SECONDS);
    }

    // 【補足】Harness プロセスを強制終了し、その Harness（writer_id = 旧 bootId）が持っていた書き込みリースを
    // DB 上で失効させる。後継の Harness がリースの自然失効（WRITER_LEASE_MS）を待たずに引き継げるようにするため。
    private void killHarness() throws Exception {
        Process dead = harness;
        String deadWriter = bootId;
        dead.destroyForcibly();
        assertThat(dead.waitFor(10, TimeUnit.SECONDS))
                .as("the Harness must die before the replacement starts")
                .isTrue();
        // A killed Harness cannot release its writer lease. Expiring the
        // leases it held stands in for waiting them out, so the replacement
        // can take over the dead writer at once; scoping the update to that
        // writer leaves any other writer's lease alone.
        // 強制終了した Harness は書き込みリースを解放できない。実際に失効を待つ代わりに、その Harness
        // が保持していたリースだけを期限切れにして、後継が直ちに引き継げるようにする。
        // 更新対象を当該書き込み側に限定して、他のリースを保つ。
        int expired = jdbc.update("UPDATE ma_session_head SET"
                + " writer_lease_until = " + ManagedSchemaTime.SQL_NOW
                + " + -1000 WHERE tenant_id = ? AND writer_id = ? AND"
                + " writer_lease_until IS NOT NULL", tenant, deadWriter);
        assertThat(expired).as("the dead writer held a lease to expire")
                .isPositive();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_head"
                + " WHERE tenant_id = ? AND writer_id = ? AND"
                + " writer_lease_until > " + ManagedSchemaTime.SQL_NOW,
                Integer.class, tenant, deadWriter))
                .as("the dead writer's leases have lapsed")
                .isZero();
    }

    // 【補足】以下は Broker プロキシへの障害注入を設定・解除する補助メソッド群（実際の判定は relay() 内）。
    // refuseNextControl: 指定 kind の次の制御要求を 1 回だけ拒否する。
    private void refuseNextControl(String kind) {
        refuseNextKind = kind;
        refuseArmed.set(true);
    }

    // 【補足】指定 kind の次の制御要求を、上流へ転送する前に止める。releaseControl() で流す。
    private void holdNextControl(String kind) {
        controlHoldKind = kind;
        controlHold = new CountDownLatch(1);
    }

    private void releaseControl() {
        CountDownLatch latch = controlHold;
        controlHold = null;
        controlHoldKind = null;
        if (latch != null) {
            latch.countDown();
        }
    }

    // A release dispatch answers `running`; only the later `mcp-status`
    // lookup is conclusive. Parking that answer inside the proxy separates
    // "the Broker settled it" from "the Harness received it", which is what
    // proves `released` cannot be committed before it.
    // 解放ディスパッチが返す running は途中の状態で、後の mcp-status の照会が最終結果を返す。
    // この応答をプロキシ内に保留して、Broker が確定した時点と Harness が受信した時点を区別し、
    // 受信まで released をコミットできないことを確認する。
    private void holdSettledReply(String kind, String targetOperationId) {
        replyHoldKind = kind;
        replyHoldTarget = targetOperationId;
        replyParked = new CountDownLatch(1);
        replyHold = new CountDownLatch(1);
    }

    // invoke() commits `intent`, acquires the owner and only then commits
    // `dispatch_started`. Parking the first acquire that arrives while the
    // durable record is still `intent` opens the pre-dispatch window without
    // seeding a row; later acquires pass, so a cancel that needs the Broker
    // still reaches it.
    // invoke() は intent をコミットし、所有者を取得してから dispatch_started をコミットする。
    // 永続レコードが intent の間に到着した最初の取得だけを保留して、行を直接作らずディスパッチ前の区間
    // を検査する。後続の取得は通るため、Broker を必要とするキャンセルは到達できる。
    private void holdAcquireAtIntent(SessionRef session, String operationId) {
        acquireHoldSession = session.id();
        acquireHoldOperation = operationId;
        acquireParked = new CountDownLatch(1);
        acquireHold = new CountDownLatch(1);
        acquireArmed.set(true);
    }

    // 【補足】止めていた所有者取得を流し、以降の取得は止めない。
    private void releaseAcquire() {
        acquireArmed.set(false);
        CountDownLatch latch = acquireHold;
        if (latch != null) {
            latch.countDown();
        }
    }

    // 【補足】DB 上の操作レコードが intent 状態か（＝取得を止めるべき瞬間か）を判定する。relay() から呼ばれる。
    private boolean operationAtIntent(String session, String operationId) {
        try {
            return operations(session).stream().anyMatch(record ->
                    operationId.equals(record.path("operationId").asText())
                            && "intent".equals(record.path("run")
                                    .path("execution").asText()));
        } catch (RuntimeException | AssertionError unreadable) {
            // A missing record reads as an empty list, so a throw here is a
            // broken read; keep it for the park assertion's message.
            // レコードがなければ空の一覧になるはずなので、ここでの例外は読み取り失敗である。
            // 保留状態のアサーションに原因を表示できるよう保持する。
            acquireProbeFailure = unreadable;
            return false;
        }
    }

    private void releaseReply() {
        CountDownLatch latch = replyHold;
        replyHold = null;
        replyHoldKind = null;
        replyHoldTarget = null;
        if (latch != null) {
            latch.countDown();
        }
    }

    // 【補足】<evidence>.release ファイルを作り、ext://hold で止まっている MCP 処理を再開させる。
    private String writeRelease() throws IOException {
        Path release = Path.of(evidence + ".release");
        Files.createFile(release);
        return release.toString();
    }

    private Map<String, Object> mcpPin(int revision) {
        return mcpPin("fixture", revision);
    }

    private Map<String, Object> mcpPin(String serverId, int revision) {
        return Map.of("serverId", serverId, "serverRevision", revision,
                "definitionDigest", serverDigest(serverId, revision));
    }

    // 【補足】MCP サーバー定義のダイジェスト。fixture は revision だけ、それ以外（fixture2）は serverId も混ぜる。
    // boot() で mcp.json に書く値と mcpPin() で Harness に渡す値を一致させるための共通関数。
    private String serverDigest(String serverId, int revision) {
        return "fixture".equals(serverId)
                ? DigestUtils.sha256Hex(mcpDigest + revision)
                : DigestUtils.sha256Hex(mcpDigest + serverId + revision);
    }

    // 【補足】FG12d: クローズ時の最初の mcp-release を、Broker へ転送する前にプロキシで拒否（503）するケース。
    // 手順は harnessKillDuringReleaseResumesTheOriginalReleaseOnMySql と同じくライフサイクルを直接駆動し、
    // settle_resources を 503 / 409（hosted_turn_active）の間は再試行する。合格条件:
    //   - mcp-release はちょうど 2 回（503 → 200）で、どちらも同じ ID（<configurationId>:release）
    //   - 拒否された 1 回目の応答には result が無い（＝上流に届いていない）
    //   - 最終的に released になり、configure / invoke は一切送られない
    // ＝転送されなかった要求も「新しい ID で作り直さず、同じ ID で再試行する」ことの確認。
    @Test
    @Timeout(600)
    void firstReleaseRefusedBeforeForwardingResumesUnderTheSameId()
            throws Exception {
        SessionRef session = createSession();
        baseline(session);
        JsonNode configuration = configuration(session.id());
        String configurationId = configuration.path("configurationId")
                .asText();
        String releaseId = configurationId + ":release";
        assertThat(configuration.path("run").path("runtime").isObject())
                .isTrue();
        assertThat(configuration.path("releaseState").asText())
                .isEqualTo("active");
        jdbc.update("UPDATE ma_session SET tool_profile = ? WHERE tenant_id ="
                + " ? AND session_id = ?", PROFILE, tenant, session.id());
        OperationRecord close = admitClose(session);
        String closeId = close.operationId();
        long claimGeneration = close.claimGeneration();
        driveLifecycle(session, closeId, claimGeneration, "effects");
        jdbc.update("UPDATE ma_session_head SET phase = 'DRAINING' WHERE"
                + " tenant_id = ? AND harness_session_id = ? AND"
                + " operation_id = ?", tenant, session.id(), closeId);
        driveLifecycle(session, closeId, claimGeneration,
                "prepare_resources");
        refuseNextControl("mcp-release");
        HttpResponse<String> settled = null;
        for (int attempt = 0; attempt < 60 && settled == null; attempt++) {
            HttpResponse<String> response = rawLifecycle(session, closeId,
                    claimGeneration, "settle_resources");
            if (response.statusCode() == 200) {
                settled = response;
                break;
            }
            JsonNode refusal = json.readTree(response.body());
            String code = refusal.path("error").asText(
                    refusal.path("code").asText());
            if (response.statusCode() == 409
                    && "hosted_turn_active".equals(code)) {
                Thread.sleep(500);
                continue;
            }
            assertThat(response.statusCode())
                    .as("settle: %s", response.body()).isEqualTo(503);
            Thread.sleep(500);
        }
        assertThat(settled).as("settle must complete").isNotNull();
        List<ProxyCall> releases = controls("mcp-release");
        assertThat(releases).hasSize(2);
        assertThat(releases).allMatch(call ->
                releaseId.equals(call.operationId()));
        assertThat(releases.getFirst().status()).isEqualTo(503);
        assertThat(releases.getLast().status()).isEqualTo(200);
        List<Map<String, Object>> releaseWire = wire.stream()
                .filter(entry -> ((Number) entry.get("seq")).intValue()
                        > wireBaseline)
                .filter(entry -> {
                    JsonNode request = (JsonNode) entry.get("request");
                    return request != null
                            && "mcp-release".equals(request.at(
                                    "/operation/kind").asText());
                })
                .toList();
        assertThat(releaseWire).hasSize(2);
        assertThat(releaseWire.getFirst().get("status")).isEqualTo(503);
        assertThat(((JsonNode) releaseWire.getFirst().get("answer"))
                .path("result").isMissingNode()).isTrue();
        assertThat(releaseWire.getLast().get("status")).isEqualTo(200);
        assertThat(releaseWire).allMatch(entry -> {
            JsonNode request = (JsonNode) entry.get("request");
            return releaseId.equals(request.at(
                    "/operation/operationId").asText());
        });
        assertThat(configuration(session.id()).path("releaseState").asText())
                .isEqualTo("released");
        assertThat(controls("mcp-configure")).isEmpty();
        assertThat(controls("mcp-invoke")).isEmpty();
    }

    // FG12d (issue #14447, #14880 item 3): the same refusal with two servers
    // configured. The first configuration's release is refused before it is
    // forwarded; the same-id retry releases it, then the second
    // configuration releases. Both fixture servers must physically exit.
    // FG12d（#14447、#14880 項目 3）。二つのサーバーを設定して同じ拒否を検証する。最初の設定の解放は
    // 転送前に拒否されるが、同じ ID の再試行で解放され、その後に二つ目も解放される。フィクスチャーの両
    // サーバーが実際に終了する必要がある。
    @Test
    @Timeout(600)
    void firstReleaseRefusedWithTwoServersReleasesBothOnMySql()
            throws Exception {
        // 【補足】fixture（rev 1）と fixture2（rev 3）の 2 サーバーでセッションを作り、設定レコードが 2 件できるまで待つ。
        SessionRef session = createSession(List.of(mcpPin(1),
                mcpPin("fixture2", 3)));
        baseline(session, 2);
        List<JsonNode> configurations = configurations(session.id());
        assertThat(configurations).hasSize(2);
        Map<String, String> releaseByServer = new LinkedHashMap<>();
        for (JsonNode configuration : configurations) {
            String serverId = configuration.path("serverId").asText();
            releaseByServer.put(serverId, configuration
                    .path("configurationId").asText() + ":release");
            assertThat(configuration.path("run").path("runtime").isObject())
                    .isTrue();
            assertThat(configuration.path("releaseState").asText())
                    .isEqualTo("active");
        }
        assertThat(releaseByServer)
                .containsOnlyKeys("fixture", "fixture2");
        jdbc.update("UPDATE ma_session SET tool_profile = ? WHERE tenant_id ="
                + " ? AND session_id = ?", PROFILE, tenant, session.id());
        OperationRecord close = admitClose(session);
        String closeId = close.operationId();
        long claimGeneration = close.claimGeneration();
        driveLifecycle(session, closeId, claimGeneration, "effects");
        jdbc.update("UPDATE ma_session_head SET phase = 'DRAINING' WHERE"
                + " tenant_id = ? AND harness_session_id = ? AND"
                + " operation_id = ?", tenant, session.id(), closeId);
        driveLifecycle(session, closeId, claimGeneration,
                "prepare_resources");
        refuseNextControl("mcp-release");
        HttpResponse<String> settled = null;
        for (int attempt = 0; attempt < 60 && settled == null; attempt++) {
            HttpResponse<String> response = rawLifecycle(session, closeId,
                    claimGeneration, "settle_resources");
            if (response.statusCode() == 200) {
                settled = response;
                break;
            }
            JsonNode refusal = json.readTree(response.body());
            String code = refusal.path("error").asText(
                    refusal.path("code").asText());
            if (response.statusCode() == 409
                    && "hosted_turn_active".equals(code)) {
                Thread.sleep(500);
                continue;
            }
            assertThat(response.statusCode())
                    .as("settle: %s", response.body()).isEqualTo(503);
            Thread.sleep(500);
        }
        assertThat(settled).as("settle must complete").isNotNull();
        List<ProxyCall> releases = controls("mcp-release");
        // 【補足】release は計 3 回: 1 回目（拒否 503）と 2 回目（同じ ID の再試行 200）が同じサーバー、
        // 3 回目（200）がもう一方のサーバー。どちらのサーバーが先かは決めず、順序の関係だけを検証する。
        assertThat(releases).hasSize(3);
        assertThat(releases).allMatch(call ->
                releaseByServer.containsValue(call.operationId()));
        assertThat(releases.getFirst().status()).isEqualTo(503);
        assertThat(releases.get(1).status()).isEqualTo(200);
        assertThat(releases.get(2).status()).isEqualTo(200);
        assertThat(releases.getFirst().operationId())
                .isEqualTo(releases.get(1).operationId());
        assertThat(releases.get(2).operationId())
                .isNotEqualTo(releases.getFirst().operationId());
        List<Map<String, Object>> releaseWire = wire.stream()
                .filter(entry -> ((Number) entry.get("seq")).intValue()
                        > wireBaseline)
                .filter(entry -> {
                    JsonNode request = (JsonNode) entry.get("request");
                    return request != null
                            && "mcp-release".equals(request.at(
                                    "/operation/kind").asText());
                })
                .toList();
        assertThat(releaseWire).hasSize(3);
        assertThat(releaseWire.get(0).get("status")).isEqualTo(503);
        assertThat(((JsonNode) releaseWire.get(0).get("answer"))
                .path("result").isMissingNode()).isTrue();
        assertThat(releaseWire.get(1).get("status")).isEqualTo(200);
        assertThat(releaseWire.get(2).get("status")).isEqualTo(200);
        assertThat(releaseWire).allMatch(entry -> releaseByServer
                .containsValue(((JsonNode) entry.get("request"))
                        .at("/operation/operationId").asText()));
        String firstServer = releaseServer(releaseWire.get(0));
        assertThat(releaseServer(releaseWire.get(1))).isEqualTo(firstServer);
        String secondServer = releaseServer(releaseWire.get(2));
        assertThat(secondServer).isNotEqualTo(firstServer);
        assertThat(Set.of(firstServer, secondServer))
                .containsExactlyInAnyOrder("fixture", "fixture2");
        assertThat(configurations(session.id())).allSatisfy(configuration ->
                assertThat(configuration.path("releaseState").asText())
                        .isEqualTo("released"));
        assertThat(controls("mcp-configure")).isEmpty();
        assertThat(controls("mcp-invoke")).isEmpty();
        assertThat(fixtureEvents("mcp.start")).hasSize(2);
        assertThat(fixtureEvents("mcp.exit")).hasSize(2);
        assertThat(fixtureEvents("mcp.start")).extracting(event ->
                event.path("revision").asInt())
                .containsExactlyInAnyOrder(1, 3);
    }

    // 【補足】wire の 1 件（mcp-release 要求）から、対象 MCP サーバーの serverId を取り出す。
    private static String releaseServer(Map<String, Object> entry) {
        return ((JsonNode) entry.get("request")).at("/operation/serverId")
                .asText();
    }

    // FG12d (issue #14447, #14880 item 2): a cancel that lands before the raw
    // operation is dispatched. The proxy parks invoke()'s owner acquire, so
    // the durable record is still `intent` when the cancel arrives through
    // the supported Harness route. The cancel proves the operation never
    // started; the resumed invoke and a same-id retry read that proof, and
    // nothing after the parked acquire reaches the Broker as an MCP control.
    // FG12d（#14447、#14880 項目 2）。元の操作をディスパッチする前のキャンセル。プロキシが invoke()
    // による所有者取得を保留し、サポートされる Harness ルートからキャンセルが届いた時点で永続レコード
    // を intent に保つ。キャンセルによって操作が未開始だったことが確定する。再開した invoke と同一 ID
    // の再試行はその証跡を読み、保留した取得より後に MCP 制御要求が Broker に届くことはない。
    @Test
    @Timeout(600)
    void cancelBeforeDispatchIsNotStartedProvenOnMySql() throws Exception {
        SessionRef session = createSession();
        baseline(session);
        String operation = uuid();
        String invoke = json.writeValueAsString(Map.of("operationId",
                operation, "serverId", "fixture", "request", Map.of("kind",
                        "resource_read", "uri", "ext://proof")));
        // 【補足】流れ: (1) 所有者取得を intent 状態で止める → (2) invoke を別スレッドで投げ、止まったことを確認
        // → (3) キャンセルを送ると、Broker に問い合わせずに not_started_proven（未開始が証明済み）で確定する
        // → (4) 取得を流すと、再開した invoke は証明を読んで managed_mcp_cancelled を返す
        // → (5) 同じ ID の再送や状態照会も同じ結果。止めた取得より後に MCP 制御要求は 1 件も Broker に届かない。
        holdAcquireAtIntent(session, operation);
        Future<HttpResponse<String>> pending = caseExecutor.submit(
                () -> rawRequest("POST", "/session/" + session.id()
                        + "/mcp/operations", invoke, session.clientId()));
        assertThat(acquireParked.await(60, TimeUnit.SECONDS))
                .as("the owner acquire after the intent commit is parked"
                        + " (last record read failure: %s)",
                        acquireProbeFailure)
                .isTrue();
        JsonNode intent = operations(session.id()).getLast();
        assertThat(intent.path("operationId").asText()).isEqualTo(operation);
        assertThat(intent.path("run").path("execution").asText())
                .isEqualTo("intent");
        assertThat(intent.path("cancelRequested").asBoolean()).isFalse();
        assertThat(pending.isDone())
                .as("the invoke waits on the parked acquire").isFalse();

        JsonNode cancelled = privateRequest("POST", "/session/" + session.id()
                + "/mcp/operations/" + operation + "/cancel", Map.of(),
                session, 202);
        assertThat(cancelled.path("state").asText()).isEqualTo("settled");
        assertThat(cancelled.path("error").path("code").asText())
                .isEqualTo("managed_mcp_cancelled");
        JsonNode proven = operations(session.id()).getLast();
        assertThat(proven.path("run").path("state").asText())
                .isEqualTo("cancelled");
        assertThat(proven.path("run").path("execution").asText())
                .isEqualTo("not_started_proven");
        assertThat(proven.path("cancelRequested").asBoolean()).isTrue();
        assertThat(proven.path("resultRef").isNull()).isTrue();
        assertThat(pending.isDone())
                .as("the cancel did not need the parked acquire").isFalse();

        releaseAcquire();
        HttpResponse<String> resumed = pending.get(60, TimeUnit.SECONDS);
        assertThat(resumed.statusCode()).as(resumed.body()).isEqualTo(202);
        JsonNode resumedView = json.readTree(resumed.body());
        assertThat(resumedView.path("state").asText()).isEqualTo("settled");
        assertThat(resumedView.path("error").path("code").asText())
                .as("the resumed invoke reads the proof, not the Runtime")
                .isEqualTo("managed_mcp_cancelled");
        HttpResponse<String> retried = rawRequest("POST", "/session/"
                + session.id() + "/mcp/operations", invoke,
                session.clientId());
        assertThat(retried.statusCode()).as(retried.body()).isEqualTo(202);
        assertThat(json.readTree(retried.body()).path("error").path("code")
                .asText()).isEqualTo("managed_mcp_cancelled");
        HttpResponse<String> status = rawStatus(session, operation);
        assertThat(status.statusCode()).as(status.body()).isEqualTo(200);
        assertThat(json.readTree(status.body()).path("error").path("code")
                .asText()).isEqualTo("managed_mcp_cancelled");

        JsonNode settled = operations(session.id()).getLast();
        assertThat(settled.path("run").path("state").asText())
                .isEqualTo("cancelled");
        assertThat(settled.path("run").path("execution").asText())
                .isEqualTo("not_started_proven");
        assertThat(settled.path("resultRef").isNull()).isTrue();
        int parkedSeq = acquireParkedSeq;
        assertThat(proxyCalls).filteredOn(call -> call.seq() == parkedSeq)
                .singleElement()
                .satisfies(call -> assertThat(call.status()).isEqualTo(200));
        assertThat(proxyCalls.stream().filter(call -> call.seq() > parkedSeq)
                .filter(call -> call.kind() != null).toList())
                .as("no MCP control reaches the Broker after the parked"
                        + " acquire")
                .isEmpty();
        assertThat(controls("mcp-invoke")).isEmpty();
        assertThat(controls("mcp-cancel"))
                .as("an undispatched operation needs no native cancel")
                .isEmpty();
        assertThat(effects("resource_read")).isEmpty();
        assertThat(fixtureEvents("mcp.start"))
                .as("baseline rev 1 only").hasSize(1);
    }

    // FG12d R1-1 (issue #14447, #14880 item 3): the owner release of a
    // lifecycle v2 close is refused before it reaches the Broker, after every
    // configuration is `drained`; then Spring, and with it the embedded
    // Broker, is replaced. The new Broker holds no local context for the
    // Session, so the Harness's retry lands on the persisted-Session release
    // path. Detach must recover with that one owner release: no acquire and
    // no MCP control, and the storage holder clears.
    // FG12d R1-1（#14447、#14880 項目 3）。すべての設定が drained に達してから、ライフサイクル v2
    // のクローズに伴う所有者解放を Broker の手前で拒否し、Spring と組み込み Broker を置き換える。
    // 新 Broker は Session のローカルコンテキストを持たないため、Harness の再試行は永続化済み Session
    // の解放経路へ進む。その一回の所有者解放で切り離しが復旧し、再取得も MCP 制御要求もなくストレージ
    // の保持が解消されることを確認する。
    @Test
    @Timeout(600)
    void ownerReleaseRefusedThenSpringRestartReleasesTheHolderOnMySql()
            throws Exception {
        SessionRef session = createSession();
        baseline(session);
        jdbc.update("UPDATE ma_session SET tool_profile = ? WHERE tenant_id ="
                + " ? AND session_id = ?", PROFILE, tenant, session.id());
        OperationRecord close = admitClose(session);
        String closeId = close.operationId();
        long claimGeneration = close.claimGeneration();
        driveLifecycle(session, closeId, claimGeneration, "effects");
        jdbc.update("UPDATE ma_session_head SET phase = 'DRAINING' WHERE"
                + " tenant_id = ? AND harness_session_id = ? AND"
                + " operation_id = ?", tenant, session.id(), closeId);
        driveLifecycle(session, closeId, claimGeneration,
                "prepare_resources");

        // 【補足】所有者解放（POST ...:release）を 1 回だけ拒否する。MCP 設定のドレインは済んで drained になるが、
        // 所有者が解放されないので、ストレージの保持（storageHolders=1）とランタイムセッション（READY）は残る。
        refuseNextOwnerRelease();
        HttpResponse<String> refused = rawLifecycle(session, closeId,
                claimGeneration, "settle_resources");
        assertThat(refused.statusCode()).as(refused.body()).isEqualTo(503);
        assertThat(json.readTree(refused.body()).path("code").asText())
                .isEqualTo("workspace_lifecycle_resources_unsettled");
        assertThat(ownerReleaseCalls()).extracting(ProxyCall::status)
                .as("the only owner release is refused before forwarding")
                .containsExactly(503);
        assertThat(configuration(session.id()).path("releaseState").asText())
                .as("the drain receipt is committed before the owner release")
                .isEqualTo("drained");
        assertThat(storageHolders(session))
                .as("the refused release keeps the storage holder")
                .isEqualTo(1);
        List<Map<String, Object>> runtimeBefore = runtimeState(session);
        assertThat(runtimeBefore).extracting(row -> row.get("session_state"))
                .containsExactly("READY");

        // 【補足】Spring（＝組み込み Broker）を再起動する。restartSeq 以降の通信だけを後で検査する。
        restartSpring();
        int restartSeq = proxySequence.get();
        assertThat(runtimeState(session))
                .as("the restart settles nothing on its own")
                .isEqualTo(runtimeBefore);
        assertThat(storageHolders(session)).isEqualTo(1);

        // The writer lease outlasts the restart, so the first attempt
        // normally settles. If the Harness's writer is still inactive, the
        // route answers unsettled; only that and hosted_turn_active are
        // retried, and the exact wire assertion below still holds for any
        // such attempt.
        // 書き込みリースが再起動中も有効なため、通常は最初の試行で確定する。Harness の書き込み側がまだ
        // 有効でなければ、ルートは unsettled を返す。再試行するのはこの結果と hosted_turn_active
        // だけであり、各試行も後続の厳密な通信内容の検査を満たす。
        HttpResponse<String> settled = null;
        for (int attempt = 0; attempt < 30 && settled == null; attempt++) {
            HttpResponse<String> response = rawLifecycle(session, closeId,
                    claimGeneration, "settle_resources");
            if (response.statusCode() == 200) {
                settled = response;
                break;
            }
            String code = json.readTree(response.body()).path("code")
                    .asText();
            assertThat(code).as("settle: %s", response.body())
                    .isIn("workspace_lifecycle_resources_unsettled",
                            "hosted_turn_active");
            Thread.sleep(1_000);
        }
        assertThat(settled).as("detach recovers after the Spring restart")
                .isNotNull();
        assertThat(proxyCalls.stream()
                .filter(call -> call.seq() > restartSeq).toList())
                .as("after the restart the Harness resends only the owner"
                        + " release: no acquire and no MCP control")
                .singleElement()
                .satisfies(call -> {
                    assertThat(call.path()).endsWith(":release");
                    assertThat(call.kind()).isNull();
                    assertThat(call.status()).isEqualTo(200);
                });
        assertThat(ownerReleaseCalls()).extracting(ProxyCall::status)
                .containsExactly(503, 200);
        assertThat(storageHolders(session))
                .as("the replaced Broker releases the original owner")
                .isZero();
        assertThat(configuration(session.id()).path("releaseState").asText())
                .isEqualTo("released");
        assertThat(runtimeState(session)).extracting(
                row -> row.get("session_state")).containsExactly("RELEASED");
        assertThat(controls("mcp-configure")).isEmpty();
        assertThat(controls("mcp-invoke")).isEmpty();
        assertThat(controls("mcp-release"))
                .as("the release was dispatched once, before the restart")
                .hasSize(1);
        assertThat(fixtureEvents("mcp.start")).hasSize(1);
        assertThat(fixtureEvents("mcp.exit")).hasSize(1);
    }

    // FG12d (issue #15750): lifecycle-v2 close meets a stopped worker. The
    // configuration drains while the worker is alive; the worker then dies
    // before the owner release. The Harness settle refuses, the coordinator's
    // MCP recovery arm retires the binding through the original worker's
    // stop proof — the drain receipt persisted before its rows are released
    // — and the retried settle completes. No exchange with the dead process
    // and no replacement worker.
    // FG12d（#15750）。ライフサイクル v2 のクローズで停止済みワーカーを扱う。設定のドレインが稼働中の
    // ワーカーで完了し、所有者解放の前にワーカーが停止する。Harness での確定は拒否されるが、
    // コーディネーターの MCP 復旧分岐が元のワーカーの停止証明に基づきバインディングを廃止し、
    // 確定の再試行が完了する。行の解放前にドレインの受領記録を永続化する。停止したプロセスとやり取りせ
    // ず、後継ワーカーも使わない。
    @Test
    @Timeout(600)
    void closeWithStoppedWorkerReleasesThroughTheStopProofOnMySql()
            throws Exception {
        SessionRef session = createSession();
        baseline(session);
        jdbc.update("UPDATE ma_session SET tool_profile = ? WHERE tenant_id ="
                + " ? AND session_id = ?", PROFILE, tenant, session.id());
        OperationRecord close = admitClose(session);
        String closeId = close.operationId();
        long claimGeneration = close.claimGeneration();
        driveLifecycle(session, closeId, claimGeneration, "effects");
        jdbc.update("UPDATE ma_session_head SET phase = 'DRAINING' WHERE"
                + " tenant_id = ? AND harness_session_id = ? AND"
                + " operation_id = ?", tenant, session.id(), closeId);
        driveLifecycle(session, closeId, claimGeneration,
                "prepare_resources");

        refuseNextOwnerRelease();
        HttpResponse<String> refused = rawLifecycle(session, closeId,
                claimGeneration, "settle_resources");
        assertThat(refused.statusCode()).as(refused.body()).isEqualTo(503);
        assertThat(json.readTree(refused.body()).path("code").asText())
                .isEqualTo("workspace_lifecycle_resources_unsettled");
        assertThat(configuration(session.id()).path("releaseState").asText())
                .as("the configuration drains while the worker is alive")
                .isEqualTo("drained");
        assertThat(controls("mcp-release")).hasSize(1);
        assertThat(fixtureEvents("mcp.exit")).hasSize(1);
        assertThat(runtimeState(session)).extracting(
                row -> row.get("session_state")).containsExactly("READY");

        // 【補足】ドレイン完了後・所有者解放前にワーカーを強制終了する。
        long worker = awaitWorkerPid();
        kill(worker);
        assertThat(ProcessHandle.of(worker)
                .map(ProcessHandle::isAlive).orElse(false)).isFalse();
        int killSeq = proxySequence.get();

        // The Harness settle cannot release a dead worker's owner: the
        // in-memory join is unusable and the saved-session arm needs the
        // coordinator's stop-proof recovery first.
        // 停止済みワーカーの所有権は Harness の確定処理では解放できない。メモリ内の関連情報は使えず、
        // 保存済み Session の経路には先にコーディネーターによる停止証明に基づく復旧が必要である。
        HttpResponse<String> blocked = rawLifecycle(session, closeId,
                claimGeneration, "settle_resources");
        assertThat(blocked.statusCode()).as(blocked.body()).isEqualTo(503);
        assertThat(json.readTree(blocked.body()).path("code").asText())
                .as("settle: %s", blocked.body())
                .isIn("workspace_lifecycle_resources_unsettled",
                        "workspace_close_identity_unverified");

        // The coordinator's MCP recovery arm (SessionLifecycleCoordinator's
        // recoverStoppedWorkspaceResources on a HarnessFailure): drain the
        // stopped binding under the same claim. The stop receipt must be
        // persisted before the session rows are released.
        // コーディネーターの MCP 復旧分岐。HarnessFailure 時の SessionLifecycleCoordinator の
        // recoverStoppedWorkspaceResources が同じ取得権のもとで停止済みバインディングをドレインする。
        // Session 行の解放に先立ち、停止の受領記録を永続化する必要がある。
        spring.getBean(EmbeddedRuntimeBroker.class)
                .recoverStoppedWorkspaceResources(tenant, session.id(),
                        new RuntimeLifecycleAuthority(closeId,
                                claimGeneration))
                .toCompletableFuture().get(60, TimeUnit.SECONDS);
        // 【補足】復旧後のバインディング行を確認する: RELEASED になり、drain_receipt_json（停止の受領記録）に
        // 同じ bindingId・世代番号・停止時刻（stoppedAt）が残っていること。
        Map<String, Object> binding = jdbc.queryForMap("SELECT"
                + " CAST(b.binding_id AS CHAR) AS binding_id,"
                + " b.binding_state, b.runtime_generation,"
                + " b.drain_receipt_json FROM ma_runtime_session s JOIN"
                + " ma_runtime_binding b ON s.binding_id = b.binding_id"
                + " WHERE s.tenant_id = ? AND s.harness_session_id = ?",
                tenant, session.id());
        assertThat(binding.get("binding_state"))
                .as("the binding retires on the stop proof, not on loss")
                .isEqualTo("RELEASED");
        assertThat(binding.get("drain_receipt_json"))
                .as("the original worker's stop receipt is persisted")
                .isNotNull();
        JsonNode receipt = json.readTree(
                (String) binding.get("drain_receipt_json"));
        assertThat(receipt.path("bindingId").asText())
                .isEqualTo(binding.get("binding_id"));
        assertThat(receipt.path("generation").asLong())
                .isEqualTo(((Number) binding.get("runtime_generation"))
                        .longValue());
        assertThat(receipt.path("stoppedAt").asText()).isNotBlank();
        assertThat(runtimeState(session)).extracting(
                row -> row.get("session_state")).containsExactly("RELEASED");
        assertThat(storageHolders(session))
                .as("the stop proof releases the storage holder")
                .isZero();

        HttpResponse<String> settled = null;
        for (int attempt = 0; attempt < 30 && settled == null; attempt++) {
            HttpResponse<String> response = rawLifecycle(session, closeId,
                    claimGeneration, "settle_resources");
            if (response.statusCode() == 200) {
                settled = response;
                break;
            }
            String code = json.readTree(response.body()).path("code")
                    .asText();
            assertThat(code).as("settle: %s", response.body())
                    .isIn("workspace_lifecycle_resources_unsettled",
                            "hosted_turn_active");
            Thread.sleep(1_000);
        }
        assertThat(settled).as("the retried settle completes the close")
                .isNotNull();

        assertThat(proxyCalls.stream()
                .filter(call -> call.seq() > killSeq).toList())
                .as("after the worker dies the close only resends the owner"
                        + " release: no acquire and no MCP control")
                .isNotEmpty()
                .allSatisfy(call -> {
                    assertThat(call.path()).endsWith(":release");
                    assertThat(call.kind()).isNull();
                });
        assertThat(ownerReleaseCalls()).extracting(ProxyCall::status)
                .startsWith(503)
                .endsWith(200);
        assertThat(configuration(session.id()).path("releaseState").asText())
                .isEqualTo("released");
        assertThat(fixtureEvents("mcp.start"))
                .as("no replacement worker starts a second server")
                .hasSize(1);
        assertThat(controls("mcp-release"))
                .as("the only release dispatch happened before the kill")
                .hasSize(1);
    }

    // 【補足】次の所有者解放（パス末尾 :release の POST）を 1 回だけ拒否する（判定は relay() 内）。
    private void refuseNextOwnerRelease() {
        ownerReleaseRefuseArmed.set(true);
    }

    // A whole-Spring restart replaces the embedded Broker. The Broker's close
    // writes nothing, and the durable local provisioner leaves the worker
    // running, so this stands in for a Broker that died between the drain
    // receipt and the owner release.
    // Spring 全体の再起動で組み込み Broker が置き換わる。Broker は終了時に書き込みをせず、
    // 永続ローカルプロビジョナーがワーカーを動かしたままにするため、ドレイン受領記録から所有者解放まで
    // の間に Broker が停止した場合に相当する。
    private void restartSpring() {
        spring.close();
        startSpring();
    }

    // 【補足】所有者解放の要求（POST ...:release）だけを抽出する。MCP 制御の mcp-release とは別物
    // （そちらは本文の operation.kind で判定し、controls("mcp-release") で数える）。
    private List<ProxyCall> ownerReleaseCalls() {
        return proxyCalls.stream().filter(call -> "POST".equals(call.method())
                && call.path().endsWith(":release")).toList();
    }

    // 【補足】現在の世代のランタイムバインディングに紐づき、実行ストレージをまだ保持しているランタイムセッションの数。
    // 0 なら Broker 側で所有者が解放済み。
    private int storageHolders(SessionRef session) {
        return jdbc.queryForObject("SELECT COUNT(*) FROM ma_runtime_session s"
                + " JOIN ma_runtime_binding b ON s.binding_id = b.binding_id"
                + " AND s.runtime_generation = b.runtime_generation"
                + " WHERE s.tenant_id = ? AND b.tenant_id = ? AND"
                + " s.harness_session_id = ? AND"
                + " s.execution_storage_id IS NOT NULL", Integer.class,
                tenant, tenant, session.id());
    }

    // 【補足】セッションに紐づくランタイムセッション行とバインディング行（状態・世代番号）を一覧で返す。
    // READY / RELEASED などの session_state の推移を確認するのに使う。
    private List<Map<String, Object>> runtimeState(SessionRef session) {
        return jdbc.queryForList("SELECT b.binding_id, b.binding_state,"
                + " b.runtime_generation AS binding_generation,"
                + " s.runtime_session_id, s.session_state,"
                + " s.runtime_generation FROM ma_runtime_session s JOIN"
                + " ma_runtime_binding b ON s.binding_id = b.binding_id WHERE"
                + " s.tenant_id = ? AND s.harness_session_id = ?", tenant,
                session.id());
    }

    private void baseline(SessionRef session) throws Exception {
        baseline(session, 1);
    }

    // 【補足】セッションに通常のプロンプトを 1 回流して MCP 設定を作り、期待件数の設定レコードがすべて
    // settled になるまで待つ。最後に現在の通し番号を controlBaseline / wireBaseline に記録し、
    // 以降の controls() や wire の検査からこの準備段階の通信を除外する。
    private void baseline(SessionRef session, int expectedConfigurations)
            throws Exception {
        List<Map<String, Object>> prompt = List.of(
                Map.of("type", "text", "text", "FG12C_BASE"));
        String payload = json.writeValueAsString(prompt);
        harnessRequest("POST", "/session/" + session.id() + "/prompt",
                Map.of("promptId", uuid(), "prompt", prompt, "payloadDigest",
                        "sha256:" + DigestUtils.sha256Hex(payload)),
                session.clientId(), 202);
        waitFor(() -> assertThat(configurations(session.id()))
                .hasSize(expectedConfigurations));
        waitFor(() -> assertThat(harnessRequest("GET", "/session/"
                + session.id() + "/status", null, session.clientId(), 200)
                        .path("hasActivePrompt").asBoolean()).isFalse());
        // The MCP configure settles inside the turn; a lifecycle close that
        // starts before it does answers turn_active/unsettled instead of
        // reaching the release.
        // MCP の設定はターン内で確定する。その前にライフサイクルのクローズを始めると、解放には届かず
        // turn_active または unsettled を返す。
        waitFor(() -> {
            List<JsonNode> records = configurations(session.id());
            assertThat(records).hasSize(expectedConfigurations);
            assertThat(records).allSatisfy(record -> {
                assertThat(record.path("run").path("state").asText())
                        .isEqualTo("settled");
                assertThat(record.path("run").path("execution").asText())
                        .isEqualTo("settled");
            });
        });
        // The baseline's own configure is not part of the case under test;
        // sequence marks avoid clearing a list an in-flight relay is still
        // completing.
        // 基準状態を作るための設定は検査対象から外す。中継中の処理がまだ追記している一覧を消去しない
        // よう、シーケンス上の位置で区別する。
        controlBaseline = proxySequence.get();
        wireBaseline = wireSequence.get();
    }

    private List<JsonNode> configurations(String session) {
        return HostedGateTestSupport.extensionRecords(jdbc, tenant, session,
                "mcp_configuration");
    }

    private JsonNode configuration(String session) {
        List<JsonNode> records = configurations(session);
        assertThat(records).isNotEmpty();
        return records.getLast();
    }

    private List<JsonNode> operations(String session) {
        return HostedGateTestSupport.extensionRecords(jdbc, tenant, session,
                "mcp_operation");
    }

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

    // 【補足】MCP サーバーが実際に行った副作用（mcp.effect）のうち指定種別の値。二重実行なら同じ値が 2 回現れる。
    private List<String> effects(String kind) {
        return fixtureEvents("mcp.effect").stream()
                .filter(event -> kind.equals(event.path("kind").asText()))
                .map(event -> event.path("value").asText()).toList();
    }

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

    // 【補足】baseline 以降に Broker プロキシを通った、指定 kind（mcp-configure 等）の MCP 制御要求。
    private List<ProxyCall> controls(String kind) {
        return proxyCalls.stream().filter(call -> kind.equals(call.kind()))
                .filter(call -> call.seq() > controlBaseline).toList();
    }

    private ProxyCall control(String kind) {
        List<ProxyCall> found = controls(kind);
        assertThat(found).isNotEmpty();
        return found.getLast();
    }

    // 【補足】プロンプトを送ってターンを起こす。ターンの宣言処理で MCP の状態照会・再取得が走るので、
    // 再起動後の復旧処理を促すために使う。202 / 409 / 503 のどれでも可（復旧不可なら拒否されるため）。
    private void triggerTurn(SessionRef session) {
        try {
            assertThat(promptRaw(session, "FG12C_RECOVER").statusCode())
                    .isIn(202, 409, 503);
        } catch (Exception failed) {
            throw new IllegalStateException(failed);
        }
    }

    private HttpResponse<String> promptRaw(SessionRef session, String text)
            throws Exception {
        List<Map<String, Object>> prompt = List.of(
                Map.of("type", "text", "text", text));
        String payload = json.writeValueAsString(prompt);
        Map<String, Object> body = Map.of("promptId", uuid(), "prompt", prompt,
                "payloadDigest", "sha256:" + DigestUtils.sha256Hex(payload));
        return rawRequest("POST", "/session/" + session.id() + "/prompt",
                json.writeValueAsString(body), session.clientId());
    }

    private HttpResponse<String> rawStatus(SessionRef session,
            String operationId) throws Exception {
        return rawRequest("GET", "/session/" + session.id()
                + "/mcp/operations/" + operationId, null, session.clientId());
    }

    // 【補足】wire の 1 件が「死んだ世代への所有者取得（POST ...:acquire）が拒否された応答」かを判定する。
    // 409（世代が無効 / ランタイムセッション未準備）または 503（ワーカープロセスが死んでいる）を拒否とみなす。
    private boolean deadAcquireRefused(Map<String, Object> entry) {
        if (!"POST".equals(entry.get("method"))
                || !String.valueOf(entry.get("path")).endsWith(":acquire")) {
            return false;
        }
        JsonNode answer = (JsonNode) entry.get("answer");
        if (answer == null) {
            return false;
        }
        int status = ((Number) entry.get("status")).intValue();
        String error = answer.path("error").asText();
        return (status == 409
                && ("Runtime generation is no longer live".equals(error)
                        || "Runtime Session is not ready".equals(error)))
                || (status == 503
                        && "Managed Runtime process is not alive."
                                .equals(error));
    }

    // 【補足】baseline 以降の wire から、指定設定 ID を対象にした mcp-status 照会のうち、
    // 200 で settled / outcome_unknown（終端状態）が返った最初の 1 件を探す。無ければ null。
    private Map<String, Object> terminalStatus(String configuration) {
        return wire.stream()
                .filter(entry -> ((Number) entry.get("seq")).intValue()
                        > wireBaseline)
                .filter(entry -> {
                    JsonNode request = (JsonNode) entry.get("request");
                    return request != null
                            && "mcp-status".equals(request.at(
                                    "/operation/kind").asText())
                            && configuration.equals(request.at(
                                    "/operation/targetOperationId").asText());
                })
                .filter(entry -> Integer.valueOf(200)
                        .equals(entry.get("status")))
                .filter(entry -> {
                    JsonNode answer = (JsonNode) entry.get("answer");
                    String state = answer == null ? ""
                            : answer.path("result").path("state").asText();
                    return "settled".equals(state)
                            || "outcome_unknown".equals(state);
                })
                .findFirst().orElse(null);
    }

    // 【補足】制御プレーン側（Java）でライフサイクル v2 の close 操作を受け付け、取得権（claim）を得る。
    // 本来は SessionLifecycleCoordinator が行う処理をテストが直接実行し、Harness の /lifecycle ルートを
    // 1 フェーズずつ駆動できるようにする。turn_active / journal_unverified の間は 0.5 秒ごとに最大 60 回再試行。
    private OperationRecord admitClose(SessionRef session) {
        var transactions = new org.springframework.transaction.support.TransactionTemplate(
                spring.getBean(org.springframework.transaction.PlatformTransactionManager.class));
        String key = "close-" + uuid();
        RuntimeException last = null;
        for (int attempt = 0; attempt < 60; attempt++) {
            try {
                return HostedGateTestSupport.admitAndClaimClose(transactions,
                        store, tenant, session.id(), key, "fg12d-close");
            } catch (RuntimeException failure) {
                last = failure;
                String message = String.valueOf(failure.getMessage());
                if (!message.contains("turn_active")
                        && !message.contains("journal_unverified")) {
                    throw failure;
                }
                try {
                    Thread.sleep(500);
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                    throw failure;
                }
            }
        }
        throw new AssertionError("close admission never became idle", last);
    }

    // 【補足】Harness の POST /session/<id>/lifecycle に送る本文。phase は effects / prepare_resources /
    // settle_resources など。authority（操作 ID と取得世代）が一致しないと Harness は要求を拒否する。
    private Map<String, Object> lifecycleBody(SessionRef session,
            String operationId, long claimGeneration, String phase) {
        return Map.of(
                "protocolVersion", 2,
                "phase", phase,
                "kind", "close",
                "toolProfile", PROFILE,
                "sessionKey", Map.of("tenantId", tenant,
                        "workspaceId", "workspace",
                        "sessionId", session.id()),
                "authority", Map.of("operationId", operationId,
                        "claimGeneration", claimGeneration));
    }

    // 【補足】ライフサイクルの 1 フェーズを実行し、200 を必須とする版。rawLifecycle は応答をそのまま返す版。
    private JsonNode driveLifecycle(SessionRef session, String operationId,
            long claimGeneration, String phase) throws Exception {
        return privateRequest("POST", "/session/" + session.id()
                + "/lifecycle", lifecycleBody(session, operationId,
                claimGeneration, phase), session, 200);
    }

    private HttpResponse<String> rawLifecycle(SessionRef session,
            String operationId, long claimGeneration, String phase)
            throws Exception {
        return rawRequest("POST", "/session/" + session.id() + "/lifecycle",
                json.writeValueAsString(lifecycleBody(session, operationId,
                        claimGeneration, phase)), session.clientId());
    }

    // 【補足】baseline 以降の wire から、指定 kind の MCP 制御要求の本文だけを取り出す。
    private List<JsonNode> controlRequests(String kind) {
        return wire.stream()
                .filter(entry -> ((Number) entry.get("seq")).intValue()
                        > wireBaseline)
                .map(entry -> (JsonNode) entry.get("request"))
                .filter(request -> request != null
                        && kind.equals(request.at("/operation/kind").asText()))
                .toList();
    }

    // 【補足】アサーション失敗時のメッセージ用。非同期要求がもう完了していれば、そのステータスと本文を文字列にする。
    private String earlyBody(Future<HttpResponse<String>> future) {
        if (!future.isDone()) {
            return "";
        }
        try {
            HttpResponse<String> response = future.get();
            return response.statusCode() + " " + response.body();
        } catch (Exception failure) {
            return String.valueOf(failure);
        }
    }

    // 【補足】指定 kind・operationId の制御要求が 200 で返り、（state 指定時は）結果状態が一致する wire 記録が
    // 現れるまで最大 60 秒待って返す。止めていた要求が実際に Broker で処理されたことの確認に使う。
    private Map<String, Object> awaitWireControl(String kind,
            String operationId, String state) {
        AtomicReference<Map<String, Object>> found = new AtomicReference<>();
        await().atMost(Duration.ofSeconds(60)).ignoreExceptions()
                .untilAsserted(() -> {
                    wire.stream()
                            .filter(entry -> ((Number) entry.get("seq"))
                                    .intValue() > wireBaseline)
                            .filter(entry -> {
                                JsonNode request = (JsonNode) entry.get("request");
                                return request != null
                                        && kind.equals(request.at(
                                                "/operation/kind").asText())
                                        && operationId.equals(request.at(
                                                "/operation/operationId")
                                                .asText());
                            })
                            .filter(entry -> Integer.valueOf(200)
                                    .equals(entry.get("status")))
                            .filter(entry -> {
                                if (state == null) {
                                    return true;
                                }
                                JsonNode answer = (JsonNode) entry.get("answer");
                                return answer != null && state.equals(answer
                                        .path("result").path("state").asText());
                            })
                            .findFirst().ifPresent(found::set);
                    assertThat(found.get())
                            .as("%s %s must settle before the replacement",
                                    kind, operationId)
                            .isNotNull();
                });
        return found.get();
    }

    private String uuid() {
        return UUID.randomUUID().toString();
    }

    private record SessionRef(String id, String clientId) {
    }

    // 【補足】Harness に渡す管理型セッションストアの接続情報。writerId に現在の Harness の bootId を使うので、
    // Harness を再起動すると別の書き込み主体として扱われる（killHarness() で旧リースを失効させる理由）。
    private Map<String, Object> storeDescriptor() {
        Map<String, Object> store = new LinkedHashMap<>();
        store.put("baseUrl", "http://127.0.0.1:" + port); // 【補足】Spring（セッションストア API）の URL
        store.put("tenantId", tenant);
        store.put("workspaceId", "workspace");
        store.put("writerId", bootId);
        store.put("leaseDurationMs", WRITER_LEASE_MS);
        return store;
    }

    private SessionRef createSession() throws Exception {
        return createSession(List.of(mcpPin(1)));
    }

    // 【補足】セッション作成: 制御プレーンの DB に作成コマンドを登録して ID を得てから、その ID で Harness に
    // POST /session し、指定の MCP サーバー（pins）とセッションストア情報を渡して開く。
    private SessionRef createSession(List<Map<String, Object>> pins)
            throws Exception {
        String key = uuid();
        String session = store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor")
                .idempotencyKey("create-" + key)
                .requestDigest("sha256:" + "a".repeat(64))
                .agentId("qwen-code")
                .selection(new WorkspaceSelection("workspace", "child"))
                .build()).sessionId();
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("sessionId", session);
        body.put("sessionScope", "thread");
        body.put("toolProfile", PROFILE);
        body.put("approvalMode", "yolo");
        body.put("mcpServers", pins);
        body.put("managedSessionStore", storeDescriptor());
        JsonNode created = harnessRequest("POST", "/session", body, null, 200);
        assertThat(created.path("sessionId").asText()).isEqualTo(session);
        String clientId = created.path("clientId").asText();
        assertThat(clientId).isNotBlank();
        return new SessionRef(session, clientId);
    }

    private SessionRef reload(SessionRef session) throws Exception {
        return reload(session, null, 0);
    }

    // 【補足】新しい Harness プロセスを起動（後継）し、既存セッションを読み込ませる。
    private SessionRef reload(SessionRef session, String lifecycleOperation,
            long claimGeneration) throws Exception {
        startHarness();
        return load(session, lifecycleOperation, claimGeneration);
    }

    // 【補足】POST /session/<id>/load で既存セッションを Harness に読み込ませる。lifecycleOperation を渡すと
    // ライフサイクル v2 の取得権付きで読み込み、進行中の close 操作を引き継がせる。
    // 応答に新しい clientId があればそれを、無ければ元の clientId を使う。
    private SessionRef load(SessionRef session, String lifecycleOperation,
            long claimGeneration) throws Exception {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("sessionScope", "thread");
        body.put("toolProfile", PROFILE);
        body.put("approvalMode", "yolo");
        body.put("mcpServers", List.of(mcpPin(1)));
        body.put("managedSessionStore", storeDescriptor());
        if (lifecycleOperation != null) {
            body.put("lifecycleProtocolVersion", 2);
            body.put("lifecycleAuthority", Map.of("operationId",
                    lifecycleOperation, "claimGeneration", claimGeneration));
        }
        String payload = json.writeValueAsString(body);
        JsonNode loaded = null;
        for (int attempt = 0; attempt < 60 && loaded == null; attempt++) {
            HttpResponse<String> response = rawRequest("POST",
                    "/session/" + session.id() + "/load", payload);
            if (response.statusCode() == 200) {
                loaded = json.readTree(response.body());
                break;
            }
            // killHarness() has already expired the dead writer's lease, so
            // the first load is expected to succeed. Retry only a writer
            // conflict that outlived the expiry, until that lease lapses.
            // killHarness() が停止済み書き込み側のリースをすでに期限切れにしているため、通常は最初のロード
            // で成功する。期限処理を越えて残った書き込み競合だけは、そのリースが失効するまで再試行する。
            assertThat(response.statusCode()).as("load: %s",
                    response.body()).isEqualTo(409);
            JsonNode refusal = json.readTree(response.body());
            assertThat(refusal.path("error").asText(
                    refusal.path("code").asText()))
                    .as("only the dead writer lease is retryable: %s",
                            response.body())
                    .isEqualTo("managed_session_writer_conflict");
            Thread.sleep(1_000);
        }
        assertThat(loaded).as("the replacement Harness must load the Session")
                .isNotNull();
        String clientId = loaded.path("clientId").asText("");
        return new SessionRef(session.id(), clientId.isBlank()
                ? session.clientId() : clientId);
    }

    private HttpResponse<String> rawRequest(String method, String path,
            String payload) throws Exception {
        return rawRequest(method, path, payload, null);
    }

    // 【補足】Harness の HTTP API を呼び、ステータスを検証せずに応答を返す（拒否されるケースの検査用）。
    // privateRequest / harnessRequest はこの上に期待ステータスの検証を足したもの。
    private HttpResponse<String> rawRequest(String method, String path,
            String payload, String clientId) throws Exception {
        HttpRequest.Builder builder = HttpRequest.newBuilder(URI.create(
                "http://127.0.0.1:" + harnessPort + path)) // 【補足】Harness の URL
                .timeout(Duration.ofSeconds(30))
                .header("Authorization", "Bearer " + TOKEN)
                .header("X-Qwen-Harness-Protocol-Version", "1")
                .header("X-Qwen-Harness-Boot-Id", bootId)
                .header("Content-Type", "application/json")
                .method(method, payload == null
                        ? HttpRequest.BodyPublishers.noBody()
                        : HttpRequest.BodyPublishers.ofString(payload));
        if (clientId != null) {
            builder.header("X-Qwen-Client-Id", clientId);
        }
        return http.send(builder.build(),
                HttpResponse.BodyHandlers.ofString());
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

    // 【補足】ManagedAgentServer（Spring Boot アプリ）を同一 JVM 内で起動する。使い捨て MySQL に接続し、
    // セッションストアを有効化、Harness の自動起動は無効（テストが別プロセスで起動する）、Runtime Broker は
    // worker.mjs を永続ローカルプロセスとして起動する設定にする。parking ケースでは withParking() で設定を足す。
    // restartSpring() からも呼ばれるため、DB への初期データ投入は初回（springSeeded=false）だけ行う。
    private void startSpring() {
        spring = (ServletWebServerApplicationContext) new SpringApplicationBuilder(
                ManagedAgentServerApplication.class)
                .run(withParking("--server.address=127.0.0.1", "--server.port=" + port,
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
                        "--qwen.managed-agent.runtime-broker.credential-key-id=restart",
                        "--qwen.managed-agent.runtime-broker.credential-key=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
                        "--qwen.managed-agent.runtime-broker.node-executable="
                                + node,
                        "--qwen.managed-agent.runtime-broker.worker-entry="
                                + temporary.resolve("worker.mjs"),
                        "--qwen.managed-agent.runtime-broker.workspace-mounts[0].tenant-id="
                                + tenant,
                        "--qwen.managed-agent.runtime-broker.workspace-mounts[0].storage-id=storage",
                        "--qwen.managed-agent.runtime-broker.workspace-mounts[0].root="
                                + workspace.getParent()));
        jdbc = spring.getBean("managedJdbcTemplate", JdbcTemplate.class);
        store = spring.getBean(ManagedAgentStore.class);
        // The storage registration and the Workspace rows are durable, so a
        // restarted context reuses them. Registering again is an operator
        // action, and the guard refuses it while the holder is booked.
        // ストレージ登録と Workspace 行は永続化されており、再起動したコンテキストが再利用する。
        // 再登録は運用者の操作であり、保持者が予約済みの間はガードが拒否する。
        if (springSeeded) {
            return;
        }
        springSeeded = true;
        WorkspaceStorageGuard guard = spring
                .getBean(WorkspaceStorageGuard.class);
        guard.register(tenant, "storage", UUID.randomUUID().toString());
        jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id,"
                + " workspace_generation, storage_id, display_name,"
                + " config_ref, policy_ref, state) VALUES (?, 'workspace',"
                + " 1, 'storage', 'Restart', ?, ?, 'ACTIVE')", tenant,
                WorkspaceExecutionProfile.CONFIG_REF,
                WorkspaceExecutionProfile.POLICY_REF);
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id,"
                + " workspace_id, actor_id, role) VALUES (?, 'workspace',"
                + " ?, 'OPERATOR')", tenant,
                "actor".getBytes(StandardCharsets.UTF_8));
    }

    // 【補足】parking ケース（parkingIdle が設定されている）だけ、MCP 接続保留の設定
    // （有効化・アイドル時間・回収スキャン間隔 200ms）を起動引数に追加する。String... は Java の可変長引数。
    private String[] withParking(String... arguments) {
        if (parkingIdle == null) {
            return arguments;
        }
        List<String> all = new java.util.ArrayList<>(List.of(arguments));
        all.add("--qwen.managed-agent.runtime-broker.mcp-parking.enabled=true");
        all.add("--qwen.managed-agent.runtime-broker.mcp-parking.idle-duration=" + parkingIdle);
        all.add("--qwen.managed-agent.runtime-broker.mcp-parking.scan-delay=200ms");
        return all.toArray(String[]::new);
    }

    // 【補足】OpenAI 互換 /v1/chat/completions のスタブ。このファイルではツール呼び出しは不要なので、
    // 常に本文 "FG12C_DONE" で終わる SSE（2 チャンク＋[DONE]）を返す。
    private void modelReply(HttpExchange exchange) throws IOException {
        try {
            json.readTree(exchange.getRequestBody());
            var chunk = json.createObjectNode().put("id", "fg12c")
                    .put("object", "chat.completion.chunk").put("created", 0)
                    .put("model", "restart-fixture");
            var choice = chunk.putArray("choices").addObject()
                    .put("index", 0);
            choice.putObject("delta").put("role", "assistant")
                    .put("content", "FG12C_DONE");
            choice.putNull("finish_reason");
            String first = "data: " + json.writeValueAsString(chunk) + "\n\n";
            choice.putObject("delta");
            choice.put("finish_reason", "stop");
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

    // 【補足】Harness と Runtime Broker の間に挟む記録・障害注入用プロキシを起動する。要求をラッチで長時間
    // 止めるため、1 要求 1 仮想スレッドの Executor を使い、止めている間も他の要求を並行処理できるようにする。
    private void startBrokerProxy() throws IOException {
        brokerProxy = HttpServer.create(new InetSocketAddress("127.0.0.1", 0),
                0);
        brokerExecutor = Executors.newVirtualThreadPerTaskExecutor();
        brokerProxy.setExecutor(brokerExecutor);
        brokerProxy.createContext("/", this::relay);
        brokerProxy.start();
    }

    // 【補足】Broker プロキシの 1 リクエスト分の処理。手順:
    //   1. 本文から operation.kind / operationId を取り出し、通し番号付きで proxyCalls と wire に記録する
    //   2. 所有者解放の拒否が仕掛けられていれば、転送せずに 503 injected_refusal を返す
    //   3. 指定 kind の制御要求の拒否が仕掛けられていれば、同じく転送せずに 503 を返す
    //   4. 所有者取得（tool-sessions:acquire）で、対象操作が intent 状態なら、テストが流すまで止める
    //   5. 指定 kind の制御要求の保留（controlHold）があれば、流されるまで転送前に止める
    //   6. Broker へ転送し、応答を記録する
    //   7. 指定 kind・対象 ID への応答が settled なら、Harness へ返す前に止める（replyHold）
    //   8. 応答をそのまま Harness へ返す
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
                0, operationId, proxySequence.incrementAndGet());
        int index;
        synchronized (proxyCalls) {
            index = proxyCalls.size();
            proxyCalls.add(call);
        }
        Map<String, Object> entry = new LinkedHashMap<>();
        entry.put("method", exchange.getRequestMethod());
        entry.put("path", path);
        entry.put("seq", wireSequence.incrementAndGet());
        if (parsed != null) {
            entry.put("request", parsed);
        }
        if ("POST".equals(exchange.getRequestMethod())
                && path.endsWith(":release")
                && ownerReleaseRefuseArmed.compareAndSet(true, false)) {
            proxyCalls.set(index, call.complete(503));
            entry.put("status", 503);
            entry.put("answer", json.createObjectNode()
                    .put("error", "injected_refusal"));
            wire.add(entry);
            byte[] refusal = json.writeValueAsString(
                    Map.of("error", "injected_refusal"))
                    .getBytes(StandardCharsets.UTF_8);
            exchange.getResponseHeaders().set("Content-Type",
                    "application/json");
            exchange.sendResponseHeaders(503, refusal.length);
            exchange.getResponseBody().write(refusal);
            exchange.close();
            return;
        }
        if (refuseNextKind != null && refuseNextKind.equals(kind)
                && refuseArmed.compareAndSet(true, false)) {
            proxyCalls.set(index, call.complete(503));
            entry.put("status", 503);
            entry.put("answer", json.createObjectNode()
                    .put("error", "injected_refusal"));
            wire.add(entry);
            byte[] refusal = json.writeValueAsString(
                    Map.of("error", "injected_refusal"))
                    .getBytes(StandardCharsets.UTF_8);
            exchange.getResponseHeaders().set("Content-Type",
                    "application/json");
            exchange.sendResponseHeaders(503, refusal.length);
            exchange.getResponseBody().write(refusal);
            exchange.close();
            return;
        }
        // The owner acquire carries no control kind, so it is matched by
        // path; the durable record decides which acquire is the one invoke()
        // issues between its `intent` and `dispatch_started` commits.
        // 所有者取得の要求には制御種別がないため、パスで識別する。intent と dispatch_started のコミット
        // の間に invoke() が発行した取得かどうかは永続レコードが決める。
        if (path.endsWith("/tool-sessions:acquire") && acquireArmed.get()
                && operationAtIntent(acquireHoldSession,
                        acquireHoldOperation)
                && acquireArmed.compareAndSet(true, false)) {
            acquireParkedSeq = call.seq();
            acquireParked.countDown();
            try {
                acquireHold.await(120, TimeUnit.SECONDS);
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
            }
        }
        CountDownLatch hold = controlHold;
        if (hold != null && controlHoldKind != null
                && controlHoldKind.equals(kind)) {
            try {
                hold.await(120, TimeUnit.SECONDS);
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
            }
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
            JsonNode answer;
            try {
                answer = json.readTree(response.body());
            } catch (IOException unparsable) {
                answer = null;
            }
            entry.put("answer", answer != null ? answer
                    : new String(response.body(), StandardCharsets.UTF_8));
            wire.add(entry);
            CountDownLatch reply = replyHold;
            if (reply != null && parsed != null && replyHoldKind != null
                    && replyHoldKind.equals(kind)
                    && replyHoldTarget != null
                    && replyHoldTarget.equals(parsed.at(
                            "/operation/targetOperationId").asText())
                    && answer != null
                    && "settled".equals(answer.path("result").path("state")
                            .asText())) {
                CountDownLatch parked = replyParked;
                if (parked != null) {
                    parked.countDown();
                }
                try {
                    reply.await(120, TimeUnit.SECONDS);
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                }
            }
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
    // reload() から後継 Harness を起動するときにも呼ばれるため、HOME と settings.json は初回だけ作り、
    // 同じポート・同じ設定で起動し直す（新しい bootId になる）。
    //   - 環境変数をいったん全消去してから必要なものだけ渡す（開発者の設定や API キーの混入を防ぐ）
    //   - --managed-runtime-broker-url に Broker プロキシを指定し、Broker 通信を必ずプロキシ経由にする
    //   - parking ケースでは QWEN_E2E_IDLE_SUSPEND_MS=3000 でアイドル一時停止を 3 秒に短縮する
    //   - 起動完了は GET /capabilities が bootId を返すまでポーリングして判定する
    private void startHarness() throws Exception {
        if (home == null) {
            home = Files.createDirectory(temporary.resolve("home"));
            configHome = Files.createDirectory(home.resolve(".qwen"));
            String modelUrl = "http://127.0.0.1:" + model.getAddress().getPort() // 【補足】モデルスタブの URL
                    + "/v1";
            json.writeValue(configHome.resolve("settings.json").toFile(), Map.of(
                    "security", Map.of("auth", Map.of("selectedType", "openai")),
                    "telemetry", Map.of("enabled", false),
                    "model", Map.of("name", "restart-fixture"),
                    "modelProviders", Map.of("openai",
                            List.of(Map.of("id", "restart-fixture", "envKey",
                                    "OPENAI_API_KEY", "baseUrl", modelUrl)))));
        }
        String modelUrl = "http://127.0.0.1:" + model.getAddress().getPort() // 【補足】モデルスタブの URL
                + "/v1";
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
                configHome.toString(), "QWEN_RUNTIME_DIR",
                home.resolve("runtime").toString(), "OPENAI_API_KEY",
                "fixture-only", "OPENAI_BASE_URL", modelUrl,
                "QWEN_SERVER_TOKEN", TOKEN,
                "QWEN_HOSTED_HARNESS_CAPABILITY_DIGEST", CAPABILITY,
                "QWEN_HOSTED_LIFECYCLE_V2_PROFILES", PROFILE,
                "QWEN_CODE_MODELS_DEV_REFRESH", "off"));
        if (parkingIdle != null) {
            env.put("QWEN_E2E_IDLE_SUSPEND_MS", "3000");
        }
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

    // 【補足】後片付け。保留中の取得を解放 → 投げっぱなしの非同期呼び出しを終了 → Spring → プロキシ → モデル
    // → Harness（強制終了）→ 永続ワーカー → MCP プロセスの順に止め、最後に証跡を保存する。
    // 各段階は失敗しても後続を止めないよう try で囲む。
    @AfterEach
    void stop() {
        // A case that fails while the owner acquire is parked would otherwise
        // leave its pending invoke waiting, and caseExecutor.close() with it.
        // 所有者の取得を保留したままケースが失敗すると、そのままでは未完了の invoke と、それを待つ
        // caseExecutor.close() が終了しなくなる。
        releaseAcquire();
        try {
            caseExecutor.close();
        } catch (Exception ignored) {
            // The case's own failure is the meaningful one.
            // 報告すべきなのはテストケース自身の失敗である。
        }
        try {
            if (spring != null) {
                spring.close();
            }
        } finally {
            if (brokerExecutor != null) {
                brokerExecutor.shutdownNow();
            }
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
                HostedDurableWorkers.stop(temporary.resolve("broker"), json);
            } catch (Exception ignored) {
                // Best-effort teardown.
                // 後片付けは可能な範囲で行う。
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
    // target/fg12-cases/<caseLetter>/<tenant>/ にコピーし、パスを標準出力に出す。CI 失敗時の解析に使う。
    private void saveEvidence() {
        assertThat(caseLetter).as("caseLetter must be set by each test").isNotNull();
        try {
            Path destination = Files.createDirectories(Path.of(
                    "target/fg12-cases", caseLetter, tenant));
            System.out
                    .println("FG12_EVIDENCE " + destination.toAbsolutePath());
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

    // 【補足】プロキシが中継した 1 リクエストの記録。kind / operationId は MCP 制御要求のときだけ入り、
    // seq は通し番号（baseline や再起動の前後で通信を区切るのに使う）。status=0 は「まだ応答が無い」
    // （＝保留中）を意味し、テストは status == 0 で「止まっている」ことを判定する。
    private record ProxyCall(String method, String path, String kind,
            int status, String operationId, int seq) {
        ProxyCall complete(int value) {
            return new ProxyCall(method, path, kind, value, operationId, seq);
        }
    }

    // The advertised ports are probed and then rebound by the application; a
    // bind conflict there is retried with fresh ports (see
    // HostedGateTestSupport#bootWithFreshPorts). restartSpring keeps the
    // current ports because the harness and the proxy already point at them.
    // 公開するポートは事前確認の後にアプリケーションが改めてバインドする。競合時は新しいポートで起動を
    // 再試行する（HostedGateTestSupport#bootWithFreshPorts 参照）。restartSpring は Harness とプロキシ
    // がすでに現在のポートを指しているため、そのポートを維持する。
    private void probePorts() {
        port = reservePort();
        harnessPort = reservePort();
        brokerPort = port;
    }
}
