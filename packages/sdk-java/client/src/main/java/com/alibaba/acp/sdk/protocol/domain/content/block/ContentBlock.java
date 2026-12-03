package com.alibaba.acp.sdk.protocol.domain.content.block;

import com.alibaba.acp.sdk.protocol.domain.content.embedded.EmbeddedResource;
import com.alibaba.acp.sdk.protocol.jsonrpc.Meta;
import com.alibaba.fastjson2.annotation.JSONType;

// 【補足】このファイルの役割: プロンプトやエージェントのメッセージを構成する「内容ブロック」の基底クラス。
// 実体は type フィールドで決まる以下のサブクラスのどれか:
// - TextContent("text") / ImageContent("image") / AudioContent("audio")
// - ResourceLink("resource_link") / EmbeddedResource("resource")
// @JSONType の typeKey と seeAlso は fastjson2 のポリモーフィズム設定で、JSON の "type" 値を見て
// 適切なサブクラスを生成する（Jackson の @JsonTypeInfo / @JsonSubTypes に相当）。
// PromptRequest の prompt や AgentMessageChunkSessionUpdate の content で使われる。
@JSONType(typeKey = "type", typeName = "ContentBlock", seeAlso = {TextContent.class, ImageContent.class, AudioContent.class, ResourceLink.class, EmbeddedResource.class})
public class ContentBlock extends Meta {
    protected String type;

    public String getType() {
        return type;
    }

    public void setType(String type) {
        this.type = type;
    }
}
