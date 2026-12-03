/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: SdkControlClientTransport（sdk-control-client-transport.ts）の
// キャンセル時の挙動を検証する受け入れテスト。このトランスポートは、SDK モードで MCP サーバーへの
// JSON-RPC メッセージを「コントロールプレーン（SDK 側との control_request/control_response）」経由で
// 送るためのもの。本物の MCP SDK の Client を使い、トランスポートだけを差し込んで検証する。
// 検証したいこと: ツール呼び出しを AbortSignal でキャンセルした後、遅れて届いた応答
// （キャンセル済みエラー応答、またはコントロールプレーン側のタイムアウト例外）が
// Client を壊さず、次の listTools() がそのまま使えること。
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { describe, expect, it, vi } from 'vitest';
import { SdkControlClientTransport } from './sdk-control-client-transport.js';

describe('SdkControlClientTransport cancellation', () => {
  it.each(['response', 'error'] as const)(
    'keeps the MCP client usable after a cancelled call finishes with %s',
    async (completion) => {
      // 【補足】finishCall: 保留中の tools/call を後から完了させる関数（キャンセル通知を受けたら呼ぶ）。
      // started / callStarted: tools/call がトランスポートに到達したことをテスト側が待つための Promise。
      let finishCall: (() => void) | undefined;
      let started: (() => void) | undefined;
      const callStarted = new Promise<void>((resolve) => {
        started = resolve;
      });
      const transport = new SdkControlClientTransport({
        serverName: 'desktop-node-repl',
        // 【補足】偽のコントロールプレーン。メッセージ種別ごとに次のように振る舞う:
        //   1. tools/call → すぐには返さず保留する。completion に応じて
        //      'error' なら例外で reject、'response' なら「Request cancelled」の JSON-RPC エラー応答で resolve。
        //   2. notifications/cancelled → 保留中の tools/call を完了させる（＝キャンセル後に遅れて応答が届く状況を再現）。
        //   3. それ以外のリクエスト（initialize, tools/list）→ 正常な結果を返す。
        //   4. 通知（id なし）→ コントロールプレーンの受領確認（ack）としてダミー応答を返す。
        sendMcpMessage: async (_server, message): Promise<JSONRPCMessage> => {
          if (
            'method' in message &&
            message.method === 'tools/call' &&
            'id' in message
          ) {
            return new Promise((resolve, reject) => {
              finishCall = () =>
                completion === 'error'
                  ? reject(new Error('late control-plane timeout'))
                  : resolve({
                      jsonrpc: '2.0',
                      id: message.id,
                      error: { code: -32800, message: 'Request cancelled' },
                    });
              started?.();
            });
          }
          if (
            'method' in message &&
            message.method === 'notifications/cancelled'
          )
            finishCall?.();
          if ('id' in message && 'method' in message) {
            return {
              jsonrpc: '2.0',
              id: message.id,
              result:
                message.method === 'initialize'
                  ? {
                      protocolVersion: '2025-06-18',
                      capabilities: { tools: {} },
                      serverInfo: { name: 'desktop', version: '1' },
                    }
                  : { tools: [] },
            };
          }
          return { jsonrpc: '2.0', id: 0, result: {} };
        },
      });
      const client = new Client({ name: 'acceptance', version: '1' });
      // 【補足】onerror が呼ばれたら、トランスポートが遅延応答や ack を不正なメッセージとして
      // Client に流してしまったことを意味する。最後に呼ばれていないことを確認する。
      const onerror = vi.fn();
      client.onerror = onerror;
      try {
        await client.connect(transport);
        const controller = new AbortController();
        const call = client.callTool(
          { name: 'node_repl', arguments: {} },
          undefined,
          { signal: controller.signal },
        );
        // 【補足】手順: 呼び出し開始を待つ → abort() でキャンセル → call は Error で reject される
        // → その後の listTools() が正常に返る（Client が使える状態のまま）ことを確認する。
        // call.catch(...) を先に付けておくのは、未処理の Promise 拒否（unhandled rejection）を防ぐため。
        const cancelled = call.catch((error: unknown) => error);
        await callStarted;
        controller.abort();
        expect(await cancelled).toBeInstanceOf(Error);
        expect(await client.listTools()).toEqual({ tools: [] });
        expect(onerror).not.toHaveBeenCalled();
      } finally {
        await client.close();
      }
    },
  );
});
