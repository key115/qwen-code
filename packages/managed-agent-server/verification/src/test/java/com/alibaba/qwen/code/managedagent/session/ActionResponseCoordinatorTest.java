package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.harness.UnavailableHarnessConnector;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedActionStore;
import org.junit.jupiter.api.Test;

import java.time.Clock;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.concurrent.ExecutorService;

import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.verifyNoMoreInteractions;

// 【補足】このファイルの役割: ActionResponseCoordinator（control-plane/.../session/ActionResponseCoordinator.java）
// の単体テスト。ActionResponseCoordinator は、エージェントが求めた「アクション」（ツール実行の承認確認など）
// への利用者の応答を Hosted Harness（エージェント実行環境）へ非同期に届ける調整役。
// ここでは「このレプリカ（サーバーインスタンス）で Harness が無効なとき」の振る舞いだけを確認する。
// 依存はすべて Mockito のモック（mock(): 呼び出しを記録するだけの偽物）で置き換え、DB や Harness には触れない。
class ActionResponseCoordinatorTest {
    // 【補足】Harness が無効なレプリカは、承認応答の配送を自分では行わず、別のレプリカに任せることを検証する。
    // 手順:
    //   1. UnavailableHarnessConnector（isAvailable() が false を返す「Harness なし」実装）で coordinator を組み立てる
    //   2. recover()（定期スキャン）と dispatch()（配送開始）を呼ぶ
    //   3. 期待値: recover() 冒頭の settleEndedResponses(現在時刻=100) だけは実行される
    //      （終了済みアクションへの応答の確定は Harness 不要の DB 処理なので、どのレプリカでも行ってよい）。
    //      それ以外の actions 操作・sessions・executor（スレッド投入）は一切呼ばれない。
    // これが崩れると、Harness を持たないレプリカが配送を横取りして失敗させ、本来配送できる別レプリカの
    // 処理を妨げてしまう。Clock.fixed() は時刻を 100ms に固定し、引数を厳密に検証するためのもの。
    @Test
    void disabledHarnessLeavesApprovalResponsesForAnotherReplica() {
        AgentStateStore sessions = mock(AgentStateStore.class);
        JdbcManagedActionStore actions = mock(JdbcManagedActionStore.class);
        ExecutorService executor = mock(ExecutorService.class);
        ActionResponseCoordinator coordinator = new ActionResponseCoordinator(
                sessions, actions, new UnavailableHarnessConnector(), executor,
                Clock.fixed(Instant.ofEpochMilli(100), ZoneOffset.UTC), new ManagedAgentProperties());

        coordinator.recover();
        coordinator.dispatch("tenant", "session", "operation");

        verify(actions).settleEndedResponses(100);
        verifyNoMoreInteractions(actions);
        verifyNoInteractions(sessions, executor);
    }
}
