package com.alibaba.acp.sdk.protocol.agent.notification;

import com.alibaba.acp.sdk.protocol.jsonrpc.MethodMessage;

// 【補足】このファイルの役割: エージェント → クライアント方向の「通知（notification）」の基底クラス。
// JSON-RPC の通知は id を持たず応答を返さないメッセージ（要求 Request との違い）。
// 型パラメーター P は params の型。具体的な通知（例: SessionNotification = "session/update"）がこれを継承する。
// MethodMessage（protocol/jsonrpc/MethodMessage.java）が受信 JSON の method 名から具象クラスを選んで変換する。
public class AgentNotification<P> extends MethodMessage<P> {
    // 【補足】引数なしコンストラクターは JSON ライブラリ（fastjson2）がデシリアライズ時に使う。
    public AgentNotification() {
    }

    public AgentNotification(String method, P params) {
        super(method, params);
    }
}
