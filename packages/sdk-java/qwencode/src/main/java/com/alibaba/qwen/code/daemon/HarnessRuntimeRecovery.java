package com.alibaba.qwen.code.daemon;

import java.util.List;

/** Read-only Runtime reconciliation snapshot returned by a Hosted load. （Hosted 側の読み込みが返す、Runtime の状態を照合するための読み取り専用スナップショット。） */
public final class HarnessRuntimeRecovery {
    private final String phase;
    private final String checkpointId;
    private final String activationId;
    private final List<HarnessRuntimeExecutionRecovery> executions;

    HarnessRuntimeRecovery(String phase, String checkpointId,
            String activationId,
            List<HarnessRuntimeExecutionRecovery> executions) {
        this.phase = phase;
        this.checkpointId = checkpointId;
        this.activationId = activationId;
        this.executions = List.copyOf(executions);
    }

    public String getPhase() {
        return phase;
    }

    public String getCheckpointId() {
        return checkpointId;
    }

    public String getActivationId() {
        return activationId;
    }

    public List<HarnessRuntimeExecutionRecovery> getExecutions() {
        return executions;
    }

    public boolean hasUnknownOutcome() {
        return executions.stream().anyMatch(
                execution -> "unknown".equals(execution.getOutcome()));
    }

    public boolean isContinuationReady() {
        // await_agent: every wait run is observable (the relay ledger), so
        // await_agent：すべての待機実行をリレー台帳で
        // outcomes are always known; the continue route re-enters the wait
        // 観測できるため、結果は常に判明する。continue 経路は
        // and folds what the checkpoint still owes (#13708). H4e-b3's
        // 再び待機処理に入り、チェックポイントに残る未処理分を
        // await_command waits are the same shape: the member's own
        // 取り込む（#13708）。H4e-b3 の await_command も同じ構造で、
        // session_command journal is the ledger, and every run's reply is
        // メンバー自身の session_command ジャーナルが台帳になる。
        // durable evidence once it lands.
        // 各実行の返答は、記録された時点で永続的な証跡となる。
        if ("await_agent".equals(phase) || "await_command".equals(phase)) {
            return !executions.isEmpty() && executions.stream().allMatch(
                    execution -> "known".equals(execution.getOutcome()));
        }
        return "results_ready".equals(phase) && !executions.isEmpty()
                && executions.stream().allMatch(execution ->
                        "known".equals(execution.getOutcome())
                                && "settled".equals(
                                        execution.getStatus().get("state")));
    }

    public boolean isCancellationReady() {
        return ("await_runtime".equals(phase)
                || "await_agent".equals(phase)
                || "await_command".equals(phase)
                || "results_ready".equals(phase)) && !executions.isEmpty()
                && executions.stream().allMatch(execution ->
                        "known".equals(execution.getOutcome())
                                || "await_runtime".equals(phase)
                                        && "unknown".equals(execution.getOutcome()));
    }
}
