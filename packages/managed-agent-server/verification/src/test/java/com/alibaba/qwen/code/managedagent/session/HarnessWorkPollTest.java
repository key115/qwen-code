package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.security.WriterCredentialPolicy;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.Candidate;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.Claim;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.Placement;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore.Exchange;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore.Request;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyBoolean;
import static org.mockito.ArgumentMatchers.anyInt;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.timeout;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

// 【補足】このファイルの役割: HarnessWorkPoll（作業プル = work pull）の単体テスト。
// 作業プルとは、制御プレーンが Harness へ仕事を「押し付ける（push）」のではなく、Harness プロセス（pod + boot）が
// ロングポーリング（long polling = 応答を最大 waitMillis まで保留する HTTP 要求）で「仕事をください」と取りに来る方式。
// 1 回のポーリングの応答（Reply）には次の 2 種類が入る:
//   - claims: 引き受けてよい Session の配置（placement）。解放済み（RELEASED）の Session を空き枠（freeSlots）の数まで
//     claim（処理権を取得）して渡す。既に自分が予約済みの Session は再提示（reoffer）する
//   - requests: 自分が保持している Session 宛ての HTTP 要求（holder-channel 機能を宣言したときだけ）
// 検証の観点: 認証・契約（トークン、能力ダイジェスト、機能フラグ）の確認、空き枠と候補の扱い、
// 待機中ポーリングの起床（demand）、同じプロセスからの新しいポーリングによる置き換え（supersession）、
// 並行実行時に他の待機者の期限を遅らせないこと。
// 依存（配置ストア・要求ストア・HarnessConnector）は Mockito の mock。
class HarnessWorkPollTest {
    private static final String DIGEST = "sha256:" + "a".repeat(64);
    // 【補足】ポーラーが宣言する必須機能（feature）一覧。これが欠けたポーラーは契約外として拒否される。
    private static final List<String> FEATURES =
            List.of("work-pull/1", "harness-pool-owner/1", "harness-instance-lifecycle/1");
    private final HarnessPlacementStore placements = mock(HarnessPlacementStore.class);
    private final HarnessRequestStore requests = mock(HarnessRequestStore.class);
    private final HarnessConnector harness = mock(HarnessConnector.class);
    private HarnessWorkPoll work;
    private Runnable demand;

    // 【補足】トークンと能力ダイジェストを設定し、作業プル有効・取り込み（ingest）無効で HarnessWorkPoll を作る。
    // コンストラクタで harness.onClaimDemand() に登録された「需要通知」リスナーを ArgumentCaptor で取り出し、
    // demand として保持する（テストから demand.run() で「新しい仕事がある」通知を発火させるため）。
    // "pod-b"/"boot-b" のプロセスは claim も再提示も受け付けるメンバーとする。
    @BeforeEach
    void setup() {
        var properties = new ManagedAgentProperties();
        properties.getHarness().setToken("test-token");
        properties.getHarness().setCapabilityDigest(DIGEST);
        work = new HarnessWorkPoll(placements, requests, harness, properties, true, false);
        var listener = ArgumentCaptor.forClass(Runnable.class);
        verify(harness).onClaimDemand(listener.capture());
        demand = listener.getValue();
        when(harness.acceptsWorkPullClaims("pod-b", "boot-b")).thenReturn(true);
        when(harness.acceptsWorkPullReoffers("pod-b", "boot-b")).thenReturn(true);
    }

    // 【補足】テストごとに内部のスレッドプールを停止する。
    @AfterEach
    void stop() {
        work.shutdown();
    }

    // 【補足】契約外のポーリングはすべて harness_work_poller_refused で拒否し、配置ストアに一切触れないことを確認する。
    // 拒否対象: トークン違い・トークンなし、能力ダイジェスト違い、必須機能（work-pull/1）の欠落、
    // 空白入りの pod 名、boot ID なし、空き枠が上限（100）超え。
    // List.<Runnable>of(...) は型引数を明示した総称メソッド呼び出し（ラムダを Runnable として並べるため）。
    @Test
    void refusesAPollerOutsideTheHarnessContract() {
        for (Runnable refused : List.<Runnable>of(
                () -> work.poll("wrong-token", poll(1, 0)),
                () -> work.poll(null, poll(1, 0)),
                () -> work.poll("test-token", new HarnessWorkPoll.Poll("pod-b", "boot-b",
                        "sha256:" + "b".repeat(64), FEATURES, 1, 0)),
                () -> work.poll("test-token", new HarnessWorkPoll.Poll("pod-b", "boot-b", DIGEST,
                        List.of("harness-pool-owner/1", "harness-instance-lifecycle/1"), 1, 0)),
                () -> work.poll("test-token", new HarnessWorkPoll.Poll("pod b", "boot-b", DIGEST, FEATURES, 1, 0)),
                () -> work.poll("test-token", new HarnessWorkPoll.Poll("pod-b", null, DIGEST, FEATURES, 1, 0)),
                () -> work.poll("test-token", new HarnessWorkPoll.Poll("pod-b", "boot-b", DIGEST, FEATURES, 101, 0)))) {
            assertThatThrownBy(refused::run).isInstanceOf(ManagedAgentException.class)
                    .extracting("code").isEqualTo("harness_work_poller_refused");
        }
        verifyNoInteractions(placements);
    }

    // 【補足】holder-channel/1 を宣言しないポーリングには要求を配らない（deliver を呼ばない）。
    // 宣言したポーリングには、上限（最大 32 件・16MiB: 16L << 20 = 16 * 2^20 バイト）内で保持 Session 宛ての要求を配り、
    // メソッド・パス・ヘッダー・本文・期限・配置エポックがそのまま渡ることを確認する。
    @Test
    void aHolderChannelPollerReceivesItsRequestsWithinTheReplyCaps() throws Exception {
        var request = new Request("t", "held", "request-1", 7, 99,
                new Exchange("POST", "/session/held/decision", Map.of("Content-Type", "application/json"), new byte[3]));
        when(requests.deliver("boot-b", 32, 16L << 20)).thenReturn(List.of(request));

        assertThat(work.poll("test-token", poll(1, 0)).get(5, TimeUnit.SECONDS).requests()).isEmpty();
        verify(requests, never()).deliver(anyString(), anyInt(), anyLong());

        var reply = work.poll("test-token", holderPoll(20_000)).get(5, TimeUnit.SECONDS);
        assertThat(reply.claims()).isEmpty();
        assertThat(reply.requests()).singleElement().satisfies(item -> {
            assertThat(item.requestId()).isEqualTo("request-1");
            assertThat(item.tenantId()).isEqualTo("t");
            assertThat(item.sessionId()).isEqualTo("held");
            assertThat(item.placementEpoch()).isEqualTo(7);
            assertThat(item.method()).isEqualTo("POST");
            assertThat(item.path()).isEqualTo("/session/held/decision");
            assertThat(item.headers()).containsEntry("Content-Type", "application/json");
            assertThat(item.body()).hasSize(3);
            assertThat(item.deadline()).isEqualTo(99);
        });
        verify(requests, never()).undeliver(anyString(), any());
    }

    // 【補足】1 回目のポーリングが要求を取り出している最中（deliver 内でラッチ待ち）に、同じプロセスから 2 回目のポーリングが来ると、
    // 1 回目は空応答（Reply.EMPTY）で終わる。その後 deliver が要求を返しても、届け先の応答は既に終わっているので、
    // 要求は undeliver() でキューに戻される（失われない）。2 回目のポーリングはまだ待機中のまま。
    @Test
    void requestsDeliveredForAPollThatEndedFirstReturnToTheQueue() throws Exception {
        var request = new Request("t", "held", "request-1", 7, 99, new Exchange("GET", "/x", Map.of(), null));
        var entered = new CountDownLatch(1);
        var release = new CountDownLatch(1);
        var calls = new AtomicInteger();
        when(requests.deliver("boot-b", 32, 16L << 20)).thenAnswer(call -> {
            if (calls.getAndIncrement() > 0) {
                return List.of();
            }
            entered.countDown();
            assertThat(release.await(5, TimeUnit.SECONDS)).isTrue();
            return List.of(request);
        });
        var first = work.poll("test-token", holderPoll(20_000));
        assertThat(entered.await(5, TimeUnit.SECONDS)).isTrue();
        var second = work.poll("test-token", holderPoll(20_000));
        assertThat(first.get(5, TimeUnit.SECONDS)).isEqualTo(HarnessWorkPoll.Reply.EMPTY);

        release.countDown();
        verify(requests, timeout(5_000)).undeliver("boot-b", List.of(request));
        assertThat(second).isNotDone();
    }

    // 【補足】Session 読み込み要求（/session/held/load）の本文には、ジャーナルの書き手トークン（writerToken）を
    // 配達時点の配置（pod-b/boot-b、エポック 7）に対して改めて発行し直して埋め込む。保存時の古いトークンのままだと、
    // 配置が変わった後に別の保持者が書けてしまう／正しい保持者が書けなくなる。
    // 関係のない要求（decision）の本文は同じ配列インスタンスのまま（isSameAs）変更しない。
    @Test
    void aDeliveredBodyGetsItsWriterTokenIssuedAgainForTheDeliveringPlacement() throws Exception {
        var properties = new ManagedAgentProperties();
        properties.getHarness().setToken("test-token");
        properties.getHarness().setCapabilityDigest(DIGEST);
        properties.getSessionStore().setBindingKey("binding-key-".repeat(4));
        properties.getSessionStore().setWorkspaceId("default-workspace");
        var bound = new HarnessWorkPoll(placements, requests, harness, properties, true, false);
        try {
            byte[] stored = "{\"sessionId\":\"held\",\"managedSessionStore\":{\"tenantId\":\"t\"}}"
                    .getBytes(StandardCharsets.UTF_8);
            byte[] decision = "{\"decision\":\"approve\"}".getBytes(StandardCharsets.UTF_8);
            when(requests.deliver("boot-b", 32, 16L << 20)).thenReturn(List.of(
                    new Request("t", "held", "load", 7, 99, new Exchange("POST", "/session/held/load", Map.of(), stored)),
                    new Request("t", "held", "decide", 7, 99, new Exchange("POST", "/x", Map.of(), decision))));
            when(placements.get("t", "held")).thenReturn(new Placement("t", "held", "ws", "pod-b", "boot-b", 7, "ACTIVE"));

            var items = bound.poll("test-token", holderPoll(0)).get(5, TimeUnit.SECONDS).requests();

            var load = new ObjectMapper().readTree(items.get(0).body());
            assertThat(load.path("managedSessionStore").path("writerToken").asText()).isEqualTo(
                    new WriterCredentialPolicy(properties).issue("t", "ws", "held", "pod-b", "boot-b", 7));
            assertThat(load.path("sessionId").asText()).isEqualTo("held");
            assertThat(items.get(1).body()).isSameAs(decision);
        } finally {
            bound.shutdown();
        }
    }

    // 【補足】Harness が要求への応答（reply）を返すときの検証:
    //   - トークン違い・なし、boot ID なし → harness_work_poller_refused
    //   - HTTP ステータスが不正（99）→ harness_request_reply_invalid（ここまでは要求ストアに触れない）
    //   - 要求ストアが「未完了の要求ではない」（reply が false）→ harness_request_not_open
    //   - 成功時はステータス・ヘッダー（null は空に正規化）・本文がそのままストアに渡る
    @Test
    void aReplyNeedsTheHarnessTokenAValidStatusAndAnOpenRequest() {
        var reply = new HarnessWorkPoll.RequestReply("t", "pod-b", "boot-b", 200, null, new byte[] {1});
        for (Runnable refused : List.<Runnable>of(
                () -> work.reply("wrong-token", "request-1", reply),
                () -> work.reply(null, "request-1", reply),
                () -> work.reply("test-token", "request-1",
                        new HarnessWorkPoll.RequestReply("t", "pod-b", null, 200, Map.of(), null)))) {
            assertThatThrownBy(refused::run).isInstanceOf(ManagedAgentException.class)
                    .extracting("code").isEqualTo("harness_work_poller_refused");
        }
        assertThatThrownBy(() -> work.reply("test-token", "request-1",
                new HarnessWorkPoll.RequestReply("t", "pod-b", "boot-b", 99, Map.of(), null)))
                .isInstanceOf(ManagedAgentException.class).extracting("code").isEqualTo("harness_request_reply_invalid");
        verifyNoInteractions(requests);

        assertThatThrownBy(() -> work.reply("test-token", "request-1", reply))
                .isInstanceOf(ManagedAgentException.class).extracting("code").isEqualTo("harness_request_not_open");
        when(requests.reply(eq("t"), eq("request-1"), eq("boot-b"), any())).thenReturn(true);
        work.reply("test-token", "request-1", reply);
        var answer = ArgumentCaptor.forClass(HarnessRequestStore.Reply.class);
        verify(requests, times(2)).reply(eq("t"), eq("request-1"), eq("boot-b"), answer.capture());
        assertThat(answer.getValue().status()).isEqualTo(200);
        assertThat(answer.getValue().headers()).isEmpty();
        assertThat(answer.getValue().body()).containsExactly(1);
    }

    // 【補足】予約済みの "held" をまず再提示し、その後で候補（古い需要から順）を空き枠の範囲で claim する。
    // "live" は元の保持者がまだ生きている（409 harness_owner_still_live）ので飛ばし、"released" を claim する。
    // 結果は held, released の順で、claim の配置エポック（6）・予約期限（99）・読み込み情報（load）が付く。
    @Test
    void reoffersLiveClaimsThenClaimsOldestDemandWithinFreeSlots() throws Exception {
        var held = claim("held", 4);
        var live = candidate("live", 2);
        var released = candidate("released", 5);
        var taken = claim("released", 6);
        when(placements.findReservedClaims("pod-b", "boot-b", 100)).thenReturn(List.of(held));
        when(placements.findClaimCandidates(100)).thenReturn(List.of(live, released));
        when(placements.claim("t", "live", live, "pod-b", "boot-b", false))
                .thenThrow(new ManagedAgentException(409, "harness_owner_still_live", "live"));
        when(placements.claim("t", "released", released, "pod-b", "boot-b", false)).thenReturn(taken);
        when(harness.claimLoad(eq("t"), anyString(), any()))
                .thenAnswer(call -> Map.of("sessionId", call.getArgument(1)));

        var reply = work.poll("test-token", poll(3, 20_000)).get(5, TimeUnit.SECONDS);

        assertThat(reply.claims()).extracting(HarnessWorkPoll.ClaimOffer::sessionId)
                .containsExactly("held", "released");
        var offer = reply.claims().get(1);
        assertThat(offer.placementEpoch()).isEqualTo(6);
        assertThat(offer.reservedUntil()).isEqualTo(99);
        assertThat(offer.load()).containsEntry("sessionId", "released");
    }

    // 【補足】claim も再提示も受け付けないプロセス（プールのメンバーでない）には何も渡さず、配置ストアも読まない。
    @Test
    void aNonMemberClaimsNothing() throws Exception {
        when(harness.acceptsWorkPullClaims("pod-b", "boot-b")).thenReturn(false);
        when(harness.acceptsWorkPullReoffers("pod-b", "boot-b")).thenReturn(false);
        assertThat(work.poll("test-token", poll(1, 0)).get(5, TimeUnit.SECONDS).claims()).isEmpty();
        verifyNoInteractions(placements);
    }

    // 【補足】空き枠 0 や、新規 claim を受け付けない（ドレイン中 = 停止準備中）プロセスでも、既に予約済みの Session は再提示する。
    // 再提示しないと、予約した Session が誰にも処理されないまま期限切れを待つことになる。新しい候補は探さない。
    @Test
    void aZeroSlotOrDrainingPollerStillReceivesItsHeldClaim() throws Exception {
        var held = claim("held", 4);
        when(placements.findReservedClaims("pod-b", "boot-b", 100)).thenReturn(List.of(held));
        when(harness.claimLoad("t", "held", held.placement())).thenReturn(Map.of("sessionId", "held"));

        assertThat(work.poll("test-token", poll(0, 0)).get(5, TimeUnit.SECONDS).claims())
                .extracting(HarnessWorkPoll.ClaimOffer::sessionId).containsExactly("held");

        when(harness.acceptsWorkPullClaims("pod-b", "boot-b")).thenReturn(false);
        assertThat(work.poll("test-token", poll(0, 0)).get(5, TimeUnit.SECONDS).claims())
                .extracting(HarnessWorkPoll.ClaimOffer::sessionId).containsExactly("held");
        verify(placements, never()).findClaimCandidates(anyInt());
    }

    // 【補足】予約済み "held" の読み込み情報（claimLoad）の構築に失敗しても、それが空き枠を消費しないので、
    // 空き枠 2 で新規の "live" と "released" の両方を claim できる。
    @Test
    void aHeldClaimWhoseLoadFailsDoesNotConsumeANewClaimSlot() throws Exception {
        var held = claim("held", 4);
        var live = candidate("live", 2);
        var released = candidate("released", 5);
        when(placements.findReservedClaims("pod-b", "boot-b", 100)).thenReturn(List.of(held));
        when(placements.findClaimCandidates(100)).thenReturn(List.of(live, released));
        when(placements.claim("t", "live", live, "pod-b", "boot-b", false)).thenReturn(claim("live", 3));
        when(placements.claim("t", "released", released, "pod-b", "boot-b", false)).thenReturn(claim("released", 6));
        when(harness.claimLoad(eq("t"), anyString(), any())).thenAnswer(call -> {
            if (call.getArgument(1).equals("held")) {
                throw new IllegalStateException("not loadable");
            }
            return Map.of("sessionId", call.getArgument(1));
        });

        var reply = work.poll("test-token", poll(2, 0)).get(5, TimeUnit.SECONDS);

        assertThat(reply.claims()).extracting(HarnessWorkPoll.ClaimOffer::sessionId)
                .containsExactly("live", "released");
    }

    // 【補足】候補がなく待機中のポーリングが、demand.run()（このインスタンスで新しい需要が発生した通知）で即座に起き、
    // 400ms 以内に新しい候補 "woken" を受け取ることを確認する（定期再確認を待たない）。
    @Test
    void demandOnThisInstanceWakesAWaitingPoll() throws Exception {
        var woken = candidate("woken", 2);
        when(placements.findReservedClaims(anyString(), anyString(), anyInt())).thenReturn(List.of());
        when(placements.findClaimCandidates(100)).thenReturn(List.of()).thenReturn(List.of(woken));
        when(placements.claim("t", "woken", woken, "pod-b", "boot-b", false)).thenReturn(claim("woken", 3));
        when(harness.claimLoad(any(), any(), any())).thenReturn(Map.of());

        var pending = work.poll("test-token", poll(1, 20_000));
        verify(placements, timeout(1_000)).findClaimCandidates(100);
        demand.run();

        assertThat(pending.get(400, TimeUnit.MILLISECONDS).claims())
                .extracting(HarnessWorkPoll.ClaimOffer::sessionId).containsExactly("woken");
    }

    // 【補足】取り込み有効のインスタンスで、holder-channel と event-ingest の両方を宣言したポーラーは、
    // Session を「プル保持（pull-held、claim の最後の引数 true）」として claim し、自分の能力情報（capabilities JSON）を
    // recordHolderPoller() で記録する（他の経路がこの保持者の能力を参照するため【推測】）。
    @Test
    void aPollerThatServesTheChannelClaimsPullHeldAndLendsItsCapabilities() throws Exception {
        var properties = new ManagedAgentProperties();
        properties.getHarness().setToken("test-token");
        properties.getHarness().setCapabilityDigest(DIGEST);
        var ingesting = new HarnessWorkPoll(placements, requests, harness, properties, true, true);
        try {
            var released = candidate("released", 2);
            when(placements.findReservedClaims(anyString(), anyString(), anyInt())).thenReturn(List.of());
            when(placements.findClaimCandidates(100)).thenReturn(List.of(released));
            when(placements.claim("t", "released", released, "pod-b", "boot-b", true)).thenReturn(claim("released", 3));
            when(harness.claimLoad(any(), any(), any())).thenReturn(Map.of());
            var capabilities = new ObjectMapper().readTree("{\"v\":1,\"features\":[\"x\"]}");

            var reply = ingesting.poll("test-token", channelPoll(capabilities)).get(5, TimeUnit.SECONDS);

            assertThat(reply.claims()).extracting(HarnessWorkPoll.ClaimOffer::sessionId).containsExactly("released");
            verify(harness).recordHolderPoller("pod-b", "boot-b",
                    "{\"v\":1,\"features\":[\"x\"]}".getBytes(StandardCharsets.UTF_8), false);
            verify(placements).claim("t", "released", released, "pod-b", "boot-b", true);
        } finally {
            ingesting.shutdown();
        }
    }

    // 【補足】first-placement/1 を宣言したポーラーは、一度も配置されていない（UNASSIGNED）新規 Session を claim できる。
    // 新規なので読み込むべき状態がなく、claimLoad は呼ばず load=null で渡す。解放済み候補（findClaimCandidates）は探さない。
    @Test
    void aFirstPlacementPollerClaimsANeverPlacedSessionWithoutALoad() throws Exception {
        var ingesting = ingestingWork();
        try {
            var unplaced = new Placement("t", "fresh", "ws", null, null, 0, "UNASSIGNED");
            when(placements.findReservedClaims(anyString(), anyString(), anyInt())).thenReturn(List.of());
            when(placements.findFirstPlacementCandidates(100)).thenReturn(List.of(new Candidate(unplaced, false)));
            when(placements.claim("t", "fresh", unplaced, "pod-b", "boot-b", true)).thenReturn(
                    new Claim(new Placement("t", "fresh", "ws", "pod-b", "boot-b", 1, "ACTIVE"), 99, false));

            var reply = ingesting.poll("test-token", firstPlacementPoll(0)).get(5, TimeUnit.SECONDS);

            assertThat(reply.claims()).containsExactly(new HarnessWorkPoll.ClaimOffer("t", "fresh", 1, 99, null));
            verify(harness, never()).claimLoad(any(), any(), any());
            verify(placements, never()).findClaimCandidates(anyInt());
            verify(harness).recordHolderPoller(eq("pod-b"), eq("boot-b"), any(), eq(true));
        } finally {
            ingesting.shutdown();
        }
    }

    // 【補足】配置だけ済んだ（読み込み情報のない）Session の再提示は、呼び出し元の作成要求（POST /session）が
    // 要求キューに届くまで保留する。届いたら claim と作成要求を同じ応答で返す。
    // 先に配置だけ渡すと、Harness は作成内容を知らないまま Session を引き受けることになる。
    @Test
    void aPlacementOnlyReofferWaitsForTheCallersCreate() throws Exception {
        var ingesting = ingestingWork();
        try {
            var placed = new Claim(new Placement("t", "fresh", "ws", "pod-b", "boot-b", 1, "ACTIVE"), 99, false);
            when(placements.findReservedClaims("pod-b", "boot-b", 100)).thenReturn(List.of(placed));
            when(placements.findFirstPlacementCandidates(100)).thenReturn(List.of());
            var create = new Request("t", "fresh", "request-1", 1, 99,
                    new Exchange("POST", "/session", Map.of("Content-Type", "application/json"), new byte[3]));
            var arrived = new AtomicBoolean();
            when(requests.deliver("boot-b", 32, 16L << 20))
                    .thenAnswer(call -> arrived.get() ? List.of(create) : List.of());

            var pending = ingesting.poll("test-token", firstPlacementPoll(20_000));
            Thread.sleep(700);
            assertThat(pending).isNotDone();
            arrived.set(true);

            var reply = pending.get(5, TimeUnit.SECONDS);
            assertThat(reply.claims()).containsExactly(new HarnessWorkPoll.ClaimOffer("t", "fresh", 1, 99, null));
            assertThat(reply.requests()).extracting(HarnessWorkPoll.RequestItem::requestId).containsExactly("request-1");
            verify(harness, never()).claimLoad(any(), any(), any());
        } finally {
            ingesting.shutdown();
        }
    }

    // 【補足】first-placement/1 を宣言しないポーラーには、配置だけの再提示も新規 Session も渡さない。
    @Test
    void aPollerWithoutFirstPlacementGetsNoPlacementOnlyClaim() throws Exception {
        var ingesting = ingestingWork();
        try {
            var placed = new Claim(new Placement("t", "fresh", "ws", "pod-b", "boot-b", 1, "ACTIVE"), 99, false);
            when(placements.findReservedClaims("pod-b", "boot-b", 100)).thenReturn(List.of(placed));
            when(placements.findClaimCandidates(100)).thenReturn(List.of());

            var reply = ingesting.poll("test-token", channelPoll(new ObjectMapper().readTree("{\"v\":1}")))
                    .get(5, TimeUnit.SECONDS);

            assertThat(reply.claims()).isEmpty();
            verify(placements, never()).findFirstPlacementCandidates(anyInt());
            verify(harness, never()).claimLoad(any(), any(), any());
            verify(harness).recordHolderPoller(eq("pod-b"), eq("boot-b"), any(), eq(false));
        } finally {
            ingesting.shutdown();
        }
    }

    // 【補足】取り込み無効のインスタンス（work）では、チャネル機能を宣言したポーラーでも通常の claim（プル保持でない = false）になり、
    // 能力情報も記録しない。Session へのイベント配送は従来どおり push 方式で行われる。
    @Test
    void aClaimStaysPushServedWithoutIngestOrThePollersCapabilities() throws Exception {
        var released = candidate("released", 2);
        when(placements.findReservedClaims(anyString(), anyString(), anyInt())).thenReturn(List.of());
        when(placements.findClaimCandidates(100)).thenReturn(List.of(released));
        when(placements.claim("t", "released", released, "pod-b", "boot-b", false)).thenReturn(claim("released", 3));
        when(harness.claimLoad(any(), any(), any())).thenReturn(Map.of());

        // Ingest is off on this instance, so even a full channel poll claims as P1.1 does.
        // このインスタンスでは取り込みが無効なので、チャネルを完全にポーリングしても P1.1 と同じように
        // 操作権を取得する。
        work.poll("test-token", channelPoll(new ObjectMapper().readTree("{\"v\":1}"))).get(5, TimeUnit.SECONDS);

        verify(placements).claim("t", "released", released, "pod-b", "boot-b", false);
        verify(harness, never()).recordHolderPoller(any(), any(), any(), anyBoolean());
    }

    // 【補足】作業プル無効（5 番目の引数 false）のとき:
    //   - 一般のポーリングは 404 harness_work_pull_disabled
    //   - ただしプル保持中の Session を持つ保持者（holdsPullHeld=true）のポーリングには、要求の配達だけは続ける
    //     （配置の再提示や新規 claim は行わない）。そうしないとプル保持中の Session に要求が届かなくなる。
    @Test
    void withWorkPullOffOnlyAHolderOfPullHeldSessionsIsServed() throws Exception {
        var properties = new ManagedAgentProperties();
        properties.getHarness().setToken("test-token");
        properties.getHarness().setCapabilityDigest(DIGEST);
        var off = new HarnessWorkPoll(placements, requests, harness, properties, false, true);
        try {
            assertThatThrownBy(() -> off.poll("test-token", poll(1, 0)))
                    .isInstanceOf(ManagedAgentException.class)
                    .satisfies(error -> assertThat(((ManagedAgentException) error).getStatus()).isEqualTo(404))
                    .extracting("code").isEqualTo("harness_work_pull_disabled");
            when(placements.holdsPullHeld("pod-b", "boot-b")).thenReturn(true);
            when(requests.deliver(eq("boot-b"), anyInt(), anyLong())).thenReturn(List.of());

            assertThat(off.poll("test-token", holderPoll(0)).get(5, TimeUnit.SECONDS))
                    .isEqualTo(HarnessWorkPoll.Reply.EMPTY);
            verify(requests).deliver(eq("boot-b"), anyInt(), anyLong());
            verify(placements, never()).findReservedClaims(anyString(), anyString(), anyInt());
            verify(placements, never()).findClaimCandidates(anyInt());
        } finally {
            off.shutdown();
        }
    }

    // 【補足】読み込み情報を構築できない候補は claim しない（claim を先にして後で失敗すると、Session を抱えたまま渡せなくなる）。
    // claimLoad は「claim 後の想定配置（pod-b/boot-b、エポック+1、ACTIVE）」で呼ばれることも確認している。
    @Test
    void aSessionWhoseLoadCannotBeBuiltIsNeverClaimed() throws Exception {
        var released = candidate("released", 2);
        when(placements.findReservedClaims(anyString(), anyString(), anyInt())).thenReturn(List.of());
        when(placements.findClaimCandidates(100)).thenReturn(List.of(released));
        when(harness.claimLoad(any(), any(), any())).thenThrow(new IllegalStateException("not loadable"));

        assertThat(work.poll("test-token", poll(1, 0)).get(5, TimeUnit.SECONDS).claims()).isEmpty();
        verify(harness).claimLoad("t", "released",
                new Placement("t", "released", "ws", "pod-b", "boot-b", 3, "ACTIVE"));
        verify(placements, never()).claim(any(), any(), any(), any(), any(), anyBoolean());
    }

    // 【補足】読み込めない候補 "unloadable" で処理を止めず、次の "claimable" を claim する。空き枠 1 を満たしたら
    // 残りの "unneeded" は claimLoad すら呼ばない（無駄な処理をしない）。
    @Test
    void anUnloadableCandidateDoesNotConsumeTheCandidateBatch() throws Exception {
        var unloadable = candidate("unloadable", 2);
        var claimable = candidate("claimable", 5);
        var unneeded = candidate("unneeded", 8);
        when(placements.findClaimCandidates(100)).thenReturn(List.of(unloadable, claimable, unneeded));
        when(placements.claim("t", "claimable", claimable, "pod-b", "boot-b", false)).thenReturn(claim("claimable", 6));
        when(harness.claimLoad(eq("t"), anyString(), any())).thenAnswer(call -> {
            if (call.getArgument(1).equals("unloadable")) {
                throw new IllegalStateException("not loadable");
            }
            return Map.of("sessionId", call.getArgument(1));
        });

        var reply = work.poll("test-token", poll(1, 0)).get(5, TimeUnit.SECONDS);

        assertThat(reply.claims()).extracting(HarnessWorkPoll.ClaimOffer::sessionId).containsExactly("claimable");
        verify(harness, never()).claimLoad(eq("t"), eq("unneeded"), any());
    }

    // 【補足】あるプロセス（pod-b）の claim が DB 待ちなどで止まっていても、別プロセス（pod-c、待機 100ms）のポーリングは
    // 自分の期限どおりに（1 秒以内に）空応答で返ることを確認する。1 件の遅い claim が全体を巻き込まないため。
    @Test
    void aBlockedClaimDoesNotDelayAnUnrelatedWaiterPastItsDeadline() throws Exception {
        when(harness.acceptsWorkPullClaims(anyString(), anyString())).thenReturn(true);
        when(harness.acceptsWorkPullReoffers(anyString(), anyString())).thenReturn(true);
        when(placements.findReservedClaims(anyString(), anyString(), anyInt())).thenReturn(List.of());
        var blocked = candidate("blocked", 2);
        var queries = new AtomicInteger();
        var claimEntered = new CountDownLatch(1);
        var releaseClaim = new CountDownLatch(1);
        when(placements.findClaimCandidates(100))
                .thenAnswer(call -> queries.getAndIncrement() == 0 ? List.of(blocked) : List.of());
        when(harness.claimLoad(any(), any(), any())).thenReturn(Map.of());
        when(placements.claim("t", "blocked", blocked, "pod-b", "boot-b", false)).thenAnswer(call -> {
            claimEntered.countDown();
            if (!releaseClaim.await(2, TimeUnit.SECONDS)) {
                throw new IllegalStateException("claim release timed out");
            }
            return claim("blocked", 3);
        });
        var first = work.poll("test-token", poll(1, 20_000));
        assertThat(claimEntered.await(1, TimeUnit.SECONDS)).isTrue();

        var second = work.poll("test-token", new HarnessWorkPoll.Poll(
                "pod-c", "boot-c", DIGEST, FEATURES, 1, 100));
        HarnessWorkPoll.Reply secondReply;
        try {
            secondReply = second.get(1, TimeUnit.SECONDS);
        } finally {
            releaseClaim.countDown();
        }
        first.get(1, TimeUnit.SECONDS);

        assertThat(secondReply.claims()).isEmpty();
    }

    // 【補足】claim 試行用スレッドプール（ATTEMPT_THREADS=4）を 5 プロセスの止まった claim で飽和させても、
    // 6 番目のプロセス（待機 100ms）は 500ms 以内に空応答で返る。解放後は止まっていた 5 件とも claim を 1 件ずつ受け取る。
    @Test
    void aSaturatedAttemptPoolDoesNotDelayAnUnrelatedWaiterDeadline() throws Exception {
        when(harness.acceptsWorkPullClaims(anyString(), anyString())).thenReturn(true);
        when(harness.acceptsWorkPullReoffers(anyString(), anyString())).thenReturn(true);
        when(placements.findReservedClaims(anyString(), anyString(), anyInt())).thenReturn(List.of());
        var queries = new AtomicInteger();
        var claimsEntered = new CountDownLatch(4);
        var releaseClaims = new CountDownLatch(1);
        when(placements.findClaimCandidates(100))
                .thenAnswer(call -> List.of(candidate("blocked-" + queries.incrementAndGet(), 2)));
        when(harness.claimLoad(any(), any(), any())).thenReturn(Map.of());
        when(placements.claim(eq("t"), anyString(), any(), anyString(), anyString(), anyBoolean())).thenAnswer(call -> {
            claimsEntered.countDown();
            if (!releaseClaims.await(2, TimeUnit.SECONDS)) {
                throw new IllegalStateException("claim release timed out");
            }
            return new Claim(new Placement("t", call.getArgument(1), "ws", call.getArgument(3), call.getArgument(4),
                    3, "ACTIVE"), 99, true);
        });
        List<CompletableFuture<HarnessWorkPoll.Reply>> blockedPolls = new ArrayList<>();
        for (int process = 0; process < 5; process++) {
            blockedPolls.add(work.poll("test-token", new HarnessWorkPoll.Poll(
                    "pod-" + process, "boot-" + process, DIGEST, FEATURES, 1, 20_000)));
        }
        assertThat(claimsEntered.await(1, TimeUnit.SECONDS)).isTrue();

        var sixth = work.poll("test-token", new HarnessWorkPoll.Poll(
                "pod-c", "boot-c", DIGEST, FEATURES, 1, 100));
        try {
            assertThat(sixth.get(500, TimeUnit.MILLISECONDS).claims()).isEmpty();
        } finally {
            releaseClaims.countDown();
        }
        for (var pending : blockedPolls) {
            assertThat(pending.get(2, TimeUnit.SECONDS).claims()).hasSize(1);
        }
    }

    // 【補足】同じプロセスの古いポーリングの claim が進行中に、待機 100ms の新しいポーリングが来た場合:
    // 古い方は置き換えられてすぐ空応答、新しい方も進行中の試行の完了を待たずに自分の期限（約 100ms）で空応答になる。
    @Test
    void anExpiredReplacementDoesNotWaitForTheInFlightAttempt() throws Exception {
        when(placements.findReservedClaims(anyString(), anyString(), anyInt())).thenReturn(List.of());
        var blocked = candidate("blocked", 2);
        var queries = new AtomicInteger();
        var claimEntered = new CountDownLatch(1);
        var releaseClaim = new CountDownLatch(1);
        when(placements.findClaimCandidates(100))
                .thenAnswer(call -> queries.getAndIncrement() == 0 ? List.of(blocked) : List.of());
        when(harness.claimLoad(any(), any(), any())).thenReturn(Map.of());
        when(placements.claim("t", "blocked", blocked, "pod-b", "boot-b", false)).thenAnswer(call -> {
            claimEntered.countDown();
            if (!releaseClaim.await(2, TimeUnit.SECONDS)) {
                throw new IllegalStateException("claim release timed out");
            }
            return claim("blocked", 3);
        });
        var older = work.poll("test-token", poll(1, 20_000));
        assertThat(claimEntered.await(1, TimeUnit.SECONDS)).isTrue();

        var newer = work.poll("test-token", poll(1, 100));
        try {
            assertThat(older.get(100, TimeUnit.MILLISECONDS).claims()).isEmpty();
            assertThat(newer.get(200, TimeUnit.MILLISECONDS).claims()).isEmpty();
        } finally {
            releaseClaim.countDown();
        }
    }

    // 【補足】定期再確認による試行（2 回目の候補検索）が進行中に demand で起こされても、同じプロセス向けの提示処理を
    // 並行して走らせない（3 回目の検索は 200ms 以内に始まらない）。定期試行が終わればその結果 "woken" が返り、
    // 候補検索の回数は 2 回で済む。並行に提示すると同じ Session を二重に claim しうるため。
    @Test
    void aWakeRacingAPeriodicAttemptDoesNotRunConcurrentOffers() throws Exception {
        when(placements.findReservedClaims(anyString(), anyString(), anyInt())).thenReturn(List.of());
        var woken = candidate("woken", 2);
        var queries = new AtomicInteger();
        var periodicEntered = new CountDownLatch(1);
        var releasePeriodic = new CountDownLatch(1);
        var wakeQuery = new CountDownLatch(1);
        when(placements.findClaimCandidates(100)).thenAnswer(call -> {
            int query = queries.incrementAndGet();
            if (query == 2) {
                periodicEntered.countDown();
                if (!releasePeriodic.await(2, TimeUnit.SECONDS)) {
                    throw new IllegalStateException("periodic attempt release timed out");
                }
            } else if (query == 3) {
                wakeQuery.countDown();
            }
            return query == 1 ? List.of() : List.of(woken);
        });
        when(placements.claim("t", "woken", woken, "pod-b", "boot-b", false)).thenReturn(claim("woken", 3));
        when(harness.claimLoad(any(), any(), any())).thenReturn(Map.of());
        var pending = work.poll("test-token", poll(1, 20_000));
        assertThat(periodicEntered.await(2, TimeUnit.SECONDS)).isTrue();

        demand.run();
        try {
            assertThat(wakeQuery.await(200, TimeUnit.MILLISECONDS))
                    .as("the wake waits for the periodic process attempt").isFalse();
        } finally {
            releasePeriodic.countDown();
        }

        assertThat(pending.get(2, TimeUnit.SECONDS).claims())
                .extracting(HarnessWorkPoll.ClaimOffer::sessionId).containsExactly("woken");
        assertThat(queries).hasValue(2);
    }

    // 【補足】古いポーリングの claim が DB にコミットされる直前に新しいポーリングで置き換えられたケース:
    //   1. 古いポーリングは空応答で終わる（claim の結果は返せない）
    //   2. 新しいポーリングは古い試行の完了を待ち（その間は候補を再検索しない）
    //   3. 古い試行がコミットした予約を「予約済み」として再提示する → "taken" を受け取る
    // 結果として claim は 1 回だけで、候補検索も 1 回。コミット済みの予約が宙に浮かないことを保証する。
    @Test
    void supersessionMidOfferKeepsOneClaimAndReoffersTheCommittedReservation() throws Exception {
        when(harness.acceptsWorkPullClaims(anyString(), anyString())).thenReturn(true);
        when(harness.acceptsWorkPullReoffers(anyString(), anyString())).thenReturn(true);
        var taken = candidate("taken", 2);
        var held = claim("taken", 3);
        var committed = new AtomicBoolean();
        var claimEntered = new CountDownLatch(1);
        var releaseClaim = new CountDownLatch(1);
        var secondCandidateQuery = new CountDownLatch(1);
        var candidateQueries = new AtomicInteger();
        when(placements.findReservedClaims(anyString(), anyString(), anyInt()))
                .thenAnswer(call -> committed.get() ? List.of(held) : List.of());
        when(placements.findClaimCandidates(100)).thenAnswer(call -> {
            if (candidateQueries.incrementAndGet() == 2) {
                secondCandidateQuery.countDown();
            }
            return committed.get() ? List.of() : List.of(taken);
        });
        when(harness.claimLoad(any(), any(), any())).thenReturn(Map.of());
        when(placements.claim("t", "taken", taken, "pod-b", "boot-b", false)).thenAnswer(call -> {
            claimEntered.countDown();
            if (!releaseClaim.await(2, TimeUnit.SECONDS)) {
                throw new IllegalStateException("claim release timed out");
            }
            committed.set(true);
            return held;
        });
        var older = work.poll("test-token", poll(1, 20_000));
        assertThat(claimEntered.await(1, TimeUnit.SECONDS)).isTrue();

        var newer = work.poll("test-token", poll(1, 20_000));
        try {
            assertThat(older.get(1, TimeUnit.SECONDS).claims()).isEmpty();
            assertThat(secondCandidateQuery.await(200, TimeUnit.MILLISECONDS))
                    .as("the replacement waits for the superseded process attempt").isFalse();
        } finally {
            releaseClaim.countDown();
        }

        assertThat(newer.get(2, TimeUnit.SECONDS).claims())
                .extracting(HarnessWorkPoll.ClaimOffer::sessionId).containsExactly("taken");
        assertThat(candidateQueries).hasValue(1);
        verify(placements).claim("t", "taken", taken, "pod-b", "boot-b", false);
    }

    // 【補足】同じプロセス（pod-b/boot-b）から新しいポーリングが来たら、古い方は空応答で終わり、新しい方が待機を引き継ぐ。
    // 1 プロセスにつき待機者は常に 1 つ、という不変条件。
    @Test
    void aNewerPollFromTheSameProcessSupersedesTheOlderOne() throws Exception {
        when(placements.findReservedClaims(anyString(), anyString(), anyInt())).thenReturn(List.of());
        when(placements.findClaimCandidates(anyInt())).thenReturn(List.of());
        var older = work.poll("test-token", poll(1, 20_000));
        var newer = work.poll("test-token", poll(1, 20_000));

        assertThat(older.get(1, TimeUnit.SECONDS).claims()).isEmpty();
        assertThat(newer).isNotDone();
    }

    // 【補足】同じプロセスから 2 本のポーリングを同時に（ラッチで一斉にスタート）送る試行を 2,000 回繰り返し、
    // 毎回ちょうど一方だけが完了（置き換えられて空応答）し、もう一方が待機を続けることを確認する（競合状態の検出）。
    // ^ は排他的論理和（XOR）で「どちらか一方だけ true」を表す。
    @Test
    void concurrentPollsKeepOneWaiterPerProcess() throws Exception {
        when(harness.acceptsWorkPullClaims(anyString(), anyString())).thenReturn(true);
        when(harness.acceptsWorkPullReoffers(anyString(), anyString())).thenReturn(true);
        when(placements.findReservedClaims(anyString(), anyString(), anyInt())).thenReturn(List.of());
        when(placements.findClaimCandidates(anyInt())).thenReturn(List.of());
        var requests = Executors.newFixedThreadPool(2);
        try {
            for (int round = 0; round < 2_000; round++) {
                var start = new CountDownLatch(1);
                var poll = new HarnessWorkPoll.Poll("pod-b", "boot-" + round, DIGEST, FEATURES, 1, 20_000);
                var first = requests.submit(() -> {
                    start.await();
                    return work.poll("test-token", poll);
                });
                var second = requests.submit(() -> {
                    start.await();
                    return work.poll("test-token", poll);
                });
                start.countDown();
                var firstReply = first.get(5, TimeUnit.SECONDS);
                var secondReply = second.get(5, TimeUnit.SECONDS);
                assertThat(firstReply.isDone() ^ secondReply.isDone()).as("round %s", round).isTrue();
                var superseded = firstReply.isDone() ? firstReply : secondReply;
                assertThat(superseded.get(1, TimeUnit.SECONDS).claims()).isEmpty();
            }
        } finally {
            requests.shutdownNow();
        }
    }

    // 【補足】boot ID が異なれば（同じ pod でも）別プロセスとして扱い、互いに置き換えない（両方とも待機を続ける）。
    @Test
    void pollsFromDifferentProcessesStayIndependent() {
        when(harness.acceptsWorkPullClaims(anyString(), anyString())).thenReturn(true);
        when(harness.acceptsWorkPullReoffers(anyString(), anyString())).thenReturn(true);
        when(placements.findReservedClaims(anyString(), anyString(), anyInt())).thenReturn(List.of());
        when(placements.findClaimCandidates(anyInt())).thenReturn(List.of());
        var first = work.poll("test-token", new HarnessWorkPoll.Poll("pod-b", "boot-a", DIGEST, FEATURES, 1, 20_000));
        var second = work.poll("test-token", poll(1, 20_000));

        assertThat(first).isNotDone();
        assertThat(second).isNotDone();
    }

    // 【補足】以下はテスト用のポーリング生成ヘルパー。holderPoll は holder-channel/1 を追加し、空き枠 0（要求の受け取り専用）。
    private static HarnessWorkPoll.Poll holderPoll(long waitMillis) {
        var features = new ArrayList<>(FEATURES);
        features.add("holder-channel/1");
        return new HarnessWorkPoll.Poll("pod-b", "boot-b", DIGEST, features, 0, waitMillis);
    }

    // 【補足】holder-channel と event-ingest を宣言し、能力情報 JSON を添えたポーリング（空き枠 1、待機なし）。
    private static HarnessWorkPoll.Poll channelPoll(com.fasterxml.jackson.databind.JsonNode capabilities) {
        var features = new ArrayList<>(FEATURES);
        features.addAll(List.of("holder-channel/1", "event-ingest/1"));
        return new HarnessWorkPoll.Poll("pod-b", "boot-b", DIGEST, features, 1, 0, capabilities);
    }

    // 【補足】作業プル有効・取り込み有効の HarnessWorkPoll を作る（呼び出し側で shutdown すること）。
    private HarnessWorkPoll ingestingWork() {
        var properties = new ManagedAgentProperties();
        properties.getHarness().setToken("test-token");
        properties.getHarness().setCapabilityDigest(DIGEST);
        return new HarnessWorkPoll(placements, requests, harness, properties, true, true);
    }

    // 【補足】holder-channel・event-ingest・first-placement をすべて宣言したポーリング。
    private static HarnessWorkPoll.Poll firstPlacementPoll(long waitMillis) throws Exception {
        var features = new ArrayList<>(FEATURES);
        features.addAll(List.of("holder-channel/1", "event-ingest/1", "first-placement/1"));
        return new HarnessWorkPoll.Poll("pod-b", "boot-b", DIGEST, features, 1, waitMillis,
                new ObjectMapper().readTree("{\"v\":1}"));
    }

    // 【補足】必須機能だけを宣言した標準のポーリング（pod-b/boot-b）。
    private static HarnessWorkPoll.Poll poll(int freeSlots, long waitMillis) {
        return new HarnessWorkPoll.Poll("pod-b", "boot-b", DIGEST, FEATURES, freeSlots, waitMillis);
    }

    // 【補足】別プロセス（pod-a/boot-a）が解放した（RELEASED）claim 候補の配置。
    private static Placement candidate(String session, long epoch) {
        return new Placement("t", session, "ws", "pod-a", "boot-a", epoch, "RELEASED");
    }

    // 【補足】pod-b/boot-b が取得した ACTIVE な claim（予約期限 99）。
    private static Claim claim(String session, long epoch) {
        return new Claim(new Placement("t", session, "ws", "pod-b", "boot-b", epoch, "ACTIVE"), 99, true);
    }
}
