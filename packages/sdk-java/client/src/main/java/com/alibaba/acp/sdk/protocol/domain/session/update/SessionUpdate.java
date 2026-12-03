package com.alibaba.acp.sdk.protocol.domain.session.update;

import com.alibaba.acp.sdk.protocol.jsonrpc.Meta;
import com.alibaba.fastjson2.annotation.JSONType;

// 【補足】このファイルの役割: エージェント → クライアントの「session/update」通知の中身（update）の基底クラス。
// ターン処理中の途中経過（メッセージ断片、ツール呼び出し、計画、モード変更など）はすべてこの形で届く。
// typeKey = "sessionUpdate" により、JSON の "sessionUpdate" フィールドの値で以下のサブクラスに振り分けられる:
// - "agent_message_chunk" → AgentMessageChunkSessionUpdate
// - "available_commands_update" → AvailableCommandsUpdateSessionUpdate
// - "current_mode_update" → CurrentModeUpdateSessionUpdate
// - "plan" → PlanSessionUpdate
// - "tool_call" → ToolCallSessionUpdate / "tool_call_update" → ToolCallUpdateSessionUpdate
// 受信後は session/Session.java が種類に応じて session/event/consumer 配下のコンシューマーへ渡す。
@JSONType(typeKey = "sessionUpdate", typeName = "session_update",
        seeAlso = {AgentMessageChunkSessionUpdate.class,
                AvailableCommandsUpdateSessionUpdate.class,
                CurrentModeUpdateSessionUpdate.class,
                PlanSessionUpdate.class,
                ToolCallSessionUpdate.class,
                ToolCallUpdateSessionUpdate.class})
public class SessionUpdate extends Meta {
    String sessionUpdate;

    public String getSessionUpdate() {
        return sessionUpdate;
    }

    public void setSessionUpdate(String sessionUpdate) {
        this.sessionUpdate = sessionUpdate;
    }
}
