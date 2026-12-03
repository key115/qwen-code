package com.alibaba.qwen.code.managedagent.harness;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.persistence.JdbcHarnessPlacementStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcHarnessRequestStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.Placement;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore.Outcome;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore.Reply;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore.Request;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore.State;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.io.IOException;
import java.net.URI;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.net.http.HttpTimeoutException;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Function;
import java.util.stream.Collectors;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

// 【補足】このファイルの役割: HarnessRequestChannel の結合寄りテスト（H2 の MySQL 互換モードで実 DB を使う）。
// HarnessRequestChannel は Java 標準の HttpClient を継承した「疑似 HTTP クライアント」で、SDK（HostedHarnessClient）が
// 送る HTTP リクエストを実際のネットワークには流さず、DB の ma_harness_request テーブルに「リクエスト項目」として積む。
// work pull 方式のワーカー（holder）は作業ポーリングでこの項目を受け取り（requests.deliver）、返答を書き戻す（requests.reply）。
// これにより、コントロールプレーンからアドレスで直接到達できないワーカーへも、SDK の呼び出しをそのまま届けられる。
// 呼び出し元: HarnessPoolConnector が pull holder ごとに SDK クライアントの httpClient としてこのチャネルを組み込む。
// 検証の主眼: 認証情報を DB に残さないこと、配置（Placement）の担当でないセッションを拒否すること、
// タイムアウトや担当交代（takeover）時の結果の扱い（「変更済み」か「結果不明」か）。
class HarnessRequestChannelTest {
    private static final String TENANT = "tenant";
    private static final String SESSION = "session";
    private static final URI BASE = URI.create("http://holder-channel.invalid");
    // 【補足】上は実在しないダミーのベース URL（.invalid ドメイン）。チャネルは実際には接続せず DB 経由で届ける。
    private final ExecutorService holders = Executors.newSingleThreadExecutor();
    private final AtomicInteger queued = new AtomicInteger();
    private final AtomicReference<byte[]> polled = new AtomicReference<>();
    private JdbcTemplate jdbc;
    private TransactionTemplate tx;
    private JdbcHarnessPlacementStore placements;
    private JdbcHarnessRequestStore requests;
    private HarnessRequestChannel channel;
    private Placement owner;

    // 【補足】テストごとに新しいインメモリ DB を作り、セッション 2 件を登録し、SESSION を pod-a / boot-a に割り当てる。
    // queued はリクエスト項目が積まれた回数（ワーカーへの通知コールバック）、polled はワーカーが直近のポーリングで
    // 送ってきた機能文書（capabilities）を返すサプライヤーとしてチャネルに渡す。
    @BeforeEach
    void setup() {
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:holder-channel-" + UUID.randomUUID()
                + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1");
        ManagedSchema.initialize(source);
        jdbc = new ManagedSchemaJdbcTemplate(source);
        tx = new TransactionTemplate(new DataSourceTransactionManager(source));
        placements = new JdbcHarnessPlacementStore(jdbc);
        requests = new JdbcHarnessRequestStore(jdbc);
        for (String session : List.of(SESSION, "other")) {
            jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, gmt_create, gmt_modified)"
                    + " VALUES (?, ?, 'qwen-code', 1, 1)", TENANT, session);
        }
        owner = tx.execute(status -> placements.assign(TENANT, SESSION, "pod-a", "boot-a"));
        channel = new HarnessRequestChannel("pod-a", "boot-a", placements, requests, queued::incrementAndGet,
                polled::get);
    }

    @AfterEach
    void stop() {
        holders.shutdownNow();
        channel.close();
    }

    // 【補足】基本経路の検証: HTTP リクエストが DB のリクエスト項目としてワーカーに届き、ワーカーの返答が HTTP レスポンスとして返る。
    // 重要なのは秘密情報を項目に残さないこと:
    //   - ヘッダーは許可されたもの（content-type, x-qwen-client-id）だけ。Authorization や不明なヘッダーは落とす
    //   - 本文の managedSessionStore.writerToken（書き込み用トークン）は削除する
    // DB に保存される項目から認証情報が漏れると、DB を読めるだけで他者がワーカーへ書き込めてしまうため。
    // 項目にはセッション ID と配置の epoch が付き、古い世代の担当では処理されないようにしている。
    @Test
    void anExchangeTravelsAsARequestItemWithoutCredentialsAndReturnsTheHolderReply() throws Exception {
        List<Request> delivered = holder(request -> new Reply(202,
                Map.of("X-Qwen-Harness-Boot-Id", "boot-a", "Content-Type", "application/json"),
                bytes("{\"accepted\":true}")));
        var request = HttpRequest.newBuilder(BASE.resolve("/session/" + SESSION + "/load?passive=1"))
                .header("Authorization", "Bearer harness-token")
                .header("Content-Type", "application/json")
                .header("X-Qwen-Client-Id", "client-1")
                .header("X-Other", "dropped")
                .timeout(Duration.ofSeconds(5))
                .POST(HttpRequest.BodyPublishers.ofString(
                        "{\"sessionId\":\"session\",\"managedSessionStore\":{\"writerToken\":\"qwt1_secret\"}}"))
                .build();

        HttpResponse<String> response = channel.send(request, HttpResponse.BodyHandlers.ofString());

        assertThat(response.statusCode()).isEqualTo(202);
        assertThat(response.body()).isEqualTo("{\"accepted\":true}");
        assertThat(response.headers().firstValue("x-qwen-harness-boot-id")).contains("boot-a");
        assertThat(queued).hasValue(1);
        var item = delivered.getFirst();
        assertThat(item.sessionId()).isEqualTo(SESSION);
        assertThat(item.placementEpoch()).isEqualTo(owner.epoch());
        assertThat(item.exchange().method()).isEqualTo("POST");
        assertThat(item.exchange().path()).isEqualTo("/session/" + SESSION + "/load?passive=1");
        assertThat(item.exchange().headers().keySet().stream().map(name -> name.toLowerCase(Locale.ROOT))
                .collect(Collectors.toSet())).containsExactlyInAnyOrder("content-type", "x-qwen-client-id");
        var body = new ObjectMapper().readTree(item.exchange().body());
        assertThat(body.path("sessionId").asText()).isEqualTo(SESSION);
        assertThat(body.path("managedSessionStore").has("writerToken")).isFalse();
    }

    // 【補足】/capabilities のようにセッションを含まないパスは、どのセッションの項目として積むか決められないので IOException になる。
    // forSession(SESSION, ...) の中で呼べば、そのセッションの項目として積まれ、ワーカーの返答が返る。
    @Test
    void capabilityNegotiationQueuesOnTheSessionOfTheCallThatNeedsTheClient() throws Exception {
        var capabilities = HttpRequest.newBuilder(BASE.resolve("/capabilities"))
                .timeout(Duration.ofSeconds(5)).GET().build();
        assertThatThrownBy(() -> channel.send(capabilities, HttpResponse.BodyHandlers.ofString()))
                .isInstanceOf(IOException.class);

        List<Request> delivered = holder(request -> new Reply(200, Map.of(), bytes("{\"v\":1}")));
        HttpResponse<String> response = channel.forSession(SESSION, () -> {
            try {
                return channel.send(capabilities, HttpResponse.BodyHandlers.ofString());
            } catch (IOException | InterruptedException failure) {
                throw new IllegalStateException(failure);
            }
        });
        assertThat(response.body()).isEqualTo("{\"v\":1}");
        assertThat(delivered.getFirst().sessionId()).isEqualTo(SESSION);
        assertThat(delivered.getFirst().exchange().path()).isEqualTo("/capabilities");
        assertThat(delivered.getFirst().exchange().body()).isNull();
    }

    // 【補足】ワーカーが直近のポーリングで機能文書を送っていれば、/capabilities にはそれをそのまま返し、
    // リクエスト項目を作らない（DB 往復と待ち時間を省く）。
    @Test
    void answersCapabilityNegotiationFromTheHoldersPolledDocumentWithoutARequestItem() throws Exception {
        polled.set(bytes("{\"v\":1,\"features\":[\"hosted_harness_private_v1\"]}"));
        var capabilities = HttpRequest.newBuilder(BASE.resolve("/capabilities"))
                .timeout(Duration.ofSeconds(5)).GET().build();

        HttpResponse<String> response = channel.send(capabilities, HttpResponse.BodyHandlers.ofString());

        assertThat(response.statusCode()).isEqualTo(200);
        assertThat(response.body()).isEqualTo("{\"v\":1,\"features\":[\"hosted_harness_private_v1\"]}");
        assertThat(response.headers().firstValue("content-type")).contains("application/json");
        assertThat(queued).hasValue(0);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_harness_request", Integer.class)).isZero();
    }

    // 【補足】チャネルで扱えないものを拒否する:
    //   - SSE（text/event-stream）のような長時間ストリームは項目往復では表現できないので IOException
    //   - このワーカー（pod-a）が担当していないセッション（other は pod-b 担当）は harness_placement_changed
    // いずれも DB に項目を作らない。
    @Test
    void refusesStreamsAndSessionsThisHolderDoesNotHold() {
        var stream = HttpRequest.newBuilder(BASE.resolve("/session/" + SESSION + "/events"))
                .header("Accept", "text/event-stream").GET().build();
        assertThatThrownBy(() -> channel.send(stream, HttpResponse.BodyHandlers.ofString()))
                .isInstanceOf(IOException.class);

        tx.executeWithoutResult(status -> placements.assign(TENANT, "other", "pod-b", "boot-b"));
        var foreign = HttpRequest.newBuilder(BASE.resolve("/session/other/status")).GET().build();
        assertThatThrownBy(() -> channel.send(foreign, HttpResponse.BodyHandlers.ofString()))
                .isInstanceOf(ManagedAgentException.class).extracting("code").isEqualTo("harness_placement_changed");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_harness_request", Integer.class)).isZero();
    }

    // 【補足】返答がないままタイムアウトしたら HttpTimeoutException（＝結果不明）とし、項目を EXPIRED にする。
    // 期限切れの項目は後からワーカーに配信されない（呼び出し元が諦めた後に実行される「幽霊実行」を防ぐ）。
    @Test
    void anUnansweredExchangeTimesOutAsAnUnknownOutcomeAndCannotBeDeliveredAfterwards() {
        var request = HttpRequest.newBuilder(BASE.resolve("/session/" + SESSION + "/status"))
                .timeout(Duration.ofMillis(300)).GET().build();
        assertThatThrownBy(() -> channel.send(request, HttpResponse.BodyHandlers.ofString()))
                .isInstanceOf(HttpTimeoutException.class);
        String id = jdbc.queryForObject("SELECT request_id FROM ma_harness_request", String.class);
        assertThat(requests.find(TENANT, id)).isEqualTo(new Outcome(State.EXPIRED, false, null));
        assertThat(requests.deliver("boot-a", 32, 16L << 20)).isEmpty();
    }

    // 【補足】担当交代（takeover）のタイミングで結果の扱いが変わることを検証する:
    //   1. 項目がまだ配信されていない間に takeover → harness_placement_changed（確実に未実行なので安全に再送できる）
    //   2. 項目が新担当（boot-b）へ配信された後に再び takeover → HttpTimeoutException（実行されたか分からない＝結果不明）
    // 呼び出し元は前者なら別の担当へやり直し、後者なら状態を確認してから判断する必要がある。
    @Test
    void aTakeoverAnswersPlacementChangedBeforeDeliveryAndAnUnknownOutcomeAfterIt() throws Exception {
        var request = HttpRequest.newBuilder(BASE.resolve("/session/" + SESSION + "/actions/a/resolve"))
                .timeout(Duration.ofSeconds(10)).POST(HttpRequest.BodyPublishers.ofString("{}")).build();
        var undelivered = channel.sendAsync(request, HttpResponse.BodyHandlers.ofString());
        awaitItems(1);
        var successor = tx.execute(status -> placements.takeover(TENANT, SESSION, owner, "pod-b", "boot-b"));
        assertThatThrownBy(() -> undelivered.get(5, TimeUnit.SECONDS)).isInstanceOf(ExecutionException.class)
                .cause().isInstanceOf(ManagedAgentException.class).extracting("code")
                .isEqualTo("harness_placement_changed");

        var later = new HarnessRequestChannel("pod-b", "boot-b", placements, requests, () -> {}, () -> null);
        try {
            List<Request> delivered = new CopyOnWriteArrayList<>();
            holders.submit(() -> {
                while (delivered.isEmpty() && !Thread.currentThread().isInterrupted()) {
                    delivered.addAll(requests.deliver("boot-b", 32, 16L << 20));
                }
            });
            var pending = later.sendAsync(request, HttpResponse.BodyHandlers.ofString());
            while (delivered.isEmpty()) {
                Thread.sleep(20);
            }
            tx.executeWithoutResult(status -> placements.takeover(TENANT, SESSION, successor, "pod-a", "boot-c"));
            assertThatThrownBy(() -> pending.get(5, TimeUnit.SECONDS)).isInstanceOf(ExecutionException.class)
                    .cause().isInstanceOf(HttpTimeoutException.class);
        } finally {
            later.close();
        }
    }

    /** A holder that receives this channel's items through the store and answers each with the given reply.
     * このチャネルの項目をストア経由で受け取り、各項目に指定の返答を返す保持者。
     */
    private List<Request> holder(Function<Request, Reply> answer) {
        List<Request> delivered = new CopyOnWriteArrayList<>();
        holders.submit(() -> {
            while (!Thread.currentThread().isInterrupted()) {
                for (Request request : requests.deliver("boot-a", 32, 16L << 20)) {
                    delivered.add(request);
                    requests.reply(request.tenantId(), request.requestId(), "boot-a", answer.apply(request));
                }
                try {
                    Thread.sleep(20);
                } catch (InterruptedException stopped) {
                    return;
                }
            }
        });
        return delivered;
    }

    // 【補足】DB のリクエスト項目が count 件以上になるまで最大 5 秒待つ。
    private void awaitItems(int count) throws InterruptedException {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5);
        while (jdbc.queryForObject("SELECT COUNT(*) FROM ma_harness_request", Integer.class) < count) {
            assertThat(System.nanoTime()).isLessThan(deadline);
            Thread.sleep(20);
        }
    }

    private static byte[] bytes(String text) {
        return text.getBytes(StandardCharsets.UTF_8);
    }
}
