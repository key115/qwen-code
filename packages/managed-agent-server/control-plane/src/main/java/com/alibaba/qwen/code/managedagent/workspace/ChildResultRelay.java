package com.alibaba.qwen.code.managedagent.workspace;

import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.contracts.workspace.ChildWorktreeOperations;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessHttpFailure;
import com.alibaba.qwen.code.managedagent.model.ApiModels.CommandAdmission;
import com.alibaba.qwen.code.managedagent.repository.ChildResultRelayStore;
import com.alibaba.qwen.code.managedagent.repository.ChildResultRelayStore.PendingChild;
import com.alibaba.qwen.code.managedagent.repository.ChildResultRelayStore.RelayRow;
import com.alibaba.qwen.code.managedagent.repository.ChildWorkspaceStore;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerOperations;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.apache.commons.lang3.StringUtils;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Service;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.function.Supplier;

/**
 * H4b: the first cross-Session dispatcher — the child result relay. It
 * discovers child_agent and workflow runs whose delivery line still
 * needs work, drives their idempotent creation, commits the
 * control-plane revisions (dispatch, attach, result, acceptance, the
 * delivered step), and classifies what cannot be proven: a result
 * reaching a closing or closed parent is `orphaned` — recorded, never
 * fed to a model; a fact that stays unproven past its bounded retries
 * is `unknown` — visible, never re-executed. Every step reconciles
 * from what is committed (the parent's record chain, the child
 * Session's rows) and never from its own memory, so a restart of this
 * worker, of the Java instance or of a claim re-runs the same verbs
 * idempotently.
 *
 * H4b。初のセッション間ディスパッチャーである子結果の中継処理。配信経路に未処理の作業がある
 * child_agent と workflow の実行を見つけ、冪等に子を作成し、ディスパッチ、接続、結果、受付、
 * 配信完了の各段階を制御プレーンのリビジョンとしてコミットする。終了中または終了済みの親に届いた
 * 結果は orphaned として記録し、モデルには渡さない。回数の限られた再試行で証明できなかった事実
 * は unknown として可視化し、実行し直さない。各段階ではメモリ上の状態に頼らず、親のレコードの
 * 連鎖や子セッションの行にコミットされた事実から照合する。ワーカーや Java インスタンスが再起動
 * したり処理権が取り直されたりしても、同じ操作を冪等に再実行できる。
 */
@Service
public class ChildResultRelay {
    private static final Logger LOG = LoggerFactory
            .getLogger(ChildResultRelay.class);
    private static final int SCAN_LIMIT = 50;
    // The copy bound is the parent's durable inline bound, never wider: a
    // result the resource store cannot inline gets the quota_exceeded /
    // byte_limit refusal with its proven classification, instead of a
    // deterministic 409 on every retry until the row gives up unknown.
    // コピーの上限は親の永続ストレージにインライン保存できる上限と同じで、それを超えない。
    // インライン保存できない結果は、確認できた分類とともに quota_exceeded / byte_limit で拒否する。
    // 毎回同じ 409 を返した末に、行が結果を unknown として諦めることを防ぐ。
    private static final int MAX_RESULT_BYTES =
            ManagedSessionStoreModels.MAX_INLINE_RESOURCE_BYTES;
    /** Bounded retries before a fact is declared unknown, never guessed.
     * 事実が確認できないままこの回数まで再試行したら unknown とし、推測しない。
     */
    private static final int MAX_ATTEMPTS = 64;
    private static final long LEASE_MS = 30_000;
    /** The watch gap for a Turn that keeps running — a wait, not a failure.
     * 実行が続いているターンを再び確認するまでの間隔。待機であり、失敗回数には含めない。
     */
    private static final long HEARTBEAT_MS = 5_000;
    // A close debt on a host without close capability cannot be
    // discharged until the capability returns, which takes a restart:
    // look again rarely instead of on every heartbeat.
    // 終了処理を行う機能のないホストに残ったクローズは、再起動で機能が戻るまで完了できない。
    // ハートビートのたびには調べず、長い間隔を空けて確認する。
    private static final long CLOSE_DEBT_IDLE_MS = 300_000;
    // H4d-b: a continuation's first input carries its chain's history,
    // measured as the JSON text the Hosted prompt bound reads, below that
    // 64 KiB bound with room for the record around it.
    // H4d-b。続行時の最初の入力に、それまでの連鎖の履歴を含める。Hosted のプロンプト制限が測る JSON
    // テキストの大きさで計り、周囲のレコードの余地を残して 64 KiB 未満とする。
    private static final int CONTINUATION_INPUT_BYTES = 48 * 1024;
    private static final int CONTINUATION_CHAIN_LIMIT = 64;
    /** How long a delivered message may wait for the turn that reads it
     * without any activity in the child before it stops holding the
     *
     * 配信済みメッセージが、それを読むターンを待てる時間。子に何の活動もないままこの期間を過ぎれば、
     * 子の結果の確定を待たせない。ブロック中の子を無期限に待たないためである。
     * child's settlement (a blocked child would hold it forever). */
    private static final long MESSAGE_TURN_WAIT_MS = 30 * 60_000;
    private static final Set<String> TERMINAL_TURNS =
            Set.of("COMPLETED", "FAILED", "CANCELLED");

    private final ChildResultRelayStore relayStore;
    private final ManagedAgentService sessions;
    private final RuntimeBrokerOperations broker;
    private final HarnessConnector harness;
    private final ObjectMapper mapper;
    private final ChildLifecycleAdmissions childCloses;
    private final ChildWorkspaceService childWorkspaces;
    private final Supplier<Long> clock;
    private final String owner = "child-relay-" + UUID.randomUUID();

    @Autowired
    public ChildResultRelay(ChildResultRelayStore relayStore,
            ManagedAgentService sessions,
            ObjectProvider<RuntimeBrokerOperations> broker,
            HarnessConnector harness, @Qualifier("managedAgentObjectMapper") ObjectMapper mapper,
            ChildLifecycleAdmissions childCloses,
            ChildWorkspaceService childWorkspaces) {
        this(relayStore, sessions, broker, harness, mapper, childCloses,
                childWorkspaces, System::currentTimeMillis);
    }

    ChildResultRelay(ChildResultRelayStore relayStore,
            ManagedAgentService sessions,
            ObjectProvider<RuntimeBrokerOperations> broker,
            HarnessConnector harness, ObjectMapper mapper,
            ChildLifecycleAdmissions childCloses,
            ChildWorkspaceService childWorkspaces,
            Supplier<Long> clock) {
        this.relayStore = relayStore;
        this.sessions = sessions;
        this.broker = broker.getIfAvailable();
        this.harness = harness;
        this.mapper = mapper;
        this.childCloses = childCloses;
        this.childWorkspaces = childWorkspaces;
        this.clock = clock;
    }

    // Its own one-thread scheduler: the default taskScheduler also ticks
    // every sibling recovery, and this scan's page of sequential harness
    // calls would otherwise stall all of theirs behind one slow Session.
    // 専用の単一スレッドスケジューラーを使う。既定の taskScheduler は他の復旧処理もすべて定期実行する
    // ため、この走査で 1 ページ分の Harness 呼び出しを順に行うと、一つの遅いセッションが他の復旧まで
    // すべて足止めしてしまう。
    @Scheduled(scheduler = "childRelayScheduler", fixedDelayString =
            "${qwen.managed-agent.child-relay.scan-delay:2s}")
    public void scan() {
        if (broker == null) {
            return;
        }
        for (PendingChild pending : relayStore
                .findPendingChildren(owner, SCAN_LIMIT)) {
            try {
                work(pending);
            } catch (RuntimeException error) {
                LOG.warn("child result relay failed tenant={} parent={}"
                        + " run={} failure={}", pending.tenantId(),
                        pending.parentSessionId(), pending.childRunId(),
                        error.getMessage(), error);
            }
        }
    }

    private void work(PendingChild pending) {
        long now = clock.get();
        String parentStatus = relayStore.sessionStatus(pending.tenantId(),
                pending.parentSessionId());
        boolean accepted = relayStore.hasAcceptance(pending.tenantId(),
                pending.parentSessionId(), pending.childRunId());
        if (accepted) {
            // An answered acceptance short-circuits arms the relay never
            // owed a step on (creating/binding), and nothing else — the
            // delivering arm's mark_accepted is the relay's own owed step,
            // and a watching row whose accept committed but whose
            // advance to delivering was lost reconciles through the same
            // idempotent walk (replay the result, the acceptance, then the
            // advance) instead of wedging the discovery window closed. A
            // close_debt row's only owed verb is outliving the acceptance,
            // so it walks through too.
            // 受付への応答がすでにある場合に省けるのは、中継が処理を行う必要のなかった creating と
            // binding の段階だけである。delivering の mark_accepted は中継の作業であり、受付をコミットして
            // から delivering への遷移を失った watching 行も、結果、受付、遷移の順に同じ冪等な手順を再生し
            // て照合する。発見の機会を閉ざしたままにしない。close_debt 行も、受付後に残る作業を果たすため
            // にこの経路を通る。
            RelayRow existing = relayStore.find(pending.tenantId(),
                    pending.parentSessionId(), pending.childRunId());
            if (existing == null || !"delivering".equals(existing.state())
                    && !"watching".equals(existing.state())
                    && !"close_debt".equals(existing.state())) {
                return;
            }
        }
        RelayRow row = relayStore.claim(pending.tenantId(),
                pending.parentSessionId(), pending.childRunId(),
                ManagedAgentService.childCreationKey(
                        pending.parentSessionId(), pending.childRunId()),
                owner, now + LEASE_MS, now);
        if (row == null || row.nextRetryAt() > now) {
            return;
        }
        // Retirement authorization never reads the discovery page's own
        // captured delivery — another worker can have settled the record
        // between the page and this claim, and a verdict on the stale
        // snapshot either relaunches or abandons owed work. Anything
        // below that decides by settlement reads the committed truth now.
        // 中継行の処理を終了してよいかの判定では、探索ページの取得時点で見えた配信情報を使わない。
        // その取得から今回の処理権の確保までに別のワーカーが記録を確定している場合があり、古い情報では未
        // 完了の作業を再開したり放棄したりしかねない。以下で確定状態に基づいて判断する際は、その時点の
        // コミット済みの事実を読み取る。
        String delivery = relayStore.deliveryState(row.tenantId(),
                row.parentSessionId(), row.childRunId());
        if (delivery == null) {
            delivery = pending.deliveryState();
        }
        // A parent that is closing or gone gets no acceptance, no wake and
        // no revival: the original result stays, classified, on this side.
        // A retained close debt outlives that classification — the child
        // Session owes its close whoever the parent's writer was, so the
        // debt arm runs before the orphaned early-out could erase it.
        // 終了中または消失した親には受付通知を送らず、起こしたり復活させたりしない。元の結果は分類して
        // こちら側に残す。保留したクローズはその分類後も必要で、親の書き込み主体が誰であっても子
        // セッションは閉じる必要がある。orphaned として早期に処理を終えてその義務が失われる前に、
        // 残ったクローズを処理する。
        if (!"ACTIVE".equals(parentStatus)
                && !"close_debt".equals(row.state())) {
            // A child Workspace admitted while the parent began closing
            // can postdate the cascade's look: it is discarded here too.
            // 親が終了を始めた間に受け付けた子ワークスペースは、連鎖する終了処理が調べた後で作られることが
            // ある。そのためここでも破棄する。
            discardChildWorkspace(row);
            // Whichever side of the parent-first race lands next, a standing
            // child always keeps its one discoverable holder: `orphaned`
            // now only closes out children that no longer stand (null or
            // already terminated), never one the record's own writer can
            // still owe. Debt on restart-capable or replay-request,
            // orphaned only when nobody is left to own anything further.
            // 親が先に終了する場合の競合で、次にどちらが成立しても、存続中の子を追跡できる永続的な担当は
            // 常に一つ残す。orphaned で処理を終えてよいのは、子が null またはすでに終了している場合に
            // 限る。記録の書き込み主体にまだ作業が残り得る子は対象外である。再起動可能な場合や再生要求が
            // ある場合は未処理作業を残し、もう引き取る主体も作業もない場合にだけ orphaned とする。
            String child = row.childSessionId() != null
                    ? row.childSessionId()
                    : relayStore.findLineageChild(row.tenantId(),
                            row.parentSessionId(), row.childRunId());
            if (child != null
                    && childSessionNeedsClose(row.tenantId(), child)) {
                relayStore.advance(row, owner, "close_debt", child,
                        now + HEARTBEAT_MS,
                        "close debt retained at parent "
                                + (parentStatus == null ? "gone"
                                        : parentStatus),
                        now + LEASE_MS, now);
                return;
            }
            relayStore.classify(row, owner, "orphaned",
                    parentStatus == null ? "parent session is gone"
                            : "parent session is " + parentStatus,
                    now);
            return;
        }
        // A settled-failed record whose terminal-classification write
        // never landed is discovered by the settled arm too, and it is
        // owed reconciliation, never a fresh walk: re-entering `create`
        // here relaunches work already recorded as never started, and
        // re-entering `watch`/`deliver` re-settles an already-terminal
        // record into a refusal loop. The owed residue is at most the
        // child Session's close, so it gets exactly that — parked debt
        // for a standing child, `unknown` where none stands.
        // 失敗で確定したものの、終端の分類を書き込めなかった記録も確定済みの経路で発見される。
        // 必要なのは照合だけで、最初から処理をやり直すことではない。create に戻ると未開始と記録済みの
        // 作業を起動してしまい、watch や deliver に戻ると終端の記録を改めて確定しようとして拒否を
        // 繰り返す。残るのはせいぜい子セッションのクローズなので、存続中の子にはクローズの未処理作業を残
        // し、子がなければ unknown とする。
        if ("cancelled".equals(delivery)
                && !"close_debt".equals(row.state())) {
            String child = row.childSessionId() != null
                    ? row.childSessionId()
                    : relayStore.findLineageChild(row.tenantId(),
                            row.parentSessionId(), row.childRunId());
            if (child != null
                    && childSessionNeedsClose(row.tenantId(), child)) {
                relayStore.advance(row, owner, "close_debt", child,
                        now + HEARTBEAT_MS,
                        "close debt retained over a settled record",
                        now + LEASE_MS, now);
                return;
            }
            relayStore.classify(row, owner, "unknown",
                    "record settled while the ledger walked "
                            + row.state(), now);
            return;
        }
        // H4f: a committed stop request (a public task cancel, recorded on
        // the run by the parent authority) is honored here, by the worker
        // that owns the child's walk, before any arm could start, watch or
        // fail it — never by a second driver racing this ledger row.
        // A delivering row's run already settled with its result.
        // H4f。コミット済みの停止要求（親の権限で実行記録に書かれた公開タスクのキャンセル）は、
        // 子の処理を所有するワーカーがここで扱う。台帳行を奪い合う別の実行主体に任せず、どの分岐でも子を
        // 開始、監視、失敗扱いする前に要求を処理する。delivering の行ではすでに結果とともに実行が確定し
        // ている。
        if (!"close_debt".equals(row.state())
                && !"delivering".equals(row.state())) {
            try {
                ChildResultRelayStore.StopState stop = relayStore.stopState(
                        row.tenantId(), row.parentSessionId(),
                        row.childRunId());
                if (stop != null && stop.stopRequested() && !stop.ended()
                        && stopChild(row, now)) {
                    return;
                }
            } catch (RuntimeException error) {
                defer(row, error, now);
                return;
            }
        }
        try {
            switch (row.state()) {
                case "creating" -> create(row, pending, now);
                case "binding" -> bind(row, now);
                case "watching" -> watch(row, pending, now);
                case "delivering" -> deliver(row, now);
                case "close_debt" -> dischargeCloseDebt(row, now);
                default -> {
                    return;
                }
            }
        } catch (RuntimeException error) {
            defer(row, error, now);
        }
    }

    /**
     * H4f: stops a run whose stop request committed while it still runs.
     * A run that never minted a child settles unstarted without creating
     * one; a child whose Turn is accepted or running has that Turn
     * cancelled through the child's own command line, and a cancelling
     * Turn is only waited on, both on the heartbeat; a child whose Turn
     * was cancelled — or failed after a cancel took effect on it — has
     * its close admitted and the run settles {@code cancelled} by
     * {@code stop_requested}, with the start pairing its committed
     * evidence proves. A natural outcome that arrived first wins — a
     * completed Turn delivers its result, a failed one no cancel reached
     * settles {@code child_failed} — through the ordinary walk,
     * and the request stays recorded on the settled run. Returns false
     * exactly then. H4d-b: a child's message turns are its work too
     * (decision 8) and never become API Turns, so its journal decides
     * alongside the Turn: a message input still waiting or running is
     * stopped through the child's message route first, and the newest
     * settled turn, API or message, is the outcome.
     *
     * H4f。まだ稼働中に停止要求がコミットされた子実行を止める。子を作成していなければ新規作成せず未
     * 開始で確定する。子のターンが受付済みまたは実行中なら子のコマンド経路からキャンセルし、
     * キャンセル中なら待機する。いずれもハートビートに従う。ターンがキャンセル済み、またはキャンセル
     * が効いた後に失敗した場合は、子のクローズを受け付け、コミット済みの証拠による開始状態と併せて
     * stop_requested を理由とする cancelled に確定する。自然な結果が先に出ていればその結果を優先
     * する。通常の経路で完了ターンの結果を配信し、キャンセルが届かず失敗したターンは child_failed
     * に確定する。停止要求は記録に残り、この場合に限り false を返す。H4d-b。メッセージのターンも子
     * 自身の作業であり（決定 8）、API ターンにはならないため、ジャーナルも判定に使う。
     * 待機中または実行中のメッセージ入力は子のメッセージ経路で先に止め、API とメッセージを合わせて
     * 最も新しく確定したターンを結果とする。
     */
    private boolean stopChild(RelayRow row, long now) {
        String child = row.childSessionId() != null ? row.childSessionId()
                : relayStore.findLineageChild(row.tenantId(),
                        row.parentSessionId(), row.childRunId());
        if (child == null) {
            // Nothing minted: the run settles unstarted. The commit-time
            // verdict/mint gate refuses this pairing if a creation lands
            // first, and the deferred retry then names the child.
            // 子が作成されていなければ未開始で確定する。先に作成が成立した場合は、コミット時に判定と作成の
            // 整合を確認してこの組み合わせを拒否し、延期した再試行で子を特定する。
            settleStopped(row, null, false, true, false, now);
            return true;
        }
        ChildResultRelayStore.TurnLine turn = relayStore.latestTurn(
                row.tenantId(), child);
        if (turn == null) {
            throw new RelayRetry("child Session has no Turn yet");
        }
        boolean taskCompleted = "COMPLETED".equals(turn.status());
        // Only for a bound child: a creation whose answer was lost replays
        // through create(), which refuses a row whose finish was asked.
        // バインド済みの子にのみ適用する。作成応答を失った場合は create() を再生するが、終了要求のある行
        // では拒否される。
        if (taskCompleted && row.childSessionId() != null) {
            askMerge(row);
        }
        ChildResultRelayStore.JournalTurns journal =
                relayStore.hasSessionMessages(row.tenantId(), child)
                        ? relayStore.journalTurns(row.tenantId(), child)
                        : null;
        boolean messagesOwed = journal != null
                && journal.pendingMessageInputs() > 0;
        ChildResultRelayStore.SettledTurn last = journal == null ? null
                : journal.lastSettled();
        // A COMPLETED Turn, or a FAILED one no cancel ever reached, is the
        // child's own outcome and keeps its ordinary settlement. A Turn a
        // cancel took effect on (it entered CANCELLING) may still end
        // FAILED — a cancel landing mid-recovery fails the Turn — and that
        // end is the stop's: it settles cancelled like a CANCELLED one.
        // COMPLETED のターンや、一度もキャンセルが届かず FAILED になったターンは子自身の結果なので、
        // 通常どおり確定する。キャンセルが効いて CANCELLING に入った後でも、復旧中にキャンセルが届くと
        // FAILED で終了する場合がある。これは停止に起因する終了なので、CANCELLED と同様に cancelled
        // として確定する。
        String status = turn.status();
        boolean stoppedHere = "FAILED".equals(status)
                && relayStore.turnCancelRequested(row.tenantId(), child,
                        turn.turnId());
        if (last != null && "session_message".equals(last.source())
                && TERMINAL_TURNS.contains(status)) {
            // A message turn settled after the task: its end is the
            // child's, and only a cancelled one is the stop's.
            // タスクの後でメッセージターンが確定した。その終了が子の結果となり、そのターンがキャンセルされ
            // た場合にだけ停止による終了となる。
            status = "completed".equals(last.outcome()) ? "COMPLETED"
                    : "cancelled".equals(last.outcome()) ? "CANCELLED"
                            : "FAILED";
            stoppedHere = false;
        }
        if (messagesOwed && TERMINAL_TURNS.contains(turn.status())
                && now - journal.lastActivityAt() >= MESSAGE_TURN_WAIT_MS) {
            // A message input no turn took within the bound (a blocked
            // child) holds the stop no longer than it would hold the
            // settlement (decision 8): the stop takes effect, and the
            // child's close cancels what is left.
            // 子がブロックされ、制限時間内にどのターンもメッセージ入力を処理しなかった場合、結果確定を待つ
            // 期間を超えて停止を待たせない（決定 8）。停止を有効とし、残ったものは子のクローズでキャンセル
            // する。
            messagesOwed = false;
            status = "CANCELLED";
            stoppedHere = false;
        }
        if (!messagesOwed && ("COMPLETED".equals(status)
                || "FAILED".equals(status) && !stoppedHere)) {
            return false;
        }
        if (messagesOwed || !"CANCELLED".equals(status) && !stoppedHere) {
            RuntimeException stopFailure = null;
            if (messagesOwed) {
                // The child's waiting message inputs settle cancelled and a
                // message turn in flight is aborted; the journal shows when
                // nothing is left, on a later heartbeat.
                // 子の待機中のメッセージ入力はキャンセル済みで確定し、進行中のメッセージターンは中止する。
                // 何も残っていないことは、後続のハートビートでジャーナルを調べて確認できる。
                Map<String, Object> stop = new LinkedHashMap<>();
                stop.put("operationId", UUID.randomUUID().toString());
                stop.put("kind", "stop");
                // The stop goes first: its own load carries it, so a child
                // the Harness no longer holds is attached with its message
                // inputs stopped before the Turn cancel's load can start one.
                // 停止を先に行い、そのためのロードに要求を載せる。Harness が保持していない子でも、
                // ターンのキャンセル用ロードが入力を開始できるようになる前に、メッセージ入力を止めた状態で
                // 接続される。
                try {
                    harness.runMessageOperation(row.tenantId(), child, stop);
                } catch (HarnessHttpFailure error) {
                    // A child that waits on its recovery, is closing, or is
                    // out of cold-open slots takes no stop yet: the
                    // heartbeat asks again, spending no attempt, and the
                    // bound above ends the wait. A teardown that cannot
                    // finish escalates to hosted_session_teardown_blocked,
                    // which is a real fault and spends the attempt budget.
                    // 復旧を待っている子、終了中の子、コールドオープン枠に空きがない子はまだ停止できない。
                    // 試行回数を使わず次のハートビートで再度要求し、上記の上限で待機を打ち切る。
                    // 後片付けを完了できなければ hosted_session_teardown_blocked に移行する。
                    // これは実際の障害なので試行予算を使う。
                    if (!"hosted_turn_recovery_required"
                            .equals(error.getErrorCode())
                            && !"hosted_session_closing"
                                    .equals(error.getErrorCode())
                            && !"hosted_session_open_busy"
                                    .equals(error.getErrorCode())) {
                        stopFailure = error;
                    }
                } catch (RuntimeException error) {
                    stopFailure = error;
                }
            }
            // Only an accepted or running Turn takes the cancel; one that
            // is already cancelling owns its outcome — look again on the
            // heartbeat rather than re-driving a command with no effect.
            // キャンセルを送るのは受付済みまたは実行中のターンだけである。すでにキャンセル中なら結果はその
            // ターンに任せ、効果のないコマンドを送り直さず、次のハートビートで確認する。
            if ("ACCEPTED".equals(turn.status())
                    || "RUNNING".equals(turn.status())) {
                sessions.cancelChildTurn(row.tenantId(),
                        row.parentSessionId(), child, row.childRunId(),
                        turn.turnId());
            }
            if (stopFailure != null) {
                throw stopFailure;
            }
            relayStore.scheduleRetry(row, owner, now + HEARTBEAT_MS,
                    now + LEASE_MS, now);
            return true;
        }
        // A child the lineage names but the row never bound — its creation
        // answer was lost — is bound first: a finish recorded on an unbound
        // row would meet the creation's replay, which refuses a row whose
        // finish was asked, looping the stop into the give-up chain. The
        // stop stays committed; a later pass settles it bound.
        // 系譜に子があるのに行が未バインドなら、作成応答が失われているので先にバインドする。
        // 未バインドの行に終了要求を記録すると、作成の再生が終了を要求された行を拒否し、停止が断念時の
        // 経路を繰り返すことになる。停止要求のコミットは保持し、後の試行でバインド済みの状態から確定
        // する。
        if (row.childSessionId() == null) {
            relayStore.advance(row, owner, "binding", child, 0, null,
                    now + LEASE_MS, now);
            return true;
        }
        // The child's work was cancelled before any result. The settling revision
        // parses only over a chain whose attach committed, so the start
        // pairing comes from the record's own evidence, replayed if lost.
        // 結果が出る前に子の作業がキャンセルされた。確定リビジョンは接続をコミットした連鎖上でしか解析
        // できない。開始状態は記録自身の証拠と組み合わせ、失われていれば再生する。
        boolean started = reconcileAttach(row, child);
        boolean closed = closeChild(row, child, now);
        settleStopped(row, child, started, closed, taskCompleted, now);
        return true;
    }

    /**
     * The cancelled settlement of a stopped run, then its ledger close. A
     * worktree run's child Workspace is discarded (#13753 I2), unless its
     * task Turn completed before the stop (a message turn the stop
     * cancelled, or a message wait that ran out, ended the run): its merge
     * is asked instead, and the stop waits for the row's outcome, so a
     * merge never lands after the parent was told the run ended. A discard
     * that came first keeps its place and is never waited for.
     *
     * 停止した子実行をキャンセル済みで確定し、次に台帳を閉じる。worktree の子ワークスペースは破棄
     * する（#13753 I2）。ただし停止より先にタスクターンが完了し、後続のメッセージターンのキャンセル
     * またはメッセージ待機の期限で実行が終わった場合はマージを要求する。行が結果を記録するまで停止を
     * 待たせ、親に終了を伝えた後からマージが成立することを防ぐ。先に破棄要求があればそれを維持し、
     * 破棄の実行は待たない。
     */
    private void settleStopped(RelayRow row, String child, boolean started,
            boolean closed, boolean taskCompleted, long now) {
        if (!childWorkspaceFinished(row, taskCompleted)) {
            awaitMerge(row, now);
            return;
        }
        Map<String, Object> cancel = new LinkedHashMap<>();
        cancel.put("operationId", UUID.randomUUID().toString());
        cancel.put("kind", "close_scope");
        cancel.put("childRunId", row.childRunId());
        cancel.put("started", started);
        if (child != null && !started) {
            // A minted, never-started child dies named, as on the close
            // cascade: the lineage's own close story stays discoverable.
            // 終了の連鎖と同様、作成済みで未開始の子には識別情報を残して終了し、系譜上で子自身の終了の経緯
            // を追えるようにする。
            cancel.put("childSessionId", child);
        }
        harness.runChildOperation(row.tenantId(), row.parentSessionId(),
                cancel);
        finishOrRetainDebt(row, child, closed, "done",
                "stopped on its committed stop request", now);
    }

    /** The child Session still stands in an owning state: its row must
     * exist and be short of CLOSED/DELETED (a close already in flight
     *
     * 子セッションがまだ所有権を持つ状態にあるとは、その行が存在し、CLOSED や DELETED に達していない
     * ことをいう。クローズ進行中も含み、保持している受付はその処理を冪等に再生する。
     * counts — the retained admission replays it idempotently). */
    private boolean childSessionNeedsClose(String tenantId, String child) {
        String status = relayStore.sessionStatus(tenantId, child);
        return status != null && !"CLOSED".equals(status)
                && !"DELETED".equals(status);
    }

    private void create(RelayRow row, PendingChild pending, long now) {
        JsonNode body = readJson(relayStore.readResource(pending.tenantId(), pending.parentSessionId(),
                pending.recordResourceId()), "child run body");
        String inputResource = body.required("inputRef")
                .required("resourceId").asText();
        JsonNode envelope = readJson(
                relayStore.readResource(pending.tenantId(), pending.parentSessionId(), inputResource),
                "child launch envelope");
        // #13803 (K1): the record's kind selects the launch envelope —
        // never its shape: a child_agent launch is a prompt, a workflow
        // launch is the workflow the parent pinned and its arguments. A
        // body written before the kind taxonomy has no kind field; such a
        // row is a child agent by construction, so the default is not a
        // guess — only a present kind selects another envelope.
        // #13803（K1）。起動のエンベロープは記録の構造から推測せず、種類で選ぶ。child_agent はプロンプト
        // を渡し、workflow は親が固定したワークフロー定義と引数を渡す。分類導入前に書かれた本体には
        // kind がないが、そのような行は作成時点で必ず子エージェントであり、既定値は推測ではない。
        // 別のエンベロープを使うのは、その種類が指定されている場合だけである。
        String kind = body.path("kind").asText("child_agent");
        CommandAdmission admission;
        switch (kind) {
            case "workflow" -> {
                JsonNode definition = envelope.required("definition");
                JsonNode args = envelope.get("args");
                try {
                    admission = sessions.createWorkflowChildSession(
                            pending.tenantId(), pending.parentSessionId(),
                            pending.childRunId(),
                            definition.required("definitionId").asText(),
                            definition.required("definitionRevision").asLong(),
                            definition.required("definitionDigest").asText(),
                            envelope.required("script").asText(),
                            args == null || args.isNull() ? null
                                    : mapper.convertValue(args, Object.class));
                } catch (ManagedAgentException refused) {
                    if ("child_parent_unavailable".equals(refused.getCode())) {
                        failCreation(row, refused.getCode(), now);
                        return;
                    }
                    throw refused;
                }
            }
            case "child_agent" -> {
                String description = envelope.required("description").asText();
                String prompt = envelope.required("prompt").asText();
                JsonNode predecessor = body.path("predecessorChildRunId");
                if (predecessor.isTextual()) {
                    prompt = continuationPrompt(pending,
                            predecessor.textValue(), prompt);
                }
                String workspaceMode = childWorkspaceMode(body);
                String declared = body.path("workspaceMode").asText();
                if (workspaceMode == null && !declared.isEmpty()
                        && !"shared".equals(declared)) {
                    // A mode this relay does not know is never run as
                    // shared: a child meant to be isolated must not get
                    // the parent's tree.
                    // 中継が認識していないモードを shared として実行してはならない。分離する予定の子に親の作業
                    // ツリーを渡さないためである。
                    failCreation(row, "child workspace mode " + declared
                            + " is not served here", now);
                    return;
                }
                boolean isolated = workspaceMode != null;
                if (isolated && !childWorkspaceReady(row, workspaceMode,
                        now)) {
                    return;
                }
                try {
                    admission = envelope.has("publicLaunch")
                            ? sessions.createPublicChildSession(pending.tenantId(), pending.parentSessionId(),
                                    pending.childRunId(), description, prompt, envelope.required("publicLaunch"))
                            : sessions.createChildSession(pending.tenantId(), pending.parentSessionId(),
                                    pending.childRunId(), description, prompt, isolated);
                } catch (ManagedAgentException refused) {
                    // A new child only (a replay answers before this
                    // check): the row moved off the parent's binding or was
                    // asked to finish since it read ready, and it never
                    // becomes ready again.
                    // 新たな子にのみ適用する。再生ならこの検査より前に応答する。準備完了を読み取った後に行が親
                    // のバインディングから離れたか、終了が要求されたため、今後再び準備完了にはならない。
                    if ("child_parent_unavailable".equals(refused.getCode())) {
                        failCreation(row, refused.getCode(), now);
                        return;
                    }
                    if (!isolated || !"child_workspace_not_ready"
                            .equals(refused.getCode())) {
                        throw refused;
                    }
                    failCreation(row, refused.getCode(), now);
                    return;
                }
            }
            default -> throw new IllegalStateException(
                    "child result relay cannot create kind " + kind);
        }
        relayStore.advance(row, owner, "binding", admission.sessionId(), 0,
                null, now + LEASE_MS, now);
    }

    /**
     * H4d-b: a continuation runs in a new child Session, so its first input
     * carries the chain's history — each earlier run's instruction and
     * result from the parent's own committed records, oldest first — and
     * then the new instruction. The history is bounded below the Hosted
     * prompt bound by leaving the oldest runs out (the newest one is cut
     * instead when it alone does not fit), and it is composed only from
     * committed records, so a replayed creation names the same input.
     *
     * H4d-b。続行は新しい子セッションで行うため、最初の入力には連鎖の履歴を載せる。
     * 親にコミットされた記録から以前の各実行の指示と結果を古い順に並べ、最後に新しい指示を置く。
     * 古い実行から省いて Hosted のプロンプト上限未満に収める。最新の実行一つだけでも入らない場合は
     * その内容を切り詰める。コミット済みの記録だけから組み立てるため、作成を再生しても入力は同一で
     * ある。
     */
    private String continuationPrompt(PendingChild pending,
            String predecessorId, String message) {
        List<String[]> runs = new ArrayList<>();
        String id = predecessorId;
        while (id != null && runs.size() < CONTINUATION_CHAIN_LIMIT) {
            JsonNode run = relayStore.childRunBody(pending.tenantId(),
                    pending.parentSessionId(), id);
            if (run == null || !run.path("resultRef").isObject()) {
                throw new RelayRetry("continued run " + id
                        + " has no readable result yet");
            }
            String instruction = readJson(relayStore.readResource(
                    pending.tenantId(), pending.parentSessionId(), run.required("inputRef")
                            .required("resourceId").asText()),
                    "continued run's launch envelope")
                    .required("prompt").asText();
            String result = relayStore.readResource(pending.tenantId(), pending.parentSessionId(),
                    run.required("resultRef").required("resourceId")
                            .asText());
            if (result == null) {
                throw new RelayRetry("continued run " + id
                        + "'s result is not readable yet");
            }
            // The earlier texts are data inside the history's own markup:
            // escaped, so no earlier result can close a block or forge the
            // next instruction.
            // 以前のテキストは履歴のマークアップ内のデータとしてエスケープする。過去の結果がブロックを閉じ
            // たり、次の指示を偽装したりできないようにする。
            runs.add(new String[] {escapeXml(instruction), escapeXml(result)});
            JsonNode previous = run.path("predecessorChildRunId");
            id = previous.isTextual() ? previous.textValue() : null;
        }
        String head = "This continues your earlier work on this task. Your"
                + " earlier instructions and results follow, oldest first;"
                + " the oldest are left out when they do not fit.\n\n";
        String tail = "Your next instruction:\n" + message;
        int budget = CONTINUATION_INPUT_BYTES - jsonBytes(head + tail);
        List<String> blocks = new ArrayList<>();
        for (String[] run : runs) {
            String block = earlierRun(run[0], run[1]);
            if (jsonBytes(block) <= budget) {
                blocks.add(block);
                budget -= jsonBytes(block);
                continue;
            }
            if (blocks.isEmpty()) {
                String instruction = fit(run[0], budget / 3);
                blocks.add(earlierRun(instruction, fit(run[1],
                        budget - jsonBytes(earlierRun(instruction, "")))));
            }
            break;
        }
        Collections.reverse(blocks);
        return head + String.join("", blocks) + tail;
    }

    private static String earlierRun(String instruction, String result) {
        return "<earlier-run>\n<instruction>\n" + instruction
                + "\n</instruction>\n<result>\n" + result
                + "\n</result>\n</earlier-run>\n\n";
    }

    /** The longest code-point prefix of {@code text} that fits {@code
     * budget} JSON bytes together with its truncation marker, never ending
     *
     * 切り詰めを示すマーカーを含めて JSON のバイト予算 budget に収まる、text の最長の先頭部分を
     * コードポイント単位で求める。エスケープした実体参照の途中では切らない。
     * inside an escaped entity. */
    private String fit(String text, int budget) {
        String marker = "\n… (truncated)";
        if (jsonBytes(text) <= budget) {
            return text;
        }
        int[] points = text.codePoints().toArray();
        int low = 0;
        int high = points.length;
        while (low < high) {
            int middle = (low + high + 1) >>> 1;
            if (jsonBytes(new String(points, 0, middle) + marker) <= budget) {
                low = middle;
            } else {
                high = middle - 1;
            }
        }
        String kept = new String(points, 0, low);
        int entity = kept.lastIndexOf('&');
        if (entity > kept.lastIndexOf(';')) {
            kept = kept.substring(0, entity);
        }
        return kept + marker;
    }

    private static String escapeXml(String text) {
        return StringUtils.replaceEach(text, new String[] {"&", "<", ">"},
                new String[] {"&amp;", "&lt;", "&gt;"});
    }

    /**
     * The run's fixed `workspaceMode`, when it names a child Workspace: a
     * `worktree` that merges back (#13753 I2) or a read-only `snapshot`
     * that is always discarded (I3). Null for a `shared` run.
     *
     * 子ワークスペースを使う場合の固定済み workspaceMode。worktree は親へマージし（#13753 I2）、
     * 読み取り専用の snapshot は必ず破棄する（I3）。shared の実行なら null。
     */
    private static String childWorkspaceMode(JsonNode body) {
        String mode = body.path("workspaceMode").asText();
        return ChildWorkspaceStore.WORKTREE.equals(mode)
                || ChildWorkspaceStore.SNAPSHOT.equals(mode) ? mode : null;
    }

    /**
     * An isolated run's child Workspace before its child exists (#13753 I2),
     * a worktree or a snapshot alike (I3):
     * the preparation is requested, never run here — the child Workspace
     * scan runs its Git — and looked at again on the heartbeat at no cost.
     * A ready Workspace lets the creation go on. One that can never become
     * ready (a refused layout, a blocked preparation, a host without the
     * capability, a parent without a binding) settles the run as a
     * creation that never started, and its row is asked to discard.
     *
     * 分離実行では子ができる前に子ワークスペースを用意する。worktree（#13753 I2）と snapshot（I3）に
     * 共通である。ここでは準備を要求するだけで、Git 操作は子ワークスペースの走査が行う。
     * ハートビートで試行回数を使わず再確認し、準備ができたら作成を続ける。レイアウトの拒否、
     * 準備のブロック、ホスト機能の不足、親のバインディングの欠如など、準備が完了し得ない場合は未開始
     * の作成として実行を確定し、行の破棄を要求する。
     */
    private boolean childWorkspaceReady(RelayRow row, String workspaceMode,
            long now) {
        ChildWorkspaceStore.Row workspace;
        try {
            workspace = childWorkspaces.request(row.tenantId(),
                    row.parentSessionId(), row.childRunId(), workspaceMode);
        } catch (ManagedAgentException refused) {
            if (!"child_workspace_unsupported".equals(refused.getCode())
                    && !"child_parent_unavailable".equals(refused.getCode())) {
                throw refused;
            }
            // A row an earlier attempt admitted still owes its discard,
            // which needs no capability to record (failCreation asks).
            // 以前の試行で受け付けた行には、まだ破棄が必要である。要求は機能がなくても記録でき、
            // failCreation が要求する。
            failCreation(row, refused.getCode(), now);
            return false;
        }
        switch (workspace.state()) {
            case ChildWorkspaceStore.READY -> {
                if (workspace.finishRequest() == null) {
                    return true;
                }
                // A creation never binds a row whose finish was asked; a
                // merge asked first yields to the discard.
                // 終了が要求された行には新規の子をバインドしない。マージが先に要求されていても、この場合は
                // 破棄を優先する。
                failCreation(row, "child Workspace finish requested before"
                        + " its child", now);
                return false;
            }
            case ChildWorkspaceStore.PREPARING -> {
                relayStore.scheduleRetry(row, owner, now + HEARTBEAT_MS,
                        now + LEASE_MS, now);
                return false;
            }
            default -> {
                failCreation(row, workspace.outcomeCode() == null
                        ? "child Workspace " + workspace.state()
                        : workspace.outcomeCode(), now);
                return false;
            }
        }
    }

    /**
     * The run never started: no child exists, so nothing is owed a close,
     * and its child Workspace is asked to discard. A child whose creation
     * answer was lost is not that: the ordinary retries and the give-up
     * chain settle it as started.
     *
     * 実行が一度も始まらず子が存在しない場合、クローズの必要はなく、子ワークスペースの破棄を要求
     * する。子の作成応答を失った場合はこれに該当せず、通常の再試行と断念時の処理で開始済みとして確定
     * する。
     */
    private void failCreation(RelayRow row, String reason, long now) {
        if (relayStore.findLineageChild(row.tenantId(), row.parentSessionId(),
                row.childRunId()) != null) {
            throw new RelayRetry("a child exists for a creation judged"
                    + " unable to start");
        }
        discardChildWorkspace(row);
        Map<String, Object> fail = new LinkedHashMap<>();
        fail.put("operationId", UUID.randomUUID().toString());
        fail.put("kind", "fail");
        fail.put("childRunId", row.childRunId());
        fail.put("stopReason", "creation_failed");
        fail.put("started", false);
        harness.runChildOperation(row.tenantId(), row.parentSessionId(), fail);
        relayStore.classify(row, owner, "done",
                "child Workspace not prepared: " + reason, now);
    }

    /**
     * Asks the run's child Workspace, if it has one, to discard (#13753
     * I2). The request is durable and runs once the child Session is
     * closed; a refusal meaning the row already settled — merged,
     * discarded, a merge already running, no row at all — is not owed.
     *
     * 実行に子ワークスペースがあれば破棄を要求する（#13753 I2）。要求は永続化し、子セッションが閉じ
     * た後で実行する。マージ済み、破棄済み、マージ進行中、または行が存在しないなど、行が決着済みで
     * あることを示す拒否なら追加作業はない。
     */
    private void discardChildWorkspace(RelayRow row) {
        if (childWorkspaces.find(row.tenantId(), row.parentSessionId(),
                row.childRunId()) == null) {
            return;
        }
        try {
            childWorkspaces.requestFinish(row.tenantId(), row.parentSessionId(),
                    row.childRunId(), ChildWorkspaceStore.DISCARD);
        } catch (ManagedAgentException refused) {
            if (!SETTLED_FINISH_REFUSALS.contains(refused.getCode())) {
                throw refused;
            }
        }
    }

    /** The receipt's conflict paths, JSON-encoded, stay within this. （受領記録内の競合パスを JSON エンコードしたサイズはこの上限に収める。） */
    static final int MAX_RECEIPT_PATH_BYTES = 16 * 1024;

    private int jsonBytes(String text) {
        try {
            return mapper.writeValueAsBytes(text).length;
        } catch (JsonProcessingException error) {
            throw new IllegalStateException("A conflict path is not serializable", error);
        }
    }

    /**
     * Settles a finished run's child Workspace (#13753 I2): a merge already
     * asked keeps its place, a child that completed a Turn has its work
     * merged (as a shared child's writes would stay), and any other end
     * discards. A snapshot has no work to keep and always discards (I3).
     * Refusals meaning the row already settled are not owed.
     * Answers whether the run may settle now: a merge holds it until the
     * row records the outcome, so the merge never lands after the parent
     * was told the run ended; a discard is never waited for.
     *
     * 完了した実行の子ワークスペースの扱いを確定する（#13753 I2）。すでに要求したマージを優先し、
     * ターンが完了した子の変更は共有の子の書き込みと同様にマージして残し、他の終了理由なら破棄する。
     * snapshot には保存すべき変更がないため必ず破棄する（I3）。決着済みを示す拒否には追加作業が
     * ない。ここでは実行を今確定してよいかを返す。マージは行に結果が記録されるまで待ち、親が終了を知
     * った後に成立することを防ぐ。破棄は待たない。
     */
    private boolean childWorkspaceFinished(RelayRow row, boolean completed) {
        ChildWorkspaceStore.Row workspace = childWorkspaces.find(
                row.tenantId(), row.parentSessionId(), row.childRunId());
        if (workspace == null) {
            return true;
        }
        if (!ChildWorkspaceStore.MERGE.equals(workspace.finishRequest())) {
            try {
                workspace = childWorkspaces.requestFinish(row.tenantId(),
                        row.parentSessionId(), row.childRunId(),
                        completed && !workspace.snapshot()
                                ? ChildWorkspaceStore.MERGE
                                : ChildWorkspaceStore.DISCARD);
            } catch (ManagedAgentException refused) {
                if (!SETTLED_FINISH_REFUSALS.contains(refused.getCode())) {
                    throw refused;
                }
                return true;
            }
        }
        return !ChildWorkspaceStore.MERGE.equals(workspace.finishRequest())
                || workspace.outcomeCode() != null;
    }

    /**
     * A merge the run waits for (#13753 I2) is looked at again on the
     * heartbeat at no cost, or at the close-debt cadence on a host that
     * cannot run it — one without the close capability or without child
     * Workspace steps — until a host that can records the outcome.
     *
     * 実行がマージ待ちの場合（#13753 I2）、試行回数を使わずハートビートで再確認する。
     * クローズ機能または子ワークスペースの処理がなく、マージを実行できないホストではクローズ未処理時
     * の長い間隔で再確認する。対応ホストが結果を記録するまで続ける。
     */
    private void awaitMerge(RelayRow row, long now) {
        long wait = childCloses.closeSupported() && childWorkspaces.capable()
                ? HEARTBEAT_MS : CLOSE_DEBT_IDLE_MS;
        // The hold costs no attempt and writes nothing else: name what the
        // run waits for. The slow cadence means no host here can run the
        // merge, so it warns; a heartbeat wait is a merge in flight, which
        // lands within scans.
        // 待機では試行回数を使わず、他の書き込みも行わない。実行が何を待っているかを示す。
        // 長い間隔の場合はここにマージを行えるホストがないため警告する。通常のハートビートで待つのは
        // マージが進行中で、走査によって完了する場合である。
        String waiting = "child result relay waits for its child Workspace's"
                + " merge tenant={} parent={} run={} nextLookMillis={}";
        if (wait == CLOSE_DEBT_IDLE_MS) {
            LOG.warn(waiting, row.tenantId(), row.parentSessionId(),
                    row.childRunId(), wait);
        } else {
            LOG.debug(waiting, row.tenantId(), row.parentSessionId(),
                    row.childRunId(), wait);
        }
        relayStore.scheduleRetry(row, owner, now + wait, now + LEASE_MS, now);
    }

    /**
     * Records the merge of a worktree child as soon as its task Turn is
     * seen completed (#13753 I2), even while message turns still run:
     * whatever ends the run later merges that work, so a parent's close
     * meanwhile pins it instead of discarding it. Only recorded, never
     * waited for here; the row runs it once the child is closed. A snapshot
     * never merges (I3).
     *
     * worktree の子のタスクターンが完了したと観測できた時点で、メッセージターンがまだ動いていても
     * マージ要求を記録する（#13753 I2）。後の終了理由を問わずその変更はマージするため、途中で親が閉
     * じても破棄せず保持できる。ここでは記録だけを行い、待たない。行は子が閉じた後で実行する。
     * snapshot はマージしない（I3）。
     */
    private void askMerge(RelayRow row) {
        ChildWorkspaceStore.Row workspace = childWorkspaces.find(
                row.tenantId(), row.parentSessionId(), row.childRunId());
        if (workspace == null || workspace.snapshot()
                || workspace.finishRequest() != null
                || !ChildWorkspaceStore.READY.equals(workspace.state())) {
            return;
        }
        try {
            childWorkspaces.requestFinish(row.tenantId(), row.parentSessionId(),
                    row.childRunId(), ChildWorkspaceStore.MERGE);
        } catch (ManagedAgentException refused) {
            // A discard that came first keeps its place.
            // 破棄が先に要求されていれば、その要求を維持する。
            if (!SETTLED_FINISH_REFUSALS.contains(refused.getCode())) {
                throw refused;
            }
        }
    }

    private static final Set<String> SETTLED_FINISH_REFUSALS =
            Set.of("child_workspace_conflict",
                    "child_workspace_finishing", "child_workspace_not_found");

    private void bind(RelayRow row, long now) {
        if (row.childSessionId() == null) {
            relayStore.advance(row, owner, "creating", null, 0,
                    "creation answer lost", now + LEASE_MS, now);
            return;
        }
        // The physical Runtime binding exists from the construction of the
        // child's Hosted tool turn — a child that answers end-to-end in
        // plain text holds one without ever acquiring a tool Session.
        // 子の Hosted ツールターンを構築した時点で物理ランタイムバインディングが存在する。
        // 最初から最後までプレーンテキストで応答した子でも、一度もツールセッションを取得せずにこの
        // バインディングを保持している。
        RuntimeBindingRecord binding = broker == null ? null
                : broker.findLatestBindingByHarnessSession(row.tenantId(),
                        row.childSessionId());
        if (binding == null) {
            // A binding that never appears is not always a wait: the child's
            // Session load can fail before it acquires a Runtime at all (a
            // refused profile, an unreadable inherited configuration), and
            // the coordinator then settles that Turn FAILED with no dispatch
            // ever sent. Such a child will never bind, and `watching` -- the
            // only arm that reads the child's Turn -- is unreachable from
            // here, so retrying the binding alone would hide a decided
            // failure until the parent's Turn hits its deadline with no
            // output at all (#17261). Read the Turn the same way `watch`
            // does and let the proven pre-admission terminal shape settle
            // through the ordinary give-up chain, which already pairs
            // `creation_failed` with the child's own committed evidence.
            // A live Turn (enqueued, or dispatched) is still a genuine wait:
            // only preAdmissionTerminal() may decide anything here.
            // バインディングが現れないからといって、常に待てばよいとは限らない。プロファイルの拒否や継承
            // 設定の読み取り失敗などにより、子のセッションのロードがランタイム取得前に失敗することがある。
            // コーディネーターは何もディスパッチせず、ターンを FAILED で確定する。この子は以後もバインドさ
            // れず、子のターンを読む唯一の watching 経路にもここからは進めない。バインドだけを再試行
            // すると、決着済みの失敗が隠れ、親ターンは何も出力しないまま期限に達する（#17261）。watch
            // と同様にターンを読み、受付前に終端となったことが確認できれば、creation_failed と子自身の
            // コミット済みの証拠を組み合わせる通常の断念経路で確定する。キュー済み・ディスパッチ済みで生存
            // 中のターンは引き続き待機する。ここで判定できるのは preAdmissionTerminal() だけである。
            ChildResultRelayStore.TurnLine childTurn = relayStore.latestTurn(
                    row.tenantId(), row.childSessionId());
            if (childTurn != null && childTurn.preAdmissionTerminal()) {
                settleThenClassifyGaveUp(row, new RelayRetry(
                        "child Turn " + childTurn.status()
                                + " before admission without a Runtime"
                                + " binding: " + childTurn.errorCode()), now);
                return;
            }
            throw new RelayRetry("child runtime binding is not visible yet");
        }
        String generation = Long.toString(binding.getGeneration());
        Map<String, Object> operation = new LinkedHashMap<>();
        operation.put("operationId", UUID.randomUUID().toString());
        operation.put("kind", "dispatch_started");
        operation.put("childRunId", row.childRunId());
        operation.put("dispatchId", row.creationKey());
        operation.put("runtimeBindingId", binding.getBindingId());
        operation.put("generation", generation);
        harness.runChildOperation(row.tenantId(), row.parentSessionId(),
                operation);
        Map<String, Object> attach = new LinkedHashMap<>();
        attach.put("operationId", UUID.randomUUID().toString());
        attach.put("kind", "attach");
        attach.put("childRunId", row.childRunId());
        attach.put("childSessionId", row.childSessionId());
        harness.runChildOperation(row.tenantId(), row.parentSessionId(),
                attach);
        relayStore.advance(row, owner, "watching", row.childSessionId(), 0,
                null, now + LEASE_MS, now);
    }

    private void watch(RelayRow row, PendingChild pending, long now) {
        if (row.childSessionId() == null) {
            relayStore.advance(row, owner, "creating", null, 0,
                    "creation answer lost", now + LEASE_MS, now);
            return;
        }
        ChildResultRelayStore.TurnLine turn = relayStore.latestTurn(
                row.tenantId(), row.childSessionId());
        if (turn == null) {
            throw new RelayRetry("child Session has no Turn yet");
        }
        String status = turn.status();
        String turnId = turn.turnId();
        long completedAt = turn.completedAt() == null ? 0L
                : turn.completedAt();
        // #14387: the coordinator refused to re-drive this workflow Turn —
        // the Harness generation running it was lost and the in-process
        // run's outcome stays unwitnessed. Settle the record blocked and
        // classify unknown: never re-executed, never failed as if its
        // outcome were observed. A CANCELLING Turn keeps its mark but is
        // the coordinator's in-flight cancel — its real end is the user's
        // cancel settlement, so the blocked branch waits it out.
        // #14387。ワークフローターンを実行していた Harness の世代が失われ、プロセス内での結果を観測でき
        // ないため、コーディネーターが再実行を拒否した。記録はブロック状態で確定し、unknown に分類する。
        // 再実行も、結果が分かったかのような失敗扱いも行わない。CANCELLING のターンには印が残るが、
        // これはコーディネーターがキャンセルを処理中で、本当の終了はユーザーのキャンセルが確定したときで
        // ある。ブロック経路はそれを待つ。
        if (!TERMINAL_TURNS.contains(status)
                && !"CANCELLING".equals(status)
                && AgentStateStore.WORKFLOW_RECOVERY_BLOCKED.equals(
                        turn.errorCode())) {
            settleRecoveryBlocked(row, now);
            return;
        }
        boolean journalTurn = false;
        Integer messageCount = null;
        if ("COMPLETED".equals(status) || "CANCELLED".equals(status)
                || "FAILED".equals(status)) {
            if ("COMPLETED".equals(status)) {
                askMerge(row);
            }
            // H4d-b: the child's result is its newest settled API or message
            // turn, and only once nothing on its edge is still on its way.
            // The journal is read first: a turn that messages the parent
            // commits that outbox entry before it settles, so the edge read
            // after it misses nothing a settled turn sent. A message waiting
            // for its turn holds the settlement — the message relay's
            // reconciliation reloads a child a replaced Harness dropped —
            // but not past MESSAGE_TURN_WAIT_MS without any journal event.
            // H4d-b。子の結果は、API とメッセージを合わせて最も新しく確定したターンの結果であり、
            // 親子間に配信途中のものがなくなって初めて確定する。まずジャーナルを読む。親にメッセージを送る
            // ターンは確定前に送信箱の項目をコミットするため、その後に親子間の配信を読めば、確定済みターン
            // が送ったものを取りこぼさない。処理するターンを待つメッセージがあれば確定を待たせる。
            // 交代した Harness が子を手放した場合はメッセージ中継が照合時に再ロードする。
            // ただしジャーナルに何のイベントもないまま MESSAGE_TURN_WAIT_MS を超えては待たない。
            ChildResultRelayStore.JournalTurns journal = journalTurns(row);
            if (journal != null && journal.pendingMessageInputs() > 0) {
                if (now - journal.lastActivityAt() < MESSAGE_TURN_WAIT_MS) {
                    relayStore.scheduleRetry(row, owner, now + HEARTBEAT_MS,
                            now + LEASE_MS, now);
                    return;
                }
                // The wait ran out with a message the child never answered:
                // it fails, never settling from an earlier turn's result,
                // which would report the message as acted on.
                // 子が応答しなかったメッセージを残して待機期限に達したため、失敗とする。以前のターンの結果で
                // 確定してはならない。そうすると、そのメッセージに対応したことになってしまう。
                status = "FAILED";
            } else if (journal != null) {
                ChildResultRelayStore.SettledTurn last = journal.lastSettled();
                if (last != null && "session_message".equals(last.source())) {
                    status = "completed".equals(last.outcome()) ? "COMPLETED"
                            : "FAILED";
                    turnId = last.turnId();
                    completedAt = last.settledAt();
                    journalTurn = true;
                }
            }
            ChildResultRelayStore.EdgeMessages edge = relayStore.edgeMessages(
                    row.tenantId(), row.parentSessionId(), row.childRunId(),
                    row.childSessionId());
            // A parent's message the child received after the journal read
            // is one that read never saw waiting: watch again.
            // ジャーナルの読み取り後に子が親のメッセージを受け取った。先ほどの読み取りではそのメッセージの
            // 待機を観測していないため、もう一度確認する。
            boolean unseen = edge.receivedToChild().stream().anyMatch(
                    input -> journal == null
                            || !journal.messageInputs().contains(input));
            if (edge.undelivered() > 0 || unseen) {
                relayStore.scheduleRetry(row, owner, now + HEARTBEAT_MS,
                        now + LEASE_MS, now);
                return;
            }
            messageCount = edge.toChild();
        }
        try {
            settleFrom(row, pending, status, turnId, completedAt, journalTurn,
                    messageCount, "COMPLETED".equals(turn.status()), now);
        } catch (HarnessHttpFailure error) {
            if (!"child_messages_pending".equals(error.getErrorCode())) {
                throw error;
            }
            // A message opened after the reads above: watch again.
            // 上の読み取りの後でメッセージが開かれた。もう一度確認する。
            relayStore.scheduleRetry(row, owner, now + HEARTBEAT_MS,
                    now + LEASE_MS, now);
        }
    }

    /** The child's journal turns, or null for a child that holds no
     * session message: no message turn ran there, so H4b's API Turn result
     *
     * 子のジャーナルにあるターンを返す。セッションメッセージを持たない子では null を返す。
     * そこでメッセージターンが動いたことはないため、H4b の API ターンの結果が有効で、ジャーナルは読
     * まない。
     * stands and its journal is never read. */
    private ChildResultRelayStore.JournalTurns journalTurns(RelayRow row) {
        if (!relayStore.hasSessionMessages(row.tenantId(),
                row.childSessionId())) {
            return null;
        }
        return relayStore.journalTurns(row.tenantId(), row.childSessionId());
    }

    private void settleFrom(RelayRow row, PendingChild pending,
            String status, String turnId, long completedAt,
            boolean journalTurn, Integer messageCount, boolean taskCompleted,
            long now) {
        if (settledAlready(row, pending, status, now)) {
            return;
        }
        switch (status) {
            case "COMPLETED" -> complete(row, pending, status, turnId,
                    completedAt, journalTurn, messageCount, now);
            case "CANCELLED", "FAILED" -> {
                // Close before the fail commit: a faltered admission now
                // parks the row while delivery is still discoverable; the
                // fail commit itself moves delivery to `cancelled`, which
                // the discovery page keeps surfacing until the close has
                // durably admitted and classify lands. A host without the
                // close capability at all settles on time and keeps the
                // debt as close_debt instead.
                // 失敗をコミットする前に子のクローズを受け付ける。受付が失敗しても配信がまだ探索対象の間に行
                // を保留できる。失敗のコミットは配信を cancelled に変えるが、クローズの受付が永続化され分類
                // が書き込まれるまで、探索ページはその行を表示し続ける。クローズ機能がまったくないホストでは
                // 予定どおり確定し、残る作業を close_debt として保持する。
                boolean closed = closeFinishedChild(row, now);
                // A child whose task Turn completed before a message turn
                // failed, or before a message it never answered ran out,
                // keeps its work as a give-up after a completed Turn does;
                // a merge asked earlier keeps its place. Either lands before
                // the failure is told.
                // メッセージターンが失敗する前、または未応答のメッセージが期限に達する前にタスクターンが完了
                // していた子は、ターン完了後に結果の取得を断念した場合と同様に作業内容を残す。
                // マージの要求が先にあればそれを優先する。どちらの場合も失敗を伝える前に変更を反映する。
                if (!childWorkspaceFinished(row, taskCompleted)) {
                    awaitMerge(row, now);
                    return;
                }
                Map<String, Object> fail = new LinkedHashMap<>();
                fail.put("operationId", UUID.randomUUID().toString());
                fail.put("kind", "fail");
                fail.put("childRunId", row.childRunId());
                fail.put("stopReason", "child_failed");
                fail.put("started", true);
                if (messageCount != null) {
                    fail.put("messageCount", messageCount);
                }
                harness.runChildOperation(row.tenantId(),
                        row.parentSessionId(), fail);
                finishOrRetainDebt(row, row.childSessionId(), closed, "done",
                        "child Turn " + status, now);
            }
            // A running child is not a failed watch: look again after the
            // scan gap instead of eating the attempt budget — the lifetime
            // cap measures failures, never a child's own runtime.
            // 子が稼働中であることは監視の失敗ではない。試行予算を消費せず、走査間隔を空けて再確認する。
            // 全期間を通す上限が測るのは失敗回数であり、子自身の実行時間ではない。
            default -> relayStore.scheduleRetry(row, owner,
                    now + HEARTBEAT_MS,
                    now + LEASE_MS, now);
        }
    }

    /**
     * #14387: the workflow child whose Harness generation was lost. The
     * execution's outcome is unwitnessed, so the record settles blocked —
     * {@code recovery_blocked} over {@code outcome_unknown} — never
     * re-executed, never failed as if observed. The close rides the same
     * capability rules as a failure's, and the ledger classifies unknown:
     * no result was ever proven.
     *
     * #14387。Harness の世代を失ったワークフローの子では実行結果を観測できない。
     * 記録を outcome_unknown に対する recovery_blocked で確定し、再実行せず、結果を観測したかのよう
     * に失敗とも扱わない。クローズには失敗時と同じ機能条件を適用し、結果は一度も証明されていないため
     * 台帳では unknown に分類する。
     */
    private void settleRecoveryBlocked(RelayRow row, long now) {
        boolean closed = closeFinishedChild(row, now);
        // The workflow child shares the parent's workspace, so no merge is
        // owed — but the check is the settlement's, not the kind's: a
        // future isolated workflow child must wait for its discard here.
        // ワークフローの子は親のワークスペースを共有するのでマージは不要である。ただしこの検査は種別では
        // なく確定処理に属する。将来ワークフローの子が分離されれば、その破棄をここで待つ必要がある。
        if (!childWorkspaceFinished(row, false)) {
            awaitMerge(row, now);
            return;
        }
        Map<String, Object> blocked = new LinkedHashMap<>();
        blocked.put("operationId", UUID.randomUUID().toString());
        blocked.put("kind", "recovery_blocked");
        blocked.put("childRunId", row.childRunId());
        blocked.put("childSessionId", row.childSessionId());
        blocked.put("reason", "runtime_lost");
        harness.runChildOperation(row.tenantId(), row.parentSessionId(),
                blocked);
        finishOrRetainDebt(row, row.childSessionId(), closed, "unknown",
                "workflow Turn recovery blocked", now);
    }

    /**
     * A settlement already committed (its reply was lost) stands: the
     * newest turn may have moved since, and a recomputed one — a result
     * over a failure, a failure over a result — would only conflict with
     * it. A committed result goes on to its acceptance; a committed
     * failure only owes the close and the classification.
     *
     * 応答を失っていても、すでにコミットした確定結果は維持する。その後に最新ターンが進んだ場合、
     * 再計算して失敗の上に結果を、あるいは結果の上に失敗を書けば既存の確定と競合する。
     * コミット済みの結果は受付へ進む。コミット済みの失敗で残るのはクローズと分類だけである。
     */
    private boolean settledAlready(RelayRow row, PendingChild pending,
            String status, long now) {
        if (!"COMPLETED".equals(status) && !"CANCELLED".equals(status)
                && !"FAILED".equals(status)) {
            return false;
        }
        JsonNode settled = relayStore.childRunBody(row.tenantId(),
                row.parentSessionId(), row.childRunId());
        if (settled == null) {
            return false;
        }
        if (settled.path("resultRef").isObject()) {
            accept(row, pending, now);
            return true;
        }
        if ("failed".equals(settled.path("run").path("state").asText())) {
            boolean closed = closeFinishedChild(row, now);
            // Asks the discard; the answer is dropped because the failure
            // is already told: nothing is left to wait for.
            // 破棄を要求するが、応答は使わない。失敗はすでに伝えてあり、待つべきものは残っていない。
            childWorkspaceFinished(row, false);
            finishOrRetainDebt(row, row.childSessionId(), closed, "done",
                    "child run already failed", now);
            return true;
        }
        return false;
    }

    private void complete(RelayRow row, PendingChild pending, String status,
            String turnId, long completedAt, boolean journalTurn,
            Integer messageCount, long now) {
        // A merge already asked and still owed holds the result on its
        // own: wait without re-reading the result text, which the quota
        // arm measures with a full copy. The close admission stays ahead
        // of the wait — the merge runs only once the child is closed.
        // すでに要求済みで未完了のマージがあれば、それだけで結果を保留する。上限を調べる経路が全文を
        // コピーして計測するため、結果テキストを読み直さずに待つ。マージは子の終了後にしか動かないので、
        // クローズの受付は待機より前に置く。
        ChildWorkspaceStore.Row owed = childWorkspaces.find(row.tenantId(),
                row.parentSessionId(), row.childRunId());
        if (owed != null
                && ChildWorkspaceStore.MERGE.equals(owed.finishRequest())
                && owed.outcomeCode() == null) {
            closeFinishedChild(row, now);
            awaitMerge(row, now);
            return;
        }
        String text = journalTurn
                ? relayStore.journalTurnText(row.tenantId(),
                        row.childSessionId(), turnId)
                : relayStore.terminalResultText(row.tenantId(),
                        row.childSessionId(), turnId);
        if (text == null) {
            throw new RelayRetry(
                    "child Turn settled without an assistant result");
        }
        if (text.getBytes(StandardCharsets.UTF_8).length > MAX_RESULT_BYTES) {
            // The same done-arm debt as every sibling: the close lands
            // before any classification — and before the fail commit that
            // moves delivery to `cancelled` — so a faltered admission can
            // never strand the child Session behind a terminal row.
            // 他の終了経路と同じく、どの分類よりも先に、また配信を cancelled に変える失敗のコミットよりも
            // 先に、クローズを受け付ける。そうすれば受付が失敗しても子セッションが終端行の後に取り残され
            // ない。
            boolean closed = closeFinishedChild(row, now);
            // The child completed: an over-bound answer is no reason to
            // lose its work, which lands before the failure is told.
            // 子は完了済みである。応答の大きさが上限を超えたことを理由に子の作業内容を失わず、失敗を伝える
            // 前に反映する。
            if (!childWorkspaceFinished(row, true)) {
                awaitMerge(row, now);
                return;
            }
            Map<String, Object> quota = new LinkedHashMap<>();
            quota.put("operationId", UUID.randomUUID().toString());
            quota.put("kind", "fail");
            quota.put("childRunId", row.childRunId());
            quota.put("stopReason", "quota_exceeded");
            quota.put("reason", "byte_limit");
            quota.put("started", true);
            harness.runChildOperation(row.tenantId(), row.parentSessionId(),
                    quota);
            finishOrRetainDebt(row, row.childSessionId(), closed, "done",
                    "child result exceeds the copy bound", now);
            return;
        }
        JsonNode body = readJson(relayStore.readResource(pending.tenantId(), pending.parentSessionId(),
                pending.recordResourceId()), "child run body");
        ObjectNode receiptJson = mapper.createObjectNode()
                .put("childSessionId", row.childSessionId())
                .put("turnId", turnId)
                .put("status", status)
                .put("completedAt", completedAt);
        String workspaceMode = childWorkspaceMode(body);
        if (ChildWorkspaceStore.WORKTREE.equals(workspaceMode)) {
            JsonNode workspace = mergedChildWorkspace(row, now);
            if (workspace == null) {
                return;
            }
            receiptJson.set("workspace", workspace);
        } else if (ChildWorkspaceStore.SNAPSHOT.equals(workspaceMode)) {
            // A snapshot changed nothing (#13753 I3): its copy is discarded
            // once the child closes, nothing waits for that, and the
            // receipt has nothing to report.
            // snapshot は何も変更していない（#13753 I3）。子が閉じた後で複製を破棄するが、その完了を待つ
            // ものはなく、受領記録にも報告する内容はない。
            discardChildWorkspace(row);
        }
        String receipt = receiptJson.toString();
        Map<String, Object> commit = new LinkedHashMap<>();
        commit.put("operationId", UUID.randomUUID().toString());
        commit.put("kind", "commit_result");
        commit.put("childRunId", row.childRunId());
        commit.put("result", text);
        commit.put("receipt", receipt);
        if (messageCount != null) {
            commit.put("messageCount", messageCount);
        }
        harness.runChildOperation(row.tenantId(), row.parentSessionId(),
                commit);
        accept(row, pending, now);
    }

    /** The acceptance of a committed result, on its completion arm. （コミット済みの結果を、その起動時に決まった完了経路で受け付ける。） */
    private void accept(RelayRow row, PendingChild pending, long now) {
        // The acceptance rides the launch's own completion arm: a sent
        // child wakes the parent with a durable notification input; a
        // foreground child's acceptance commits alone and its answer
        // arrives through the original tool result, never a second wake.
        // 受付は起動自身の完了経路を使う。送信済みの子は永続化した通知入力によって親を起こす。
        // フォアグラウンドの子では受付だけをコミットし、応答は元のツール結果で届くため、二度目の起動通知
        // は送らない。
        JsonNode body = readJson(relayStore.readResource(pending.tenantId(), pending.parentSessionId(),
                pending.recordResourceId()), "child run body");
        boolean background = "sent"
                .equals(body.required("completion").asText());
        Map<String, Object> accept = new LinkedHashMap<>();
        accept.put("operationId", UUID.randomUUID().toString());
        accept.put("kind", "accept");
        accept.put("childRunId", row.childRunId());
        if (background) {
            JsonNode envelope = readJson(
                    relayStore.readResource(pending.tenantId(), pending.parentSessionId(), body
                            .required("inputRef").required("resourceId")
                            .asText()),
                    "child launch envelope");
            // The wake's label: a child agent carries its description, a
            // workflow names the pinned definition (#13803 K1). The kind
            // default matches create(): a body with no kind field is a
            // child agent written before the taxonomy.
            // 親を起こす通知のラベル。子エージェントは説明文を、ワークフローは固定済みの定義名を使う
            // （#13803 K1）。種類の既定値は create() と同じで、kind フィールドのない本体は分類導入前に記録
            // された子エージェントである。
            String description = "workflow".equals(
                    body.path("kind").asText("child_agent"))
                    ? envelope.required("definition")
                                    .required("definitionId").asText()
                            + "@"
                            + envelope.required("definition")
                                    .required("definitionRevision").asLong()
                    : envelope.required("description").asText();
            Map<String, Object> notification = new LinkedHashMap<>();
            notification.put("description", description);
            accept.put("notification", notification);
        }
        harness.runChildOperation(row.tenantId(), row.parentSessionId(),
                accept);
        relayStore.advance(row, owner, "delivering", row.childSessionId(), 0,
                null, now + LEASE_MS, now);
    }

    /**
     * A completed worktree child merges before its result is committed
     * (#13753 I2): the merge is requested and the child's close admitted —
     * the merge runs once the child is closed — and the relay looks again
     * on the heartbeat, at no cost, until the row records an outcome. That
     * outcome becomes the receipt's `workspace`, built only from fields a
     * later discard leaves alone, so a replayed commit is byte-equal.
     * Answers null while the outcome is still owed. A host that lost its
     * close capability, or runs no child Workspace steps, waits at the
     * close-debt cadence: its merge cannot run here, and a result committed
     * without it would hide the child's work.
     *
     * 完了した worktree の子では、結果をコミットする前にマージする（#13753 I2）。マージを要求して子
     * のクローズを受け付け、子の終了後にマージが動く。行に結果が記録されるまで、中継は試行回数を使わ
     * ずハートビートで再確認する。その結果を受領記録の workspace に使う。後で破棄しても変わらない
     * フィールドだけから作るため、コミットを再生してもバイト列が一致する。結果がまだなければ null
     * を返す。クローズ機能を失った、または子ワークスペースの処理を行わないホストでは、
     * 未処理のクローズと同じ間隔で待つ。ここではマージを実行できず、先に結果をコミットすれば子の作業
     * 内容が隠れてしまう。
     */
    private JsonNode mergedChildWorkspace(RelayRow row, long now) {
        ChildWorkspaceStore.Row workspace = childWorkspaces.find(
                row.tenantId(), row.parentSessionId(), row.childRunId());
        if (workspace == null) {
            throw new RelayRetry("worktree child has no child Workspace row");
        }
        if (workspace.outcomeCode() == null) {
            // Asked even on a host that cannot close the child: the request
            // is durable, so a parent's close meanwhile pins the work.
            // 子を閉じられないホストでも要求を記録する。要求は永続化されるので、その間に親が閉じても作業
            // 内容を保持できる。
            try {
                childWorkspaces.requestFinish(row.tenantId(),
                        row.parentSessionId(), row.childRunId(),
                        ChildWorkspaceStore.MERGE);
            } catch (ManagedAgentException refused) {
                // A discard asked first (the parent closing) keeps its
                // place: the row then reports `discarded`.
                // 親が終了中で破棄が先に要求されていれば、それを優先し、行は discarded を報告する。
                if (!"child_workspace_conflict".equals(refused.getCode())) {
                    throw refused;
                }
            }
            closeFinishedChild(row, now);
            awaitMerge(row, now);
            return null;
        }
        String code = workspace.outcomeCode();
        String outcome = switch (code) {
            case "merged", "conflicted", "discarded" -> code;
            default -> "blocked";
        };
        ObjectNode receipt = mapper.createObjectNode()
                .put("mode", "worktree")
                .put("childWorkspaceId", workspace.childWorkspaceId())
                .put("outcome", outcome)
                .put("code", code);
        if ("conflicted".equals(outcome)) {
            // The paths are names the child chose: their bytes are bounded
            // so the receipt always fits the parent's inline resource.
            // パス名は子が選ぶ。受領記録が親のインラインリソースに必ず収まるよう、名前のバイト長を制限
            // する。
            var paths = receipt.putArray("conflictPaths");
            int bytes = 0;
            int omitted = 0;
            for (String path : workspace.conflictPaths()) {
                int size = jsonBytes(path) + 1;
                if (omitted > 0 || bytes + size > MAX_RECEIPT_PATH_BYTES) {
                    omitted++;
                    continue;
                }
                bytes += size;
                paths.add(path);
            }
            if (omitted > 0) {
                receipt.put("omittedConflictPaths", omitted);
            }
        }
        if (!"merged".equals(outcome) && workspace.resultCommit() != null) {
            receipt.put("resultRef", ChildWorktreeOperations.PIN_PREFIX
                    + workspace.childWorkspaceId() + "/result");
        }
        return receipt;
    }

    private void deliver(RelayRow row, long now) {
        if (row.childSessionId() != null && relayStore.childOwesHandover(
                row.tenantId(), row.childSessionId())) {
            // H4d-b: a message the child sent after the settlement's reads
            // (a later wake turn) still leaves before its Session closes;
            // the message relay's give-up bounds the wait.
            // H4d-b。確定処理の読み取り後に子が送ったメッセージ（後続の起動通知に対応するターン）も、
            // 子セッションを閉じる前に送り出す。待機の上限はメッセージ中継が断念する時点で決まる。
            relayStore.scheduleRetry(row, owner, now + HEARTBEAT_MS,
                    now + LEASE_MS, now);
            return;
        }
        Map<String, Object> accepted = new LinkedHashMap<>();
        accepted.put("operationId", UUID.randomUUID().toString());
        accepted.put("kind", "mark_accepted");
        accepted.put("childRunId", row.childRunId());
        harness.runChildOperation(row.tenantId(), row.parentSessionId(),
                accepted);
        boolean closed = closeFinishedChild(row, now);
        finishOrRetainDebt(row, row.childSessionId(), closed, "done", null,
                now);
    }

    /** A run whose classification would be durable `done` owes its child
     * Session the close first: a `done` committed before that admission
     * exists would park the child with nothing owed anywhere — no ledger
     * scan and no operation row could ever find it again. The admission
     * is idempotent, a faltherd is owed and retried via the ordinary
     * relay defer, never settled on suspicion. A host that cannot close
     * Workspace Sessions at all differs from a faltered admission: no
     * retry here can ever land the close, so the settlement must not wait
     * on it — the caller retains the debt instead (false), parked as a
     * discoverable `close_debt` row that a later capable scan discharges.
     * Returns false only then; anything else either admitted or had no
     *
     * 永続的な分類が done になる実行は、先に子セッションのクローズを受け付けなければならない。
     * その前に done をコミットすると、どこにも未処理作業がなくなり、台帳の走査にも操作行にも現れず、
     * 子が取り残される。受付は冪等であり、失敗すれば未処理のまま通常の中継の延期経路で再試行し、
     * 推測で確定しない。ワークスペースのセッションをまったく閉じられないホストは受付失敗とは異なる。
     * そのホスト上で何度試しても終了できないため確定を待たせず、呼び出し元が債務を保持する
     * （false）。探索可能な close_debt 行として保留し、後の対応ホストによる走査が処理する。false
     * を返すのはこの場合だけで、他は受付済みか、閉じる子がなかった場合である。
     * child to close. */
    private boolean closeFinishedChild(RelayRow row, long now) {
        return closeChild(row, row.childSessionId(), now);
    }

    /** {@link #closeFinishedChild} for a child the row may not name yet. （行に子の識別情報がまだない場合に使う closeFinishedChild。） */
    private boolean closeChild(RelayRow row, String child, long now) {
        if (child == null) {
            return true;
        }
        if (!childCloses.closeSupported()) {
            return false;
        }
        try {
            childCloses.admitChildClose(row.tenantId(),
                    row.parentSessionId(), child, row.childRunId());
        } catch (RuntimeException error) {
            relayStore.advance(row, owner, row.state(), child,
                    0, "child close admission faltered",
                    now + LEASE_MS, now);
            LOG.warn("child result relay's close admission for a done child"
                            + " faltered tenant={} parent={} run={} child={}"
                            + " — owed, retried on the ledger row; failure={}",
                    row.tenantId(), row.parentSessionId(), row.childRunId(),
                    child, error.getMessage());
            throw error;
        }
        return true;
    }

    /** The terminal write of every settled arm: the row retires to its
     * proven classification either way. With its close admitted that is
     * all; without close capability the settled record already freed its
     * quota and the parent's next Turn, so only the close debt stays —
     * parked due on the heartbeat, named by the child id, still claimed,
     * and still discoverable, because a settled parent record is not the
     * child Session's close and discarding it would strand the ACTIVE
     * child with no durable owner anywhere. The classification never
     *
     * 各確定経路の終端の書き込み。行はいずれの場合も証拠に基づく分類に移る。クローズを受け付けていれ
     * ばそこで終わる。クローズ機能がなければ、記録の確定により割り当てと親の次のターンはすでに解放さ
     * れ、残るのはクローズだけである。子 ID を記録し、処理権と探索可能な状態を維持してハートビートで
     * 処理できるように保留する。親の記録の確定で子セッションが閉じたわけではなく、破棄すると ACTIVE
     * な子が永続的な所有者なしで取り残される。分類はそのホストの機能に依存せず、unknown の実行は
     * unknown のままである。
     * depends on that capability: an `unknown` run stays `unknown`. */
    private void finishOrRetainDebt(RelayRow row, String child,
            boolean closed, String classification, String lastError,
            long now) {
        if (closed) {
            relayStore.classify(row, owner, classification, lastError, now);
            return;
        }
        relayStore.retainCloseDebt(row, owner, classification, child,
                now + HEARTBEAT_MS,
                "close debt retained: host cannot close a Workspace Session",
                now + LEASE_MS, now);
    }

    /** A retained close debt owes exactly one verb: admit the durable
     * close. No capability yet is a wait, not a failure — look again on
     * the heartbeat without eating the attempt budget; a faltered
     * admission parks as ever; the admission lands → terminal, with the
     * prior error line kept, because the record's own settled revision
     *
     * 残されたクローズの作業は、永続的な終了要求を受け付けることだけである。機能がまだないのは失敗
     * ではなく待機であり、予算を使わずハートビートで再確認する。受付が失敗すれば通常どおり保留し、
     * 受付が成立すれば以前のエラーの記録を残して終端とする。どちらの場合も、消費の有無を示す根拠は
     * この台帳の状態ではなく、実行記録自身の確定リビジョンである。
     * (never this ledger state) is the consumption truth either way. */
    private void dischargeCloseDebt(RelayRow row, long now) {
        if (row.childSessionId() == null) {
            relayStore.classify(row, owner, "done", row.lastError(), now);
            return;
        }
        if (!childCloses.closeSupported()) {
            relayStore.scheduleRetry(row, owner, now + CLOSE_DEBT_IDLE_MS,
                    now + LEASE_MS, now);
            return;
        }
        // A debt whose child no longer stands is discharged by fact, not
        // retried by suspicion: admission would refuse permanently, and
        // nothing but this re-read can tell the two apart for days.
        // 対象の子がもはや存続していなければ、その事実に基づきクローズの未処理作業を解消する。
        // 推測で再試行しない。受付は恒久的に拒否されるため、この読み直しをしないと何日経っても両者を区別
        // できない。
        if (!childSessionNeedsClose(row.tenantId(), row.childSessionId())) {
            relayStore.classify(row, owner, "done", row.lastError(), now);
            return;
        }
        try {
            childCloses.admitChildClose(row.tenantId(),
                    row.parentSessionId(), row.childSessionId(),
                    row.childRunId());
        } catch (RuntimeException error) {
            relayStore.advance(row, owner, "close_debt", row.childSessionId(),
                    0, "child close admission faltered", now + LEASE_MS,
                    now);
            LOG.warn("child result relay's close-debt discharge faltered"
                            + " tenant={} parent={} run={} child={} — owed,"
                            + " retried on the ledger row; failure={}",
                    row.tenantId(), row.parentSessionId(), row.childRunId(),
                    row.childSessionId(), error.getMessage());
            throw error;
        }
        relayStore.classify(row, owner, "done", row.lastError(), now);
    }

    private void defer(RelayRow row, RuntimeException error, long now) {
        if (row.attempts() + 1 >= MAX_ATTEMPTS
                && !"close_debt".equals(row.state())) {
            // The close and the parent settlement outlive the bounded
            // retries, and this row is their only durable holder: the
            // give-up chain owes and retries on any refusal instead of
            // retiring the ledger with the debt still airborne.
            // クローズと親の確定は、有界な再試行を使い切っても必要で、その義務を永続的に保持するのはこの行
            // だけである。断念時の経路では、どこで拒否されても未処理作業を残して再試行し、処理が残ったまま
            // 台帳行を終了させない。
            settleThenClassifyGaveUp(row, error, now);
            return;
        }
        long delay = Math.min(300_000L,
                1_000L * (1L << Math.min(row.attempts(), 8)));
        relayStore.defer(row, owner, now + delay, error.getMessage(),
                now + LEASE_MS, now);
    }

    /**
     * The give-up chain, attach truth first: the replayed `attach` op IS
     * the parent's committed dispatch/attach evidence — a replay landing
     * means the record really attached (the owed step commits cleanly
     * even after its reply was lost, and the ledger's own walk never
     * decides). Then the ordinary close admission, the settle with that
     * pairing, and only then the classification. Any refusal anywhere
     * owes through the ordinary defer; the row never retires with the
     * debt airborne. A host without close capability at all settles the
     * parent record on time (the give-up and its pairing are proven
     * facts, not capability-held) and retires the walk under its own
     * `unknown`; the settlement is nobody's close, so the owed admission
     * parks beside that classification on its own close-debt row, still
     * discoverable — the debt never stands in for the result's truth.
     * A worktree run whose merge was asked is the exception (#13753 I2):
     * the merge needs the child closed and holds the settlement, so that
     * run waits for a host that can close it.
     *
     * 断念時の処理は、まず接続の事実を確認する。attach 操作の再生が親にコミットされたディスパッチと
     * 接続の証拠であり、成立すれば記録は実際に接続段階に達している。前回の応答を失っていても必要な
     * 段階は正しくコミットされ、台帳側の進行状態だけで決まることはない。次に通常のクローズを
     * 受け付け、確認した開始状態と組み合わせて確定し、最後に分類する。途中の拒否はどれも通常の延期
     * 経路に残し、債務を残したまま台帳行を終えない。クローズ機能がないホストでも、断念と開始状態は
     * 機能に左右されない確定済みの事実なので、親の記録を予定どおり確定し、自身の unknown 分類で処理
     * を終える。結果確定はクローズそのものではない。必要な受付は分類に添えた独立の探索可能な
     * close_debt 行に残し、それを結果の真偽の代わりに使わない。マージが要求された worktree
     * の実行は例外である（#13753 I2）。マージは子が閉じてから実行され、結果確定の前提になるので、
     * クローズ可能なホストを待つ。
     */
    private void settleThenClassifyGaveUp(RelayRow row,
            RuntimeException error, long now) {
        String resolvedChild;
        boolean closed;
        try {
            // Resolve the child BEFORE choosing the failure proof: a lost
            // relay session id is not evidence that execution never
            // began — the committed lineage row names the same child.
            // 子の特定を失敗の証拠の選択より先に行う。中継がセッション ID を失っていても、実行が始まらなか
            // った証拠にはならない。コミット済みの系譜行から同じ子を特定できる。
            String child = row.childSessionId() != null ? row.childSessionId()
                    : relayStore.findLineageChild(row.tenantId(),
                            row.parentSessionId(), row.childRunId());
            boolean started = reconcileAttach(row, child);
            // A no-child proof read before the create side resumed is only
            // pre-collapse evidence: a creation committing between that
            // read and this request turns creation_failed into a wrong
            // verdict over a running child. At the commit seam, re-read
            // what the file side can prove now; new evidence owes one more
            // bounded wait instead of the confidently wrong pairing.
            // 作成側が再開する前に読んだ「子がいない」という証拠は、その時点だけのものである。
            // その読み取りと今回の要求の間に作成がコミットされれば、creation_failed は稼働中の子に対する誤
            // った判定になる。コミットの境界でファイル側が現在証明できる事実を読み直す。
            // 新しい証拠があれば、誤った組み合わせを確定せず、上限付きでさらに一度待つ。
            if (!started) {
                String lateChild = relayStore.findLineageChild(row.tenantId(),
                        row.parentSessionId(), row.childRunId());
                if (lateChild != null && !lateChild.equals(child)) {
                    throw new RelayRetry("child lineage materialized after"
                            + " the no-child proof");
                }
            }
            // One read of the capability feeds both decisions: reading it
            // twice could flip between the admit order and the retention
            // flag and silently lose the debt either way.
            // 機能の有無を一度だけ読んで二つの判定に使う。別々に読むと、受付の順序と未処理作業を保持する
            // フラグの評価の間に値が変わり、どちらの方向でも作業が黙って失われ得る。
            boolean closeActionable = child != null
                    && childCloses.closeSupported();
            closed = child == null || closeActionable;
            if (closeActionable) {
                childCloses.admitChildClose(row.tenantId(),
                        row.parentSessionId(), child, row.childRunId());
            }
            // Giving up on the result never discards a bound child's
            // completed work: it lands as a shared child's writes would,
            // before the failure is told. A child the row never bound —
            // its creation answer was lost — is discarded instead: the
            // hold a merge would owe leaves the row `creating`, so the
            // next scan re-enters this chain and never settles.
            // 結果の取得を断念しても、バインド済みの子が完了した作業は破棄しない。共有の子の書き込みと
            // 同様、失敗を伝える前に反映する。作成応答を失い、行が一度もバインドされなかった子は破棄する。
            // この場合マージ待ちにすると行が creating のままになり、次の走査で同じ断念経路に入り続けて確定
            // できない。
            ChildResultRelayStore.TurnLine last = child == null ? null
                    : relayStore.latestTurn(row.tenantId(), child);
            if (!childWorkspaceFinished(row, row.childSessionId() != null
                    && last != null && "COMPLETED".equals(last.status()))) {
                awaitMerge(row, now);
                return;
            }
            Map<String, Object> fail = new LinkedHashMap<>();
            fail.put("operationId", UUID.randomUUID().toString());
            fail.put("kind", "fail");
            fail.put("childRunId", row.childRunId());
            fail.put("stopReason", started ? "child_failed" : "creation_failed");
            fail.put("started", started);
            if (child != null) {
                // A minted child dies named: the terminal verdict carries
                // the Session the creation committed, so the close owed
                // it is never invented out of the ledger's absence later.
                // 作成済みの子は識別情報を残して終了する。終端の判定には作成時にコミットしたセッションを含
                // め、後から台帳上の欠落だけで必要なクローズを推測で作り出さないようにする。
                fail.put("childSessionId", child);
            }
            harness.runChildOperation(row.tenantId(), row.parentSessionId(),
                    fail);
            resolvedChild = child;
        } catch (RuntimeException settlementError) {
            LOG.warn("child result relay's give-up chain owes and retries"
                            + " tenant={} parent={} run={} — the row keeps"
                            + " the debt; failure={}", row.tenantId(),
                    row.parentSessionId(), row.childRunId(),
                    settlementError.getMessage(), settlementError);
            relayStore.defer(row, owner,
                    now + Math.min(300_000L,
                            1_000L * (1L << Math.min(row.attempts(), 8))),
                    settlementError.getMessage(), now + LEASE_MS, now);
            return;
        }
        finishOrRetainDebt(row, resolvedChild, closed, "unknown",
                error.getMessage(), now);
        LOG.warn("child result relay gives up tenant={} parent={}"
                        + " run={} after={} failure={} closeDebt={}",
                row.tenantId(), row.parentSessionId(), row.childRunId(),
                row.attempts(), error.getMessage(), !closed);
    }

    /**
     * Whether the parent's committed record PROVES the run started, read
     * from the record itself, never guessed from a wire answer. Rows
     * past the watch already proved it by their committed walk. A run
     * whose record still sits at `intent` never dispatched — `intent`'s
     * own successors are `dispatch_started` and `not_started_proven`,
     * and refusing code like `child_operation_...` carries no start
     * evidence whether 409 too, or sketchier. The window that committed
     * its child but lost the chain replays from the same evidence the
     * coordinator uses: the lineage names the child, the binding tells
     * the physical identity — anything unprovable simply defers, never
     * inventedverdicts.
     *
     * 実行開始を証明できるかは、親にコミットされた記録そのものから確認し、通信上の応答で推測しない。
     * 監視段階を過ぎた行にはコミット済みの経路による証拠がある。記録がまだ intent
     * にあればディスパッチされていない。intent に続けるのは dispatch_started か not_started_proven
     * であり、child_operation_... のような拒否コードが 409 であっても、さらに不明確な応答でも、
     * 開始の証拠にはならない。子をコミットした後に遷移記録を失った場合はコーディネーターと同じ証拠
     * から再生する。系譜で子を、バインディングで物理的な識別情報を確認し、確かめられない場合は判定を
     * 作り出さず延期する。
     */
    private boolean reconcileAttach(RelayRow row, String child) {
        if ("watching".equals(row.state()) || "delivering".equals(row.state())) {
            return true;
        }
        String execution = relayStore.executionState(row.tenantId(),
                row.parentSessionId(), row.childRunId());
        if (execution == null) {
            // Nothing written about the run at all: absence of commit
            // evidence itself is the proof of never-started.
            // 実行については何も書き込まれていない。コミットの証拠がないこと自体が、未開始の証拠となる。
            return false;
        }
        if ("not_started_proven".equals(execution)) {
            // The record already carries its own never-started proof:
            // the only truthful pairing left is the unstarted one.
            // 記録にはすでに未開始の証明があり、証拠と整合する組み合わせは未開始のものだけである。
            return false;
        }
        if ("intent".equals(execution)) {
            ChildResultRelayStore.TurnLine childTurn = child == null ? null
                    : relayStore.latestTurn(row.tenantId(), child);
            if (childTurn != null && !childTurn.dispatched()
                    && !childTurn.preAdmissionTerminal()) {
                // The Turn is enqueued, not failed: a live Turn with an
                // outstanding outcome shares the undispatched shape with
                // the terminal one, and a pairing minted ahead of it is
                // the same false verdict with better timing — the give-up
                // owes the bounded wait until the coordinator settles the
                // admission one way or the other.
                // ターンはキューにあり失敗していない。結果待ちの生存中のターンも終端ターンと同じく未
                // ディスパッチの形を取り得る。先に組み合わせを決めても時期が早まるだけで同じ誤判定になる。
                // 断念時の処理では、コーディネーターが受付の成否を確定するまで上限付きで待つ。
                throw new RelayRetry("child Turn admitted but its"
                        + " admission never landed yet");
            }
            RuntimeBindingRecord binding = child == null ? null
                    : broker.findLatestBindingByHarnessSessionAnyState(
                            row.tenantId(), child);
            if ((childTurn != null && childTurn.dispatched())
                    || binding != null) {
                // Dispatch evidence of one honest kind or the other: the
                // proven G3 pair, or the historical binding row — the
                // reset mark cannot disprove what it proves (G3 withdraws
                // the mark after a lost reply, and a terminal status never
                // upgrades that reset to proof of non-admission, R25).
                // The chain replays dispatch first (intent allows exactly
                // that successor), then the attach — from the binding's
                // own identity, warmth never required to rebuild a record.
                // ディスパッチの証拠は、確認済みの G3 の組か、過去のバインディング行のいずれかである。
                // 送信の印をリセットしても、後者が示す事実は否定できない。G3 では応答を失うと印を取り消す
                // が、終端ステータスもその取り消しを未受付の証拠に変えることはない（R25）。
                // 連鎖はまずディスパッチを再生し、次に接続を再生する。intent から進めるのはそのディスパッチ
                // だけである。記録の再構築にはバインディング自身の識別情報を使い、現在稼働できる状態かどうか
                // は問わない。
                if (binding == null) {
                    throw new RelayRetry("child provably dispatched, yet"
                            + " its binding's own dispatch is not an honest"
                            + " chain");
                }
                Map<String, Object> dispatch = new LinkedHashMap<>();
                dispatch.put("operationId", UUID.randomUUID().toString());
                dispatch.put("kind", "dispatch_started");
                dispatch.put("childRunId", row.childRunId());
                dispatch.put("dispatchId", row.creationKey());
                dispatch.put("runtimeBindingId", binding.getBindingId());
                dispatch.put("generation",
                        Long.toString(binding.getGeneration()));
                harness.runChildOperation(row.tenantId(),
                        row.parentSessionId(), dispatch);
                attachReplay(row, child);
                return true;
            }
            // Record truth: truly nothing ever dispatched — the
            // `creation_failed` pairing is the lawful verdict here.
            // 記録上、一度もディスパッチされたものがない。ここで成立する判定は creation_failed
            // との組み合わせである。
            return false;
        }
        if ("dispatch_started".equals(execution)) {
            // Just the ack was lost: a replay of attach is the same
            // command, owning the same truth the record confirms now.
            // 失われたのは確認応答だけである。attach を再生しても同一のコマンドであり、記録がいま確認して
            // いるのと同じ事実を表す。
            attachReplay(row, child);
            return true;
        }
        // running_attached or past it: the record confirms alone.
        // running_attached またはそれ以降の段階なら、記録だけで確認できる。
        return true;
    }

    private void attachReplay(RelayRow row, String child) {
        Map<String, Object> attach = new LinkedHashMap<>();
        attach.put("operationId", UUID.randomUUID().toString());
        attach.put("kind", "attach");
        attach.put("childRunId", row.childRunId());
        attach.put("childSessionId", child);
        harness.runChildOperation(row.tenantId(), row.parentSessionId(),
                attach);
    }

    private JsonNode readJson(String content, String label) {
        if (content == null) {
            throw new RelayRetry(label + " is not readable yet");
        }
        try {
            return mapper.readTree(content);
        } catch (Exception error) {
            throw new IllegalStateException(label + " is unreadable", error);
        }
    }

    private static final class RelayRetry extends RuntimeException {
        RelayRetry(String message) {
            super(message);
        }
    }
}
