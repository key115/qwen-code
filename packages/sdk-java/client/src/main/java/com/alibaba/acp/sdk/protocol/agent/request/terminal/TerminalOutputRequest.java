package com.alibaba.acp.sdk.protocol.agent.request.terminal;

import com.alibaba.acp.sdk.protocol.jsonrpc.Meta;
import com.alibaba.acp.sdk.protocol.jsonrpc.Request;
import com.alibaba.fastjson2.annotation.JSONType;

import static com.alibaba.acp.sdk.protocol.agent.request.terminal.TerminalOutputRequest.TerminalOutputRequestParams;

// 【補足】このファイルの役割: エージェント → クライアント方向の要求 "terminal/output"。
// ターミナルのその時点までの出力（と、終了していれば終了状態）を、終了を待たずに取得する。
// 長時間動くコマンドの途中経過を見るのに使う。session/Session.java が受信時に TerminalEventConsumer へ渡す。
@JSONType(typeName = "terminal/output")
public class TerminalOutputRequest extends Request<TerminalOutputRequestParams> {
    public TerminalOutputRequest() {
        this(new TerminalOutputRequestParams());
    }

    public TerminalOutputRequest(TerminalOutputRequestParams requestParams) {
        super("terminal/output", requestParams);
    }

    // 【補足】要求パラメーター。terminalId は出力を取得するターミナルの ID。
    public static class TerminalOutputRequestParams extends Meta {
        private String sessionId;
        private String terminalId;

        // Getters and setters
        // ゲッターとセッター
        public String getSessionId() {
            return sessionId;
        }

        public void setSessionId(String sessionId) {
            this.sessionId = sessionId;
        }

        public String getTerminalId() {
            return terminalId;
        }

        public void setTerminalId(String terminalId) {
            this.terminalId = terminalId;
        }
    }
}
