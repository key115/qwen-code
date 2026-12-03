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

import static com.alibaba.qwen.code.managedagent.HostedGateTestSupport.attachment;
import static com.alibaba.qwen.code.managedagent.HostedGateTestSupport.quote;
import static com.alibaba.qwen.code.managedagent.HostedGateTestSupport.reservePort;
import static org.assertj.core.api.Assertions.assertThat;
import static org.awaitility.Awaitility.await;
import static org.junit.jupiter.api.Assertions.assertAll;

// FG13c (issues #14054/#14449): the Hook owner-restart matrix. A managed
// command Hook is a decision gate with a process behind it — the command
// runs in the Runtime worker's delegated cgroup unit and the receipt lives
// in that worker's memory. A Harness restart can read the receipt through
// the record's original owner and settle honestly; a worker loss cannot,
// and must stay unknown. These cells kill the packaged Harness, the
// durable worker and the Hook command for real against JDBC ground truth.
// FG13c（#14054、#14449）。Hook 所有者の再起動パターンを確認する。管理対象のコマンド Hook は、
// Runtime ワーカーに委譲した cgroup ユニット内のプロセスを使う判定ゲートで、受領記録はワーカーの
// メモリにある。Harness の再起動後はレコードの元の所有者を通して受領記録を読み、結果を確定できる。
// ワーカー自体が失われれば確認できないので不明のままとする。テストは同梱の Harness、永続ワーカー、
// Hook コマンドを実際に終了させ、JDBC の状態と照合する。
//
// 【補足】このファイルの役割: 「フック実行中に何かのプロセスが死んだら、フックの実行レコードはどうなるべきか」を
// 3 パターンで検証する障害注入テスト（FG = Fault Gate）。
//   1. Harness が死ぬ  → ワーカーは生きていて受領記録（receipt）を持っているので、新しい Harness 経由で結果を確定できる
//   2. ワーカーが死ぬ  → 受領記録ごと失われるので、結果は「不明（outcome_unknown）」のまま。Session は閉じさせない
//   3. フックのコマンド自体が死ぬ → non_blocking_error として確定し、failClosed によりツールは実行されない
// 【補足】登場するプロセスの関係: Spring（制御プレーン + Runtime Broker）→ Broker が起動する永続ワーカー（Node.js）
// → ワーカーが cgroup ユニット内で起動するフックのコマンド（hosted-hook-fault-process.mjs）→ その子プロセス。
// Harness（Node.js）は LLM との対話を担い、ツール実行前にワーカーへフック実行を依頼する。
// 兄弟クラス HostedHookCancelFaultGatesIT（キャンセル・タイムアウト）とほぼ同じ起動手順を使う。
@EnabledOnOs(OS.LINUX)
class HostedHookFaultGatesIT {
    private static final String PROFILE = "hosted-workspace-files/1";
    private static final String TOKEN = "hook-fault-fixture-token";
    private static final String CAPABILITY = "sha256:" + "a".repeat(64);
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

    // 【補足】パターン 1: フック実行中（30 秒保留）に Harness を SIGKILL して再起動する。
    // 期待: 1) 再起動直後の新規入力は 409 で拒否される 2) フックは最終的に allow を返して終了する
    //       3) ワーカーも Runtime 世代も変わらない（作り直していない）
    //       4) Harness の状態ルートを照会すると、元のワーカーの受領記録からレコードが settled に確定する
    @Test
    @Timeout(300)
    void fg13cHarnessKillDuringCommandSettlesFromTheOriginalReceiptOnMySql() throws Exception {
        boot("30000", "default");
        JsonNode definition = api("POST", "/v1/agents", definition(), "definition", 202);
        String session = createSession(definition.path("id").asText(), "initial");
        submit(session, "FG13_HARNESS_KILL");
        waitFor(() -> {
            assertThat(events("hook.call")).hasSize(1);
            assertThat(events("hook.child")).hasSize(1);
        });
        JsonNode hook = events("hook.call").getFirst();
        JsonNode child = events("hook.child").getFirst();
        assertThat(running(hook)).isTrue();
        assertThat(running(child)).isTrue();
        assertThat(Files.readString(cgroup(hook).resolve("cgroup.events"))).contains("populated 1");
        JsonNode executionBefore = hookExecution(session);
        String executionId = executionBefore.path("hookExecutionId").asText();
        String runtimeSessionId = executionBefore.path("runtimeSessionId").asText();
        JsonNode worker = worker(session);
        int generation = generation(session);

        // The kill must land while the gate still holds: a command that had
        // already allowed would let the old Harness settle the record, and
        // the later status read would pass without proving anything.
        // ゲートの保留中に停止させる必要がある。コマンドが先に許可済みなら、以前の Harness がレコードを
        // 確定でき、後の状態照会が検証したい事実を示さないまま成功してしまう。
        assertThat(events("hook.allow")).as("Hook still holding at the kill").isEmpty();
        replaceHarness();
        // The public POST can be refused by the control plane's active-Turn
        // check before it reaches the Harness, so it is a refusal probe, not
        // the reconciliation trigger.
        // 公開 POST は Harness に届く前にコントロールプレーンの実行中 Turn 検査で拒否され得る。
        // これは拒否の確認であり、照合を開始する契機ではない。
        submitRefused(session, "FG13_AFTER");
        waitFor(() -> assertThat(events("hook.allow")).hasSize(1));
        waitFor(() -> assertThat(running(hook)).isFalse());
        waitFor(() -> assertThat(running(child)).isFalse());
        assertThat(worker(session)).isEqualTo(worker);
        assertThat(generation(session)).isEqualTo(generation);
        // The replacement Harness holds no receipt, but the record's
        // runtimeSessionId still names the worker that does. Read the
        // operation through the Harness status route: it asks that original
        // owner and settles the record from the receipt still in the
        // worker's memory. The status route is also the attachment probe —
        // a 404 means this Harness does not serve the Session yet, and only
        // then is a passive re-attach worth asking for.
        // 後継 Harness 自身は受領記録を持たないが、レコードの runtimeSessionId はそれを保持している元の
        // ワーカーを指す。Harness の状態ルートで操作を照会すると、元の所有者に問い合わせてワーカーの
        // メモリ内の受領記録からレコードを確定する。同じ状態ルートは接続の確認にも使い、404 ならこの
        // Harness はまだ Session を提供していない。その場合だけ受動的な再接続を要求する。
        HarnessConnector connector = spring.getBean(HarnessConnector.class);
        // 【補足】ラムダ内から書き換えるため、長さ 1 の配列にしている（Java のラムダは外側のローカル変数を再代入できない）。
        long[] attachedAt = {0};
        waitFor(() -> {
            HarnessSessionRef attach = attachment(connector, session);
            if (attach != null) {
                var status = hookStatus(session, executionId, attach);
                if (status.statusCode() == 200) {
                    assertThat(json.readTree(status.body()).path("state").asText()).isEqualTo("settled");
                    return;
                }
                // A missing Session and a stale process generation both mean
                // this attachment cannot serve the route; anything else is a
                // real refusal and should fail with its own body.
                // Session の不在も古いプロセス世代も、この接続ではルートを提供できないことを表す。
                // それ以外は実際の拒否なので、固有の応答本体で失敗させる。
                assertThat(json.readTree(status.body()).path("code").asText())
                        .as("hook status: %s", status.body())
                        .isIn("hosted_session_not_found", "hosted_harness_generation_mismatch");
            }
            // A Session the coordinator already attached is resident with a
            // Hook-pending Turn, and a second passive load of it is refused;
            // retry at most once a second so that attachment can win.
            // コーディネーターが接続済みの Session は Hook 待ちの Turn とともに常駐しており、二度目の受動
            // ロードは拒否される。その接続が成立できるよう、再試行は毎秒一度までにする。
            String refusal = null;
            if (System.nanoTime() - attachedAt[0] > 1_000_000_000L) {
                attachedAt[0] = System.nanoTime();
                try {
                    connector.createOrLoad(tenant, session, true, true);
                } catch (RuntimeException refused) {
                    refusal = refused.getMessage();
                }
            }
            throw new AssertionError("no attachment is serving the Hook status route yet"
                    + (refusal == null ? "" : ": " + refusal));
        });
        waitFor(() -> assertThat(hookExecution(session).at("/run/state").asText()).isEqualTo("settled"));
        assertThat(worker(session)).isEqualTo(worker);
        assertThat(generation(session)).isEqualTo(generation);
        JsonNode executionAfter = hookExecution(session);
        assertThat(executionAfter.path("resultRef").isNull()).isFalse();
        assertThat(executionAfter.path("hookExecutionId").asText()).isEqualTo(executionId);
        assertThat(executionAfter.path("runtimeSessionId").asText()).isEqualTo(runtimeSessionId);
        assertThat(events("hook.call")).hasSize(1);
        assertThat(events("hook.allow")).hasSize(1);
        assertHookUnitsEmpty();
        assertThat(modelFailure.get()).isNull();
    }

    // 【補足】パターン 2: フックを無期限に保留させ、その間に Runtime ワーカーを SIGKILL する。
    // 期待: レコードは recovery_blocked / outcome_unknown になり、フックと子プロセスは回収処理で止められ、
    // Session のクローズは 409 または 503 で拒否される（結果不明のまま閉じると、後から整合性を確認できなくなるため）。
    @Test
    @Timeout(300)
    void fg13cWorkerKillLeavesTheHookUnknownAndKeepsTheSessionOnMySql() throws Exception {
        boot("-1", "default");
        JsonNode definition = api("POST", "/v1/agents", definition(), "definition", 202);
        String session = createSession(definition.path("id").asText(), "initial");
        submit(session, "FG13_WORKER_KILL");
        waitFor(() -> {
            assertThat(events("hook.call")).hasSize(1);
            assertThat(events("hook.child")).hasSize(1);
        });
        assertThat(events("hook.allow")).isEmpty();
        JsonNode hook = events("hook.call").getFirst();
        JsonNode child = events("hook.child").getFirst();
        JsonNode worker = worker(session);
        int generation = generation(session);

        assertThat(running(worker)).as("worker alive before SIGKILL").isTrue();
        assertThat(ProcessHandle.of(worker.path("pid").asLong()).orElseThrow().destroyForcibly()).isTrue();
        waitFor(() -> assertThat(running(worker)).isFalse());
        waitFor(() -> {
            JsonNode execution = hookExecution(session);
            assertThat(execution.at("/run/state").asText()).isEqualTo("recovery_blocked");
            assertThat(execution.at("/run/execution").asText()).isEqualTo("outcome_unknown");
        });
        assertThat(events("hook.call")).hasSize(1);
        assertThat(events("hook.allow")).isEmpty();
        // #14502's parent-death reaper empties the unit even though no
        // survivor can settle the record: the orphan can no longer change
        // the Workspace after its owner is gone.
        // #14502 の親プロセス終了時の回収処理は、レコードを確定できる生存者がいない場合にもユニットを空
        // にする。所有者が失われた後、孤立したプロセスが Workspace を変更し続けることはない。
        waitFor(() -> {
            assertThat(running(hook)).isFalse();
            assertThat(running(child)).isFalse();
            assertHookUnitsEmpty();
        });
        JsonNode refused = api("POST", "/v1/agents/sessions/" + session + "/close", null, "close", 409, 503);
        assertThat(refused.toString()).containsAnyOf("turn_active", "runtime_reconciliation_required");
        assertThat(jdbc.queryForObject("SELECT status FROM ma_session WHERE tenant_id = ? AND session_id = ?",
                String.class, tenant, session)).isNotEqualTo("CLOSED");
        assertThat(generation(session)).isEqualTo(generation);
        JsonNode after = hookExecution(session);
        assertThat(after.at("/run/state").asText()).isEqualTo("recovery_blocked");
        assertThat(after.at("/run/execution").asText()).isEqualTo("outcome_unknown");
        assertThat(modelFailure.get()).isNull();
    }

    // 【補足】パターン 3: hook-solo モード（子プロセスを作らない）でフックのコマンドだけを SIGKILL する。
    // 期待: レコードは settled・結果 non_blocking_error になり、LLM には "Hook evaluation failed." が返って
    // proof.txt の内容（PROOF）は渡らない＝ツールはブロックされた。
    @Test
    @Timeout(300)
    void fg13cCommandKillBlocksAndRecordsNonBlockingErrorOnMySql() throws Exception {
        boot("-1", "hook-solo");
        JsonNode definition = api("POST", "/v1/agents", definition(), "definition", 202);
        String session = createSession(definition.path("id").asText(), "initial");
        submit(session, "FG13_COMMAND_KILL");
        waitFor(() -> assertThat(events("hook.call")).hasSize(1));
        JsonNode hook = events("hook.call").getFirst();
        assertThat(running(hook)).isTrue();
        assertThat(Files.readString(cgroup(hook).resolve("cgroup.events"))).contains("populated 1");
        assertThat(ProcessHandle.of(hook.path("pid").asLong()).orElseThrow().destroyForcibly()).isTrue();
        waitFor(() -> assertThat(running(hook)).isFalse());
        waitFor(() -> {
            JsonNode execution = hookExecution(session);
            assertThat(execution.at("/run/state").asText()).isEqualTo("settled");
            assertThat(execution.at("/run/execution").asText()).isEqualTo("settled");
        });
        assertThat(events("hook.call")).hasSize(1);
        assertThat(events("hook.child")).isEmpty();
        assertThat(hookResult(session).path("outcome").asText()).isEqualTo("non_blocking_error");
        // The decision gate turned the killed command into a block: the tool
        // never reached the model as an executed read.
        // 判定ゲートは強制終了したコマンドを拒否として扱った。ツールが実行済みの読み取りとしてモデルに
        // 届くことはない。
        waitFor(() -> assertThat(modelRequests.toString()).contains("Hook evaluation failed."));
        assertThat(modelRequests.toString()).doesNotContain(PROOF);
        assertHookUnitsEmpty();
        assertThat(modelFailure.get()).isNull();
    }

    // 【補足】テスト環境を起動する。holdMs はフィクスチャーが判定を返すまでの待ち時間（"-1" は無期限）、
    // signalMode はフィクスチャーの動作モード（"default" は子プロセスあり、"hook-solo" は子プロセスなし）。
    // 手順: cgroup のサブツリー作成 → フィクスチャーのコピー → hooks.json（PreToolUse フック 1 件、failClosed）
    // → worker.mjs → 偽 LLM → Spring（Broker 内蔵）→ DB にワークスペース登録 → Harness 起動。
    private void boot(String holdMs, String signalMode) throws Exception {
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
        Map<String, Object> hook = new java.util.LinkedHashMap<>(Map.of("hookId", "pre", "eventName", "PreToolUse",
                "sequential", false, "failClosed", true, "async", false, "config", Map.of("type", "command", "command",
                        quote(node) + " " + quote(program.toString()) + " hook " + quote(evidence.toString())
                                + " " + quote(holdMs) + " " + quote(signalMode), "timeout", 60000)));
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

    /** The post-kill admission is refused while the Hook still runs. （強制終了後も Hook が稼働中の間は受け入れを拒否する。） */
    private void submitRefused(String session, String prompt) throws Exception {
        api("POST", "/v1/agents/sessions/" + session + "/events", Map.of("type", "agent.session.input.message",
                "input", List.of(Map.of("type", "input_text", "text", prompt))), prompt, 409);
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

    // 【補足】Harness の内部ルート GET /session/<id>/hooks/operations/<実行ID> でフック実行の状態を照会する。
    // 内部ルートは接続時に発行されたクライアント ID と Harness の起動 ID で呼び出し元を識別するため、
    // Spring のコネクターが持つ接続情報（attach）の値をヘッダーに付ける。
    private HttpResponse<String> hookStatus(String session, String executionId, HarnessSessionRef attach) throws Exception {
        var request = HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + harnessPort
                        + "/session/" + session + "/hooks/operations/" + executionId))
                // 【補足】404 などの失敗応答も呼び出し元で判定するため、ここではステータスを検査せずに返す。
                .timeout(Duration.ofSeconds(10)).header("Authorization", "Bearer " + TOKEN)
                .header("X-Qwen-Client-Id", attach.getHarnessClientId())
                .header("X-Qwen-Harness-Protocol-Version", "1")
                .header("X-Qwen-Harness-Boot-Id", attach.getHarnessBootId()).GET().build();
        return http.send(request, HttpResponse.BodyHandlers.ofString());
    }

    // 【補足】Session の Runtime バインディングの世代番号。ワーカーが作り直されると増えるので、
    // 「同じワーカーが使い続けられたか」の確認に使う。
    private int generation(String session) {
        return jdbc.queryForObject("SELECT runtime_generation FROM ma_runtime_binding WHERE tenant_id = ? AND isolation_key = ?",
                Integer.class, tenant, session);
    }

    // 【補足】Harness を SIGKILL で強制終了（終了コード 137 = 128 + 9）し、新しいプロセスとして再起動する。
    private void replaceHarness() throws Exception {
        long original = harness.pid();
        harness.destroyForcibly();
        assertThat(harness.waitFor(10, TimeUnit.SECONDS)).isTrue();
        assertThat(harness.exitValue()).isEqualTo(137);
        startHarness();
        assertThat(harness.pid()).isNotEqualTo(original);
    }

    // 【補足】Harness（qwen CLI の serve）を起動する。HOME は起動ごとに新しく作り、前回の状態を持ち越さない。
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
                "http://127.0.0.1:" + brokerPort, "--managed-runtime-broker-token", TOKEN)
                // 【補足】作業ディレクトリは decoy（囮）。拡張が誤ってここで動いても workspace とは区別できる。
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

    // 【補足】偽 LLM。最後の "FG13_..." プロンプトを取り出し、まだツール結果が無ければ read_file(proof.txt) を呼ぶ
    // （その前に PreToolUse フックが走る）。ツール結果が返ってきたら "FG13_DONE_<プロンプト>" で終える。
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
                    && List.of("FG13_HARNESS_KILL", "FG13_WORKER_KILL", "FG13_COMMAND_KILL").contains(prompt);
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

    // 【補足】/proc/<pid>/stat を読み、同じプロセス（OS 起動 ID と起動時刻が一致）がゾンビでなく生きているかを判定する。
    // PID は再利用され得るので、PID だけでなく起動時刻も比べる。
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

    // 【補足】プロセスが記録した /proc/self/cgroup の値（"0::/..."）から cgroup のディレクトリを求め、
    // それがフック用サブツリーの配下にあることを確認する。
    private Path cgroup(JsonNode process) {
        Path path = Path.of("/sys/fs/cgroup" + process.path("cgroup").asText().substring(3));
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

    // 【補足】フィクスチャーの証拠ファイル（JSON Lines）から指定種別の行を取り出す（hook.call / hook.child / hook.allow など）。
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

    // 【補足】Awaitility で最大 60 秒、アサーションが通るまで繰り返す。接続拒否と DB ロック競合は一時的として無視し、
    // 偽 LLM の失敗があれば即座に打ち切る。
    private void waitFor(org.junit.jupiter.api.function.Executable assertion) {
        await().atMost(Duration.ofSeconds(60))
                .ignoreExceptionsMatching(e -> e instanceof java.net.ConnectException
                        || e instanceof CannotAcquireLockException)
                .failFast(() -> {
                    if (modelFailure.get() != null) {
                        throw new AssertionError("Model fixture: " + temporary, modelFailure.get());
                    }
                })
                .untilAsserted(assertion::execute);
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
                }, http::close);
    }

    // 【補足】失敗調査用に、証拠・Harness のログ・DB の状態を target/failsafe-reports 配下へ保存する。
    private void saveEvidence() throws Exception {
        if (temporary == null) {
            return;
        }
        Path destination = Files.createDirectories(Path.of("target/failsafe-reports/hosted-hook-fault-evidence", tenant));
        System.out.println("HOSTED_HOOK_FAULT_EVIDENCE " + destination.toAbsolutePath());
        json.writeValue(destination.resolve("model-requests.json").toFile(), modelRequests);
        for (String name : List.of("processes.jsonl", "harness-1.log", "harness-2.log")) {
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
