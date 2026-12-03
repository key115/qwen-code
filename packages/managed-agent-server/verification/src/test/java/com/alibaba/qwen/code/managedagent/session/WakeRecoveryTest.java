package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.persistence.JdbcChildResultRelayStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcWakeRecoveryStore;
import com.alibaba.qwen.code.managedagent.repository.WakeRecoveryStore.Candidate;
import com.fasterxml.jackson.databind.node.JsonNodeFactory;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

import java.util.List;
import java.util.Optional;

import static org.mockito.Mockito.*;

// 【補足】このファイルの役割: control-plane の session/WakeRecovery.java（ウェイク復旧の定期走査ジョブ）の単体テスト。
// WakeRecovery.scan() は「Harness（エージェント実行ランタイム）の担当者が居なくなったが、未処理の入力が残っている
// セッション」を探し、harness.recoverForWake() で Harness に読み込み直させる。このテストでは DB・Harness・
// 子実行レコードをすべて Mockito のモックにし、scan() がどの順でどのメソッドを呼ぶか / 呼ばないかを検証する。
// Candidate の引数の並び（WakeRecoveryStore.Candidate）:
//   (tenantId, workspaceId, sessionId, journalRevision, committedSequence, compactedThroughRevision,
//    parentSessionId, parentChildRunId, stamped)
//   - parentSessionId/parentChildRunId が非 null なら「子セッション（サブエージェント実行）」
//   - stamped=true は「封印時に未処理入力ありと証明済み（印付き）」で、ジャーナル再生を省略できる
// scan() の手順の要点: claim → (未印なら) hasPendingInput で証明 → recordPending で記録 → (子なら) 親の実行状態確認
//   → recoverForWake。どこかで失敗/否定されたら、その候補はスキップして次の候補へ進む。
class WakeRecoveryTest {
    private final JdbcWakeRecoveryStore store = mock(JdbcWakeRecoveryStore.class);
    private final HarnessConnector harness = mock(HarnessConnector.class);
    private final JdbcChildResultRelayStore records = mock(JdbcChildResultRelayStore.class);
    private final ManagedAgentProperties properties = new ManagedAgentProperties();

    // 【補足】既定ワークスペース ID を "workspace" にして WakeRecovery を組み立てる。
    // scan() は store.findPending("workspace", 8) を呼ぶので、各テストはその呼び出しをスタブする。
    private WakeRecovery recovery() {
        properties.getSessionStore().setWorkspaceId("workspace");
        return new WakeRecovery(store, harness, records, properties);
    }

    // 【補足】1 件目の recoverForWake が例外を投げても、2 件目の候補は処理される（飢餓 starvation を起こさない）。
    // また 1 件目は recordPending(first, false) で「保留なし」に書き換えられない＝永続的な再試行の手掛かりが残ることを確認する。
    @Test
    void aFailedLoadLeavesDurableRetryAndDoesNotStarveAnotherSession() {
        var first = new Candidate("tenant", "workspace", "first", 1, 2, 0, null, null, false);
        var second = new Candidate("tenant", "workspace", "second", 1, 2, 0, null, null, false);
        when(harness.isAvailable()).thenReturn(true);
        when(store.findPending("workspace", 8)).thenReturn(List.of(first, second));
        for (var row : List.of(first, second)) {
            when(store.claim(row)).thenReturn(true);
            when(store.hasPendingInput(row)).thenReturn(Optional.of(true));
            when(store.recordPending(row, true)).thenReturn(true);
        }
        doThrow(new IllegalStateException("unavailable")).when(harness).recoverForWake("tenant", "first");
        recovery().scan();
        verify(harness).recoverForWake("tenant", "second");
        verify(store, never()).recordPending(first, false);
    }

    // 【補足】hasPendingInput が Optional.empty()（ジャーナルが途中までしか読めず判定不能）の候補は、
    // 記録（recordPending）も読み込み（recoverForWake）もせずに見送り、次の候補は通常どおり復旧することを検証する。
    @Test
    void aPartialProofNeitherStampsNorLoadsAndLetsTheNextCandidateRecover() {
        var first = new Candidate("tenant", "workspace", "first", 1000, 1000, 0, null, null, false);
        var second = new Candidate("tenant", "workspace", "second", 1, 1, 0, null, null, false);
        when(harness.isAvailable()).thenReturn(true);
        when(store.findPending("workspace", 8)).thenReturn(List.of(first, second));
        when(store.claim(first)).thenReturn(true);
        when(store.claim(second)).thenReturn(true);
        when(store.hasPendingInput(first)).thenReturn(Optional.empty());
        when(store.hasPendingInput(second)).thenReturn(Optional.of(true));
        when(store.recordPending(second, true)).thenReturn(true);
        recovery().scan();
        verify(store, never()).recordPending(eq(first), anyBoolean());
        verify(harness, never()).recoverForWake("tenant", "first");
        verify(harness).recoverForWake("tenant", "second");
    }

    // 【補足】子セッションで、親側の子実行（child run）に stopRequested=true が立っている場合は、
    // 一旦 pending=true を記録した後でも recordPending(child, false) で保留を解除し、Harness には読み込ませない。
    // 停止を要求された子を勝手に再開させないための検証。
    @Test
    void aStoppedChildDoesNotRestartItsPendingMessages() {
        var child = new Candidate("tenant", "workspace", "child", 1, 2, 0, "parent", "run", false);
        when(harness.isAvailable()).thenReturn(true);
        when(store.findPending("workspace", 8)).thenReturn(List.of(child));
        when(store.claim(child)).thenReturn(true);
        when(store.hasPendingInput(child)).thenReturn(Optional.of(true));
        when(store.recordPending(child, true)).thenReturn(true);
        when(records.childRunBody("tenant", "parent", "run"))
                .thenReturn(JsonNodeFactory.instance.objectNode().put("stopRequested", true));
        recovery().scan();
        verify(store).recordPending(child, true);
        verify(store).recordPending(child, false);
        verify(records).childRunBody("tenant", "parent", "run");
        verify(harness, never()).recoverForWake(anyString(), anyString());
    }

    // 【補足】親の子実行の状態ごとに挙動を確認するパラメータ化テスト。
    // "running"（実行中）のときだけ recoverForWake が呼ばれ、終端状態（settled/failed/cancelled）では
    // 読み込まずに保留を解除する（ManagedExtensionRecords.isTerminalRunState の判定）。
    @ParameterizedTest
    @ValueSource(strings = {"settled", "failed", "cancelled", "running"})
    void onlyAnActiveChildRunCanRecover(String state) {
        var child = new Candidate("tenant", "workspace", "child", 1, 2, 0, "parent", "run", false);
        when(harness.isAvailable()).thenReturn(true);
        when(store.findPending("workspace", 8)).thenReturn(List.of(child));
        when(store.claim(child)).thenReturn(true);
        when(store.hasPendingInput(child)).thenReturn(Optional.of(true));
        when(store.recordPending(child, true)).thenReturn(true);
        var body = JsonNodeFactory.instance.objectNode().put("stopRequested", false);
        body.putObject("run").put("state", state);
        when(records.childRunBody("tenant", "parent", "run")).thenReturn(body);
        recovery().scan();
        verify(records).childRunBody("tenant", "parent", "run");
        if ("running".equals(state)) {
            verify(harness).recoverForWake("tenant", "child");
            verify(store, never()).recordPending(child, false);
        } else {
            verify(harness, never()).recoverForWake(anyString(), anyString());
            verify(store).recordPending(child, false);
        }
    }

    // 【補足】stamped=true の候補は封印時に未処理入力が証明済みなので、hasPendingInput（ジャーナル再生）も
    // recordPending も呼ばずに直接 recoverForWake することを検証する（無駄な再生コストを避ける最適化）。
    @Test
    void aStampedHeadLoadsWithoutReplayingItsJournal() {
        var row = new Candidate("tenant", "workspace", "session", 40, 80, 0, null, null, true);
        when(harness.isAvailable()).thenReturn(true);
        when(store.findPending("workspace", 8)).thenReturn(List.of(row));
        when(store.claim(row)).thenReturn(true);
        recovery().scan();
        verify(store, never()).hasPendingInput(any());
        verify(store, never()).recordPending(any(), anyBoolean());
        verify(harness).recoverForWake("tenant", "session");
    }

    // 【補足】印付きでも子セッションなら親の停止要求は確認する。停止要求済みなら保留を解除して読み込まない。
    @Test
    void aStampedChildOfAStoppedRunIsClearedWithoutLoading() {
        var child = new Candidate("tenant", "workspace", "child", 1, 2, 0, "parent", "run", true);
        when(harness.isAvailable()).thenReturn(true);
        when(store.findPending("workspace", 8)).thenReturn(List.of(child));
        when(store.claim(child)).thenReturn(true);
        when(records.childRunBody("tenant", "parent", "run"))
                .thenReturn(JsonNodeFactory.instance.objectNode().put("stopRequested", true));
        recovery().scan();
        verify(store, never()).hasPendingInput(any());
        verify(store).recordPending(child, false);
        verify(harness, never()).recoverForWake(anyString(), anyString());
    }

    // 【補足】ジャーナル再生の結果「未処理入力なし」（Optional.of(false)）なら、保留のヒントを false で記録して終わる。
    // Harness は読み込まず、親の子実行レコードも一切参照しない（verifyNoInteractions）。
    @Test
    void aSettledPrefixClearsTheHintWithoutLoading() {
        var row = new Candidate("tenant", "workspace", "session", 1, 2, 0, null, null, false);
        when(harness.isAvailable()).thenReturn(true);
        when(store.findPending("workspace", 8)).thenReturn(List.of(row));
        when(store.claim(row)).thenReturn(true);
        when(store.hasPendingInput(row)).thenReturn(Optional.of(false));
        when(store.recordPending(row, false)).thenReturn(true);
        recovery().scan();
        verify(store).recordPending(row, false);
        verify(harness, never()).recoverForWake(anyString(), anyString());
        verifyNoInteractions(records);
    }

    // 【補足】recordPending(row, true) が false（楽観ロック等で記録を拒否された＝他者が先に状態を変えた）なら、
    // その証明は信用できないので、親の確認も読み込みも行わない。
    @Test
    void aRefusedProofStampNeverReadsTheParentOrLoadsWork() {
        var row = new Candidate("tenant", "workspace", "child", 1, 2, 0, "parent", "run", false);
        when(harness.isAvailable()).thenReturn(true);
        when(store.findPending("workspace", 8)).thenReturn(List.of(row));
        when(store.claim(row)).thenReturn(true);
        when(store.hasPendingInput(row)).thenReturn(Optional.of(true));
        when(store.recordPending(row, true)).thenReturn(false);
        recovery().scan();
        verify(store).recordPending(row, true);
        verify(harness, never()).recoverForWake(anyString(), anyString());
        verifyNoInteractions(records);
    }

    // 【補足】前半: Harness が使えない（isAvailable の既定値 false）間は DB に一切触れない。
    // 後半: claim() がスタブされず false を返す（他ノードに処理権を取られた）場合、証明も読み込みも行わない。
    @Test
    void unavailableHarnessAndLostClaimNeverReadOrLoadWork() {
        recovery().scan();
        verifyNoInteractions(store);
        when(harness.isAvailable()).thenReturn(true);
        var row = new Candidate("tenant", "workspace", "session", 1, 2, 0, null, null, false);
        when(store.findPending("workspace", 8)).thenReturn(List.of(row));
        recovery().scan();
        verify(store, never()).hasPendingInput(row);
        verify(harness, never()).recoverForWake(anyString(), anyString());
    }
}
