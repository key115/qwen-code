/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { DaemonAuthFlow } from '../../src/daemon/DaemonAuthFlow.js';
import {
  DaemonHttpError,
  type DaemonClient,
} from '../../src/daemon/DaemonClient.js';
import type {
  DaemonDeviceFlowStartResult,
  DaemonDeviceFlowState,
} from '../../src/daemon/types.js';

// PR #4255 fold-in 10 #2: covers `DaemonAuthFlow`'s `start()` +
// `awaitCompletion()` state machine end-to-end. The class is the
// primary SDK entry point in PR 21's user-facing surface
// (`client.auth.start({providerId}).awaitCompletion()`); this file
// exercises the production paths the round-8 reviewer flagged as
// untested:
//   - happy path polling → `authorized`
//   - `slow_down` interval bumping + `onThrottled` callback
//   - `AbortSignal` propagation through both polling and the GET
//   - `timeoutMs` ceiling (incl. the round-9 #6 `0` honor)
//   - 404 → synthetic `error`/`not_found_or_evicted` (loop AND ceiling)
//   - `sanitizePositiveMs` edge cases (NaN / Infinity fallback)
//   - `cancel()` wrapper forwards to `client.cancelDeviceFlow`
//
// 日本語
// （PR #4255 の取り込み 10 #2）`DaemonAuthFlow` の `start()` + `awaitCompletion()` の
// 状態機械を端から端まで検証する。このクラスは PR 21 で公開された利用者向け API
// （`client.auth.start({providerId}).awaitCompletion()`）の主要な SDK 入口であり、
// このファイルは第 8 回レビューで「テストされていない」と指摘された本番経路を実行する:
//   - 正常系: ポーリングして `authorized`（認可済み）になる
//   - `slow_down`（間隔を延ばせという指示）によるポーリング間隔の延長と `onThrottled` コールバック
//   - `AbortSignal`（中断シグナル）がポーリングと GET の両方に伝わること
//   - `timeoutMs` による上限（第 9 回 #6 の「`0` を尊重する」修正を含む）
//   - 404 → 合成された `error`/`not_found_or_evicted`（ループ中と上限到達時の両方）
//   - `sanitizePositiveMs` の境界値（NaN / Infinity は既定値にフォールバック）
//   - `cancel()` ラッパーが `client.cancelDeviceFlow` に転送すること
//
// 【補足】このファイルの役割: src/daemon/DaemonAuthFlow.ts のユニットテスト。
// デバイスフロー（Device Authorization Grant: 画面に出たコードを別端末のブラウザで入力して
// ログインする OAuth の方式）をデーモン経由で開始し、完了するまで状態をポーリングする処理を、
// 偽の DaemonClient（makeFakeClient）を使って HTTP 通信なしで検証する。

// 【補足】偽クライアントが受けた呼び出しの記録。start は回数、get/cancel は引数の一覧。
interface FakeClientCalls {
  start: number;
  get: Array<{
    deviceFlowId: string;
    clientId?: string;
    signal?: AbortSignal;
  }>;
  cancel: Array<{ deviceFlowId: string; clientId?: string }>;
}

// 【補足】DaemonAuthFlow が使う 3 メソッド（startDeviceFlow / getDeviceFlow / cancelDeviceFlow）
// だけを持つ偽の DaemonClient を作る。getReplies に並べた応答を順に返すので、
// 「pending → pending → authorized」のような状態遷移を台本どおりに再現できる。
// 最後は `as unknown as DaemonClient` で型を合わせている（必要なメソッドだけの部分実装のため）。
function makeFakeClient(opts: {
  startResult?: DaemonDeviceFlowStartResult;
  /** Sequenced replies for `getDeviceFlow`. The Nth call returns the
   *  Nth entry; if the list runs out, the LAST entry is repeated.
   *  Either a `DaemonDeviceFlowState` or a thrown error.
   *  （日本語: `getDeviceFlow` の応答を順番に並べたもの。N 回目の呼び出しは N 番目の要素を返し、
   *  使い切ったら最後の要素を繰り返す。要素は `DaemonDeviceFlowState` か、投げるエラーのどちらか） */
  getReplies: Array<DaemonDeviceFlowState | Error>;
}): { client: DaemonClient; calls: FakeClientCalls } {
  const calls: FakeClientCalls = { start: 0, get: [], cancel: [] };
  const startResult: DaemonDeviceFlowStartResult = opts.startResult ?? {
    deviceFlowId: 'flow-A',
    providerId: 'qwen-oauth',
    status: 'pending',
    userCode: 'USER-1',
    verificationUri: 'https://idp.example/verify',
    expiresAt: Date.now() + 60_000,
    intervalMs: 50, // tests use small intervals so polling is fast （テストではポーリングを速くするため小さい間隔にする）
    attached: false,
  };
  const replies = [...opts.getReplies];
  const fake = {
    async startDeviceFlow(_opts: {
      providerId: string;
      clientId?: string;
    }): Promise<DaemonDeviceFlowStartResult> {
      calls.start += 1;
      return startResult;
    },
    async getDeviceFlow(
      deviceFlowId: string,
      callOpts: { clientId?: string; signal?: AbortSignal } = {},
    ): Promise<DaemonDeviceFlowState> {
      calls.get.push({
        deviceFlowId,
        ...(callOpts.clientId !== undefined
          ? { clientId: callOpts.clientId }
          : {}),
        ...(callOpts.signal !== undefined ? { signal: callOpts.signal } : {}),
      });
      // 【補足】残りが 2 件以上なら先頭を取り出して消費し、最後の 1 件は消費せずに返し続ける。
      const reply = replies.length > 1 ? replies.shift()! : replies[0];
      if (reply instanceof Error) throw reply;
      return reply;
    },
    async cancelDeviceFlow(
      deviceFlowId: string,
      callOpts: { clientId?: string } = {},
    ): Promise<void> {
      calls.cancel.push({
        deviceFlowId,
        ...(callOpts.clientId !== undefined
          ? { clientId: callOpts.clientId }
          : {}),
      });
    },
  };
  return { client: fake as unknown as DaemonClient, calls };
}

// 【補足】start(): デーモンが返した開始結果（フロー ID、ユーザーコード、ポーリング間隔など）が
// そのままハンドルに載ることを確認する。
describe('DaemonAuthFlow.start (fold-in 10 #2)', () => {
  it('returns a handle pinned to the daemon-supplied start result', async () => {
    const { client } = makeFakeClient({
      getReplies: [
        // Will only be called if awaitCompletion runs; this test only
        // exercises start, so reply shape is irrelevant.
        // awaitCompletion を実行したときだけ呼ばれる。このテストは start だけを
        // 対象にしているので、応答の中身は関係ない。
        {
          deviceFlowId: 'flow-A',
          providerId: 'qwen-oauth',
          status: 'pending',
          createdAt: Date.now(),
        },
      ],
    });
    const auth = new DaemonAuthFlow(client);
    const handle = await auth.start({ providerId: 'qwen-oauth' });
    expect(handle.deviceFlowId).toBe('flow-A');
    expect(handle.providerId).toBe('qwen-oauth');
    expect(handle.userCode).toBe('USER-1');
    expect(handle.attached).toBe(false);
    expect(handle.intervalMs).toBe(50);
  });
});

// 【補足】awaitCompletion(): 終端状態（authorized / error / expired など）になるか、中断・上限時間に
// 達するまで getDeviceFlow でポーリングする処理のテスト群。
describe('DaemonAuthFlow.awaitCompletion (fold-in 10 #2)', () => {
  it('polls until the daemon reports a terminal state (authorized)', async () => {
    const expiresAt = Date.now() + 5_000;
    const { client, calls } = makeFakeClient({
      getReplies: [
        // First two GETs: still pending.
        // 最初の 2 回の GET: まだ pending（ユーザーの操作待ち）。
        {
          deviceFlowId: 'flow-A',
          providerId: 'qwen-oauth',
          status: 'pending',
          createdAt: Date.now(),
        },
        {
          deviceFlowId: 'flow-A',
          providerId: 'qwen-oauth',
          status: 'pending',
          createdAt: Date.now(),
        },
        // Third GET: terminal authorized.
        // 3 回目の GET: 終端状態 authorized（認可完了）。
        {
          deviceFlowId: 'flow-A',
          providerId: 'qwen-oauth',
          status: 'authorized',
          expiresAt,
          createdAt: Date.now(),
        },
      ],
    });
    const auth = new DaemonAuthFlow(client);
    const handle = await auth.start({ providerId: 'qwen-oauth' });
    const final = await handle.awaitCompletion({ pollOverrideMs: 1_000 });
    expect(final.status).toBe('authorized');
    expect(final.expiresAt).toBe(expiresAt);
    expect(calls.get.length).toBeGreaterThanOrEqual(3);
  });

  // 【補足】OAuth のデバイスフローでは、認可サーバーが「ポーリングが速すぎる」と slow_down を返すことがある。
  // デーモンが延ばした intervalMs を返したら、onThrottled でその新しい間隔が通知されること。
  it('honors `slow_down`-driven intervalMs bumps via onThrottled callback', async () => {
    const observedIntervals: number[] = [];
    const { client } = makeFakeClient({
      getReplies: [
        // First GET: daemon reports a bumped interval (slow_down).
        // 1 回目の GET: デーモンが延長した間隔を報告する（slow_down）。
        {
          deviceFlowId: 'flow-A',
          providerId: 'qwen-oauth',
          status: 'pending',
          intervalMs: 10_000, // bumped from start's 50 （start 時の 50 から延長）
          createdAt: Date.now(),
        },
        // Second GET: terminal so the loop exits.
        // 2 回目の GET: 終端状態なのでループを抜ける。
        {
          deviceFlowId: 'flow-A',
          providerId: 'qwen-oauth',
          status: 'authorized',
          createdAt: Date.now(),
        },
      ],
    });
    const auth = new DaemonAuthFlow(client);
    const handle = await auth.start({ providerId: 'qwen-oauth' });
    await handle.awaitCompletion({
      onThrottled: (ms) => observedIntervals.push(ms),
      pollOverrideMs: 1_000,
    });
    expect(observedIntervals).toContain(10_000);
  });

  it('rejects when opts.signal is aborted mid-poll', async () => {
    // Replies stream forever as `pending` — caller's abort must be the
    // exit path.
    // 応答はずっと `pending` のまま — 呼び出し元の中断（abort）だけが抜け道になる。
    const { client } = makeFakeClient({
      getReplies: [
        {
          deviceFlowId: 'flow-A',
          providerId: 'qwen-oauth',
          status: 'pending',
          createdAt: Date.now(),
        },
      ],
    });
    const auth = new DaemonAuthFlow(client);
    const handle = await auth.start({ providerId: 'qwen-oauth' });
    const ctrl = new AbortController();
    const completion = handle.awaitCompletion({
      signal: ctrl.signal,
      pollOverrideMs: 1_000,
    });
    // Fire abort on the very next microtask so the loop's signal check
    // sees it before issuing another GET.
    // 直後のマイクロタスクで中断を発火し、ループのシグナル確認が次の GET を出す前に
    // それを検知するようにする。中断理由のエラー（test-cancel）で reject されることを確認。
    queueMicrotask(() => ctrl.abort(new Error('test-cancel')));
    await expect(completion).rejects.toThrowError(/test-cancel/);
  });

  // 【補足】中断シグナルがループの確認だけでなく、各 GET 通信そのものにも渡されること。
  // 渡っていないと、応答の遅い GET の最中に中断しても通信が止まらない。
  it('forwards opts.signal into client.getDeviceFlow on every GET (fold-in 7 #6)', async () => {
    const { client, calls } = makeFakeClient({
      getReplies: [
        {
          deviceFlowId: 'flow-A',
          providerId: 'qwen-oauth',
          status: 'authorized',
          createdAt: Date.now(),
        },
      ],
    });
    const auth = new DaemonAuthFlow(client);
    const handle = await auth.start({ providerId: 'qwen-oauth' });
    const ctrl = new AbortController();
    await handle.awaitCompletion({ signal: ctrl.signal });
    expect(calls.get.length).toBeGreaterThanOrEqual(1);
    expect(calls.get[0]?.signal).toBe(ctrl.signal);
  });

  // 【補足】timeoutMs の上限に達したら、例外ではなく最後に取得した状態（ここでは pending）を返す。
  it('returns the final GET snapshot at the timeoutMs ceiling', async () => {
    const { client, calls } = makeFakeClient({
      getReplies: [
        // Stays pending forever; timeoutMs ceiling is what exits.
        // ずっと pending のまま。抜ける条件は timeoutMs の上限だけ。
        {
          deviceFlowId: 'flow-A',
          providerId: 'qwen-oauth',
          status: 'pending',
          createdAt: Date.now(),
        },
      ],
    });
    const auth = new DaemonAuthFlow(client);
    const handle = await auth.start({ providerId: 'qwen-oauth' });
    const final = await handle.awaitCompletion({
      timeoutMs: 60, // very short; ceiling fires after a few ticks （ごく短い。数ティックで上限に達する）
      pollOverrideMs: 1_000,
    });
    expect(final.status).toBe('pending');
    expect(calls.get.length).toBeGreaterThanOrEqual(1);
  });

  // 【補足】timeoutMs: 0 は「待たずに今の状態を 1 回だけ取得して返す」意味として扱う。
  // 0 を偽値（falsy）として既定値に置き換えてしまうバグを防ぐテスト。
  it('honors timeoutMs:0 — returns the daemon snapshot immediately (round-9 #6)', async () => {
    const { client, calls } = makeFakeClient({
      getReplies: [
        {
          deviceFlowId: 'flow-A',
          providerId: 'qwen-oauth',
          status: 'pending',
          createdAt: Date.now(),
        },
      ],
    });
    const auth = new DaemonAuthFlow(client);
    const handle = await auth.start({ providerId: 'qwen-oauth' });
    const final = await handle.awaitCompletion({ timeoutMs: 0 });
    expect(final.status).toBe('pending');
    // Exactly one GET — the immediate ceiling-read path.
    // GET はちょうど 1 回 — 即座に上限時の読み取りを行う経路。
    expect(calls.get.length).toBe(1);
  });

  it('falls back to default ceiling when timeoutMs is NaN (sanitizePositiveMs)', async () => {
    // NaN was the bug fold-in 7 #5 fixed: previously `?? default`
    // accepted NaN and produced `ceiling = NaN`, looping forever
    // (`now >= NaN` is always false). The sanitized form drops NaN
    // to undefined which falls back to `expiresAt + GRACE`.
    //
    // Test pins the contract by using a start result whose
    // `expiresAt` is FAR in the past — `expiresAt + GRACE` is then
    // also in the past, so the ceiling check on iteration 1 fires
    // immediately and the test bails fast. If sanitization broke
    // and NaN slipped through, the loop would never exit.
    //
    // 日本語
    // NaN は取り込み 7 #5 で直したバグ。以前は `?? default` が NaN をそのまま受け入れて
    // `ceiling = NaN` となり、永遠にループしていた（`now >= NaN` は常に false）。
    // 無害化（sanitize）後は NaN を undefined に落とし、`expiresAt + GRACE` にフォールバックする。
    //
    // このテストは、`expiresAt` がずっと過去の開始結果を使って約束事を固定する。
    // すると `expiresAt + GRACE` も過去になり、1 回目の反復で上限チェックが即発火して
    // テストはすぐ終わる。もし無害化が壊れて NaN がすり抜けたら、ループは終わらない
    // （＝テストがタイムアウトで失敗する）。
    // 【補足】`??`（Null 合体演算子）は null/undefined のときだけ右辺を使うので、NaN は素通りする。
    const { client } = makeFakeClient({
      startResult: {
        deviceFlowId: 'flow-A',
        providerId: 'qwen-oauth',
        status: 'pending',
        userCode: 'USER-1',
        verificationUri: 'https://idp.example/verify',
        expiresAt: Date.now() - 60_000, // ceiling = -30s ago → bail （上限 = 30 秒前 → すぐ終了）
        intervalMs: 50,
        attached: false,
      },
      getReplies: [
        {
          deviceFlowId: 'flow-A',
          providerId: 'qwen-oauth',
          status: 'pending',
          createdAt: Date.now(),
        },
      ],
    });
    const auth = new DaemonAuthFlow(client);
    const handle = await auth.start({ providerId: 'qwen-oauth' });
    const final = await handle.awaitCompletion({ timeoutMs: NaN });
    expect(final.status).toBe('pending');
  });

  // 【補足】フローがデーモン側で見つからない（期限切れで削除された等）と GET は 404 になる。
  // この場合は例外にせず、status='error'・errorKind='not_found_or_evicted' の状態を合成して返す。
  // 利用者は例外処理ではなく状態の分岐で扱える。
  it('synthesizes error/not_found_or_evicted on a 404 from getDeviceFlow (fold-in 3 #4)', async () => {
    const { client } = makeFakeClient({
      getReplies: [new DaemonHttpError(404, null, 'not found')],
    });
    const auth = new DaemonAuthFlow(client);
    const handle = await auth.start({ providerId: 'qwen-oauth' });
    const final = await handle.awaitCompletion({ pollOverrideMs: 1_000 });
    expect(final.status).toBe('error');
    expect(final.errorKind).toBe('not_found_or_evicted');
    expect(final.providerId).toBe('qwen-oauth');
  });

  it('routes the timeoutMs:0 ceiling read through the same 404 helper (fold-in 7 #4)', async () => {
    // Pre-fold-in-7 #4, the ceiling read called getDeviceFlow
    // directly and a 404 there would reject `awaitCompletion` with
    // `DaemonHttpError(404)` instead of returning the structured
    // synthetic state. With timeoutMs:0 the FIRST read is the
    // ceiling read — verify the 404 still synthesizes.
    // 取り込み 7 #4 より前は、上限時の読み取りが getDeviceFlow を直接呼んでいたため、
    // そこで 404 になると構造化された合成状態を返さず `DaemonHttpError(404)` で
    // `awaitCompletion` が reject されていた。timeoutMs:0 では最初の読み取りが上限時の読み取り
    // になるので、それでも 404 が合成状態になることを確認する。
    const { client } = makeFakeClient({
      getReplies: [new DaemonHttpError(404, null, 'evicted')],
    });
    const auth = new DaemonAuthFlow(client);
    const handle = await auth.start({ providerId: 'qwen-oauth' });
    const final = await handle.awaitCompletion({ timeoutMs: 0 });
    expect(final.status).toBe('error');
    expect(final.errorKind).toBe('not_found_or_evicted');
  });

  // 【補足】404 以外（500 など）は本当の障害なので、合成せずにそのまま例外として利用者へ伝える。
  it('rethrows non-404 DaemonHttpErrors so the SDK consumer sees the daemon-side failure', async () => {
    const { client } = makeFakeClient({
      getReplies: [new DaemonHttpError(500, null, 'daemon exploded')],
    });
    const auth = new DaemonAuthFlow(client);
    const handle = await auth.start({ providerId: 'qwen-oauth' });
    await expect(
      handle.awaitCompletion({ pollOverrideMs: 1_000 }),
    ).rejects.toBeInstanceOf(DaemonHttpError);
  });
});

// 【補足】cancel()/status() のラッパーが、フロー ID とクライアント ID を正しく
// DaemonClient のメソッドへ転送することを確認する。
describe('DaemonAuthFlow.cancel (fold-in 10 #2)', () => {
  it('forwards to client.cancelDeviceFlow with the captured deviceFlowId + clientId', async () => {
    const { client, calls } = makeFakeClient({
      getReplies: [
        {
          deviceFlowId: 'flow-A',
          providerId: 'qwen-oauth',
          status: 'pending',
          createdAt: Date.now(),
        },
      ],
    });
    const auth = new DaemonAuthFlow(client);
    const handle = await auth.start({
      providerId: 'qwen-oauth',
      clientId: 'sdk-client-X',
    });
    await handle.cancel();
    expect(calls.cancel).toEqual([
      { deviceFlowId: 'flow-A', clientId: 'sdk-client-X' },
    ]);
  });

  it('top-level cancel(deviceFlowId) wrapper also forwards to the client', async () => {
    const { client, calls } = makeFakeClient({
      getReplies: [
        {
          deviceFlowId: 'flow-A',
          providerId: 'qwen-oauth',
          status: 'pending',
          createdAt: Date.now(),
        },
      ],
    });
    const auth = new DaemonAuthFlow(client);
    await auth.cancel('flow-Z', { clientId: 'admin-1' });
    expect(calls.cancel).toEqual([
      { deviceFlowId: 'flow-Z', clientId: 'admin-1' },
    ]);
  });

  it('top-level status(deviceFlowId) wrapper forwards to client.getDeviceFlow', async () => {
    const { client, calls } = makeFakeClient({
      getReplies: [
        {
          deviceFlowId: 'flow-Q',
          providerId: 'qwen-oauth',
          status: 'authorized',
          createdAt: Date.now(),
        },
      ],
    });
    const auth = new DaemonAuthFlow(client);
    const result = await auth.status('flow-Q', { clientId: 'admin-1' });
    expect(result.status).toBe('authorized');
    expect(calls.get).toEqual([
      { deviceFlowId: 'flow-Q', clientId: 'admin-1' },
    ]);
  });
});
