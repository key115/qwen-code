package com.alibaba.acp.sdk.protocol.agent.request.terminal;

import com.alibaba.acp.sdk.protocol.jsonrpc.Meta;
import com.alibaba.acp.sdk.protocol.jsonrpc.Request;
import com.alibaba.fastjson2.annotation.JSONType;

import static com.alibaba.acp.sdk.protocol.agent.request.terminal.WaitForTerminalExitRequest.WaitForTerminalExitRequestParams;

// 【補足】このファイルの役割: エージェント → クライアント方向の要求 "terminal/wait_for_exit"。
// ターミナルのコマンドが終了するまで待ち、終了コードや終了シグナルを応答してもらう（応答は終了まで返らない）。
// session/Session.java が受信時に TerminalEventConsumer#onWaitForTerminalExitRequest へ渡す。
@JSONType(typeName = "terminal/wait_for_exit")
public class WaitForTerminalExitRequest extends Request<WaitForTerminalExitRequestParams> {
    public WaitForTerminalExitRequest() {
        this(new WaitForTerminalExitRequestParams());
    }

    public WaitForTerminalExitRequest(WaitForTerminalExitRequestParams requestParams) {
        super("terminal/wait_for_exit", requestParams);
    }

    // 【補足】要求パラメーター。terminalId は終了を待つターミナルの ID。
    public static class WaitForTerminalExitRequestParams extends Meta {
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
