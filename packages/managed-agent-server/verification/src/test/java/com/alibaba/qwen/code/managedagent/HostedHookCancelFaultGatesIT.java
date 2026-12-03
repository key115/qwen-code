package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.daemon.HarnessSessionRef;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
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

import static com.alibaba.qwen.code.managedagent.HostedGateTestSupport.attachment;
import static com.alibaba.qwen.code.managedagent.HostedGateTestSupport.quote;
import static com.alibaba.qwen.code.managedagent.HostedGateTestSupport.reservePort;
import static org.assertj.core.api.Assertions.assertThat;
import static org.awaitility.Awaitility.await;
import static org.junit.jupiter.api.Assertions.assertAll;

// FG13d (issues #14054/#14449): cancellation and timeout for the managed
// command Hook. The command runs in the Runtime worker's delegated cgroup
// unit and keeps a descendant of its own, so a cancel or a timeout must
// signal the whole unit, escalate to cgroup.kill when a descendant ignores
// SIGTERM, and only report the terminal outcome once the unit is empty.
// FG13d（#14054、#14449）。管理対象のコマンド Hook のキャンセルとタイムアウトを検査する。コマンドは
// Runtime ワーカーに委譲された cgroup ユニットで子孫プロセスを伴って動く。キャンセル・タイムアウトは
// ユニット全体に通知し、子孫が SIGTERM を無視すれば cgroup.kill に移り、ユニットが空になって初めて
// 終端結果を報告する必要がある。
//
// 【補足】このファイルの役割: 管理対象のコマンド Hook（フック）を「キャンセル・タイムアウト・削除」したときに、
// フックのプロセスとその子孫が確実に止まり、DB 上の実行レコードが正しい順序で終端状態になるかを検証する障害注入テスト。
// 【補足】用語:
//   - Hook: ツール実行前（PreToolUse）などに外部コマンドを走らせ、許可／拒否を判定させる仕組み
//   - cgroup v2 のユニット: Linux のプロセスグループ。フックごとに 1 ユニットを作り、子孫を含めてまとめて止められる
//   - ドレイン（drain）: ユニット内のプロセスがすべて終了し、空（populated 0）になること
//   - cgroup.kill: ユニット内の全プロセスに SIGKILL を送る cgroup のファイル。SIGTERM を無視する子孫も止められる
// 【補足】構成: Spring（制御プレーン + Runtime Broker）、Harness（Node.js）、偽 LLM、
// Harness と Broker の間に挟む HostedSessionRelayForwardingProxy（特定の応答を落として通信障害を再現する）、
// フィクスチャー src/test/resources/hosted-hook-fault-process.mjs（フック本体。子プロセスを作り、証拠を processes.jsonl に書く）。
// 偽 LLM はプロンプト "FG13_..." を見て read_file ツールを呼ぶので、その前に PreToolUse フックが走る。
@EnabledOnOs(OS.LINUX)
class HostedHookCancelFaultGatesIT {
    private static final String PROFILE = "hosted-workspace-files/1";
    private static final String TOKEN = "hook-fault-fixture-token";
    private static final String CAPABILITY = "sha256:" + "a".repeat(64);
    // 【補足】ワークスペースの proof.txt の中身。フックが許可しない限り read_file は実行されないので、
    // LLM へのリクエストにこの文字列が現れない＝ツールがブロックされた証拠になる。
    private static final String PROOF = "FG13_HOOK_TOOL_PROOF";
    private final ObjectMapper json = new ObjectMapper();
    private final HttpClient http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(3)).build();
    private final String tenant = UUID.randomUUID().toString();
    private final List<JsonNode> modelRequests = new CopyOnWriteArrayList<>();
    private final AtomicReference<Throwable> modelFailure = new AtomicReference<>();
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
    private ExecutorService modelExecutor;
    private ServletWebServerApplicationContext spring;
    private JdbcTemplate jdbc;
    private Process harness;
    private HostedSessionRelayForwardingProxy proxy;

    // 【補足】フック実行中にキャンセル API を呼ぶケース。フックは 60 秒保留し、子孫は SIGTERM を無視する。
    // 期待: SIGTERM で子孫が残る → cgroup.kill で全滅 → ユニットが空になってからレコードが cancelled になる。
    // フックは許可を返していない（hook.allow なし）ので read_file は実行されず、LLM には "Hook evaluation failed." が伝わる。
    @Test
    @Timeout(300)
    void fg13dHeldCancelEscalatesToCgroupKillAndSettlesCancelledOnMySql() throws Exception {
        boot("60000", "60000", "hook-ignore-term");
        JsonNode definition = api("POST", "/v1/agents", definition(), "definition", 202);
        String session = createSession(definition.path("id").asText(), "initial");
        submit(session, "FG13_CANCEL");
        waitFor(() -> {
            assertThat(events("hook.call")).hasSize(1);
            assertThat(events("hook.child")).hasSize(1);
        });
        JsonNode hook = events("hook.call").getFirst();
        JsonNode child = events("hook.child").getFirst();
        assertThat(running(hook)).isTrue();
        assertThat(running(child)).isTrue();
        assertThat(Files.readString(cgroup(hook).resolve("cgroup.events"))).contains("populated 1");
        String executionId = hookExecution(session).path("hookExecutionId").asText();

        JsonNode cancelled = cancelHook(session, executionId);
        assertThat(cancelled.path("cancelRequested").asBoolean()).isTrue();
        // The command dies on the graceful SIGTERM; its descendant ignores
        // it, so only the unit-wide cgroup.kill can empty the unit, and the
        // record may only say cancelled once that happened.
        // コマンド自身は正常終了用の SIGTERM で終了するが、子孫はそれを無視する。ユニット全体の
        // cgroup.kill が全プロセスを終了させてから、レコードを cancelled と報告できる。
        awaitTerminalDrained(session, "cancelled", child);
        assertThat(events("hook.call")).hasSize(1);
        assertThat(events("hook.allow")).isEmpty();
        assertThat(hookResult(session).path("outcome").asText()).isEqualTo("cancelled");
        waitFor(() -> assertThat(modelRequests.toString()).contains("Hook evaluation failed."));
        assertThat(modelRequests.toString()).doesNotContain(PROOF);
        assertThat(modelFailure.get()).isNull();
    }

    // 【補足】フックのタイムアウトを 2 秒にして、保留（60 秒）より先にタイムアウトさせるケース。
    // 期待: ユニット全体が止められてからレコードが settled・結果 timeout になり、failClosed=true なのでツールはブロックされる。
    @Test
    @Timeout(300)
    void fg13dTimeoutKillsTheUnitAndBlocksTheToolOnMySql() throws Exception {
        boot("2000", "60000", "hook-ignore-term");
        JsonNode definition = api("POST", "/v1/agents", definition(), "definition", 202);
        String session = createSession(definition.path("id").asText(), "initial");
        submit(session, "FG13_TIMEOUT");
        waitFor(() -> {
            assertThat(events("hook.call")).hasSize(1);
            assertThat(events("hook.child")).hasSize(1);
        });
        JsonNode hook = events("hook.call").getFirst();
        assertThat(running(hook)).isTrue();
        assertThat(Files.readString(cgroup(hook).resolve("cgroup.events"))).contains("populated 1");
        // The timed-out command and its TERM-ignoring descendant must be
        // gone before the unit counts as drained, and the record may only
        // report the terminal state once that happened.
        // タイムアウトしたコマンドと TERM を無視する子孫の両方が消えた時点で、ユニットのドレインが完了
        // する。レコードが終端状態を報告できるのはそれからである。
        JsonNode child = events("hook.child").getFirst();
        awaitTerminalDrained(session, "settled", child);
        assertThat(hookResult(session).path("outcome").asText()).isEqualTo("timeout");
        assertThat(events("hook.call")).hasSize(1);
        assertThat(events("hook.allow")).isEmpty();
        waitFor(() -> assertThat(modelRequests.toString()).contains("Hook evaluation failed."));
        assertThat(modelRequests.toString()).doesNotContain(PROOF);
        assertThat(modelFailure.get()).isNull();
    }

    // 【補足】Runtime ワーカーを SIGSTOP で一時停止させた状態でキャンセルするケース。
    // ワーカーが応答できないので本当の結果は分からない。そのときレコードは recovery_blocked / outcome_unknown を返し、
    // フックと子孫は動き続ける（勝手に終了扱いにしない）ことを確認する。finally で SIGCONT を送りワーカーを再開させる。
    @Test
    @Timeout(300)
    void fg13dCancelWithStoppedWorkerStaysUnknownAndKeepsTheHoldOnMySql() throws Exception {
        // SIGSTOP freezes the worker, not the fixture's own hold timer, so
        // the command must hold indefinitely: a finite hold would end while
        // the two 30 s owner lookups run and kill the child under the test.
        // SIGSTOP が止めるのはワーカーで、フィクスチャー自身の保留タイマーではない。コマンドを無期限に
        // 保留し、2 回の 30 秒の所有者照会中にタイマーが満了してテスト対象の子プロセスを終了させることを
        // 防ぐ。
        boot("60000", "-1", "hook-ignore-term");
        JsonNode definition = api("POST", "/v1/agents", definition(), "definition", 202);
        String session = createSession(definition.path("id").asText(), "initial");
        submit(session, "FG13_CANCEL_STOP");
        waitFor(() -> {
            assertThat(events("hook.call")).hasSize(1);
            assertThat(events("hook.child")).hasSize(1);
        });
        JsonNode hook = events("hook.call").getFirst();
        JsonNode child = events("hook.child").getFirst();
        assertThat(running(hook)).isTrue();
        assertThat(running(child)).isTrue();
        assertThat(Files.readString(cgroup(hook).resolve("cgroup.events"))).contains("populated 1");
        String executionId = hookExecution(session).path("hookExecutionId").asText();
        JsonNode worker = worker(session);

        signal(worker, "STOP");
        try {
            JsonNode cancelled = cancelHook(session, executionId);
            assertThat(cancelled.path("cancelRequested").asBoolean()).isTrue();
            // The stopped worker cannot answer the owner lookup, so the
            // record reports the honest unknown and keeps the hold instead
            // of inventing an end for a command that still runs.
            // 停止中のワーカーは所有者照会に応答できないため、レコードは結果不明を返して保持を続ける。
            // 動作中のコマンドを根拠なく終了扱いにしない。
            waitFor(() -> {
                JsonNode execution = hookExecution(session);
                assertThat(execution.at("/run/state").asText()).isEqualTo("recovery_blocked");
                assertThat(execution.at("/run/execution").asText()).isEqualTo("outcome_unknown");
            });
            assertThat(running(hook)).isTrue();
            assertThat(running(child)).isTrue();
            assertThat(Files.readString(cgroup(hook).resolve("cgroup.events"))).contains("populated 1");
        } finally {
            signal(worker, "CONT");
        }
        assertThat(events("hook.call")).hasSize(1);
        assertThat(events("hook.allow")).isEmpty();
        assertThat(modelFailure.get()).isNull();
    }

    // 【補足】キャンセル要求は Broker に届くが、その応答だけをプロキシで捨てる（通信障害の再現）ケース。
    // proxy.arm(Rule.drop(...)) は「/control への hook-cancel 要求の応答」を落とす設定。
    // 期待: 応答が無くても、状態のポーリングで同じキャンセル結果にたどり着き、ドレインは 1 回だけ行われる。
    @Test
    @Timeout(300)
    void fg13dCancelWithDroppedReplySettlesThroughStatusOnMySql() throws Exception {
        // A dropped cancel reply keeps the route waiting on the Broker's
        // request timeout; give the command enough life that only the
        // delivered cancellation, never its own timeout, can settle it.
        // キャンセルの応答を失うとルートは Broker の要求タイムアウトまで待つ。コマンド自身のタイムアウト
        // ではなく、配送されたキャンセルだけで確定するよう、コマンドの存続時間を十分長くする。
        boot("180000", "-1", "hook-ignore-term");
        proxy.arm(HostedSessionRelayForwardingProxy.Rule.drop(
                (method, path, body) -> path.contains("/control") && body.contains("\"kind\":\"hook-cancel\""),
                "hook-cancel-reply"));
        JsonNode definition = api("POST", "/v1/agents", definition(), "definition", 202);
        String session = createSession(definition.path("id").asText(), "initial");
        submit(session, "FG13_CANCEL_DROP");
        waitFor(() -> {
            assertThat(events("hook.call")).hasSize(1);
            assertThat(events("hook.child")).hasSize(1);
        });
        JsonNode hook = events("hook.call").getFirst();
        JsonNode child = events("hook.child").getFirst();
        assertThat(running(hook)).isTrue();
        assertThat(Files.readString(cgroup(hook).resolve("cgroup.events"))).contains("populated 1");
        String executionId = hookExecution(session).path("hookExecutionId").asText();

        cancelHook(session, executionId);
        // The cancel reply is gone, but the poll through the record's owner
        // resolves the same cancellation, and the gate drains exactly once.
        // キャンセルの応答を失っても、レコードの所有者を通じたポーリングで同じキャンセルが解決され、
        // ゲートのドレインは一度だけ行われる。
        awaitTerminalDrained(session, "cancelled", child,
                Duration.ofSeconds(120));
        assertThat(events("hook.call")).hasSize(1);
        assertThat(events("hook.allow")).isEmpty();
        assertThat(hookResult(session).path("outcome").asText()).isEqualTo("cancelled");
        assertThat(Files.readString(temporary.resolve("proxy.log"))).contains("PROXY dropped hook-cancel-reply");
        assertThat(modelFailure.get()).isNull();
    }

    // 【補足】非同期（async）フックが動いたまま Session を削除するケース。lifecycle=true で
    // SessionEnd / SessionDelete のライフサイクル Hook も登録する。
    // 期待される順序: 1) 非同期フックのユニットをドレイン → 2) SessionEnd を 1 回 → 3) SessionDelete を 1 回。
    // ドレインが先に済んでいることを、SessionEnd 開始時点の観測で確かめる点が重要。
    @Test
    @Timeout(600)
    void fg13dDeleteDrainsHeldAsyncHookThenRunsSessionEndAndSessionDeleteOnceOnMySql() throws Exception {
        boot("60000", "-1", "hook-ignore-term", true);
        JsonNode definition = api("POST", "/v1/agents", definition(), "definition", 202);
        String session = createSession(definition.path("id").asText(), "initial");
        String turn = submit(session, "FG13_DELETE_DRAIN");
        waitFor(() -> {
            assertThat(events("hook.call")).hasSize(1);
            assertThat(events("hook.child")).hasSize(1);
        });
        JsonNode hook = events("hook.call").getFirst();
        JsonNode child = events("hook.child").getFirst();
        assertThat(running(hook)).isTrue();
        assertThat(Files.readString(cgroup(hook).resolve("cgroup.events"))).contains("populated 1");

        // The async Hook outlives its admission; DELETE refuses an ACTIVE
        // Session with a live turn (409 turn_active), so wait for the turn to
        // finish and confirm the held command survived it. The public Turn
        // status is lowercased by publicTurn().
        // 非同期 Hook は受け入れ後も存続する。実行中のターンを持つ ACTIVE の Session への DELETE は 409
        // turn_active で拒否されるため、ターンの完了を待ち、保留したコマンドがその後も存在することを
        // 確かめる。公開 Turn の状態は publicTurn() が小文字にする。
        waitFor(() -> assertThat(api("GET", "/v1/agents/sessions/" + session + "/turns/" + turn,
                null, null, 200).path("status").asText()).isIn("completed", "failed", "cancelled"));
        assertThat(running(hook)).as("held command must outlive the turn").isTrue();

        String operation = api("DELETE", "/v1/agents/sessions/" + session, null, "delete-" + session, 202)
                .path("id").asText();
        // The unit must already be empty when the first lifecycle Hook starts:
        // sampling after the operation settles cannot tell a drain that ran
        // before the lifecycle Hooks from one that ran after them. SessionEnd
        // holds for three seconds, so a reordered drain keeps the unit
        // populated inside this window.
        // 最初のライフサイクル Hook の開始時にはユニットがすでに空でなければならない。操作の確定後だけを
        // 観測しても、ドレインが Hook の前後どちらだったか区別できない。SessionEnd は 3 秒待機するため、
        // 順序が逆ならこの区間にはユニットにプロセスが残る。
        waitFor(() -> assertThat(events("hook.call").stream()
                .anyMatch(event -> "SessionEnd".equals(event.path("eventName").asText()))).isTrue());
        assertThat(running(hook)).as("async command alive when SessionEnd started").isFalse();
        assertThat(running(child)).as("descendant alive when SessionEnd started").isFalse();
        // The drain's own cleanup removes the empty unit before the lifecycle
        // Hooks start; an absent unit is the drained state, not a failure.
        // cgroup() asserts containment through AssertJ's toRealPath(), which
        // refuses a path that no longer exists, so derive the path directly.
        // ドレインの後片付けが、ライフサイクル Hook の開始前に空のユニットを削除する。ユニットがないこと
        // はドレイン済みを意味し、失敗ではない。cgroup() が利用する AssertJ の toRealPath() は消えたパス
        // を受け付けないため、パスは直接導出する。
        Path unit = unitPath(hook);
        if (Files.exists(unit)) {
            assertThat(unit).startsWith(hookRoot);
            assertThat(Files.readString(unit.resolve("cgroup.events")))
                    .as("PreToolUse unit when SessionEnd started").contains("populated 0");
        }
        waitFor(() -> assertThat(api("GET", "/v1/agents/sessions/" + session + "/operations/" + operation,
                null, null, 200).path("status").asText()).isEqualTo("completed"));

        // The evidence file is append-ordered, so the call order is itself the
        // ordering witness the design doc promises. Each lifecycle event runs
        // exactly once.
        // 証跡ファイルは追記順を保持するので、呼び出し順自体が設計文書で約束した順序を示す。
        // ライフサイクルイベントはそれぞれ一度だけ実行される。
        assertThat(events("hook.call").stream().map(event -> event.path("eventName").asText()).toList())
                .containsExactly("PreToolUse", "SessionEnd", "SessionDelete");
        assertThat(events("hook.done").stream()
                .filter(event -> "SessionEnd".equals(event.path("eventName").asText())).count()).isEqualTo(1);
        assertThat(events("hook.done").stream()
                .filter(event -> "SessionDelete".equals(event.path("eventName").asText())).count()).isEqualTo(1);
        assertHookUnitsEmpty();
        assertThat(modelFailure.get()).isNull();
    }

    // The record may report a terminal state only once the unit is empty:
    // inspect the first observation, not a later poll, so a regression that
    // settles early while the drain continues still fails the cell.
    // レコードが終端状態を報告できるのはユニットが空になった後だけである。後のポーリングでなく最初の
    // 観測を調べ、ドレイン中に早まって確定する回帰も検出する。
    private void awaitTerminalDrained(String session, String state, JsonNode child) throws Exception {
        awaitTerminalDrained(session, state, child, Duration.ofSeconds(60));
    }

    // 【補足】100ms ごとにレコードを読み、run.state が期待値になった「最初の瞬間」に、
    // execution=settled・子孫が停止済み・全ユニットが空、の 3 点がすでに成り立っていることを確認する。
    // waitFor（成り立つまで待つ）を使わないのは、「終端報告がドレインより先に出る」不具合を見逃さないため。
    private void awaitTerminalDrained(String session, String state, JsonNode child,
            Duration timeout) throws Exception {
        long deadline = System.nanoTime() + timeout.toNanos();
        while (System.nanoTime() < deadline) {
            JsonNode execution = hookExecution(session);
            if (state.equals(execution.at("/run/state").asText())) {
                assertThat(execution.at("/run/execution").asText()).isEqualTo("settled");
                assertThat(running(child))
                        .as("descendant alive when the record first reports %s", state).isFalse();
                assertHookUnitsEmpty();
                return;
            }
            Thread.sleep(100);
        }
        throw new AssertionError("The Hook record never reported " + state);
    }

    private void boot(String timeoutMs, String holdMs, String signalMode) throws Exception {
        boot(timeoutMs, holdMs, signalMode, false);
    }

    // 【補足】テスト環境を起動する。引数の意味:
    //   timeoutMs: フックのタイムアウト（ミリ秒）
    //   holdMs: フィクスチャーが判定を返すまで待つ時間。"-1" は無期限に保留
    //   signalMode: フィクスチャーの動作モード。"hook-ignore-term" は子孫が SIGTERM を無視する
    //   lifecycle: true なら PreToolUse を非同期にし、SessionEnd / SessionDelete のフックも登録する
    // 手順は HostedExtensionsIT.boot() とほぼ同じ（cgroup の準備 → hooks.json → worker.mjs → 偽 LLM → Spring → DB 登録）。
    // 違いは、Harness と Broker の間に HostedSessionRelayForwardingProxy を挟み、Harness にはプロキシの URL を渡すこと。
    private void boot(String timeoutMs, String holdMs, String signalMode, boolean lifecycle) throws Exception {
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
        List<Map<String, Object>> hooks = new ArrayList<>();
        hooks.add(hook("pre", "PreToolUse", lifecycle, program, timeoutMs, holdMs, signalMode));
        if (lifecycle) {
            // SessionEnd holds long enough to observe whether the async unit is
            // already empty when the first lifecycle Hook starts.
            // 最初のライフサイクル Hook が始まった時点で非同期ユニットが空かを観測できるだけの時間、
            // SessionEnd を保留する。
            hooks.add(hook("session-end", "SessionEnd", false, program, timeoutMs, "3000", "hook-solo"));
            hooks.add(hook("session-delete", "SessionDelete", false, program, timeoutMs, "0", "hook-solo"));
        }
        json.writeValue(temporary.resolve("hooks.json").toFile(), Map.of("version", 1, "catalogs", List.of(
                Map.of("tenantId", tenant, "workspaceId", "workspace", "catalogId", "fg13-hooks",
                        "catalogRevision", 1, "definitionDigest", catalogDigest(), "hooks", hooks))));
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

    // 【補足】フックカタログの 1 エントリを作る。コマンドは「node フィクスチャー hook 証拠ファイル 保留時間 モード」。
    // failClosed=true は「フックが失敗・タイムアウトしたらツール実行を拒否する」（安全側に倒す）設定。
    // onceKey は Map.of が null を受け付けないため、後から put で null を入れている。
    private Map<String, Object> hook(String id, String event, boolean async, Path program,
            String timeoutMs, String holdMs, String signalMode) {
        Map<String, Object> hook = new java.util.LinkedHashMap<>(Map.of("hookId", id, "eventName", event,
                "sequential", false, "failClosed", true, "async", async, "config", Map.of("type", "command", "command",
                        quote(node) + " " + quote(program.toString()) + " hook " + quote(evidence.toString())
                                + " " + quote(holdMs) + " " + quote(signalMode), "timeout", Integer.parseInt(timeoutMs))));
        hook.put("onceKey", null);
        return hook;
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

    // 【補足】DB の拡張レコード（domain=hook_execution）から PreToolUse フックの実行レコードを 1 件取得する。
    // "__plan__" はフック実行計画の管理用レコードなので除外する。
    private JsonNode hookExecution(String session) {
        List<JsonNode> records = HostedGateTestSupport.extensionRecords(jdbc, tenant, session, "hook_execution").stream()
                .filter(record -> !"__plan__".equals(record.path("hookId").asText()))
                .toList();
        assertThat(records).as("hook execution records").hasSize(1);
        assertThat(records.getFirst().path("eventName").asText()).isEqualTo("PreToolUse");
        return records.getFirst();
    }

    // 【補足】実行レコードの resultRef が指すリソース（ma_resource）から、フック結果（outcome など）の JSON を読む。
    private JsonNode hookResult(String session) throws Exception {
        JsonNode ref = hookExecution(session).path("resultRef");
        assertThat(ref.isNull()).as("hook result ref").isFalse();
        String body = jdbc.queryForObject("SELECT CONVERT(inline_bytes USING utf8mb4) FROM ma_resource"
                + " WHERE tenant_id = ? AND session_id = ? AND resource_id = ? AND tenant_id = ? AND session_id = ?",
                String.class, tenant, session,
                ref.path("resourceId").asText(), tenant, session);
        return json.readTree(body);
    }

    // 【補足】Harness の内部ルート /session/<id>/hooks/operations/<実行ID>/cancel を直接呼んでフックをキャンセルする。
    // 内部ルートは「どのクライアントの、どの Harness 起動世代か」で呼び出し元を識別するため、
    // Spring のコネクターが保持している接続情報（attachment）からクライアント ID と起動 ID を借りてヘッダーに付ける。
    private JsonNode cancelHook(String session, String executionId) throws Exception {
        HarnessSessionRef attach = attachment(spring.getBean(HarnessConnector.class), session);
        assertThat(attach).as("Session attachment before cancel").isNotNull();
        var request = HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + harnessPort
                        + "/session/" + session + "/hooks/operations/" + executionId + "/cancel"))
                // 【補足】応答を落とすケースでは Broker のタイムアウトまで待つので、タイムアウトを 90 秒と長めにしている。
                .timeout(Duration.ofSeconds(90)).header("Authorization", "Bearer " + TOKEN)
                .header("X-Qwen-Client-Id", attach.getHarnessClientId())
                .header("X-Qwen-Harness-Protocol-Version", "1")
                .header("X-Qwen-Harness-Boot-Id", attach.getHarnessBootId())
                .POST(HttpRequest.BodyPublishers.noBody()).build();
        var response = http.send(request, HttpResponse.BodyHandlers.ofString());
        assertThat(response.statusCode()).as("hook cancel: %s", response.body()).isEqualTo(200);
        return json.readTree(response.body());
    }

    // 【補足】Session のワーカープロセスの PID・起動時刻・OS 起動 ID を、DB と Broker の登録ファイルから組み立てる。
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

    // 【補足】kill コマンドでシグナルを送る（"STOP" で一時停止、"CONT" で再開）。
    private void signal(JsonNode process, String name) throws Exception {
        Process kill = new ProcessBuilder("kill", "-" + name, Long.toString(process.path("pid").asLong())).start();
        assertThat(kill.waitFor()).as("kill -%s %s", name, process.path("pid").asLong()).isZero();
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

    // 【補足】偽 LLM。最後の "FG13_..." プロンプトを取り出し、まだツール結果が無ければ read_file(proof.txt) を呼ぶ。
    // ツール結果（ブロックされた旨を含む）が返ってきたら "FG13_DONE_<プロンプト>" で終える。
    // 失敗は modelFailure に保存し、waitFor の failFast でテストへ伝える。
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
                    && List.of("FG13_CANCEL", "FG13_CANCEL_DROP", "FG13_CANCEL_STOP", "FG13_TIMEOUT",
                            "FG13_DELETE_DRAIN").contains(prompt);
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

    // 【補足】プロセスが記録した /proc/self/cgroup の値（"0::/..."）から cgroup のディレクトリパスを作る。
    private Path unitPath(JsonNode process) {
        return Path.of("/sys/fs/cgroup" + process.path("cgroup").asText().substring(3));
    }

    private Path cgroup(JsonNode process) {
        Path path = unitPath(process);
        assertThat(path).startsWith(hookRoot);
        return path;
    }

    // 【補足】フック用の全ユニットが空（populated 0）であることを確認する。
    private void assertHookUnitsEmpty() throws Exception {
        try (var units = Files.list(hookRoot)) {
            for (Path unit : units.filter(Files::isDirectory).toList()) {
                assertThat(Files.readString(unit.resolve("cgroup.events"))).contains("populated 0");
            }
        }
    }

    // 【補足】フィクスチャーの証拠ファイル（JSON Lines）から指定種別の行を取り出す。
    // 種別: hook.call / hook.child / hook.hold / hook.allow / hook.deny / hook.done など。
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

    // 【補足】後片付け。assertAll で全手順を必ず実行する。残ったフックの cgroup には cgroup.kill を書いて
    // 全プロセスを止めてから、ディレクトリを深い順に削除する（空でない cgroup ディレクトリは削除できないため）。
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
                }, http::close);
    }

    // 【補足】失敗調査用に、証拠・ログ・プロキシのログ・DB の状態を target/failsafe-reports 配下へ保存する。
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
        if (jdbc != null) {
            json.writeValue(destination.resolve("bindings.json").toFile(), jdbc.queryForList(
                    "SELECT binding_id, runtime_generation, binding_state, isolation_key FROM ma_runtime_binding WHERE tenant_id = ?", tenant));
            json.writeValue(destination.resolve("hook-executions.json").toFile(),
                    jdbc.queryForList("SELECT record_id, domain, state, runtime_state FROM ma_session_record"
                            + " WHERE tenant_id = ? AND domain = 'hook_execution'", tenant));
        }
    }
}
