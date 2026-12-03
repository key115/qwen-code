package com.alibaba.qwen.code.managedagent.adapters.event;

import com.alibaba.qwen.code.managedagent.contracts.event.ManagedEventEnvelope;
import com.alibaba.qwen.code.managedagent.contracts.event.ManagedEventEnvelopes;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.rocketmq.client.apis.ClientServiceProvider;
import org.apache.rocketmq.client.apis.message.Message;
import org.apache.rocketmq.client.apis.producer.Producer;
import org.apache.rocketmq.client.apis.producer.SendReceipt;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;

import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.concurrent.CompletableFuture;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

// 【補足】このファイルの役割: adapters/event/LiteTopicEventTransport のユニットテスト。
// LiteTopicEventTransport は、セッションのジャーナル（イベントの正本ログ）がコミットされた直後に呼ばれ、
// コミット済みレコードのバイト列からイベントごとのエンベロープ（ManagedEventEnvelope）を作り、
// RocketMQ の「セッションごとの LiteTopic」へ送信するアダプター（JournalEventTransport の実装）。
// ここでは次を検証する:
//   1. レコードのパース（コミットマーカーを除外してイベントだけ取り出す）
//   2. 送信形式（正規化された JSON）が契約パーサーで往復できること
//   3. イベント 1 件につきメッセージ 1 件、wake.requested は共有の bootstrap LiteTopic にも追加送信
//   4. 送信失敗・不正レコードでも例外を呼び出し元（コミット処理）へ伝播させないこと
// RocketMQ の Producer は Mockito の mock に置き換え、実際のブローカーには接続しない。
public class LiteTopicEventTransportTest {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final String TENANT = "t1";
    private static final String WORKSPACE = "w1";
    private static final String SESSION = "s1";
    // 【補足】wake.requested を全ノードに知らせるための共有 LiteTopic 名（テスト用の任意値）。
    private static final String BOOTSTRAP = "wake-bootstrap";

    // 【補足】ジャーナルの 1 行分（managed_session_event_v1 形式のイベント）を JSON 文字列で組み立てる補助メソッド。
    // 本番ではジャーナル書き込み側がこの形式で記録する。sequence はセッション内の通番、kind はイベント種別。
    private static String eventRecord(long sequence, String eventId,
            String kind) {
        return "{\"subtype\":\"managed_session_event_v1\",\"sessionId\":\""
                + SESSION + "\",\"managedSession\":{\"v\":1,\"sequence\":"
                + sequence + ",\"eventId\":\"" + eventId + "\",\"sessionKey\":"
                + "{\"tenantId\":\"" + TENANT + "\",\"workspaceId\":\""
                + WORKSPACE + "\",\"sessionId\":\"" + SESSION + "\"},\"kind\":\""
                + kind + "\",\"occurredAt\":1760000000000,\"payload\":{}}}";
    }

    // 【補足】レコード末尾に付く「ここまでコミット済み」を示すマーカー行。subtype が異なるのでイベントとしては扱われないはず。
    private static String commitMarker() {
        return "{\"subtype\":\"managed_session_commit_v1\",\"sessionId\":\""
                + SESSION + "\",\"managedSession\":{}}";
    }

    // 【補足】複数行を改行区切り（JSON Lines 形式）でつなげ、publishCommitted() に渡す生バイト列を作る。
    private static byte[] journalRecord(String... records) {
        return (String.join("\n", records) + "\n")
                .getBytes(StandardCharsets.UTF_8);
    }

    // 【補足】送信された RocketMQ Message の本文（ByteBuffer）を UTF-8 文字列に戻して検証しやすくする。
    private static String body(Message message) {
        java.nio.ByteBuffer buffer = message.getBody();
        byte[] bytes = new byte[buffer.remaining()];
        buffer.get(bytes);
        return new String(bytes, StandardCharsets.UTF_8);
    }

    // 【補足】envelopesOf() がイベント行だけをエンベロープに変換し、コミットマーカーを除外することを検証する。
    // テナント/ワークスペース/セッションの識別子が正しく引き継がれることも確認（ルーティングの前提になるため）。
    @Test
    public void envelopesOfExtractsEventsAndSkipsTheCommitMarker() {
        byte[] recordBytes = journalRecord(
                eventRecord(1, "evt-1", "input.accepted"),
                eventRecord(2, "evt-2", "wake.requested"),
                commitMarker());
        List<ManagedEventEnvelope> envelopes =
                LiteTopicEventTransport.envelopesOf(recordBytes);
        assertEquals(2, envelopes.size());
        assertEquals("evt-1", envelopes.get(0).eventId());
        assertEquals(1, envelopes.get(0).sequence());
        assertEquals("input.accepted", envelopes.get(0).kind());
        assertEquals(SESSION, envelopes.get(0).sessionId());
        assertEquals(TENANT, envelopes.get(0).tenantId());
        assertEquals(WORKSPACE, envelopes.get(0).workspaceId());
        assertEquals("evt-2", envelopes.get(1).eventId());
        assertEquals("wake.requested", envelopes.get(1).kind());
    }

    // 【補足】エンベロープの JSON（送信される実際の形式）が正規形（キー順固定・空白なし）であり、
    // 受信側の契約パーサー ManagedEventEnvelopes.parse() で同じ値に復元できることを検証する。
    // 送信側と受信側で形式がずれると、購読者がイベントを解釈できなくなるため。
    @Test
    public void envelopeSerializesToTheCanonicalWireForm() throws Exception {
        byte[] recordBytes = journalRecord(
                eventRecord(7, "evt-7", "input.accepted"), commitMarker());
        ManagedEventEnvelope envelope =
                LiteTopicEventTransport.envelopesOf(recordBytes).get(0);
        String json = ManagedEventEnvelopes.toJson(envelope);
        // canonical form: keys sorted, no spaces.
        // キーを並べ替え、空白を入れない正規形式。
        assertTrue(json.startsWith("{\"eventId\":\"evt-7\""), json);
        assertTrue(json.contains("\"stream\":\"authoritative_journal\""), json);
        assertTrue(json.contains("\"workspaceId\":\"" + WORKSPACE + "\""), json);
        // the wire form round-trips through the contract parser unchanged.
        // 通信形式は契約パーサーを通しても元のまま往復できる。
        assertEquals(envelope,
                ManagedEventEnvelopes.parse(JSON.readTree(json)));
    }

    // 【補足】イベント 2 件 → メッセージ 2 件が送られ、親トピック "journal-parent" 配下の
    // LiteTopic 名がセッション ID になっていること、メッセージキーが eventId であることを検証する。
    // ArgumentCaptor は mock に渡された引数を捕まえて後から中身を検査するための Mockito の仕組み。
    @Test
    public void publishCommittedSendsOneMessagePerEventToTheSessionLiteTopic() {
        // 【補足】sendAsync は即座に成功する CompletableFuture（Java の Promise 相当）を返すようにスタブする。
        Producer producer = mock(Producer.class);
        CompletableFuture<SendReceipt> ok = CompletableFuture.completedFuture(null);
        when(producer.sendAsync(any())).thenReturn(ok);
        LiteTopicEventTransport transport = new LiteTopicEventTransport(
                producer, ClientServiceProvider.loadService(), "journal-parent",
                BOOTSTRAP);
        transport.publishCommitted(journalRecord(
                eventRecord(1, "evt-1", "input.accepted"),
                eventRecord(2, "evt-2", "model.attempt"),
                commitMarker()));
        ArgumentCaptor<Message> captor = ArgumentCaptor.forClass(Message.class);
        verify(producer, times(2)).sendAsync(captor.capture());
        List<Message> sent = captor.getAllValues();
        assertEquals("journal-parent", sent.get(0).getTopic());
        assertEquals(SESSION, sent.get(0).getLiteTopic().orElseThrow());
        assertEquals(List.of("evt-1"), List.copyOf(sent.get(0).getKeys()));
        String body = body(sent.get(0));
        assertTrue(body.contains("\"eventId\":\"evt-1\""), body);
        assertTrue(body.contains("\"stream\":\"authoritative_journal\""), body);
        assertEquals("evt-2", sent.get(1).getKeys().iterator().next());
        assertEquals(SESSION, sent.get(1).getLiteTopic().orElseThrow());
    }

    // MQ2c: a wake nobody owns has no subscriber on its Session's LiteTopic,
    // so the same envelope also rides the shared bootstrap lane.
    // MQ2c。所有者のいない起床要求にはセッションの LiteTopic に購読者がいないので、同じエンベロープを
    // 共有の起動用経路にも流す。
    // 【補足】具体例: input.accepted と wake.requested の 2 件 → セッション宛て 2 件 + bootstrap 宛て 1 件の計 3 件。
    // bootstrap 宛ての本文は wake.requested のセッション宛て本文と同一であることも確認する。
    @Test
    public void aWakeAlsoRidesTheBootstrapLiteTopic() {
        Producer producer = mock(Producer.class);
        when(producer.sendAsync(any()))
                .thenReturn(CompletableFuture.completedFuture(null));
        LiteTopicEventTransport transport = new LiteTopicEventTransport(
                producer, ClientServiceProvider.loadService(), "journal-parent",
                BOOTSTRAP);
        transport.publishCommitted(journalRecord(
                eventRecord(1, "evt-1", "input.accepted"),
                eventRecord(2, "evt-2", "wake.requested"),
                commitMarker()));
        ArgumentCaptor<Message> captor = ArgumentCaptor.forClass(Message.class);
        verify(producer, times(3)).sendAsync(captor.capture());
        List<Message> sent = captor.getAllValues();
        assertEquals(List.of(SESSION, SESSION, BOOTSTRAP), sent.stream()
                .map(message -> message.getLiteTopic().orElseThrow())
                .toList());
        assertEquals("evt-2", sent.get(2).getKeys().iterator().next());
        assertEquals(body(sent.get(1)), body(sent.get(2)));
    }

    // 【補足】sendAsync が Future を返す前に同期的に例外を投げた場合（例: Producer が終了処理中）でも、
    // 例外を外へ出さず、残りの送信（ここでは bootstrap 宛て）を続けることを検証する。
    // thenThrow(...).thenReturn(...) で「1 回目は例外、2 回目以降は成功」という振る舞いを指定している。
    @Test
    public void aSynchronouslyRefusedSendNeitherPropagatesNorSkipsTheRest() {
        Producer producer = mock(Producer.class);
        when(producer.sendAsync(any()))
                .thenThrow(new IllegalStateException("producer closing"))
                .thenReturn(CompletableFuture.completedFuture(null));
        LiteTopicEventTransport transport = new LiteTopicEventTransport(
                producer, ClientServiceProvider.loadService(), "journal-parent",
                BOOTSTRAP);
        transport.publishCommitted(journalRecord(
                eventRecord(1, "evt-1", "wake.requested"), commitMarker()));
        // the session-lane send threw; the bootstrap send still went out.
        // セッション経路への送信が例外を出しても、起動用経路には送信された。
        verify(producer, times(2)).sendAsync(any());
    }

    // 【補足】非同期送信が失敗（Future が例外完了）しても publishCommitted() が例外を投げないことを検証する。
    // 配信はベストエフォートで、利用側は SQL と照合して取りこぼしを回復できる設計のため。
    @Test
    public void publishCommittedIsolatesASendFailure() {
        Producer producer = mock(Producer.class);
        CompletableFuture<SendReceipt> failed = new CompletableFuture<>();
        failed.completeExceptionally(new IllegalStateException("broker down"));
        when(producer.sendAsync(any())).thenReturn(failed);
        LiteTopicEventTransport transport = new LiteTopicEventTransport(
                producer, ClientServiceProvider.loadService(), "journal-parent",
                BOOTSTRAP);
        // must not throw even though every send fails.
        // すべての送信が失敗した場合も呼び出し元に例外を出してはならない。
        transport.publishCommitted(journalRecord(
                eventRecord(1, "evt-1", "input.accepted"), commitMarker()));
        verify(producer, times(1)).sendAsync(any());
    }

    // 【補足】JSON として壊れたレコードでも例外を出さず、何も送信しない（never()）ことを検証する。
    @Test
    public void publishCommittedNeverThrowsOnAMalformedRecord() {
        Producer producer = mock(Producer.class);
        LiteTopicEventTransport transport = new LiteTopicEventTransport(
                producer, ClientServiceProvider.loadService(), "journal-parent",
                BOOTSTRAP);
        // A record that is not valid JSON must not propagate — a transport
        // failure never blocks the commit path (#12380).
        // 有効な JSON でないレコードからの例外は伝播させない。トランスポートの失敗でコミット経路を止めて
        // はならない（#12380）。
        transport.publishCommitted("not json".getBytes(StandardCharsets.UTF_8));
        verify(producer, never()).sendAsync(any());
    }
}
