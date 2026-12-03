package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.daemon.CreateHarnessSession;
import com.alibaba.qwen.code.daemon.DaemonEvent;
import com.alibaba.qwen.code.daemon.GetHarnessTranscript;
import com.alibaba.qwen.code.daemon.HarnessEventStream;
import com.alibaba.qwen.code.daemon.HarnessSessionRef;
import com.alibaba.qwen.code.daemon.HostedHarnessClient;
import com.alibaba.qwen.code.daemon.LoadHarnessSession;
import com.alibaba.qwen.code.daemon.ManagedSessionStoreConnection;
import com.alibaba.qwen.code.daemon.PromptReceipt;
import com.alibaba.qwen.code.daemon.StreamHarnessEvents;
import com.alibaba.qwen.code.daemon.SubmitHarnessTurn;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ExternalStorageRegistration;
import com.alibaba.qwen.code.managedagent.contracts.session.TurnExecutionStore;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.persistence.ExternalStorageRegistrationStore;
import com.alibaba.qwen.code.managedagent.persistence.ExternalWorkspaceMaterializationStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.BooleanNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.boot.builder.SpringApplicationBuilder;
import org.springframework.boot.web.servlet.context.ServletWebServerApplicationContext;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;

import java.io.IOException;
import java.io.UncheckedIOException;
import java.net.HttpURLConnection;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Properties;
import java.util.UUID;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.BooleanSupplier;
import java.util.regex.Pattern;

import static com.alibaba.qwen.code.managedagent.HostedGateTestSupport.reservePort;
import static org.assertj.core.api.Assertions.assertThat;

// 【補足】このファイルの役割: パッケージ済みの qwen CLI を Hosted Harness として起動し、
// Spring 制御プレーン（ManagedAgentServerApplication）と本物の MySQL を組み合わせて動かす統合テスト。
// Maven の hosted-harness-mysql プロファイルで実行され、-Dmysql.url / -Dqwen.cli.entry などが必要。
// 構成: [テスト] → HostedHarnessClient（Java SDK）→ [Harness: Node.js] → Spring のセッションストア API → [MySQL]
//        Harness → 偽 LLM（このクラス内の HttpServer、respondToModel）
// 4 つのテストで次を確かめる:
//   1. Java クライアントから Session 作成・ターン送信・再送・キャンセル・再接続をしても、
//      会話履歴（トランスクリプト）とモデル利用統計が MySQL 上で一貫していること
//   2. 公開 API のクローズ・削除操作が Harness の Session を正しく終了させること（自動化タスクのキャンセルも含む）
//   3. 制御プレーンを 2 台起動しても、元の Harness 上で再利用・キャンセルできること
//   4. 2 台の制御プレーンが、復旧状態（recovery）の判定で一致し、余計な接続を作らないこと
// 偽 LLM は "MYSQL_CANCEL" を含むリクエストで応答を止め、キャンセルの検証に使う。
class HostedHarnessMySqlIT {
    private static final String MODEL = "hosted-mysql-fixture";
    private static final String TOKEN = "hosted-mysql-private-token";
    private static final String DIGEST = "sha256:" + "a".repeat(64);
    private static final Pattern LISTENING = Pattern.compile(
            "listening on http://127\\.0\\.0\\.1:(\\d+)");
    // The CI job's MySQL service container can stall journal writes for tens
    // of seconds when its InnoDB redo log fills under fork load (MY-014084);
    // a 30s settlement poll expires mid-stall (#13780). 60s keeps a fully
    // stalled run of this class inside the shared 900s failsafe fork budget
    // (hosted-harness-mysql profile), so the sibling classes still report.
    // CI の MySQL サービスコンテナは、フォークの負荷で InnoDB の REDO ログが埋まるとジャーナル書き込み
    // が数十秒止まる場合がある（MY-014084）。確定を待つ 30 秒のポーリングはその最中に期限切れになる
    // （#13780）。60 秒なら、このクラスのすべてのケースが停止時間を使い切っても hosted-harness-mysql
    // プロファイルの Failsafe フォーク共通上限 900 秒に収まり、他クラスも結果を報告できる。
    private static final int SETTLEMENT_POLL_SECONDS = 60;
    // 【補足】CountDownLatch は「カウントが 0 になるまで await() で待つ」同期部品（Java 標準）。
    // cancellationRequested: 偽 LLM が MYSQL_CANCEL のリクエストを受けたら 0 になり、テストに「キャンセル可能」と知らせる。
    // releaseCancellation: テストが 0 にすると、止めていた偽 LLM の応答スレッドが抜ける。
    // watchdog: Harness が固まったとき強制終了するためのタイマー。
    private final ObjectMapper json = new ObjectMapper();
    private final List<JsonNode> modelRequests = new CopyOnWriteArrayList<>();
    private final AtomicReference<Throwable> modelFailure = new AtomicReference<>();
    private final CountDownLatch cancellationRequested = new CountDownLatch(1);
    private final CountDownLatch releaseCancellation = new CountDownLatch(1);
    private final StringBuilder output = new StringBuilder();
    private final String tenant = UUID.randomUUID().toString();
    private final String sessionId = UUID.randomUUID().toString();
    private final ScheduledExecutorService watchdog =
            Executors.newSingleThreadScheduledExecutor();
    private final ExecutorService modelExecutor =
            Executors.newCachedThreadPool();

    @TempDir
    private Path temporary;
    private ServletWebServerApplicationContext spring;
    private HttpServer model;
    private Process child;
    private Thread outputReader;
    private JdbcTemplate jdbc;
    private int harnessPort;
    private int springPort;
    private int modelPort;

    // 【補足】Java SDK（HostedHarnessClient）で Harness を直接操作するテスト。主な流れ:
    //   1. MySQL が本物（MariaDB でない）であることを確認し、Harness を無効にした Spring をストア専用で起動
    //   2. Session を作成 → ジャーナル書き込み主（writer）が ACTIVE・世代 1 になる
    //   3. MYSQL_FIRST を送信 → 完了。同じ promptId で再送しても、同じ受領情報とイベントが返り LLM は再度呼ばれない（冪等）
    //   4. Session を閉じて読み込み直す → writer 世代が 2 に上がり、履歴は先頭部分として保持される
    //   5. MYSQL_CANCEL を送り、LLM 呼び出し中にキャンセル → stopReason=cancelled
    //   6. 続く 2 ターンの LLM リクエストに、キャンセルしたプロンプトが履歴として再送されていないこと
    //   7. detach → 再 load で世代 3。モデル利用統計（総数 4・成功 3・キャンセル 1）が変わらないこと
    @Test
    @Timeout(120)
    void javaClientUsesPackagedHarnessAndSpringStoreOnMySql() throws Exception {
        Path cli = Path.of(required("qwen.cli.entry")).toAbsolutePath();
        assertThat(cli).as("Build and bundle the packaged CLI first").isRegularFile();
        DriverManagerDataSource dataSource = new DriverManagerDataSource(
                required("mysql.url"), required("mysql.user"),
                System.getProperty("mysql.password", ""));
        Properties timeouts = new Properties();
        timeouts.setProperty("connectTimeout", "5000");
        timeouts.setProperty("socketTimeout", "10000");
        dataSource.setConnectionProperties(timeouts);
        jdbc = new com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate(dataSource);
        jdbc.setQueryTimeout(10);
        Map<String, Object> database = jdbc.queryForMap(
                "SELECT VERSION() AS version, @@version_comment AS engine");
        System.out.println("HOSTED_MYSQL_DATABASE " + json.writeValueAsString(database));
        assertThat(database.get("version").toString()).doesNotContainIgnoringCase("mariadb");
        try (var connection = dataSource.getConnection()) {
            assertThat(connection.getMetaData().getDatabaseProductName()).isEqualTo("MySQL");
        }

        spring = (ServletWebServerApplicationContext) new SpringApplicationBuilder(
                ManagedAgentServerApplication.class).run(
                "--server.address=127.0.0.1", "--server.port=0",
                "--spring.datasource.url=" + required("mysql.url"),
                "--spring.datasource.username=" + required("mysql.user"),
                "--spring.datasource.password=" + System.getProperty("mysql.password", ""),
                "--spring.datasource.driver-class-name=com.mysql.cj.jdbc.Driver",
                "--spring.datasource.druid.max-active=3",
                "--spring.datasource.druid.max-wait=5000",
                "--spring.datasource.druid.connect-properties.connectTimeout=5000",
                "--spring.datasource.druid.connect-properties.socketTimeout=10000",
                "--qwen.managed-agent.session-store.enabled=true",
                "--qwen.managed-agent.harness.enabled=false",
                "--qwen.managed-agent.runtime-broker.enabled=false");
        springPort = spring.getWebServer().getPort();
        startModel();
        startHarness(cli);

        try (HostedHarnessClient client = HostedHarnessClient.builder()
                .baseUri(URI.create("http://127.0.0.1:" + harnessPort))
                // 【補足】heartbeatInterval(Duration.ZERO) でハートビートを無効にし、テスト中の余計な通信を減らす。
                .bearerToken(TOKEN).capabilityDigest(DIGEST)
                .connectTimeout(Duration.ofSeconds(3))
                .requestTimeout(Duration.ofSeconds(10))
                .heartbeatInterval(Duration.ZERO).build()) {
            ManagedSessionStoreConnection store = ManagedSessionStoreConnection.builder()
                    .baseUri(URI.create("http://127.0.0.1:" + springPort))
                    // 【補足】Harness が Session の状態（ジャーナル）を書き込む先として Spring のストア API を指定する。
                    // writerId に Harness の起動 ID を使うことで、どの Harness プロセスが書き込み主かを識別させる。
                    .tenantId(tenant).workspaceId("hosted-mysql-workspace")
                    .writerId(client.capabilities().getBootId()).build();
            HarnessSessionRef session = client.createSession(CreateHarnessSession.builder()
                    .harnessSessionId(sessionId).managedSessionStore(store).build());
            assertThat(session.getHarnessSessionId()).isEqualTo(sessionId);
            assertWriter("ACTIVE", 1);
            SubmitHarnessTurn first = prompt(session, "MYSQL_FIRST");
            PromptReceipt receipt = client.submitTurn(first);
            List<JsonNode> events = awaitTurn(client, session, receipt);
            assertCompleted(events, "MYSQL_REPLY_1");
            assertThat(modelRequests.size()).isEqualTo(1);
            JsonNode initialStatistics = modelStatistics();
            assertThat(initialStatistics.at("/totals/requests/total").asLong()).isEqualTo(1);

            // 【補足】同じ SubmitHarnessTurn（同じ promptId）を再送する。ネットワーク再送を想定した冪等性の確認。
            PromptReceipt replay = client.submitTurn(first);
            assertThat(replay.getPromptId()).isEqualTo(receipt.getPromptId());
            assertThat(replay.getLastEventId()).isEqualTo(receipt.getLastEventId());
            assertThat(replay.getEventEpoch()).isEqualTo(receipt.getEventEpoch());
            assertThat(awaitTurn(client, session, replay)).isEqualTo(events);
            assertThat(readEvents(client, session, events.getFirst().path("id").asLong(),
                    receipt.getEventEpoch(), events.size() - 1))
                    .isEqualTo(events.subList(1, events.size()));
            assertThat(modelRequests.size()).isEqualTo(1);
            assertThat(modelStatistics()).isEqualTo(initialStatistics);

            client.closeSession(session);
            assertWriter("SEALED", 1);
            HarnessSessionRef loaded = client.loadSession(new LoadHarnessSession(sessionId, store));
            assertThat(loaded.getHarnessClientId()).isNotEqualTo(session.getHarnessClientId());
            assertWriter("ACTIVE", 2);
            assertTranscriptPrefix(events, transcript(client, loaded, receipt.getLastEventId()));
            assertThat(modelStatistics()).isEqualTo(initialStatistics);

            // 【補足】偽 LLM が応答を保留している間に cancelTurn を呼び、実際の LLM 呼び出し中のキャンセルを検証する。
            PromptReceipt cancelled = client.submitTurn(prompt(loaded, "MYSQL_CANCEL"));
            assertThat(cancellationRequested.await(15, TimeUnit.SECONDS))
                    .as("The cancellation must reach the actual model request").isTrue();
            client.cancelTurn(loaded);
            await(() -> !client.getStatus(loaded).hasActivePrompt(), 5, "Explicit cancellation");
            List<JsonNode> cancelledEvents = awaitTurn(client, loaded, cancelled);
            JsonNode cancellation = terminal(cancelledEvents);
            assertThat(cancellation.path("type").asText()).isEqualTo("turn_complete");
            assertThat(cancellation.path("data").path("stopReason").asText())
                    .isEqualTo("cancelled");
            assertThat(cancelledEvents).noneMatch(event ->
                    "session_update".equals(event.path("type").asText()));
            releaseCancellation.countDown();

            assertCompleted(awaitTurn(client, loaded,
                    client.submitTurn(prompt(loaded, "MYSQL_AFTER_CANCEL"))), "MYSQL_REPLY_3");
            assertCompleted(awaitTurn(client, loaded,
                    client.submitTurn(prompt(loaded, "MYSQL_NEXT"))), "MYSQL_REPLY_4");
            assertThat(modelRequests.size()).isEqualTo(4);
            JsonNode finalStatistics = modelStatistics();
            assertThat(finalStatistics.at("/totals/requests/total").asLong()).isEqualTo(4);
            assertThat(finalStatistics.at("/totals/requests/success").asLong()).isEqualTo(3);
            assertThat(finalStatistics.at("/totals/requests/cancelled").asLong()).isEqualTo(1);
            assertHistory(2, "MYSQL_FIRST", "MYSQL_REPLY_1", "MYSQL_AFTER_CANCEL");
            assertHistory(3, "MYSQL_FIRST", "MYSQL_REPLY_1", "MYSQL_AFTER_CANCEL",
                    "MYSQL_REPLY_3", "MYSQL_NEXT");
            for (JsonNode request : modelRequests) {
                assertThat(request.path("model").asText()).isEqualTo(MODEL);
                assertThat(request.path("tools").isMissingNode()
                        || request.path("tools").isArray() && request.path("tools").isEmpty()).isTrue();
            }
            List<JsonNode> committed = transcript(client, loaded, 0);
            client.detachSession(loaded);
            assertWriter("SEALED", 2);
            HarnessSessionRef reattached = client.loadSession(new LoadHarnessSession(sessionId, store));
            assertWriter("ACTIVE", 3);
            assertTranscriptPrefix(committed, transcript(client, reattached, 0));
            client.closeSession(reattached);
            assertWriter("SEALED", 3);
            assertThat(modelStatistics()).isEqualTo(finalStatistics);
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_journal_tx"
                    + " WHERE tenant_id = ? AND session_id = ?", Long.class, tenant, sessionId))
                    .isGreaterThan(4);
            assertThat(modelFailure.get()).isNull();
        } catch (Exception | AssertionError failure) {
            System.err.println("HOSTED_MYSQL_HARNESS_LOG\n" + logs());
            throw failure;
        }
    }

    // 【補足】Harness がジャーナルにコミットしたモデル利用統計（リクエスト総数・成功・キャンセル数など）を MySQL から読む。
    // 複数のスナップショットがあり得るので、snapshotRevision が最大（最新）のものを返す。
    private JsonNode modelStatistics() {
        var snapshots = jdbc.query("SELECT DISTINCT u.inline_bytes FROM ma_resource u JOIN ma_resource_ref r"
                        + " ON r.tenant_id = u.tenant_id AND r.session_id = u.session_id AND r.resource_id = u.resource_id"
                        + " WHERE u.tenant_id = ? AND u.session_id = ? AND r.owner_kind = 'JOURNAL'"
                        + " AND u.kind IN ('managed-hosted-model-usage-v2', 'managed-hook-model-usage-v2', 'managed-session-model-stats')",
                (row, index) -> {
                    try {
                        return json.readTree(row.getBytes(1)).get("statistics");
                    } catch (IOException error) {
                        throw new UncheckedIOException(error);
                    }
                }, tenant, sessionId);
        assertThat(snapshots).as("Committed diagnostic resources from the packaged Harness").isNotEmpty();
        assertThat(jdbc.queryForObject("SELECT has_activity_diagnostics FROM ma_session_head"
                        + " WHERE tenant_id = ? AND session_id = ? AND head_kind = 'MANAGED_SESSION'",
                Boolean.class, tenant, sessionId)).isTrue();
        return snapshots.stream().max(java.util.Comparator.comparingLong(value -> value.path("snapshotRevision").asLong())).orElseThrow();
    }

    // 【補足】公開 API（/v1/agents/sessions）経由のライフサイクル操作を検証する。
    // Session 作成と 1 ターン完了 → close（Harness が確認した harness_confirmed 段階で完了、writer は SEALED）
    // → delete（Java 側で永続化された java_durable 段階で完了、以降 404、writer は DELETED）。
    // 最後に cancelAutomationOccurrence で自動化（スケジュール実行）のキャンセルも確認する。
    @Test
    @Timeout(240)
    void lifecycleOperationsCloseThePackagedHarnessSession() throws Exception {
        Path cli = Path.of(required("qwen.cli.entry")).toAbsolutePath();
        assertThat(cli).as("Build and bundle the packaged CLI first").isRegularFile();
        jdbc = new com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate(new DriverManagerDataSource(required("mysql.url"),
                required("mysql.user"), System.getProperty("mysql.password", "")));
        startModel();
        startHarness(cli);
        // The Harness writes to the Store through Spring, so Spring's address
        // must be known before it starts.
        // Harness は Spring 経由でストアに書くため、Harness の起動前に Spring のアドレスを決める必要が
        // ある。
        springPort = reservePort();
        spring = startHostedControlPlane(springPort, "100ms");
        try {
            String id = api("POST", "/v1/agents/sessions", "create", """
                    {"agent_id":"qwen-code",
                     "input":[{"type":"input_text","text":"LIFECYCLE_FIRST"}]}
                    """, 202).path("id").asText();
            await(() -> api("GET", "/v1/agents/sessions/" + id + "/events", null, null, 200)
                    .path("data").toString().contains("\"turn.completed\""),
                    SETTLEMENT_POLL_SECONDS, "Turn completion");
            assertThat(writerState(id)).isEqualTo("ACTIVE");

            JsonNode close = api("POST", "/v1/agents/sessions/" + id + "/close", "close",
                    null, 202);
            assertThat(close.path("status").asText()).isEqualTo("pending");
            JsonNode closed = awaitOperation(id, close.path("id").asText());
            assertThat(closed.path("admission_stage").asText()).isEqualTo("harness_confirmed");
            // The Harness settled the Session before the operation completed.
            // 操作の完了前に Harness が Session を確定した。
            assertThat(writerState(id)).isEqualTo("SEALED");
            assertThat(api("GET", "/v1/agents/sessions/" + id, null, null, 200)
                    .path("status").asText()).isEqualTo("closed");

            String deleteId = api("DELETE", "/v1/agents/sessions/" + id, "delete", null, 202)
                    .path("id").asText();
            assertThat(awaitOperation(id, deleteId).path("admission_stage").asText())
                    .isEqualTo("java_durable");
            api("GET", "/v1/agents/sessions/" + id, null, null, 404);
            assertThat(writerState(id)).isEqualTo("DELETED");
            assertThat(modelRequests).hasSize(1);
            cancelAutomationOccurrence();
            assertThat(modelFailure.get()).isNull();
        } catch (Exception | AssertionError failure) {
            System.err.println("HOSTED_MYSQL_HARNESS_LOG\n" + logs());
            throw failure;
        }
    }

    // 【補足】制御プレーン（Spring）を 2 台起動し、複数ノード構成を模擬する。
    // original（スキャン間隔 120 秒でほぼ自発的に動かない）と replica（"cold"、100ms で積極的にディスパッチ）。
    //   1. original で Session を Harness 上に作っておき、replica 経由で最初のターンを送る → replica が接続して処理し、
    //      writer 世代は 1 のまま（作り直さず再利用）
    //   2. 別 Session で MYSQL_CANCEL を実行中に、replica から cancelOriginalTurn でキャンセル → turn.cancelled になる
    // 「どのノードからでも、Harness 上の元の Session を再利用・キャンセルできる」ことの確認。
    @Test
    @Timeout(160)
    void twoControlPlanesReuseAndCancelOnTheOriginalHarness() throws Exception {
        Path cli = Path.of(required("qwen.cli.entry")).toAbsolutePath();
        assertThat(cli).isRegularFile();
        jdbc = new com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate(
                new DriverManagerDataSource(required("mysql.url"), required("mysql.user"),
                        System.getProperty("mysql.password", "")));
        startModel();
        startHarness(cli);
        springPort = reservePort();
        spring = startHostedControlPlane(springPort, "120s");
        try (var replica = startHostedControlPlane(0, "100ms")) {
            HarnessConnector original = spring.getBean(HarnessConnector.class);
            HarnessConnector cold = replica.getBean(HarnessConnector.class);
            int replicaPort = replica.getWebServer().getPort();
            String sessions = "/v1/agents/sessions";
            String id = api("POST", sessions, "empty-session", """
                    {"agent_id":"qwen-code"}
                    """, 202).path("id").asText();
            var resident = original.createOrLoad(tenant, id, false);
            assertThat(resident.bootId()).isNotBlank();
            assertThat(jdbc.queryForObject("SELECT harness_boot_id FROM ma_session WHERE tenant_id = ? AND session_id = ?",
                    String.class, tenant, id)).isNull();
            assertThat(cold.attachedSessions()).isEmpty();

            api(replicaPort, "POST", sessions + "/" + id + "/events", "first-turn", """
                    {"type":"agent.session.input.message",
                     "input":[{"type":"input_text","text":"FIRST_FROM_REPLICA"}]}
                    """, 202);
            await(() -> api("GET", sessions + "/" + id + "/events", null, null, 200)
                    .path("data").toString().contains("\"turn.completed\""),
                    SETTLEMENT_POLL_SECONDS, "First Turn from the cold replica");
            assertThat(cold.attachedSessions()).anyMatch(attachment -> id.equals(attachment.sessionId()));
            assertThat(modelRequests).hasSize(1);
            assertThat(jdbc.queryForObject("SELECT writer_generation FROM ma_session_head WHERE tenant_id = ? AND session_id = ? AND head_kind = 'MANAGED_SESSION'",
                    Long.class, tenant, id)).isEqualTo(1L);

            String cancelled = api("POST", sessions, "cancel-session", """
                    {"agent_id":"qwen-code",
                     "input":[{"type":"input_text","text":"MYSQL_CANCEL"}]}
                    """, 202).path("id").asText();
            assertThat(cancellationRequested.await(15, TimeUnit.SECONDS)).isTrue();
            assertThat(cold.attachedSessions()).noneMatch(attachment -> cancelled.equals(attachment.sessionId()));
            String promptId = jdbc.queryForObject("SELECT prompt_id FROM ma_turn WHERE tenant_id = ? AND session_id = ?",
                    String.class, tenant, cancelled);
            cold.cancelOriginalTurn(tenant, cancelled, promptId);
            releaseCancellation.countDown();
            await(() -> api("GET", sessions + "/" + cancelled + "/events", null, null, 200)
                    .path("data").toString().contains("\"turn.cancelled\""),
                    SETTLEMENT_POLL_SECONDS, "Original Turn cancelled from the cold replica");
            assertThat(modelRequests).hasSize(2);
        } catch (Exception | AssertionError failure) {
            System.err.println("HOSTED_MYSQL_HARNESS_LOG\n" + logs());
            throw failure;
        }
    }

    // 【補足】2 台の制御プレーンが、Session の復旧状態（GET .../recovery）について同じ答えを返し、
    // しかも問い合わせだけで replica が Harness に接続（attach）しないことを検証する。
    //   1. 実際にターンを完了させた後、DB を直接書き換えて「外部ワークスペース上で、終端イベントの射影が済んでおらず、
    //      Turn が RUNNING のまま復旧ブロック中」という状態を作る
    //   2. どちらのノードでも reasonCode=recovery_evidence_unavailable / nextTurnAllowed=false になる
    //   3. Turn を FAILED に更新すると、どちらでも ready / true に変わる
    //   4. その間、ジャーナルの head（writer の状態・世代）は一切変わらない＝読み取りだけで副作用がない
    @Test
    @Timeout(100)
    void twoControlPlanesAgreeOnRecoveryWithoutAttachingTheColdReplica() throws Exception {
        Path cli = Path.of(required("qwen.cli.entry")).toAbsolutePath();
        assertThat(cli).isRegularFile();
        var source = new DriverManagerDataSource(required("mysql.url"), required("mysql.user"),
                System.getProperty("mysql.password", ""));
        jdbc = new ManagedSchemaJdbcTemplate(source);
        startModel();
        startHarness(cli);
        springPort = reservePort();
        spring = startHostedControlPlane(springPort, "120s");
        try (var replica = startHostedControlPlane(0, "120s")) {
            HarnessConnector warm = spring.getBean(HarnessConnector.class);
            HarnessConnector cold = replica.getBean(HarnessConnector.class);
            int replicaPort = replica.getWebServer().getPort();
            String sessions = "/v1/agents/sessions";
            String id = api("POST", sessions, "recovery-session", """
                    {"agent_id":"qwen-code","input":[{"type":"input_text","text":"RECOVERY_FIXTURE"}]}
                    """, 202).path("id").asText();
            String path = sessions + "/" + id;
            await(() -> api("GET", path + "/events", null, null, 200)
                    .path("data").toString().contains("\"turn.completed\""),
                    SETTLEMENT_POLL_SECONDS, "Harness commits the original Turn");
            String promptId = jdbc.queryForObject("SELECT prompt_id FROM ma_turn WHERE tenant_id = ? AND session_id = ?",
                    String.class, tenant, id);
            await(() -> {
                var status = warm.inspectRecovery(tenant, id, promptId);
                return status != null && status.nextTurnAllowed();
            }, 15, "Resident Harness permits continuation");
            assertThat(cold.attachedSessions()).isEmpty();

            // Seed a persisted external Session view after the real Harness commits its prompt.
            // This models a control plane that has not projected the Harness terminal yet.
            // 実際の Harness がプロンプトをコミットした後で、永続化済みの外部 Session ビューを用意する。
            // これは、Harness の終端状態をコントロールプレーンがまだ射影していない場合に相当する。
            var manager = new DataSourceTransactionManager(source);
            new ExternalStorageRegistrationStore(jdbc, manager).registerExternalStorage(tenant, "register",
                    new ExternalStorageRegistration(
                            new ExternalStorageRegistration.ExternalStorageIdentity("provider", "physical", 1),
                            new ExternalStorageRegistration.StorageAlias("external", "/aliases/external", "/remote/external")));
            new ExternalWorkspaceMaterializationStore(jdbc, manager)
                    .materialize(tenant, "external", "External", "actor", "materialize");
            assertThat(jdbc.update("""
                    UPDATE ma_session SET workspace_id = 'external', workspace_generation = 1,
                        workspace_storage_id = 'external', cwd_relative = '.', context_config_ref = ?,
                        context_revision = 1, workspace_config_ref = ?, workspace_policy_ref = ?, tool_profile = ?
                    WHERE tenant_id = ? AND session_id = ?
                    """, WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, WorkspaceExecutionProfile.CONFIG_REF,
                    WorkspaceExecutionProfile.POLICY_REF, WorkspaceToolProfiles.EXTERNAL_FILES, tenant, id)).isEqualTo(1);
            assertThat(jdbc.update("""
                    UPDATE ma_public_event SET source_key = NULL
                    WHERE tenant_id = ? AND session_id = ? AND stream_kind = 'SESSION'
                        AND is_terminal = 1 AND source_key IS NOT NULL
                    """, tenant, id)).isPositive();
            assertThat(jdbc.update("""
                    UPDATE ma_turn SET status = 'RUNNING', completed_at = NULL, error_code = ?
                    WHERE tenant_id = ? AND session_id = ?
                    """, TurnExecutionStore.RUNTIME_RECOVERY_BLOCKED, tenant, id)).isEqualTo(1);

            var active = api("GET", path + "/recovery", null, null, 200);
            assertThat(active.path("reasonCode").asText()).isEqualTo("recovery_evidence_unavailable");
            assertThat(active.path("nextTurnAllowed")).isEqualTo(BooleanNode.FALSE);
            assertThat(api(replicaPort, "GET", path + "/recovery", null, null, 200)).isEqualTo(active);
            assertThat(api("GET", path, null, null, 200).path("recovery")).isEqualTo(active);
            assertThat(api(replicaPort, "GET", path, null, null, 200).path("recovery")).isEqualTo(active);

            var journal = jdbc.queryForMap("""
                    SELECT state, writer_id, writer_generation FROM ma_session_head
                    WHERE tenant_id = ? AND session_id = ? AND head_kind = 'MANAGED_SESSION'
                    """, tenant, id);
            assertThat(jdbc.update("""
                    UPDATE ma_turn SET status = 'FAILED', completed_at = gmt_modified
                    WHERE tenant_id = ? AND session_id = ?
                    """, tenant, id)).isEqualTo(1);
            var terminal = api("GET", path + "/recovery", null, null, 200);
            assertThat(terminal.path("reasonCode").asText()).isEqualTo("ready");
            assertThat(terminal.path("nextTurnAllowed")).isEqualTo(BooleanNode.TRUE);
            assertThat(api(replicaPort, "GET", path + "/recovery", null, null, 200)).isEqualTo(terminal);
            assertThat(cold.attachedSessions()).isEmpty();
            assertThat(jdbc.queryForMap("""
                    SELECT state, writer_id, writer_generation FROM ma_session_head
                    WHERE tenant_id = ? AND session_id = ? AND head_kind = 'MANAGED_SESSION'
                    """, tenant, id)).isEqualTo(journal);
            assertThat(modelRequests).hasSize(1);
        } catch (Exception | AssertionError failure) {
            System.err.println("HOSTED_MYSQL_HARNESS_LOG\n" + logs());
            throw failure;
        }
    }

    // 【補足】Harness 連携を有効にした制御プレーン（Spring）を起動する。port=0 なら OS が空きポートを選ぶ（replica 用）。
    // scanDelay はディスパッチャーが未処理のターンを探しに行く間隔で、テストごとに「積極的なノード」と
    // 「ほぼ動かないノード」を作り分けるのに使う。
    private ServletWebServerApplicationContext startHostedControlPlane(int port, String scanDelay) {
        return (ServletWebServerApplicationContext) new SpringApplicationBuilder(
                ManagedAgentServerApplication.class).run(
                "--server.address=127.0.0.1", "--server.port=" + port,
                "--spring.datasource.url=" + required("mysql.url"),
                "--spring.datasource.username=" + required("mysql.user"),
                "--spring.datasource.password=" + System.getProperty("mysql.password", ""),
                "--spring.datasource.driver-class-name=com.mysql.cj.jdbc.Driver",
                "--spring.datasource.druid.max-active=3",
                "--qwen.managed-agent.session-store.enabled=true",
                "--qwen.managed-agent.session-store.base-url=http://127.0.0.1:" + springPort,
                // 【補足】ストア API の基準 URL（上）は Harness に伝えられる書き込み先。replica も含め、
                // 常に 1 台目の Spring（springPort）を指す。
                "--qwen.managed-agent.session-store.workspace-id=hosted-lifecycle-workspace",
                "--qwen.managed-agent.harness.enabled=true",
                "--qwen.managed-agent.harness.base-url=http://127.0.0.1:" + harnessPort,
                // 【補足】Harness 起動時の QWEN_SERVER_TOKEN / QWEN_HOSTED_HARNESS_CAPABILITY_DIGEST と同じ値を渡す。
                "--qwen.managed-agent.harness.token=" + TOKEN,
                "--qwen.managed-agent.harness.capability-digest=" + DIGEST,
                "--qwen.managed-agent.trusted-actor-header=X-Qwen-Actor-Id",
                "--qwen.managed-agent.runtime-broker.enabled=false",
                "--qwen.managed-agent.dispatch.scan-delay=" + scanDelay);
    }

    // 【補足】自動化（スケジュール）の 1 回分の実行をタスク API からキャンセルできることを検証する。
    // 1. Session を作り、Harness に直接 define_schedule（年 1 回の cron）と fire_run（手動発火）を送る
    // 2. 実行が LLM 呼び出し（MYSQL_CANCEL）に到達したら、タスク一覧から automation_run を探して cancel を送る
    // 3. タスクが cancelled になり、同じ Idempotency-Key の再送は同じ操作 ID を返す
    // 4. 1 回分のキャンセルでは、スケジュール自体は有効（enabled）・リビジョン 1 のまま残る
    private void cancelAutomationOccurrence() throws Exception {
        String id = api("POST", "/v1/agents/sessions", "automation-session", """
                {"agent_id":"qwen-code",
                 "input":[{"type":"input_text","text":"AUTOMATION_INIT"}]}
                """, 202).path("id").asText();
        String sessionPath = "/v1/agents/sessions/" + id;
        await(() -> api("GET", sessionPath + "/events", null, null, 200)
                .path("data").toString().contains("\"turn.completed\""),
                SETTLEMENT_POLL_SECONDS, "Automation Session ready");
        // Public Automation creation requires a bound Workspace; prepare
        // this text-only fixture through the real Harness instead.
        // 公開 API で自動処理を作成するには紐付け済み Workspace が必要なので、このテキスト専用
        // フィクスチャーは実際の Harness を通して準備する。
        HarnessConnector harness = spring.getBean(HarnessConnector.class);
        String schedule = "asch_" + UUID.randomUUID().toString().replace("-", "");
        Map<String, Object> definition = Map.of(
                "operationId", UUID.randomUUID().toString(),
                "kind", "define_schedule", "scheduleId", schedule,
                "definition", Map.of("goal", "Cancel one occurrence", "cron", "0 0 1 1 *",
                        "timezone", "UTC", "prompt", "MYSQL_CANCEL"));
        harness.runAutomationOperation(tenant, id, definition);
        harness.runAutomationOperation(tenant, id, Map.of(
                "operationId", UUID.randomUUID().toString(),
                "kind", "fire_run", "scheduleId", schedule,
                "definitionRevision", 1, "occurrenceKey", "manual:cancel",
                "trigger", "manual", "firedAt", System.currentTimeMillis()));
        assertThat(cancellationRequested.await(15, TimeUnit.SECONDS))
                .as("The automation wake reaches the actual model request").isTrue();
        JsonNode tasks = api("GET", sessionPath + "/tasks", null, null, 200).path("data");
        JsonNode task = java.util.stream.StreamSupport.stream(tasks.spliterator(), false)
                .filter(value -> "automation_run".equals(value.path("kind").asText()))
                .findFirst().orElseThrow();
        assertThat(task.path("action_capabilities").toString()).contains("cancel");
        String taskPath = sessionPath + "/tasks/" + task.path("id").asText();
        JsonNode admitted = api("POST", taskPath + "/cancel", "automation-cancel", null, 202);
        assertThat(admitted.path("type").asText()).isEqualTo("task_cancel");
        JsonNode completed = awaitOperation(id, admitted.path("id").asText());
        assertThat(completed.path("admission_stage").asText()).isEqualTo("harness_confirmed");
        assertThat(api("GET", taskPath, null, null, 200).path("state").asText())
                .isEqualTo("cancelled");
        assertThat(api("POST", taskPath + "/cancel", "automation-cancel", null, 202)
                .path("id").asText()).isEqualTo(admitted.path("id").asText());
        JsonNode preserved = json.valueToTree(harness.runAutomationOperation(tenant, id,
                Map.of("operationId", UUID.randomUUID().toString(),
                        "kind", "define_schedule", "scheduleId", schedule,
                        "definition", Map.of())).get("schedule"));
        assertThat(preserved.path("enabled").asBoolean()).isTrue();
        assertThat(preserved.path("revision").asLong()).isEqualTo(1);
        releaseCancellation.countDown();
        JsonNode closing = api("POST", sessionPath + "/close", "automation-close", null, 202);
        awaitOperation(id, closing.path("id").asText());
    }

    // 【補足】非同期の操作（close / delete / cancel など）が completed になるまでポーリングし、最終状態を返す。
    private JsonNode awaitOperation(String session, String operationId)
            throws InterruptedException {
        AtomicReference<JsonNode> operation = new AtomicReference<>();
        await(() -> {
            operation.set(api("GET", "/v1/agents/sessions/" + session + "/operations/"
                    + operationId, null, null, 200));
            return "completed".equals(operation.get().path("status").asText());
        }, SETTLEMENT_POLL_SECONDS, "Operation " + operationId);
        return operation.get();
    }

    private JsonNode api(String method, String path, String idempotencyKey, String body,
            int expected) {
        return api(springPort, method, path, idempotencyKey, body, expected);
    }

    private JsonNode api(int port, String method, String path, String idempotencyKey, String body,
            int expected) {
        try {
            HttpRequest.Builder request = HttpRequest.newBuilder(
                    URI.create("http://127.0.0.1:" + port + path))
                    // 【補足】trusted-actor-header 設定により、下のテナント／アクターのヘッダーが呼び出し元として扱われる。
                    .timeout(Duration.ofSeconds(10))
                    .header("X-Qwen-Tenant-Id", tenant)
                    .header("X-Qwen-Actor-Id", "actor")
                    .header("Accept", "application/json")
                    .method(method, body == null ? HttpRequest.BodyPublishers.noBody()
                            : HttpRequest.BodyPublishers.ofString(body));
            if (body != null) {
                request.header("Content-Type", "application/json");
            }
            if (idempotencyKey != null) {
                request.header("Idempotency-Key", idempotencyKey);
            }
            HttpResponse<String> response = HttpClient.newHttpClient().send(request.build(),
                    HttpResponse.BodyHandlers.ofString());
            assertThat(response.statusCode()).as("%s %s: %s", method, path, response.body())
                    .isEqualTo(expected);
            return json.readTree(response.body());
        } catch (IOException failure) {
            throw new UncheckedIOException(failure);
        } catch (InterruptedException failure) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException(failure);
        }
    }

    // 【補足】ジャーナルの head の状態（ACTIVE / SEALED / DELETED など）を読む。
    private String writerState(String session) {
        return jdbc.queryForObject("SELECT state FROM ma_session_head"
                + " WHERE tenant_id = ? AND session_id = ?", String.class, tenant, session);
    }

    private void startModel() throws IOException {
        model = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        modelPort = model.getAddress().getPort();
        model.setExecutor(modelExecutor);
        model.createContext("/v1/chat/completions", this::respondToModel);
        model.start();
    }

    // 【補足】偽 LLM の応答。通常は "MYSQL_REPLY_<リクエスト通番>" をストリーミング（SSE）で返す。
    // MYSQL_CANCEL を含むリクエストでは、テストに到達を知らせてから応答せずに待ち、
    // Harness 側のキャンセルで接続が切られる状況を作る（return しても finally で exchange は閉じられる）。
    private void respondToModel(HttpExchange exchange) throws IOException {
        try {
            JsonNode request = json.readTree(exchange.getRequestBody());
            modelRequests.add(request);
            if (request.path("messages").toString().contains("MYSQL_CANCEL")) {
                cancellationRequested.countDown();
                assertThat(releaseCancellation.await(30, TimeUnit.SECONDS)).isTrue();
                return;
            }
            ObjectNode chunk = json.createObjectNode();
            chunk.put("id", "mysql-fixture").put("object", "chat.completion.chunk")
                    .put("created", 0).put("model", MODEL);
            ObjectNode choice = chunk.putArray("choices").addObject().put("index", 0);
            choice.putObject("delta").put("role", "assistant")
                    .put("content", "MYSQL_REPLY_" + modelRequests.size());
            choice.putNull("finish_reason");
            String first = "data: " + json.writeValueAsString(chunk) + "\n\n";
            choice.putObject("delta");
            choice.put("finish_reason", "stop");
            byte[] body = (first + "data: " + json.writeValueAsString(chunk)
                    + "\n\ndata: [DONE]\n\n").getBytes(StandardCharsets.UTF_8);
            exchange.getResponseHeaders().set("Content-Type", "text/event-stream");
            exchange.sendResponseHeaders(200, body.length);
            exchange.getResponseBody().write(body);
        } catch (Exception | AssertionError failure) {
            modelFailure.compareAndSet(null, failure);
        } finally {
            exchange.close();
        }
    }

    // 【補足】パッケージ済み CLI を `serve --profile hosted-harness` で起動する。
    // --port 0 で空きポートを使わせ、標準出力の "listening on http://127.0.0.1:<port>" を正規表現で拾ってポートを知る。
    // 環境変数は一度空にし、OS に必要なもの（PATH など）と、偽 LLM・認証トークン・一時ディレクトリだけを渡す。
    // 出力は別スレッド（outputReader）で読み続け、末尾 16KB だけを保持して失敗時のログに使う。
    private void startHarness(Path cli) throws Exception {
        Path home = Files.createDirectory(temporary.resolve("home"));
        Path config = Files.createDirectory(home.resolve(".qwen"));
        Path workspace = Files.createDirectory(temporary.resolve("workspace"));
        String modelUrl = "http://127.0.0.1:" + modelPort + "/v1";
        // 【補足】settings.json で OpenAI 互換プロバイダーを選び、接続先を上の偽 LLM（modelUrl）に向ける。
        Files.writeString(config.resolve("settings.json"), json.writeValueAsString(Map.of(
                "security", Map.of("auth", Map.of("selectedType", "openai")),
                "model", Map.of("name", MODEL), "telemetry", Map.of("enabled", false),
                "modelProviders", Map.of("openai", List.of(Map.of("id", MODEL,
                        "envKey", "OPENAI_API_KEY", "baseUrl", modelUrl))))));
        ProcessBuilder builder = new ProcessBuilder(System.getProperty("qwen.node", "node"),
                cli.toString(), "serve", "--profile", "hosted-harness", "--http-bridge",
                "--port", "0", "--hostname", "127.0.0.1", "--require-auth", "--no-web",
                "--workspace", workspace.toString()).directory(workspace.toFile())
                .redirectErrorStream(true);
        Map<String, String> environment = builder.environment();
        environment.clear();
        for (String name : List.of("PATH", "SystemRoot", "WINDIR", "COMSPEC", "PATHEXT")) {
            if (System.getenv(name) != null) {
                environment.put(name, System.getenv(name));
            }
        }
        environment.putAll(Map.of("HOME", home.toString(), "USERPROFILE", home.toString(),
                "QWEN_HOME", config.toString(), "QWEN_RUNTIME_DIR", temporary.resolve("runtime").toString(),
                "OPENAI_API_KEY", "fake-local-key", "OPENAI_BASE_URL", modelUrl,
                "OPENAI_MODEL", MODEL, "QWEN_MODEL", MODEL,
                "QWEN_SERVER_TOKEN", TOKEN, "QWEN_HOSTED_HARNESS_CAPABILITY_DIGEST", DIGEST));
        environment.put("TMPDIR", temporary.toString());
        environment.put("TMP", temporary.toString());
        environment.put("TEMP", temporary.toString());
        environment.put("QWEN_CODE_SYSTEM_SETTINGS_PATH", temporary.resolve("system-settings.json").toString());
        environment.put("QWEN_CODE_SYSTEM_DEFAULTS_PATH", temporary.resolve("system-defaults.json").toString());
        environment.put("QWEN_CODE_TRUSTED_FOLDERS_PATH", temporary.resolve("trusted-folders.json").toString());
        child = builder.start();
        watchdog.schedule(this::killChild, 300, TimeUnit.SECONDS);
        outputReader = Thread.ofPlatform().daemon().start(() -> {
            try (var reader = child.inputReader(StandardCharsets.UTF_8)) {
                char[] buffer = new char[2048];
                for (int count; (count = reader.read(buffer)) >= 0;) {
                    synchronized (output) {
                        output.append(buffer, 0, count);
                        if (output.length() > 16_384) {
                            output.delete(0, output.length() - 16_384);
                        }
                    }
                }
            } catch (IOException failure) {
                synchronized (output) {
                    output.append(failure);
                }
            }
        });
        await(() -> {
            assertThat(child.isAlive()).as("Hosted Harness exited:\n%s", logs()).isTrue();
            var match = LISTENING.matcher(logs());
            if (!match.find()) {
                return false;
            }
            harnessPort = Integer.parseInt(match.group(1));
            return true;
        }, 30, "Hosted Harness startup");
        await(this::harnessReady, 15, "Hosted Harness readiness");
    }

    // 【補足】Harness の /capabilities が 200 を返せば受け付け準備完了とみなす。
    private boolean harnessReady() {
        HttpURLConnection connection = null;
        try {
            connection = (HttpURLConnection) URI.create("http://127.0.0.1:"
                    + harnessPort + "/capabilities").toURL().openConnection();
            connection.setRequestProperty("Authorization", "Bearer " + TOKEN);
            connection.setConnectTimeout(1000);
            connection.setReadTimeout(1000);
            return connection.getResponseCode() == 200;
        } catch (IOException unavailable) {
            return false;
        } finally {
            if (connection != null) {
                connection.disconnect();
            }
        }
    }

    // 【補足】テキスト 1 個のプロンプトを作る。promptId は毎回ランダム、payloadDigest は内容のハッシュで、
    // 同じ promptId で内容が違う再送を Harness が検出できるようにする。
    private SubmitHarnessTurn prompt(HarnessSessionRef session, String text) {
        List<Map<String, Object>> content = List.of(Map.of("type", "text", "text", text));
        return SubmitHarnessTurn.builder().session(session).promptId(UUID.randomUUID().toString())
                .payloadDigest(SubmitHarnessTurn.computePayloadDigest(content))
                .addContent(content.getFirst()).build();
    }

    // 【補足】ターンの完了を待ち、2 つの経路で得たイベントが一致することを確認する:
    // トランスクリプト（保存済み履歴の取得 API）と、イベントストリーム（SSE の購読）。
    // さらに終端イベントがちょうど 1 つで、全イベントが正しい Session・promptId に属することも確かめる。
    private List<JsonNode> awaitTurn(HostedHarnessClient client, HarnessSessionRef session,
            PromptReceipt receipt) throws Exception {
        await(() -> !client.getStatus(session).hasActivePrompt(), 30, "Hosted turn settlement");
        List<JsonNode> committed = transcript(client, session, receipt.getLastEventId());
        assertThat(committed).isNotEmpty();
        assertThat(terminal(committed).path("promptId").asText()).isEqualTo(receipt.getPromptId());
        for (JsonNode event : committed) {
            assertThat(event.path("data").path("sessionId").asText()).isEqualTo(sessionId);
            if (event.has("promptId")) {
                assertThat(event.path("promptId").asText()).isEqualTo(receipt.getPromptId());
            }
        }
        List<JsonNode> streamed = readEvents(client, session, receipt.getLastEventId(),
                receipt.getEventEpoch(), committed.size());
        assertThat(streamed).isEqualTo(committed);
        return streamed;
    }

    // 【補足】イベント ID が after より後のトランスクリプトを最大 256 件取得する（続きが無いことも確認）。
    private List<JsonNode> transcript(HostedHarnessClient client, HarnessSessionRef session,
            long after) {
        var page = client.getTranscript(GetHarnessTranscript.builder().session(session)
                .cursor(Long.toString(after)).limit(256).build());
        assertThat(page.hasMore()).isFalse();
        return page.getEvents().stream().map(value -> (JsonNode) json.valueToTree(value)).toList();
    }

    // 【補足】イベントストリームから count 件を読み、トランスクリプトと比較できる JSON 形に整える。
    // stream.next() はブロックするため、10 秒の watchdog で Harness ごと強制終了して読み取りを解除する保険をかけている。
    private List<JsonNode> readEvents(HostedHarnessClient client, HarnessSessionRef session,
            long after, String epoch, int count) throws IOException {
        // Stream.close queues on the stream lock and cannot interrupt the client's blocking read.
        // Stream.close はストリームのロック待ちになるため、クライアントがブロックしている読み取りに割り
        // 込めない。
        var deadline = watchdog.schedule(this::killChild, 10, TimeUnit.SECONDS);
        try (HarnessEventStream stream = client.streamEvents(StreamHarnessEvents.builder()
                .session(session).lastEventId(after).eventEpoch(epoch).build())) {
            List<JsonNode> result = new ArrayList<>();
            for (int i = 0; i < count; i++) {
                DaemonEvent event = stream.next();
                assertThat(event).isNotNull();
                ObjectNode envelope = json.createObjectNode().put("v", event.getVersion())
                        .put("id", event.getId()).put("type", event.getType());
                envelope.set("data", json.valueToTree(event.getData()));
                if (event.getPromptId() != null) {
                    envelope.put("promptId", event.getPromptId());
                }
                result.add(json.readTree(envelope.toString()));
            }
            return result;
        } finally {
            deadline.cancel(false);
        }
    }

    // 【補足】ターンが正常終了（end_turn）し、本文更新（session_update）が期待テキスト 1 件だけで、
    // それが終端イベントより前に来ていることを確認する。
    private void assertCompleted(List<JsonNode> events, String text) {
        JsonNode completed = terminal(events);
        assertThat(completed.path("type").asText()).isEqualTo("turn_complete");
        assertThat(completed.path("data").path("stopReason").asText()).isEqualTo("end_turn");
        assertThat(events.stream().filter(event -> "session_update".equals(event.path("type").asText()))
                .map(event -> event.path("data").path("update").path("content").path("text").asText()))
                .containsExactly(text);
        assertThat(events.stream().filter(event -> "session_update".equals(event.path("type").asText()))
                .mapToLong(event -> event.path("id").asLong()).max().orElseThrow())
                .isLessThan(completed.path("id").asLong());
    }

    // 【補足】index 番目の LLM リクエストの履歴に retained がすべて含まれ、キャンセルしたプロンプトは含まれないことを確認する。
    private void assertHistory(int index, String... retained) {
        String history = modelRequests.get(index).path("messages").toString();
        for (String text : retained) {
            assertThat(history.contains(text))
                    .as("Model request %s after cancellation must retain %s", index + 1, text).isTrue();
        }
        assertThat(history.contains("MYSQL_CANCEL"))
                .as("Model request %s must not replay the cancelled prompt", index + 1).isFalse();
    }

    // 【補足】イベント列の中から終端イベント（turn_complete か turn_error）をちょうど 1 つ取り出す。
    private JsonNode terminal(List<JsonNode> events) {
        List<JsonNode> terminals = events.stream().filter(event ->
                "turn_complete".equals(event.path("type").asText())
                        || "turn_error".equals(event.path("type").asText())).toList();
        assertThat(terminals).hasSize(1);
        return terminals.getFirst();
    }

    // 【補足】再接続後のトランスクリプト after が、以前の before をそのまま先頭に含むこと（履歴が失われていない）を確認する。
    // 追加分は再接続で生じる managed_journal_event だけで、ID が 1 ずつ連続していることも確かめる。
    private void assertTranscriptPrefix(List<JsonNode> before, List<JsonNode> after) {
        assertThat(after).startsWith(before.toArray(JsonNode[]::new));
        for (int index = before.size(); index < after.size(); index++) {
            JsonNode event = after.get(index);
            assertThat(event.path("type").asText()).isEqualTo("managed_journal_event");
            assertThat(event.path("promptId").isMissingNode()).isTrue();
            assertThat(event.path("data")).isEqualTo(json.valueToTree(Map.of("sessionId", sessionId)));
            assertThat(event.path("id").asLong()).isEqualTo(after.get(index - 1).path("id").asLong() + 1);
        }
    }

    // 【補足】ジャーナル head の状態と writer 世代を確認する。世代は Harness が Session を読み込み直すたびに増え、
    // 古い書き込み主が書き込めないようにするための番号（フェンシングトークン）として働く。
    private void assertWriter(String state, long generation) {
        Map<String, Object> head = jdbc.queryForMap("SELECT state, writer_generation"
                + " FROM ma_session_head WHERE tenant_id = ? AND session_id = ?",
                tenant, sessionId);
        assertThat(head.get("state")).isEqualTo(state);
        assertThat(((Number) head.get("writer_generation")).longValue()).isEqualTo(generation);
    }

    // 【補足】条件が true になるまで 50ms 間隔で待つ。期限切れなら Harness のログ付きで失敗させる。
    private void await(BooleanSupplier predicate, int seconds, String label) throws InterruptedException {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(seconds);
        while (System.nanoTime() < deadline) {
            if (predicate.getAsBoolean()) {
                return;
            }
            Thread.sleep(50);
        }
        throw new AssertionError(label + " timed out\n" + logs());
    }

    private String logs() {
        synchronized (output) {
            return output.toString();
        }
    }

    // 【補足】Harness とその子孫プロセスを強制終了する（watchdog から呼ばれる）。
    private void killChild() {
        child.descendants().forEach(ProcessHandle::destroyForcibly);
        child.destroyForcibly();
    }

    // 【補足】後片付け。止めていた偽 LLM のスレッドを解放してから、Harness・偽 LLM・Spring を順に停止する。
    // 最後に使ったポートへ再バインドできることを確認し、ポートが解放されたこと（プロセスが残っていないこと）を確かめる。
    @AfterEach
    void cleanup() throws Exception {
        releaseCancellation.countDown();
        watchdog.shutdownNow();
        try {
            if (child != null) {
                child.descendants().forEach(ProcessHandle::destroyForcibly);
                child.destroy();
                if (!child.waitFor(5, TimeUnit.SECONDS)) {
                    child.destroyForcibly();
                }
                assertThat(child.waitFor(5, TimeUnit.SECONDS)).as("Hosted child must exit").isTrue();
            }
        } finally {
            try {
                if (model != null) {
                    model.stop(0);
                }
            } finally {
                modelExecutor.shutdownNow();
                if (spring != null) {
                    spring.close();
                }
                if (outputReader != null) {
                    outputReader.join(1000);
                }
            }
        }
        for (int port : List.of(harnessPort, modelPort, springPort)) {
            if (port != 0) {
                try (ServerSocket socket = new ServerSocket()) {
                    socket.setReuseAddress(true);
                    socket.bind(new InetSocketAddress("127.0.0.1", port));
                }
            }
        }
    }

    // 【補足】必須のシステムプロパティ（mvn -Dname=value で渡す値）を読む。無ければ前提条件エラーにする。
    private static String required(String name) {
        String value = System.getProperty(name);
        if (value == null || value.isBlank()) {
            throw new IllegalStateException("Required integration prerequisite: -D" + name);
        }
        return value;
    }
}
