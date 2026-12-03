package com.alibaba.acp.sdk.protocol.domain.session.update;

import com.alibaba.acp.sdk.protocol.domain.tool.ToolCallUpdate;
import com.alibaba.fastjson2.annotation.JSONField;
import com.alibaba.fastjson2.annotation.JSONType;

// 【補足】このファイルの役割: 既存のツール呼び出しの状態変化（実行中→完了、出力の追加など）を知らせる
// session/update 通知（sessionUpdate = "tool_call_update"）。toolCallId で対象の呼び出しを特定する。
// unwrapped = true の意味は ToolCallSessionUpdate と同じ（フィールドを同じ階層に展開）。
@JSONType(typeName = "tool_call_update")
public class ToolCallUpdateSessionUpdate extends SessionUpdate {
    @JSONField(unwrapped = true)
    ToolCallUpdate toolCallUpdate;
}
