/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { performance } from 'node:perf_hooks';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSettleTimeout } from './settle-timeout.js';

// 【補足】このファイルの役割: settle-timeout.ts の createSettleTimeout() を検証する。
// performance.now() をモックして時計を自由に進め、各時点で返る待ち時間が
// min(待機ごとの上限, 締め切りまでの残り) かつ最低 1ms になることを確かめる。
// 開始時刻は常に 1_000ms に固定するので、締め切りは 1_000 + testMs - 1_000 = testMs になる。
beforeEach(() => {
  vi.spyOn(performance, 'now').mockReturnValue(1_000);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('createSettleTimeout', () => {
  // 【補足】開始直後の待ち時間。[ケース名, テストタイムアウト, 待機上限, 期待値] の表形式テスト。
  // 待機上限がテスト時間より長いときは、テスト時間 - 1 秒（報告用の余裕）に切り詰められる。
  it.each([
    ['ordinary host', 15_000, 10_000, 10_000],
    ['loaded non-ECS host', 15_000, 45_000, 14_000],
    ['ECS host', 60_000, 45_000, 45_000],
    ['explicit test ceiling', 30_000, 45_000, 29_000],
  ])('leaves reporting headroom on an %s', (_, testMs, waitMs, expected) => {
    expect(createSettleTimeout(testMs, waitMs)()).toBe(expected);
  });

  // 【補足】時間が経つほど残り時間が減り、連続する待機が同じ締め切りを共有すること。
  it('shares the deadline across setup and sequential helper waits', () => {
    const remaining = createSettleTimeout(30_000, 45_000);
    vi.mocked(performance.now).mockReturnValue(3_000);
    expect(remaining()).toBe(27_000);

    vi.mocked(performance.now).mockReturnValue(23_000);
    expect(remaining()).toBe(7_000);

    vi.mocked(performance.now).mockReturnValue(29_000);
    expect(remaining()).toBe(1_000);
  });

  // 【補足】残り時間が十分あるうちは、待機ごとの上限（45 秒）が効くこと。
  it('retains the per-wait cap while time remains in the test', () => {
    const remaining = createSettleTimeout(60_000, 45_000);
    vi.mocked(performance.now).mockReturnValue(6_000);
    expect(remaining()).toBe(45_000);
    vi.mocked(performance.now).mockReturnValue(21_000);
    expect(remaining()).toBe(39_000);
  });

  // 【補足】締め切りを過ぎても 0 や負数ではなく 1ms を返し、アサーションを 1 回は試せること。
  it('gives the current assertion one attempt after the budget is exhausted', () => {
    const remaining = createSettleTimeout(15_000, 45_000);
    vi.mocked(performance.now).mockReturnValue(15_000);
    expect(remaining()).toBe(1);
    vi.mocked(performance.now).mockReturnValue(20_000);
    expect(remaining()).toBe(1);
  });

  // 【補足】createSettleTimeout() を呼び直せば新しい締め切りになること（次のテストやリトライ用）。
  it('starts a fresh deadline for the next test or retry', () => {
    const previous = createSettleTimeout(15_000, 45_000);
    vi.mocked(performance.now).mockReturnValue(20_000);
    const next = createSettleTimeout(15_000, 45_000);
    expect(previous()).toBe(1);
    expect(next()).toBe(14_000);
  });

  // 【補足】テストが Date.now()（壁時計）を 1 時間進めても、performance.now() 基準なので影響しないこと。
  it('does not consume the deadline when a test changes the wall clock', () => {
    const remaining = createSettleTimeout(15_000, 45_000);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 3_600_000);
    expect(remaining()).toBe(14_000);
  });

  // 【補足】testTimeout が 0（無効）の場合も、待機ごとの上限は保たれること。
  it('retains the per-wait cap when the test timeout is disabled', () => {
    const remaining = createSettleTimeout(0, 45_000);
    vi.mocked(performance.now).mockReturnValue(1_000_000);
    expect(remaining()).toBe(45_000);
  });
});
