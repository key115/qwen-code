package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceTestStorage;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaProjection;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.api.condition.DisabledIfSystemProperty;
import org.junit.jupiter.api.condition.EnabledIfSystemProperty;
import org.junit.jupiter.api.io.CleanupMode;
import org.junit.jupiter.api.io.TempDir;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DriverManagerDataSource;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.FileTime;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Base64;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Properties;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;
import java.util.concurrent.atomic.LongAdder;
import java.util.function.BooleanSupplier;
import java.util.function.Predicate;

import static com.alibaba.qwen.code.managedagent.HostedGateTestSupport.reservePort;
import static org.assertj.core.api.Assertions.assertThat;

// 【補足】このファイルの役割: FG6C（プロセス障害ゲート）の結合テスト。Spring Boot サーバー（コーディネーター）・
// Harness（エージェント実行側）・ランタイムワーカー（ツールを実際に実行する Node プロセス）を
// それぞれ別プロセスとして起動し、途中で SIGKILL / SIGSTOP などでプロセスを落としても
// 「ホストされたツール（hosted tool）が二重に実行されない（replay しない）」「ターンが正しく復旧・決着する」ことを
// 実 MySQL 上で検証する。
// 主な登場人物:
// - HostedProcessCrashFixtureMain : 別 JVM で Spring サーバーを起動するエントリーポイント（fault 名で構成を切替）
// - integration-tests/helpers/hosted-process-crash-driver.ts / hosted-coordinator-restart-driver.ts :
//   Node 側ドライバー（偽モデル・Harness の起動、障害注入のタイミング制御）
// - HostedLifecycleRelay / HostedEventStreamRelay : Store・Harness との通信を中継し、障害を差し込む中継器
// Fixture は CASES の各障害シナリオ用、CoordinatorRestartFixture はコーディネーター再起動・イベント取り込み（ingest）系用。
// 実行には -Dmysql.url / -Dqwen.cli.entry / -Dnode.executable が必要（required() 参照）。
class HostedProcessCrashIT {
    private static final ObjectMapper JSON = new ObjectMapper();
    // 【補足】障害シナリオ名の一覧。harness-* は Harness 側の各段階（prepare / start / 不明 / result）での障害、
    // spring-kill はコーディネーター JVM の強制終了、worker-kill / worker-stop はワーカーの SIGKILL / SIGSTOP、
    // recovery-settlement は常駐 Broker を別プロセスにした状態でのコーディネーター再起動と決着処理。
    // -Dqwen.fg6c.case=<名前> で 1 つだけ実行できる。
    private static final List<String> CASES = List.of("harness-prepare", "harness-start", "harness-unknown",
            "harness-result", "spring-kill", "worker-kill", "worker-stop", "recovery-settlement");
    // 【補足】イベント配送方式。STREAM = Java が Harness のイベントストリームを読みに行く方式、
    // INGEST = Harness が Store に events:ingest でイベントを押し込む方式、CANCEL = INGEST 中にキャンセルする検証。
    private enum EventDelivery { STREAM, INGEST, CANCEL }
    @TempDir(cleanup = CleanupMode.ON_SUCCESS)
    private Path temporary;

    // 【補足】メインのテスト。DB が MySQL/MariaDB であることを確かめたうえで、CASES の各障害を順に
    // Fixture で実行する。どのシナリオでも「ツール実行の記録は 1 件、副作用（proof.txt への追記）は高々 1 回」を検証する。
    @Test
    @Timeout(420)
    void processCrashesNeverReplayHostedToolsOnMySql() throws Exception {
        assertThat(required("mysql.url")).startsWith("jdbc:mysql:");
        assertThat(System.getProperty("os.name").toLowerCase()).doesNotContain("windows");
        var source = new DriverManagerDataSource(required("mysql.url"), required("mysql.user"),
                System.getProperty("mysql.password", ""));
        Properties timeouts = new Properties();
        timeouts.setProperty("connectTimeout", "5000");
        timeouts.setProperty("socketTimeout", "10000");
        source.setConnectionProperties(timeouts);
        JdbcTemplate jdbc = new com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate(source);
        jdbc.setQueryTimeout(10);
        var database = jdbc.queryForMap("SELECT VERSION() AS version, @@version_comment AS engine");
        try (var connection = source.getConnection()) {
            assertThat(connection.getMetaData().getDatabaseProductName())
                    .containsAnyOf("MySQL", "MariaDB");
        }
        System.out.println("FG6C_DATABASE " + JSON.writeValueAsString(database));
        String selected = System.getProperty("qwen.fg6c.case");
        if ("coordinator-only".equals(selected)) {
            return;
        }
        if (selected != null) {
            assertThat(CASES).contains(selected);
        }
        for (String fault : selected == null ? CASES : List.of(selected)) {
            try (Fixture fixture = new Fixture(jdbc, fault)) {
                fixture.run();
            }
        }
    }

    // 【補足】コーディネーター（Spring）を SIGKILL して再起動しても、Harness 上で進行中のターンに
    // 新しいコーディネーターが再接続し、モデルを呼び直さずに出力を完成させられることを検証する（issue #13327）。
    @Test
    @Timeout(180)
    void coordinatorRestartReattachesTheResidentTurnOnMySql() throws Exception {
        String selected = System.getProperty("qwen.fg6c.case");
        if (selected != null && !"coordinator-only".equals(selected)) {
            return;
        }
        assertThat(required("mysql.url")).startsWith("jdbc:mysql:");
        assertThat(System.getProperty("os.name").toLowerCase()).doesNotContain("windows");
        var source = new DriverManagerDataSource(required("mysql.url"), required("mysql.user"),
                System.getProperty("mysql.password", ""));
        Properties timeouts = new Properties();
        timeouts.setProperty("connectTimeout", "5000");
        timeouts.setProperty("socketTimeout", "10000");
        source.setConnectionProperties(timeouts);
        JdbcTemplate jdbc = new com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate(source);
        jdbc.setQueryTimeout(10);
        try (var fixture = new CoordinatorRestartFixture(jdbc, "coordinator-only")) {
            fixture.run();
        }
    }

    // 【補足】イベント取り込み（ingest）方式でも、ingest を受け付けた Java が死んで ACK が失われた後に、
    // 別レプリカ経由で公開 SSE が続きから再開でき、その結果がストリーム方式と完全に一致することを検証する。
    // retract=true では最初の試行の出力を取り消して再生成するケース（stream.reconciled）も確かめる。
    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    @DisabledIfSystemProperty(named = "qwen.fg6c.case", matches = ".+")
    @Timeout(210)
    void harnessIngestResumesPublicSseAfterAdmittingJavaDiesAndAckIsLostOnMySql(boolean retract) throws Exception {
        var jdbc = eventIngestDatabase();
        List<JsonNode> streamed;
        try (var baseline = new CoordinatorRestartFixture(jdbc, "stream-baseline")) {
            streamed = baseline.runEventDelivery(EventDelivery.STREAM, retract);
        }
        try (var ingest = new CoordinatorRestartFixture(jdbc, "ingest-failover")) {
            assertThat(ingest.runEventDelivery(EventDelivery.INGEST, retract)).containsExactlyElementsOf(streamed);
        }
    }

    // 【補足】ingest を受け付けた Java が死んだ後でも、別レプリカからのキャンセルが Harness 所有のターンに
    // ちょうど 1 回だけ効き、turn.cancelled で終わることを検証する。
    @Test
    @DisabledIfSystemProperty(named = "qwen.fg6c.case", matches = ".+")
    @Timeout(150)
    void replicaCancelsHarnessOwnedTurnOnceAfterAdmittingJavaDiesOnMySql() throws Exception {
        try (var fixture = new CoordinatorRestartFixture(eventIngestDatabase(), "ingest-cancel")) {
            fixture.runEventDelivery(EventDelivery.CANCEL, false);
        }
    }

    // 【補足】Harness プロセスが死んだ場合、後継 Harness がターンを復旧し、古い Harness（旧書き手）からの
    // 遅延 ingest は writer_generation の不一致で 409 拒否されることを検証する。
    // beforeIngest=true は「出力イベントが Store に届く前に死んだ」、false は「届いた後に死んだ」ケース。
    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    @DisabledIfSystemProperty(named = "qwen.fg6c.case", matches = ".+")
    @Timeout(120)
    void replicaRecoversTheTurnAfterHarnessDeathOnMySql(boolean beforeIngest) throws Exception {
        try (var fixture = new CoordinatorRestartFixture(eventIngestDatabase(), "ingest-harness-death")) {
            fixture.runHarnessRecovery(beforeIngest);
        }
    }

    // 【補足】決着（settleTurn）の DB 書き込みを MySQL トリガーで強制的に失敗させ、復旧がブロックされた状態
    // （hosted_harness_recovery_blocked）の公開イベントが、ingest 方式とストリーム方式で同じになることを検証する。
    @Test
    @DisabledIfSystemProperty(named = "qwen.fg6c.case", matches = ".+")
    @Timeout(160)
    void blockedSettlementHasTheSamePublicOutcomeWithIngestAndStreamOnMySql() throws Exception {
        var jdbc = eventIngestDatabase();
        List<JsonNode> expected;
        try (var stream = new CoordinatorRestartFixture(jdbc, "stream-block")) {
            expected = stream.runRecoveryBlock(false);
        }
        try (var ingest = new CoordinatorRestartFixture(jdbc, "ingest-block")) {
            assertThat(ingest.runRecoveryBlock(true)).containsExactlyElementsOf(expected);
        }
    }

    // 【補足】性能計測用（-Dqwen.p4.measure=true のときだけ実行）。同じ負荷で ingest 方式とストリーム方式の
    // Store リクエスト数・行ロック待ち・最初のテキストが届くまでの時間（p50/p95）を測り、P4_MATCHED_LOAD 行で出力する。
    @Test
    @EnabledIfSystemProperty(named = "qwen.p4.measure", matches = "true")
    @Timeout(180)
    void measuresIngestAndStreamingUnderTheSameLoadOnMySql() throws Exception {
        var jdbc = eventIngestDatabase();
        for (boolean ingest : List.of(false, true)) {
            try (var fixture = new CoordinatorRestartFixture(jdbc, ingest ? "ingest-load" : "stream-load")) {
                fixture.measureEventDelivery(ingest);
            }
        }
    }

    // 【補足】ingest 系テスト用の JdbcTemplate。MySQL 8.4 系であることを前提として確認する。
    private JdbcTemplate eventIngestDatabase() {
        var source = new DriverManagerDataSource(required("mysql.url"), required("mysql.user"),
                System.getProperty("mysql.password", ""));
        JdbcTemplate jdbc = new com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate(source);
        jdbc.setQueryTimeout(10);
        assertThat(jdbc.queryForObject("SELECT VERSION()", String.class)).startsWith("8.4.");
        return jdbc;
    }

    // 【補足】コーディネーター再起動・イベント配送系テスト用の環境一式。
    // Node ドライバー（偽モデルと Harness）、1 つ以上の Spring プロセス（HostedProcessCrashFixtureMain の coordinator-only）、
    // Store への通信を中継する HostedLifecycleRelay、Harness のイベントストリームを中継する HostedEventStreamRelay を持つ。
    // store.backend(...) で中継先を切り替えることで「Store を別レプリカにフェイルオーバーした」状況を作る。
    // close() で起動した全プロセスを確実に止める（AutoCloseable なので try-with-resources で使う）。
    private final class CoordinatorRestartFixture implements AutoCloseable {
        private final JdbcTemplate jdbc;
        private final Path root;
        private final Path cli = Path.of(required("qwen.cli.entry")).toAbsolutePath().normalize();
        private final String node = required("node.executable");
        private final String tenant = UUID.randomUUID().toString();
        private final int port;
        private final Set<ProcessHandle> processes = new LinkedHashSet<>();
        private final HttpClient http = HttpClient.newBuilder()
                .connectTimeout(java.time.Duration.ofSeconds(5)).build();
        private Process spring;
        private Process driver;
        private ObjectNode driverReady;
        private int boots;
        private boolean recoverHarness;
        private HostedLifecycleRelay store;
        private HostedEventStreamRelay harnessStream;

        private CoordinatorRestartFixture(JdbcTemplate jdbc, String name) throws Exception {
            this.jdbc = jdbc;
            root = Files.createDirectory(temporary.resolve(name)).toRealPath();
            assertThat(cli).isRegularFile();
            port = reservePort();
        }

        // 【補足】P4（イベント取り込み）系の共通起動: ドライバー → 中継器 → 1 台目の Spring（A）の順に起動する。
        // Spring は Harness に直接ではなく harnessStream 中継器経由で接続し、Store も store 中継器経由で使う。
        private void startP4(boolean ingest, boolean retract) throws Exception {
            startDriver(retract);
            store = new HostedLifecycleRelay();
            harnessStream = new HostedEventStreamRelay(URI.create(driverReady.path("harnessUrl").asText()).getPort());
            store.backend(URI.create("http://127.0.0.1:" + port));
            spring = startSpring(root, port, "http://127.0.0.1:" + harnessStream.port(), store.uri(), ingest, "100ms");
        }

        private Process startReplica(int replicaPort, boolean ingest) throws Exception {
            return startReplica(replicaPort, ingest, "100ms");
        }

        // 【補足】同じ DB を共有する 2 台目の Spring（レプリカ B）を起動する。scanDelay を長く（5m）すると、
        // B の定期スキャンが初回ディスパッチを横取りせず、A に任せる状況を作れる。
        private Process startReplica(int replicaPort, boolean ingest, String scanDelay) throws Exception {
            return startSpring(Files.createDirectory(root.resolve("replica")), replicaPort,
                    "http://127.0.0.1:" + harnessStream.port(), store.uri(), ingest, scanDelay);
        }

        // 【補足】イベント配送のフェイルオーバー検証。流れ:
        // 1. A と B を起動し、セッションとターン（COORDINATOR_ONLY）を A に投入する。
        // 2. 公開 SSE で "RESTART_" の出力が見えるまで読む（prefix）。
        // 3. ingest 方式では、"RESTART_" を含む ingest がコミットされた直後に応答（ACK）を握りつぶし、
        //    A を SIGKILL、Store の中継先を B に切り替えてから同じバッチを再送させる（retried）。
        //    再送後もターンの dispatch_owner（Harness 側の所有者）は変わらないことを確認する。
        // 4. さらに、欠落を埋める前に後続部分だけを送ると 409 cursor_mismatch で拒否されることも確認する（reorder）。
        // 5. B から SSE を続きから読み（suffix）、シーケンスが昇順・重複なし、終端イベントがちょうど 1 つ、
        //    出力テキストが期待どおり（モデル呼び出しは retract でなければ 1 回）であることを検証する。
        // 戻り値は比較可能な形にした公開イベント列で、方式間の同一性比較に使う。
        private List<JsonNode> runEventDelivery(EventDelivery delivery, boolean retract) throws Exception {
            boolean ingest = delivery != EventDelivery.STREAM;
            boolean cancel = delivery == EventDelivery.CANCEL;
            startP4(ingest, retract);
            int readPort = reservePort();
            // B is ready before we hold the ACK. Its sweep must leave initial dispatch to A.
            // ACK を保留する前に B を準備済みにする。B のスイープは初回ディスパッチを A に委ねなければなら
            // ない。
            Process survivor = startReplica(readPort, ingest, "5m");
            assertThat(spring.isAlive()).isTrue();
            assertThat(survivor.pid()).isNotEqualTo(spring.pid());

            var dropped = new CompletableFuture<HostedLifecycleRelay.Request>();
            var retried = new CompletableFuture<Integer>();
            var reorder = new AtomicReference<URI>();
            var gapRejected = new AtomicBoolean();
            var cutover = new CountDownLatch(1);
            if (ingest) {
                // 【補足】Store への中継に障害フックを仕込む。before() は転送前、after() は転送後に呼ばれ、
                // false を返すとその応答を呼び出し元（Harness）に返さない（＝ACK 喪失を再現する）。
                store.fault(new HostedLifecycleRelay.Fault() {
                    @Override
                    public boolean before(HostedLifecycleRelay.Request request) throws Exception {
                        URI receiver = reorder.get();
                        if (receiver == null || gapRejected.get() || !request.path().endsWith("/events:ingest")) {
                            return true;
                        }
                        var batch = (ObjectNode) JSON.readTree(request.body());
                        var events = batch.path("events");
                        if (events.size() < 2) {
                            return true;
                        }
                        long after = batch.path("afterSequence").asLong();
                        // Send a real suffix from the committed journal ahead of the batch that fills its gap.
                        // コミット済みジャーナルの実際の後続部分を、間の欠落を埋めるバッチより先に送る。
                        var early = batch.deepCopy();
                        early.put("afterSequence", events.get(0).path("id").asLong());
                        early.withArray("events").remove(0);
                        HttpResponse<String> reply = sendIngest(receiver, request, early);
                        assertThat(reply.statusCode()).as("out-of-order suffix: %s", reply.body()).isEqualTo(409);
                        JsonNode error = JSON.readTree(reply.body()).path("error");
                        assertThat(error.path("code").asText()).isEqualTo("managed_event_ingest_cursor_mismatch");
                        assertThat(error.path("cursor").asLong(-1)).isEqualTo(after);
                        gapRejected.set(true);
                        return true;
                    }

                    @Override
                    public boolean after(HostedLifecycleRelay.Request request, int status) throws Exception {
                        if (!request.path().endsWith("/events:ingest") || status != 200) {
                            return true;
                        }
                        if (JSON.readTree(request.body()).path("events").valueStream().noneMatch(event ->
                                "RESTART_".equals(event.at("/data/update/content/text").asText()))) {
                            return true;
                        }
                        if (dropped.complete(request)) {
                            assertThat(cutover.await(45, TimeUnit.SECONDS)).as("Store cutover after commit").isTrue();
                            return false;
                        }
                        assertThat(request.body()).isEqualTo(dropped.join().body());
                        retried.complete(status);
                        return true;
                    }
                });
            }
            try {
                String session = api("POST", "/v1/agents/sessions", "p4-create", """
                        {"agent_id":"qwen-code","input":[]}
                        """, 202).path("id").asText();
                String route = "/v1/agents/sessions/" + session + "/events";
                String turn = api("POST", route, "p4-turn", """
                        {"type":"agent.session.input.message",
                         "input":[{"type":"input_text","text":"COORDINATOR_ONLY"}]}
                        """, 202).path("turn_id").asText();
                var prefix = publicSse(port, route, 0, event -> "RESTART_".equals(event.at("/data/text").asText()));
                long cursor = prefix.getLast().path("sequence").asLong();
                if (ingest) {
                    dropped.get(10, TimeUnit.SECONDS);
                    String owner = jdbc.queryForObject("SELECT dispatch_owner FROM ma_turn WHERE turn_id = ?", String.class, turn);
                    assertThat(owner).startsWith("harness:");
                    spring.destroyForcibly();
                    assertThat(spring.waitFor(10, TimeUnit.SECONDS)).isTrue();
                    assertThat(survivor.isAlive()).isTrue();
                    store.backend(URI.create("http://127.0.0.1:" + readPort));
                    cutover.countDown();
                    assertThat(retried.get(10, TimeUnit.SECONDS)).isEqualTo(200);
                    assertThat(jdbc.queryForObject("SELECT dispatch_owner FROM ma_turn WHERE turn_id = ?", String.class, turn))
                            .isEqualTo(owner);
                    if (!cancel && !retract) {
                        reorder.set(URI.create("http://127.0.0.1:" + readPort));
                    }
                } else {
                    store.backend(URI.create("http://127.0.0.1:" + readPort));
                }
                if (ingest) {
                    assertThat(harnessStream.eventStreams()).isZero();
                }
                if (cancel) {
                    api(readPort, "POST", route, "p4-cancel", JSON.writeValueAsString(Map.of(
                            "type", "agent.session.cancel", "turn_id", turn)), 202);
                } else {
                    control("POST", "/release");
                }
                var suffix = publicSse(readPort, route, cursor, event -> event.path("terminal").asBoolean());
                var frames = new ArrayList<>(prefix);
                frames.addAll(suffix);
                assertThat(frames.stream().map(event -> event.path("sequence").asLong()).toList())
                        .isSorted().doesNotHaveDuplicates();
                var publicEvents = api(readPort, "GET", route, null, null, 200).path("data");
                if (retract) {
                    assertThat(suffix.stream().map(event -> event.path("type").asText()).toList())
                            .containsSubsequence("stream.reconciled", "item.output_text.delta", "turn.completed");
                    assertThat(publicEvents.valueStream().filter(event -> event.path("sequence").asLong() == cursor).toList())
                            .singleElement().satisfies(event -> assertThat(event.at("/data/text").asText()).isEmpty());
                }
                assertThat(publicEvents.valueStream().filter(event -> {
                    long sequence = event.path("sequence").asLong();
                    return (!retract || sequence > cursor) && sequence <= frames.getLast().path("sequence").asLong();
                }).toList()).containsExactlyElementsOf(retract ? suffix : frames);
                assertThat(publicEvents.valueStream().filter(event -> event.path("terminal").asBoolean()).toList())
                        .singleElement().satisfies(event -> {
                            assertThat(event.path("turn_id").asText()).isEqualTo(turn);
                            assertThat(event.path("type").asText()).isEqualTo(cancel ? "turn.cancelled" : "turn.completed");
                        });
                assertThat(frames.stream().filter(event -> "item.output_text.delta".equals(event.path("type").asText()))
                        .map(event -> event.at("/data/text").asText()).toList())
                        .containsExactlyElementsOf(cancel ? List.of("RESTART_")
                                : List.of("RESTART_", retract ? "REPLAY_OK" : "OK"));
                assertThat(driverState().path("primaryRequests").asInt()).isEqualTo(retract ? 2 : 1);
                assertThat(driverState().path("harnessAlive").asBoolean()).isTrue();
                assertThat(harnessStream.faults()).isEmpty();
                assertThat(store.failure()).isNull();
                if (reorder.get() != null) {
                    assertThat(gapRejected).as("a committed suffix arrived before the missing prefix").isTrue();
                }
                if (delivery == EventDelivery.INGEST) {
                    assertThat(harnessStream.eventStreams()).isZero();
                } else if (delivery == EventDelivery.STREAM) {
                    assertThat(harnessStream.eventStreams()).isPositive();
                }
                return HostedGateTestSupport.comparablePublicEvents(frames);
            } finally {
                cutover.countDown();
            }
        }

        // 【補足】記録済みの ingest リクエストを、本文だけ差し替えて指定レプリカへ直接送る。
        // テナント ID と書き手トークン（X-Qwen-Managed-Writer-Token）ヘッダーを引き継ぐので、
        // 「同じ書き手からのリクエスト」として扱われる。順序入れ替えや旧書き手の再送の検証に使う。
        private HttpResponse<String> sendIngest(URI replica, HostedLifecycleRelay.Request recorded, JsonNode body)
                throws Exception {
            var request = HttpRequest.newBuilder(replica.resolve(recorded.path())).timeout(Duration.ofSeconds(10))
                    .header("Content-Type", "application/json")
                    .POST(HttpRequest.BodyPublishers.ofByteArray(JSON.writeValueAsBytes(body)));
            recorded.headers().forEach((name, values) -> {
                if (name.equalsIgnoreCase("X-Qwen-Tenant-Id") || name.equalsIgnoreCase("X-Qwen-Managed-Writer-Token")) {
                    request.header(name, values.getFirst());
                }
            });
            return http.send(request.build(), HttpResponse.BodyHandlers.ofString());
        }

        // 【補足】Harness 死亡からの復旧検証。流れ:
        // 1. 元の Harness が "RESTART_" を含む ingest を送る時点を捕まえる（beforeIngest なら転送せず捨てる）。
        // 2. ターンのリースが有効なまま、ドライバーに /replace-harness で Harness を別プロセスに置き換えさせる。
        // 3. 後継 Harness がターンを完了させ（出力は REPLAY_OK のみ、終端 1 つ）、writer_generation が増えることを確認する。
        // 4. 捕まえておいた旧 Harness の ingest を再送し、managed_session_writer_conflict（409）で拒否されることを確認する。
        private void runHarnessRecovery(boolean beforeIngest) throws Exception {
            recoverHarness = true;
            startP4(true, false);
            int replicaPort = reservePort();
            Process replica = startReplica(replicaPort, true);
            URI replicaUrl = URI.create("http://127.0.0.1:" + replicaPort);
            store.backend(replicaUrl);
            JsonNode original = driverState();
            var captured = new CompletableFuture<HostedLifecycleRelay.Request>();
            var dropped = new AtomicBoolean();
            store.fault(new HostedLifecycleRelay.Fault() {
                @Override
                public boolean before(HostedLifecycleRelay.Request request) throws Exception {
                    if (!request.path().endsWith("/events:ingest")) {
                        return true;
                    }
                    JsonNode batch = JSON.readTree(request.body());
                    if (!original.path("harnessBoot").equals(batch.path("writerId"))
                            || batch.path("events").valueStream().noneMatch(event ->
                                    "RESTART_".equals(event.at("/data/update/content/text").asText()))) {
                        return true;
                    }
                    if (beforeIngest) {
                        dropped.set(true);
                        captured.complete(request);
                    }
                    return !beforeIngest;
                }

                @Override
                public boolean after(HostedLifecycleRelay.Request request, int status) throws Exception {
                    if (!beforeIngest && status == 200 && request.path().endsWith("/events:ingest")
                            && JSON.readTree(request.body()).path("events").valueStream().anyMatch(event ->
                                    "RESTART_".equals(event.at("/data/update/content/text").asText()))) {
                        captured.complete(request);
                    }
                    return true;
                }
            });
            String session = api("POST", "/v1/agents/sessions", "p4-recover-create", """
                    {"agent_id":"qwen-code","input":[]}
                    """, 202).path("id").asText();
            String route = "/v1/agents/sessions/" + session + "/events";
            String turn = api("POST", route, "p4-recover-turn", """
                    {"type":"agent.session.input.message",
                     "input":[{"type":"input_text","text":"COORDINATOR_ONLY"}]}
                    """, 202).path("turn_id").asText();
            var stale = captured.get(25, TimeUnit.SECONDS);
            var batch = JSON.readTree(stale.body());
            var head = jdbc.queryForMap("SELECT writer_generation, committed_sequence FROM ma_session_head"
                    + " WHERE tenant_id = ? AND harness_session_id = ?", tenant, session);
            assertThat(((Number) head.get("committed_sequence")).longValue()).isGreaterThanOrEqualTo(batch.path("throughSequence").asLong());
            long lease = jdbc.queryForObject("SELECT dispatch_lease_until FROM ma_turn WHERE turn_id = ?", Long.class, turn);
            assertThat(lease).isGreaterThan(System.currentTimeMillis());
            assertThat(harnessStream.eventStreams()).isZero();
            long publicCursor = 0;
            if (beforeIngest) {
                assertThat(dropped).isTrue();
                assertThat(api(replicaPort, "GET", route, null, null, 200).path("data").toString()).doesNotContain("RESTART_");
            } else {
                publicCursor = publicSse(replicaPort, route, 0, event -> "RESTART_".equals(event.at("/data/text").asText()))
                        .getLast().path("sequence").asLong();
            }
            JsonNode successor = control("POST", "/replace-harness");
            assertThat(successor.path("harnessPid")).isNotEqualTo(original.path("harnessPid"));
            assertThat(successor.path("harnessBoot")).isNotEqualTo(original.path("harnessBoot"));
            var resumed = publicSse(replicaPort, route, publicCursor, event -> event.path("terminal").asBoolean());
            assertThat(resumed.getLast().path("type").asText()).isEqualTo("turn.completed");
            assertThat(resumed.getLast().path("turn_id").asText()).isEqualTo(turn);
            if (!beforeIngest) {
                assertThat(resumed.stream().map(event -> event.path("type").asText()).toList())
                        .containsSubsequence("stream.reconciled", "item.output_text.delta", "turn.completed");
            }
            assertThat(jdbc.queryForObject("SELECT completed_at FROM ma_turn WHERE turn_id = ?", Long.class, turn))
                    .isGreaterThanOrEqualTo(lease);
            var publicEvents = api(replicaPort, "GET", route, null, null, 200).path("data");
            assertThat(publicEvents.valueStream().filter(event -> event.path("terminal").asBoolean()).toList()).hasSize(1);
            assertThat(publicEvents.valueStream().filter(event -> "item.output_text.delta".equals(event.path("type").asText()))
                    .map(event -> event.at("/data/text").asText()).filter(value -> !value.isEmpty()).toList())
                    .containsExactly("REPLAY_OK");
            assertThat(jdbc.queryForObject("SELECT writer_generation FROM ma_session_head WHERE tenant_id = ? AND harness_session_id = ?",
                    Long.class, tenant, session)).isGreaterThan(((Number) head.get("writer_generation")).longValue());
            var refusal = sendIngest(replicaUrl, stale, batch);
            assertThat(refusal.statusCode()).as("old writer's ingest: %s", refusal.body()).isEqualTo(409);
            assertThat(JSON.readTree(refusal.body()).at("/error/code").asText()).isEqualTo("managed_session_writer_conflict");
            assertThat(driverState().path("primaryRequests").asInt()).isEqualTo(2);
            assertThat(spring.isAlive()).isTrue();
            assertThat(replica.isAlive()).isTrue();
            assertThat(harnessStream.eventStreams()).isPositive();
            assertThat(store.failure()).isNull();
        }

        // 【補足】決着失敗による「復旧ブロック」状態の検証。MySQL の BEFORE INSERT トリガーで
        // このセッションの settleTurn ジャーナル書き込みだけを SIGNAL（エラー送出）させ、ターンが
        // RUNNING・所有者なし・error_code=hosted_harness_recovery_blocked で止まることを確認する。
        // ingest 方式では recovery_blocked マーカーのバッチが Store に受理されることも確認する。
        // テナント ID・セッション ID は SQL に直接埋め込むため、事前に UUID 形式であることを確かめている。
        private List<JsonNode> runRecoveryBlock(boolean ingest) throws Exception {
            startP4(ingest, false);
            int replicaPort = reservePort();
            Process replica = startReplica(replicaPort, ingest);
            store.backend(URI.create("http://127.0.0.1:" + replicaPort));
            var marker = new CompletableFuture<JsonNode>();
            store.fault(new HostedLifecycleRelay.Fault() {
                @Override
                public boolean after(HostedLifecycleRelay.Request request, int status) throws Exception {
                    if (request.path().endsWith("/events:ingest")) {
                        JsonNode batch = JSON.readTree(request.body());
                        if ("recovery_blocked".equals(batch.path("end").asText())) {
                            assertThat(status).as("recovery-block marker accepted by the Store").isEqualTo(200);
                            marker.complete(batch);
                        }
                    }
                    return true;
                }
            });
            String session = api("POST", "/v1/agents/sessions", "p4-block-create", """
                    {"agent_id":"qwen-code","input":[]}
                    """, 202).path("id").asText();
            assertThat(tenant).matches("[a-f0-9-]{36}");
            assertThat(session).matches("[a-f0-9-]{36}");
            String trigger = "p4_settle_" + tenant.replace("-", "");
            jdbc.execute("CREATE TRIGGER " + trigger + " BEFORE INSERT ON ma_session_journal_tx FOR EACH ROW BEGIN IF"
                    + " NEW.tenant_id = '" + tenant + "' AND NEW.session_id = '" + session + "'"
                    + " AND NEW.operation = 'settleTurn'"
                    + " THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'P4 fixture rejected settlement'; END IF; END");
            try {
                String route = "/v1/agents/sessions/" + session + "/events";
                String turn = api("POST", route, "p4-block-turn", """
                        {"type":"agent.session.input.message",
                         "input":[{"type":"input_text","text":"COORDINATOR_ONLY"}]}
                        """, 202).path("turn_id").asText();
                publicSse(replicaPort, route, 0, event -> "RESTART_".equals(event.at("/data/text").asText()));
                control("POST", "/release");
                await(() -> "hosted_harness_recovery_blocked".equals(jdbc.queryForObject(
                        "SELECT error_code FROM ma_turn WHERE turn_id = ?", String.class, turn)), 40, "durable recovery block");
                var blocked = jdbc.queryForMap("SELECT status, dispatch_owner, dispatch_lease_until, harness_last_event_id"
                        + " FROM ma_turn WHERE turn_id = ?", turn);
                assertThat(blocked).containsEntry("status", "RUNNING").containsEntry("dispatch_owner", null)
                        .containsEntry("dispatch_lease_until", null);
                if (ingest) {
                    JsonNode end = marker.get(5, TimeUnit.SECONDS);
                    assertThat(end.path("turnId").asText()).isEqualTo(turn);
                    assertThat(end.path("throughSequence").asLong())
                            .isEqualTo(((Number) blocked.get("harness_last_event_id")).longValue());
                    assertThat(harnessStream.eventStreams()).isZero();
                } else {
                    assertThat(marker).isNotCompleted();
                    assertThat(harnessStream.eventStreams()).isPositive();
                }
                JsonNode events = api(replicaPort, "GET", route, null, null, 200).path("data");
                assertThat(events.valueStream().noneMatch(event -> event.path("terminal").asBoolean())).isTrue();
                assertThat(driverState().path("primaryRequests").asInt()).isEqualTo(1);
                assertThat(replica.isAlive()).isTrue();
                assertThat(store.failure()).isNull();
                return HostedGateTestSupport.comparablePublicEvents(events.valueStream().toList());
            } finally {
                jdbc.execute("DROP TRIGGER " + trigger);
            }
        }

        // 【補足】負荷計測。A と B に交互に書き込み・読み出しを割り当てたセッションを並列（6 本 × 2 波）で実行し、
        // CountDownLatch で一斉にスタートさせる。計測区間の Store リクエスト数と、MySQL のグローバル統計
        // （Innodb_row_lock_waits / time）の差分を取る。
        private void measureEventDelivery(boolean ingest) throws Exception {
            startP4(ingest, false);
            int replicaPort = reservePort();
            startReplica(replicaPort, ingest);
            store.backend(URI.create("http://127.0.0.1:" + replicaPort));
            try (var workers = Executors.newVirtualThreadPerTaskExecutor()) {
                // Warm both replicas and the Harness before recording server-wide DB counters.
                // サーバー全体のデータベースカウンターを記録する前に、両レプリカと Harness をウォームアップ
                // する。
                measureTurn(port, replicaPort, createLoadSession(port, "warm-a"));
                measureTurn(replicaPort, port, createLoadSession(replicaPort, "warm-b"));
                int concurrency = 6;
                int waves = 2;
                var firstTextMillis = new ArrayList<Long>();
                var requests = new LongAdder();
                var batches = new LongAdder();
                var measuring = new AtomicBoolean();
                store.fault(new HostedLifecycleRelay.Fault() {
                    @Override
                    public boolean before(HostedLifecycleRelay.Request request) {
                        if (measuring.get()) {
                            requests.increment();
                            if (request.path().endsWith("/events:ingest")) {
                                batches.increment();
                            }
                        }
                        return true;
                    }
                });
                int streams = harnessStream.eventStreams();
                long waits = 0;
                long waitMillis = 0;
                long measuredNanos = 0;
                for (int wave = 0; wave < waves; wave++) {
                    var go = new CountDownLatch(1);
                    var turns = new ArrayList<Future<Long>>();
                    for (int index = 0; index < concurrency; index++) {
                        int writer = index % 2 == 0 ? port : replicaPort;
                        int reader = index % 2 == 0 ? replicaPort : port;
                        String session = createLoadSession(writer, wave + "-" + index);
                        turns.add(workers.submit(() -> {
                            assertThat(go.await(30, TimeUnit.SECONDS)).isTrue();
                            return measureTurn(writer, reader, session);
                        }));
                    }
                    long waitsBefore = mysqlCounter("Innodb_row_lock_waits");
                    long waitMillisBefore = mysqlCounter("Innodb_row_lock_time");
                    measuring.set(true);
                    long started = System.nanoTime();
                    go.countDown();
                    for (Future<Long> turn : turns) {
                        firstTextMillis.add(turn.get(30, TimeUnit.SECONDS));
                    }
                    measuredNanos += System.nanoTime() - started;
                    measuring.set(false);
                    waits += mysqlCounter("Innodb_row_lock_waits") - waitsBefore;
                    waitMillis += mysqlCounter("Innodb_row_lock_time") - waitMillisBefore;
                }
                double seconds = measuredNanos / 1_000_000_000.0;
                int opened = harnessStream.eventStreams() - streams;
                assertThat(requests.sum()).isPositive();
                if (ingest) {
                    assertThat(batches.sum()).isPositive();
                    assertThat(opened).isZero();
                } else {
                    assertThat(batches.sum()).isZero();
                    assertThat(opened).isGreaterThanOrEqualTo(waves * concurrency);
                }
                assertThat(store.failure()).isNull();
                assertThat(harnessStream.faults()).isEmpty();
                var sorted = firstTextMillis.stream().sorted().toList();
                var metrics = new LinkedHashMap<String, Object>();
                metrics.put("mode", ingest ? "ingest" : "stream");
                metrics.put("concurrency", concurrency);
                metrics.put("turns", sorted.size());
                metrics.put("measuredSeconds", seconds);
                metrics.put("storeRequests", requests.sum());
                metrics.put("storeRequestsPerSecond", requests.sum() / seconds);
                metrics.put("ingestRequests", batches.sum());
                metrics.put("privateStreams", opened);
                metrics.put("rowLockWaits", waits);
                metrics.put("rowLockWaitMillis", waitMillis);
                metrics.put("firstTextP50Millis", sorted.get((int) Math.ceil(sorted.size() * .50) - 1));
                metrics.put("firstTextP95Millis", sorted.get((int) Math.ceil(sorted.size() * .95) - 1));
                metrics.put("firstTextSamplesMillis", sorted);
                System.out.println("P4_MATCHED_LOAD " + JSON.writeValueAsString(metrics));
            }
        }

        private long mysqlCounter(String name) {
            return jdbc.queryForObject("SHOW GLOBAL STATUS LIKE '" + name + "'", (row, index) -> row.getLong(2));
        }

        private String createLoadSession(int replica, String key) {
            return api(replica, "POST", "/v1/agents/sessions", "p4-measure-" + key, """
                    {"agent_id":"qwen-code","input":[]}
                    """, 202).path("id").asText();
        }

        // 【補足】writer レプリカにターンを投入し、reader レプリカの SSE で最初のテキスト到着までの時間を測る。
        // 出力は偽モデルが返す固定列 "L0|...|L7|" であることも確認する。
        private long measureTurn(int writer, int reader, String session) throws Exception {
            String route = "/v1/agents/sessions/" + session + "/events";
            long started = System.nanoTime();
            String turn = api(writer, "POST", route, "p4-measure-turn-" + session, """
                    {"type":"agent.session.input.message",
                     "input":[{"type":"input_text","text":"P4_MATCHED_LOAD"}]}
                    """, 202).path("turn_id").asText();
            var firstText = new AtomicLong();
            var events = publicSse(reader, route, 0, event -> {
                if ("item.output_text.delta".equals(event.path("type").asText())) {
                    firstText.compareAndSet(0, System.nanoTime() - started);
                }
                return event.path("terminal").asBoolean();
            });
            assertThat(events.getLast().path("type").asText()).isEqualTo("turn.completed");
            assertThat(events.getLast().path("turn_id").asText()).isEqualTo(turn);
            assertThat(events.stream().filter(event -> "item.output_text.delta".equals(event.path("type").asText()))
                    .map(event -> event.at("/data/text").asText()).collect(java.util.stream.Collectors.joining()))
                    .isEqualTo("L0|L1|L2|L3|L4|L5|L6|L7|");
            assertThat(firstText.get()).isPositive();
            return TimeUnit.NANOSECONDS.toMillis(firstText.get());
        }

        // 【補足】公開 SSE（Server-Sent Events）を読み、stop 条件を満たすフレームまでを返す。
        // SSE は "id:" / "event:" / "data:" 行の組で 1 イベントを表す。Last-Event-ID ヘッダーに cursor を渡すと
        // そのシーケンスより後から再開できる。id と JSON 内の sequence、event と type が一致することも検証する。
        private List<JsonNode> publicSse(int replica, String route, long cursor,
                Predicate<JsonNode> stop) throws Exception {
            var request = HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + replica + route))
                    .timeout(Duration.ofSeconds(20)).header("Accept", "text/event-stream")
                    .header("X-Qwen-Tenant-Id", tenant).header("X-Qwen-Actor-Id", "actor")
                    .header("Last-Event-ID", Long.toString(cursor)).build();
            var response = http.send(request, HttpResponse.BodyHandlers.ofLines());
            try (var lines = response.body()) {
                assertThat(response.statusCode()).isEqualTo(200);
                var frames = new ArrayList<JsonNode>();
                var iterator = lines.iterator();
                String id = "";
                String type = "";
                while (iterator.hasNext()) {
                    String line = iterator.next();
                    if (line.startsWith("id:")) {
                        id = line.substring(3).strip();
                    } else if (line.startsWith("event:")) {
                        type = line.substring(6).strip();
                    } else if (line.startsWith("data:")) {
                        JsonNode frame = JSON.readTree(line.substring(5));
                        assertThat(frame.path("sequence").asText()).isEqualTo(id);
                        assertThat(frame.path("type").asText()).isEqualTo(type);
                        frames.add(frame);
                        if (stop.test(frame)) {
                            return frames;
                        }
                    }
                }
                throw new AssertionError("Public SSE closed before reaching the expected event: " + frames);
            }
        }

        // 【補足】coordinatorRestartReattachesTheResidentTurnOnMySql の本体。手順:
        // 1. ドライバーと Spring を起動し、ターンを投入。最初のモデル出力チャンクが DB に永続化されるまで待つ。
        // 2. Spring を SIGKILL（終了コード 137 = 128 + 9）。Harness は生きたまま、モデル呼び出しは 1 回のまま。
        // 3. Spring を再起動し、新しいコーディネーターがターンを取り直し（dispatch_owner が変わる）、Harness を再ロードするのを待つ。
        // 4. ドライバーに /release でモデル応答の続きを流させ、ターンが COMPLETED、出力が "RESTART_OK"、終端 1 つであることを確認する。
        // 5. 続けて次のターン（FOLLOW_UP）も普通に完了することを確認する（再起動後もセッションが使える）。
        private void run() throws Exception {
            startDriver();
            startSpring();
            JsonNode created = api("POST", "/v1/agents/sessions", "create", """
                    {"agent_id":"qwen-code","input":[]}
                    """, 202);
            String session = created.path("id").asText();
            JsonNode admitted = api("POST", "/v1/agents/sessions/" + session + "/events", "primary", """
                    {"type":"agent.session.input.message",
                     "input":[{"type":"input_text","text":"COORDINATOR_ONLY"}]}
                    """, 202);
            String turn = admitted.path("turn_id").asText();
            await(() -> {
                JsonNode state = driverState();
                return state.path("firstChunk").asBoolean()
                        && state.path("primaryRequests").asInt() == 1;
            }, 30, "first model chunk");
            await(() -> jdbc.queryForObject("SELECT COUNT(*) FROM ma_public_event"
                            + " WHERE tenant_id = ? AND session_id = ? AND turn_id = ?"
                            + " AND event_type = 'item.output_text.delta'", Integer.class,
                    tenant, session, turn) == 1, 30, "first persisted delta");
            int loadResponsesBeforeRestart = driverState().path("loadResponses").asInt();
            String originalOwner = jdbc.queryForObject("SELECT dispatch_owner FROM ma_turn"
                    + " WHERE tenant_id = ? AND session_id = ? AND turn_id = ?", String.class,
                    tenant, session, turn);

            long killedPid = spring.pid();
            spring.destroyForcibly();
            assertThat(spring.waitFor(10, TimeUnit.SECONDS)).isTrue();
            assertThat(spring.exitValue()).isEqualTo(137);
            JsonNode during = driverState();
            assertThat(during.path("harnessAlive").asBoolean()).isTrue();
            assertThat(during.path("primaryRequests").asInt()).isEqualTo(1);
            assertThat(during.path("released").asBoolean()).isFalse();

            startSpring();
            await(() -> {
                String owner = jdbc.queryForObject("SELECT dispatch_owner FROM ma_turn"
                                + " WHERE tenant_id = ? AND session_id = ? AND turn_id = ?",
                        String.class, tenant, session, turn);
                return owner != null && !owner.equals(originalOwner);
            }, 30, "replacement coordinator claim");
            await(() -> driverState().path("loadResponses").asInt() > loadResponsesBeforeRestart,
                    30, "replacement coordinator Harness load");
            control("POST", "/release");
            await(() -> "COMPLETED".equals(jdbc.queryForObject("SELECT status FROM ma_turn"
                            + " WHERE tenant_id = ? AND session_id = ? AND turn_id = ?",
                    String.class, tenant, session, turn)), 45, "recovered Turn completion");
            assertThat(api("GET", "/v1/agents/sessions/" + session + "/turns/" + turn,
                    null, null, 200).path("status").asText()).isEqualTo("completed");
            await(() -> itemsWhenProjected(session)
                    .map(node -> node.toString().contains("RESTART_OK")).orElse(false), 15,
                    "materialized recovered output");

            JsonNode state = driverState();
            assertThat(state.path("primaryRequests").asInt()).isEqualTo(1);
            assertThat(state.path("harnessAlive").asBoolean()).isTrue();
            List<String> deltas = jdbc.queryForList("SELECT data_json FROM ma_public_event"
                            + " WHERE tenant_id = ? AND session_id = ? AND turn_id = ?"
                            + " AND event_type = 'item.output_text.delta' ORDER BY sequence_id",
                    String.class, tenant, session, turn);
            String output = deltas.stream().map(value -> {
                try {
                    return JSON.readTree(value).path("text").asText();
                } catch (Exception error) {
                    throw new IllegalStateException(error);
                }
            }).reduce("", String::concat);
            assertThat(output).isEqualTo("RESTART_OK");
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_public_event"
                            + " WHERE tenant_id = ? AND session_id = ? AND turn_id = ?"
                            + " AND event_type IN ('turn.completed','turn.failed','turn.cancelled')",
                    Integer.class, tenant, session, turn)).isEqualTo(1);
            assertThat(api("GET", "/v1/agents/sessions/" + session + "/events", null,
                    null, 200).path("data").toString()).contains("RESTART_").contains("OK")
                    .contains("turn.completed");

            JsonNode followup = api("POST", "/v1/agents/sessions/" + session + "/events", "follow-up", """
                    {"type":"agent.session.input.message",
                     "input":[{"type":"input_text","text":"FOLLOW_UP"}]}
                    """, 202);
            String followupTurn = followup.path("turn_id").asText();
            await(() -> "COMPLETED".equals(jdbc.queryForObject("SELECT status FROM ma_turn"
                            + " WHERE tenant_id = ? AND session_id = ? AND turn_id = ?",
                    String.class, tenant, session, followupTurn)), 30, "following Turn completion");
            await(() -> itemsWhenProjected(session)
                    .map(node -> node.toString().contains("FOLLOW_UP_OK")).orElse(false), 15,
                    "materialized following output");
            state = driverState();
            assertThat(state.path("primaryRequests").asInt()).isEqualTo(1);
            assertThat(state.path("followupRequests").asInt()).isEqualTo(1);
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_turn WHERE tenant_id = ?"
                            + " AND session_id = ? AND status = 'COMPLETED'", Integer.class,
                    tenant, session)).isEqualTo(2);
            System.out.printf("ISSUE13327 coordinatorPid=%d replacementPid=%d session=%s turn=%s"
                            + " primaryModelRequests=1 output=%s terminal=1 followup=COMPLETED%n",
                    killedPid, spring.pid(), session, turn, output);
        }

        private void startDriver() throws Exception {
            startDriver(false);
        }

        // 【補足】Node 側の hosted-coordinator-restart-driver.ts を tsx で起動し、ready ファイルが出来るまで待つ。
        // ready には Harness の URL や制御用 URL（controlUrl）が書かれており、以降 driverReady から参照する。
        private void startDriver(boolean retract) throws Exception {
            Path config = root.resolve("coordinator-driver.json");
            Path ready = root.resolve("coordinator-driver-ready.json");
            JSON.writeValue(config.toFile(), Map.of("readyPath", ready.toString(), "retractFirstAttempt", retract,
                    "recoverHarness", recoverHarness));
            Path log = root.resolve("coordinator-driver.log");
            driver = new ProcessBuilder(node, "--import", "tsx",
                    "integration-tests/helpers/hosted-coordinator-restart-driver.ts", config.toString())
                    .directory(cli.getParent().getParent().toFile()).redirectErrorStream(true)
                    .redirectOutput(log.toFile()).start();
            processes.add(driver.toHandle());
            await(() -> Files.exists(ready) || !driver.isAlive(), 30, "coordinator driver readiness");
            assertThat(driver.isAlive()).as("Driver failed: %s", Files.readString(log)).isTrue();
            driverReady = (ObjectNode) JSON.readTree(Files.readString(ready));
        }

        private void startSpring() throws Exception {
            spring = startSpring(root, port, driverReady.path("harnessUrl").asText(), null, false, "100ms");
        }

        // 【補足】HostedProcessCrashFixtureMain を別 JVM（同じクラスパス）で coordinator-only として起動する。
        // MySQL 接続情報と各種設定は環境変数 FG6C_* で渡す。ready.json が書かれるまで最大 90 秒待ち、
        // そこに書かれた storeUrl が指定ポートと一致することを確認する。
        private Process startSpring(Path directory, int serverPort, String harnessUrl, URI store, boolean ingest, String scanDelay)
                throws Exception {
            Path readiness = directory.resolve("ready.json");
            Files.deleteIfExists(readiness);
            String classpath = System.getProperty("surefire.test.class.path", System.getProperty("java.class.path"));
            Path log = root.resolve("coordinator-spring-" + ++boots + ".log");
            ProcessBuilder builder = new ProcessBuilder(Path.of(System.getProperty("java.home"), "bin", "java").toString(),
                    "-cp", classpath, HostedProcessCrashFixtureMain.class.getName(), directory.toString(), node,
                    cli.toString(), tenant, "coordinator-only", Integer.toString(serverPort),
                    harnessUrl).redirectErrorStream(true).redirectOutput(log.toFile());
            builder.environment().put("FG6C_MYSQL_URL", required("mysql.url"));
            builder.environment().put("FG6C_MYSQL_USER", required("mysql.user"));
            builder.environment().put("FG6C_MYSQL_PASSWORD", System.getProperty("mysql.password", ""));
            if (store != null) {
                builder.environment().put("FG6C_STORE_URL", store.toString());
                builder.environment().put("FG6C_EVENT_INGEST", Boolean.toString(ingest));
                builder.environment().put("FG6C_HARNESS_RECOVERY", Boolean.toString(recoverHarness));
                builder.environment().put("FG6C_SCAN_DELAY", scanDelay);
            }
            Process process = builder.start();
            processes.add(process.toHandle());
            await(() -> Files.exists(readiness) || !process.isAlive(), 90, "coordinator Spring readiness");
            assertThat(process.isAlive()).as("Spring failed: %s", Files.readString(log)).isTrue();
            assertThat(JSON.readTree(Files.readString(readiness)).path("storeUrl").asText())
                    .isEqualTo("http://127.0.0.1:" + serverPort);
            return process;
        }

        private JsonNode api(String method, String route, String idempotencyKey,
                String body, int expected) {
            return api(port, method, route, idempotencyKey, body, expected);
        }

        // 【補足】公開 API を呼ぶヘルパー。テナント・アクター ID ヘッダーと、必要なら Idempotency-Key（冪等キー）を付け、
        // 期待するステータスコードでなければ失敗させる。
        private JsonNode api(int serverPort, String method, String route, String idempotencyKey,
                String body, int expected) {
            try {
                HttpRequest.Builder request = HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + serverPort + route))
                        .timeout(java.time.Duration.ofSeconds(10))
                        .header("X-Qwen-Tenant-Id", tenant).header("X-Qwen-Actor-Id", "actor")
                        .header("Accept", "application/json")
                        .method(method, body == null ? HttpRequest.BodyPublishers.noBody()
                                : HttpRequest.BodyPublishers.ofString(body));
                if (body != null) {
                    request.header("Content-Type", "application/json");
                }
                if (idempotencyKey != null) {
                    request.header("Idempotency-Key", idempotencyKey);
                }
                HttpResponse<String> response = http.send(request.build(), HttpResponse.BodyHandlers.ofString());
                assertThat(response.statusCode()).as("%s %s: %s", method, route, response.body())
                        .isEqualTo(expected);
                return JSON.readTree(response.body());
            } catch (Exception error) {
                throw new IllegalStateException(error);
            }
        }

        // The public reader answers 503 message_projection_pending while
        // projection catches up, and its contract calls that retryable (#15909):
        // a projection lagging behind committed events must be retried, not
        // exported as history. Return empty for that one response so the caller's
        // await() loop polls again, instead of unwinding on the first lagging read
        // taken right after the coordinator restart.
        // 射影の追従中に公開の読み取り側が返す 503 message_projection_pending は、契約に従い再試行できる
        // （#15909）。コミット済みイベントに遅れた射影を履歴としてエクスポートせず、その応答だけ空を返し
        // て呼び出し元の await() に再度ポーリングさせる。コーディネーター再起動直後の最初の読み取りが
        // 遅れただけで処理を打ち切らない。
        private java.util.Optional<JsonNode> itemsWhenProjected(String session) {
            try {
                HttpRequest request = HttpRequest.newBuilder(URI.create(
                                "http://127.0.0.1:" + port + "/v1/agents/sessions/" + session
                                        + "/items?limit=100"))
                        .timeout(java.time.Duration.ofSeconds(10))
                        .header("X-Qwen-Tenant-Id", tenant).header("X-Qwen-Actor-Id", "actor")
                        .header("Accept", "application/json")
                        .GET().build();
                HttpResponse<String> response = http.send(request, HttpResponse.BodyHandlers.ofString());
                if (response.statusCode() == 503
                        && response.body().contains("message_projection_pending")) {
                    return java.util.Optional.empty();
                }
                assertThat(response.statusCode()).as("GET /items: %s", response.body()).isEqualTo(200);
                return java.util.Optional.of(JSON.readTree(response.body()));
            } catch (Exception error) {
                throw new IllegalStateException(error);
            }
        }

        private JsonNode driverState() {
            return control("GET", "/state");
        }

        // 【補足】Node ドライバーの制御エンドポイント（/state, /release, /replace-harness, /stop など）を呼ぶ。
        private JsonNode control(String method, String route) {
            try {
                HttpRequest request = HttpRequest.newBuilder(URI.create(driverReady.path("controlUrl").asText() + route))
                        .timeout(java.time.Duration.ofSeconds(30))
                        .method(method, HttpRequest.BodyPublishers.noBody()).build();
                HttpResponse<String> response = http.send(request, HttpResponse.BodyHandlers.ofString());
                assertThat(response.statusCode()).as("driver %s %s: %s", method, route, response.body())
                        .isEqualTo(200);
                return JSON.readTree(response.body());
            } catch (Exception error) {
                throw new IllegalStateException(error);
            }
        }

        @Override
        public void close() throws Exception {
            if (store != null) {
                store.close();
            }
            if (harnessStream != null) {
                harnessStream.close();
            }
            if (driver != null && driver.isAlive()) {
                processes.addAll(driver.descendants().toList());
                if (driverReady == null) {
                    driver.destroyForcibly();
                } else {
                    try {
                        control("POST", "/stop");
                        if (!driver.waitFor(10, TimeUnit.SECONDS)) {
                            driver.destroyForcibly();
                        }
                    } catch (RuntimeException ignored) {
                        driver.destroyForcibly();
                    }
                }
            }
            if (spring != null) {
                processes.addAll(spring.descendants().toList());
            }
            processes.forEach(ProcessHandle::destroyForcibly);
            for (ProcessHandle process : processes) {
                HostedProcessLiveness.awaitStopped(process, Duration.ofSeconds(10), "process cleanup");
            }
        }
    }

    // 【補足】CASES の各障害シナリオ用の環境。Spring（＋ recovery-settlement では常駐 Broker サイドカー）を
    // 別プロセスで起動し、Java 側に制御用 HTTP サーバー（controller）を立てて Node ドライバー
    // （hosted-process-crash-driver.ts）に渡す。ドライバーはツール実行の途中で controller の /<fault> を呼び、
    // Java 側がそのタイミングで実際にプロセスを kill / stop する（control() 参照）。
    private final class Fixture implements AutoCloseable {
        private final JdbcTemplate jdbc;
        private final String fault;
        private final Path root;
        private final Path cli = Path.of(required("qwen.cli.entry")).toAbsolutePath().normalize();
        private final String node = required("node.executable");
        private final String tenant = UUID.randomUUID().toString();
        private final Set<ProcessHandle> processes = new LinkedHashSet<>();
        private final AtomicReference<Throwable> controlFailure = new AtomicReference<>();
        private Process spring;
        private Process driver;
        private ObjectNode ready;
        private HttpServer controller;
        private int boots;
        private int injections;
        private Map<String, Object> originalOwner;
        private Map<String, Object> originalMember;
        private final int springPort;
        private final int harnessProxyPort;
        private final int brokerPort;
        private Process brokerSidecar;
        private ProcessHandle residentWorker;

        private Fixture(JdbcTemplate jdbc, String fault) throws Exception {
            this.jdbc = jdbc;
            this.fault = fault;
            root = Files.createDirectory(temporary.resolve(fault)).toRealPath();
            Files.createDirectory(root.resolve("runtime"));
            Files.createDirectories(root.resolve("workspace/child"));
            // Keep initialized-root mtime distinct from birth time without relying on sleeps.
            // sleep に頼らず、初期化済みルートの更新時刻と作成時刻を区別できるようにする。
            Files.setLastModifiedTime(root.resolve("workspace"), FileTime.fromMillis(1));
            springPort = reservePort();
            harnessProxyPort = reservePort();
            brokerPort = reservePort();
            if (fault.equals("recovery-settlement")) {
                Files.setPosixFilePermissions(root.resolve("runtime"),
                        java.nio.file.attribute.PosixFilePermissions.fromString("rwx------"));
                Files.createDirectory(root.resolve("coordinator-runtime"),
                        java.nio.file.attribute.PosixFilePermissions.asFileAttribute(
                                java.nio.file.attribute.PosixFilePermissions.fromString("rwx------")));
            }
            assertThat(cli).isRegularFile();
        }

        // 【補足】シナリオの実行。手順:
        // 1. （recovery-settlement なら常駐 Broker を先に起動し）Spring を起動、ワークスペースのストレージを登録する。
        // 2. 制御サーバーを起動して URL を driver.json に書き、ドライバーを実行して終了（最大 150 秒）を待つ。
        // 3. ドライバーの出力に HOSTED_PROCESS_CRASH_OK があり、障害注入回数・Spring 起動回数が期待どおりか確認する。
        // 4. 結果ファイル（driver.json.results）と DB の実行記録・ジャーナルを突き合わせる（assertLedger など）。
        private void run() throws Exception {
            if (fault.equals("recovery-settlement")) {
                startBrokerSidecar();
            }
            startSpring();
            if (List.of("Linux", "Mac OS X").contains(System.getProperty("os.name"))) {
                WorkspaceTestStorage.prepareNativeRoot(root.resolve("workspace"));
                var storageRegistrationProperties = new com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties();
                storageRegistrationProperties.getRuntimeBroker().setVerifiedWorkspaceRecoveryEnabled(true);
                storageRegistrationProperties.getRuntimeBroker().setWorkspaceMounts(List.of(
                        new com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties.RuntimeBroker.WorkspaceMount(
                                tenant, "storage", root.resolve("workspace").toString())));
                new com.alibaba.qwen.code.managedagent.persistence.WorkspaceStorageGuard(jdbc,
                        new org.springframework.jdbc.datasource.DataSourceTransactionManager(jdbc.getDataSource()), storageRegistrationProperties, new com.alibaba.qwen.code.runtimebroker.provisioning.NativeStorageIdentityReader())
                        .register(tenant, "storage", UUID.randomUUID().toString());
            }
            // 【補足】ドライバーからの障害注入要求を受ける制御サーバー。ハンドラ内の例外は controlFailure に保存し、
            // 最後にテストスレッドで検査する（HTTP ハンドラのスレッドで投げてもテストは失敗しないため）。
            controller = HttpServer.create(new java.net.InetSocketAddress("127.0.0.1", 0), 0);
            controller.createContext("/", exchange -> {
                try {
                    assertThat(exchange.getRequestMethod()).isEqualTo("POST");
                    byte[] response = JSON.writeValueAsBytes(control(exchange.getRequestURI().getPath()));
                    exchange.sendResponseHeaders(200, response.length);
                    exchange.getResponseBody().write(response);
                } catch (Throwable error) {
                    controlFailure.compareAndSet(null, error);
                    byte[] response = error.toString().getBytes(StandardCharsets.UTF_8);
                    exchange.sendResponseHeaders(500, response.length);
                    exchange.getResponseBody().write(response);
                } finally {
                    exchange.close();
                }
            });
            controller.start();
            Path config = root.resolve("driver.json");
            ready.put("controlUrl", "http://127.0.0.1:" + controller.getAddress().getPort());
            if (fault.equals("recovery-settlement")) {
                ready.put("harnessProxyPort", harnessProxyPort);
            }
            JSON.writeValue(config.toFile(), ready);
            Path log = root.resolve("driver.log");
            driver = new ProcessBuilder(node, "--import", "tsx",
                    "integration-tests/helpers/hosted-process-crash-driver.ts", config.toString())
                    .directory(cli.getParent().getParent().toFile()).redirectErrorStream(true)
                    .redirectOutput(log.toFile()).start();
            processes.add(driver.toHandle());
            assertThat(driver.waitFor(150, TimeUnit.SECONDS)).as("%s driver timeout: %s", fault, Files.readString(log)).isTrue();
            assertThat(controlFailure.get()).as("%s process controller", fault).isNull();
            assertThat(driver.exitValue()).as("%s driver output: %s", fault, Files.readString(log)).isZero();
            System.out.println(Files.readString(log));
            assertThat(Files.readString(log)).contains("HOSTED_PROCESS_CRASH_OK");
            assertThat(injections).isEqualTo(fault.startsWith("harness-") ? 0 : 1);
            assertThat(boots).isEqualTo(List.of("spring-kill", "recovery-settlement").contains(fault) ? 2 : 1);
            JsonNode report = JSON.readTree(Files.readString(Path.of(config + ".results")));
            if (fault.equals("recovery-settlement")) {
                assertResidentExecution();
                var finalExecutions = executions();
                assertThat(finalExecutions).hasSize(1);
                var originalExecution = finalExecutions.getFirst();
                assertThat(originalExecution.get("execution_call_id")).isEqualTo(report.path("executionCallId").asText());
                assertThat(originalExecution.get("idempotency_key")).isEqualTo(report.path("idempotencyKey").asText());
                assertThat(originalExecution.get("runtime_session_id")).isEqualTo(report.path("promptId").asText());
                assertThat(originalExecution.get("turn_id")).isEqualTo(report.path("promptId").asText());
                assertThat(((Number) originalExecution.get("dispatch_generation")).longValue()).isEqualTo(1);
                assertThat(report.path("modelCalls").asInt()).isEqualTo(2);
                assertThat(report.path("promptSubmissions").asInt()).isEqualTo(2);
                assertThat(report.path("cancelAdmissions").asInt()).isGreaterThanOrEqualTo(2);
                assertThat(report.path("continuationsAfterFailure").asInt()).isZero();
                assertThat(report.path("lateCancelReplays").asInt()).isEqualTo(1);
                assertThat(jdbc.queryForList("SELECT status FROM ma_turn WHERE tenant_id=?"
                        + " AND session_id=? ORDER BY gmt_create", String.class,
                        tenant, ready.path("sessionId").asText())).containsExactly("CANCELLED", "COMPLETED");
                assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_public_event WHERE tenant_id=?"
                        + " AND session_id=? AND event_type IN ('turn.cancelled', 'turn.completed')"
                        + " AND source_key IS NOT NULL", Integer.class,
                        tenant, ready.path("sessionId").asText())).isEqualTo(2);
            } else {
                assertLedger(report);
            }
        }

        // 【補足】障害シナリオ用 Spring を別 JVM で起動する（ポートは springPort / harnessProxyPort / brokerPort）。
        // 再起動時は ready.json の sessionId が前回と同じ（同じセッションを引き継いでいる）ことを確認する。
        private void startSpring() throws Exception {
            Path readiness = root.resolve("ready.json");
            Files.deleteIfExists(readiness);
            String classpath = System.getProperty("surefire.test.class.path", System.getProperty("java.class.path"));
            Path log = root.resolve("spring-" + ++boots + ".log");
            var command = new ArrayList<>(List.of(Path.of(System.getProperty("java.home"), "bin", "java").toString(),
                    "-cp", classpath, HostedProcessCrashFixtureMain.class.getName(), root.toString(), node,
                    cli.toString(), tenant, fault));
            command.addAll(List.of(Integer.toString(springPort), Integer.toString(harnessProxyPort),
                    Integer.toString(brokerPort)));
            ProcessBuilder builder = new ProcessBuilder(command).redirectErrorStream(true).redirectOutput(log.toFile());
            builder.environment().put("FG6C_MYSQL_URL", required("mysql.url"));
            builder.environment().put("FG6C_MYSQL_USER", required("mysql.user"));
            builder.environment().put("FG6C_MYSQL_PASSWORD", System.getProperty("mysql.password", ""));
            spring = builder.start();
            processes.add(spring.toHandle());
            await(() -> Files.exists(readiness) || !spring.isAlive(), 90, "Spring readiness");
            assertThat(spring.isAlive()).as("Spring failed: %s", Files.readString(log)).isTrue();
            ObjectNode next = (ObjectNode) JSON.readTree(Files.readString(readiness));
            if (ready != null) {
                assertThat(next.path("sessionId")).isEqualTo(ready.path("sessionId"));
            }
            ready = next;
        }

        // 【補足】recovery-settlement 用に、Runtime Broker だけを持つ Spring を独立プロセスで起動する。
        // コーディネーターを再起動しても、ワーカーを所有する Broker は生き続ける構成を再現するため。
        private void startBrokerSidecar() throws Exception {
            Path log = root.resolve("broker-sidecar.log");
            String classpath = System.getProperty("surefire.test.class.path", System.getProperty("java.class.path"));
            var builder = new ProcessBuilder(Path.of(System.getProperty("java.home"), "bin", "java").toString(),
                    "-cp", classpath, HostedProcessCrashFixtureMain.class.getName(), root.toString(), node,
                    cli.toString(), tenant, "recovery-broker", "0", Integer.toString(harnessProxyPort),
                    Integer.toString(brokerPort)).redirectErrorStream(true).redirectOutput(log.toFile());
            builder.environment().put("FG6C_MYSQL_URL", required("mysql.url"));
            builder.environment().put("FG6C_MYSQL_USER", required("mysql.user"));
            builder.environment().put("FG6C_MYSQL_PASSWORD", System.getProperty("mysql.password", ""));
            brokerSidecar = builder.start();
            processes.add(brokerSidecar.toHandle());
            Path readiness = root.resolve("broker-ready.json");
            await(() -> Files.exists(readiness) || !brokerSidecar.isAlive(), 90, "resident Broker readiness");
            assertThat(brokerSidecar.isAlive()).as("Broker failed: %s", Files.readString(log)).isTrue();
            assertThat(JSON.readTree(Files.readString(readiness)).path("brokerUrl").asText())
                    .isEqualTo("http://127.0.0.1:" + brokerPort);
        }

        // 【補足】常駐 Broker が生きていて、ワーカーを所有しているのは Broker（コーディネーターではない）であり、
        // そのワーカーが最初と同じ PID のまま動いていることを確認する。
        private void assertResidentExecution() {
            assertThat(brokerSidecar.isAlive()).as("resident Broker survived coordinator restart").isTrue();
            assertThat(spring.children().toList()).as("coordinator must not provision a worker").isEmpty();
            var workers = brokerSidecar.children().filter(process -> Arrays.asList(
                    process.info().arguments().orElse(new String[0])).contains("managed-runtime-worker")).toList();
            assertThat(workers).as("the resident Broker owns the original worker").hasSize(1);
            if (residentWorker == null) {
                residentWorker = workers.getFirst();
            }
            assertThat(workers.getFirst().pid()).isEqualTo(residentWorker.pid());
            assertThat(HostedProcessLiveness.running(residentWorker)).isTrue();
        }

        // 【補足】ドライバーからの制御要求の処理。route ごとの動作:
        // - /recovery-pending : 復旧待ち（RUNNING かつ RUNTIME_RECOVERY_BLOCKED）の状態を検査して返す
        // - /evidence         : 現在の実行記録の状態を返し、初回なら所有者情報を記録する
        // - /<fault>          : ちょうど 1 回だけ障害を注入する。実行中（EXECUTING）・ディスパッチ 1 回・所有者不変を確認後、
        //     recovery-settlement → Spring を SIGKILL して再起動（常駐 Broker とワーカーは生存）
        //     spring-kill        → Spring を SIGKILL、ワーカーは生存。8 秒待って Harness の書き込みリースを切らせてから再起動し、
        //                           再起動後に代わりのワーカーを起動しないことを確認
        //     worker-kill        → ワーカーを SIGKILL
        //     worker-stop        → kill -STOP でワーカーを一時停止（応答しないが生きている状態）
        private Map<String, Object> control(String route) throws Exception {
            if (route.equals("/recovery-pending")) {
                assertResidentExecution();
                var turn = jdbc.queryForMap("SELECT status, error_code FROM ma_turn WHERE tenant_id=?"
                        + " AND session_id=?", tenant, ready.path("sessionId").asText());
                assertThat(turn.get("status")).isEqualTo("RUNNING");
                assertThat(turn.get("error_code")).isEqualTo(AgentStateStore.RUNTIME_RECOVERY_BLOCKED);
                var execution = executions();
                assertThat(execution).hasSize(1);
                assertThat(execution.getFirst().get("execution_state")).isIn("EXECUTING", "CANCEL_REQUESTED");
                assertThat(((Number) execution.getFirst().get("dispatch_generation")).longValue()).isEqualTo(1);
                assertOwner(execution.getFirst());
                return turn;
            }
            if (route.equals("/evidence")) {
                var rows = executions();
                if (rows.isEmpty()) {
                    return Map.of();
                }
                assertThat(rows).hasSize(1);
                var row = rows.getFirst();
                captureOwner(row);
                var evidence = new LinkedHashMap<String, Object>();
                evidence.put("executionState", row.get("execution_state"));
                evidence.put("executionStatus", row.get("execution_status"));
                evidence.put("dispatchGeneration", row.get("dispatch_generation"));
                return evidence;
            }
            assertThat(route).isEqualTo("/" + fault);
            assertThat(injections++).isZero();
            var execution = executions();
            assertThat(execution).hasSize(1);
            if (fault.equals("recovery-settlement")) {
                assertThat(execution.getFirst().get("execution_state")).isIn("EXECUTING", "CANCEL_REQUESTED");
            } else {
                assertThat(execution.getFirst().get("execution_state")).isEqualTo("EXECUTING");
            }
            assertThat(((Number) execution.getFirst().get("dispatch_generation")).longValue()).isEqualTo(1);
            assertOwner(execution.getFirst());
            if (route.equals("/recovery-settlement")) {
                control("/recovery-pending");
                processes.addAll(spring.descendants().toList());
                long pid = spring.pid();
                spring.destroyForcibly();
                assertThat(spring.waitFor(10, TimeUnit.SECONDS)).isTrue();
                assertThat(spring.exitValue()).isEqualTo(137);
                startSpring();
                assertResidentExecution();
                return Map.of("pid", pid, "newPid", spring.pid(), "signal", "SIGKILL",
                        "brokerPid", brokerSidecar.pid(), "workerPid", residentWorker.pid());
            }
            List<ProcessHandle> workers = spring.children().filter(process -> Arrays.asList(
                    process.info().arguments().orElse(new String[0])).contains("managed-runtime-worker")).toList();
            assertThat(workers).as("one actual worker owned by Spring").hasSize(1);
            ProcessHandle worker = workers.getFirst();
            processes.addAll(spring.descendants().toList());
            if (route.equals("/spring-kill")) {
                long pid = spring.pid();
                spring.destroyForcibly();
                assertThat(spring.waitFor(10, TimeUnit.SECONDS)).isTrue();
                assertThat(spring.exitValue()).isEqualTo(137);
                assertThat(HostedProcessLiveness.running(worker)).as("Spring SIGKILL leaves the real worker alive").isTrue();
                // Keep the Store down beyond the Harness's five-second writer lease.
                // Harness の書き込みリースの 5 秒を超えるまで Store を停止したままにする。
                Thread.sleep(8_000);
                startSpring();
                assertThat(spring.children().toList()).as("restart must not spawn a replacement worker").isEmpty();
                return Map.of("pid", pid, "newPid", spring.pid(), "signal", "SIGKILL",
                        "storeUrl", ready.path("storeUrl").asText(), "brokerUrl", ready.path("brokerUrl").asText());
            }
            if (route.equals("/worker-kill")) {
                assertThat(worker.destroyForcibly()).isTrue();
                HostedProcessLiveness.awaitStopped(worker, Duration.ofSeconds(10), "worker SIGKILL");
                return Map.of("pid", worker.pid(), "signal", "SIGKILL");
            }
            assertThat(route).isEqualTo("/worker-stop");
            Process signal = new ProcessBuilder("kill", "-STOP", Long.toString(worker.pid())).start();
            assertThat(signal.waitFor(5, TimeUnit.SECONDS)).isTrue();
            assertThat(signal.exitValue()).isZero();
            await(() -> stopped(worker), 5, "worker SIGSTOP");
            return Map.of("pid", worker.pid(), "signal", "SIGSTOP");
        }

        // 【補足】このセッションのツール実行行（ma_tool_execution）を取得する。
        private List<Map<String, Object>> executions() {
            return jdbc.queryForList("SELECT " + ManagedSchemaProjection.TOOL_EXECUTION.columns() + " FROM ma_tool_execution WHERE harness_session_id = ?",
                    ready.path("sessionId").asText());
        }

        // 【補足】ワークスペースのストレージの物理所有者行（ma_storage_owner）を取得する。
        private Map<String, Object> owner() throws Exception {
            return jdbc.queryForMap("SELECT " + ManagedSchemaProjection.STORAGE_OWNER.columns("o") + " FROM ma_storage_owner o JOIN ma_storage s ON s.physical_id = o.physical_id WHERE s.tenant_id = ? AND s.storage_id = ?",
                    tenant, "storage");
        }

        private void captureOwner(Map<String, Object> execution) throws Exception {
            if (originalOwner == null) {
                originalOwner = owner();
            }
            assertOwner(execution);
        }

        // 【補足】障害の前後でストレージ所有者が変わっていないことを確認する。2 つの形がある:
        // - holder_id が null（共有ワークスペース方式）: 所有者行は空で、代わりに ma_runtime_session の実行メンバーが
        //   1 件だけあり、その主要列が最初と同一。さらに binding / session / storage の整合を 1 本の JOIN で確認する。
        // - holder_id あり（外部ワークスペース保持者方式）: 所有者行が実行記録の binding・世代・ランタイムセッションと一致し、
        //   holder_id がそれらから導出される参照値に等しい。
        private void assertOwner(Map<String, Object> execution) throws Exception {
            var owner = owner();
            assertThat(originalOwner).as("owner captured before crash").isNotNull();
            assertThat(owner).isEqualTo(originalOwner);
            if (owner.get("holder_id") == null) {
                assertThat(owner.get("holder_id")).isNull();
                assertThat(owner.get("binding_id")).isNull();
                assertThat(owner.get("runtime_generation")).isNull();
                assertThat(owner.get("runtime_session_id")).isNull();
                assertThat(owner.get("maintenance_id")).isNull();
                assertThat(owner.get("storage_kind")).isEqualTo("LOCAL");
                assertThat(owner.get("mount_state")).isEqualTo("READY");
                assertThat(((Number) owner.get("mount_revision")).longValue()).isPositive();
                assertThat(owner.get("mount_root")).isEqualTo(root.resolve("workspace").toString());
                var members = jdbc.queryForList("SELECT " + ManagedSchemaProjection.RUNTIME_SESSION.columns()
                        + " FROM ma_runtime_session WHERE execution_storage_id=?", owner.get("physical_id"));
                assertThat(members).as("the original shared Workspace execution member").hasSize(1);
                var member = members.getFirst();
                if (originalMember == null) {
                    originalMember = new LinkedHashMap<>(member);
                }
                for (String key : List.of("scope_id", "tenant_id", "workspace_id", "workspace_generation",
                        "canonical_cwd", "capability_digest", "isolation_class", "harness_session_id",
                        "runtime_session_id", "binding_id", "runtime_generation", "execution_storage_id")) {
                    assertThat(member.get(key)).as("original Workspace member %s", key).isEqualTo(originalMember.get(key));
                }
                assertThat(member).containsEntry("tenant_id", tenant)
                        .containsEntry("harness_session_id", ready.path("sessionId").asText())
                        .containsEntry("workspace_id", "workspace").containsEntry("isolation_class", "session")
                        .containsEntry("capability_digest", WorkspaceExecutionProfile.CAPABILITY_DIGEST)
                        .containsEntry("canonical_cwd", owner.get("mount_root"))
                        .containsEntry("runtime_session_id", execution.get("runtime_session_id"))
                        .containsEntry("binding_id", execution.get("binding_id"))
                        .containsEntry("runtime_generation", execution.get("runtime_generation"))
                        .containsEntry("session_state", "READY").containsEntry("is_rewind_pending", false);
                assertThat(((Number) member.get("runtime_generation")).longValue()).isEqualTo(1);
                assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_runtime_binding b"
                        + " JOIN ma_runtime_session rs ON rs.binding_id=b.binding_id AND rs.runtime_generation=b.runtime_generation"
                        + " JOIN ma_session s ON s.tenant_id=rs.tenant_id AND s.session_id=rs.harness_session_id"
                        + " JOIN ma_storage st ON st.tenant_id=s.tenant_id AND st.storage_id=s.workspace_storage_id"
                        + " WHERE rs.scope_id=? AND rs.runtime_session_id=? AND b.scope_id=rs.scope_id"
                        + " AND b.tenant_id=rs.tenant_id AND b.workspace_id=rs.workspace_id AND b.workspace_generation=rs.workspace_generation"
                        + " AND b.canonical_cwd=rs.canonical_cwd AND b.capability_digest=rs.capability_digest AND b.isolation_class=rs.isolation_class"
                        + " AND b.provisioner_kind='local-process' AND b.binding_state='READY' AND b.is_drain_requested=FALSE"
                        + " AND s.workspace_id=b.workspace_id AND s.workspace_generation=b.workspace_generation AND s.workspace_storage_id=b.storage_id"
                        + " AND st.physical_id=rs.execution_storage_id AND st.registration_state='REGISTERED' AND st.storage_kind='LOCAL'"
                        + " AND st.registration_revision>0 AND s.workspace_config_ref=? AND s.workspace_policy_ref=? AND s.context_config_ref=?",
                        Integer.class, member.get("scope_id"), member.get("runtime_session_id"),
                        WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF,
                        WorkspaceExecutionProfile.CONTEXT_CONFIG_REF)).isEqualTo(1);
                return;
            }
            assertThat(owner.get("binding_id")).isEqualTo(execution.get("binding_id"));
            assertThat(owner.get("runtime_generation")).isEqualTo(execution.get("runtime_generation"));
            assertThat(owner.get("runtime_session_id")).isEqualTo(execution.get("runtime_session_id"));
            assertThat(owner.get("holder_id")).isEqualTo(ManagedIdentityRefs.ref(
                    ManagedIdentityRefs.HOLDER_REF_BYTES, "external-workspace-holder/1",
                    execution.get("binding_id").toString(),
                    execution.get("runtime_generation").toString(),
                    execution.get("runtime_session_id").toString()));
        }

        // 【補足】障害後の「台帳（ledger）」の検証。シナリオごとの期待状態:
        // - harness-prepare : PREPARED、ディスパッチ 0 回、proof.txt = "x"（ツール未実行）
        // - harness-start / result / unknown : SETTLED・success、proof.txt = "xx"（ちょうど 1 回実行）
        // - spring-kill : EXECUTING のまま、worker-kill / worker-stop : UNKNOWN（結果不明として再実行しない）
        // いずれもモデル呼び出しは 1 回、実行行は 1 件、親ディレクトリに proof.txt が漏れていないことを確認する。
        private void assertLedger(JsonNode report) throws Exception {
            assertThat(report.path("fault").asText()).isEqualTo(fault);
            assertThat(report.path("modelCalls").asInt()).isEqualTo(1);
            assertThat(report.path("signalEvidence").isArray()).isTrue();
            assertThat(report.path("signalEvidence").size()).isEqualTo(fault.startsWith("harness-") ? 1 : 2);
            var rows = executions();
            assertThat(rows).hasSize(1);
            var execution = rows.getFirst();
            assertThat(execution.get("execution_call_id")).isEqualTo(report.path("executionCallId").asText());
            assertThat(execution.get("idempotency_key")).isEqualTo(report.path("idempotencyKey").asText());
            assertThat(execution.get("runtime_session_id")).isEqualTo(report.path("promptId").asText());
            assertThat(execution.get("turn_id")).isEqualTo(report.path("promptId").asText());
            boolean prepared = fault.equals("harness-prepare");
            boolean settled = List.of("harness-start", "harness-result", "harness-unknown").contains(fault);
            assertThat(((Number) execution.get("dispatch_generation")).longValue()).isEqualTo(prepared ? 0 : 1);
            assertThat(execution.get("execution_state")).isEqualTo(prepared ? "PREPARED" : settled ? "SETTLED"
                    : fault.equals("spring-kill") ? "EXECUTING" : "UNKNOWN");
            assertThat(execution.get("execution_status")).isEqualTo(settled ? "success" : null);
            if (!settled) {
                assertThat(execution.get("result_json")).isNull();
            }
            assertOwner(execution);
            var session = jdbc.queryForMap("SELECT " + ManagedSchemaProjection.RUNTIME_SESSION.columns() + " FROM ma_runtime_session WHERE harness_session_id = ?",
                    ready.path("sessionId").asText());
            assertThat(session.get("session_state")).isEqualTo("READY");
            assertThat(session.get("runtime_session_id")).isEqualTo(execution.get("runtime_session_id"));
            assertThat(session.get("binding_id")).isEqualTo(execution.get("binding_id"));
            assertThat(jdbc.queryForList("SELECT binding_state FROM ma_runtime_binding WHERE tenant_id = ?", String.class,
                    tenant)).containsExactly("READY");
            Path proof = root.resolve("workspace/child/proof.txt");
            assertThat(proof).isRegularFile();
            assertThat(Files.readString(proof)).isEqualTo(settled ? "xx" : "x");
            assertThat(root.resolve("workspace/proof.txt")).doesNotExist();
            assertJournal(report, prepared);
        }

        // 【補足】セッションのジャーナル（ma_session_journal_tx）を検証する:
        // - リビジョンが 1 から連番、トランザクション ID・イベント ID が重複しない、イベント sequence も連番
        // - ヘッドのリビジョン・コミット済み sequence が最後と一致し、チェックポイントの継続フェーズが期待どおり
        // - tool.intent は prepared 以外で 1 回、turn.settled やツール結果メッセージはまだ無い（決着していない）
        // - ドライバーが復元したトランザクション（restoreTransactions）が DB の内容とバイト単位で一致する
        private void assertJournal(JsonNode report, boolean prepared) throws Exception {
            String session = ready.path("sessionId").asText();
            var journal = jdbc.queryForList("SELECT " + ManagedSchemaProjection.SESSION_JOURNAL_TX.columns() + " FROM ma_session_journal_tx WHERE tenant_id = ? AND session_id = ? ORDER BY journal_revision", tenant, session);
            var transactionIds = new HashSet<String>();
            var eventIds = new HashSet<String>();
            var events = new ArrayList<JsonNode>();
            long revision = 0;
            long sequence = 0;
            for (var transaction : journal) {
                assertThat(((Number) transaction.get("journal_revision")).longValue()).isEqualTo(++revision);
                assertThat(transactionIds.add(transaction.get("transaction_id").toString())).isTrue();
                byte[] bytes = (byte[]) transaction.get("record_bytes");
                for (String line : new String(bytes, StandardCharsets.UTF_8).lines().toList()) {
                    JsonNode record = JSON.readTree(line);
                    if (!record.path("subtype").asText().equals("managed_session_event_v1")) {
                        continue;
                    }
                    JsonNode event = record.path("managedSession");
                    assertThat(event.path("sequence").asLong()).isEqualTo(++sequence);
                    assertThat(eventIds.add(event.path("eventId").asText())).isTrue();
                    assertThat(event.path("sessionKey").path("sessionId").asText()).isEqualTo(session);
                    events.add(event);
                }
            }
            var head = jdbc.queryForMap("SELECT " + ManagedSchemaProjection.SESSION_HEAD.columns() + " FROM ma_session_head WHERE tenant_id = ? AND session_id = ?",
                    tenant, session);
            assertThat(((Number) head.get("journal_revision")).longValue()).isEqualTo(revision);
            assertThat(((Number) head.get("committed_sequence")).longValue()).isEqualTo(sequence);
            Object checkpointId = head.get("latest_checkpoint_resource_id");
            // Led by the indexed session scope key, as in HostedGateTestSupport:
            // the raw tenant+session form scans the lane's accumulated ma_resource rows.
            // HostedGateTestSupport と同様、インデックスのある Session のスコープキーを先頭に使う。
            // テナントと Session だけを直接指定すると、それまでこの経路が蓄積した ma_resource 行を走査する
            // ためである。
            byte[] checkpoint = jdbc.queryForObject("SELECT inline_bytes FROM ma_resource"
                    + " WHERE tenant_id = ? AND session_id = ? AND resource_id = ? AND tenant_id = ? AND session_id = ?",
                    byte[].class, tenant, session, checkpointId, tenant, session);
            JsonNode saved = JSON.readTree(checkpoint);
            assertThat(saved.path("continuation").path("phase").asText()).isEqualTo(prepared ? "before_model" : "await_runtime");
            assertThat(events.stream().filter(event -> event.path("kind").asText().equals("input.accepted")
                    && event.path("payload").path("turnId").equals(report.path("promptId")))).hasSize(1);
            assertThat(events.stream().filter(event -> event.path("kind").asText().equals("tool.intent"))).hasSize(prepared ? 0 : 1);
            assertThat(events.stream().filter(event -> event.path("kind").asText().equals("turn.settled"))).isEmpty();
            assertThat(events.stream().filter(event -> event.path("kind").asText().equals("message.committed")
                    && event.path("payload").path("role").asText().equals("tool_result"))).isEmpty();
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_resource WHERE tenant_id = ? AND session_id = ?"
                    + " AND kind = 'managed-tool-outcome' AND tenant_id = ? AND session_id = ?",
                    Integer.class, tenant, session, tenant, session))
                    .isZero();
            JsonNode target = report.path("target");
            if (fault.equals("harness-result")) {
                assertThat(target.path("transactionId").asText()).isNotBlank();
                assertThat(transactionIds).doesNotContain(target.path("transactionId").asText());
            }
            assertThat(report.path("restoreTransactions").isArray()).isTrue();
            assertThat(report.path("restoreTransactions").size()).isPositive();
            for (JsonNode restored : report.path("restoreTransactions")) {
                var matching = journal.stream().filter(transaction -> transaction.get("transaction_id")
                        .equals(restored.path("transactionId").asText())).toList();
                assertThat(matching).hasSize(1);
                assertThat((byte[]) matching.getFirst().get("record_bytes"))
                        .isEqualTo(Base64.getDecoder().decode(restored.path("recordBytesBase64").asText()));
                assertThat(matching.getFirst().get("record_digest")).isEqualTo(restored.path("recordDigest").asText());
            }
        }

        @Override
        public void close() throws Exception {
            if (controller != null) {
                controller.stop(0);
            }
            if (driver != null) {
                processes.addAll(driver.descendants().toList());
            }
            if (spring != null) {
                processes.addAll(spring.descendants().toList());
            }
            if (brokerSidecar != null) {
                processes.addAll(brokerSidecar.descendants().toList());
            }
            processes.forEach(ProcessHandle::destroyForcibly);
            for (ProcessHandle process : processes) {
                HostedProcessLiveness.awaitStopped(process, Duration.ofSeconds(10), "process cleanup");
            }
            if (driver != null) {
                assertThat(driver.waitFor(5, TimeUnit.SECONDS)).isTrue();
            }
            if (spring != null) {
                assertThat(spring.waitFor(5, TimeUnit.SECONDS)).isTrue();
            }
            if (brokerSidecar != null) {
                assertThat(brokerSidecar.waitFor(5, TimeUnit.SECONDS)).isTrue();
            }
        }
    }

    // 【補足】ps の STAT 列が 'T'（停止中）で始まるかで、SIGSTOP が効いたかを判定する。
    private static boolean stopped(ProcessHandle worker) {
        try {
            Process ps = new ProcessBuilder("ps", "-o", "stat=", "-p", Long.toString(worker.pid())).start();
            if (!ps.waitFor(2, TimeUnit.SECONDS)) {
                ps.destroyForcibly();
                return false;
            }
            return ps.exitValue() == 0 && new String(ps.getInputStream().readAllBytes(), StandardCharsets.UTF_8).trim().startsWith("T");
        } catch (Exception error) {
            throw new IllegalStateException(error);
        }
    }

    // 【補足】条件が真になるまで 20ms 間隔でポーリングし、期限を過ぎたら description 付きで失敗させる。
    private static void await(BooleanSupplier condition, int seconds, String description) throws InterruptedException {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(seconds);
        while (!condition.getAsBoolean()) {
            assertThat(System.nanoTime()).as(description).isLessThan(deadline);
            Thread.sleep(20);
        }
    }

    // 【補足】必須のシステムプロパティ（-Dkey=value）を取得する。無ければ「-D で渡せ」というメッセージで失敗する。
    private static String required(String key) {
        String value = System.getProperty(key);
        assertThat(value).as("Pass -D%s", key).isNotBlank();
        return value;
    }
}
