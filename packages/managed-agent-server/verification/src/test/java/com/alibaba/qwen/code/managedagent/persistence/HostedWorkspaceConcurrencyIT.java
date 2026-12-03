package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties.RuntimeBroker.WorkspaceMount;
import com.alibaba.qwen.code.managedagent.config.runtime.EmbeddedRuntimeBroker;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionCreationCommand;
import com.alibaba.qwen.code.managedagent.contracts.workspace.StorageIdentityReader;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.adapter.HttpRuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.http.RuntimeBrokerHttpControllerTestFixture;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaProjection;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.provisioning.local.LocalProcessRuntimeProvisioner;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.h2.tools.Server;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.transaction.support.TransactionTemplate;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.io.PrintWriter;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.nio.file.attribute.BasicFileAttributes;
import java.nio.file.attribute.FileTime;
import java.nio.file.attribute.PosixFilePermissions;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;

// 【補足】このファイルの役割: ホスト型ワークスペース（同じディスク上のフォルダを複数のランタイムで共有する仕組み）の
// 排他制御を、実際に「2 つの別 JVM プロセスの Runtime Broker」を起動して検証する統合テスト（IT）。
// - DB: system property mysql.url があれば実 MySQL、無ければ H2 の TCP サーバー（プロセス間で共有するため TCP）。
// - Broker: 内部クラス Broker が子プロセスとして BrokerMain を起動し、HTTP で操作、標準入力で fence/restore 等の
//   管理コマンドを送る。ワーカーは Node の CLI バンドル（qwen.cli.entry、既定 ../../dist/cli.js）。
// - 競合タイミングの再現: ファイル（armed/reached/resume）を使った「バリア」で Broker を特定の段階で一時停止させ、
//   その間にもう一方の Broker から fence（立ち入り禁止）などを行う。sleep に頼らず決定的に競合を作るための仕組み。
// 守るべき性質: ストレージ所有行 ma_storage_owner（mount_state / mount_revision / holder_id など）が、
// 遅れて届いた古い操作で上書きされないこと、他セッションの作業を巻き込まないこと。
class HostedWorkspaceConcurrencyIT {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final boolean LINUX = System.getProperty("os.name").equals("Linux");
    private static final String TOKEN = "w1-concurrency-fixture";
    @TempDir Path temporary;

    // 【補足】2 つの Broker プロセス（first / second）で、次の競合を順に再現する。
    //   1. first が claim 直前で停止中に second が fence → first の取得は 409 workspace_unavailable で拒否され、
    //      DB 行は fence 後のまま、ツール実行も 0 件、ワークスペースにはマーカーファイル以外何も作られない
    //   2. first が claim 直後で停止中に second が古い revision で fence → 失敗し、所有行は変わらない
    //   3. first がツール実行の dispatch 直前で停止中に fence → 失敗し、書き込みは再開後にだけ行われる
    //   4. first の release 処理の途中で second が新しい revision で取得 → first の遅れた 2 回目の release は
    //      新しい所有状態を壊さない（重複した古い release は無害）
    //   5. （Linux のみ）ワーカー喪失（LOST）からの後片付けが遅れて実行されても、新しい所有状態を壊さない
    // mount_revision が 1→2→3→4 と上がり、古い revision の操作が無効化されていく様子を確認している。
    @Test
    @Timeout(180)
    void twoBrokerProcessesFenceClaimDispatchAndStaleCleanup() throws Exception {
        temporary = temporary.toRealPath();
        Server h2 = null;
        String url = System.getProperty("mysql.url");
        String user = System.getProperty("mysql.user", "sa");
        String password = System.getProperty("mysql.password", "");
        if (url == null) {
            h2 = Server.createTcpServer("-tcpPort", "0", "-ifNotExists").start();
            url = "jdbc:h2:tcp://localhost:" + h2.getPort() + "/mem:w1-" + UUID.randomUUID()
                    // 【補足】子プロセスの Broker からも同じインメモリ DB に接続できるよう、H2 を TCP サーバーとして起動している。
                    + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE";
        } else {
            assertThat(url).startsWith("jdbc:mysql:");
            assertThat(LINUX).as("MySQL acceptance requires physical Linux identity").isTrue();
        }
        var source = new DriverManagerDataSource(url, user, password);
        var jdbc = new ManagedSchemaJdbcTemplate(source);
        // 【補足】テストごとにランダムなテナント ID を使い、共有 MySQL 上でも他の実行とデータが混ざらないようにする。
        // 終了時は cleanupTenant() でこのテナントの行をすべて削除する。
        String tenant = UUID.randomUUID().toString();
        Throwable failure = null;
        try {
            Path root = Files.createDirectory(temporary.resolve("workspace"));
            // Keep initialized-root mtime distinct from birth time without relying on sleeps.
            // 待機時間に頼らず、初期化済みルートの mtime を作成時刻と異なる値にする。
            Files.setLastModifiedTime(root, FileTime.fromMillis(1));
            Files.createDirectory(temporary.resolve("initial-state"));
            var properties = properties(tenant, root, temporary.resolve("initial-state"));
            ManagedSchema.initialize(source);
            var store = store(source, properties);
            jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation,"
                    + " storage_id, display_name, config_ref, policy_ref, state)"
                    + " VALUES (?, 'workspace', 1, 'storage', 'Race', ?, ?, 'ACTIVE')", tenant,
                    WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF);
            jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                    + " VALUES (?, 'workspace', ?, 'OPERATOR')", tenant, "actor".getBytes(StandardCharsets.UTF_8));
            var transaction = new TransactionTemplate(new DataSourceTransactionManager(source));
            String firstSession = transaction.execute(status -> store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                    .tenantId(tenant)
                    .actorId("actor")
                    .idempotencyKey("first")
                    .requestDigest("sha256:" + "a".repeat(64))
                    .agentId("qwen-code")
                    .selection(new WorkspaceSelection("workspace", "."))
                    .build()).sessionId());
            String secondSession = transaction.execute(status -> store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                    .tenantId(tenant)
                    .actorId("actor")
                    .idempotencyKey("second")
                    .requestDigest("sha256:" + "b".repeat(64))
                    .agentId("qwen-code")
                    .selection(new WorkspaceSelection("workspace", "."))
                    .build()).sessionId());
            // 【補足】準備: ワークスペース行とアクセス権を作り、同じワークスペースを使う 2 つのセッションを作成し、
            // ストレージ（"storage"）を WorkspaceStorageGuard に登録する。config は子プロセスへ渡す接続情報。
            guard(source, properties).register(tenant, "storage", UUID.randomUUID().toString());
            Map<String, Object> config = Map.of("url", url, "user", user, "password", password,
                    "tenant", tenant, "root", root.toString());
            try (Broker first = new Broker("first", config); Broker second = new Broker("second", config)) {
                second.ok("/runtimes:warm", Map.of("harnessSessionId", secondSession));
                // 【補足】段階 1: first を claim 直前で止め、その間に second が fence する。
                String runtime = UUID.randomUUID().toString();
                first.arm("before-claim");
                var pending = first.acquire(firstSession, runtime);
                first.reached(pending);
                first.assertWorker();
                second.assertWorker();
                String operation = UUID.randomUUID().toString();
                second.command("fence", 1, operation, true);
                var fenced = row(jdbc, tenant);
                assertThat(fenced).containsEntry("mount_state", "FENCED").containsEntry("mount_revision", 1L);
                for (String field : List.of("holder_id", "binding_id", "runtime_generation", "runtime_session_id")) {
                    assertThat(fenced.get(field)).as("%s", field).isNull();
                }
                first.resume();
                var refused = pending.get(20, TimeUnit.SECONDS);
                assertThat(row(jdbc, tenant)).isEqualTo(fenced);
                assertThat(refused.statusCode()).as("%s", refused.body()).isEqualTo(409);
                assertThat(refused.body()).contains("workspace_unavailable");
                assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_tool_execution WHERE binding_id IN"
                        + " (SELECT binding_id FROM ma_runtime_binding WHERE tenant_id = ?)",
                        Long.class, tenant)).isZero();
                try (var files = Files.list(root)) {
                    assertThat(files.map(path -> path.getFileName().toString()).toList())
                            .containsExactly(".qwen-managed-storage.json");
                }
                second.command("restore", 1, operation, true);

                // 【補足】段階 2・3: first を claim 直後 / dispatch 直前で止め、古い revision(2) の fence が効かないことを確認する。
                runtime = UUID.randomUUID().toString();
                first.arm("after-claim");
                pending = first.acquire(firstSession, runtime);
                first.reached();
                var held = row(jdbc, tenant);
                assertThat(held).containsEntry("mount_state", "READY").containsEntry("mount_revision", 2L);
                assertThat(member(jdbc, runtime)).isEqualTo(held.get("physical_id"));
                second.command("fence", 2, UUID.randomUUID().toString(), false);
                assertThat(row(jdbc, tenant)).isEqualTo(held);
                first.resume();
                assertOk(pending.get(20, TimeUnit.SECONDS));
                String execution = first.prepareWrite(firstSession, runtime, root.resolve("first.txt"), "first");
                first.arm("before-dispatch");
                pending = first.postAsync("/executions/" + execution + ":start",
                        Map.of("harnessSessionId", firstSession, "runtimeSessionId", runtime));
                first.reached();
                second.command("fence", 2, UUID.randomUUID().toString(), false);
                assertThat(row(jdbc, tenant)).isEqualTo(held);
                assertThat(root.resolve("first.txt")).doesNotExist();
                first.resume();
                assertOk(pending.get(20, TimeUnit.SECONDS));
                var executionStore = new JdbcToolExecutionRepository(source);
                long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(15);
                while (executionStore.findByExecutionCallId(execution).getResult() == null) {
                    if (System.nanoTime() > deadline) {
                        throw new AssertionError("Tool did not settle");
                    }
                    Thread.sleep(10);
                }
                assertThat(executionStore.findByExecutionCallId(execution).getResult())
                        .containsEntry("executionStatus", "success");
                assertThat(Files.readString(root.resolve("first.txt"))).isEqualTo("first");

                // 【補足】段階 4: first の release（BrokerMain 側で 2 回呼ばれる）の 1 回目の直後で止め、
                // その間に second が fence/restore してから取得する。再開後の 2 回目の release が新しい状態を壊さないこと。
                first.arm("after-release");
                pending = first.postAsync("/tool-sessions/" + runtime + ":release",
                        Map.of("harnessSessionId", firstSession));
                first.reached();
                first.assertWorker();
                operation = UUID.randomUUID().toString();
                second.command("fence", 2, operation, true);
                second.command("restore", 2, operation, true);
                String rival = UUID.randomUUID().toString();
                assertOk(second.acquire(secondSession, rival).get(20, TimeUnit.SECONDS));
                var newer = row(jdbc, tenant);
                assertThat(newer).containsEntry("mount_revision", 3L);
                assertThat(member(jdbc, rival)).isEqualTo(newer.get("physical_id"));
                first.resume();
                assertOk(pending.get(20, TimeUnit.SECONDS));
                assertThat(row(jdbc, tenant)).as("duplicate old release preserves guard").isEqualTo(newer);
                assertThat(member(jdbc, rival)).isEqualTo(newer.get("physical_id"));
                second.ok("/tool-sessions/" + rival + ":release", Map.of("harnessSessionId", secondSession));

                // 【補足】段階 5（Linux のみ）: ワーカープロセスを強制終了して LOST 後片付けを行い、その途中で止めて
                // second が新しい所有を取る。物理的なプロセス識別（PID・ファイル識別）が必要なため Linux 限定。
                if (LINUX) {
                    runtime = UUID.randomUUID().toString();
                    assertOk(first.acquire(firstSession, runtime).get(20, TimeUnit.SECONDS));
                    first.arm("after-lost-release");
                    first.sendCommand("lost-cleanup", 0, runtime);
                    first.reached();
                    operation = UUID.randomUUID().toString();
                    second.command("fence", 3, operation, true);
                    second.command("restore", 3, operation, true);
                    rival = UUID.randomUUID().toString();
                    assertOk(second.acquire(secondSession, rival).get(20, TimeUnit.SECONDS));
                    newer = row(jdbc, tenant);
                    assertThat(newer).containsEntry("mount_revision", 4L);
                    assertThat(member(jdbc, rival)).isEqualTo(newer.get("physical_id"));
                    first.resume();
                    first.commandResult(true);
                    assertThat(row(jdbc, tenant)).as("valid old LOST cleanup preserves guard").isEqualTo(newer);
                    assertThat(member(jdbc, rival)).isEqualTo(newer.get("physical_id"));
                    second.ok("/tool-sessions/" + rival + ":release", Map.of("harnessSessionId", secondSession));
                }
                System.out.println("W1_TWO_BROKER_A4_OK physical=" + LINUX + " staleLost=" + LINUX);
            }
        } catch (Exception | Error error) {
            // 【補足】本体の失敗を覚えておき、後片付けの失敗はそれに suppressed として付け足す（本来の原因を隠さないため）。
            failure = error;
            throw error;
        } finally {
            cleanupTenant(jdbc, tenant, h2, failure);
        }
    }

    // 【補足】1 つの Broker 内で、同じストレージを共有する 2 セッションが「メンバー」として共存できること、
    // そして各セッションが自分のメンバーシップだけを返却（handback）できることを検証する。
    //   - 2 セッションが同じ physical_id を共有し member_count=2 になる
    //   - 未完了の実行があるセッションの release-mount は 409 runtime_session_busy で拒否される
    //   - 古い mountClaimId による release-mount は 409 runtime_session_conflict
    //   - 正しい claim での release-mount 後も Runtime セッション自体は READY のまま（復旧で再利用できる）
    //   - 結果不明（UNKNOWN）の実行を抱えた識別情報は自分のメンバーを保持し続けるが、他セッションの作業は妨げない
    @Test
    @Timeout(120)
    void independentSessionsExecuteAndHandBackOnlyTheirOwnMembership() throws Exception {
        temporary = temporary.toRealPath();
        Server h2 = null;
        String url = System.getProperty("mysql.url");
        String user = System.getProperty("mysql.user", "sa");
        String password = System.getProperty("mysql.password", "");
        if (url == null) {
            h2 = Server.createTcpServer("-tcpPort", "0", "-ifNotExists").start();
            url = "jdbc:h2:tcp://localhost:" + h2.getPort() + "/mem:w1-" + UUID.randomUUID()
                    // 【補足】前のテストと同じく、H2 を TCP サーバーで起動して Broker 子プロセスと DB を共有する。
                    + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE";
        } else {
            assertThat(url).startsWith("jdbc:mysql:");
            assertThat(LINUX).as("MySQL acceptance requires physical Linux identity").isTrue();
        }
        var source = new DriverManagerDataSource(url, user, password);
        var jdbc = new ManagedSchemaJdbcTemplate(source);
        String tenant = UUID.randomUUID().toString();
        Throwable failure = null;
        try {
            Path root = Files.createDirectory(temporary.resolve("workspace"));
            Files.setLastModifiedTime(root, FileTime.fromMillis(1));
            Files.createDirectory(temporary.resolve("initial-state"));
            var properties = properties(tenant, root, temporary.resolve("initial-state"));
            ManagedSchema.initialize(source);
            var store = store(source, properties);
            jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation,"
                    + " storage_id, display_name, config_ref, policy_ref, state)"
                    + " VALUES (?, 'workspace', 1, 'storage', 'Mount', ?, ?, 'ACTIVE')", tenant,
                    WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF);
            jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                    + " VALUES (?, 'workspace', ?, 'OPERATOR')", tenant, "actor".getBytes(StandardCharsets.UTF_8));
            var transaction = new TransactionTemplate(new DataSourceTransactionManager(source));
            String firstSession = transaction.execute(status -> store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                    .tenantId(tenant)
                    .actorId("actor")
                    .idempotencyKey("first")
                    .requestDigest("sha256:" + "a".repeat(64))
                    .agentId("qwen-code")
                    .selection(new WorkspaceSelection("workspace", "."))
                    .build()).sessionId());
            String secondSession = transaction.execute(status -> store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                    .tenantId(tenant)
                    .actorId("actor")
                    .idempotencyKey("second")
                    .requestDigest("sha256:" + "b".repeat(64))
                    .agentId("qwen-code")
                    .selection(new WorkspaceSelection("workspace", "."))
                    .build()).sessionId());
            guard(source, properties).register(tenant, "storage", UUID.randomUUID().toString());
            Map<String, Object> config = Map.of("url", url, "user", user, "password", password,
                    "tenant", tenant, "root", root.toString());
            try (Broker broker = new Broker("mount", config)) {
                String holderRuntime = UUID.randomUUID().toString();
                String claim = UUID.randomUUID().toString();
                assertOk(broker.acquire(firstSession, holderRuntime, claim).get(20, TimeUnit.SECONDS));
                var held = row(jdbc, tenant);
                assertThat(member(jdbc, holderRuntime)).isEqualTo(held.get("physical_id"));
                String rival = UUID.randomUUID().toString();
                assertOk(broker.acquire(secondSession, rival).get(20, TimeUnit.SECONDS));
                assertThat(member(jdbc, rival)).isEqualTo(held.get("physical_id"));
                held = row(jdbc, tenant);
                assertThat(held).containsEntry("member_count", 2L);

                // #13800: unfinished work keeps the mount honestly — the
                // narrow release refuses while anything is unproven, never
                // dropping an exclusion live work still needs.
                // #13800。未完了の作業に必要なマウントはそのまま保持する。限定的な解放は未確認事項がある間は
                // 拒否し、稼働中の作業に必要な排他制御を手放さない。
                String pending = broker.prepareWrite(firstSession, holderRuntime, root.resolve("gate.txt"), "gate");
                String neighborWrite = broker.prepareWrite(secondSession, rival, root.resolve("neighbor.txt"), "neighbor");
                assertOk(broker.postAsync("/executions/" + neighborWrite + ":start",
                        Map.of("harnessSessionId", secondSession, "runtimeSessionId", rival)).get(20, TimeUnit.SECONDS));
                awaitSettled(source, neighborWrite);
                assertThat(Files.readString(root.resolve("neighbor.txt"))).isEqualTo("neighbor");
                assertThat(root.resolve("gate.txt")).doesNotExist();

                var busy = broker.postAsync("/tool-sessions/" + holderRuntime + ":release-mount",
                        Map.of("harnessSessionId", firstSession, "mountClaimId", claim)).get(20, TimeUnit.SECONDS);
                assertThat(busy.statusCode()).as("%s", busy.body()).isEqualTo(409);
                assertThat(busy.body()).contains("runtime_session_busy");
                assertThat(row(jdbc, tenant)).isEqualTo(held);

                // Settle the execution; the recovery-blocked turn's handback now succeeds.
                // 実行を確定すると、復旧をブロックされたターンの返却が成功する。
                assertOk(broker.postAsync("/executions/" + pending + ":start",
                        Map.of("harnessSessionId", firstSession, "runtimeSessionId", holderRuntime))
                        .get(20, TimeUnit.SECONDS));
                var executionStore = new JdbcToolExecutionRepository(source);
                long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(15);
                while (executionStore.findByExecutionCallId(pending).getResult() == null) {
                    if (System.nanoTime() > deadline) {
                        throw new AssertionError("Tool did not settle");
                    }
                    Thread.sleep(10);
                }
                assertThat(Files.readString(root.resolve("gate.txt"))).isEqualTo("gate");
                // Only the acquire that owes the handback may send it.
                // 返却を負う取得処理だけが返却を送れる。
                var stale = broker.postAsync("/tool-sessions/" + holderRuntime + ":release-mount",
                        Map.of("harnessSessionId", firstSession, "mountClaimId", UUID.randomUUID().toString()))
                        .get(20, TimeUnit.SECONDS);
                assertThat(stale.statusCode()).as("%s", stale.body()).isEqualTo(409);
                assertThat(stale.body()).contains("runtime_session_conflict");
                assertThat(row(jdbc, tenant)).isEqualTo(held);
                var mount = broker.postAsync("/tool-sessions/" + holderRuntime + ":release-mount",
                        Map.of("harnessSessionId", firstSession, "mountClaimId", claim)).get(20, TimeUnit.SECONDS);
                assertThat(mount.statusCode()).as("%s", mount.body()).isEqualTo(200);
                assertThat(mount.body()).contains("\"mountReleased\":true");

                var freed = row(jdbc, tenant);
                assertThat(freed).containsEntry("member_count", 1L);
                for (String field : List.of("holder_id", "binding_id", "runtime_generation", "runtime_session_id")) {
                    assertThat(freed.get(field)).as("%s", field).isNull();
                }
                // The Runtime Session is untouched: READY, never RELEASED —
                // the recovery fleet keeps its adoptable identity.
                // Runtime セッションは READY のまま変更せず、RELEASED にしない。復旧側のインスタンス群が採用
                // できる識別情報を維持する。
                assertThat(jdbc.queryForObject("SELECT session_state FROM ma_runtime_session"
                        + " WHERE runtime_session_id = ?", String.class, holderRuntime)).isEqualTo("READY");

                assertThat(member(jdbc, holderRuntime)).isNull();
                assertThat(member(jdbc, rival)).isEqualTo(held.get("physical_id"));
                // The original READY identity rejoins while its neighbor remains acquired.
                // 隣のメンバーの取得状態を保ったまま、元の READY の識別情報で再参加する。
                assertOk(broker.acquire(firstSession, holderRuntime, UUID.randomUUID().toString())
                        .get(20, TimeUnit.SECONDS));
                assertThat(member(jdbc, rival)).isEqualTo(held.get("physical_id"));
                broker.ok("/tool-sessions/" + rival + ":release", Map.of("harnessSessionId", secondSession));
                assertOk(broker.acquire(firstSession, holderRuntime, UUID.randomUUID().toString())
                        .get(20, TimeUnit.SECONDS));
                assertThat(member(jdbc, holderRuntime)).isEqualTo(held.get("physical_id"));
                assertOk(broker.postAsync("/tool-sessions/" + holderRuntime + ":release",
                        Map.of("harnessSessionId", firstSession)).get(20, TimeUnit.SECONDS));
                assertThat(row(jdbc, tenant)).containsEntry("holder_id", null).containsEntry("member_count", 0L);
                assertThat(jdbc.queryForObject("SELECT session_state FROM ma_runtime_session"
                        + " WHERE runtime_session_id = ?", String.class, holderRuntime)).isEqualTo("RELEASED");
                // An unreconciled original identity keeps its member without excluding unrelated work.
                // 未照合の元の識別情報は無関係な作業を排除せず、自分のメンバーシップを維持する。
                String unknownRuntime = UUID.randomUUID().toString();
                assertOk(broker.acquire(firstSession, unknownRuntime).get(20, TimeUnit.SECONDS));
                String unknownCall = broker.prepareWrite(firstSession, unknownRuntime, root.resolve("unknown.txt"), "unconfirmed");
                var dispatch = executionStore.claimDispatch(unknownCall, "lost-dispatch", Duration.ofMinutes(1));
                assertThat(executionStore.compareAndSet(dispatch, dispatch.withUnknown(),
                        dispatch.getDispatchOwner(), dispatch.getDispatchGeneration())).isNotNull();
                String independent = UUID.randomUUID().toString();
                assertOk(broker.acquire(secondSession, independent).get(20, TimeUnit.SECONDS));
                String independentCall = broker.prepareWrite(secondSession, independent, root.resolve("independent.txt"), "independent");
                assertOk(broker.postAsync("/executions/" + independentCall + ":start",
                        Map.of("harnessSessionId", secondSession, "runtimeSessionId", independent)).get(20, TimeUnit.SECONDS));
                awaitSettled(source, independentCall);
                assertThat(Files.readString(root.resolve("independent.txt"))).isEqualTo("independent");
                assertThat(root.resolve("unknown.txt")).doesNotExist();
                assertThat(executionStore.findByExecutionCallId(unknownCall).getState())
                        .isEqualTo(com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord.State.UNKNOWN);
                assertThat(member(jdbc, unknownRuntime)).isEqualTo(held.get("physical_id"));
                broker.ok("/tool-sessions/" + independent + ":release", Map.of("harnessSessionId", secondSession));
                assertThat(member(jdbc, unknownRuntime)).isEqualTo(held.get("physical_id"));
                System.out.println("WORKSPACE_SHARED_EXECUTION_OK physical=" + LINUX);
            }
        } catch (Exception | Error error) {
            failure = error;
            throw error;
        } finally {
            cleanupTenant(jdbc, tenant, h2, failure);
        }
    }

    // Every tenant-scoped table the fixture's two tests must leave empty;
    // a schema migration adds its table HERE once, or no test protects it.
    // フィクスチャの2テストが空に戻すべき全テナントスコープのテーブル。スキーマ移行で増えたテーブルは
    // ここに一度追加する。追加しなければどのテストでも守られない。
    private static void cleanupTenant(JdbcTemplate jdbc, String tenant, Server h2, Throwable failure) {
        try {
            jdbc.update("DELETE FROM ma_tool_execution WHERE binding_id IN"
                    + " (SELECT binding_id FROM ma_runtime_binding WHERE tenant_id = ?)", tenant);
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_tool_execution WHERE binding_id IN"
                    + " (SELECT binding_id FROM ma_runtime_binding WHERE tenant_id = ?)",
                    Long.class, tenant)).isZero();
            for (String table : List.of("ma_runtime_session", "ma_runtime_binding",
                    "ma_runtime_slot", "ma_session_head", "ma_tenant_guard",
                    "ma_storage_owner", "ma_public_event", "ma_event_stream", "ma_request_receipt", "ma_session",
                    "ma_workspace_access", "ma_workspace")) {
                jdbc.update("DELETE FROM " + table + " WHERE tenant_id = ?", tenant);
                assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM " + table + " WHERE tenant_id = ?",
                        Long.class, tenant)).as("%s fixture tenant cleanup", table).isZero();
            }
        } catch (RuntimeException | Error cleanupFailure) {
            if (failure == null) {
                failure = cleanupFailure;
                throw cleanupFailure;
            }
            failure.addSuppressed(cleanupFailure);
        } finally {
            try {
                if (h2 != null) {
                    h2.stop();
                }
            } catch (RuntimeException | Error stopFailure) {
                if (failure == null) {
                    throw stopFailure;
                }
                failure.addSuppressed(stopFailure);
            }
        }
    }

    // 【補足】以下はヘルパー。
    // member(): Runtime セッションがどのストレージ（physical_id）のメンバーかを返す（未参加なら null）。
    // awaitSettled(): ツール実行の結果が DB に記録されるまで最大 15 秒ポーリングし、成功を確認する。
    // row(): テナントの ma_storage_owner 行（マウント状態・revision・保有者など）を Map で取得する。
    private static String member(JdbcTemplate jdbc, String runtimeSessionId) {
        return jdbc.queryForObject("SELECT execution_storage_id FROM ma_runtime_session WHERE runtime_session_id = ?",
                String.class, runtimeSessionId);
    }

    private static void awaitSettled(javax.sql.DataSource source, String callId) throws Exception {
        var executions = new JdbcToolExecutionRepository(source);
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(15);
        while (executions.findByExecutionCallId(callId).getResult() == null) {
            if (System.nanoTime() > deadline) {
                throw new AssertionError("Tool did not settle");
            }
            Thread.sleep(10);
        }
        assertThat(executions.findByExecutionCallId(callId).getResult()).containsEntry("executionStatus", "success");
    }

    private static Map<String, Object> row(JdbcTemplate jdbc, String tenant) {
        return jdbc.queryForMap("SELECT " + ManagedSchemaProjection.STORAGE_OWNER.columns() + " FROM ma_storage_owner WHERE tenant_id = ?", tenant);
    }

    private static ManagedAgentStore store(DriverManagerDataSource source, ManagedAgentProperties properties) {
        var jdbc = new ManagedSchemaJdbcTemplate(source);
        return com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, JSON, Clock.systemUTC(), ignored -> {},
                new JdbcManagedWorkspaceRegistry(jdbc), properties, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
    }

    private static ManagedAgentProperties properties(String tenant, Path root, Path state) {
        var properties = new ManagedAgentProperties();
        properties.getHarness().setCapabilityDigest("a".repeat(64));
        var broker = properties.getRuntimeBroker();
        broker.setToken(TOKEN);
        broker.setWorkspaceGeneration("1");
        broker.setWorkspaceCwd(root.toString());
        broker.setProvisioner("local-process");
        broker.setDurableLocalProcess(LINUX);
        // Linux brokers run the production-default combination; elsewhere the
        // legacy combination keeps this IT runnable on developer hosts.
        // Linux の Broker では本番既定の組み合わせを使い、それ以外は従来の組み合わせで開発者の環境でも
        // この統合テストを実行できるようにする。
        broker.setTrustedLocalRebootRecovery(LINUX);
        broker.setStateDirectory(state.toString());
        broker.setNodeExecutable(System.getProperty("node.executable", "node"));
        String bundle = Path.of(System.getProperty("qwen.cli.entry", "../../dist/cli.js")).toAbsolutePath().toString();
        broker.setWorkerEntry(bundle);
        broker.setVerifiedWorkspaceRecoveryEnabled(true);
        broker.setWorkspaceMounts(List.of(new WorkspaceMount(tenant, "storage", root.toString())));
        return properties;
    }

    // 【補足】ストレージ識別の読み取り方を OS で切り替える。Linux では本物の NativeStorageIdentityReader
    // （デバイス番号や inode 等の物理識別）を使い、それ以外の OS ではファイル属性から作った合成（synthetic）の識別で代用する。
    private static WorkspaceStorageGuard guard(DriverManagerDataSource source, ManagedAgentProperties properties) {
        var jdbc = new ManagedSchemaJdbcTemplate(source);
        var manager = new DataSourceTransactionManager(source);
        if (LINUX) {
            return new WorkspaceStorageGuard(jdbc, manager, properties, new com.alibaba.qwen.code.runtimebroker.provisioning.NativeStorageIdentityReader());
        }
        return new WorkspaceStorageGuard(jdbc, manager, properties, root -> {
            var attributes = Files.readAttributes(root, BasicFileAttributes.class);
            if (!attributes.isDirectory() || !root.equals(root.toRealPath())) {
                throw new java.io.IOException("Invalid root");
            }
            return new StorageIdentityReader.Identity(root.toString(), "synthetic-host", "synthetic-device",
                    attributes.fileKey().toString(), attributes.creationTime().toInstant().toString());
        });
    }

    private static JsonNode assertOk(HttpResponse<String> response) throws Exception {
        assertThat(response.statusCode()).as("%s", response.body()).isEqualTo(200);
        return JSON.readTree(response.body());
    }

    private static void awaitFile(Path path, Process process) throws Exception {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(25);
        while (!Files.exists(path)) {
            assertThat(process.isAlive()).as("Broker exited before %s", path).isTrue();
            if (System.nanoTime() > deadline) {
                throw new AssertionError("Barrier timeout: " + path);
            }
            Thread.sleep(10);
        }
    }

    // 【補足】テスト側から見た Broker 子プロセスのハンドル。
    // - 起動: 自分と同じクラスパスで別 JVM を起動し BrokerMain を実行。ready.json が書かれるまで待って HTTP の URI を得る。
    // - HTTP 操作: acquire / postAsync / ok / control / prepareWrite（ツール実行の準備手順を一通り行う）。
    // - バリア: arm(stage) で一時停止したい段階を指定 → reached() で停止を待つ → resume() で再開させる。
    // - 管理コマンド: 標準入力に JSON 1 行を書き（sendCommand）、result.json で結果を受け取る（commandResult）。
    // AutoCloseable なので try-with-resources で確実にプロセスと子ワーカーを終了させる。
    private final class Broker implements AutoCloseable {
        final Path directory;
        final Process process;
        final PrintWriter commands;
        final HttpClient http = HttpClient.newHttpClient();
        final URI endpoint;

        Broker(String name, Map<String, Object> configuration) throws Exception {
            directory = Files.createDirectory(temporary.resolve(name));
            Files.createDirectory(directory.resolve("state"));
            if (LINUX) {
                Files.setPosixFilePermissions(directory.resolve("state"),
                        PosixFilePermissions.fromString("rwx------"));
            }
            JSON.writeValue(directory.resolve("config.json").toFile(), configuration);
            process = new ProcessBuilder(Path.of(System.getProperty("java.home"), "bin/java").toString(),
                    "-Dnode.executable=" + System.getProperty("node.executable", "node"),
                    "-Dqwen.cli.entry=" + Path.of(System.getProperty("qwen.cli.entry", "../../dist/cli.js")).toAbsolutePath(),
                    "-cp", System.getProperty("surefire.test.class.path", System.getProperty("java.class.path")),
                    BrokerMain.class.getName(), directory.toString()).redirectErrorStream(true)
                    .redirectOutput(directory.resolve("broker.log").toFile()).start();
            commands = new PrintWriter(process.getOutputStream(), true, StandardCharsets.UTF_8);
            try {
                awaitFile(directory.resolve("ready.json"), process);
                endpoint = URI.create(JSON.readTree(directory.resolve("ready.json").toFile()).get("uri").asText());
            } catch (Exception | AssertionError error) {
                close();
                throw error;
            }
            System.out.println("W1_BROKER_PID " + name + "=" + process.pid());
        }

        java.util.concurrent.CompletableFuture<HttpResponse<String>> acquire(String session, String runtime) throws Exception {
            return postAsync("/tool-sessions:acquire", Map.of("harnessSessionId", session,
                    "runtimeSessionId", runtime, "turnKind", "bootstrap"));
        }

        java.util.concurrent.CompletableFuture<HttpResponse<String>> acquire(String session, String runtime,
                String mountClaimId) throws Exception {
            return postAsync("/tool-sessions:acquire", Map.of("harnessSessionId", session,
                    "runtimeSessionId", runtime, "turnKind", "bootstrap", "mountClaimId", mountClaimId));
        }

        java.util.concurrent.CompletableFuture<HttpResponse<String>> postAsync(String route, Map<String, Object> body) throws Exception {
            var request = new LinkedHashMap<String, Object>(body);
            request.put("protocolVersion", 1);
            request.put("requestId", UUID.randomUUID().toString());
            return http.sendAsync(HttpRequest.newBuilder(endpoint.resolve(RuntimeBrokerHttpControllerTestFixture.ROUTE_PREFIX + route))
                    .timeout(Duration.ofSeconds(30)).header("Authorization", "Bearer " + TOKEN)
                    .POST(HttpRequest.BodyPublishers.ofString(JSON.writeValueAsString(request))).build(),
                    HttpResponse.BodyHandlers.ofString());
        }

        JsonNode ok(String route, Map<String, Object> body) throws Exception {
            return assertOk(postAsync(route, body).get(30, TimeUnit.SECONDS));
        }

        JsonNode control(String session, String runtime, Map<String, Object> operation) throws Exception {
            return ok("/tool-sessions/" + runtime + "/control", Map.of("harnessSessionId", session,
                    "operation", operation)).get("result");
        }

        // 【補足】write_file ツールの実行を「開始直前」まで準備し、executionCallId を返す。
        // 手順: manifest 取得 → 履歴バインド → ターン開始 → prepare → 確認要求 → 承認（proceed_once）→ preflight
        // → /executions:prepare。実際の書き込みは呼び出し側が /executions/{id}:start を送ったときに行われる。
        String prepareWrite(String session, String runtime, Path file, String content) throws Exception {
            JsonNode manifest = control(session, runtime, Map.of("kind", "manifest"));
            Map<String, Object> identity = Map.of("sessionId", runtime, "promptId", "turn", "callId", "write",
                    "capabilityDigest", manifest.get("capabilityDigest").asText(),
                    "policyRevision", manifest.get("policyRevision").asText());
            control(session, runtime, Map.of("kind", "bind-history", "binding", Map.of("ownerSessionId", session,
                    "ownerRuntimeSessionId", runtime, "executionCwd", file.getParent().toString(), "snapshots", List.of())));
            control(session, runtime, Map.of("kind", "begin-turn", "identity", identity));
            JsonNode prepared = control(session, runtime, Map.of("kind", "prepare", "identity", identity,
                    "toolName", "write_file", "input", Map.of("file_path", file.toString(), "content", content)));
            Map<String, Object> ref = new LinkedHashMap<>();
            for (String field : List.of("sessionId", "promptId", "callId", "capabilityDigest", "policyRevision",
                    "invocationId", "argsDigest")) {
                ref.put(field, prepared.get(field).asText());
            }
            control(session, runtime, Map.of("kind", "confirmation", "reference", ref));
            control(session, runtime, Map.of("kind", "confirm", "reference", ref, "outcome", "proceed_once"));
            control(session, runtime, Map.of("kind", "preflight", "reference", ref));
            return ok("/executions:prepare", Map.of("idempotencyKey", "write-" + runtime, "harnessSessionId", session,
                    "runtimeSessionId", runtime, "turnId", "turn", "toolCallId", "write",
                    "requestDigest", ref.get("argsDigest"), "reference", ref)).get("executionCallId").asText();
        }

        void arm(String stage) throws Exception {
            Files.deleteIfExists(directory.resolve("reached"));
            Files.deleteIfExists(directory.resolve("resume"));
            Files.writeString(directory.resolve("armed"), stage);
        }
        // 【補足】バリア到達を待つ版。要求がバリアに達する前に応答してしまった場合は、
        // 想定した競合が再現できていないので即座に失敗させる。
        void reached(java.util.concurrent.CompletableFuture<HttpResponse<String>> request) throws Exception {
            Path path = directory.resolve("reached");
            long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(25);
            while (!Files.exists(path)) {
                assertThat(process.isAlive()).as("Broker exited before %s", path).isTrue();
                if (request.isDone()) {
                    var response = request.get(1, TimeUnit.SECONDS);
                    throw new AssertionError("Request returned before the physical claim barrier: status="
                            + response.statusCode() + " body=" + response.body());
                }
                if (System.nanoTime() > deadline) {
                    throw new AssertionError("Barrier timeout: " + path);
                }
                Thread.sleep(10);
            }
        }

        void reached() throws Exception { awaitFile(directory.resolve("reached"), process); }
        void resume() throws Exception { Files.writeString(directory.resolve("resume"), "continue"); }
        // 【補足】Broker 配下で Node ワーカーがちょうど 1 つ動いていることを確認する（ワーカーの重複起動が無いこと）。
        void assertWorker() {
            var workers = process.descendants().filter(child -> child.info().command().orElse("").contains("node")).toList();
            assertThat(workers).hasSize(1);
            System.out.println("W1_WORKER_PID broker=" + process.pid() + " worker=" + workers.getFirst().pid());
        }
        void sendCommand(String action, long revision, String operation) throws Exception {
            Files.deleteIfExists(directory.resolve("result.json"));
            commands.println(JSON.writeValueAsString(Map.of("action", action, "revision", revision, "operation", operation)));
        }
        void command(String action, long revision, String operation, boolean success) throws Exception {
            sendCommand(action, revision, operation);
            commandResult(success);
        }
        void commandResult(boolean success) throws Exception {
            awaitFile(directory.resolve("result.json"), process);
            JsonNode result = JSON.readTree(directory.resolve("result.json").toFile());
            assertThat(result.get("ok").asBoolean()).as("%s", result).isEqualTo(success);
            if (!success) {
                assertThat(result.get("code").asText()).isEqualTo("workspace_unavailable");
            }
        }
        // 【補足】標準入力を閉じると BrokerMain のコマンドループが終わり正常終了する。5 秒で終わらなければ強制終了し、
        // 取り残された子ワーカーも殺す。最後に Broker のログを出力して失敗調査に使えるようにする。
        @Override public void close() throws Exception {
            var workers = process.descendants().toList();
            commands.close();
            if (!process.waitFor(5, TimeUnit.SECONDS)) {
                process.descendants().forEach(ProcessHandle::destroyForcibly);
                process.destroyForcibly();
                process.waitFor(5, TimeUnit.SECONDS);
            }
            for (var worker : workers) {
                if (worker.isAlive()) {
                    worker.destroyForcibly();
                    worker.onExit().get(5, TimeUnit.SECONDS);
                }
            }
            http.close();
            System.out.println(Files.readString(directory.resolve("broker.log")));
        }
    }

    // 【補足】子プロセス側のエントリポイント。config.json から DB 接続情報を読み、EmbeddedRuntimeBroker と
    // テスト用 HTTP サーバーを起動して ready.json に URI を公開し、標準入力のコマンド（fence / restore / lost-cleanup）を処理する。
    // JdbcWorkspaceExecutionStore を匿名サブクラスで包み、claim / assertHeld / release / releaseLost の前後に
    // pause(stage) を差し込んでいる。pause は armed ファイルの段階名が一致したときだけ reached を書いて resume を待つ。
    // release と releaseLost は意図的に 2 回呼び、「遅れて届いた重複の後片付け」を再現している。
    public static final class BrokerMain {
        public static void main(String[] arguments) throws Exception {
            Path directory = Path.of(arguments[0]);
            JsonNode config = JSON.readTree(directory.resolve("config.json").toFile());
            var source = new DriverManagerDataSource(config.get("url").asText(), config.get("user").asText(),
                    config.get("password").asText());
            String tenant = config.get("tenant").asText();
            var properties = properties(tenant, Path.of(config.get("root").asText()), directory.resolve("state"));
            var guard = guard(source, properties);
            var bindings = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32]));
            var sessions = new JdbcRuntimeSessionRepository(source);
            var executions = new JdbcToolExecutionRepository(source);
            var authority = com.alibaba.qwen.code.managedagent.VerificationFixtures.configure(new JdbcWorkspaceExecutionStore(new ManagedSchemaJdbcTemplate(source), new DataSourceTransactionManager(source), guard) {
                private void pause(String stage) {
                    try {
                        Path armed = directory.resolve("armed");
                        if (!Files.exists(armed) || !Files.readString(armed).equals(stage)) {
                            return;
                        }
                        Files.delete(armed);
                        Files.writeString(directory.resolve("reached"), stage);
                        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(25);
                        while (!Files.exists(directory.resolve("resume"))) {
                            if (System.nanoTime() > deadline) {
                                throw new IllegalStateException("Barrier timeout " + stage);
                            }
                            Thread.sleep(10);
                        }
                    } catch (Exception error) {
                        throw new IllegalStateException(error);
                    }
                }
                @Override public void claim(ContextBinding binding, RuntimeSessionRecord session) {
                    pause("before-claim");
                    super.claim(binding, session);
                    pause("after-claim");
                }
                @Override public void assertHeld(ContextBinding binding, RuntimeSessionRecord session) {
                    pause("before-dispatch");
                    super.assertHeld(binding, session);
                }
                @Override public void release(ContextBinding binding, RuntimeSessionRecord session) {
                    super.release(binding, session);
                    pause("after-release");
                    super.release(binding, session);
                }
                @Override public void releaseLost(RuntimeBindingRecord binding) {
                    super.releaseLost(binding);
                    pause("after-lost-release");
                    super.releaseLost(binding);
                }
            });
            try (var broker = new EmbeddedRuntimeBroker(store(source, properties), properties, bindings, sessions,
                    executions, authority);
                    var server = new RuntimeBrokerHttpControllerTestFixture(TOKEN, broker.service());
                    var input = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8))) {
                server.start();
                publish(directory.resolve("ready.json"), Map.of("uri", server.getBaseUri().toString()));
                String line;
                while ((line = input.readLine()) != null) {
                    JsonNode command = JSON.readTree(line);
                    Map<String, Object> result;
                    try {
                        long revision = command.get("revision").asLong();
                        String operation = command.get("operation").asText();
                        switch (command.get("action").asText()) {
                            case "fence" -> guard.fence(tenant, "storage", revision, operation);
                            case "restore" -> guard.restoreOriginal(tenant, "storage", revision, operation);
                            // 【補足】lost-cleanup: operation 引数に Runtime セッション ID を受け取り、そのワーカーを強制終了して
                            // 「オペレーターが停止を確認した」証跡を作り、LOST → RELEASED まで復旧手順を進める。
                            case "lost-cleanup" -> {
                                var rows = new ManagedSchemaJdbcTemplate(source).queryForList("SELECT binding_id FROM ma_runtime_session"
                                        + " WHERE runtime_session_id = ?", String.class, operation);
                                assertThat(rows).hasSize(1);
                                var saved = bindings.findById(rows.getFirst());
                                String resource = saved.getResourceHandle().getValue().get("resourceId").toString();
                                long pid = JSON.readTree(directory.resolve("state/" + resource + ".json").toFile()).get("pid").asLong();
                                var worker = ProcessHandle.of(pid).orElseThrow();
                                worker.destroyForcibly();
                                worker.onExit().get(5, TimeUnit.SECONDS);
                                try (var local = LocalProcessRuntimeProvisioner.durable(List.of("must-not-start"),
                                        directory.resolve("state"), new HttpRuntimeTransport(), false)) {
                                    var proof = local.attestOperatorStop(saved, UUID.randomUUID().toString());
                                    var claimed = bindings.claimOperation(saved.getBindingId(), "w1-recovery", Duration.ofMinutes(2));
                                    assertThat(claimed).isNotNull();
                                    var lost = bindings.compareAndSet(claimed, claimed.withRecoveryEvidence(
                                            proof.getLossEvidence(), proof.getStopEvidence(), Instant.now()));
                                    lost = bindings.recoverLost(sessions, executions, lost);
                                    assertThat(lost.getState()).isEqualTo(RuntimeBindingRecord.State.LOST);
                                    authority.releaseLost(lost);
                                    assertThat(bindings.finishLostRecovery(sessions, executions, lost).getState())
                                            .isEqualTo(RuntimeBindingRecord.State.RELEASED);
                                    bindings.releaseOperation(lost.getBindingId(), "w1-recovery", lost.getOperationGeneration());
                                }
                            }
                            default -> throw new IllegalArgumentException("Unknown fixture command");
                        }
                        result = Map.of("ok", true);
                    } catch (RuntimeBrokerException error) {
                        result = Map.of("ok", false, "code", error.getCode());
                    }
                    publish(directory.resolve("result.json"), result);
                }
            }
        }

        // 【補足】一時ファイルに書いてから ATOMIC_MOVE で置き換える。テスト側が書きかけの JSON を読まないようにするため。
        private static void publish(Path path, Map<String, Object> value) throws Exception {
            Path pending = path.resolveSibling(path.getFileName() + ".pending");
            JSON.writeValue(pending.toFile(), value);
            Files.move(pending, path, StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
        }
    }
}
