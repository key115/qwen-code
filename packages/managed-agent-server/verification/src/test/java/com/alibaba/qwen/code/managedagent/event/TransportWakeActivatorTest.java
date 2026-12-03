package com.alibaba.qwen.code.managedagent.event;

import com.alibaba.qwen.code.managedagent.AutomationHarnessFake;
import com.alibaba.qwen.code.managedagent.contracts.event.ManagedEventEnvelope;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.event.TransportWakeActivator.LoadOutcome;
import com.alibaba.qwen.code.managedagent.event.TransportWakeActivator.Outcome;
import com.alibaba.qwen.code.managedagent.persistence.JdbcTransportConsumerStore;
import com.alibaba.qwen.code.managedagent.repository.TransportConsumerStore.WakeFence;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

import java.util.ArrayList;
import java.util.List;
import java.util.Optional;
import java.util.concurrent.Executor;
import java.util.concurrent.RejectedExecutionException;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

// 【補足】このファイルの役割: TransportWakeActivator（MQ で届いた起床要求 wake.requested を処理する役割）の単体テスト。
// 起床要求は「停止（中断）しているセッションを、どこかのサーバーで再開させてほしい」という合図。処理の流れ:
//   1. SQL から起床可否の判定材料（WakeFence: セッション状態、ワークスペース、ジャーナルヘッドの状態、
//      コミット済みシーケンス、生きている書き手の有無、バックストップ担当か）を読む
//   2. 起床不要・不可なら何もせず理由を Outcome で返す（重複、所有済み、終了済み、未知など）
//   3. 起床すべきなら claimWake() で DB 上の権利を取り（他レプリカとの重複処理を防ぐ）、
//      実際の再開（harness.recoverForWake）は別スレッドの実行キューに積む
// 取りこぼした起床は、定期的に動く保険の処理（backstop）が拾う設計になっている。
// DB ストアとハーネス接続はモック。Executor を queued::add にしてキューに積まれたタスクをテストから実行する。
class TransportWakeActivatorTest {
    private static final String DIGEST = "a".repeat(64);

    private JdbcTransportConsumerStore store;
    private HarnessConnector harness;
    private List<String> activated;
    private List<Runnable> queued;
    private TransportWakeActivator activator;

    private static ManagedEventEnvelope wake(long sequence) {
        return envelope("authoritative_journal", "wake.requested", sequence);
    }

    private static ManagedEventEnvelope envelope(String stream, String kind,
            long sequence) {
        return new ManagedEventEnvelope(1, "s1", "t1", "w1", stream, sequence,
                "evt-" + sequence, kind, 1_760_000_000_000L,
                new ManagedEventEnvelope.PayloadRef(DIGEST));
    }

    // 【補足】WakeFence を作るヘルパー群。引数は順に セッション状態 / ジャーナルのワークスペース ID /
    // ジャーナルヘッドの状態（SEALED = 中断で封印済み、ACTIVE = 動作中）/ コミット済みシーケンス / 生きている書き手の有無。
    // 最後の backstopOwned は false 固定（バックストップ担当のケースは個別テストで直接作る）。
    // fenceIs() はストアのモックがその WakeFence を返すよう設定し、verifyNoAttempt() は権利取得も再開も
    // 行っていないことを確認する。
    private static WakeFence fence(String status, String workspace,
            String state, long committed, boolean liveWriter) {
        return new WakeFence(status, workspace, state, committed, liveWriter, false);
    }

    private void fenceIs(String status, String workspace, String state,
            long committed, boolean liveWriter) {
        when(store.wakeFence("t1", "s1")).thenReturn(Optional.of(
                fence(status, workspace, state, committed, liveWriter)));
    }

    private void verifyNoAttempt() {
        verify(store, never()).claimWake(anyString(), anyString(), anyLong());
        verify(harness, never()).recoverForWake(anyString(), anyString());
    }

    @BeforeEach
    void setUp() {
        store = mock(JdbcTransportConsumerStore.class);
        harness = mock(HarnessConnector.class);
        when(harness.isAvailable()).thenReturn(true);
        activated = new ArrayList<>();
        queued = new ArrayList<>();
        activator = new TransportWakeActivator(store, harness, activated::add,
                queued::add);
    }

    // 【補足】正常系: 書き手がおらずヘッドが SEALED（中断済み）のセッションへの起床要求は、リスナースレッド上で
    // 権利を取得して SCHEDULED を返し、再開処理はキューのタスク実行時に初めて行われることを検証する。
    // 再開は recoverForWake（中断からの復旧）を使い activateForWake は使わない。成功したセッションは activated に記録される。
    @Test
    void anUnownedWakeIsClaimedOnTheListenerAndLoadedOffIt() {
        fenceIs("ACTIVE", "w1", "SEALED", 5, false);
        when(store.claimWake("t1", "s1", 3)).thenReturn(true);

        assertEquals(Outcome.SCHEDULED, activator.onWake(wake(3)));

        // Nothing loaded on the listener thread: the ordered lane moves on.
        // リスナーのスレッドでは何も読み込まないので、順序を保つ配送経路は次に進める。
        verify(harness, never()).recoverForWake(anyString(), anyString());
        assertEquals(1, queued.size());
        queued.getFirst().run();
        verify(harness).recoverForWake("t1", "s1");
        verify(harness, never()).activateForWake(anyString(), anyString());
        assertEquals(List.of("s1"), activated);
    }

    // 【補足】権利取得（claimWake）が false ＝ 既に同じ起床を処理済み（MQ の再配信など）の場合は DUPLICATE で何もしないことを検証する。
    @Test
    void aRedeliveredWakeIsANoOp() {
        fenceIs("ACTIVE", "w1", "ACTIVE", 5, false);
        when(store.claimWake("t1", "s1", 3)).thenReturn(false);

        assertEquals(Outcome.DUPLICATE, activator.onWake(wake(3)));

        assertEquals(List.of(), queued);
    }

    // 【補足】既に生きている書き手がいる（どこかで実行中の）セッションなら OWNED で、権利取得もしないことを検証する。
    @Test
    void aWakeForAHeldSessionIsANoOpAndClaimsNothing() {
        fenceIs("ACTIVE", "w1", "ACTIVE", 5, true);

        assertEquals(Outcome.OWNED, activator.onWake(wake(3)));

        verifyNoAttempt();
    }

    // 【補足】正常な中断時にヘッドへ「まだ期限前/配送物なし」の印が付いている（backstopOwned=true）場合は、
    // NOT_DUE としてバックストップに任せ、ここでは何もしないことを検証する。
    @Test
    void aWakeForAStampedHeadNotYetDueIsLeftToTheBackstop() {
        when(store.wakeFence("t1", "s1")).thenReturn(Optional.of(
                new WakeFence("ACTIVE", "w1", "SEALED", 5, false, true)));

        assertEquals(Outcome.NOT_DUE, activator.onWake(wake(3)));

        verifyNoAttempt();
    }

    // 【補足】終了済み・終了中・削除中・削除済みのセッションに対する古い起床要求は SETTLED として無視することを検証する。
    @Test
    void aStaleWakeForASettledSessionIsANoOp() {
        for (String[] settled : new String[][] {
                {"CLOSED", "SEALED"}, {"CLOSING", "ACTIVE"},
                {"ACTIVE", "DELETING"}, {"ACTIVE", "DELETED"}}) {
            fenceIs(settled[0], "w1", settled[1], 5, false);

            assertEquals(Outcome.SETTLED, activator.onWake(wake(3)),
                    String.join("/", settled));
        }
        verifyNoAttempt();
    }

    // 【補足】SQL で裏付けが取れない起床要求は何もしないことを検証する:
    //   - セッションが DB に無い → UNKNOWN_SESSION
    //   - 起床のシーケンス（3）がまだコミット済み位置（2）より先＝DB から見えていない → NOT_VISIBLE
    //   - メッセージのワークスペースと DB 上のワークスペースが違う → WORKSPACE_MISMATCH
    @Test
    void aWakeSqlCannotShowIsANoOp() {
        when(store.wakeFence("t1", "s1")).thenReturn(Optional.empty());
        assertEquals(Outcome.UNKNOWN_SESSION, activator.onWake(wake(3)));

        fenceIs("ACTIVE", "w1", "ACTIVE", 2, false);
        assertEquals(Outcome.NOT_VISIBLE, activator.onWake(wake(3)));

        fenceIs("ACTIVE", "w-other", "ACTIVE", 5, false);
        assertEquals(Outcome.WORKSPACE_MISMATCH, activator.onWake(wake(3)));

        verifyNoAttempt();
    }

    // 【補足】authoritative_journal ストリームの wake.requested だけが対象で、それ以外（別種別、public_event 側の同名種別）は
    // DB を読みもせず NOT_A_WAKE を返すことを検証する。
    @Test
    void onlyAJournalWakeIsThisRolesBusiness() {
        assertEquals(Outcome.NOT_A_WAKE, activator.onWake(
                envelope("authoritative_journal", "input.accepted", 3)));
        assertEquals(Outcome.NOT_A_WAKE, activator.onWake(
                envelope("public_event", "wake.requested", 3)));

        verify(store, never()).wakeFence(anyString(), anyString());
    }

    // 【補足】このサーバーのハーネス接続が使えない場合は UNAVAILABLE とし、権利を取得しない
    // （取ってしまうと他の使えるレプリカが処理できなくなる）ことを検証する。
    @Test
    void anUnavailableHarnessClaimsNothing() {
        fenceIs("ACTIVE", "w1", "SEALED", 5, false);
        when(harness.isAvailable()).thenReturn(false);

        assertEquals(Outcome.UNAVAILABLE, activator.onWake(wake(3)));

        verifyNoAttempt();
    }

    // 【補足】権利取得後に実行キューが満杯で投入できなかった場合は DROPPED とし、再開は行わず
    // バックストップに任せることを検証する。
    @Test
    void aFullLoadPoolDropsTheClaimedWakeToTheBackstop() {
        fenceIs("ACTIVE", "w1", "SEALED", 5, false);
        when(store.claimWake("t1", "s1", 3)).thenReturn(true);
        Executor full = command -> {
            throw new RejectedExecutionException("full");
        };
        TransportWakeActivator saturated = new TransportWakeActivator(store,
                harness, activated::add, full);

        assertEquals(Outcome.DROPPED, saturated.onWake(wake(3)));

        verify(harness, never()).recoverForWake(anyString(), anyString());
    }

    // Whether another writer won is read from SQL after the failure, never
    // from the failure's status: a 409 also names a parked Turn.
    // 別の書き込み主体が競合に勝ったかは、失敗後に SQL から読み取る。409 は保留中のターンも示すため、
    // 失敗のステータスだけでは判断しない。
    // 【補足】再開（load）が 409 で失敗したあと:
    //   - SQL で生きている書き手が見えた → FENCED（他者が再開済みなので正常に譲った）
    //   - 書き手が見えない → FAILED（本当の失敗）
    //   - SQL 自体が失敗 → FAILED
    // いずれの場合も activated には記録されない。
    @Test
    void aFailedLoadIsFencedOnlyWhenSqlShowsAnotherWriter() {
        doThrow(AutomationHarnessFake.refusal(409, "writer_conflict"))
                .when(harness).recoverForWake("t1", "s1");

        when(store.wakeFence("t1", "s1")).thenReturn(Optional.of(
                fence("ACTIVE", "w1", "ACTIVE", 5, true)));
        assertEquals(LoadOutcome.FENCED, activator.load(wake(3)));

        when(store.wakeFence("t1", "s1")).thenReturn(Optional.of(
                fence("ACTIVE", "w1", "SEALED", 5, false)));
        assertEquals(LoadOutcome.FAILED, activator.load(wake(3)));

        when(store.wakeFence("t1", "s1")).thenThrow(
                new IllegalStateException("database down"));
        assertEquals(LoadOutcome.FAILED, activator.load(wake(3)));

        assertEquals(List.of(), activated);
    }
}
