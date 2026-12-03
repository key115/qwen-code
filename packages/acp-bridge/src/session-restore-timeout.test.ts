/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SESSION_RESTORE_TIMEOUT_MS,
  MAX_SESSION_RESTORE_TIMEOUT_MS,
  resolveSessionRestoreTimeoutMs,
  restoreRetryAfterSeconds,
} from './session-restore-timeout.js';

// 【補足】このファイルの役割: packages/acp-bridge/src/session-restore-timeout.ts の単体テスト。
// - restoreRetryAfterSeconds(): 復元予算（ms）から Retry-After ヘッダー用の秒数を 5〜120 秒にクランプして算出
// - resolveSessionRestoreTimeoutMs(): 起動オプション（sessionRestoreTimeoutMs / initializeTimeoutMs）から
//   実際に使う復元予算を決め、不正値なら TypeError で起動を止める
// 本番では packages/cli/src/serve/server.ts・run-qwen-serve.ts（予算の確定）と
// packages/cli/src/serve/server/error-response.ts・acp-http/dispatch.ts（Retry-After 付与）が使う。

// 【補足】不正なタイムアウト値の一覧: 0・負数・小数・NaN・無限大・setTimeout 上限（2^31-1）超え。
// 下の it.each で両方のオプションについてそれぞれ TypeError になることを確認する。
const INVALID_TIMEOUTS = [
  0,
  -1,
  1.5,
  Number.NaN,
  Number.POSITIVE_INFINITY,
  MAX_SESSION_RESTORE_TIMEOUT_MS + 1,
];

// 【補足】it.each はテーブル駆動テスト（JUnit の @ParameterizedTest に相当）。テスト名の
// $budgetMs / $expected は各行のオブジェクトのプロパティで置換される。
describe('restoreRetryAfterSeconds', () => {
  it.each([
    { budgetMs: 60_000, expected: 60 },
    // Floor: an explicit sub-5s budget is honored by the resolver, but a hint
    // shorter than the ordinary cadence helps nobody.
    // 下限: 5 秒未満の予算も明示指定ならリゾルバ（resolveSessionRestoreTimeoutMs）は受け入れるが、
    // 通常の再試行間隔（5 秒）より短いヒントは誰の役にも立たない。
    { budgetMs: 20, expected: 5 },
    { budgetMs: 5_000, expected: 5 },
    // Ceiling: a very long configured budget must not advertise an absurd wait.
    // 上限: 非常に長い予算が設定されていても、非現実的な待ち時間を通知してはならない。
    { budgetMs: 300_000, expected: 120 },
    { budgetMs: MAX_SESSION_RESTORE_TIMEOUT_MS, expected: 120 },
  ])(
    'clamps a $budgetMs ms budget to $expected s',
    ({ budgetMs, expected }) => {
      expect(restoreRetryAfterSeconds(budgetMs)).toBe(expected);
    },
  );
});

// 【補足】優先順位（明示指定 > initialize 予算と既定 60 秒の大きい方）と、値の検証を確認するグループ。
describe('resolveSessionRestoreTimeoutMs', () => {
  // 【補足】上限値ちょうど（2^31-1）は有効値として受け入れること（境界値テスト）。
  it('accepts exactly the maximum restore timeout', () => {
    // The boundary is load-bearing, not decorative: `scheduled-task-keepalive`
    // treats `ms === MAX` as still-timed and `server.ts` uses `MAX + 1` as its
    // disable sentinel, so an off-by-one here would reject the largest legal
    // `setTimeout` delay at boot.
    //
    // 日本語
    // この境界は飾りではなく実際に意味を持つ: `scheduled-task-keepalive` は `ms === MAX` を
    // まだタイムアウト付きとして扱い、`server.ts` は `MAX + 1` を「無効化」を表す番兵値（sentinel）
    // として使う。そのためここで 1 ずれる（off-by-one）と、起動時に合法な最大の `setTimeout`
    // 遅延値を拒否してしまう。
    expect(
      resolveSessionRestoreTimeoutMs({
        sessionRestoreTimeoutMs: MAX_SESSION_RESTORE_TIMEOUT_MS,
      }),
    ).toBe(MAX_SESSION_RESTORE_TIMEOUT_MS);
    expect(
      resolveSessionRestoreTimeoutMs({
        initializeTimeoutMs: MAX_SESSION_RESTORE_TIMEOUT_MS,
      }),
    ).toBe(MAX_SESSION_RESTORE_TIMEOUT_MS);
  });

  // 【補足】何も指定されなければ既定値（60 秒）。
  it('uses the restore default when no related timeout is configured', () => {
    expect(resolveSessionRestoreTimeoutMs({})).toBe(
      DEFAULT_SESSION_RESTORE_TIMEOUT_MS,
    );
  });

  // 【補足】子プロセス初期化（initialize）の予算が既定より長ければ、復元予算もそれに合わせて引き上げる
  // （復元は子プロセス起動を伴うので、それより短いと必ずタイムアウトするため）。
  it('lets a longer initialize timeout raise the restore budget', () => {
    expect(
      resolveSessionRestoreTimeoutMs({ initializeTimeoutMs: 90_000 }),
    ).toBe(90_000);
  });

  it('never lets an initialize timeout lower the restore budget', () => {
    // Regression for #8678: a deployment that tightened the child startup
    // check must not inherit a sub-default restore deadline.
    //
    // 日本語
    // #8678 の退行（regression）テスト: 子プロセス起動チェックを厳しく（短く）した環境が、
    // 既定値より短い復元期限まで引き継いではならない。
    expect(
      resolveSessionRestoreTimeoutMs({ initializeTimeoutMs: 10_000 }),
    ).toBe(DEFAULT_SESSION_RESTORE_TIMEOUT_MS);
  });

  // 【補足】復元タイムアウトの明示指定は initialize 予算より優先される。
  it('prefers the explicit restore timeout', () => {
    expect(
      resolveSessionRestoreTimeoutMs({
        initializeTimeoutMs: 25_000,
        sessionRestoreTimeoutMs: 90_000,
      }),
    ).toBe(90_000);
  });

  // 【補足】明示指定なら既定値より短い値でもそのまま尊重する（引き下げ禁止は initialize 由来の場合だけ）。
  it('honors an explicit restore timeout below the default', () => {
    expect(
      resolveSessionRestoreTimeoutMs({
        initializeTimeoutMs: 90_000,
        sessionRestoreTimeoutMs: 5_000,
      }),
    ).toBe(5_000);
  });

  // 【補足】不正値はどちらのオプション経由でも TypeError で拒否する（黙って既定値に落とさない）。
  // テスト名の %s は配列要素の値で置換される。
  it.each(INVALID_TIMEOUTS)(
    'rejects invalid restore timeout %s',
    (sessionRestoreTimeoutMs) => {
      expect(() =>
        resolveSessionRestoreTimeoutMs({ sessionRestoreTimeoutMs }),
      ).toThrow(TypeError);
    },
  );

  it.each(INVALID_TIMEOUTS)(
    'rejects invalid initialize timeout fallback %s',
    (initializeTimeoutMs) => {
      expect(() =>
        resolveSessionRestoreTimeoutMs({ initializeTimeoutMs }),
      ).toThrow(TypeError);
    },
  );
});
