package com.alibaba.acp.sdk.protocol.domain.mcp;

import java.util.List;

import com.alibaba.acp.sdk.protocol.domain.terminal.EnvVariable;
import com.alibaba.acp.sdk.protocol.jsonrpc.Meta;

// 【補足】このファイルの役割: セッション作成・再開時（NewSessionRequest / LoadSessionRequest）にエージェントへ渡す
// MCP（Model Context Protocol）サーバーの接続設定。エージェントはこの設定でツール提供サーバーへ接続する。
// 接続方式（type）によって使うフィールドが変わる 1 クラス構成:
// - 標準入出力（stdio）方式: command / args / env（子プロセスとして起動）
// - HTTP / SSE 方式: url / headers（ネットワーク越しに接続）
public class McpServer extends Meta {
    private String type;
    private String name;
    private String command;
    private List<String> args;
    private List<EnvVariable> env;

    // Stdio-specific fields
    // 標準入出力を使う場合のフィールド
    // 【注意: 実装との差異】上のコメントは "Stdio-specific" だが、直後の headers / url は HTTP/SSE 接続用の
    // フィールド。stdio 用は上の command / args / env である。
    private List<HttpHeader> headers;
    private String url;

    // Getters and setters
    // ゲッターとセッター
    public String getType() {
        return type;
    }

    public void setType(String type) {
        this.type = type;
    }

    public String getName() {
        return name;
    }

    public void setName(String name) {
        this.name = name;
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

    public List<EnvVariable> getEnv() {
        return env;
    }

    public void setEnv(List<EnvVariable> env) {
        this.env = env;
    }

    public List<HttpHeader> getHeaders() {
        return headers;
    }

    public void setHeaders(List<HttpHeader> headers) {
        this.headers = headers;
    }

    public String getUrl() {
        return url;
    }

    public void setUrl(String url) {
        this.url = url;
    }
}
