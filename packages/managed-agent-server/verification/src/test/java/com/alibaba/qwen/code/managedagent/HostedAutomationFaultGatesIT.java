package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.api.AuthenticatedTenantActor;
import com.alibaba.qwen.code.managedagent.repository.AutomationLedgerStore;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import jakarta.servlet.Filter;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletRequestWrapper;
import org.awaitility.core.ConditionFactory;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.api.io.CleanupMode;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.boot.builder.SpringApplicationBuilder;
import org.springframework.boot.web.servlet.FilterRegistrationBean;
import org.springframework.boot.web.servlet.context.ServletWebServerApplicationContext;
import org.springframework.core.Ordered;
import org.springframework.dao.CannotAcquireLockException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.scheduling.concurrent.ThreadPoolTaskScheduler;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.FileTime;
import java.security.Principal;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Base64;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Predicate;
import java.util.regex.Pattern;
import java.util.stream.LongStream;

import static com.alibaba.qwen.code.managedagent.HostedGateTestSupport.reservePort;
import static org.assertj.core.api.Assertions.assertThat;
import static org.awaitility.Awaitility.await;
import static org.junit.jupiter.api.Assumptions.assumeTrue;

/**
 * FG11 (#14446): the automation domains, {@code schedule} and
 * {@code automation_run}, on the packaged stack: in-JVM Spring with the
 * scanner on, a real Harness behind a relay, a real MySQL schema and a
 * model stub.
 *
 * FG11（#14446）。同梱の構成で自動処理の二つのドメイン schedule と automation_run を確認する。
 * 同一 JVM 内の Spring でスキャナーを有効にし、リレーの先に実際の Harness を置き、実際の MySQL
 * スキーマとモデルのスタブを使う。
 */
class HostedAutomationFaultGatesIT {
    private static final String TOKEN = "fg11-local-fixture";
    private static final String DIGEST = "sha256:" + "a".repeat(64);
    // A public task event cursor: base64url of its scope key and sequence.
    // 公開タスクイベントのカーソル。スコープキーとシーケンス番号を base64url でエンコードする。
    private static final Pattern TASK_CURSOR = Pattern.compile("tev2:[^:]+:([0-9]+)");
    private static final Pattern HARNESS_LISTENING = Pattern.compile(
            "qwen serve listening on http://127\\.0\\.0\\.1:(\\d+)");
    private static final String OPERATIONS = "/automations/operations";
    // The Harness store client's bounded retry of one commit (http-managed-session-store.ts).
    // Harness のストアクライアントが一つのコミットに対して行う上限付きの再試行
    // （http-managed-session-store.ts）。
    private static final int STORE_ATTEMPTS = 3;

    private final ObjectMapper json = new ObjectMapper();
    private final HttpClient http = HttpClient.newHttpClient();
    // The letter under test names the tenant, the case selector and the evidence directory.
    // テスト対象を示す文字で、テナント、ケースの指定子、証跡ディレクトリが決まる。
    private String letter;
    private String tenant;
    private final List<String> modelPrompts = new CopyOnWriteArrayList<>();
    private final AtomicReference<Throwable> modelFailure = new AtomicReference<>();
    private final CountDownLatch heldModel = new CountDownLatch(1);
    // Every automation operation Spring sent the Harness, in order.
    // Spring が Harness に送ったすべての自動処理操作を送信順に記録する。
    private final List<Operation> operations = new CopyOnWriteArrayList<>();
    private final Map<String, Predicate<JsonNode>> armed = new ConcurrentHashMap<>();
    // Operations a rule parks before they reach the Harness, until the case lets them go.
    // 規則によって Harness に到着する前に保留し、テストが解放するまで待たせる操作。
    private final Map<String, Hold> holds = new ConcurrentHashMap<>();
    // The store refusals this test installed, by case, dropped again in teardown.
    // このテストがケースごとに設定したストアの拒否条件。後片付けで解除する。
    private final Map<String, String> refusals = new ConcurrentHashMap<>();
    @TempDir(cleanup = CleanupMode.ON_SUCCESS)
    private Path temporary;
    private ServletWebServerApplicationContext spring;
    private JdbcTemplate jdbc;
    private HttpServer model;
    private ExecutorService modelExecutor;
    private HostedLifecycleRelay harnessRelay;
    // Fronts Spring for the public-reply case: the Idempotency-Key whose 202 it drops once.
    // 公開応答のケースで Spring の手前に配置し、指定した Idempotency-Key の 202 を一度だけ破棄する。
    private HostedLifecycleRelay publicRelay;
    private final AtomicReference<String> publicDrop = new AtomicReference<>();
    // Parks the scanner while the clock-bound cases set up.
    // 時計に依存するケースが準備を終えるまでスキャナーを保留する。
    private CountDownLatch scannerHold;
    private Process harness;
    // Kept for a cold restart on the same port.
    // 同じポートでコールド再起動するために保持する。
    private Path harnessCli;
    private int harnessPort;
    private int brokerPort;
    // Spring arguments a test adds before it boots.
    // テストが起動前に追加する Spring 引数。
    private final List<String> springExtras = new ArrayList<>();
    // FG11f: the publication case faults the physical object write and keeps
    // whatever the store accepted, so the assertions read the same bytes.
    // FG11f。公開のテストではオブジェクトの実際の書き込みに障害を発生させ、ストアが受け入れた内容を
    // 保持する。アサーションはその同じバイト列を読む。
    private HostedGateTestSupport.PublicationFaults publicationFaults;
    // Cases that close a Session need the Workspace lifecycle the guard gates.
    // Session をクローズするケースには、ガードが制御する Workspace ライフサイクルが必要である。
    private boolean workspaceLifecycle;
    // FG11g: the gate cases run their probe as a Shell execution of a public
    // Shell Session, so the deployment admits Shell definitions and a durable
    // local-process Runtime, as the publication arms do.
    // FG11g。ゲートを検査するケースでは公開 Shell Session の Shell 実行として照会を行う。
    // このため公開テストと同様に、デプロイで Shell 定義と永続的なローカルプロセス Runtime を許可する。
    private boolean shellSessions;
    private final Map<String, byte[]> publicationObjects = new ConcurrentHashMap<>();
    private final Map<String, Integer> physicalPuts = new ConcurrentHashMap<>();
    private final AtomicInteger publicationFaultsSeen = new AtomicInteger();
    private final AtomicInteger shellSteps = new AtomicInteger();
    // Fronts the Session Store for the Harness when a test asks for it before booting, and
    // drops the answer to the one commit whose command id is armed.
    // テストが起動前に指定した場合に、Harness と Session ストアの間に入り、対象のコマンド ID
    // を持つ一つのコミットへの応答を破棄する。
    private boolean storeRelayed;
    private HostedLifecycleRelay storeRelay;
    private final AtomicReference<String> storeDrop = new AtomicReference<>();
    private final List<String> storeCommits = new CopyOnWriteArrayList<>();
    // Commits a crash case parks before the store sees them, then drops: the killed Harness
    // never committed that revision.
    // 異常終了のケースで、ストアに届く前に保留して破棄したコミット。停止した Harness はそのリビジョン
    // をコミットしていない。
    private final Map<String, Hold> storeHolds = new ConcurrentHashMap<>();
    private Path decoy;
    private String node;
    private int port;
    // FG11e: the Session stream clients a case opened, cut in teardown.
    // FG11e。ケース中に開いた Session のストリームクライアント。後片付けで切断する。
    private final List<SessionStream> streams = new CopyOnWriteArrayList<>();

    record Operation(String kind, String scheduleId, String occurrenceKey, String body, int status,
            boolean dropped) { }

    record Hold(Predicate<JsonNode> rule, CountDownLatch reached, CountDownLatch release) { }

    @Test
    @Timeout(600)
    void fg11aLostRepliesNeverFireTwiceOnMySql() throws Exception {
        boot("fg11a");
        // The clock-bound cases arm first and settle on the next minute boundary, while the
        // others run against their own Sessions in the meantime. The scanner's only thread is
        // parked until all three are armed, so no slot fires before its fault is in place or its
        // held run is live; a boundary that passes meanwhile is still timely when it lets go.
        // 時計に依存する各ケースを先に準備し、次の分境界で確定させる。その間、他のケースは自身の
        // Session を使って実行を進める。三つすべての準備が整うまでスキャナーの唯一のスレッドを保留し、
        // 障害の設定前や保留する実行の開始前に予定が発火しないようにする。待機中に分境界が過ぎても、
        // 解放時にはその予定はまだ許容時間内である。
        scannerHold = SchedulerHold.hold(spring.getBean("managedAutomationScheduler",
                ThreadPoolTaskScheduler.class), Duration.ofSeconds(30));
        Clocked scheduled = selected("fg11a", "scheduled-fire-reply") ? scheduledFireReply() : null;
        Clocked reconcile = selected("fg11a", "reconcile-reply") ? reconcileReply() : null;
        Clocked retire = selected("fg11a", "retire-reply") ? retireReply() : null;
        scannerHold.countDown();
        if (selected("fg11a", "create-reply")) {
            createReply();
        }
        if (selected("fg11a", "update-reply")) {
            updateReply();
        }
        if (selected("fg11a", "noop-update-reply")) {
            noopUpdateReply();
        }
        if (selected("fg11a", "manual-run-reply")) {
            manualRunReply();
        }
        if (selected("fg11a", "public-reply")) {
            publicReply();
        }
        for (Clocked clocked : new Clocked[] {scheduled, reconcile, retire}) {
            if (clocked != null) {
                clocked.settle();
            }
        }
        assertThat(jdbc.queryForList("SELECT CONCAT(occurrence_key, ' ', reason) FROM ma_schedule_occurrence"
                + " WHERE tenant_id = ? AND outcome = 'unknown'", String.class, tenant)).as("unknown occurrences")
                .isEmpty();
        assertThat(armed).as("every armed reply was dropped").isEmpty();
        assertNoModelFailure();
    }

    interface Clocked {
        void settle() throws Exception;
    }

    // create-reply: the Harness committed the definition and its 202 is lost. The public
    // answer is 503 automation_operation_unknown; the retry under the same key re-drives the
    // same operation id and answers the committed revision 1 without committing again.
    // create-reply。Harness が定義をコミットした後で 202 が失われる。公開応答は 503
    // automation_operation_unknown となる。同じキーの再試行では同一の操作 ID を再実行し、再コミットせ
    // ずに記録済みのリビジョン 1 を返す。
    private void createReply() throws Exception {
        String session = createSession("create");
        arm("create-reply", body -> kind(body, "define_schedule") && prompt(body).contains("FG11A_CREATE"));
        Map<String, Object> definition = definition(session, "FG11A_CREATE", "0 0 1 1 *");
        assertRefused(send("POST", "/v1/agent-automations", definition, "create-reply"));
        JsonNode created = request("POST", "/v1/agent-automations", definition, "create-reply", 202);
        String id = created.path("id").asText();
        assertThat(created.path("definition_revision").asLong()).isEqualTo(1);
        // The verb's create of the never-attached Session also bound the
        // Harness boot id at Session level, so the next cold verb loads
        // instead of collecting the create's 409 (#14548).
        // 一度も接続していない Session に対するこの操作の作成処理は、Harness の起動 ID も Session
        // レベルで紐付ける。このため、次にコールド状態で操作するときは作成の 409 を受けることなくロード
        // できる（#14548）。
        assertThat(jdbc.queryForObject(
                "SELECT harness_boot_id FROM ma_session WHERE tenant_id = ? AND session_id = ?",
                String.class, tenant, session)).isNotNull();
        assertOperations(id, "define_schedule", 2, 1);
        assertThat(sameOperationId(id, "define_schedule")).isTrue();
        assertThat(commands(session, "defineSchedule")).hasSize(1);
        assertThat(recordRevision(session, "schedule", id)).isEqualTo(1);
    }

    // update-reply: a lost update answer, then a newer update under another key lands. The
    // retry answers the lost update's own committed revision and never commits over the newer.
    // update-reply。更新応答を失った後、別のキーでさらに新しい更新がコミットされる。元の更新の再試行は
    // 自身のコミット済みリビジョンを返し、新しい方に重ねてコミットしない。
    private void updateReply() throws Exception {
        String session = createSession("update");
        String id = request("POST", "/v1/agent-automations", definition(session, "FG11A_UPDATE", "0 0 1 1 *"),
                "update-base", 202).path("id").asText();
        arm("update-reply", body -> kind(body, "define_schedule") && prompt(body).contains("FG11A_UPDATE_ONE"));
        Map<String, Object> one = Map.of("prompt", "FG11A_UPDATE_ONE reply with FG11_DONE.");
        assertRefused(send("POST", "/v1/agent-automations/" + id, one, "update-one"));
        assertThat(request("POST", "/v1/agent-automations/" + id, Map.of("prompt",
                "FG11A_UPDATE_TWO reply with FG11_DONE."), "update-two", 202).path("definition_revision").asLong())
                .isEqualTo(3);
        assertThat(request("POST", "/v1/agent-automations/" + id, one, "update-one", 202)
                .path("definition_revision").asLong()).isEqualTo(2);
        assertThat(request("GET", "/v1/agent-automations/" + id, null, null, 200).path("definition_revision")
                .asLong()).isEqualTo(3);
        assertThat(commands(session, "defineSchedule")).hasSize(3);
        assertThat(recordRevision(session, "schedule", id)).isEqualTo(3);
    }

    // noop-update-reply: an update that changes nothing commits only its replay marker; with
    // that answer lost, the retry answers revision 1 and the definition never moves.
    // noop-update-reply。変更を伴わない更新は再生用の印だけをコミットする。その応答を失っても再試行は
    // リビジョン 1 を返し、定義は進まない。
    private void noopUpdateReply() throws Exception {
        String session = createSession("noop");
        String id = request("POST", "/v1/agent-automations", definition(session, "FG11A_NOOP", "0 0 1 1 *"),
                "noop-base", 202).path("id").asText();
        arm("noop-update-reply", body -> kind(body, "define_schedule") && id.equals(body.path("scheduleId")
                .asText()));
        Map<String, Object> same = Map.of("prompt", "FG11A_NOOP reply with FG11_DONE.");
        assertRefused(send("POST", "/v1/agent-automations/" + id, same, "noop-update"));
        assertThat(request("POST", "/v1/agent-automations/" + id, same, "noop-update", 202)
                .path("definition_revision").asLong()).isEqualTo(1);
        assertOperations(id, "define_schedule", 3, 1);
        assertThat(commands(session, "defineSchedule")).hasSize(2);
        assertThat(recordRevision(session, "schedule", id)).isEqualTo(1);
    }

    // manual-run-reply: the fire committed both run revisions and woke the Turn, and its 202
    // is lost. The public answer is 503; the retry under the same key meets the same run, and
    // the occurrence has one run chain and one model Turn.
    // manual-run-reply。発火によって実行の二つのリビジョンをコミットし Turn を起動したが、202
    // が失われた場合を検証する。公開応答は 503 になり、同じキーで再試行しても同じ実行に行き着く。
    // 一つの発生予定には一つの実行系列と一つのモデル Turn だけが残る。
    private void manualRunReply() throws Exception {
        String session = createSession("manual");
        String id = request("POST", "/v1/agent-automations", definition(session, "FG11A_MANUAL", "0 0 1 1 *"),
                "manual-base", 202).path("id").asText();
        arm("manual-run-reply", body -> kind(body, "fire_run") && id.equals(body.path("scheduleId").asText()));
        assertRefused(send("POST", "/v1/agent-automations/" + id + "/runs", null, "manual-run"));
        JsonNode run = request("POST", "/v1/agent-automations/" + id + "/runs", null, "manual-run", 202);
        assertThat(run.path("occurrence_key").asText()).isEqualTo("manual:manual-run");
        assertOneRun(session, id, run.path("id").asText(), "manual:manual-run", 2, 1);
    }

    // public-reply: Spring settled the create's receipt and its own 202 is lost on the way to
    // the caller. The retry replays the receipt; the Harness sees the operation once.
    // public-reply。Spring が作成の受領記録を確定した後、呼び出し元に届く途中で Spring 自身の 202
    // が失われる。再試行は受領記録を再生し、Harness が操作を受けるのは一度だけである。
    private void publicReply() throws Exception {
        String session = createSession("public");
        Map<String, Object> definition = definition(session, "FG11A_PUBLIC", "0 0 1 1 *");
        publicDrop.set("public-reply");
        try {
            HttpResponse<String> answered = http.send(builder(publicRelay.uri() + "/v1/agent-automations",
                    "POST", definition, "public-reply").build(), HttpResponse.BodyHandlers.ofString());
            throw new AssertionError("The public 202 reached the caller: " + answered.statusCode() + " "
                    + answered.body());
        } catch (IOException dropped) {
            // The relay closed the connection after Spring answered.
            // Spring が応答した後にリレーが接続を閉じた。
        }
        assertThat(publicDrop.get()).as("the public 202 was dropped").isNull();
        HttpResponse<String> replay = send("POST", "/v1/agent-automations", definition, "public-reply");
        assertThat(replay.statusCode()).as(replay.body()).isEqualTo(202);
        assertThat(replay.headers().firstValue("X-Qwen-Idempotent-Replay")).contains("true");
        String id = json.readTree(replay.body()).path("id").asText();
        assertOperations(id, "define_schedule", 1, 0);
        assertThat(commands(session, "defineSchedule")).hasSize(1);
    }

    // scheduled-fire-reply: the scanner's fire of the next minute's slot commits and its 202
    // is lost. The scanner re-drives the occurrence once and the Harness answers the same run.
    // scheduled-fire-reply。スキャナーが翌分の予定を発火してコミットした後で 202 が失われる。
    // スキャナーが同じ発生予定を一度再実行し、Harness は同じ実行を返す。
    private Clocked scheduledFireReply() throws Exception {
        String session = createSession("scheduled");
        String id = request("POST", "/v1/agent-automations", definition(session, "FG11A_SCHEDULED", "* * * * *"),
                "scheduled-base", 202).path("id").asText();
        arm("scheduled-fire-reply", body -> kind(body, "fire_run") && id.equals(body.path("scheduleId").asText()));
        return () -> {
            Map<String, Object> occurrence = awaitOccurrence(id, "fired");
            String key = (String) occurrence.get("occurrence_key");
            assertThat(key).startsWith("schedule:");
            assertThat(((Number) occurrence.get("attempts")).intValue()).as("re-drives").isEqualTo(1);
            assertOneRun(session, id, (String) occurrence.get("run_id"), key, 2, 1);
            request("DELETE", "/v1/agent-automations/" + id, null, "scheduled-retire", 202);
        };
    }

    // reconcile-reply: a held manual run keeps the skip policy's count closed when the next
    // slot comes due, so the scanner asks reconcile_run, and that answer is lost. The slot is
    // skipped under its own refusal, never unknown, and the held run is left running.
    // reconcile-reply。手動実行が保留中のため、次の予定の期日でも skip ポリシーの同時実行枠が空かず、
    // スキャナーが reconcile_run を要求する。その応答を失っても、予定は固有の拒否理由でスキップとなり
    // unknown にはならない。保留中の実行は継続する。
    private Clocked reconcileReply() throws Exception {
        String session = createSession("reconcile");
        String id = request("POST", "/v1/agent-automations", definition(session, "FG11A_HOLD", "* * * * *"),
                "reconcile-base", 202).path("id").asText();
        String held = request("POST", "/v1/agent-automations/" + id + "/runs", null, "reconcile-hold", 202)
                .path("id").asText();
        waiting().atMost(Duration.ofSeconds(60)).until(() -> modelPrompts.stream()
                .anyMatch(prompt -> prompt.contains("manual:reconcile-hold")));
        arm("reconcile-reply", body -> kind(body, "reconcile_run") && id.equals(body.path("scheduleId").asText()));
        return () -> {
            Map<String, Object> occurrence = awaitOccurrence(id, "skipped");
            assertThat((String) occurrence.get("occurrence_key")).startsWith("schedule:");
            assertThat((String) occurrence.get("reason")).isIn("overlap", "count_limit");
            assertThat(operations).filteredOn(operation -> id.equals(operation.scheduleId())
                    && "reconcile_run".equals(operation.kind())).first().extracting(Operation::dropped)
                    .isEqualTo(true);
            assertThat(runState(held)).isEqualTo("running");
            request("DELETE", "/v1/agent-automations/" + id, null, "reconcile-retire", 202);
            heldModel.countDown();
            waiting().atMost(Duration.ofSeconds(60)).until(() -> "completed".equals(runState(held)));
        };
    }

    // retire-reply: the retire committed and its 202 is lost. The journal commit projected the
    // retired mirror in the same transaction, so the retry answers that committed retire as its
    // replay without asking the Harness again, and the every-minute definition never fires
    // after it.
    // retire-reply。廃止のコミット後に 202 が失われる。ジャーナルは同じトランザクションで廃止済み状態
    // を複製にも反映しているため、再試行は Harness に再問い合わせせず、コミット済みの廃止結果を再生
    // する。以後、毎分の定義は発火しない。
    private Clocked retireReply() throws Exception {
        String session = createSession("retire");
        String id = request("POST", "/v1/agent-automations", definition(session, "FG11A_RETIRE", "* * * * *"),
                "retire-base", 202).path("id").asText();
        arm("retire-reply", body -> kind(body, "retire_schedule") && id.equals(body.path("scheduleId").asText()));
        assertRefused(send("DELETE", "/v1/agent-automations/" + id, null, "retire-reply"));
        HttpResponse<String> retry = send("DELETE", "/v1/agent-automations/" + id, null, "retire-reply");
        assertThat(retry.statusCode()).as(retry.body()).isEqualTo(202);
        assertThat(retry.headers().firstValue("X-Qwen-Idempotent-Replay")).contains("true");
        assertThat(json.readTree(retry.body()).path("state").asText()).isEqualTo("retired");
        long retiredAt = System.currentTimeMillis();
        assertOperations(id, "retire_schedule", 1, 1);
        assertThat(commands(session, "retireSchedule")).hasSize(1);
        return () -> {
            // The boundary has passed once the other clock-bound cases settled; a slot before
            // the retire may have fired, none after it.
            // 他の時計依存ケースが確定するころには分境界を過ぎている。廃止前の予定は発火した可能性がある
            // が、廃止後の発火はない。
            waiting().atMost(Duration.ofSeconds(70)).until(() -> System.currentTimeMillis()
                    >= (retiredAt / 60_000 + 1) * 60_000 + 5_000);
            assertThat(jdbc.queryForList("SELECT occurrence_key FROM ma_schedule_occurrence WHERE tenant_id = ?"
                    + " AND schedule_id = ? AND slot > ?", String.class, tenant, id, retiredAt)).isEmpty();
        };
    }

    @Test
    @Timeout(600)
    void fg11bStoreFaultsNeverFireTwiceOnMySql() throws Exception {
        assumeTrue(anySelected("fg11b", "occurrence-insert", "occurrence-settle", "watermark", "revision-race",
                "receipt-claim", "receipt-settle"));
        boot("fg11b");
        // As in FG11a, the clock-bound cases set up with the scanner parked, so each fault is in
        // place before the minute boundary its slot fires on.
        // FG11a と同様、時計に依存するケースではスキャナーを保留して準備し、各予定が発火する分境界より前
        // に障害条件を設定する。
        scannerHold = SchedulerHold.hold(spring.getBean("managedAutomationScheduler",
                ThreadPoolTaskScheduler.class), Duration.ofSeconds(30));
        Clocked insert = selected("fg11b", "occurrence-insert") ? occurrenceInsert() : null;
        Clocked settle = selected("fg11b", "occurrence-settle") ? occurrenceSettle() : null;
        Clocked watermark = selected("fg11b", "watermark") ? watermark() : null;
        Clocked race = selected("fg11b", "revision-race") ? revisionRace() : null;
        scannerHold.countDown();
        if (selected("fg11b", "receipt-claim")) {
            receiptClaim();
        }
        if (selected("fg11b", "receipt-settle")) {
            receiptSettle();
        }
        for (Clocked clocked : new Clocked[] {insert, settle, watermark, race}) {
            if (clocked != null) {
                clocked.settle();
            }
        }
        // A store fault never settles a slot: only a definitive refusal or a stale, retired or
        // missing definition does, and none of these cases has one.
        // ストアの障害だけで予定を確定してはいけない。確定できるのは明確な拒否、または定義が古い・廃止
        // 済み・存在しない場合だけであり、この一連のケースはどれにも該当しない。
        assertThat(jdbc.queryForList("SELECT CONCAT(occurrence_key, ' ', outcome, ' ', COALESCE(reason, ''))"
                + " FROM ma_schedule_occurrence WHERE tenant_id = ? AND outcome IN ('skipped', 'unknown')",
                String.class, tenant)).as("skipped or unknown occurrences").isEmpty();
        assertThat(holds).as("every hold was reached").isEmpty();
        assertNoModelFailure();
    }

    @Test
    @Timeout(600)
    void fg11bHarnessStoreFaultsNeverRunTwiceOnMySql() throws Exception {
        // The two FG11b methods share one case selector; neither boots for the other's case.
        // FG11b の二つのメソッドは同じケース指定子を共有するが、相手側のケースのためには起動しない。
        assumeTrue(anySelected("fg11b", "store-transport", "revision-1", "revision-2", "projection"));
        // A restarted Harness takes a Session over once its dead writer's lease lapses.
        // 停止した書き込み側のリースが失効すると、再起動した Harness が Session を引き継ぐ。
        springExtras.add("--qwen.managed-agent.session-store.writer-lease-duration=15s");
        storeRelayed = true;
        boot("fg11b");
        if (selected("fg11b", "store-transport")) {
            storeTransport();
        }
        if (selected("fg11b", "revision-1")) {
            revisionRefused("revision-1", "rev1", 1);
        }
        if (selected("fg11b", "revision-2")) {
            revisionRefused("revision-2", "rev2", 2);
        }
        if (selected("fg11b", "projection")) {
            projectionRefused();
        }
        assertThat(jdbc.queryForList("SELECT CONCAT(occurrence_key, ' ', outcome, ' ', COALESCE(reason, ''))"
                + " FROM ma_schedule_occurrence WHERE tenant_id = ? AND outcome IN ('skipped', 'unknown')",
                String.class, tenant)).as("skipped or unknown occurrences").isEmpty();
        assertNoModelFailure();
    }

    @Test
    @Timeout(600)
    void fg11cHarnessCrashesNeverRunTwiceOnMySql() throws Exception {
        assumeTrue(anySelected("fg11c", "claim-crash", "turn-crash", "settled-crash"));
        // A restarted Harness takes a Session over once its dead writer's lease lapses.
        // 停止した書き込み側のリースが失効すると、再起動した Harness が Session を引き継ぐ。
        springExtras.add("--qwen.managed-agent.session-store.writer-lease-duration=15s");
        storeRelayed = true;
        boot("fg11c");
        if (selected("fg11c", "claim-crash")) {
            claimCrash();
        }
        if (selected("fg11c", "turn-crash")) {
            turnCrash();
        }
        if (selected("fg11c", "settled-crash")) {
            settledCrash();
        }
        assertThat(storeHolds).as("every store hold was reached").isEmpty();
        assertThat(jdbc.queryForList("SELECT CONCAT(occurrence_key, ' ', reason) FROM ma_schedule_occurrence"
                + " WHERE tenant_id = ? AND outcome = 'unknown'", String.class, tenant))
                .as("unknown occurrences").isEmpty();
        assertNoModelFailure();
    }

    // claim-crash: the Harness dies between the run's claim (revision 1) and its dispatch
    // (revision 2), which it was holding before the store. The scanner re-drives the same
    // claim, the replay completes the dispatch on the reloaded Session, and the run executes
    // once: one chain, one accepted input and one model Turn.
    // claim-crash。実行の取得（リビジョン 1）からディスパッチ（リビジョン 2）までの間、後者をストア
    // 到着前に保留したところで Harness が停止する。スキャナーが同じ取得を再度処理し、再ロードした
    // Session 上でディスパッチを完了する。実行系列、受け入れ済み入力、モデル Turn はそれぞれ一つで
    // あり、実行は一回だけである。
    private void claimCrash() throws Exception {
        String session = createSession("claim-crash");
        String id = create(session, "FG11C_CLAIM", "0 0 1 1 *", "claim-crash-base");
        String key = "claim-crash-run";
        String runId = AutomationLedgerStore.automationRunId(id,
                "manual:" + key);
        Hold hold = storeHold("claim-crash", body -> (runId + ":2").equals(body.path("commandId").asText()));
        var answer = java.util.concurrent.CompletableFuture.supplyAsync(() -> {
            try {
                return send("POST", "/v1/agent-automations/" + id + "/runs", null, key);
            } catch (Exception error) {
                throw new IllegalStateException(error);
            }
        }, modelExecutor);
        assertThat(hold.reached().await(90, TimeUnit.SECONDS)).as("revision 2 reached the store").isTrue();
        assertThat(commands(session, "fireRun")).containsExactly(runId + ":1");
        long generation = coldRestart(session);
        hold.release().countDown();
        assertUnknown(answer.get(90, TimeUnit.SECONDS));
        waiting().atMost(Duration.ofSeconds(120)).until(() -> "completed".equals(runState(runId)));
        assertThat(writerGeneration(session)).as("the reloaded Session's writer").isGreaterThan(generation);
        // The first fire never answered; each later re-drive meets the same run.
        // 初回の発火には応答がなく、その後の再実行はいずれも同じ実行を示す。
        assertOneRun(session, id, runId, "manual:" + key, -1, 0);
    }

    // turn-crash: the Harness dies with the wake turn's model call in flight. The later slot's
    // reconcile loads the Session, whose aftermath settles the run exactly once as
    // failed/outcome_unknown: the input stays consumed and the turn is never re-run.
    // turn-crash。ウェイクで起動したターンのモデル呼び出し中に Harness が停止する。後の予定の照合が
    // Session をロードし、その後処理で実行を一度だけ failed/outcome_unknown として確定する。
    // 入力は消費済みのままで、ターンは再実行しない。
    private void turnCrash() throws Exception {
        String session = createSession("turn-crash");
        // Park the scanner until the manual run reaches the crash point: a minute boundary
        // during setup would otherwise admit a scheduled occurrence of its own.
        // 手動実行が異常終了の検査位置に達するまでスキャナーを保留する。準備中に分境界を過ぎると、
        // それ自体の定期実行を受け入れてしまうためである。
        scannerHold = SchedulerHold.hold(spring.getBean("managedAutomationScheduler",
                ThreadPoolTaskScheduler.class), Duration.ofSeconds(30));
        String id = create(session, "FG11C_HOLD", "* * * * *", "turn-crash-base");
        String key = "turn-crash-run";
        String runId = request("POST", "/v1/agent-automations/" + id + "/runs", null, key, 202)
                .path("id").asText();
        waiting().atMost(Duration.ofSeconds(90)).until(() -> modelPrompts.stream()
                .anyMatch(prompt -> prompt.contains("Automation ID: " + id)));
        assertThat(commands(session, "fireRun")).filteredOn(command -> command.startsWith(runId + ":"))
                .containsExactly(runId + ":1", runId + ":2");
        long generation = coldRestart(session);
        // Let the next minute slot drive the reconcile now that the crash is in place.
        // 異常終了が発生した状態で、次の分の予定に照合を進めさせる。
        scannerHold.countDown();
        waiting().atMost(Duration.ofSeconds(210)).untilAsserted(() -> {
            assertNoModelFailure();
            assertThat(runState(runId)).isEqualTo("failed");
        });
        assertThat(writerGeneration(session)).as("the reloaded Session's writer").isGreaterThan(generation);
        assertThat(commands(session, "settleRun")).filteredOn(command -> command.startsWith(runId + ":"))
                .containsExactly(runId + ":3");
        assertThat(events(session, "input.accepted")).filteredOn(event -> event.startsWith(runId + ":"))
                .containsExactly(runId + ":input:accepted");
        assertThat(modelPrompts).filteredOn(prompt -> prompt.contains("Automation ID: " + id)
                && prompt.contains("Occurrence: manual:" + key)).as("model Turns of the crashed run").hasSize(1);
        request("DELETE", "/v1/agent-automations/" + id, null, "turn-crash-retire", 202);
    }

    // settled-crash: the turn settled, and the Harness died before revision 3 reached the
    // store. On reload the run settles from the journal's turn.settled as completed, exactly
    // once, and the input is not run again.
    // settled-crash。ターンは確定したが、リビジョン 3 がストアに達する前に Harness が停止する。
    // 再ロード後はジャーナルの turn.settled に基づき、実行を completed として一度だけ確定する。
    // 入力は再実行しない。
    private void settledCrash() throws Exception {
        String session = createSession("settled-crash");
        // Park the scanner until the manual run reaches the crash point: a minute boundary
        // during setup would otherwise admit a scheduled occurrence of its own.
        // 手動実行が異常終了の検査位置に達するまでスキャナーを保留する。準備中に分境界を過ぎると、
        // それ自体の定期実行を受け入れてしまうためである。
        scannerHold = SchedulerHold.hold(spring.getBean("managedAutomationScheduler",
                ThreadPoolTaskScheduler.class), Duration.ofSeconds(30));
        String id = create(session, "FG11C_SETTLED", "* * * * *", "settled-crash-base");
        String key = "settled-crash-run";
        String runId = AutomationLedgerStore.automationRunId(id,
                "manual:" + key);
        // Arm the hold before the POST: the Harness kicks the wake pump before answering
        // fire_run, so revision 3 can otherwise reach the store before the hold exists.
        // POST の前に保留を設定する。Harness は fire_run に応答する前にウェイク処理を起動するため、
        // 先に設定しないとリビジョン 3 が保留前にストアへ届いてしまう。
        Hold hold = storeHold("settled-crash", body -> (runId + ":3").equals(body.path("commandId").asText()));
        assertThat(request("POST", "/v1/agent-automations/" + id + "/runs", null, key, 202)
                .path("id").asText()).isEqualTo(runId);
        assertThat(hold.reached().await(90, TimeUnit.SECONDS)).as("revision 3 reached the store").isTrue();
        assertThat(commands(session, "fireRun")).filteredOn(command -> command.startsWith(runId + ":"))
                .containsExactly(runId + ":1", runId + ":2");
        assertThat(events(session, "turn.settled")).filteredOn(event -> event.contains(runId))
                .containsExactly("turn:" + runId + ":input");
        long generation = coldRestart(session);
        hold.release().countDown();
        // Let the next minute slot drive the reconcile now that the crash is in place.
        // 異常終了が発生した状態で、次の分の予定に照合を進めさせる。
        scannerHold.countDown();
        waiting().atMost(Duration.ofSeconds(210)).untilAsserted(() -> {
            assertNoModelFailure();
            assertThat(runState(runId)).isEqualTo("completed");
        });
        assertThat(writerGeneration(session)).as("the reloaded Session's writer").isGreaterThan(generation);
        assertThat(commands(session, "settleRun")).filteredOn(command -> command.startsWith(runId + ":"))
                .containsExactly(runId + ":3");
        assertThat(events(session, "input.accepted")).filteredOn(event -> event.startsWith(runId + ":"))
                .containsExactly(runId + ":input:accepted");
        assertThat(modelPrompts).filteredOn(prompt -> prompt.contains("Automation ID: " + id)
                && prompt.contains("Occurrence: manual:" + key)).as("model Turns of the settled run").hasSize(1);
        request("DELETE", "/v1/agent-automations/" + id, null, "settled-crash-retire", 202);
    }

    private Hold storeHold(String name, Predicate<JsonNode> rule) {
        Hold hold = new Hold(rule, new CountDownLatch(1), new CountDownLatch(1));
        assertThat(storeHolds.putIfAbsent(name, hold)).as(name).isNull();
        return hold;
    }

    // revision-1 / revision-2: the journal refuses one revision of a manual run's fire. The
    // Harness's store client gives up after its bounded retry and the manual run answers a
    // retryable 503; the Session keeps the append unsettled instead of latching (#14570). Once
    // the refusal drops, the same key settles against the durable head — the revision never
    // landed — and retries, so the run fires once without a restart. Revision 1 refused leaves
    // nothing committed; revision 2 refused leaves the claim, which the replay completes.
    // revision-1 / revision-2。手動実行の発火に伴う一つのリビジョンをジャーナルが拒否する。Harness
    // のストアクライアントが上限まで再試行して断念し、手動実行は再試行可能な 503 を返す。Session
    // は処理不能に固定されず、追記を未確定のまま保つ（#14570）。拒否がなくなると、同じキーが永続化され
    // たヘッドに照らして当該リビジョンが未反映と確認し、再試行する。再起動なしで一度だけ実行される。
    // リビジョン 1 の拒否ではコミットされたものはなく、リビジョン 2 の拒否では取得だけが残り、
    // 再生がその先を完了する。
    private void revisionRefused(String name, String marker, int revision) throws Exception {
        String session = createSession(marker);
        String id = create(session, "FG11B_" + marker.toUpperCase(), "0 0 1 1 *", marker + "-base");
        refuse(name, "INSERT", "ma_session_journal_tx", "NEW.session_id = '" + session
                + "' AND NEW.operation = 'fireRun' AND NEW.command_id LIKE '%:" + revision + "'", "NEW.command_id");
        String key = marker + "-run";
        String path = "/v1/agent-automations/" + id + "/runs";
        assertUnknown(send("POST", path, null, key));
        List<String> refused = refusedDetails(name);
        assertThat(refused).as("the store client's bounded retry").hasSizeGreaterThanOrEqualTo(STORE_ATTEMPTS);
        assertThat(refused).containsOnly(refused.getFirst());
        String runId = refused.getFirst().substring(0, refused.getFirst().lastIndexOf(':'));
        assertThat(commands(session, "fireRun")).filteredOn(command -> command.startsWith(runId + ":"))
                .as("committed while refused").hasSize(revision - 1);
        assertThat(modelPrompts).filteredOn(prompt -> prompt.contains("Automation ID: " + id)).isEmpty();
        dropRefusal(name);
        JsonNode run = retryUntilAccepted("POST", path, null, key);
        assertThat(run.path("id").asText()).isEqualTo(runId);
        waiting().atMost(Duration.ofSeconds(60)).until(() -> "completed".equals(runState(runId)));
        assertThat(commands(session, "fireRun")).filteredOn(command -> command.startsWith(runId + ":"))
                .containsExactly(runId + ":1", runId + ":2");
        assertThat(commands(session, "settleRun")).filteredOn(command -> command.startsWith(runId + ":"))
                .containsExactly(runId + ":3");
        assertThat(events(session, "input.accepted")).filteredOn(event -> event.startsWith(runId + ":"))
                .containsExactly(runId + ":input:accepted");
        assertThat(events(session, "turn.settled")).filteredOn(event -> event.contains(runId))
                .containsExactly("turn:" + runId + ":input");
        assertThat(modelPrompts).filteredOn(prompt -> prompt.contains("Automation ID: " + id)).hasSize(1);
        assertThat(jdbc.queryForObject("SELECT outcome FROM ma_schedule_occurrence WHERE tenant_id = ? AND"
                + " schedule_id = ? AND occurrence_key = ?", String.class, tenant, id, "manual:" + key))
                .isEqualTo("fired");
    }

    // store-transport: the store commits a manual run's first revision and its answer to the
    // Harness is lost on the connection. The store client's bounded retry sends the same command
    // again, the store answers it as the commit it holds, and the fire goes on: the run fires
    // once, with no failure reaching the caller and no restart.
    // store-transport。ストアは手動実行の最初のリビジョンをコミットしたが、Harness への応答は接続上で
    // 失われる。クライアントの上限付き再試行が同じコマンドを送り、ストアは保持するコミットとして応答
    // するため、発火を続行する。呼び出し元に失敗を返さず、再起動もせず、一度だけ実行する。
    private void storeTransport() throws Exception {
        String session = createSession("transport");
        String id = create(session, "FG11B_TRANSPORT", "0 0 1 1 *", "transport-base");
        String key = "transport-run";
        String runId = AutomationLedgerStore.automationRunId(id,
                "manual:" + key);
        storeDrop.set(runId + ":1");
        JsonNode run = request("POST", "/v1/agent-automations/" + id + "/runs", null, key, 202);
        assertThat(run.path("id").asText()).isEqualTo(runId);
        assertThat(storeDrop.get()).as("the commit's answer was dropped").isNull();
        assertThat(storeCommits).filteredOn(commit -> commit.startsWith(runId + ":1 "))
                .as("the commit and its replay").hasSize(2).first().isEqualTo(runId + ":1 dropped");
        waiting().atMost(Duration.ofSeconds(60)).until(() -> "completed".equals(runState(runId)));
        assertThat(commands(session, "fireRun")).filteredOn(command -> command.startsWith(runId + ":"))
                .containsExactly(runId + ":1", runId + ":2");
        assertThat(commands(session, "settleRun")).filteredOn(command -> command.startsWith(runId + ":"))
                .containsExactly(runId + ":3");
        assertThat(events(session, "turn.settled")).filteredOn(event -> event.contains(runId))
                .containsExactly("turn:" + runId + ":input");
        assertThat(modelPrompts).filteredOn(prompt -> prompt.contains("Automation ID: " + id)).hasSize(1);
    }

    // projection: the schedule mirror's projection of an update is refused inside the journal
    // commit's own transaction, so the revision rolls back with it: neither the journal nor the
    // mirror moves past revision 1. After a restart, the retry under the same key commits
    // revision 2 once, and the journal and the mirror agree.
    // projection。ジャーナルのコミットと同じトランザクション内でスケジュール更新の複製への射影が拒否さ
    // れ、リビジョンもロールバックされる。ジャーナルと複製はいずれもリビジョン 1 にとどまる。
    // 再起動後に同じキーで再試行するとリビジョン 2 を一度だけコミットし、ジャーナルと複製が一致する。
    private void projectionRefused() throws Exception {
        String session = createSession("projection");
        String id = create(session, "FG11B_PROJECTION", "0 0 1 1 *", "projection-base");
        refuse("projection", "UPDATE", "ma_schedule", "NEW.schedule_id = '" + id
                + "' AND NEW.definition_revision <> OLD.definition_revision", "NEW.definition_revision");
        Map<String, Object> update = Map.of("prompt", "FG11B_PROJECTION_TWO reply with FG11_DONE.");
        String path = "/v1/agent-automations/" + id;
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(60);
        assertUnknown(send("POST", path, update, "projection-update"));
        long remaining = deadline - System.nanoTime();
        assertThat(remaining).as("the original request window remains").isPositive();
        waiting().pollDelay(Duration.ZERO).atMost(Duration.ofNanos(remaining)).untilAsserted(() ->
                assertThat(refusedDetails("projection")).as("the store client's bounded retry")
                        .hasSizeGreaterThanOrEqualTo(STORE_ATTEMPTS).containsOnly("2"));
        assertThat(commands(session, "defineSchedule")).as("the rolled-back revision").hasSize(1);
        assertThat(recordRevision(session, "schedule", id)).isEqualTo(1);
        assertThat(mirrorRevision(id)).isEqualTo(1);
        dropRefusal("projection");
        long generation = coldRestart(session);
        JsonNode revised = retryUntilAccepted("POST", path, update, "projection-update");
        assertThat(revised.path("definition_revision").asLong()).isEqualTo(2);
        assertThat(writerGeneration(session)).as("the reloaded Session's writer").isGreaterThan(generation);
        assertThat(commands(session, "defineSchedule")).hasSize(2);
        assertThat(recordRevision(session, "schedule", id)).isEqualTo(2);
        assertThat(mirrorRevision(id)).isEqualTo(2);
    }

    // A Harness-side store failure reaches the caller as the operation's unknown outcome, never
    // as a refusal the caller would not retry.
    // Harness 側のストア障害は操作の結果不明として呼び出し元に伝わる。呼び出し元が再試行をやめるような
    // 確定的な拒否にはしない。
    private static void assertUnknown(HttpResponse<String> response) {
        assertThat(response.statusCode()).as(response.body()).isEqualTo(503);
        assertThat(response.body()).contains("automation_operation_unknown");
    }

    // SIGKILLs the Harness and starts a cold one on the same port, and returns the Session's
    // writer generation before it; the next relay that reaches the Session reloads it.
    // Harness を SIGKILL し、同じポートで新しい Harness をコールド起動する。停止前の Session
    // 書き込み世代を返す。次にその Session に届くリレーが再ロードする。
    private long coldRestart(String session) throws Exception {
        long generation = writerGeneration(session);
        harness.descendants().forEach(ProcessHandle::destroyForcibly);
        harness.destroyForcibly();
        assertThat(harness.waitFor(20, TimeUnit.SECONDS)).as("the killed Harness exited").isTrue();
        startHarness();
        return generation;
    }

    // Retries the same request, under the same key, until the reloaded Session answers it: the
    // dead writer's lease lapses first, and every attempt before that is the same operation.
    // Until it lapses the cold Harness's load is refused, and the public route answers that as
    // the retryable 503 managed_session_writer_conflict (see the design's Findings). A 409
    // would tell the caller to stop, so only 202 or 503 is accepted; a 503 that names a code
    // must name the writer conflict or the lost-answer code, which the cold restart can answer
    // before the dead writer's lease is observable. Any other coded 503 fails at once.
    // 再ロードした Session が応答するまで同じ要求を同じキーで再試行する。停止した書き込み側のリースが
    // 失効する前の各試行も同じ操作である。失効まではコールド起動した Harness のロードが拒否され、
    // 公開ルートは再試行可能な 503 managed_session_writer_conflict を返す（設計の Findings 参照）。
    // 409 では呼び出し元が打ち切るため、許容するのは 202 か 503 だけである。503 にコードがあれば、
    // 書き込みの競合、または停止前のリースを観測できるようになるまでにコールド起動側が返し得る応答消失
    // のコードに限る。それ以外のコード付き 503 は直ちに失敗とする。
    private JsonNode retryUntilAccepted(String method, String path, Object body, String key) throws Exception {
        AtomicReference<HttpResponse<String>> accepted = new AtomicReference<>();
        waiting().atMost(Duration.ofSeconds(90)).pollInterval(Duration.ofSeconds(1)).until(() -> {
            HttpResponse<String> response = send(method, path, body, key);
            assertThat(response.statusCode()).as(response.body()).isIn(202, 503);
            if (response.statusCode() == 503
                    && response.body().contains("\"code\":\"")) {
                assertThat(response.body()).containsAnyOf(
                        "managed_session_writer_conflict",
                        "automation_operation_unknown");
            }
            accepted.set(response);
            return response.statusCode() == 202;
        });
        return json.readTree(accepted.get().body());
    }

    private long mirrorRevision(String scheduleId) {
        return jdbc.queryForObject("SELECT definition_revision FROM ma_schedule WHERE tenant_id = ? AND"
                + " schedule_id = ?", Long.class, tenant, scheduleId);
    }

    // occurrence-insert: the scanner's record of the next slot is refused in MySQL. Nothing
    // fires while it is; once the refusal is dropped, that same slot, still timely, is recorded
    // and fires once. A later minute firing in its place would mean the slot was lost.
    // occurrence-insert。次の予定を記録するスキャナーの INSERT を MySQL が拒否する。
    // その間は発火しない。拒否を解除すると、まだ許容時間内の同じ予定が記録され、一度だけ発火する。
    // 後の分の予定が代わりに発火したなら、当初の予定が失われている。
    private Clocked occurrenceInsert() throws Exception {
        String session = createSession("insert");
        String id = create(session, "FG11B_INSERT", "* * * * *", "insert-base");
        refuse("occurrence-insert", "INSERT", "ma_schedule_occurrence", "NEW.schedule_id = '" + id + "'",
                "NEW.occurrence_key");
        return () -> {
            awaitRefused("occurrence-insert", 2);
            List<String> refused = refusedDetails("occurrence-insert");
            assertThat(refused).as("every refusal is the one slot's record").containsOnly(refused.getFirst());
            assertThat(operations).filteredOn(operation -> id.equals(operation.scheduleId())
                    && kind(operation, "fire_run")).as("fires while the record is refused").isEmpty();
            assertThat(occurrenceKeys(id)).isEmpty();
            dropRefusal("occurrence-insert");
            Map<String, Object> occurrence = awaitOccurrence(id, "fired");
            assertThat(occurrence.get("occurrence_key")).as("the refused slot is the one that fired")
                    .isEqualTo(refused.getFirst());
            assertThat(((Number) occurrence.get("attempts")).intValue()).isZero();
            assertOneRun(session, id, (String) occurrence.get("run_id"), (String) occurrence.get("occurrence_key"),
                    1, 0);
            request("DELETE", "/v1/agent-automations/" + id, null, "insert-retire", 202);
        };
    }

    // occurrence-settle: the fire commits on the Harness, and settling its occurrence fired is
    // refused. The occurrence stays firing and is re-driven; every re-drive meets the same run,
    // and once the refusal drops it settles fired with one run chain and one model Turn.
    // occurrence-settle。Harness は発火をコミットしたが、発生予定を fired として確定する処理が拒否さ
    // れる。予定は firing のまま再処理されるが、各試行は同じ実行を示す。拒否を解除すると、一つの実行
    // 系列と一つのモデル Turn を持つ状態で fired が確定する。
    private Clocked occurrenceSettle() throws Exception {
        String session = createSession("settle");
        String id = create(session, "FG11B_SETTLE", "* * * * *", "settle-base");
        refuse("occurrence-settle", "UPDATE", "ma_schedule_occurrence", "NEW.schedule_id = '" + id
                + "' AND NEW.outcome = 'fired'", "NEW.occurrence_key");
        return () -> {
            awaitRefused("occurrence-settle", 2);
            List<String> refused = refusedDetails("occurrence-settle");
            assertThat(refused).as("every refusal is the one slot's settle").containsOnly(refused.getFirst());
            assertThat(jdbc.queryForList("SELECT outcome FROM ma_schedule_occurrence WHERE tenant_id = ? AND"
                    + " schedule_id = ?", String.class, tenant, id)).containsExactly("firing");
            dropRefusal("occurrence-settle");
            Map<String, Object> occurrence = awaitOccurrence(id, "fired");
            assertThat(occurrence.get("occurrence_key")).isEqualTo(refused.getFirst());
            int attempts = ((Number) occurrence.get("attempts")).intValue();
            assertThat(attempts).as("re-drives").isGreaterThanOrEqualTo(2);
            assertOneRun(session, id, (String) occurrence.get("run_id"), (String) occurrence.get("occurrence_key"),
                    attempts + 1, 0);
            request("DELETE", "/v1/agent-automations/" + id, null, "settle-retire", 202);
        };
    }

    // watermark: the slot fires and settles, and the watermark advance after it is refused, so
    // every later tick derives the same slot again. Its recorded decision stands: one
    // occurrence and one fire, and the watermark moves once the refusal drops.
    // watermark。予定は発火して確定したが、その後のウォーターマーク更新が拒否される。
    // このため後続の各巡回は同じ予定を再び導出する。記録済みの判定は有効なままで、発生予定と発火は一つ
    // だけとなり、拒否を解除した時点でウォーターマークが進む。
    private Clocked watermark() throws Exception {
        String session = createSession("watermark");
        String id = create(session, "FG11B_WATERMARK", "* * * * *", "watermark-base");
        refuse("watermark", "UPDATE", "ma_schedule", "NEW.schedule_id = '" + id
                + "' AND NOT (NEW.watermark_slot <=> OLD.watermark_slot)", "NEW.watermark_slot");
        return () -> {
            Map<String, Object> occurrence = awaitOccurrence(id, "fired");
            long slot = ((Number) occurrence.get("slot")).longValue();
            awaitRefused("watermark", 3);
            assertThat(occurrenceKeys(id)).containsExactly((String) occurrence.get("occurrence_key"));
            assertOneRun(session, id, (String) occurrence.get("run_id"), (String) occurrence.get("occurrence_key"),
                    1, 0);
            dropRefusal("watermark");
            waiting().atMost(Duration.ofSeconds(30)).until(() -> {
                Long watermark = jdbc.queryForObject("SELECT watermark_slot FROM ma_schedule WHERE tenant_id = ?"
                        + " AND schedule_id = ?", Long.class, tenant, id);
                return watermark != null && watermark >= slot;
            });
            request("DELETE", "/v1/agent-automations/" + id, null, "watermark-retire", 202);
        };
    }

    // revision-race: the scanner's fire of revision 1 is parked before the Harness while an
    // update commits revision 2. The Harness answers automation_revision_stale, and the scanner
    // re-pins the occurrence and fires revision 2: the slot fires once, never skipped. The
    // update lands as soon as the fire is parked, well inside the connector's request timeout:
    // a fire parked past it would be re-driven on its own.
    // revision-race。スキャナーによるリビジョン 1 の発火を Harness の手前で保留している間に、
    // 更新がリビジョン 2 をコミットする。Harness が automation_revision_stale を返すと、スキャナーは
    // 対象リビジョンを固定し直し、リビジョン 2 を発火する。予定はスキップされず一度だけ発火する。
    // 保留直後、コネクターの要求タイムアウトより十分早く更新する。タイムアウトを過ぎて保留すると、
    // 発火自体が再試行されるためである。
    private Clocked revisionRace() throws Exception {
        String session = createSession("race");
        String id = create(session, "FG11B_RACE_ONE", "* * * * *", "race-base");
        Hold hold = hold("revision-race", body -> kind(body, "fire_run") && id.equals(body.path("scheduleId")
                .asText()));
        var update = java.util.concurrent.CompletableFuture.supplyAsync(() -> {
            try {
                assertThat(hold.reached().await(150, TimeUnit.SECONDS)).as("the fire reached the relay").isTrue();
                return request("POST", "/v1/agent-automations/" + id, Map.of("prompt",
                        "FG11B_RACE_TWO reply with FG11_DONE."), "race-update", 202).path("definition_revision")
                        .asLong();
            } catch (Exception error) {
                throw new IllegalStateException(error);
            } finally {
                hold.release().countDown();
            }
        }, modelExecutor);
        return () -> {
            assertThat(update.get(150, TimeUnit.SECONDS)).isEqualTo(2);
            Map<String, Object> occurrence = awaitOccurrence(id, "fired");
            String key = (String) occurrence.get("occurrence_key");
            var fires = operations.stream().filter(operation -> id.equals(operation.scheduleId())
                    && kind(operation, "fire_run") && key.equals(operation.occurrenceKey())).toList();
            assertThat(fires).extracting(Operation::status).containsExactly(409, 202);
            assertThat(fires).extracting(operation -> revisionOf(operation)).containsExactly(1L, 2L);
            assertOneRun(session, id, (String) occurrence.get("run_id"), key, 2, 0);
            assertThat(modelPrompts).filteredOn(prompt -> prompt.contains("Automation ID: " + id)
                    && prompt.contains("Occurrence: " + key)).singleElement()
                    .satisfies(prompt -> assertThat(prompt).contains("FG11B_RACE_TWO"));
            request("DELETE", "/v1/agent-automations/" + id, null, "race-retire", 202);
        };
    }

    // receipt-claim: the create's request receipt is refused in MySQL before anything is
    // relayed. Nothing reaches the Harness, the caller is not told a refusal it would not retry,
    // and once the refusal drops the retry creates the definition once.
    // receipt-claim。何も中継する前に、作成リクエストの受領記録を MySQL が拒否する。Harness には何も届
    // かず、呼び出し元には再試行をやめるような拒否を伝えない。拒否を解除すると再試行で定義を一度だけ
    // 作成する。
    private void receiptClaim() throws Exception {
        String session = createSession("claim");
        refuse("receipt-claim", "INSERT", "ma_request_receipt", "NEW.idempotency_key = 'receipt-claim'", "NULL");
        Map<String, Object> definition = definition(session, "FG11B_CLAIM", "0 0 1 1 *");
        HttpResponse<String> refused = send("POST", "/v1/agent-automations", definition, "receipt-claim");
        assertThat(refused.statusCode()).as(refused.body()).isGreaterThanOrEqualTo(500);
        assertThat(refusedCount("receipt-claim")).isPositive();
        assertThat(operations).filteredOn(operation -> kind(operation, "define_schedule")
                && operation.body().contains("FG11B_CLAIM")).as("relayed without a receipt").isEmpty();
        dropRefusal("receipt-claim");
        String id = request("POST", "/v1/agent-automations", definition, "receipt-claim", 202).path("id").asText();
        assertOperations(id, "define_schedule", 1, 0);
        assertThat(commands(session, "defineSchedule")).hasSize(1);
    }

    // receipt-settle: the Harness commits the definition and Spring's settle of the receipt is
    // refused. The retry finds the receipt claimed but unanswered, re-drives the same operation
    // id, and answers the committed revision 1 without committing again.
    // receipt-settle。Harness は定義をコミット済みだが、Spring の受領記録の確定が拒否される。
    // 再試行は取得済み・未応答の記録を見つけて同じ操作 ID を再処理し、再コミットせずコミット済みの
    // リビジョン 1 を返す。
    private void receiptSettle() throws Exception {
        String session = createSession("receipt");
        refuse("receipt-settle", "UPDATE", "ma_request_receipt", "NEW.idempotency_key = 'receipt-settle'"
                + " AND NEW.result_json <> ''", "NULL");
        Map<String, Object> definition = definition(session, "FG11B_RECEIPT", "0 0 1 1 *");
        HttpResponse<String> refused = send("POST", "/v1/agent-automations", definition, "receipt-settle");
        assertThat(refused.statusCode()).as(refused.body()).isGreaterThanOrEqualTo(500);
        assertThat(refusedCount("receipt-settle")).isPositive();
        dropRefusal("receipt-settle");
        JsonNode created = request("POST", "/v1/agent-automations", definition, "receipt-settle", 202);
        String id = created.path("id").asText();
        assertThat(created.path("definition_revision").asLong()).isEqualTo(1);
        assertOperations(id, "define_schedule", 2, 0);
        assertThat(sameOperationId(id, "define_schedule")).isTrue();
        assertThat(commands(session, "defineSchedule")).hasSize(1);
    }

    private String create(String session, String marker, String cron, String key) throws Exception {
        return request("POST", "/v1/agent-automations", definition(session, marker, cron), key, 202).path("id")
                .asText();
    }

    private Hold hold(String name, Predicate<JsonNode> rule) {
        Hold hold = new Hold(rule, new CountDownLatch(1), new CountDownLatch(1));
        assertThat(holds.putIfAbsent(name, hold)).as(name).isNull();
        return hold;
    }

    private static boolean kind(Operation operation, String kind) {
        return kind.equals(operation.kind());
    }

    private long revisionOf(Operation operation) {
        try {
            return json.readTree(operation.body()).path("definitionRevision").asLong();
        } catch (IOException error) {
            throw new IllegalStateException(error);
        }
    }

    private List<String> occurrenceKeys(String scheduleId) {
        return jdbc.queryForList("SELECT occurrence_key FROM ma_schedule_occurrence WHERE tenant_id = ? AND"
                + " schedule_id = ? ORDER BY slot", String.class, tenant, scheduleId);
    }

    // FG9b's store refusal: a trigger refuses every write of this tenant that matches until it is
    // dropped, and the MyISAM row it writes first survives the rollback, so a case can count the
    // refusals and read what each one refused ({@code detail}, an expression over NEW).
    // FG9b のストア拒否。トリガーは取り外すまで、条件に合うこのテナントの書き込みをすべて拒否する。
    // 拒否前に書く MyISAM 行はロールバック後も残るため、各ケースが拒否回数と対象の詳細（NEW を使う式
    // detail）を確認できる。
    private void refuse(String name, String event, String table, String condition, String detail) {
        jdbc.execute("CREATE TABLE IF NOT EXISTS fg11b_fire (tenant_id VARCHAR(64) NOT NULL, case_name"
                + " VARCHAR(64) NOT NULL, detail VARCHAR(512) NULL, fired_at TIMESTAMP(6) NOT NULL DEFAULT"
                + " CURRENT_TIMESTAMP(6)) ENGINE = MyISAM");
        String trigger = "fg11b_" + UUID.randomUUID().toString().replace("-", "");
        assertThat(refusals.putIfAbsent(name, trigger)).as(name).isNull();
        jdbc.execute("CREATE TRIGGER " + trigger + " BEFORE " + event + " ON " + table + " FOR EACH ROW BEGIN IF"
                + " NEW.tenant_id = '" + tenant + "' AND " + condition + " THEN INSERT INTO fg11b_fire (tenant_id,"
                + " case_name, detail) VALUES ('" + tenant + "', '" + name + "', " + detail + "); SIGNAL SQLSTATE"
                + " '45000' SET MESSAGE_TEXT = 'FG11B_" + name.toUpperCase().replace('-', '_') + "'; END IF; END");
    }

    private void dropRefusal(String name) {
        jdbc.execute("DROP TRIGGER IF EXISTS " + refusals.remove(name));
    }

    // Drops every trigger this test installed, each on its own so one failing drop leaves none of
    // the others on the shared fork's schema, then the refusal table they wrote to.
    // テストで設定したトリガーを個別に解除し、その後で書き込み先の拒否記録テーブルを削除する。
    // 一つの解除に失敗しても、他のトリガーを共有フォークのスキーマに残さないためである。
    private void dropRefusals() {
        if (jdbc == null) {
            return;
        }
        RuntimeException failure = null;
        try {
            for (String trigger : refusals.values()) {
                try {
                    jdbc.execute("DROP TRIGGER IF EXISTS " + trigger);
                } catch (RuntimeException error) {
                    if (failure == null) {
                        failure = error;
                    } else {
                        failure.addSuppressed(error);
                    }
                }
            }
            jdbc.execute("DROP TABLE IF EXISTS fg11b_fire");
        } finally {
            refusals.clear();
        }
        if (failure != null) {
            throw failure;
        }
    }

    private int refusedCount(String name) {
        return jdbc.queryForObject("SELECT COUNT(*) FROM fg11b_fire WHERE tenant_id = ? AND case_name = ?",
                Integer.class, tenant, name);
    }

    private List<String> refusedDetails(String name) {
        return jdbc.queryForList("SELECT detail FROM fg11b_fire WHERE tenant_id = ? AND case_name = ? ORDER BY"
                + " fired_at", String.class, tenant, name);
    }

    private void awaitRefused(String name, int times) {
        waiting().atMost(Duration.ofSeconds(150)).untilAsserted(() -> {
            assertNoModelFailure();
            assertThat(refusedCount(name)).as("%s refusals", name).isGreaterThanOrEqualTo(times);
        });
    }

    private boolean anySelected(String letter, String... names) {
        for (String name : names) {
            if (selected(letter, name)) {
                return true;
            }
        }
        return false;
    }

    private boolean selected(String letter, String name) {
        String selected = System.getProperty("qwen." + letter + ".case", "");
        return selected.isEmpty() || selected.equals(name);
    }

    private void arm(String name, Predicate<JsonNode> rule) {
        assertThat(armed.putIfAbsent(name, rule)).as(name).isNull();
    }

    private static boolean kind(JsonNode body, String kind) {
        return kind.equals(body.path("kind").asText());
    }

    private static String prompt(JsonNode body) {
        return body.path("definition").path("prompt").asText();
    }

    // A lost Harness answer reaches the caller as the operation's unknown outcome.
    // Harness の応答が失われたことは、操作の結果不明として呼び出し元に届く。
    private static void assertRefused(HttpResponse<String> response) {
        assertThat(response.statusCode()).as(response.body()).isEqualTo(503);
        assertThat(response.body()).contains("automation_operation_unknown");
    }

    private void assertOperations(String scheduleId, String kind, int total, int dropped) {
        var matching = operations.stream().filter(operation -> scheduleId.equals(operation.scheduleId())
                && kind.equals(operation.kind())).toList();
        assertThat(matching).as("%s operations for %s", kind, scheduleId).hasSize(total);
        assertThat(matching).filteredOn(Operation::dropped).hasSize(dropped);
    }

    private boolean sameOperationId(String scheduleId, String kind) throws Exception {
        var ids = new java.util.HashSet<String>();
        for (Operation operation : operations) {
            if (scheduleId.equals(operation.scheduleId()) && kind.equals(operation.kind())) {
                ids.add(json.readTree(operation.body()).path("operationId").asText());
            }
        }
        return ids.size() == 1;
    }

    // One occurrence, one run chain: the fires the Harness saw for it (the dropped one and its
    // re-drive), its two fire revisions and its settle committed once, one accepted input and
    // one model Turn. Everything is scoped to this occurrence: a later slot of an every-minute
    // definition, due while the other cases run, is a run of its own.
    // 発生予定一つにつき実行系列は一つである。Harness が受けた発火（応答が失われた試行とその再試行）、
    // 発火の二つのリビジョンと結果の確定が一度だけコミットされ、受け入れ済み入力とモデル Turn
    // も一つずつである。すべてこの発生予定の範囲で確認する。他のケースの実行中に期日を迎えた毎分の定義
    // の後続予定は別の実行である。
    private void assertOneRun(String session, String scheduleId, String runId, String occurrenceKey,
            int fires, int dropped) throws Exception {
        waiting().atMost(Duration.ofSeconds(60)).until(() -> "completed".equals(runState(runId)));
        var fired = operations.stream().filter(operation -> scheduleId.equals(operation.scheduleId())
                && "fire_run".equals(operation.kind()) && occurrenceKey.equals(operation.occurrenceKey())).toList();
        // A negative count asks only that the occurrence was fired at least once: a crash
        // case cannot know how many transient refusals its re-drive met first.
        // 件数が負なら、発生予定が少なくとも一度発火したことだけを要求する。異常終了のケースでは、
        // 再試行が先に何回の一時的な拒否を受けたかは確定できない。
        if (fires < 0) {
            assertThat(fired).as("fires of %s", occurrenceKey).isNotEmpty();
        } else {
            assertThat(fired).as("fires of %s", occurrenceKey).hasSize(fires);
        }
        assertThat(fired).filteredOn(Operation::dropped).hasSize(dropped);
        assertThat(commands(session, "fireRun")).filteredOn(command -> command.startsWith(runId + ":"))
                .containsExactly(runId + ":1", runId + ":2");
        assertThat(commands(session, "settleRun")).filteredOn(command -> command.startsWith(runId + ":"))
                .containsExactly(runId + ":3");
        assertThat(recordRevision(session, "automation_run", runId)).isEqualTo(3);
        assertThat(events(session, "input.accepted")).filteredOn(event -> event.startsWith(runId + ":"))
                .containsExactly(runId + ":input:accepted");
        assertThat(events(session, "turn.settled")).filteredOn(event -> event.contains(runId))
                .containsExactly("turn:" + runId + ":input");
        assertThat(modelPrompts).filteredOn(prompt -> prompt.contains("Automation ID: " + scheduleId)
                && prompt.contains("Occurrence: " + occurrenceKey)).hasSize(1);
        Map<String, Object> occurrence = jdbc.queryForMap("SELECT outcome, run_id FROM ma_schedule_occurrence"
                + " WHERE tenant_id = ? AND schedule_id = ? AND occurrence_key = ?", tenant, scheduleId,
                occurrenceKey);
        assertThat(occurrence).containsEntry("outcome", "fired").containsEntry("run_id", runId);
    }

    private Map<String, Object> awaitOccurrence(String scheduleId, String outcome) {
        AtomicReference<Map<String, Object>> found = new AtomicReference<>();
        waiting().atMost(Duration.ofSeconds(150)).until(() -> {
            var rows = jdbc.queryForList("SELECT occurrence_key, slot, outcome, reason, attempts, run_id FROM"
                    + " ma_schedule_occurrence WHERE tenant_id = ? AND schedule_id = ? AND occurrence_key LIKE"
                    + " 'schedule:%' ORDER BY slot", tenant, scheduleId);
            if (rows.isEmpty() || "firing".equals(rows.getFirst().get("outcome"))) {
                return false;
            }
            found.set(rows.getFirst());
            return true;
        });
        assertThat(found.get()).as("the first slot of %s", scheduleId).containsEntry("outcome", outcome);
        return found.get();
    }

    private List<String> commands(String session, String operation) {
        return jdbc.queryForList("SELECT CAST(command_id AS CHAR) FROM ma_session_journal_tx WHERE tenant_id = ?"
                + " AND session_id = ? AND operation = ? ORDER BY journal_revision", String.class, tenant, session,
                operation);
    }

    // The event ids of one kind the Session's journal committed.
    // Session のジャーナルにコミットされた、指定した種別のイベント ID。
    private List<String> events(String session, String kind) throws Exception {
        var ids = new ArrayList<String>();
        for (byte[] record : jdbc.queryForList("SELECT record_bytes FROM ma_session_journal_tx WHERE tenant_id"
                + " = ? AND session_id = ? ORDER BY journal_revision", byte[].class, tenant, session)) {
            for (String line : new String(record, StandardCharsets.UTF_8).lines().toList()) {
                JsonNode entry = json.readTree(line);
                if ("managed_session_event_v1".equals(entry.path("subtype").asText())
                        && kind.equals(entry.path("managedSession").path("kind").asText())) {
                    ids.add(entry.path("managedSession").path("eventId").asText());
                }
            }
        }
        return ids;
    }

    private long recordRevision(String session, String domain, String recordId) {
        return jdbc.queryForObject("SELECT revision FROM ma_session_record WHERE tenant_id = ? AND session_id = ?"
                + " AND domain = ? AND record_id = ?", Long.class, tenant, session, domain, recordId);
    }

    private Map<String, Object> definition(String session, String marker, String cron) {
        return Map.of("session_id", session, "goal", marker, "cron", cron, "timezone", "UTC",
                "prompt", marker + " reply with FG11_DONE.");
    }

    private String runState(String runId) {
        List<String> states = jdbc.queryForList("SELECT task_state FROM ma_session_record WHERE tenant_id = ?"
                + " AND domain = 'automation_run' AND record_id = ?", String.class, tenant, runId);
        return states.isEmpty() ? null : states.getFirst();
    }

    // FG11d: a definition created disabled records no fired occurrence and no
    // run across two due slots, and the first slot after enabling fires once.
    // FG11d。無効な状態で作成した定義では、2 回の予定時刻を過ぎても発火済みの予定も実行も記録され
    // ない。有効にした後の最初の予定が一度だけ発火する。
    @Test
    @Timeout(600)
    void fg11dDisabledSpanNeverFiresOnMySql() throws Exception {
        boot("fg11d");
        String session = createSession("disable");
        Map<String, Object> body = new java.util.LinkedHashMap<>(
                definition(session, "FG11D_DISABLE", "* * * * *"));
        body.put("enabled", false);
        String id = request("POST", "/v1/agent-automations", body, "fg11d-base", 202).path("id").asText();
        long disabledAt = System.currentTimeMillis();
        // Two minute boundaries pass while the definition is disabled.
        // 定義が無効な間に分境界を 2 回通過する。
        waiting().atMost(Duration.ofSeconds(200)).until(() -> System.currentTimeMillis()
                >= (disabledAt / 60_000 + 2) * 60_000 + 5_000);
        assertThat(jdbc.queryForList("SELECT occurrence_key FROM ma_schedule_occurrence WHERE tenant_id = ?"
                + " AND schedule_id = ? AND outcome = 'fired'", String.class, tenant, id))
                .as("no slot fires while disabled").isEmpty();
        assertThat(jdbc.queryForList("SELECT record_id FROM ma_session_record WHERE tenant_id = ?"
                + " AND session_id = ? AND domain = 'automation_run'", String.class, tenant, session))
                .as("no run while disabled").isEmpty();
        long enabledAt = System.currentTimeMillis();
        request("POST", "/v1/agent-automations/" + id, Map.of("enabled", true), "fg11d-enable", 202);
        Map<String, Object> fired = awaitOccurrence(id, "fired");
        assertThat(fired).as("the first slot after enabling fires").containsEntry("outcome", "fired");
        // A dropped re-arm back-fills the disabled span instead of arming now.
        // 再設定が抜けると、現時点から再開する代わりに無効期間の予定を遡って埋めてしまう。
        assertThat(((Number) fired.get("slot")).longValue())
                .as("the fired slot is not older than the enable").isGreaterThanOrEqualTo(enabledAt);
        assertThat(jdbc.queryForList("SELECT occurrence_key FROM ma_schedule_occurrence WHERE tenant_id = ?"
                + " AND schedule_id = ? AND outcome = 'fired'", String.class, tenant, id))
                .as("exactly one fired slot after enabling").hasSize(1);
        assertThat(jdbc.queryForList("SELECT record_id FROM ma_session_record WHERE tenant_id = ?"
                + " AND session_id = ? AND domain = 'automation_run'", String.class, tenant, session))
                .as("exactly one run after enabling").hasSize(1);
        request("DELETE", "/v1/agent-automations/" + id, null, "fg11d-retire", 202);
    }

    // FG11e: the run's task event feed and the public Session stream are both
    // cut while the wake Turn is held — after the fire, before the settle —
    // and resumed from the last position each reader saw once the run has
    // settled. Each reader's prefix and resumed suffix is that stream's
    // committed journal, item for item: a resume that restarts below its
    // cursor repeats an item, and one that starts past it loses one.
    // FG11e。発火後、結果の確定前にウェイクの Turn を保留し、その間に実行のタスクイベント配信と公開
    // Session ストリームの両方を切断する。実行が確定したら、各読み取り側が最後に観測した位置から再開
    // する。切断前と再開後の内容をつなぐと、各ストリームのコミット済みジャーナルに項目単位で一致する。
    // カーソルより前から再開すれば重複し、先から再開すれば欠落する。
    @Test
    @Timeout(600)
    void fg11eStreamsResumeAcrossTheSettleOnMySql() throws Exception {
        // A stream the case cut stays open server-side until its next write
        // fails, holding Spring's graceful shutdown for its whole 30 s window;
        // a short heartbeat is that write.
        // テストが切断したストリームは、サーバー側の次の書き込みが失敗するまで開いたままになり、Spring
        // の正常終了を猶予期間の 30 秒いっぱい待たせる。短い間隔のハートビートでその書き込みを発生
        // させる。
        springExtras.add("--qwen.managed-agent.events.heartbeat-interval=2s");
        boot("fg11e");
        String session = createSession("stream-gap");
        String id = create(session, "FG11A_HOLD", "0 0 1 1 *", "fg11e-stream-base");
        SessionStream cutStream = new SessionStream(session, 0);
        List<String> beforeFire = settledSessionLedger(session);
        cutStream.awaitThrough(beforeFire.size());
        String run = request("POST", "/v1/agent-automations/" + id + "/runs", null, "fg11e-stream-run", 202)
                .path("id").asText();
        waiting().atMost(Duration.ofSeconds(60)).until(() -> modelPrompts.stream()
                .anyMatch(prompt -> prompt.contains("manual:fg11e-stream-run")));
        String task = automationTask(session);
        // One event per page, so every page boundary the cut reader crossed is
        // a cursor it resumed from.
        // ページごとに 1 イベントを返す。これで切断された読み取り側が越えたすべてのページ境界について、
        // 再開位置としてのカーソルを検査できる。
        List<JsonNode> taskPrefix = new ArrayList<>();
        String taskCut = taskEvents(session, task, null, taskPrefix);
        cutStream.abort();
        // Read the position only once the reader stopped: a frame read after
        // it would be replayed on resume and count as a duplicate.
        // 読み取り側が停止した後に位置を取得する。それ以降に読み取ったフレームがあると、再開時に再生され
        // て重複に数えられるためである。
        long sessionCut = cutStream.lastSequence();
        assertThat(taskPrefix).as("the held run committed task events before the cut").isNotEmpty();
        assertThat(taskPrefix).extracting(event -> event.path("state").asText())
                .as("the cut lands before the settle").doesNotContain("completed", "failed", "cancelled");
        heldModel.countDown();
        waiting().atMost(Duration.ofSeconds(120)).until(() -> "completed".equals(runState(run)));

        List<JsonNode> taskSuffix = new ArrayList<>();
        taskEvents(session, task, taskCut, taskSuffix);
        List<JsonNode> taskView = new ArrayList<>(taskPrefix);
        taskView.addAll(taskSuffix);
        List<String> taskLedger = taskLedger(session, task);
        assertThat(taskLedger.stream().map(row -> Long.parseLong(row.split(" ")[0])).toList())
                .as("the task journal itself has no gap").isEqualTo(LongStream
                        .rangeClosed(1, taskLedger.size()).boxed().toList());
        assertThat(taskView.stream().map(this::servedTaskEvent).toList())
                .as("the cut prefix and the resumed suffix are the task journal").isEqualTo(taskLedger);
        assertThat(taskView).extracting(event -> event.path("state").asText())
                .as("one terminal state, last").endsWith("completed")
                .filteredOn(state -> List.of("completed", "failed", "cancelled").contains(state)).hasSize(1);
        List<JsonNode> again = new ArrayList<>();
        taskEvents(session, task, taskCut, again);
        assertThat(again).as("a second resume from the same cursor serves the same suffix")
                .isEqualTo(taskSuffix);

        // The precondition the Session arm's automation content waits on
        // (#13598 round 1): the fire and settle add nothing to the Session's
        // public journal, so this arm gates the resume across that window,
        // not the run's own output. A projection that starts carrying the run
        // reddens this line, and the expectation moves with it.
        // Session 側で自動処理の内容を検証するための前提（#13598 第 1 回）。発火と結果の確定は Session
        // の公開ジャーナルに何も追加しないため、ここで確かめるのはその区間をまたいで再開できることで、
        // 実行自身の出力ではない。今後の射影に実行が含まれればこのアサーションが失敗し、期待値も合わせて
        // 変更する。
        assertThat(settledSessionLedger(session)).as("the run adds no event to the Session stream")
                .isEqualTo(beforeFire);
        // A public Turn after the settle gives the resumed reader a tail to
        // reach, so the wait ends on a committed row rather than a timeout.
        // 確定後に公開 Turn を実行し、再開した読み取り側が到達すべき末尾を作る。これで時間切れでなく、
        // コミット済みの行に到達したことで待機を終えられる。
        request("POST", "/v1/agents/sessions/" + session + "/events", Map.of("type",
                "agent.session.input.message", "input", List.of(Map.of("type", "input_text", "text",
                        "FG11E_TAIL"))), "fg11e-stream-tail", 202);
        waiting().atMost(Duration.ofSeconds(60)).untilAsserted(() -> assertThat(jdbc.queryForList(
                "SELECT status FROM ma_turn WHERE tenant_id = ? AND session_id = ?", String.class, tenant,
                session)).containsExactly("COMPLETED"));
        SessionStream resumed = new SessionStream(session, sessionCut);
        resumed.awaitThrough(settledSessionLedger(session).size());
        resumed.abort();
        List<JsonNode> sessionView = new ArrayList<>(cutStream.frames);
        sessionView.addAll(resumed.frames);
        List<Long> sequences = sessionView.stream().map(frame -> frame.path("sequence").asLong()).toList();
        assertThat(sequences).as("the Session view: no gap, no duplicate").isEqualTo(LongStream
                .rangeClosed(1, sequences.size()).boxed().toList());
        assertThat(sessionView.stream().map(frame -> frame.path("sequence").asLong() + " "
                + frame.path("event_id").asText() + " " + frame.path("type").asText()).toList())
                .as("the Session frames are its journal").isEqualTo(sessionLedger(session).stream()
                        .limit(sessionView.size()).toList());

        assertThat(commands(session, "settleRun")).filteredOn(command -> command.startsWith(run + ":"))
                .as("the run settled once").containsExactly(run + ":3");
        assertThat(modelPrompts).filteredOn(prompt -> prompt.contains("Occurrence: manual:fg11e-stream-run"))
                .as("one model Turn for the occurrence").hasSize(1);
        request("DELETE", "/v1/agent-automations/" + id, null, "fg11e-stream-retire", 202);
        assertNoModelFailure();
    }

    // FG11e: the run list is paged newest first while a run is inserted
    // between the pages. The cursor names the last row the first page served,
    // so the second page continues below it: no row repeats, none is skipped,
    // and the inserted run appears only on a fresh first page.
    // FG11e。実行一覧を新しい順にページ分割し、ページ取得の間に新しい実行を挿入する。
    // カーソルは最初のページの最終行を指すため、2 ページ目はその次から続く。重複や欠落はなく、
    // 挿入した実行は最初のページを取り直した場合だけ現れる。
    @Test
    @Timeout(600)
    void fg11eRunListCursorHoldsAcrossAnInsertOnMySql() throws Exception {
        boot("fg11e");
        String session = createSession("run-list");
        String id = create(session, "FG11E_LIST", "0 0 1 1 *", "fg11e-list-base");
        String first = completedRun(id, "fg11e-list-1");
        String second = completedRun(id, "fg11e-list-2");
        String third = completedRun(id, "fg11e-list-3");
        JsonNode head = request("GET", "/v1/agent-automations/" + id + "/runs?limit=2", null, null, 200);
        assertThat(runIds(head)).as("the first page, newest first").containsExactly(third, second);
        assertThat(head.path("has_more").asBoolean()).as("the first page has more").isTrue();
        String cursor = head.path("next_cursor").asText();
        String inserted = completedRun(id, "fg11e-list-4");
        JsonNode rest = request("GET", "/v1/agent-automations/" + id + "/runs?limit=2&cursor=" + cursor, null,
                null, 200);
        assertThat(runIds(rest)).as("the cursor continues below the first page across the insert")
                .containsExactly(first);
        assertThat(rest.path("has_more").asBoolean()).as("the walk ends on the oldest run").isFalse();
        List<String> walk = new ArrayList<>();
        String next = "";
        do {
            JsonNode page = request("GET", "/v1/agent-automations/" + id + "/runs?limit=2"
                    + (next.isEmpty() ? "" : "&cursor=" + next), null, null, 200);
            walk.addAll(runIds(page));
            next = page.path("has_more").asBoolean() ? page.path("next_cursor").asText() : "";
        } while (!next.isEmpty());
        assertThat(walk).as("a fresh walk sees the insert at the head and every run once")
                .containsExactly(inserted, third, second, first);
        assertThat(modelPrompts).filteredOn(prompt -> prompt.contains("Automation ID: " + id))
                .as("one model Turn per run").hasSize(4);
        // The runs settle one after another, so the journal holds one settle
        // per run, in that order, and nothing more.
        // 実行は順番に確定するため、ジャーナルには各実行につき一つの確定記録がその順で並び、それ以外は含
        // まれない。
        assertThat(commands(session, "settleRun")).as("each run settled once")
                .containsExactly(first + ":3", second + ":3", third + ":3", inserted + ":3");
        request("DELETE", "/v1/agent-automations/" + id, null, "fg11e-list-retire", 202);
        assertNoModelFailure();
    }

    // A manual run of the definition, once its run has settled completed.
    // 定義を手動実行し、その実行が completed で確定するのを待ったもの。
    private String completedRun(String scheduleId, String key) throws Exception {
        String run = request("POST", "/v1/agent-automations/" + scheduleId + "/runs", null, key, 202).path("id")
                .asText();
        waiting().atMost(Duration.ofSeconds(60)).until(() -> "completed".equals(runState(run)));
        return run;
    }

    private static List<String> runIds(JsonNode page) {
        var ids = new ArrayList<String>();
        page.path("data").forEach(run -> ids.add(run.path("id").asText()));
        return ids;
    }

    // The public task of the Session's only automation run.
    // この Session に一つだけある自動処理の実行に対応する公開タスク。
    private String automationTask(String session) throws Exception {
        JsonNode tasks = request("GET", "/v1/agents/sessions/" + session + "/tasks", null, null, 200);
        assertThat(tasks.path("data")).as("one task").hasSize(1);
        JsonNode task = tasks.path("data").path(0);
        assertThat(task.path("kind").asText()).as("the task is the run's").isEqualTo("automation_run");
        return task.path("id").asText();
    }

    // Pages the task's events one at a time from {@code after} into
    // {@code into}, and answers the cursor the last page handed back. A page
    // that hands back the cursor it was read from would page forever.
    // タスクのイベントを after から一件ずつページ取得して into に追加し、最終ページが返したカーソルを
    // 返す。読み取りに使ったカーソルと同じものをページが返すと、ページ取得が永久に進まない。
    private String taskEvents(String session, String task, String after, List<JsonNode> into) throws Exception {
        String cursor = after;
        while (true) {
            JsonNode page = request("GET", "/v1/agents/sessions/" + session + "/tasks/" + task + "/events?limit=1"
                    + (cursor == null ? "" : "&after=" + cursor), null, null, 200);
            page.path("data").forEach(into::add);
            String next = page.path("next_cursor").asText();
            if (!page.path("has_more").asBoolean()) {
                return next;
            }
            assertThat(next).as("each page advances the task cursor").isNotEqualTo(cursor);
            cursor = next;
        }
    }

    // The task's committed events, each as its sequence and then exactly what
    // the public read serves for it.
    // タスクのコミット済みイベント。それぞれシーケンス番号に続いて、公開の読み取り側が受け取る内容を
    // そのまま並べる。
    private List<String> taskLedger(String session, String task) {
        return jdbc.query("SELECT sequence_id, event_type, gmt_create, state, runtime_state FROM ma_public_event"
                + " WHERE tenant_id = ? AND session_id = ? AND stream_kind = 'TASK' AND stream_id = ?"
                + " ORDER BY sequence_id", (row, index) -> row.getLong("sequence_id") + " "
                        + row.getString("event_type") + " " + row.getLong("gmt_create") + " "
                        + row.getString("state") + " " + row.getString("runtime_state"), tenant, session, task);
    }

    // The served event as its ledger row. The sequence is decoded from the
    // served cursor here rather than re-encoded with the store's own encoder,
    // so the cursor's format is witnessed independently of the code under
    // test. A cursor outside that format fails here: falling back to its
    // decoded text would accept one that decodes to a bare sequence.
    // 公開されたイベントを台帳行として表す。シーケンス番号は、ストアのエンコーダーで再生成せず、
    // 実際に返されたカーソルをここでデコードして得る。こうしてテスト対象のコードから独立にカーソルの
    // 形式を検証する。所定の形式から外れていれば失敗させる。デコード済みテキストで代用すると、
    // 単なるシーケンス番号しか含まないカーソルを通してしまう。
    private String servedTaskEvent(JsonNode event) {
        String cursor = new String(Base64.getUrlDecoder().decode(event.path("cursor").asText()),
                StandardCharsets.US_ASCII);
        var position = TASK_CURSOR.matcher(cursor);
        assertThat(position.matches()).as("the served cursor %s names a task position", cursor).isTrue();
        return position.group(1) + " " + event.path("type").asText() + " "
                + event.path("created_at").asLong() + " " + text(event, "state") + " "
                + text(event, "runtime_state");
    }

    private static String text(JsonNode node, String field) {
        return node.hasNonNull(field) ? node.get(field).asText() : null;
    }

    // The Session stream's committed public events, as its frames name them.
    // Session ストリームのコミット済み公開イベントを、フレームで示される形式で返す。
    private List<String> sessionLedger(String session) {
        return jdbc.queryForList("SELECT CONCAT(sequence_id, ' ', CAST(event_id AS CHAR), ' ', event_type) FROM"
                + " ma_public_event WHERE tenant_id = ? AND session_id = ? AND stream_kind = 'SESSION' AND"
                + " stream_id = '' ORDER BY sequence_id", String.class, tenant, session);
    }

    // The ledger once every Runtime warm a Turn started has reported: the
    // result lands asynchronously and can follow the Turn's completion.
    // Turn が開始したすべての Runtime ウォームアップから報告を受けた後の台帳。結果は非同期で届き、
    // Turn の完了より後になることがある。
    private List<String> settledSessionLedger(String session) {
        AtomicReference<List<String>> settled = new AtomicReference<>();
        waiting().atMost(Duration.ofSeconds(60)).until(() -> {
            List<String> rows = sessionLedger(session);
            settled.set(rows);
            return rows.stream().filter(row -> row.endsWith(" environment.provisioning")).count()
                    == rows.stream().filter(row -> row.endsWith(" environment.ready")
                            || row.endsWith(" environment.failed")).count();
        });
        return settled.get();
    }

    // One client of a Session's public event stream. It owns its HttpClient,
    // so abort cuts the connection mid-stream the way a lost client does;
    // frames is everything it read.
    // Session の公開イベントストリームのクライアント一つ。自身の HttpClient を所有し、
    // 中断時はクライアントを失った場合と同様にストリームの途中で接続を切る。読み取ったすべてのフレーム
    // は frames に保持する。
    private final class SessionStream {
        private final List<JsonNode> frames = new CopyOnWriteArrayList<>();
        private final AtomicReference<Throwable> failure = new AtomicReference<>();
        private final HttpClient client = HttpClient.newBuilder().version(HttpClient.Version.HTTP_1_1).build();
        private final Thread reader;
        private volatile boolean aborted;

        SessionStream(String session, long after) throws Exception {
            HttpRequest.Builder request = HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port
                    + "/v1/agents/sessions/" + session + "/events?stream=true")).GET()
                    .header("X-Qwen-Tenant-Id", tenant).header("Accept", "text/event-stream");
            if (after > 0) {
                request.header("Last-Event-ID", Long.toString(after));
            }
            HttpResponse<InputStream> response = client.send(request.build(),
                    HttpResponse.BodyHandlers.ofInputStream());
            assertThat(response.statusCode()).as("the Session stream of %s", session).isEqualTo(200);
            reader = Thread.ofVirtual().start(() -> read(response.body()));
            streams.add(this);
        }

        // Each frame's SSE id and event name must be its own sequence and
        // type: a resync frame, which carries no id, fails the reader here.
        // 各 SSE フレームの id とイベント名には、そのフレーム自身のシーケンス番号と種別が必要である。
        // id を持たない再同期フレームがあれば、ここで読み取りを失敗させる。
        private void read(InputStream body) {
            try (BufferedReader lines = new BufferedReader(new InputStreamReader(body, StandardCharsets.UTF_8))) {
                String id = null;
                String event = null;
                StringBuilder data = new StringBuilder();
                for (String line = lines.readLine(); line != null; line = lines.readLine()) {
                    if (line.startsWith("id:")) {
                        id = line.substring(3).trim();
                    } else if (line.startsWith("event:")) {
                        event = line.substring(6).trim();
                    } else if (line.startsWith("data:")) {
                        data.append(data.isEmpty() ? "" : "\n").append(line.substring(5).stripLeading());
                    } else if (line.isEmpty() && !data.isEmpty()) {
                        JsonNode frame = json.readTree(data.toString());
                        if (!frame.path("sequence").asText().equals(id)
                                || !frame.path("type").asText().equals(event)) {
                            throw new IllegalStateException("SSE id/event " + id + "/" + event + " do not name "
                                    + frame);
                        }
                        frames.add(frame);
                        id = null;
                        event = null;
                        data.setLength(0);
                    }
                }
            } catch (IOException | RuntimeException error) {
                if (!aborted) {
                    failure.compareAndSet(null, error);
                }
            }
        }

        long lastSequence() {
            return frames.isEmpty() ? 0 : frames.getLast().path("sequence").asLong();
        }

        void awaitThrough(long sequence) {
            waiting().atMost(Duration.ofSeconds(60)).untilAsserted(() -> {
                assertThat(failure.get()).as("the Session stream reader").isNull();
                assertThat(lastSequence()).as("the Session stream reached %s", sequence)
                        .isGreaterThanOrEqualTo(sequence);
            });
        }

        void abort() throws InterruptedException {
            aborted = true;
            client.shutdownNow();
            reader.join(10_000);
            assertThat(reader.isAlive()).as("the cut stream stopped").isFalse();
        }
    }

    // FG11f: the wake turn's Shell output is captured and published, and the
    // arm faults the physical object write. The store never rewrites the
    // object and never re-runs the Shell, so these assertions read what it
    // kept rather than assuming a retry the store does not drive.
    // One method per arm keeps a stall in one arm inside its own ceiling. The
    // selector keeps the meaning it has for fg11b and fg11c: unset runs every
    // arm, and naming one runs only that one.
    // FG11f。ウェイクのターンが生成した Shell 出力を取得・公開し、テストでは実際のオブジェクト書き込み
    // に障害を発生させる。ストアはオブジェクトの再書き込みも Shell の再実行もしないので、ストアにない
    // 再試行を仮定せず、実際に保持された内容を検査する。分岐ごとにメソッドを設け、一つが停止してもその
    // 分岐の待機上限内に収める。ケースの選択は fg11b や fg11c と同じく、未指定ならすべて、名前を指定す
    // ればその分岐だけを実行する。
    @Test
    @Timeout(600)
    void fg11fPublicationFailsBeforeWriteOnMySql() throws Exception {
        assumeTrue(selected("fg11f", "fail-before-write"));
        runPublicationArm("fail-before-write");
    }

    @Test
    @Timeout(600)
    void fg11fPublicationTimesOutOnMySql() throws Exception {
        assumeTrue(selected("fg11f", "timeout"));
        runPublicationArm("timeout");
    }

    @Test
    @Timeout(600)
    void fg11fPublicationFaultsSettleOnceOnMySql() throws Exception {
        assumeTrue(selected("fg11f", "drop-ack-after-write"));
        runPublicationArm("drop-ack-after-write");
    }

    private void runPublicationArm(String arm) throws Exception {
        publicationFaults = publicationFaults(arm);
        boot("fg11f");
        String definition = request("POST", "/v1/agents", Map.of(
                "model", Map.of(),
                "instructions", "Run the Shell command the prompt names.",
                "tools", List.of(Map.of("type", "hosted_profile", "profile", "hosted-workspace-shell/1")),
                // A Shell definition must start with an asking policy (#13271);
                // the case answers the wake turn's permission request below.
                // Shell を使う定義は確認を求めるポリシーで開始する必要がある（#13271）。
                // 後続のテストでウェイクのターンから届く許可要求に応答する。
                "permission_policy", Map.of("approval_mode", "default")), "fg11f-definition", 202)
                .path("id").asText();
        String session = request("POST", "/api/agent/web-shell/v1/sessions/create", Map.of(
                "agentId", definition, "idempotencyKey", "fg11f-session", "input", List.of(),
                "workspace", Map.of("workspaceId", "workspace-0", "cwdRelative", "child")),
                "fg11f-session", 202).path("sessionId").asText();
        waiting().atMost(Duration.ofSeconds(60)).untilAsserted(() -> assertThat(jdbc.queryForObject(
                "SELECT status FROM ma_session WHERE tenant_id = ? AND session_id = ?", String.class, tenant,
                session)).isEqualTo("ACTIVE"));
        request("POST", "/v1/agents/sessions/" + session + "/events", Map.of(
                "type", "agent.session.input.message",
                "input", List.of(Map.of("type", "input_text", "text", "FG11_WARM fg11f"))), "fg11f-warm", 202);
        waiting().atMost(Duration.ofSeconds(90)).untilAsserted(() -> assertThat(jdbc.queryForList(
                "SELECT status FROM ma_turn WHERE tenant_id = ? AND session_id = ?", String.class, tenant, session))
                .containsExactly("COMPLETED"));
        String id = request("POST", "/v1/agent-automations",
                definition(session, "FG11F_SHELL", "* * * * *"), "fg11f-base", 202).path("id").asText();
        // The wake turn asks for permission before it runs the Shell; answer it
        // the way an operator would for as long as this case needs.
        // ウェイクのターンは Shell の実行前に許可を求める。このケースが必要とする間、運用者と同じように
        // 応答する。
        java.util.Set<String> answeredActions = ConcurrentHashMap.newKeySet();
        Thread approver = Thread.ofVirtual().start(() -> {
            for (int attempt = 0; attempt < 240 && !Thread.currentThread().isInterrupted(); attempt++) {
                try {
                    JsonNode page = request("POST", "/api/agent/web-shell/v1/actions/query",
                            Map.of("sessionId", session), "fg11f-actions-" + attempt, 200);
                    for (JsonNode action : page.path("data")) {
                        String actionId = action.path("actionId").asText();
                        if (!answeredActions.add(actionId)) {
                            continue;
                        }
                        request("POST", "/api/agent/web-shell/v1/actions/respond", Map.of(
                                "sessionId", session,
                                "actionId", actionId,
                                "idempotencyKey", "fg11f-respond-" + actionId,
                                "requestId", "fg11f-shell",
                                "response", Map.of("kind", "permission", "optionId", "allow",
                                        "inputRevision", action.path("inputRevision").asLong(),
                                        "policyRevision", action.path("policyRevision").asText())),
                                "fg11f-respond-" + actionId, 202);
                    }
                    Thread.sleep(500);
                } catch (InterruptedException stopped) {
                    return;
                } catch (Exception transientFailure) {
                    // The action may not exist yet; keep polling.
                    // Action がまだ作成されていない場合があるので、ポーリングを続ける。
                }
            }
        });
        Map<String, Object> occurrence = awaitOccurrence(id, "fired");
        String runId = (String) occurrence.get("run_id");
        waiting().atMost(Duration.ofSeconds(120)).untilAsserted(() -> assertThat(runState(runId))
                .isIn("completed", "failed", "cancelled"));
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_record WHERE tenant_id = ?"
                + " AND session_id = ? AND domain = 'automation_run'", Integer.class, tenant, session))
                .as("one automation_run").isEqualTo(1);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_tool_execution"
                + " WHERE harness_session_id = ?", Integer.class, session)).as("one Shell execution").isEqualTo(1);
        List<String> puts = jdbc.queryForList("SELECT state FROM ma_operation"
                + " WHERE tenant_id = ? AND operation_kind = 'OBJECT_PUT'", String.class, tenant);
        // The injected fault must have fired. Without this a dropped injection
        // leaves an ordinary publication that passes every other assertion.
        // 設定した障害が実際に発生したことを確認する。これを検査しないと、障害が発生しなかった通常の公開
        // でも他のアサーションはすべて通る。
        assertThat(publicationFaultsSeen.get()).as("the injected fault fired").isGreaterThanOrEqualTo(1);
        if ("drop-ack-after-write".equals(arm)) {
            // The lost ack is transient: the store reconciles by reading the
            // object back and settles the put exactly once.
            // 受領確認の消失は一時的である。ストアはオブジェクトを読み戻して照合し、PUT を一度だけ確定
            // する。
            assertThat(puts).as("the lost ack reconciles to settled puts").isNotEmpty()
                    .allMatch("RETURNED"::equals);
            assertThat(physicalPuts).as("each object was written exactly once").isNotEmpty()
                    .allSatisfy((key, count) -> assertThat(count).as(key).isEqualTo(1));
            assertThat(publicationObjects).as("the committed object is kept").isNotEmpty();
            // The Shell writes 2 MiB of "a" against a 4 MiB publication limit,
            // so the retained chunks must add up to exactly that and hold the
            // run's own bytes rather than any same-sized placeholder.
            // The store also writes its envelope beside the payload, so count
            // only the chunks that carry this run's own bytes: a same-sized
            // placeholder would leave nothing to count.
            // Shell は公開上限 4 MiB に対して 2 MiB 分の a を書く。保持されたチャンクの合計が正確に 2 MiB
            // であり、同サイズの代替データでなくこの実行自身のバイト列であることを確認する。
            // ストアはペイロードと別にエンベロープも書くので、集計するのはこの実行のバイト列を格納している
            // チャンクだけである。同サイズの代替データなら対象は 0 件になる。
            java.util.List<byte[]> captured = publicationObjects.values().stream()
                    .filter(bytes -> bytes.length >= 64 * 1024)
                    .filter(bytes -> {
                        for (byte value : bytes) {
                            if (value != 'a') {
                                return false;
                            }
                        }
                        return true;
                    }).toList();
            assertThat(captured).as("the capture landed as chunks of this run's output").isNotEmpty();
            assertThat(captured.stream().mapToLong(bytes -> bytes.length).sum())
                    .as("the retained payload is the Shell's 2 MiB").isEqualTo(2 * 1024 * 1024);
        } else {
            assertThat(puts).as("a refused write stays unresolved").isNotEmpty()
                    .allMatch("UNKNOWN"::equals);
            assertThat(publicationObjects).as("nothing was stored").isEmpty();
        }
        approver.interrupt();
        request("DELETE", "/v1/agent-automations/" + id, null, "fg11f-retire", 202);
    }

    // FG11g: a definition's gate probe decides each fire in the Workspace
    // Runtime before any run is claimed
    // (docs/design/2026-10-22-managed-automation-gate.md): a quiet probe never
    // wakes the Session, a printing one wakes it once with the output attached,
    // a failing one is counted on the definition, and a reply lost after the
    // probe ran replays the Broker's receipt instead of running it again. The
    // probe scripts log every execution to a file beside them, so the number of
    // executions is read from the Workspace, not inferred.
    // FG11g。定義のゲート検査は実行を取得する前に Workspace の Runtime で各発火の可否を決める
    // （docs/design/2026-10-22-managed-automation-gate.md）。無出力なら Session を起動せず、出力があれ
    // ばその内容を添付して一度だけ起動する。失敗は定義に計上する。検査後の応答が失われても再実行せず、
    // Broker の受領記録を再生する。各スクリプトは自身の隣に置いたファイルに毎回の実行を記録するため、
    // 実行回数は推測せず Workspace から読み取れる。
    @Test
    @Timeout(600)
    void fg11gGateProbesDecideEveryFireOnMySql() throws Exception {
        shellSessions = true;
        boot("fg11g");
        scannerHold = SchedulerHold.hold(spring.getBean("managedAutomationScheduler",
                ThreadPoolTaskScheduler.class), Duration.ofSeconds(30));
        List<Clocked> cases = new ArrayList<>();
        if (selected("fg11g", "quiet-never-wakes")) {
            cases.add(gateQuietNeverWakes());
        }
        if (selected("fg11g", "output-wakes-once")) {
            cases.add(gateOutputWakesOnce());
        }
        if (selected("fg11g", "lost-reply-after-delivery")) {
            cases.add(gateLostReplyAfterDelivery());
        }
        if (selected("fg11g", "failing-gate")) {
            cases.add(gateFailing());
        }
        if (selected("fg11g", "lost-reply-before-claim")) {
            cases.add(gateLostReplyBeforeClaim());
        }
        scannerHold.countDown();
        for (Clocked clocked : cases) {
            clocked.settle();
        }
        assertThat(armed).as("every armed reply was dropped").isEmpty();
        assertNoModelFailure();
    }

    // quiet-never-wakes: two slots of a gate that prints nothing leave two
    // skipped/gate_quiet rows, one probe execution each, no run record and no
    // model prompt; the definition reports the quiet streak.
    // quiet-never-wakes。何も出力しないゲートで 2 回の予定がともに skipped/gate_quiet になり、
    // それぞれの検査実行は一度、実行レコードとモデルへのプロンプトは 0 件になる。定義には無出力の連続
    // 回数が表示される。
    private Clocked gateQuietNeverWakes() throws Exception {
        String session = createShellSession("gate-quiet");
        String gate = gateScript("fg11g-quiet", "exit 0");
        JsonNode created = request("POST", "/v1/agent-automations",
                gatedDefinition(session, "FG11G_QUIET", gate), "fg11g-quiet-base", 202);
        assertThat(created.path("gate").asText()).isEqualTo(gate);
        assertThat(created.has("gate_status")).isFalse();
        String id = created.path("id").asText();
        return () -> {
            awaitDecidedSlots(id, 2);
            List<Map<String, Object>> rows = decidedSlots(id);
            assertThat(rows).as("every slot is withheld as quiet").allSatisfy(row -> assertThat(row)
                    .containsEntry("outcome", "skipped").containsEntry("reason", "gate_quiet"));
            assertThat(executions("fg11g-quiet")).as("one probe per slot").isEqualTo(rows.size());
            assertThat(jdbc.queryForList("SELECT record_id FROM ma_session_record WHERE tenant_id = ?"
                    + " AND session_id = ? AND domain = 'automation_run'", String.class, tenant, session))
                    .as("no run while the gate is quiet").isEmpty();
            assertThat(modelPrompts).noneMatch(prompt -> prompt.contains("Automation ID: " + id));
            JsonNode read = request("GET", "/v1/agent-automations/" + id, null, "fg11g-quiet-read", 200);
            assertThat(read.path("gate_status").path("last_outcome").asText()).isEqualTo("quiet");
            assertThat(read.path("gate_status").path("quiet_since_delivery").asInt())
                    .isGreaterThanOrEqualTo(2);
            assertThat(read.path("gate_status").path("consecutive_failures").asInt()).isEqualTo(0);
            request("DELETE", "/v1/agent-automations/" + id, null, "fg11g-quiet-retire", 202);
        };
    }

    // output-wakes-once: the probe prints on its second execution only; the
    // first slot is quiet, the second fires one run whose model prompt carries
    // the output as data, and nothing fires twice for that occurrence.
    // output-wakes-once。検査が出力を返すのは 2 回目だけ。最初の予定は無出力で、二番目に一つだけ実行が
    // 発火し、モデルへのプロンプトに出力をデータとして含める。その予定で二度発火するものはない。
    private Clocked gateOutputWakesOnce() throws Exception {
        String session = createShellSession("gate-output");
        String gate = gateScript("fg11g-output",
                "if [ \"$(wc -l < fg11g-output.log)\" -eq 2 ]; then echo \"FG11G_EVENT: comment on #7\"; fi");
        String id = request("POST", "/v1/agent-automations",
                gatedDefinition(session, "FG11G_OUTPUT", gate), "fg11g-output-base", 202).path("id").asText();
        return () -> {
            Map<String, Object> fired = awaitOccurrenceWith(id, "fired");
            String key = (String) fired.get("occurrence_key");
            assertOneRun(session, id, (String) fired.get("run_id"), key, 1, 0);
            String prompt = modelPrompts.stream().filter(each -> each.contains("Occurrence: " + key))
                    .findFirst().orElseThrow();
            assertThat(prompt).contains("Gate output.").contains("<gate-output>")
                    .contains("FG11G_EVENT: comment on #7").contains("</gate-output>");
            List<Map<String, Object>> rows = decidedSlots(id);
            assertThat(rows.get(0)).as("the first slot was quiet")
                    .containsEntry("outcome", "skipped").containsEntry("reason", "gate_quiet");
            assertThat(rows).filteredOn(row -> "fired".equals(row.get("outcome"))).hasSize(1);
            assertThat(executions("fg11g-output")).as("one probe per slot").isEqualTo(rows.size());
            JsonNode read = request("GET", "/v1/agent-automations/" + id, null, "fg11g-output-read", 200);
            assertThat(read.path("gate_status").path("last_outcome").asText()).isIn("delivered", "quiet");
            request("DELETE", "/v1/agent-automations/" + id, null, "fg11g-output-retire", 202);
        };
    }

    // lost-reply-after-delivery: the probe prints on its first execution and
    // the Harness's fire_run reply is dropped after the run committed. The
    // re-driven call replays the committed run: one probe execution for that
    // slot, one claim, one dispatch, one model prompt.
    // lost-reply-after-delivery。検査は初回に出力し、実行のコミット後に Harness の fire_run の応答が失
    // われる。再度の呼び出しはコミット済みの実行を再生し、その予定での検査、取得、ディスパッチ、
    // モデルへのプロンプトはそれぞれ一度だけである。
    private Clocked gateLostReplyAfterDelivery() throws Exception {
        String session = createShellSession("gate-lost-after");
        String gate = gateScript("fg11g-lost-after",
                "if [ \"$(wc -l < fg11g-lost-after.log)\" -eq 1 ]; then echo \"FG11G_LOST_AFTER\"; fi");
        String id = request("POST", "/v1/agent-automations",
                gatedDefinition(session, "FG11G_LOST_AFTER", gate), "fg11g-lost-after-base", 202)
                .path("id").asText();
        arm("gate-lost-reply-after-delivery", body -> kind(body, "fire_run")
                && id.equals(body.path("scheduleId").asText()));
        return () -> {
            Map<String, Object> fired = awaitOccurrenceWith(id, "fired");
            String key = (String) fired.get("occurrence_key");
            assertThat(((Number) fired.get("attempts")).intValue()).as("re-driven once").isEqualTo(1);
            assertOneRun(session, id, (String) fired.get("run_id"), key, 2, 1);
            List<Map<String, Object>> rows = decidedSlots(id);
            assertThat(rows.get(0)).as("the first slot is the delivered one")
                    .containsEntry("occurrence_key", key).containsEntry("outcome", "fired");
            // The dropped reply cost no second execution: one probe per slot.
            // 再生で受領結果を引き継ぐため、応答が失われても検査は各予定につき一度だけである。
            assertThat(executions("fg11g-lost-after")).isEqualTo(rows.size());
            request("DELETE", "/v1/agent-automations/" + id, null, "fg11g-lost-after-retire", 202);
        };
    }

    // failing-gate: a probe that exits 1 withholds every slot as gate_failed,
    // carries its exit and its stderr tail in last_error, grows the
    // definition's failure streak, and never commits a run.
    // failing-gate。終了コード 1 の検査はすべての予定を gate_failed として見送り、last_error
    // に終了コードと標準エラーの末尾を記録する。定義の連続失敗回数は増え、実行はコミットしない。
    private Clocked gateFailing() throws Exception {
        String session = createShellSession("gate-failing");
        String gate = gateScript("fg11g-failing", "echo nope >&2; exit 1");
        String id = request("POST", "/v1/agent-automations",
                gatedDefinition(session, "FG11G_FAILING", gate), "fg11g-failing-base", 202).path("id").asText();
        return () -> {
            awaitDecidedSlots(id, 2);
            List<Map<String, Object>> rows = decidedSlots(id);
            assertThat(rows).allSatisfy(row -> assertThat(row)
                    .containsEntry("outcome", "skipped").containsEntry("reason", "gate_failed")
                    .containsEntry("last_error", "exited with code 1; stderr: nope"));
            assertThat(executions("fg11g-failing")).isEqualTo(rows.size());
            assertThat(jdbc.queryForList("SELECT record_id FROM ma_session_record WHERE tenant_id = ?"
                    + " AND session_id = ? AND domain = 'automation_run'", String.class, tenant, session))
                    .as("no run while the gate fails").isEmpty();
            assertThat(modelPrompts).noneMatch(prompt -> prompt.contains("Automation ID: " + id));
            JsonNode read = request("GET", "/v1/agent-automations/" + id, null, "fg11g-failing-read", 200);
            assertThat(read.path("gate_status").path("last_outcome").asText()).isEqualTo("failed");
            assertThat(read.path("gate_status").path("consecutive_failures").asInt())
                    .isGreaterThanOrEqualTo(2);
            assertThat(read.path("gate_status").path("last_error").asText())
                    .isEqualTo("exited with code 1; stderr: nope");
            request("DELETE", "/v1/agent-automations/" + id, null, "fg11g-failing-retire", 202);
        };
    }

    // lost-reply-before-claim: a quiet probe's fire_run reply is dropped. The
    // re-driven call reads the Broker's receipt of the first execution, so the
    // slot still settles quiet after exactly one execution.
    // lost-reply-before-claim。無出力の検査の fire_run 応答が失われる。再度の呼び出しは最初の検査
    // に対する Broker の受領記録を読むため、検査を一度だけ実行して予定は無出力として確定する。
    private Clocked gateLostReplyBeforeClaim() throws Exception {
        String session = createShellSession("gate-lost-before");
        String gate = gateScript("fg11g-lost-before", "exit 0");
        String id = request("POST", "/v1/agent-automations",
                gatedDefinition(session, "FG11G_LOST_BEFORE", gate), "fg11g-lost-before-base", 202)
                .path("id").asText();
        arm("gate-lost-reply-before-claim", body -> kind(body, "fire_run")
                && id.equals(body.path("scheduleId").asText()));
        return () -> {
            awaitDecidedSlots(id, 1);
            Map<String, Object> first = decidedSlots(id).get(0);
            assertThat(first).containsEntry("outcome", "skipped").containsEntry("reason", "gate_quiet");
            assertThat(((Number) first.get("attempts")).intValue()).as("re-driven once").isEqualTo(1);
            assertThat(operations).filteredOn(operation -> id.equals(operation.scheduleId())
                    && "fire_run".equals(operation.kind())
                    && first.get("occurrence_key").equals(operation.occurrenceKey()))
                    .as("the slot was asked twice, once dropped").hasSize(2)
                    .filteredOn(Operation::dropped).hasSize(1);
            // The replay read the receipt: the script ran once for that slot.
            // 再生時は受領記録を読んだので、この予定に対するスクリプトの実行回数は一度だけである。
            assertThat(executions("fg11g-lost-before")).isEqualTo(decidedSlots(id).size());
            assertThat(jdbc.queryForList("SELECT record_id FROM ma_session_record WHERE tenant_id = ?"
                    + " AND session_id = ? AND domain = 'automation_run'", String.class, tenant, session))
                    .isEmpty();
            request("DELETE", "/v1/agent-automations/" + id, null, "fg11g-lost-before-retire", 202);
        };
    }

    /** A public Shell Session on the Workspace, warmed by one Turn, the way the publication arm boots.
     * 公開テストと同じ手順で起動し、一つの Turn でウォームアップした Workspace 上の公開 Shell
     * Session。
     */
    private String createShellSession(String name) throws Exception {
        String definition = request("POST", "/v1/agents", Map.of(
                "model", Map.of(),
                "instructions", "Reply with FG11_DONE.",
                "tools", List.of(Map.of("type", "hosted_profile", "profile", "hosted-workspace-shell/1")),
                "permission_policy", Map.of("approval_mode", "default")), "fg11g-definition-" + name, 202)
                .path("id").asText();
        String session = request("POST", "/api/agent/web-shell/v1/sessions/create", Map.of(
                "agentId", definition, "idempotencyKey", "fg11g-session-" + name, "input", List.of(),
                "workspace", Map.of("workspaceId", "workspace-0", "cwdRelative", "child")),
                "fg11g-session-" + name, 202).path("sessionId").asText();
        waiting().atMost(Duration.ofSeconds(60)).untilAsserted(() -> assertThat(jdbc.queryForObject(
                "SELECT status FROM ma_session WHERE tenant_id = ? AND session_id = ?", String.class, tenant,
                session)).isEqualTo("ACTIVE"));
        request("POST", "/v1/agents/sessions/" + session + "/events", Map.of(
                "type", "agent.session.input.message",
                "input", List.of(Map.of("type", "input_text", "text", "FG11_WARM " + name))), "fg11g-warm-" + name,
                202);
        waiting().atMost(Duration.ofSeconds(90)).untilAsserted(() -> assertThat(jdbc.queryForList(
                "SELECT status FROM ma_turn WHERE tenant_id = ? AND session_id = ?", String.class, tenant, session))
                .containsExactly("COMPLETED"));
        return session;
    }

    /** A probe script in the Session's directory that logs each execution, then runs `body`.
     * Session のディレクトリに置く検査スクリプト。実行のたびに記録を残してから body を実行する。
     */
    private String gateScript(String name, String body) throws IOException {
        Path child = temporary.resolve("workspace-0").resolve("child");
        Files.writeString(child.resolve(name + ".sh"), "#!/bin/sh\necho run >> " + name + ".log\n" + body + "\n");
        return "sh ./" + name + ".sh";
    }

    private int executions(String name) throws IOException {
        Path log = temporary.resolve("workspace-0").resolve("child").resolve(name + ".log");
        return Files.exists(log) ? Files.readAllLines(log).size() : 0;
    }

    private Map<String, Object> gatedDefinition(String session, String marker, String gate) {
        Map<String, Object> body = new java.util.LinkedHashMap<>(definition(session, marker, "* * * * *"));
        body.put("gate", gate);
        return body;
    }

    private List<Map<String, Object>> decidedSlots(String scheduleId) {
        return jdbc.queryForList("SELECT occurrence_key, outcome, reason, attempts, last_error, run_id"
                + " FROM ma_schedule_occurrence WHERE tenant_id = ? AND schedule_id = ?"
                + " AND occurrence_key LIKE 'schedule:%' AND outcome <> 'firing' ORDER BY slot", tenant, scheduleId);
    }

    private void awaitDecidedSlots(String scheduleId, int count) {
        waiting().atMost(Duration.ofSeconds(200)).until(() -> decidedSlots(scheduleId).size() >= count);
    }

    /** The first scheduled occurrence that settled with `outcome`, waiting past quiet ones.
     * 無出力の予定があればその先まで待ち、指定の outcome で確定した最初の定期実行予定を返す。
     */
    private Map<String, Object> awaitOccurrenceWith(String scheduleId, String outcome) {
        AtomicReference<Map<String, Object>> found = new AtomicReference<>();
        waiting().atMost(Duration.ofSeconds(240)).until(() -> {
            for (Map<String, Object> row : decidedSlots(scheduleId)) {
                if (outcome.equals(row.get("outcome"))) {
                    found.set(row);
                    return true;
                }
            }
            return false;
        });
        return found.get();
    }

    private HostedGateTestSupport.PublicationFaults publicationFaults(String arm) {
        return new HostedGateTestSupport.PublicationFaults() {
            @Override
            public void beforePut(String key, byte[] bytes) {
                if ("fail-before-write".equals(arm)) {
                    publicationFaultsSeen.incrementAndGet();
                    throw new com.aliyun.oss.OSSException("Injected write failure", "InternalError",
                            "request", "host", "fg11f-bucket", key, "resource");
                }
                if ("timeout".equals(arm)) {
                    publicationFaultsSeen.incrementAndGet();
                    try {
                        Thread.sleep(11_000);
                    } catch (InterruptedException interrupted) {
                        Thread.currentThread().interrupt();
                    }
                    throw new com.aliyun.oss.ClientException("SocketTimeout");
                }
            }

            @Override
            public void afterPut(String key, byte[] bytes) {
                if ("drop-ack-after-write".equals(arm)) {
                    publicationFaultsSeen.incrementAndGet();
                    throw new com.aliyun.oss.ClientException("Connection reset after commit");
                }
            }
        };
    }

    // FG11d slice 2: a public TASK_CANCEL stops only the run it names; the
    // definition and its future slots survive.
    // FG11d スライス 2。公開の TASK_CANCEL は指定した実行だけを停止し、定義と今後の予定を残す。
    @Test
    @Timeout(600)
    void fg11dCancelStopsOnlyTheTargetRunOnMySql() throws Exception {
        boot("fg11d");
        String session = createSession("cancel");
        String id = request("POST", "/v1/agent-automations",
                definition(session, "FG11A_HOLD", "0 0 1 1 *"), "fg11d-cancel-base", 202).path("id").asText();
        String run = request("POST", "/v1/agent-automations/" + id + "/runs", null, "fg11d-cancel-run", 202)
                .path("id").asText();
        waiting().atMost(Duration.ofSeconds(60)).until(() -> modelPrompts.stream()
                .anyMatch(prompt -> prompt.contains("manual:fg11d-cancel-run")));
        // The public task id is the projection's, not the run record id. The
        // listing is newest-first; pin the kind so a later task cannot silently
        // take the cancel.
        // 公開タスク ID は実行レコードの ID ではなく射影の ID である。一覧は新しい順なので、後から追加さ
        // れた別タスクを誤ってキャンセルしないよう種別も確認する。
        JsonNode tasks = request("GET", "/v1/agents/sessions/" + session + "/tasks", null, null, 200);
        JsonNode task = tasks.path("data").path(0);
        assertThat(task.path("kind").asText()).as("the newest task is the run's").isEqualTo("automation_run");
        String taskId = task.path("id").asText();
        assertThat(taskId).as("the run projects a public task").isNotEmpty();
        request("POST", "/v1/agents/sessions/" + session + "/tasks/" + taskId + "/cancel", null,
                "fg11d-cancel-task", 202);
        // The parked model is the hold point: the turn cannot run, so the cancel
        // wins and the run settles cancelled before the model is released.
        // 保留しているモデルでターンの進行が止まるので、モデルを解放する前にキャンセルが先に処理され、
        // 実行が cancelled で確定する。
        waiting().atMost(Duration.ofSeconds(120)).untilAsserted(() -> assertThat(runState(run))
                .as("the target run is cancelled").isEqualTo("cancelled"));
        assertThat(request("GET", "/v1/agents/sessions/" + session + "/tasks/" + taskId, null, null, 200)
                .path("state").asText()).as("the task settles cancelled").isEqualTo("cancelled");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_schedule_occurrence WHERE tenant_id = ?"
                + " AND schedule_id = ? AND occurrence_key = ?", Integer.class, tenant, id,
                "manual:fg11d-cancel-run")).as("the occurrence settles once").isEqualTo(1);
        assertThat(jdbc.queryForObject("SELECT outcome FROM ma_schedule_occurrence WHERE tenant_id = ?"
                + " AND schedule_id = ? AND occurrence_key = ?", String.class, tenant, id,
                "manual:fg11d-cancel-run")).as("the occurrence fired once").isEqualTo("fired");
        assertThat(request("GET", "/v1/agent-automations/" + id, null, null, 200).path("state").asText())
                .as("the schedule survives its run's cancel").isEqualTo("live");
        heldModel.countDown();
        request("DELETE", "/v1/agent-automations/" + id, null, "fg11d-cancel-retire", 202);
    }

    // FG11d: the fire is parked in the relay before the Harness admits it, so the
    // occurrence exists and no run does, and the definition is retired there. The
    // retire settles the occurrence instead of leaving it to the recovery sweep:
    // `skipped` for `definition_retired` with no attempt, no run, no Turn. A claim
    // already held at `intent` is a different branch — the Harness cancels it on
    // its own, which the CLI-side session case pins; this lane does not reach it.
    // FG11d。Harness が受け入れる前にリレーで発火を保留し、発生予定はあるが実行がない状態で定義を廃止
    // する。廃止処理自身が発生予定を確定し、復旧スイープに残さない。結果は definition_retired による
    // skipped で、試行・実行・Turn はいずれもない。intent の時点で取得済みなら別分岐で、Harness
    // 自身がキャンセルする。これは CLI 側の Session テストで検証し、この経路からは到達しない。
    @Test
    @Timeout(600)
    void fg11dRetireAtIntentSettlesTheClaimOnMySql() throws Exception {
        boot("fg11d");
        String session = createSession("retire-intent");
        String id = request("POST", "/v1/agent-automations",
                definition(session, "FG11D_INTENT", "0 0 1 1 *"), "fg11d-intent-base", 202).path("id").asText();
        Hold parked = hold("retire-at-intent",
                body -> kind(body, "fire_run") && id.equals(body.path("scheduleId").asText()));
        // The manual fire blocks while parked, so it cannot run on this thread.
        // Its answer crosses threads as data: an assertion raised inside the
        // thread would be swallowed, and the case would then accept any status.
        // 保留中の手動発火はブロックするため、このスレッドで実行できない。応答はデータとしてスレッド間で
        // 受け渡す。別スレッド内でアサーションを投げても握りつぶされ、どのステータスでもケースが合格して
        // しまうためである。
        AtomicReference<HttpResponse<String>> answered = new AtomicReference<>();
        AtomicReference<Throwable> lost = new AtomicReference<>();
        Thread manual = Thread.ofVirtual().start(() -> {
            try {
                answered.set(send("POST", "/v1/agent-automations/" + id + "/runs", null, "fg11d-intent-run"));
            } catch (Throwable failure) {
                lost.set(failure);
            }
        });
        assertThat(parked.reached().await(150, TimeUnit.SECONDS)).as("the fire parked at admission").isTrue();
        request("DELETE", "/v1/agent-automations/" + id, null, "fg11d-intent-retire", 202);
        parked.release().countDown();
        manual.join(150_000);
        assertThat(lost.get()).as("the fire request completes").isNull();
        HttpResponse<String> answer = answered.get();
        assertThat(answer).as("the fire was answered").isNotNull();
        // Retire and the fire race: the retire either refuses the fire outright or
        // wins after admission. Any other answer is a defect, so nothing here may
        // absorb it.
        // 廃止と発火が競合した場合、廃止が発火を最初から拒否するか、受け入れた後に廃止が先に成立する。
        // それ以外は不具合なので、ここで応答を握りつぶさない。
        assertThat(answer.statusCode()).as("the fire is admitted or refused: %s", answer.body())
                .isIn(202, 409);
        if (answer.statusCode() == 409) {
            assertThat(answer.body()).as("the refused fire names the skipped run")
                    .contains("automation_run_skipped");
        }
        Map<String, Object> claim = jdbc.queryForMap("SELECT outcome, reason, attempts FROM ma_schedule_occurrence"
                + " WHERE tenant_id = ? AND schedule_id = ? AND occurrence_key = ?", tenant, id,
                "manual:fg11d-intent-run");
        assertThat(claim).as("the retired claim settles skipped, never unknown")
                .containsEntry("outcome", "skipped").containsEntry("reason", "definition_retired");
        assertThat(((Number) claim.get("attempts")).intValue()).as("no attempt was spent").isZero();
        assertThat(jdbc.queryForList("SELECT record_id FROM ma_session_record WHERE tenant_id = ?"
                + " AND session_id = ? AND domain = 'automation_run'", String.class, tenant, session))
                .as("no run commits behind a claim that never started").isEmpty();
        assertThat(modelPrompts).as("the retired claim never reaches the model")
                .noneMatch(prompt -> prompt.contains("FG11D_INTENT"));
    }

    // FG11d: a Session carrying a live definition is closed, and the next slot
    // records `skipped` for `session_not_active` with no model Turn. This pins
    // today's behaviour rather than changing it; later slots reach the same
    // admission refusal while the definition stays live, which the reason line
    // tells apart from a retirement.
    // FG11d。有効な定義を持つ Session をクローズすると、次の予定が session_not_active により skipped
    // と記録され、モデルの Turn は発生しない。現行の動作を検証し、挙動は変えない。定義が有効なまま後続
    // の予定も同じ理由で拒否されるので、記録された理由で廃止と区別できる。
    @Test
    @Timeout(600)
    void fg11dClosedSessionSkipsTheNextSlotOnMySql() throws Exception {
        workspaceLifecycle = true;
        boot("fg11d");
        String session = createSession("close-queued");
        // Park the scanner until the Session has closed: a minute boundary in
        // the setup window would otherwise let the definition fire while the
        // Session is still active, and that prompt would outlive the close and
        // redden the final assertion for the wrong reason.
        // Session が閉じるまでスキャナーを保留する。準備中に分境界を迎えて定義が稼働中の Session
        // で発火すると、そのプロンプトがクローズ後まで残り、別の理由で最後のアサーションが失敗して
        // しまう。
        scannerHold = SchedulerHold.hold(spring.getBean("managedAutomationScheduler",
                ThreadPoolTaskScheduler.class), Duration.ofSeconds(30));
        String id = request("POST", "/v1/agent-automations",
                definition(session, "FG11D_CLOSE", "* * * * *"), "fg11d-close-base", 202).path("id").asText();
        String close = request("POST", "/v1/agents/sessions/" + session + "/close", null, "fg11d-close", 202)
                .path("id").asText();
        waiting().atMost(Duration.ofSeconds(60)).untilAsserted(() -> assertThat(request("GET",
                "/v1/agents/sessions/" + session + "/operations/" + close, null, null, 200)
                .path("status").asText()).as("the close completes").isEqualTo("completed"));
        // The close is what decides the slot's fate, so the scanner starts here.
        // 予定の結果を決めるのはクローズなので、その完了後のここからスキャナーを起動する。
        scannerHold.countDown();
        assertThat(awaitOccurrence(id, "skipped")).as("the skip names the closed Session")
                .containsEntry("reason", "session_not_active");
        assertThat(modelPrompts).as("no Turn starts for a closed Session")
                .noneMatch(prompt -> prompt.contains("FG11D_CLOSE"));
        request("DELETE", "/v1/agent-automations/" + id, null, "fg11d-close-retire", 202);
    }

    // FG11d: a close cannot cut a turn that is in flight. The Session answers
    // `409 turn_active`, so an automation input queued behind that turn is
    // decided by the turn rather than by the close attempt — the refusal is what
    // this arm can pin, because no close ever reaches the queue.
    // FG11d。進行中のターンはクローズで中断できず、Session は 409 turn_active を返す。
    // そのターンの後ろで待つ自動処理入力を決定するのはターン自身で、クローズの試行ではない。
    // クローズはキューには到達しないため、この分岐で実証できるのは拒否応答である。
    @Test
    @Timeout(600)
    void fg11dCloseIsRefusedWhileATurnIsActiveOnMySql() throws Exception {
        workspaceLifecycle = true;
        boot("fg11d");
        String session = createSession("close-turn-active");
        String id = request("POST", "/v1/agent-automations",
                definition(session, "FG11A_HOLD", "0 0 1 1 *"), "fg11d-active-base", 202).path("id").asText();
        // The fire parks on the model, so the Session carries an active turn.
        // 発火はモデルの応答待ちで保留されるため、Session には実行中のターンがある。
        request("POST", "/v1/agent-automations/" + id + "/runs", null, "fg11d-active-held", 202);
        waiting().atMost(Duration.ofSeconds(60)).until(() -> modelPrompts.stream()
                .anyMatch(prompt -> prompt.contains("manual:fg11d-active-held")));
        HttpResponse<String> refused = send("POST", "/v1/agents/sessions/" + session + "/close", null,
                "fg11d-close-active");
        assertThat(refused.statusCode()).as("a close cannot cut an active turn").isEqualTo(409);
        assertThat(refused.body()).as("the refusal names the turn").contains("turn_active");
        heldModel.countDown();
        request("DELETE", "/v1/agent-automations/" + id, null, "fg11d-active-retire", 202);
    }

    // FG11d: a retry under the same key reuses the run it already created. The
    // second POST answers that run, records no second occurrence and starts no
    // second Turn, so a client retrying a lost answer cannot double the work.
    // FG11d。同じキーで再試行すると既存の実行を再利用する。2 回目の POST はその実行を返し、
    // 二つ目の予定の記録も、二つ目の Turn の開始もしない。応答消失後のクライアントの再試行で作業が二重
    // にならない。
    @Test
    @Timeout(600)
    void fg11dRetriedFireReusesItsRunOnMySql() throws Exception {
        boot("fg11d");
        String session = createSession("retry-reuse");
        String id = request("POST", "/v1/agent-automations",
                definition(session, "FG11D_RETRY", "0 0 1 1 *"), "fg11d-retry-base", 202).path("id").asText();
        String first = request("POST", "/v1/agent-automations/" + id + "/runs", null, "fg11d-retry-run", 202)
                .path("id").asText();
        String second = request("POST", "/v1/agent-automations/" + id + "/runs", null, "fg11d-retry-run", 202)
                .path("id").asText();
        assertThat(second).as("the retry answers the run it already made").isEqualTo(first);
        // The fire commits asynchronously: wait for the occurrence and for the
        // Turn it starts before judging what the retry did not add.
        // 発火は非同期にコミットされる。再試行で何も追加されなかったと判定する前に、発生予定とそこから
        // 起動した Turn を待つ。
        waiting().atMost(Duration.ofSeconds(60)).untilAsserted(() -> assertThat(jdbc.queryForList(
                "SELECT occurrence_key FROM ma_schedule_occurrence WHERE tenant_id = ? AND schedule_id = ?",
                String.class, tenant, id)).as("one occurrence").hasSize(1));
        waiting().atMost(Duration.ofSeconds(60)).until(() -> modelPrompts.stream()
                .anyMatch(prompt -> prompt.contains("Automation ID: " + id)));
        assertThat(modelPrompts).filteredOn(prompt -> prompt.contains("Automation ID: " + id))
                .as("both requests share one Turn").hasSize(1);
        request("DELETE", "/v1/agent-automations/" + id, null, "fg11d-retry-retire", 202);
    }

    // FG11d: a run that completes on its own keeps its outcome. A cancel that
    // arrives after the run settled is refused with
    // `409 task_action_unavailable`, and neither the run nor its occurrence is
    // rewritten.
    // FG11d。自力で完了した実行は結果を保持する。確定後に来たキャンセルは 409 task_action_unavailable
    // で拒否し、実行も発生予定も書き換えない。
    @Test
    @Timeout(600)
    void fg11dSettledRunKeepsItsOutcomeOnMySql() throws Exception {
        boot("fg11d");
        String session = createSession("settled-outcome");
        String id = request("POST", "/v1/agent-automations",
                definition(session, "FG11D_SETTLED", "0 0 1 1 *"), "fg11d-settled-base", 202).path("id").asText();
        String run = request("POST", "/v1/agent-automations/" + id + "/runs", null, "fg11d-settled-run", 202)
                .path("id").asText();
        waiting().atMost(Duration.ofSeconds(90)).untilAsserted(() -> assertThat(runState(run))
                .as("the run completes on its own").isEqualTo("completed"));
        JsonNode task = request("GET", "/v1/agents/sessions/" + session + "/tasks", null, null, 200)
                .path("data").path(0);
        assertThat(task.path("kind").asText()).as("the newest task is the run's").isEqualTo("automation_run");
        HttpResponse<String> refused = send("POST",
                "/v1/agents/sessions/" + session + "/tasks/" + task.path("id").asText() + "/cancel", null,
                "fg11d-settled-cancel");
        assertThat(refused.statusCode()).as("a settled run is not cancellable: %s", refused.body()).isEqualTo(409);
        // The refusal is the projection's "does not accept a cancellation now",
        // not `task_already_settled`: the settled task is no longer a cancel
        // target at all, so the coordinator never reaches its terminal branch.
        // 拒否は射影が示す「現在キャンセルを受け付けない」であり、task_already_settled ではない。
        // 確定済みタスクはもはやキャンセル対象でなく、コーディネーターの終端分岐に到達しない。
        assertThat(refused.body()).as("the refusal names the closed window")
                .contains("task_action_unavailable");
        assertThat(runState(run)).as("the run keeps its own outcome").isEqualTo("completed");
        assertThat(jdbc.queryForMap("SELECT outcome FROM ma_schedule_occurrence WHERE tenant_id = ?"
                + " AND schedule_id = ? AND occurrence_key = ?", tenant, id, "manual:fg11d-settled-run"))
                .as("the occurrence stays fired").containsEntry("outcome", "fired");
        request("DELETE", "/v1/agent-automations/" + id, null, "fg11d-settled-retire", 202);
    }

    // FG11d: retrying a cancel under the same key reuses its operation. The
    // second request answers the already-cancelled task, records nothing new and
    // starts no Turn.
    // FG11d。同じキーでキャンセルを再試行すると同じ操作を再利用する。2 回目の要求はキャンセル済みの
    // タスクを返し、何も追加で記録せず、Turn も開始しない。
    @Test
    @Timeout(600)
    void fg11dCancelRetryReusesItsOperationOnMySql() throws Exception {
        boot("fg11d");
        String session = createSession("cancel-retry");
        String id = request("POST", "/v1/agent-automations",
                definition(session, "FG11A_HOLD", "0 0 1 1 *"), "fg11d-cancel-retry-base", 202).path("id").asText();
        String run = request("POST", "/v1/agent-automations/" + id + "/runs", null, "fg11d-cancel-retry-run", 202)
                .path("id").asText();
        waiting().atMost(Duration.ofSeconds(60)).until(() -> modelPrompts.stream()
                .anyMatch(prompt -> prompt.contains("manual:fg11d-cancel-retry-run")));
        JsonNode task = request("GET", "/v1/agents/sessions/" + session + "/tasks", null, null, 200)
                .path("data").path(0);
        assertThat(task.path("kind").asText()).as("the newest task is the run's").isEqualTo("automation_run");
        String taskId = task.path("id").asText();
        JsonNode first = request("POST", "/v1/agents/sessions/" + session + "/tasks/" + taskId + "/cancel",
                null, "fg11d-cancel-retry", 202);
        waiting().atMost(Duration.ofSeconds(120)).untilAsserted(() -> assertThat(runState(run))
                .as("the run is cancelled").isEqualTo("cancelled"));
        // The retry reuses the committed cancel instead of acting twice, and the
        // answer has to say so: same operation, the task it names, and the
        // replay flag. Without them "reuses its operation" would rest on the run
        // state alone, which a second operation could also have produced.
        // 再試行はコミット済みのキャンセルを再利用して二重に処理しない。応答に同じ操作、その対象タスク、
        // 再生フラグが含まれることを確認する。これらがなければ操作の再利用を実行状態だけで判断することに
        // なるが、別の操作でも同じ状態になり得る。
        JsonNode second = request("POST", "/v1/agents/sessions/" + session + "/tasks/" + taskId + "/cancel",
                null, "fg11d-cancel-retry", 202);
        assertThat(first.path("id").asText()).as("the first cancel commits an operation").isNotEmpty();
        assertThat(second.path("id").asText()).as("the retry answers the same operation")
                .isEqualTo(first.path("id").asText());
        assertThat(second.path("task_id").asText()).as("the operation names the cancelled task")
                .isEqualTo(taskId);
        assertThat(first.path("replayed").asBoolean()).as("the first cancel is not a replay").isFalse();
        assertThat(second.path("replayed").asBoolean()).as("the retry is answered as a replay").isTrue();
        assertThat(runState(run)).as("the retry changes nothing").isEqualTo("cancelled");
        assertThat(jdbc.queryForMap("SELECT outcome FROM ma_schedule_occurrence WHERE tenant_id = ?"
                + " AND schedule_id = ? AND occurrence_key = ?", tenant, id, "manual:fg11d-cancel-retry-run"))
                .as("the occurrence settles once").containsEntry("outcome", "fired");
        heldModel.countDown();
        request("DELETE", "/v1/agent-automations/" + id, null, "fg11d-cancel-retry-retire", 202);
    }

    // FG11d: a second manual fire cannot join a Session that is already running
    // this definition's turn. Admission refuses it with `overlap` — the open
    // Turn and the definition's overlap policy each answer so, and the cell
    // pins the answer rather than which arm produced it — so the queue the
    // cancellation matrix would cancel never forms: the refusal is recorded
    // where an occurrence would go, no run commits behind it and no Turn starts.
    // FG11d。この定義のターンをすでに実行中の Session には、二つ目の手動発火は加われず、overlap
    // で拒否される。未完了 Turn と定義の重複ポリシーはいずれも同じ理由を返すため、このケースは応答を
    // 検査し、どちらの分岐が返したかまでは決めない。したがってキャンセルする入力キューはできず、
    // 予定の記録先に拒否が記録されるだけで、後続の実行も Turn も開始しない。
    @Test
    @Timeout(600)
    void fg11dSecondFireIsRefusedWhileTheFirstRunsOnMySql() throws Exception {
        boot("fg11d");
        String session = createSession("second-fire");
        String id = request("POST", "/v1/agent-automations",
                definition(session, "FG11A_HOLD", "0 0 1 1 *"), "fg11d-second-base", 202).path("id").asText();
        String run = request("POST", "/v1/agent-automations/" + id + "/runs", null, "fg11d-second-first", 202)
                .path("id").asText();
        // The parked model keeps the first run non-terminal, so countActive still
        // sees it. The refusal below is answered by the definition's default
        // `skip` policy at one active run (AutomationScanner's count arm), not by
        // the open-Turn arm: that arm reads public `ma_turn` rows, and none is
        // open here — createSession's warm turn has already completed. Every
        // admission arm answers the same reason, so this cell cannot tell them
        // apart, and it does not pin the open-Turn guard.
        // モデルを保留すると最初の実行が終端に達せず、countActive にも見える。このケースでは実行中 1
        // 件で定義既定の skip ポリシー（AutomationScanner の件数判定）が拒否する。未完了 Turn
        // の判定は公開の ma_turn 行だけを読み、createSession のウォームアップ用 Turn はすでに完了して
        // いるので該当しない。いずれの受け入れ分岐も同じ理由を返すため、このケースでは両者を識別できず、
        // 未完了 Turn のガードは検証していない。
        waiting().atMost(Duration.ofSeconds(60)).until(() -> modelPrompts.stream()
                .anyMatch(prompt -> prompt.contains("manual:fg11d-second-first")));
        HttpResponse<String> refused = send("POST", "/v1/agent-automations/" + id + "/runs", null,
                "fg11d-second-refused");
        assertThat(refused.statusCode()).as("a second fire is refused while the Turn runs: %s",
                refused.body()).isEqualTo(409);
        assertThat(refused.body()).as("the refusal names the overlap")
                .contains("automation_run_skipped").contains("overlap");
        Map<String, Object> decision = jdbc.queryForMap("SELECT outcome, reason, attempts FROM"
                + " ma_schedule_occurrence WHERE tenant_id = ? AND schedule_id = ? AND occurrence_key = ?",
                tenant, id, "manual:fg11d-second-refused");
        assertThat(decision).as("the refused fire records why it did not run")
                .containsEntry("outcome", "skipped").containsEntry("reason", "overlap");
        assertThat(((Number) decision.get("attempts")).intValue()).as("no attempt was spent").isZero();
        assertThat(jdbc.queryForList("SELECT record_id FROM ma_session_record WHERE tenant_id = ?"
                + " AND session_id = ? AND domain = 'automation_run'", String.class, tenant, session))
                .as("only the admitted run exists").containsExactly(run);
        assertThat(modelPrompts).filteredOn(prompt -> prompt.contains("Automation ID: " + id))
                .as("the refused fire starts no Turn").hasSize(1);
        assertThat(runState(run)).as("the first run is untouched by the refusal").isEqualTo("running");
        heldModel.countDown();
        request("DELETE", "/v1/agent-automations/" + id, null, "fg11d-second-retire", 202);
    }

    // FG11d: a cancel stops the run it names and leaves the Session usable. Once
    // the target settles `cancelled`, the next manual fire is admitted and runs
    // to completion — the cancelled turn does not leave the Session wedged, and
    // the definition stays `live`. A scheduled future slot is outside this arm:
    // the definition's cron never comes due inside it.
    // FG11d。キャンセルは指定した実行だけを停止し、Session は使用可能なままになる。対象が cancelled
    // で確定すると、次の手動発火は受け入れられて完了する。キャンセルしたターンが Session を停止させる
    // ことはなく、定義も live のままである。このケースの期間内では定義の cron の期日が来ないため、
    // 将来の定期実行は検証対象外である。
    @Test
    @Timeout(600)
    void fg11dSiblingRunSurvivesACancelOnMySql() throws Exception {
        boot("fg11d");
        String session = createSession("cancel-isolation");
        String id = request("POST", "/v1/agent-automations",
                definition(session, "FG11A_HOLD", "0 0 1 1 *"), "fg11d-iso-base", 202).path("id").asText();
        String first = request("POST", "/v1/agent-automations/" + id + "/runs", null, "fg11d-iso-first", 202)
                .path("id").asText();
        waiting().atMost(Duration.ofSeconds(60)).until(() -> modelPrompts.stream()
                .anyMatch(prompt -> prompt.contains("manual:fg11d-iso-first")));
        JsonNode task = request("GET", "/v1/agents/sessions/" + session + "/tasks", null, null, 200)
                .path("data").path(0);
        assertThat(task.path("kind").asText()).as("the newest task is the run's").isEqualTo("automation_run");
        request("POST", "/v1/agents/sessions/" + session + "/tasks/" + task.path("id").asText() + "/cancel", null,
                "fg11d-iso-cancel", 202);
        waiting().atMost(Duration.ofSeconds(120)).untilAsserted(() -> assertThat(runState(first))
                .as("the target run is cancelled").isEqualTo("cancelled"));
        // The cancelled turn's model call is still in flight; releasing it must
        // not revive the run, and the Session has to admit what comes next.
        // キャンセルされたターンのモデル呼び出しはまだ進行中である。これを解放しても実行は復活せず、
        // Session は次の要求を受け入れられなければならない。
        heldModel.countDown();
        String sibling = request("POST", "/v1/agent-automations/" + id + "/runs", null, "fg11d-iso-sibling", 202)
                .path("id").asText();
        waiting().atMost(Duration.ofSeconds(120)).untilAsserted(() -> assertThat(runState(sibling))
                .as("the sibling run completes").isEqualTo("completed"));
        assertThat(runState(first)).as("the cancel still stands").isEqualTo("cancelled");
        assertThat(request("GET", "/v1/agent-automations/" + id, null, null, 200).path("state").asText())
                .as("the schedule survives both").isEqualTo("live");
        // Every sibling cancel cell pins the occurrence ledger. The row count only
        // catches a spurious third key: a re-drive of a named key is an UPDATE on
        // the (tenant, schedule, occurrence_key) primary key — `deferOccurrence`
        // bumps `attempts` — so it leaves the count alone and is caught by the
        // attempts assertion instead.
        // 関連するキャンセルの各ケースで発生予定の台帳も確認する。行数だけで検出できるのは余計な三つ目の
        // キーである。特定のキーを再処理する場合は主キー (tenant, schedule, occurrence_key) の行を
        // UPDATE し、deferOccurrence が attempts を増やす。行数は変わらないため、試行回数で検出する。
        Map<String, Object> cancelled = jdbc.queryForMap("SELECT outcome, attempts FROM"
                + " ma_schedule_occurrence WHERE tenant_id = ? AND schedule_id = ? AND occurrence_key = ?",
                tenant, id, "manual:fg11d-iso-first");
        assertThat(cancelled).as("the cancelled key keeps its one fired occurrence")
                .containsEntry("outcome", "fired");
        assertThat(((Number) cancelled.get("attempts")).intValue())
                .as("the cancelled key is never re-driven").isZero();
        Map<String, Object> siblingOccurrence = jdbc.queryForMap("SELECT outcome, attempts FROM"
                + " ma_schedule_occurrence WHERE tenant_id = ? AND schedule_id = ? AND occurrence_key = ?",
                tenant, id, "manual:fg11d-iso-sibling");
        assertThat(siblingOccurrence).as("the sibling key fires its own occurrence")
                .containsEntry("outcome", "fired");
        assertThat(((Number) siblingOccurrence.get("attempts")).intValue())
                .as("the sibling key is never re-driven").isZero();
        assertThat(jdbc.queryForList("SELECT occurrence_key FROM ma_schedule_occurrence WHERE tenant_id = ?"
                + " AND schedule_id = ?", String.class, tenant, id))
                .as("no third occurrence key exists").hasSize(2);
        assertThat(modelPrompts).filteredOn(prompt -> prompt.contains("manual:fg11d-iso-first"))
                .as("the cancelled run keeps its one Turn").hasSize(1);
        assertThat(modelPrompts).filteredOn(prompt -> prompt.contains("manual:fg11d-iso-sibling"))
                .as("the sibling runs its own Turn").hasSize(1);
        request("DELETE", "/v1/agent-automations/" + id, null, "fg11d-iso-retire", 202);
    }

    // FG11d: the queued-input arm is reachable on the public surface, and this cell
    // is the witness the design record cites for it. Under `queue_one` admission
    // admits a second manual fire while the first run is active — the open-Turn arm
    // reads only public `ma_turn` rows and the automation wake turn is journal-side,
    // so it never fires — and the second run commits with its input waiting behind
    // the parked turn: no prompt for its occurrence ever appears. Cancelling that
    // queued run is a different matter: measured here, a task cancel is accepted and
    // the run stays `running`, because the queue is settled by the turn, not by the
    // cancel. That arm stays open in the record.
    // FG11d。公開インターフェースで入力がキューに入る分岐に到達できることを示す、設計記録が参照する
    // ケース。queue_one は最初の実行中も二つ目の手動発火を受け入れる。未完了 Turn の判定は公開の
    // ma_turn 行のみを読むが、自動処理のウェイクターンはジャーナル側にあるため、この判定は発動しない。
    // 二つ目の実行がコミットされても入力は保留中のターンの後ろで待ち、その予定のプロンプトは現れない。
    // キューにある実行のキャンセルについては、タスクのキャンセルが受け入れられても実行は running
    // のままと観測された。キューの結果を決めるのはターンで、キャンセルではない。この分岐は設計記録上も
    // 未解決である。
    @Test
    @Timeout(600)
    void fg11dQueueOneAdmitsASecondFireOnMySql() throws Exception {
        boot("fg11d");
        String session = createSession("queue-one");
        Map<String, Object> body = new java.util.LinkedHashMap<>(
                definition(session, "FG11A_HOLD", "0 0 1 1 *"));
        body.put("overlap", "queue_one");
        String id = request("POST", "/v1/agent-automations", body, "fg11d-queue-base", 202)
                .path("id").asText();
        String active = request("POST", "/v1/agent-automations/" + id + "/runs", null,
                "fg11d-queue-active", 202).path("id").asText();
        waiting().atMost(Duration.ofSeconds(60)).until(() -> modelPrompts.stream()
                .anyMatch(prompt -> prompt.contains("manual:fg11d-queue-active")));
        // queue_one admits at one active run, so this fire commits its own run whose
        // input waits behind the parked turn: no second prompt may appear.
        // queue_one は実行中 1 件のときにも受け入れるため、この発火は独自の実行をコミットし、その入力は
        // 保留中のターンの後ろで待つ。二つ目のプロンプトが現れてはいけない。
        String queued = request("POST", "/v1/agent-automations/" + id + "/runs", null,
                "fg11d-queue-second", 202).path("id").asText();
        assertThat(queued).as("the queued fire commits its own run").isNotEqualTo(active);
        waiting().atMost(Duration.ofSeconds(60)).until(() -> runState(queued) != null);
        assertThat(runState(queued)).as("the queued run is committed, not settled")
                .isNotIn("cancelled", "completed", "failed");
        // The parked turn, not the overlap arm, is what holds the queued input, so this
        // is an observation over a dwell rather than an attribution to `queue_one`.
        // 入力を待たせているのは重複判定ではなく保留中のターンなので、一定時間の観測結果として扱い、
        // queue_one 自体の効果とは断定しない。
        waiting().atMost(Duration.ofSeconds(2)).during(Duration.ofMillis(1500))
                .until(() -> modelPrompts.stream().noneMatch(
                        prompt -> prompt.contains("manual:fg11d-queue-second")));
        assertThat(jdbc.queryForMap("SELECT outcome FROM ma_schedule_occurrence WHERE tenant_id = ?"
                + " AND schedule_id = ? AND occurrence_key = ?", tenant, id, "manual:fg11d-queue-second"))
                .as("the queued occurrence is recorded as fired").containsEntry("outcome", "fired");
        assertThat(runState(active)).as("the active run is untouched")
                .isNotIn("cancelled", "completed", "failed");
        heldModel.countDown();
        request("DELETE", "/v1/agent-automations/" + id, null, "fg11d-queue-retire", 202);
    }

    private void boot(String letter) throws Exception {
        assertThat(System.getProperty("mysql.url")).as("FG11 requires real MySQL").startsWith("jdbc:mysql:");
        this.letter = letter;
        tenant = letter.replace("fg11", "fg11-") + "-" + UUID.randomUUID().toString().substring(0, 8);
        Path cli = Path.of(System.getProperty("qwen.cli.entry", "../../dist/cli.js")).toAbsolutePath();
        assertThat(cli).as("Build and bundle the CLI first").isRegularFile();
        node = System.getProperty("node.executable");
        assertThat(node).as("Pass -Dnode.executable with an absolute Node.js 22+ path").isNotBlank();
        temporary = temporary.toRealPath();
        decoy = Files.createDirectory(temporary.resolve("harness-decoy"));
        Files.createDirectory(temporary.resolve("broker"));
        if (publicationFaults != null || workspaceLifecycle || shellSessions) {
            // Durable local-process mode refuses a Runtime state directory any
            // other account can read: the publication arms need it for a public
            // Shell Session, and the Workspace lifecycle arm needs it before a
            // close can be admitted.
            // 永続的なローカルプロセス方式は、他のアカウントから読める Runtime 状態ディレクトリを拒否
            // する。公開のケースは公開 Shell Session のためにこの方式を使い、Workspace ライフサイクルの
            // ケースではクローズを受け入れる前に必要となる。
            Files.setPosixFilePermissions(temporary.resolve("broker"),
                    java.nio.file.attribute.PosixFilePermissions.fromString("rwx------"));
        }
        Path root = Files.createDirectory(temporary.resolve("workspace-0"));
        Files.createDirectory(root.resolve("child"));
        // Keep the initialized root's mtime distinct from its birth time without sleeping.
        // sleep を使わず、初期化済みルートの更新時刻と作成時刻を区別できるようにする。
        Files.setLastModifiedTime(root, FileTime.fromMillis(1));
        port = reservePort();
        harnessPort = reservePort();
        brokerPort = port;
        model = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        modelExecutor = Executors.newVirtualThreadPerTaskExecutor();
        model.setExecutor(modelExecutor);
        model.createContext("/v1/chat/completions", this::modelReply);
        model.start();
        harnessRelay = new HostedLifecycleRelay();
        harnessRelay.backend(URI.create("http://127.0.0.1:" + harnessPort));
        harnessRelay.fault(new HostedLifecycleRelay.Fault() {
            @Override
            public boolean before(HostedLifecycleRelay.Request request) throws Exception {
                return held(request);
            }

            @Override
            public boolean after(HostedLifecycleRelay.Request request, int status) throws Exception {
                return relayed(request, status);
            }
        });
        if (storeRelayed) {
            storeRelay = new HostedLifecycleRelay();
            storeRelay.backend(URI.create("http://127.0.0.1:" + port));
            storeRelay.fault(new HostedLifecycleRelay.Fault() {
                @Override
                public boolean before(HostedLifecycleRelay.Request request) throws Exception {
                    return storeHeld(request);
                }

                @Override
                public boolean after(HostedLifecycleRelay.Request request, int status) throws Exception {
                    return storeAnswered(request, status);
                }
            });
        }
        startSpring(cli, root);
        harnessCli = cli;
        startHarness();
        register(root);
        publicRelay = new HostedLifecycleRelay();
        publicRelay.backend(URI.create("http://127.0.0.1:" + port));
        publicRelay.fault(new HostedLifecycleRelay.Fault() {
            @Override
            public boolean after(HostedLifecycleRelay.Request request, int status) {
                // The relay copies the exchange's headers, whose names it normalizes.
                // リレーはリクエストと応答のやり取りからヘッダーをコピーし、その名前を正規化する。
                List<String> key = request.headers().entrySet().stream()
                        .filter(header -> header.getKey().equalsIgnoreCase("Idempotency-Key"))
                        .flatMap(header -> header.getValue().stream()).toList();
                String wanted = publicDrop.get();
                // compareAndSet compares identity, so it is handed the armed instance itself.
                // compareAndSet はオブジェクトの同一性を比較するため、あらかじめ設定したインスタンスそのもの
                // を渡す。
                return status != 202 || wanted == null || !key.contains(wanted)
                        || !publicDrop.compareAndSet(wanted, null);
            }
        });
    }

    // Records each journal commit the Harness sends the store, by command id, and closes the
    // connection without the store's answer for the armed one: the store committed it, and the
    // Harness never reads that it did.
    // Harness がストアに送る各ジャーナルコミットをコマンド ID ごとに記録する。対象に指定したものは
    // ストアの応答を返さずに接続を閉じるため、ストアはコミット済みでも Harness はその事実を読み取ら
    // ない。
    private boolean storeAnswered(HostedLifecycleRelay.Request request, int status) throws Exception {
        if (!"POST".equals(request.method()) || !request.path().contains("/transactions:commit")) {
            return true;
        }
        String command = json.readTree(request.body()).path("commandId").asText();
        String wanted = storeDrop.get();
        boolean drop = status / 100 == 2 && command.equals(wanted) && storeDrop.compareAndSet(wanted, null);
        storeCommits.add(command + (drop ? " dropped" : " " + status));
        return !drop;
    }

    // Parks the armed journal commit before the store sees it, then drops it: the Harness that
    // sent it is killed while it waits, and the revision never commits.
    // 対象のジャーナルコミットをストアに届く前に保留して破棄する。待機中に送信元の Harness が停止する
    // ため、そのリビジョンはコミットされない。
    private boolean storeHeld(HostedLifecycleRelay.Request request) throws Exception {
        if (!"POST".equals(request.method()) || !request.path().contains("/transactions:commit")) {
            return true;
        }
        JsonNode body = json.readTree(request.body());
        for (var hold : storeHolds.entrySet()) {
            if (hold.getValue().rule().test(body) && storeHolds.remove(hold.getKey()) != null) {
                hold.getValue().reached().countDown();
                assertThat(hold.getValue().release().await(90, TimeUnit.SECONDS)).as(hold.getKey()).isTrue();
                return false;
            }
        }
        return true;
    }

    // Parks the first automation operation a hold rule matches until its case releases it, then
    // forwards it.
    // 保留規則に最初に一致する自動処理操作を、ケースが解放するまで待機させてから転送する。
    private boolean held(HostedLifecycleRelay.Request request) throws Exception {
        if (!"POST".equals(request.method()) || !request.path().endsWith(OPERATIONS)) {
            return true;
        }
        JsonNode body = json.readTree(request.body());
        for (var hold : holds.entrySet()) {
            if (hold.getValue().rule().test(body) && holds.remove(hold.getKey()) != null) {
                hold.getValue().reached().countDown();
                assertThat(hold.getValue().release().await(90, TimeUnit.SECONDS)).as(hold.getKey()).isTrue();
                break;
            }
        }
        return true;
    }

    // Records each automation operation and drops the reply of the first one an armed rule
    // matches: the Harness answered, the connection closes, Spring never reads the 202.
    // すべての自動処理操作を記録し、設定した規則に最初に一致した応答を破棄する。Harness は応答済みだが
    // 接続が閉じるため、Spring は 202 を受け取らない。
    private boolean relayed(HostedLifecycleRelay.Request request, int status) throws Exception {
        if (!"POST".equals(request.method()) || !request.path().endsWith(OPERATIONS)) {
            return true;
        }
        JsonNode body = json.readTree(request.body());
        boolean drop = false;
        if (status == 202) {
            for (var rule : armed.entrySet()) {
                if (rule.getValue().test(body) && armed.remove(rule.getKey()) != null) {
                    drop = true;
                    break;
                }
            }
        }
        operations.add(new Operation(body.path("kind").asText(), body.path("scheduleId").asText(),
                body.path("occurrenceKey").asText(), body.toString(), status, drop));
        return !drop;
    }

    private void startSpring(Path cli, Path root) {
        List<String> arguments = new ArrayList<>(List.of("--server.address=127.0.0.1", "--server.port=" + port,
                "--spring.datasource.url=" + System.getProperty("mysql.url"),
                "--spring.datasource.driver-class-name=com.mysql.cj.jdbc.Driver",
                "--spring.datasource.username=" + System.getProperty("mysql.user", "root"),
                "--spring.datasource.password=" + System.getProperty("mysql.password", ""),
                "--qwen.managed-agent.session-store.enabled=true",
                "--qwen.managed-agent.session-store.base-url="
                        + (storeRelay == null ? "http://127.0.0.1:" + port : storeRelay.uri()),
                "--qwen.managed-agent.session-store.workspace-id=unused-global-workspace",
                "--qwen.managed-agent.harness.enabled=true",
                "--qwen.managed-agent.harness.workspace-files-enabled=true",
                "--qwen.managed-agent.harness.base-url=" + harnessRelay.uri(),
                "--qwen.managed-agent.harness.token=" + TOKEN,
                "--qwen.managed-agent.harness.capability-digest=" + DIGEST,
                "--qwen.managed-agent.automation.enabled=true",
                "--qwen.managed-agent.automation.scan-delay=1s",
                "--qwen.managed-agent.runtime-broker.enabled=true",
                "--qwen.managed-agent.runtime-broker.token=" + TOKEN,
                "--qwen.managed-agent.runtime-broker.trusted-local-reboot-recovery=false",
                "--qwen.managed-agent.runtime-broker.durable-local-process="
                        + (publicationFaults != null || workspaceLifecycle || shellSessions),
                "--qwen.managed-agent.runtime-broker.verified-workspace-recovery-enabled="
                        + (publicationFaults != null || workspaceLifecycle || shellSessions
                                || "Linux".equals(System.getProperty("os.name"))),
                "--qwen.managed-agent.runtime-broker.workspace-cwd=" + decoy,
                "--qwen.managed-agent.runtime-broker.state-directory=" + temporary.resolve("broker"),
                "--qwen.managed-agent.runtime-broker.credential-key-id=fg11-fixture",
                "--qwen.managed-agent.runtime-broker.credential-key=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
                "--qwen.managed-agent.runtime-broker.node-executable=" + node,
                "--qwen.managed-agent.runtime-broker.worker-entry=" + cli,
                "--qwen.managed-agent.runtime-broker.workspace-mounts[0].tenant-id=" + tenant,
                "--qwen.managed-agent.runtime-broker.workspace-mounts[0].storage-id=storage-0",
                "--qwen.managed-agent.runtime-broker.workspace-mounts[0].root=" + root));
        arguments.addAll(springExtras);
        if (publicationFaults != null) {
            arguments.addAll(HostedGateTestSupport.toolPublicationArgs(port, "fg11f-bucket", 4L * 1024 * 1024));
            arguments.add("--qwen.managed-agent.definition-tool-profiles=hosted-workspace-shell/1");
            arguments.add("--qwen.managed-agent.harness.workspace-shell-enabled=true");
            // Workspace Shell refuses the server default of yolo; the session
            // still runs yolo from its definition, so the wake turn needs no
            // approval round-trip.
            // Workspace の Shell はサーバー既定の yolo を拒否する。この Session は自身の定義に基づいて
            // yolo で実行するため、ウェイクのターンでは承認要求の往復を必要としない。
            arguments.add("--qwen.managed-agent.harness.approval-mode=default");
        } else if (shellSessions) {
            arguments.add("--qwen.managed-agent.definition-tool-profiles=hosted-workspace-shell/1");
            arguments.add("--qwen.managed-agent.harness.workspace-shell-enabled=true");
            arguments.add("--qwen.managed-agent.harness.approval-mode=default");
        }
        spring = (ServletWebServerApplicationContext) new SpringApplicationBuilder(ManagedAgentServerApplication.class)
                .initializers(context -> {
                    context.getBeanFactory().registerSingleton("fg11Authentication", authentication());
                    if (publicationFaults != null) {
                        HostedGateTestSupport.stubPublicationOss(context, publicationObjects, "fg11f-oss",
                                publicationFaults, physicalPuts);
                    }
                })
                .run(arguments.toArray(String[]::new));
        jdbc = spring.getBean("managedJdbcTemplate", JdbcTemplate.class);
    }

    private void register(Path root) {
        jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation,"
                        + " storage_id, display_name, config_ref, policy_ref, state) VALUES (?, ?, 1, ?, 'FG11', ?, ?,"
                        + " 'ACTIVE')", tenant, "workspace-0", "storage-0", WorkspaceExecutionProfile.CONFIG_REF,
                WorkspaceExecutionProfile.POLICY_REF);
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                + " VALUES (?, ?, ?, 'OPERATOR')", tenant, "workspace-0", "actor".getBytes(StandardCharsets.UTF_8));
        // Registration must follow the same condition as the guard itself: the
        // guard allows Linux and macOS, and a public Shell wake turn verifies
        // the registered root before any execution.
        // 登録条件はガード自身の条件とそろえる。ガードは Linux と macOS を許可し、公開 Shell
        // のウェイクターンは実行前に登録済みのルートを確認する。
        if (publicationFaults != null || workspaceLifecycle || shellSessions
                || "Linux".equals(System.getProperty("os.name"))) {
            spring.getBean(com.alibaba.qwen.code.managedagent.persistence.WorkspaceStorageGuard.class)
                    .register(tenant, "storage-0", UUID.randomUUID().toString());
        }
    }

    private String createSession(String name) throws Exception {
        var body = Map.of("agent_id", "qwen-code", "input", List.of(), "workspace",
                Map.of("workspace_id", "workspace-0", "cwd_relative", "child"));
        String session = request("POST", "/v1/agents/sessions", body, "session-" + name, 202).path("id").asText();
        waiting().atMost(Duration.ofSeconds(60)).untilAsserted(() -> assertThat(jdbc.queryForObject(
                "SELECT status FROM ma_session WHERE tenant_id = ? AND session_id = ?", String.class, tenant,
                session)).isEqualTo("ACTIVE"));
        // #14548: no warm-up Turn. The automation verbs must create a
        // never-attached Session on the Harness the way its first Turn
        // would; every case below pins that by defining on this Session.
        // #14548。ウォームアップ用 Turn は実行しない。自動処理の各操作は、一度も接続していない Session
        // を最初の Turn と同様に Harness 上に作る必要がある。後続の全ケースはこの Session で定義を作成し
        // て検証する。
        return session;
    }

    private FilterRegistrationBean<Filter> authentication() {
        FilterRegistrationBean<Filter> filter = new FilterRegistrationBean<>((request, response, chain) ->
                chain.doFilter(new HttpServletRequestWrapper((HttpServletRequest) request) {
                    @Override
                    public Principal getUserPrincipal() {
                        return new AuthenticatedTenantActor() {
                            public String tenantId() { return tenant; }
                            public String actorId() { return "actor"; }
                            public String getName() { return "actor"; }
                        };
                    }
                }, response));
        filter.setOrder(Ordered.HIGHEST_PRECEDENCE);
        filter.setAsyncSupported(true);
        filter.addUrlPatterns("/v1/agents", "/v1/agents/*", "/v1/agent-automations",
                "/v1/agent-automations/*", "/api/agent/web-shell/*");
        return filter;
    }

    // A cold Harness: fresh HOME and QWEN_HOME; the relay follows its bound port.
    // 新しい HOME と QWEN_HOME を使うコールド状態の Harness。リレーは実際に紐付いたポートを使う。
    private void startHarness() throws Exception {
        Path cli = harnessCli;
        Path home = Files.createDirectory(temporary.resolve("home-" + UUID.randomUUID()));
        Path config = Files.createDirectory(home.resolve(".qwen"));
        String modelUrl = "http://127.0.0.1:" + model.getAddress().getPort() + "/v1";
        Files.writeString(config.resolve("settings.json"), json.writeValueAsString(Map.of(
                "security", Map.of("auth", Map.of("selectedType", "openai")), "model", Map.of("name", "fg11-fixture"),
                "telemetry", Map.of("enabled", false), "modelProviders", Map.of("openai", List.of(Map.of(
                        "id", "fg11-fixture", "envKey", "OPENAI_API_KEY", "baseUrl", modelUrl))))));
        Path log = temporary.resolve("harness.log");
        int logOffset = Files.exists(log) ? Files.readString(log).length() : 0;
        ProcessBuilder builder = new ProcessBuilder(node, cli.toString(),
                "serve", "--profile", "hosted-harness", "--http-bridge", "--hostname", "127.0.0.1", "--port",
                harness == null ? "0" : Integer.toString(harnessPort), "--require-auth", "--no-web", "--workspace", decoy.toString(),
                "--managed-runtime-broker-url", "http://127.0.0.1:" + brokerPort,
                "--managed-runtime-broker-token", TOKEN)
                .directory(decoy.toFile()).redirectErrorStream(true)
                .redirectOutput(ProcessBuilder.Redirect.appendTo(log.toFile()));
        Map<String, String> environment = builder.environment();
        environment.clear();
        for (String name : List.of("PATH", "SystemRoot", "WINDIR", "COMSPEC", "PATHEXT")) {
            if (System.getenv(name) != null) {
                environment.put(name, System.getenv(name));
            }
        }
        environment.putAll(Map.of("HOME", home.toString(), "USERPROFILE", home.toString(), "QWEN_HOME",
                config.toString(), "QWEN_RUNTIME_DIR", temporary.resolve("runtime").toString(), "OPENAI_API_KEY",
                "fake-local-key", "OPENAI_BASE_URL", modelUrl, "QWEN_SERVER_TOKEN", TOKEN,
                "QWEN_HOSTED_HARNESS_CAPABILITY_DIGEST", DIGEST, "TMPDIR", temporary.toString()));
        for (String name : List.of("QWEN_CODE_SYSTEM_SETTINGS_PATH", "QWEN_CODE_SYSTEM_DEFAULTS_PATH",
                "QWEN_CODE_TRUSTED_FOLDERS_PATH")) {
            environment.put(name, temporary.resolve(name + ".json").toString());
        }
        harness = builder.start();
        waiting().atMost(Duration.ofSeconds(60)).ignoreExceptions().untilAsserted(() -> {
            if (!harness.isAlive()) {
                throw new AssertionError("Hosted Harness exited: " + Files.readString(log));
            }
            var listening = HARNESS_LISTENING.matcher(Files.readString(log).substring(logOffset));
            assertThat(listening.find()).as("Hosted Harness reported its bound port").isTrue();
            harnessPort = Integer.parseInt(listening.group(1));
            harnessRelay.backend(URI.create("http://127.0.0.1:" + harnessPort));
            assertThat(http.send(HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + harnessPort
                    + "/capabilities")).timeout(Duration.ofSeconds(2)).header("Authorization", "Bearer " + TOKEN)
                    .build(), HttpResponse.BodyHandlers.discarding()).statusCode()).isEqualTo(200);
        });
    }

    // Answers every wake Turn at once with text, except a prompt carrying FG11A_HOLD, which
    // waits for the case to release it.
    // FG11A_HOLD を含むプロンプトだけはケースが解放するまで待機し、それ以外のウェイク Turn にはすべて
    // テキストですぐ応答する。
    private void modelReply(HttpExchange exchange) throws IOException {
        try {
            JsonNode body = json.readTree(exchange.getRequestBody());
            String prompt = "";
            for (JsonNode message : body.path("messages")) {
                if ("user".equals(message.path("role").asText())) {
                    prompt = message.path("content").toString();
                }
            }
            modelPrompts.add(prompt);
            // FG11c's turn-crash holds only its manual run's wake turn: later slots of the
            // same definition must keep running while the crashed one is reconciled.
            // FG11c の turn-crash は手動実行のウェイクターンだけを保留する。異常終了した実行の照合中も、
            // 同じ定義の後続の予定は動ける必要がある。
            if (prompt.contains("FG11A_HOLD")
                    || (prompt.contains("FG11C_HOLD") && prompt.contains("Occurrence: manual:"))) {
                // Outlive the whole method: a crash case releases this in teardown, and a
                // timeout here would surface as a broken pipe during the NEXT case.
                // メソッド全体より長く待機する。異常終了のケースは後片付けで解放するため、
                // ここでのタイムアウトは次のケースでパイプ切断として現れてしまう。
                heldModel.await(900, TimeUnit.SECONDS);
            }
            if (prompt.contains("FG11F_SHELL") && shellSteps.getAndIncrement() == 0) {
                var call = json.createObjectNode().put("id", "fg11").put("object", "chat.completion.chunk")
                        .put("created", 1).put("model", "fg11-fixture");
                var callChoice = call.putArray("choices").addObject().put("index", 0);
                callChoice.putObject("delta").put("role", "assistant").putArray("tool_calls").addObject()
                        .put("index", 0).put("id", "fg11f-tool").put("type", "function")
                        .putObject("function").put("name", "run_shell_command")
                        .put("arguments", json.writeValueAsString(Map.of(
                                "command", "head -c 2097152 /dev/zero | tr '\\0' a",
                                "description", "Write the publication proof")));
                callChoice.putNull("finish_reason");
                String first = "data: " + json.writeValueAsString(call) + "\n\n";
                callChoice.putObject("delta");
                callChoice.put("finish_reason", "tool_calls");
                byte[] toolCall = (first + "data: " + json.writeValueAsString(call)
                        + "\n\ndata: [DONE]\n\n").getBytes(StandardCharsets.UTF_8);
                exchange.getResponseHeaders().set("Content-Type", "text/event-stream");
                exchange.sendResponseHeaders(200, toolCall.length);
                exchange.getResponseBody().write(toolCall);
                return;
            }
            var chunk = json.createObjectNode().put("id", "fg11").put("object", "chat.completion.chunk")
                    .put("created", 1).put("model", "fg11-fixture");
            var choice = chunk.putArray("choices").addObject().put("index", 0);
            choice.putObject("delta").put("role", "assistant").put("content", "FG11_DONE");
            choice.putNull("finish_reason");
            String first = "data: " + json.writeValueAsString(chunk) + "\n\n";
            choice.putObject("delta");
            choice.put("finish_reason", "stop");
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

    private void assertNoModelFailure() {
        assertThat(modelFailure.get()).as("model stub").isNull();
        assertThat(harnessRelay.failure()).as("Harness relay").isNull();
        assertThat(publicRelay.failure()).as("public relay").isNull();
        if (storeRelay != null) {
            assertThat(storeRelay.failure()).as("store relay").isNull();
        }
    }

    private JsonNode request(String method, String path, Object body, String key, int expected) throws Exception {
        HttpResponse<String> response = send(method, path, body, key);
        assertThat(response.statusCode()).as("%s %s: %s", method, path, response.body()).isEqualTo(expected);
        return json.readTree(response.body());
    }

    private HttpResponse<String> send(String method, String path, Object body, String key) throws Exception {
        return http.send(builder("http://127.0.0.1:" + port + path, method, body, key).build(),
                HttpResponse.BodyHandlers.ofString());
    }

    private HttpRequest.Builder builder(String url, String method, Object body, String key) throws Exception {
        HttpRequest.Builder request = HttpRequest.newBuilder(URI.create(url)).timeout(Duration.ofSeconds(60))
                .header("X-Qwen-Tenant-Id", tenant).header("Accept", "application/json")
                .header("Content-Type", "application/json")
                .method(method, body == null ? HttpRequest.BodyPublishers.noBody()
                        : HttpRequest.BodyPublishers.ofString(json.writeValueAsString(body)));
        if (key != null) {
            request.header("Idempotency-Key", key);
        }
        return request;
    }

    private long writerGeneration(String session) {
        Long generation = jdbc.queryForObject("SELECT writer_generation FROM ma_session_head WHERE tenant_id = ?"
                + " AND session_id = ?", Long.class, tenant, session);
        return generation == null ? 0 : generation;
    }

    // The relay's operation log and the Harness log, kept for the CI upload either way.
    // テストの成否にかかわらず、CI にアップロードするリレーの操作ログと Harness のログを残す。
    private void writeEvidence() throws IOException {
        if (temporary == null || harnessRelay == null) {
            return;
        }
        Path cases = Files.createDirectories(Path.of("target", "fg11-cases", letter, tenant));
        var lines = new ArrayList<String>();
        for (Operation operation : operations) {
            lines.add(json.writeValueAsString(Map.of("kind", operation.kind(), "scheduleId",
                    operation.scheduleId(), "occurrenceKey", operation.occurrenceKey(), "status",
                    operation.status(), "dropped", operation.dropped())));
        }
        Files.write(cases.resolve("operations.jsonl"), lines);
        Path log = temporary.resolve("harness.log");
        if (Files.exists(log)) {
            Files.copy(log, cases.resolve("harness.log"), java.nio.file.StandardCopyOption.REPLACE_EXISTING);
        }
        if ("fg11f".equals(letter) && jdbc != null) {
            Files.writeString(cases.resolve("publication-state.json"), json.writeValueAsString(Map.of(
                    "resources", jdbc.queryForList("SELECT session_id, resource_id, kind, byte_length, sha256, storage_kind, state, capture_state, OCTET_LENGTH(inline_bytes) AS inline_byte_length"
                            + " FROM ma_resource WHERE tenant_id = ? AND kind = 'managed-tool-outcome' ORDER BY resource_id LIMIT 16", tenant),
                    "publications", jdbc.queryForList("SELECT session_id, publication_id, producer_phase, is_quarantined, admission_resource_id"
                            + " FROM ma_output_capture WHERE tenant_id = ? ORDER BY publication_id LIMIT 16", tenant),
                    "heads", jdbc.queryForList("SELECT session_id, has_activity_diagnostics, journal_revision, committed_sequence, recovery_status, recovery_detail_code"
                            + " FROM ma_session_head WHERE tenant_id = ? AND head_kind = 'MANAGED_SESSION' ORDER BY session_id LIMIT 16", tenant))));
        }
    }

    // Awaitility ignores the interrupt a @Timeout sends, so every wait fails on it.
    // Awaitility は @Timeout の割り込みを無視するため、どの待機もその割り込みを検出したら失敗にする。
    private static ConditionFactory waiting() {
        return await().ignoreExceptionsInstanceOf(CannotAcquireLockException.class)
                .failFast("The case's @Timeout interrupted it", () -> Thread.currentThread().isInterrupted())
                .pollInterval(Duration.ofMillis(200));
    }

    @AfterEach
    void stop() throws Exception {
        heldModel.countDown();
        if (scannerHold != null) {
            scannerHold.countDown();
        }
        holds.values().forEach(hold -> hold.release().countDown());
        // A crash case that failed before its SIGKILL must not leave the relay waiting on a
        // commit the store will never see.
        // SIGKILL に達する前に異常終了のケースが失敗しても、ストアに届かないコミットをリレーが待ち続ける
        // 状態を残してはいけない。
        storeHolds.values().forEach(hold -> hold.release().countDown());
        Throwable failure = null;
        List<org.junit.jupiter.api.function.Executable> cleanup = List.of(
                this::writeEvidence,
                this::dropRefusals,
                () -> streams.forEach(stream -> stream.client.shutdownNow()),
                () -> {
                    if (harness != null) {
                        harness.descendants().forEach(ProcessHandle::destroyForcibly);
                        harness.destroyForcibly();
                        harness.waitFor(10, TimeUnit.SECONDS);
                    }
                },
                () -> { if (spring != null) {
                    spring.close();
                } },
                () -> { if (harnessRelay != null) {
                    harnessRelay.close();
                } },
                () -> { if (publicRelay != null) {
                    publicRelay.close();
                } },
                () -> { if (storeRelay != null) {
                    storeRelay.close();
                } },
                () -> { if (model != null) {
                    model.stop(0);
                } },
                () -> { if (modelExecutor != null) {
                    modelExecutor.close();
                } });
        for (var step : cleanup) {
            try {
                step.execute();
            } catch (Throwable error) {
                if (failure == null) {
                    failure = error;
                } else {
                    failure.addSuppressed(error);
                }
            }
        }
        if (failure instanceof Exception error) {
            throw error;
        }
        if (failure instanceof Error error) {
            throw error;
        }
    }
}
