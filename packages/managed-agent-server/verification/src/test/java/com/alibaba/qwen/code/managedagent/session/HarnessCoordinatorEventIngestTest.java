package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector.Admission;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector.Attachment;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.contracts.workspace.RuntimeWarmer;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnRecord;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.springframework.test.util.ReflectionTestUtils;

import java.time.Clock;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.Optional;

import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

// 【補足】このファイルの役割: HarnessCoordinator（control-plane/.../session/HarnessCoordinator.java）の
// 「イベント取り込み（event ingest）」方式に関する単体テスト。
// ターン（利用者の 1 回の入力に対するエージェントの処理単位）のイベントを受け取る方式は 2 つある:
//   - ingest（push）方式: Harness がイベントを制御プレーンへ直接送ってくる。制御プレーンはストリームを開かず、
//     ターンのリース（処理権）を Harness 側（所有者名 "harness:<bootId>"）へ引き渡す（recordAdmissionHandOff）
//   - stream（pull）方式: 制御プレーンが harness.stream() で SSE ストリームを開いてイベントを読みに行く
// ingest は設定 qwen.managed-agent.event-ingest.enabled が true かつ harness.supportsEventIngest() が true のときだけ使う。
// ここでは方式の選択と、それぞれの後処理（受付の記録・ストリームを開くか否か）を検証する。
class HarnessCoordinatorEventIngestTest {
    private static final List<Map<String, Object>> INPUT = List.of(Map.of("type", "text", "text", "hello"));
    private static final String DIGEST = "sha256:" + "a".repeat(64);
    private final AgentStateStore store = mock(AgentStateStore.class);
    private final HarnessConnector harness = mock(HarnessConnector.class);
    private final TurnRecord claimed = turn("ACCEPTED", null, null);

    // 【補足】全テスト共通のモック設定。ターンの取得（claimTurn/findTurn）、セッション取得、
    // Harness への接続（createOrLoad → bootId "boot-1"）、バインド（bindHarness）がすべて成功する状態を作る。
    @BeforeEach
    void setUp() {
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn"), anyString(), any(Duration.class)))
                .thenReturn(Optional.of(claimed));
        when(store.requireSession("tenant", "session")).thenReturn(new SessionRecord("tenant", "session",
                "qwen-code", null, "ACTIVE", null, null, 0, 0, 0, 0, null, 1));
        when(store.bindHarness(eq("tenant"), eq("session"), eq("turn"), anyString(), eq("boot-1")))
                .thenReturn(true);
        when(store.findTurn("tenant", "session", "turn")).thenReturn(Optional.of(claimed));
        when(harness.createOrLoad("tenant", "session", false)).thenReturn(new Attachment("boot-1", null, null, null));
    }

    // 【補足】ingest 有効・Harness 対応のとき、新規送信後にリースを Harness に引き渡し、ストリームを開かないことを検証する。
    // 期待値:
    //   - recordAdmissionHandOff が epoch-1 / lastEventId=4 / 所有者 "harness:boot-1" / リース 60 秒（既定値）で呼ばれる
    //   - pull 方式用の recordAdmission、リース解放 releaseTurnLease、stream() はどれも呼ばれない
    // ストリームも開くとイベントを二重に取り込んでしまうため、「開かない」ことが重要。
    @Test
    void handsAFreshSubmissionToTheHarnessWithoutOpeningAStream() {
        when(harness.supportsEventIngest()).thenReturn(true);
        when(harness.submit("tenant", "session", "prompt", INPUT, DIGEST, "turn")).thenReturn(new Admission(4, "epoch-1"));
        when(store.recordAdmissionHandOff(eq("tenant"), eq("session"), eq("turn"), anyString(), eq("epoch-1"),
                eq(4L), eq("harness:boot-1"), any(Duration.class))).thenReturn(true);

        dispatch(true);

        verify(store).recordAdmissionHandOff(eq("tenant"), eq("session"), eq("turn"), anyString(), eq("epoch-1"),
                eq(4L), eq("harness:boot-1"), eq(Duration.ofSeconds(60)));
        verify(store, never()).recordAdmission(anyString(), anyString(), anyString(), anyString(), anyString(),
                anyLong());
        verify(store, never()).releaseTurnLease(anyString(), anyString(), anyString(), anyString());
        verify(harness, never()).stream(anyString(), anyString(), anyLong(), anyString());
    }

    // 【補足】受付（admission）の前に取り消された（CANCELLING）ターンは、Harness へ引き渡さず
    // 制御プレーン側のストリームで最後まで面倒を見ることを検証する。
    // recordAdmissionHandOff はスタブしていないのでモックの既定値 false（引き渡し失敗）を返し、
    // その後の findTurn が CANCELLING を返す。期待値: harness.cancel() で取り消しを送り、stream() を開く。
    // stream() はわざと例外を投げさせ、そこでテストの処理を打ち切っている（以降の消費処理は対象外）。
    @Test
    void keepsATurnCancelledBeforeItsAdmissionOnTheStream() {
        when(harness.supportsEventIngest()).thenReturn(true);
        when(harness.submit("tenant", "session", "prompt", INPUT, DIGEST, "turn")).thenReturn(new Admission(4, "epoch-1"));
        when(store.findTurn("tenant", "session", "turn"))
                .thenReturn(Optional.of(claimed), Optional.of(turn("CANCELLING", "epoch-1", 4L)));
        when(harness.stream("tenant", "session", 4, "epoch-1")).thenThrow(new IllegalStateException("stop"));

        dispatch(true);

        verify(store).recordAdmissionHandOff(eq("tenant"), eq("session"), eq("turn"), anyString(), eq("epoch-1"),
                eq(4L), eq("harness:boot-1"), any(Duration.class));
        verify(harness).cancel("tenant", "session");
        verify(harness).stream("tenant", "session", 4, "epoch-1");
    }

    // 【補足】ingest が無効（enabled=false）または Harness 非対応（supported=false）なら、従来の pull 方式になることを検証する。
    // 期待値: 6 引数版ではなく 5 引数版の submit()（turnId を渡さない旧 API）を使い、recordAdmission で受付を記録し、
    // 引き渡し（recordAdmissionHandOff）はせず、stream() を開く。
    @ParameterizedTest
    @CsvSource({"false, true", "true, false"})
    void streamsWhenIngestIsOffOrUnsupported(boolean enabled, boolean supported) {
        when(harness.supportsEventIngest()).thenReturn(supported);
        when(harness.submit("tenant", "session", "prompt", INPUT, DIGEST)).thenReturn(new Admission(4, "epoch-1"));
        when(store.findTurn("tenant", "session", "turn"))
                .thenReturn(Optional.of(claimed), Optional.of(turn("RUNNING", "epoch-1", 4L)));
        when(harness.stream("tenant", "session", 4, "epoch-1")).thenThrow(new IllegalStateException("stop"));

        dispatch(enabled);

        verify(store).recordAdmission(eq("tenant"), eq("session"), eq("turn"), anyString(), eq("epoch-1"), eq(4L));
        verify(store, never()).recordAdmissionHandOff(anyString(), anyString(), anyString(), anyString(),
                anyString(), anyLong(), anyString(), any(Duration.class));
        verify(harness, never()).submit(anyString(), anyString(), anyString(), any(), anyString(), anyString());
        verify(harness).stream("tenant", "session", 4, "epoch-1");
    }

    // 【補足】テスト用に HarnessCoordinator を組み立てて dispatch() を 1 回実行するヘルパー。
    // eventIngestEnabled は Spring の @Value で注入される private フィールドなので、
    // ReflectionTestUtils.setField（リフレクションで private フィールドを書き換える Spring のテスト用ユーティリティ）で設定する。
    // directExecutor() はタスクを同じスレッドで即実行するため、dispatch() から戻った時点で処理は終わっている。
    private void dispatch(boolean ingestEnabled) {
        HarnessCoordinator coordinator = new HarnessCoordinator(store, harness, new HarnessEventProjector(),
                mock(RuntimeWarmer.class), CoordinatorTestSupport.directExecutor(), Clock.systemUTC(),
                new ManagedAgentProperties());
        ReflectionTestUtils.setField(coordinator, "eventIngestEnabled", ingestEnabled);
        try {
            coordinator.dispatch("tenant", "session", "turn");
        } finally {
            coordinator.close();
        }
    }

    // 【補足】指定した状態・epoch・最終イベント ID を持つ TurnRecord（ターンの DB 行を表すレコード）を作るヘルパー。
    private static TurnRecord turn(String status, String eventEpoch, Long lastEventId) {
        return new TurnRecord("tenant", "session", "turn", "prompt", INPUT, DIGEST, status, false, eventEpoch,
                lastEventId, "previous-owner", Long.MAX_VALUE, 0, 0, 0, null, null, null, 1, 1, null, 1);
    }
}
