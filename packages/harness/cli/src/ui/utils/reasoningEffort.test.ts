/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: reasoningEffort.ts（推論強度＝reasoning effort の表示・既定値決定）の単体テスト。
// 推論強度とは、モデルに「どれだけ深く考えさせるか（thinking）」の段階（none/low/medium/high/xhigh/max）。
// 対象関数は /model のモデル選択画面やフッターの強度ゲージ（■■■□□）などの表示に使われる。
// モデルのメタデータ（efforts・supports_disabled・default_effort）は API 由来で形がまちまちなので、
// 各パターンで「表示が誤解を招かないか」を確認している。

import { describe, expect, it } from 'vitest';
import {
  formatDefaultEffortInline,
  formatEffortMeter,
  getDefaultReasoningEffort,
} from './reasoningEffort.js';
import { figures } from './figures.js';

// 【補足】getDefaultReasoningEffort: モデルの既定強度を決める。
// 「無効化（none）も選べる」ことと「既定が無効」であることを混同しないかを検証する。
describe('getDefaultReasoningEffort', () => {
  // 【補足】none が選択肢にあるだけなら、既定は none 以外の最初の強度（medium）になること。
  it('prefers an enabled effort when disabled thinking is only an option', () => {
    expect(
      getDefaultReasoningEffort({
        efforts: ['none', 'medium'],
        supports_disabled: true,
      }),
    ).toBe('medium');
  });

  // 【補足】メタデータが明示的に default_effort: 'none' を指定したら、それを尊重すること。
  it('keeps an explicit disabled default when provided by metadata', () => {
    expect(
      getDefaultReasoningEffort({
        efforts: ['none', 'medium'],
        default_effort: 'none',
        supports_disabled: true,
      }),
    ).toBe('none');
  });

  // 【補足】段階リストが空で「無効化できる」だけのモデルは既定値なし（undefined）。none を捏造しない。
  it('does not treat disable-only metadata as default disabled', () => {
    expect(
      getDefaultReasoningEffort({ efforts: [], supports_disabled: true }),
    ).toBeUndefined();
  });
});

// 【補足】formatDefaultEffortInline: 既定強度を「medium effort」のような短い文言にする関数。
describe('formatDefaultEffortInline', () => {
  // 【補足】強度情報の無いモデルでは文言を出さない（undefined）。
  it('returns undefined when the model has no effort metadata', () => {
    expect(formatDefaultEffortInline({})).toBeUndefined();
  });

  // 【補足】思考の有効/無効しか切り替えられないモデルは 'enabled effort' と表示する。
  it('uses enabled effort for enable/disable-only models', () => {
    expect(
      formatDefaultEffortInline({ efforts: [], supports_disabled: true }),
    ).toBe('enabled effort');
  });

  // 【補足】段階を持つモデルは既定段階名 + ' effort' を表示する。
  it('uses the default thinking tier when the model has effort levels', () => {
    expect(
      formatDefaultEffortInline({
        efforts: ['low', 'medium', 'high'],
        default_effort: 'medium',
        supports_disabled: true,
      }),
    ).toBe('medium effort');
  });
});

// 【補足】formatEffortMeter: 固定幅（ここでは 5 マス）のゲージ文字列を作る関数。
// figures.meterFilled / meterEmpty は塗り/空マスの記号。
describe('formatEffortMeter', () => {
  const ALL = [
    'none',
    'low',
    'medium',
    'high',
    'xhigh',
    'max',
  ] as const;
  // 【補足】as const で配列を読み取り専用のリテラル型（'none' | 'low' | ... のタプル）にしている。
  // 下の (typeof ALL)[number] はその要素型（ユニオン型）を取り出す TypeScript の書き方。

  it('keeps xhigh and max distinct on a six-level model', () => {
    // `none` is not a rung on the ladder, so five cells are enough for the five
    // real levels. Counting it would clamp the top two to the same full bar.
    // none は強度の 1 段階には数えないので、実際の 5 段階には 5 マスで足りる。
    // none も数えると、上位 2 段階の表示が同じ満杯のバーになってしまう。
    expect(formatEffortMeter(ALL, 'xhigh', 5)).not.toEqual(
      formatEffortMeter(ALL, 'max', 5),
    );
    expect(formatEffortMeter(ALL, 'max', 5)).toEqual(
      figures.meterFilled.repeat(5),
    );
  });

  // 【補足】low=1 マス … max=5 マスと、弱い順に 1 段階ごとに 1 マス増えること。
  it('fills one cell per level from the weakest thinking level up', () => {
    const filled = (effort: (typeof ALL)[number]) =>
      formatEffortMeter(ALL, effort, 5).split('').filter((c) => c === figures.meterFilled)
        .length;
    expect(filled('low')).toBe(1);
    expect(filled('medium')).toBe(2);
    expect(filled('high')).toBe(3);
    expect(filled('xhigh')).toBe(4);
    expect(filled('max')).toBe(5);
  });

  // 【補足】none（思考無効）は全マス空で表示する。
  it('renders none as an empty gauge', () => {
    expect(formatEffortMeter(ALL, 'none', 5)).toEqual(
      figures.meterEmpty.repeat(5),
    );
  });

  // 【補足】段階の少ないモデルでも幅は 5 文字にそろえる（足りない分は空白で埋める）。
  // 幅がモデルごとに変わると一覧表示の列がずれるため。
  it('pads to the requested width when the model has fewer levels', () => {
    expect(formatEffortMeter(['none', 'low', 'high'], 'high', 5)).toHaveLength(5);
  });
});
