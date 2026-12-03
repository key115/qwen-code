package com.alibaba.acp.sdk.protocol.domain.content.embedded;

import com.alibaba.acp.sdk.protocol.jsonrpc.Meta;
import com.alibaba.fastjson2.annotation.JSONType;

// 【補足】このファイルの役割: EmbeddedResource の resource フィールドに入る「リソース内容」の基底クラス。
// 実体は TextResourceContents（text あり）か BlobResourceContents（blob あり）。
// JSON に型を示す type キーが無いため、@JSONType(deserializer = ...) で独自のデシリアライザ
// （ResourceContentDeserializer）を指定し、キーの有無でサブクラスを判定させている。
@JSONType(deserializer = ResourceContentDeserializer.class)
public class ResourceContent extends Meta {
    protected String mimeType;
    protected String uri;

    public String getMimeType() {
        return mimeType;
    }

    public void setMimeType(String mimeType) {
        this.mimeType = mimeType;
    }

    public String getUri() {
        return uri;
    }

    public void setUri(String uri) {
        this.uri = uri;
    }
}
