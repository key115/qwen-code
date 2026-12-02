package com.alibaba.qwen.code.managedagent.event;

import com.alibaba.qwen.code.managedagent.contracts.event.EventMessageListener;
import com.alibaba.qwen.code.managedagent.contracts.event.ManagedEventEnvelope;
import com.alibaba.qwen.code.managedagent.contracts.event.ManagedEventEnvelopes;
import com.alibaba.qwen.code.managedagent.repository.TransportConsumerStore;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import java.io.Closeable;
import java.util.OptionalLong;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.Executor;
import java.util.concurrent.RejectedExecutionException;

/**
 * The message listener of both EventTransport consumer lanes (design
 * 2026-10-04-managed-agent-event-transport, phase MQ2c): it parses the
 * envelope against the frozen contract and hands it to its role — a journal
 * {@code wake.requested} to the wake activator, a {@code public_event} to the
 * materializer — and acknowledges every message, whatever it came to.
 *
 * <p>Acknowledging unconditionally is the design, not a shortcut. A LiteTopic
 * is consumed in order, so a FAILURE would hold every later notice of the
 * Session (or, on the bootstrap lane, of every Session) behind a retry; and
 * no outcome here is recovery-relevant, because SQL — never the broker — is
 * the truth each role re-reads: a missed public notice is covered by the
 * scheduled materialization pass, a missed wake by the ledger of the source
 * that committed its input. A message that is not a contract envelope is
 * dropped with its message id logged, never its body.
 *
 * <p>Materialization notices are coalesced per Session onto one thread: at
 * most one batch per Session is queued and one runs, so a streaming Turn's
 * notices cost at most one locking store transaction at a time on this node,
 * never one per notice in parallel, and the listener thread never waits on
 * the store's row locks.
 *
 * EventTransport の2つのコンシューマー経路に共通のメッセージリスナー
 * （2026-10-04-managed-agent-event-transport の MQ2c）。確定済みの契約に従ってエンベロープを解析
 * し、ジャーナルの wake.requested をウェイク起動処理へ、public_event を投影の実体化処理へ渡す。
 * 結果にかかわらずすべてのメッセージに確認応答する。LiteTopic は順序どおり消費するので、FAILURE
 * を返すと同じ Session の後続通知すべて、初期化経路なら全 Session の後続通知が再試行待ちになる。
 * 一方、復旧の正はブローカーではなく各役割が読み直す SQL である。公開通知の取りこぼしは定期的な
 * 実体化処理、ウェイク通知の取りこぼしはその入力をコミットしたソースの台帳が補う。
 * 契約外のエンベロープは破棄し、本文を残さずメッセージ ID だけを記録する。実体化通知は Session
 * ごとに1スレッドへ集約し、各 Session につき実行中1バッチ、待機中1バッチまでとする。
 * これによりストリーミング中の Turn の通知が何件あっても、このノードでストアをロックする
 * トランザクションは同時に1つで、リスナースレッドも行ロックを待たずに済む。
 */
public class EventTransportConsumer implements Closeable, EventMessageListener {
    private static final Logger LOG = LoggerFactory.getLogger(
            EventTransportConsumer.class);
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final int MATERIALIZE_QUEUE = 1024;

    /** What one public-event notice came to. （公開イベントの通知1件を処理した結果。） */
    public enum MaterializeOutcome {
        /** No projection progress: the Session is not materialized. （投影の進捗がなく、Session はまだ実体化されていない。） */
        UNKNOWN_SESSION,
        /** At or below what the projection covers: redelivered or older. （投影済みの位置と同じか、それより古い通知。再配送または遅れて届いたもの。） */
        DUPLICATE,
        /** A batch for the Session is queued now. （この Session のバッチを新たにキューへ入れた。） */
        QUEUED,
        /** A batch for the Session was already queued; it reads SQL fresh.
         * この Session のバッチはすでに待機中で、実行時に SQL の最新状態を読む。
         */
        COALESCED,
        /** The queue was full; the scheduled pass covers the Session. （キューが満杯のため、この Session は定期処理が補う。） */
        DROPPED
    }

    private final TransportWakeActivator wakes;
    private final TransportConsumerStore store;
    private final MessageMaterializer materializer;
    private final Executor materializations;
    // Sessions with a queued, not yet started, batch.
    // バッチが待機中でまだ始まっていない Session の集合。
    private final Set<String> queued = ConcurrentHashMap.newKeySet();

    public EventTransportConsumer(TransportWakeActivator wakes,
            TransportConsumerStore store, MessageMaterializer materializer) {
        this(wakes, store, materializer, TransportExecutors.bounded(
                Thread.ofPlatform().daemon()
                        .name("event-transport-materialize").factory(),
                1, MATERIALIZE_QUEUE));
    }

    // The executor is injectable so a test can materialize synchronously.
    // テストで同期的に実体化できるよう、実行器を差し替えられる。
    EventTransportConsumer(TransportWakeActivator wakes,
            TransportConsumerStore store, MessageMaterializer materializer,
            Executor materializations) {
        this.wakes = wakes;
        this.store = store;
        this.materializer = materializer;
        this.materializations = materializations;
    }

    /** Stops the materialization thread; the scheduled pass carries on. （実体化スレッドを停止する。定期処理は引き続き動作する。） */
    @Override
    public void close() {
        TransportExecutors.close(materializations);
    }

    public void consume(byte[] body, String messageId) {
        ManagedEventEnvelope envelope;
        try {
            envelope = ManagedEventEnvelopes.parse(JSON.readTree(
                    body));
        } catch (Exception notAnEnvelope) {
            LOG.warn("dropped a transport message that is not a contract"
                    + " envelope messageId={} cause={}",
                    messageId, notAnEnvelope.getClass().getName());
            return;
        }
        try {
            dispatch(envelope);
        } catch (RuntimeException failure) {
            LOG.warn("transport envelope handling failed tenant={} session={}"
                    + " stream={} sequence={} cause={}", envelope.tenantId(),
                    envelope.sessionId(), envelope.stream(),
                    envelope.sequence(), failure.toString());
        }
        return;
    }

    void dispatch(ManagedEventEnvelope envelope) {
        if (ManagedEventEnvelopes.STREAM_PUBLIC_EVENT.equals(
                envelope.stream())) {
            materialize(envelope);
            return;
        }
        TransportWakeActivator.Outcome outcome = wakes.onWake(envelope);
        if (outcome != TransportWakeActivator.Outcome.NOT_A_WAKE) {
            LOG.debug("transport wake tenant={} session={} sequence={}"
                    + " outcome={}", envelope.tenantId(), envelope.sessionId(),
                    envelope.sequence(), outcome);
        }
    }

    /**
     * The materialization role: deduped on the projection's covered sequence
     * — the SQL watermark — and then coalesced per Session; the queued batch
     * runs the materializer's own locked re-read.
     *
     * 実体化側ではまず投影済みのシーケンス番号（SQL の処理済み位置）により重複を除き、次に Session
     * ごとに通知を集約する。キューのバッチは実体化処理自身がロックを取って読み直す。
     */
    MaterializeOutcome materialize(ManagedEventEnvelope envelope) {
        String tenantId = envelope.tenantId();
        String sessionId = envelope.sessionId();
        OptionalLong covered = store.materializedThrough(tenantId, sessionId);
        if (covered.isEmpty()) {
            return MaterializeOutcome.UNKNOWN_SESSION;
        }
        if (envelope.sequence() <= covered.getAsLong()) {
            return MaterializeOutcome.DUPLICATE;
        }
        String key = tenantId + "\n" + sessionId;
        if (!queued.add(key)) {
            return MaterializeOutcome.COALESCED;
        }
        try {
            materializations.execute(() -> {
                // Leaving the queued set first: a notice that arrives while
                // this batch runs queues one more, which reads its rows.
                // 先に待機集合から外す。このバッチの実行中に新たな通知が来れば、次のバッチが1つだけ待機し、
                // その行を読み取る。
                queued.remove(key);
                materializer.materializeNotified(tenantId, sessionId);
            });
            return MaterializeOutcome.QUEUED;
        } catch (RejectedExecutionException full) {
            queued.remove(key);
            LOG.debug("transport materialization queue is full; the"
                    + " scheduled pass covers tenant={} session={}", tenantId,
                    sessionId);
            return MaterializeOutcome.DROPPED;
        }
    }
}
