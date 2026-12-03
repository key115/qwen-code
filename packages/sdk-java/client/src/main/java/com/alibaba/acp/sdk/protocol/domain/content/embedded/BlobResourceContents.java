package com.alibaba.acp.sdk.protocol.domain.content.embedded;

// 【補足】このファイルの役割: 埋め込みリソースのうち、バイナリ内容を持つもの。
// blob は Base64 エンコードされたバイナリデータ。JSON に "blob" キーがあると
// ResourceContentDeserializer がこのクラスを選ぶ。
public class BlobResourceContents extends ResourceContent {
    private String blob;

    public String getBlob() {
        return blob;
    }

    public void setBlob(String blob) {
        this.blob = blob;
    }
}
