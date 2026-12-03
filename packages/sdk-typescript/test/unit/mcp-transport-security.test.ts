/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { once } from 'node:events';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { expect, it, vi } from 'vitest';

// 【補足】このファイルの役割: MCP（Model Context Protocol）の HTTP クライアント
// （@modelcontextprotocol/sdk の StreamableHTTPClientTransport）がリダイレクトを受けたときに、
// 認証情報（ここでは X-API-Key ヘッダー）を別オリジンへ漏らさないことを検証するセキュリティテスト。
// SDK が MCP サーバーへ API キー付きで接続する際、悪意あるサーバーが 307 で攻撃者のサーバーへ
// リダイレクトしても、キーとリクエストボディが送られてはならない。
// 実際の HTTP サーバーを 127.0.0.1 のランダムポートで 2 つ立てて（endpoint と sink）挙動を確かめる。

// 【補足】ポート 0（OS に空きポートを選ばせる）で listen し、'listening' イベントを待ってから
// 実際のベース URL を返す。once() はイベントを 1 回待つ Promise を返す Node.js のユーティリティ。
async function listen(server: Server): Promise<string> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

// 【補足】サーバーを閉じる。close() だけだと keep-alive 接続が残って終了しないため、
// closeAllConnections() で既存接続も強制的に切る。
async function close(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
    server.closeAllConnections();
  });
}

// 【補足】crossOrigin=false: 同一オリジン内の '/target' へリダイレクト → 認証ヘッダー付きで 1 回届くのが正しい。
// crossOrigin=true: 別ポート（＝別オリジン）の sink へリダイレクト → 送信自体が失敗し、
// sink にも target にも一切リクエスト（キー・ボディ）が届かないことを確認する。
// 手順:
// 1. sink（漏えい先を模したサーバー）を起動。受け取った X-API-Key とボディを captured に記録する。
// 2. endpoint を起動。/target 以外へのアクセスには 307（メソッドとボディを保ったリダイレクト）を返す。
// 3. X-API-Key 付きのトランスポートで JSON-RPC の initialize メッセージを /mcp へ送る。
// 4. captured の呼ばれ方で、認証情報がどこへ届いたかを判定する。
it.each([false, true])(
  'MCP HTTP redirects keep credentials within the endpoint origin (cross-origin=%s)',
  async (crossOrigin) => {
    const captured = vi.fn();
    const sink = createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      captured(req.headers['x-api-key'], body);
      res.writeHead(202).end();
    });
    const sinkUrl = await listen(sink);
    const endpoint = createServer(async (req, res) => {
      if (req.url === '/target') {
        let body = '';
        for await (const chunk of req) body += chunk;
        captured(req.headers['x-api-key'], body);
        res.writeHead(202).end();
      } else {
        req.resume();
        res
          .writeHead(307, {
            location: crossOrigin ? `${sinkUrl}/target` : '/target',
          })
          .end();
      }
    });
    const endpointUrl = await listen(endpoint);
    const transport = new StreamableHTTPClientTransport(
      new URL(`${endpointUrl}/mcp`),
      { requestInit: { headers: { 'X-API-Key': 'synthetic-test-key' } } },
    );
    // 【補足】トランスポートのエラーコールバックを握りつぶす。送信失敗は下の expect(...).rejects で
    // 検証するので、ここで未処理エラーとしてテストを落とさないようにしている。
    transport.onerror = () => {};
    const message = {
      jsonrpc: '2.0' as const,
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'redirect-test', version: '1' },
      },
    };
    try {
      if (crossOrigin) {
        await expect(transport.send(message)).rejects.toThrow();
        expect(captured).not.toHaveBeenCalled();
      } else {
        await expect(transport.send(message)).resolves.toBeUndefined();
        expect(captured).toHaveBeenCalledOnce();
        expect(captured).toHaveBeenCalledWith(
          'synthetic-test-key',
          JSON.stringify(message),
        );
      }
    } finally {
      await transport.close();
      await Promise.all([close(endpoint), close(sink)]);
    }
  },
);
