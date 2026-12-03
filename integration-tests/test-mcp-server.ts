/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 統合テスト用の最小 MCP（Model Context Protocol）サーバー。
// Express で HTTP サーバーを立て、`/mcp` への POST を MCP SDK の
// StreamableHTTPServerTransport（HTTP 越しに MCP の JSON-RPC をやり取りする方式）に渡す。
// ツールは 1 つも登録しない（capabilities: {}）ので、「HTTP 型 MCP サーバーへ接続できるか」
// だけを確認したいテストで使う想定。packages/harness/core/src/test-utils/test-mcp-server.ts に
// 同等の実装があり、test-rig.ts からはそちらが使われる。
// 使い方: `const port = await server.start();` → テスト → `await server.stop();`

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import express from 'express';
import { type Server as HTTPServer } from 'node:http';

import { randomUUID } from 'node:crypto';

export class TestMcpServer {
  private server: HTTPServer | undefined;

  async start(): Promise<number> {
    // 【補足】空きポートでサーバーを起動し、実際に割り当てられたポート番号を返す。
    // listen(0) は「OS に空きポートを選ばせる」指定。並列実行でもポート衝突しない。
    const app = express();
    app.use(express.json());
    const mcpServer = new McpServer(
      {
        name: 'test-mcp-server',
        version: '1.0.0',
      },
      { capabilities: {} },
    );

    // 【補足】セッション ID は MCP クライアントごとに UUID で払い出す（Mcp-Session-Id ヘッダーで往復する）。
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
    });
    mcpServer.connect(transport);

    app.post('/mcp', async (req, res) => {
      await transport.handleRequest(req, res, req.body);
    });

    // 【補足】app.listen() はコールバック形式なので Promise で包み、async/await で待てるようにする。
    // address() は TCP なら { port, ... } オブジェクト、UNIX ソケットなら文字列を返すため型で判定している。
    return new Promise((resolve, reject) => {
      this.server = app.listen(0, () => {
        const address = this.server!.address();
        if (address && typeof address !== 'string') {
          resolve(address.port);
        } else {
          reject(new Error('Could not determine server port.'));
        }
      });
      this.server.on('error', reject);
    });
  }

  async stop(): Promise<void> {
    // 【補足】サーバーを閉じる。close() もコールバック形式なので Promise 化して完了を待つ。
    // 閉じ忘れるとテストプロセスが終了しない（ポートを掴んだまま）原因になる。
    if (this.server) {
      await new Promise<void>((resolve, reject) => {
        this.server!.close((err?: Error) => {
          if (err) {
            reject(err);
          } else {
            resolve();
          }
        });
      });
      this.server = undefined;
    }
  }
}
