package com.alibaba.acp.sdk.protocol.client.session;

import com.alibaba.acp.sdk.protocol.domain.tool.ToolKind;
import com.alibaba.fastjson2.JSON;

import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.*;

// 【補足】このファイルの役割: ACP（Agent Client Protocol）の列挙型 ToolKind
// （client/src/main/java/com/alibaba/acp/sdk/protocol/domain/tool/ToolKind.java）の JSON 変換テスト。
// ToolKind はツール呼び出しの種類（read / edit / execute など。UI のアイコンや権限確認の扱いを分けるのに使う）を表す。
// 各定数には @JSONField(name = "...") で JSON 上の文字列（snake_case）が指定されており、
// fastjson2 でシリアライズ（Java → JSON）すると定数名（例: IN_PROGRESS）ではなくその文字列になること、
// 逆にデシリアライズ（JSON → Java）で同じ定数に戻ることを全定数について確認する。
// エージェント（qwen --acp など）とやり取りする JSON の値が 1 文字でもずれると相手に通じないため、往復で検証している。
class ToolKindTest {

    // 【補足】定数ごとに「toJSONString の結果が引用符付きの snake_case 文字列であること」と
    // 「その文字列を parseObject で読むと元の定数に戻ること」を順に確認する。
    @Test
    public void testJson() {
        ToolKind kind = ToolKind.READ;
        assertEquals("\"read\"", JSON.toJSONString(kind));
        assertEquals(ToolKind.READ, JSON.parseObject("\"read\"", ToolKind.class));

        kind = ToolKind.EDIT;
        assertEquals("\"edit\"", JSON.toJSONString(kind));
        assertEquals(ToolKind.EDIT, JSON.parseObject("\"edit\"", ToolKind.class));

        kind = ToolKind.DELETE;
        assertEquals("\"delete\"", JSON.toJSONString(kind));
        assertEquals(ToolKind.DELETE, JSON.parseObject("\"delete\"", ToolKind.class));

        kind = ToolKind.MOVE;
        assertEquals("\"move\"", JSON.toJSONString(kind));
        assertEquals(ToolKind.MOVE, JSON.parseObject("\"move\"", ToolKind.class));

        kind = ToolKind.SEARCH;
        assertEquals("\"search\"", JSON.toJSONString(kind));
        assertEquals(ToolKind.SEARCH, JSON.parseObject("\"search\"", ToolKind.class));

        kind = ToolKind.EXECUTE;
        assertEquals("\"execute\"", JSON.toJSONString(kind));
        assertEquals(ToolKind.EXECUTE, JSON.parseObject("\"execute\"", ToolKind.class));

        kind = ToolKind.THINK;
        assertEquals("\"think\"", JSON.toJSONString(kind));
        assertEquals(ToolKind.THINK, JSON.parseObject("\"think\"", ToolKind.class));

        kind = ToolKind.FETCH;
        assertEquals("\"fetch\"", JSON.toJSONString(kind));
        assertEquals(ToolKind.FETCH, JSON.parseObject("\"fetch\"", ToolKind.class));

        kind = ToolKind.SWITCH_MODE;
        assertEquals("\"switch_mode\"", JSON.toJSONString(kind));
        assertEquals(ToolKind.SWITCH_MODE, JSON.parseObject("\"switch_mode\"", ToolKind.class));

        kind = ToolKind.OTHER;
        assertEquals("\"other\"", JSON.toJSONString(kind));
        assertEquals(ToolKind.OTHER, JSON.parseObject("\"other\"", ToolKind.class));
    }

}
