package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore;
import org.junit.jupiter.api.Test;

import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

// 【補足】このファイルの役割: HarnessRequestSweep（control-plane の session パッケージ、@Scheduled で
// 60 秒ごとに起動）が、保持期間切れの Harness 要求項目を「100 件ずつ・1 回の起動で最大 16 バッチ」まで
// 削除するというループ条件を検証する単体テスト。
// HarnessRequestStore は Mockito の mock（Java のテストダブル）に置き換え、sweep(100) の戻り値
// （＝その回に削除できた件数）を任意に返させることで DB なしにループ回数だけを確認する。
class HarnessRequestSweepTest {
    // 【補足】2 つのシナリオを 1 テストで確認している:
    //   1. draining: 100, 100, 40 件と返す → 3 回目で「満杯でない（100 未満）バッチ」が出たので停止（呼び出し 3 回）。
    //   2. backlog: 常に 100 件を返す（未削除が大量に残っている状態）→ 上限 MAX_BATCHES=16 回で打ち切る。
    // 上限がないと、大量の滞留があるときに 1 回のスケジュール実行が DB を長時間占有してしまうため、
    // 「1 tick あたりの作業量に上限がある」ことを保証している。
    @Test
    void drainsFullBatchesUntilOneIsShortOrTheTickBoundIsReached() {
        var draining = mock(HarnessRequestStore.class);
        when(draining.sweep(100)).thenReturn(100, 100, 40);
        new HarnessRequestSweep(draining).sweep();
        verify(draining, times(3)).sweep(100);

        var backlog = mock(HarnessRequestStore.class);
        when(backlog.sweep(100)).thenReturn(100);
        new HarnessRequestSweep(backlog).sweep();
        verify(backlog, times(16)).sweep(100);
    }
}
