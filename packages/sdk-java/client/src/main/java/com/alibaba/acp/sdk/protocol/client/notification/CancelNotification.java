package com.alibaba.acp.sdk.protocol.client.notification;

import com.alibaba.acp.sdk.protocol.client.notification.CancelNotification.CancelNotificationParams;

// 【補足】このファイルの役割: ACP（Agent Client Protocol）の「session/cancel」通知を表す。
// クライアント（この SDK）→ エージェント（qwen CLI の ACP モード）へ、実行中のプロンプト処理を
// 中断してほしいと伝えるメッセージ。通知（notification）なので応答は返ってこない。
// session/Session.java の cancel 系メソッドで new CancelNotification() して送信される。
// JSON 例: {"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":"..."}}
public class CancelNotification extends ClientNotification<CancelNotificationParams> {
    // 【補足】既定コンストラクタ。method を "session/cancel" に固定する。
    // params は呼び出し側が setParams() で後から設定する前提。
    public CancelNotification() {
        super();
        this.method = "session/cancel";
    }

    public CancelNotification(String method, CancelNotificationParams params) {
        super(method, params);
    }

    // 【補足】params 部分。どのセッションを中断するかを sessionId で指定する。
    public static class CancelNotificationParams {
        private String sessionId;

        public CancelNotificationParams() {
        }

        public CancelNotificationParams(String sessionId) {
            this.sessionId = sessionId;
        }

        public String getSessionId() {
            return sessionId;
        }

        public void setSessionId(String sessionId) {
            this.sessionId = sessionId;
        }
    }
}
