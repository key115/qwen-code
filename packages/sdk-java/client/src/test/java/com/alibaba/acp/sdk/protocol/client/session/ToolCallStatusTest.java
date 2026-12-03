package com.alibaba.acp.sdk.protocol.client.session;

import com.alibaba.acp.sdk.protocol.domain.tool.ToolCallStatus;
import com.alibaba.fastjson2.JSON;

import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.*;

// 【補足】このファイルの役割: ACP（Agent Client Protocol）の列挙型 ToolCallStatus
// （client/src/main/java/com/alibaba/acp/sdk/protocol/domain/tool/ToolCallStatus.java）の JSON 変換テスト。
// ToolCallStatus はツール呼び出しの実行状態（pending / in_progress / completed / failed）を表す。
// 各定数には @JSONField(name = "...") で JSON 上の文字列（snake_case）が指定されており、
// fastjson2 でシリアライズ（Java → JSON）すると定数名（例: IN_PROGRESS）ではなくその文字列になること、
// 逆にデシリアライズ（JSON → Java）で同じ定数に戻ることを全定数について確認する。
// エージェント（qwen --acp など）とやり取りする JSON の値が 1 文字でもずれると相手に通じないため、往復で検証している。
class ToolCallStatusTest {

    // 【補足】定数ごとに「toJSONString の結果が引用符付きの snake_case 文字列であること」と
    // 「その文字列を parseObject で読むと元の定数に戻ること」を順に確認する。
    @Test
    public void testJson() {
        ToolCallStatus status = ToolCallStatus.PENDING;
        assertEquals("\"pending\"", JSON.toJSONString(status));
        assertEquals(ToolCallStatus.PENDING, JSON.parseObject("\"pending\"", ToolCallStatus.class));

        status = ToolCallStatus.IN_PROGRESS;
        assertEquals("\"in_progress\"", JSON.toJSONString(status));
        assertEquals(ToolCallStatus.IN_PROGRESS, JSON.parseObject("\"in_progress\"", ToolCallStatus.class));

        status = ToolCallStatus.COMPLETED;
        assertEquals("\"completed\"", JSON.toJSONString(status));
        assertEquals(ToolCallStatus.COMPLETED, JSON.parseObject("\"completed\"", ToolCallStatus.class));

        status = ToolCallStatus.FAILED;
        assertEquals("\"failed\"", JSON.toJSONString(status));
        assertEquals(ToolCallStatus.FAILED, JSON.parseObject("\"failed\"", ToolCallStatus.class));
    }

}
