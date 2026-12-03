package com.alibaba.acp.sdk.protocol.client.notification;

import com.alibaba.acp.sdk.protocol.jsonrpc.MethodMessage;

// 【補足】このファイルの役割: クライアント → エージェント方向の JSON-RPC 通知（notification）の基底クラス。
// 型パラメータ P は params の型（Java のジェネリクスと同じ）。
// 通知は応答を期待しない一方向メッセージで、具体的なサブクラスは CancelNotification のみ。
// 送受信の共通フィールド（method / params / id）は jsonrpc/MethodMessage.java で定義される。
public class ClientNotification<P> extends MethodMessage<P> {
    public ClientNotification() {
        super();
    }

    public ClientNotification(String method, P params) {
        super(method, params);
    }
}
