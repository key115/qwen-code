package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.ExtensionRecordJournal;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.Placement;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore.Exchange;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore.Outcome;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore.Reply;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore.Request;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore.State;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

// 【補足】このファイルの役割: JdbcHarnessRequestStore（プル型で保持されたセッション宛ての HTTP 要求を
// DB 上のキュー ma_harness_request で中継するストア）の振る舞いを H2（MySQL 互換モード）で検証する単体テスト。
// 検証する主な契約:
//   1. 要求は「現在の配置（placement）の保有者 boot」にだけ、1 回のポーリングにだけ配送される
//   2. 応答は保有者 boot の最初の 1 回だけが記録される
//   3. 保有者交代（takeover/claim）・期限切れ・close・保持期間後の sweep・セッション退役で正しく失効/削除される
// source() を protected にしているのは、MySQL 版の IT サブクラスが実 DB の DataSource に差し替えるため
// （HarnessRequestStoreMySqlIT が継承している）。
// 本体の契約は repository/HarnessRequestStore.java、実装は persistence/JdbcHarnessRequestStore.java を参照。
public class HarnessRequestStoreTest {
    private static final String TENANT = "tenant";
    private static final String SESSION = "session";
    private JdbcTemplate jdbc;
    private TransactionTemplate tx;
    private JdbcHarnessPlacementStore placements;
    private JdbcHarnessRequestStore requests;
    private JdbcHarnessRequestStore otherReplica;
    private DataSource source;

    protected DataSource source() {
        var h2 = new JdbcDataSource();
        h2.setURL("jdbc:h2:mem:harness-request-" + UUID.randomUUID()
                + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1");
        return h2;
    }

    // 【補足】テストごとに新しい DB を作り、スキーマ初期化 → ストア生成 → セッション行の作成を行う。
    // otherReplica は同じ DB を共有する別インスタンスで、「複数レプリカ（Java サーバーの複数台）から
    // 同じキューを読み書きしても整合する」ことを確かめるために使う。
    @BeforeEach
    void setup() {
        source = source();
        ManagedSchema.initialize(source);
        jdbc = new ManagedSchemaJdbcTemplate(source);
        tx = new TransactionTemplate(new DataSourceTransactionManager(source));
        placements = new JdbcHarnessPlacementStore(jdbc);
        requests = new JdbcHarnessRequestStore(jdbc);
        otherReplica = new JdbcHarnessRequestStore(new ManagedSchemaJdbcTemplate(source));
        session(SESSION);
    }

    // 【補足】基本シナリオ。別レプリカ経由でも、保有者 boot（boot-a）にだけ 1 回配送され、
    // 他の boot（boot-b）の応答や 2 回目の応答は拒否されること、テナントが違えば見えないことを確認する。
    // 手順: enqueue → 別 boot では受け取れない → boot-a で受け取る → 再ポーリングでは空 → 応答は最初の 1 回だけ有効。
    @Test
    void anotherReplicaDeliversTheItemOnceAndAcceptsOnlyTheHolderBootsFirstReply() {
        var owner = assign(SESSION, "pod-a", "boot-a");
        var queued = tx.execute(status -> requests.enqueue(owner, "request-1", exchange("/session/session/decision"), 60_000));
        assertThat(queued.deadline()).isGreaterThan(JdbcHarnessPlacementStore.now(jdbc));
        assertThat(requests.find(TENANT, "request-1")).isEqualTo(new Outcome(State.PENDING, false, null));

        assertThat(deliver(otherReplica, "boot-b")).isEmpty();
        List<Request> delivered = deliver(otherReplica, "boot-a");
        assertThat(delivered).singleElement().satisfies(request -> {
            assertThat(request.tenantId()).isEqualTo(TENANT);
            assertThat(request.sessionId()).isEqualTo(SESSION);
            assertThat(request.requestId()).isEqualTo("request-1");
            assertThat(request.placementEpoch()).isEqualTo(owner.epoch());
            assertThat(request.deadline()).isEqualTo(queued.deadline());
            assertThat(request.exchange().method()).isEqualTo("POST");
            assertThat(request.exchange().path()).isEqualTo("/session/session/decision");
            assertThat(request.exchange().headers()).isEqualTo(Map.of("Content-Type", "application/json"));
            assertThat(request.exchange().body()).isEqualTo(bytes("{\"decision\":\"approve\"}"));
        });
        assertThat(deliver(requests, "boot-a")).isEmpty();

        var reply = new Reply(202, Map.of("X-Qwen-Boot-Id", "boot-a"), bytes("{\"accepted\":true}"));
        assertThat(reply(otherReplica, "request-1", "boot-b", reply)).isFalse();
        assertThat(reply(otherReplica, "request-1", "boot-a", reply)).isTrue();
        assertThat(reply(otherReplica, "request-1", "boot-a", new Reply(500, Map.of(), null))).isFalse();

        Outcome answered = requests.find(TENANT, "request-1");
        assertThat(answered.state()).isEqualTo(State.ANSWERED);
        assertThat(answered.delivered()).isTrue();
        assertThat(answered.reply().status()).isEqualTo(202);
        assertThat(answered.reply().headers()).isEqualTo(Map.of("X-Qwen-Boot-Id", "boot-a"));
        assertThat(answered.reply().body()).isEqualTo(bytes("{\"accepted\":true}"));
        assertThat(close("request-1").state()).isEqualTo(State.ANSWERED);
        assertThat(requests.find("other-tenant", "request-1")).isNull();
    }

    // 【補足】同じ boot のポーリングが 2 つのレプリカから同時に来ても、20 件すべてがちょうど 1 回ずつ
    // 配られる（重複も欠落もない）ことを検証する。CountDownLatch で 2 スレッドの開始を揃えて競合を起こしている。
    // 行ロック等の排他が壊れると同じ要求が二重実行されるため重要。
    @Test
    void concurrentPollsOfOneBootReceiveEveryItemExactlyOnce() throws Exception {
        var owner = assign(SESSION, "pod-a", "boot-a");
        for (int i = 0; i < 20; i++) {
            String id = "request-" + i;
            tx.executeWithoutResult(status -> requests.enqueue(owner, id, exchange("/session/session/relay"), 60_000));
        }
        var start = new CountDownLatch(1);
        List<Future<List<Request>>> polls = new ArrayList<>();
        try (var executor = Executors.newFixedThreadPool(2)) {
            for (var replica : List.of(requests, otherReplica)) {
                polls.add(executor.submit(() -> {
                    start.await(5, TimeUnit.SECONDS);
                    return deliver(replica, "boot-a");
                }));
            }
            start.countDown();
            List<String> received = new ArrayList<>();
            for (var poll : polls) {
                poll.get(30, TimeUnit.SECONDS).forEach(request -> received.add(request.requestId()));
            }
            assertThat(received).hasSize(20).doesNotHaveDuplicates();
        }
        assertThat(deliver(requests, "boot-a")).isEmpty();
    }

    // 【補足】本文サイズ上限（maxBodyBytes）と undeliver の検証。各本文は 10 バイト。
    //   - 上限 0 でも先頭 1 件は必ず渡す（大きな項目で詰まらないため）
    //   - 上限 15 なら 10 バイトの 1 件だけ、上限 20 なら 2 件
    //   - undeliver は保有者 boot 本人からのものだけ有効で、PENDING に戻り次のポーリングで再取得できる
    //   - 失効（close 済み）の項目は undeliver されても EXPIRED のまま
    @Test
    void deliveryStaysWithinTheBodyBudgetAndTakesBackWhatAPollCouldNotCarry() {
        var owner = assign(SESSION, "pod-a", "boot-a");
        for (String id : List.of("first", "second", "third")) {
            tx.executeWithoutResult(status -> requests.enqueue(owner, id,
                    new Exchange("POST", "/relay", Map.of(), new byte[10]), 60_000));
        }
        assertThat(deliver(requests, "boot-a", 100, 0)).extracting(Request::requestId).containsExactly("first");
        var carried = deliver(requests, "boot-a", 100, 15);
        assertThat(carried).extracting(Request::requestId).containsExactly("second");

        tx.executeWithoutResult(status -> requests.undeliver("boot-other", carried));
        assertThat(requests.find(TENANT, "second").state()).isEqualTo(State.DELIVERED);
        tx.executeWithoutResult(status -> requests.undeliver("boot-a", carried));
        assertThat(requests.find(TENANT, "second")).isEqualTo(new Outcome(State.PENDING, false, null));
        var again = deliver(requests, "boot-a", 100, 20);
        assertThat(again).extracting(Request::requestId).containsExactly("second", "third");
        assertThat(again.getFirst().exchange().body()).hasSize(10);

        assertThat(close("third").state()).isEqualTo(State.EXPIRED);
        tx.executeWithoutResult(status -> requests.undeliver("boot-a", again));
        assertThat(requests.find(TENANT, "second")).isEqualTo(new Outcome(State.PENDING, false, null));
        assertThat(requests.find(TENANT, "third")).isEqualTo(new Outcome(State.EXPIRED, true, null));
    }

    // 【補足】保有者交代（claim / takeover の両方をパラメータで試す）が起きると、旧保有者宛ての項目は
    // すべて EXPIRED になり、配送済みかどうか（delivered フラグ）は残ること、旧保有者は配送も応答もできず、
    // 旧 placement で enqueue すると harness_placement_changed で拒否されることを確認する。
    // delivered が残るので、送信側は「旧保有者で実行されたかもしれない」かどうかを判断できる。
    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void takeoverExpiresTheOlderHolderItemsAndKeepsTheirDeliveryVisible(boolean claim) {
        var owner = assign(SESSION, "pod-a", "boot-a");
        tx.executeWithoutResult(status -> requests.enqueue(owner, "delivered", exchange("/session/session/decision"), 60_000));
        tx.executeWithoutResult(status -> requests.enqueue(owner, "undelivered", exchange("/session/session/relay"), 60_000));
        assertThat(deliver(requests, "boot-a", 1)).extracting(Request::requestId).containsExactly("delivered");

        var successor = tx.execute(status -> claim
                ? placements.claim(TENANT, SESSION, owner, "pod-b", "boot-b", false).placement()
                : placements.takeover(TENANT, SESSION, owner, "pod-b", "boot-b"));

        assertThat(requests.find(TENANT, "delivered")).isEqualTo(new Outcome(State.EXPIRED, true, null));
        assertThat(requests.find(TENANT, "undelivered")).isEqualTo(new Outcome(State.EXPIRED, false, null));
        assertThat(deliver(requests, "boot-a")).isEmpty();
        assertThat(reply(requests, "delivered", "boot-a", new Reply(200, Map.of(), null))).isFalse();
        assertThatThrownBy(() -> tx.execute(status -> requests.enqueue(owner, "late", exchange("/late"), 60_000)))
                .isInstanceOf(ManagedAgentException.class).extracting("code").isEqualTo("harness_placement_changed");

        tx.executeWithoutResult(status -> requests.enqueue(successor, "next", exchange("/session/session/relay"), 60_000));
        assertThat(deliver(requests, "boot-b")).extracting(Request::requestId).containsExactly("next");
        assertThat(reply(requests, "next", "boot-b", new Reply(200, Map.of(), null))).isTrue();
    }

    // 【補足】takeover のトランザクションがまだコミットされていない間に、別スレッドが旧 placement で enqueue すると、
    // その enqueue はロック待ちでブロックされ（200ms 後も未完了であることを確認）、takeover コミット後に
    // harness_placement_changed で拒否されることを検証する。ロックが無いと旧保有者宛ての要求が紛れ込む。
    @Test
    void anEnqueueRacingATakeoverWaitsForItAndIsRefused() throws Exception {
        var owner = assign(SESSION, "pod-a", "boot-a");
        var started = new CountDownLatch(1);
        var pending = new AtomicReference<Future<String>>();
        try (var executor = Executors.newVirtualThreadPerTaskExecutor()) {
            tx.executeWithoutResult(status -> {
                placements.takeover(TENANT, SESSION, owner, "pod-b", "boot-b");
                pending.set(executor.submit(() -> {
                    started.countDown();
                    try {
                        tx.executeWithoutResult(inner ->
                                requests.enqueue(owner, "racing", exchange("/session/session/relay"), 60_000));
                        return "queued";
                    } catch (ManagedAgentException refused) {
                        return refused.getCode();
                    }
                }));
                try {
                    assertThat(started.await(5, TimeUnit.SECONDS)).isTrue();
                    Thread.sleep(200);
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                    throw new IllegalStateException(interrupted);
                }
                assertThat(pending.get().isDone()).isFalse();
            });
            assertThat(pending.get().get(10, TimeUnit.SECONDS)).isEqualTo("harness_placement_changed");
        }
        assertThat(requests.find(TENANT, "racing")).isNull();
    }

    // 【補足】enqueue の前提条件の検証。
    //   - boot ID が違う placement → harness_placement_changed
    //   - timeout 0 → IllegalArgumentException
    //   - quiesce（停止準備・ドレイン中）の placement には cancel などを積めて配送もされる
    //   - RELEASED（解放済み）の placement → harness_placement_released
    @Test
    void enqueueFollowsOnlyTheCurrentUnreleasedPlacement() {
        var owner = assign(SESSION, "pod-a", "boot-a");
        var otherBoot = new Placement(TENANT, SESSION, null, "pod-a", "boot-other", owner.epoch(), "ACTIVE");
        assertThatThrownBy(() -> tx.execute(status -> requests.enqueue(otherBoot, "request", exchange("/x"), 60_000)))
                .isInstanceOf(ManagedAgentException.class).extracting("code").isEqualTo("harness_placement_changed");
        assertThatThrownBy(() -> tx.execute(status -> requests.enqueue(owner, "request", exchange("/x"), 0)))
                .isInstanceOf(IllegalArgumentException.class);

        assertThat(Boolean.TRUE.equals(tx.execute(status -> placements.quiesce(TENANT, SESSION, owner)))).isTrue();
        tx.executeWithoutResult(status -> requests.enqueue(owner, "draining", exchange("/session/session/cancel"), 60_000));
        assertThat(deliver(requests, "boot-a")).extracting(Request::requestId).containsExactly("draining");

        jdbc.update("UPDATE ma_session SET harness_placement_state = 'RELEASED' WHERE tenant_id = ? AND session_id = ?",
                TENANT, SESSION);
        assertThatThrownBy(() -> tx.execute(status -> requests.enqueue(owner, "released", exchange("/x"), 60_000)))
                .isInstanceOf(ManagedAgentException.class).extracting("code").isEqualTo("harness_placement_released");
    }

    // 【補足】期限（deadline）を過ぎると配送も応答記録もできなくなること、close の結果で
    // 「配送済みで失効（delivered=true）」と「未配送で失効（delivered=false、つまり未実行が確定）」が区別されることを確認する。
    // deadline は SQL で直接過去に書き換えて期限切れを再現している（実時間を待たないため）。
    @Test
    void theDeadlineEndsDeliveryAndRepliesAndCloseSeparatesUndeliveredItems() {
        var owner = assign(SESSION, "pod-a", "boot-a");
        for (String id : List.of("delivered", "undelivered", "closed-early")) {
            tx.executeWithoutResult(status -> requests.enqueue(owner, id, exchange("/session/session/relay"), 60_000));
        }
        assertThat(close("closed-early")).isEqualTo(new Outcome(State.EXPIRED, false, null));
        assertThat(deliver(requests, "boot-a", 1)).extracting(Request::requestId).containsExactly("delivered");

        jdbc.update("UPDATE ma_harness_request SET deadline = ? WHERE tenant_id = ?",
                JdbcHarnessPlacementStore.now(jdbc) - 1_000, TENANT);
        assertThat(deliver(requests, "boot-a")).isEmpty();
        assertThat(reply(requests, "delivered", "boot-a", new Reply(200, Map.of(), null))).isFalse();
        assertThat(close("delivered")).isEqualTo(new Outcome(State.EXPIRED, true, null));
        assertThat(close("undelivered")).isEqualTo(new Outcome(State.EXPIRED, false, null));
    }

    // 【補足】sweep は「期限 + 保持期間（RETENTION_MILLIS）」を過ぎた行だけを消し、期限切れ直後の行は残すことを検証する。
    // 期限切れ直後に消すと、送信側が close/find で結果を確認する前に行が無くなってしまうため保持期間がある。
    @Test
    void sweepDeletesItemsOnlyOnceTheirRetentionHasPassed() {
        session("second");
        var first = assign(SESSION, "pod-a", "boot-a");
        var second = assign("second", "pod-a", "boot-a");
        for (var placement : List.of(first, second)) {
            for (String suffix : List.of("-old", "-recent")) {
                String id = placement.sessionId() + suffix;
                tx.executeWithoutResult(status -> requests.enqueue(placement, id, exchange("/relay"), 60_000));
            }
        }
        long now = JdbcHarnessPlacementStore.now(jdbc);
        jdbc.update("UPDATE ma_harness_request SET deadline = ? WHERE request_id LIKE '%-old'",
                now - JdbcHarnessRequestStore.RETENTION_MILLIS - 1_000);
        jdbc.update("UPDATE ma_harness_request SET deadline = ? WHERE request_id LIKE '%-recent'", now - 1_000);

        assertThat(sweep()).isEqualTo(2);
        assertThat(jdbc.queryForList("SELECT request_id FROM ma_harness_request ORDER BY request_id", String.class))
                .containsExactly("second-recent", "session-recent");
        assertThat(sweep()).isZero();
    }

    // 【補足】セッションの恒久退役（retired_at 設定）後、ManagedSessionRetirementStore.deleteOwnerBatch を
    // バッチサイズ 2 で「消すものが無くなる（false が返る）まで」繰り返すと、退役セッションの要求だけが消え、
    // 他セッション（kept）の要求は残ることを確認する。少しずつ消すのは大量削除で DB を長時間ロックしないため【推測】。
    @Test
    void permanentRetirementDeletesOnlyTheRetiredSessionsItems() {
        var sessions = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc);
        for (String session : List.of("retiring", "kept")) {
            tx.executeWithoutResult(status -> new ExtensionRecordJournal(sessions, TENANT, "workspace", session).open());
            for (int i = 0; i < 3; i++) {
                jdbc.update("INSERT INTO ma_harness_request (tenant_id, session_id, request_id, placement_epoch,"
                        + " holder_boot_id, method, path, headers_json, state, deadline, gmt_create, gmt_modified)"
                        + " VALUES (?, ?, ?, 1, 'boot-a', 'POST', '/relay', '{}', 'PENDING', 1, 1, 1)",
                        TENANT, session, session + "-" + i);
            }
        }
        jdbc.update("UPDATE ma_session SET retired_at = 1 WHERE tenant_id = ? AND session_id = ?", TENANT, "retiring");
        boolean deleted = true;
        for (int round = 0; round < 100 && deleted; round++) {
            deleted = Boolean.TRUE.equals(tx.execute(status ->
                    ManagedSessionRetirementStore.deleteOwnerBatch(jdbc, TENANT, "retiring", 2)));
        }
        assertThat(deleted).isFalse();
        assertThat(jdbc.queryForList("SELECT request_id FROM ma_harness_request ORDER BY request_id", String.class))
                .containsExactly("kept-0", "kept-1", "kept-2");
    }

    // 【補足】以下はテスト用ヘルパー。ストア操作は実運用と同じくトランザクション（tx）内で実行する。
    // deliver の既定は上限 100 件・本文 16MiB（16L << 20）。
    private void session(String session) {
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, gmt_create, gmt_modified)"
                + " VALUES (?, ?, 'qwen-code', 1, 1)", TENANT, session);
    }

    private Placement assign(String session, String instance, String boot) {
        return tx.execute(status -> placements.assign(TENANT, session, instance, boot));
    }

    private List<Request> deliver(JdbcHarnessRequestStore store, String boot) {
        return deliver(store, boot, 100);
    }

    private List<Request> deliver(JdbcHarnessRequestStore store, String boot, int limit) {
        return deliver(store, boot, limit, 16L << 20);
    }

    private List<Request> deliver(JdbcHarnessRequestStore store, String boot, int limit, long maxBodyBytes) {
        return tx.execute(status -> store.deliver(boot, limit, maxBodyBytes));
    }

    private Outcome close(String requestId) {
        return tx.execute(status -> requests.close(TENANT, requestId));
    }

    private int sweep() {
        return tx.execute(status -> requests.sweep(100));
    }

    private boolean reply(JdbcHarnessRequestStore store, String requestId, String boot, Reply reply) {
        return Boolean.TRUE.equals(tx.execute(status -> store.reply(TENANT, requestId, boot, reply)));
    }

    private static Exchange exchange(String path) {
        return new Exchange("POST", path, Map.of("Content-Type", "application/json"),
                bytes("{\"decision\":\"approve\"}"));
    }

    private static byte[] bytes(String text) {
        return text.getBytes(StandardCharsets.UTF_8);
    }
}
