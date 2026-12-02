package com.alibaba.qwen.code.managedagent.event;

import com.alibaba.qwen.code.managedagent.contracts.event.ManagedEventEnvelope;
import com.alibaba.qwen.code.managedagent.contracts.event.ManagedEventEnvelopes;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.repository.TransportConsumerStore;
import com.alibaba.qwen.code.managedagent.repository.TransportConsumerStore.WakeFence;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import java.io.Closeable;
import java.util.Optional;
import java.util.concurrent.Executor;
import java.util.concurrent.RejectedExecutionException;
import java.util.function.Consumer;

/**
 * The wake consumer role (design 2026-10-04-managed-agent-event-transport,
 * phase MQ2c): a delivered {@code wake.requested} envelope is only a hint to
 * look at SQL sooner. Every check below reads SQL truth; the envelope only
 * names which Session to look at, and only a wake SQL can show — committed,
 * in the journal's own workspace, on an open Session nobody holds — is
 * attempted. The attempt loads the Session into this node's Harness through
 * the new-work admission, and the Harness's writer acquisition is the
 * activation fence: it, not the message, decides whether this node may act.
 *
 * <p>The SQL checks and the claim run on the listener thread; the load, a
 * Harness round trip, runs on a small bounded pool, because the bootstrap
 * lane is one ordered LiteTopic and a load held on its listener would delay
 * every other Session's wake. Every outcome is final for the message (the
 * consumer always acknowledges). A wake a notice missed — lost, or claimed
 * and then not loaded — recovers exactly as with the transport off: the
 * independent SQL wake recovery scan discovers committed unconsumed inputs
 * after writer loss, and a loaded Session's wake pump runs what its journal
 * holds. The scan excludes private CSI and sources outside its admitted six;
 * those retain their source-ledger/dispatcher recovery. See
 * {@code docs/design/2026-10-18-hosted-wake-recovery.md} for the boundary.
 * Source relays continue their own delivery work. A claim never blocks a later wake: the
 * watermark refuses only its own and older sequences.
 *
 * ウェイク通知のコンシューマー（2026-10-04-managed-agent-event-transport の MQ2c）。
 * wake.requested は SQL を早めに調べるきっかけにすぎず、通知は調べる Session だけを示す。
 * 各判定を SQL で行い、ジャーナルと同じ Workspace にコミット済みで、開いており所有者がいない
 * Session のウェイクだけを試す。新規作業の受け入れ経路を通してこのノードの Harness に Session
 * を読み込ませ、Harness が書き込み権を取得できたかを起動のフェンスとする。ノードが処理できるかを
 * 決めるのはメッセージではない。SQL 検査と処理権取得はリスナースレッドで行う。
 * 初期化経路は順序付きの LiteTopic が1本なので、他の全 Session のウェイクを遅らせないよう、
 * Harness との往復がある読み込みは小規模で上限付きのプールで行う。どの結果でもそのメッセージの
 * 処理は完了し、確認応答を返す。通知を失った場合や処理権取得後に読み込めなかった場合も復旧は転送
 * 無効時と同じである。独立した SQL ウェイク復旧走査が書き込み主体の消失後にコミット済みの未消費
 * 入力を発見し、読み込み済みの Session は自身のウェイク処理でジャーナルの入力を実行する。
 * 非公開 CSI と許可対象の6ソース以外は走査の対象外で、ソース台帳またはディスパッチャーが復旧
 * する。境界はdocs/design/2026-10-18-hosted-wake-recovery.mdを参照。ソースの中継側も自身の配送
 * 処理を続ける。処理済み位置が拒否するのは取得済みと同じか古いシーケンスだけなので、
 * 新しいウェイクは妨げない。
 */
public class TransportWakeActivator implements Closeable {
    private static final Logger LOG = LoggerFactory.getLogger(
            TransportWakeActivator.class);
    private static final int LOAD_THREADS = 4;
    private static final int LOAD_QUEUE = 256;

    /** What one delivered wake came to on the listener thread. （リスナースレッドでウェイク通知1件を処理した結果。） */
    public enum Outcome {
        /** Not a journal wake: nothing for this role. （ジャーナルのウェイクではないため、この役割の処理対象外。） */
        NOT_A_WAKE,
        /** No Session or no journal: nothing SQL can show. （Session またはジャーナルがなく、SQL で確認できるものがない。） */
        UNKNOWN_SESSION,
        /** The envelope's workspace contradicts the journal's.
         * エンベロープの Workspace がジャーナルの Workspace と一致しない。
         */
        WORKSPACE_MISMATCH,
        /** The sequence is beyond what the journal has committed. （シーケンスがジャーナルのコミット済み位置より先にある。） */
        NOT_VISIBLE,
        /** The Session is closing, closed, or its journal is retired. （Session が終了処理中か終了済み、またはジャーナルが廃止済みである。） */
        SETTLED,
        /** A live writer holds the Session; its own wake pump runs the input.
         * 有効な書き込み主体が Session を保持しており、その主体のウェイク処理が入力を実行する。
         */
        OWNED,
        /** A clean suspension's stamp shows nothing due now; the backstop owns the next attempt.
         * 正常な中断の記録によれば今すぐ実行するものはない。次の試行は補完の走査が担う。
         */
        NOT_DUE,
        /** This Harness cannot load Sessions now. （この Harness は現在 Session を読み込めない。） */
        UNAVAILABLE,
        /** Redelivered, duplicated or older than an already-claimed wake. （再配送、重複、または取得済みウェイクより古い通知である。） */
        DUPLICATE,
        /** Claimed, and the load handed to the load pool. （処理権を取得し、読込用プールへ渡した。） */
        SCHEDULED,
        /** Claimed, but the load pool was full; SQL scan or source-ledger recovery applies.
         * 処理権は取ったが読込用プールは満杯だった。SQL 走査またはソース台帳からの復旧に委ねる。
         */
        DROPPED
    }

    /** What a scheduled load came to. （スケジュールされた読み込みの結果。） */
    public enum LoadOutcome {
        /** This node loaded the Session. （このノードが Session を読み込んだ。） */
        ACTIVATED,
        /** The load failed and SQL now shows another live writer. （読み込みに失敗し、現在の SQL は別の有効な書き込み主体を示している。） */
        FENCED,
        /** The load failed otherwise; SQL scan or source-ledger recovery applies.
         * それ以外の理由で読み込みに失敗した。SQL 走査またはソース台帳から復旧する。
         */
        FAILED
    }

    private final TransportConsumerStore store;
    private final HarnessConnector harness;
    private final Consumer<String> activated;
    private final Executor loads;

    /**
     * @param activated told the session id of every Session this node
     *     activated, so its owner-side subscription starts at once instead of
     *     at the next reconciliation tick
     *     このノードが起動したすべての Session の ID を受け取る。所有者側の購読を次の照合周期
     *     まで待たずに開始できる。
     */
    public TransportWakeActivator(TransportConsumerStore store,
            HarnessConnector harness, Consumer<String> activated) {
        this(store, harness, activated, TransportExecutors.bounded(
                Thread.ofPlatform().daemon().name("event-transport-wake-", 1)
                        .factory(),
                LOAD_THREADS, LOAD_QUEUE));
    }

    // The executor is injectable so a test can load synchronously.
    // テストで同期的に読み込めるよう、実行器を差し替えられる。
    TransportWakeActivator(TransportConsumerStore store,
            HarnessConnector harness, Consumer<String> activated,
            Executor loads) {
        this.store = store;
        this.harness = harness;
        this.activated = activated;
        this.loads = loads;
    }

    /** Stops the load pool; a load in flight finishes or times out. （読込用プールを停止する。進行中の読み込みは完了するかタイムアウトする。） */
    @Override
    public void close() {
        TransportExecutors.close(loads);
    }

    public Outcome onWake(ManagedEventEnvelope envelope) {
        if (!ManagedEventEnvelopes.STREAM_AUTHORITATIVE_JOURNAL.equals(
                envelope.stream()) || !ManagedEventEnvelopes.KIND_WAKE_REQUESTED
                        .equals(envelope.kind())) {
            return Outcome.NOT_A_WAKE;
        }
        String tenantId = envelope.tenantId();
        String sessionId = envelope.sessionId();
        Optional<WakeFence> read = store.wakeFence(tenantId, sessionId);
        if (read.isEmpty()) {
            return Outcome.UNKNOWN_SESSION;
        }
        WakeFence fence = read.get();
        if (!envelope.workspaceId().equals(fence.workspaceId())) {
            return Outcome.WORKSPACE_MISMATCH;
        }
        if (envelope.sequence() > fence.committedSequence()) {
            return Outcome.NOT_VISIBLE;
        }
        if (!fence.open()) {
            return Outcome.SETTLED;
        }
        if (fence.liveWriter()) {
            return Outcome.OWNED;
        }
        if (fence.backstopOwned()) {
            return Outcome.NOT_DUE;
        }
        if (!harness.isAvailable()) {
            return Outcome.UNAVAILABLE;
        }
        // Claimed before the attempt, so a racing redelivery on another node
        // never loads the same Session twice for one wake.
        // 試行の前に処理権を取るため、別ノードへの再配送と競合しても1つのウェイクで同じ Session
        // を二重に読み込まない。
        if (!store.claimWake(tenantId, sessionId, envelope.sequence())) {
            return Outcome.DUPLICATE;
        }
        try {
            loads.execute(() -> load(envelope));
            return Outcome.SCHEDULED;
        } catch (RejectedExecutionException full) {
            LOG.warn("transport wake load pool is full; the wake is left to"
                    + " SQL wake recovery where eligible, otherwise its source ledger"
                    + " tenant={} session={} sequence={}",
                    tenantId, sessionId, envelope.sequence());
            return Outcome.DROPPED;
        }
    }

    LoadOutcome load(ManagedEventEnvelope envelope) {
        String tenantId = envelope.tenantId();
        String sessionId = envelope.sessionId();
        try {
            // Passive, as the backstop scan loads: a wake never drives a
            // crashed Session's Runtime recovery or its foreground Turn
            // (docs/design/2026-11-19-managed-control-plane-wake.md §4.2).
            // 補完走査の読み込みと同じく受動的に処理する。ウェイクが、異常終了した Session の Runtime
            // 復旧やフォアグラウンド Turn を直接進めることはない
            // （docs/design/2026-11-19-managed-control-plane-wake.md の4.2節）。
            harness.recoverForWake(tenantId, sessionId);
            activated.accept(sessionId);
            return LoadOutcome.ACTIVATED;
        } catch (RuntimeException failure) {
            // Whether another writer won is read from SQL, never inferred
            // from the failure's status: a 409 also names a parked Turn or a
            // Session another process still holds.
            // 別の書き込み主体が取得したかは SQL で確認し、エラーのステータスからは推測しない。
            // 409 は保留中の Turn や別プロセスがまだ保持している Session に対しても返る。
            boolean fenced;
            try {
                fenced = store.wakeFence(tenantId, sessionId)
                        .map(WakeFence::liveWriter).orElse(false);
            } catch (RuntimeException unreadable) {
                fenced = false;
            }
            if (fenced) {
                LOG.debug("transport wake fenced tenant={} session={}"
                        + " sequence={}", tenantId, sessionId,
                        envelope.sequence());
                return LoadOutcome.FENCED;
            }
            LOG.warn("transport wake activation failed tenant={} session={}"
                    + " sequence={} cause={}", tenantId, sessionId,
                    envelope.sequence(), failure.toString());
            return LoadOutcome.FAILED;
        }
    }
}
