/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Theme parity: maps every built-in ink theme (the 15 selectable themes plus
 * the NO_COLOR theme the ink `ThemeManager` activates under `NO_COLOR`) onto
 * the OpenTUI rendering world — a `Palette` for the mutable `C`-style color
 * object and an opentui `SyntaxStyle` token map for markdown/code. The ink
 * side stays the single source of truth: definitions are derived from the
 * live `themeManager`, including its `NO_COLOR` override in
 * `getActiveTheme()`.
 *
 * 日本語
 * テーマの同等性（parity）: Ink の組み込みテーマすべて（選択可能な 15 テーマと、
 * `NO_COLOR` 環境変数のとき Ink の `ThemeManager` が有効化する NO_COLOR テーマ）を
 * OpenTUI の描画世界へ写像する。具体的には、可変な `C` 形式の色オブジェクト用の
 * `Palette` と、markdown/コード用の opentui `SyntaxStyle` トークンマップを作る。
 * 唯一の正（single source of truth）は Ink 側のまま: 定義は実行中の `themeManager` から
 * 導出し、`getActiveTheme()` 内の `NO_COLOR` による上書きも含めて反映する。
 */

// 【補足】このファイルの役割: Ink 版のテーマ定義（../themes/*.ts）を OpenTUI 版 UI 用の
// OpenTuiThemeDefinition（パレット + シンタックススタイル + バナーのグラデーション）に変換する。
// 主な呼び出し元:
//   - ./start-opentui-ui.tsx（起動時に getActiveOpenTuiTheme() で現在のテーマを取得）
//   - ./dialog-data.ts（テーマ選択ダイアログ等で getActiveOpenTuiTheme() を使用）
//   - ./theme.ts（OpenTuiThemeDefinition 型を使ってパレット・スタイルを適用）
// テーマ定義を二重管理しないための「変換層」であり、Ink 側のテーマを追加・変更すれば
// OpenTUI 側にも自動で反映される設計。

import { SyntaxStyle, type StyleDefinitionInput } from '@opentui/core';
import type { Palette } from './theme.js';
import type { Theme, ThemeType } from '../themes/theme.js';
import { themeManager } from '../themes/theme-manager.js';
import { getRenderableGradientColors } from '../utils/gradientUtils.js';

// 【補足】1 つのテーマを OpenTUI で描画するのに必要な情報一式。
// syntaxStyles は Record<string, ...>（Java の Map<String, ...> 相当のプレーンオブジェクト）で、
// キーは 'keyword' や 'string' などの opentui トークン名。
export interface OpenTuiThemeDefinition {
  name: string;
  type: ThemeType;
  palette: Palette;
  syntaxStyles: Record<string, StyleDefinitionInput>;
  /** Banner wordmark ramp; empty means ink renders the logo uncolored. （バナーのロゴ文字のグラデーション色列。空なら Ink はロゴを無着色で描く） */
  gradient: string[];
}

/**
 * hljs token classes (ink's `Theme._colorMap` keys) mapped onto opentui
 * `SyntaxStyle` token names — the same names `theme.ts`'s built-in styles
 * use. Tokens without an hljs counterpart stay unset and fall back to the
 * element foreground, mirroring ink's "color omitted → default" behavior.
 *
 * 日本語
 * hljs（highlight.js）のトークンクラス（Ink の `Theme._colorMap` のキー）を、opentui の
 * `SyntaxStyle` トークン名へ対応付ける表。名前は `theme.ts` の組み込みスタイルと同じもの。
 * hljs 側に対応がないトークンは未設定のままにして要素の前景色へフォールバックさせる。
 * これは Ink の「色指定なし → 既定色」という挙動を真似たもの。
 *
 * 【補足】ReadonlyArray<readonly [string, string]> は「読み取り専用のタプル（固定長配列）の
 * 読み取り専用配列」。Map ではなく配列にしているのは、for...of で順に処理するだけだから【推測】。
 */
export const HLJS_TO_SYNTAX_TOKEN: ReadonlyArray<readonly [string, string]> = [
  ['hljs-keyword', 'keyword'],
  ['hljs-string', 'string'],
  ['hljs-comment', 'comment'],
  ['hljs-function', 'function'],
  ['hljs-type', 'type'],
  ['hljs-number', 'number'],
  ['hljs-variable', 'variable'],
  ['hljs-link', 'link'],
  ['hljs-section', 'heading'],
];

/**
 * Derives the OpenTUI palette from an ink theme's semantic tokens. Empty
 * strings mean "no color" in ink and are passed through unset (e.g. the
 * NoColor theme), except for `text`: this port anchors both its plain-text
 * colour and the markdown syntax `default` token on that key, so a theme whose
 * primary is empty falls back to its own hljs foreground.
 *
 * 日本語
 * Ink テーマのセマンティックトークン（意味ベースの色名）から OpenTUI のパレットを導出する。
 * Ink では空文字列は「色なし」を意味し、そのまま未設定として渡す（例: NoColor テーマ）。
 * ただし `text` だけは例外: この移植ではプレーンテキストの色と markdown シンタックスの
 * `default` トークンの両方をこのキーに結び付けているので、primary が空のテーマでは
 * そのテーマ自身の hljs 前景色（defaultColor）にフォールバックする。
 *
 * 【補足】`a || b` は a が空文字列など falsy のとき b を使う（`??` と違い '' も置き換える）。
 */
export function paletteFromInkTheme(theme: Theme): Palette {
  const semantic = theme.semanticColors;
  return {
    text: semantic.text.primary || theme.defaultColor,
    dim: semantic.text.secondary,
    accent: semantic.text.accent,
    green: semantic.status.success,
    red: semantic.status.error,
    yellow: semantic.status.warning,
    warningDim: semantic.status.warningDim,
    errorDim: semantic.status.errorDim,
    purple: semantic.text.link,
    symbol: semantic.ui.symbol,
    borderFocused: semantic.border.focused,
    borderDefault: semantic.border.default,
    hover: semantic.background.primary,
  };
}

/**
 * The banner wordmark ramp, resolved exactly as the ink `Header` does:
 * `ui.gradient` when the theme declares one, otherwise the
 * `[secondary, link, accent]` fallback, otherwise no gradient at all (ink
 * then renders the logo uncolored rather than throwing).
 *
 * 日本語
 * バナーのロゴ文字のグラデーション色列を、Ink の `Header` とまったく同じ方法で決める:
 * テーマが `ui.gradient` を宣言していればそれ、なければ `[secondary, link, accent]` の
 * フォールバック、それも使えなければグラデーションなし（Ink は例外を投げずにロゴを無着色で描く）。
 */
export function gradientFromInkTheme(theme: Theme): string[] {
  const semantic = theme.semanticColors;
  return (
    getRenderableGradientColors(semantic.ui.gradient, [
      semantic.text.secondary,
      semantic.text.link,
      semantic.text.accent,
    ]) ?? []
  );
}

/**
 * Derives the opentui `SyntaxStyle.fromStyles` input from an ink theme's
 * resolved hljs color map. Emphasis/strong keep their fixed markdown
 * semantics (italic/bold), as in both the ink renderer and the previous
 * hard-coded opentui styles.
 *
 * 日本語
 * Ink テーマで解決済みの hljs 色マップから、opentui の `SyntaxStyle.fromStyles` に渡す入力を
 * 導出する。emphasis / strong は markdown の固定の意味（斜体 / 太字）を保つ。これは Ink の
 * レンダラーや、以前ハードコードされていた opentui スタイルと同じ。
 *
 * 【補足】色が取れたトークンだけ styles に追加し、取れないものは未設定にする
 * （HLJS_TO_SYNTAX_TOKEN の説明どおり既定色へフォールバックさせるため）。
 */
export function syntaxStylesFromInkTheme(
  theme: Theme,
): Record<string, StyleDefinitionInput> {
  const styles: Record<string, StyleDefinitionInput> = {};

  for (const [hljsClass, token] of HLJS_TO_SYNTAX_TOKEN) {
    const fg = theme.getInkColor(hljsClass);
    if (fg) {
      styles[token] = { fg };
    }
  }

  const emphasis = theme.getInkColor('hljs-emphasis');
  styles['emphasis'] = emphasis
    ? { fg: emphasis, italic: true }
    : { italic: true };
  const strong = theme.getInkColor('hljs-strong');
  styles['strong'] = strong ? { fg: strong, bold: true } : { bold: true };

  return styles;
}

/** Full OpenTUI theme definition derived from one ink theme. （1 つの Ink テーマから導出した OpenTUI テーマ定義一式） */
export function openTuiThemeFromInkTheme(theme: Theme): OpenTuiThemeDefinition {
  return {
    name: theme.name,
    type: theme.type,
    palette: paletteFromInkTheme(theme),
    syntaxStyles: syntaxStylesFromInkTheme(theme),
    gradient: gradientFromInkTheme(theme),
  };
}

/** Resolves one theme by name (built-in, custom or file path), or undefined. （名前（組み込み・カスタム・ファイルパス）でテーマを 1 つ解決する。見つからなければ undefined） */
export function getOpenTuiTheme(
  name: string,
): OpenTuiThemeDefinition | undefined {
  const theme = themeManager.getTheme(name);
  return theme ? openTuiThemeFromInkTheme(theme) : undefined;
}

/** All built-in ink themes mapped for OpenTUI, in dialog order. （OpenTUI 用に変換した Ink の全組み込みテーマ。テーマダイアログの表示順） */
// 【補足】flatMap で「見つかれば [definition]、なければ []」を返すのは、
// map + filter(undefined 除去) を 1 回で行い、かつ型を OpenTuiThemeDefinition[] に絞るための定番イディオム。
export function getBuiltInOpenTuiThemes(): OpenTuiThemeDefinition[] {
  return themeManager
    .getAvailableThemes()
    .filter((display) => !display.isCustom)
    .flatMap((display) => {
      const definition = getOpenTuiTheme(display.name);
      return definition ? [definition] : [];
    });
}

/**
 * The currently active theme mapped for OpenTUI — includes the ink parity
 * rule that `NO_COLOR` forces the NoColor theme.
 *
 * 日本語
 * 現在有効なテーマを OpenTUI 用に変換したもの。`NO_COLOR` なら NoColor テーマを強制する
 * という Ink と同じ規則も含む（themeManager.getActiveTheme() 側で処理される）。
 */
export function getActiveOpenTuiTheme(): OpenTuiThemeDefinition {
  return openTuiThemeFromInkTheme(themeManager.getActiveTheme());
}

/** Builds a live opentui `SyntaxStyle` for a theme definition. （テーマ定義から実際に使う opentui の `SyntaxStyle` オブジェクトを生成する） */
export function createSyntaxStyle(
  definition: OpenTuiThemeDefinition,
): SyntaxStyle {
  return SyntaxStyle.fromStyles(definition.syntaxStyles);
}
