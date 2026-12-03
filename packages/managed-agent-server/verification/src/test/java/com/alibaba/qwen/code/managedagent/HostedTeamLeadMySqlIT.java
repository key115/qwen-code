package com.alibaba.qwen.code.managedagent;
// 【補足】このファイルの役割: エージェントチーム機能（リーダー Session がメンバー＝子 Session を起動し、
// 共有タスクボードで協調する機能）の「リーダー側」を、実 MySQL・Spring Boot サーバー・配布版 CLI の
// Hosted Harness プロセス・組み込み Runtime Broker を全部つないだ状態で端から端まで検証する結合テスト。
// - LLM は本物を使わず、このクラス内の HttpServer（modelReply）が OpenAI 互換 API を模して、
//   シナリオに沿ったツール呼び出し（team_create / agent / task_* / team_delete）を台本どおり返す。
// - 検証は「モデルが受け取ったツール結果のテキスト」と「DB（ma_session_record 等）の実データ」の両面で行う。
// - メンバー側（子 Session からのコマンド）の検証は HostedTeamMemberCommandMySqlIT が担当する。
// 実行には -Dmysql.url / -Dmysql.user / -Dnode.executable とビルド済みの dist/cli.js が必要。
import com.alibaba.qwen.code.managedagent.api.AuthenticatedTenantActor;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceTestStorage;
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
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.io.IOException;
import java.net.BindException;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.FileTime;
import java.nio.file.attribute.PosixFilePermissions;
import java.security.Principal;
import java.time.Duration;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

import static com.alibaba.qwen.code.managedagent.HostedGateTestSupport.reservePort;
import static org.assertj.core.api.Assertions.assertThat;
import static org.awaitility.Awaitility.await;

/**
 * H4e-b1: the lead-side team runtime end to end. A real Spring server on
 * MySQL drives the packaged Hosted Harness through its own HarnessConnector,
 * with the embedded Runtime Broker and the child result relay; only the
 * model is scripted. The lead is created through the store and moved to
 * the Shell profile in the same transaction, because no public route
 * creates a Shell-laned Session; everything after that goes through the
 * public Session, Action and operation routes.
 *
 * H4e-b1。リーダー側のチーム Runtime の結合検証。MySQL 上の Spring サーバーが、自身の
 * HarnessConnector、組み込み Runtime Broker、子の結果を渡すリレーを使って同梱 Hosted Harness
 * を実行する。モデルだけはスクリプトで動かす。Shell 用 Session を作成する公開ルートはないため、
 * リーダーをストア経由で作成し、同じトランザクション内で Shell プロファイルへ移す。
 * 以降はすべて公開の Session、Action、操作のルートを使用する。
 */
class HostedTeamLeadMySqlIT {
    // 【補足】定数と正規表現:
    // - TEAM_TOOLS: リーダーのモデル要求に必ず宣言されているべきチーム系ツール名。
    // - LEAD: 最初のユーザーメッセージ "H4EB1_LEAD_<シナリオ>" からシナリオ名（LIFECYCLE/CLOSE/APPROVAL）を取り出す。
    // - MEMBER: メンバーのプロンプト "H4EB1_MEMBER_<名前>_<動作>" から名前と動作（WAIT/HOLD/DONE）を取り出す。
    // - TEAMMATE: メンバーの報告に付く <teammate>名前</teammate> ラベルを取り出す。
    private static final String TOKEN = "h4eb1-fixture";
    private static final String DIGEST = "sha256:" + "a".repeat(64);
    private static final List<String> TEAM_TOOLS =
            List.of("team_create", "team_delete", "task_create", "task_update", "task_list");
    private static final Pattern LEAD = Pattern.compile("H4EB1_LEAD_([A-Z]+)");
    private static final Pattern MEMBER = Pattern.compile("H4EB1_MEMBER_([a-z]+)_(WAIT|HOLD|DONE)");
    private static final Pattern TEAMMATE = Pattern.compile("<teammate>([^<]+)</teammate>");

    private final ObjectMapper json = new ObjectMapper();
    private final HttpClient http = HttpClient.newHttpClient();
    private final String tenant = UUID.randomUUID().toString();
    // 【補足】modelRequests: 模擬モデルが受け取った全リクエスト。モデルが何を見たか（ツール一覧・ツール結果）を
    // 後から検証するために保存する。modelFailure: 模擬モデル内（別スレッド）で起きた最初の失敗。
    private final List<JsonNode> modelRequests = new CopyOnWriteArrayList<>();
    private final AtomicReference<Throwable> modelFailure = new AtomicReference<>();
    // WAIT replies after release; HOLD ends after cancellation without replying.
    // WAIT は解放後に応答する。HOLD はキャンセル後、応答せずに終了する。
    // 【補足】releases: メンバー名 → 応答を保留しているラッチ。テスト側が countDown() するまでメンバーの
    // モデル応答を返さないことで、「メンバー実行中」の状態を確実に作る。
    private final Map<String, CountDownLatch> releases = new ConcurrentHashMap<>();
    // 【補足】CleanupMode.ON_SUCCESS: 成功時だけ一時ディレクトリを消す（失敗時は harness.log 等を調査用に残す）。
    @TempDir(cleanup = CleanupMode.ON_SUCCESS)
    private Path temporary;
    private ServletWebServerApplicationContext spring;
    private HttpServer model;
    private ExecutorService modelThreads;
    private volatile String leadSession;
    // The team_state revision the lead saw when its first team_delete was refused.
    // 最初の team_delete が拒否されたときリーダーに見えていた team_state のリビジョン。
    private volatile long revisionAtRefusal = -1;
    private Process harness;
    private volatile JdbcTemplate jdbc;
    private int port;
    private boolean approvals;

    // Wake Turns leave no ma_turn row, so the Harness log is the
    // only place a failed one shows; CI keeps a failed case's output.
    // ウェイク Turn は ma_turn 行を残さないので、その失敗が現れるのは Harness ログだけである。
    // CI は失敗したケースの出力を保管する。
    // 【補足】@RegisterExtension で JUnit 5 の拡張をフィールドとして登録する。テスト失敗時に
    // harness.log の末尾 20,000 文字を標準出力へ出し、CI ログから原因を追えるようにする。
    @RegisterExtension
    final AfterTestExecutionCallback harnessLogOnFailure = context -> {
        Path log = temporary == null ? null : temporary.resolve("harness.log");
        if (context.getExecutionException().isPresent() && log != null && Files.exists(log)) {
            String text = Files.readString(log);
            System.out.println("--- harness.log (tail) ---\n" + text.substring(Math.max(0, text.length() - 20_000)));
        }
    };

    /**
     * A lead creates a team, launches two named members, keeps a board,
     * reads the roster, is refused team_delete while the members run, takes
     * both labeled reports, completes the tasks (one owner kept, one set
     * only once its member finished) and deletes the team.
     *
     * リーダーがチームを作成し、名前付きメンバーを二人起動し、ボードを管理しながら名簿を読む。
     * メンバーの実行中は team_delete を拒否する。名前の付いた両者の報告を受けた後にタスクを完了し
     * （一方は所有者を維持し、他方はメンバー完了後にだけ所有者を設定）、最後にチームを削除する。
     */
    // 【補足】シナリオ LIFECYCLE の流れ（台本は leadStep() の "LIFECYCLE" 分岐）:
    // 1. 最初の Turn: team_create → alice/bob を agent で起動 → タスク 2 件作成 → #1 を alice に割り当て
    //    → task_list → team_delete（メンバー実行中なので拒否される）。ここで alice/bob の応答保留を解除。
    // 2. 各メンバーの報告がウェイク（wake）Turn としてリーダーに届き、タスクを完了させる。
    // 3. 両者の報告が揃ったら task_list → team_delete（今度は成功）。
    // 最後に、ツール結果の文面と team_state / team_task のリビジョン・所有者・状態を DB で確認する。
    @Test
    @Timeout(80)
    void leadRunsATeamThroughTwoNamedMembers() throws Exception {
        boot();
        releases.put("alice", new CountDownLatch(1));
        releases.put("bob", new CountDownLatch(1));
        String lead = createLead("H4EB1_LEAD_LIFECYCLE");
        assertLeadDeclaresTeamTools("H4EB1_LEAD_LIFECYCLE", lead);
        // The model reads the final delete's answer once the Harness has
        // committed it, after the team_state revision lands.
        // team_state のリビジョンが反映され、Harness が最終削除をコミットした後にモデルがその応答を
        // 読む。
        waiting().atMost(Duration.ofSeconds(60)).pollInterval(Duration.ofSeconds(1)).untilAsserted(() -> {
            assertNoModelFailure();
            assertNoFailedTurn(lead);
            assertNoFailedChild(lead);
            assertThat(toolAnswerOrNull("lead-delete-final")).isNotNull();
        });
        assertThat(team(lead).path("lifecycle").asText()).isEqualTo("deleted");

        for (String member : List.of("alice", "bob")) {
            List<String> tools = toolNames(requestsOf(
                    "H4EB1_MEMBER_" + member + "_WAIT").get(0));
            // H4e-b3: members now read and write the same board the lead
            // does; the three board verbs ride the lineage lane, while
            // the team-level creational names stay lead-only.
            // H4e-b3。メンバーもリーダーと同じボードを読み書きする。三つのボード操作は系譜に基づく経路で
            // 実行し、チーム自体の作成系操作は引き続きリーダー専用とする。
            assertThat(tools).contains("read_file")
                    .containsAll(List.of("task_create", "task_list",
                            "task_update"))
                    .doesNotContain("agent")
                    .doesNotContainAnyElementsOf(
                            List.of("team_create", "team_delete"));
        }
        assertThat(toolAnswer("lead-alice")).contains("It joined team \"review\" as \"alice\"");
        assertThat(toolAnswer("lead-list-running")).contains("#1 [in_progress] @alice — Audit A")
                .contains("#2 [pending] — Audit B").contains("alice: running").contains("bob: running");
        assertThat(toolAnswer("lead-delete-running")).contains("Team \"review\" still has running members:")
                .contains("alice").contains("bob");
        assertThat(toolAnswer("lead-own-bob-open")).contains("Member \"bob\" has finished. If it already did this task's work");
        assertThat(toolAnswer("lead-list-final")).contains("#1 [completed] @alice — Audit A")
                .contains("#2 [completed] @bob — Audit B").contains("alice: completed").contains("bob: completed");
        assertThat(toolAnswer("lead-delete-final")).contains("Team \"review\" deleted.");
        // Each report arrives as its own input, labeled with its member's name.
        // 各メンバーの報告は、その名前をラベルに付けた個別の入力として届く。
        List<String> reports = leadUserMessages("H4EB1_LEAD_LIFECYCLE").stream()
                .filter(text -> !teammates(text).isEmpty()).toList();
        assertThat(reports).hasSize(2);
        for (String report : reports) {
            String mate = teammates(report).iterator().next();
            assertThat(teammates(report)).containsExactly(mate);
            assertThat(report).contains(mate.toUpperCase() + "_REPORT all clean");
        }
        assertThat(reports.stream().flatMap(text -> teammates(text).stream())).containsExactlyInAnyOrder("alice", "bob");

        // The refused delete wrote nothing: the opening and two joins, then
        // the final delete's closing and deleted.
        // 拒否された削除による書き込みはない。開設と 2 件の参加に続き、最終削除の closing と deleted
        // だけが記録される。
        assertThat(revisionAtRefusal).isEqualTo(3);
        assertThat(revision(lead, "team_state")).isEqualTo(5);
        assertThat(team(lead).path("members")).hasSize(2);
        List<Map<String, Object>> tasks = rows(lead, "team_task");
        assertThat(tasks).hasSize(2);
        assertThat(body(tasks.get(0)).path("owner").asText()).isEqualTo("alice");
        assertThat(body(tasks.get(1)).path("owner").asText()).isEqualTo("bob");
        assertThat(tasks).allSatisfy(row -> assertThat(body(row).path("status").asText()).isEqualTo("completed"));
        // Task #1: opened, assigned, completed. Task #2: opened, then owned
        // as completed; the refused open ownership wrote nothing.
        // タスク #1 は作成・割り当て・完了の順。タスク #2 は作成後、完了と同時に所有者が定まる。
        // 作成時に拒否された所有指定は何も記録しない。
        assertThat(((Number) tasks.get(0).get("revision")).longValue()).isEqualTo(3);
        assertThat(((Number) tasks.get(1).get("revision")).longValue()).isEqualTo(2);
        // 【補足】子 Session（メンバー）はちょうど 2 件で、チーム関連レコードはリーダー Session にだけ存在する
        // （メンバー側に team_state 等が複製されていない）ことを確認する。
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session WHERE tenant_id = ?"
                + " AND parent_session_id = ?", Integer.class, tenant, lead)).isEqualTo(2);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_record"
                + " WHERE tenant_id = ? AND session_id <> ? AND domain IN ('team_state', 'team_task',"
                + " 'team_message', 'team_plan')", Integer.class, tenant, lead)).isZero();
        closeAndSettle(lead);
    }

    /**
     * Closing the lead cancels its running member through the H4b cascade.
     * The close cancels the member's Turn while its model response is held,
     * leaves the team's records as they were and never revives the lead.
     *
     * リーダーのクローズは H4b の連鎖処理で実行中のメンバーをキャンセルする。モデルの応答を保留した
     * ままメンバーの Turn をキャンセルし、チームの記録はそのまま保ち、リーダーを再び起動しない。
     */
    // 【補足】シナリオ CLOSE: carol は HOLD（応答しない）で起動される。リーダーを公開 API で close すると、
    // child_run に stopRequested が立ち → close 操作が completed → 子 Session が CLOSED・子 Turn が CANCELLED に
    // なることを確認する。carol の応答は最後まで保留されたまま（＝自然終了ではなくキャンセルで止まった）。
    @Test
    @Timeout(80)
    void leadCloseCancelsItsRunningMember() throws Exception {
        boot();
        releases.put("carol", new CountDownLatch(1));
        String lead = createLead("H4EB1_LEAD_CLOSE");
        assertLeadDeclaresTeamTools("H4EB1_LEAD_CLOSE", lead);
        waiting().atMost(Duration.ofSeconds(30)).untilAsserted(() -> {
            assertNoModelFailure();
            assertNoFailedTurn(lead);
            assertNoFailedChild(lead);
            assertThat(requestsOf("H4EB1_MEMBER_carol_HOLD")).isNotEmpty();
        });
        awaitIdle(lead);
        String child = jdbc.queryForObject("SELECT session_id FROM ma_session WHERE tenant_id = ?"
                + " AND parent_session_id = ?", String.class, tenant, lead);
        long stateRevision = revision(lead, "team_state");
        int leadRequests = requestsOf("H4EB1_LEAD_CLOSE").size();

        String operation = null;
        try {
            operation = request("POST", "/v1/agents/sessions/" + lead + "/close", null, "close-lead", 202)
                    .path("id").asText();
        } catch (AssertionError failure) {
            // Without workspace execution no close operation can bind, and
            // the cascade this case watches lives behind it — abort there.
            // Workspace 実行が使えないとクローズ操作を紐付けられず、このケースの対象の連鎖処理に到達
            // しない。その条件ではここで打ち切る。
            // 【補足】Assumptions.assumeTrue が false だとテストは「失敗」ではなく「スキップ」扱いになる。
            org.junit.jupiter.api.Assumptions.assumeTrue(
                    !String.valueOf(failure.getMessage()).contains("workspace_unavailable"),
                    "workspace execution unavailable under the runtime broker's opt-out");
            throw failure;
        }
        String closeOperation = operation;
        waiting().atMost(Duration.ofSeconds(15)).pollInterval(Duration.ofMillis(200)).untilAsserted(() ->
                assertThat(body(rows(lead, "child_run").get(0)).path("stopRequested").asBoolean()).isTrue());
        // The close must cancel the in-flight Turn without waiting for the
        // model's held response to finish naturally.
        // クローズは保留中のモデルの応答が自然に完了するまで待たず、進行中の Turn をキャンセルする必要が
        // ある。
        waiting().atMost(Duration.ofSeconds(45)).pollInterval(Duration.ofMillis(500)).untilAsserted(() -> {
            assertNoModelFailure();
            String status = operationStatus(lead, closeOperation);
            if (List.of("failed", "recovery_blocked").contains(status)) {
                throw new IllegalStateException("The lead's close ended " + status);
            }
            assertThat(status).isEqualTo("completed");
        });
        waiting().atMost(Duration.ofSeconds(15)).pollInterval(Duration.ofMillis(500)).untilAsserted(() -> {
            JsonNode run = body(rows(lead, "child_run").get(0));
            assertThat(run.at("/run/state").asText()).isEqualTo("cancelled");
            assertThat(run.path("stopReason").asText()).isEqualTo("stop_requested");
            assertThat(sessionStatus(child)).isEqualTo("CLOSED");
        });
        assertThat(childTurnStatus(child)).isEqualTo("CANCELLED");
        assertThat(releases.get("carol").getCount()).as("member response is still held").isEqualTo(1);
        releases.get("carol").countDown();
        assertThat(revision(lead, "team_state")).isEqualTo(stateRevision);
        assertThat(team(lead).path("lifecycle").asText()).isEqualTo("active");
        awaitTenantSettled();
        // Never revived: once the relay has finished with the member, the
        // lead holds no acceptance of its result and made no request since
        // its own Turn ended.
        // リーダーの再起動がないことを確認する。リレーがメンバーの処理を終えてもリーダーにはその結果の
        // 受け入れ記録がなく、自身の Turn の完了以降に新しい要求も送っていない。
        assertThat(rows(lead, "child_acceptance")).isEmpty();
        assertThat(requestsOf("H4EB1_LEAD_CLOSE")).hasSize(leadRequests);
        assertThat(leadUserMessages("H4EB1_LEAD_CLOSE"))
                .noneMatch(text -> text.contains("CAROL_REPORT") || text.contains("task-notification"));
        assertNoModelFailure();
    }

    /**
     * In default approval mode the team writes and a named launch ask with
     * their input on the card, and task_list runs without asking.
     *
     * 既定の承認モードではチームへの書き込みと名前指定の起動は、それぞれの入力をカードに示して承認を
     * 求める。task_list は確認なしで実行する。
     */
    // 【補足】シナリオ APPROVAL: approval-mode=default で起動し、承認待ちの Action（カード）を公開 API で
    // 取得して "allow" で応答し続ける。最終的に、承認を求めたのが team_create / task_create / task_update / agent
    // の 4 つだけで、それぞれのカードに自分の入力がプレビューされていることを確認する。
    @Test
    @Timeout(80)
    void teamCallsAskWithTheirInputInDefaultMode() throws Exception {
        approvals = true;
        boot();
        String lead = createLead("H4EB1_LEAD_APPROVAL");
        assertLeadDeclaresTeamTools("H4EB1_LEAD_APPROVAL", lead);
        Set<String> answered = new LinkedHashSet<>();
        List<JsonNode> cards = new ArrayList<>();
        waiting().atMost(Duration.ofSeconds(50)).pollInterval(Duration.ofSeconds(1)).untilAsserted(() -> {
            assertNoModelFailure();
            assertNoFailedTurn(lead);
            assertNoFailedChild(lead);
            for (JsonNode action : request("GET", "/v1/agents/sessions/" + lead + "/actions", null, null, 200)
                    .path("data")) {
                String id = action.path("id").asText();
                if (answered.contains(id)) {
                    continue;
                }
                // The id is the idempotency key, so a response retried after
                // a failed attempt is the same response.
                // ID が冪等性キーであるため、失敗した試行の後に応答を再送しても同じ応答として扱う。
                request("POST", "/v1/agents/sessions/" + lead + "/actions/" + id + "/responses", Map.of(
                        "kind", "permission", "option_id", "allow",
                        "input_revision", action.path("input_revision").asLong(),
                        "policy_revision", action.path("policy_revision").asText()), id, 202);
                answered.add(id);
                cards.add(action);
            }
            assertThat(toolAnswerOrNull("appr-agent")).isNotNull();
            // The member's report has reached the lead.
            // メンバーの報告がリーダーに到着した。
            assertThat(leadUserMessages("H4EB1_LEAD_APPROVAL")).anyMatch(text -> text.contains("DANA_REPORT"));
        });
        // One card per asking tool, each previewing its own input; task_list asks nothing.
        // 承認を求めるツールごとに一枚のカードで固有の入力をプレビューする。task_list は承認を求めない。
        Map<String, String> previews = new LinkedHashMap<>();
        for (JsonNode card : cards) {
            previews.put(card.path("tool_name").asText(), card.at("/input_preview/text").asText());
        }
        assertThat(cards).hasSize(4);
        assertThat(previews).containsOnlyKeys("team_create", "task_create", "task_update", "agent");
        assertThat(previews.get("team_create")).contains("\"team_name\":\"review\"");
        assertThat(previews.get("task_create")).contains("\"subject\":\"Audit the auth module\"");
        assertThat(previews.get("task_update")).contains("\"owner\":\"leader\"").contains("\"status\":\"in_progress\"");
        assertThat(previews.get("agent")).contains("\"name\":\"dana\"");
        assertThat(toolAnswer("appr-list")).contains("No active team");
        assertThat(toolAnswer("appr-agent")).contains("It joined team \"review\" as \"dana\"");
        closeAndSettle(lead);
    }

    // ------------------------------------------------------------ the model
    // モデル

    // 【補足】模擬モデル（OpenAI 互換 /v1/chat/completions）のハンドラー:
    // - メンバーの要求（MEMBER にマッチ）: WAIT/HOLD は releases のラッチが下りるまで待つ。
    //   WAIT と DONE は "<名前大文字>_REPORT all clean" を返し、HOLD は何も返さず接続を閉じる。
    // - リーダーの要求（LEAD にマッチ）: leadStep() で次の一手（ツール呼び出し or 最終テキスト）を決めて返す。
    // 失敗は modelFailure に記録し、ハーネス側が詰まらないようダミー応答を返す。
    private void modelReply(HttpExchange exchange) throws IOException {
        try {
            JsonNode body = json.readTree(exchange.getRequestBody());
            modelRequests.add(body);
            String first = firstUserText(body);
            Matcher member = MEMBER.matcher(first);
            if (member.find()) {
                String name = member.group(1);
                if (!member.group(2).equals("DONE")
                        && !releases.computeIfAbsent(name, key -> new CountDownLatch(1)).await(80, TimeUnit.SECONDS)) {
                    throw new AssertionError("Member " + name + " was never released");
                }
                if (!member.group(2).equals("HOLD")) {
                    reply(exchange, List.of(), name.toUpperCase() + "_REPORT all clean");
                }
                return;
            }
            Matcher lead = LEAD.matcher(first);
            if (!lead.find()) {
                throw new AssertionError("Unknown model request: " + first);
            }
            Step step = leadStep(lead.group(1), body);
            reply(exchange, step.calls(), step.text());
        } catch (Exception | AssertionError failure) {
            modelFailure.compareAndSet(null, failure);
            try {
                reply(exchange, List.of(), "MODEL_FIXTURE_FAILURE");
            } catch (Exception ignored) {
                // the request may already be gone
                // 要求元がすでに切断されている場合がある。
            }
        } finally {
            exchange.close();
        }
    }

    // 【補足】Step: 模擬モデルの 1 回の応答。ツール呼び出しの並び（calls）か、最終テキスト（text）のどちらか。
    // Java の record（不変のデータクラス）で、calls()/text() は生成用のファクトリーメソッド。
    private record Step(List<Map<String, Object>> calls, String text) {
        @SafeVarargs
        static Step calls(Map<String, Object>... calls) {
            return new Step(List.of(calls), null);
        }

        static Step text(String text) {
            return new Step(List.of(), text);
        }
    }

    // 【補足】ツール呼び出し 1 件分（id / 関数名 / 引数）を表す Map を作る。
    private static Map<String, Object> call(String id, String name, Map<String, Object> args) {
        return Map.of("id", id, "name", name, "args", args);
    }

    /** The lead's next move, from the tool results of its current Turn. （現在の Turn のツール結果からリーダーの次の動作を決める。） */
    // 【補足】台本の進め方: 現在の Turn 内にあるツール結果（role=tool）の数 results を数え、シナリオの
    // plan（Step の列）の先頭から各 Step の呼び出し数を足していき、累計が results と一致した Step を返す。
    // 例: plan = [1 呼び出し, 2 呼び出し, ...] で results=3 なら 3 番目の Step。すべて消化したら最終テキストを返す。
    // wake は「メンバー完了通知（task-notification）で起きた Turn か」、reportedNow/reportedEver は
    // 今回の Turn／これまでに報告してきたメンバー名。
    private Step leadStep(String kind, JsonNode body) {
        List<JsonNode> messages = new ArrayList<>();
        body.path("messages").forEach(messages::add);
        // The current Turn starts after the last assistant reply that called no tool.
        // どのツールも呼び出さなかった最後のアシスタント応答の次からが、現在の Turn である。
        int start = 0;
        for (int index = 0; index < messages.size(); index++) {
            JsonNode message = messages.get(index);
            if ("assistant".equals(message.path("role").asText())
                    && (message.path("tool_calls").isMissingNode() || message.path("tool_calls").isEmpty())) {
                start = index + 1;
            }
        }
        List<JsonNode> turn = messages.subList(start, messages.size());
        long results = turn.stream().filter(message -> "tool".equals(message.path("role").asText())).count();
        Set<String> reportedNow = new LinkedHashSet<>();
        Set<String> reportedEver = new LinkedHashSet<>();
        for (int index = 0; index < messages.size(); index++) {
            JsonNode message = messages.get(index);
            if (!"user".equals(message.path("role").asText())) {
                continue;
            }
            Set<String> names = teammates(message.toString());
            reportedEver.addAll(names);
            if (index >= start) {
                reportedNow.addAll(names);
            }
        }
        boolean wake = turn.stream().anyMatch(message -> "user".equals(message.path("role").asText())
                && message.toString().contains("task-notification"));
        // Every report here is a member's, so a wake without a label is a
        // lost label, not a plan to wait out.
        // ここでの報告はすべてメンバーに属する。ウェイクにラベルがないのはラベルの欠落であり、計画の到着
        // を待って解決する状況ではない。
        if (wake && reportedNow.isEmpty()) {
            throw new AssertionError("A member's report arrived without its label");
        }
        List<Step> plan = new ArrayList<>();
        switch (kind) {
            case "LIFECYCLE" -> {
                if (!wake) {
                    plan.add(Step.calls(call("lead-create", "team_create", Map.of("team_name", "review"))));
                    plan.add(Step.calls(
                            call("lead-alice", "agent", Map.of("description", "alice review",
                                    "prompt", "H4EB1_MEMBER_alice_WAIT review part A", "name", "alice")),
                            call("lead-bob", "agent", Map.of("description", "bob review",
                                    "prompt", "H4EB1_MEMBER_bob_WAIT review part B", "name", "bob"))));
                    plan.add(Step.calls(
                            call("lead-task-a", "task_create", Map.of("subject", "Audit A", "description", "part A")),
                            call("lead-task-b", "task_create", Map.of("subject", "Audit B", "description", "part B"))));
                    plan.add(Step.calls(call("lead-assign-a", "task_update",
                            Map.of("taskId", "1", "owner", "alice", "status", "in_progress"))));
                    plan.add(Step.calls(call("lead-list-running", "task_list", Map.of())));
                    plan.add(Step.calls(call("lead-delete-running", "team_delete", Map.of())));
                } else {
                    for (String mate : reportedNow) {
                        if (mate.equals("alice")) {
                            // The owner it already has stays when its task completes.
                            // タスクの完了時に、すでに設定されている所有者を維持する。
                            plan.add(Step.calls(call("lead-done-alice", "task_update",
                                    Map.of("taskId", "1", "status", "completed"))));
                        } else {
                            // A member that finished, and was given no work in this
                            // turn, may own its task only as completed (H4e-b2).
                            // すでに完了し、このターンで作業を割り当てられていないメンバーは、完了済みのタスクに
                            // 限り所有者となれる（H4e-b2）。
                            plan.add(Step.calls(call("lead-own-bob-open", "task_update",
                                    Map.of("taskId", "2", "owner", "bob", "status", "in_progress"))));
                            plan.add(Step.calls(call("lead-own-bob-done", "task_update",
                                    Map.of("taskId", "2", "owner", "bob", "status", "completed"))));
                        }
                    }
                    if (reportedEver.containsAll(List.of("alice", "bob"))) {
                        plan.add(Step.calls(call("lead-list-final", "task_list", Map.of())));
                        plan.add(Step.calls(call("lead-delete-final", "team_delete", Map.of())));
                    }
                }
            }
            case "CLOSE" -> {
                if (!wake) {
                    plan.add(Step.calls(call("close-create", "team_create", Map.of("team_name", "review"))));
                    plan.add(Step.calls(call("close-carol", "agent", Map.of("description", "carol review",
                            "prompt", "H4EB1_MEMBER_carol_HOLD long review", "name", "carol"))));
                }
            }
            case "APPROVAL" -> {
                if (!wake) {
                    plan.add(Step.calls(call("appr-list", "task_list", Map.of())));
                    plan.add(Step.calls(call("appr-create", "team_create", Map.of("team_name", "review"))));
                    plan.add(Step.calls(call("appr-task", "task_create",
                            Map.of("subject", "Audit the auth module", "description", "full audit"))));
                    plan.add(Step.calls(call("appr-update", "task_update",
                            Map.of("taskId", "1", "owner", "leader", "status", "in_progress"))));
                    plan.add(Step.calls(call("appr-agent", "agent", Map.of("description", "dana review",
                            "prompt", "H4EB1_MEMBER_dana_DONE quick review", "name", "dana"))));
                }
            }
            default -> throw new AssertionError("Unknown lead scenario " + kind);
        }
        long seen = 0;
        for (Step step : plan) {
            if (results == seen) {
                return step;
            }
            seen += step.calls().size();
        }
        if (kind.equals("LIFECYCLE") && !wake) {
            // The first Turn's last call was the refused team_delete.
            // 最初の Turn で最後に呼んだのは、拒否された team_delete である。
            revisionAtRefusal = revision(leadSession, "team_state");
            releases.get("alice").countDown();
            releases.get("bob").countDown();
        }
        return Step.text("LEAD_" + kind + (wake ? "_WAKE" : "") + "_DONE");
    }

    // 【補足】OpenAI 互換の SSE ストリーム応答を作る。1 つ目のチャンクで content またはツール呼び出しを送り、
    // 2 つ目のチャンクで finish_reason（"stop" または "tool_calls"）を送り、最後に "data: [DONE]" で終える。
    private void reply(HttpExchange exchange, List<Map<String, Object>> calls, String text) throws IOException {
        ObjectNode chunk = json.createObjectNode().put("id", "h4eb1").put("object", "chat.completion.chunk")
                .put("created", 0).put("model", "h4eb1-fixture");
        ObjectNode choice = chunk.putArray("choices").addObject().put("index", 0);
        ObjectNode delta = choice.putObject("delta").put("role", "assistant");
        if (calls.isEmpty()) {
            delta.put("content", text);
        } else {
            ArrayNode toolCalls = delta.putArray("tool_calls");
            for (int index = 0; index < calls.size(); index++) {
                Map<String, Object> call = calls.get(index);
                toolCalls.addObject().put("index", index).put("id", call.get("id").toString()).put("type", "function")
                        .putObject("function").put("name", call.get("name").toString())
                        .put("arguments", json.writeValueAsString(call.get("args")));
            }
        }
        choice.putNull("finish_reason");
        String first = "data: " + json.writeValueAsString(chunk) + "\n\n";
        choice.putObject("delta");
        choice.put("finish_reason", calls.isEmpty() ? "stop" : "tool_calls");
        byte[] response = (first + "data: " + json.writeValueAsString(chunk) + "\n\ndata: [DONE]\n\n")
                .getBytes(StandardCharsets.UTF_8);
        exchange.getResponseHeaders().set("Content-Type", "text/event-stream");
        exchange.sendResponseHeaders(200, response.length);
        exchange.getResponseBody().write(response);
    }

    // ------------------------------------------------------------- queries
    // 状態の照会

    // 【補足】テキスト中の <teammate>名前</teammate> を集める。JSON 文字列化で < > が < > に
    // エスケープされている場合もあるので、先に戻してから照合する。
    private static Set<String> teammates(String text) {
        Set<String> names = new LinkedHashSet<>();
        Matcher matcher = TEAMMATE.matcher(text.replace("\\u003c", "<").replace("\\u003e", ">"));
        while (matcher.find()) {
            names.add(matcher.group(1));
        }
        return names;
    }

    // 【補足】リクエスト内で "H4EB1_" マーカーを含む最初のユーザーメッセージを返す（シナリオ判定用）。
    private static String firstUserText(JsonNode body) {
        for (JsonNode message : body.path("messages")) {
            if (!"user".equals(message.path("role").asText())) {
                continue;
            }
            String text = message.path("content").isTextual() ? message.path("content").asText()
                    : message.path("content").toString();
            if (text.contains("H4EB1_")) {
                return text;
            }
        }
        return "";
    }

    // 【補足】指定マーカーを持つ（＝特定のリーダー／メンバーの）モデル要求だけを抽出する。
    private List<JsonNode> requestsOf(String marker) {
        return modelRequests.stream().filter(body -> firstUserText(body).contains(marker)).toList();
    }

    // 【補足】モデル要求に宣言されたツール名の一覧。
    private static List<String> toolNames(JsonNode body) {
        List<String> names = new ArrayList<>();
        body.path("tools").forEach(tool -> names.add(tool.path("function").path("name").asText()));
        return names;
    }

    // 【補足】agent ツールのパラメーター名の一覧（"name" 引数でメンバー名を指定できるかの確認用）。
    private static List<String> agentProperties(JsonNode body) {
        List<String> names = new ArrayList<>();
        body.path("tools").forEach(tool -> {
            if ("agent".equals(tool.path("function").path("name").asText())) {
                tool.path("function").path("parameters").path("properties").fieldNames().forEachRemaining(names::add);
            }
        });
        return names;
    }

    // 【補足】最新のリーダー要求に含まれるユーザーメッセージ（メンバー報告を含む）の一覧。
    private List<String> leadUserMessages(String marker) {
        List<JsonNode> requests = requestsOf(marker);
        List<String> texts = new ArrayList<>();
        if (requests.isEmpty()) {
            return texts;
        }
        for (JsonNode message : requests.get(requests.size() - 1).path("messages")) {
            if ("user".equals(message.path("role").asText())) {
                texts.add(message.path("content").toString());
            }
        }
        return texts;
    }

    /** What the model read as the answer to one tool call, in the latest request carrying it.
     * 指定のツール呼び出しの結果を含む最新のリクエストで、モデルが応答として読んだ内容。
     */
    private String toolAnswerOrNull(String callId) {
        for (int index = modelRequests.size() - 1; index >= 0; index--) {
            for (JsonNode message : modelRequests.get(index).path("messages")) {
                if ("tool".equals(message.path("role").asText())
                        && callId.equals(message.path("tool_call_id").asText())) {
                    return plain(message.path("content").toString());
                }
            }
        }
        return null;
    }

    private String toolAnswer(String callId) {
        String answer = toolAnswerOrNull(callId);
        assertThat(answer).as("answer to %s", callId).isNotNull();
        return answer;
    }

    /** A tool answer as plain text, whatever JSON escaping carried it.
     * JSON でのエスケープ形式にかかわらず、ツールの応答をプレーンテキストとして取得する。
     */
    private static String plain(String text) {
        String out = text;
        for (int pass = 0; pass < 4; pass++) {
            out = out.replace("\\\\", "\\").replace("\\\"", "\"").replace("\\n", "\n");
        }
        return out;
    }

    // 【補足】Session レコード（ma_session_record）を domain 指定で取得し、本体 JSON（ma_resource.inline_bytes）
    // も結合して返す。domain の例: team_state（チーム状態）、team_task（タスク）、child_run（子実行）。
    private List<Map<String, Object>> rows(String session, String domain) {
        return jdbc.queryForList("SELECT r.record_id, r.revision, CAST(res.inline_bytes AS CHAR) AS body"
                + " FROM ma_session_record r JOIN ma_resource res"
                + " ON res.tenant_id = r.tenant_id AND res.session_id = r.session_id AND res.resource_id = r.record_resource_id"
                + " WHERE r.tenant_id = ? AND r.session_id = ? AND r.domain = ? ORDER BY r.record_id",
                tenant, session, domain);
    }

    private JsonNode body(Map<String, Object> row) {
        try {
            return json.readTree(row.get("body").toString());
        } catch (IOException failure) {
            throw new AssertionError(failure);
        }
    }

    // 【補足】team(): チーム状態の JSON、revision(): レコードのリビジョン（更新回数）を返す。
    private JsonNode team(String session) {
        List<Map<String, Object>> rows = rows(session, "team_state");
        return rows.isEmpty() ? null : body(rows.get(0));
    }

    private long revision(String session, String domain) {
        List<Map<String, Object>> rows = rows(session, domain);
        return rows.isEmpty() ? 0 : ((Number) rows.get(0).get("revision")).longValue();
    }

    private String sessionStatus(String session) {
        return jdbc.queryForObject("SELECT status FROM ma_session WHERE tenant_id = ? AND session_id = ?",
                String.class, tenant, session);
    }

    private String childTurnStatus(String child) {
        return jdbc.queryForObject("SELECT status FROM ma_turn WHERE tenant_id = ? AND session_id = ?",
                String.class, tenant, child);
    }

    private String operationStatus(String session, String operation) throws Exception {
        return request("GET", "/v1/agents/sessions/" + session + "/operations/" + operation, null, null, 200)
                .path("status").asText();
    }

    // Not AssertionErrors: an await retries those until it times out, and
    // a few stalled awaits would outlast the Hosted fork's shared timeout.
    // AssertionError は使わない。待機処理が期限まで再試行するため、複数の待機が停止すると Hosted
    // テストが共有するフォークの期限を超えてしまう。
    private void assertNoModelFailure() {
        Throwable failure = modelFailure.get();
        if (failure != null) {
            throw new IllegalStateException("The model fixture failed", failure);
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
        List<Map<String, Object>> failed = jdbc.queryForList("SELECT turn_id, error_code FROM ma_turn"
                + " WHERE tenant_id = ? AND session_id = ? AND status = 'FAILED'", tenant, session);
        if (!failed.isEmpty()) {
            throw new IllegalStateException("Turns failed: " + failed);
        }
    }

    /** The lead's first request must declare the team tools; nothing later can pass without them.
     * リーダーの最初の要求にチームツールが宣言されている必要がある。なければ以後のどの検査も成功
     * できない。
     */
    private void assertLeadDeclaresTeamTools(String marker, String lead) {
        waiting().atMost(Duration.ofSeconds(30)).pollInterval(Duration.ofMillis(200)).untilAsserted(() -> {
            assertNoModelFailure();
            assertNoFailedTurn(lead);
            assertThat(requestsOf(marker)).isNotEmpty();
        });
        JsonNode first = requestsOf(marker).get(0);
        assertThat(toolNames(first)).containsAll(TEAM_TOOLS).contains("agent");
        assertThat(agentProperties(first)).contains("name");
    }

    // ------------------------------------------------------------ the stack
    // 検証用の構成

    // 【補足】リーダー Session を作る。公開 API では Shell レーンの Session を作れないため、ストアの内部コマンドで
    // トランザクション内に作成し、その後は公開 API でマーカー文字列を入力メッセージとして送る（失敗時は再試行）。
    private String createLead(String marker) throws Exception {
        TransactionTemplate transaction = new TransactionTemplate(spring.getBean(PlatformTransactionManager.class));
        ManagedAgentStore store = spring.getBean(ManagedAgentStore.class);
        String session = transaction.execute(status -> store.insertInternalTeamLeadSessionCommand(
                tenant, "actor", "create-" + marker, DIGEST, null,
                new WorkspaceSelection("workspace-0", "child")).sessionId());
        leadSession = session;
        waiting().atMost(Duration.ofSeconds(30)).pollInterval(Duration.ofSeconds(1)).ignoreExceptions().untilAsserted(() ->
                request("POST", "/v1/agents/sessions/" + session + "/events", Map.of("type",
                        "agent.session.input.message", "input", List.of(Map.of("type", "input_text", "text", marker))),
                        "input-" + marker, 202));
        return session;
    }

    /** The Session's API Turns have ended; wake Turns leave no row to wait on.
     * Session の API Turn はすべて終了している。ウェイク Turn は待機対象の行を残さない。
     */
    private void awaitIdle(String session) {
        waiting().atMost(Duration.ofSeconds(30)).pollInterval(Duration.ofSeconds(1)).untilAsserted(() -> {
            assertNoModelFailure();
            assertNoFailedTurn(session);
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_turn WHERE tenant_id = ?"
                    + " AND session_id = ? AND status NOT IN ('COMPLETED', 'FAILED', 'CANCELLED')",
                    Integer.class, tenant, session)).isZero();
        });
    }

    /**
     * Closes the lead and waits until the tenant owes no operation and no
     * child result: the relay and the operation recovery scan every tenant,
     * so work left behind would be picked up by the next Spring context.
     * A workspace Session's close operation needs the runtime broker's
     * workspace execution, unavailable under this fixture's opt-out —
     * tolerate the 202 only when it binds an operation to wait on.
     *
     * リーダーを閉じ、テナントに未完了の操作や子の結果が残らなくなるまで待つ。リレーと操作復旧は全
     * テナントを走査するため、残作業があれば次の Spring コンテキストが拾ってしまう。Workspace
     * Session のクローズには Runtime Broker の Workspace 実行が必要だが、無効にしたフィクスチャー
     * では利用できない。202 は待機可能な操作に紐付いた場合だけ許容する。
     */
    private void closeAndSettle(String lead) throws Exception {
        String operation = null;
        try {
            operation = request("POST", "/v1/agents/sessions/" + lead + "/close", null, "close-" + lead, 202)
                    .path("id").asText();
        } catch (AssertionError failure) {
            if (!String.valueOf(failure.getMessage()).contains("workspace_unavailable")) {
                throw failure;
            }
        }
        if (operation != null) {
            String op = operation;
            waiting().atMost(Duration.ofSeconds(20)).pollInterval(Duration.ofMillis(500)).untilAsserted(() ->
                    assertThat(operationStatus(lead, op)).isEqualTo("completed"));
        }
        awaitTenantSettled();
    }

    // 【補足】テナント全体の後始末が済んだか確認する: 未配送の操作、未完了の子 Session 開始/終了、
    // リレー未取得の child_run、未完了の Turn がいずれも残っていないこと。
    private void awaitTenantSettled() {
        waiting().atMost(Duration.ofSeconds(20)).pollInterval(Duration.ofMillis(500)).untilAsserted(() -> {
            assertThat(jdbc.queryForList("SELECT operation_kind, state, delivery_state FROM ma_operation"
                    + " WHERE operation_kind IN ('CLOSE', 'ARCHIVE', 'DELETE', 'CWD_CHANGE', 'ACTION_RESPONSE', 'TASK_CANCEL') AND tenant_id = ? AND delivery_state IN ('PENDING', 'LEASED', 'BLOCKED')", tenant)).isEmpty();
            assertThat(jdbc.queryForList("SELECT operation_id AS child_run_id, state FROM ma_operation WHERE operation_kind IN ('CHILD_SESSION_START', 'CHILD_SESSION_CLOSE')"
                    + " AND tenant_id = ? AND state NOT IN ('done', 'orphaned', 'unknown', 'close_debt')",
                    tenant)).isEmpty();
            // A child run the relay has not yet picked up has no ledger row.
            // リレーがまだ取得していない子実行には台帳行がない。
            assertThat(jdbc.queryForList("SELECT r.record_id FROM ma_session_record r"
                    + " LEFT JOIN ma_operation l ON l.session_id = r.session_id AND l.tenant_id = r.tenant_id"
                    + " AND l.operation_kind = 'CHILD_SESSION_START' AND l.operation_id = r.record_id WHERE r.tenant_id = ? AND r.domain = 'child_run'"
                    + " AND r.delivery_state IN ('planned', 'accepting', 'unknown') AND l.state IS NULL", tenant))
                    .isEmpty();
            assertThat(jdbc.queryForList("SELECT session_id, status FROM ma_turn WHERE tenant_id = ?"
                    + " AND status NOT IN ('COMPLETED', 'FAILED', 'CANCELLED')", tenant)).isEmpty();
        });
    }

    /**
     * Every wait goes through here: Awaitility ignores the interrupt a
     * case's @Timeout sends, so without this a stalled case would run on to
     * the sum of its waits instead of stopping at its ceiling.
     *
     * すべての待機はここを通す。Awaitility はケースの @Timeout による割り込みを無視するため、
     * そのままでは停止したケースが自身の上限を越えて全待機時間の合計まで動き続ける。
     */
    private static ConditionFactory waiting() {
        // Awaitility also observes sibling delivery threads; a rolled-back
        // deadlock remains lease-recoverable, so await this case's durable facts.
        // Awaitility は関連する別の配送スレッドも監視する。デッドロックでロールバックされてもリースで
        // 復旧できるため、このケースで永続化される事実を待って判定する。
        return await().ignoreExceptionsInstanceOf(CannotAcquireLockException.class)
                .failFast("The case's @Timeout interrupted it", () -> Thread.currentThread().isInterrupted());
    }

    // 【補足】テスト環境の起動: 一時ディレクトリ（decoy＝Harness の作業ディレクトリ、broker 状態、Workspace）を
    // 用意し、模擬モデルサーバーを起動したうえで、Spring サーバー → Workspace 行投入 → Harness の順に起動する。
    // ポート競合時は最大 3 回まで新しいポートでやり直す。
    private void boot() throws Exception {
        Path cli = Path.of(System.getProperty("qwen.cli.entry", "../../dist/cli.js")).toAbsolutePath();
        assertThat(cli).as("Build and bundle the CLI first").isRegularFile();
        String node = System.getProperty("node.executable");
        assertThat(node).as("Pass -Dnode.executable with an absolute Node.js 22+ path").isNotBlank();
        assertThat(System.getProperty("mysql.url")).as("Pass -Dmysql.url for a disposable MySQL schema").isNotBlank();
        temporary = temporary.toRealPath();
        Path decoy = Files.createDirectory(temporary.resolve("harness-decoy"));
        // The production default: durable local-process mode, owner-private.
        // 出荷時の既定構成である、所有者だけがアクセスできる永続ローカルプロセス方式。
        Files.createDirectory(temporary.resolve("broker"),
                PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString("rwx------")));
        Path workspace = Files.createDirectory(temporary.resolve("workspace-a"));
        Files.createDirectory(workspace.resolve("child"));
        // Keep initialized-root mtime distinct from birth time without relying on sleeps.
        // sleep に頼らず、初期化済みルートの更新時刻と作成時刻を区別できるようにする。
        Files.setLastModifiedTime(workspace, FileTime.fromMillis(1));
        int harnessPort;
        model = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        // Held member replies must not block the lead's requests.
        // メンバーの保留中の応答がリーダーのリクエストを妨げてはいけない。
        modelThreads = Executors.newCachedThreadPool();
        model.setExecutor(modelThreads);
        model.createContext("/v1/chat/completions", this::modelReply);
        model.start();
        // A reserved number can still be taken before its consumer binds it
        // (see HostedGateTestSupport#bootWithFreshPorts); retry the whole
        // attempt with fresh ports when one is. The Harness exits on a taken
        // port instead of moving, so startHarness reports that exit as the
        // same conflict. A retry re-runs storage registration, which only
        // replays idempotently for a stable operationId.
        // 予約したポート番号は利用側がバインドする前に取られる場合がある
        // （HostedGateTestSupport#bootWithFreshPorts 参照）。その場合は新しいポートで試行全体を
        // やり直す。Harness は使用中のポートから移動せず終了するため、startHarness はその終了も同じ競合
        // として報告する。ストレージ登録も再実行され、同じ operationId を維持して初めて冪等に再生
        // できる。
        String storageOperation = UUID.randomUUID().toString();
        for (int attempt = 0; ; attempt++) {
            port = reservePort();
            harnessPort = reservePort();
            try {
                startSpring(cli, node, decoy, workspace, harnessPort, storageOperation);
                jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation,"
                        + " storage_id, display_name, config_ref, policy_ref, state) VALUES (?, 'workspace-0', 1,"
                        + " 'storage-0', 'H4e-b1', ?, ?, 'ACTIVE')", tenant, WorkspaceExecutionProfile.CONFIG_REF,
                        WorkspaceExecutionProfile.POLICY_REF);
                jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                        + " VALUES (?, 'workspace-0', ?, 'OPERATOR')", tenant, "actor".getBytes(StandardCharsets.UTF_8));
                startHarness(cli, node, decoy, harnessPort, port);
                break;
            } catch (RuntimeException error) {
                try {
                    abortBoot();
                } catch (Exception teardown) {
                    error.addSuppressed(teardown);
                }
                if (attempt >= 2 || !bindConflict(error)) {
                    throw error;
                }
                System.out.println("boot attempt " + attempt + " lost its ports, retrying: " + error);
            }
        }
    }

    // 【補足】Spring Boot サーバー（Managed Agent Server）を起動する。Session Store・Harness 接続・Runtime Broker を
    // 有効化し、Workspace マウントを 1 つ登録する。認証は authentication() のテスト用フィルターで置き換える。
    private void startSpring(Path cli, String node, Path decoy, Path workspace, int harnessPort,
            String storageOperation) throws IOException {
        List<String> arguments = new ArrayList<>(List.of("--server.address=127.0.0.1", "--server.port=" + port,
                "--spring.datasource.url=" + System.getProperty("mysql.url"),
                "--spring.datasource.driver-class-name=com.mysql.cj.jdbc.Driver",
                "--spring.datasource.username=" + System.getProperty("mysql.user"),
                "--spring.datasource.password=" + System.getProperty("mysql.password", ""),
                "--qwen.managed-agent.session-store.enabled=true",
                "--qwen.managed-agent.session-store.base-url=http://127.0.0.1:" + port,
                "--qwen.managed-agent.session-store.workspace-id=unused-global-workspace",
                "--qwen.managed-agent.harness.enabled=true",
                "--qwen.managed-agent.harness.workspace-files-enabled=true",
                "--qwen.managed-agent.harness.base-url=http://127.0.0.1:" + harnessPort,
                // 【補足】↑ Harness は別プロセス（startHarness）として起動し、この harnessPort で待ち受ける。
                "--qwen.managed-agent.harness.token=" + TOKEN,
                "--qwen.managed-agent.harness.capability-digest=" + DIGEST,
                "--qwen.managed-agent.runtime-broker.enabled=true",
                "--qwen.managed-agent.runtime-broker.token=" + TOKEN,
                "--qwen.managed-agent.runtime-broker.trusted-local-reboot-recovery=false",
                "--qwen.managed-agent.runtime-broker.workspace-cwd=" + decoy,
                "--qwen.managed-agent.runtime-broker.state-directory=" + temporary.resolve("broker"),
                "--qwen.managed-agent.runtime-broker.credential-key-id=h4eb1-fixture",
                "--qwen.managed-agent.runtime-broker.credential-key=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
                "--qwen.managed-agent.runtime-broker.node-executable=" + node,
                "--qwen.managed-agent.runtime-broker.worker-entry=" + cli,
                "--qwen.managed-agent.runtime-broker.workspace-mounts[0].tenant-id=" + tenant,
                "--qwen.managed-agent.runtime-broker.workspace-mounts[0].storage-id=storage-0",
                "--qwen.managed-agent.runtime-broker.workspace-mounts[0].root=" + workspace));
        if (approvals) {
            arguments.add("--qwen.managed-agent.harness.approval-mode=default");
        }
        arguments.add("--qwen.managed-agent.runtime-broker.verified-workspace-recovery-enabled="
                + "Linux".equals(System.getProperty("os.name")));
        // The broker's durable local-process mode only exists on Linux;
        // elsewhere it must be opted out, which starts the broker without
        // workspace execution (workspace closes then keep answering the
        // tolerated 409). Linux CI keeps the mode and its workspace.
        // Broker の永続ローカルプロセス方式が使えるのは Linux だけである。他の環境ではこの方式を無効
        // にし、Workspace 実行なしで起動する。その場合の Workspace クローズは想定どおり 409
        // を返し続ける。Linux の CI ではこの方式と Workspace を有効なまま使う。
        if (!System.getProperty("os.name", "").toLowerCase(java.util.Locale.ROOT).contains("linux")) {
            arguments.add("--qwen.managed-agent.runtime-broker.durable-local-process=false");
        }
        spring = (ServletWebServerApplicationContext) new SpringApplicationBuilder(ManagedAgentServerApplication.class)
                .initializers(context -> context.getBeanFactory().registerSingleton("h4eb1Authentication",
                        authentication()))
        .run(arguments.toArray(String[]::new));
        jdbc = spring.getBean(JdbcTemplate.class);
        if ("Linux".equals(System.getProperty("os.name"))) {
            WorkspaceTestStorage.prepareNativeRoot(workspace);
            spring.getBean(com.alibaba.qwen.code.managedagent.persistence.WorkspaceStorageGuard.class)
                    .register(tenant, "storage-0", storageOperation);
        }
    }

    // 【補足】配布版 CLI を "serve --profile hosted-harness" で起動する。HOME/QWEN_HOME を一時ディレクトリに向け、
    // settings.json でモデルプロバイダーを模擬モデルサーバーに設定する。起動後は /capabilities が 200 を返すまで待つ。
    private void startHarness(Path cli, String node, Path decoy, int harnessPort, int brokerPort) throws Exception {
        Path home = Files.createDirectories(temporary.resolve("home"));
        Path config = Files.createDirectories(home.resolve(".qwen"));
        String modelUrl = "http://127.0.0.1:" + model.getAddress().getPort() + "/v1";
        // 【補足】↑ 模擬モデルサーバーの URL。settings.json と OPENAI_BASE_URL の両方に設定する。
        Files.writeString(config.resolve("settings.json"), json.writeValueAsString(Map.of(
                "security", Map.of("auth", Map.of("selectedType", "openai")), "model", Map.of("name", "h4eb1-fixture"),
                "telemetry", Map.of("enabled", false), "modelProviders", Map.of("openai", List.of(Map.of(
                        "id", "h4eb1-fixture", "envKey", "OPENAI_API_KEY", "baseUrl", modelUrl))))));
        Path log = temporary.resolve("harness.log");
        ProcessBuilder builder = new ProcessBuilder(node, cli.toString(),
                "serve", "--profile", "hosted-harness", "--http-bridge", "--hostname", "127.0.0.1", "--port",
                Integer.toString(harnessPort), "--require-auth", "--no-web", "--workspace", decoy.toString(),
                "--managed-runtime-broker-url", "http://127.0.0.1:" + brokerPort,
                "--managed-runtime-broker-token", TOKEN)
                .directory(decoy.toFile()).redirectErrorStream(true).redirectOutput(log.toFile());
        Map<String, String> environment = builder.environment();
        environment.clear();
        if (System.getenv("PATH") != null) {
            environment.put("PATH", System.getenv("PATH"));
        }
        environment.putAll(Map.of("HOME", home.toString(), "USERPROFILE", home.toString(), "QWEN_HOME", config.toString(),
                "QWEN_RUNTIME_DIR", temporary.resolve("runtime").toString(), "OPENAI_API_KEY", "fake-local-key",
                "OPENAI_BASE_URL", modelUrl, "QWEN_SERVER_TOKEN", TOKEN, "QWEN_HOSTED_HARNESS_CAPABILITY_DIGEST", DIGEST));
        environment.put("TMPDIR", temporary.toString());
        environment.put("TMP", temporary.toString());
        environment.put("TEMP", temporary.toString());
        for (String name : List.of("QWEN_CODE_SYSTEM_SETTINGS_PATH", "QWEN_CODE_SYSTEM_DEFAULTS_PATH",
                "QWEN_CODE_TRUSTED_FOLDERS_PATH")) {
            environment.put(name, temporary.resolve(name + ".json").toString());
        }
        harness = builder.start();
        // --profile hosted-harness prints this and exits rather than moving.
        // --profile hosted-harness はこのメッセージを表示して終了し、別のポートには移らない。
        Pattern taken = Pattern.compile("port " + harnessPort + " is in use; ");
        waiting().atMost(Duration.ofSeconds(30)).untilAsserted(() -> {
            boolean alive = harness.isAlive();
            String output = Files.readString(log);
            if (taken.matcher(output).find()) {
                throw new HarnessPortConflict("Hosted Harness lost the port race on " + harnessPort);
            }
            if (!alive) {
                throw new IllegalStateException("Hosted Harness exited: " + output);
            }
            int status;
            try {
                status = http.send(HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + harnessPort
                        + "/capabilities")).timeout(Duration.ofSeconds(2)).header("Authorization", "Bearer " + TOKEN)
                        .build(), HttpResponse.BodyHandlers.discarding()).statusCode();
            } catch (IOException notListening) {
                status = -1;
            }
            assertThat(status).isEqualTo(200);
        });
    }

    // 【補足】テスト用の認証フィルター: X-H4eb1-Fixture-Actor ヘッダーの値をアクター、このテストの tenant を
    // テナントとする Principal（AuthenticatedTenantActor）を返すようにリクエストをラップする。
    // 本番の認証基盤なしで公開 API（/v1/agents/*）を呼べるようにするため。
    private FilterRegistrationBean<Filter> authentication() {
        FilterRegistrationBean<Filter> filter = new FilterRegistrationBean<>((request, response, chain) ->
                chain.doFilter(new HttpServletRequestWrapper((HttpServletRequest) request) {
                    @Override
                    public Principal getUserPrincipal() {
                        String actor = getHeader("X-H4eb1-Fixture-Actor");
                        return actor == null ? null : new AuthenticatedTenantActor() {
                            public String tenantId() { return tenant; }
                            public String actorId() { return actor; }
                            public String getName() { return actor; }
                        };
                    }
                }, response));
        filter.setOrder(Ordered.HIGHEST_PRECEDENCE);
        filter.setAsyncSupported(true);
        filter.addUrlPatterns("/v1/agents/*");
        return filter;
    }

    // 【補足】公開 API を呼ぶヘルパー。テナント・アクターのヘッダーと任意の Idempotency-Key を付け、
    // ステータスが expected でなければアサーション失敗にする。応答 JSON を返す。
    private JsonNode request(String method, String path, Object body, String key, int expected) throws Exception {
        HttpRequest.Builder request = HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + path))
                .timeout(Duration.ofSeconds(15)).header("X-Qwen-Tenant-Id", tenant)
                .header("Accept", "application/json").header("Content-Type", "application/json")
                .header("X-H4eb1-Fixture-Actor", "actor")
                .method(method, body == null ? HttpRequest.BodyPublishers.noBody()
                        : HttpRequest.BodyPublishers.ofString(json.writeValueAsString(body)));
        if (key != null) {
            request.header("Idempotency-Key", key);
        }
        var response = http.send(request.build(), HttpResponse.BodyHandlers.ofString());
        assertThat(response.statusCode()).as("%s %s: %s", method, path, response.body()).isEqualTo(expected);
        return json.readTree(response.body());
    }

    // 【補足】例外の原因チェーンをたどり、ポート競合（BindException、Harness のポート使用中）かどうかを判定する。
    private static boolean bindConflict(Throwable error) {
        for (Throwable cause = error; cause != null; cause = cause.getCause()) {
            if (cause instanceof BindException
                    || cause instanceof HarnessPortConflict
                    || String.valueOf(cause.getMessage()).contains("Address already in use")) {
                return true;
            }
        }
        return false;
    }

    private static final class HarnessPortConflict extends RuntimeException {
        HarnessPortConflict(String message) {
            super(message);
        }
    }

    // 【補足】Harness プロセスとその子孫を強制終了する。
    private void destroyHarness() throws InterruptedException {
        if (harness == null) {
            return;
        }
        harness.descendants().forEach(ProcessHandle::destroyForcibly);
        harness.destroyForcibly();
        harness.waitFor(10, TimeUnit.SECONDS);
    }

    private void stopSpringAndWorkers() throws Exception {
        try {
            if (spring != null) {
                spring.close();
            }
        } finally {
            // Each Session's Broker worker is durable and outlives Spring.
            // 各 Session の Broker ワーカーは永続的で、Spring の終了後も存続する。
            HostedDurableWorkers.stop(temporary.resolve("broker"), json);
        }
    }

    /** Stops a failed boot attempt before retrying with fresh ports. （起動に失敗した試行を停止してから、新しいポートで再試行する。） */
    private void abortBoot() throws Exception {
        try {
            destroyHarness();
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
        } finally {
            harness = null;
            try {
                if (jdbc != null) {
                    try {
                        settleTenantWork();
                    } catch (RuntimeException unsettled) {
                        // The rows below must still go before the next attempt.
                        // 下の行は、次の試行の前に削除しておく必要がある。
                        System.out.println("boot cleanup could not settle tenant work: " + unsettled);
                    }
                    jdbc.update("DELETE FROM ma_workspace_access WHERE tenant_id = ?", tenant);
                    jdbc.update("DELETE FROM ma_workspace WHERE tenant_id = ?", tenant);
                }
            } catch (RuntimeException cleanup) {
                // The next attempt re-creates the rows; keep the boot error.
                // 次の試行で行を作り直す。元の起動エラーを保持する。
                System.out.println("boot cleanup could not delete the attempt's rows: " + cleanup);
            }
            try {
                stopSpringAndWorkers();
            } finally {
                spring = null;
                jdbc = null;
            }
        }
    }

    /**
     * A failed case leaves its tenant's work owed, and the next Spring
     * context in the fork scans every tenant; end that work here (a settled
     * case matches nothing).
     *
     * 失敗したケースのテナントには未完了の作業が残り得る。フォーク内の次の Spring コンテキストが全
     * テナントを走査するため、ここでその作業を終了させる。確定済みのケースには該当する対象がない。
     */
    private void settleTenantWork() {
        jdbc.update("UPDATE ma_operation SET delivery_state = 'CONFIRMED' WHERE operation_kind IN ('CLOSE', 'ARCHIVE', 'DELETE', 'CWD_CHANGE', 'ACTION_RESPONSE', 'TASK_CANCEL') AND tenant_id = ?"
                + " AND delivery_state IN ('PENDING', 'LEASED', 'BLOCKED')", tenant);
        jdbc.update("UPDATE ma_operation SET state = 'orphaned' WHERE operation_kind IN ('CHILD_SESSION_START', 'CHILD_SESSION_CLOSE') AND tenant_id = ?"
                + " AND state NOT IN ('done', 'orphaned', 'unknown')", tenant);
        jdbc.update("UPDATE ma_turn SET status = 'FAILED' WHERE tenant_id = ?"
                + " AND status NOT IN ('COMPLETED', 'FAILED', 'CANCELLED')", tenant);
    }

    // 【補足】各テスト後の後片付け: 保留中のメンバー応答を全部解放 → Harness 停止 → テナントの未完了作業を確定
    // → Spring とワーカー停止 → 模擬モデルサーバー停止。各段階を finally でつなぎ、途中で失敗しても次を実行する。
    @AfterEach
    void stop() throws Exception {
        releases.values().forEach(CountDownLatch::countDown);
        try {
            destroyHarness();
        } finally {
            try {
                if (jdbc != null) {
                    settleTenantWork();
                }
            } finally {
                try {
                    stopSpringAndWorkers();
                } finally {
                    if (model != null) {
                        model.stop(0);
                    }
                    if (modelThreads != null) {
                        modelThreads.shutdownNow();
                    }
                    http.close();
                }
            }
        }
    }
}
