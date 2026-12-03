package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector.AttachedSession;
import com.alibaba.qwen.code.managedagent.persistence.JdbcTransportConsumerStore;
import org.apache.rocketmq.client.apis.ClientException;
import org.apache.rocketmq.client.apis.consumer.LitePushConsumer;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

import java.util.List;
import java.util.Set;
import java.util.concurrent.atomic.AtomicBoolean;

import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyList;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

// 【補足】このファイルの役割: OwnerSubscriptions の単体テスト。OwnerSubscriptions は、イベント配送に使う
// RocketMQ の LiteTopic（Session ごとの軽量トピック）について、「このノードの Harness が現在書き込んでいる
// （＝所有している）Session だけを購読し、手放した Session は購読解除する」ことを定期 tick（reconcile）で保つ。
// 所有の判定は Harness の接続一覧（キャッシュ）だけでなく、SQL（JdbcTransportConsumerStore.heldBy）で
// 「今この Harness がジャーナルの書き手か」を確認して決める。
// HarnessConnector・ストア・LitePushConsumer はすべて Mockito の mock。
class OwnerSubscriptionsTest {
    private static final String WRITER = "harness-boot-1";

    private HarnessConnector harness;
    private JdbcTransportConsumerStore store;
    private LitePushConsumer consumer;
    private OwnerSubscriptions owners;

    // 【補足】既定ではこのノードの Harness の書き手 ID を WRITER とし、mock の consumer を OwnerSubscriptions に結び付ける。
    @BeforeEach
    void setUp() {
        harness = mock(HarnessConnector.class);
        when(harness.writerIdentity()).thenReturn(WRITER);
        store = mock(JdbcTransportConsumerStore.class);
        consumer = mock(LitePushConsumer.class);
        owners = new OwnerSubscriptions(harness, store);
        owners.bind(com.alibaba.qwen.code.managedagent.adapters.event.RocketMqMessages.subscriptions(consumer));
    }

    // 【補足】共有プール構成（ノード全体の書き手 ID が null）では、接続ごとに持つ書き手 ID（boot-a / boot-b）で
    // それぞれ SQL を確認し、両方の Session を購読する。全体で 1 つの ID を前提にすると共有プールで誤判定するため。
    @Test
    void sharedPoolVerifiesEachAttachmentsOwnWriterInsteadOfOneGlobalIdentity() throws Exception {
        when(harness.writerIdentity()).thenReturn(null);
        when(harness.attachedSessions()).thenReturn(List.of(
                new AttachedSession("tenant", "first", "boot-a", 1),
                new AttachedSession("tenant", "second", "boot-b", 2)));
        when(consumer.getLiteTopicSet()).thenReturn(Set.of());
        when(store.heldBy("boot-a", "tenant", List.of("first"))).thenReturn(Set.of("first"));
        when(store.heldBy("boot-b", "tenant", List.of("second"))).thenReturn(Set.of("second"));
        owners.reconcile();
        verify(consumer).subscribeLite("first");
        verify(consumer).subscribeLite("second");
    }

    // 【補足】差分購読の基本形: 新たに保持した "acquired" は購読、手放した "released" は解除、
    // 引き続き保持している "held" には何もしない（無駄な再購読・解除をしない）。
    @Test
    void followsTheSessionsThisNodesHarnessWrites() throws Exception {
        when(consumer.getLiteTopicSet()).thenReturn(Set.of("held", "released"));
        when(harness.attachedSessions()).thenReturn(List.of(
                new AttachedSession("t1", "held"),
                new AttachedSession("t1", "acquired")));
        when(store.heldBy(WRITER, "t1", List.of("held", "acquired")))
                .thenReturn(Set.of("held", "acquired"));

        owners.reconcile();

        verify(consumer).subscribeLite("acquired");
        verify(consumer).unsubscribeLite("released");
        verify(consumer, never()).subscribeLite("held");
        verify(consumer, never()).unsubscribeLite("held");
    }

    // An attachment outlives a lapsed lease or a takeover by another node;
    // only SQL says whose Harness writes the journal now.
    // 接続情報はリースの失効や別ノードへの引き継ぎ後も残る。現在どの Harness がジャーナルを書いて
    // いるかを示すのは SQL 上の状態だけである。
    // 【補足】"taken-over" は接続一覧には残っているが SQL 上は保持していない → 解除。
    // 別テナントの "other-tenant" は SQL で保持が確認できる → 購読。テナントごとに heldBy を呼ぶことも確認している。
    @Test
    void anAttachmentSqlNoLongerShowsHeldHereIsUnsubscribed()
            throws Exception {
        when(consumer.getLiteTopicSet()).thenReturn(Set.of("taken-over"));
        when(harness.attachedSessions()).thenReturn(List.of(
                new AttachedSession("t1", "taken-over"),
                new AttachedSession("t2", "other-tenant")));
        when(store.heldBy(WRITER, "t1", List.of("taken-over")))
                .thenReturn(Set.of());
        when(store.heldBy(WRITER, "t2", List.of("other-tenant")))
                .thenReturn(Set.of("other-tenant"));

        owners.reconcile();

        verify(consumer).unsubscribeLite("taken-over");
        verify(consumer).subscribeLite("other-tenant");
    }

    // 【補足】Harness の書き手 ID が無いノードは何も保持していないとみなし、既存購読を解除する。SQL も読まない。
    @Test
    void aNodeWithoutAHarnessWriterHoldsNothing() throws Exception {
        when(harness.writerIdentity()).thenReturn(null);
        when(consumer.getLiteTopicSet()).thenReturn(Set.of("s1"));
        when(harness.attachedSessions()).thenReturn(List.of(
                new AttachedSession("t1", "s1")));

        owners.reconcile();

        verify(consumer).unsubscribeLite("s1");
        verify(store, never()).heldBy(anyString(), anyString(), anyList());
    }

    // An activation adds the Session to the attachments and subscribes it
    // between the tick's two reads. Read subscribed-then-held, the tick sees
    // it as newly held (a harmless re-subscribe); read the other way round it
    // would take it for released and drop the new owner's subscription.
    // 定期処理の2回の読み取りの間に、有効化が接続一覧へセッションを加え、購読を開始する。購読済み、
    // 保持中の順に読めば新たな保持と見なすだけで、再購読しても害はない。逆順では解放されたと誤認し、
    // 新しい所有者の購読を取り消してしまう。
    // 【補足】mock の仕掛け: activatedYet フラグを「最初に読まれた方」が false→true に切り替える。
    // 実装が「購読一覧 → 接続一覧」の順に読むと、購読一覧は空・接続一覧には s1 が見える＝新規保持として扱われ、
    // 解除は起きない。逆順で読むと接続一覧は空・購読一覧に s1 が見える＝解放と誤認して unsubscribe してしまう。
    // verify(never()).unsubscribeLite で、実装の読み取り順が正しいことを固定している。
    @Test
    void aSessionActivatedMidTickIsNeverTakenForReleased() throws Exception {
        AtomicBoolean activatedYet = new AtomicBoolean();
        when(consumer.getLiteTopicSet()).thenAnswer(invocation ->
                activatedYet.getAndSet(true) ? Set.of("s1") : Set.of());
        when(harness.attachedSessions()).thenAnswer(invocation ->
                activatedYet.getAndSet(true)
                        ? List.of(new AttachedSession("t1", "s1")) : List.of());
        when(store.heldBy(WRITER, "t1", List.of("s1")))
                .thenReturn(Set.of("s1"));

        owners.reconcile();

        verify(consumer, never()).unsubscribeLite(anyString());
    }

    // 【補足】1 件の購読がクォータ超過などで拒否（ClientException）されても、tick は例外で中断せず、
    // 他の処理（"released" の購読解除）は続行されることを確認する。
    @Test
    void aRefusedSubscriptionNeitherStopsTheTickNorEscapesIt()
            throws Exception {
        when(consumer.getLiteTopicSet()).thenReturn(Set.of("released"));
        when(harness.attachedSessions()).thenReturn(List.of(
                new AttachedSession("t1", "over-quota")));
        when(store.heldBy(WRITER, "t1", List.of("over-quota")))
                .thenReturn(Set.of("over-quota"));
        doThrow(new ClientException("subscription quota exceeded"))
                .when(consumer).subscribeLite("over-quota");

        owners.reconcile();

        verify(consumer).unsubscribeLite("released");
    }

    // 【補足】SQL が読めない（DB 停止）tick では、購読も解除も一切しない。誤って全購読を外すとイベントが届かなくなるため、
    // 判断材料がないときは現状維持にする。
    @Test
    void aTickThatCannotReadTheHeldSetChangesNothing() throws Exception {
        when(consumer.getLiteTopicSet()).thenReturn(Set.of("s1"));
        when(harness.attachedSessions()).thenReturn(List.of(
                new AttachedSession("t1", "s1")));
        when(store.heldBy(anyString(), anyString(), anyList())).thenThrow(
                new IllegalStateException("database down"));

        owners.reconcile();

        verify(consumer, never()).unsubscribeLite(any());
        verify(consumer, never()).subscribeLite(any());
    }

    // 【補足】Session 有効化時の subscribe() は tick を待たず即座に購読し、既に購読済みなら二重に購読しない。
    @Test
    void anActivationSubscribesAtOnceAndOnlyOnce() throws Exception {
        when(consumer.getLiteTopicSet()).thenReturn(Set.of(), Set.of("s1"));

        owners.subscribe("s1");
        owners.subscribe("s1");

        verify(consumer).subscribeLite("s1");
    }

    // 【補足】bind() で consumer が結び付けられる前は、reconcile も subscribe も何もしない（起動途中の安全策）。
    @Test
    void nothingRunsBeforeTheConsumerIsBound() throws Exception {
        OwnerSubscriptions unbound = new OwnerSubscriptions(harness, store);

        unbound.reconcile();
        unbound.subscribe("s1");

        verify(harness, never()).attachedSessions();
        verify(consumer, never()).subscribeLite(anyString());
    }
}
