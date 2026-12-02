/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_STOP_HOOK_BLOCK_CAP,
  MAX_STOP_HOOK_BLOCK_CAP,
  STOP_HOOK_BLOCK_CAP_ENV,
  appendStopHookBlockingCapWarning,
  formatStopHookBlockingCapWarning,
  normalizeStopHookBlockingCap,
  resolveStopHookBlockingCap,
} from './stopHookCap.js';

// 【補足】このファイルの役割: stopHookCap.ts の単体テスト。
// Stop / SubagentStop フックは「まだ終わるな」とブロックしてエージェントに続行させられるが、
// これが無限に繰り返されないよう連続ブロック回数に上限（cap）を設けている。上限値の正規化、
// 環境変数 QWEN_CODE_STOP_HOOK_BLOCK_CAP による上書き、上限到達時の警告文の生成を検証する。
// resolveStopHookBlockingCap は packages/core/src/config/config.ts で設定値から上限を決めるのに使われる。

describe('stop hook blocking cap', () => {
  // 【補足】テストで設定した環境変数を毎回消し、他のテストへ影響しないようにする。
  afterEach(() => {
    delete process.env[STOP_HOOK_BLOCK_CAP_ENV];
  });

  // 【補足】未指定・0・負数・NaN といった不正値は既定の上限値に置き換えられることを検証。
  it('normalizes invalid values to the default cap', () => {
    expect(normalizeStopHookBlockingCap(undefined)).toBe(
      DEFAULT_STOP_HOOK_BLOCK_CAP,
    );
    expect(normalizeStopHookBlockingCap(0)).toBe(DEFAULT_STOP_HOOK_BLOCK_CAP);
    expect(normalizeStopHookBlockingCap(-1)).toBe(DEFAULT_STOP_HOOK_BLOCK_CAP);
    expect(normalizeStopHookBlockingCap(Number.NaN)).toBe(
      DEFAULT_STOP_HOOK_BLOCK_CAP,
    );
  });

  // 【補足】設定値の小数は切り捨てて整数回にし、さらに最大値（MAX）で頭打ちにすることを検証。
  it('normalizes finite fractional config values down to whole iterations', () => {
    expect(normalizeStopHookBlockingCap(3.7)).toBe(3);
    expect(normalizeStopHookBlockingCap(100.9)).toBe(MAX_STOP_HOOK_BLOCK_CAP);
  });

  // 【補足】巨大な値を指定されても最大値に制限し、事実上無制限の Stop ループを防ぐことを検証。
  it('caps large integer values to avoid unbounded recursive Stop loops', () => {
    expect(normalizeStopHookBlockingCap(99999)).toBe(MAX_STOP_HOOK_BLOCK_CAP);
  });

  // 【補足】優先順位の検証: 環境変数の値が設定値より優先される。
  it('prefers the environment override over config', () => {
    process.env[STOP_HOOK_BLOCK_CAP_ENV] = '3';

    expect(resolveStopHookBlockingCap(12)).toBe(3);
  });

  // 【補足】環境変数は厳格に扱い、小数なら（設定値ではなく）既定値になることを検証。
  // 設定値の小数は切り捨てて受け入れる（下のテスト）のと扱いが異なる点に注意。
  it('rejects fractional environment overrides', () => {
    process.env[STOP_HOOK_BLOCK_CAP_ENV] = '1.5';

    expect(resolveStopHookBlockingCap(12)).toBe(DEFAULT_STOP_HOOK_BLOCK_CAP);
  });

  // 【補足】環境変数が無い場合、従来どおり設定値の小数は切り捨てで受け入れる（後方互換）ことを検証。
  it('preserves legacy fractional config values when no environment override is set', () => {
    expect(resolveStopHookBlockingCap(3.7)).toBe(3);
  });

  // 【補足】空文字の環境変数は「未設定」とみなし、設定値が使われることを検証。
  it('ignores an empty environment override', () => {
    process.env[STOP_HOOK_BLOCK_CAP_ENV] = '';

    expect(resolveStopHookBlockingCap(12)).toBe(12);
  });

  // 【補足】上限到達時の警告文にイベント名と回数が入り、1 回のときは単数形（time）になることを検証。
  it('formats warnings for the relevant hook event', () => {
    expect(formatStopHookBlockingCapWarning('Stop', 8)).toBe(
      'Stop hook blocked continuation 8 consecutive times; overriding and ending the turn.',
    );
    expect(formatStopHookBlockingCapWarning('SubagentStop', 2)).toContain(
      'SubagentStop hook blocked continuation 2 consecutive times',
    );
    expect(formatStopHookBlockingCapWarning('Stop', 1)).toBe(
      'Stop hook blocked continuation 1 consecutive time; overriding and ending the turn.',
    );
  });

  // 【補足】サブエージェントの表示出力に警告を追記する規則を検証: 警告なしなら元のまま、
  // 出力が空なら警告のみ、両方あれば空行（\n\n）で区切って連結する。
  it('appends cap warnings to visible subagent output', () => {
    expect(appendStopHookBlockingCapWarning('done', undefined)).toBe('done');
    expect(appendStopHookBlockingCapWarning('', 'warning')).toBe('warning');
    expect(appendStopHookBlockingCapWarning('done', 'warning')).toBe(
      'done\n\nwarning',
    );
  });
});
