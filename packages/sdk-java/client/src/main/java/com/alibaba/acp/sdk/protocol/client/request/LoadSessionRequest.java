package com.alibaba.acp.sdk.protocol.client.request;

import java.util.List;

import com.alibaba.acp.sdk.protocol.domain.mcp.McpServer;
import com.alibaba.acp.sdk.protocol.jsonrpc.Meta;
import com.alibaba.acp.sdk.protocol.jsonrpc.Request;
import com.alibaba.fastjson2.annotation.JSONType;

import static com.alibaba.acp.sdk.protocol.client.request.LoadSessionRequest.LoadSessionRequestParams;

// 【補足】このファイルの役割: ACP の「session/load」リクエスト。
// 過去に作ったセッションを sessionId で再開（会話履歴を復元）するようエージェントへ依頼する。
// AcpClient.java の loadSession() から送信される。
// @JSONType(typeName = ...) は fastjson2 の注釈で、JSON の "method" 値（MethodMessage の typeKey）が
// "session/load" のときにこのクラスへデシリアライズされるよう対応付ける。
@JSONType(typeName = "session/load")
public class LoadSessionRequest extends Request<LoadSessionRequestParams> {
    public LoadSessionRequest() {
        this(new LoadSessionRequestParams());
    }

    public LoadSessionRequest(LoadSessionRequestParams requestParams) {
        super("session/load", requestParams);
    }

    // 【補足】params 部分。
    // - sessionId: 再開するセッションの ID
    // - cwd: エージェントが作業するディレクトリ（ファイル操作の基準パス）
    // - mcpServers: このセッションで接続する MCP サーバーの一覧
    // setter が this を返すので、new LoadSessionRequestParams().setSessionId(..).setCwd(..) のように
    // メソッドチェーンで組み立てられる（AcpClient.java で使用）。
    public static class LoadSessionRequestParams extends Meta {
        private String sessionId;
        private String cwd;
        private List<McpServer> mcpServers;

        public String getSessionId() {
            return sessionId;
        }

        public LoadSessionRequestParams setSessionId(String sessionId) {
            this.sessionId = sessionId;
            return this;
        }

        public String getCwd() {
            return cwd;
        }

        public LoadSessionRequestParams setCwd(String cwd) {
            this.cwd = cwd;
            return this;
        }

        public List<McpServer> getMcpServers() {
            return mcpServers;
        }

        public LoadSessionRequestParams setMcpServers(List<McpServer> mcpServers) {
            this.mcpServers = mcpServers;
            return this;
        }
    }
}
