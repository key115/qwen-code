/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { JSONRPCMessage } from '@modelcontextprotocol/client';

import { SdkControlClientTransport } from './sdk-control.js';

// 【補足】このファイルの役割: ./sdk-control.ts の SdkControlClientTransport を検証する。
// これは SDK 側プロセスにホストされた MCP サーバーへ、stdout/stdin の制御メッセージ経由で
// JSON-RPC を中継するトランスポート。実際の通信は sendMcpMessage コールバックをモック化して代替する。
// 検証観点: 送信→応答の中継、失敗時のエラー通知、close() 後の振る舞い。
describe('SdkControlClientTransport', () => {
  // 【補足】send() はサーバー名と元のメッセージをそのまま sendMcpMessage に渡し、
  // 戻ってきた応答を onmessage（MCP Client が受信処理に使うコールバック）へ流すこと。
  it('forwards send() through sendMcpMessage and routes the response to onmessage', async () => {
    const reply: JSONRPCMessage = {
      jsonrpc: '2.0',
      id: 1,
      result: { ok: true },
    } as JSONRPCMessage;
    const sendMcpMessage = vi.fn().mockResolvedValue(reply);

    const transport = new SdkControlClientTransport('demo', sendMcpMessage);
    await transport.start();

    const onmessage = vi.fn();
    transport.onmessage = onmessage;

    const outbound: JSONRPCMessage = {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
    } as JSONRPCMessage;
    await transport.send(outbound);

    expect(sendMcpMessage).toHaveBeenCalledWith('demo', outbound);
    expect(onmessage).toHaveBeenCalledWith(reply);
  });

  // 【補足】SDK 側との通信が失敗したら、send() の Promise を同じエラーで reject し、
  // onerror でも通知する（MCP Client が接続異常を検知できるようにするため）。
  it('rejects send() and notifies onerror when sendMcpMessage fails', async () => {
    const failure = new Error('SDK unavailable');
    const sendMcpMessage = vi.fn().mockRejectedValue(failure);

    const transport = new SdkControlClientTransport('demo', sendMcpMessage);
    const onerror = vi.fn();
    transport.onerror = onerror;

    await expect(
      transport.send({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
      } as JSONRPCMessage),
    ).rejects.toBe(failure);
    expect(onerror).toHaveBeenCalledWith(failure);
  });

  // 【補足】close() を 2 回呼んでも onclose は 1 回だけ（冪等）。閉じた後の send() は
  // 例外になり、SDK 側へ何も送られないこと。
  it('close() invokes onclose exactly once and blocks subsequent sends', async () => {
    const sendMcpMessage = vi.fn();
    const transport = new SdkControlClientTransport('demo', sendMcpMessage);
    const onclose = vi.fn();
    transport.onclose = onclose;

    await transport.close();
    await transport.close();
    expect(onclose).toHaveBeenCalledTimes(1);

    await expect(
      transport.send({
        jsonrpc: '2.0',
        id: 1,
        method: 'ping',
      } as JSONRPCMessage),
    ).rejects.toThrow('SdkControlClientTransport is closed');
    expect(sendMcpMessage).not.toHaveBeenCalled();
  });
});
