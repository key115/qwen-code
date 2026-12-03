package com.alibaba.acp.sdk.protocol.agent.request.terminal;

import com.alibaba.acp.sdk.protocol.jsonrpc.Meta;
import com.alibaba.acp.sdk.protocol.jsonrpc.Request;
import com.alibaba.fastjson2.annotation.JSONType;

import static com.alibaba.acp.sdk.protocol.agent.request.terminal.ReleaseTerminalRequest.ReleaseTerminalRequestParams;

// 【補足】このファイルの役割: エージェント → クライアント方向の要求 "terminal/release"。
// 使い終わったターミナルを解放させる（まだ動いていればコマンドも終了させ、保持していた出力などの資源を捨てる）。
// 以後その terminalId は無効になる。session/Session.java が受信時に TerminalEventConsumer#onReleaseTerminalRequest へ渡す。
@JSONType(typeName = "terminal/release")
public class ReleaseTerminalRequest extends Request<ReleaseTerminalRequestParams> {
    public ReleaseTerminalRequest() {
        this(new ReleaseTerminalRequestParams());
    }

    public ReleaseTerminalRequest(ReleaseTerminalRequestParams requestParams) {
        super("terminal/release", requestParams);
    }

    // 【補足】要求パラメーター。terminalId は解放するターミナルの ID。
    public static class ReleaseTerminalRequestParams extends Meta {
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
