/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Response } from 'express';
import { SseStream } from './sse-stream.js';

// 【補足】このファイルの役割: sse-stream.ts の SseStream（ACP-over-HTTP の SSE 版ストリーム）の単体テスト。
// SSE（Server-Sent Events）は HTTP レスポンスを開きっぱなしにし、`data: ...\n\n` 形式のテキストを
// 書き足していくことでサーバーからクライアントへ連続でイベントを送る仕組み。SseStream は
// connection-registry.ts からセッションイベントや JSON-RPC 応答を送るのに使われる（WS 版は ws-stream.ts）。
// 主な検証観点:
//   1. フレーム形式（`retry:`、`id:`、`data:` 行）が正しいこと
//   2. close の冪等性、切断・エラー時の自動クローズと onClose 通知
//   3. ハートビート（無通信切断を防ぐ定期送信）
//   4. バックプレッシャー（書き込みバッファ満杯時に 'drain' を待つ）
//   5. 配送結果（DeliveryResult）: 'delivered' / 'failed' / 'closed' / 'outcome_unknown' の判定
// 5 の結果は、pre-attach バッファのフレームを再送すべきか破棄すべきかの判断に使われるため、細かく検証している。

// 【補足】res.write の第 2 引数に渡されるコールバックの型。Node.js では書き込みが OS に渡ったとき
// （または失敗したとき）に呼ばれる。err があれば書き込み失敗。
type WriteCallback = (err?: Error | null) => void;

/**
 * Minimal Express `Response` mock: an EventEmitter with the `write`/`end`/
 * header surface `SseStream` touches. `writeBehavior` lets a test force
 * `res.write` to return false (backpressure) or throw (socket error).
 *
 * 日本語
 * Express の `Response` の最小限のモック: `SseStream` が触る `write`/`end`/ヘッダー系の
 * メソッドを持った EventEmitter。`writeBehavior` を渡すと、テストから `res.write` に
 * false を返させたり（バックプレッシャー）、例外を投げさせたり（ソケットエラー）できる。
 * 【補足】writeCallbacks を渡すと、write のコールバックをすぐには呼ばずにその配列へ溜める。
 * テスト側が任意のタイミングで `callbacks.shift()?.()` と呼ぶことで、
 * 「書き込み完了通知がまだ来ていない」状態を作り出せる。渡さなければ queueMicrotask で
 * 即座に（現在の同期処理の直後に）成功扱いでコールバックする。
 * chunks には書き込まれた文字列がすべて記録され、送信内容の検証に使う。
 */
function mockRes(
  writeBehavior?: () => boolean,
  writeCallbacks?: WriteCallback[],
) {
  const ee = new EventEmitter() as unknown as Response & {
    chunks: string[];
    ended: boolean;
  };
  const m = ee as unknown as {
    chunks: string[];
    ended: boolean;
    writableEnded: boolean;
    status: () => unknown;
    setHeader: () => void;
    flushHeaders: () => void;
    write: (c: string, callback?: WriteCallback) => boolean;
    end: () => void;
    req: EventEmitter;
  };
  m.chunks = [];
  m.ended = false;
  m.writableEnded = false;
  m.status = () => ee;
  m.setHeader = () => {};
  m.flushHeaders = () => {};
  m.req = new EventEmitter();
  m.write = (chunk: string, callback?: WriteCallback) => {
    m.chunks.push(chunk);
    if (callback) {
      if (writeCallbacks) writeCallbacks.push(callback);
      else queueMicrotask(callback);
    }
    return writeBehavior ? writeBehavior() : true;
  };
  m.end = () => {
    m.ended = true;
    m.writableEnded = true;
    ee.emit('finish');
  };
  return ee as unknown as Response & { chunks: string[]; ended: boolean };
}

describe('SseStream', () => {
  // 【補足】ハートビートのテストで偽タイマー（vi.useFakeTimers）を使うため、毎回本物のタイマーに戻す。
  afterEach(() => vi.useRealTimers());

  // 【補足】open() で `retry: 3000`（切断時に EventSource が 3 秒後に再接続するよう指示する SSE の行）が
  // 書かれ、send() で JSON を 1 行にシリアライズした `data: ...\n\n` フレームが書かれることを確認する。
  // 末尾の空行（\n\n）が SSE における 1 イベントの区切り。
  it('open() writes the retry hint; send() writes a data: frame', async () => {
    const res = mockRes();
    const s = new SseStream(res);
    s.open();
    await s.send({ jsonrpc: '2.0', id: 1, result: { ok: true } });
    const joined = (res as unknown as { chunks: string[] }).chunks.join('');
    expect(joined).toContain('retry: 3000');
    expect(joined).toContain(
      'data: {"jsonrpc":"2.0","id":1,"result":{"ok":true}}\n\n',
    );
  });

  // 【補足】イベント番号 id を渡すと `data:` の前に `id: 7` 行が付くことを確認する。
  // SSE ではクライアントが再接続時に最後に受け取った id を Last-Event-ID ヘッダーで送ってくるので、
  // サーバーはそこから再開（resume）できる。この id がその「再開カーソル」になる。
  it('send(message, id) prepends an `id:` line before `data:` (resume cursor)', async () => {
    const res = mockRes();
    const s = new SseStream(res);
    s.open();
    await s.send({ jsonrpc: '2.0', method: 'session/update', params: {} }, 7);
    const joined = (res as unknown as { chunks: string[] }).chunks.join('');
    expect(joined).toContain(
      'id: 7\ndata: {"jsonrpc":"2.0","method":"session/update","params":{}}\n\n',
    );
  });

  // 【補足】id を渡さない場合（JSON-RPC 応答など、再送対象のイベント列に属さないフレーム）は
  // `id:` 行を出さないことを確認する。出してしまうとクライアントの再開カーソルが不正な値に上書きされる。
  // 正規表現 `/(^|\n)id: /` は「先頭または改行の直後にある `id: `」＝ id 行の有無を調べている。
  it('send(message) without an id omits the `id:` line (synthetic/response frames)', async () => {
    const res = mockRes();
    const s = new SseStream(res);
    s.open();
    await s.send({ jsonrpc: '2.0', id: 1, result: {} });
    const joined = (res as unknown as { chunks: string[] }).chunks.join('');
    expect(joined).toContain('data: {"jsonrpc":"2.0","id":1,"result":{}}\n\n');
    expect(joined).not.toMatch(/(^|\n)id: /);
  });

  // 【補足】JavaScript では 0 が falsy（if 文で偽扱い）なので、`if (id)` と書くと id 0 が
  // 「指定なし」と誤判定される。実装が `id !== undefined` で判定していることをこのテストで固定している。
  it('send(message, 0) emits `id: 0` (id 0 is a real cursor, not "absent")', async () => {
    const res = mockRes();
    const s = new SseStream(res);
    s.open();
    await s.send({ ping: true }, 0);
    const joined = (res as unknown as { chunks: string[] }).chunks.join('');
    expect(joined).toContain('id: 0\ndata: {"ping":true}\n\n');
  });

  // 【補足】close() で HTTP レスポンスが終了（res.end）し、2 回目の close() は何もせず例外も出さないこと（冪等性）。
  // close は明示的な終了・切断イベント・書き込み失敗など複数の経路から呼ばれ得るため。
  it('close() ends the response once and is idempotent', () => {
    const res = mockRes();
    const s = new SseStream(res);
    s.open();
    s.close();
    expect((res as unknown as { ended: boolean }).ended).toBe(true);
    expect(s.isClosed).toBe(true);
    s.close(); // no throw on double close （二重 close でも例外を投げない）
  });

  // 【補足】コンストラクター第 2 引数の onClose（クローズ通知コールバック）が例外を投げても、
  // close() はその例外を握りつぶして（ログだけ出して）正常に閉じ終わることを確認する。
  // close() はソケットのイベントハンドラー内から呼ばれ得るので、例外が漏れるとプロセスが落ちる恐れがある。
  it('close() swallows a throwing onClose callback', () => {
    const res = mockRes();
    const s = new SseStream(res, () => {
      throw new Error('onClose boom');
    });
    s.open();
    expect(() => s.close()).not.toThrow();
    expect(s.isClosed).toBe(true);
  });

  // 【補足】res.write が例外（EPIPE: 相手が切断済みのパイプへの書き込み）を投げたら、ストリームが閉じられ
  // onClose が呼ばれることを確認する。書き込みは内部の Promise チェーンで直列に処理されるため、
  // 10ms 待ってから非同期のクローズ処理が終わったことを検証している。
  it('a write failure closes the stream and fires onClose', async () => {
    let closed = false;
    const res = mockRes(() => {
      throw new Error('EPIPE');
    });
    const s = new SseStream(res, () => {
      closed = true;
    });
    s.open(); // retry write throws → chain catch closes （`retry:` の書き込みが例外 → 書き込みチェーンの catch がストリームを閉じる）
    await new Promise((r) => setTimeout(r, 10));
    expect(s.isClosed).toBe(true);
    expect(closed).toBe(true);
  });

  // 【補足】open() 後、15 秒ごとにハートビートが発火し、コンストラクター第 3 引数の onHeartbeat が
  // 呼ばれることを確認する。ハートビートはプロキシ等による無通信タイムアウト切断を防ぐためのもの。
  // vi.useFakeTimers() で setInterval を偽物に差し替え、advanceTimersByTime で時間を即座に進めている
  // （実際に 30 秒待たずに済む）。最後に close() でタイマーを止める。
  it('heartbeat fires onHeartbeat on the interval', () => {
    vi.useFakeTimers();
    let beats = 0;
    const res = mockRes();
    const s = new SseStream(res, undefined, () => {
      beats++;
    });
    s.open();
    vi.advanceTimersByTime(15_000);
    expect(beats).toBe(1);
    vi.advanceTimersByTime(15_000);
    expect(beats).toBe(2);
    s.close();
  });

  // 【補足】クライアントが接続を切った（リクエスト側 req の 'close' イベント）ら、ストリームが自動で
  // 閉じて onClose が呼ばれることを確認する。これが無いと切断済みの接続にイベントを書き続け、
  // 接続登録（connection-registry.ts）側も後始末されないまま残ってしまう。
  it('a req "close" event auto-closes the stream and fires onClose', () => {
    let closed = false;
    const res = mockRes();
    const s = new SseStream(res, () => {
      closed = true;
    });
    s.open();
    (res as unknown as { req: EventEmitter }).req.emit('close');
    expect(s.isClosed).toBe(true);
    expect(closed).toBe(true);
  });

  // 【補足】レスポンス側 res の 'error' イベント（ECONNRESET: 相手側からの接続リセット）でも自動クローズすること。
  it('a res "error" event auto-closes the stream', () => {
    const res = mockRes();
    const s = new SseStream(res);
    s.open();
    (res as unknown as EventEmitter).emit('error', new Error('ECONNRESET'));
    expect(s.isClosed).toBe(true);
  });

  // 【補足】バックプレッシャーの検証。Node.js の res.write は内部バッファが一杯になると false を返し、
  // 書き込み側は 'drain' イベント（バッファが空いた通知）まで待つのが作法。
  // 手順:
  //   1. backpressured=true の間 write は false を返す
  //   2. send() の Promise は 10ms 待っても未決着（drain 待ち）であることを確認
  //   3. 'drain' を発火させると Promise が完了することを確認
  // これを守らないと、遅いクライアントに対してメモリ上に無制限にデータが溜まってしまう。
  it('doWrite resolves after drain when write() returns false (backpressure)', async () => {
    let backpressured = true;
    const res = mockRes(() => !backpressured); // false first → drain needed （最初は false を返す → drain 待ちが必要）
    const s = new SseStream(res);
    s.open();
    const p = s.send({ id: 2 });
    let settled = false;
    void p.then(() => (settled = true));
    await new Promise((r) => setTimeout(r, 10));
    expect(settled).toBe(false); // still awaiting drain （まだ drain 待ち）
    backpressured = false;
    (res as unknown as EventEmitter).emit('drain');
    await p;
    expect(settled).toBe(true);
  });

  // 【補足】sendSerialized() は 1 フレームを `data: ` → ペイロード → `\n\n` の 3 回に分けて書く。
  // その 3 回すべての write コールバック（書き込み完了通知）が来るまで 'delivered' を返さないことを確認する。
  // ループで「コールバックが 1 個溜まるのを待つ → まだ未決着を確認 → 1 個呼ぶ」を 3 回繰り返す。
  // vi.waitFor は条件が満たされるまで短い間隔で再試行するヘルパー（非同期処理の進行待ち）。
  // 'delivered' は「ローカルのソケットへ渡し終えた」という意味で、相手が受信したことまでは保証しない。
  it('waits for every write callback before reporting local delivery', async () => {
    const callbacks: WriteCallback[] = [];
    const res = mockRes(undefined, callbacks);
    const s = new SseStream(res);
    const delivery = s.sendSerialized(Buffer.from('{"ok":true}'));
    let settled = false;
    void delivery.then(() => {
      settled = true;
    });

    for (let i = 0; i < 3; i++) {
      await vi.waitFor(() => expect(callbacks).toHaveLength(1));
      expect(settled).toBe(false);
      callbacks.shift()?.();
    }

    await expect(delivery).resolves.toBe('delivered');
    expect(settled).toBe(true);
  });

  // 【補足】write コールバックがエラー付きで呼ばれたら、配送結果は 'failed' になり、
  // ストリームも閉じられることを確認する（壊れた接続を使い続けない）。
  it('reports a write callback error as failed delivery', async () => {
    const callbacks: WriteCallback[] = [];
    const res = mockRes(undefined, callbacks);
    const s = new SseStream(res);
    const delivery = s.sendSerialized(Buffer.from('{"ok":true}'));

    await vi.waitFor(() => expect(callbacks).toHaveLength(1));
    callbacks.shift()?.(new Error('EPIPE'));

    await expect(delivery).resolves.toBe('failed');
    await vi.waitFor(() => expect(s.isClosed).toBe(true));
  });

  // 【補足】write が「コールバックをその場で（同期的に）エラー付きで呼び、さらに false を返す」という
  // 厳しいケースでも、'failed' で決着し、'drain' リスナーが残らないことを確認する。
  // リスナーが残るとイベントエミッターにハンドラーが溜まり続け、メモリリークや
  // MaxListenersExceededWarning の原因になる。listenerCount('drain') が 0 であることで後始末を検証。
  it('does not retain drain listeners after a synchronous callback error', async () => {
    const res = mockRes(() => false);
    const writable = res as unknown as {
      write: (chunk: string | Buffer, callback?: WriteCallback) => boolean;
    };
    writable.write = (_chunk, callback) => {
      callback?.(new Error('EPIPE'));
      return false;
    };
    const s = new SseStream(res);

    await expect(s.sendSerialized(Buffer.from('{"ok":true}'))).resolves.toBe(
      'failed',
    );
    expect((res as unknown as EventEmitter).listenerCount('drain')).toBe(0);
  });

  // 【補足】書き込み中（最初の `data: ` の完了通知待ち）に close() されたら、完了通知を待たずに
  // 配送結果が 'closed' で決着することを確認する。close() 後にコールバックが遅れて来ても問題が無いことも見ている。
  // これが無いと、閉じた接続の完了通知を永遠に待ち続け、後続の書き込みキューが詰まる。
  it('settles an active write as closed before its callback arrives', async () => {
    const callbacks: WriteCallback[] = [];
    const res = mockRes(undefined, callbacks);
    const s = new SseStream(res);
    const delivery = s.sendSerialized(Buffer.from('{"ok":true}'));

    await vi.waitFor(() => expect(callbacks).toHaveLength(1));
    s.close();
    await expect(delivery).resolves.toBe('closed');

    callbacks.shift()?.();
    expect(s.isClosed).toBe(true);
  });

  // 【補足】`data: ` とペイロードの書き込みが完了し、最後の `\n\n` も write に渡された（フレーム全体が
  // ソケットに受け付けられた）後、完了通知の前に接続が閉じた場合は 'outcome_unknown'（届いたかどうか不明）に
  // なることを確認する。フレームが完全に送り出された可能性があるため、「未送信」とは断定できない。
  // 呼び出し側はこの区別を使って、重複送信の危険がある再送を避けるなどの判断をする。
  it('reports an accepted complete frame as outcome unknown on close', async () => {
    const callbacks: WriteCallback[] = [];
    const res = mockRes(undefined, callbacks);
    const s = new SseStream(res);
    const delivery = s.sendSerialized(Buffer.from('{"ok":true}'));

    for (let index = 0; index < 2; index++) {
      await vi.waitFor(() => expect(callbacks).toHaveLength(1));
      callbacks.shift()?.();
    }
    await vi.waitFor(() => expect(callbacks).toHaveLength(1));
    expect((res as unknown as { chunks: string[] }).chunks.join('')).toBe(
      'data: {"ok":true}\n\n',
    );

    (res as unknown as EventEmitter).emit('close');
    await expect(delivery).resolves.toBe('outcome_unknown');
    callbacks.shift()?.();
  });

  // 【補足】上と対になるケース。最初の `data: ` しか書いていない（フレームが途中まで）段階で接続が閉じたら、
  // クライアントは完全なイベントとして受け取れないので、'closed'（確実に未配送）と報告することを確認する。
  it('reports an incomplete accepted frame as closed', async () => {
    const callbacks: WriteCallback[] = [];
    const res = mockRes(undefined, callbacks);
    const s = new SseStream(res);
    const delivery = s.sendSerialized(Buffer.from('{"ok":true}'));

    await vi.waitFor(() => expect(callbacks).toHaveLength(1));
    (res as unknown as EventEmitter).emit('close');

    await expect(delivery).resolves.toBe('closed');
    callbacks.shift()?.();
  });
});
