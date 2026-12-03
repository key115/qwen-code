package com.alibaba.acp.sdk.protocol.client.request;

import java.util.ArrayList;
import java.util.List;

import com.alibaba.acp.sdk.protocol.domain.mcp.McpServer;
import com.alibaba.acp.sdk.protocol.jsonrpc.Meta;
import com.alibaba.acp.sdk.protocol.jsonrpc.Request;
import com.alibaba.fastjson2.annotation.JSONType;

import static com.alibaba.acp.sdk.protocol.client.request.NewSessionRequest.NewSessionRequestParams;

// 【補足】このファイルの役割: ACP の「session/new」リクエスト。
// エージェントに新しい会話セッションを作らせ、応答（NewSessionResponse）で sessionId を受け取る。
// AcpClient.java の newSession() から送信され、得た sessionId で Session オブジェクトが作られる。
@JSONType(typeName = "session/new")
public class NewSessionRequest extends Request<NewSessionRequestParams> {
    public NewSessionRequest() {
        this(new NewSessionRequestParams());
    }

    public NewSessionRequest(NewSessionRequestParams requestParams) {
        super("session/new", requestParams);
    }

    public static class NewSessionRequestParams extends Meta {
        // 【補足】cwd の既定値は Java プロセスのカレントディレクトリ（user.dir）。
        // mcpServers は既定で空リスト（追加の MCP サーバーなし）。null を送らないよう初期化している。
        private String cwd = System.getProperty("user.dir");
        private List<McpServer> mcpServers = new ArrayList<>();

        // Getters and setters
        // ゲッターとセッター
        public String getCwd() {
            return cwd;
        }

        public void setCwd(String cwd) {
            this.cwd = cwd;
        }

        public List<McpServer> getMcpServers() {
            return mcpServers;
        }

        public void setMcpServers(List<McpServer> mcpServers) {
            this.mcpServers = mcpServers;
        }

        // Inner class for McpServer
        // MCP サーバーの設定には共通の McpServer 型を使う。
    }
}
