/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
/**
 * Wire-level MCP types.
 *
 * The SDK-side `McpSdkServerConfigWithInstance` (which carries a runtime
 * `McpServer` instance) is NOT here — that's SDK-local. Only configuration
 * shapes that travel across the CLI ↔ SDK JSONL boundary live in this file.
 *
 * 日本語
 * ワイヤーレベルの MCP（Model Context Protocol）型。
 * SDK 側の `McpSdkServerConfigWithInstance`（実行時の `McpServer` インスタンスを持つ）はここには無く、SDK ローカルにある。
 * CLI ↔ SDK の JSONL 境界を越えて運ばれる「設定の形」だけをこのファイルに置く。
 *
 * 【補足】MCP サーバーの接続方式ごとの設定型:
 * - stdio: 子プロセスを起動して標準入出力で通信（type 省略時はこれ）
 * - sse / http: URL へ HTTP（Server-Sent Events / Streamable HTTP）で接続
 * - sdk: SDK プロセス内で動くサーバー。実体は SDK 側にあり、CLI には名前だけが渡り、
 *   通信は制御メッセージ（control.ts の mcp_message）経由で中継される
 * - claudeai-proxy: プロキシ経由のサーバー（状態表示用のみで、プロセス用トランスポート設定には含まれない）
 * McpServerStatus は接続状態（connected / failed / needs-auth 等）と公開ツール一覧を SDK に返すための型。
 */
export type McpStdioServerConfig = {
    type?: 'stdio';
    command: string;
    args?: string[];
    env?: Record<string, string>;
};
export type McpSSEServerConfig = {
    type: 'sse';
    url: string;
    headers?: Record<string, string>;
};
export type McpHttpServerConfig = {
    type: 'http';
    url: string;
    headers?: Record<string, string>;
};
export type McpSdkServerConfig = {
    type: 'sdk';
    name: string;
};
export type McpClaudeAIProxyServerConfig = {
    type: 'claudeai-proxy';
    url: string;
    id: string;
};
export type McpServerConfigForProcessTransport = McpStdioServerConfig | McpSSEServerConfig | McpHttpServerConfig | McpSdkServerConfig;
export type McpServerStatus = {
    name: string;
    status: 'connected' | 'failed' | 'needs-auth' | 'pending' | 'disabled';
    serverInfo?: {
        name: string;
        version: string;
    };
    error?: string;
    config?: McpServerStatusConfig;
    scope?: string;
    tools?: Array<{
        name: string;
        description?: string;
        annotations?: {
            readOnly?: boolean;
            destructive?: boolean;
            openWorld?: boolean;
        };
    }>;
};
export type McpServerStatusConfig = McpServerConfigForProcessTransport | McpClaudeAIProxyServerConfig;
export type McpSetServersResult = {
    added: string[];
    removed: string[];
    errors: Record<string, string>;
};
export type OAuthToken = {
    accessToken: string;
    refreshToken?: string;
    tokenType?: string;
    expiresAt?: number;
    scope?: string;
};