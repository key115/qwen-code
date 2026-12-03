package com.alibaba.acp.sdk.protocol.domain.session.update;

import com.alibaba.acp.sdk.protocol.domain.tool.ToolCallUpdate;
import com.alibaba.fastjson2.annotation.JSONField;
import com.alibaba.fastjson2.annotation.JSONType;

// 【補足】このファイルの役割: エージェントが新しいツール呼び出しを開始したことを知らせる session/update 通知
// （sessionUpdate = "tool_call"）。
// @JSONField(unwrapped = true) は、ToolCallUpdate のフィールド（toolCallId, title, status...）を
// 入れ子のオブジェクトではなく、この JSON の同じ階層に展開して読み書きする指定
// （Jackson の @JsonUnwrapped 相当）。
@JSONType(typeName = "tool_call")
public class ToolCallSessionUpdate extends SessionUpdate {
    @JSONField(unwrapped = true)
    ToolCallUpdate toolCallUpdate;
}
