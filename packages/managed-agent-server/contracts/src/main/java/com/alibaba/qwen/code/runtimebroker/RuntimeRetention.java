package com.alibaba.qwen.code.runtimebroker;

import java.time.Duration;
import java.time.Instant;

// 【補足】このファイルの役割: 古くなった Runtime 関連レコード（バインディング・ツール実行・セッション）を
// DB から少しずつ削除する「保持期間（retention）掃除」の契約。
// 実装は persistence の runtimebroker/persistence/JdbcRuntimeRetention.java、
// 定期実行の設定は server の managedagent/config/RuntimeRetentionConfiguration.java。
// 一度に全件消すと DB に負荷がかかるため、batchSize 件ずつ処理し、続きの位置を Cursor で返す方式（ページング）。
public interface RuntimeRetention {
    // 【補足】削除の段階。子レコード（EXECUTIONS, SESSIONS）を消してから親（BINDINGS）を消す、という順序管理に使う。
    public enum Phase { BINDINGS, EXECUTIONS, SESSIONS }

    // 【補足】次回の sweep をどこから再開するかを表す位置情報。親バインディングの並び順キー
    // （状態・最終アクティブ時刻・ID）と、その中で処理中の子レコードの段階・キーを持つ。
    public record Cursor(String bindingState, Instant lastActiveAt, String bindingId,
            Phase phase, String childState, String childKey) { }

    // 【補足】1 バッチ分の結果。走査件数・スキップ件数・種類別の削除件数と、次回用の cursor を返す。
    public record BatchResult(Cursor cursor, int bindingsScanned, int childrenScanned, int skipped,
            int executionsDeleted, int sessionsDeleted, int bindingsDeleted) { }

    // 【補足】maxAge より古いレコードを最大 batchSize 件処理する。cursor が null なら先頭から開始。
    public BatchResult sweep(Duration maxAge, int batchSize, Cursor cursor);
}
