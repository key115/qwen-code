package com.alibaba.acp.sdk.protocol.client.request;

import java.util.List;

import com.alibaba.acp.sdk.protocol.client.request.PromptRequest.PromptRequestParams;
import com.alibaba.acp.sdk.protocol.domain.content.block.ContentBlock;
import com.alibaba.acp.sdk.protocol.jsonrpc.Meta;
import com.alibaba.acp.sdk.protocol.jsonrpc.Request;
import com.alibaba.fastjson2.annotation.JSONType;

// 【補足】このファイルの役割: ACP の「session/prompt」リクエスト。
// ユーザーの入力（テキストや画像などの ContentBlock のリスト）をエージェントへ送り、1 ターン分の処理を開始させる。
// 処理中の途中経過は session/update 通知（SessionUpdate 系クラス）として届き、
// ターン終了時に PromptResponse（停止理由 StopReason を含む）が返る。
// session/Session.java の prompt 送信処理から new PromptRequest(...) で作られる。
@JSONType(typeName = "session/prompt")
public class PromptRequest extends Request<PromptRequestParams> {
    public PromptRequest() {
        this(new PromptRequestParams());
    }

    public PromptRequest(PromptRequestParams requestParams) {
        super("session/prompt", requestParams);
    }

    public static class PromptRequestParams extends Meta {
        private String sessionId;
        private List<ContentBlock> prompt;

        public PromptRequestParams(String sessionId, List<ContentBlock> prompt) {
            this.sessionId = sessionId;
            this.prompt = prompt;
        }

        public PromptRequestParams() {
        }

        // Getters and setters
        // ゲッターとセッター
        public String getSessionId() {
            return sessionId;
        }

        public void setSessionId(String sessionId) {
            this.sessionId = sessionId;
        }

        public List<ContentBlock> getPrompt() {
            return prompt;
        }

        public void setPrompt(List<ContentBlock> prompt) {
            this.prompt = prompt;
        }
    }
}
