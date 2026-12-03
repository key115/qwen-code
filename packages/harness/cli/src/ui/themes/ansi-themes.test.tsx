/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 組み込みの ANSI テーマ（builtin/dark/ansi-dark.ts の ANSI と builtin/light/ansi-light.ts の ANSILight）のテスト。
// ANSI テーマは「端末自身の 16 色パレット（'red' 'cyan' などの色名）だけを使う」テーマで、
// ユーザーの端末配色に馴染ませるために #RRGGBB や 256 色を一切出力してはいけない。
// テーマ定義・themeManager（theme-manager.ts）経由の取得・実際の Ink 描画出力の 3 段階で、
// RGB や拡張色が紛れ込んでいないかを確認する。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import chalk from 'chalk';
import { Box, Text } from 'ink';
import { ANSI } from './builtin/dark/ansi-dark.js';
import { ANSILight } from './builtin/light/ansi-light.js';
import { ansiTheme, INK_SUPPORTED_NAMES, Theme } from './theme.js';
import { themeManager } from './theme-manager.js';
import { renderToAnsiString } from '../utils/staticRender.js';
import { ModelSpinner } from '../components/ModelSpinner.js';
import { SettingsContext } from '../contexts/SettingsContext.js';
import { createMockSettings } from '../../test-utils/settings.js';

// The shared test alias discards colors. Exercise the real ANSI tokenizer.
// 共通のテスト用エイリアスは色を取り除くため、実際の ANSI トークナイザーを使う。
// 【補足】vi.mock で '@alcalzone/ansi-tokenize'（Ink が出力の ANSI エスケープを解析するライブラリ）を本物の実装に差し替えている。
// 動的 import と createRequire で実パッケージの build/index.js を直接読み込む。
vi.mock('@alcalzone/ansi-tokenize', async () => {
  const { createRequire } = await import('node:module');
  const { pathToFileURL } = await import('node:url');
  const packageJson = createRequire(import.meta.url).resolve(
    '@alcalzone/ansi-tokenize/package.json',
  );
  return import(new URL('./build/index.js', pathToFileURL(packageJson)).href);
});

// Reflect all fields, including the protected syntax style map, so newly added
// tokens cannot silently reintroduce RGB defaults into a palette-only theme.
// 保護された構文スタイルの対応表を含む全フィールドを調べる。
// トークンを追加したとき、パレットだけを使うテーマに RGB の既定値が気付かないうちに戻るのを防ぐ。
// 【補足】テーマオブジェクトを再帰的にたどり、すべての文字列値を [パス, 色] の組として列挙する。name/type は色ではないので除外。
function colorEntries(value: unknown, path = ''): Array<[string, string]> {
  if (typeof value === 'string') return [[path, value]];
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, child]) =>
    key === 'name' || key === 'type'
      ? []
      : colorEntries(child, `${path}.${key}`),
  );
}

// 【補足】列挙した色がすべて「空文字（端末既定色）」か「Ink が理解できる色名」であり、#・rgb・ansi256 を含まないことを検証する。
function expectPaletteOnly(value: unknown): void {
  const entries = colorEntries(value);
  expect(entries.length).toBeGreaterThan(0);
  expect(
    entries.filter(
      ([, color]) => color !== '' && !INK_SUPPORTED_NAMES.has(color),
    ),
  ).toEqual([]);
  expect(entries.filter(([, color]) => /#|rgb|ansi256/i.test(color))).toEqual(
    [],
  );
}

// 【補足】実際の描画結果から SGR（Select Graphic Rendition、`ESC[...m` 形式の色・装飾指定）を抜き出し、
// 拡張色（38/48 で始まる 256 色・フルカラー指定）が出ていないことを確認する。
function expectBasicSgr(output: string): void {
  // eslint-disable-next-line no-control-regex -- Inspect actual terminal SGR.
  const sgr = [...output.matchAll(/\x1b\[([\d;]*)m/g)];
  expect(sgr.length).toBeGreaterThan(0);
  for (const [, parameters] of sgr) {
    // 38/48 are extended color introducers (both truecolor and 256-color).
    // 38 と 48 は拡張色の開始コードで、フルカラーと 256 色の両方に使われる。
    expect(parameters).not.toMatch(/(?:^|;)(?:38|48)(?:;|$)/);
  }
}

describe('ANSI themes', () => {
  let originalTheme: string;
  let originalBackground: string | undefined;
  let originalLevel: typeof chalk.level;

  // 【補足】テーマは共有シングルトン themeManager の状態なので、各テスト前に保存して後で戻す。
  // chalk.level = 3 はフルカラー出力可能な端末を模擬する（ここでも拡張色が出なければ合格、という厳しい条件にするため）。
  beforeEach(() => {
    originalTheme = themeManager.getActiveTheme().name;
    originalBackground = themeManager.getTerminalBackground();
    originalLevel = chalk.level;
    chalk.level = 3;
  });

  afterEach(() => {
    themeManager.setActiveTheme(originalTheme);
    themeManager.setTerminalBackground(originalBackground);
    chalk.level = originalLevel;
  });

  // 【補足】describe.each で ANSI と ANSILight の両方に同じテストを実行する。'$name' はテーマの name プロパティで置き換わる。
  describe.each([ANSI, ANSILight])('$name', (theme) => {
    it('uses only terminal palette slots in every color, semantic token and syntax style', () => {
      expect(theme.type).toBe('ansi');
      expect(theme.colors.type).toBe('ansi');
      expectPaletteOnly(theme);
      expect(theme.defaultColor).toBe('');
      expect(theme.colors.Background).toBe('');
      expect(theme.colors.Foreground).toBe('');
      expect(theme.semanticColors.background.primary).toBe('');
      expect(theme.semanticColors.background.message).toBe('');
      expect(theme.semanticColors.background.focus).toBe('');
      expect(theme.colors.GradientColors).toBeUndefined();
      expect(theme.semanticColors.ui.gradient).toBeUndefined();
    });

    // 【補足】通常のテーマは端末の背景色と混ぜて中間色（RGB）を作ることがあるが、ANSI テーマではどんな背景でも混色しないこと。
    // getColors() がテーマの colors オブジェクトそのもの（同一参照）を返すことで「加工していない」ことを確認している。
    it.each([undefined, '#25272e', '#000000', '#ffffff', '#e8e4db'])(
      'does not mix terminal background %s into either color API',
      (background) => {
        themeManager.setActiveTheme(theme.name);
        themeManager.setTerminalBackground(background);
        expect(themeManager.getColors()).toBe(theme.colors);
        expect(themeManager.getSemanticColors()).toBe(theme.semanticColors);
        expectPaletteOnly(themeManager.getColors());
        expectPaletteOnly(themeManager.getSemanticColors());
      },
    );

    it('keeps the model spinner on a palette color', async () => {
      themeManager.setActiveTheme(theme.name);
      let output = '';
      await act(async () => {
        output = await renderToAnsiString(
          <SettingsContext.Provider value={createMockSettings({})}>
            <ModelSpinner />
          </SettingsContext.Provider>,
        );
      });
      expectBasicSgr(output);
    });

    // 【補足】chalk の色レベル 1（16 色）〜3（フルカラー）のどれでも、テーマの全色を前景・背景として描画して拡張色が出ないことを確認する。
    it.each([1, 2, 3] as const)(
      'emits no extended SGR for any foreground/background at color level %s',
      async (level) => {
        chalk.level = level;
        const colors = [
          ...new Set(colorEntries(theme).map(([, color]) => color)),
        ];
        let output = '';
        await act(async () => {
          output = await renderToAnsiString(
            <Box flexDirection="column">
              {colors.map((color) => (
                <Text key={color} color={color} backgroundColor={color}>
                  palette sample
                </Text>
              ))}
            </Box>,
          );
        });
        expect(output).toContain('palette sample');
        expectBasicSgr(output);
      },
    );
  });

  it('keeps the legacy ANSI Light display name', () => {
    expect(ANSILight.name).toBe('ANSI Light');
  });

  // 【補足】省略可能な色を undefined にした最小限の ANSI テーマでも、Theme クラスが補間などで RGB を合成しないこと。
  it('does not synthesize RGB when optional ANSI colors are omitted', () => {
    const theme = new Theme(
      'minimal ANSI',
      'ansi',
      {},
      {
        ...ansiTheme,
        // Named nonempty endpoints would normally interpolate into RGB.
        // 名前の付いた空でない両端の色は、通常なら補間で RGB 値になる。
        Background: 'black',
        Gray: 'white',
        MessageBackground: undefined,
        FocusBackground: undefined,
        InputBackground: undefined,
        AgentRed: undefined,
        AgentBlue: undefined,
        AgentGreen: undefined,
        AgentYellow: undefined,
        AgentPurple: undefined,
        AgentOrange: undefined,
        AgentPink: undefined,
        AgentCyan: undefined,
        GradientColors: ['cyan', 'green'],
      },
    );
    expectPaletteOnly(theme);
    expect(theme.semanticColors.background.message).toBe('');
    expect(theme.semanticColors.background.focus).toBe('');
    expect(theme.semanticColors.border.input).toBe('');
    expect(theme.semanticColors.ui.gradient).toBeUndefined();
  });
});
