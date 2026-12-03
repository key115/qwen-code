package com.alibaba.acp.sdk.protocol.client.session;

import com.alibaba.acp.sdk.protocol.domain.plan.PlanEntryPriority;
import com.alibaba.fastjson2.JSON;

import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.*;

// 【補足】このファイルの役割: ACP（Agent Client Protocol）の列挙型 PlanEntryPriority
// （client/src/main/java/com/alibaba/acp/sdk/protocol/domain/plan/PlanEntryPriority.java）の JSON 変換テスト。
// PlanEntryPriority はエージェントが提示する実行計画（plan）の各項目の優先度（high / medium / low）を表す。
// 各定数には @JSONField(name = "...") で JSON 上の文字列（snake_case）が指定されており、
// fastjson2 でシリアライズ（Java → JSON）すると定数名（例: IN_PROGRESS）ではなくその文字列になること、
// 逆にデシリアライズ（JSON → Java）で同じ定数に戻ることを全定数について確認する。
// エージェント（qwen --acp など）とやり取りする JSON の値が 1 文字でもずれると相手に通じないため、往復で検証している。
class PlanEntryPriorityTest {

    // 【補足】定数ごとに「toJSONString の結果が引用符付きの snake_case 文字列であること」と
    // 「その文字列を parseObject で読むと元の定数に戻ること」を順に確認する。
    @Test
    public void testJson() {
        PlanEntryPriority priority = PlanEntryPriority.HIGH;
        assertEquals("\"high\"", JSON.toJSONString(priority));
        assertEquals(PlanEntryPriority.HIGH, JSON.parseObject("\"high\"", PlanEntryPriority.class));

        priority = PlanEntryPriority.MEDIUM;
        assertEquals("\"medium\"", JSON.toJSONString(priority));
        assertEquals(PlanEntryPriority.MEDIUM, JSON.parseObject("\"medium\"", PlanEntryPriority.class));

        priority = PlanEntryPriority.LOW;
        assertEquals("\"low\"", JSON.toJSONString(priority));
        assertEquals(PlanEntryPriority.LOW, JSON.parseObject("\"low\"", PlanEntryPriority.class));
    }

}
