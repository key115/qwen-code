/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MAX_JOURNAL_BYTES,
  DEFAULT_MAX_JOURNAL_EVENTS,
  normalizeJournalGrowthPoolBytes,
  normalizeMaxJournalBytes,
  normalizeMaxJournalEvents,
} from './replayWindowLimits.js';

// 【補足】このファイルの役割: packages/acp-bridge/src/replayWindowLimits.ts のオプション値検証関数
// （normalize*）の単体テスト。ライブジャーナル（進行中ターンのイベント記録）のイベント数・バイト数上限と、
// デーモン全体の適応成長プールのバイト数を検証する。
// 共通方針: undefined → 既定値（成長プールのみ undefined のまま＝無効）、正の安全な整数 → そのまま、
// それ以外（0・負数・小数・NaN・無限大・安全な整数範囲外）→ TypeError。
// これらは compactionEngine.ts、session-control-plane.ts、packages/cli/src/serve/run-qwen-serve.ts で
// 起動時のオプション検証に使われ、不正な CLI フラグ値を早期に弾く役割を持つ。

describe('normalizeJournalGrowthPoolBytes', () => {
  // 【補足】成長プールだけは既定値を補わず undefined を返す（適応成長を無効にする意味を持つ）。
  it('treats undefined as "growth disabled"', () => {
    expect(normalizeJournalGrowthPoolBytes(undefined)).toBeUndefined();
  });

  it('accepts valid safe integers', () => {
    expect(normalizeJournalGrowthPoolBytes(1)).toBe(1);
    expect(normalizeJournalGrowthPoolBytes(8 * 1024 * 1024)).toBe(
      8 * 1024 * 1024,
    );
    expect(normalizeJournalGrowthPoolBytes(Number.MAX_SAFE_INTEGER)).toBe(
      Number.MAX_SAFE_INTEGER,
    );
  });

  it.each([
    ['zero', 0],
    ['a negative', -1],
    ['a fraction', 1.5],
    ['NaN', Number.NaN],
    ['positive infinity', Number.POSITIVE_INFINITY],
    ['negative infinity', Number.NEGATIVE_INFINITY],
    ['an unsafe integer', Number.MAX_SAFE_INTEGER + 1],
  ])('rejects %s', (_name, value) => {
    // 【補足】it.each のパラメータ化テスト。%s に表の 1 列目（名前）が入る。
    // Number.MAX_SAFE_INTEGER（2^53-1）を超えると整数を正確に表せないため不正扱い。
    expect(() => normalizeJournalGrowthPoolBytes(value)).toThrow(TypeError);
    expect(() => normalizeJournalGrowthPoolBytes(value)).toThrow(
      /positive safe integer/,
    );
  });
});

// 【補足】ジャーナルのイベント数上限。undefined なら DEFAULT_MAX_JOURNAL_EVENTS（1 万件）。
describe('normalizeMaxJournalEvents', () => {
  it('defaults when undefined', () => {
    expect(normalizeMaxJournalEvents(undefined)).toBe(
      DEFAULT_MAX_JOURNAL_EVENTS,
    );
  });

  it('accepts valid safe integers', () => {
    expect(normalizeMaxJournalEvents(1)).toBe(1);
    expect(normalizeMaxJournalEvents(Number.MAX_SAFE_INTEGER)).toBe(
      Number.MAX_SAFE_INTEGER,
    );
  });

  it.each([
    ['zero', 0],
    ['a negative', -1],
    ['a fraction', 1.5],
    ['NaN', Number.NaN],
    ['positive infinity', Number.POSITIVE_INFINITY],
    ['negative infinity', Number.NEGATIVE_INFINITY],
    ['an unsafe integer', Number.MAX_SAFE_INTEGER + 1],
  ])('rejects %s', (_name, value) => {
    expect(() => normalizeMaxJournalEvents(value)).toThrow(
      /positive safe integer/,
    );
  });
});

// 【補足】ジャーナルのバイト数上限。undefined なら DEFAULT_MAX_JOURNAL_BYTES（8 MiB）。
describe('normalizeMaxJournalBytes', () => {
  it('defaults when undefined', () => {
    expect(normalizeMaxJournalBytes(undefined)).toBe(DEFAULT_MAX_JOURNAL_BYTES);
  });

  it('accepts valid safe integers', () => {
    expect(normalizeMaxJournalBytes(1)).toBe(1);
    expect(normalizeMaxJournalBytes(Number.MAX_SAFE_INTEGER)).toBe(
      Number.MAX_SAFE_INTEGER,
    );
  });

  it.each([
    ['zero', 0],
    ['a negative', -1],
    ['a fraction', 1.5],
    ['NaN', Number.NaN],
    ['positive infinity', Number.POSITIVE_INFINITY],
    ['negative infinity', Number.NEGATIVE_INFINITY],
    ['an unsafe integer', Number.MAX_SAFE_INTEGER + 1],
  ])('rejects %s', (_name, value) => {
    expect(() => normalizeMaxJournalBytes(value)).toThrow(
      /positive safe integer/,
    );
  });
});
