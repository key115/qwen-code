package com.alibaba.acp.sdk.protocol.jsonrpc;

// 【補足】このファイルの役割: JSON-RPC 応答の基底クラス（R は result の型）。
// JSON-RPC 2.0 では成功時は result、失敗時は error のどちらか一方だけを持つ。
// id は対応するリクエストの id と同じ値にする（これで呼び出し元が応答を特定する）。
public class Response<R> extends Message {
    R result;
    Error error;

    public Response() {
    }

    public Response(Object id, R result) {
        this.id = id;
        this.result = result;
    }

    public Response(Object id, Error error) {
        this.id = id;
        this.error = error;
    }

    public R getResult() {
        return result;
    }

    public void setResult(R result) {
        this.result = result;
    }

    public Error getError() {
        return error;
    }

    public void setError(Error error) {
        this.error = error;
    }
}
