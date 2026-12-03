package com.alibaba.acp.sdk.protocol.domain.plan;

import com.alibaba.fastjson2.annotation.JSONField;

// 【補足】このファイルの役割: エージェントが作る実行計画（plan）の各タスク（PlanEntry）の優先度。
// PlanSessionUpdate（session/update 通知）で計画が届くときに使われる。
public enum PlanEntryPriority {
    // HIGH: 優先度高。全体の目標にとって不可欠なタスク。
    @JSONField(name = "high", label = "High priority task - critical to the overall goal.")
    HIGH,

    // MEDIUM: 優先度中。重要だが不可欠ではないタスク。
    @JSONField(name = "medium", label = "Medium priority task - important but not critical.")
    MEDIUM,

    // LOW: 優先度低。あれば良いが必須ではないタスク。
    @JSONField(name = "low", label = "Low priority task - nice to have but not essential.")
    LOW;
}
