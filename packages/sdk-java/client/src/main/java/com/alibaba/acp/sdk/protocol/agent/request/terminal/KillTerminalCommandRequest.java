package com.alibaba.acp.sdk.protocol.agent.request.terminal;

import com.alibaba.acp.sdk.protocol.jsonrpc.Meta;
import com.alibaba.acp.sdk.protocol.jsonrpc.Request;
import com.alibaba.fastjson2.annotation.JSONType;

import static com.alibaba.acp.sdk.protocol.agent.request.terminal.KillTerminalCommandRequest.KillTerminalCommandRequestParams;

// 【補足】このファイルの役割: エージェント → クライアント方向の要求 "terminal/kill"。
// terminal/create で起動したコマンドを強制終了させる（タイムアウトやユーザーの取り消し時など）。
// ターミナル自体は残るので、出力の取得後に terminal/release で解放する必要がある。
// session/Session.java が受信時に TerminalEventConsumer へ渡す。
@JSONType(typeName = "terminal/kill")
public class KillTerminalCommandRequest extends Request<KillTerminalCommandRequestParams> {
    public KillTerminalCommandRequest() {
        this(new KillTerminalCommandRequestParams());
    }

    public KillTerminalCommandRequest(KillTerminalCommandRequestParams requestParams) {
        super("terminal/kill", requestParams);
    }

    // 【補足】要求パラメーター。terminalId は terminal/create の応答でクライアントが返した ID。
    public static class KillTerminalCommandRequestParams extends Meta {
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
