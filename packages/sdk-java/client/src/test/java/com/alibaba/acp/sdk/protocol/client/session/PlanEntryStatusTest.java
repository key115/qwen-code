package com.alibaba.acp.sdk.protocol.client.session;

import com.alibaba.acp.sdk.protocol.domain.plan.PlanEntryStatus;
import com.alibaba.fastjson2.JSON;

import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.*;

// 【補足】このファイルの役割: ACP（Agent Client Protocol）の列挙型 PlanEntryStatus
// （client/src/main/java/com/alibaba/acp/sdk/protocol/domain/plan/PlanEntryStatus.java）の JSON 変換テスト。
// PlanEntryStatus は実行計画（plan）の各項目の進捗状態（pending / in_progress / completed）を表す。
// 各定数には @JSONField(name = "...") で JSON 上の文字列（snake_case）が指定されており、
// fastjson2 でシリアライズ（Java → JSON）すると定数名（例: IN_PROGRESS）ではなくその文字列になること、
// 逆にデシリアライズ（JSON → Java）で同じ定数に戻ることを全定数について確認する。
// エージェント（qwen --acp など）とやり取りする JSON の値が 1 文字でもずれると相手に通じないため、往復で検証している。
class PlanEntryStatusTest {

    // 【補足】定数ごとに「toJSONString の結果が引用符付きの snake_case 文字列であること」と
    // 「その文字列を parseObject で読むと元の定数に戻ること」を順に確認する。
    @Test
    public void testJson() {
        PlanEntryStatus status = PlanEntryStatus.PENDING;
        assertEquals("\"pending\"", JSON.toJSONString(status));
        assertEquals(PlanEntryStatus.PENDING, JSON.parseObject("\"pending\"", PlanEntryStatus.class));

        status = PlanEntryStatus.IN_PROGRESS;
        assertEquals("\"in_progress\"", JSON.toJSONString(status));
        assertEquals(PlanEntryStatus.IN_PROGRESS, JSON.parseObject("\"in_progress\"", PlanEntryStatus.class));

        status = PlanEntryStatus.COMPLETED;
        assertEquals("\"completed\"", JSON.toJSONString(status));
        assertEquals(PlanEntryStatus.COMPLETED, JSON.parseObject("\"completed\"", PlanEntryStatus.class));
    }

}
