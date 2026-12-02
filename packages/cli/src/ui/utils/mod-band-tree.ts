/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// What both terminals share in drawing the Mods' band above the prompt: its
// input, and the parts of a tree that read the same in Ink and OpenTUI.
//
// 日本語
// プロンプトの上に表示する Mod（拡張）の帯（band）を描画する際に、両方の端末 UI が共有するもの:
// 帯への入力と、Ink と OpenTUI のどちらでも同じ意味に解釈される描画ツリーの部品。
//
// 【補足】このファイルの役割: Mod の `ui.render` フックが返す Ink 風の描画ツリー（Box / Text /
// Progress。型は packages/core/src/mods/render-tree.ts）を、端末で描くための共通の変換規則を集めたもの。
//   - modBandInput(): フックに渡す入力（端末サイズ・状態・行数上限）を組み立てる
//     （呼び出し元: ui/AppContainer.tsx、ui/opentui/start-opentui-ui.tsx）
//   - modBandLayout / modBandColor / modBandWrap など: props を Ink の Box/Text が解釈できる値へ変換する
// 描画本体は Ink 版 ui/components/ModBand.tsx と OpenTUI 版 ui/opentui/mod-band.tsx の 2 つ。
// 【補足】コメント中の "Claude Code" は、この Mod の描画ツリー仕様の手本になった製品を指しており、
// 「Claude Code と同じ見た目・挙動に合わせる」という意図で書かれている【推測】。

import type {
  ModBandInput,
  ModRenderNode,
  ModRenderProps,
} from '@qwen-code/qwen-code-core/mods/render-tree.js';
import {
  getCachedStringWidth,
  sanitizeTerminalText,
  stripUnsafeCharacters,
} from './textUtils.js';

/** The columns Claude Code keeps beside the band for its collapse mark. （Claude Code が帯の横に折りたたみマーク用として確保している列数） */
export const MOD_BAND_RESERVED_COLUMNS = 5;

/** The rows the band may take: a third of the terminal's, at least one. （帯が使える行数: 端末の行数の 3 分の 1、最低 1 行） */
// 【補足】ui/components/Composer.tsx や ui/opentui/opentui-app-shell.tsx でも、帯の高さの上限として使われる。
export function modBandMaxRows(rows: number): number {
  return Math.max(1, Math.floor(rows / 3));
}

/** The band's `ui.render` input, as Claude Code gives it. （Claude Code が渡すのと同じ形の、帯の `ui.render` 入力） */
// 【補足】bodyColumns は折りたたみマーク分を除いた本文の幅、scroll.bodyRows は見出し 1 行を除いた
// 本文の行数【推測】。view（型上は { agentId?: string }）は空なので、特定のサブエージェントではなく
// メインの表示であることを示す【推測】。scroll.offset は常に 0（スクロール状態はここでは持たない）。
export function modBandInput(terminal: {
  columns: number;
  rows: number;
  isFullscreen: boolean;
  hasSurvey: boolean;
  isWorking: boolean;
}): ModBandInput {
  const maxRows = modBandMaxRows(terminal.rows);
  return {
    surface: 'terminal',
    component: 'AbovePrompt',
    requestId: 'above-prompt',
    viewport: {
      columns: terminal.columns,
      rows: terminal.rows,
      isFullscreen: terminal.isFullscreen,
    },
    props: {
      hasSurvey: terminal.hasSurvey,
      isWorking: terminal.isWorking,
      maxRows,
      bodyColumns: Math.max(0, terminal.columns - MOD_BAND_RESERVED_COLUMNS),
      scroll: { offset: 0, bodyRows: Math.max(0, maxRows - 1) },
      view: {},
    },
  };
}

// Spacing steps as cells across and down.
// 余白の段階（xs〜xl）を、横方向と縦方向のセル数に換算した表。
// 【補足】`Record<string, [number, number]>` は「文字列キー → 2 要素タプル」の辞書型（Java の
// Map<String, int[]> に近いが、タプルは長さと各要素の型が固定）。例: md → 横 2 セル・縦 1 行。
const STEPS: Record<string, [number, number]> = {
  xs: [1, 0],
  sm: [1, 0],
  md: [2, 1],
  lg: [3, 1],
  xl: [4, 2],
};
// 【補足】横方向の余白を表す props 名。これらには STEPS の横の値、それ以外には縦の値を使う。
const ACROSS = new Set([
  'columnGap',
  'marginX',
  'marginLeft',
  'marginRight',
  'paddingX',
  'paddingLeft',
  'paddingRight',
]);
// A step on every side splits into its two axes.
// 全方向に効く余白の指定は、横軸と縦軸の 2 つに分ける（例: padding → paddingX と paddingY）。
const BOTH: Record<string, [string, string]> = {
  gap: ['columnGap', 'rowGap'],
  margin: ['marginX', 'marginY'],
  padding: ['paddingX', 'paddingY'],
};
// The props each renderer reads its own way, and those a terminal ignores:
// it is always monospaced, and cuts what would scroll sideways.
// 各レンダラーが独自に解釈する props と、端末では無視される props:
// 端末は常に等幅フォントであり（mono は不要）、横スクロールするはずの内容は切り詰める（overflowX）。
// 【補足】ここに含まれる名前は modBandLayout() の出力から除外され、枠線・背景色は各レンダラー側で処理される。
const STYLED = new Set([
  'key',
  'borderStyle',
  'borderColor',
  'borderDimColor',
  'backgroundColor',
  'overflowX',
  'mono',
]);

/** A Box's layout props, its spacing steps turned into cells. （Box のレイアウト用 props。余白の段階指定はセル数に変換する） */
// 【補足】変換例: { padding: 'md', paddingX: 1, flexDirection: 'row' }
//   → { paddingX: 1, paddingY: 1, flexDirection: 'row' }（明示された paddingX はそのまま優先）
// 段階名でない値（数値や 'row' など）はそのまま通す。
export function modBandLayout(props: ModRenderProps): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(props)) {
    if (STYLED.has(name)) continue;
    const step = typeof value === 'string' ? STEPS[value] : undefined;
    if (step && BOTH[name]) {
      // An axis the tree also sets keeps its own value.
      // ツリー側でもその軸が個別に指定されていれば、そちらの値を残す。
      // 【補足】`??=` は左辺が null/undefined のときだけ代入する演算子なので、先に設定済みの値は上書きされない。
      // ただし個別指定（paddingX 等）が後に来る場合は、下の else 節で上書きされて同じ結果になる。
      const [across, down] = BOTH[name];
      out[across] ??= step[0];
      out[down] ??= step[1];
    } else if (step) out[name] = ACROSS.has(name) ? step[0] : step[1];
    else out[name] = value;
  }
  return out;
}

// 【補足】枠線を構成する 8 つの位置の文字（Ink の BoxStyle と同じ形）。
export interface ModBandBorder {
  topLeft: string;
  top: string;
  topRight: string;
  right: string;
  bottomRight: string;
  bottom: string;
  bottomLeft: string;
  left: string;
}

/** Claude Code's own border styles, beside the ones Ink names. （Ink が名前で持つ枠線とは別の、Claude Code 独自の枠線スタイル） */
// 【補足】dashed は点線の枠（角は空白）、quote は左端だけに縦棒 ▎ を引く引用風の枠。
// round / single など Ink 標準の名前はここに無く、そのまま Ink（または OpenTUI 側の対応表）に任せる。
export const MOD_BAND_BORDERS: Readonly<Record<string, ModBandBorder>> = {
  dashed: {
    topLeft: ' ',
    top: '╌',
    topRight: ' ',
    right: '╎',
    bottomRight: ' ',
    bottom: '╌',
    bottomLeft: ' ',
    left: '╎',
  },
  quote: {
    topLeft: ' ',
    top: ' ',
    topRight: ' ',
    right: ' ',
    bottomRight: ' ',
    bottom: ' ',
    bottomLeft: ' ',
    left: '▎',
  },
};

/** The colors Claude Code's theme keys follow in a terminal's theme. （Claude Code のテーマキーが、端末側のテーマでどの色に対応するか） */
// 【補足】各描画側（ModBand.tsx / mod-band.tsx）が、現在の Qwen Code テーマから実際の色を詰めて渡す。
export interface ModBandPalette {
  text: string;
  subtle: string;
  success: string;
  error: string;
  warning: string;
  accent: string;
}

// Claude Code's theme keys that have no counterpart here yet.
// Claude Code のテーマキーのうち、こちらにまだ対応する色が無いもの。
// 【補足】これらが指定された場合、modBandColor() は undefined（既定色）を返す。現状どのキーも NAMED / CODED に
// 該当しないので、この集合が無くても結果は同じ。対応する色が未整備であることを明示するためのもの【推測】。
const UNMAPPED_KEYS = new Set([
  'inverseText',
  'remember',
  'merged',
  'permission',
  'planMode',
  'autoAccept',
  'promptBorder',
  'bashBorder',
  'ide',
  'diffAdded',
  'diffRemoved',
  'diffAddedDimmed',
  'diffRemovedDimmed',
  'diffAddedWord',
  'diffRemovedWord',
]);
// Ink calls any name chalk holds, so only its colors pass by name. chalk has
// gray and grey but no bright form of either.
// Ink は chalk が持つ名前なら何でも（色以外のメソッドでも）呼び出してしまうため、名前で通すのは
// chalk の色名だけに限る。chalk には gray と grey はあるが、どちらにも Bright 版は無い。
// 【補足】たとえば 'reset' や 'bold' のような chalk のメソッド名を色として渡されると意図しない
// 装飾になり得るため、許可リスト方式にしている。
const NAMED = new Set([
  'gray',
  'grey',
  ...[
    'black',
    'red',
    'green',
    'yellow',
    'blue',
    'magenta',
    'cyan',
    'white',
  ].flatMap((name) => [name, `${name}Bright`]),
]);
// 【補足】コードで表す色の形式: #rgb / #rrggbb、rgb(r,g,b)、ansi256(n)。
const CODED = [
  /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i,
  /^rgb\(\s?\d+,\s?\d+,\s?\d+\s?\)$/,
  /^ansi256\(\s?\d+\s?\)$/,
];

/**
 * A tree's color as Ink spells colors: a theme key in the palette, or an ANSI
 * name, hex, `rgb()` or `ansi256()` value; anything else draws the default.
 *
 * 日本語
 * ツリーの色指定を Ink の色表記に変換する: パレット内のテーマキー、または ANSI 色名・16 進・
 * `rgb()`・`ansi256()` の値。それ以外は既定色で描く（undefined を返す）。
 * 【補足】例: 'success' → palette.success、'claude' → palette.accent、'#ff0000' → そのまま、
 * 'permission' や 'foo' → undefined。Mod から来る信頼できない値を安全に絞り込む役割もある。
 */
export function modBandColor(
  value: unknown,
  palette: ModBandPalette,
): string | undefined {
  if (typeof value !== 'string') return undefined;
  switch (value) {
    case 'text':
      return palette.text;
    case 'subtle':
    case 'inactive':
      return palette.subtle;
    case 'success':
      return palette.success;
    case 'error':
      return palette.error;
    case 'warning':
      return palette.warning;
    case 'claude':
    case 'suggestion':
      return palette.accent;
    default:
      return !UNMAPPED_KEYS.has(value) &&
        (NAMED.has(value) || CODED.some((pattern) => pattern.test(value)))
        ? value
        : undefined;
  }
}

/** Whether a Text draws bold, by `bold` or by weight. （Text を太字で描くかどうか。`bold` か weight で判定する） */
export function modBandBold(props: ModRenderProps): boolean {
  const weight = props['weight'];
  return props['bold'] === true || weight === 'semibold' || weight === 'bold';
}

/**
 * A Text's wrap, its `end` and `middle` aliases spelled out. `clip` draws an
 * ellipsis here as at its end; so does a Text inside a Box that would scroll
 * sideways, and a one-row `maxLines`, unless the Text already cuts.
 *
 * 日本語
 * Text の折り返し指定（wrap）を、`end` と `middle` の別名を正式名に展開して返す。ここでは `clip` も
 * 末尾切り詰めと同様に省略記号（…）を描く。横スクロールするはずの Box 内の Text や、
 * `maxLines` が 1 行の Text も、Text 自身が切り詰め指定を持っていない限り同様に扱う。
 * 【補足】変換例: 'end' → 'truncate-end'、'middle' → 'truncate-middle'、'clip' → 'truncate-end'。
 * inScroller は「横スクロール Box（modBandScrolls() が true）の内側か」を表す。
 */
export function modBandWrap(
  props: ModRenderProps,
  inScroller: boolean,
): string | undefined {
  const wrap = props['wrap'];
  if (typeof wrap === 'string' && wrap !== 'wrap')
    return wrap === 'end' || wrap === 'middle' || wrap === 'clip'
      ? `truncate-${wrap === 'clip' ? 'end' : wrap}`
      : wrap;
  if (inScroller || props['maxLines'] === 1) return 'truncate-end';
  return typeof wrap === 'string' ? wrap : undefined;
}

/** The rows a Text may take, or nothing where it takes what it needs. （Text が使える行数。制限が無い場合は undefined で、必要なだけ使う） */
// 【補足】横スクロール Box の内側では 1 行に切り詰めるため（modBandWrap 参照）、maxLines は無視する。
export function modBandMaxLines(
  props: ModRenderProps,
  inScroller: boolean,
): number | undefined {
  const lines = props['maxLines'];
  return !inScroller && typeof lines === 'number' && lines >= 1
    ? lines
    : undefined;
}

/**
 * Whether a Box cuts its Texts at its edge instead of scrolling them: one that
 * would scroll, or one inside it that keeps no width of its own.
 *
 * 日本語
 * Box が、中の Text をスクロールさせる代わりに端で切り詰めるかどうか。対象は、横スクロールする
 * はずの Box（overflowX: 'scroll'）と、その内側にあって自分の幅（width）を持たない Box。
 * 【補足】端末には横スクロールが無いため、こうした Box 内の Text は 1 行で「…」付きに切り詰める。
 * 戻り値は子要素を処理する際の inScroller として下位に伝えられる。
 */
export function modBandScrolls(
  props: ModRenderProps,
  inScroller: boolean,
): boolean {
  return (
    props['overflowX'] === 'scroll' ||
    (inScroller && props['width'] === undefined)
  );
}

// 【補足】進捗バーの長さ（セル数）。
const PROGRESS_CELLS = 10;

/**
 * A Progress as the band draws it: its label, a bar of cells filled to its
 * fraction, and the figure after it; a task with no known end has no bar.
 *
 * 日本語
 * 帯での Progress の描き方: ラベル、割合に応じて埋めたセルのバー、その後ろの数値表示。
 * 終わりが分からない（value が不明な）タスクにはバーを付けない。
 * 【補足】例: value=3, max=10 → fraction=0.3 → filled=3・empty=7、figure は '30%'
 * （valueText が文字列で指定されていればそちらを優先）。描画は各レンダラーが filled/empty の数で行う。
 */
export function modBandProgress(props: ModRenderProps): {
  label: string;
  bar?: { filled: number; empty: number };
  figure?: string;
} {
  const label = cleanModBandText(String(props['label'] ?? ''));
  const value = props['value'];
  const max = props['max'] ?? 1;
  const known =
    typeof value === 'number' &&
    Number.isFinite(value) &&
    typeof max === 'number' &&
    Number.isFinite(max) &&
    max > 0;
  const fraction = known ? Math.min(1, Math.max(0, value / max)) : undefined;
  const text = props['valueText'];
  const figure =
    typeof text === 'string'
      ? cleanModBandText(text)
      : fraction !== undefined
        ? `${Math.round(fraction * 100)}%`
        : undefined;
  if (fraction === undefined) return { label, figure };
  const filled = Math.round(fraction * PROGRESS_CELLS);
  return {
    label,
    bar: { filled, empty: PROGRESS_CELLS - filled },
    figure,
  };
}

// Ink measures a tab as no columns while the terminal moves to the next
// stop, so tabs become spaces to 8-column stops, as Claude Code's Ink does.
// Ink はタブを幅 0 として測るが、端末は次のタブ位置までカーソルを進めてしまう（幅の計算がずれる）。
// そのため Claude Code の Ink と同様に、タブを 8 列ごとのタブ位置までの空白に置き換える。
// 【補足】改行で列位置を 0 に戻しつつ、各部分の表示幅（全角は 2）を累積して次のタブ位置を計算する。
function expandTabs(text: string): string {
  if (!text.includes('\t')) return text;
  let column = 0;
  return text
    .split(/(\t|\n)/)
    .map((part) => {
      if (part === '\t') {
        const spaces = 8 - (column % 8);
        column += spaces;
        return ' '.repeat(spaces);
      }
      column = part === '\n' ? 0 : column + getCachedStringWidth(part);
      return part;
    })
    .join('');
}

/** Text as the terminal may draw it, as Mod transcript lines are cleaned. （Mod の会話履歴行と同じ方法で、端末に描いてよい形に整えたテキスト） */
// 【補足】危険な制御文字・エスケープシーケンスを除去（./textUtils.ts）してからタブを展開する。
// Mod は外部コードなので、その文字列で端末を操作されないようにするための防御。
export function cleanModBandText(text: string): string {
  return expandTabs(sanitizeTerminalText(stripUnsafeCharacters(text)));
}

/**
 * The React keys of a node's children: a Box keeps its own key, and one its
 * siblings already took falls back to the position.
 *
 * 日本語
 * ノードの子要素に付ける React の key: Box は自分の key を使い、兄弟がすでに同じ key を
 * 使っていればその子は位置（インデックス）にフォールバックする。
 * 【補足】React はリストの子に一意な key を要求する（重複すると警告や更新の不具合が起きる）。
 * 独自 key には "k" を前置して、位置由来の key（"0", "1" …）と衝突しないようにしている。
 */
export function modBandChildKeys(children: readonly ModRenderNode[]): string[] {
  const seen = new Set<string>();
  return children.map((child, index) => {
    const own =
      typeof child !== 'string' && child.type === 'Box'
        ? child.props?.['key']
        : undefined;
    if (typeof own !== 'string' || seen.has(own)) return String(index);
    seen.add(own);
    return `k${own}`;
  });
}
