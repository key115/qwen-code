package com.alibaba.acp.sdk.protocol.domain.plan;

import com.alibaba.fastjson2.annotation.JSONField;

// 【補足】このファイルの役割: 実行計画（plan）の各タスク（PlanEntry）の進捗状態。
// エージェントは作業が進むたびに PlanSessionUpdate で計画全体を送り直し、状態を更新する。
public enum PlanEntryStatus {
    // PENDING: まだ着手していない。
    @JSONField(name = "pending", label = "The task has not started yet.")
    PENDING,

    // IN_PROGRESS: 現在作業している。
    @JSONField(name = "in_progress", label = "The task is currently being worked on.")
    IN_PROGRESS,

    // COMPLETED: 正常に完了した。
    @JSONField(name = "completed", label = "The task has been successfully completed.")
    COMPLETED;
}
