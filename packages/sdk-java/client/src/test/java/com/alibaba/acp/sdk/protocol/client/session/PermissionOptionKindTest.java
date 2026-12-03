package com.alibaba.acp.sdk.protocol.client.session;

import com.alibaba.acp.sdk.protocol.domain.permission.PermissionOptionKind;
import com.alibaba.fastjson2.JSON;

import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.*;

// 【補足】このファイルの役割: ACP（Agent Client Protocol）の列挙型 PermissionOptionKind
// （client/src/main/java/com/alibaba/acp/sdk/protocol/domain/permission/PermissionOptionKind.java）の JSON 変換テスト。
// PermissionOptionKind は権限確認ダイアログでユーザーに提示する選択肢の種類（今回だけ許可 / 常に許可 / 今回だけ拒否 / 常に拒否）を表す。
// 各定数には @JSONField(name = "...") で JSON 上の文字列（snake_case）が指定されており、
// fastjson2 でシリアライズ（Java → JSON）すると定数名（例: IN_PROGRESS）ではなくその文字列になること、
// 逆にデシリアライズ（JSON → Java）で同じ定数に戻ることを全定数について確認する。
// エージェント（qwen --acp など）とやり取りする JSON の値が 1 文字でもずれると相手に通じないため、往復で検証している。
class PermissionOptionKindTest {

    // 【補足】定数ごとに「toJSONString の結果が引用符付きの snake_case 文字列であること」と
    // 「その文字列を parseObject で読むと元の定数に戻ること」を順に確認する。
    @Test
    public void testJson() {
        PermissionOptionKind kind = PermissionOptionKind.ALLOW_ONCE;
        assertEquals("\"allow_once\"", JSON.toJSONString(kind));
        assertEquals(PermissionOptionKind.ALLOW_ONCE, JSON.parseObject("\"allow_once\"", PermissionOptionKind.class));

        kind = PermissionOptionKind.ALLOW_ALWAYS;
        assertEquals("\"allow_always\"", JSON.toJSONString(kind));
        assertEquals(PermissionOptionKind.ALLOW_ALWAYS, JSON.parseObject("\"allow_always\"", PermissionOptionKind.class));

        kind = PermissionOptionKind.REJECT_ONCE;
        assertEquals("\"reject_once\"", JSON.toJSONString(kind));
        assertEquals(PermissionOptionKind.REJECT_ONCE, JSON.parseObject("\"reject_once\"", PermissionOptionKind.class));

        kind = PermissionOptionKind.REJECT_ALWAYS;
        assertEquals("\"reject_always\"", JSON.toJSONString(kind));
        assertEquals(PermissionOptionKind.REJECT_ALWAYS, JSON.parseObject("\"reject_always\"", PermissionOptionKind.class));
    }

}
