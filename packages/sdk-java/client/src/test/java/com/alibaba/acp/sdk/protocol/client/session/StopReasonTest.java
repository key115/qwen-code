package com.alibaba.acp.sdk.protocol.client.session;

import com.alibaba.acp.sdk.protocol.domain.session.StopReason;
import com.alibaba.fastjson2.JSON;

import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.*;

// 【補足】このファイルの役割: ACP（Agent Client Protocol）の列挙型 StopReason
// （client/src/main/java/com/alibaba/acp/sdk/protocol/domain/session/StopReason.java）の JSON 変換テスト。
// StopReason はエージェントの 1 ターンが終わった理由（正常終了 / 最大トークン到達 / 最大リクエスト数到達 / 拒否 / キャンセル）を表す。
// 各定数には @JSONField(name = "...") で JSON 上の文字列（snake_case）が指定されており、
// fastjson2 でシリアライズ（Java → JSON）すると定数名（例: IN_PROGRESS）ではなくその文字列になること、
// 逆にデシリアライズ（JSON → Java）で同じ定数に戻ることを全定数について確認する。
// エージェント（qwen --acp など）とやり取りする JSON の値が 1 文字でもずれると相手に通じないため、往復で検証している。
class StopReasonTest {

    // 【補足】定数ごとに「toJSONString の結果が引用符付きの snake_case 文字列であること」と
    // 「その文字列を parseObject で読むと元の定数に戻ること」を順に確認する。
    @Test
    public void testJson() {
        StopReason reason = StopReason.END_TURN;
        assertEquals("\"end_turn\"", JSON.toJSONString(reason));
        assertEquals(StopReason.END_TURN, JSON.parseObject("\"end_turn\"", StopReason.class));

        reason = StopReason.MAX_TOKENS;
        assertEquals("\"max_tokens\"", JSON.toJSONString(reason));
        assertEquals(StopReason.MAX_TOKENS, JSON.parseObject("\"max_tokens\"", StopReason.class));

        reason = StopReason.MAX_TURN_REQUESTS;
        assertEquals("\"max_turn_requests\"", JSON.toJSONString(reason));
        assertEquals(StopReason.MAX_TURN_REQUESTS, JSON.parseObject("\"max_turn_requests\"", StopReason.class));

        reason = StopReason.REFUSAL;
        assertEquals("\"refusal\"", JSON.toJSONString(reason));
        assertEquals(StopReason.REFUSAL, JSON.parseObject("\"refusal\"", StopReason.class));

        reason = StopReason.CANCELLED;
        assertEquals("\"cancelled\"", JSON.toJSONString(reason));
        assertEquals(StopReason.CANCELLED, JSON.parseObject("\"cancelled\"", StopReason.class));
    }

}
