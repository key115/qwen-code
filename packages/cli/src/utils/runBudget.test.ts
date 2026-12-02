/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  GOAL_MAX_ACTIVE_MINUTES_CAP,
  GOAL_MAX_TURNS_CAP,
} from '@qwen-code/qwen-code-core';
import {
  RunBudgetEnforcer,
  parseDurationSeconds,
  validateGoalMaxActiveMinutes,
  validateGoalMaxTurns,
  validateGoalTokenBudget,
  validateMaxToolCalls,
  validateMaxWallTimeSetting,
} from './runBudget.js';

describe('parseDurationSeconds', () => {
  it.each([
    ['90', 90],
    ['90s', 90],
    ['30S', 30],
    ['  45  ', 45],
    ['5m', 300],
    ['1h', 3600],
    ['1.5h', 5400],
    ['1s', 1],
  ])('parses %s as %d seconds', (input, expected) => {
    expect(parseDurationSeconds(input)).toBeCloseTo(expected);
  });

  it.each(['', 'abc', '10x', '-5', '5 m s', 'NaN', '0', '0s', '0ms'])(
    'rejects invalid / non-positive input %s',
    (input) => {
      expect(() => parseDurationSeconds(input)).toThrow();
    },
  );

  it('rejects sub-second budgets — they fire before any model round-trip', () => {
    // Previously a tiny budget like `500ms` parsed cleanly and immediately
    // aborted the run on the next event-loop tick. That's a typo, not a
    // useful guardrail.
    //
    // 日本語
    // 以前は `500ms` のように短すぎる制限でも解析に成功し、
    // 次のイベントループの反復ですぐに実行が中断された。
    // そのような設定は有用な制限というより入力ミス。
    expect(() => parseDurationSeconds('500ms')).toThrow(/minimum/i);
    expect(() => parseDurationSeconds('1ms')).toThrow(/minimum/i);
    expect(() => parseDurationSeconds('0.5')).toThrow(/minimum/i);
  });

  it('rejects values larger than Node.js can safely time out on', () => {
    // The regex doesn't accept `d`, so `100d` fails as a format error;
    // `2400h` parses but exceeds MAX_WALL_TIME_SECONDS (~24.8d).
    //
    // 日本語
    // 正規表現は `d` を受け付けないため、`100d` は形式エラーになる。
    // `2400h` は解析できるが、MAX_WALL_TIME_SECONDS（約 24.8 日）を超える。
    expect(() => parseDurationSeconds('100d')).toThrow();
    expect(() => parseDurationSeconds('2400h')).toThrow();
  });
});

describe('validateMaxWallTimeSetting', () => {
  it('accepts -1 (unlimited sentinel)', () => {
    expect(validateMaxWallTimeSetting(-1)).toBe(-1);
  });

  it('accepts positive numbers at or above the 1s floor', () => {
    expect(validateMaxWallTimeSetting(60)).toBe(60);
    expect(validateMaxWallTimeSetting(1)).toBe(1);
  });

  it('rejects 0 (mirrors CLI flag behavior — 0 is a foot-gun)', () => {
    expect(() => validateMaxWallTimeSetting(0)).toThrow();
  });

  it('rejects sub-second values', () => {
    expect(() => validateMaxWallTimeSetting(0.5)).toThrow(/minimum/i);
    expect(() => validateMaxWallTimeSetting(0.001)).toThrow(/minimum/i);
  });

  it('rejects negatives other than -1', () => {
    expect(() => validateMaxWallTimeSetting(-2)).toThrow();
  });

  it('rejects Infinity and NaN', () => {
    expect(() =>
      validateMaxWallTimeSetting(Number.POSITIVE_INFINITY),
    ).toThrow();
    expect(() => validateMaxWallTimeSetting(Number.NaN)).toThrow();
  });

  it('rejects values larger than the Node.js timeout ceiling', () => {
    expect(() => validateMaxWallTimeSetting(3_000_000)).toThrow();
  });
});

describe('validateGoalTokenBudget', () => {
  it.each([-1, 1, 30_000_000, 300_000_000])(
    'accepts supported value %s',
    (value) => {
      expect(validateGoalTokenBudget(value)).toBe(value);
    },
  );

  it.each([0, -2, 1.5, 300_000_001, Number.NaN, Number.POSITIVE_INFINITY])(
    'rejects invalid value %s',
    (value) => {
      expect(() => validateGoalTokenBudget(value)).toThrow();
    },
  );

  it('rejects non-number settings values', () => {
    expect(() => validateGoalTokenBudget('5000')).toThrow();
  });
});

describe('validateGoalMaxTurns', () => {
  it.each([-1, 1, 20, GOAL_MAX_TURNS_CAP])(
    'accepts supported value %s',
    (value) => {
      expect(validateGoalMaxTurns(value)).toBe(value);
    },
  );

  it.each([
    0,
    -2,
    1.5,
    GOAL_MAX_TURNS_CAP + 1,
    Number.NaN,
    Number.POSITIVE_INFINITY,
  ])('rejects invalid value %s', (value) => {
    expect(() => validateGoalMaxTurns(value)).toThrow();
  });

  it('rejects non-number settings values', () => {
    expect(() => validateGoalMaxTurns('20')).toThrow();
  });

  it('says what to write instead of 0', () => {
    // The sibling budget setting learned this the hard way: 0 reads as "no
    // budget" to anyone who has not read the docs.
    //
    // 日本語
    // もう一方の上限設定では、文書を読んでいないユーザーが
    // 0 を「上限なし」と解釈しやすいことが問題になった。
    expect(() => validateGoalMaxTurns(0)).toThrow(/Use -1 to disable, not 0/);
  });
});

describe('validateGoalMaxActiveMinutes', () => {
  it.each([-1, 1, 30, GOAL_MAX_ACTIVE_MINUTES_CAP])(
    'accepts supported value %s',
    (value) => {
      expect(validateGoalMaxActiveMinutes(value)).toBe(value);
    },
  );

  it.each([
    0,
    -2,
    0.5,
    GOAL_MAX_ACTIVE_MINUTES_CAP + 1,
    Number.NaN,
    Number.POSITIVE_INFINITY,
  ])('rejects invalid value %s', (value) => {
    expect(() => validateGoalMaxActiveMinutes(value)).toThrow();
  });

  it('rejects non-number settings values', () => {
    expect(() => validateGoalMaxActiveMinutes('30')).toThrow();
  });
});

describe('validateMaxToolCalls', () => {
  it('accepts -1 (unlimited sentinel)', () => {
    expect(validateMaxToolCalls(-1)).toBe(-1);
  });

  it('accepts 0 (no-tool-calls-allowed sentinel)', () => {
    // Asymmetric with wall-time where 0 is fatal — for tool-calls, 0 means
    // "the first tick aborts", which is a legitimate "model must answer
    // without invoking tools" mode.
    //
    // 日本語
    // 実時間の上限に 0 を指定するとエラーになるが、ツール呼び出し回数の 0 には
    // 「最初の呼び出しで中断」の意味がある。
    // ツールを呼び出さずにモデルに回答させるために使える。
    expect(validateMaxToolCalls(0)).toBe(0);
  });

  it('accepts positive integers', () => {
    expect(validateMaxToolCalls(5)).toBe(5);
    expect(validateMaxToolCalls(1000)).toBe(1000);
  });

  it('rejects NaN — yargs coerces non-numeric flag values to NaN', () => {
    // `qwen -p '...' --max-tool-calls abc` would otherwise silently
    // disable the budget; the >= 0 gate in tickToolCall is false for NaN.
    //
    // 日本語
    // そのままでは `qwen -p '...' --max-tool-calls abc` によって
    // 上限が通知なしに無効になる。tickToolCall の >= 0 という条件は NaN では成立しない。
    expect(() => validateMaxToolCalls(Number.NaN)).toThrow();
  });

  it('rejects Infinity', () => {
    expect(() => validateMaxToolCalls(Number.POSITIVE_INFINITY)).toThrow();
  });

  it('rejects negatives other than -1', () => {
    // `--max-tool-calls=-5` (typo for `5`) would otherwise silently
    // disable the budget — the exact foot-gun the wall-time validator
    // was built to prevent.
    //
    // 日本語
    // `--max-tool-calls=-5`（`5` の入力ミス）でも、
    // そのままでは上限が通知なしに無効になる。
    // 実時間の検証処理が防いでいるのと同じ問題。
    expect(() => validateMaxToolCalls(-5)).toThrow();
    expect(() => validateMaxToolCalls(-2)).toThrow();
  });

  it('rejects fractional values', () => {
    expect(() => validateMaxToolCalls(1.5)).toThrow();
    expect(() => validateMaxToolCalls(0.5)).toThrow();
  });

  it('rejects values above the 1_000_000 ceiling (likely typo)', () => {
    // `1e10` (10_000_000_000) parses as a valid integer in JS, would
    // pass the `>= 0` gate forever, and silently disable the budget.
    // Fail loud at startup.
    //
    // 日本語
    // `1e10`（10_000_000_000）は JavaScript の有効な整数として解析され、
    // `>= 0` のチェックを通るため、実質的に上限を通知なしに無効にする。
    // 起動時にはっきり失敗を通知する。
    expect(() => validateMaxToolCalls(1_000_001)).toThrow();
    expect(() => validateMaxToolCalls(1e10)).toThrow();
  });
});

describe('RunBudgetEnforcer', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('allows up to maxToolCalls calls, aborts on the (N+1)th', () => {
    const ac = new AbortController();
    const enforcer = new RunBudgetEnforcer({ maxToolCalls: 1 }, ac);
    enforcer.tickToolCall();
    expect(ac.signal.aborted).toBe(false);
    enforcer.tickToolCall();
    expect(ac.signal.aborted).toBe(true);
    const exceeded = enforcer.getExceeded();
    expect(exceeded?.kind).toBe('tool-calls');
    expect(exceeded?.limit).toBe(1);
    expect(exceeded?.observed).toBe(2);
  });

  it('treats maxToolCalls=0 as "no tool calls allowed"', () => {
    const ac = new AbortController();
    const enforcer = new RunBudgetEnforcer({ maxToolCalls: 0 }, ac);
    enforcer.tickToolCall();
    expect(ac.signal.aborted).toBe(true);
    expect(enforcer.getExceeded()?.kind).toBe('tool-calls');
  });

  it('does not enforce when budget is -1 (unlimited)', () => {
    const ac = new AbortController();
    const enforcer = new RunBudgetEnforcer({ maxToolCalls: -1 }, ac);
    for (let i = 0; i < 50; i++) enforcer.tickToolCall();
    expect(ac.signal.aborted).toBe(false);
    expect(enforcer.getExceeded()).toBeNull();
  });

  it('fires wall-clock abort after maxWallTimeSeconds', () => {
    const ac = new AbortController();
    const enforcer = new RunBudgetEnforcer({ maxWallTimeSeconds: 5 }, ac);
    enforcer.start();
    vi.advanceTimersByTime(4999);
    expect(ac.signal.aborted).toBe(false);
    vi.advanceTimersByTime(2);
    expect(ac.signal.aborted).toBe(true);
    expect(enforcer.getExceeded()?.kind).toBe('wall-time');
  });

  it('stop() cancels a pending wall-clock timer', () => {
    const ac = new AbortController();
    const enforcer = new RunBudgetEnforcer({ maxWallTimeSeconds: 1 }, ac);
    enforcer.start();
    enforcer.stop();
    vi.advanceTimersByTime(10_000);
    expect(ac.signal.aborted).toBe(false);
    expect(enforcer.getExceeded()).toBeNull();
  });

  it('first-fence-wins: a later overrun does not clobber the original reason', () => {
    const ac = new AbortController();
    const enforcer = new RunBudgetEnforcer(
      { maxToolCalls: 0, maxWallTimeSeconds: 1 },
      ac,
    );
    enforcer.start();
    enforcer.tickToolCall();
    vi.advanceTimersByTime(2000);
    expect(enforcer.getExceeded()?.kind).toBe('tool-calls');
  });

  it('does not record a budget reason when the controller was already aborted by a third party (SIGINT race)', () => {
    const ac = new AbortController();
    const enforcer = new RunBudgetEnforcer({ maxToolCalls: 0 }, ac);
    // Simulate SIGINT landing first: the shared abortController already
    // fired before any budget tick. The enforcer must not retroactively
    // claim the abort as a budget overrun.
    //
    // 日本語
    // SIGINT が先に届いた場合を再現する。上限の確認より先に、
    // 共有の abortController が中断を通知している。
    // 上限の判定側は、後からその中断を上限超過にすり替えてはいけない。
    ac.abort();
    enforcer.tickToolCall();
    expect(enforcer.getExceeded()).toBeNull();
  });

  it('start() is idempotent — only one wall-clock timer is armed', () => {
    const ac = new AbortController();
    const enforcer = new RunBudgetEnforcer({ maxWallTimeSeconds: 5 }, ac);
    enforcer.start();
    enforcer.start();
    vi.advanceTimersByTime(5_001);
    expect(ac.signal.aborted).toBe(true);
    expect(enforcer.getExceeded()?.kind).toBe('wall-time');
  });
});
