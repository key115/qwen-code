package com.alibaba.acp.sdk.protocol.agent.request;

import com.alibaba.acp.sdk.protocol.jsonrpc.Meta;
import com.alibaba.acp.sdk.protocol.jsonrpc.Request;
import com.alibaba.fastjson2.annotation.JSONType;

import static com.alibaba.acp.sdk.protocol.agent.request.WriteTextFileRequest.WriteTextFileRequestParams;

// 【補足】このファイルの役割: エージェント → クライアント方向の要求 "fs/write_text_file"（テキストファイル書き込み）。
// エージェントがファイルを直接書く代わりにクライアントに書かせる（エディタ上の変更として反映できる）。
// session/Session.java が受信時に FileEventConsumer#onWriteTextFileRequest へ渡す。
@JSONType(typeName = "fs/write_text_file")
public class WriteTextFileRequest extends Request<WriteTextFileRequestParams> {
    public WriteTextFileRequest() {
        this(new WriteTextFileRequestParams());
    }

    public WriteTextFileRequest(WriteTextFileRequestParams requestParams) {
        super("fs/write_text_file", requestParams);
    }

    // 【補足】要求パラメーター。path は書き込み先の絶対パス、content は書き込む全文（ファイル全体を置き換える）。
    public static class WriteTextFileRequestParams extends Meta {
        private String sessionId;
        private String path;
        private String content;

        // Getters and setters
        // ゲッターとセッター
        public String getSessionId() {
            return sessionId;
        }

        public void setSessionId(String sessionId) {
            this.sessionId = sessionId;
        }

        public String getPath() {
            return path;
        }

        public void setPath(String path) {
            this.path = path;
        }

        public String getContent() {
            return content;
        }

        public void setContent(String content) {
            this.content = content;
        }
    }
}
