/**
 * Copyright 2026 Alibaba Group
 * SPDX-License-Identifier: Apache-2.0
 */

package com.alibaba.qwen.code.managedagent;
// 【補足】このファイルの役割: FG10b〜f ゲート。チームリーダーが `workflow` ツールでスクリプトを起動し、
// 子結果リレー（ChildResultRelay）が子 Session の作成 → 子 Turn でのスクリプト実行 → 結果の確定 →
// リーダーへの通知、と進める一連の流れを、障害（応答の消失・保留、DB 書き込み拒否、プロセス強制終了、
// キャンセル、ストリーム切断）を注入しながら検証する結合テスト。実 MySQL・Spring Boot サーバー・
// 配布版 CLI の Hosted Harness を使い、LLM はこのクラス内の HttpServer（modelReply）で模擬する。
// 障害注入の手段:
// - storeProxy / publicProxy（HostedSessionRelayForwardingProxy）: Session Store／公開 API への HTTP を
//   中継し、条件に合う要求の応答を保留（hold）・破棄（drop）・握りつぶし（swallow）する。
// - refuse(): MySQL のトリガーで特定のレコード書き込みを SQL エラーにする。
// - killHarness()/restartHarness(): Harness プロセスを SIGKILL してコールド起動する。
// 合否は「ワークフローが 1 回しか実行されない」「通知は 1 回だけ」などを JDBC で DB を直接見て判定する。
// 関連: FG10a は HostedWorkflowFaultGatesIT、リレー本体は ChildResultRelay（managedagent.workspace パッケージ）。

import com.alibaba.qwen.code.managedagent.api.AuthenticatedTenantActor;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedExtensionProjection;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import jakarta.servlet.DispatcherType;
import jakarta.servlet.Filter;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletRequestWrapper;
import org.awaitility.core.ConditionFactory;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.api.extension.AfterTestExecutionCallback;
import org.junit.jupiter.api.extension.RegisterExtension;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.boot.builder.SpringApplicationBuilder;
import org.springframework.boot.web.servlet.FilterRegistrationBean;
import org.springframework.boot.web.servlet.context.ServletWebServerApplicationContext;
import org.springframework.core.Ordered;
import org.springframework.dao.CannotAcquireLockException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.PosixFilePermissions;
import java.security.MessageDigest;
import java.security.Principal;
import java.time.Duration;
import java.util.ArrayList;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.stream.Collectors;
import java.util.stream.LongStream;

import static com.alibaba.qwen.code.managedagent.HostedGateTestSupport.camel;
import static com.alibaba.qwen.code.managedagent.HostedGateTestSupport.reservePort;
import static org.assertj.core.api.Assertions.assertThat;
import static org.awaitility.Awaitility.await;

/**
 * FG10 (#14165) b–f: the relay-driven settlement of a `child_run`
 * `workflow` launch under fault — a real Spring managed-agent server on
 * MySQL, the embedded Runtime Broker, the packaged Hosted Harness and a
 * scripted model. A coordinator-owned team lead calls `workflow` with a
 * script making one in-process `agent()` call; the child result relay
 * creates and binds the child Session, the child Turn runs the script,
 * the result revision settles the lead's `child_run` record and the
 * notification lands on the lead as a `<task-notification>` input its
 * wake Turn reads. FG10a pins the digest at the child Turn with a
 * driver-held parent; these letters need the coordinator-owned parent
 * because they assert the record's settlement.
 *
 * FG10b drops the store reply to the dispatch revision, to the child
 * Turn's own journal commit and to the result revision: at most one
 * workflow instance per launch — one child Session, one run of the
 * script, one `agent()` dispatch — and one notification. FG10f drops the
 * reply to the notification's commit (delivered at most once) and cuts
 * the child Session's public and WebShell streams while the subagent is
 * in flight: each resumes with no gap and no duplicate.
 *
 * FG10c refuses, at the store, the lead's result revision and the
 * acceptance that lands the notification, only after the child Turn
 * completed and the lead's own Turn settled: the latched lead never
 * advances the record or delivers anything, and after a cold restart the
 * walk resumes through the same run — the script never runs again. FG10e
 * cancels the workflow task while its `agent()` request is held, again
 * with its reply lost, and after settlement: a cancelled record leaves
 * nothing running under it, a lost reply replays the admitted cancel, and
 * a settled run refuses it.
 *
 * FG10d SIGKILLs the Harness under an attached run — with its `agent()`
 * request in flight, and with its work done but the child Turn's
 * settlement swallowed before it reached the store — and starts a cold
 * one: the run is never re-executed and never settled as if observed;
 * the Turn parks marked, the cold load refuses, and the record settles
 * `recovery_blocked` over `outcome_unknown` with an `unknown` ledger and
 * one honest notification (#14387).
 *
 * FG10（#14165）の b～f は、child_run で workflow を起動した後、障害時にリレーが結果を確定する
 * 過程を検証する。実際の Spring 管理エージェントサーバーと MySQL、組み込み Runtime Broker、
 * 配布版 Hosted Harness、応答を台本で指定したモデルを使う。コーディネーター所有のチームリーダー
 * が workflow を呼び、スクリプトは同じプロセス内で agent() を 1 回呼ぶ。
 * 子結果リレーが子セッションを作成して関連付け、子ターンがスクリプトを実行する。
 * 結果リビジョンでリーダーの child_run レコードが確定し、通知は task-notification タグ付きの入力
 * としてリーダーに届き、起床後のターンがそれを読む。FG10a はドライバーが親を保持して子ターンの
 * ダイジェストを検証するが、ここではレコードの確定まで検証するためコーディネーターが親を所有
 * する。FG10b は、ディスパッチのリビジョン、子ターンのジャーナルコミット、結果リビジョンに対する
 * ストアの応答をそれぞれ失わせる。1 回の起動につきワークフローは最大 1 インスタンスで、
 * 子セッション、スクリプトの実行、agent() のディスパッチ、通知は各 1 回となる。FG10f
 * は通知のコミット応答を失わせても配送が最大 1 回であることを確かめる。サブエージェントの実行中
 * に子セッションの公開ストリームと WebShell ストリームを切断しても、両方とも欠落や重複なく再開
 * する。FG10c は子ターンの完了とリーダー自身のターンの確定を待ち、ストアでリーダーの結果
 * リビジョンまたは通知の受理を拒否する。ラッチされたリーダーはレコードを進めず、何も届けない。
 * コールド再起動後に同じ実行から処理を再開し、スクリプトの再実行は起きない。FG10e は agent()
 * の要求を保留した状態でのキャンセル、その応答を失った場合、確定後のキャンセルを検証する。
 * キャンセル済みのレコードの配下では実行が残らず、応答を失うと受理済みのキャンセルが再生される。
 * 確定済みの実行はキャンセルを拒否する。FG10d は接続済みの実行で agent() の要求中、または作業
 * 完了後に子ターンの確定がストアに届かなかった時点で Harness を SIGKILL し、新たに起動する。
 * 実行をやり直すことも、観測していない結果で確定することもない。ターンはマーク付きで保留され、
 * 再起動した Harness は読み込みを拒否する。レコードは outcome_unknown を根拠に recovery_blocked
 * で確定し、台帳は unknown、リーダーには状態を正しく伝える通知が 1 件届く（#14387）。
 */
class HostedWorkflowRelayFaultGatesIT {
    private static final String TOKEN = "fg10-fixture";
    private static final String DIGEST = "sha256:" + "c".repeat(64);
    /** What the workflow runtime tells every subagent it spawns; the one
     *
     * ワークフローランタイムが起動したすべてのサブエージェントに渡す指示。これを含む唯一の要求は
     * agent() のディスパッチである。
     * request that carries it is an `agent()` dispatch. */
    private static final String SUBAGENT_PROMPT =
            "subagent spawned by a workflow";
    private static final String SUB_ANSWER = "FG10_SUB_ANSWER";
    /** An SSE comment: the client's parser skips it, but a write that
     *
     * SSE のコメントはクライアントのパーサーが読み飛ばすが、クライアントが中断した接続に書き込むと
     * 失敗する。
     * meets a connection its client aborted fails. */
    private static final byte[] KEEPALIVE = ": fg10 hold\n\n"
            .getBytes(StandardCharsets.UTF_8);
    private static final String SCRIPT = "export const meta = { name:"
            + " \"fg10relay\", description: \"fg10\" };\n"
            + "const answer = await agent(\"FG10_SUB_PROMPT\");\n"
            + "return \"FG10_RESULT \" + answer;";
    private static final String RESULT = "FG10_RESULT " + SUB_ANSWER;
    /** The command id the store proxy logs beside a commit's operation. （ストアプロキシがコミットの操作名とともに記録するコマンド ID。） */
    private static final Pattern COMMAND = Pattern.compile(" cmd=(\\S+) ");
    /** The store client's bounded uncertain-error retry of one commit:
     * `ManagedSessionStoreHttpClient.appendTransaction`'s commit loop
     * (`packages/core/src/managed-runtime/http-managed-session-store.ts`)
     * rethrows once `const exhausted = attempt >= 2`, the third attempt,
     * for every operation but `renewActivation`, which alone may retry
     *
     * ストアクライアントが結果不明のエラーに対して 1 件のコミットを再試行する上限。
     * packages/core/src/managed-runtime/http-managed-session-store.ts の
     * ManagedSessionStoreHttpClient.appendTransaction は、3 回目に attempt が 2 以上となり
     * exhausted が真になると例外を再送出する。例外となる操作は renewActivation だけで、リースの有効
     * 期間中はこの上限を超えて再試行できる。
     * past the cap while its lease lasts. */
    private static final int STORE_ATTEMPTS = 3;

    private final ObjectMapper json = new ObjectMapper();
    private final HttpClient http = HttpClient.newHttpClient();
    private final AtomicReference<Throwable> modelFailure =
            new AtomicReference<>();
    // 【補足】模擬モデル側の観測値と制御用ラッチ:
    // - subagentCalls: agent() ディスパッチ（サブエージェントへのモデル要求）の回数。再実行されていないことの確認用。
    // - wakeRounds: リーダーが通知（task-notification）を読んで起きたラウンドの回数。
    // - subagentHold: 非 null の間、サブエージェントへの応答を保留する（実行中の状態を作るため）。
    // - subagentHeld: サブエージェント要求がモデルに到着したことを知らせるラッチ。
    // - slotTenants / caseSlot: ケースごとに別テナント・別 Workspace（スロット）を割り当てるための一覧と次の番号。
    // - refusals: refuse() で作成した MySQL トリガー名（後で DROP する）。
    // - subagentAborted / subagentAbortExpected: 保留中のサブエージェント要求がクライアント側から切断されたこと、
    //   およびその切断が想定内かどうか。
    private final AtomicInteger subagentCalls = new AtomicInteger();
    private final AtomicInteger wakeRounds = new AtomicInteger();
    private final AtomicReference<CountDownLatch> subagentHold =
            new AtomicReference<>();
    private volatile CountDownLatch subagentHeld = new CountDownLatch(1);
    private final List<String> slotTenants = new ArrayList<>();
    private final List<Observer> observers = new CopyOnWriteArrayList<>();
    private final AtomicInteger caseSlot = new AtomicInteger();
    private final List<String> refusals = new ArrayList<>();
    private volatile CountDownLatch subagentAborted = new CountDownLatch(1);
    private volatile boolean subagentAbortExpected;

    @TempDir
    private Path temporary;
    private String tenant;
    private ServletWebServerApplicationContext spring;
    private HttpServer model;
    private ExecutorService modelThreads;
    private volatile Path harnessLog;
    private volatile Process harness;
    private volatile JdbcTemplate jdbc;
    private HostedSessionRelayForwardingProxy storeProxy;
    private HostedSessionRelayForwardingProxy publicProxy;
    private int port;
    private int harnessPort;
    private int brokerPort;
    private Path casesRoot;

    @RegisterExtension
    final AfterTestExecutionCallback harnessLogOnFailure = context -> {
        Path log = harnessLog;
        if (context.getExecutionException().isPresent() && log != null
                && Files.exists(log)) {
            String text = Files.readString(log);
            System.out.println("--- harness.log (tail) ---\n"
                    + text.substring(Math.max(0, text.length() - 20_000)));
        }
    };

    // 【補足】各テスト後の後片付け: ストリーム観測クライアント停止 → 保留解除 → Harness 強制終了 →
    // テスト用トリガー・テーブル削除 → プロキシ停止 → Spring 停止 → 模擬モデル停止。
    @AfterEach
    void tearDown() {
        observers.forEach(observer -> observer.client.shutdownNow());
        CountDownLatch hold = subagentHold.getAndSet(null);
        if (hold != null) {
            hold.countDown();
        }
        if (harness != null) {
            harness.destroyForcibly();
            try {
                harness.waitFor(20, TimeUnit.SECONDS);
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
            }
        }
        if (jdbc != null && spring != null && spring.isActive()) {
            dropRefusals();
            jdbc.execute("DROP TABLE IF EXISTS fg10c_fire");
        }
        if (storeProxy != null) {
            storeProxy.close();
        }
        if (publicProxy != null) {
            publicProxy.close();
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

    // 【補足】各 @Test は 1 つの letter（ゲート群）を表し、runLetter() でその letter の全ケースを順に実行する。
    // ケースは同じサーバー・Harness 上で、ケースごとに別テナントを使って独立させている。
    @Test
    @Timeout(600)
    void fg10bLostRepliesNeverRunAWorkflowTwiceOnMySql() throws Exception {
        runLetter("fg10b", List.of("dispatch-reply", "child-message-reply",
                "result-reply"));
    }

    @Test
    @Timeout(600)
    void fg10fNotificationsAndStreamsDeliverOnceOnMySql() throws Exception {
        runLetter("fg10f", List.of("notification-reply",
                "child-stream-resume"));
    }

    @Test
    @Timeout(600)
    void fg10cRefusedRelayCommitsNeverAdvanceAWorkflowOnMySql()
            throws Exception {
        runLetter("fg10c", List.of("result-revision-refused",
                "notification-refused"));
    }

    @Test
    @Timeout(600)
    void fg10eCancelledWorkflowsLeaveNothingRunningOnMySql()
            throws Exception {
        runLetter("fg10e", List.of("cancel-subagent-in-flight",
                "cancel-reply-lost", "cancel-after-settlement"));
    }

    @Test
    @Timeout(600)
    void fg10dKilledWorkflowsSettleBlockedAndNeverRunAgainOnMySql()
            throws Exception {
        runLetter("fg10d", List.of("kill-mid-workflow-subagents-in-flight",
                "kill-after-last-subagent-before-settlement"));
    }

    // ---------------------------------------------------------- letters
    // 個別の検証ケース

    // 【補足】letter の全ケースを実行する。-Dqwen.<letter>.case=<ケース名> で 1 ケースに絞れる。
    // boot() で環境を 1 度だけ起動し、ケースごとに模擬モデルの観測値をリセットしてからケース本体を呼ぶ。
    private void runLetter(String letter, List<String> caseNames)
            throws Exception {
        String selected = System.getProperty("qwen." + letter + ".case");
        if (selected != null) {
            assertThat(caseNames).as("unknown case " + selected)
                    .contains(selected);
            caseNames = List.of(selected);
        }
        boot(letter, caseNames.size());
        for (String name : caseNames) {
            subagentCalls.set(0);
            wakeRounds.set(0);
            subagentHold.set(null);
            subagentHeld = new CountDownLatch(1);
            subagentAborted = new CountDownLatch(1);
            subagentAbortExpected = false;
            switch (name) {
                case "dispatch-reply" -> dispatchReply();
                case "child-message-reply" -> childMessageReply();
                case "result-reply" -> resultReply();
                case "notification-reply" -> notificationReply();
                case "child-stream-resume" -> childStreamResume();
                case "result-revision-refused" -> refusedAfterChild(
                        "result-revision-refused", "UPDATE",
                        "NEW.domain = 'child_run' AND NEW.revision = 4");
                case "notification-refused" -> refusedAfterChild(
                        "notification-refused", "INSERT",
                        "NEW.domain = 'child_acceptance'");
                case "cancel-subagent-in-flight" -> cancelInFlight(false);
                case "cancel-reply-lost" -> cancelInFlight(true);
                case "cancel-after-settlement" -> cancelAfterSettlement();
                case "kill-mid-workflow-subagents-in-flight" ->
                        killMidWorkflow(false);
                case "kill-after-last-subagent-before-settlement" ->
                        killMidWorkflow(true);
                default -> throw new IllegalArgumentException(
                        "unknown case " + letter + "/" + name);
            }
        }
    }

    // --------------------------------------------------- case: FG10b-1
    // 検証ケース FG10b-1

    /** The relay's dispatch revision lands but its reply is held past
     * the relay's request timeout, so the relay re-drives the step under a
     * fresh operation while the first is still in flight: both resolve
     * through the same revision, the child Session is created once and
     *
     * リレーのディスパッチリビジョンを記録し、その応答をリレーの要求タイムアウト後まで保留する。
     * 最初の要求が処理中のまま、リレーは新たな操作で同じ段階をやり直す。両方が同じリビジョンに解決さ
     * れ、子セッションの作成もスクリプトの実行も 1 回だけとなる。
     * the script runs once. */
    private void dispatchReply() throws Exception {
        // 【補足】matchChildRunCommit(2): child_run レコードのリビジョン 2（ディスパッチ）のコミット要求を対象に、
        // 1 件目の応答をプロキシで保留する。DB には書き込まれるが、リレーには応答が返らない状況を作る。
        storeProxy.arm(HostedSessionRelayForwardingProxy.Rule.hold(
                matchChildRunCommit(2), "dispatch-hold", 1));
        String lead = launch("dispatch");
        holdPastRelayTimeout(lead, "dispatch-hold");
        awaitConsumed(lead);
        assertOneWorkflowInstance(lead);
    }

    // --------------------------------------------------- case: FG10b-2
    // 検証ケース FG10b-2

    /** The child Turn's own journal commit lands and its reply is lost:
     * the retry replays it, so the child Turn completes once and the
     *
     * 子ターン自身のジャーナルコミットは成立するが応答を失う。再試行はそのコミットを再生し、
     * 子ターンは 1 回だけ完了する。リーダーに通知されるのはスクリプトが返した答えである。
     * script's answer is the one the lead is notified with. */
    private void childMessageReply() throws Exception {
        AtomicReference<String> lead = new AtomicReference<>();
        AtomicInteger seen = new AtomicInteger();
        storeProxy.arm(HostedSessionRelayForwardingProxy.Rule.drop(
                (method, path, body) -> lead.get() != null
                        && "POST".equals(method)
                        && path.contains("/transactions:commit")
                        && !path.contains("/sessions/" + lead.get() + "/")
                        && body.contains("\"operation\":\"commitMessage\"")
                        && seen.incrementAndGet() == 1,
                "child-message-reply-loss"));
        lead.set(launch("childmessage"));
        awaitConsumed(lead.get());
        assertThat(countOps(storeProxy, "dropped child-message-reply-loss"))
                .isEqualTo(1);
        String child = onlyChildSession(lead.get());
        assertThat(countOps(storeProxy, "dropped child-message-reply-loss",
                "/sessions/" + child + "/"))
                .as("the dropped reply was the child Session's").isEqualTo(1);
        assertOneWorkflowInstance(lead.get());
    }

    // --------------------------------------------------- case: FG10b-3
    // 検証ケース FG10b-3

    /** The result revision lands but its reply is held past the relay's
     * request timeout, so the relay re-drives `commit_result`: the record
     *
     * 結果リビジョンを記録し、その応答をリレーの要求タイムアウト後まで保留する。リレーが
     * commit_result をやり直しても、レコードの確定とリーダーへの通知は各 1 回だけとなる。
     * settles once and the lead is notified once. */
    private void resultReply() throws Exception {
        storeProxy.arm(HostedSessionRelayForwardingProxy.Rule.hold(
                matchChildRunCommit(4), "result-hold", 1));
        String lead = launch("result");
        holdPastRelayTimeout(lead, "result-hold");
        awaitConsumed(lead);
        assertOneWorkflowInstance(lead);
    }

    // --------------------------------------------------- case: FG10f-1
    // 検証ケース FG10f-1

    /** The commit that lands the notification input is held past the
     * relay's request timeout, so the relay re-drives the acceptance: the
     *
     * 通知入力を登録するコミットをリレーの要求タイムアウト後まで保留すると、リレーは受理処理を
     * やり直す。リーダーに残る通知は 1 件で、1 回の起床ラウンドで読み取る。
     * lead holds one notification and reads it in one wake round. */
    private void notificationReply() throws Exception {
        // The first acceptance commit is the notification's; the second,
        // after the wake Turn read it, is its consumption.
        // 最初の受理コミットは通知そのものを記録する。起床したターンが通知を読んだ後、2 番目のコミットで
        // 消費を記録する。
        storeProxy.arm(HostedSessionRelayForwardingProxy.Rule.hold(
                matchCommit("acceptChildResult"), "notification-hold", 1));
        String lead = launch("notification");
        holdPastRelayTimeout(lead, "notification-hold");
        awaitConsumed(lead);
        assertOneWorkflowInstance(lead);
    }

    // --------------------------------------------------- case: FG10f-2
    // 検証ケース FG10f-2

    /**
     * The workflow child's public and WebShell streams are cut while its
     * `agent()` request is held, so the subagent's answer, the Turn's
     * output and its terminal all commit while both clients are gone.
     * Each resumes from its own cursor only after JDBC proves events
     * beyond it, and each client's whole view must be the ledger exactly.
     *
     * ワークフローの子が agent() 要求を保留している間に公開ストリームと WebShell ストリームを切断
     * する。両方のクライアントが不在の間に、サブエージェントの回答、ターンの出力、終端イベントが
     * すべてコミットされる。各クライアントは自身のカーソルより後のイベントを JDBC で確認してから、
     * そのカーソルを使って再開する。それぞれが観測した全内容は台帳と正確に一致する必要がある。
     */
    private void childStreamResume() throws Exception {
        // 【補足】手順:
        // 1. サブエージェント応答を保留した状態で起動し、子 Session に公開／WebShell の 2 本のストリームを接続。
        // 2. 両方が台帳（ma_public_event）に追いついたら接続を切断（abort）。
        // 3. 保留を解除して処理を最後まで進め、切断中にイベントがコミットされたことを確認。
        // 4. 各ストリームを最後に受け取った sequence から再接続し、切断前後を連結した内容が台帳と完全一致し、
        //    終端（terminal）イベントが 1 回だけ現れることを確認する。
        CountDownLatch hold = new CountDownLatch(1);
        subagentHold.set(hold);
        String lead;
        String child;
        Observer publicCut;
        Observer webShellCut;
        try {
            lead = launch("childstream");
            assertThat(subagentHeld.await(90, TimeUnit.SECONDS))
                    .as("the subagent request reached the model").isTrue();
            child = onlyChildSession(lead);
            publicCut = new Observer("public", child, 0);
            webShellCut = new Observer("webshell", child, 0);
            publicCut.awaitCaughtUp(child);
            webShellCut.awaitCaughtUp(child);
            publicCut.abort();
            webShellCut.abort();
        } finally {
            hold.countDown();
            subagentHold.set(null);
        }
        awaitConsumed(lead);
        String turn = onlyTurn(child);
        awaitTerminal(child, turn);
        assertThat(ledger(child)).as("events committed beyond the cut")
                .hasSizeGreaterThan(publicCut.frames.size());
        Observer publicResumed = new Observer("public", child,
                publicCut.lastSequence());
        Observer webShellResumed = new Observer("webshell", child,
                webShellCut.lastSequence());
        List<JsonNode> publicView = publicResumed.continueFrom(publicCut,
                child);
        List<JsonNode> webShellView = webShellResumed.continueFrom(
                webShellCut, child);
        assertThat(terminalTurns(publicView)).containsExactly(turn);
        assertThat(terminalTurns(webShellView)).containsExactly(turn);
        assertOneWorkflowInstance(lead);
    }

    // ------------------------------------------------ cases: FG10c-1, -2
    // 検証ケース FG10c-1、FG10c-2

    /**
     * One relay write on the lead is refused after the child Turn
     * completed — the result revision (`result-revision-refused`) or the
     * acceptance that lands the notification (`notification-refused`). The
     * subagent is held until the lead's own Turn settled, so the refusal
     * meets an idle lead (a Turn still open there would keep its
     * workspace with the dead owner across the restart) and lands after
     * the child's run, never across it (that is FG10d's ground).
     * The refused commit stays unsettled rather than latching (#14570):
     * each settle that finds the revision absent retries it, so the fire
     * count is a multiple of the bounded retry, not exactly one batch.
     *
     * 子ターン完了後、リーダーに対するリレーの書き込みを 1 種類拒否する。対象は結果リビジョン
     * （result-revision-refused）または通知を登録する受理（notification-refused）である。
     * リーダー自身のターンが確定するまでサブエージェントを待たせるので、リーダーはアイドル時に拒否を
     * 受ける。ターンが開いたままなら再起動をまたいで古い所有者がワークスペースを保持してしまう。
     * 拒否は子の実行後に起き、実行中の障害は FG10d が扱う。拒否されたコミットはラッチせず未確定の
     * まま残る（#14570）。確定処理はリビジョンがなければその都度再試行するので、拒否回数は上限付き再
     * 試行 1 組の整数倍となる。
     */
    private void refusedAfterChild(String name, String event,
            String condition) throws Exception {
        // 【補足】手順: サブエージェントを保留 → リーダーの Turn 確定を待つ → トリガーで書き込み拒否を仕掛ける →
        // 保留解除 → 拒否が再試行上限回数以上発火するのを待つ → レコードが進んでいない（通知なし・起床なし）ことを確認 →
        // トリガー削除 → Harness 再起動 → 最終的に 1 回だけ実行・確定・消費されることを確認。
        CountDownLatch hold = new CountDownLatch(1);
        subagentHold.set(hold);
        String lead;
        try {
            lead = launch(name.replace("-", ""));
            assertThat(subagentHeld.await(90, TimeUnit.SECONDS))
                    .as("the subagent request reached the model").isTrue();
            awaitLeadSettled(lead);
            refuse(name, event, "NEW.session_id = '" + lead + "' AND "
                    + condition);
        } finally {
            hold.countDown();
            subagentHold.set(null);
        }
        awaitRefusals(name);
        String child = onlyChildSession(lead);
        assertThat(turnStatus(child, onlyTurn(child)))
                .as("the child's run completed before the refusal")
                .isEqualTo("COMPLETED");
        // Unsettled, not advanced: nothing delivered, nothing woken.
        // 未確定のまま進行していないことを確認する。配送も起床も起きていない。
        JsonNode record = childRun(lead);
        if ("result-revision-refused".equals(name)) {
            assertThat(childRunRevision(lead)).isEqualTo(3L);
            assertThat(record.path("run").path("state").asText())
                    .isEqualTo("running");
        } else {
            assertThat(record.path("run").path("state").asText())
                    .isEqualTo("settled");
            assertThat(record.path("run").path("delivery").path("state")
                    .asText()).isNotEqualTo("consumed");
        }
        assertThat(notifications(lead)).isEmpty();
        assertThat(wakeRounds.get()).isZero();
        assertThat(childResultRows())
                .noneMatch(row -> row.contains("/accepted/"));
        dropRefusals();
        restartHarness(lead);
        awaitConsumed(lead);
        assertOneWorkflowInstance(lead);
        assertThat(fired(name)).isGreaterThanOrEqualTo(STORE_ATTEMPTS);
    }

    // ------------------------------------------------ cases: FG10d-1, -2
    // 検証ケース FG10d-1、FG10d-2

    /**
     * The packaged Harness is SIGKILLed under an attached workflow run —
     * with its `agent()` request in flight at the model, or (`afterWork`)
     * with the run's work done and the child Turn's settlement swallowed
     * at the store before it ever left the wire — and a cold one starts.
     * The run's in-process work died with the generation and no witness
     * of it survives, so the recovery must neither re-run the script nor
     * settle the Turn as if its outcome had been observed (#14387): the
     * Turn parks marked and unsettled, the restarted Harness refuses the
     * child's load, and the relay settles the record `recovery_blocked`
     * over `outcome_unknown`, classifies its ledger `unknown` and tells
     * the lead once, honestly.
     *
     * ワークフロー実行が接続済みの状態で配布版 Harness を SIGKILL し、コールド起動する。
     * 停止時点はモデルが agent() の要求を処理している間、または afterWork の場合は作業が済んで子
     * ターンの確定要求がストアに届かず失われた時点である。プロセス内の作業はその世代とともに消え、
     * 何が起きたかを示す証拠も残らない。復旧時にスクリプトを再実行したり、結果を観測したかのように
     * ターンを確定したりしてはならない（#14387）。ターンはマーク付きで未確定のまま保留され、
     * 再起動した Harness は子の読み込みを拒否する。リレーは outcome_unknown を根拠にレコードを
     * recovery_blocked で確定し、台帳を unknown に分類して、この状態をリーダーに 1 回通知する。
     */
    private void killMidWorkflow(boolean afterWork) throws Exception {
        // 【補足】手順:
        // 1. サブエージェント応答を保留して起動し、子 Turn が running_attached（Harness に接続して実行中）になるまで待つ。
        // 2. afterWork=true: 子 Turn の確定コミットをプロキシで握りつぶし（swallow）、保留を解除して作業だけ終わらせる。
        //    afterWork=false: サブエージェント要求が保留中のまま（切断は想定内として扱う）。
        // 3. Harness を SIGKILL し、何も Turn を確定していない（RUNNING のまま）ことを確認してコールド起動する。
        // 4. レコードが recovery_blocked / outcome_unknown で確定し、再実行も二重通知も無いことを確認する。
        CountDownLatch hold = new CountDownLatch(1);
        subagentHold.set(hold);
        String lead;
        String child;
        String turn;
        try {
            lead = launch(afterWork ? "killsettle" : "killflight");
            assertThat(subagentHeld.await(90, TimeUnit.SECONDS))
                    .as("the subagent request reached the model").isTrue();
            awaitLeadSettled(lead);
            child = onlyChildSession(lead);
            turn = onlyTurn(child);
            waiting().atMost(Duration.ofSeconds(60))
                    .pollInterval(Duration.ofMillis(250)).untilAsserted(() ->
                            assertThat(childRun(lead).path("run")
                                    .path("execution").asText())
                                    .as("the run is attached")
                                    .isEqualTo("running_attached"));
            if (afterWork) {
                storeProxy.arm(HostedSessionRelayForwardingProxy.Rule.swallow(
                        matchSettleTurn(child), "settle-swallow"));
                hold.countDown();
                waiting().atMost(Duration.ofSeconds(60))
                        .pollInterval(Duration.ofMillis(100))
                        .untilAsserted(() -> {
                            assertNoModelFailure();
                            assertThat(countOps(storeProxy,
                                    "swallowing settle-swallow"))
                                    .isEqualTo(1);
                        });
                assertThat(childMessagesMentioning(child, SUB_ANSWER))
                        .as("the run's work landed; only its settlement"
                                + " is missing").isEqualTo(1);
            } else {
                subagentAbortExpected = true;
            }
            killHarness();
            if (afterWork) {
                storeProxy.release("settle-swallow");
            } else {
                assertThat(subagentAborted.await(30, TimeUnit.SECONDS))
                        .as("the kill took the in-flight subagent request")
                        .isTrue();
            }
        } finally {
            hold.countDown();
            subagentHold.set(null);
        }
        assertThat(turnStatus(child, turn)).as("nothing settled the Turn")
                .isEqualTo("RUNNING");
        startHarness();
        awaitRecoveryBlocked(lead, child, turn);
        // Give a re-drive, a stray settlement or a second notification the
        // chance to land before proving none did.
        // 処理のやり直し、意図しない確定、2 件目の通知があれば反映されるだけの時間を置いてから、
        // いずれもないことを確認する。
        waiting().pollDelay(Duration.ofSeconds(5))
                .atMost(Duration.ofSeconds(10)).until(() -> true);
        assertNoModelFailure();
        // Never re-executed: the script's one `agent()` dispatch, and the
        // child journal holds no more answers than the killed run left.
        // 再実行がないことは、スクリプトの agent() ディスパッチが 1 回で、子のジャーナルに強制終了時点
        // より多くの回答がないことから確認する。
        assertThat(subagentCalls.get()).as("agent() dispatches").isEqualTo(1);
        assertThat(childMessagesMentioning(child, SUB_ANSWER))
                .isEqualTo(afterWork ? 1 : 0);
        assertThat(jdbc.queryForMap("SELECT status, error_code FROM ma_turn"
                + " WHERE tenant_id = ? AND session_id = ? AND turn_id = ?",
                tenant, child, turn))
                .as("parked, marked, never settled")
                .containsEntry("status", "RUNNING")
                .containsEntry("error_code",
                        AgentStateStore.WORKFLOW_RECOVERY_BLOCKED);
        assertThat(Files.readAllLines(harnessLog)).as("the cold load refused")
                .anyMatch(line -> line.contains("sessionId=" + child)
                        && line.contains("code=hosted_turn_recovery_required"));
        if (afterWork) {
            String swallowed = storeProxy.operations().stream()
                    .filter(line -> line.startsWith(
                            "PROXY swallowing settle-swallow "))
                    .map(line -> line.substring(line.indexOf(" cmd=") + 5))
                    .findFirst().orElseThrow();
            assertThat(storeProxy.operations()).as("the settlement never"
                    + " reached the store").noneMatch(line -> line.startsWith(
                            "PROXY passthru ") && line.contains(" cmd="
                                    + swallowed + " "));
        }
        // The cold load closes the child journal's Turn as interrupted
        // before refusing; nothing ever records it completed.
        // コールド起動後の読み込みは拒否する前に、子のジャーナル内のターンを中断として閉じる。
        // 完了したという記録は残らない。
        assertThat(jdbc.queryForList("SELECT CAST(inline_bytes AS CHAR) FROM"
                + " ma_resource WHERE tenant_id = ? AND session_id = ? AND"
                + " kind = 'managed-turn-result'", String.class, tenant, child))
                .as("the child journal's Turn results")
                .noneMatch(body -> body.contains("\"state\":\"completed\""));
        JsonNode record = childRun(lead);
        assertThat(record.path("childSessionId").asText()).isEqualTo(child);
        assertThat(record.path("run").path("state").asText())
                .isEqualTo("recovery_blocked");
        assertThat(record.path("run").path("execution").asText())
                .isEqualTo("outcome_unknown");
        assertThat(record.path("run").path("reason").asText())
                .isEqualTo("runtime_lost");
        assertThat(record.path("stopReason").isNull()).isTrue();
        assertThat(record.path("resultRef").isNull()).isTrue();
        assertThat(record.path("run").path("definition")
                .path("definitionDigest").asText())
                .as("the pin is never re-resolved").isEqualTo(sha256(SCRIPT));
        assertThat(childResultRows()).as("nothing was delivered")
                .containsExactly("unknown/pending/pending");
        assertThat(jdbc.queryForList("SELECT state FROM ma_operation WHERE"
                + " tenant_id = ? AND session_id = ? AND operation_kind ="
                + " 'CHILD_SESSION_START'", String.class, tenant, lead))
                .containsExactly("unknown");
        List<String> told = notifications(lead);
        assertThat(told).as("one blocked line").hasSize(1);
        assertThat(told.get(0)).contains("<status>blocked</status>")
                .contains("<result>\\nWorkflow child run recovery blocked"
                        + " (outcome unknown).")
                .doesNotContain("running");
        assertThat(wakeRounds.get()).as("one wake reads it").isEqualTo(1);
        assertThat(operations(lead, "CHILD_SESSION_START")).isEqualTo(1);
    }

    /** The coordinator parked the killed Turn and the relay settled its
     *
     * コーディネーターは強制終了されたターンを保留し、リレーはそのマークを根拠にレコードを確定した。
     * record from the mark. */
    private void awaitRecoveryBlocked(String lead, String child,
            String turn) {
        waiting().atMost(Duration.ofSeconds(150))
                .pollInterval(Duration.ofMillis(500)).untilAsserted(() -> {
                    assertNoModelFailure();
                    assertThat(jdbc.queryForObject("SELECT error_code FROM"
                            + " ma_turn WHERE tenant_id = ? AND session_id = ?"
                            + " AND turn_id = ?", String.class, tenant, child,
                            turn)).isEqualTo(
                                    AgentStateStore.WORKFLOW_RECOVERY_BLOCKED);
                    assertThat(childRun(lead).path("run").path("state")
                            .asText()).isEqualTo("recovery_blocked");
                    assertThat(childResultRows()).isNotEmpty();
                    assertThat(wakeRounds.get()).isEqualTo(1);
                });
    }

    /** A POST of the child Turn's settlement commit. （子ターンの確定コミットを送る POST。） */
    private static HostedSessionRelayForwardingProxy.Matcher matchSettleTurn(
            String child) {
        return (method, path, body) -> "POST".equals(method)
                && path.contains("/sessions/" + child + "/transactions:commit")
                && body.contains("\"operation\":\"settleTurn\"");
    }

    private static String sha256(String text) throws Exception {
        return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
                .digest(text.getBytes(StandardCharsets.UTF_8)));
    }

    // ------------------------------------------------ cases: FG10e-1, -2
    // 検証ケース FG10e-1、FG10e-2

    /** The workflow task is cancelled while its `agent()` request is held;
     * with {@code replyLost} the cancel's reply is dropped after it
     *
     * agent() 要求が保留されている間にワークフロータスクをキャンセルする。replyLost の場合は、
     * キャンセルをコミットした後に応答を失い、クライアントが同じキャンセルを再送する。
     * committed and the client re-issues the same cancel. */
    private void cancelInFlight(boolean replyLost) throws Exception {
        // 【補足】replyLost=true の場合: 公開 API 用プロキシでキャンセル要求の応答を破棄し（クライアントは IOException）、
        // 同じ Idempotency-Key で再送する。再送の応答は replayed=true（既にコミット済みのキャンセルの再生）になるはず。
        // いずれの場合も、キャンセル後に子 Turn が CANCELLED、レコードが cancelled になり、通知・起床が無いことを確認する。
        CountDownLatch hold = new CountDownLatch(1);
        subagentHold.set(hold);
        String lead;
        String child;
        String taskId;
        String key;
        try {
            lead = launch(replyLost ? "cancelreply" : "cancelflight");
            assertThat(subagentHeld.await(90, TimeUnit.SECONDS))
                    .as("the subagent request reached the model").isTrue();
            child = onlyChildSession(lead);
            taskId = taskIdOf(lead);
            key = "fg10e-cancel-" + taskId;
            subagentAbortExpected = true;
            if (replyLost) {
                String path = cancelPath(lead, taskId);
                publicProxy.arm(HostedSessionRelayForwardingProxy.Rule.drop(
                        (method, requested, body) -> "POST".equals(method)
                                && requested.equals(path),
                        "cancel-reply-loss"));
                String base = publicProxy.baseUrl();
                boolean lost = false;
                try {
                    request(base, "POST", path, Map.of(), key, 202);
                } catch (IOException dropped) {
                    lost = true;
                }
                assertThat(lost).as("the cancel's reply was lost").isTrue();
                assertThat(countOps(publicProxy, "dropped cancel-reply-loss"))
                        .isEqualTo(1);
            }
            JsonNode admission = request("POST", cancelPath(lead, taskId),
                    Map.of(), key, 202);
            assertThat(admission.path("task_id").asText()).isEqualTo(taskId);
            assertThat(admission.path("replayed").asBoolean())
                    .as("the re-issued cancel answers the committed one")
                    .isEqualTo(replyLost);
            awaitCancelled(lead, child);
            // The run settling cancelled is not the subagent stopping: the
            // sandbox's abort race settles the run with its dispatch still
            // in flight. Only the request failing while still held proves
            // the stop reached the subagent itself.
            // 実行がキャンセル済みで確定しても、それだけではサブエージェントの停止を示さない。
            // サンドボックスでは中断との競合により、ディスパッチ中に実行が確定する。保留中の要求そのものが
            // 失敗して初めて、中断がサブエージェントまで届いたと分かる。
            assertThat(subagentAborted.await(60, TimeUnit.SECONDS))
                    .as("the cancel aborted the held subagent request")
                    .isTrue();
        } finally {
            hold.countDown();
            subagentHold.set(null);
        }
        // Give a re-dispatch or a stray answer the chance to land before
        // proving neither did.
        // 再ディスパッチや遅れて届いた回答を観測できる時間を置いてから、どちらもないことを確認する。
        waiting().pollDelay(Duration.ofSeconds(3))
                .atMost(Duration.ofSeconds(10)).until(() -> true);
        assertNoModelFailure();
        assertThat(operations(lead, "TASK_CANCEL")).isEqualTo(1);
        // A task cancel keeps its idempotency key on its admission row.
        // タスクのキャンセルに使った冪等性キーは、その受付行に保持される。
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_operation"
                + " WHERE tenant_id = ? AND operation_kind = 'TASK_CANCEL'"
                + " AND idempotency_key = ?", Integer.class, tenant, key))
                .as("one admission under the key").isEqualTo(1);
        JsonNode record = childRun(lead);
        assertThat(record.path("run").path("state").asText())
                .isEqualTo("cancelled");
        assertThat(record.path("stopReason").asText())
                .isEqualTo("stop_requested");
        assertThat(turnStatus(child, onlyTurn(child))).isEqualTo("CANCELLED");
        assertThat(subagentCalls.get()).as("agent() dispatches").isEqualTo(1);
        assertThat(childMessagesMentioning(child, SUB_ANSWER))
                .as("the held answer never reached the cancelled run")
                .isZero();
        assertThat(notifications(lead)).isEmpty();
        assertThat(wakeRounds.get()).isZero();
        assertThat(childResultRows())
                .noneMatch(row -> row.contains("/accepted/"));
        assertThat(request("GET", "/v1/agents/sessions/" + lead + "/tasks/"
                + taskId, null, null, 200).path("state").asText())
                .isEqualTo("cancelled");
    }

    // --------------------------------------------------- case: FG10e-3
    // 検証ケース FG10e-3

    /** A cancel of a workflow task whose run completed and was consumed
     *
     * ワークフローの実行が完了し、その結果が消費された後のタスクキャンセルは拒否され、状態は変化
     * しない。
     * is refused and changes nothing. */
    private void cancelAfterSettlement() throws Exception {
        String lead = launch("cancelsettled");
        awaitConsumed(lead);
        long revision = childRunRevision(lead);
        String taskId = taskIdOf(lead);
        JsonNode refused = request("POST", cancelPath(lead, taskId),
                Map.of(), "fg10e-cancel-late-" + taskId, 409);
        assertThat(refused.path("error").path("code").asText())
                .isEqualTo("task_action_unavailable");
        assertThat(operations(lead, "TASK_CANCEL")).isZero();
        assertThat(childRunRevision(lead)).isEqualTo(revision);
        assertOneWorkflowInstance(lead);
    }

    // --------------------------------------------------- choreography
    // テストの実行順序

    /** A fresh tenant and team lead whose first model round calls
     *
     * 新しいテナントとチームリーダーを用意する。リーダーは最初のモデルラウンドで SCRIPT を使って
     * workflow を呼ぶ。
     * `workflow` with {@link #SCRIPT}. */
    // 【補足】ケースごとに次のスロット（テナント + Workspace）を割り当て、Workspace 行を投入してリーダーを作成する。
    // マーカー "FG10_LEAD_<ケース>" が模擬モデルのリーダー判定に使われる。
    private String launch(String caseKey) throws Exception {
        int slot = caseSlot.getAndIncrement();
        tenant = slotTenants.get(slot);
        seedWorkspace(slot);
        return createLead(slot, "FG10_LEAD_" + caseKey.toUpperCase());
    }

    /**
     * The held commit already landed upstream; the relay's call carrying
     * it times out and the relay defers the step, spending one more
     * attempt on its creation row, before the hold is released. The count
     * is cumulative over the whole creation — an earlier step, such as a
     * bind that met a binding not yet visible, may have deferred already
     * — so the witness is one attempt beyond the count read as this hold
     * began (FG9's `partialTimeout` baseline). While the call is held the
     * relay's one scan thread is blocked in it, so nothing else of this
     * row can spend that attempt.
     *
     * 保留したコミットはすでに上流で成立している。保留を解除する前にリレー側の呼び出しがタイムアウト
     * し、リレーは処理を延期して作成行の試行回数を 1 回増やす。回数は作成処理全体の累計で、
     * まだ見えない関連付けに対する bind など、以前の段階ですでに延期された可能性がある。そのため、
     * この保留を始めたときに読んだ回数から 1 増えたことを確認する（FG9 の partialTimeout の基準）。
     * 保留中はリレーの唯一の走査スレッドがこの呼び出しで待つため、この行の別の処理が試行回数を増やす
     * ことはない。
     */
    private void holdPastRelayTimeout(String lead, String rule) {
        waiting().atMost(Duration.ofSeconds(90))
                .pollInterval(Duration.ofMillis(50)).untilAsserted(() -> {
                    assertNoModelFailure();
                    assertThat(countOps(storeProxy, "holding " + rule))
                            .isEqualTo(1);
                });
        int baseline = creationAttempts(lead);
        waiting().atMost(Duration.ofSeconds(60))
                .pollInterval(Duration.ofMillis(250)).untilAsserted(() ->
                        assertThat(creationAttempts(lead))
                                .as("the relay timed out on the held call"
                                        + " and deferred it")
                                .isGreaterThan(baseline));
        storeProxy.release(rule);
        assertThat(countOps(storeProxy, "holding " + rule)).isEqualTo(1);
    }

    /** The attempts the relay spent on the lead's child creation. （リーダーの子を作成する際にリレーが費やした試行回数。） */
    private int creationAttempts(String lead) {
        Integer attempts = jdbc.queryForObject(
                "SELECT MAX(attempt_count) FROM ma_operation WHERE"
                        + " tenant_id = ? AND session_id = ? AND"
                        + " operation_kind = 'CHILD_SESSION_START'",
                Integer.class, tenant, lead);
        return attempts == null ? 0 : attempts;
    }

    /** Wait for the lead's consuming revision and the relay ledger's
     * matching terminal state. Classification can precede consumption;
     *
     * リーダーが結果を消費したリビジョンと、それに対応するリレー台帳の終端状態を待つ。
     * 消費より先に分類されることがあるが、消費リビジョンのコミットで台帳への反映も修正される。
     * the consuming revision corrects that mirror in its own commit. */
    private void awaitConsumed(String lead) {
        waiting().atMost(Duration.ofSeconds(150))
                .pollInterval(Duration.ofSeconds(1)).untilAsserted(() -> {
                    assertNoModelFailure();
                    assertNoFailedTurn(lead);
                    JsonNode record = childRun(lead);
                    assertThat(record.path("run").path("state").asText())
                            .isEqualTo("settled");
                    assertThat(record.path("run").path("delivery")
                            .path("state").asText()).isEqualTo("consumed");
                    assertThat(childResultRows())
                            .containsExactly("delivered/accepted/consumed");
                });
    }

    /** The relay ledger's result-delivery rows of the case tenant. （このケースのテナントに対応するリレー台帳の結果配送行。） */
    private List<String> childResultRows() {
        return jdbc.queryForList(
                "SELECT CONCAT(transport_state, '/', reception_state, '/',"
                        + " consumption_state) FROM ma_delivery WHERE"
                        + " tenant_id = ? AND delivery_kind = 'CHILD_RESULT'",
                String.class, tenant);
    }

    /**
     * At most one workflow instance per launch, and one notification:
     * one child Session, one creation operation, one `agent()` dispatch,
     * the record walked once to `settled`/`completed`/`consumed` as a
     * `workflow` run, each of its revisions committed once (a lost reply
     * replays the same command, never a new one), one result-delivery
     * row, one notification input carrying the script's return, and one
     * wake round that read it.
     *
     * 起動 1 回あたりのワークフローは最大 1 インスタンス、通知は 1 件である。子セッション、
     * 作成操作、agent() ディスパッチは各 1 件で、workflow としてレコードが settled／completed／
     * consumed まで 1 回だけ進む。各リビジョンのコミットも 1 回で、応答を失えば同じコマンドを再生
     * する。結果配送行とスクリプトの戻り値を含む通知入力は各 1 件、通知を読む起床ラウンドも 1
     * 回である。
     */
    private void assertOneWorkflowInstance(String lead) {
        String child = onlyChildSession(lead);
        assertThat(operations(lead, "CHILD_SESSION_START")).isEqualTo(1);
        assertThat(subagentCalls.get()).as("agent() dispatches")
                .isEqualTo(1);
        JsonNode record = childRun(lead);
        assertThat(record.path("kind").asText()).isEqualTo("workflow");
        assertThat(record.path("stopReason").asText()).isEqualTo("completed");
        assertThat(record.path("childSessionId").asText()).isEqualTo(child);
        assertThat(childRunRevision(lead)).isEqualTo(6L);
        List<String> commands = childRunCommands(lead);
        assertThat(commands).as("each child_run revision committed once")
                .doesNotHaveDuplicates()
                .hasSize(5);
        assertThat(childResultRows())
                .containsExactly("delivered/accepted/consumed");
        List<String> notifications = notifications(lead);
        assertThat(notifications).hasSize(1);
        assertThat(notifications.get(0)).contains(RESULT)
                .contains("<status>completed</status>");
        assertThat(wakeRounds.get()).as("wake rounds that read it")
                .isEqualTo(1);
        assertThat(turnStatus(child, onlyTurn(child)))
                .isEqualTo("COMPLETED");
    }

    /** The lead's one `child_run` record body, as committed now. （現在コミット済みの、リーダーの唯一の child_run レコード本体。） */
    private JsonNode childRun(String lead) {
        List<String> bodies = jdbc.queryForList(
                "SELECT CAST(res.inline_bytes AS CHAR) FROM"
                        + " ma_session_record r JOIN ma_resource res ON"
                        + " res.tenant_id = r.tenant_id AND res.session_id = r.session_id"
                        + " AND res.resource_id = r.record_resource_id"
                        + " WHERE r.tenant_id = ? AND r.session_id = ?"
                        + " AND r.domain = 'child_run'",
                String.class, tenant, lead);
        assertThat(bodies).as("one child_run record on the lead").hasSize(1);
        return jsonBody(bodies.get(0));
    }

    private long childRunRevision(String lead) {
        return jdbc.queryForObject("SELECT revision FROM ma_session_record"
                + " WHERE tenant_id = ? AND session_id = ? AND"
                + " domain = 'child_run'", Long.class, tenant, lead);
    }

    /** The relay's `child_run` revision commands the store accepted on
     * the lead, in order — a held reply's commit landed too; a replayed
     *
     * ストアがリーダーに対して受理したリレーの child_run リビジョンコマンドを順番に返す。
     * 応答を保留してもコミットは成立しており、再生時も同じコマンドを指す。
     * commit names the same command. */
    private List<String> childRunCommands(String lead) {
        List<String> commands = new ArrayList<>();
        for (String line : storeProxy.operations()) {
            if ((line.startsWith("PROXY passthru ")
                    || line.startsWith("PROXY dropped ")
                    || line.startsWith("PROXY holding "))
                    && line.contains("/sessions/" + lead + "/")
                    && line.contains(" op=commitChildRunRecord ")
                    && line.contains(" status=2")) {
                Matcher command = COMMAND.matcher(line);
                assertThat(command.find()).as("the commit names its command:"
                        + " %s", line).isTrue();
                if (!commands.contains(command.group(1))) {
                    commands.add(command.group(1));
                }
            }
        }
        return commands;
    }

    /** The one Session the relay created for the lead's workflow. （リーダーのワークフローのためにリレーが作成した唯一のセッション。） */
    private String onlyChildSession(String lead) {
        AtomicReference<String> child = new AtomicReference<>();
        waiting().atMost(Duration.ofSeconds(60))
                .pollInterval(Duration.ofMillis(250)).untilAsserted(() -> {
                    List<String> sessions = jdbc.queryForList(
                            "SELECT CAST(session_id AS CHAR) FROM ma_session"
                                    + " WHERE tenant_id = ? AND"
                                    + " session_id <> ?",
                            String.class, tenant, lead);
                    assertThat(sessions).as("one child Session").hasSize(1);
                    child.set(sessions.get(0));
                });
        return child.get();
    }

    private int operations(String session, String kind) {
        return jdbc.queryForObject("SELECT COUNT(*) FROM ma_operation WHERE"
                + " tenant_id = ? AND session_id = ? AND operation_kind = ?",
                Integer.class, tenant, session, kind);
    }

    /** The notification inputs committed on the lead. （リーダー側にコミット済みの通知入力。） */
    private List<String> notifications(String lead) {
        return jdbc.queryForList("SELECT CAST(inline_bytes AS CHAR) FROM"
                + " ma_resource WHERE tenant_id = ? AND session_id = ? AND"
                + " kind = 'managed-input'", String.class, tenant, lead)
                .stream().filter(body -> body.contains("<task-notification>"))
                .collect(Collectors.toList());
    }

    private String onlyTurn(String session) {
        return jdbc.queryForObject(
                "SELECT CAST(turn_id AS CHAR) FROM ma_turn"
                        + " WHERE tenant_id = ? AND session_id = ?",
                String.class, tenant, session);
    }

    private String turnStatus(String session, String turn) {
        return jdbc.queryForObject("SELECT status FROM ma_turn WHERE"
                + " tenant_id = ? AND session_id = ? AND turn_id = ?",
                String.class, tenant, session, turn);
    }

    /** A POST commit of the lead's `child_run` record at `revision`.
     * リーダーの child_run レコードの指定リビジョン revision をコミットする POST。
     */
    private static HostedSessionRelayForwardingProxy.Matcher
            matchChildRunCommit(long revision) {
        return (method, path, body) -> "POST".equals(method)
                && path.contains("/transactions:commit")
                && body.contains("\"operation\":\"commitChildRunRecord\"")
                && body.matches("(?s).*\"commandId\":\"[^\"]+:"
                        + revision + "\".*");
    }

    /** A POST commit naming `operation`. （指定した操作 operation を持つ POST コミット。） */
    private static HostedSessionRelayForwardingProxy.Matcher matchCommit(
            String operation) {
        return (method, path, body) -> "POST".equals(method)
                && path.contains("/transactions:commit")
                && body.contains("\"operation\":\"" + operation + "\"");
    }

    private JsonNode jsonBody(String text) {
        try {
            return json.readTree(text);
        } catch (IOException failure) {
            throw new AssertionError(failure);
        }
    }

    // ---------------------------------------- refusals, restarts, cancels
    // 拒否、再起動、キャンセル

    /**
     * FG10c's fault source, the FG9b shape: a test-only trigger on the
     * journal's record table, scoped to the case tenant, the lead and one
     * record shape, refusing every matching write until the case drops it
     * (a fire-once arm would be healed by the store client's own bounded
     * retry). Each fire also lands in the MyISAM fg10c_fire table, which
     * survives the signalled rollback: Spring flattens the SQLException
     * into a 500, so the fire count is the attribution.
     *
     * FG10c の障害源は FG9b と同じ方式である。ジャーナルのレコードテーブルにテスト専用トリガーを
     * 設け、このケースのテナント、リーダー、特定の形のレコードに限定して、解除するまで該当する
     * 書き込みを毎回拒否する。1 回だけではストアクライアント自身の上限付き再試行で回復する。
     * 発火のたびに MyISAM の fg10c_fire にも記録し、通知されたロールバック後もその記録が残る。
     * Spring は SQLException を一律に 500 に変換するため、発火回数からこの障害による拒否だと判定
     * する。
     */
    private void refuse(String name, String event, String condition) {
        // 【補足】作成されるトリガーの例（擬似 SQL）:
        //   CREATE TRIGGER fg10c_xxx BEFORE UPDATE ON ma_session_record FOR EACH ROW BEGIN
        //     IF NEW.tenant_id = '<tenant>' AND <condition> THEN
        //       INSERT INTO fg10c_fire ...;  SIGNAL SQLSTATE '45000' ...;  -- 書き込みをエラーにする
        //     END IF; END
        // MyISAM はトランザクション非対応なので、SIGNAL によるロールバック後も fg10c_fire の記録が残る。
        jdbc.execute("CREATE TABLE IF NOT EXISTS fg10c_fire (case_name"
                + " VARCHAR(64) NOT NULL, fired_at TIMESTAMP(6) NOT NULL"
                + " DEFAULT CURRENT_TIMESTAMP(6)) ENGINE = MyISAM");
        String trigger = "fg10c_" + UUID.randomUUID().toString()
                .replace("-", "");
        refusals.add(trigger);
        jdbc.execute("CREATE TRIGGER " + trigger + " BEFORE " + event
                + " ON ma_session_record FOR EACH ROW BEGIN IF"
                + " NEW.tenant_id = '" + tenant + "' AND " + condition
                + " THEN INSERT INTO fg10c_fire (case_name) VALUES ('" + name
                + "'); SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'FG10C_"
                + name.toUpperCase().replace('-', '_') + "'; END IF; END");
    }

    // 【補足】作成したトリガーをすべて削除する（拒否の解除）。
    private void dropRefusals() {
        for (String trigger : refusals) {
            jdbc.execute("DROP TRIGGER IF EXISTS " + trigger);
        }
        refusals.clear();
    }

    // 【補足】指定ケースのトリガーが発火した回数。
    private int fired(String name) {
        return jdbc.queryForObject("SELECT COUNT(*) FROM fg10c_fire WHERE"
                + " case_name = ?", Integer.class, name);
    }

    /** Every attempt of the store client's bounded retry met the
     * refusal; past it the lead keeps the append unsettled and sends no
     * more until the refusal drops (#14570). A settle that fires before
     *
     * ストアクライアントの上限付き再試行はすべて拒否される。その後、リーダーは追記を未確定のまま保持
     * し、拒否が解除されるまで追加送信を止める（#14570）。解除前に確定処理が起きると同じコミットを再
     * 試行するため、正確に決まるのは回数の下限だけである。
     * the drop retries the same commit, so only the lower bound is exact. */
    private void awaitRefusals(String name) {
        waiting().atMost(Duration.ofSeconds(90))
                .pollInterval(Duration.ofMillis(250)).untilAsserted(() -> {
                    assertNoModelFailure();
                    assertThat(fired(name)).isGreaterThanOrEqualTo(STORE_ATTEMPTS);
                });
    }

    /** The lead's own Turn has settled: a Turn still open when its
     * Session latches keeps the workspace its dead owner held, and the
     *
     * リーダー自身のターンが確定済みであること。セッションがラッチされた時点でターンが開いたままだ
     * と、停止した所有者が持っていたワークスペースを保持し、コールド起動後のリーダーは同じ処理を
     * 繰り返して実行に移れない。
     * cold lead then churns instead of executing anything. */
    private void awaitLeadSettled(String lead) {
        waiting().atMost(Duration.ofSeconds(60))
                .pollInterval(Duration.ofMillis(250)).untilAsserted(() -> {
                    assertNoModelFailure();
                    assertThat(jdbc.queryForList("SELECT status FROM ma_turn"
                            + " WHERE tenant_id = ? AND session_id = ?",
                            String.class, tenant, lead))
                            .containsExactly("COMPLETED");
                });
    }

    private long writerGeneration(String session) {
        Long generation = jdbc.queryForObject(
                "SELECT writer_generation FROM ma_session_head"
                        + " WHERE tenant_id = ? AND session_id = ?",
                Long.class, tenant, session);
        return generation == null ? 0 : generation;
    }

    /** SIGKILLs the packaged Harness (POSIX) and starts a cold one — a new
     * HOME and QWEN_HOME — on the same port; returns once a new writer
     *
     * 配布版 Harness に SIGKILL を送って停止し（POSIX）、同じポートで新しい HOME と QWEN_HOME
     * を使ってコールド起動する。session を新しい書き込み世代が保持し、引き継ぎを確認できた時点で
     * 戻る。
     * generation holds `session`, the takeover's witness. */
    private void restartHarness(String session) throws Exception {
        long generation = writerGeneration(session);
        killHarness();
        startHarness();
        waiting().atMost(Duration.ofSeconds(100))
                .pollInterval(Duration.ofMillis(500)).untilAsserted(() ->
                        assertThat(writerGeneration(session))
                                .as("a new writer generation holds %s",
                                        session)
                                .isGreaterThan(generation));
    }

    /** SIGKILLs the packaged Harness and its descendants (POSIX).
     * 配布版 Harness とその子孫プロセスを SIGKILL で停止する（POSIX）。
     */
    private void killHarness() throws InterruptedException {
        harness.descendants().forEach(ProcessHandle::destroyForcibly);
        harness.destroyForcibly();
        assertThat(harness.waitFor(20, TimeUnit.SECONDS))
                .as("the killed Harness exited").isTrue();
    }

    /** The public task id of the lead's workflow run. （リーダーのワークフロー実行に対応する公開タスク ID。） */
    private String taskIdOf(String lead) {
        String runId = jdbc.queryForObject("SELECT CAST(record_id AS CHAR)"
                + " FROM ma_session_record WHERE tenant_id = ? AND"
                + " session_id = ? AND domain = 'child_run'", String.class,
                tenant, lead);
        return ManagedExtensionProjection.taskId(
                ManagedExtensionProjection.recordKey(lead, "child_run",
                        runId));
    }

    private static String cancelPath(String lead, String taskId) {
        return "/v1/agents/sessions/" + lead + "/tasks/" + taskId
                + "/cancel";
    }

    /** The cancel reached the run: its child Turn ended and the record
     *
     * キャンセルが実行先に届き、子ターンが終了してレコードがキャンセル済みで確定したことを確認する。
     * settled cancelled. */
    private void awaitCancelled(String lead, String child) {
        waiting().atMost(Duration.ofSeconds(90))
                .pollInterval(Duration.ofMillis(250)).untilAsserted(() -> {
                    assertNoModelFailure();
                    assertThat(turnStatus(child, onlyTurn(child)))
                            .isEqualTo("CANCELLED");
                    assertThat(childRun(lead).path("run").path("state")
                            .asText()).isEqualTo("cancelled");
                });
    }

    /** The child Session's journal messages carrying `text`. （子セッションのジャーナルで、指定の text を含むメッセージ。） */
    private long childMessagesMentioning(String child, String text) {
        return jdbc.queryForList("SELECT CAST(inline_bytes AS CHAR) FROM"
                + " ma_resource WHERE tenant_id = ? AND session_id = ? AND"
                + " kind = 'managed-message'", String.class, tenant, child)
                .stream().filter(body -> body.contains(text)).count();
    }

    // ---------------------------------------------------------- streams
    // イベントストリーム

    private static String eventsPath(String session) {
        return "/v1/agents/sessions/" + session + "/events";
    }

    /** The Session stream's committed public events, in sequence. （セッションのストリームにコミットされた公開イベントをシーケンス順に返す。） */
    private List<Map<String, Object>> ledger(String session) {
        return jdbc.queryForList(
                "SELECT schema_version, projection_version, sequence_id,"
                        + " CAST(event_id AS CHAR) AS event_id,"
                        + " CAST(session_id AS CHAR) AS session_id,"
                        + " CAST(turn_id AS CHAR) AS turn_id,"
                        + " CAST(item_id AS CHAR) AS item_id,"
                        + " CAST(content_part_id AS CHAR) AS content_part_id,"
                        + " event_type, gmt_create, data_json, is_terminal"
                        + " FROM ma_public_event WHERE tenant_id = ? AND"
                        + " session_id = ? AND stream_kind = 'SESSION' AND"
                        + " stream_id = '' ORDER BY sequence_id",
                tenant, session);
    }

    /** One ledger row exactly as the surface serves it (snake_case and
     * seconds publicly, camelCase and milliseconds on the WebShell, nulls
     *
     * 各インターフェースが配信する形式に合わせた台帳の 1 行。公開側はスネークケースと秒、WebShell
     * はキャメルケースとミリ秒を使い、どちらも null は省略する。
     * omitted). */
    private JsonNode served(Map<String, Object> row, String surface)
            throws IOException {
        boolean web = "webshell".equals(surface);
        long created = ((Number) row.get("gmt_create")).longValue();
        Map<String, Object> fields = new LinkedHashMap<>();
        fields.put("schema_version", row.get("schema_version"));
        fields.put("projection_version", row.get("projection_version"));
        fields.put("sequence", row.get("sequence_id"));
        fields.put("event_id", row.get("event_id"));
        fields.put("session_id", row.get("session_id"));
        fields.put("turn_id", row.get("turn_id"));
        fields.put("item_id", row.get("item_id"));
        fields.put("content_part_id", row.get("content_part_id"));
        fields.put("type", row.get("event_type"));
        fields.put("created_at", web ? created : created / 1000);
        fields.put("data", json.readTree(row.get("data_json").toString()));
        Object terminal = row.get("is_terminal");
        fields.put("terminal", terminal instanceof Boolean flag ? flag
                : ((Number) terminal).intValue() != 0);
        ObjectNode node = json.createObjectNode();
        fields.forEach((key, value) -> {
            if (value != null) {
                node.set(web ? camel(key) : key, json.valueToTree(value));
            }
        });
        return json.readTree(json.writeValueAsString(node));
    }

    private void awaitTerminal(String session, String turn) {
        waiting().atMost(Duration.ofSeconds(90))
                .pollInterval(Duration.ofMillis(500)).untilAsserted(() ->
                        assertThat(jdbc.queryForObject(
                                "SELECT COUNT(*) FROM ma_public_event"
                                        + " WHERE tenant_id = ? AND"
                                        + " session_id = ? AND turn_id = ?"
                                        + " AND is_terminal",
                                Integer.class, tenant, session, turn))
                                .isEqualTo(1));
    }

    /** The turn of every terminal frame; a turn named twice fails.
     * それぞれの終端フレームが指すターンを返す。同じターンが 2 回現れたら失敗とする。
     */
    private static List<String> terminalTurns(List<JsonNode> frames) {
        List<String> turns = new ArrayList<>();
        for (JsonNode frame : frames) {
            if (frame.path("terminal").asBoolean()) {
                String turn = frame.has("turn_id")
                        ? frame.path("turn_id").asText()
                        : frame.path("turnId").asText();
                assertThat(turns).as("terminal of %s once", turn)
                        .doesNotContain(turn);
                turns.add(turn);
            }
        }
        return turns;
    }

    /**
     * One client of a Session's public or WebShell event stream. It owns
     * its HttpClient, so {@link #abort} cuts the connection mid-stream the
     * way a lost client does; {@link #frames} is everything it read.
     *
     * セッションの公開イベントストリームまたは WebShell イベントストリームに接続するクライアント。
     * 専用の HttpClient を所有しているため、abort はクライアントを失った場合と同様にストリームの途中
     * で接続を切る。frames には読み取ったすべてのフレームが入る。
     */
    private final class Observer {
        private final List<JsonNode> frames = new CopyOnWriteArrayList<>();
        private final AtomicReference<Throwable> failure =
                new AtomicReference<>();
        private final HttpClient client = HttpClient.newBuilder()
                .version(HttpClient.Version.HTTP_1_1).build();
        private final String surface;
        private final Thread reader;
        private volatile boolean aborted;

        // 【補足】surface="public" は GET {events}?stream=true（再開位置は Last-Event-ID ヘッダー）、
        // "webshell" は POST /api/agent/web-shell/v1/events/stream（再開位置は afterSequence）で SSE を購読する。
        // 受信は専用のデーモンスレッド（read）で行い、テストスレッドはブロックしない。
        Observer(String surface, String session, long after)
                throws Exception {
            this.surface = surface;
            HttpRequest.Builder request;
            if ("public".equals(surface)) {
                request = HttpRequest.newBuilder(URI.create("http://127.0.0.1:"
                        + port + eventsPath(session) + "?stream=true")).GET();
                if (after > 0) {
                    request.header("Last-Event-ID", Long.toString(after));
                }
            } else {
                request = HttpRequest.newBuilder(URI.create("http://127.0.0.1:"
                        + port + "/api/agent/web-shell/v1/events/stream"))
                        .header("Content-Type", "application/json")
                        .POST(HttpRequest.BodyPublishers.ofString(
                                json.writeValueAsString(Map.of("sessionId",
                                        session, "afterSequence", after))));
            }
            HttpResponse<InputStream> response = client.send(request
                    .header("X-Qwen-Tenant-Id", tenant)
                    .header("X-Fg10-Fixture-Actor", "actor")
                    .header("Accept", "text/event-stream").build(),
                    HttpResponse.BodyHandlers.ofInputStream());
            assertThat(response.statusCode()).as("%s stream of %s", surface,
                    session).isEqualTo(200);
            reader = new Thread(() -> read(response.body()),
                    "fg10f-" + surface + "-" + session);
            reader.setDaemon(true);
            reader.start();
            observers.add(this);
        }

        // 【補足】SSE の行単位パーサー: "id:" "event:" "data:" を集め、空行でフレーム確定。data の JSON の
        // sequence / type が SSE の id / event と一致することも検証する。abort() による切断で起きた例外は無視する。
        private void read(InputStream body) {
            try (BufferedReader lines = new BufferedReader(
                    new InputStreamReader(body, StandardCharsets.UTF_8))) {
                String id = null;
                String event = null;
                StringBuilder data = new StringBuilder();
                for (String line = lines.readLine(); line != null;
                        line = lines.readLine()) {
                    if (line.startsWith("id:")) {
                        id = line.substring(3).trim();
                    } else if (line.startsWith("event:")) {
                        event = line.substring(6).trim();
                    } else if (line.startsWith("data:")) {
                        data.append(data.length() == 0 ? "" : "\n")
                                .append(line.substring(5).stripLeading());
                    } else if (line.isEmpty() && data.length() > 0) {
                        JsonNode frame = json.readTree(data.toString());
                        if (!frame.path("sequence").asText().equals(id)
                                || !frame.path("type").asText()
                                        .equals(event)) {
                            throw new IllegalStateException("SSE id/event "
                                    + id + "/" + event + " do not name "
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
            return frames.isEmpty() ? 0
                    : frames.get(frames.size() - 1).path("sequence")
                            .asLong();
        }

        /** Every event the ledger holds now has reached this client. （現時点で台帳にあるすべてのイベントがこのクライアントに届いたことを確認する。） */
        void awaitCaughtUp(String session) {
            waiting().atMost(Duration.ofSeconds(60))
                    .pollInterval(Duration.ofMillis(250)).untilAsserted(() -> {
                        assertThat(failure.get()).isNull();
                        assertThat(lastSequence()).isEqualTo(
                                (long) ledger(session).size());
                    });
        }

        // 【補足】HttpClient を強制停止して接続を途中で切り、読み取りスレッドの終了を待つ（クライアント喪失の再現）。
        void abort() throws InterruptedException {
            aborted = true;
            client.shutdownNow();
            reader.join(10_000);
            assertThat(reader.isAlive()).as("the cut stream stopped").isFalse();
        }

        /**
         * This resumed client's frames after the cut one's, once it read
         * the ledger's tail: one contiguous sequence from 1 with no gap
         * and no duplicate, each frame exactly its committed row.
         *
         * 再接続したクライアントが台帳の末尾まで読んだら、切断前のフレームの後に再開後のフレームを
         * つなぐ。全体が 1 から始まり、欠落も重複もなく連続し、各フレームがコミット済みの行と完全に一致
         * することを確かめる。
         */
        List<JsonNode> continueFrom(Observer cut, String session)
                throws Exception {
            long tail = ledger(session).size();
            waiting().atMost(Duration.ofSeconds(90))
                    .pollInterval(Duration.ofMillis(250)).untilAsserted(() -> {
                        assertThat(failure.get()).isNull();
                        assertThat(lastSequence())
                                .isGreaterThanOrEqualTo(tail);
                    });
            abort();
            List<JsonNode> view = new ArrayList<>(cut.frames);
            view.addAll(frames);
            List<Long> sequences = view.stream()
                    .map(frame -> frame.path("sequence").asLong()).toList();
            assertThat(sequences).as("%s view of %s: no gap, no duplicate",
                    surface, session).isEqualTo(LongStream
                            .rangeClosed(1, sequences.size()).boxed().toList());
            List<JsonNode> expected = new ArrayList<>();
            for (Map<String, Object> row : ledger(session)
                    .subList(0, view.size())) {
                expected.add(served(row, surface));
            }
            assertThat(view).as("%s frames of %s are the ledger", surface,
                    session).isEqualTo(expected);
            return view;
        }
    }

    // ------------------------------------------------------- witnesses
    // 結果の観測

    private long countOps(HostedSessionRelayForwardingProxy proxy,
            String... needles) {
        return proxy.operations().stream()
                .filter(line -> {
                    for (String needle : needles) {
                        if (!line.contains(needle)) {
                            return false;
                        }
                    }
                    return true;
                })
                .count();
    }

    private void assertNoModelFailure() {
        Throwable failure = modelFailure.get();
        if (failure != null) {
            throw new IllegalStateException("The model fixture failed",
                    failure);
        }
    }

    private void assertNoFailedTurn(String session) {
        List<Map<String, Object>> failed = jdbc.queryForList(
                "SELECT turn_id, error_code FROM ma_turn"
                        + " WHERE tenant_id = ? AND session_id = ? AND"
                        + " status = 'FAILED'",
                tenant, session);
        if (!failed.isEmpty()) {
            throw new IllegalStateException("Turns failed: " + failed);
        }
    }

    // ------------------------------------------------------------- stack
    // テストを構成するサービス

    // 【補足】テスト環境の起動: 一時ディレクトリ → 模擬モデルサーバー → ケース数分のテナント名 →
    // Store/公開 API 用プロキシ → Spring サーバー（ポート 0 で空きポートを自動割り当て）→ プロキシの転送先設定 →
    // Harness の順。ケースの証跡（ログ）は CI 成果物に残るよう target/fg10-cases/<letter> に書く。
    private void boot(String letter, int caseCount) throws Exception {
        Path cli = Path.of(System.getProperty("qwen.cli.entry",
                "../../../dist/cli.js")).toAbsolutePath();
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
        Files.createDirectory(temporary.resolve("harness-decoy"));
        for (int i = 0; i < caseCount; i++) {
            Path workspace = Files.createDirectory(
                    temporary.resolve("workspace-" + i));
            Files.createDirectory(workspace.resolve("child"));
        }
        // Spring binds an ephemeral port read back after boot; the Harness
        // port is picked ahead because Spring's connector is configured with it.
        // Spring は起動時に空きポートを確保し、起動後に番号を取得する。Harness のポートは Spring
        // のコネクター設定に必要なので事前に選ぶ。
        harnessPort = reservePort();
        model = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        modelThreads = Executors.newCachedThreadPool();
        model.setExecutor(modelThreads);
        model.createContext("/v1/chat/completions", this::modelReply);
        model.start();
        casesRoot = Path.of(System.getProperty("user.dir"), "target",
                "fg10-cases", letter);
        deleteRecursively(casesRoot);
        Files.createDirectories(casesRoot);
        harnessLog = casesRoot.resolve("harness.log");
        slotTenants.clear();
        for (int i = 0; i < caseCount; i++) {
            slotTenants.add("fg10-" + letter + "-"
                    + UUID.randomUUID().toString().substring(0, 8) + "-"
                    + i);
        }
        caseSlot.set(0);
        storeProxy = HostedSessionRelayForwardingProxy.start("store",
                casesRoot.resolve("store-proxy.log"));
        // FG10e's lost cancel reply: only the client's own request passes it.
        // FG10e のキャンセル応答喪失を扱う経路。ここを通るのはクライアント自身の要求だけである。
        publicProxy = HostedSessionRelayForwardingProxy.start("public",
                casesRoot.resolve("public-proxy.log"));
        startSpring(cli, node, caseCount, letter);
        port = spring.getWebServer().getPort();
        brokerPort = port;
        storeProxy.forwardTo(URI.create("http://127.0.0.1:" + port));
        publicProxy.forwardTo(URI.create("http://127.0.0.1:" + port));
        startHarness();
    }

    // 【補足】スロット番号に対応する Workspace 行とアクセス権行を、現在のケースのテナントで投入する。
    private void seedWorkspace(int slot) {
        String workspaceId = "workspace-" + slot;
        jdbc.update(
                "INSERT INTO ma_workspace (tenant_id, workspace_id,"
                        + " workspace_generation, storage_id, display_name,"
                        + " config_ref, policy_ref, state) VALUES (?,"
                        + " ?, 1, ?, 'FG10', ?, ?, 'ACTIVE')",
                tenant, workspaceId, "storage-" + slot,
                WorkspaceExecutionProfile.CONFIG_REF,
                WorkspaceExecutionProfile.POLICY_REF);
        jdbc.update(
                "INSERT INTO ma_workspace_access (tenant_id, workspace_id,"
                        + " actor_id, role) VALUES (?, ?, ?, 'OPERATOR')",
                tenant, workspaceId,
                "actor".getBytes(StandardCharsets.UTF_8));
    }

    // 【補足】リーダー Session をストアの内部コマンドで作成し、マーカーを入力メッセージとして公開 API で送る。
    private String createLead(int slot, String marker) throws Exception {
        ManagedAgentStore store = spring.getBean(ManagedAgentStore.class);
        String workspaceId = "workspace-" + slot;
        TransactionTemplate transaction = new TransactionTemplate(
                spring.getBean(PlatformTransactionManager.class));
        var created = transaction.execute(status ->
                store.insertInternalTeamLeadSessionCommand(tenant,
                        "actor", "create-" + marker, DIGEST, null,
                        new WorkspaceSelection(workspaceId, "child")));
        String lead = created.sessionId();
        waiting().atMost(Duration.ofSeconds(60))
                .pollInterval(Duration.ofSeconds(1)).ignoreExceptions()
                .untilAsserted(() -> request("POST", eventsPath(lead),
                        Map.of("type", "agent.session.input.message",
                                "input",
                                List.of(Map.of("type", "input_text", "text",
                                        marker))),
                        "input-" + marker, 202));
        return lead;
    }

    // 【補足】Spring Boot サーバーをコマンドライン引数で設定して起動する。Session Store の base-url は
    // storeProxy を指すので、サーバー（リレー含む）からストアへの通信はすべてプロキシを経由し障害注入の対象になる。
    private void startSpring(Path cli, String node, int caseCount,
            String letter) {
        List<String> arguments = new ArrayList<>(List.of(
                "--server.address=127.0.0.1", "--server.port=0",
                "--spring.datasource.url="
                        + System.getProperty("mysql.url"),
                "--spring.datasource.driver-class-name=com.mysql.cj.jdbc.Driver",
                "--spring.datasource.username="
                        + System.getProperty("mysql.user"),
                "--spring.datasource.password="
                        + System.getProperty("mysql.password", ""),
                "--qwen.managed-agent.session-store.enabled=true",
                "--qwen.managed-agent.session-store.base-url="
                        + storeProxy.baseUrl(),
                "--qwen.managed-agent.session-store.workspace-id=unused-global-workspace",
                "--qwen.managed-agent.session-store.writer-lease-duration=15s",
                "--qwen.managed-agent.harness.enabled=true",
                "--qwen.managed-agent.harness.workspace-files-enabled=true",
                "--qwen.managed-agent.harness.base-url="
                        + "http://127.0.0.1:" + harnessPort,
                // 【補足】↑ Harness は startHarness() で別プロセスとして起動され、このポートで待ち受ける。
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
                "--qwen.managed-agent.runtime-broker.credential-key-id=fg10-fixture",
                "--qwen.managed-agent.runtime-broker.credential-key="
                        + "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
                "--qwen.managed-agent.runtime-broker.node-executable=" + node,
                "--qwen.managed-agent.runtime-broker.worker-entry=" + cli,
                "--qwen.managed-agent.runtime-broker.cli-entry=" + cli));
        if ("fg10b".equals(letter) || "fg10f".equals(letter)) {
            // A held reply outlives the relay's call only below this bound,
            // so the relay re-drives the step while the first is in flight.
            // この上限より短ければ、リレーの呼び出しがタイムアウトした後も応答の保留が続く。
            // リレーは最初の呼び出しの処理中に同じ段階を再実行する。
            arguments.add(
                    "--qwen.managed-agent.harness.request-timeout=3s");
        }
        if ("fg10f".equals(letter)) {
            // A stream the gate cut stays open server-side until its next
            // write fails, holding Spring's graceful shutdown for its whole
            // 30 s window; a short heartbeat is that write.
            // ゲートが切断したストリームは、次の書き込みが失敗するまでサーバー側で開いたままとなり、
            // Spring の正常終了を猶予期間の 30 秒いっぱい待たせる。短い間隔でハートビートを書き込むと、
            // その失敗を検出できる。
            arguments.add(
                    "--qwen.managed-agent.events.heartbeat-interval=2s");
        }
        for (int i = 0; i < caseCount; i++) {
            arguments.add("--qwen.managed-agent.runtime-broker.workspace-mounts["
                    + i + "].tenant-id=" + slotTenants.get(i));
            arguments.add("--qwen.managed-agent.runtime-broker.workspace-mounts["
                    + i + "].storage-id=storage-" + i);
            arguments.add("--qwen.managed-agent.runtime-broker.workspace-mounts["
                    + i + "].root=" + temporary.resolve("workspace-" + i));
        }
        spring = (ServletWebServerApplicationContext)
                new SpringApplicationBuilder(ManagedAgentServerApplication.class)
                        .initializers(context -> context.getBeanFactory()
                                .registerSingleton("fg10Authentication",
                                        authentication()))
                        .run(arguments.toArray(String[]::new));
        jdbc = spring.getBean(JdbcTemplate.class);
    }

    // 【補足】配布版 CLI を "serve --profile hosted-harness" で起動する（再起動でも呼ばれるので HOME は毎回新規）。
    // ログは harnessLog に追記（appendTo）し、再起動前後のログを 1 ファイルで追えるようにする。/health が 200 になるまで待つ。
    private void startHarness() throws Exception {
        String node = System.getProperty("node.executable");
        Path cli = Path.of(System.getProperty("qwen.cli.entry",
                "../../../dist/cli.js")).toAbsolutePath();
        Path home = Files.createDirectory(
                temporary.resolve("home-" + UUID.randomUUID()));
        Path config = Files.createDirectory(home.resolve(".qwen"));
        String modelUrl = "http://127.0.0.1:" + model.getAddress().getPort()
                + "/v1";
        Files.writeString(config.resolve("settings.json"),
                json.writeValueAsString(Map.of(
                        "security",
                        Map.of("auth", Map.of("selectedType", "openai")),
                        "model", Map.of("name", "fg10-fixture"),
                        "telemetry", Map.of("enabled", false),
                        "modelProviders",
                        Map.of("openai", List.of(Map.of("id", "fg10-fixture",
                                "envKey", "OPENAI_API_KEY", "baseUrl",
                                modelUrl))))));
        ProcessBuilder builder = new ProcessBuilder(node, cli.toString(),
                "serve", "--profile", "hosted-harness", "--http-bridge",
                "--hostname", "127.0.0.1", "--port",
                Integer.toString(harnessPort), "--require-auth", "--no-web",
                "--workspace", temporary.resolve("harness-decoy").toString(),
                "--managed-runtime-broker-url", "http://127.0.0.1:"
                        + brokerPort,
                "--managed-runtime-broker-token", TOKEN)
                .directory(temporary.resolve("harness-decoy").toFile())
                .redirectErrorStream(true).redirectOutput(
                        ProcessBuilder.Redirect.appendTo(harnessLog.toFile()));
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
        waiting().atMost(Duration.ofSeconds(60)).untilAsserted(() -> {
            if (!harness.isAlive()) {
                throw new IllegalStateException(
                        "Hosted Harness exited: "
                                + Files.readString(harnessLog));
            }
            int status;
            try {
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

    private JsonNode request(String method, String path, Object body,
            String key, int expected) throws Exception {
        return request("http://127.0.0.1:" + port, method, path, body, key,
                expected);
    }

    private JsonNode request(String base, String method, String path,
            Object body, String key, int expected) throws Exception {
        HttpRequest.Builder request = HttpRequest.newBuilder(
                URI.create(base + path))
                .timeout(Duration.ofSeconds(15))
                .header("X-Qwen-Tenant-Id", tenant)
                .header("Accept", "application/json")
                .header("Content-Type", "application/json")
                .header("X-Fg10-Fixture-Actor", "actor")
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

    private FilterRegistrationBean<Filter> authentication() {
        FilterRegistrationBean<Filter> filter = new FilterRegistrationBean<>(
                (request, response, chain) -> chain.doFilter(
                        new HttpServletRequestWrapper(
                                (HttpServletRequest) request) {
                            @Override
                            public Principal getUserPrincipal() {
                                String actor = getHeader(
                                        "X-Fg10-Fixture-Actor");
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
        filter.setDispatcherTypes(DispatcherType.REQUEST,
                DispatcherType.ASYNC);
        filter.addUrlPatterns("/v1/agents/*", "/api/agent/web-shell/v1/*");
        return filter;
    }

    // ------------------------------------------------------- the model
    // テスト用モデル

    /**
     * Three requests: an `agent()` dispatch (its system prompt names the
     * workflow that spawned it), answered {@link #SUB_ANSWER} or parked on
     * the case's hold; the lead's wake round (its history carries the
     * notification), closed with text; and the lead's launch round, which
     * calls `workflow` once and then closes.
     *
     * 要求は 3 種類ある。agent() のディスパッチはシステムプロンプトに起動元のワークフロー名を含み、
     * SUB_ANSWER を返すかケースの設定に従って保留する。リーダーの起床時のラウンドには履歴に通知が
     * あり、テキストを返して閉じる。リーダーの起動時のラウンドは workflow を 1 回呼び出してから
     * 閉じる。
     */
    private void modelReply(HttpExchange exchange) throws IOException {
        try {
            JsonNode body = json.readTree(exchange.getRequestBody());
            String text = body.path("messages").toString();
            if (text.contains(SUBAGENT_PROMPT)) {
                subagentCalls.incrementAndGet();
                CountDownLatch hold = subagentHold.get();
                if (hold == null) {
                    reply(exchange, List.of(), SUB_ANSWER);
                } else {
                    holdSubagent(exchange, hold);
                }
                return;
            }
            if (text.contains("FG10_LEAD_")) {
                if (text.contains("task-notification")) {
                    wakeRounds.incrementAndGet();
                    reply(exchange, List.of(), "LEAD_REPORT done");
                } else if (countRoleTool(body) == 0) {
                    reply(exchange, List.of(Map.of("id", "lead-wf", "name",
                            "workflow", "args", Map.of("script", SCRIPT))),
                            null);
                } else {
                    reply(exchange, List.of(), "LEAD_REPORT launched");
                }
                return;
            }
            reply(exchange, List.of(), "OK");
        } catch (Exception | AssertionError failure) {
            modelFailure.compareAndSet(null, failure);
            try {
                reply(exchange, List.of(), null);
            } catch (Exception ignored) {
                // the exchange may already be gone
                // この時点ですでに HTTP のやり取りが終了していることもある。
            }
        } finally {
            exchange.close();
        }
    }

    // 【補足】リクエスト内のツール結果（role=tool）の件数。0 ならリーダーの最初のラウンド（workflow を呼ぶ番）。
    private static long countRoleTool(JsonNode body) {
        long results = 0;
        for (JsonNode message : body.path("messages")) {
            if ("tool".equals(message.path("role").asText())) {
                results += 1;
            }
        }
        return results;
    }

    /**
     * Holds a subagent request open on a live stream: the headers go out
     * at once and an SSE comment every 250 ms, so a request its client
     * aborts fails the next write while the hold is still closed. That
     * failure is {@link #subagentAborted}, the witness that a stop reached
     * the subagent's own request, not only the run awaiting it.
     *
     * ライブストリーム上でサブエージェントの要求を開いたまま保つ。ヘッダーを直ちに送り、250
     * ミリ秒ごとに SSE コメントを書き込むため、クライアントが中断した要求は保留中の次の書き込みで
     * 失敗する。この失敗を subagentAborted として観測することで、待機中の実行だけでなく
     * サブエージェント自身の要求まで停止が届いたと分かる。
     */
    private void holdSubagent(HttpExchange exchange, CountDownLatch hold)
            throws IOException, InterruptedException {
        exchange.getResponseHeaders().set("Content-Type",
                "text/event-stream");
        exchange.sendResponseHeaders(200, 0);
        OutputStream out = exchange.getResponseBody();
        out.write(KEEPALIVE);
        out.flush();
        subagentHeld.countDown();
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(180);
        try {
            while (!hold.await(250, TimeUnit.MILLISECONDS)) {
                if (System.nanoTime() > deadline) {
                    throw new AssertionError("subagent hold never opened");
                }
                out.write(KEEPALIVE);
                out.flush();
            }
            out.write(completion(List.of(), SUB_ANSWER));
            out.flush();
        } catch (IOException aborted) {
            subagentAborted.countDown();
            if (!subagentAbortExpected) {
                throw aborted;
            }
        }
    }

    private void reply(HttpExchange exchange,
            List<Map<String, Object>> calls, String text) throws IOException {
        byte[] response = completion(calls, text);
        exchange.getResponseHeaders().set("Content-Type",
                "text/event-stream");
        exchange.sendResponseHeaders(200, response.length);
        exchange.getResponseBody().write(response);
    }

    // 【補足】OpenAI 互換の SSE 本文を作る: 内容チャンク → finish_reason チャンク → "data: [DONE]"。
    private byte[] completion(List<Map<String, Object>> calls, String text)
            throws IOException {
        ObjectNode chunk = json.createObjectNode().put("id", "fg10")
                .put("object", "chat.completion.chunk").put("created", 0)
                .put("model", "fg10-fixture");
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
        return (first + "data: " + json.writeValueAsString(chunk)
                + "\n\ndata: [DONE]\n\n").getBytes(StandardCharsets.UTF_8);
    }

    private static void deleteRecursively(Path root) throws IOException {
        if (!Files.exists(root)) {
            return;
        }
        try (var stream = Files.walk(root)) {
            stream.sorted((a, b) -> b.compareTo(a)).forEach(path -> {
                try {
                    Files.delete(path);
                } catch (IOException failure) {
                    throw new IllegalStateException(failure);
                }
            });
        }
    }

    private static ConditionFactory waiting() {
        return await().ignoreExceptionsInstanceOf(CannotAcquireLockException.class)
                .failFast("The case's @Timeout interrupted it", () -> Thread.currentThread().isInterrupted());
    }
}
