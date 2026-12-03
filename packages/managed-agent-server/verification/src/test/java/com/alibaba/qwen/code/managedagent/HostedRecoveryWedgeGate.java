package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionCreationCommand;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceStorageGuard;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.managedprobes.PublicationProbeWiring;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.boot.builder.SpringApplicationBuilder;
import org.springframework.boot.web.servlet.context.ServletWebServerApplicationContext;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;

import java.lang.management.ManagementFactory;
import java.lang.management.ThreadInfo;
import java.lang.management.ThreadMXBean;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.FileTime;
import java.sql.Connection;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;

// 【補足】このファイルの役割: Issue #13533 の A2（「復旧ブロック中の Session が 1 つあると、同じ Hosted Harness
// デーモン上の他 Session のターンまで止まる（wedge）」）が再発していないかを確かめる回帰ゲート（gate）テスト。
// Spring 制御プレーンをこの JVM 内で起動し、実際の操作は TypeScript のドライバー
// integration-tests/helpers/hosted-recovery-blocked-wedge-driver.ts（別プロセス）が行う。
// Java 側とドライバーは設定 JSON と「phase」「cleared」ファイルで連携する（下の本文参照）。
// 通常のテストでは実行されず、-Dqwen.wedge.probe=true のときだけ動く（Maven の hosted-harness-gates プロファイル）。
/**
 * Issue #13533 finding A2: one recovery-blocked session wedges later turns of
 * other sessions on the same hosted harness daemon.
 *
 * <p>Session α is put into the same recovery-blocked shape the A1 chain left
 * (admitted background start → failed reserve → cancel →
 * {@code close_not_started} → recovery-blocked turn, session renewing). The
 * A1 fix admitted the background Shell/Monitor families into the publication
 * contract, so the original 400-chain no longer exists at the endpoint; the
 * substitute used here is an injected reserve refusal on α's admitted
 * background start, injected once at the driver's relay with the same 400
 * {@code invalid_request} wire the pre-fix server answered — every downstream
 * step (cancel, close, recovery-block) then runs production code, and the
 * leftover shape matches what A1 produced. The substitute is documented in
 * the reproduction report for this issue.
 *
 * <p>Session β (and facultatively γ, or β as a preloaded session, per
 * -Dqwen.wedge.preloaded) then runs its turn(s) on the same daemon. The
 * regression expectation at this tree is <em>absent of wedge</em>: every
 * probe turn completes. If a probe ever wedges again, this test captures the
 * JVM thread dump (the managed-agent-server runs in-process), the MariaDB
 * transaction/lock state and the session rows, deletes session α's store
 * rows, asserts the probe recovers, and then fails as the A2 regression.
 *
 * <p>Collector-less: run through the {@code hosted-harness-gates} profile
 * ({@code mvn -Phosted-harness-gates -Dmysql.url=... -Dnode.executable=...}),
 * which includes the {@code Hosted*Gate} test classes and sets the probe
 * flag. The H3 domains are enabled upstream (#13856), so no bundle patch
 * or test switch is needed. Run with -Dqwen.wedge.control=true for the
 * no-fault control run.
 *
 * 日本語
 * Issue #13533 の指摘 A2: 復旧ブロック（recovery-blocked）状態の Session が 1 つあると、同じ
 * Hosted Harness デーモン上の他 Session の後続ターンが止まって（wedge して）しまう問題。
 *
 * <p>Session α を、A1 の連鎖が残したのと同じ復旧ブロック状態にする（受け付け済みのバックグラウンド開始
 * → 予約（reserve）失敗 → キャンセル → {@code close_not_started} → 復旧ブロックされたターン、
 * Session はリースを更新し続ける）。A1 の修正でバックグラウンドの Shell/Monitor 系が公開契約に
 * 含まれたため、元の 400 の連鎖はもうエンドポイントでは起きない。そこで代わりに、ドライバーの中継で
 * α のバックグラウンド開始に対する予約拒否を 1 回だけ注入し、修正前サーバーと同じ 400
 * {@code invalid_request} を返す。以降の手順（キャンセル、クローズ、復旧ブロック）はすべて本番コードが
 * 実行し、残る状態は A1 が作ったものと一致する。この代替手段は本 Issue の再現レポートに記載されている。
 *
 * <p>その後 Session β（任意で γ。-Dqwen.wedge.preloaded 指定時は β を事前読み込み済み Session として）が
 * 同じデーモンでターンを実行する。このツリーでの回帰期待値は「wedge が起きないこと」、つまり全検査ターンが
 * 完了すること。もし再び止まったら、このテストは JVM のスレッドダンプ（managed-agent-server は同一プロセスで動く）、
 * MariaDB のトランザクション/ロック状態、Session 行を採取し、α の Store 行を削除して検査ターンが回復することを
 * 確認したうえで、A2 の回帰として失敗させる。
 *
 * <p>コレクター不要: {@code hosted-harness-gates} プロファイル
 * （{@code mvn -Phosted-harness-gates -Dmysql.url=... -Dnode.executable=...}）で実行する。このプロファイルは
 * {@code Hosted*Gate} テストクラスを含め、probe フラグを設定する。H3 ドメインは上流で有効化済み（#13856）なので、
 * バンドルのパッチやテスト用スイッチは不要。障害なしの対照実行（control run）は -Dqwen.wedge.control=true で行う。
 */
public class HostedRecoveryWedgeGate {
    @TempDir
    private Path temporary;

    @Test
    @Timeout(1800)
    // 【補足】テスト全体の流れ:
    //   1. 前提確認（probe フラグ・Linux・MySQL・node・CLI）と証跡ディレクトリの初期化。
    //   2. 3 つのワークスペース（alpha/beta/gamma）と、Node.js の診断レポートを出せる node ラッパーを用意する。
    //   3. Spring を同一 JVM で起動し、DB にワークスペース・権限・Session を直接作る。
    //   4. 設定 JSON を書いてドライバー（TypeScript）を起動し、phase ファイルを監視する。
    //   5. wedge しなければ成功。wedge したら証跡を採取 → α の行を削除 → 回復を確認 → A2 回帰として失敗。
    public void recoveryBlockedSessionMustNotWedgeOtherSessionTurns()
            throws Exception {
        org.junit.jupiter.api.Assumptions.assumeTrue(
                "true".equals(System.getProperty("qwen.wedge.probe")),
                "A2 reproduction probe: skipped unless -Dqwen.wedge.probe=true");
        org.junit.jupiter.api.Assumptions.assumeTrue(
                "Linux".equals(System.getProperty("os.name")),
                "A2 reproduction requires Linux physical workspace storage");
        assertThat(System.getProperty("mysql.url")).as("A2 reproduction requires -Dmysql.url")
                .startsWith("jdbc:mysql:");
        assertThat(System.getProperty("mysql.user")).as("A2 reproduction requires -Dmysql.user").isNotBlank();
        String node = System.getProperty("node.executable");
        assertThat(node).as("Pass -Dnode.executable with an absolute Node.js 22+ path").isNotBlank();
        Path cli = Path.of(System.getProperty("qwen.cli.entry", "../../dist/cli.js"))
                .toAbsolutePath().normalize();
        assertThat(cli).as("CLI entry -Dqwen.cli.entry=%s", cli).isRegularFile();
        boolean control = "true".equals(System.getProperty("qwen.wedge.control"));
        Path moduleDir = Path.of(System.getProperty("user.dir")).toAbsolutePath();
        Path repoRoot = VerificationFixtures.repositoryRoot();
        assertThat(repoRoot.resolve("integration-tests/helpers/hosted-recovery-blocked-wedge-driver.ts"))
                .isRegularFile();
        Path evidence = (System.getProperty("qwen.wedge.evidence") != null
                ? Path.of(System.getProperty("qwen.wedge.evidence")).toAbsolutePath()
                : moduleDir.resolve("target/wedge-evidence")).resolve("wedge");
        Path moduleTarget = moduleDir.resolve("target").normalize();
        assertThat(evidence.normalize().startsWith(moduleTarget))
                .as("-Dqwen.wedge.evidence must resolve under %s before the recursive wipe", moduleTarget)
                .isTrue();
        Files.createDirectories(evidence);
        // Runs share this fixed evidence directory; a stale wedged run's
        // artifacts must not survive into a later green run's bundle, so the
        // subtree this invocation owns is wiped before any write.
        // 複数のテスト実行で同じ証跡ディレクトリを使う。停止した古い実行の成果物が後の成功時の証跡一式に
        // 混入しないよう、書き込みの前に今回の実行が所有するサブツリーを空にする。
        try (var stale = Files.walk(evidence)) {
            stale.sorted(java.util.Comparator.reverseOrder()).forEach(entry -> {
                try {
                    Files.deleteIfExists(entry);
                } catch (java.io.IOException ignored) {
                }
            });
        }
        Files.createDirectories(evidence);
        Path reportsDir = evidence.resolve("node-reports");
        Files.createDirectories(reportsDir);
        temporary = temporary.toRealPath();
        Files.createDirectory(temporary.resolve("runtime"));

        String tenant = UUID.randomUUID().toString();
        List<Path> workspaces = new ArrayList<>();
        List<String> workspaceIds = List.of("workspace-a", "workspace-b", "workspace-c");
        for (String name : List.of("alpha", "beta", "gamma")) {
            Path dir = Files.createDirectory(temporary.resolve(name));
            Files.createDirectory(dir.resolve("child"));
            Files.setLastModifiedTime(dir, FileTime.fromMillis(1));
            workspaces.add(dir);
        }
        // 【補足】node をそのまま使わずシェルラッパー経由で起動する。SIGUSR2 を送ると Node.js が診断レポート
        // （--report-on-signal: スタック・ハンドル等の JSON）を reportsDir に出すようにし、wedge 時の
        // worker 側の状態を採取できるようにするため。パスに引用符や改行があるとスクリプトが壊れるので事前に拒否する。
        Path wrapper = temporary.resolve("node-report-wrapper.sh");
        for (String path : List.of(node, reportsDir.toString())) {
            assertThat(path).as("wrapper paths must not contain a quote or newline")
                    .doesNotContain("\"").doesNotContain("\n");
        }
        Files.writeString(wrapper, "#!/bin/sh\nexec \"" + node
                + "\" --report-on-signal --report-signal=SIGUSR2 --report-directory=\""
                + reportsDir + "\" \"$@\"\n");
        wrapper.toFile().setExecutable(true);

        var arguments = new ArrayList<>(List.of(
                "--server.address=127.0.0.1", "--server.port=0",
                "--spring.datasource.url=" + System.getProperty("mysql.url"),
                "--spring.datasource.driver-class-name=com.mysql.cj.jdbc.Driver",
                "--spring.datasource.username=" + System.getProperty("mysql.user"),
                "--spring.datasource.password=" + System.getProperty("mysql.password", ""),
                "--qwen.managed-agent.session-store.enabled=true",
                // The conditional OSS-backed publication stack cannot boot
                // outside a provisioned rig, so the real controller and
                // stores are registered programmatically below with a stub
                // object store (A1's reserve is refused before any object
                // call), with only the entry-concurrency property bound.
                // OSS を使う条件付きの公開（publication）スタックは、準備済みの検証環境以外では起動できない。
                // そこで本物のコントローラーとストアは、下でスタブのオブジェクトストアと一緒にプログラムから
                // 登録する（A1 の予約はオブジェクト呼び出しより前に拒否されるのでスタブで足りる）。
                // プロパティとして束縛するのは entry-concurrency だけ。
                // 【補足】プログラムからの登録は PublicationProbeWiring（下の SpringApplicationBuilder に渡すクラス）が行う。
                "--qwen.managed-agent.tool-publication.entry-concurrency=32",
                "--qwen.managed-agent.harness.enabled=false",
                "--qwen.managed-agent.harness.capability-digest=sha256:" + "a".repeat(64),
                "--qwen.managed-agent.runtime-broker.enabled=true",
                "--qwen.managed-agent.runtime-broker.token=hosted-tools-broker-token",
                "--qwen.managed-agent.runtime-broker.durable-local-process=false",
                "--qwen.managed-agent.runtime-broker.trusted-local-reboot-recovery=false",
                "--qwen.managed-agent.runtime-broker.workspace-cwd=" + temporary,
                "--qwen.managed-agent.runtime-broker.state-directory=" + temporary.resolve("runtime"),
                "--qwen.managed-agent.runtime-broker.credential-key-id=test",
                "--qwen.managed-agent.runtime-broker.credential-key=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
                "--qwen.managed-agent.runtime-broker.node-executable=" + wrapper,
                "--qwen.managed-agent.runtime-broker.worker-entry=" + cli,
                "--qwen.managed-agent.runtime-broker.verified-workspace-recovery-enabled=false",
                "--qwen.managed-agent.runtime-broker.cli-entry=" + cli));
        for (int index = 0; index < workspaces.size(); index++) {
            String prefix = "--qwen.managed-agent.runtime-broker.workspace-mounts[" + index + "].";
            arguments.add(prefix + "tenant-id=" + tenant);
            arguments.add(prefix + "storage-id=storage-" + index);
            arguments.add(prefix + "root=" + workspaces.get(index));
        }
        var application = new SpringApplicationBuilder(ManagedAgentServerApplication.class,
                PublicationProbeWiring.class);
        try (var spring = (ServletWebServerApplicationContext) application.run(arguments.toArray(String[]::new))) {
            JdbcTemplate jdbc = spring.getBean(JdbcTemplate.class);
            var metadata = jdbc.queryForMap("SELECT VERSION() AS version, @@version_comment AS engine");
            System.out.println("A2_DATABASE " + metadata);
            assertThat(metadata.toString().toLowerCase())
                    .as("A2 reproduction requires MariaDB/MySQL, got %s", metadata)
                    .containsAnyOf("mysql", "mariadb");
            ManagedAgentStore store = spring.getBean(ManagedAgentStore.class);
            var sessions = new ArrayList<Map<String, Object>>();
            // 【補足】α は Shell 用プロファイル、β/γ は Files 用プロファイル。DB にワークスペースと
            // OPERATOR 権限を直接 INSERT し、Session はストア API（insertWorkspaceSessionCommand）で作る。
            String[] profiles = {"hosted-workspace-shell/1", "hosted-workspace-files/1",
                    "hosted-workspace-files/1"};
            for (int index = 0; index < 3; index++) {
                String workspaceId = workspaceIds.get(index);
                jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id,"
                        + " workspace_generation, storage_id, display_name, config_ref, policy_ref,"
                        + " state) VALUES (?, ?, 1, ?, 'Workspace', ?, ?, 'ACTIVE')",
                        tenant, workspaceId, "storage-" + index,
                        WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF);
                jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id,"
                        + " role) VALUES (?, ?, ?, 'OPERATOR')",
                        tenant, workspaceId, "actor".getBytes(StandardCharsets.UTF_8));
                var created = store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                        .tenantId(tenant)
                        .actorId("actor")
                        .idempotencyKey("create-" + index)
                        .requestDigest("sha256:" + "a".repeat(64))
                        .agentId("qwen-code")
                        .selection(new WorkspaceSelection(workspaceId, "child"))
                        .build());
                sessions.add(Map.of(
                        "sessionId", created.sessionId(),
                        "workspaceId", workspaceId,
                        "directory", workspaces.get(index).resolve("child").toString(),
                        "toolProfile", profiles[index],
                        // α's admitted background start is quick-exit, so the
                        // leftover execution is cheap to leave unresolved.
                        // α で受け付けるバックグラウンド開始はすぐ終わるコマンドなので、未解決のまま残る実行が
                        // あっても負荷は小さい。β/γ は PROBE_OK を出力するだけの検査コマンド。
                        "shellCommand", index == 0 ? "sleep 2" : "printf PROBE_OK\\n"));
            }
            var registration = new ManagedAgentProperties();
            registration.getRuntimeBroker().setVerifiedWorkspaceRecoveryEnabled(true);
            var mounts = new ArrayList<ManagedAgentProperties.RuntimeBroker.WorkspaceMount>();
            for (int index = 0; index < workspaces.size(); index++) {
                mounts.add(new ManagedAgentProperties.RuntimeBroker.WorkspaceMount(
                        tenant, "storage-" + index, workspaces.get(index).toString()));
            }
            registration.getRuntimeBroker().setWorkspaceMounts(mounts);
            var guard = new WorkspaceStorageGuard(jdbc,
                    new DataSourceTransactionManager(jdbc.getDataSource()), registration, new com.alibaba.qwen.code.runtimebroker.provisioning.NativeStorageIdentityReader());
            for (int index = 0; index < workspaces.size(); index++) {
                guard.register(tenant, "storage-" + index, UUID.randomUUID().toString());
            }
            // 【補足】ドライバーとの連携用ファイル:
            //   phaseFile  : ドライバーが進行状況を書く。"B_WEDGED_CONFIRMED" なら β のターンが止まったことを意味する。
            //   clearedFile: Java 側が α の行を削除し終えたら書く。ドライバーはこれを見て回復確認に進む。
            //   wire.jsonl : ドライバーの中継が記録した通信ログ。
            // storeUrl/brokerUrl はどちらもこの JVM の Spring（Session Store と Runtime Broker を兼ねる）。
            Path phaseFile = temporary.resolve("phase");
            Path clearedFile = temporary.resolve("cleared");
            Path config = temporary.resolve("driver.json");
            var driverConfig = new java.util.LinkedHashMap<String, Object>();
            driverConfig.put("tenantId", tenant);
            driverConfig.put("storeUrl", "http://127.0.0.1:" + spring.getWebServer().getPort()); // 【補足】server.port=0 で割り当てられた実ポート
            driverConfig.put("brokerUrl", "http://127.0.0.1:" + spring.getWebServer().getPort()); // 【補足】同じ Spring が Broker も兼ねる
            driverConfig.put("cliEntry", cli.toString());
            driverConfig.put("driveFault", !control);
            driverConfig.put("control", control);
            if (!control) {
                driverConfig.put("injectReserveDenyForSessionId",
                        sessions.get(0).get("sessionId").toString());
            }
            driverConfig.put("bPreloaded", "true".equals(System.getProperty("qwen.wedge.preloaded")));
            driverConfig.put("bCaptureBytes", Long.getLong("qwen.wedge.bCaptureBytes", 0L));
            driverConfig.put("bToolProfile", System.getProperty("qwen.wedge.bToolProfile", ""));
            driverConfig.put("holdAfterBlockMs", Long.getLong("qwen.wedge.holdMs", 0L));
            driverConfig.put("phaseFile", phaseFile.toString());
            driverConfig.put("clearedFile", clearedFile.toString());
            driverConfig.put("wireFile", temporary.resolve("wire.jsonl").toString());
            driverConfig.put("evidenceDir", evidence.toString());
            driverConfig.put("reportsDir", reportsDir.toString());
            driverConfig.put("sessions", sessions);
            new ObjectMapper().writeValue(config.toFile(), driverConfig);
            Path driverLog = temporary.resolve("driver.log");
            // 【補足】ドライバーは tsx（TypeScript をそのまま実行するローダー）でリポジトリのルートから起動する。
            Process driver = new ProcessBuilder(node, "--import", "tsx",
                    "integration-tests/helpers/hosted-recovery-blocked-wedge-driver.ts",
                    config.toString())
                    .directory(repoRoot.toFile())
                    .redirectErrorStream(true).redirectOutput(driverLog.toFile()).start();
            Files.writeString(evidence.resolve("sessions.txt"),
                    "tenant=" + tenant + "\nalpha=" + sessions.get(0).get("sessionId")
                            + "\nbeta=" + sessions.get(1).get("sessionId")
                            + "\ngamma=" + sessions.get(2).get("sessionId") + "\n");
            try {
                // 【補足】対照実行: 障害を注入しないので、ドライバーが正常終了し HOSTED_WEDGE_CONTROL_OK を出せば成功。
                if (control) {
                    assertThat(driver.waitFor(300, TimeUnit.SECONDS))
                            .as("Control driver timeout:\n%s", Files.readString(driverLog)).isTrue();
                    Files.copy(driverLog, evidence.resolve("driver-final.log"),
                            java.nio.file.StandardCopyOption.REPLACE_EXISTING);
                    String controlLog = Files.readString(driverLog);
                    System.out.println(controlLog);
                    assertThat(driver.exitValue())
                            .as("Control driver output:\n%s", controlLog).isZero();
                    assertThat(controlLog).contains("HOSTED_WEDGE_CONTROL_OK");
                    return;
                }
                // 【補足】最大 15 分、phase ファイルを 0.4 秒間隔で監視する。wedge 確認かドライバー終了で抜ける。
                boolean wedged = false;
                long watchDeadline = System.currentTimeMillis() + 900_000;
                while (System.currentTimeMillis() < watchDeadline) {
                    if (Files.exists(phaseFile)
                            && Files.readString(phaseFile).trim().equals("B_WEDGED_CONFIRMED")) {
                        wedged = true;
                        break;
                    }
                    if (!driver.isAlive()) {
                        break;
                    }
                    Thread.sleep(400);
                }
                Files.copy(driverLog, evidence.resolve("driver.log"),
                        java.nio.file.StandardCopyOption.REPLACE_EXISTING);
                if (!wedged) {
                    String log = Files.readString(driverLog);
                    if (!driver.isAlive()) {
                        assertThat(driver.waitFor(60, TimeUnit.SECONDS))
                                .as("Driver exit wait:\n%s", log).isTrue();
                        if (log.contains("HOSTED_WEDGE_ABSENT") && driver.exitValue() == 0) {
                            // Regression expectation: with α recovery-blocked, the
                            // probes' turns complete. Anything else is the A2
                            // wedge returning.
                            // 回帰の有無を確認する。Session α が復旧ブロック中でも、検査する他の Session
                            // の各ターンは完了する必要がある。完了しなければ A2 の処理停止が再発している。
                            dumpAll(jdbc, evidence, sessions, tenant, "not-wedged");
                            return;
                        }
                        if (log.contains("HOSTED_RECOVERY_WEDGE_OK")) {
                            dumpAll(jdbc, evidence, sessions, tenant, "wedge-regression");
                            throw new AssertionError(
                                    "A2 REGRESSION: a probe turn wedged with α recovery-blocked"
                                            + " and only completed after α's rows were cleared."
                                            + " See " + evidence + " and driver log:\n" + log);
                        }
                        throw new AssertionError("Driver exited unexpectedly (wedged=" + wedged
                                + "). Log:\n" + log);
                    }
                    throw new AssertionError("Watch deadline expired with the driver still"
                            + " running (wedged=" + wedged + "). Log:\n" + log);
                }

                // --- A2 reproduced: capture the full park-point evidence --------
                // A2 を再現した時点で、処理が保留された位置の検証資料をすべて記録する。
                Files.writeString(evidence.resolve("java-threads.txt"), threadDump());
                dumpAll(jdbc, evidence, sessions, tenant, "before-clear");

                // --- Clear session α's store rows, like the rig operator did ---
                // 検証環境のオペレーターが行ったのと同じように、Session α の Store 行を削除する。
                // 【補足】削除が済んだら clearedFile を書き、ドライバーに回復確認を始めさせる。
                String alpha = sessions.get(0).get("sessionId").toString();
                String clearReport = clearSessionRows(jdbc, alpha);
                Files.writeString(evidence.resolve("clear-alpha.txt"), clearReport);
                Files.writeString(clearedFile, clearReport);
                dumpAll(jdbc, evidence, sessions, tenant, "after-clear");

                // The driver's post-clear budget is two sequential 240 s
                // windows plus a 30 s transcript fetch; exceeding it turns a
                // legitimate recovery into an opaque timeout and discards the
                // clear-and-recover evidence this witness exists to collect.
                // ドライバーの削除後の持ち時間は、順に実行する 240 秒の待機枠 2 つと 30 秒のトランスクリプト取得。
                // これを超える待ち時間にしないと、正当な回復が原因不明のタイムアウトに変わり、この検証が集めるべき
                // 「削除して回復した」証跡が失われる。
                // 【補足】ここまで来たら回復したかどうかに関わらず A2 は再現しているので、最後は必ず失敗させる。
                assertThat(driver.waitFor(600, TimeUnit.SECONDS))
                        .as("Driver timeout:\n%s", Files.readString(driverLog)).isTrue();
                Files.copy(driverLog, evidence.resolve("driver-final.log"),
                        java.nio.file.StandardCopyOption.REPLACE_EXISTING);
                String log = Files.readString(driverLog);
                System.out.println(log);
                assertThat(driver.exitValue()).as("Driver output:\n%s", log).isZero();
                throw new AssertionError(
                        "A2 REGRESSION: a probe turn wedged with α recovery-blocked and only"
                                + " completed after α's rows were cleared. See " + evidence
                                + " and driver log:\n" + log);
            } finally {
                // 【補足】ドライバーとその子孫（Harness や worker）を確実に強制終了し、プロセスを残さない。
                driver.descendants().forEach(ProcessHandle::destroyForcibly);
                if (driver.isAlive()) {
                    driver.destroyForcibly();
                }
            }
        }
    }

    // 【補足】この JVM（Spring が同居）の全スレッドのスタックと保持ロックを文字列化する。
    // wedge 時に Java 側のどこで待っているか（ロック待ち・DB 待ちなど）を後から調べるため。
    private static String threadDump() {
        ThreadMXBean bean = ManagementFactory.getThreadMXBean();
        StringBuilder out = new StringBuilder();
        out.append("threadCount=").append(bean.getThreadCount()).append('\n');
        for (ThreadInfo info : bean.dumpAllThreads(true, true)) {
            out.append('\n').append('"').append(info.getThreadName()).append('"')
                    .append(" id=").append(info.getThreadId())
                    .append(" state=").append(info.getThreadState())
                    .append(" lock=").append(info.getLockName())
                    .append(" lockOwner=").append(info.getLockOwnerName())
                    .append('\n');
            for (StackTraceElement frame : info.getStackTrace()) {
                out.append("    at ").append(frame).append('\n');
            }
            for (var monitor : info.getLockedMonitors()) {
                out.append("    - locked ").append(monitor).append('\n');
            }
            for (var ownable : info.getLockedSynchronizers()) {
                out.append("    - sync ").append(ownable).append('\n');
            }
        }
        return out.toString();
    }

    // 【補足】DB 側の証跡を db-<tag>.txt に書く: 接続一覧、InnoDB のトランザクション・行ロック・メタデータロック、
    // 各 Session のジャーナルヘッド・直近のジャーナルトランザクション・出力キャプチャー、Session に紐づく全テーブル行。
    // MySQL と MariaDB でテーブルの有無が違うため、各クエリは失敗しても記録して続行する（query() 参照）。
    private void dumpAll(JdbcTemplate jdbc, Path evidence, List<Map<String, Object>> sessions,
            String tenant, String tag) throws Exception {
        StringBuilder out = new StringBuilder();
        query(out, jdbc, "PROCESSLIST",
                "SELECT ID, USER, HOST, DB, COMMAND, TIME, STATE, LEFT(INFO, 400) AS INFO"
                        + " FROM information_schema.PROCESSLIST ORDER BY ID");
        query(out, jdbc, "INNODB_TRX",
                "SELECT TRX_ID, TRX_STATE, TRX_STARTED, TRX_MYSQL_THREAD_ID, TRX_ROWS_LOCKED,"
                        + " TRX_ISOLATION_LEVEL, LEFT(TRX_QUERY, 400) AS TRX_QUERY"
                        + " FROM information_schema.INNODB_TRX");
        query(out, jdbc, "DATA_LOCKS",
                "SELECT ENGINE, ENGINE_LOCK_ID, ENGINE_TRANSACTION_ID, THREAD_ID, OBJECT_SCHEMA,"
                        + " OBJECT_NAME, LOCK_TYPE, LOCK_MODE, LOCK_STATUS, LEFT(LOCK_DATA, 120) AS LOCK_DATA"
                        + " FROM performance_schema.data_locks");
        query(out, jdbc, "INNODB_LOCKS_LEGACY", "SELECT * FROM information_schema.INNODB_LOCKS");
        query(out, jdbc, "INNODB_LOCK_WAITS_LEGACY", "SELECT * FROM information_schema.INNODB_LOCK_WAITS");
        query(out, jdbc, "METADATA_LOCKS",
                "SELECT OBJECT_SCHEMA, OBJECT_NAME, LOCK_TYPE, LOCK_DURATION, LOCK_STATUS,"
                        + " SOURCE, OWNER_THREAD_ID FROM performance_schema.metadata_locks");
        try {
            var status = jdbc.queryForMap("SHOW ENGINE INNODB STATUS");
            out.append("=== SHOW ENGINE INNODB STATUS ===\n").append(status.get("Status")).append('\n');
        } catch (Exception error) {
            out.append("INNODB STATUS failed: ").append(error).append('\n');
        }
        for (Map<String, Object> session : sessions) {
            String id = session.get("sessionId").toString();
            query(out, jdbc, "journal_head " + id,
                    "SELECT tenant_id, session_id, workspace_id, state, recovery_status,"
                            + " recovery_detail_code, writer_id, writer_generation,"
                            + " journal_revision, committed_sequence, activation_epoch,"
                            + " writer_lease_until, gmt_modified FROM"
                            + " ma_session_head WHERE tenant_id = ? AND"
                            + " session_id = ?", tenant, id);
            query(out, jdbc, "journal_tx " + id,
                    "SELECT session_id, operation, command_id, journal_revision, first_sequence,"
                            + " last_sequence, gmt_create FROM ma_session_journal_tx"
                            + " WHERE tenant_id = ? AND session_id = ? ORDER BY journal_revision"
                            + " DESC LIMIT 25", tenant, id);
            query(out, jdbc, "publications " + id,
                    "SELECT publication_id, tenant_id, session_id, retention_state, state,"
                            + " capture_used_bytes FROM ma_output_capture WHERE tenant_id = ?"
                            + " AND session_id = ?", tenant, id);
        }
        dumpSessionRows(jdbc, out, sessions);
        Files.writeString(evidence.resolve("db-" + tag + ".txt"), out.toString());
    }

    private static void query(StringBuilder out, JdbcTemplate jdbc, String label, String sql,
            Object... args) {
        out.append("=== ").append(label).append(" ===\n");
        try {
            for (Map<String, Object> row : jdbc.queryForList(sql, args)) {
                out.append(row).append('\n');
            }
        } catch (Exception error) {
            out.append("query failed: ").append(error.getMessage()).append('\n');
        }
    }

    /** Every table row keyed by any probe session id, through any session-ish column.
     * セッションに相当するいずれかの列がプローブセッションの ID をキーとする、すべてのテーブル行。
     */
    private static void dumpSessionRows(JdbcTemplate jdbc, StringBuilder out,
            List<Map<String, Object>> sessions) throws Exception {
        List<String> ids = sessions.stream()
                .map(session -> session.get("sessionId").toString()).toList();
        String placeholders = String.join(", ", java.util.Collections.nCopies(ids.size(), "?"));
        for (String table : sessionTables(jdbc)) {
            for (String column : sessionColumns(jdbc, table)) {
                out.append("=== rows ").append(table).append('.').append(column).append(" ===\n");
                try {
                    List<Map<String, Object>> rows = jdbc.queryForList(
                            "SELECT * FROM " + table + " WHERE " + column + " IN ("
                                    + placeholders + ") LIMIT 40", ids.toArray());
                    for (Map<String, Object> row : rows) {
                        out.append(row).append('\n');
                    }
                    out.append("(count=").append(rows.size());
                    if (rows.size() == 40) {
                        out.append(", sample capped at 40");
                    }
                    out.append(")\n");
                } catch (Exception error) {
                    out.append("query failed: ").append(error.getMessage()).append('\n');
                }
            }
        }
    }

    // 【補足】information_schema からスキーマを調べ、session_id / harness_session_id 列を持つテーブルを列挙する。
    // テーブル名を決め打ちしないので、スキーマが増えても漏れなく採取・削除できる。
    private static List<String> sessionTables(JdbcTemplate jdbc) {
        return jdbc.queryForList(
                "SELECT DISTINCT table_name FROM information_schema.columns"
                        + " WHERE table_schema = DATABASE() AND (column_name = 'session_id'"
                        + " OR column_name = 'harness_session_id') ORDER BY table_name",
                String.class);
    }

    private static List<String> sessionColumns(JdbcTemplate jdbc, String table) {
        return jdbc.queryForList(
                "SELECT column_name FROM information_schema.columns WHERE table_schema = DATABASE()"
                        + " AND table_name = ? AND (column_name = 'session_id'"
                        + " OR column_name = 'harness_session_id') ORDER BY column_name",
                String.class, table);
    }

    // 【補足】α の行を全テーブルから削除する。外部キー制約の順序で失敗するテーブルがあり得るため、
    // エラーが 0 になるまで最大 8 ラウンド繰り返す（削除順を事前に決めなくて済む）。結果は報告文字列で返す。
    private static String clearSessionRows(JdbcTemplate jdbc, String sessionId) throws Exception {
        StringBuilder out = new StringBuilder();
        String database;
        try (Connection connection = jdbc.getDataSource().getConnection()) {
            database = connection.getCatalog();
        }
        out.append("clearing session ").append(sessionId).append(" in ").append(database).append('\n');
        for (int round = 0; round < 8; round++) {
            int errors = 0;
            out.append("--- round ").append(round).append(" ---\n");
            for (String table : sessionTables(jdbc)) {
                for (String column : sessionColumns(jdbc, table)) {
                    try {
                        int deleted = jdbc.update("DELETE FROM " + table + " WHERE " + column + " = ?",
                                sessionId);
                        if (deleted > 0) {
                            out.append("deleted ").append(deleted).append(" from ").append(table)
                            .append('.').append(column).append('\n');
                        }
                    } catch (Exception error) {
                        errors++;
                        out.append("FAILED ").append(table).append('.').append(column).append(' ')
                                .append(error.getMessage()).append('\n');
                    }
                }
            }
            if (errors == 0) {
                out.append("clear complete in round ").append(round).append('\n');
                return out.toString();
            }
            Thread.sleep(500);
        }
        out.append("CLEAR INCOMPLETE after 8 rounds\n");
        return out.toString();
    }
}
