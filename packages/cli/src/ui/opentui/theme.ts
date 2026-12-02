/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Theme support: detect the terminal's light/dark mode via OSC 10/11
 * (opentui `waitForThemeMode`), subscribe to live changes (`theme_mode`),
 * and swap the palette. POC previously hard-coded a dark palette, which is
 * invisible on light terminal themes (Warp light, etc.).
 *
 * Named-theme support (settings `ui.theme` / `/theme`) layers on top through
 * `applyOpenTuiTheme`, which maps one of the ink themes (via theme-parity)
 * onto the mutable `C` palette and `SYNTAX` token map.
 *
 * 日本語
 * テーマ対応: ターミナルの light/dark モードを OSC 10/11（opentui の `waitForThemeMode`）で検出し、
 * ライブ変更（`theme_mode`）を購読し、パレットを差し替える。POC（試作）では dark パレットが
 * ハードコードされており、明るいターミナルテーマ（Warp light など）では文字が見えなかった。
 *
 * 名前付きテーマ（設定 `ui.theme` / `/theme` コマンド）への対応はその上に重ねる形で
 * `applyOpenTuiTheme` が担う。これは Ink のテーマの 1 つを（theme-parity 経由で）
 * 可変な `C` パレットと `SYNTAX` トークンマップへ写像する。
 */

// 【補足】このファイルの役割: OpenTUI 版 UI 全体が参照する「現在の配色」をモジュールレベルの
// 可変状態として保持する。
//   - C: パレット（文字色・アクセント色など）。コンポーネントは描画時に C.text 等を読む。
//   - SYNTAX / SYNTAX_DIM: markdown・コードの色付けスタイル。
//   - GRADIENT: バナーロゴのグラデーション。THEME_REVISION: 変更検知用の世代番号。
// 更新は applyThemeMode()（light/dark だけ切り替え）と applyOpenTuiTheme()（名前付きテーマ）。
// applyOpenTuiTheme の呼び出し元: ./start-opentui-ui.tsx（起動時）、./dialog-data.ts（/theme 適用時）。
// 【補足】`export let` は ESM の「ライブバインディング」: 他モジュールが import した SYNTAX 等は
// 再代入後の値を参照する（Java の static フィールドを再代入するイメージに近い）。

import { SyntaxStyle, type StyleDefinitionInput } from '@opentui/core';
import type { OpenTuiThemeDefinition } from './theme-parity.js';
import { toHex } from '../themes/color-utils.js';

// 【補足】OpenTUI 版 UI のパレット型。値はすべて '#RRGGBB' 形式の色文字列。
// `bg?: string` の `?` は省略可能プロパティ（undefined を許す）を意味する。
export interface Palette {
  text: string;
  dim: string;
  accent: string;
  green: string;
  red: string;
  yellow: string;
  /** ink `status.warningDim` / `status.errorDim` — the approval-mode chrome. （Ink の `status.warningDim` / `status.errorDim` に相当。承認モード表示の装飾色） */
  warningDim: string;
  errorDim: string;
  purple: string;
  /** ink `ui.symbol` — the shell-mode status color. （Ink の `ui.symbol` に相当。シェルモードのステータス色） */
  symbol: string;
  /** ink `border.focused` / `border.default` — the composer outline. （Ink の `border.focused` / `border.default` に相当。入力欄（composer）の枠線色） */
  borderFocused: string;
  borderDefault: string;
  hover: string;
  /** Mode background; lets selection colors keep contrast on light themes. （モードごとの背景色。明るいテーマでも選択色のコントラストを保つため） */
  bg?: string;
  selectionBg?: string;
  selectionFg?: string;
}

// Hex values mirror the original qwen-code default themes (themes/theme.ts):
// dark = Catppuccin-like, light = original light palette.
// 16 進数の色値は元の qwen-code の既定テーマ（themes/theme.ts）を踏襲している:
// dark は Catppuccin 風、light は元の明るいパレット。
const DARK: Palette = {
  text: '#CDD6F4',
  dim: '#6C7086',
  accent: '#CBA6F7',
  green: '#A6E3A1',
  red: '#F38BA8',
  yellow: '#F9E2AF',
  warningDim: '#8B7530',
  errorDim: '#8B3A4A',
  purple: '#89B4FA',
  symbol: '#89DCEB',
  borderFocused: '#89B4FA',
  borderDefault: '#6C7086',
  hover: '#313244',
  // No bg on dark: the default invert selection (bg=text fg, fg=black) is
  // readable on dark terminals, and leaving bg unset keeps transparency.
  // dark では bg を設定しない: 既定の反転選択（bg=文字色, fg=黒）は暗いターミナルでも読めるし、
  // bg を未設定にしておけばターミナルの透過背景が保たれる。
  selectionBg: '#264F78',
  selectionFg: '#FFFFFF',
};

const LIGHT: Palette = {
  text: '#1F2328',
  dim: '#97a0b0',
  accent: '#8B5CF6',
  green: '#3CA84B',
  red: '#DD4C4C',
  yellow: '#D5A40A',
  warningDim: '#8B7000',
  errorDim: '#993333',
  purple: '#3B82F6',
  symbol: '#06B6D4',
  borderFocused: '#3B82F6',
  borderDefault: '#97a0b0',
  hover: '#E6E9EF',
  // Light: paint the markdown block with the original light theme's
  // Background so opentui's invert-selection (fg→bg swap) stays readable —
  // with an undefined cell bg the fallback selection fg is black-on-black.
  // light では markdown ブロックを元の light テーマの背景色で塗る。こうすると opentui の
  // 反転選択（fg と bg の入れ替え）でも読める。セルの bg が未定義だと、フォールバックの
  // 選択文字色が黒地に黒になってしまう。
  bg: '#FAFAFA',
  selectionBg: '#ADD6FF',
  selectionFg: '#1F2328',
};

/** Mutable palette object — components read `C.x` at render time;
 *  `applyThemeMode` mutates it and a React re-render picks it up.
 *
 *  日本語
 *  可変なパレットオブジェクト。コンポーネントは描画時に `C.x` を読み、
 *  `applyThemeMode` がこれを書き換え、React の再描画で新しい色が反映される。
 *  【補足】`const` なので変数 C 自体の再代入は不可だが、中身のプロパティは変更できる
 *  （Java の final 参照と同じ）。`{ ...DARK }` はスプレッド構文によるシャローコピー。 */
export const C: Palette = { ...DARK };

// 【補足】light/dark それぞれの組み込みシンタックススタイル（トークン名 → 色/装飾）を作る。
// 末尾で markdownMarkupTokens() の markdown 構造用トークンをマージする。
function buildSyntax(
  mode: 'dark' | 'light',
): Record<string, StyleDefinitionInput> {
  const styles =
    mode === 'light'
      ? {
          // `default` colors unstyled markdown chunks (table cells, plain
          // inline text); without it TextTable falls back to #FFFFFF.
          // `default` はスタイル指定のない markdown 断片（表のセル、プレーンなインラインテキスト）
          // の色。これがないと TextTable は #FFFFFF（白）にフォールバックしてしまう。
          default: { fg: '#1f2328' },
          keyword: { fg: '#cf222e', bold: true },
          string: { fg: '#0a3069' },
          comment: { fg: '#59636e', italic: true },
          function: { fg: '#8250df' },
          type: { fg: '#953800' },
          number: { fg: '#0550ae' },
          operator: { fg: '#0550ae' },
          variable: { fg: '#1f2328' },
          heading: { fg: '#0550ae', bold: true },
          emphasis: { italic: true },
          strong: { bold: true },
          link: { fg: '#0969da' },
          code: { fg: '#0a3069' },
        }
      : {
          default: { fg: '#e6edf3' },
          keyword: { fg: '#bb9af7', bold: true },
          string: { fg: '#9ece6a' },
          comment: { fg: '#565f89', italic: true },
          function: { fg: '#7aa2f7' },
          type: { fg: '#e0af68' },
          number: { fg: '#ff9e64' },
          operator: { fg: '#89ddff' },
          variable: { fg: '#e6edf3' },
          heading: { fg: '#7aa2f7', bold: true },
          emphasis: { italic: true },
          strong: { bold: true },
          link: { fg: '#7aa2f7' },
          code: { fg: '#9ece6a' },
        };
  return {
    ...styles,
    ...markdownMarkupTokens(mode),
  };
}

/**
 * The OpenTUI markdown renderable styles inline structure and headings with
 * tree-sitter `markup.*` captures (not the `emphasis`/`strong`/`code`/…
 * token names used for fenced code). Without these entries headings render
 * unstyled and inline code / emphasis / links lose their formatting, so the
 * mapped names mirror the markdown / markdown_inline `highlights.scm`
 * captures: `markup.heading[.N]`, `markup.raw`, `markup.italic`,
 * `markup.strong`, `markup.link[.url|.label]`.
 *
 * 日本語
 * OpenTUI の markdown 描画要素は、インライン構造と見出しを tree-sitter の `markup.*` キャプチャで
 * スタイル付けする（フェンス付きコードブロックで使う `emphasis`/`strong`/`code`/… の
 * トークン名ではない）。これらのエントリがないと、見出しは無装飾になり、インラインコード /
 * 強調 / リンクも書式を失う。そのため対応付ける名前は markdown / markdown_inline の
 * `highlights.scm` のキャプチャ名と揃えている: `markup.heading[.N]`, `markup.raw`,
 * `markup.italic`, `markup.strong`, `markup.link[.url|.label]`。
 */
export function markdownMarkupTokens(
  mode: 'dark' | 'light',
): Record<
  string,
  { fg?: string; bold?: boolean; italic?: boolean; underline?: boolean }
> {
  const heading = mode === 'light' ? '#0550ae' : '#7aa2f7';
  const inlineCode = mode === 'light' ? '#0a3069' : '#9ece6a';
  const link = mode === 'light' ? '#0969da' : '#7aa2f7';
  const headingStyle = { fg: heading, bold: true };
  return {
    'markup.heading': headingStyle,
    'markup.heading.1': headingStyle,
    'markup.heading.2': headingStyle,
    'markup.heading.3': headingStyle,
    'markup.heading.4': headingStyle,
    'markup.heading.5': headingStyle,
    'markup.heading.6': headingStyle,
    'markup.raw': { fg: inlineCode },
    'markup.italic': { italic: true },
    'markup.strong': { bold: true },
    'markup.link': { fg: link },
    'markup.link.label': { fg: link },
    'markup.link.url': { fg: link, underline: true },
  };
}

/** Mutable syntax styles — rebuilt on theme change. （可変なシンタックススタイル。テーマ変更時に作り直される） */
export let SYNTAX: SyntaxStyle;

/**
 * The thought-body variant. ink renders it through MarkdownDisplay with
 * `textColor={theme.text.secondary}`, which paints its plain text *and* its
 * headings — only inline code and links keep their own colors. OpenTUI's
 * `default` token colors plain inline text and wins over the element's `fg`
 * prop, so the dimmed body needs its own token map. A theme that omits
 * `default` (NoColor) keeps it omitted, as ink leaves that text uncolored.
 *
 * 日本語
 * 思考（thought）本文用のバリアント。Ink は思考本文を MarkdownDisplay に
 * `textColor={theme.text.secondary}` を渡して描画し、プレーンテキスト *と* 見出しが
 * その色で塗られる（インラインコードとリンクだけは自分の色を保つ）。OpenTUI の `default`
 * トークンはプレーンなインラインテキストを着色し、要素の `fg` プロパティより優先されるため、
 * 薄く表示する本文には専用のトークンマップが必要になる。`default` を持たないテーマ（NoColor）
 * では省略したままにする（Ink もそのテキストを無着色にするため）。
 */
export let SYNTAX_DIM: SyntaxStyle;

// 【補足】'default' と見出し（markup.heading*）トークンだけ前景色を C.dim（薄い色）に置き換えた
// コピーを返す。元の styles は変更しない（スプレッドでコピーしてから書き換える）。
function dimThoughtTokens(
  styles: Record<string, StyleDefinitionInput>,
): Record<string, StyleDefinitionInput> {
  const dimmed = { ...styles };
  for (const token of Object.keys(dimmed)) {
    if (token === 'default' || token.startsWith('markup.heading')) {
      dimmed[token] = { ...dimmed[token], fg: C.dim };
    }
  }
  return dimmed;
}

function setSyntax(styles: Record<string, StyleDefinitionInput>): void {
  SYNTAX = SyntaxStyle.fromStyles(styles);
  SYNTAX_DIM = SyntaxStyle.fromStyles(dimThoughtTokens(styles));
}

// 【補足】モジュール読み込み時点で dark スタイルを初期化しておく（SYNTAX が未定義のまま
// 描画されるのを防ぐ）。ESM ではこのトップレベル文は最初の import 時に 1 回だけ実行される。
setSyntax(buildSyntax('dark'));

/**
 * The banner wordmark ramp — ink's `ui.gradient` for the active theme. Empty
 * means the logo renders uncolored, which is what ink does when a theme has
 * no two usable stops. Seeded with the built-in themes' `GradientColors` so
 * the first paint, before any theme is applied, already matches ink.
 *
 * 日本語
 * バナーのロゴ文字のグラデーション色列。アクティブなテーマの Ink `ui.gradient` に相当する。
 * 空ならロゴは無着色で描かれる（使える色の停止点（stop）が 2 つ未満のテーマで Ink が行うのと同じ）。
 * 組み込みテーマの `GradientColors` で初期化しておくので、テーマ適用前の最初の描画でも Ink と一致する。
 */
const DEFAULT_GRADIENT = ['#4796E4', '#847ACE', '#C3677F'];

export let GRADIENT: string[] = DEFAULT_GRADIENT;

/**
 * Bumped on every repaint of the mutable palette. `C` is mutated in place and
 * neither `settings` nor `config` changes identity when `/theme` writes, so a
 * colour-bearing `useMemo` needs this as a dependency to recompute.
 *
 * 日本語
 * 可変パレットを塗り直すたびに加算される世代番号。`C` はその場で書き換えられ、`/theme` が
 * 書き込んでも `settings` や `config` の参照（identity）は変わらないため、色を含む値を
 * `useMemo` で計算している箇所は、再計算させるためにこれを依存配列に入れる必要がある。
 * 【補足】例: ./opentui-header.tsx はバナー生成の useMemo の依存に THEME_REVISION を入れている。
 */
export let THEME_REVISION = 0;

// 【補足】名前付きテーマを使わず、ターミナルの light/dark だけでパレットとシンタックスを
// 組み込みの LIGHT / DARK に切り替える。null/undefined は dark 扱い。

export function applyThemeMode(
  mode: 'dark' | 'light' | null | undefined,
): void {
  THEME_REVISION++;
  const m = mode === 'light' ? 'light' : 'dark';
  const surface = m === 'light' ? LIGHT : DARK;
  Object.assign(C, surface);
  // The dark surface has no `bg` (terminal transparency); Object.assign
  // never deletes keys, so a previous light `bg` must be cleared explicitly.
  // dark の surface には `bg` がない（ターミナルの透過のため）。Object.assign はキーを
  // 削除しないので、以前の light の `bg` は明示的にクリアする必要がある。
  C.bg = surface.bg;
  GRADIENT = DEFAULT_GRADIENT;
  setSyntax(buildSyntax(m));
}

/**
 * Applies one mapped ink theme (theme-parity `OpenTuiThemeDefinition`) — the
 * settings `ui.theme` / `/theme` path. The mapped palette carries the
 * semantic text/status colors but no opentui-only surface colors (bg /
 * selection / hover contrast), so those are re-derived from the built-in
 * dark/light surfaces based on the theme type to keep selection readable.
 *
 * Colors are resolved to #rrggbb first: opentui's parseColor recognizes only
 * a small named-color table, while ink themes accept the ~120 CSS names
 * ('coral', …) and *bright names — unresolved, they would silently degrade
 * to magenta. Unresolvable values stay unset (ink degrades similarly).
 *
 * 日本語
 * 変換済みの Ink テーマ 1 つ（theme-parity の `OpenTuiThemeDefinition`）を適用する。
 * 設定 `ui.theme` / `/theme` コマンドの経路。変換済みパレットには意味ベースの文字色 / ステータス色は
 * あるが、opentui 固有の面の色（bg / 選択色 / hover のコントラスト）はないため、
 * それらはテーマ種別（type）に応じて組み込みの dark/light surface から導出し直し、選択範囲を読みやすく保つ。
 *
 * 色はまず #rrggbb に解決する: opentui の parseColor は小さな色名テーブルしか認識しないが、
 * Ink のテーマは約 120 個の CSS 色名（'coral' など）や *bright 系の名前を受け付ける。
 * 解決しないままだと、黙ってマゼンタに劣化してしまう。解決できない値は未設定のままにする
 * （Ink も同様に劣化する）。
 *
 * 【補足】処理手順:
 *   1. THEME_REVISION を加算（useMemo の再計算トリガー）。
 *   2. パレット値を toHex() で #rrggbb 化し、空文字列・解決不能は除外。
 *   3. surface（LIGHT/DARK）→ パレットの順で C に上書きコピーし、bg をリセット。
 *   4. グラデーションも #rrggbb 化し、2 色未満なら空にする。
 *   5. シンタックスの fg/bg も #rrggbb 化し、setSyntax() で SYNTAX / SYNTAX_DIM を作り直す。
 */
export function applyOpenTuiTheme(definition: OpenTuiThemeDefinition): void {
  THEME_REVISION++;
  const light = definition.type === 'light';
  const surface = light ? LIGHT : DARK;
  // Empty-string palette values mean "no color" in ink themes (the NoColor
  // theme is all empty strings) and must stay unset like unresolvable ones.
  // Ink テーマでは空文字列のパレット値は「色なし」を意味し（NoColor テーマはすべて空文字列）、
  // 解決不能な値と同様に未設定のままにしなければならない。
  // 【補足】Object.entries → map → filter → Object.fromEntries は、オブジェクトの各値を
  // 変換・除外して新しいオブジェクトを作る定番の書き方（Java の Map の stream 処理に相当）。
  const palette = Object.fromEntries(
    Object.entries(definition.palette)
      .map(([key, value]) => [key, value === '' ? undefined : toHex(value)])
      .filter(([, hex]) => hex !== undefined),
  ) as Partial<Palette>;
  Object.assign(C, surface, palette);
  // The dark surface intentionally has no `bg` (keeps terminal transparency);
  // Object.assign never clears keys, so reset it explicitly.
  // dark の surface には意図的に `bg` がない（ターミナルの透過を保つため）。
  // Object.assign はキーを消さないので、明示的にリセットする。
  C.bg = surface.bg;
  // Same parseColor reason as the palette: resolve the stops to #rrggbb.
  // Fewer than two survivors means no ramp at all — ink renders the logo
  // uncolored in that case rather than painting a single stop.
  // パレットと同じ parseColor の理由で、停止点を #rrggbb に解決する。
  // 残ったのが 2 つ未満ならグラデーションなしとする。その場合 Ink は単色で塗るのではなく
  // ロゴを無着色で描く。
  // 【補足】`(stop): stop is string => ...` は型ガード（type predicate）。filter 後の配列の型を
  // (string | undefined)[] から string[] に絞り込むために書く。
  const gradient = definition.gradient
    .map((stop) => toHex(stop))
    .filter((stop): stop is string => stop !== undefined);
  GRADIENT = gradient.length >= 2 ? gradient : [];
  const syntaxStyles: Record<string, StyleDefinitionInput> = {};
  for (const [token, style] of Object.entries(definition.syntaxStyles)) {
    const resolved: StyleDefinitionInput = { ...style };
    if (typeof style.fg === 'string') {
      resolved.fg = toHex(style.fg);
      if (resolved.fg === undefined) delete resolved.fg;
    }
    if (typeof style.bg === 'string') {
      resolved.bg = toHex(style.bg);
      if (resolved.bg === undefined) delete resolved.bg;
    }
    syntaxStyles[token] = resolved;
  }
  setSyntax({
    // `default` colors unstyled markdown chunks (table cells, plain inline
    // text); anchor it on the theme's own foreground when it resolved.
    // `default` はスタイル指定のない markdown 断片（表のセル、プレーンなインラインテキスト）の色。
    // 解決できた場合はテーマ自身の前景色に結び付ける。
    ...(palette.text ? { default: { fg: palette.text } } : {}),
    ...syntaxStyles,
    // Markdown structure tokens are not part of the ink hljs maps; keep
    // headings/inline styling alive on the theme's dark/light family.
    // markdown の構造トークンは Ink の hljs マップには含まれないので、テーマの dark/light 系統に
    // 合わせた見出し / インライン装飾を維持する。
    // 【補足】スプレッドの順序が優先順位: 後に書いたものが同名キーを上書きする。
    ...markdownMarkupTokens(light ? 'light' : 'dark'),
  });
}
