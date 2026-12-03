package com.alibaba.acp.sdk.protocol.agent.request.terminal;

import java.util.List;

import com.alibaba.acp.sdk.protocol.domain.terminal.EnvVariable;
import com.alibaba.acp.sdk.protocol.jsonrpc.Meta;
import com.alibaba.acp.sdk.protocol.jsonrpc.Request;
import com.alibaba.fastjson2.annotation.JSONType;

import static com.alibaba.acp.sdk.protocol.agent.request.terminal.CreateTerminalRequest.CreateTerminalRequestParams;

// 【補足】このファイルの役割: エージェント → クライアント方向の要求 "terminal/create"（ターミナルでコマンドを起動）。
// ACP のターミナル系要求は、エージェントがシェルコマンドをクライアント側の環境で実行させるための仕組み。流れは
// 1. terminal/create でコマンドを起動し、クライアントが terminalId を返す
// 2. terminal/output で途中までの出力を取得、terminal/wait_for_exit で終了を待つ
// 3. 必要なら terminal/kill で強制終了し、最後に terminal/release で資源を解放する
// session/Session.java が受信時に TerminalEventConsumer#onCreateTerminalRequest へ渡す。
@JSONType(typeName = "terminal/create")
public class CreateTerminalRequest extends Request<CreateTerminalRequestParams> {
    public CreateTerminalRequest() {
        this(new CreateTerminalRequestParams());
    }

    public CreateTerminalRequest(CreateTerminalRequestParams requestParams) {
        super("terminal/create", requestParams);
    }

    // 【補足】要求パラメーター。command と args は実行するコマンドと引数、cwd は作業ディレクトリ、
    // env は追加の環境変数、outputByteLimit はクライアントが保持する出力の最大バイト数
    // （超えたら古い出力から捨てる。null なら上限なし）。
    public static class CreateTerminalRequestParams extends Meta {
        private String sessionId;
        private String command;
        private List<String> args;
        private String cwd;
        private List<EnvVariable> env;
        private Long outputByteLimit;

        // Getters and setters
        // ゲッターとセッター
        public String getSessionId() {
            return sessionId;
        }

        public void setSessionId(String sessionId) {
            this.sessionId = sessionId;
        }

        public String getCommand() {
            return command;
        }

        public void setCommand(String command) {
            this.command = command;
        }

        public List<String> getArgs() {
            return args;
        }

        public void setArgs(List<String> args) {
            this.args = args;
        }

        public String getCwd() {
            return cwd;
        }

        public void setCwd(String cwd) {
            this.cwd = cwd;
        }

        public List<EnvVariable> getEnv() {
            return env;
        }

        public void setEnv(List<EnvVariable> env) {
            this.env = env;
        }

        public Long getOutputByteLimit() {
            return outputByteLimit;
        }

        public void setOutputByteLimit(Long outputByteLimit) {
            this.outputByteLimit = outputByteLimit;
        }
    }
}
