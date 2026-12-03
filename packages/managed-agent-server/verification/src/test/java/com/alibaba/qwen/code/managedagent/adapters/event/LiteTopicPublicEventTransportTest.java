package com.alibaba.qwen.code.managedagent.adapters.event;

import com.alibaba.qwen.code.managedagent.contracts.event.ManagedEventEnvelope;
import com.alibaba.qwen.code.managedagent.contracts.event.ManagedEventEnvelopes;
import com.alibaba.qwen.code.managedagent.model.StoreModels.EventRecord;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.rocketmq.client.apis.ClientServiceProvider;
import org.apache.rocketmq.client.apis.message.Message;
import org.apache.rocketmq.client.apis.producer.Producer;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;

import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.Executor;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.BiFunction;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

// 【補足】このファイルの役割: adapters/event/LiteTopicPublicEventTransport のユニットテスト。
// このトランスポートは、公開イベント（managed_agent_event テーブルの行 = EventRecord）がコミットされた後に
// MQ1 のコミット後フック（EventTransport.publish）から呼ばれ、各行を public_event 種別のエンベロープに変換して
// RocketMQ のセッションごとの LiteTopic へ送る。ジャーナル用の LiteTopicEventTransport と同じ LiteTopic を共有する。
// 検証する主なポイント:
//   1. 1 行 → 1 メッセージ、エンベロープの各項目が行から正しく導出されること
//   2. ワークスペース紐付けの検索とキャッシュ（未検出はキャッシュしない）
//   3. 契約に合わない行・検索失敗・送信失敗・キュー満杯でも例外を伝播させず、コミット側を止めないこと
//   4. 受け取ったリストを非同期処理前にコピーすること
// Producer は Mockito の mock。Executor は DIRECT（呼び出しスレッドで即実行）に差し替えて非同期処理を同期的に検証する。
class LiteTopicPublicEventTransportTest {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final String TOPIC = "event-parent";
    // 【補足】Runnable::run はメソッド参照で、「渡されたタスクをその場で実行する Executor」を作っている。
    // 本番は上限付き単一スレッドキューで非同期に処理するが、テストでは順序を決定的にするため同期実行にする。
    private static final Executor DIRECT = Runnable::run;

    // 【補足】テスト用の公開イベント行（EventRecord）を作る。テナント t1、eventId は "evt-<sequence>"、
    // createdAt は sequence ごとに異なる値にして、エンベロープへの転記を確認しやすくしている。

    private static EventRecord event(String session, long sequence,
            String type) {
        return new EventRecord("t1", session, sequence, "evt-" + sequence,
                "turn-1", type, Map.of("text", "hi", "count", sequence),
                false, null, 1_760_000_000_000L + sequence);
    }

    // 【補足】すべての送信を即座に成功扱いにする Producer の mock。
    private static Producer acceptingProducer() {
        Producer producer = mock(Producer.class);
        when(producer.sendAsync(any()))
                .thenReturn(CompletableFuture.completedFuture(null));
        return producer;
    }

    // 【補足】テスト対象を組み立てる。workspaces は (テナント, セッション) → ワークスペース ID を返す検索関数で、
    // 本番では DB 上の紐付けやジャーナルを参照する。テストではラムダで振る舞いを差し替える。
    private static LiteTopicPublicEventTransport transport(Producer producer,
            BiFunction<String, String, Optional<String>> workspaces,
            Executor executor) {
        return new LiteTopicPublicEventTransport(producer,
                ClientServiceProvider.loadService(), TOPIC, JSON, workspaces,
                executor);
    }

    // 【補足】送信メッセージの本文を契約パーサーで ManagedEventEnvelope に戻す（受信側と同じ解釈で検証するため）。
    private static ManagedEventEnvelope envelopeOf(Message message)
            throws Exception {
        ByteBuffer buffer = message.getBody();
        byte[] bytes = new byte[buffer.remaining()];
        buffer.get(bytes);
        return ManagedEventEnvelopes.parse(JSON.readTree(
                new String(bytes, StandardCharsets.UTF_8)));
    }

    // 【補足】2 行のバッチ → 2 メッセージ。トピック・LiteTopic（セッション ID）・キー（eventId）、
    // エンベロープの stream=public_event、sequence/kind/occurredAt/workspaceId が行から正しく導出されることを検証する。
    @Test
    void publishesOnePublicEventEnvelopePerRowToTheSessionLiteTopic()
            throws Exception {
        Producer producer = acceptingProducer();
        List<EventRecord> batch = List.of(event("s1", 7, "turn.accepted"),
                event("s1", 8, "item.output_text.delta"));

        transport(producer, (tenant, session) -> Optional.of("w1"), DIRECT)
                .publish(batch);

        ArgumentCaptor<Message> sent = ArgumentCaptor.forClass(Message.class);
        verify(producer, times(2)).sendAsync(sent.capture());
        for (int i = 0; i < 2; i++) {
            Message message = sent.getAllValues().get(i);
            EventRecord record = batch.get(i);
            assertEquals(TOPIC, message.getTopic());
            assertEquals("s1", message.getLiteTopic().orElseThrow());
            assertEquals(List.of(record.eventId()),
                    List.copyOf(message.getKeys()));
            ManagedEventEnvelope envelope = envelopeOf(message);
            assertEquals(ManagedEventEnvelopes.STREAM_PUBLIC_EVENT,
                    envelope.stream());
            assertEquals(record.sequence(), envelope.sequence());
            assertEquals(record.type(), envelope.kind());
            assertEquals(record.createdAt(), envelope.occurredAt());
            assertEquals("w1", envelope.workspaceId());
            // The digest binds the row exactly as the contract derives it.
            // ダイジェストは、契約が導出する行に正確に結び付く。
            assertEquals(ManagedEventEnvelopes.fromPublicEventRow(
                    ManagedEventEnvelopes.publicEventRow(record, JSON), "w1"),
                    envelope);
        }
    }

    // A Session's journal may be created after its first public events, so
    // a missing workspace is never cached: the rows wait for it, then flow.
    // セッションの初期の公開イベントより後にジャーナルを作成する場合があるため、ワークスペース未検出の
    // 結果はキャッシュしない。行はワークスペースができるまで待機し、以降は配送される。
    // 【補足】手順: 検索関数は 1・2 回目は空、3 回目以降は "journal-w" を返す。
    // 最初の 2 回の publish は何も送られず（スキップ）、3 回目のバッチ（2 行）は送信される。
    // 検索回数が 3 回であることで「未検出を毎回検索し直し、見つかった後はキャッシュする」ことを確認する。
    @Test
    void aSessionWithoutAWorkspaceYetIsSkippedAndLookedUpAgain()
            throws Exception {
        Producer producer = acceptingProducer();
        AtomicInteger lookups = new AtomicInteger();
        LiteTopicPublicEventTransport transport = transport(producer,
                (tenant, session) -> lookups.incrementAndGet() < 3
                        ? Optional.empty() : Optional.of("journal-w"), DIRECT);

        transport.publish(List.of(event("s1", 1, "session.created")));
        transport.publish(List.of(event("s1", 2, "session.updated")));
        verify(producer, never()).sendAsync(any());

        transport.publish(List.of(event("s1", 3, "turn.accepted"),
                event("s1", 4, "turn.started")));

        ArgumentCaptor<Message> sent = ArgumentCaptor.forClass(Message.class);
        verify(producer, times(2)).sendAsync(sent.capture());
        assertEquals("journal-w", envelopeOf(sent.getValue()).workspaceId());
        assertEquals(3, lookups.get());
    }

    // 【補足】一度見つかったワークスペース紐付けはセッション単位でキャッシュされ、同じセッション s1 の
    // 2 回目では検索しないこと（looked が [s1, s2] のみ）を検証する。DB への問い合わせ削減のため。
    @Test
    void theBindingIsCachedPerSession() {
        Producer producer = acceptingProducer();
        List<String> looked = new ArrayList<>();
        LiteTopicPublicEventTransport transport = transport(producer,
                (tenant, session) -> {
                    looked.add(session);
                    return Optional.of("w-" + session);
                }, DIRECT);

        transport.publish(List.of(event("s1", 1, "turn.started")));
        transport.publish(List.of(event("s2", 1, "turn.started")));
        transport.publish(List.of(event("s1", 2, "turn.completed")));

        assertEquals(List.of("s1", "s2"), looked);
        verify(producer, times(3)).sendAsync(any());
    }

    // 【補足】契約上不正なイベント種別（"Not.A.Type"）の行はスキップし、同じバッチの残りの行は送信されることを検証する。
    @Test
    void aRowTheContractRefusesIsSkippedWithoutStoppingTheBatch()
            throws Exception {
        Producer producer = acceptingProducer();

        transport(producer, (tenant, session) -> Optional.of("w1"), DIRECT)
                .publish(List.of(event("s1", 1, "Not.A.Type"),
                        event("s1", 2, "turn.started")));

        ArgumentCaptor<Message> sent = ArgumentCaptor.forClass(Message.class);
        verify(producer, times(1)).sendAsync(sent.capture());
        assertEquals(2, envelopeOf(sent.getValue()).sequence());
    }

    // 【補足】送信の同期例外と、ワークスペース検索の例外（DB 障害を想定）のどちらも publish() の外へ出ないことを検証する。
    // 例外がテストメソッドまで届けばテストは失敗するので、「最後まで実行できること」自体が検証になっている。
    @Test
    void aFailingLookupOrSendNeverPropagates() {
        Producer producer = mock(Producer.class);
        when(producer.sendAsync(any()))
                .thenThrow(new IllegalStateException("producer closing"));

        transport(producer, (tenant, session) -> Optional.of("w1"), DIRECT)
                .publish(List.of(event("s1", 1, "turn.started")));
        transport(acceptingProducer(), (tenant, session) -> {
            throw new IllegalStateException("database down");
        }, DIRECT).publish(List.of(event("s1", 1, "turn.started")));

        verify(producer, times(1)).sendAsync(any());
    }

    // 【補足】キューが満杯（Executor が RejectedExecutionException を投げる）なら、待たずにバッチを破棄することを検証する。
    // コミット中のスレッドをブロックすると、ローカルの SSE 配信まで遅れてしまうため。
    @Test
    void aFullQueueDropsTheBatchWithoutBlockingTheCommitter() {
        Producer producer = acceptingProducer();
        Executor full = command -> {
            throw new RejectedExecutionException("queue full");
        };

        transport(producer, (tenant, session) -> Optional.of("w1"), full)
                .publish(List.of(event("s1", 1, "turn.started")));

        verify(producer, never()).sendAsync(any());
    }

    // 【補足】呼び出し元（コミット後フック）は publish() から戻った後に渡したリストを再利用・クリアする可能性がある。
    // タスクをキュー（queued）に溜めておき、元リストを clear() してから実行しても 1 件送信されることで、
    // トランスポートが事前にコピーを取っていることを確認する。
    @Test
    void theBatchIsCopiedBeforeTheSeamTakesItsListBack() {
        Producer producer = acceptingProducer();
        List<Runnable> queued = new ArrayList<>();
        List<EventRecord> lent = new ArrayList<>(
                List.of(event("s1", 1, "turn.started")));

        transport(producer, (tenant, session) -> Optional.of("w1"),
                queued::add).publish(lent);
        lent.clear();
        queued.forEach(Runnable::run);

        verify(producer, times(1)).sendAsync(any());
    }
}
