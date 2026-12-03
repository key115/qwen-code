/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import type { WebSocket } from 'ws';
import { safeWsSend } from './safe-ws-send.js';

// 【補足】このファイルの役割: safe-ws-send.ts の safeWsSend()（WebSocket が開いているときだけ送信し、
// 例外を決して外に投げないヘルパー）の単体テスト。safeWsSend は index.ts のクライアント MCP 応答や
// cdp-tunnel/cdp-ws.ts の CDP フレーム転送で、非同期処理の後に送信するときに使われる。
// 切断済みソケットへの send() が例外を投げ、それが捕捉されずにデーモン全体が落ちる事故を防ぐのが目的。
// WebSocket の readyState: 0=CONNECTING, 1=OPEN, 2=CLOSING, 3=CLOSED。

// Minimal WebSocket stand-in: just the readyState + send() the guard touches,
// plus the per-instance OPEN constant it compares against.
// 最小限の WebSocket の代役: ガードが参照する readyState と send()、
// そして比較に使うインスタンス単位の OPEN 定数だけを持つ。
// 【補足】`as unknown as WebSocket` は二段キャストで、本物の型とは形が違うオブジェクトを
// 強制的に WebSocket 型として扱う（Java の無検査キャストに近い。テスト用モックでよく使う）。
function fakeWs(readyState: number) {
  const send = vi.fn();
  return {
    ws: { readyState, OPEN: 1, send } as unknown as WebSocket,
    send,
  };
}

// 【補足】各テストの検証内容:
//   - OPEN なら普通に送信される（ガードが正常系を妨げない）。
//   - OPEN でも send() 自体が例外を投げた場合（書き込み失敗）に、例外が外へ漏れない。
//   - CLOSING / CLOSED のときは send() を呼ばずに黙って捨てる（例外も出さない）。
// 第 3 引数の 'CDP' は、捨てたフレームの出どころを示すログ用ラベル（QWEN_SERVE_DEBUG 時のみ出力）。
describe('safeWsSend', () => {
  it('sends when the socket is OPEN', () => {
    const { ws, send } = fakeWs(1); // OPEN
    safeWsSend(ws, 'hello');
    expect(send).toHaveBeenCalledWith('hello');
  });

  it('does not throw when OPEN send fails', () => {
    const { ws, send } = fakeWs(1); // OPEN
    send.mockImplementationOnce(() => {
      throw new Error('socket write failed');
    });
    expect(() => safeWsSend(ws, 'hello', 'CDP')).not.toThrow();
  });

  it('drops (no send, no throw) when the socket is CLOSING', () => {
    const { ws, send } = fakeWs(2); // CLOSING （切断処理の途中）
    expect(() => safeWsSend(ws, 'late', 'CDP')).not.toThrow();
    expect(send).not.toHaveBeenCalled();
  });

  it('drops (no send, no throw) when the socket is CLOSED', () => {
    const { ws, send } = fakeWs(3); // CLOSED （切断済み）
    expect(() => safeWsSend(ws, 'late')).not.toThrow();
    expect(send).not.toHaveBeenCalled();
  });
});
