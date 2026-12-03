package com.alibaba.qwen.code.managedagent.event;

import com.alibaba.qwen.code.managedagent.contracts.event.ManagedEventEnvelope;
import com.alibaba.qwen.code.managedagent.contracts.event.ManagedEventEnvelopes;
import com.alibaba.qwen.code.managedagent.event.EventTransportConsumer.MaterializeOutcome;
import com.alibaba.qwen.code.managedagent.event.TransportWakeActivator.Outcome;
import com.alibaba.qwen.code.managedagent.persistence.JdbcTransportConsumerStore;
import org.apache.rocketmq.client.apis.consumer.ConsumeResult;
import org.apache.rocketmq.client.apis.message.MessageId;
import org.apache.rocketmq.client.apis.message.MessageView;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.OptionalLong;
import java.util.concurrent.Executor;
import java.util.concurrent.RejectedExecutionException;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

// 【補足】このファイルの役割: EventTransportConsumer（MQ 経由で届くセッションイベント通知を処理するコンシューマ）の
// 単体テスト。RocketMQ から届いたメッセージ（ManagedEventEnvelope の JSON）を、ストリーム種別で 2 つの役割に振り分ける:
//   - authoritative_journal の wake.requested: 停止中セッションの起床要求 → TransportWakeActivator.onWake()
//   - public_event: 公開イベントの通知 → まだ取り込んでいないシーケンスなら、MessageMaterializer で
//     メッセージ投影（会話メッセージ一覧）への反映（materialize）をバックグラウンドのバッチとしてキューに積む
// 依存（起床処理・DB ストア・マテリアライザ）はすべてモック。Executor は queued::add にして、
// キューに積まれたタスクをテスト側で任意のタイミングで run() できるようにしている。
// SQL を含む実 DB での動作は EventTransportConsumerSqlTest / EventTransportConsumerMySqlIT が担当する。
class EventTransportConsumerTest {
    private static final String DIGEST = "b".repeat(64);

    private TransportWakeActivator wakes;
    private JdbcTransportConsumerStore store;
    private MessageMaterializer materializer;
    private List<Runnable> queued;
    private EventTransportConsumer consumer;

    // 【補足】セッション s1・テナント t1・ワークスペース w1 の、指定ストリーム/種別/シーケンス番号のエンベロープを作るヘルパー。
    // 本文そのものは持たず、ペイロードのダイジェスト参照（PayloadRef）だけを持つ（MQ には中身を載せない設計）。
    private static ManagedEventEnvelope envelope(String stream, String kind,
            long sequence) {
        return new ManagedEventEnvelope(1, "s1", "t1", "w1", stream, sequence,
                "evt-" + sequence, kind, 1_760_000_000_000L,
                new ManagedEventEnvelope.PayloadRef(DIGEST));
    }

    // 【補足】任意の本文を持つ RocketMQ の MessageView モックを作るヘルパー（実際のブローカーは使わない）。
    private static MessageView message(String body) {
        MessageView view = mock(MessageView.class);
        MessageId messageId = mock(MessageId.class);
        when(messageId.toString()).thenReturn("test-message");
        when(view.getMessageId()).thenReturn(messageId);
        // A read-only view: the listener must not depend on a fresh buffer.
        // 読み取り専用のビューを使い、リスナーが新しく割り当てたバッファに依存しないことを確認する。
        when(view.getBody()).thenReturn(ByteBuffer.wrap(
                body.getBytes(StandardCharsets.UTF_8)).asReadOnlyBuffer());
        return view;
    }

    private static MessageView message(ManagedEventEnvelope envelope) {
        return message(ManagedEventEnvelopes.toJson(envelope));
    }

    @BeforeEach
    void setUp() {
        wakes = mock(TransportWakeActivator.class);
        store = mock(JdbcTransportConsumerStore.class);
        materializer = mock(MessageMaterializer.class);
        queued = new ArrayList<>();
        consumer = new EventTransportConsumer(wakes, store, materializer,
                queued::add);
    }

    // 【補足】起床要求のメッセージが TransportWakeActivator に渡され、マテリアライズ側（DB の取り込み済み位置の参照）には
    // 行かないこと、RocketMqMessages.consume() が SUCCESS（確認応答）を返すことを検証する。
    @Test
    void aWakeGoesToTheActivator() {
        ManagedEventEnvelope wake = envelope("authoritative_journal",
                "wake.requested", 3);
        when(wakes.onWake(wake)).thenReturn(Outcome.SCHEDULED);

        assertEquals(ConsumeResult.SUCCESS, com.alibaba.qwen.code.managedagent.adapters.event.RocketMqMessages.consume(consumer, message(wake)));

        verify(wakes).onWake(wake);
        verify(store, never()).materializedThrough(anyString(), anyString());
    }

    // 【補足】MQ は同じメッセージを再配信することがある（at-least-once）。投影の取り込み済み位置（ウォーターマーク）が 9 のとき、
    // シーケンス 9 以下の通知は DUPLICATE として何もキューに積まないことを検証する。
    @Test
    void aRedeliveredPublicEventIsANoOpAgainstTheProjectionWatermark() {
        when(store.materializedThrough("t1", "s1"))
                .thenReturn(OptionalLong.of(9));

        assertEquals(MaterializeOutcome.DUPLICATE, consumer.materialize(
                envelope("public_event", "turn.started", 9)));
        assertEquals(MaterializeOutcome.DUPLICATE, consumer.materialize(
                envelope("public_event", "turn.started", 4)));

        assertEquals(List.of(), queued);
    }

    // 【補足】未取り込みの新しい公開イベント（10）はバッチを 1 つキューに積むだけで、MQ のリスナースレッド上では
    // マテリアライズを実行しないことを検証する。キューのタスクを run() して初めて materializeNotified() が呼ばれる。
    @Test
    void aNewPublicEventQueuesOneBatchThroughTheMaterializerPath() {
        when(store.materializedThrough("t1", "s1"))
                .thenReturn(OptionalLong.of(9));

        assertEquals(ConsumeResult.SUCCESS, com.alibaba.qwen.code.managedagent.adapters.event.RocketMqMessages.consume(consumer, message(
                envelope("public_event", "item.output_text.delta", 10))));

        verify(materializer, never()).materializeNotified(anyString(),
                anyString());
        assertEquals(1, queued.size());
        queued.getFirst().run();
        verify(materializer).materializeNotified("t1", "s1");
        verify(wakes, never()).onWake(any());
    }

    // A streaming Turn's notices must not cost one locking batch each: while
    // a batch is queued, later notices fold into it; once it starts, the
    // next notice queues one more, which reads the rows that came after.
    // ストリーム配信中のターンでは、通知1件につきロック付きのバッチ処理を1回ずつ起動してはならない。
    // バッチがキューにある間は後続通知をまとめ、実行開始後の次の通知で追加のバッチを1つ登録する。
    // これが後から追加された行を読む。
    @Test
    void publicNoticesCoalescePerSession() {
        when(store.materializedThrough("t1", "s1"))
                .thenReturn(OptionalLong.of(9));

        assertEquals(MaterializeOutcome.QUEUED, consumer.materialize(
                envelope("public_event", "item.output_text.delta", 10)));
        for (long sequence = 11; sequence <= 20; sequence++) {
            assertEquals(MaterializeOutcome.COALESCED, consumer.materialize(
                    envelope("public_event", "item.output_text.delta",
                            sequence)));
        }
        assertEquals(1, queued.size());

        queued.getFirst().run();
        assertEquals(MaterializeOutcome.QUEUED, consumer.materialize(
                envelope("public_event", "item.output_text.delta", 21)));
        assertEquals(2, queued.size());
        verify(materializer, times(1)).materializeNotified("t1", "s1");
    }

    // 【補足】実行キューが満杯（Executor が RejectedExecutionException）のときの振る舞いを検証する:
    //   1. 通知は DROPPED になる（取りこぼしは別途の定期処理 scheduled pass が拾う前提）
    //   2. 破棄後に「キュー済み」の印が残らないので、次の通知も COALESCED ではなく再びキュー投入を試みる
    //   3. 取り込み位置が無い（未知のセッション）場合は UNKNOWN_SESSION
    @Test
    void aFullQueueLeavesTheSessionToTheScheduledPassAndRequeuesLater() {
        when(store.materializedThrough("t1", "s1"))
                .thenReturn(OptionalLong.of(1));
        Executor full = command -> {
            throw new RejectedExecutionException("full");
        };
        EventTransportConsumer saturated = new EventTransportConsumer(wakes,
                store, materializer, full);

        assertEquals(MaterializeOutcome.DROPPED, saturated.materialize(
                envelope("public_event", "turn.started", 2)));
        // The drop did not leave the Session marked as queued.
        // 破棄後も、そのセッションにキュー登録済みの印は残っていない。
        assertEquals(MaterializeOutcome.DROPPED, saturated.materialize(
                envelope("public_event", "turn.started", 3)));

        when(store.materializedThrough("t1", "s1"))
                .thenReturn(OptionalLong.empty());
        assertEquals(MaterializeOutcome.UNKNOWN_SESSION, consumer.materialize(
                envelope("public_event", "turn.started", 2)));
    }

    // 【補足】不正なメッセージや処理中の例外があっても、常に SUCCESS（確認応答）を返すことを検証する。
    // 不正メッセージ（JSON でない / エンベロープでない / 禁止フィールド pid を含む）はどの役割にも渡されない。
    @Test
    void everyMessageIsAcknowledgedWhateverItComesTo() {
        // Not JSON, not an envelope, a forbidden field: dropped, never
        // retried — a FAILURE would stall the ordered LiteTopic behind it.
        // JSON でない、エンベロープでない、禁止フィールドを含む場合は破棄し、再試行しない。FAILURE
        // を返すと、順序を保つ LiteTopic の後続配送が止まってしまう。
        for (String body : List.of("not json", "{\"v\":1}",
                ManagedEventEnvelopes.toJson(envelope("public_event",
                        "turn.started", 2)).replace("{\"eventId\"",
                        "{\"pid\":1,\"eventId\""))) {
            assertEquals(ConsumeResult.SUCCESS, com.alibaba.qwen.code.managedagent.adapters.event.RocketMqMessages.consume(consumer,
                    message(body)));
        }
        verify(wakes, never()).onWake(any());
        verify(store, never()).materializedThrough(anyString(), anyString());

        // A role that throws is acknowledged too.
        // 役割を担う処理が例外を投げても、通知には確認応答する。
        ManagedEventEnvelope wake = envelope("authoritative_journal",
                "wake.requested", 3);
        when(wakes.onWake(wake)).thenThrow(
                new IllegalStateException("database down"));
        assertEquals(ConsumeResult.SUCCESS, com.alibaba.qwen.code.managedagent.adapters.event.RocketMqMessages.consume(consumer, message(wake)));
    }
}
