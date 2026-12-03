package com.alibaba.qwen.code.runtimebroker;

import com.alibaba.qwen.code.runtimebroker.spi.ExternalShellPublication;

import java.util.Map;

// 【補足】このファイルの役割: v3 プロトコルでツール実行を Runtime に送る（dispatch）前に、
// 保存済みの publication（出力配信チャネル）が正当かを検証する契約。
// runtime-broker の RuntimeBrokerService が dispatch 時に呼び出す。
// @FunctionalInterface なので、抽象メソッド verify() 1 つだけを持ち、ラムダ式でも実装できる
// （Java の Runnable などと同じ扱い）。他のメソッドは default 実装（null を返す）を持つ任意機能。

/** Verifies a saved publication before a v3 dispatch can start. （v3 の dispatch を開始する前に、保存済み publication を検証する） */
@FunctionalInterface
public interface RuntimePublicationVerifier {
    // 【補足】実行レコードと publicationId/token を照合し、問題なければ Runtime に渡す grant を返す。
    // 不正なら例外（RuntimeBrokerException など）を投げる想定。
    public RuntimePublicationGrant verify(ToolExecutionRecord execution,
            String publicationId, String token);

    // 【補足】実行完了時の publication 状態（終了情報）を返す任意フック。未対応なら null。
    public default Map<String, Object> finished(ToolExecutionRecord execution) {
        return null;
    }

    // 【補足】実行の受領情報（receipt）を返す任意フック。未対応なら null。
    public default Map<String, Object> receipt(ToolExecutionRecord execution) {
        return null;
    }

    /**
     * The external foreground-Shell capture lane, if this Runtime family has
     * one. Null keeps every other placement on its installed-grant path.
     *
     * 日本語
     * この Runtime 系統が持つ、外部のフォアグラウンド Shell 出力キャプチャ経路（lane）。
     * null を返せば、それ以外の配置（placement）はすべて従来の installed-grant 経路のまま動く。
     */
    public default ExternalShellPublication externalShell() {
        return null;
    }
}
