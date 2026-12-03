package com.alibaba.qwen.code.runtimebroker;

import org.junit.jupiter.api.Test;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

// 【補足】このファイルの役割: CsiOwnershipRevision（CSI ボリューム所有権のリビジョン番号を解釈する
// 静的ヘルパー、contracts/ 配下）の単体テスト。
// リビジョン番号には 2 種類の読み方がある:
//   - 元の（private）CSI 退役プロトコル: 0 = 解放済み（released）、1 = 予約済み（reserved）、2 = 退避中（draining）。
//     この 3 状態だけで、next() で進めるのは 0→1、1→2 のみ。
//   - 常駐（resident）ワークスペース: 偶数 = 解放済み、奇数 = 予約済み を何度も繰り返す（0→1→2→3…）。
// 2 つの解釈が混ざると、常駐ワークスペースの 2 回目以降のサイクル（例: 3）を元プロトコルが
// 「予約済み」と誤認してしまう。そうならないことを保証するのがこのテストの目的。
// 【補足】このディレクトリ（managed-kubernetes-archive）はビルド/CI 対象外の保管用ソース（README.md 参照）。
class CsiOwnershipRevisionTest {
    // 【補足】常駐サイクルの偶数/奇数判定は何周しても成り立つが、元プロトコルの released/reserved は
    // 最初の 0/1 だけに限定され、2 以降は「draining」としてしか扱われないことを検証する。
    @Test
    void residentCyclesDoNotExpandTheOriginalPrivateRetirementProtocol() {
        // 【補足】revision = 0, 2, 4, 6 は常駐の「解放済み」、+1 した 1, 3, 5, 7 は常駐の「予約済み」。
        // 一方、元プロトコルの reserved/released が true になるのは revision == 0（つまり 0 と 1）のときだけ。
        for (long revision : new long[] {0, 2, 4, 6}) {
            assertThat(CsiOwnershipRevision.residentReleased(revision)).isTrue();
            assertThat(CsiOwnershipRevision.residentReserved(revision + 1)).isTrue();
            assertThat(CsiOwnershipRevision.reserved(revision + 1)).isEqualTo(revision == 0);
            assertThat(CsiOwnershipRevision.released(revision)).isEqualTo(revision == 0);
        }
        // 【補足】2 は元プロトコルでは終端状態の draining。そこからさらに next() で進めようとすると
        // IllegalArgumentException（元プロトコルの遷移は 0→1→2 で打ち止め）。
        assertThat(CsiOwnershipRevision.draining(2)).isTrue();
        assertThatThrownBy(() -> CsiOwnershipRevision.next(2)).isInstanceOf(IllegalArgumentException.class);
        // 【補足】負の値は不正なリビジョンなので、常駐の判定でもどちらにも該当しない。
        assertThat(CsiOwnershipRevision.residentReserved(-1)).isFalse();
        assertThat(CsiOwnershipRevision.residentReleased(-2)).isFalse();
    }
}
