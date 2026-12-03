/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: slow-test-host.ts の isSlowTestHost() のテスト。
// RUNNER_NAME による判定と、ロードアベレージによるフォールバック判定（並列度の半分が境界）を検証する。

import * as os from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { isSlowTestHost } from './slow-test-host.js';

// 【補足】node:os モジュールをモック化する。importOriginal で本物を読み込み、loadavg と availableParallelism だけを
// 差し替える（他の関数は本物のまま）。実マシンの負荷に結果が左右されないようにするため。
// vi.mock はファイル先頭へ巻き上げ（hoist）られ、import より先に適用される。
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return {
    ...actual,
    loadavg: vi.fn(() => [0, 0, 0]),
    availableParallelism: vi.fn(() => 64),
  };
});

// Mirrors packages/cli/src/test-utils/slow-test-host.test.ts; keep both in sync.
// packages/cli/src/test-utils/slow-test-host.test.ts と同じ内容。両方を同期させること。
describe('isSlowTestHost', () => {
  const initialRunnerName = process.env['RUNNER_NAME'];

  // 【補足】各テスト前に「負荷 0・64 並列」の空いたホストへ戻し、テスト後は RUNNER_NAME を元の値に復元する。
  // CI 上で本物の RUNNER_NAME が設定されていても、他のテストに影響しないようにするため。
  beforeEach(() => {
    vi.mocked(os.loadavg).mockReturnValue([0, 0, 0]);
    vi.mocked(os.availableParallelism).mockReturnValue(64);
  });

  afterEach(() => {
    if (initialRunnerName === undefined) {
      delete process.env['RUNNER_NAME'];
    } else {
      process.env['RUNNER_NAME'] = initialRunnerName;
    }
  });

  it('treats the ecs-qwen pool as slow regardless of load', () => {
    process.env['RUNNER_NAME'] = 'ecs-qwen-runner-64c-01';
    expect(isSlowTestHost()).toBe(true);
  });

  it('treats a saturated host as slow without RUNNER_NAME', () => {
    delete process.env['RUNNER_NAME'];
    vi.mocked(os.loadavg).mockReturnValue([96, 0, 0]);
    expect(isSlowTestHost()).toBe(true);
  });

  it('treats a contended shared host as slow without RUNNER_NAME', () => {
    delete process.env['RUNNER_NAME'];
    vi.mocked(os.loadavg).mockReturnValue([40, 0, 0]);
    expect(isSlowTestHost()).toBe(true);
  });

  // 【補足】境界値テスト: 64 並列の半分 = 32。31.9 なら速い、32 ちょうどなら遅い（>= 判定）ことを確認する。
  it('splits at half the available parallelism without RUNNER_NAME', () => {
    delete process.env['RUNNER_NAME'];
    vi.mocked(os.loadavg).mockReturnValue([31.9, 0, 0]);
    expect(isSlowTestHost()).toBe(false);
    vi.mocked(os.loadavg).mockReturnValue([32, 0, 0]);
    expect(isSlowTestHost()).toBe(true);
  });

  // 【補足】小さなマシン（8 並列）でも、半分の 4 が境界になることを確認する（固定値ではなく比率で判定している証拠）。
  it('splits at half the available parallelism on an 8-core host', () => {
    delete process.env['RUNNER_NAME'];
    vi.mocked(os.availableParallelism).mockReturnValue(8);
    vi.mocked(os.loadavg).mockReturnValue([3.9, 0, 0]);
    expect(isSlowTestHost()).toBe(false);
    vi.mocked(os.loadavg).mockReturnValue([4, 0, 0]);
    expect(isSlowTestHost()).toBe(true);
  });

  it('keeps an unsaturated host fast without RUNNER_NAME', () => {
    delete process.env['RUNNER_NAME'];
    vi.mocked(os.loadavg).mockReturnValue([2, 0, 0]);
    expect(isSlowTestHost()).toBe(false);
  });
});
