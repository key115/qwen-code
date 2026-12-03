/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Server } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import fs from 'node:fs';

// 【補足】このファイルの役割: テスト用 MCP サーバーの実体となるスクリプト（子プロセスとして起動される）。
// `node test-mcp-server-template.mjs <config.json>` の形で起動され、test-mcp-server.ts の
// TestMcpServerBuilder で作った設定（TestMcpConfig）を JSON ファイルから読み込む。
// 標準入出力（stdio）で MCP プロトコルを話し、tools/list と tools/call の 2 つだけに応答する。
// 【補足】stdout は MCP の通信に使われるため、ログはすべて console.error（stderr）に出している。

// 【補足】argv[0] は node、argv[1] はこのスクリプト、argv[2] が設定ファイルのパス。
const configPath = process.argv[2];
if (!configPath) {
  console.error('Usage: node template.mjs <config-path>');
  process.exit(1);
}

const config = JSON.parse(fs.readFileSync(configPath, 'utf-8'));

const server = new Server(
  {
    name: config.name,
    version: config.version || '1.0.0',
  },
  {
    capabilities: {
      tools: {},
    },
  },
);

// Add tools handler
// ツール一覧（tools/list）のハンドラーを登録する。
// 【補足】inputSchema が未指定のツールには「引数なしのオブジェクト」スキーマを補う（MCP では必須項目のため）。
server.setRequestHandler('tools/list', async () => {
  return {
    tools: (config.tools || []).map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema || { type: 'object', properties: {} },
    })),
  };
});

// Add call handler
// ツール呼び出し（tools/call）のハンドラーを登録する。
// 【補足】引数は見ずに、設定された固定応答をそのまま返す。未知のツール名なら isError: true の応答を返す
// （例外を投げずに「ツール側のエラー」として返すのが MCP の作法）。
server.setRequestHandler('tools/call', async (request) => {
  const toolName = request.params.name;
  const tool = (config.tools || []).find((t) => t.name === toolName);

  if (!tool) {
    return {
      content: [
        {
          type: 'text',
          text: `Error: Tool ${toolName} not found`,
        },
      ],
      isError: true,
    };
  }

  return tool.response;
});

const transport = new StdioServerTransport();
await server.connect(transport);
// server.connect resolves when transport connects, but listening continues
// server.connect はトランスポートの接続時点で resolve するが、その後も待ち受けは続く。
// 【補足】トップレベル await（.mjs の ESM なので使える）で接続を待ち、プロセスは stdin が閉じられるまで生き続ける。
console.error(`Test MCP Server '${config.name}' connected and listening.`);
