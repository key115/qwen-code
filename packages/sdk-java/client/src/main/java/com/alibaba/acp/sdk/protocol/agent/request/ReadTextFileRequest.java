package com.alibaba.acp.sdk.protocol.agent.request;

import com.alibaba.acp.sdk.protocol.jsonrpc.Meta;
import com.alibaba.acp.sdk.protocol.jsonrpc.Request;
import com.alibaba.fastjson2.annotation.JSONType;

import static com.alibaba.acp.sdk.protocol.agent.request.ReadTextFileRequest.ReadTextFileRequestParams;

// 【補足】このファイルの役割: エージェント → クライアント方向の要求 "fs/read_text_file"（テキストファイル読み取り）。
// ACP ではエージェントがファイルを直接読む代わりに、クライアント（エディタ等）に読ませることができる
// （未保存のエディタバッファの内容を返せるなどの利点がある）。
// session/Session.java が受信時に FileEventConsumer#onReadTextFileRequest へ渡し、利用者が内容を応答する。
// 対応する応答を返さないとエージェントが待ち続けるため、タイムアウト時は onReadTextFileRequestTimeout が呼ばれる。
@JSONType(typeName = "fs/read_text_file")
public class ReadTextFileRequest extends Request<ReadTextFileRequestParams> {
    public ReadTextFileRequest() {
        this(new ReadTextFileRequestParams());
    }

    public ReadTextFileRequest(ReadTextFileRequestParams requestParams) {
        super("fs/read_text_file", requestParams);
    }

    // 【補足】要求パラメーター。path は読み取るファイルの絶対パス、line は読み始める行番号（1 始まり、任意）、
    // limit は読む最大行数（任意）。Meta を継承しているので拡張用の _meta フィールドも持てる。
    public static class ReadTextFileRequestParams extends Meta {
        private String sessionId;
        private String path;
        private Integer line;
        private Integer limit;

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

        public Integer getLine() {
            return line;
        }

        public void setLine(Integer line) {
            this.line = line;
        }

        public Integer getLimit() {
            return limit;
        }

        public void setLimit(Integer limit) {
            this.limit = limit;
        }
    }
}
