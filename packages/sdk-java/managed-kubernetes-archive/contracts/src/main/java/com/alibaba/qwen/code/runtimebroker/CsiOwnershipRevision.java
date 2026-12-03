package com.alibaba.qwen.code.runtimebroker;

// 【補足】このファイルの役割: CSI ボリュームの所有権リビジョン番号の意味を判定するヘルパー。
// 通常の（元の）CSI 所有権: 0 = 解放済み（released）、1 = 予約済み（reserved）、2 = 退避中（draining）。
// 常駐（resident）ワークスペースでは、偶数 = 解放済み、奇数 = 予約済みとして繰り返し遷移する。
// next() は元の遷移（0→1, 1→2）だけを許可し、それ以外は例外。Math.addExact はオーバーフロー時に例外を投げる加算。
// 【補足】このディレクトリ（managed-kubernetes-archive）はビルド対象外の保管用ソース（同ディレクトリの README.md 参照）。
public final class CsiOwnershipRevision {
    private CsiOwnershipRevision() {
    }

    public static boolean released(long revision) {
        return revision == 0;
    }

    public static boolean reserved(long revision) {
        return revision == 1;
    }

    public static boolean draining(long revision) {
        return revision == 2;
    }

    public static boolean residentReleased(long revision) {
        return revision >= 0 && revision % 2 == 0;
    }

    public static boolean residentReserved(long revision) {
        return revision > 0 && revision % 2 == 1;
    }

    public static long next(long revision) {
        if (revision < 0 || revision > 1) {
            throw new IllegalArgumentException("Only the original CSI ownership transition is available.");
        }
        return Math.addExact(revision, 1);
    }
}
