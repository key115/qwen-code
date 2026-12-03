package com.alibaba.qwen.code.managedagent.harness.contracts;

import java.util.List;
import java.util.Map;

// 【補足】このファイルの役割: Harness が返す「ランタイム復旧（recovery）スナップショット」。
// Java 側（control-plane の HarnessCoordinator）が中断したターンを再開・取り消しするとき、
// Harness 側でどこまで進んでいたかを知るために使う。adapters の HarnessSdkValues.recovery() が SDK の値から生成する。
// - phase: 復旧時点のフェーズ、checkpointId / activationId: どのチェックポイント・起動に属するか
// - executions: 実行中または実行済みのツール呼び出しの一覧（Execution）
// - unknownOutcome: 結果が不明な実行が残っているか（true なら安易に再実行できない）
// - continuationReady / cancellationReady: 続行（continue）や取り消し（cancel）を受け付けられる状態か
// 【補足】`public HarnessRuntimeRecovery { ... }` は record の「コンパクトコンストラクタ」。
// 引数の代入前に executions を List.copyOf で不変コピーにして、外部から変更されないようにしている。
public record HarnessRuntimeRecovery(String phase, String checkpointId, String activationId,
        List<Execution> executions, boolean unknownOutcome, boolean continuationReady, boolean cancellationReady) {
    public HarnessRuntimeRecovery { executions = List.copyOf(executions); }
    public String getPhase() { return phase; }
    public String getCheckpointId() { return checkpointId; }
    public String getActivationId() { return activationId; }
    public List<Execution> getExecutions() { return executions; }
    public boolean hasUnknownOutcome() { return unknownOutcome; }
    public boolean isContinuationReady() { return continuationReady; }
    public boolean isCancellationReady() { return cancellationReady; }

    // 【補足】ツール実行 1 件分の状態。functionCallId はモデルが出したツール呼び出し（function call）の ID、
    // executionCallId / runtimeSessionId は実行環境（Runtime）側での呼び出し ID とセッション ID、
    // progressCursor は進捗を読み進めた位置、outcome は結果（完了・失敗・不明など）、status は詳細な状態。
    public record Execution(String functionCallId, String toolName, String executionCallId,
            String runtimeSessionId, String progressCursor, String outcome, Map<String, Object> status) {
        public String getFunctionCallId() { return functionCallId; }
        public String getToolName() { return toolName; }
        public String getExecutionCallId() { return executionCallId; }
        public String getRuntimeSessionId() { return runtimeSessionId; }
        public String getProgressCursor() { return progressCursor; }
        public String getOutcome() { return outcome; }
        public Map<String, Object> getStatus() { return status; }
    }
}
