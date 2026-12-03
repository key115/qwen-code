package com.alibaba.qwen.code.managedagent;

// 【補足】このファイルの役割: FG10a ゲート（ワークフロー起動エンベロープのダイジェスト整合性）を、
// 実 MySQL・Spring Boot の Managed Agent Server・配布版 CLI（dist/cli.js）・Node.js ドライバー
// （integration-tests/helpers/hosted-workflow-fault-driver.ts）の複数プロセス構成で検証する結合テスト。
// 流れ: runLetter() がサーバーを起動 → ケースごとに Workspace と Session を DB に用意 →
// HostedWorkflowProbe（/fg10/...）を立てる → ドライバーを起動して結果 JSON を受け取る →
// assertCase() でケースごとに DB の実データと突き合わせる。
// 実行には -Dmysql.url / -Dmysql.user / -Dnode.executable の指定が必要（README のテストプロファイル参照）。
import com.alibaba.qwen.code.managedagent.contracts.session.SessionCreationCommand;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.workspace.ChildResultRelay;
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
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.TimeUnit;

import static com.alibaba.qwen.code.managedagent.HostedGateTestSupport.reservePort;
import static org.assertj.core.api.Assertions.assertThat;

// FG10 (issue #14165): multi-process fault gates for the child_run
// workflow kind #13858 enabled without a fault round. FG10a gates the
// launch envelope's digest integrity — a tampered script is refused by the
// child Turn's re-verification before any model spend, and fractional
// launch args cross the daemon/SDK admission digest byte-identically.
// Real packaged Harness, real MySQL, JDBC ground truth. The other letters,
// FG10d's process crash among them, assert the record's relay-driven
// settlement, which this driver-held parent cannot run; they live on the
// coordinator-owned lead in HostedWorkflowRelayFaultGatesIT.
// FG10（#14165）は、#13858 で有効になったものの障害時の検証が済んでいなかった child_run の workflow
// 種別を複数プロセスで検証する。FG10a は起動エンベロープのダイジェストの整合性を確認する。
// 子ターンは改変したスクリプトを再検証で拒否してモデルを一度も使わず、小数を含む起動引数ではデーモン
// と SDK の受付時ダイジェストがバイト単位で一致する。配布版 Harness と実際の MySQL を使い、正否は
// JDBC で確認する。プロセスクラッシュを扱う FG10d など、残りのケースはリレーによるレコードの確定を
// 検証する。このドライバーが親を保持する構成では実行できないため、コーディネーターがリーダーを所有
// する HostedWorkflowRelayFaultGatesIT で扱う。
class HostedWorkflowFaultGatesIT {
    private final ObjectMapper json = new ObjectMapper();

    // 【補足】@TempDir は JUnit 5 がテストごとに作成・削除する一時ディレクトリを注入するアノテーション。
    @TempDir
    private Path temporary;

    private ServletWebServerApplicationContext spring;
    private HttpServer gateServer;

    // 【補足】各テスト後の後片付け。Spring コンテキストを閉じ、例外が出ても finally でゲート HttpServer を止める。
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
            // the relay mid-walk, so a throwing close is not exotic here.
            // Spring の終了処理で例外が出ても、ゲートサーバーのディスパッチスレッドとループバックソケット
            // を終了させる。強制終了のテストではリレーが処理の途中に残るため、終了処理の例外は十分起こり
            // 得る。
            if (gateServer != null) {
                gateServer.stop(0);
                gateServer = null;
            }
        }
    }

    // 【補足】FG10a の 4 ケースをまとめて実行するテスト（最大 600 秒）:
    // - tampered-script-refused: スクリプトを 1 バイト壊すと子ターンが拒否される。
    // - same-length-substitution-refused: 同じ長さの別スクリプトに置換しても拒否される。
    // - fractional-args-admitted: 小数（非正規化数 5e-324 を含む）引数でもダイジェストが一致し受理される。
    // - substitute-script-baseline: 置換用スクリプト自体は正しく動く（拒否の原因がダイジェストだけである根拠）。
    @Test
    @Timeout(600)
    void fg10aDigestIntegrityHoldsAcrossTamperAndFractionalArgsOnMySql()
            throws Exception {
        runLetter("fg10a", List.of("tampered-script-refused",
                "same-length-substitution-refused",
                "fractional-args-admitted",
                "substitute-script-baseline"));
    }

    // 【補足】1 つの「letter」（ゲート名、ここでは fg10a）を実行する共通処理。
    // -Dqwen.fg10a.case=<ケース名> を指定すると 1 ケースだけに絞れる（デバッグ用）。
    private void runLetter(String letter, List<String> allCases)
            throws Exception {
        assertThat(System.getProperty("mysql.url"))
                .as("FG10 requires -Dmysql.url").startsWith("jdbc:mysql:");
        assertThat(System.getProperty("mysql.user"))
                .as("FG10 requires -Dmysql.user").isNotBlank();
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
                "fg10-cases", letter);
        deleteRecursively(casesRoot);
        Files.createDirectories(casesRoot);
        String tenant = UUID.randomUUID().toString();
        Path cli = cliEntry();
        String node = System.getProperty("node.executable");
        Files.createDirectory(temporary.resolve("runtime"));
        // The publication service base-url must name the public connector
        // before boot — and so must the two loopback peers the driver
        // owns: the store proxy (the server-side session-store.base-url,
        // so the relay-created child Session's store traffic crosses it)
        // and the packaged Harness (harness.base-url). All three ports are
        // pinned before Spring boots.
        // 公開サービスの base-url には、起動前に公開コネクターのアドレスを設定する。ドライバーが所有する
        // ループバック上の 2 つの接続先も同様である。サーバー側の session-store.base-url
        // はストアプロキシを指し、リレーが作成した子セッションのストア通信もここを通る。
        // harness.base-url は配布版 Harness を指す。3 つのポートはいずれも Spring の起動前に確定させる。
        int port = reservePort();
        int storeProxyPort = reservePort();
        int harnessPort = reservePort();

        // 【補足】Spring Boot のコマンドライン引数で設定を上書きして起動する。Session Store は
        // ドライバーのストアプロキシ経由、Harness は配布版 CLI、Runtime Broker はローカルプロセスで動かす。
        // 資格情報・トークンはすべてテスト用の固定値。
        var arguments = new ArrayList<>(List.of("--server.address=127.0.0.1",
                "--server.port=" + port,
                "--spring.datasource.url=" + System.getProperty("mysql.url"),
                "--spring.datasource.driver-class-name=com.mysql.cj.jdbc.Driver",
                "--spring.datasource.username="
                        + System.getProperty("mysql.user"),
                "--spring.datasource.password="
                        + System.getProperty("mysql.password", ""),
                "--qwen.managed-agent.session-store.enabled=true",
                "--qwen.managed-agent.session-store.base-url=http://127.0.0.1:"
                        + storeProxyPort,
                "--qwen.managed-agent.session-store.workspace-id=unused-global-workspace",
                "--qwen.managed-agent.harness.enabled=true",
                "--qwen.managed-agent.harness.workspace-files-enabled=true",
                "--qwen.managed-agent.harness.base-url=http://127.0.0.1:"
                        + harnessPort,
                "--qwen.managed-agent.harness.token=hosted-process-fixture-token",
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
                "--qwen.managed-agent.runtime-broker.worker-entry=" + cli));
        if (letter.equals("fg10a")) {
            // The tamper must land before the relay's first read of the
            // envelope: hold the scheduled scan out of the letter entirely
            // and let the probe drive the walk after the rewrite.
            //
            // 日本語
            // 改ざんはリレーがエンベロープを最初に読む前に入れる必要がある。そのため定期走査はこの letter の間
            // 一切動かないようにし（3600 秒遅延）、書き換え後の処理はプローブ（HostedWorkflowProbe の relay-create）に進めさせる。
            arguments.add(
                    "--qwen.managed-agent.child-relay.scan-delay=3600s");
        }
        List<Path> workspaces = new ArrayList<>();
        for (int index = 0; index < cases.size(); index++) {
            // Per-case evidence lives under target/fg10-cases/ — the CI
            // artifact carries it (the FG7 lesson: evidence in @TempDir
            // evaporates before anyone can diagnose a lane failure).
            // 各ケースの検証資料は target/fg10-cases/ に保存し、CI の成果物に含める。FG7 では @TempDir
            // に収めた資料がレーンの失敗を調べる前に消えてしまった。
            Path workspace = Files.createDirectory(
                    casesRoot.resolve(cases.get(index)));
            workspaces.add(workspace);
            // 【補足】ケースごとに Runtime Broker の Workspace マウント（tenant/storage-N/ルートディレクトリ）を登録する。
            String prefix = "--qwen.managed-agent.runtime-broker.workspace-mounts["
                    + index + "].";
            arguments.add(prefix + "tenant-id=" + tenant);
            arguments.add(prefix + "storage-id=storage-" + index);
            arguments.add(prefix + "root=" + workspace);
            Files.createDirectory(workspace.resolve("child"));
            // The storage guard's fail-closed identity check refuses a
            // mount root whose mtime still equals its birth time.
            // ストレージ保護機構は識別を確認できないと拒否する。マウントルートの変更時刻が作成時刻のまま
            // なら受け付けない。
            Files.setLastModifiedTime(workspace, FileTime.fromMillis(1));
        }
        var application = new SpringApplicationBuilder(
                ManagedAgentServerApplication.class);
        spring = (ServletWebServerApplicationContext) application.run(
                arguments.toArray(String[]::new));
        JdbcTemplate jdbc = spring.getBean("managedJdbcTemplate", JdbcTemplate.class);
        ManagedAgentStore store = spring.getBean(ManagedAgentStore.class);
        // 【補足】Linux では物理ストレージ保護（WorkspaceStorageGuard）に各ストレージを登録する。
        if ("Linux".equals(System.getProperty("os.name"))) {
            var guard = spring.getBean(
                    com.alibaba.qwen.code.managedagent.persistence.WorkspaceStorageGuard.class);
            for (int index = 0; index < cases.size(); index++) {
                guard.register(tenant, "storage-" + index,
                        UUID.randomUUID().toString());
            }
        }
        // 【補足】テストデータ投入: ケースごとに Workspace 行・アクセス権行を直接 INSERT し、
        // ストア API（insertWorkspaceSessionCommand）で Session を作成する。この情報がドライバー設定の cases になる。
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
        gateServer = HttpServer.create(new InetSocketAddress("127.0.0.1", 0),
                0);
        HostedWorkflowProbe probe = new HostedWorkflowProbe(jdbc, tenant,
                spring.getBean(ChildResultRelay.class), gateServer);
        gateServer.start();
        try (probe) {
            // 【補足】ドライバー設定ファイル（driver.json）を書き出してドライバーを起動し、最大 480 秒待つ。
            // ドライバーは "FG10_DIGEST_GATE_OK" をログに出力し、ケースごとの結果を results.json に書く。
            // finally で子孫プロセスまで強制終了し、プロセスのリークを防ぐ。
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
            driverConfig.put("storeProxyPort", storeProxyPort);
            driverConfig.put("harnessPort", harnessPort);
            driverConfig.put("cases", sessions);
            driverConfig.put("resultFile", resultFile.toString());
            json.writeValue(config.toFile(), driverConfig);
            Path log = casesRoot.resolve("driver.log");
            Process driver = new ProcessBuilder(node, "--import", "tsx",
                    "integration-tests/helpers/hosted-workflow-fault-driver.ts",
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
                assertThat(output).contains("FG10_DIGEST_GATE_OK");
                JsonNode reports = json.readTree(
                        Files.readString(resultFile));
                assertThat(reports).hasSize(cases.size());
                for (int index = 0; index < cases.size(); index++) {
                    assertCase(letter, jdbc, tenant, sessions.get(index),
                            reports.get(index));
                }
            } finally {
                driver.descendants()
                        .forEach(process -> process.destroyForcibly());
                if (driver.isAlive()) {
                    driver.destroyForcibly();
                }
            }
        }
    }

    // 【補足】ケース 1 件分の検証。共通部分として child_run レコードの kind が "workflow" で、pin された
    // definitionDigest がドライバーの計算したスクリプトの SHA-256 と一致することを確認し、
    // その後ケース名ごとの期待結果（switch）を確認する。
    private void assertCase(String letter, JdbcTemplate jdbc, String tenant,
            Map<String, Object> session, JsonNode report) throws Exception {
        String sessionId = session.get("sessionId").toString();
        String name = session.get("name").toString();
        assertThat(report.path("case").asText()).isEqualTo(name);
        JsonNode record = HostedGateTestSupport.extensionRecord(jdbc,
                tenant, sessionId, "child_run");
        // The workflow kind's identity: the record names the kind, and the
        // pin is the launch's own digest — computed over the script the
        // driver authored, never re-resolved from anywhere later.
        // ワークフローの種別はレコードに記録される。固定する値はドライバーが書いたスクリプトから起動時に
        // 算出したダイジェストであり、後からほかの場所で解決し直すことはない。
        assertThat(record.path("kind").asText())
                .as(name + " record kind").isEqualTo("workflow");
        assertThat(record.path("run").path("definition")
                .path("definitionDigest").asText())
                .as(name + " pinned digest intact")
                .isEqualTo(report.path("scriptSha256").asText())
                .isEqualTo(report.path("recordDigest").asText());
        switch (name) {
            case "tampered-script-refused",
                    "same-length-substitution-refused" -> {
                // The tampered copy was refused before any child spend:
                // the child Turn failed on the digest mismatch, the child
                // made no model call, the refusal named the two digests,
                // and the record never settled a false success.
                // 改変したコピーは子側でモデルを使う前に拒否された。ダイジェスト不一致で子ターンが失敗し、
                // モデル呼び出しは 0 回だった。拒否理由には両方のダイジェストが記載され、レコードが誤って
                // 成功で確定することもなかった。
                assertThat(report.path("childTurnStatus").asText())
                        .as(name + " child Turn failed on the mismatch")
                        .isEqualTo("FAILED");
                assertThat(report.path("childModelCalls").asInt())
                        .as(name + " the child spent no model call")
                        .isZero();
                assertThat(report.path("refusalNamed").asBoolean())
                        .as(name + " the refusal names the digest mismatch")
                        .isTrue();
                assertThat(record.path("run").path("state").asText())
                        .as(name + " never settled a false success")
                        .isNotEqualTo("settled");
                JsonNode tamper = report.path("tamperProof");
                assertThat(tamper.path("shaBefore").asText())
                        .as(name + " the tamper changed the stored bytes")
                        .isNotEqualTo(tamper.path("shaAfter").asText());
            }
            case "fractional-args-admitted" -> {
                // The fractional-args launch crossed the daemon/SDK
                // admission digest byte-identically: the child Turn
                // completed, never wedging on invalid_hosted_prompt — and
                // the values provably reached the execution end: the
                // Turn's final content echoes them. The wire rendering
                // varies by hop (the store renders the subnormal
                // 4.9E-324, the sandbox echoes 5e-324, keys arrive
                // sorted), so the driver parses the echo and compares
                // values exactly; here the raw output must carry the
                // echo and each value's exact ECMAScript rendering.
                // 小数を含む引数でデーモンと SDK の受付時ダイジェストがバイト単位で一致した。子ターンは
                // invalid_hosted_prompt で停止せず完了し、最終コンテンツに引数をそのまま返したため、
                // 実行先に値が届いたことも分かる。通信時の表記は経路によって異なる。ストアは非正規化数を
                // 4.9E-324 と表示し、サンドボックスは 5e-324 と返し、キーはソート済みで届く。
                // そこでドライバーは応答を解析して値の厳密一致を調べる。ここで確認する生出力には、応答と各値
                // の正確な ECMAScript 表記が含まれていなければならない。
                assertThat(report.path("childTurnStatus").asText())
                        .as(name + " child Turn completed")
                        .isEqualTo("COMPLETED");
                assertThat(report.path("invalidHostedPromptSeen")
                        .asBoolean())
                        .as(name + " never wedged on invalid_hosted_prompt")
                        .isFalse();
                assertThat(report.path("turnOutput").asText())
                        .as(name + " the fractional args echoed back with"
                                + " exact values")
                        .contains("FG10_ARGS_ECHO")
                        .contains("\\\"temperature\\\":0.1")
                        .contains("\\\"tiny\\\":5e-324")
                        .contains("\\\"label\\\":\\\"fg10\\\"");
            }
            case "substitute-script-baseline" -> {
                // The script the substitution tamper injects is a
                // syntactically valid, runnable workflow: launched
                // honestly it completes and returns its own sentinel.
                // This is what makes the substitution case's refusal
                // attributable to the digest mismatch alone.
                //
                // 日本語
                // 置換による改ざんで注入されるスクリプトは、構文的に正しく実行可能なワークフローである。正規に起動すれば
                // 完了して自身の目印（sentinel）を返す。これがあるからこそ、置換ケースでの拒否はダイジェスト不一致だけが
                // 原因だと言える。
                assertThat(report.path("childTurnStatus").asText())
                        .as(name + " child Turn completed")
                        .isEqualTo("COMPLETED");
                assertThat(report.path("turnOutput").asText())
                        .as(name + " the substitute script really ran")
                        .contains("FG10_SUBSTITUTED_OKAY");
            }
            default -> throw new IllegalArgumentException(name);
        }
    }

    // 【補足】ディレクトリを再帰削除する。深い階層（getNameCount が大きい）から順に消すことで、
    // 空になったディレクトリを後から削除できる。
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

    // 【補足】配布版 CLI のエントリーポイント。-Dqwen.cli.entry 未指定なら ../../dist/cli.js。
    // 事前に npm run build && npm run bundle が必要。repoRoot() はその 2 階層上をリポジトリルートとみなす。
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
