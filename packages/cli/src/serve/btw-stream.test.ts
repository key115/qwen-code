/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: btw-stream.ts の BtwStreamRequests（「btw」サイド質問の回答を
// SSE で配信するためのリクエスト管理）の単体テスト。
// - 本物の ACP 子プロセスは使わず、AcpSessionBridge.generateSessionBtwStream を vi.fn() で偽装し、
//   GenerationStreamQueue（イベントを溜める非同期キュー）にテストから直接イベントを push する。
// - 主な検証観点: 再接続（resume）で同じ生成を共有すること、ID の衝突・期限切れの拒否、
//   キャンセル、同時 32 件の上限、終了後 60 秒の保持、5 分のタイムアウト、1MiB の回答サイズ上限。
// - 本体は packages/cli/src/serve/routes/session.ts の `POST /session/:id/btw/stream` から使われる。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GenerationStreamQueue } from '@qwen-code/acp-bridge';
import type { BridgeGenerationStreamEvent } from '@qwen-code/acp-bridge';
import type { AcpSessionBridge } from './acp-session-bridge.js';
import { BtwStreamError, BtwStreamRequests } from './btw-stream.js';

// 【補足】テスト用の部品一式を作るファクトリ関数。
// - generateSessionBtwStream: 呼ばれるたびに新しいキューを作って queues に記録し、
//   AbortSignal が中断されたらキューを閉じる（本物のブリッジの振る舞いを模倣）。
// - generationSignal: 最初の生成に渡された中断シグナル。`??=` は「未設定（null/undefined）のときだけ代入」。
// - open(resume, question): 固定の session/client/request ID でリクエストを開く（resume=true は再接続）。
// - push: 最初の生成のキューにイベント（delta=差分テキスト, done=完了, reset=やり直し）を流し込む。
function fixture() {
  const queues: Array<GenerationStreamQueue<BridgeGenerationStreamEvent>> = [];
  let generationSignal: AbortSignal | undefined;
  const generateSessionBtwStream = vi.fn(
    (_session: string, _question: string, signal: AbortSignal) => {
      generationSignal ??= signal;
      const queue = new GenerationStreamQueue<BridgeGenerationStreamEvent>(8);
      queues.push(queue);
      signal.addEventListener('abort', () => queue.close(), { once: true });
      return queue;
    },
  );
  const bridge = { generateSessionBtwStream } as unknown as AcpSessionBridge;
  const requests = new BtwStreamRequests();
  const open = (resume = false, question = 'Why?') =>
    requests.open(bridge, 'session', 'client', 'request', question, resume);
  const push = (event: BridgeGenerationStreamEvent) => queues[0]!.push(event);
  return {
    requests,
    bridge,
    open,
    push,
    generateSessionBtwStream,
    signal: () => generationSignal,
  };
}

// 【補足】偽タイマー（vi.useFakeTimers）を使ったテストの後に実タイマーへ戻す。
afterEach(() => vi.useRealTimers());

// 【補足】回答スナップショット（その時点の回答全文）の配信・再接続・終了処理の検証。
describe('BTW answer snapshots', () => {
  // 【補足】購読中の接続を切っても生成自体は止まらず（signal は aborted にならない）、
  // resume で再接続すると最新の全文 'Hello world' が得られることを確認する。
  // モデル呼び出しが 1 回だけで、同じ ID の再 open は同じリクエストオブジェクトを返す（重複生成しない）。
  it('reconnects to the latest answer without duplicating model calls or text', async () => {
    const f = fixture();
    const request = f.open();
    const connection = new AbortController();
    const stream = request.subscribe(connection.signal);
    expect((await stream.next()).value).toMatchObject({
      type: 'answer',
      answer: '',
    });
    f.push({ type: 'delta', requestId: 'upstream', seq: 0, text: 'Hello' });
    expect((await stream.next()).value).toMatchObject({ answer: 'Hello' });
    connection.abort();
    await stream.return(undefined);
    expect(f.signal()?.aborted).toBe(false);

    f.push({ type: 'delta', requestId: 'upstream', seq: 1, text: ' world' });
    f.push({
      type: 'done',
      requestId: 'upstream',
      model: 'main',
      modelSource: 'main',
    });
    const resumed = f.open(true).subscribe(new AbortController().signal);
    const snapshots = [];
    for await (const snapshot of resumed) snapshots.push(snapshot);
    expect(snapshots.at(-1)).toEqual({
      type: 'done',
      requestId: 'request',
      answer: 'Hello world',
    });
    expect(f.generateSessionBtwStream).toHaveBeenCalledTimes(1);
    expect(f.open()).toBe(request);
  });

  // 【補足】存在しない ID への resume は 'expired'、同じ ID で別の質問を送ると 'different question' で
  // 拒否され、いずれもモデル呼び出しを新たに起こさないことを確認。
  it('rejects conflicts and missing resumes without starting model work', () => {
    const f = fixture();
    expect(() => f.open(true)).toThrow('expired');
    expect(f.generateSessionBtwStream).not.toHaveBeenCalled();
    f.open();
    expect(() => f.open(true, 'Another question')).toThrow(
      'different question',
    );
    expect(f.generateSessionBtwStream).toHaveBeenCalledTimes(1);
    f.requests.cancel(f.bridge, 'session', 'client', 'request');
  });

  // 【補足】resume はブリッジ（ランタイム）・セッション・クライアントの 3 つがすべて一致する
  // 場合にだけ成立する。どれか 1 つでも違えば他人のリクエストとして 'expired' 扱いになる（情報漏えい防止）。
  it('isolates bridge, session and client identity on resume', () => {
    const f = fixture();
    f.open();
    for (const [bridge, session, client] of [
      [{} as AcpSessionBridge, 'session', 'client'],
      [f.bridge, 'other-session', 'client'],
      [f.bridge, 'session', 'other-client'],
    ] as const) {
      expect(() =>
        f.requests.open(bridge, session, client, 'request', 'Why?', true),
      ).toThrow('expired');
    }
    f.requests.cancel(f.bridge, 'session', 'client', 'request');
  });

  // 【補足】キャンセルは対象の生成だけを中断して btw_cancelled の終端スナップショットを残すこと、
  // さらに「開始前にキャンセルされた ID」を記憶しておき、後からその ID で open されても
  // モデルを呼ばずに即 btw_cancelled になることを確認（キャンセルと開始の順序が逆転する競合への対策）。
  it('cancels only the requested generation and remembers cancel-before-start', async () => {
    const f = fixture();
    const request = f.open();
    f.requests.cancel(f.bridge, 'session', 'client', 'request');
    expect(f.signal()?.aborted).toBe(true);
    expect(
      (await request.subscribe(new AbortController().signal).next()).value,
    ).toMatchObject({ type: 'error', code: 'btw_cancelled' });

    f.requests.cancel(f.bridge, 'session', 'client', 'not-started');
    const cancelled = f.requests.open(
      f.bridge,
      'session',
      'client',
      'not-started',
      'Why?',
      false,
    );
    expect(
      (await cancelled.subscribe(new AbortController().signal).next()).value,
    ).toMatchObject({ code: 'btw_cancelled' });
    expect(f.generateSessionBtwStream).toHaveBeenCalledTimes(1);
  });

  // 【補足】同時に保持できるのは 32 件まで。33 件目の open と、未知 ID のキャンセル（受領記録を
  // 新たに作る必要がある）は 429 btw_limit で拒否される。一方、既知のリクエストのキャンセルは
  // 上限に関係なく常に可能であることを確認。
  it('rejects a 33rd active request but always allows cancelling a known request', async () => {
    const f = fixture();
    const request = f.open();
    for (let i = 1; i < 32; i++)
      f.requests.open(
        f.bridge,
        'session',
        'client',
        `active-${i}`,
        'Why?',
        false,
      );
    for (const operation of [
      () =>
        f.requests.open(
          f.bridge,
          'session',
          'client',
          'overflow',
          'Why?',
          false,
        ),
      () => f.requests.cancel(f.bridge, 'session', 'client', 'unknown'),
    ]) {
      expect(operation).toThrow(BtwStreamError);
      try {
        operation();
      } catch (error) {
        expect(error).toMatchObject({ status: 429, code: 'btw_limit' });
      }
    }
    expect(f.generateSessionBtwStream).toHaveBeenCalledTimes(32);
    f.requests.cancel(f.bridge, 'session', 'client', 'request');
    expect(f.signal()?.aborted).toBe(true);
    expect(
      (await request.subscribe(new AbortController().signal).next()).value,
    ).toMatchObject({ code: 'btw_cancelled' });
    for (let i = 1; i < 32; i++) {
      expect(f.requests.has(f.bridge, 'session', 'client', `active-${i}`)).toBe(
        true,
      );
      f.requests.cancel(f.bridge, 'session', 'client', `active-${i}`);
    }
  });

  // 【補足】上限に達した状態で新規 open すると、終了済みのうち最も古いもの（ここでは 'request'）が
  // 追い出される。同じ ID を再利用したとき、追い出された古いリクエストの期限切れタイマーが
  // 残っていると新しいリクエストまで消されてしまうため、タイマーが解除されていることを
  // 59 秒進めても新しい 'request' が残っていることで確認する。
  it('evicts the oldest terminal receipt and clears its expiry before reusing the ID', async () => {
    vi.useFakeTimers();
    const f = fixture();
    f.open();
    for (let i = 1; i < 32; i++)
      f.requests.open(
        f.bridge,
        'session',
        'client',
        `active-${i}`,
        'Why?',
        false,
      );
    f.requests.cancel(f.bridge, 'session', 'client', 'active-1');
    f.push({
      type: 'done',
      requestId: 'upstream',
      model: 'main',
      modelSource: 'main',
    });
    await vi.advanceTimersByTimeAsync(1_000);
    f.requests.open(f.bridge, 'session', 'client', 'new', 'Why?', false);
    expect(() => f.open(true)).toThrow('expired');
    expect(f.requests.has(f.bridge, 'session', 'client', 'active-1')).toBe(
      true,
    );
    f.open();
    await vi.advanceTimersByTimeAsync(59_000);
    expect(f.requests.has(f.bridge, 'session', 'client', 'request')).toBe(true);
    expect(f.requests.has(f.bridge, 'session', 'client', 'active-1')).toBe(
      false,
    );
    expect(f.generateSessionBtwStream).toHaveBeenCalledTimes(34);
    for (const id of [
      'request',
      'new',
      ...Array.from({ length: 30 }, (_, i) => `active-${i + 2}`),
    ])
      f.requests.cancel(f.bridge, 'session', 'client', id);
  });

  // 【補足】終了（done）とキャンセルの受領記録は、それぞれ自分が終了した時刻から 60 秒ちょうどで消える。
  // 1 ミリ秒単位で境界の前後を確認している（done は t=0 から、cancelled は t=1 秒から 60 秒）。
  it('retains completion and cancellation until their individual 60-second boundary', async () => {
    vi.useFakeTimers();
    const f = fixture();
    f.open();
    f.push({
      type: 'done',
      requestId: 'upstream',
      model: 'main',
      modelSource: 'main',
    });
    await vi.advanceTimersByTimeAsync(1_000);
    f.requests.cancel(f.bridge, 'session', 'client', 'cancelled');
    await vi.advanceTimersByTimeAsync(58_999);
    expect(f.requests.has(f.bridge, 'session', 'client', 'request')).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(() => f.open(true)).toThrow('expired');
    expect(f.requests.has(f.bridge, 'session', 'client', 'cancelled')).toBe(
      true,
    );
    await vi.advanceTimersByTimeAsync(999);
    expect(f.requests.has(f.bridge, 'session', 'client', 'cancelled')).toBe(
      true,
    );
    await vi.advanceTimersByTimeAsync(1);
    expect(f.requests.has(f.bridge, 'session', 'client', 'cancelled')).toBe(
      false,
    );
  });

  // 【補足】タイムアウト（5 分 = 300,000ms）は子プロセスやブリッジ側ではなく、この層が管理する。
  // 299,999ms では中断されず、300,000ms で中断されて btw_timeout になることを確認。
  it('owns the five-minute timeout before the child or bridge deadline', async () => {
    vi.useFakeTimers();
    const f = fixture();
    const request = f.open();
    await vi.advanceTimersByTimeAsync(299_999);
    expect(f.signal()?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(f.signal()?.aborted).toBe(true);
    expect(
      (await request.subscribe(new AbortController().signal).next()).value,
    ).toMatchObject({ type: 'error', code: 'btw_timeout' });
  });

  // 【補足】回答サイズ上限（1MiB）の境界テスト。ちょうど 1MiB は成功し、1 バイト超えると
  // btw_failed になり生成も中断される。%i にはバイト数が入る。
  it.each([1024 * 1024, 1024 * 1024 + 1])(
    'bounds an answer of %i UTF-8 bytes',
    async (bytes) => {
      const f = fixture();
      const request = f.open();
      f.push({
        type: 'delta',
        requestId: 'upstream',
        seq: 0,
        text: 'x'.repeat(bytes),
      });
      f.push({
        type: 'done',
        requestId: 'upstream',
        model: 'main',
        modelSource: 'main',
      });
      const snapshots = [];
      for await (const snapshot of request.subscribe(
        new AbortController().signal,
      ))
        snapshots.push(snapshot);
      if (bytes === 1024 * 1024) {
        expect(snapshots.at(-1)).toMatchObject({
          type: 'done',
          answer: 'x'.repeat(bytes),
        });
        expect(f.signal()?.aborted).toBe(false);
      } else {
        expect(snapshots.at(-1)).toMatchObject({
          type: 'error',
          code: 'btw_failed',
        });
        expect(f.signal()?.aborted).toBe(true);
      }
    },
  );

  // 【補足】途中のスナップショットでは空白・改行をそのまま保ち、完了時だけ従来の BTW と同様に
  // 前後の空白を取り除く（trim）ことを確認。
  it('preserves whitespace in partial snapshots and trims the final answer like legacy BTW', async () => {
    const f = fixture();
    const stream = f.open().subscribe(new AbortController().signal);
    await stream.next();
    f.push({
      type: 'delta',
      requestId: 'upstream',
      seq: 0,
      text: '  answer \n',
    });
    expect((await stream.next()).value).toMatchObject({
      type: 'answer',
      answer: '  answer \n',
    });
    f.push({
      type: 'done',
      requestId: 'upstream',
      model: 'main',
      modelSource: 'main',
    });
    expect((await stream.next()).value).toMatchObject({
      type: 'done',
      answer: 'answer',
    });
    await stream.next();
  });

  // 【補足】生成の開始自体が例外を投げた場合も btw_failed の終端スナップショットとして保持され、
  // resume で同じリクエストを取得できることを確認。
  it('reports generation failure as a retained terminal snapshot', async () => {
    const f = fixture();
    f.generateSessionBtwStream.mockImplementation(() => {
      throw new Error('upstream failed');
    });
    const request = f.open();
    expect(
      (await request.subscribe(new AbortController().signal).next()).value,
    ).toMatchObject({ type: 'error', code: 'btw_failed' });
    expect(f.open(true)).toBe(request);
  });

  // 【補足】上流がリトライ（reset イベント）した場合、それまでのテキストを捨てて空から作り直すことを確認。
  it('drops streamed text when a retry restarts the answer', async () => {
    const f = fixture();
    const stream = f.open().subscribe(new AbortController().signal);
    await stream.next();
    f.push({ type: 'delta', requestId: 'upstream', seq: 0, text: 'partial' });
    expect((await stream.next()).value).toMatchObject({ answer: 'partial' });
    f.push({ type: 'reset', requestId: 'upstream' });
    expect((await stream.next()).value).toMatchObject({ answer: '' });
    f.push({ type: 'delta', requestId: 'upstream', seq: 1, text: 'final' });
    f.push({
      type: 'done',
      requestId: 'upstream',
      model: 'main',
      modelSource: 'main',
    });
    const snapshots = [];
    for await (const snapshot of stream) snapshots.push(snapshot);
    expect(snapshots.at(-1)).toEqual({
      type: 'done',
      requestId: 'request',
      answer: 'final',
    });
  });
});
