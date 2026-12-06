/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { BRAND_FIXED_ENV_PREFIX } from '@qwen-code/core';

// 【補足】このファイルの役割: colorize.ts（chalk をラップした端末の色付けユーティリティ）のテスト。
//   - 'green' と 'ansi:green' が同じ ANSI 16 色の出力になること
//   - 明るい色（brightXxx / gray）が 256 色や RGB に変換されず、端末パレットの番号（90〜97）を保つこと
//   - GNU screen 内では True Color を 256 色に落とし、明示的な環境変数があれば落とさないこと
// colorize.ts はモジュール読み込み時に環境変数を見て chalk の色レベルを補正するため、
// 各テストは環境変数を差し替えてから動的 import（await import(...)）で読み込み直す。

// 【補足】vi.stubEnv で差し替えた環境変数を戻し、vi.resetModules でモジュールキャッシュを消す。
// これが無いと、前のテストで読み込んだ colorize.ts（と補正済みの chalk）が次のテストに残る。
afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

// 【補足】chalk.level = 3（True Color）に固定して比較する。テーマが色名 'green' を渡したとき、
// RGB 値に変換せず ANSI の緑（端末のテーマ色）で出ることを、前景・背景の両方で確認する。
// finally でレベルを戻すのは、chalk がプロセス共有の単一インスタンスで他テストに影響するため。
it.each(['foreground', 'background'] as const)(
  'renders the ANSI theme green color name as %s',
  async (type) => {
    const { default: chalk } = await import('chalk');
    const { colorize } = await import('./colorize.js');
    const originalLevel = chalk.level;
    chalk.level = 3;
    try {
      const expected =
        type === 'foreground' ? chalk.green('x') : chalk.bgGreen('x');
      expect(colorize('x', 'green', type)).toBe(expected);
      expect(colorize('x', 'ansi:green', type)).toBe(expected);
    } finally {
      chalk.level = originalLevel;
    }
  },
);

// 【補足】各色名と期待する SGR 番号（前景 90〜97、背景はその +10）の組。'ansi:' 接頭辞付きや大文字でも
// 同じパレット番号を保つ（ユーザーの端末配色が反映される）ことを検証する。
it.each([
  ['blackbright', 90],
  ['gray', 90],
  ['grey', 90],
  ['redbright', 91],
  ['greenbright', 92],
  ['yellowbright', 93],
  ['bluebright', 94],
  ['magentabright', 95],
  ['cyanbright', 96],
  ['whitebright', 97],
] as const)('preserves palette slot for %s', async (name, code) => {
  const { default: chalk } = await import('chalk');
  const { colorize } = await import('./colorize.js');
  const originalLevel = chalk.level;
  chalk.level = 3;
  try {
    for (const value of [name, `ansi:${name}`, name.toUpperCase()]) {
      expect(colorize('x', value, 'foreground')).toBe(`\x1b[${code}mx\x1b[39m`);
      expect(colorize('x', value, 'background')).toBe(`\x1b[${code + 10}mx\x1b[49m`);
    }
  } finally {
    chalk.level = originalLevel;
  }
});

// 【補足】GNU screen（環境変数 STY で判定、TMUX は空にして tmux ではないと示す）は True Color の
// SGR（\x1b[48;2;r;g;bm）を正しく中継できないため、chalk のレベルを 2（256 色、\x1b[48;5;Nm）に下げる。
describe('colorize GNU screen compatibility', () => {
  it('clamps truecolor output to 256-color inside GNU screen', async () => {
    vi.stubEnv('COLORTERM', 'truecolor');
    vi.stubEnv('TERM', 'screen-256color');
    vi.stubEnv('STY', '1234.pts-0.host');
    vi.stubEnv('TMUX', '');

    const { default: chalk } = await import('chalk');
    chalk.level = 3;

    const { CHALK_CLAMPED_FOR_GNU_SCREEN, colorize } = await import(
      './colorize.js'
    );
    const output = colorize('x', '#112233', 'background');

    expect(CHALK_CLAMPED_FOR_GNU_SCREEN).toBe(true);
    expect(chalk.level).toBe(2);
    expect(output).toContain('\x1b[48;5;');
    expect(output).not.toContain('\x1b[48;2;');
  });

  // 【補足】ユーザーが <ブランド接頭辞>SCREEN_TRUECOLOR=1 で明示的に要求した場合は、レベル 3 のまま
  // RGB（#112233 → 17;34;51）がそのまま出力されること。
  it('keeps truecolor output in GNU screen when explicitly requested', async () => {
    vi.stubEnv('COLORTERM', 'truecolor');
    vi.stubEnv('TERM', 'screen-256color');
    vi.stubEnv('STY', '1234.pts-0.host');
    vi.stubEnv('TMUX', '');
    vi.stubEnv(`${BRAND_FIXED_ENV_PREFIX}SCREEN_TRUECOLOR`, '1');

    const { default: chalk } = await import('chalk');
    chalk.level = 3;

    const { CHALK_CLAMPED_FOR_GNU_SCREEN, colorize } = await import(
      './colorize.js'
    );
    const output = colorize('x', '#112233', 'background');

    expect(CHALK_CLAMPED_FOR_GNU_SCREEN).toBe(false);
    expect(chalk.level).toBe(3);
    expect(output).toContain('\x1b[48;2;17;34;51m');
  });
});
