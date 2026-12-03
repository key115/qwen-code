package com.alibaba.acp.sdk.protocol.jsonrpc;

// 【補足】このファイルの役割: 応答を期待する JSON-RPC リクエストの基底クラス（P は params の型）。
// 中身は MethodMessage と同じで、通知（ClientNotification）と型の上で区別するためのクラス。
// client/request 配下（クライアント → エージェント）と agent/request 配下（エージェント → クライアント）が継承する。
public class Request<P> extends MethodMessage<P> {
    public Request() {
    }

    public Request(String method, P params) {
        super(method, params);
    }
}
