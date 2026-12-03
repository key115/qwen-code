package com.alibaba.qwen.code.runtimebroker.persistence;

import com.alibaba.qwen.code.runtimebroker.RuntimeToolMeasurements;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;

import javax.sql.DataSource;

import java.time.Instant;
import java.util.Map;

import static com.alibaba.qwen.code.runtimebroker.persistence.ToolExecutionRows.selectByExecutionId;
import static com.alibaba.qwen.code.runtimebroker.persistence.ToolExecutionRows.updateExecution;

// 【補足】このファイルの役割: ツール実行レコード（ToolExecutionRecord、ツール呼び出し 1 回分の DB 行）に対する
// 「観測結果」の書き込みをまとめたユーティリティ。JdbcToolExecutionRepository の attachMeasurements() /
// resolve 系メソッドから委譲される（呼び出し元の一例: runtime-broker の RuntimeExecutionReconciler）。
// 2 つの操作とも楽観的ロック（optimistic locking）で動く:
//   1. 行を FOR UPDATE（selectByExecutionId の第 3 引数 true）で読み直す
//   2. 呼び出し元が持っている expected とバージョン・識別情報が一致するか確認する
//   3. 一致すれば version + 1 した新しいレコードで UPDATE する。一致しなければ null を返す
// null は「他の処理が先に更新した／前提が崩れた」ことを意味し、呼び出し元は再読込してやり直すか諦める。
final class JdbcToolExecutionObservations {
    private JdbcToolExecutionObservations() { }

    // 【補足】確定済み（settled）の実行レコードに、計測メタデータ（実行時間などの測定値）を後付けする。
    // 実行の識別情報・認可情報・バージョンが変わっておらず、かつ確定済みのときだけ更新する。
    // 未確定の実行に付けないのは、結果が確定する前の値を正式な計測として残さないため【推測】。

    static ToolExecutionRecord attachMeasurements(
            DataSource dataSource, ToolExecutionRecord expected,
            RuntimeToolMeasurements.Metadata metadata) {
        return JdbcRepositorySupport.transaction(
                dataSource,
                connection -> {
                    ToolExecutionRecord current =
                            selectByExecutionId(connection, expected.getExecutionCallId(), true);
                    if (current == null
                            || !current.sameIdentity(expected)
                            || !current.sameAuthorization(expected)
                            || current.getVersion() != expected.getVersion()
                            || !current.isSettled()) {
                        return null;
                    }
                    ToolExecutionRecord updated =
                            current.withMeasurements(metadata)
                                    .withVersion(current.getVersion() + 1);
                    updateExecution(connection, updated);
                    return updated;
                });
    }

    // 【補足】結果が不明・未確定（needsReconciliation）のまま残った実行を、照合（reconciliation）で得た結果で
    // 確定させる。unknownOnly=true のときは状態が UNKNOWN のレコードに限定する
    // （JdbcToolExecutionRepository から true/false の 2 通りで呼ばれる）。
    // Java の演算子優先順位により、下の条件は `... || (unknownOnly && state != UNKNOWN)` と解釈される。
    static ToolExecutionRecord resolve(DataSource dataSource, ToolExecutionRecord expected,
            Map<String, Object> resolutionResult, Instant resolutionTime,
            boolean unknownOnly) {
        if (expected == null) {
            throw new IllegalArgumentException("expected is required");
        }
        return JdbcRepositorySupport.transaction(
                dataSource,
                connection -> {
                    ToolExecutionRecord current =
                            selectByExecutionId(connection, expected.getExecutionCallId(), true);
                    if (current == null
                            || !current.sameIdentity(expected)
                            || current.getVersion() != expected.getVersion()
                            || !current.needsReconciliation()
                            || unknownOnly
                                    && current.getState() != ToolExecutionRecord.State.UNKNOWN) {
                        return null;
                    }
                    ToolExecutionRecord resolved =
                            current.resolveUnsettled(resolutionResult, resolutionTime)
                                    .withVersion(current.getVersion() + 1);
                    updateExecution(connection, resolved);
                    return resolved;
                });
    }
}
