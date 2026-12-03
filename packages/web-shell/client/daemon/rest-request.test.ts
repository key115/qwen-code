/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { DaemonClient } from '@qwen-code/sdk/daemon';
import { afterEach, expect, it, vi } from 'vitest';
import { createDaemonRestRequest } from './rest-request.js';
import {
  DaemonAvailability,
  createDaemonClient,
  registerDaemonAvailability,
} from './availability.js';

// 【補足】このファイルの役割: ./rest-request.ts の createDaemonRestRequest() を検証する。
// これは daemon の REST API を呼ぶ fetch 相当の関数を作るもので、DaemonAvailability（daemon の
// 死活状態管理、./availability.ts）と連携して失敗を報告する。検証の観点:
// 1. 同じ接続先を監視する別の可用性管理が「利用不可」でも、渡されたクライアントの持ち主の状態で判断する
// 2. 応答の無い接続は 30 秒で打ち切り（TimeoutError）、/health 等で診断しても健全なら利用可能のまま
// 3. 呼び出し側が渡した AbortSignal（SSE ストリーム等）は勝手に打ち切らない
// 4. 古い SDK（transport.restFetch のみ）向けの互換経路と、パスの安全性チェック
// mode 'sdk' は新しい SDK クライアント経由、'legacy' は古い SDK を模した最小オブジェクト経由を表す。

// 【補足】テスト中に登録した後始末処理を積み、afterEach で逆順に実行する（作成と逆順に破棄）。
// `splice(0)` は配列を空にしつつ中身を取り出す書き方。
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

// 【補足】指定のネイティブ fetch を使う DaemonAvailability を作ってグローバル登録し、
// mode に応じてクライアント（SDK 版 or 古い SDK を模したもの）を返すヘルパー。
// `as unknown as DaemonClient` は型を無理やり合わせるための二段キャスト（テスト用の部分モック）。
function setup(
  baseUrl: string,
  native: typeof fetch,
  mode: 'sdk' | 'legacy',
  fetchTimeoutMs?: number,
) {
  const availability = new DaemonAvailability(baseUrl, undefined, native);
  const unregister = registerDaemonAvailability(
    baseUrl,
    undefined,
    availability,
  );
  const client =
    mode === 'sdk'
      ? createDaemonClient(
          { baseUrl, fetch: native, fetchTimeoutMs },
          availability,
        )
      : ({ transport: { restFetch: native } } as unknown as DaemonClient);
  cleanups.push(() => {
    unregister();
    availability.dispose();
    if (mode === 'sdk') client.dispose();
  });
  return { availability, client };
}

// 【補足】同じ接続先 shared.example に可用性管理 A（正常）と B（オフライン or 401）が登録されている
// 状況。A に紐づくクライアントを渡せば、B の悪い状態に引きずられず A の fetch で成功すること。
// 一方、どの可用性管理にも紐づかない生の DaemonClient を渡すと、登録済み（B）の状態で判断され
// DaemonUnavailableError で拒否されることも確認する。
it.each(['unavailable', 'auth-required'] as const)(
  'uses the supplied client owner when another same-target controller is %s',
  async (state) => {
    const baseUrl = 'https://shared.example';
    const nativeA = vi.fn().mockResolvedValue(Response.json({ ok: true }));
    const nativeB = vi.fn(async () => {
      if (state === 'unavailable') throw new TypeError('offline');
      return new Response(null, { status: 401 });
    });
    const { client } = setup(baseUrl, nativeA, 'sdk');
    const { availability: b } = setup(baseUrl, nativeB, 'sdk');
    await b.check();
    expect(b.getSnapshot()).toBe(state);
    await expect(
      createDaemonRestRequest(baseUrl, undefined, client)('/goals'),
    ).resolves.toMatchObject({ status: 200 });
    expect(nativeA).toHaveBeenCalledOnce();
    const raw = new DaemonClient({ baseUrl, fetch: nativeA });
    cleanups.push(() => raw.dispose());
    await expect(
      createDaemonRestRequest(baseUrl, undefined, raw)('/goals'),
    ).rejects.toMatchObject({ name: 'DaemonUnavailableError' });
  },
);

// 【補足】/goals への接続が応答しないまま止まった場合: 偽タイマーで 30 秒進めると TimeoutError で
// 打ち切られ（signal.aborted）、その後 /health と /capabilities で daemon を診断する。診断が正常なら
// 「一時的な遅延」とみなして可用性ゲートを閉じず 'available' のままにする。
// vi.useFakeTimers() で setTimeout を仮想化し、advanceTimersByTimeAsync で時間を一気に進めている。
it.each(['sdk', 'legacy'] as const)(
  'aborts a stalled %s native connection and diagnoses without closing a healthy gate',
  async (mode) => {
    vi.useFakeTimers();
    const baseUrl = 'https://deadline.example';
    let signal: AbortSignal | undefined;
    const native = vi.fn<typeof fetch>((input, init) => {
      if (String(input).endsWith('/health'))
        return Promise.resolve(Response.json({ status: 'ok' }));
      if (String(input).endsWith('/capabilities'))
        return Promise.resolve(Response.json({ features: [] }));
      signal = init?.signal ?? undefined;
      return new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(signal?.reason), {
          once: true,
        });
      });
    });
    const { availability, client } = setup(baseUrl, native, mode);
    const result = createDaemonRestRequest(
      baseUrl,
      undefined,
      client,
    )('/goals').catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await result).toMatchObject({ name: 'TimeoutError' });
    expect(signal?.aborted).toBe(true);
    expect(native.mock.calls.map(([input]) => String(input))).toEqual([
      `${baseUrl}/goals`,
      `${baseUrl}/health`,
      `${baseUrl}/capabilities`,
    ]);
    expect(availability.getSnapshot()).toBe('available');
  },
);

// 【補足】新しい SDK の requestRest があればそれに委譲すること。呼び出し側が signal を渡した場合は
// 独自のタイムアウトを付けない（第 3 引数 0 = タイムアウトなし）ことを確認。
it('uses the shared SDK entry and leaves caller deadlines intact', async () => {
  const response = new Response('ok');
  const requestRest = vi.fn().mockResolvedValue(response);
  const request = createDaemonRestRequest('http://daemon', 'secret', {
    requestRest,
  } as unknown as DaemonClient);
  const init = { signal: new AbortController().signal, keepalive: true };
  await expect(request('/session/s/detach', init)).resolves.toBe(response);
  expect(requestRest).toHaveBeenCalledWith('/session/s/detach', init, 0);
});

// 【補足】SSE の /events のような長時間接続は、呼び出し側の AbortSignal が寿命を管理する。
// 65 秒経っても（SDK の fetchTimeoutMs=5 も含め）打ち切られず、呼び出し側が abort したときだけ
// その理由で終わること、そしてそれを daemon 障害と誤診断しないことを確認する。
it.each(['sdk', 'legacy'] as const)(
  'keeps a caller-owned %s stream alive and cancels it without diagnosing an outage',
  async (mode) => {
    vi.useFakeTimers();
    const baseUrl = 'https://cancel.example';
    const native = vi.fn<typeof fetch>(
      (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => reject(init.signal?.reason),
            { once: true },
          );
        }),
    );
    const { availability, client } = setup(baseUrl, native, mode, 5);
    const controller = new AbortController();
    cleanups.push(() => controller.abort());
    let completed = false;
    const request = createDaemonRestRequest(
      baseUrl,
      undefined,
      client,
    )('/events', {
      signal: controller.signal,
    }).catch((error: unknown) => {
      completed = true;
      return error;
    });
    await vi.advanceTimersByTimeAsync(65_000);
    expect(completed).toBe(false);
    controller.abort();
    expect(await request).toBe(controller.signal.reason);
    expect(native).toHaveBeenCalledOnce();
    expect(availability.getSnapshot()).toBe('available');
  },
);

// 【補足】古い SDK（requestRest が無く transport.restFetch だけ持つ）との互換経路:
// - baseUrl のパス接頭辞（/prefix/）を保ってクエリもそのまま結合し、Authorization と独自ヘッダーを付ける
// - ACP 用の transport.fetch は使わない
// - `//host` や `/\host`、改行入りのパスなど、別ホストへ飛ばされうる「絶対パス」は拒否する
// - `..` で baseUrl のパスより上へ出るパスも拒否する（パストラバーサル対策）
// 結果として restFetch は最初の正常な 1 回しか呼ばれない。
it('retains older peer SDK native REST support without using ACP fetch', async () => {
  const response = new Response('ok');
  const restFetch = vi.fn().mockResolvedValue(response);
  const fetch = vi.fn();
  const request = createDaemonRestRequest('http://daemon/prefix/', 'secret', {
    transport: { restFetch, fetch },
  } as unknown as DaemonClient);
  const signal = new AbortController().signal;
  await expect(
    request('/goals?cursor=a%2Fb', { headers: [['X-Test', '1']], signal }),
  ).resolves.toBe(response);
  expect(restFetch.mock.calls[0][0]).toBe(
    'http://daemon/prefix/goals?cursor=a%2Fb',
  );
  expect(restFetch.mock.calls[0][1].signal).toBe(signal);
  expect(
    new Headers(restFetch.mock.calls[0][1].headers).get('authorization'),
  ).toBe('Bearer secret');
  expect(new Headers(restFetch.mock.calls[0][1].headers).get('x-test')).toBe(
    '1',
  );
  expect(fetch).not.toHaveBeenCalled();
  for (const path of [
    '//daemon.invalid/secret',
    '/\\daemon.invalid/secret',
    '/\n/daemon.invalid/secret',
    '//other/secret',
    '/\\other/secret',
    '/\n/other/secret',
  ]) {
    await expect(request(path)).rejects.toThrow('absolute route path');
  }
  for (const path of ['/../admin', '/a/../../admin']) {
    await expect(request(path)).rejects.toThrow('base path');
  }
  expect(restFetch).toHaveBeenCalledTimes(1);
});
