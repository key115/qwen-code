/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter } from 'node:events';
import type { Response } from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ArtifactLibraryStream } from './artifact-library-stream.js';

// 【補足】このファイルの役割: ./artifact-library-stream.ts の ArtifactLibraryStream
// （Express の Response を SSE ストリームとして包み、書き込みを直列化し 15 秒ごとにハートビートを送るクラス）
// の単体テスト。実際の利用元は packages/cli/src/serve/btw-stream.ts の streamBtwSnapshots() など。
// 検証の観点: バックプレッシャー（write() が false を返す状態）中の順序保証とハートビート抑止、
// 切断時の pending 書き込みの reject、リスナーの後始末（リーク防止）。
// vi.useFakeTimers() で setInterval を偽の時計に置き換え、advanceTimersByTimeAsync() で時間を進める。

// 【補足】Express の Response の偽物（モック）を作る。EventEmitter を土台にして
// 'drain' / 'close' などのイベントをテストから emit できるようにし、Object.assign で
// 必要なメソッドを vi.fn() として足す。mockReturnThis() は `res.status(200).set(...)` のような
// メソッドチェーンを成立させるため。write は既定で true（バッファに余裕あり）を返す。
function response() {
  const events = new EventEmitter();
  return Object.assign(events, {
    destroyed: false,
    status: vi.fn().mockReturnThis(),
    set: vi.fn().mockReturnThis(),
    flushHeaders: vi.fn(),
    flush: vi.fn(),
    write: vi.fn((_chunk: string) => true),
    end: vi.fn(),
  });
}

afterEach(() => vi.useRealTimers());

describe('artifact library stream', () => {
  // 【補足】最初の write() だけ false（バックプレッシャー）を返させる。手順:
  //   1. send() を 2 回呼ぶ。1 件目は書かれて 'drain' 待ち、2 件目はチェーン上で待機する。
  //   2. 45 秒進めても書き込みは 1 回だけ（pending > 0 なのでハートビートは送られず、2 件目も追い越さない）。
  //   3. 'drain' を emit すると 2 件目が書かれ、両方の Promise が resolve。順序と SSE 形式
  //      （`event: ...\ndata: {"v":1,...}\n\n`）を確認する。
  //   4. その後 15 秒で初めてハートビート（`: heartbeat` コメント行）が送られる。
  //   5. drain/error の一時リスナーが外れていること、end() 後はハートビートが止まり
  //      close リスナーも解除されていること（合計 3 回の write のまま）を確認する。
  it('serializes backpressured frames and skips queued heartbeats', async () => {
    vi.useFakeTimers();
    const res = response();
    res.write.mockReturnValueOnce(false);
    const stream = new ArtifactLibraryStream(res as unknown as Response);
    const first = stream.send('session', { sessionId: 'one' });
    const second = stream.send('session', { sessionId: 'two' });
    try {
      await vi.advanceTimersByTimeAsync(45_000);
      expect(res.write).toHaveBeenCalledTimes(1);
      res.emit('drain');
      await Promise.all([first, second]);
      expect(res.write.mock.calls.map(([chunk]) => chunk)).toEqual([
        'event: session\ndata: {"v":1,"sessionId":"one"}\n\n',
        'event: session\ndata: {"v":1,"sessionId":"two"}\n\n',
      ]);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(res.write).toHaveBeenLastCalledWith(': heartbeat\n\n');
      expect(res.listenerCount('drain')).toBe(0);
      expect(res.listenerCount('error')).toBe(0);
    } finally {
      stream.end();
    }
    await vi.advanceTimersByTimeAsync(30_000);
    expect(res.write).toHaveBeenCalledTimes(3);
    expect(res.listenerCount('close')).toBe(0);
  });

  // 【補足】write() が常に false を返し、'drain' が来ないままクライアントが切断（'close'）した場合:
  // 待機中の send() が 'Generation SSE connection closed' で reject され、stream.closed が true になり、
  // 以後ハートビートは送られない。end() は res が destroyed なので res.end() を呼ばない
  // （破棄済みソケットへの操作を避ける）。`pending.catch(...)` を先に付けておくのは、
  // 未処理の Promise reject（unhandled rejection）でテストが落ちないようにするため。
  it('rejects pending writes on disconnect and stops heartbeats', async () => {
    vi.useFakeTimers();
    const res = response();
    res.write.mockReturnValue(false);
    const stream = new ArtifactLibraryStream(res as unknown as Response);
    const pending = stream.send('session', { sessionId: 'one' });
    const rejected = pending.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);
    res.destroyed = true;
    res.emit('close');
    expect(await rejected).toMatchObject({
      message: 'Generation SSE connection closed',
    });
    expect(stream.closed).toBe(true);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(res.write).toHaveBeenCalledTimes(1);
    stream.end();
    expect(res.end).not.toHaveBeenCalled();
    expect(res.listenerCount('close')).toBe(0);
  });
});
