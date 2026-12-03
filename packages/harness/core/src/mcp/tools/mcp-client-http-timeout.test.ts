/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Client  } from '@modelcontextprotocol/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createTransport } from '../connector/connectMcpServer.js';
import { McpClientContext } from '../mcpClientContext.js';
import {
  _resetProxyForTesting,
  updateGlobalFetchTimeouts,
} from '../../utils/fetch.js';

// 【補足】このファイルの役割: HTTP 接続の MCP サーバー（Streamable HTTP トランスポート）で、
// ツール呼び出しが長時間かかる場合に、アプリ全体の fetch 設定（undici の headersTimeout）に
// 引きずられてタイムアウトしないことを、実際にローカル HTTP サーバーを立てて検証する結合テスト。
// 背景: utils/fetch.ts の updateGlobalFetchTimeouts() は全体の fetch タイムアウトを設定するが、
// MCP のツール呼び出しはレスポンスヘッダーが返るまで何分もかかりうる。全体設定をそのまま
// 継承すると、MCP 側のタイムアウト（ここでは 5 秒）より先に通信層で切断されてしまう。

// 【補足】テストで使う最小構成の MCP クライアントコンテキスト（環境変数の秘匿設定・診断出力・信頼済みフォルダ判定）。
const EMPTY_CONTEXT = new McpClientContext({
  sanitizationConfig: {
    enableEnvironmentVariableRedaction: true,
    allowedEnvironmentVariables: [],
    blockedEnvironmentVariables: [],
  },
  emitDiagnostic: vi.fn(),
  isTrustedFolder: () => true,
});

// 【補足】ポート 0 を指定して OS に空きポートを割り当てさせ、実際のポート番号を返す（テスト並列実行時の衝突回避）。
function listen(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve((server.address() as AddressInfo).port);
    });
  });
}

function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

// 【補足】リクエストボディ（JSON-RPC メッセージ）をストリームから全部読み取ってパースする。
// `for await` で IncomingMessage（Readable ストリーム）のチャンクを順に受け取れる。
async function readJsonBody(req: http.IncomingMessage): Promise<{
  id?: string | number;
  method?: string;
}> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function writeJson(
  res: http.ServerResponse,
  payload: unknown,
): void {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify(payload));
}

describe('MCP HTTP transport fetch timeout', () => {
  // 【補足】グローバルな fetch 設定を変更するテストなので、後続テストに影響しないよう既定値に戻す。
  afterEach(() => {
    updateGlobalFetchTimeouts(300_000);
    _resetProxyForTesting();
  });

  it('does not inherit the shorter global undici headers timeout for long tool calls', async () => {
    // 【補足】全体の fetch タイムアウトをわざと 25ms に縮める。ツール応答は 80ms 後なので、
    // MCP トランスポートがこの設定を継承していればテストは失敗する。
    updateGlobalFetchTimeouts(25);

    const seenMethods: string[] = [];
    // 【補足】最小限の MCP サーバーを手書きする。JSON-RPC の method ごとに応答を返す:
    //   - GET（SSE ストリームの要求）: 405 で非対応を示す
    //   - id の無いメッセージ（通知 notification）: 202 Accepted を返すだけ
    //   - initialize / tools/list: 即座に応答
    //   - tools/call: 80ms 遅らせてからヘッダーとボディを返す（遅いツールの再現）
    const server = http.createServer(async (req, res) => {
      if (req.method === 'GET') {
        res.writeHead(405).end();
        return;
      }

      const message = await readJsonBody(req);
      if (message.id === undefined || message.id === null) {
        res.writeHead(202).end();
        return;
      }

      seenMethods.push(message.method ?? '');

      if (message.method === 'initialize') {
        writeJson(res, {
          jsonrpc: '2.0',
          id: message.id,
          result: {
            protocolVersion: '2025-06-18',
            capabilities: { tools: {} },
            serverInfo: { name: 'slow-mcp-test', version: '1.0.0' },
          },
        });
        return;
      }

      if (message.method === 'tools/list') {
        writeJson(res, {
          jsonrpc: '2.0',
          id: message.id,
          result: {
            tools: [
              {
                name: 'slowTool',
                inputSchema: { type: 'object', properties: {} },
              },
            ],
          },
        });
        return;
      }

      if (message.method === 'tools/call') {
        setTimeout(() => {
          writeJson(res, {
            jsonrpc: '2.0',
            id: message.id,
            result: {
              content: [{ type: 'text', text: 'done after delayed headers' }],
            },
          });
        }, 80);
        return;
      }

      writeJson(res, {
        jsonrpc: '2.0',
        id: message.id,
        error: { code: -32601, message: 'Method not found' },
      });
    });

    const port = await listen(server);
    const client = new Client({ name: 'test-client', version: '0.0.0' });
    const transport = await createTransport(
      'slow-http-server',
      { url: `http://127.0.0.1:${port}/mcp`, type: 'http' },
      false,
      EMPTY_CONTEXT,
    );

    // 【補足】MCP 側のタイムアウトは 5 秒なので、80ms の遅延でも正常に結果を受け取れるはず。
    // finally でクライアントとサーバーを必ず閉じ、テスト後にポートやソケットを残さない。
    try {
      await client.connect(transport, { timeout: 1_000 });
      const result = await client.callTool(
        { name: 'slowTool', arguments: {} },
        { timeout: 5_000 },
      );

      expect(result.content).toEqual([
        { type: 'text', text: 'done after delayed headers' },
      ]);
      expect(seenMethods).toContain('tools/call');
    } finally {
      await client.close().catch(() => undefined);
      await closeServer(server);
    }
  });
});
