package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.config.runtime.EmbeddedRuntimeBroker;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionCreationCommand;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceTestStorage;
import com.alibaba.qwen.code.managedagent.session.HarnessEventProjector;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.boot.builder.SpringApplicationBuilder;
import org.springframework.boot.web.servlet.context.ServletWebServerApplicationContext;
import org.springframework.jdbc.core.JdbcTemplate;

import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.FileTime;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.TimeUnit;
import java.util.function.IntFunction;

import static com.alibaba.qwen.code.managedagent.HostedGateTestSupport.reservePort;
import static org.assertj.core.api.Assertions.assertThat;

// FG8 (issues #14054/#14163): multi-process fault gates for monitor_run
// and the child_run shell kind — the capabilities #13889 enabled without
// a fault round. FG8a gates reply loss (retries must resolve through the
// original identity); FG8b gates store failures (a rejected commit inside
// a real transaction leaves zero OS effects); FG8d gates cancellation and
// the routine/drain release split; FG8e gates SSE continuity across
// abort/resume; FG8f gates output delivery under publisher loss; FG8c
// gates process crashes — the Harness, the managed worker, or the
// background process killed (or stopped) for real under a live run. Real
// packaged Harness, real MySQL, JDBC ground truth.
// FG8（#14054、#14163）。#13889 で有効になり、まだ障害検査を受けていなかった monitor_run と
// child_run の shell 種別を、複数プロセスで検証する。FG8a は応答消失後に元の識別情報で解決する再
// 試行、FG8b は実トランザクションでのコミット拒否後に OS 上の副作用が残らないことを確認する。FG8d
// はキャンセルと通常・ドレイン時の解放の区別、FG8e は SSE の切断・再開時の連続性、FG8f は公開側を失
// ったときの出力配送を扱う。FG8c は実行中に Harness、管理対象ワーカー、バックグラウンドプロセスを
// 実際に強制終了または一時停止する。同梱 Harness と実際の MySQL を使い、JDBC で確定状態を確認する。
class HostedMonitorRunFaultGatesIT {
    private final ObjectMapper json = new ObjectMapper();

    @TempDir
    private Path temporary;

    private ServletWebServerApplicationContext spring;
    private HttpServer gateServer;

    @AfterEach
    void tearDown() {
        try {
            if (spring != null) {
                spring.close();
                spring = null;
            }
        } finally {
            // The gate server's dispatcher thread and loopback socket must
            // not survive a Spring close that throws — a kill case leaves
            // broker-supervised children alive, so a throwing close is not
            // exotic here.
            // Spring の終了で例外が出ても、検査サーバーのディスパッチ用スレッドとループバックソケットを残
            // してはいけない。強制終了のケースでは Broker 管理下の子プロセスが存続するため、終了時の例外も
            // 想定内である。
            if (gateServer != null) {
                gateServer.stop(0);
                gateServer = null;
            }
        }
    }

    @Test
    @Timeout(600)
    void fg8eStreamGapsStayContinuousAcrossAbortAndResumeOnMySql()
            throws Exception {
        runLetter("fg8e", List.of("public-run-resume", "webshell-run-resume",
                "public-monitor-resume", "webshell-monitor-resume"));
    }

    @Test
    @Timeout(600)
    void fg8fOutputDeliveryStaysConsistentAcrossPublisherLossOnMySql()
            throws Exception {
        runLetter("fg8f", List.of("publisher-kill-mid-capture",
                "in-flight-cap", "receipt-drop-after-watermark"));
    }

    @Test
    @Timeout(600)
    void fg8aLostRepliesResolveThroughTheOriginalIdentityOnMySql()
            throws Exception {
        runLetter("fg8a", List.of("dispatch-reply", "monitor-stop-reply",
                "capture-commit-reply", "observation-advance-reply"));
    }

    @Test
    @Timeout(600)
    void fg8bStoreFailuresLeaveNoOsEffectsOnMySql() throws Exception {
        runLetter("fg8b", List.of("invocation-commit", "process-ledger-commit",
                "manifest-commit", "page-envelope-commit"));
    }

    @Test
    @Timeout(600)
    void fg8dCancellationAndDrainSettleHonestlyOnMySql() throws Exception {
        runLetter("fg8d", List.of("cancel-before-start",
                "cancel-during-capture", "cancel-status-unavailable",
                "cancel-reply-lost", "routine-release-refusal",
                "drain-release"));
    }

    @Test
    @Timeout(600)
    void fg8cProcessCrashesNeverDuplicateOrFabricateOnMySql()
            throws Exception {
        runLetter("fg8c", List.of("harness-kill-dispatch",
                "harness-kill-capture", "worker-kill", "worker-stop",
                "process-kill", "generation-remint", "monitor-worker-kill"));
    }

    /** Trigger rows this letter installed for FG8b (dropped after it). （FG8b のためにこのケースが作成したトリガーの行。終了後に削除する。） */
    private List<String> fg8bTriggers;

    // FG8g (H4f-c): the public task cancel of a live background Shell and
    // of a live Monitor watch — the Stage F cancellation gate the H3 kinds
    // owe now that they advertise cancel.
    // FG8g（H4f-c）。稼働中のバックグラウンド Shell と Monitor の監視を公開タスクとしてキャンセル
    // する。これら H3 の種別がキャンセル対応を告知するのに伴い、Stage F のキャンセル検査を行う。
    @Test
    @Timeout(600)
    void fg8gPublicTaskCancelStopsTheLiveProcessOnMySql() throws Exception {
        runLetter("fg8g", List.of("cancel-run", "cancel-monitor"));
    }

    private void runLetter(String letter, List<String> allCases)
            throws Exception {
        assertThat(System.getProperty("mysql.url"))
                .as("FG8 requires -Dmysql.url").startsWith("jdbc:mysql:");
        assertThat(System.getProperty("mysql.user"))
                .as("FG8 requires -Dmysql.user").isNotBlank();
        assertThat(System.getProperty("node.executable"))
                .as("Pass -Dnode.executable").isNotBlank();
        String selected = System.getProperty("qwen." + letter + ".case");
        List<String> cases = allCases;
        if (selected != null) {
            assertThat(cases).contains(selected);
            cases = List.of(selected);
        }
        temporary = temporary.toRealPath();
        Path casesRoot = Path.of(System.getProperty("user.dir"), "target",
                "fg8-cases", letter);
        deleteRecursively(casesRoot);
        Files.createDirectories(casesRoot);
        String tenant = UUID.randomUUID().toString();
        Path cli = cliEntry();
        String node = System.getProperty("node.executable");
        Files.createDirectory(temporary.resolve("runtime"));
        // The publication service base-url must name the public connector
        // before boot, so the port is pinned rather than ephemeral.
        // 起動前に公開サービスの base-url が公開コネクターを指す必要があるため、固定ポートを使う。
        int port = reservePort();

        var arguments = new ArrayList<>(List.of("--server.address=127.0.0.1",
                "--server.port=" + port,
                "--spring.datasource.url=" + System.getProperty("mysql.url"),
                "--spring.datasource.driver-class-name=com.mysql.cj.jdbc.Driver",
                "--spring.datasource.username="
                        + System.getProperty("mysql.user"),
                "--spring.datasource.password="
                        + System.getProperty("mysql.password", ""),
                "--qwen.managed-agent.session-store.enabled=true"));
        arguments.addAll(HostedGateTestSupport.toolPublicationArgs(port,
                "fg8-fixture", 1073741824));
        arguments.addAll(List.of(
                "--qwen.managed-agent.harness.enabled=false",
                "--qwen.managed-agent.harness.capability-digest=sha256:"
                        + "a".repeat(64),
                "--qwen.managed-agent.runtime-broker.enabled=true",
                "--qwen.managed-agent.runtime-broker.token=hosted-tools-broker-token",
                "--qwen.managed-agent.runtime-broker.durable-local-process=false",
                "--qwen.managed-agent.runtime-broker.trusted-local-reboot-recovery=false",
                "--qwen.managed-agent.runtime-broker.verified-workspace-recovery-enabled="
                        + "Linux".equals(System.getProperty("os.name")),
                "--qwen.managed-agent.runtime-broker.workspace-cwd="
                        + temporary,
                "--qwen.managed-agent.runtime-broker.state-directory="
                        + temporary.resolve("runtime"),
                "--qwen.managed-agent.runtime-broker.credential-key-id=test",
                "--qwen.managed-agent.runtime-broker.credential-key=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
                "--qwen.managed-agent.runtime-broker.node-executable=" + node,
                "--qwen.managed-agent.runtime-broker.worker-entry=" + cli,
                // SQL polling outside the receive window forces the live hub
                // to carry delivery, like FG6e.
                // 受信の観測区間外に SQL ポーリングが来るようにし、FG6e と同様に稼働中のハブ自身による配送を
                // 確認する。
                "--qwen.managed-agent.events.poll-interval=60s",
                "--qwen.managed-agent.events.heartbeat-interval=60s"));
        List<Path> workspaces = new ArrayList<>();
        for (int index = 0; index < cases.size(); index++) {
            // Per-case evidence lives under target/fg8-cases/ — the CI
            // artifact carries it (the FG7 lesson: evidence in @TempDir
            // evaporates before anyone can diagnose a lane failure).
            // ケースごとの証跡は target/fg8-cases/ に保存し、CI の成果物に含める。FG7 では @TempDir
            // の証跡が失敗原因を調べられる前に消えてしまったためである。
            Path workspace = Files.createDirectory(
                    casesRoot.resolve(cases.get(index)));
            workspaces.add(workspace);
            String prefix = "--qwen.managed-agent.runtime-broker.workspace-mounts["
                    + index + "].";
            arguments.add(prefix + "tenant-id=" + tenant);
            arguments.add(prefix + "storage-id=storage-" + index);
            arguments.add(prefix + "root=" + workspace);
            Files.createDirectory(workspace.resolve("child"));
            // The storage guard's fail-closed identity check refuses a
            // mount root whose mtime still equals its birth time.
            // ストレージガードの識別情報の検査は、更新時刻と作成時刻がまだ一致しているマウントルートを、
            // 安全を確認できないものとして拒否する。
            Files.setLastModifiedTime(workspace, FileTime.fromMillis(1));
        }
        var application = new SpringApplicationBuilder(
                ManagedAgentServerApplication.class);
        application.initializers(context -> {
            context.getBeanFactory().registerSingleton("fg8Authentication",
                    HostedGateTestSupport.authentication(tenant,
                            "fg8-fixture"));
            // The publication object store is gated on a real OSS client;
            // the inline-capture fixture proves access control and never
            // touches the network (the HostedPublicWorkspaceIT pattern).
            // 公開用オブジェクトストアの有効化には実際の OSS クライアントが必要である。
            // インラインキャプチャーのフィクスチャーは HostedPublicWorkspaceIT と同じくネットワークを使わ
            // ず、アクセス制御を検証する。
            HostedGateTestSupport.stubPublicationOss(context,
                    new java.util.concurrent.ConcurrentHashMap<>(),
                    "fg8-oss-fixture");
        });
        spring = (ServletWebServerApplicationContext) application.run(
                arguments.toArray(String[]::new));
        JdbcTemplate jdbc = spring.getBean("managedJdbcTemplate", JdbcTemplate.class);
        ManagedAgentStore store = spring.getBean(ManagedAgentStore.class);
        EmbeddedRuntimeBroker broker = spring.getBean(
                EmbeddedRuntimeBroker.class);
        if ("Linux".equals(System.getProperty("os.name"))) {
            var guard = spring.getBean(
                    com.alibaba.qwen.code.managedagent.persistence.WorkspaceStorageGuard.class);
            for (int index = 0; index < cases.size(); index++) {
                guard.register(tenant, "storage-" + index,
                        UUID.randomUUID().toString());
            }
        } else {
            // register() is gated on its Linux identity probe; everywhere
            // else the fixture owes the broker the storage ledger rows a
            // finished registration leaves behind, or claim() refuses every
            // acquire as workspace_unavailable.
            // register() は Linux 上の識別確認を条件としている。他の環境では、登録完了時に残るストレージ
            // 台帳行をフィクスチャーが Broker に用意する。これらがないと claim() はすべての取得を
            // workspace_unavailable で拒否する。
            for (int index = 0; index < cases.size(); index++) {
                WorkspaceTestStorage.register(jdbc, tenant, "storage-" + index);
            }
        }
        var sessions = new ArrayList<Map<String, Object>>();
        for (int index = 0; index < cases.size(); index++) {
            String workspaceId = "workspace-" + index;
            jdbc.update("INSERT INTO ma_workspace (tenant_id,"
                    + " workspace_id, workspace_generation, storage_id,"
                    + " display_name, config_ref, policy_ref, state) VALUES"
                    + " (?, ?, 1, ?, 'Workspace', ?, ?, 'ACTIVE')", tenant,
                    workspaceId, "storage-" + index,
                    WorkspaceExecutionProfile.CONFIG_REF,
                    WorkspaceExecutionProfile.POLICY_REF);
            jdbc.update("INSERT INTO ma_workspace_access (tenant_id,"
                    + " workspace_id, actor_id, role) VALUES (?, ?, ?,"
                    + " 'OPERATOR')", tenant, workspaceId,
                    "actor".getBytes(StandardCharsets.UTF_8));
            var created = store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                    .tenantId(tenant)
                    .actorId("actor")
                    .idempotencyKey("create-" + index)
                    .requestDigest("sha256:" + "a".repeat(64))
                    .agentId("qwen-code")
                    .selection(new WorkspaceSelection(workspaceId, "child"))
                    .build());
            sessions.add(Map.of("name", cases.get(index), "sessionId",
                    created.sessionId(), "workspaceId", workspaceId,
                    "directory",
                    workspaces.get(index).resolve("child").toString()));
        }
        if (letter.equals("fg8b")) {
            installFg8bTriggers(jdbc, tenant, sessions);
        }
        gateServer = HttpServer.create(new InetSocketAddress("127.0.0.1", 0),
                0);
        HostedMonitorRunProbe probe = new HostedMonitorRunProbe(jdbc, tenant,
                broker, store, spring.getBean(HarnessEventProjector.class),
                gateServer);
        gateServer.start();
        try (probe) {
            Path config = temporary.resolve("driver.json");
            Path resultFile = temporary.resolve("results.json");
            Map<String, Object> driverConfig = new LinkedHashMap<>();
            driverConfig.put("letter", letter);
            driverConfig.put("tenantId", tenant);
            driverConfig.put("storeUrl", "http://127.0.0.1:"
                    + spring.getWebServer().getPort());
            driverConfig.put("brokerUrl", "http://127.0.0.1:"
                    + spring.getWebServer().getPort());
            driverConfig.put("statusGateUrl", "http://127.0.0.1:"
                    + gateServer.getAddress().getPort());
            driverConfig.put("cases", sessions);
            driverConfig.put("resultFile", resultFile.toString());
            json.writeValue(config.toFile(), driverConfig);
            Path log = casesRoot.resolve("driver.log");
            Process driver = new ProcessBuilder(node, "--import", "tsx",
                    "integration-tests/helpers/hosted-monitor-run-fault-driver.ts",
                    config.toString()).directory(repoRoot().toFile())
                    .redirectErrorStream(true).redirectOutput(log.toFile())
                    .start();
            try {
                boolean finished = driver.waitFor(480, TimeUnit.SECONDS);
                String output = Files.exists(log) ? Files.readString(log) : "";
                if (!finished) {
                    driver.destroyForcibly();
                }
                assertThat(finished)
                        .as(letter + " driver timed out:\n%s", output)
                        .isTrue();
                assertThat(driver.exitValue())
                        .as(letter + " driver output:\n%s", output).isZero();
                String sentinel = switch (letter) {
                    case "fg8a" -> "FG8_REPLY_LOSS_OK";
                    case "fg8b" -> "FG8_STORE_FAILURE_OK";
                    case "fg8c" -> "FG8_PROCESS_CRASH_OK";
                    case "fg8d" -> "FG8_CANCEL_DRAIN_OK";
                    case "fg8f" -> "FG8_OUTPUT_DELIVERY_OK";
                    case "fg8g" -> "FG8_TASK_CANCEL_OK";
                    default -> "FG8_STREAM_GAPS_OK";
                };
                assertThat(output).contains(sentinel);
                JsonNode reports = json.readTree(
                        Files.readString(resultFile));
                assertThat(reports).hasSize(cases.size());
                for (int index = 0; index < cases.size(); index++) {
                    assertCase(letter, jdbc, tenant, sessions.get(index),
                            reports.get(index));
                }
            } finally {
                // The triggers must go down on the failure path too: an
                // armed BEFORE INSERT survives for the rest of the fork.
                // 失敗経路でもトリガーを解除する。設定済みの BEFORE INSERT は、放置すると同じフォークの残り
                // のテストにも効き続ける。
                if (letter.equals("fg8b")) {
                    dropFg8bTriggers(jdbc);
                }
                driver.descendants()
                        .forEach(process -> process.destroyForcibly());
                if (driver.isAlive()) {
                    driver.destroyForcibly();
                }
            }
        }
    }

    // FG8b's fault source: a test-only trigger per case, scoped to that
    // case's session rows, permanently refusing the case's commit kind
    // inside a real transaction — a fire-once-then-disarm arm would let
    // the next commit heal over the very blocking the issue gates. Each
    // fire also writes fg8b_fire (MyISAM, so the row survives the
    // signalled rollback): the broker flattens this SQLException into
    // runtime_broker_internal_error, so unlike FG7B the marker text never
    // reaches captured output and the fire count is the attribution.
    // FG8b での障害の発生元。ケースごとにテスト専用のトリガーを用意し、その Session の行に限定して指定
    // 種別のコミットを実際のトランザクション内で継続して拒否する。一度だけ拒否して解除すると、
    // 検証対象のブロック状態が次のコミットで解消されてしまう。発生するたびに MyISAM の fg8b_fire
    // 行も書き、エラーによるロールバックの後にも記録を残す。Broker はこの SQLException を一律
    // runtime_broker_internal_error にするため、FG7B と異なり目印のテキストは出力に残らない。
    // 発生回数で拒否の由来を確かめる。
    private void installFg8bTriggers(JdbcTemplate jdbc, String tenant,
            List<Map<String, Object>> sessions) {
        fg8bTriggers = new ArrayList<>();
        jdbc.execute("CREATE TABLE fg8b_fire (case_name VARCHAR(64)"
                + " NOT NULL, fired_at TIMESTAMP(6) NOT NULL DEFAULT"
                + " CURRENT_TIMESTAMP(6)) ENGINE = MyISAM");
        for (Map<String, Object> session : sessions) {
            String name = session.get("name").toString();
            String sessionId = session.get("sessionId").toString();
            String table;
            String condition;
            String marker;
            switch (name) {
                case "invocation-commit":
                    table = "ma_tool_execution";
                    condition = "NEW.harness_session_id = '" + sessionId
                            + "' AND NEW.execution_call_id NOT LIKE"
                            + " '%:process'";
                    marker = "FG8B_INVOCATION_COMMIT";
                    break;
                case "process-ledger-commit":
                    table = "ma_tool_execution";
                    condition = "NEW.harness_session_id = '" + sessionId
                            + "' AND NEW.execution_call_id LIKE '%:process'";
                    marker = "FG8B_PROCESS_LEDGER_COMMIT";
                    break;
                case "manifest-commit":
                    table = "ma_resource";
                    // The capture's prepare publishes an initial empty
                    // manifest (executionStatus 'unknown'); it must land,
                    // or the worker never starts. The arm targets the
                    // manifest that closes the run: a settled execution.
                    // キャプチャーの準備時に executionStatus が unknown の空の初期マニフェストを公開する。
                    // これが届かないとワーカーは起動しない。本ケースが対象にするのは、実行の確定とともに閉じる
                    // 最後のマニフェストである。
                    condition = "NEW.session_id = '" + sessionId
                            + "' AND NEW.kind"
                            + " = 'managed-tool-result-manifest'"
                            + " AND CONVERT(NEW.inline_bytes USING utf8mb4)"
                            + " LIKE '%\"executionStatus\":\"success\"%'";
                    marker = "FG8B_MANIFEST_COMMIT";
                    break;
                case "page-envelope-commit":
                    table = "ma_resource";
                    condition = "NEW.session_id = '" + sessionId
                            + "' AND NEW.kind = 'managed-tool-result-page'";
                    marker = "FG8B_PAGE_ENVELOPE_COMMIT";
                    break;
                default:
                    throw new IllegalStateException(name);
            }
            String trigger = "fg8b_"
                    + UUID.randomUUID().toString().replace("-", "");
            fg8bTriggers.add(trigger);
            // ma_tool_execution has no tenant column: the session scope
            // inside each condition is the fence.
            // ma_tool_execution にはテナント列がないため、各条件の中で Session のスコープに限定する。
            jdbc.execute("CREATE TRIGGER " + trigger + " BEFORE INSERT ON "
                    + table + " FOR EACH ROW BEGIN IF " + condition
                    + " THEN INSERT INTO fg8b_fire (case_name) VALUES ('"
                    + name + "'); SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT"
                    + " = '" + marker + "'; END IF; END");
        }
    }

    private void dropFg8bTriggers(JdbcTemplate jdbc) {
        if (fg8bTriggers != null) {
            for (String trigger : fg8bTriggers) {
                jdbc.execute("DROP TRIGGER IF EXISTS " + trigger);
            }
            fg8bTriggers = null;
        }
        jdbc.execute("DROP TABLE IF EXISTS fg8b_fire");
    }

    // FG8c per-case ground truth: the signal the driver delivered (the fault
    // fired), the execution ledger's one `:process` row, the Session's
    // Runtime binding and slot (one generation, never re-minted), and the
    // capability record — which may stay open, but never settles on
    // evidence nobody produced.
    // FG8c のケースごとの確認事項。ドライバーがシグナルを配送した証拠、実行台帳に一つだけある
    // :process 行、Session の Runtime バインディングとスロット（世代は一つで再発行なし）、機能レコード
    // を確認する。レコードは未完了でもよいが、誰も得ていない証跡に基づいて確定してはいけない。
    private void assertCrashCase(JdbcTemplate jdbc, String tenant,
            Map<String, Object> session, JsonNode report) throws Exception {
        String sessionId = session.get("sessionId").toString();
        String name = session.get("name").toString();
        String promptId = report.path("promptId").asText();
        assertThat(report.path("case").asText()).isEqualTo(name);
        JsonNode signal = report.path("signals").path(0);
        String fault = switch (name) {
            case "harness-kill-dispatch", "harness-kill-capture" ->
                "harness SIGKILL";
            case "process-kill" -> "background SIGKILL";
            case "worker-stop" -> "worker SIGSTOP";
            default -> "worker SIGKILL";
        };
        assertThat(signal.path("process").asText() + " "
                + signal.path("signal").asText()).as(name + " fault fired")
                .isEqualTo(fault);
        // No duplicate dispatch across every boot, reload and later prompt.
        // どの起動・再ロード・後続プロンプトをまたいでも、ディスパッチは重複しない。
        assertThat(report.path("starts").asInt()).as(name + " one :start")
                .isEqualTo(1);
        assertProcessRows(jdbc, sessionId, name, 1);
        Map<String, Object> process = jdbc.queryForMap(
                "SELECT execution_state, execution_status,"
                        + " CAST(result_json AS CHAR) AS result_json,"
                        + " CAST(loss_evidence_id AS CHAR) AS loss_evidence_id,"
                        + " abandoned_at FROM ma_tool_execution WHERE"
                        + " harness_session_id = ? AND execution_call_id"
                        + " LIKE '%:process'", sessionId);
        JsonNode evidence = process.get("result_json") == null
                ? json.missingNode()
                : json.readTree(process.get("result_json").toString())
                        .path("evidence");
        var bindings = jdbc.queryForList(
                "SELECT CAST(binding_id AS CHAR) AS binding_id, request_id,"
                        + " binding_state, runtime_generation,"
                        + " stop_evidence_json IS NOT NULL AS stopped,"
                        + " loss_evidence_json IS NOT NULL AS lost FROM"
                        + " ma_runtime_binding WHERE tenant_id = ? AND"
                        + " isolation_key = ?", tenant, sessionId);
        // A dead generation is never silently re-minted: whatever the case
        // killed, the Session holds exactly the one binding it began with.
        // ケースでどのプロセスを終了させたとしても、Session が持つバインディングは当初の一つだけである。
        // 失われた世代を黙って再作成しない。
        assertThat(bindings).as(name + " one binding").hasSize(1);
        var binding = bindings.getFirst();
        assertThat(((Number) binding.get("runtime_generation")).longValue())
                .as(name + " generation").isEqualTo(1);
        var slot = jdbc.queryForMap("SELECT last_generation,"
                + " CAST(active_binding_id AS CHAR) AS active_binding_id"
                + " FROM ma_runtime_slot WHERE request_id = ?",
                binding.get("request_id"));
        assertThat(((Number) slot.get("last_generation")).longValue())
                .as(name + " slot generation").isEqualTo(1);
        assertThat(slot.get("active_binding_id")).as(name + " slot binding")
                .isEqualTo(binding.get("binding_id"));
        String runtimeSessionState = jdbc.queryForObject(
                "SELECT session_state FROM ma_runtime_session WHERE"
                        + " tenant_id = ? AND harness_session_id = ? AND"
                        + " runtime_session_id = ?", String.class, tenant,
                sessionId, promptId);
        boolean monitor = name.equals("monitor-worker-kill");
        JsonNode record = HostedGateTestSupport.extensionRecord(jdbc, tenant, sessionId,
                monitor ? "monitor_run" : "child_run");
        JsonNode close = report.path("close");
        switch (name) {
            case "harness-kill-dispatch" -> {
                assertThat(report.path("committedStartDropped").asBoolean())
                        .as(name + " the committed :start reply was lost")
                        .isTrue();
                // Cold load refuses the unsettled launch turn, by its tag.
                // コールドロードは、未確定の起動ターンをそのタグに基づいて拒否する。
                assertThat(report.path("reload").path("status").asInt())
                        .isEqualTo(409);
                assertThat(report.path("reload").path("code").asText())
                        .isEqualTo("hosted_turn_recovery_required");
                assertThat(report.path("reload").path("reason").asText())
                        .isEqualTo("turn_unsettled");
                // The refusal dispatched nothing: its broker traffic is
                // reads only (the never-started probe's status read), and
                // the model was never asked to plan again.
                // 拒否によってディスパッチは生じない。Broker との通信は未開始の検査に対する状態照会だけで、
                // モデルにも再計画を依頼しない。
                assertThat(report.path("reloadOps").findValuesAsText("op"))
                        .as(name + " cold load broker traffic")
                        .containsOnly("status");
                assertThat(report.path("modelCalls").asInt()).isEqualTo(1);
                assertThat(report.path("bgAliveAfterReload").asBoolean())
                        .as(name + " the refusal left the run alone").isTrue();
                // The outcome stays unknown: no terminal event, no settle.
                // 結果は不明のままであり、終端イベントも結果の確定もない。
                assertThat(record.path("run").path("state").asText())
                        .isEqualTo("running");
                assertThat(record.path("run").path("execution").asText())
                        .isEqualTo("dispatch_started");
                assertThat(record.path("stopReason").isNull()).isTrue();
                assertThat(process.get("execution_state"))
                        .isEqualTo("PREPARED");
                assertThat(journalKinds(jdbc, tenant, sessionId))
                        .as(name + " no terminal event")
                        .doesNotContain("turn.settled");
            }
            case "harness-kill-capture" -> {
                assertThat(report.path("reload").path("status").asInt())
                        .as(name + " a settled launch reloads").isEqualTo(200);
                // The reload restored the held Runtime and dispatched nothing.
                // 再ロードは保持していた Runtime を復元し、何もディスパッチしなかった。
                assertThat(report.path("reloadOps")).hasSize(3);
                assertThat(report.path("reloadOps").get(0).path("op").asText())
                        .isEqualTo("publisher");
                assertThat(report.path("reloadOps").get(1).path("op").asText())
                        .isEqualTo("/internal/runtime-broker/v1/harness-sessions/" + sessionId + "/staged-deliveries/list");
                assertThat(report.path("reloadOps").get(2).path("op").asText())
                        .isEqualTo("active-holds");
                assertThat(report.path("bgAliveAfterReload").asBoolean())
                        .isTrue();
                // The restored obligation: the reloaded close drained the
                // run its process never saw, and that drain is what ended it.
                // 引き継いだ責務を確認する。再ロード後のクローズ処理が、自身のプロセスでは見ていない実行を
                // ドレインし、そのドレインによって実行が終了した。
                assertThat(close.path("status").asInt()).isEqualTo(204);
                assertThat(close.path("releases")).hasSize(1);
                JsonNode release = close.path("releases").path(0);
                assertThat(release.path("runtimeSessionId").asText())
                        .isEqualTo(promptId);
                assertThat(release.path("drain").asBoolean()).isTrue();
                assertThat(release.path("status").asInt()).isEqualTo(200);
                assertThat(report.path("bgAliveAfterClose").asBoolean())
                        .as(name + " the restored drain stopped the run")
                        .isFalse();
                assertThat(process.get("execution_state"))
                        .isEqualTo("SETTLED");
                assertThat(process.get("execution_status"))
                        .isEqualTo("error");
                assertThat(evidence.path("exitCode").isNull()).isTrue();
                assertThat(evidence.path("exitSignal").asText())
                        .as(name + " ended by the platform's stop")
                        .isIn("SIGTERM", "SIGKILL");
                assertThat(runtimeSessionState).isEqualTo("RELEASED");
                // Nobody observed that end on the record's side: it stays
                // open rather than settling on evidence it never received.
                // レコード側では終了を観測していないため、届いていない証跡で確定せず、未完了の状態を保つ。
                assertThat(record.path("run").path("state").asText())
                        .isEqualTo("running");
                assertThat(record.path("stopReason").isNull()).isTrue();
                // The durable prefix stays byte-identical and readable, and
                // nothing lands once the dead writer is fenced: the count
                // taken after the reload opened a new writer is the last.
                // 永続化済みの先頭部分はバイト単位で同一のまま読み取れる。停止済みの書き込み側が排除された
                // 後に追加はなく、再ロードで新しい書き込み側を開いた後の件数が最終値になる。
                assertThat(report.path("segmentsAtReload").asInt())
                        .as(name + " killed mid-capture")
                        .isGreaterThanOrEqualTo(3);
                verifyOutputChain(jdbc, tenant, sessionId, false);
                assertThat(loadOutputRows(jdbc, tenant, sessionId).byId()
                        .values().stream().filter(row -> row.get("kind")
                                .equals("managed-tool-result-content")
                                && ((Number) row.get("byte_length"))
                                        .intValue() == SEGMENT_BYTES)
                        .count())
                        .as(name + " no segment once the dead writer fenced")
                        .isEqualTo(report.path("segmentsAtReload").asLong());
            }
            case "worker-kill", "generation-remint", "monitor-worker-kill" -> {
                // The close's drain cannot prove the release over a dead
                // worker: the broker defers it, the Session still retires.
                // ワーカーが停止するとクローズ時のドレインでは解放を証明できないため、Broker は解放を延期
                // する。Session 自体の廃止は進む。
                assertThat(close.path("status").asInt()).isEqualTo(204);
                assertThat(close.path("releases")).hasSize(1);
                JsonNode release = close.path("releases").path(0);
                assertThat(release.path("runtimeSessionId").asText())
                        .isEqualTo(promptId);
                assertThat(release.path("drain").asBoolean()).isTrue();
                assertThat(release.path("status").asInt()).isEqualTo(503);
                assertThat(release.path("code").asText())
                        .isEqualTo("runtime_reconciliation_required");
                // The hold is never released without evidence: the binding
                // is lost with no stop proof, its slot stays pinned, and the
                // Runtime Session is not released.
                // 証跡なしに保持は解放しない。バインディングは停止証明のないまま喪失し、そのスロットは固定さ
                // れ、Runtime Session も解放されない。
                assertThat(binding.get("binding_state")).isEqualTo("LOST");
                assertThat(((Number) binding.get("stopped")).intValue())
                        .as(name + " no stop evidence").isZero();
                assertThat(runtimeSessionState).isNotEqualTo("RELEASED");
                if (name.equals("generation-remint")) {
                    // Each later reach for the Runtime meets the loss, first
                    // as the dead worker, then as the lost generation; the
                    // foreground Shells never ran anywhere.
                    // その後の Runtime への各アクセスは、初めは停止したワーカー、続いて失われた世代として喪失
                    // を検出する。フォアグラウンドの Shell はどこでも実行されていない。
                    assertThat(refusals(report.path("postCrash").path(0)))
                            .containsExactly(
                                    "warm 503 runtime_provision_failed");
                    assertThat(refusals(report.path("postCrash").path(1)))
                            .containsExactly(
                                    "warm 503 runtime_broker_runtime_lost");
                    assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM"
                            + " ma_tool_execution WHERE harness_session_id"
                            + " = ?", Integer.class, sessionId))
                            .as(name + " nothing ran on the lost generation")
                            .isEqualTo(2);
                    assertThat(((Number) binding.get("lost")).intValue())
                            .as(name + " loss evidence").isOne();
                    // The lost generation's unsettled hold is abandoned
                    // against the loss — never settled as an exit.
                    // 失われた世代に属する未確定の保持は、喪失に基づいて断念する。正常な終了として確定すること
                    // はない。
                    assertThat(process.get("execution_state"))
                            .isEqualTo("ABANDONED");
                    assertThat(process.get("abandoned_at")).isNotNull();
                    assertThat(process.get("loss_evidence_id"))
                            .isEqualTo(binding.get("binding_id")
                                    + ":1:journal-lost");
                    assertThat(process.get("result_json")).isNull();
                } else {
                    assertThat(process.get("execution_state"))
                            .isEqualTo("PREPARED");
                }
                if (monitor) {
                    // The idle stop asked the worker the Runtime lost; the
                    // refusal parks the watch instead of settling a stop
                    // the physical side never confirmed (#13896).
                    // アイドル時の停止要求が Runtime の失ったワーカーに向けられた。実プロセスで確認できなかっ
                    // た停止を確定せず、拒否によって監視を保留する（#13896）。
                    assertThat(report.path("monitorStops")).isNotEmpty();
                    for (JsonNode stop : report.path("monitorStops")) {
                        assertThat(stop.path("status").asInt())
                                .as(name + " monitor-stop refused")
                                .isGreaterThanOrEqualTo(400);
                    }
                    assertThat(record.path("run").path("state").asText())
                            .isEqualTo("recovery_blocked");
                    assertThat(record.path("run").path("reason").asText())
                            .isEqualTo("runtime_lost");
                    assertThat(record.path("run").path("execution").asText())
                            .isEqualTo("outcome_unknown");
                    assertThat(record.path("stopReason").isNull()).isTrue();
                    assertThat(record.path("observationSequence").asInt())
                            .isPositive();
                    assertThat(record.path("notifiedThrough").asInt())
                            .isEqualTo(record.path("observationSequence")
                                    .asInt());
                } else {
                    assertThat(record.path("run").path("state").asText())
                            .as(name + " no exit nobody observed")
                            .isEqualTo("running");
                    assertThat(record.path("stopReason").isNull()).isTrue();
                }
            }
            case "worker-stop" -> {
                assertThat(report.path("signals").path(1).path("signal")
                        .asText()).isEqualTo("SIGCONT");
                // The routine sweep's status read waited out the stopped
                // worker and still refused as held: an unreachable worker is
                // neither a stopped run nor a lost Runtime.
                // 通常スイープの状態照会は一時停止中のワーカーを待ち、保持中として引き続き拒否した。
                // 到達不能だけでは実行停止も Runtime の喪失も確定しない。
                JsonNode held = report.path("stoppedRelease");
                assertThat(held.path("status").asInt()).isEqualTo(409);
                assertThat(held.path("code").asText())
                        .isEqualTo("runtime_session_held");
                assertThat(held.path("elapsedMs").asLong())
                        .as(name + " the uncertainty window passed")
                        .isGreaterThanOrEqualTo(25_000);
                JsonNode during = report.path("whileStopped");
                assertThat(during.path("recordState").asText())
                        .isEqualTo("running");
                assertThat(during.path("stopReason").isNull()).isTrue();
                assertThat(during.path("processRow").asText())
                        .isEqualTo("PREPARED");
                assertThat(during.path("bindingStates")).hasSize(1);
                assertThat(during.path("bindingStates").path(0).asText())
                        .as(name + " a stopped worker is not a lost Runtime")
                        .isEqualTo("READY");
                // The resumed worker's own evidence settled the run.
                // 再開したワーカー自身の証跡で実行が確定した。
                assertThat(record.path("run").path("state").asText())
                        .isEqualTo("settled");
                assertThat(record.path("stopReason").asText())
                        .isEqualTo("exited");
                assertThat(record.path("exitCode").isInt()).isTrue();
                assertThat(record.path("exitCode").asInt()).isZero();
                assertThat(process.get("execution_state"))
                        .isEqualTo("SETTLED");
                assertThat(process.get("execution_status"))
                        .isEqualTo("success");
                assertThat(evidence.path("exitCode").isInt()).isTrue();
                assertThat(evidence.path("exitCode").asInt()).isZero();
                assertThat(binding.get("binding_state")).isEqualTo("READY");
                assertThat(close.path("status").asInt()).isEqualTo(204);
            }
            case "process-kill" -> {
                // The record carries the real end: the signal, not a status
                // the process never returned.
                // レコードには実際の終了理由であるシグナルが残る。プロセスが返していない終了ステータスは記録
                // しない。
                assertThat(record.path("run").path("state").asText())
                        .isEqualTo("settled");
                assertThat(record.path("stopReason").asText())
                        .isEqualTo("exited");
                assertThat(record.path("exitSignal").asText())
                        .as(name + " the kill is the evidence")
                        .isEqualTo("SIGKILL");
                assertThat(record.path("exitCode").isNull()).isTrue();
                assertThat(record.path("stopRequested").asBoolean())
                        .isFalse();
                assertThat(process.get("execution_state"))
                        .isEqualTo("SETTLED");
                assertThat(process.get("execution_status"))
                        .isEqualTo("error");
                assertThat(evidence.path("exitSignal").asText())
                        .isEqualTo("SIGKILL");
                assertThat(evidence.path("exitCode").isNull()).isTrue();
                assertThat(binding.get("binding_state")).isEqualTo("READY");
                assertThat(close.path("status").asInt()).isEqualTo(204);
            }
            default -> throw new IllegalStateException(name);
        }
    }

    // One prompt's refused broker answers, as "operation status code".
    // 一つのプロンプトで Broker が拒否した応答を、操作・ステータス・コードの形式で並べる。
    private static List<String> refusals(JsonNode answers) {
        var refused = new ArrayList<String>();
        for (JsonNode answer : answers) {
            if (answer.path("status").asInt() >= 400) {
                refused.add(answer.path("op").asText() + " "
                        + answer.path("status").asInt() + " "
                        + answer.path("code").asText());
            }
        }
        return refused;
    }

    // The managed-session event kinds the Session's journal committed.
    // Session のジャーナルにコミットした managed-session イベントの種別。
    private List<String> journalKinds(JdbcTemplate jdbc, String tenant,
            String sessionId) throws Exception {
        var kinds = new ArrayList<String>();
        for (var row : jdbc.queryForList("SELECT record_bytes FROM"
                + " ma_session_journal_tx WHERE tenant_id = ? AND session_id"
                + " = ? ORDER BY journal_revision", tenant, sessionId)) {
            for (String line : new String((byte[]) row.get("record_bytes"),
                    StandardCharsets.UTF_8).lines().toList()) {
                JsonNode entry = json.readTree(line);
                if (entry.path("subtype").asText()
                        .equals("managed_session_event_v1")) {
                    kinds.add(entry.path("managedSession").path("kind")
                            .asText());
                }
            }
        }
        assertThat(kinds).as("journal events").isNotEmpty();
        return kinds;
    }

    private void assertCase(String letter, JdbcTemplate jdbc, String tenant,
            Map<String, Object> session, JsonNode report) throws Exception {
        switch (letter) {
            case "fg8a" -> assertReplyLossCase(jdbc, tenant, session, report);
            case "fg8b" -> assertStoreFailureCase(jdbc, tenant, session,
                    report);
            case "fg8d" -> assertCancelDrainCase(jdbc, tenant, session,
                    report);
            case "fg8c" -> assertCrashCase(jdbc, tenant, session, report);
            default -> assertStreamPublishCase(letter, jdbc, tenant, session,
                    report);
        }
    }

    private void assertReplyLossCase(JdbcTemplate jdbc, String tenant,
            Map<String, Object> session, JsonNode report) throws Exception {
        String sessionId = session.get("sessionId").toString();
        String name = session.get("name").toString();
        // Reply loss always resolves through the original execution
        // identity: exactly one physical process per dispatch, proven by
        // exactly one `:process` row in the execution ledger.
        // 応答消失後は必ず元の実行識別情報で解決する。ディスパッチ一つにつき実プロセスは一つだけである
        // ことを、実行台帳の :process 行が一つだけであることから確認する。
        assertProcessRows(jdbc, sessionId, name, 1);
        switch (name) {
            case "dispatch-reply" -> {
                assertThat(report.path("brokerDropped").asInt())
                        .as(name + " dropped exactly one :start reply")
                        .isEqualTo(1);
                assertThat(report.path("brokerStartedForwards").asInt())
                        .as(name + ": the original identity admitted once")
                        .isEqualTo(1);
                JsonNode record = HostedGateTestSupport.extensionRecord(jdbc, tenant, sessionId,
                        "child_run");
                // A lost :start reply must not mint a second identity: the
                // run is settled either from real exit evidence (a cgroup
                // runtime) or as an honest not-start where no process could
                // be isolated (this Runtime is not a Linux + cgroup v2
                // host). What is forbidden is a fabricated outcome.
                // :start の応答を失っても二つ目の識別情報を作成しない。cgroup 対応 Runtime では実際の終了
                // 証跡で確定し、プロセスを隔離できない環境（この Runtime は Linux と cgroup v2
                // を備えたホストではない）では未開始として確定する。根拠のない結果を作ってはいけない。
                String stopReason = record.path("stopReason").asText();
                if ("start_failed".equals(stopReason)) {
                    assertThat(record.path("run").path("state").asText())
                            .isEqualTo("failed");
                    assertThat(record.path("run").path("execution").asText())
                            .isEqualTo("not_started_proven");
                    assertThat(record.path("startReceiptRef").isNull())
                            .isTrue();
                } else {
                    assertThat(record.path("run").path("state").asText())
                            .as(name + " settled from real exit evidence")
                            .isEqualTo("settled");
                    assertThat(stopReason).isEqualTo("exited");
                    assertThat(record.path("exitCode").asInt()).isZero();
                    assertThat(record.path("startReceiptRef").isNull())
                            .isFalse();
                }
            }
            case "monitor-stop-reply" -> {
                assertThat(report.path("brokerDropped").asInt())
                        .as(name + " dropped exactly one monitor-stop reply")
                        .isEqualTo(1);
                assertThat(report.path("brokerMonitorStopForwards")
                        .asInt()).as(name + ": exactly one physical stop")
                        .isEqualTo(1);
                JsonNode watch = HostedGateTestSupport.extensionRecord(jdbc, tenant, sessionId,
                        "monitor_run");
                assertThat(watch.path("stopReason").asText())
                        .as(name + " settled from real exit evidence")
                        .isEqualTo("max_events");
                assertThat(watch.path("observationSequence").asInt())
                        .isEqualTo(watch.path("maxEvents").asInt());
                assertThat(watch.path("notifiedThrough").asInt())
                        .isEqualTo(watch.path("observationSequence").asInt());
            }
            case "capture-commit-reply" -> {
                assertThat(report.path("droppedPagePublishes").asInt())
                        .as(name + " dropped exactly one page publish reply")
                        .isEqualTo(1);
                JsonNode record = HostedGateTestSupport.extensionRecord(jdbc, tenant, sessionId,
                        "child_run");
                assertThat(record.path("run").path("state").asText())
                        .as(name + " settled from real exit evidence")
                        .isEqualTo("settled");
                assertThat(record.path("stopReason").asText())
                        .isEqualTo("exited");
                assertThat(record.path("exitCode").asInt()).isZero();
                // The re-driven publish is idempotent: the existing chain
                // walk already refuses duplicated pages or revisions.
                // 公開の再試行は冪等である。既存の参照系列の走査によって、ページやリビジョンの重複を検出
                // できる。
                verifyOutputChain(jdbc, tenant, sessionId, true);
            }
            case "observation-advance-reply" -> {
                var droppedOps = new ArrayList<String>();
                report.path("droppedCommitOps")
                        .forEach(node -> droppedOps.add(node.asText()));
                assertThat(droppedOps)
                        .as(name + " dropped exactly one observation commit")
                        .containsExactly("commitMonitorRun");
                JsonNode watch = HostedGateTestSupport.extensionRecord(jdbc, tenant, sessionId,
                        "monitor_run");
                assertThat(watch.path("observationSequence").asInt())
                        .as(name + " stayed behind, then landed")
                        .isEqualTo(watch.path("maxEvents").asInt());
                assertThat(watch.path("notifiedThrough").asInt())
                        .isEqualTo(watch.path("observationSequence").asInt());
                assertThat(watch.path("stopReason").asText())
                        .isEqualTo("max_events");
            }
            default -> throw new IllegalStateException(name);
        }
    }

    private void assertStoreFailureCase(JdbcTemplate jdbc, String tenant,
            Map<String, Object> session, JsonNode report) throws Exception {
        String sessionId = session.get("sessionId").toString();
        String name = session.get("name").toString();
        // Attribution first: the rejections this case watched must come
        // from this case's own trigger. A trigger that silently never
        // armed goes red here, not on an outcome (the broker's flattened
        // runtime_broker_internal_error carries no marker text).
        // まず、観測した拒否がこのケース自身のトリガーによるものと確認する。Broker が返す一律の
        // runtime_broker_internal_error に目印の文字列はないため、トリガーが設定されなかった場合は終了
        // 結果によらずこの検査で失敗させる。
        assertThat(jdbc.queryForObject(
                "SELECT COUNT(*) FROM fg8b_fire WHERE case_name = ?",
                Integer.class, name))
                .as(name + ": the case trigger really fired").isPositive();
        switch (name) {
            case "invocation-commit" -> {
                // The admission's INSERT was rejected inside a real
                // transaction: there can be no invocation row, no `:process`
                // row, and no physical process.
                // 受け入れ用 INSERT は実トランザクション内で拒否された。呼び出し行も :process 行も実プロセス
                // も存在してはいけない。
                assertThat(report.path("bgStarted").asBoolean())
                        .as(name + ": a physical process never existed")
                        .isFalse();
                assertThat(report.path("executions").size())
                        .as(name + ": no invocation row either").isZero();
            }
            case "process-ledger-commit" -> {
                assertThat(report.path("bgStarted").asBoolean())
                        .as(name + ": a physical process never existed")
                        .isFalse();
                // The reservation committed before the rejected ledger
                // insert, so an invocation row may exist; what must never
                // exist is its `:process` suffix.
                // 拒否された台帳への挿入より先に予約をコミットしたため、呼び出し行は存在し得る。:process
                // の接尾辞を持つ行は存在してはいけない。
            }
            case "manifest-commit", "page-envelope-commit" -> {
                assertThat(report.path("bgStarted").asBoolean())
                        .as(name + ": the admitted run exists").isTrue();
                assertThat(report.path("brokerStartAttempts").asInt())
                        .as(name + ": never re-executed to recover")
                        .isEqualTo(1);
            }
            default -> throw new IllegalStateException(name);
        }
        if (name.equals("invocation-commit")
                || name.equals("process-ledger-commit")) {
            assertProcessRows(jdbc, sessionId, name, 0);
            return;
        }
        // Both publication arms block the settle. A 24-block capture fills
        // no page before finish (a page holds 512 segments): its only page
        // envelope is staged when the stream seals and rides the next
        // output-advance commitChildRunRecord, and the finalize's success
        // manifest rides the advance after it. The settle needs both
        // advances first. Refusing the page refuses the first one and,
        // because every later manifest still names the staged page, every
        // retry; refusing the manifest refuses the second. Either way the
        // run stays blocked open with the process long gone and its exit
        // evidence unjournaled (the issue's "blocks the run" cell,
        // measured on lane run 38868090681 and the 0.75 Linux rig: three
        // refused advance commits, then silence — including through a
        // drain release) — never cancelled, never re-executed.
        // 公開の両ケースが結果の確定をブロックする。24 ブロックのキャプチャーは 1 ページの 512
        // セグメントに満たないので、完了前にページは埋まらない。唯一のページエンベロープはストリーム封印
        // 時に準備され、出力の進行を記録する次の commitChildRunRecord でコミットする。
        // 正常終了のマニフェストはさらに次の更新に載り、両方が終わって初めて結果を確定できる。
        // ページを拒否すると最初の更新と、同じ準備済みページを参照する後続の再試行がすべて拒否される。
        // マニフェストを拒否すれば二つ目の更新が拒否される。どちらもプロセスが終了した後も実行は未完了で
        // ブロックされ、終了証跡はジャーナルに残らない。これはイシューの「実行がブロックされる」ケースで
        // あり、テスト実行 38868090681 と 0.75 の Linux 環境では更新コミットが 3 回拒否され、
        // その後はドレイン解放時も変化しなかった。キャンセルも再実行もない。
        assertProcessRows(jdbc, sessionId, name, 1);
        JsonNode record = HostedGateTestSupport.extensionRecord(jdbc, tenant, sessionId,
                "child_run");
        assertThat(report.path("recovered").asBoolean())
                .as(name + ": a refused settle commit never recovers")
                .isFalse();
        assertThat(report.path("refusedSettleCommits").asInt())
                .as(name + ": the settle commit was refused").isPositive();
        assertThat(record.path("run").path("state").asText())
                .as(name + ": the blocked commit keeps the run open")
                .isEqualTo("running");
        assertThat(record.path("stopReason").isNull())
                .as(name + ": no stop proof was ever journaled").isTrue();
        assertThat(record.path("stopRequested").asBoolean(false))
                .as(name + ": nothing ever asked it to stop").isFalse();
        // The finalize manifest (executionStatus 'success') never persists
        // in either arm: it is refused itself, or it rides behind the
        // refused page advance.
        // 終了マニフェスト（executionStatus が success）は、どちらのケースでも永続化されない。
        // マニフェスト自体が拒否されるか、その前のページ更新が拒否されるためである。
        assertThat(jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_resource WHERE tenant_id = ?"
                        + " AND session_id = ? AND kind ="
                        + " 'managed-tool-result-manifest' AND"
                        + " CONVERT(inline_bytes USING utf8mb4) LIKE"
                        + " '%\"executionStatus\":\"success\"%'",
                Integer.class, tenant, sessionId))
                .as(name + ": the settle-manifest commit never landed")
                .isZero();
        if (name.equals("page-envelope-commit")) {
            // The manifest arm's page lands with the seal-time advance;
            // only the page arm keeps every page envelope out.
            // マニフェストを拒否する場合、ページ自体は封印時の更新でコミットされる。
            // すべてのページエンベロープが保存されないのはページを拒否する場合だけである。
            assertThat(jdbc.queryForObject(
                    "SELECT COUNT(*) FROM ma_resource WHERE tenant_id = ?"
                            + " AND session_id = ? AND kind ="
                            + " 'managed-tool-result-page'",
                    Integer.class, tenant, sessionId))
                    .as(name + ": no page envelope ever persisted")
                    .isZero();
        }
        // Whatever manifests did commit (the initial empty one, and in
        // the process-ledger variant reserved ones) may never name a
        // page envelope that is not persisted — the read chain's own
        // refusal, asserted here over JDBC rather than on outcomes.
        // コミットされたマニフェスト（初期の空のもの、およびプロセス台帳のケースでの予約中のもの）は
        // いずれも、永続化されていないページエンベロープを参照してはいけない。読み取り系列自身のこの拒否
        // 条件を、結果の状態から推測せず JDBC で確認する。
        var dangling = jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_resource m WHERE m.tenant_id = ?"
                        + " AND m.session_id = ? AND m.kind ="
                        + " 'managed-tool-result-manifest' AND"
                        + " CONVERT(m.inline_bytes USING utf8mb4) LIKE"
                        + " '%\"pages\":[{%' AND NOT EXISTS (SELECT 1"
                        + " FROM ma_resource p WHERE p.tenant_id ="
                        + " m.tenant_id AND p.session_id = m.session_id"
                        + " AND p.kind = 'managed-tool-result-page')",
                Integer.class, tenant, sessionId);
        assertThat(dangling).as(name
                + ": no manifest names an unpersisted page").isZero();
    }

    private void assertCancelDrainCase(JdbcTemplate jdbc, String tenant,
            Map<String, Object> session, JsonNode report) throws Exception {
        String sessionId = session.get("sessionId").toString();
        String name = session.get("name").toString();
        JsonNode record = HostedGateTestSupport.extensionRecord(jdbc, tenant, sessionId,
                "child_run");
        switch (name) {
            case "cancel-before-start" -> {
                assertProcessRows(jdbc, sessionId, name, 0);
                assertThat(report.path("bgStarted").asBoolean())
                        .as(name + ": zero OS effects").isFalse();
                assertThat(record.path("run").path("state").asText())
                        .as(name + " settles cancelled, never exited")
                        .isNotEqualTo("settled");
            }
            case "routine-release-refusal" -> {
                assertProcessRows(jdbc, sessionId, name, 1);
                assertThat(record.path("run").path("state").asText())
                        .as(name
                                + ": the refusal stopped nothing, natural exit")
                        .isEqualTo("settled");
                assertThat(record.path("stopReason").asText())
                        .isEqualTo("exited");
                assertThat(record.path("exitCode").asInt()).isZero();
            }
            case "drain-release", "cancel-during-capture",
                    "cancel-status-unavailable" -> {
                assertProcessRows(jdbc, sessionId, name, 1);
                assertThat(record.path("stopRequested").asBoolean())
                        .as(name + " carried the stop marker").isTrue();
                assertThat(record.path("run").path("state").asText())
                        .as(name + " settles cancelled").isEqualTo(
                                "cancelled");
                assertThat(record.path("stopReason").asText())
                        .isEqualTo("stop_requested");
            }
            case "cancel-reply-lost" -> {
                assertProcessRows(jdbc, sessionId, name, 1);
                assertThat(report.path("droppedCancelReply").asBoolean())
                        .as(name + " dropped the stop revision's reply")
                        .isTrue();
                // The re-drive resends the very command whose reply fell;
                // a second stop revision would carry another command id.
                // 再試行では応答が失われたものと同じコマンドを再送する。二つ目の停止リビジョンが作られれば
                // コマンド ID も異なる。
                assertThat(report.path("stopRevisionCommandIds").size())
                        .as(name + ": exactly one committed stop revision,"
                                + " saw %s",
                                report.path("stopRevisionCommandIds"))
                        .isEqualTo(1);
                assertThat(record.path("stopRequested").asBoolean())
                        .isTrue();
                assertThat(record.path("run").path("state").asText())
                        .isEqualTo("cancelled");
                assertThat(record.path("stopReason").asText())
                        .isEqualTo("stop_requested");
            }
            default -> throw new IllegalStateException(name);
        }
        // A run the platform stopped is never settled as `exited` — and a
        // natural exit only ever records its own exit, which is why this
        // invariant is letter-wide rather than per-case wording.
        // プラットフォームが停止させた実行は exited として確定しない。自然終了した実行も、その実行自身の
        // 終了だけを記録する。この不変条件は各ケースに応じて表現を変えず、この試験群全体で確認する。
        if (record.path("run").path("state").asText().equals("cancelled")) {
            assertThat(record.path("stopReason").asText())
                    .as(name + ": a platform stop never reads as exited")
                    .isNotEqualTo("exited");
        }
    }

    private void assertProcessRows(JdbcTemplate jdbc, String sessionId,
            String name, int expected) {
        Integer processes = jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_tool_execution WHERE"
                        + " harness_session_id = ? AND execution_call_id LIKE"
                        + " '%:process'",
                Integer.class, sessionId);
        assertThat(processes).as(name + " :process rows")
                .isEqualTo(expected);
    }

    private void assertStreamPublishCase(String letter, JdbcTemplate jdbc,
            String tenant, Map<String, Object> session, JsonNode report)
            throws Exception {
        String sessionId = session.get("sessionId").toString();
        String name = session.get("name").toString();
        assertThat(report.path("case").asText()).isEqualTo(name);
        boolean monitor = name.contains("monitor");
        // The capability's own identity: exactly one physical process was
        // ever admitted for the dispatch. The broker's `:process` row is
        // PREPARED for the process's whole life and settles only on the next
        // observation — never synchronously with the run's own settle — so
        // the settled assertion here belongs to the record, not the row.
        // この機能自身が持つ識別情報で確認する。ディスパッチに対して受け入れた実プロセスは一つだけで
        // ある。Broker の :process 行はプロセスの存続中 PREPARED のまま、次の観測で確定する。
        // 実行自身の確定とは同期しないので、ここで確定済みと確認するのはレコードである。
        var processes = jdbc.queryForList(
                "SELECT execution_call_id, execution_state, execution_status"
                        + " FROM ma_tool_execution WHERE harness_session_id"
                        + " = ? AND execution_call_id LIKE '%:process'",
                sessionId);
        assertThat(processes).as(name + " process rows").hasSize(1);
        if (letter.equals("fg8f")) {
            assertPublishCase(jdbc, tenant, sessionId, name, report);
            return;
        }
        if (letter.equals("fg8g")) {
            assertCancelCase(jdbc, tenant, sessionId, name, monitor,
                    processes.getFirst());
            return;
        }
        // The public projection is complete: every stream frame the client
        // saw is a committed row, and the row count matches exactly. The
        // SESSION-stream filter mirrors the serving query — a child task's
        // state_changed audit rows share the sequence space but are never
        // streamed.
        // 公開射影の完全性を確認する。クライアントが見たすべてのストリームフレームにコミット済み行が対応
        // し、件数も完全に一致する。SESSION ストリームの絞り込みは配信用クエリと同じである。子タスクの
        // state_changed 監査行は同じシーケンス空間を共有するが配信されない。
        Integer events = jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_public_event WHERE stream_kind ="
                        + " 'SESSION' AND stream_id = '' AND tenant_id = ?"
                        + " AND session_id = ?", Integer.class, tenant,
                sessionId);
        assertThat(events).as(name + " projected events").isNotNull();
        assertThat(report.path("frames").size())
                .as(name + " stream frames == ledger rows")
                .isEqualTo(events.intValue());
        if (monitor) {
            JsonNode record = HostedGateTestSupport.extensionRecord(jdbc, tenant, sessionId,
                    "monitor_run");
            assertThat(record.path("stopReason").asText())
                    .as(name + " watch settled at its quota")
                    .isEqualTo("max_events");
            assertThat(record.path("observationSequence").asInt())
                    .isEqualTo(record.path("maxEvents").asInt());
            assertThat(record.path("notifiedThrough").asInt())
                    .as(name + " every observation was notified")
                    .isEqualTo(record.path("observationSequence").asInt());
        } else {
            // The background run settled from real exit evidence: the record
            // carries the physical exit, the process is provably gone.
            // バックグラウンド実行は実際の終了証跡から確定した。レコードに実プロセスの終了が残り、
            // プロセス自体が存在しないことも確認できる。
            JsonNode record = HostedGateTestSupport.extensionRecord(jdbc, tenant, sessionId,
                    "child_run");
            JsonNode run = record.path("run");
            assertThat(run.path("state").asText())
                    .as(name + " child_run record settled").isEqualTo("settled");
            assertThat(record.path("stopReason").asText())
                    .as(name + " settled as a real exit, never a fabricated one")
                    .isEqualTo("exited");
            assertThat(record.path("exitCode").asInt()).isZero();
            assertThat(record.path("startReceiptRef").isNull())
                    .as(name + " start receipt persisted").isFalse();
        }
    }

    // FG8g per-case ground truth: one task_cancel operation, completed
    // with a receipt; the record settled cancelled by stop_requested; and
    // the process proven gone — its hold row settled from exit evidence.
    // FG8g の各ケースでは、受領記録付きで完了した task_cancel 操作が一つあること、stop_requested
    // によりレコードが cancelled で確定したこと、プロセスが実際に消え、終了証跡から保持行が確定した
    // ことを確認する。
    private void assertCancelCase(JdbcTemplate jdbc, String tenant,
            String sessionId, String name, boolean monitor,
            Map<String, Object> process) throws Exception {
        assertThat(process.get("execution_state")).as(name + " hold row")
                .isEqualTo("SETTLED");
        var cancels = jdbc.queryForList("SELECT state, receipt_id FROM"
                + " ma_operation WHERE tenant_id = ? AND session_id = ? AND"
                + " operation_kind = 'TASK_CANCEL'", tenant, sessionId);
        assertThat(cancels).as(name + " cancel operations").hasSize(1);
        assertThat(cancels.getFirst().get("state")).isEqualTo("COMPLETED");
        assertThat(cancels.getFirst().get("receipt_id")).isNotNull();
        JsonNode record = HostedGateTestSupport.extensionRecord(jdbc, tenant, sessionId,
                monitor ? "monitor_run" : "child_run");
        assertThat(record.path("run").path("state").asText())
                .as(name + " record").isEqualTo("cancelled");
        assertThat(record.path("stopReason").asText())
                .isEqualTo("stop_requested");
        if (!monitor) {
            assertThat(record.path("stopRequested").asBoolean()).isTrue();
        }
    }

    // FG8f per-case ground truth over JDBC: the output chain (manifest →
    // pages → segments) is re-proved envelope by envelope, and every
    // segment's byte-identity is pinned against the producer's
    // deterministic block pattern by digest — no bytes move gate-side.
    // FG8f の各ケースは JDBC で出力系列（マニフェスト → ページ → セグメント）をエンベロープごとに再
    // 検証する。各セグメントが生成側の決定的なブロックパターンにバイト単位で一致することはダイジェスト
    // で確かめ、テスト側へバイト列自体を移動しない。
    private void assertPublishCase(JdbcTemplate jdbc, String tenant,
            String sessionId, String name, JsonNode report)
            throws Exception {
        if (name.equals("publisher-kill-mid-capture")) {
            JsonNode record = HostedGateTestSupport.extensionRecord(jdbc, tenant, sessionId,
                    "child_run");
            // Nothing may fabricate a settle for a run whose publisher
            // died: the record stays running, and the manifest the record
            // quotes is a committed one.
            // 公開側が停止した実行に対し、終端結果を根拠なく作らない。レコードは実行中のままで、
            // 参照するマニフェストはコミット済みである。
            assertThat(record.path("run").path("state").asText())
                    .as(name + " record never fabricated a settle")
                    .isEqualTo("running");
            assertThat(record.path("outputRef").isNull())
                    .as(name + " forwarded a manifest").isFalse();
            assertThat(report.path("recordState").asText())
                    .isEqualTo("running");
            assertThat(report.path("committedSegments").asInt())
                    .as(name + " committed segments at the kill")
                    .isGreaterThanOrEqualTo(3);
            verifyOutputChain(jdbc, tenant, sessionId, false);
            return;
        }
        JsonNode record = HostedGateTestSupport.extensionRecord(jdbc, tenant, sessionId,
                "child_run");
        JsonNode run = record.path("run");
        assertThat(run.path("state").asText())
                .as(name + " child_run record settled").isEqualTo("settled");
        assertThat(record.path("stopReason").asText())
                .as(name + " settled as a real exit").isEqualTo("exited");
        assertThat(record.path("exitCode").asInt()).isZero();
        if (name.equals("in-flight-cap")) {
            assertThat(report.path("stallBlocks").asInt())
                    .as(name + " pause watermark stall point")
                    .isBetween(15, 18);
            // Resume re-arms at the 4 MiB watermark: the producer moves
            // again while the stalled backlog is still draining. A
            // resume-at-empty regression would read == stallBlocks.
            // 再開条件は 4 MiB のウォーターマークである。滞留分をまだ読み出している間に生成側も再び進む。
            // すべて空になるまで再開しない回帰があれば、観測値は stallBlocks に等しくなる。
            assertThat(report.path("committedAtResume").asInt())
                    .as(name + " resume re-armed before the drain emptied")
                    .isLessThan(report.path("stallBlocks").asInt());
        } else {
            assertThat(report.path("droppedCommits").asInt())
                    .as(name + " dropped exactly one commit reply")
                    .isEqualTo(1);
            // Not just *a* commit: the drop must have hit the settle
            // cascade's manifest commit — the child_run record's settle
            // commit carries the output manifest. A positional misdrop
            // into an unrelated journal commit goes red here instead of
            // passing on the count alone.
            // 失われた応答の対象は、子の結果確定に連鎖するマニフェストのコミットである必要がある。
            // child_run レコードの確定コミットが出力マニフェストを運ぶ。位置だけを見て無関係な
            // ジャーナルコミットに障害が入った場合は、件数が合ってもここで検出する。
            assertThat(report.path("droppedOp").asText())
                    .as(name + " the dropped reply is the manifest commit")
                    .isEqualTo("commitChildRunRecord");
            // The re-drive resolving by the original identity is proven by
            // the Session's writer still committing: a post-drop turn ran
            // to its settleTurn commit. A re-drive minting a fresh
            // identity would wedge the writer against the landed original
            // and no later commit would land.
            // 応答消失後のターンが settleTurn のコミットまで到達したことから、再試行が元の識別情報で解決さ
            // れ、Session の書き込み側が動き続けたと分かる。新しい識別情報を作ったなら、すでに成立した元の
            // 書き込みと競合して後続のコミットは成立しない。
            assertThat(report.path("postDropSettled").asBoolean())
                    .as(name + " writer still commits after the drop")
                    .isTrue();
        }
        verifyOutputChain(jdbc, tenant, sessionId, true);
    }

    /** The committed tool-result rows of one Session, loaded once. （一つの Session のコミット済みツール結果行を、一度だけロードする。） */
    private record OutputRows(Map<String, Map<String, Object>> byId,
            Map<String, JsonNode> bodies, List<JsonNode> manifests) {}

    private record CaptureOutcome(int segments, int fullRows, int seals) {}

    private OutputRows loadOutputRows(JdbcTemplate jdbc, String tenant,
            String sessionId) throws Exception {
        var byId = new HashMap<String, Map<String, Object>>();
        for (var row : jdbc.queryForList(
                "SELECT resource_id, kind, byte_length, sha256 FROM"
                        + " ma_resource WHERE tenant_id = ? AND session_id = ? AND"
                        + " tenant_id = ? AND session_id = ? AND kind LIKE"
                        + " 'managed-tool-result-%'",
                tenant, sessionId,
                tenant, sessionId)) {
            byId.put(row.get("resource_id").toString(), row);
        }
        var bodies = new HashMap<String, JsonNode>();
        for (var row : jdbc.queryForList(
                "SELECT resource_id, CONVERT(inline_bytes USING utf8mb4) AS"
                        + " body FROM ma_resource WHERE tenant_id = ? AND session_id = ?"
                        + " AND tenant_id = ? AND session_id = ? AND (kind IN"
                        + " ('managed-tool-result-manifest',"
                        + " 'managed-tool-result-page') OR (kind ="
                        + " 'managed-tool-result-content' AND byte_length <"
                        + " 1024))",
                tenant, sessionId,
                tenant, sessionId)) {
            String body = row.get("body").toString();
            // The producers' short tail segment is raw bytes, not JSON;
            // only envelopes (manifest, page, seal) are parsed here — the
            // tail's byte-identity is proven by its digest in the prefix
            // walk below.
            // 生成側の末尾の短いセグメントは生バイト列である。ここで JSON として解析するのはマニフェスト、
            // ページ、封印の各エンベロープだけで、末尾のバイト列の一致は後続の先頭部分の走査でダイジェスト
            // から確認する。
            if (!body.startsWith("{")) {
                continue;
            }
            bodies.put(row.get("resource_id").toString(),
                    json.readTree(body));
        }
        return new OutputRows(byId, bodies, bodies.values().stream()
                .filter(node -> node.path("type").asText().equals("manifest"))
                .toList());
    }

    private void verifyOutputChain(JdbcTemplate jdbc, String tenant,
            String sessionId, boolean complete) throws Exception {
        OutputRows rows = loadOutputRows(jdbc, tenant, sessionId);
        assertThat(rows.manifests()).as("manifest revisions").isNotEmpty();
        // One run is one capture: group the manifest revisions by theirs.
        // 一つの実行が一つのキャプチャーに対応する。マニフェストのリビジョンを各キャプチャーごとに
        // まとめる。
        var byCapture = new LinkedHashMap<String, List<JsonNode>>();
        for (JsonNode manifest : rows.manifests()) {
            byCapture.computeIfAbsent(manifest.path("captureId").asText(),
                    key -> new ArrayList<>()).add(manifest);
        }
        assertThat(byCapture.keySet()).as("one capture").hasSize(1);
        var outcome = verifyCapture(rows,
                byCapture.values().iterator().next(), "capture",
                complete
                        ? HostedMonitorRunFaultGatesIT::runOneDigest
                        : HostedMonitorRunFaultGatesIT::blockDigest,
                complete, 24L * SEGMENT_BYTES + 18, complete ? 25 : -1,
                complete ? 24 : -1);
        if (!complete) {
            // The killed capture never sealed: every committed content row
            // is a full block of the paced producer.
            // 強制終了したキャプチャーは封印されないため、コミットされた各コンテンツ行は、ペースを制御した
            // 生成側の完全な 1 ブロックである。
            assertThat(outcome.fullRows())
                    .as("contiguous full-segment prefix")
                    .isEqualTo(outcome.segments());
        }
        // Nothing unaccounted: every content row of the Session is either a
        // segment reachable from the contiguous prefix walk or a seal (a
        // complete capture seals stdout and the empty stderr alike).
        // Session のすべてのコンテンツ行を照合する。各行は連続した先頭部分の走査から到達できるセグメント
        // か封印のいずれかである。完了したキャプチャーは標準出力と空の標準エラーをどちらも封印する。
        long contentRows = rows.byId().values().stream()
                .filter(row -> row.get("kind")
                        .equals("managed-tool-result-content"))
                .count();
        assertThat(contentRows).as("no unaccounted content rows")
                .isEqualTo(outcome.segments() + outcome.seals());
    }

    private CaptureOutcome verifyCapture(OutputRows rows,
            List<JsonNode> manifests, String label,
            IntFunction<String> expectedDigest, boolean complete,
            long expectedTotalBytes, int expectedSegments,
            int expectedFullRows) {
        String captureId = manifests.getFirst().path("captureId").asText();
        // One capture identity: no revision number repeats — a re-drive
        // never mints a second manifest for one slot.
        // キャプチャーの識別情報は一つだけで、重複するリビジョン番号はない。再試行は同じ位置に二つ目の
        // マニフェストを作らない。
        var revisions = new HashSet<Integer>();
        for (JsonNode manifest : manifests) {
            assertThat(revisions.add(manifest.path("revision").asInt()))
                    .as(label + ": one manifest per revision").isTrue();
            // A manifest never names an unpersisted page.
            // マニフェストは永続化されていないページを参照しない。
            for (JsonNode content : manifest.path("contents")) {
                for (JsonNode page : content.path("body").path("pages")) {
                    JsonNode ref = page.path("ref");
                    var pageRow = rows.byId().get(
                            ref.path("resourceId").asText());
                    assertThat(pageRow)
                            .as(label
                                    + ": manifest names only persisted pages")
                            .isNotNull();
                    assertThat(pageRow.get("kind"))
                            .isEqualTo("managed-tool-result-page");
                    assertThat(pageRow.get("sha256").toString())
                            .isEqualTo(ref.path("digest").asText());
                    assertThat(((Number) pageRow.get("byte_length"))
                            .longValue())
                            .isEqualTo(ref.path("byteLength").asLong());
                }
            }
        }
        // Every committed segment is byte-identical to the producer's
        // pattern at its ordinal: the content-addressed resourceId fixes
        // the ordinal, so a gap or a reordering cannot hide.
        // 各コミット済みセグメントはその順番に対応する生成パターンとバイト単位で一致する。
        // 内容でアドレス指定する resourceId により順番が特定できるため、欠落や順序の入れ替わりを見逃さ
        // ない。
        int segments = 0;
        int fullRows = 0;
        while (rows.byId().containsKey(
                segmentId(captureId, "stdout", segments))) {
            var row = rows.byId().get(
                    segmentId(captureId, "stdout", segments));
            assertThat(row.get("kind"))
                    .isEqualTo("managed-tool-result-content");
            assertThat(row.get("sha256").toString())
                    .as(label + ": segment %d is byte-identical", segments)
                    .isEqualTo(expectedDigest.apply(segments));
            if (((Number) row.get("byte_length")).intValue()
                    == SEGMENT_BYTES) {
                fullRows++;
            }
            segments++;
        }
        if (expectedSegments >= 0) {
            assertThat(segments).as(label + ": segments")
                    .isEqualTo(expectedSegments);
        }
        if (expectedFullRows >= 0) {
            assertThat(fullRows).as(label + ": full segments")
                    .isEqualTo(expectedFullRows);
        }
        // The latest revision's descriptors walk their own pages: the
        // envelopes chain in ordinal order and every named segment is a
        // persisted row with the manifest's digest. A complete capture
        // seals every stream — stdout and the empty stderr alike.
        // 最新リビジョンの記述子から対応するページをたどる。エンベロープは順番どおりにつながり、
        // 参照される各セグメントはマニフェストのダイジェストを持つ永続行として存在する。
        // 完全なキャプチャーは標準出力と空の標準エラーを含む全ストリームを封印する。
        JsonNode latest = manifests.stream()
                .max(Comparator.comparingInt(
                        node -> node.path("revision").asInt()))
                .orElseThrow();
        var seenPages = new HashSet<String>();
        int seals = 0;
        for (JsonNode content : latest.path("contents")) {
            String streamId = content.path("streamId").asText();
            if (!streamId.equals("stdout")) {
                assertThat(content.path("byteLength").asLong()).isZero();
                if (complete) {
                    assertThat(content.path("state").asText())
                            .isEqualTo("sealed");
                    assertThat(rows.byId().containsKey(
                            segmentId(captureId, streamId, "seal")))
                            .as(label + ": the empty stream sealed too")
                            .isTrue();
                    seals++;
                }
                continue;
            }
            int expectedOrdinal = 0;
            long total = 0;
            for (JsonNode page : content.path("body").path("pages")) {
                assertThat(seenPages.add(streamId + ":"
                        + page.path("firstOrdinal").asInt()))
                        .as(label + ": no duplicated pages").isTrue();
                JsonNode pageBody = rows.bodies().get(
                        page.path("ref").path("resourceId").asText());
                assertThat(pageBody.path("captureId").asText())
                        .isEqualTo(captureId);
                assertThat(pageBody.path("streamId").asText())
                        .isEqualTo(streamId);
                assertThat(pageBody.path("firstOrdinal").asInt())
                        .as(label + ": pages chain in ordinal order")
                        .isEqualTo(expectedOrdinal);
                for (JsonNode segment : pageBody.path("segments")) {
                    int ordinal = expectedOrdinal++;
                    var segmentRow = rows.byId().get(
                            segmentId(captureId, streamId, ordinal));
                    assertThat(segmentRow)
                            .as(label
                                    + ": page names only persisted segments")
                            .isNotNull();
                    assertThat(segmentRow.get("sha256").toString())
                            .isEqualTo(segment.path("digest").asText());
                    total += segment.path("byteLength").asLong();
                }
            }
            assertThat(content.path("byteLength").asLong())
                    .isEqualTo(total);
            if (complete) {
                assertThat(content.path("state").asText())
                        .isEqualTo("sealed");
                assertThat(total).isEqualTo(expectedTotalBytes);
                var seal = rows.byId().get(
                        segmentId(captureId, streamId, "seal"));
                assertThat(seal).as(label + ": seal resource").isNotNull();
                JsonNode sealBody = rows.bodies().get(
                        seal.get("resource_id").toString());
                assertThat(sealBody.path("byteLength").asLong())
                        .isEqualTo(total);
                assertThat(sealBody.path("digest").asText())
                        .isEqualTo(content.path("digest").asText());
                seals++;
            }
        }
        if (complete) {
            assertThat(latest.path("executionStatus").asText())
                    .isEqualTo("success");
            assertThat(latest.path("exitCode").asInt()).isZero();
            assertThat(latest.path("captureStatus").asText())
                    .isEqualTo("complete");
        }
        return new CaptureOutcome(segments, fullRows, seals);
    }

    private static final int SEGMENT_BYTES = 1024 * 1024;
    private static final int PRODUCER_BLOCKS = 24;

    // The driver's producer pattern, gate-side: block i is one segment of
    // the cyclically repeated index line (Buffer.alloc fill semantics).
    // ドライバーの生成パターンを検査側でも使う。ブロック i は、添字を示す行を循環して繰り返した一つの
    // セグメントである。埋め方は Buffer.alloc と同じである。
    private static String blockDigest(int ordinal) {
        byte[] unit = String.format("FG8B%08d;", ordinal)
                .getBytes(StandardCharsets.UTF_8);
        byte[] block = new byte[SEGMENT_BYTES];
        for (int index = 0; index < block.length; index++) {
            block[index] = unit[index % unit.length];
        }
        return sha256Hex(block);
    }

    // Run 1's finite producers append the done line as the tail segment.
    // 実行 1 の有限の生成処理は、完了を示す行を末尾セグメントとして追加する。
    private static String runOneDigest(int ordinal) {
        if (ordinal == PRODUCER_BLOCKS) {
            return sha256Hex("FG8_PRODUCER_DONE\n"
                    .getBytes(StandardCharsets.UTF_8));
        }
        return blockDigest(ordinal);
    }

    // The store's content-addressed segment resourceId: sha256 of the JSON
    // triple [captureId, streamId, ordinal-or-"seal"].
    // ストアが内容から導出するセグメントの resourceId は、captureId、streamId、順序番号または文字列
    // seal を要素とする JSON 配列の sha256 である。
    private static String segmentId(String captureId, String streamId,
            Object ordinal) {
        String suffix = ordinal instanceof String
                ? "\"" + ordinal + "\"" : ordinal.toString();
        return sha256Hex(("[\"" + captureId + "\",\"" + streamId + "\","
                + suffix + "]").getBytes(StandardCharsets.UTF_8));
    }

    private static String sha256Hex(byte[] bytes) {
        try {
            return java.util.HexFormat.of().formatHex(
                    MessageDigest.getInstance("SHA-256").digest(bytes));
        } catch (java.security.NoSuchAlgorithmException error) {
            throw new IllegalStateException(error);
        }
    }

    private static void deleteRecursively(Path root) throws java.io.IOException {
        if (!Files.exists(root)) {
            return;
        }
        for (Path entry : Files.walk(root)
                .sorted((left, right) -> right.getNameCount()
                        - left.getNameCount())
                .toList()) {
            Files.delete(entry);
        }
    }

    private static Path cliEntry() {
        Path cli = Path.of(System.getProperty("qwen.cli.entry",
                "../../dist/cli.js")).toAbsolutePath().normalize();
        assertThat(cli).as("Build and bundle the packaged CLI first")
                .isRegularFile();
        return cli;
    }

    private static Path repoRoot() {
        return cliEntry().getParent().getParent();
    }
}
