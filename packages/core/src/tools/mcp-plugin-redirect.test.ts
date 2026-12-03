/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: mcp-client.ts の createTransport() が作る Streamable HTTP トランスポートで、
// 「Agent Plugin（agentPluginV1: true）の場合は GET のリダイレクト（30x）に追従しない」という
// セキュリティ方針が、実際の HTTP 通信でも守られているかを確認する回帰テスト。
// 背景: 設定済みヘッダー（ここでは X-Api-Key）付きでリダイレクトに追従すると、リダイレクト先へ
// 認証情報が漏えいする恐れがある。mcp-client.ts の agentPluginForbidsRedirect() がこの判定を担う。
// モックではなく node:http で本物のローカル HTTP サーバーを立て、MCP SDK の Client と接続して検証する。
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/client';
import { afterEach, expect, it, vi } from 'vitest';
import { MCPOAuthTokenStorage } from '../mcp/oauth-token-storage.js';
import { _setMcpFetchForTest, createTransport } from './mcp-client.js';

// 【補足】テスト用に差し替えた fetch を元に戻し、spyOn したモックも復元する。
afterEach(() => {
  _setMcpFetchForTest(undefined);
  vi.restoreAllMocks();
});

// 【補足】it.each で plugin=true / false の 2 通りを同じ手順で実行する（JUnit の @ParameterizedTest 相当）。
// 期待結果:
//   - plugin=true : GET /mcp の 307 に追従しない → /redirect-target へのリクエストは発生せず、
//                    クライアントの onerror に「not followed」を含むエラーが届く。
//   - plugin=false: 通常の MCP サーバーとしてリダイレクトに追従し、エラーは発生しない。
it.each([true, false])(
  'keeps the Agent Plugin GET redirect policy in the actual transport (plugin=%s)',
  async (plugin) => {
    // 【補足】保存済み OAuth トークンは無い扱いにし、ヘッダー認証だけで通信させる。
    // また fetch を本物の globalThis.fetch に固定し、他テストの差し替えの影響を受けないようにする。
    vi.spyOn(
      MCPOAuthTokenStorage.prototype,
      'getCredentials',
    ).mockResolvedValue(null);
    _setMcpFetchForTest(globalThis.fetch.bind(globalThis));
    const requests: string[] = [];
    const credentials: Array<string | undefined> = [];
    const errors: string[] = [];
    // 【補足】`let settle!:` の `!` は「後で必ず代入される」と型チェッカーに伝える明確な代入アサーション。
    // GET の結果（405 応答 or エラー）が出た時点で settle() を呼び、テストの待機を解除する。
    let settle!: () => void;
    const settled = new Promise<void>((resolve) => {
      settle = resolve;
    });
    // 【補足】テスト用 HTTP サーバー:
    //   1. GET /mcp → 307 で /redirect-target へリダイレクト（追従するかを観測するための罠）
    //   2. それ以外の GET → 405（GET SSE 非対応）を返し、待機を解除
    //   3. POST で initialize → 正常な初期化応答（JSON-RPC）を返す
    //   4. その他の POST（initialized 通知など）→ 202 Accepted
    // 全リクエストのメソッド/URL と X-Api-Key ヘッダーを記録する。
    const server = createServer(async (req, res) => {
      requests.push(`${req.method} ${req.url}`);
      credentials.push(req.headers['x-api-key'] as string | undefined);
      if (req.method === 'GET') {
        if (req.url === '/mcp') {
          res.writeHead(307, { Location: '/redirect-target' }).end();
        } else {
          res.writeHead(405).end();
          settle();
        }
        return;
      }
      let body = '';
      for await (const chunk of req) body += chunk;
      const message = JSON.parse(body);
      if (message.method === 'initialize') {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: message.id,
            result: {
              protocolVersion: '2025-03-26',
              capabilities: {},
              serverInfo: { name: 'redirect-test', version: '1' },
            },
          }),
        );
      } else res.writeHead(202).end();
    });
    // 【補足】ポート 0 を指定すると OS が空きポートを自動で割り当てる。
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const client = new Client({ name: 'redirect-client', version: '1' });
    client.onerror = (error) => {
      errors.push(error.message);
      settle();
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const transport = await createTransport(
        'plugin-redirect-regression',
        {
          httpUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`,
          headers: { 'X-Api-Key': 'synthetic-test-key' },
          ...(plugin ? { agentPluginV1: true } : {}),
        },
        false,
      );
      await client.connect(transport);
      // 【補足】GET の結果が出るまで待つ。5 秒以内に決着しなければタイムアウトでテストを失敗させる。
      await Promise.race([
        settled,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error('GET did not settle')),
            5_000,
          );
        }),
      ]);
      // 【補足】POST が 2 回（initialize と initialized 通知）、続いて GET /mcp。
      // plugin=false の時だけリダイレクト先への GET が追加で発生する。
      // また全リクエストに設定済みヘッダーが付いていること、plugin=true ではエラーが報告されることを確認する。
      expect(requests).toEqual([
        'POST /mcp',
        'POST /mcp',
        'GET /mcp',
        ...(plugin ? [] : ['GET /redirect-target']),
      ]);
      expect(credentials).toEqual(requests.map(() => 'synthetic-test-key'));
      if (plugin) expect(errors.join(' ')).toContain('not followed');
      else expect(errors).toEqual([]);
    } finally {
      // 【補足】タイマー・クライアント・サーバーを必ず片付け、テストプロセスに接続が残らないようにする。
      clearTimeout(timer);
      await client.close();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    }
  },
);
