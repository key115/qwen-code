package com.alibaba.acp.sdk.protocol.jsonrpc;

// 【補足】このファイルの役割: すべての JSON-RPC 2.0 メッセージ（リクエスト・通知・応答）の共通基底クラス。
// クラス階層: Meta（_meta）→ Message（jsonrpc, id）→ MethodMessage（method, params）→ Request / ClientNotification
//                                                  → Response（result, error）
// - jsonrpc: プロトコルバージョン。常に "2.0"
// - id: リクエストと応答を対応付ける識別子。JSON-RPC では文字列・数値どちらも許されるため Object 型
public class Message extends Meta {
    String jsonrpc = "2.0";
    Object id;

    public String getJsonrpc() {
        return jsonrpc;
    }

    public void setJsonrpc(String jsonrpc) {
        this.jsonrpc = jsonrpc;
    }

    public Object getId() {
        return id;
    }

    public void setId(Object id) {
        this.id = id;
    }
}
