package com.alibaba.acp.sdk.protocol.agent.request;

import java.util.List;

import com.alibaba.acp.sdk.protocol.domain.permission.PermissionOption;
import com.alibaba.acp.sdk.protocol.domain.tool.ToolCallUpdate;
import com.alibaba.acp.sdk.protocol.jsonrpc.Meta;
import com.alibaba.acp.sdk.protocol.jsonrpc.Request;
import com.alibaba.fastjson2.annotation.JSONType;

import static com.alibaba.acp.sdk.protocol.agent.request.RequestPermissionRequest.RequestPermissionRequestParams;

// 【補足】このファイルの役割: エージェント → クライアント方向の要求 "session/request_permission"（権限確認）。
// エージェントがファイル書き込みやコマンド実行などのツールを使う前に、ユーザーの許可を求めるときに送られる。
// session/Session.java が受信時に PermissionEventConsumer#onRequestPermissionRequest へ渡し、
// 利用者が options のどれを選んだか（または取り消し）を応答する。応答が来るまでエージェントのツール実行は止まる。
@JSONType(typeName = "session/request_permission")
public class RequestPermissionRequest extends Request<RequestPermissionRequestParams> {
    public RequestPermissionRequest() {
        this(new RequestPermissionRequestParams());
    }

    public RequestPermissionRequest(RequestPermissionRequestParams requestParams) {
        super("session/request_permission", requestParams);
    }

    // 【補足】要求パラメーター。toolCall は許可を求めている対象のツール呼び出し（タイトル・種類・内容など）、
    // options はユーザーに提示する選択肢（例: 今回だけ許可 / 常に許可 / 拒否）。
    public static class RequestPermissionRequestParams extends Meta {
        private String sessionId;
        private ToolCallUpdate toolCall;
        private List<PermissionOption> options;

        // Getters and setters
        // ゲッターとセッター
        public String getSessionId() {
            return sessionId;
        }

        public void setSessionId(String sessionId) {
            this.sessionId = sessionId;
        }

        public ToolCallUpdate getToolCall() {
            return toolCall;
        }

        public void setToolCall(ToolCallUpdate toolCall) {
            this.toolCall = toolCall;
        }

        public List<PermissionOption> getOptions() {
            return options;
        }

        public void setOptions(List<PermissionOption> options) {
            this.options = options;
        }
    }
}
