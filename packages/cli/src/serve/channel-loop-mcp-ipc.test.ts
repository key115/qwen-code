/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  ChannelLoopMcpWorkerHost,
  isChannelLoopMcpControlMessage,
  isChannelLoopMcpRequestMessage,
  isChannelLoopMcpResultMessage,
  type ChannelLoopMcpIpcSend,
} from './channel-loop-mcp-ipc.js';

// 【補足】このファイルの役割: ./channel-loop-mcp-ipc.ts のテスト。
// チャネルワーカー（子プロセス ../commands/channel/daemon-worker.ts）は、セッションごとに
// 「チャネルループ MCP」ハンドラを持ち、親デーモン（./channel-worker-supervisor.ts）から Node.js の IPC で
// JSON-RPC（MCP の要求）を受け取って応答する。ワーカー側の窓口 ChannelLoopMcpWorkerHost と、
// IPC メッセージを検証する型ガード（is...Message）が正しく動くかを確認する。
// 実際の IPC（process.send）は使わず、send 関数を差し替えて送信内容を配列 `sent` に溜め、
// 親からの返信は host.handleMessage() を直接呼んで模擬する。

// 【補足】非同期ハンドラの完了を待つためのヘルパー。await Promise.resolve() を繰り返すと、
// 溜まっているマイクロタスク（Promise の then 処理）が順に実行される。Java のスレッドとは違い、
// JS は単一スレッドのイベントループなので、こうして「処理を一巡させる」ことで結果を観測できる。
async function drainMicrotasks(): Promise<void> {
  for (let index = 0; index < 10; index += 1) {
    await Promise.resolve();
  }
}

describe('ChannelLoopMcpWorkerHost', () => {
  // 【補足】競合状態（race condition）の検証。register() は親へ register 制御メッセージを送り、親の
  // control_result（承認）を待つ。しかし親は承認を返す前に、そのセッション宛ての MCP 要求を送ってくる可能性がある。
  // このテストでは send の中で「承認より先に tools/list 要求を届ける」順序を再現し、
  // ハンドラが承認前から有効で、要求が取りこぼされず処理・応答されることを確認する。
  // （ローカル登録を先に済ませてから親に通知する実装順序に依存している）
  it('installs the exact-session handler before registration is acknowledged', async () => {
    const sent: unknown[] = [];
    const handler = vi.fn(async (message: Record<string, unknown>) => ({
      jsonrpc: '2.0',
      id: message['id'],
      result: { tools: [] },
    }));
    const send: ChannelLoopMcpIpcSend = (message) => {
      sent.push(message);
      if (isChannelLoopMcpControlMessage(message)) {
        expect(
          host.handleMessage({
            type: 'channel_loop_mcp_message',
            id: 'request-1',
            sessionId: message.sessionId,
            payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
          }),
        ).toBe(true);
        host.handleMessage({
          type: 'channel_loop_mcp_control_result',
          id: message.id,
          ok: true,
        });
      }
      return true;
    };
    const host = new ChannelLoopMcpWorkerHost(send);

    await host.register('session-1', handler);
    await drainMicrotasks();

    expect(handler).toHaveBeenCalledWith({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
    });
    expect(sent).toContainEqual({
      type: 'channel_loop_mcp_result',
      id: 'request-1',
      ok: true,
      payload: { jsonrpc: '2.0', id: 1, result: { tools: [] } },
    });
  });

  // 【補足】登録されていないセッション（別セッション session-2）宛ての要求は、他セッションのハンドラに
  // 流さず、ok: false のエラー結果で返す。handleMessage の戻り値 true は「このプロトコルのメッセージとして
  // 受理した」という意味で、処理の成否ではない。
  it('rejects a request for a sibling session', async () => {
    const sent: unknown[] = [];
    const host = new ChannelLoopMcpWorkerHost((message) => {
      sent.push(message);
      return true;
    });

    expect(
      host.handleMessage({
        type: 'channel_loop_mcp_message',
        id: 'request-2',
        sessionId: 'session-2',
        payload: { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      }),
    ).toBe(true);
    await drainMicrotasks();

    expect(sent).toContainEqual({
      type: 'channel_loop_mcp_result',
      id: 'request-2',
      ok: false,
      error: 'No channel loop MCP handler for this session.',
    });
  });

  // 【補足】ハンドラが空メッセージの Error を投げても、空文字のままでなく既定のエラー文に置き換えて返す。
  // 空の error は結果メッセージの型ガード（isChannelLoopMcpResultMessage。空文字を不正とする）で弾かれるため、
  // 最後に型ガードを通ることも確認している。【推測】弾かれると親側は応答を受け取れずタイムアウトまで待たされる。
  it('returns a valid bounded error when a handler throws an empty error', async () => {
    const sent: unknown[] = [];
    const host = new ChannelLoopMcpWorkerHost((message) => {
      sent.push(message);
      if (isChannelLoopMcpControlMessage(message)) {
        host.handleMessage({
          type: 'channel_loop_mcp_control_result',
          id: message.id,
          ok: true,
        });
      }
      return true;
    });
    await host.register('session-1', async () => {
      throw new Error('');
    });

    host.handleMessage({
      type: 'channel_loop_mcp_message',
      id: 'request-empty-error',
      sessionId: 'session-1',
      payload: { jsonrpc: '2.0', id: 3, method: 'tools/call' },
    });
    await drainMicrotasks();

    const result = sent.find(
      (message) =>
        (message as { type?: string }).type === 'channel_loop_mcp_result',
    );
    expect(result).toEqual({
      type: 'channel_loop_mcp_result',
      id: 'request-empty-error',
      ok: false,
      error: 'Channel loop MCP request failed.',
    });
    expect(isChannelLoopMcpResultMessage(result)).toBe(true);
  });
});

// 【補足】IPC メッセージの型ガードの検証。IPC は別プロセスからの入力なので、形の正しいメッセージは受け入れ、
// 空の sessionId のような不正値は拒否することを確認する。
describe('channel loop MCP IPC validation', () => {
  it('accepts bounded messages and rejects malformed payloads', () => {
    expect(
      isChannelLoopMcpRequestMessage({
        type: 'channel_loop_mcp_message',
        id: 'request',
        sessionId: 'session',
        payload: { jsonrpc: '2.0', method: 'ping' },
      }),
    ).toBe(true);
    expect(
      isChannelLoopMcpRequestMessage({
        type: 'channel_loop_mcp_message',
        id: 'request',
        sessionId: '',
        payload: { jsonrpc: '2.0' },
      }),
    ).toBe(false);
    expect(
      isChannelLoopMcpResultMessage({
        type: 'channel_loop_mcp_result',
        id: 'request',
        ok: true,
        payload: { jsonrpc: '2.0', id: 1, result: {} },
      }),
    ).toBe(true);
  });
});
