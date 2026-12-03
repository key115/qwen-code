/**
 * Copyright 2026 Alibaba Group
 * SPDX-License-Identifier: Apache-2.0
 */

package com.alibaba.qwen.code.managedagent;
// 【補足】このファイルの役割: エージェントチームの「メンバー側」から共有タスクボードを操作するコマンド
// （member command）を、実 MySQL・Spring Boot サーバー・配布版 CLI の Hosted Harness で端から端まで検証する結合テスト。
// - メンバー（子 Session）が task_create / task_update / task_list を呼ぶと、その操作は session_command
//   レコードとしてメンバー側に planned で記録され、リレー（message relay）がリーダー Session へ引き渡して実行し、
//   結果をメンバーへ返す（planned → accepted → consumed）。ボード自体はリーダー Session にだけ存在する。
// - 2 つ目のテストでは、コマンドの応答待ち中に Harness プロセスを強制終了・再起動しても、新しいワーカーが
//   Session を引き継いで待機を再開し、結果が失われないことを確認する。
// - モデルは本物を使わず、このクラス内の HttpServer（modelReply）が台本どおりのツール呼び出しを返す。
// リーダー側の検証は HostedTeamLeadMySqlIT が担当する。

import com.alibaba.qwen.code.managedagent.api.AuthenticatedTenantActor;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import jakarta.servlet.Filter;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletRequestWrapper;
import org.awaitility.core.ConditionFactory;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.api.extension.AfterTestExecutionCallback;
import org.junit.jupiter.api.extension.RegisterExtension;
import org.junit.jupiter.api.io.CleanupMode;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.boot.builder.SpringApplicationBuilder;
import org.springframework.boot.web.servlet.FilterRegistrationBean;
import org.springframework.boot.web.servlet.context.ServletWebServerApplicationContext;
import org.springframework.core.Ordered;
import org.springframework.dao.CannotAcquireLockException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.scheduling.concurrent.ThreadPoolTaskScheduler;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.PosixFilePermissions;
import java.security.Principal;
import java.time.Duration;
import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CopyOnWriteArraySet;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

import static com.alibaba.qwen.code.managedagent.HostedGateTestSupport.reservePort;
import static org.assertj.core.api.Assertions.assertThat;
import static org.awaitility.Awaitility.await;

/**
 * H4e-b3: the member board commands end to end. A real Spring server on
 * MySQL drives the packaged Hosted Harness through its own
 * HarnessConnector, with the embedded Runtime Broker behind the relay's
 * command pass; only the model is scripted. The lead creates a team and
 * launches two named members. Each member's scripted answers carry the
 * board tools as commands, so each member writes the board and then
 * reads it back through the relay (`planned` on the member, a H4e-b3
 * receipt on the lead, `accepted` and `consumed` back on the member);
 * the lead's own board read shows both writes. One after another:
 * alice's in-progress auto-claim and bob's plain create. A third member
 * commits a command and parks, her Harness dies, the new worker wakes
 * her wait, and the relay's answer after that lands her report anyway.
 *
 * H4e-b3。メンバーのボード操作を端から端まで検証する。MySQL 上の Spring サーバーが自身の
 * HarnessConnector で同梱 Hosted Harness を動かし、リレーのコマンド処理の先には組み込み Runtime
 * Broker を置く。モデルだけはスクリプトで動かす。リーダーがチームと名前付きメンバー二人を作成
 * する。各メンバーのモデル応答はボードツールをコマンドとして含み、メンバーがリレー経由でボードに
 * 書き込み、読み戻す。メンバー側の planned、リーダー側の H4e-b3 の受領記録、メンバー側の
 * accepted と consumed を経て、リーダーの読み取りにも双方の書き込みが見える。alice
 * の進行中タスクの自動取得、bob の通常の作成の順に行う。三人目はコマンドをコミットして保留した
 * 後に Harness が停止するが、新しいワーカーが待機を再開し、リレーの応答でそのメンバーの報告が
 * 届く。
 */
class HostedTeamMemberCommandMySqlIT {
    private static final String TOKEN = "h4eb3-fixture";
    private static final String DIGEST = "sha256:" + "b".repeat(64);
    // 【補足】MEMBER: メンバーのプロンプト "H4EB3_CMD_MEMBER_<名前>_<動作>" から名前を取り出す。
    // TEAMMATE: リーダーに届く報告の <teammate>名前</teammate> ラベルを取り出す。
    private static final Pattern MEMBER = Pattern.compile(
            "H4EB3_CMD_MEMBER_([a-z]+)_([A-Z]+)");
    private static final Pattern TEAMMATE = Pattern.compile(
            "<teammate>([^<]+)</teammate>");

    private final ObjectMapper json = new ObjectMapper();
    private final HttpClient http = HttpClient.newHttpClient();
    private final String tenant = UUID.randomUUID().toString();
    private final AtomicReference<Throwable> modelFailure =
            new AtomicReference<>();
    // Member reports seen by the scripted lead across her wake turns. A
    // wake turn's request names only the report that woke it — the tags
    // never accumulate across turns, so the record of "every report has
    // arrived" is a cross-request accumulation, not a per-request parse.
    // スクリプトで動くリーダーが複数のウェイクターンを通して観測したメンバーの報告。
    // 各要求が示すのはその起動の原因となった報告だけで、ターン間でタグは蓄積しない。「全報告が届いた」
    // という記録は要求ごとの解析ではなく、複数の要求をまたいで集約する。
    private final Set<String> seenReports = new CopyOnWriteArraySet<>();
    // 【補足】bobLaunched / boardReadFired: リーダーの台本で「bob の起動」「ボードの読み取り」を一度だけ
    // 行うためのフラグ。compareAndSet(false, true) で最初の 1 回だけ true を返す（スレッド安全）。
    private final AtomicBoolean bobLaunched = new AtomicBoolean();
    private final AtomicBoolean boardReadFired = new AtomicBoolean();
    @TempDir(cleanup = CleanupMode.ON_SUCCESS)
    private Path temporary;
    private ServletWebServerApplicationContext spring;
    private HttpServer model;
    private ExecutorService modelThreads;
    private volatile String leadSession;
    private volatile Process harness;
    private volatile JdbcTemplate jdbc;
    private int harnessPort;
    private int brokerPort;
    private int port;

    // 【補足】テスト失敗時に harness.log の末尾 20,000 文字を出力する JUnit 5 拡張。
    @RegisterExtension
    final AfterTestExecutionCallback harnessLogOnFailure = context -> {
        Path log = temporary.resolve("harness.log");
        if (context.getExecutionException().isPresent()
                && Files.exists(log)) {
            String text = Files.readString(log);
            System.out.println("--- harness.log (tail) ---\n"
                    + text.substring(Math.max(0, text.length() - 20_000)));
        }
    };

    // 【補足】各テスト後の後片付け: Harness → Spring → 模擬モデルサーバーの順に停止する。
    @AfterEach
    void tearDown() throws Exception {
        if (harness != null) {
            harness.destroy();
            harness.waitFor(20, TimeUnit.SECONDS);
        }
        if (spring != null) {
            spring.close();
        }
        if (model != null) {
            model.stop(0);
        }
        if (modelThreads != null) {
            modelThreads.shutdownNow();
        }
    }

    /**
     * Two members write the board with member commands and read it back:
     * alice's task opens pending and turns in-progress with her as its
     * owner when she claims it, bob's second task stays pending; the
     * lead's own board read shows both. The members' outbox entries all
     * settle consumed on their journals, and the lead never sees a
     * session_command it did not receipt.
     *
     * alice と bob がメンバーコマンドでボードに書き込み、読み戻す。alice のタスクは pending
     * で作成され、自身が取得すると所有者 alice の in-progress になる。bob の二番目のタスクは
     * pending のままで、リーダーの読み取りには両方が現れる。メンバーの送信箱はそれぞれのジャーナル
     * で consumed まで確定し、リーダーが受領していない session_command を見ることはない。
     */
    @Test
    // Kept below the ~295 s its waits add up to: every Hosted*IT class
    // runs in one failsafe fork, and this class's ceilings together must
    // leave that fork its budget (scripts/tests/hosted-process-ci.test.js).
    // A case cut here still reports the wait it was in: every Awaitility
    // wait goes through waiting(), which fails on the @Timeout's
    // interrupt, and the raw waits left (Process.waitFor, the relay
    // hold's latch, HttpClient.send) throw on that interrupt too.
    // 待機時間の合計は約 295 秒だが、ケースの上限はそれより短くする。すべての Hosted*IT が一つの
    // Failsafe フォークを使い、このクラスの上限の合計もフォーク全体の時間内に収めるためである
    // （scripts/tests/hosted-process-ci.test.js）。打ち切られても待機中だった条件を報告できる。
    // Awaitility の待機はすべて waiting() を通り、@Timeout の割り込みで失敗する。
    // 残る Process.waitFor、リレー保留のラッチ、HttpClient.send も割り込み時は例外を投げる。
    @Timeout(240)
    void membersReadAndWriteTheBoardTheirLeadReads() throws Exception {
        // 【補足】流れ: リーダーが team_create → alice を起動。alice はタスク作成 → 自分で in_progress に取得 → 一覧。
        // alice の報告が届いたら bob を起動し、bob はタスク作成 → 一覧。両者の報告が揃ったらリーダーが task_list。
        // その後、ボード（リーダー側の team_task レコード）の内容と、session_command が全て消化済みであることを確認する。
        boot();
        String lead = createLead("H4EB3_CMD_LIFECYCLE");
        waiting().atMost(Duration.ofSeconds(180))
                .pollInterval(Duration.ofSeconds(1)).untilAsserted(() -> {
                    assertNoModelFailure();
                    assertNoFailedTurn(lead);
                    assertNoFailedChild(lead);
                    assertThat(seenReports)
                            .containsAll(List.of("alice", "bob"));
                });

        List<Map<String, Object>> board = rows(lead, "team_task");
        assertThat(board).hasSize(2);
        JsonNode aliceTask = board.stream()
                .filter(row -> "Audit one".equals(
                        body(row).path("subject").asText()))
                .findFirst().map(this::body).orElse(null);
        JsonNode bobTask = board.stream()
                .filter(row -> "Doc sync".equals(
                        body(row).path("subject").asText()))
                .findFirst().map(this::body).orElse(null);
        assertThat(aliceTask).isNotNull();
        assertThat(aliceTask.path("status").asText())
                .isEqualTo("in_progress");
        assertThat(aliceTask.path("owner").asText()).isEqualTo("alice");
        assertThat(bobTask).isNotNull();
        assertThat(bobTask.path("status").asText()).isEqualTo("pending");
        assertThat(bobTask.path("owner").asText()).isEqualTo("null");

        // Every member's command did the full pass: handover → execute →
        // answered → consumed, never left pending.
        // 各メンバーのコマンドは引き渡し、実行、answered、consumed の全段階を通過し、保留中には残ら
        // ない。
        int stalled = jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_session_record"
                        + " WHERE tenant_id = ? AND domain = 'session_command'"
                        + " AND delivery_state IN ('planned', 'accepting')",
                Integer.class, tenant);
        assertThat(stalled).isZero();
        closeAndSettle(lead);
    }

    /**
     * carol commits her command and parks; the Harness dies while her
     * command is still planned, the new worker takes her Session over and
     * resumes the parked wait, the relay hands the command over and
     * executes it, and her report still lands — the relay's answer never
     * asked the dead process anything. The relay is held from the start,
     * so the kill always lands mid-wait (without the hold carol finishes
     * long before the lead's Turn settles, and the restart interrupts
     * nothing), and it is released only after a new writer generation
     * holds her Session, so the reply folds into the wait the dead
     * generation parked.
     *
     * carol がコマンドをコミットして保留し、planned の間に Harness を停止する。新しいワーカーが
     * Session を引き継いで待機を再開し、リレーがコマンドを引き渡して実行した後に報告も届く。
     * 応答を得るために停止したプロセスへは問い合わせない。最初からリレーを保留して必ず待機中に停止
     * させる。保留しなければリーダーの Turn が確定する前に carol が完了し、再起動が何も中断しない。
     * 新しい書き込み世代が Session を保持してから解放し、停止した世代が保留した待機に応答を反映
     * する。
     */
    @Test
    // Kept below the ~465 s its waits add up to, for the fork budget
    // described on the board case.
    // ボードのケースで示したフォークの時間配分に従い、各待機の合計約 465 秒より短い上限を設定する。
    @Timeout(180)
    void memberHarnessRestartDuringCommandWait() throws Exception {
        // 【補足】流れ（番号は実行順）:
        // 1. リレーを保留（holdMessageRelay）してからリーダーを作成。carol は task_create をコマンドとしてコミットし、
        //    await_command チェックポイントで応答待ち（parked）になる。
        // 2. リーダーの Turn が確定し、carol のコマンドが planned のままであることを確認して、その時点の書き込み世代を記録。
        // 3. Harness（とその子孫）を強制終了し、新しい Harness を起動する。
        // 4. 新しいワーカーが carol の Session を引き継ぎ、書き込み世代（writer_generation）が増えるまで待つ。
        // 5. リレーを解放し、carol の報告がリーダーに受理され、コマンドが consumed になることを確認する。
        boot();
        CountDownLatch releaseRelay = holdMessageRelay();
        try {
            String lead = createLead("H4EB3_CMD_RESTART");
            // The lead's own Turn must have settled before the kill: a
            // Harness dying mid-model-round loses that Turn for good (its
            // input re-drives as a fresh one), and a FAILED row would
            // break the acceptance below. carol's command cannot move
            // while the relay is held, so it is still planned.
            // リーダー自身の Turn は強制終了前に確定する必要がある。モデルのラウンド中に Harness
            // が停止すると元の Turn は失われ、入力は新しい Turn として再試行される。FAILED 行は後続の
            // 受け入れ条件を満たさない。リレーを保留している間、carol のコマンドは planned のままである。
            waiting().atMost(Duration.ofSeconds(60))
                    .pollInterval(Duration.ofMillis(200)).untilAsserted(() -> {
                        assertNoModelFailure();
                        assertNoFailedTurn(lead);
                        assertNoFailedChild(lead);
                        assertThat(openTurns(lead)).isEmpty();
                        assertThat(parkedOnCommand(onlyChildOf(lead))).isTrue();
                        List<JsonNode> commands = commandsOf(lead, "carol");
                        assertThat(commands).hasSize(1);
                        assertThat(commands.get(0).path("run").path("delivery")
                                .path("state").asText()).isEqualTo("planned");
                    });
            String carol = onlyChildOf(lead);
            long parkedGeneration = writerGeneration(carol);

            harness.descendants().forEach(ProcessHandle::destroyForcibly);
            harness.destroyForcibly();
            harness.waitFor(20, TimeUnit.SECONDS);
            startHarness();
            // The relay goes on only once the takeover holds carol's
            // Session: while it is held, nothing but the coordinator's
            // takeover load can fence the dead generation. A relay attach
            // that wins the load race instead gets the takeover's load
            // refused (409 hosted_session_already_attached) and deferred a
            // full backoff step — a separate race this case does not pin.
            // リレーを進めるのは、引き継ぎ側が carol の Session を保持した後に限る。リレーの保留中に古い
            // 世代を排除できるのはコーディネーターの引き継ぎロードだけである。リレーの接続がロード競合に
            // 勝つと、引き継ぎロードは 409 hosted_session_already_attached となり、バックオフ一回分延期さ
            // れる。この別の競合はここでは検査しない。
            waiting().atMost(Duration.ofSeconds(100))
                    .pollInterval(Duration.ofMillis(500)).untilAsserted(() ->
                            assertThat(writerGeneration(carol))
                                    .isGreaterThan(parkedGeneration));
            releaseRelay.countDown();

            waiting().atMost(Duration.ofSeconds(110))
                    .pollInterval(Duration.ofSeconds(1)).untilAsserted(() -> {
                        assertNoModelFailure();
                        assertNoFailedTurn(lead);
                        assertNoFailedChild(lead);
                        // Her report after the dead generation is durable on
                        // the lead's journal: the result was accepted, never
                        // asked of the dead process.
                        // 旧世代の停止後の carol の報告が、リーダーのジャーナルに永続化されている。
                        // 結果は受け入れ済みで、停止したプロセスへの問い合わせはない。
                        assertThat(childResultAccepted(lead)).isTrue();
                        List<JsonNode> commands = commandsOf(lead, "carol");
                        assertThat(commands).hasSize(1);
                        assertThat(commands.get(0).path("run").path("delivery")
                                .path("state").asText()).isEqualTo("consumed");
                    });
            closeAndSettle(lead);
        } finally {
            releaseRelay.countDown();
        }
    }

    /**
     * Holds the session message relay: its scheduler runs one thread, so a
     * task parked on it keeps every scan, and with it every command
     * handover, from running until the latch is released.
     *
     * Session メッセージリレーを保留する。スケジューラーは単一スレッドなので、その上のタスクを待機
     * させるとラッチ解放まですべてのスキャンとコマンドの引き渡しが止まる。
     */
    private CountDownLatch holdMessageRelay() throws InterruptedException {
        // 【補足】SchedulerHold（同パッケージのテスト用ユーティリティ）が、単一スレッドのスケジューラーに
        // ブロックするタスクを投入して走査を止める。戻り値のラッチを countDown() すると再開する。
        return SchedulerHold.hold(spring.getBean(
                "messageRelayScheduler", ThreadPoolTaskScheduler.class),
                Duration.ofSeconds(30));
    }

    /** The writer generation of a Session's journal head. （Session のジャーナルヘッドを保持する書き込み側の世代。） */
    private long writerGeneration(String session) {
        Long generation = jdbc.queryForObject(
                "SELECT writer_generation FROM ma_session_head"
                        + " WHERE tenant_id = ? AND session_id = ?",
                Long.class, tenant, session);
        return generation == null ? 0 : generation;
    }

    // ------------------------------------------------------------ scenario plumbing
    // シナリオの準備

    // 【補足】リーダー Session を作成する。公開 API では作れないため、ストアの内部コマンドでトランザクション内に
    // 作成し、その後マーカー文字列を公開 API の入力メッセージとして送る（Session 準備中の失敗は無視して再試行）。
    private String createLead(String marker) throws Exception {
        TransactionTemplate transaction = new TransactionTemplate(
                spring.getBean(PlatformTransactionManager.class));
        ManagedAgentStore store = spring.getBean(ManagedAgentStore.class);
        transaction.execute(status -> {
            // The trusted internal TeamLead lane: no public Shell gate,
            // the internal team-lead profile ships with its own line
            // (#13674's public Shell gate admits only externally created
            // Shell Session lanes).
            // 信頼済みの内部 TeamLead 経路。内部のチームリーダープロファイルは専用の経路を持ち、公開
            // Shell のゲートを使用しない。#13674 の公開ゲートが受け入れるのは外部で作成した Shell Session
            // の経路に限る。
            var created = store.insertInternalTeamLeadSessionCommand(tenant,
                    "actor", "create-" + marker, DIGEST, null,
                    new WorkspaceSelection("workspace-0", "child"));
            leadSession = created.sessionId();
            return created.sessionId();
        });
        waiting().atMost(Duration.ofSeconds(30))
                .pollInterval(Duration.ofSeconds(1)).ignoreExceptions()
                .untilAsserted(() -> request("POST",
                        "/v1/agents/sessions/" + leadSession + "/events",
                        Map.of("type", "agent.session.input.message",
                                "input",
                                List.of(Map.of("type", "input_text", "text",
                                        marker))),
                        "input-" + marker, 202));
        return leadSession;
    }

    // 【補足】リーダーを公開 API で close し、操作の完了と、テナントに未完了の操作・子 Session 操作・Turn が
    // 残っていないことを確認する（次のテストの Spring コンテキストに残作業を拾わせないため）。
    private void closeAndSettle(String lead) throws Exception {
        // A workspace Session's close operation needs the runtime
        // broker's workspace execution, unavailable under this suite's
        // macOS opt-out (durable-local-process=false); Linux CI answers
        // 202 and runs the operation through.
        // Workspace Session のクローズは Runtime Broker の Workspace 実行を必要とする。macOS 向けに
        // durable-local-process=false としたこのスイートでは利用できず、Linux CI では 202 を返して操作が
        // 完了まで進む。
        JsonNode closed = null;
        try {
            closed = request("POST", "/v1/agents/sessions/" + lead
                    + "/close", null, "close-" + lead, 202);
        } catch (AssertionError failure) {
            if (!String.valueOf(failure.getMessage())
                    .contains("workspace_unavailable")) {
                throw failure;
            }
        }
        if (closed != null) {
            String operation = closed.path("id").asText();
            waiting().atMost(Duration.ofSeconds(20))
                    .pollInterval(Duration.ofMillis(500))
                    .untilAsserted(() ->
                            assertThat(operationStatus(lead, operation))
                                    .isEqualTo("completed"));
        }
        waiting().atMost(Duration.ofSeconds(20))
                .pollInterval(Duration.ofMillis(500)).untilAsserted(() -> {
                    assertThat(jdbc.queryForList(
                            "SELECT operation_kind, state, delivery_state FROM"
                                    + " ma_operation WHERE operation_kind IN ('CLOSE', 'ARCHIVE', 'DELETE', 'CWD_CHANGE', 'ACTION_RESPONSE', 'TASK_CANCEL') AND tenant_id"
                                    + " = ? AND delivery_state IN ('PENDING',"
                                    + " 'LEASED', 'BLOCKED')", tenant))
                            .isEmpty();
                    // close_debt means the member's result was delivered
                    // and only her Workspace close is owed — the only
                    // terminal shape that path can take anywhere this
                    // fixture's runtime broker keeps workspace execution
                    // off, macOS and CI alike.
                    // close_debt はメンバーの結果は配送済みで、Workspace のクローズだけが残っていることを
                    // 示す。フィクスチャーの Runtime Broker で Workspace 実行が無効なら、この経路が取れる終端
                    // の形は macOS、CI のどちらでもこれだけである。
                    assertThat(jdbc.queryForList(
                            "SELECT operation_id AS child_run_id, state FROM"
                                    + " ma_operation WHERE operation_kind IN ('CHILD_SESSION_START', 'CHILD_SESSION_CLOSE') AND"
                                    + " tenant_id = ? AND state NOT IN"
                                    + " ('done','orphaned','unknown',"
                                    + " 'close_debt')", tenant)).isEmpty();
                    assertThat(jdbc.queryForList(
                            "SELECT session_id, status FROM ma_turn"
                                    + " WHERE tenant_id = ? AND status NOT IN"
                                    + " ('COMPLETED', 'FAILED', 'CANCELLED')",
                            tenant)).isEmpty();
                });
    }

    // ------------------------------------------------------------ the model
    // モデル

    // 【補足】模擬モデル（OpenAI 互換 /v1/chat/completions）のハンドラー。最初のユーザーメッセージの
    // マーカーでメンバー／リーダー（LIFECYCLE / RESTART）を判別し、それぞれの台本（memberPlan / leadPlan）の
    // 次の一手を SSE で返す。
    private void modelReply(HttpExchange exchange) throws IOException {
        try {
            JsonNode body = json.readTree(exchange.getRequestBody());
            String first = firstUserText(body);
            Matcher member = MEMBER.matcher(first);
            if (member.find()) {
                String name = member.group(1);
                reply(exchange, memberPlan(name, body));
                return;
            }
            if (first.contains("H4EB3_CMD_LIFECYCLE")) {
                reply(exchange, leadPlan("LIFECYCLE", body));
                return;
            }
            if (first.contains("H4EB3_CMD_RESTART")) {
                reply(exchange, leadPlan("RESTART", body));
                return;
            }
            throw new AssertionError("Unknown model request: " + first);
        } catch (Exception | AssertionError failure) {
            modelFailure.compareAndSet(null, failure);
            try {
                // Never synthesize a tool call on the way out: a fixture
                // failure ends the Turn quietly while the latch reports it.
                // 終了時にツール呼び出しを合成してはいけない。フィクスチャーが失敗したら Turn は静かに終わら
                // せ、ラッチで失敗を報告する。
                reply(exchange, List.of());
            } catch (Exception ignored) {
            }
        } finally {
            exchange.close();
        }
    }

    /**
     * The lead's next move: create the team, launch the members as their
     * rule says (a member launch beside a team create is its batch
     * refusal), read the board once every report has arrived, then end.
     * bob launches only after alice's own report has landed: a wake that
     * arrives beside a busy Turn rides its followUp and settles tagged
     * but unrendered, so every member wake must find the lead idle for
     * its tag to reach a model request (and the lead-list that reads the
     * board after both).
     *
     * リーダーはチームを作成し、各メンバーを規則に従って起動し、すべての報告がそろったらボードを読
     * んで終了する。チーム作成と同じバッチでのメンバー起動は拒否される。bob は alice の報告が届いた
     * 後に起動する。処理中の Turn と同時にウェイクが来ると、その followUp に入り、タグは付くが
     * レンダリングされないまま確定するためである。タグをモデル要求に含め、両方の報告後にボードを読む
     * には、各メンバーのウェイク時にリーダーがアイドルである必要がある。
     */
    private Step leadPlan(String kind, JsonNode body) {
        // 【補足】rounds はリクエスト内のツール結果（role=tool）の数＝これまでに何手進んだか。
        // ウェイク前（まだ誰も報告していない）は rounds=0 で team_create、rounds=1 でメンバー起動、それ以降は空応答で終了。
        long rounds = countRoleTool(body);
        seenReports.addAll(reportedIn(body));
        Set<String> reported = new LinkedHashSet<>(seenReports);
        boolean wake = List.of("alice", "bob", "carol").stream()
                .anyMatch(reported::contains);
        if (!wake) {
            if (rounds == 0) {
                return new Step(List.of(call("lead-create", "team_create",
                        Map.of("team_name", "review"))), null);
            }
            if (rounds == 1) {
                return new Step(List.of("LIFECYCLE".equals(kind)
                        ? call("lead-alice", "agent",
                                Map.of("description", "alice review",
                                        "prompt",
                                        "H4EB3_CMD_MEMBER_alice_DONE audit one",
                                        "name", "alice"))
                        : call("lead-carol", "agent",
                                Map.of("description", "carol review",
                                        "prompt",
                                        "H4EB3_CMD_MEMBER_carol_DONE slow audit",
                                        "name", "carol"))), null);
            }
            return new Step(List.of(), null);
        }
        if ("LIFECYCLE".equals(kind)) {
            if (reported.containsAll(List.of("alice", "bob"))
                    && boardReadFired.compareAndSet(false, true)) {
                return new Step(
                        List.of(call("lead-list", "task_list", Map.of())),
                        null);
            }
            if (reported.contains("alice")
                    && bobLaunched.compareAndSet(false, true)) {
                return new Step(List.of(call("lead-bob", "agent",
                        Map.of("description", "bob review", "prompt",
                                "H4EB3_CMD_MEMBER_bob_DONE doc sync",
                                "name", "bob"))), null);
            }
            return new Step(List.of(), null);
        }
        return new Step(List.of(), null);
    }

    /** The member names whose reports have reached the lead in this body. （この本体でリーダーに報告が届いたメンバーの名前。） */
    private static Set<String> reportedIn(JsonNode body) {
        Set<String> names = new LinkedHashSet<>();
        for (JsonNode message : body.path("messages")) {
            if (!"user".equals(message.path("role").asText())) {
                continue;
            }
            names.addAll(teammates(message.toString()));
        }
        return names;
    }

    /**
     * A member's Turn plan: first its board calls, then its report text.
     * Alice claims the task her own create minted — her create's reply is
     * read for its number, so bob's write in flight never re-homes it.
     *
     * メンバーの Turn はボード操作に続いて報告テキストを返す。alice は自分の作成結果からタスク番号を
     * 読み取り、そのタスクを取得する。これで bob の書き込みが同時進行しても、担当タスクが入れ替わら
     * ない。
     */
    private Step memberPlan(String name, JsonNode body) {
        long results = countRoleTool(body);
        switch (name) {
            case "alice" -> {
                if (results == 0) {
                    return new Step(List.of(call("alice-create", "task_create",
                            Map.of("subject", "Audit one",
                                    "description", "audit one"))), null);
                }
                if (results == 1) {
                    return new Step(List.of(call("alice-claim", "task_update",
                            Map.of("taskId", createdNumber(body), "status",
                                    "in_progress")),
                            call("alice-list", "task_list", Map.of())), null);
                }
                return new Step(List.of(), reportFor(name));
            }
            case "bob" -> {
                if (results == 0) {
                    return new Step(List.of(
                            call("bob-create", "task_create",
                                    Map.of("subject", "Doc sync",
                                            "description", "sync the docs")),
                            call("bob-list", "task_list", Map.of())), null);
                }
                return new Step(List.of(), reportFor(name));
            }
            case "carol" -> {
                if (results == 0) {
                    return new Step(List.of(call("carol-create", "task_create",
                            Map.of("subject", "Slow audit",
                                    "description", "a slow audit"))), null);
                }
                return new Step(List.of(), reportFor(name));
            }
            default -> throw new AssertionError("Unknown member " + name);
        }
    }

    private record Step(List<Map<String, Object>> calls, String text) {
    // 【補足】模擬モデルの 1 回分の応答: ツール呼び出しの並び（calls）か最終テキスト（text）。
    }

    /** A tool answer as plain text, whatever JSON escaping carried it.
     * JSON でのエスケープ形式にかかわらず、ツールの応答をプレーンテキストとして取得する。
     */
    private static String plain(String text) {
        String out = text;
        for (int pass = 0; pass < 4; pass++) {
            out = out.replace("\\\\", "\\").replace("\\\"", "\"")
            .replace("\\n", "\n");
        }
        return out;
    }

    /** The number a member's own task_create opened, from its reply.
     * メンバー自身の task_create が開いたタスクの番号を、その応答から取得する。
     */
    private String createdNumber(JsonNode body) {
        for (JsonNode message : body.path("messages")) {
            if (!"tool".equals(message.path("role").asText())) {
                continue;
            }
            String text = plain(message.path("content").toString());
            Matcher number = Pattern.compile(
                    "Task #(\\d+) created").matcher(text);
            if (number.find()) {
                return number.group(1);
            }
        }
        throw new AssertionError("member task_create reply lacks its number");
    }

    /** A member's final text after its calls: her result to the leader. （メンバーが一連の呼び出しの後に返す最終テキスト。リーダー宛ての結果である。） */
    private static String reportFor(String name) {
        return name.toUpperCase() + "_REPORT all clean";
    }

    // 【補足】リクエスト内のツール結果（role=tool）の件数を数える。台本の進行位置の判定に使う。
    private static long countRoleTool(JsonNode body) {
        long results = 0;
        for (JsonNode message : body.path("messages")) {
            if ("tool".equals(message.path("role").asText())) {
                results += 1;
            }
        }
        return results;
    }

    private static Map<String, Object> call(String id, String name,
            Map<String, Object> args) {
        return Map.of("id", id, "name", name, "args", args);
    }

    // 【補足】OpenAI 互換の SSE 応答を作る。1 つ目のチャンクで内容（テキストまたは tool_calls）、2 つ目で
    // finish_reason（"stop" / "tool_calls"）を送り、"data: [DONE]" で終える。
    private void reply(HttpExchange exchange, Step step) throws IOException {
        reply(exchange, step.calls(), step.text());
    }

    private void reply(HttpExchange exchange,
            List<Map<String, Object>> calls) throws IOException {
        reply(exchange, calls, null);
    }

    private void reply(HttpExchange exchange,
            List<Map<String, Object>> calls, String text) throws IOException {
        ObjectNode chunk = json.createObjectNode().put("id", "h4eb3")
                .put("object", "chat.completion.chunk").put("created", 0)
                .put("model", "h4eb3-fixture");
        ObjectNode choice = chunk.putArray("choices").addObject()
                .put("index", 0);
        ObjectNode delta = choice.putObject("delta").put("role",
                "assistant");
        if (calls.isEmpty()) {
            delta.put("content", text == null ? "" : text);
        } else {
            ArrayNode toolCalls = delta.putArray("tool_calls");
            for (int index = 0; index < calls.size(); index++) {
                Map<String, Object> call = calls.get(index);
                toolCalls.addObject().put("index", index)
                        .put("id", call.get("id").toString())
                        .put("type", "function")
                        .putObject("function")
                        .put("name", call.get("name").toString())
                        .put("arguments",
                                json.writeValueAsString(call.get("args")));
            }
        }
        choice.putNull("finish_reason");
        String first = "data: " + json.writeValueAsString(chunk) + "\n\n";
        choice.putObject("delta");
        choice.put("finish_reason", calls.isEmpty() ? "stop" : "tool_calls");
        byte[] response = (first + "data: "
                + json.writeValueAsString(chunk) + "\n\ndata: [DONE]\n\n")
                .getBytes(StandardCharsets.UTF_8);
        exchange.getResponseHeaders().set("Content-Type",
                "text/event-stream");
        exchange.sendResponseHeaders(200, response.length);
        exchange.getResponseBody().write(response);
    }

    // ------------------------------------------------------------- queries
    // 照会処理（モデル要求や DB から状態を読み取るヘルパー群）

    // 【補足】"H4EB3_" マーカーを含む最初のユーザーメッセージ（シナリオ・メンバー判別用）を返す。
    private static String firstUserText(JsonNode body) {
        for (JsonNode message : body.path("messages")) {
            if (!"user".equals(message.path("role").asText())) {
                continue;
            }
            String text = message.path("content").isTextual()
                    ? message.path("content").asText()
                    : message.path("content").toString();
            if (text.contains("H4EB3_")) {
                return text;
            }
        }
        return "";
    }

    // 【補足】<teammate>名前</teammate> を集める（JSON エスケープされた < > も元に戻して照合）。
    private static Set<String> teammates(String text) {
        Set<String> names = new LinkedHashSet<>();
        Matcher matcher = TEAMMATE.matcher(text.replace("\\u003c", "<")
                .replace("\\u003e", ">"));
        while (matcher.find()) {
            names.add(matcher.group(1));
        }
        return names;
    }

    /** Every command chain a member committed, newest revision each.
     * メンバーがコミットしたすべてのコマンド系列について、それぞれの最新リビジョンを返す。
     */
    private List<JsonNode> commandsOf(String lead, String member) {
        // 【補足】実装上は、子 Session を順に見て session_command を持つ最初の子のコマンドを返す（チーム状態に
        // member の名前が含まれることだけ確認しており、どの子が member 本人かは照合していない）。
        // メンバーが 1 人だけの再起動テストで使う前提の簡略化と考えられる【推測】。
        List<String> children = jdbc.queryForList(
                "SELECT session_id FROM ma_session"
                        + " WHERE tenant_id = ? AND parent_session_id = ?",
                String.class, tenant, lead);
        for (String child : children) {
            List<Map<String, Object>> commands = rows(child,
                    "session_command");
            if (!commands.isEmpty()) {
                JsonNode task = team(lead);
                if (task != null && task.toString().contains("\"" + member
                        + "\"")) {
                    List<JsonNode> out = new ArrayList<>();
                    for (Map<String, Object> row : commands) {
                        out.add(body(row));
                    }
                    return out;
                }
            }
        }
        return List.of();
    }

    // 【補足】Session レコード（ma_session_record）を domain 指定で取得し、本体 JSON（ma_resource）も結合して返す。
    private List<Map<String, Object>> rows(String session, String domain) {
        return jdbc.queryForList(
                "SELECT r.record_id, r.revision, CAST(res.inline_bytes AS CHAR)"
                        + " AS body FROM"
                        + " ma_session_record r"
                        + " JOIN ma_resource res ON"
                        + " res.tenant_id = r.tenant_id AND res.session_id = r.session_id"
                        + " AND res.resource_id = r.record_resource_id"
                        + " WHERE r.tenant_id = ? AND r.session_id = ?"
                        + " AND r.domain = ? ORDER BY r.record_id",
                tenant, session, domain);
    }

    private JsonNode body(Map<String, Object> row) {
        try {
            return json.readTree(row.get("body").toString());
        } catch (IOException failure) {
            throw new AssertionError(failure);
        }
    }

    private JsonNode team(String session) {
        List<Map<String, Object>> rows = rows(session, "team_state");
        return rows.isEmpty() ? null : body(rows.get(0));
    }

    private String operationStatus(String session, String operation)
            throws Exception {
        return request("GET", "/v1/agents/sessions/" + session + "/operations/"
                + operation, null, null, 200).path("status").asText();
    }

    private void assertNoModelFailure() {
        Throwable failure = modelFailure.get();
        if (failure != null) {
            throw new IllegalStateException("The model fixture failed",
                    failure);
        }
    }

    private void assertNoFailedChild(String lead) {
        for (Map<String, Object> row : rows(lead, "child_run")) {
            JsonNode run = body(row);
            if ("failed".equals(run.at("/run/state").asText())) {
                throw new IllegalStateException("A member failed: " + run);
            }
        }
    }

    private void assertNoFailedTurn(String session) {
        List<Map<String, Object>> failed = jdbc.queryForList(
                "SELECT turn_id, error_code FROM ma_turn"
                        + " WHERE tenant_id = ? AND session_id = ?"
                        + " AND status = 'FAILED'",
                tenant, session);
        if (!failed.isEmpty()) {
            throw new IllegalStateException("Turns failed: " + failed);
        }
    }

    /**
     * The session's in-flight Turns: every terminal write (SETTLED,
     * FAILED, CANCELLED) sets completed_at.
     *
     * セッションの進行中のターン。終端状態（SETTLED、FAILED、CANCELLED）を書き込むと必ず
     * completed_at が設定される。
     */
    private List<Map<String, Object>> openTurns(String session) {
        return jdbc.queryForList(
                "SELECT turn_id, status FROM ma_turn"
                        + " WHERE tenant_id = ? AND session_id = ?"
                        + " AND completed_at IS NULL",
                tenant, session);
    }

    /** The restart fixture's single member: the lead's only child. （再起動テストに登場する唯一のメンバー。リーダーの子はこのメンバーだけである。） */
    private String onlyChildOf(String lead) {
        List<String> children = jdbc.queryForList(
                "SELECT session_id FROM ma_session"
                        + " WHERE tenant_id = ? AND parent_session_id = ?",
                String.class, tenant, lead);
        if (children.size() != 1) {
            throw new IllegalStateException("expected one member session: "
                    + children);
        }
        return children.get(0);
    }

    /** Whether the lead's journal accepted a member result durably. （リーダーのジャーナルがメンバーの結果を永続的に受理したかどうか。） */
    private boolean childResultAccepted(String lead) {
        Integer accepted = jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_session_journal_tx"
                        + " WHERE tenant_id = ? AND session_id = ?"
                        + " AND operation = 'acceptChildResult'",
                Integer.class, tenant, lead);
        return accepted != null && accepted > 0;
    }

    /** Whether the Session parks a Turn on an `await_command` checkpoint.
     * セッションが await_command チェックポイントでターンを保留するかどうか。
     */
    private boolean parkedOnCommand(String session) {
        Integer parked = jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_resource"
                        + " WHERE tenant_id = ? AND session_id = ?"
                        + " AND kind = 'managed-checkpoint'"
                        + " AND CAST(inline_bytes AS CHAR) LIKE"
                        + " '%await_command%'",
                Integer.class, tenant, session);
        return parked != null && parked > 0;
    }

    // ------------------------------------------------------------- the stack
    // テストを構成するサービス

    // 【補足】テスト環境の起動: 一時ディレクトリ準備 → 模擬モデルサーバー起動 → Spring サーバー起動 →
    // Workspace 行・アクセス権行の投入 → Harness 起動。brokerPort は Spring サーバーと同じポート
    // （Runtime Broker が Spring 内に組み込まれているため）。
    private void boot() throws Exception {
        Path cli = Path.of(System.getProperty("qwen.cli.entry",
                "../../dist/cli.js")).toAbsolutePath();
        assertThat(cli).as("Build and bundle the CLI first").isRegularFile();
        String node = System.getProperty("node.executable");
        assertThat(node).as("Pass -Dnode.executable with a Node.js 22+ path")
                .isNotBlank();
        assertThat(System.getProperty("mysql.url"))
                .as("Pass -Dmysql.url for a disposable MySQL schema")
                .isNotBlank();
        temporary = temporary.toRealPath();
        Files.createDirectory(temporary.resolve("broker"),
                PosixFilePermissions.asFileAttribute(
                        PosixFilePermissions.fromString("rwx------")));
        Path workspace = Files
                .createDirectory(temporary.resolve("workspace-a"));
        Files.createDirectory(workspace.resolve("child"));
        // The Runtime Broker resolves its workspace cwd eagerly; the decoy
        // directory must exist before the Spring context asks for it.
        // Runtime Broker は起動時にワークスペースの作業ディレクトリを解決する。Spring コンテキストが参照
        // する前に、おとりのディレクトリを作成しておく。
        Files.createDirectory(temporary.resolve("harness-decoy"));
        port = reservePort();
        harnessPort = reservePort();
        brokerPort = port;
        model = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        modelThreads = Executors.newCachedThreadPool();
        model.setExecutor(modelThreads);
        model.createContext("/v1/chat/completions", this::modelReply);
        model.start();
        startSpring(cli, node, workspace);
        jdbc.update(
                "INSERT INTO ma_workspace (tenant_id, workspace_id,"
                        + " workspace_generation, storage_id, display_name,"
                        + " config_ref, policy_ref, state) VALUES (?,"
                        + " 'workspace-0', 1, 'storage-0', 'H4e-b3', ?, ?,"
                        + " 'ACTIVE')",
                tenant, WorkspaceExecutionProfile.CONFIG_REF,
                WorkspaceExecutionProfile.POLICY_REF);
        jdbc.update(
                "INSERT INTO ma_workspace_access (tenant_id, workspace_id,"
                        + " actor_id, role) VALUES (?, 'workspace-0', ?,"
                        + " 'OPERATOR')",
                tenant, "actor".getBytes(StandardCharsets.UTF_8));
        startHarness();
    }

    // 【補足】Spring Boot サーバーをコマンドライン引数で設定して起動する。durable-local-process=false で
    // 永続ワーカーを使わない構成にしている。認証は authentication() のテスト用フィルターで置き換える。
    private void startSpring(Path cli, String node, Path workspace) {
        List<String> arguments = new ArrayList<>(List.of(
                "--server.address=127.0.0.1", "--server.port=" + port,
                "--spring.datasource.url="
                        + System.getProperty("mysql.url"),
                "--spring.datasource.driver-class-name=com.mysql.cj.jdbc.Driver",
                "--spring.datasource.username=" + System.getProperty("mysql.user"),
                "--spring.datasource.password="
                        + System.getProperty("mysql.password", ""),
                "--qwen.managed-agent.session-store.enabled=true",
                "--qwen.managed-agent.session-store.base-url=http://127.0.0.1:"
                        + port,
                "--qwen.managed-agent.session-store.workspace-id=unused-global-workspace",
                // A dead writer's lease lapses within the member command's
                // own 2-minute bound with room to spare, so the restart
                // case's takeover resumes a wait that is still open.
                // 停止した書き込み元のリースは、メンバーのコマンド自体に定めた 2 分の期限より十分に早く
                // 切れる。このため、再起動後に引き継ぐ時点でも元の待機は続いている。
                "--qwen.managed-agent.session-store.writer-lease-duration=15s",
                "--qwen.managed-agent.harness.enabled=true",
                "--qwen.managed-agent.harness.workspace-files-enabled=true",
                "--qwen.managed-agent.harness.base-url=http://127.0.0.1:"
                        + harnessPort,
                "--qwen.managed-agent.harness.token=" + TOKEN,
                "--qwen.managed-agent.harness.capability-digest=" + DIGEST,
                "--qwen.managed-agent.runtime-broker.enabled=true",
                "--qwen.managed-agent.runtime-broker.token=" + TOKEN,
                "--qwen.managed-agent.runtime-broker.durable-local-process=false",
                "--qwen.managed-agent.runtime-broker.trusted-local-reboot-recovery=false",
                "--qwen.managed-agent.runtime-broker.workspace-cwd="
                        + temporary.resolve("harness-decoy"),
                "--qwen.managed-agent.runtime-broker.state-directory="
                        + temporary.resolve("broker"),
                "--qwen.managed-agent.runtime-broker.credential-key-id=h4eb3-fixture",
                "--qwen.managed-agent.runtime-broker.credential-key="
                        + "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
                "--qwen.managed-agent.runtime-broker.node-executable=" + node,
                "--qwen.managed-agent.runtime-broker.worker-entry=" + cli,
                "--qwen.managed-agent.runtime-broker.cli-entry=" + cli,
                "--qwen.managed-agent.runtime-broker.workspace-mounts[0].tenant-id="
                        + tenant,
                "--qwen.managed-agent.runtime-broker.workspace-mounts[0].storage-id=storage-0",
                "--qwen.managed-agent.runtime-broker.workspace-mounts[0].root="
                        + workspace));
        spring = (ServletWebServerApplicationContext)
                new SpringApplicationBuilder(ManagedAgentServerApplication.class)
                        .initializers(context -> context.getBeanFactory()
                                .registerSingleton("h4eb3Authentication",
                                        authentication()))
                        .run(arguments.toArray(String[]::new));
        jdbc = spring.getBean(JdbcTemplate.class);
    }

    // 【補足】配布版 CLI を "serve --profile hosted-harness" で起動する。再起動テストで複数回呼ばれるので、
    // HOME は毎回新しいディレクトリを作る。settings.json でモデルの接続先を模擬モデルサーバーに向け、
    // 環境変数は PATH 以外を消して開発者環境の影響を排除する。/health が 200 を返すまで待つ。
    private void startHarness() throws Exception {
        String node = System.getProperty("node.executable");
        Path cli = Path.of(System.getProperty("qwen.cli.entry",
                "../../dist/cli.js")).toAbsolutePath();
        Path home = Files.createDirectory(
                temporary.resolve("home-" + UUID.randomUUID()));
        Path config = Files.createDirectory(home.resolve(".qwen"));
        // 【補足】模擬モデルサーバーの URL（settings.json と OPENAI_BASE_URL に設定する）。
        String modelUrl = "http://127.0.0.1:" + model.getAddress().getPort()
                + "/v1";
        Files.writeString(config.resolve("settings.json"),
                json.writeValueAsString(Map.of(
                        "security",
                        Map.of("auth", Map.of("selectedType", "openai")),
                        "model", Map.of("name", "h4eb3-fixture"),
                        "telemetry", Map.of("enabled", false),
                        "modelProviders",
                        Map.of("openai", List.of(Map.of("id", "h4eb3-fixture",
                                "envKey", "OPENAI_API_KEY", "baseUrl",
                                modelUrl))))));
        Path log = temporary.resolve("harness.log");
        ProcessBuilder builder = new ProcessBuilder(node, cli.toString(),
                "serve", "--profile", "hosted-harness", "--http-bridge",
                "--hostname", "127.0.0.1", "--port",
                Integer.toString(harnessPort), "--require-auth", "--no-web",
                "--workspace", temporary.resolve("harness-decoy").toString(),
                "--managed-runtime-broker-url", "http://127.0.0.1:"
                        + brokerPort,
                "--managed-runtime-broker-token", TOKEN)
                .directory(temporary.resolve("harness-decoy").toFile())
                .redirectErrorStream(true).redirectOutput(log.toFile());
        Map<String, String> environment = builder.environment();
        environment.clear();
        if (System.getenv("PATH") != null) {
            environment.put("PATH", System.getenv("PATH"));
        }
        environment.putAll(Map.of(
                    "HOME", home.toString(),
                    "USERPROFILE", home.toString(),
                    "QWEN_HOME", config.toString(),
                    "QWEN_RUNTIME_DIR", temporary.resolve("runtime").toString(),
                    "OPENAI_API_KEY", "fake-local-key",
                    "OPENAI_BASE_URL", modelUrl,
                    "QWEN_SERVER_TOKEN", TOKEN,
                    "QWEN_HOSTED_HARNESS_CAPABILITY_DIGEST", DIGEST));
        environment.put("TMPDIR", temporary.toString());
        environment.put("TMP", temporary.toString());
        environment.put("TEMP", temporary.toString());
        for (String name : List.of("QWEN_CODE_SYSTEM_SETTINGS_PATH",
                "QWEN_CODE_SYSTEM_DEFAULTS_PATH",
                "QWEN_CODE_TRUSTED_FOLDERS_PATH")) {
            environment.put(name,
                        temporary.resolve(name + ".json").toString());
        }
        harness = builder.start();
        waiting().atMost(Duration.ofSeconds(30)).untilAsserted(() -> {
            if (!harness.isAlive()) {
                throw new IllegalStateException(
                        "Hosted Harness exited: " + Files.readString(log));
            }
            int status;
            try {
                // --require-auth gates every route too — the loopback
                // /health probe needs the same bearer as the routes.
                // --require-auth は全ルートに適用される。ループバックの /health プローブにも他のルートと
                // 同じ Bearer 認証情報が必要になる。
                HttpResponse<String> ready = http.send(
                        HttpRequest.newBuilder(URI.create("http://127.0.0.1:"
                                + harnessPort + "/health"))
                                .header("authorization", "Bearer " + TOKEN)
                                .build(),
                        HttpResponse.BodyHandlers.ofString());
                status = ready.statusCode();
            } catch (IOException ignored) {
                status = -1;
            }
            assertThat(status).isEqualTo(200);
        });
    }

    // 【補足】公開 API を呼ぶヘルパー。テナント・アクターのヘッダーと任意の Idempotency-Key を付け、
    // ステータスが expected と一致することを確認して応答 JSON を返す。
    private JsonNode request(String method, String path, Object body,
            String key, int expected) throws Exception {
        HttpRequest.Builder request = HttpRequest.newBuilder(
                URI.create("http://127.0.0.1:" + port + path))
                .timeout(Duration.ofSeconds(15))
                .header("X-Qwen-Tenant-Id", tenant)
                .header("Accept", "application/json")
                .header("Content-Type", "application/json")
                .header("X-H4eb3-Fixture-Actor", "actor")
                .method(method,
                        body == null ? HttpRequest.BodyPublishers.noBody()
                                : HttpRequest.BodyPublishers.ofString(
                                        json.writeValueAsString(body)));
        if (key != null) {
            request.header("Idempotency-Key", key);
        }
        HttpResponse<String> response = http.send(request.build(),
                HttpResponse.BodyHandlers.ofString());
        assertThat(response.statusCode())
                .as("%s %s: %s", method, path, response.body())
                .isEqualTo(expected);
        return json.readTree(response.body());
    }

    // 【補足】テスト用の認証フィルター: X-H4eb3-Fixture-Actor ヘッダーからアクターを作り、
    // このテストの tenant に属する Principal として公開 API（/v1/agents/*）に渡す。
    private FilterRegistrationBean<Filter> authentication() {
        FilterRegistrationBean<Filter> filter = new FilterRegistrationBean<>(
                (request, response, chain) -> chain.doFilter(
                        new HttpServletRequestWrapper(
                                (HttpServletRequest) request) {
                            @Override
                            public Principal getUserPrincipal() {
                                String actor = getHeader(
                                        "X-H4eb3-Fixture-Actor");
                                return actor == null ? null
                                        : new AuthenticatedTenantActor() {
                                            public String tenantId() {
                                                return tenant;
                                            }

                                            public String actorId() {
                                                return actor;
                                            }

                                            public String getName() {
                                                return actor;
                                            }
                                        };
                            }
                        }, response));
        filter.setOrder(Ordered.HIGHEST_PRECEDENCE);
        filter.setAsyncSupported(true);
        filter.addUrlPatterns("/v1/agents/*");
        return filter;
    }

    // 【補足】Awaitility の待機条件の共通設定。DB ロック取得失敗（CannotAcquireLockException）は一時的なものとして
    // 無視して再試行し、@Timeout による割り込みを検知したら即座に失敗させる。
    private static ConditionFactory waiting() {
        return await().ignoreExceptionsInstanceOf(CannotAcquireLockException.class)
                .failFast("The case's @Timeout interrupted it", () -> Thread.currentThread().isInterrupted());
    }
}
