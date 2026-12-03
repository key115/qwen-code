package com.alibaba.acp.sdk.protocol.domain.session.update;

import com.alibaba.acp.sdk.protocol.domain.content.block.ContentBlock;
import com.alibaba.fastjson2.annotation.JSONType;

// 【補足】このファイルの役割: エージェントの応答メッセージの「断片（chunk）」を運ぶ session/update 通知。
// LLM の出力はストリーミングで少しずつ届くため、テキスト等が ContentBlock 単位で何回にも分けて送られる。
// クライアントは届いた順に連結して表示する。sessionUpdate の値は "agent_message_chunk"。
@JSONType(typeName = "agent_message_chunk")
public class AgentMessageChunkSessionUpdate extends SessionUpdate {
    private ContentBlock content;

    public AgentMessageChunkSessionUpdate() {
        this.setSessionUpdate("agent_message_chunk");
    }

    public ContentBlock getContent() {
        return content;
    }

    public void setContent(ContentBlock content) {
        this.content = content;
    }
}
