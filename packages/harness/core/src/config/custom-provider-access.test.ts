/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { CustomProviderAccess } from './custom-provider-access.js';

// 【補足】このファイルの役割: config/custom-provider-access.ts の CustomProviderAccess のテスト。
// CustomProviderAccess は「ユーザー定義のモデルプロバイダー（Custom Provider）を現在のアカウントで使ってよいか」の
// 判定を状態機械（uninitialized → checking → allowed / denied / unavailable）として管理する。
// 主に検証すること:
//   - 複数の待機者（waitUntilReady の呼び出し）が 1 回のチェックを共有すること
//   - 待機者ごとのキャンセル（AbortSignal）・タイムアウトが他の待機者やチェック自体に影響しないこと
//   - アカウント（identity）が途中で変わったら、古いアカウントの結果を捨てること
//   - 「確認できなかった（unavailable, 503）」と「拒否された（denied, 403）」を区別すること

// 【補足】外部から resolve できる Promise を作るヘルパー（いわゆる Deferred パターン）。
// チェック処理の完了タイミングをテスト側で好きな時点に制御するために使う。
// `let resolve!:` の `!` は「代入前に使わない」と TS コンパイラに伝える確定代入アサーション。
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('CustomProviderAccess', () => {
  // 【補足】一部のテストで偽タイマー（fake timers）を使うため、毎回実タイマーに戻す。
  afterEach(() => vi.useRealTimers());

  // 【補足】手順:
  //   1. 待機者 A（AbortSignal 付き）と待機者 B を作る。チェックは 1 回だけ実行される。
  //   2. A をキャンセルすると A だけが reject され、状態は 'checking' のまま（チェックは継続）。
  //   3. チェックが true で完了すると B は成功し、状態は 'allowed' になる。
  // cancelledAssertion を先に作っておくのは、reject が「未処理の Promise 拒否」として
  // 報告される前にハンドラを付けておくため。
  it('shares a check while cancellation only stops the corresponding waiter', async () => {
    const result = deferred<boolean>();
    const check = vi.fn(() => result.promise);
    const access = new CustomProviderAccess({
      getIdentity: () => 'account-a',
      isEnabled: () => true,
      check,
    });
    const controller = new AbortController();
    const cancelled = access.waitUntilReady({
      identity: 'account-a',
      signal: controller.signal,
    });
    const cancelledAssertion = (async () => {
      await expect(cancelled).rejects.toThrow('cancel this request');
    })();
    const remaining = access.waitUntilReady({ identity: 'account-a' });
    controller.abort(new Error('cancel this request'));
    await cancelledAssertion;
    expect(check).toHaveBeenCalledTimes(1);
    expect(access.state).toBe('checking');
    result.resolve(true);
    await remaining;
    expect(access.state).toBe('allowed');
  });

  // 【補足】一度許可された後に invalidate()（再チェック要求）すると、再チェック完了までは
  // assertReady()（送信直前の同期チェック）が例外を投げ、送信を止めることを確認する。
  it('waits through a same-account recheck and rejects sends until it completes', async () => {
    const result = deferred<boolean>();
    const check = vi
      .fn<() => Promise<boolean | null>>()
      .mockResolvedValueOnce(true)
      .mockReturnValueOnce(result.promise);
    const access = new CustomProviderAccess({
      getIdentity: () => 'a',
      isEnabled: () => true,
      check,
    });
    await access.waitUntilReady({ identity: 'a' });
    access.invalidate();
    const pending = access.waitUntilReady({ identity: 'a' });
    expect(() => access.assertReady('a')).toThrow(
      'verify Custom Provider access',
    );
    result.resolve(true);
    await pending;
    expect(() => access.assertReady('a')).not.toThrow();
  });

  // 【補足】アカウント a のチェック中にアカウントが b に切り替わった場合:
  //   - a の待機者は即座に 'identity_changed' で reject される
  //   - 遅れて届いた a のチェック結果（true）は無視され、状態は b のチェック中のまま
  //   - b のチェック結果（false）で 'denied' になる
  // 別アカウントの許可結果を誤って流用すると、権限のないアカウントで送信できてしまうため重要。
  // `await Promise.resolve()` はマイクロタスクを 1 回進めて、非同期処理を先に進ませるための待ち。
  it('rejects the old owner immediately and ignores its late response', async () => {
    let identity = 'a';
    const oldResult = deferred<boolean>();
    const newResult = deferred<boolean>();
    const check = vi
      .fn<() => Promise<boolean | null>>()
      .mockReturnValueOnce(oldResult.promise)
      .mockReturnValueOnce(newResult.promise);
    const access = new CustomProviderAccess({
      getIdentity: () => identity,
      isEnabled: () => true,
      check,
    });
    const previous = access.waitUntilReady({ identity: 'a' });
    const previousAssertion = (async () => {
      await expect(previous).rejects.toMatchObject({
        reason: 'identity_changed',
      });
    })();
    await Promise.resolve();
    identity = 'b';
    access.invalidate();
    const current = access.waitUntilReady({ identity: 'b' });
    await previousAssertion;
    oldResult.resolve(true);
    await Promise.resolve();
    expect(access.state).toBe('checking');
    newResult.resolve(false);
    await expect(current).rejects.toMatchObject({ reason: 'denied' });
    expect(access.state).toBe('denied');
  });

  // 【補足】チェックが null を返す/例外を投げる場合は「拒否」ではなく「確認不能（unavailable, 503）」とし、
  // 次回の waitUntilReady で再チェックして回復できることを確認する。一時的な障害で恒久的に拒否しないため。
  it.each(['null', 'network error'] as const)(
    'keeps an unavailable check distinct from denial: %s',
    async (failure) => {
      const check = vi.fn<() => Promise<boolean | null>>();
      if (failure === 'null') check.mockResolvedValueOnce(null);
      else check.mockRejectedValueOnce(new Error('offline'));
      check.mockResolvedValueOnce(true);
      const access = new CustomProviderAccess({
        getIdentity: () => 'a',
        isEnabled: () => true,
        check,
      });
      await expect(
        access.waitUntilReady({ identity: 'a' }),
      ).rejects.toMatchObject({ reason: 'unavailable', status: 503 });
      expect(access.state).toBe('unavailable');
      await access.waitUntilReady({ identity: 'a' });
      expect(access.state).toBe('allowed');
    },
  );

  // 【補足】待機者ごとに異なるタイムアウトを指定でき、短い方がタイムアウトしても長い方の待機や
  // チェックの実行回数には影響しないことを確認する。最後にタイマーが残っていない（リークしない）ことも検証。
  // vi.useFakeTimers() と advanceTimersByTimeAsync() で時間を疑似的に進める。
  it('bounds each waiter without cancelling another waiter or restarting the check', async () => {
    vi.useFakeTimers();
    const result = deferred<boolean>();
    const check = vi.fn(() => result.promise);
    const access = new CustomProviderAccess({
      getIdentity: () => 'a',
      isEnabled: () => true,
      check,
    });
    const short = access.waitUntilReady({ identity: 'a', timeoutMs: 10 });
    const timedOut = (async () => {
      await expect(short).rejects.toMatchObject({ reason: 'timeout' });
    })();
    const long = access.waitUntilReady({ identity: 'a', timeoutMs: 100 });
    await vi.advanceTimersByTimeAsync(10);
    await timedOut;
    expect(check).toHaveBeenCalledTimes(1);
    result.resolve(true);
    await long;
    expect(vi.getTimerCount()).toBe(0);
  });

  // 【補足】タイムアウト予算（既定 30 秒、明示値、setTimeout の上限 2^31-1 ms を超える値）が正確に守られること:
  // 期限の 1ms 前には未完了、期限ちょうどで timeout になる。上限超えの値は内部でタイマーを分割して扱う【推測】。
  // タイムアウト後も裏のチェックは続いており、refresh() で結果を取り込めることも確認している。
  it.each([
    ['default', undefined, 30_000],
    ['explicit', 60_000, 60_000],
    ['longer than one timer', 2 ** 31, 2 ** 31],
  ] as const)(
    'honors the %s wait budget',
    async (_name, timeoutMs, duration) => {
      vi.useFakeTimers();
      const result = deferred<boolean>();
      const check = vi.fn(() => result.promise);
      const access = new CustomProviderAccess({
        getIdentity: () => 'a',
        isEnabled: () => true,
        check,
      });
      const settled = vi.fn();
      const waiting = access
        .waitUntilReady({ identity: 'a', timeoutMs })
        .then(settled, settled);
      await vi.advanceTimersByTimeAsync(duration - 1);
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await waiting;
      expect(settled).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ reason: 'timeout', status: 503 }),
      );
      expect(check).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
      result.resolve(true);
      await access.refresh();
      expect(access.state).toBe('allowed');
    },
  );

  // 【補足】invalidate() による通知がなくても、チェック完了時に identity が変わっていれば結果を捨てて
  // 'identity_changed' で reject し、状態を 'uninitialized' に戻すことを確認する。
  it('rejects a late response after an identity change without an auth notification', async () => {
    let identity = 'a';
    const result = deferred<boolean>();
    const access = new CustomProviderAccess({
      getIdentity: () => identity,
      isEnabled: () => true,
      check: () => result.promise,
    });
    const waiting = access.waitUntilReady({ identity: 'a' });
    identity = 'b';
    result.resolve(true);
    await expect(waiting).rejects.toMatchObject({ reason: 'identity_changed' });
    expect(access.state).toBe('uninitialized');
  });

  // 【補足】不正なタイムアウト値ではチェックを始めずに即 timeout とし、タイマーも作らないことを確認する。
  it.each([0, -1, NaN, Infinity, -Infinity])(
    'does not begin an access check for an invalid budget (%s)',
    async (timeoutMs) => {
      vi.useFakeTimers();
      const check = vi.fn().mockResolvedValue(true);
      const access = new CustomProviderAccess({
        getIdentity: () => 'a',
        isEnabled: () => true,
        check,
      });
      await expect(
        access.waitUntilReady({ identity: 'a', timeoutMs }),
      ).rejects.toMatchObject({ reason: 'timeout' });
      expect(check).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  // 【補足】機能が無効化（isEnabled が false）された後は、チェックを呼ばずに 'denied' とし、
  // assertReady() も送信を拒否することを確認する。
  it('does not check or send after access is disabled', async () => {
    let enabled = true;
    const check = vi.fn().mockResolvedValue(true);
    const access = new CustomProviderAccess({
      getIdentity: () => 'a',
      isEnabled: () => enabled,
      check,
    });
    await access.waitUntilReady({ identity: 'a' });
    enabled = false;
    access.invalidate();
    await expect(
      access.waitUntilReady({ identity: 'a' }),
    ).rejects.toMatchObject({ reason: 'denied' });
    expect(() => access.assertReady('a')).toThrow('not allowed');
    expect(check).toHaveBeenCalledTimes(1);
  });
});
