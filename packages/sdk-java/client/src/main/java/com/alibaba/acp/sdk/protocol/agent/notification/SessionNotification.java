package com.alibaba.acp.sdk.protocol.agent.notification;

import com.alibaba.acp.sdk.protocol.agent.notification.SessionNotification.SessionNotificationParams;
import com.alibaba.acp.sdk.protocol.domain.session.update.SessionUpdate;
import com.alibaba.fastjson2.annotation.JSONType;

// 【補足】このファイルの役割: ACP の "session/update" 通知を表すクラス。エージェントは処理中に、
// 応答テキストの断片・思考・ツール呼び出しの進捗・計画などを、この通知でクライアントへ逐次（ストリーミングで）送ってくる。
// session/Session.java の受信ループが instanceof SessionNotification で判定し、params.update（SessionUpdate）を
// processSessionUpdate() 経由で利用者の AgentEventConsumer（ContentEventConsumer）へ渡す。
// @JSONType(typeName) は fastjson2 に「method がこの名前の JSON はこのクラスへ変換する」と教える注釈。
@JSONType(typeName = "session/update")
public class SessionNotification extends AgentNotification<SessionNotificationParams> {
    public SessionNotification() {
        super();
        this.method = "session/update";
    }

    // 【補足】通知の params 部分。sessionId はどのセッションの更新か、update は更新内容本体
    // （SessionUpdate のサブクラスで、メッセージ断片・ツール呼び出し・計画などの種類ごとに型が分かれる）。
    public static class SessionNotificationParams {
        private String sessionId;
        private SessionUpdate update;

        public SessionNotificationParams() {
        }

        public SessionNotificationParams(String sessionId, SessionUpdate update) {
            this.sessionId = sessionId;
            this.update = update;
        }

        public String getSessionId() {
            return sessionId;
        }

        public void setSessionId(String sessionId) {
            this.sessionId = sessionId;
        }

        public SessionUpdate getUpdate() {
            return update;
        }

        public void setUpdate(SessionUpdate update) {
            this.update = update;
        }
    }
}
