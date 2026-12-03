/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { getRetryAfterDelayMs, getRetryDelayMs } from './retryPolicy.js';

// 【補足】このファイルの役割: retryPolicy.ts のリトライ待ち時間計算の単体テスト。
//   - getRetryDelayMs: 指数バックオフ（initialDelayMs × 2^(attempt-1)、attempt 0/1 は initialDelayMs）を
//     maxDelayMs で頭打ちにし、任意でジッター（jitter: 待ち時間のランダムな揺らぎ）を加える。
//     retryAfterMode='minimum' のときは Retry-After ヘッダーの値を下限として使う。
//   - getRetryAfterDelayMs: エラーオブジェクトから Retry-After / retry-after-ms ヘッダーを読み、ミリ秒に換算する。
// 本番では utils/retry.ts（retryWithBackoff）と utils/rateLimit.ts（ストリーム側のレート制限リトライ）から呼ばれる。
// 待ち時間が短すぎるとサーバーに負荷をかけ続け、長すぎる・異常値（setTimeout の上限超え）だとセッションが固まるため、
// 境界値やヘッダーの様々な表現形式を細かく検証している。

describe('getRetryDelayMs', () => {
  // 【補足】attempt 0 → 60 秒、attempt 2 → 120 秒（2 倍）、attempt 10 → 本来 2^9 倍だが上限 300 秒で頭打ち。
  it('should calculate capped exponential delays without jitter', () => {
    expect(
      getRetryDelayMs({
        attempt: 0,
        initialDelayMs: 60_000,
        maxDelayMs: 300_000,
      }),
    ).toBe(60_000);
    expect(
      getRetryDelayMs({
        attempt: 2,
        initialDelayMs: 60_000,
        maxDelayMs: 300_000,
      }),
    ).toBe(120_000);
    expect(
      getRetryDelayMs({
        attempt: 10,
        initialDelayMs: 60_000,
        maxDelayMs: 300_000,
      }),
    ).toBe(300_000);
  });

  // 【補足】'minimum' モードでは max(バックオフ値, Retry-After) を使う。
  // 180 秒 > 60 秒なら 180 秒、30 秒 < 120 秒ならバックオフ値の 120 秒。
  it('should use Retry-After as a minimum delay for stream retry policy', () => {
    const error = Object.assign(new Error('Too many requests'), {
      status: 429,
      headers: { 'retry-after': '180' },
    });

    expect(
      getRetryDelayMs({
        attempt: 1,
        initialDelayMs: 60_000,
        maxDelayMs: 300_000,
        retryAfterMode: 'minimum',
        error,
      }),
    ).toBe(180_000);
    expect(
      getRetryDelayMs({
        attempt: 2,
        initialDelayMs: 60_000,
        maxDelayMs: 300_000,
        retryAfterMode: 'minimum',
        error: Object.assign(new Error('Too many requests'), {
          status: 429,
          headers: { 'retry-after': '30' },
        }),
      }),
    ).toBe(120_000);
  });

  // 【補足】Retry-After が 600 秒でも retryAfterMaxDelayMs（300 秒）で頭打ちにし、巨大な指定でセッションが長時間止まるのを防ぐ。
  it('should cap Retry-After using retryAfterMaxDelayMs', () => {
    const error = Object.assign(new Error('Too many requests'), {
      status: 429,
      headers: { 'retry-after': '600' },
    });

    expect(
      getRetryDelayMs({
        attempt: 1,
        initialDelayMs: 60_000,
        maxDelayMs: 300_000,
        retryAfterMode: 'minimum',
        retryAfterMaxDelayMs: 300_000,
        error,
      }),
    ).toBe(300_000);
  });

  // 【補足】retryAfterMaxDelayMs は Retry-After 由来の値にだけ掛かる上限。バックオフ値（attempt 4 → 上限 300 秒）は
  // それより小さい 100 秒に切り詰められず、maxDelayMs の 300 秒のままになる。
  it('should not cap the exponential floor with retryAfterMaxDelayMs in minimum mode', () => {
    const error = Object.assign(new Error('Too many requests'), {
      status: 429,
      headers: { 'retry-after': '30' },
    });

    expect(
      getRetryDelayMs({
        attempt: 4,
        initialDelayMs: 60_000,
        maxDelayMs: 300_000,
        retryAfterMode: 'minimum',
        retryAfterMaxDelayMs: 100_000,
        error,
      }),
    ).toBe(300_000);
  });

  // 【補足】Retry-After を採用した場合はジッターを掛けない（サーバー指定の待ち時間をそのまま守る）。
  // random: () => 1 は乱数を固定して結果を決定的にするための注入。
  it('should not apply jitter when Retry-After is honored', () => {
    const error = Object.assign(new Error('Too many requests'), {
      status: 429,
      headers: { 'retry-after': '180' },
    });

    expect(
      getRetryDelayMs({
        attempt: 1,
        initialDelayMs: 60_000,
        maxDelayMs: 300_000,
        retryAfterMode: 'minimum',
        retryAfterMaxDelayMs: 300_000,
        jitterRatio: 0.3,
        random: () => 1,
        error,
      }),
    ).toBe(180_000);
  });

  // 【補足】ジッターの計算例: attempt 2 の基本値は 200ms。jitterRatio 0.3 で ±30% 揺らす。
  // random=1 → +30% = 260ms だが上限 250ms に切り詰め、random=0 → -30% = 140ms。
  // ジッターは複数クライアントが同時にリトライしてサーバーに再度集中する（thundering herd）のを避けるためのもの。
  it('should apply deterministic jitter and clamp to max delay', () => {
    expect(
      getRetryDelayMs({
        attempt: 2,
        initialDelayMs: 100,
        maxDelayMs: 250,
        jitterRatio: 0.3,
        random: () => 1,
      }),
    ).toBe(250);
    expect(
      getRetryDelayMs({
        attempt: 2,
        initialDelayMs: 100,
        maxDelayMs: 250,
        jitterRatio: 0.3,
        random: () => 0,
      }),
    ).toBe(140);
  });
});

// 【補足】Retry-After ヘッダーの読み取り。ヘッダーは error.headers / error.response.headers のどちらにあってもよく、
// 普通のオブジェクト（キーの大文字小文字を問わない）と Headers 風オブジェクト（get メソッド）の両方に対応する。
// 値は秒数または HTTP 日付。読めない・存在しない場合は null（= Retry-After なし）を返す。
describe('getRetryAfterDelayMs', () => {
  it('should read Retry-After from direct headers', () => {
    expect(
      getRetryAfterDelayMs({
        headers: { 'retry-after': '180' },
      }),
    ).toBe(180_000);
  });

  it('should read Retry-After from response headers', () => {
    expect(
      getRetryAfterDelayMs({
        response: { headers: { 'retry-after': '180' } },
      }),
    ).toBe(180_000);
  });

  it('should read Retry-After from Headers-like objects', () => {
    expect(
      getRetryAfterDelayMs({
        headers: {
          get: (name: string) => (name === 'retry-after' ? '180' : null),
        },
      }),
    ).toBe(180_000);
  });

  it('should read Retry-After case-insensitively from plain objects', () => {
    expect(
      getRetryAfterDelayMs({
        headers: { 'Retry-After': '180' },
      }),
    ).toBe(180_000);
  });

  // 【補足】偽タイマーで現在時刻を固定し、3 分後の日付が 180,000ms に換算されることを確認する。
  it('should read HTTP-date Retry-After values', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));

    try {
      expect(
        getRetryAfterDelayMs({
          headers: { 'retry-after': 'Thu, 01 Jan 2026 00:03:00 GMT' },
        }),
      ).toBe(180_000);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】過去の日付は「今すぐ再試行してよい」ので 0（null ではない点に注意）。
  it('should return 0 for past HTTP-date Retry-After values', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:03:00.000Z'));

    try {
      expect(
        getRetryAfterDelayMs({
          headers: { 'retry-after': 'Thu, 01 Jan 2026 00:00:00 GMT' },
        }),
      ).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('should ignore malformed and nullish Retry-After header shapes', () => {
    expect(
      getRetryAfterDelayMs({
        headers: { 'retry-after': 'not a retry-after value' },
      }),
    ).toBeNull();
    expect(getRetryAfterDelayMs({ headers: null })).toBeNull();
    expect(
      getRetryAfterDelayMs({ response: { headers: undefined } }),
    ).toBeNull();
  });

  it('should cap oversized numeric Retry-After at the setTimeout ceiling', () => {
    // 30 days in seconds → 2.592e9 ms, which exceeds the signed 32-bit
    // setTimeout limit and would otherwise fire immediately.
    // 30 日を秒で表すと 2.592e9 ミリ秒になり、setTimeout の上限（符号付き 32 ビット整数 = 2,147,483,647ms ≒ 24.8 日）を
    // 超える。上限を超えた値を setTimeout に渡すと Node.js は 1ms として扱い、即座に発火してしまうため上限で切る。
    expect(
      getRetryAfterDelayMs({ headers: { 'retry-after': '2592000' } }),
    ).toBe(2_147_483_647);
  });

  it('should reject non-RFC numeric Retry-After shapes', () => {
    // Number() would accept these (16, 1000) but RFC 7231 allows decimal
    // digits only; they are not valid HTTP-dates either, so the result is null.
    // Number() ならこれらを（16、1000 として）受け付けてしまうが、RFC 7231 が許すのは 10 進数の数字だけ。
    // HTTP 日付としても不正なので、結果は null になる。
    expect(
      getRetryAfterDelayMs({ headers: { 'retry-after': '0x10' } }),
    ).toBeNull();
    expect(
      getRetryAfterDelayMs({ headers: { 'retry-after': '1e3' } }),
    ).toBeNull();
  });

  // 【補足】RFC 上は整数秒だが、小数秒（'1.5'）は寛容に受け付けて 1500ms とする。
  it('should honor fractional Retry-After seconds', () => {
    expect(getRetryAfterDelayMs({ headers: { 'retry-after': '1.5' } })).toBe(
      1500,
    );
  });

  it('should cap far-future HTTP-date Retry-After at the setTimeout ceiling', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));

    try {
      expect(
        getRetryAfterDelayMs({
          headers: { 'retry-after': 'Fri, 01 Jan 2100 00:00:00 GMT' },
        }),
      ).toBe(2_147_483_647);
    } finally {
      vi.useRealTimers();
    }
  });
});

// 【補足】極端な attempt 値や maxDelayMs でも計算がオーバーフロー（Infinity / NaN）せず、
// setTimeout の上限（2,147,483,647ms）を超えないことの確認。persistent モード等で試行回数が非常に大きくなり得るため。
describe('getRetryDelayMs - exponential overflow', () => {
  it('clamps to maxDelayMs for very large attempt counts without overflowing', () => {
    // attempt high enough that 2^(attempt-1) would be Infinity if uncapped.
    // 上限を掛けなければ 2^(attempt-1) が Infinity になるほど大きな attempt。
    expect(
      getRetryDelayMs({
        attempt: 5000,
        initialDelayMs: 1000,
        maxDelayMs: 300_000,
      }),
    ).toBe(300_000);
  });

  it('clamps to the setTimeout ceiling when maxDelayMs itself is oversized', () => {
    // A caller-supplied maxDelayMs above the 32-bit setTimeout limit must not
    // let the exponential delay overflow the timer.
    // 呼び出し側が 32 ビットの setTimeout 上限を超える maxDelayMs を指定しても、指数的な待機時間でタイマーを
    // あふれさせてはならない。
    expect(
      getRetryDelayMs({
        attempt: 5000,
        initialDelayMs: 1000,
        maxDelayMs: 5_000_000_000,
      }),
    ).toBe(2_147_483_647);
  });

  it('clamps jitter to the setTimeout ceiling when maxDelayMs is oversized', () => {
    // Max positive jitter on a maxed-out exponential must still not exceed the
    // setTimeout ceiling.
    // 上限に達した指数値に最大のプラス方向ジッターを足しても、setTimeout の上限を超えてはならない。
    expect(
      getRetryDelayMs({
        attempt: 5000,
        initialDelayMs: 1000,
        maxDelayMs: 5_000_000_000,
        jitterRatio: 0.3,
        random: () => 1,
      }),
    ).toBe(2_147_483_647);
  });
});
