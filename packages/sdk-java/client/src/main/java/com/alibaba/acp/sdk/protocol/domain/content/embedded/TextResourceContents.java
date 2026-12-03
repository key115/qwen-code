package com.alibaba.acp.sdk.protocol.domain.content.embedded;

// 【補足】このファイルの役割: 埋め込みリソースのうち、テキスト内容を持つもの（例: ファイルの中身）。
// JSON に "text" キーがあると ResourceContentDeserializer がこのクラスを選ぶ。
public class TextResourceContents extends ResourceContent {
    private String text;

    public String getText() {
        return text;
    }

    public void setText(String text) {
        this.text = text;
    }
}
