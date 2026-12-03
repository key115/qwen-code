package com.alibaba.acp.sdk.protocol.domain.session.update;

import java.util.List;

import com.alibaba.acp.sdk.protocol.domain.plan.PlanEntry;
import com.alibaba.fastjson2.annotation.JSONType;

// 【補足】このファイルの役割: エージェントの実行計画（TODO リスト）を知らせる session/update 通知
// （sessionUpdate = "plan"）。差分ではなく、毎回計画全体（entries）が送られてくる。
@JSONType(typeName = "plan")
public class PlanSessionUpdate extends SessionUpdate {
    private List<PlanEntry> entries;

    public PlanSessionUpdate() {
        this.setSessionUpdate("plan");
    }

    public List<PlanEntry> getEntries() {
        return entries;
    }

    public void setEntries(List<PlanEntry> entries) {
        this.entries = entries;
    }
}
