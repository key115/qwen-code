package com.alibaba.acp.sdk.protocol.domain.content.block;

import com.alibaba.fastjson2.annotation.JSONType;

// 【補足】このファイルの役割: 音声を表す ContentBlock（"type":"audio"）。
// data は Base64 エンコードした音声データ、mimeType は形式（例: "audio/wav"）。
// @JSONType(typeKey = "type", typeName = "audio") により、JSON の type が "audio" のとき
// fastjson2 がこのクラスを選んでデシリアライズする。
@JSONType(typeKey = "type", typeName = "audio")
public class AudioContent extends ContentBlock {
    private String data;
    private String mimeType;
    private Annotations annotations;

    public AudioContent() {
        super();
        this.type = "audio";
    }

    // Getters and setters
    // ゲッターとセッター
    public String getData() {
        return data;
    }

    public void setData(String data) {
        this.data = data;
    }

    public String getMimeType() {
        return mimeType;
    }

    public void setMimeType(String mimeType) {
        this.mimeType = mimeType;
    }

    public Annotations getAnnotations() {
        return annotations;
    }

    public void setAnnotations(Annotations annotations) {
        this.annotations = annotations;
    }
}
