/* eslint-disable react/no-unknown-property */
/** @jsxImportSource @opentui/react */
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * OpenTUI port of ink's `ModBand`: the tree the Mods' `ui.render` hooks
 * settled on for the band above the prompt, drawn with OpenTUI's box and
 * text from the same normalized tree.
 *
 * 日本語
 * Ink 版 `ModBand` の OpenTUI 移植。Mod（拡張）の `ui.render` フックが確定させた、プロンプトの
 * 上に表示する帯（band）のツリーを、同じ正規化済みツリーから OpenTUI の box と text で描画する。
 */
// 【補足】このファイルの役割:
// - Mod が返す描画ツリー（ModRenderElement: Box / Text / Progress などの Ink 風ノード）を、
//   OpenTUI の JSX 要素（<box> / <text> / <span>）へ変換する。
// - Ink との見た目の差（色指定の形式、枠線の種類、クリッピング、折り返し）を吸収する。
// - 呼び出し元: opentui-app-shell.tsx が useModBand(config)（ui/hooks/use-mod-band.ts）で得た帯を
//   <OpenTuiModBand> に渡す。Ink 側の対応物は ui/components/ModBand.tsx で、共通ロジックは
//   ui/utils/mod-band-tree.ts にある。帯データの生成元は services/interactive-mod-session.ts。
// 1 行目の eslint-disable は OpenTUI 独自の JSX 属性（fg など）を React の lint が未知扱いするため、
// 2 行目の @jsxImportSource は JSX を React DOM ではなく @opentui/react で解釈させるためのプラグマ。

import {
  TextAttributes,
  borderCharsToArray,
  type BorderCharacters,
  type BoxRenderable,
  type OptimizedBuffer,
} from '@opentui/core';
import type { ReactNode } from 'react';
import type {
  ModRenderElement,
  ModRenderNode,
  ModRenderProps,
} from '@qwen-code/qwen-code-core/mods/render-tree.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import type { ModBand } from '../../services/interactive-mod-session.js';
import { toHex } from '../themes/color-utils.js';
import {
  MOD_BAND_BORDERS,
  MOD_BAND_RESERVED_COLUMNS,
  cleanModBandText,
  modBandBold,
  modBandChildKeys,
  modBandColor,
  modBandLayout,
  modBandMaxLines,
  modBandProgress,
  modBandScrolls,
  modBandWrap,
  type ModBandBorder,
  type ModBandPalette,
} from '../utils/mod-band-tree.js';
import { OpenTuiErrorBoundary } from './opentui-error-boundary.js';
import { C } from './theme.js';

const logger = createDebugLogger('MODS');

// The theme keys follow OpenTUI's active palette.
// テーマのキー（text / subtle 等）は OpenTUI の現在のパレットに従う。
// 【補足】関数にしているのは、テーマ切り替え後も呼び出し時点の色（C.*）を読むため。
const palette = (): ModBandPalette => ({
  text: C.text,
  subtle: C.dim,
  success: C.green,
  error: C.red,
  warning: C.yellow,
  accent: C.accent,
});

// ansi256's first sixteen are the ANSI colors, then a cube and a gray ramp.
// ansi256 の最初の 16 色は ANSI 標準色、その後に 6×6×6 のカラーキューブとグレーの階調が続く。
// 【補足】番号の内訳: 0〜7 標準色、8〜15 明るい（Bright）標準色、16〜231 カラーキューブ、232〜255 グレー。
const ANSI16 = [
  'black',
  'red',
  'green',
  'yellow',
  'blue',
  'magenta',
  'cyan',
  'white',
];
const CUBE = [0, 95, 135, 175, 215, 255];
const hex = (...rgb: number[]) =>
  `#${rgb.map((value) => Math.min(255, value).toString(16).padStart(2, '0')).join('')}`;

/** An Ink color as OpenTUI takes it: a hex value. （Ink の色指定を、OpenTUI が受け付ける形式＝16 進カラー値に変換する） */
// 【補足】対応する入力: `rgb(r, g, b)`、`ansi256(n)`、それ以外（色名や `#rrggbb`）は toHex に任せる。
export function openTuiColor(color: string | undefined): string | undefined {
  if (color === undefined) return undefined;
  const rgb = /^rgb\(\s?(\d+),\s?(\d+),\s?(\d+)\s?\)$/.exec(color);
  if (rgb) return hex(Number(rgb[1]), Number(rgb[2]), Number(rgb[3]));
  const indexed = /^ansi256\(\s?(\d+)\s?\)$/.exec(color);
  if (indexed) {
    const n = Math.min(255, Number(indexed[1]));
    if (n < 16) return toHex(n < 8 ? ANSI16[n] : `${ANSI16[n - 8]}Bright`);
    if (n >= 232) {
      const gray = 8 + 10 * (n - 232);
      return hex(gray, gray, gray);
    }
    const cube = n - 16;
    return hex(
      CUBE[Math.floor(cube / 36)],
      CUBE[Math.floor(cube / 6) % 6],
      CUBE[cube % 6],
    );
  }
  return toHex(color);
}

const color = (value: unknown) => openTuiColor(modBandColor(value, palette()));

// OpenTUI draws one horizontal and one vertical stroke per border.
// OpenTUI は 1 つの枠線につき横線 1 種類・縦線 1 種類しか描けない。
// 【補足】そのため Ink の上下左右別の文字指定を、上辺（top）と左辺（left）の文字で代表させている。
const chars = (border: ModBandBorder): BorderCharacters => ({
  topLeft: border.topLeft,
  topRight: border.topRight,
  bottomLeft: border.bottomLeft,
  bottomRight: border.bottomRight,
  horizontal: border.top,
  vertical: border.left,
  topT: border.top,
  bottomT: border.bottom,
  leftT: border.left,
  rightT: border.right,
  cross: border.top,
});
const NAMED_BORDERS: Record<string, 'single' | 'double' | 'rounded' | 'heavy'> =
  { single: 'single', double: 'double', round: 'rounded', bold: 'heavy' };
// Ink's other styles, as cli-boxes draws them. `arrow` points its edges
// inward, which one stroke per axis cannot: its top and left arrows go all
// round.
// Ink のその他の枠線スタイル（cli-boxes が描くもの）。`arrow` は各辺が内側を向くが、軸ごとに
// 1 種類の線しか描けないためそれは再現できず、上辺と左辺の矢印が全周に使われる。
// 【補足】NAMED_BORDERS は OpenTUI 組み込みのスタイル名へ対応付けられるもの、
// DRAWN_BORDERS は customBorderChars（独自の枠線文字）で描くもの。
const DRAWN_BORDERS: Record<string, ModBandBorder> = {
  ...MOD_BAND_BORDERS,
  singleDouble: {
    topLeft: '╓',
    top: '─',
    topRight: '╖',
    right: '║',
    bottomRight: '╜',
    bottom: '─',
    bottomLeft: '╙',
    left: '║',
  },
  doubleSingle: {
    topLeft: '╒',
    top: '═',
    topRight: '╕',
    right: '│',
    bottomRight: '╛',
    bottom: '═',
    bottomLeft: '╘',
    left: '│',
  },
  classic: {
    topLeft: '+',
    top: '-',
    topRight: '+',
    right: '|',
    bottomRight: '+',
    bottom: '-',
    bottomLeft: '+',
    left: '|',
  },
  arrow: {
    topLeft: '↘',
    top: '↓',
    topRight: '↙',
    right: '←',
    bottomRight: '↖',
    bottom: '↑',
    bottomLeft: '↗',
    left: '→',
  },
};

type BorderSide = 'top' | 'right' | 'bottom' | 'left';
const SIDES: readonly BorderSide[] = ['top', 'right', 'bottom', 'left'];
const hasSide = (border: unknown, side: BorderSide) =>
  border === true || (Array.isArray(border) && border.includes(side));

/** A laid-out box, as far as its clipping reads it. （レイアウト済みの box。クリッピング計算が参照する範囲の情報だけを持つ） */
// 【補足】OpenTUI の BoxRenderable はこの形を満たすため、drawClippedBox では `this` をそのまま渡せる
// （TypeScript の構造的型付け。Java のように implements 宣言は不要）。
export interface PlacedBox {
  screenX: number;
  screenY: number;
  width: number;
  height: number;
  border?: unknown;
  overflow?: string;
  parent: PlacedBox | null;
}

/**
 * A bordered box's rectangle within the boxes that clip it, and the sides of
 * its border left in view; nothing when it is clipped away.
 *
 * 日本語
 * 枠付き box について、それをクリップする祖先 box 群の内側に収まる矩形と、表示に残る枠線の辺を
 * 返す。完全にクリップされて見えない場合は何も返さない（undefined）。
 * 【補足】手順: 1) 自分の矩形から始める 2) 親を順に辿り、overflow が visible 以外の祖先の
 * 内側（枠線があればその 1 セル内側）と交差させる 3) 交差後も元の端と一致する辺だけを「見えている辺」とする。
 */
export function clipBorder(
  box: PlacedBox,
):
  | { x: number; y: number; width: number; height: number; sides: BorderSide[] }
  | undefined {
  let left = box.screenX;
  let top = box.screenY;
  let right = left + box.width;
  let bottom = top + box.height;
  for (let node = box.parent; node; node = node.parent) {
    if (node.overflow === undefined || node.overflow === 'visible') continue;
    // A bordered box clips within its border.
    // 枠付きの box は枠線の内側でクリップする。
    const inset = (side: BorderSide) => (hasSide(node.border, side) ? 1 : 0);
    left = Math.max(left, node.screenX + inset('left'));
    top = Math.max(top, node.screenY + inset('top'));
    right = Math.min(right, node.screenX + node.width - inset('right'));
    bottom = Math.min(bottom, node.screenY + node.height - inset('bottom'));
  }
  if (right <= left || bottom <= top) return undefined;
  const shown: Record<BorderSide, boolean> = {
    top: top === box.screenY,
    right: right === box.screenX + box.width,
    bottom: bottom === box.screenY + box.height,
    left: left === box.screenX,
  };
  return {
    x: left,
    y: top,
    width: right - left,
    height: bottom - top,
    sides: SIDES.filter((side) => hasSide(box.border, side) && shown[side]),
  };
}

// OpenTUI clips a box's fill to the boxes around it but not its border, so a
// bordered box taller than the band would draw over the prompt. The border is
// drawn within them instead, without the sides they cut off, as Ink clips it.
// OpenTUI は box の塗りつぶしは周囲の box でクリップするが、枠線はクリップしない。そのため帯より
// 背の高い枠付き box はプロンプトの上に枠線を描いてしまう。代わりに枠線を祖先の範囲内に、
// 切り取られた辺を除いて描く（Ink のクリップと同じ挙動）。
// 【補足】boxProps() で枠線がある box の renderSelf にこの関数を設定し、OpenTUI 標準の自己描画を
// 置き換える。`this: BoxRenderable` は TypeScript の this パラメータ宣言で、呼び出し時の this の型を示す。
function drawClippedBox(this: BoxRenderable, buffer: OptimizedBuffer): void {
  const clipped = clipBorder(this);
  if (!clipped) return;
  const { sides, ...rect } = clipped;
  const custom = this.customBorderChars;
  buffer.drawBox({
    ...rect,
    border: sides,
    borderStyle: this.borderStyle,
    customBorderChars: custom && borderCharsToArray(custom),
    borderColor: this.borderColor,
    backgroundColor: this.backgroundColor,
    shouldFill: this.shouldFill,
  });
}

// 【補足】Mod の Box ノードの props を OpenTUI の <box> の props に変換する。
// レイアウト（flex 系、padding/margin 等）は mod-band-tree.ts の modBandLayout が共通変換し、
// ここでは OpenTUI 固有の差（display:none → visible:false、枠線スタイル、色）を補正する。
function boxProps(props: ModRenderProps): Record<string, unknown> {
  // Ink lays a Box out in a row and lets it shrink; OpenTUI's own box stacks
  // and stops shrinking once it has a width or height.
  // Ink は Box を横並び（row）でレイアウトし縮小も許すが、OpenTUI の box は縦に積み、
  // 幅や高さが指定されると縮まなくなる。そのため既定値を Ink 側に合わせる。
  const out: Record<string, unknown> = {
    flexDirection: 'row',
    flexShrink: 1,
    ...modBandLayout(props),
  };
  if (out['display'] === 'none') out['visible'] = false;
  delete out['display'];
  const background = color(props['backgroundColor']);
  if (background) out['backgroundColor'] = background;
  const style = props['borderStyle'];
  if (typeof style !== 'string') return out;
  // An uncolored border takes the text color, as Ink leaves it to the
  // terminal's; OpenTUI's own default is white.
  // 色指定のない枠線はテキスト色を使う。Ink はターミナルの既定色に任せるが、OpenTUI 自身の
  // 既定は白なので、そのままだとテーマと合わない。
  out['borderColor'] =
    color(props['borderColor']) ??
    (props['borderDimColor'] === true ? C.dim : C.text);
  if (NAMED_BORDERS[style]) {
    out['border'] = true;
    out['borderStyle'] = NAMED_BORDERS[style];
  } else if (style === 'quote') {
    // Its only stroke is on the left, beside the content rows; the other
    // sides keep a blank cell, as Ink draws them.
    // quote スタイルの線は左側（内容の行の横）にしかなく、他の辺は Ink の描画と同様に空白 1 セルを残す。
    // 【補足】その空白を margin/padding に +1 して再現している（side() が既存値に 1 を足す）。
    out['border'] = ['left'];
    out['customBorderChars'] = chars(DRAWN_BORDERS['quote']);
    const side = (name: string, axis: string, all: string) =>
      Number(out[name] ?? out[axis] ?? out[all] ?? 0) + 1;
    out['marginTop'] = side('marginTop', 'marginY', 'margin');
    out['marginBottom'] = side('marginBottom', 'marginY', 'margin');
    out['paddingRight'] = side('paddingRight', 'paddingX', 'padding');
    // Ink's blank top and bottom sit within the height; these margins do not.
    // Ink の上下の空白は高さに含まれるが、ここで足した margin は含まれないため、高さから 2 を引く。
    for (const name of ['height', 'minHeight']) {
      const value = out[name];
      if (typeof value === 'number') out[name] = Math.max(0, value - 2);
    }
  } else if (DRAWN_BORDERS[style]) {
    out['border'] = true;
    out['customBorderChars'] = chars(DRAWN_BORDERS[style]);
  }
  if (out['border']) out['renderSelf'] = drawClippedBox;
  return out;
}

// A span inherits its text's color; a text without one takes the theme's, as
// Ink leaves it to the terminal's, where OpenTUI's own default is white.
// span は親テキストの色を継承する。色のないテキストはテーマの色を使う（Ink はターミナルの既定色に
// 任せるが、OpenTUI 自身の既定は白のため）。
// 【補足】文字装飾（太字・暗色・斜体など）は TextAttributes のビットフラグを `|=` で OR 合成して表す。
function textProps(
  props: ModRenderProps,
  inText: boolean,
): Record<string, unknown> {
  let attributes = TextAttributes.NONE;
  if (modBandBold(props)) attributes |= TextAttributes.BOLD;
  if (props['dimColor'] === true) attributes |= TextAttributes.DIM;
  if (props['italic'] === true) attributes |= TextAttributes.ITALIC;
  if (props['underline'] === true) attributes |= TextAttributes.UNDERLINE;
  if (props['strikethrough'] === true)
    attributes |= TextAttributes.STRIKETHROUGH;
  if (props['inverse'] === true) attributes |= TextAttributes.INVERSE;
  return {
    fg: color(props['color']) ?? (inText ? undefined : C.text),
    bg: color(props['backgroundColor']),
    attributes,
  };
}

// 【補足】ノード配下のテキストを再帰的に連結する（engine / Progress は文字列として数えない）。
// drawNode() で「Text が実質空かどうか」を判定するのに使う。
const textOf = (node: ModRenderNode): string =>
  typeof node === 'string'
    ? node
    : node.type === 'engine' || node.type === 'Progress'
      ? ''
      : (node.children ?? []).map(textOf).join('');

// Ink measures a Text with nothing to draw as no rows, where OpenTUI's text
// takes one; an empty box keeps its place in the layout.
// Ink は描画内容のない Text を 0 行として測るが、OpenTUI の text は 1 行を占める。
// 空の box（幅 0・高さ 0）ならレイアウト上の位置だけを保てる。
const emptyText = (key: string) => <box key={key} width={0} height={0} />;

// 【補足】Progress ノードを「ラベル + █（進捗）+ ░（残り）+ 数値」の 1 行で描画する。
// bar が無い（総量不明）場合は数値か「…」だけを表示する。
function drawProgress(props: ModRenderProps, key: string): ReactNode {
  const { label, bar, figure } = modBandProgress(props);
  return (
    <text key={key} fg={C.text} wrapMode="none">
      {label}{' '}
      {bar ? (
        <>
          <span fg={color(props['color']) ?? C.accent}>
            {'█'.repeat(bar.filled)}
          </span>
          <span attributes={TextAttributes.DIM}>{'░'.repeat(bar.empty)}</span>
          {figure !== undefined && ` ${figure}`}
        </>
      ) : (
        (figure ?? <span attributes={TextAttributes.DIM}>…</span>)
      )}
    </text>
  );
}

// 【補足】Mod 描画ツリーの 1 ノードを OpenTUI の要素に再帰変換する中核関数。
// - inText: 親が Text か（Text 内の Text は <span>、文字列はそのまま返す）
// - inScroller: スクロールする Box の内側か（その場合は折り返さず wrapMode:'none' にする）
// 分岐: 文字列 / engine（描画しない）/ Progress / Box / Text の順に処理する。
function drawNode(
  node: ModRenderNode,
  key: string,
  inText: boolean,
  inScroller: boolean,
): ReactNode {
  if (typeof node === 'string') {
    const text = cleanModBandText(node);
    if (inText) return text;
    return text ? (
      <text
        key={key}
        fg={C.text}
        {...(inScroller && { wrapMode: 'none' as const })}
      >
        {text}
      </text>
    ) : (
      emptyText(key)
    );
  }
  if (node.type === 'engine') return null;
  if (node.type === 'Progress') return drawProgress(node.props, key);
  const props = node.props ?? {};
  const kids = node.children ?? [];
  const keys = modBandChildKeys(kids);
  const scrolls =
    node.type === 'Box' ? modBandScrolls(props, inScroller) : inScroller;
  const children = kids.map((child, index) =>
    drawNode(child, keys[index], node.type === 'Text', scrolls),
  );
  if (node.type === 'Box')
    return (
      <box key={key} {...boxProps(props)}>
        {children}
      </box>
    );
  // A Text within a Text is a span of it.
  // Text の中の Text は、そのテキストの一部（span）として描く。
  if (inText)
    return (
      <span key={key} {...textProps(props, true)}>
        {children}
      </span>
    );
  if (!cleanModBandText(textOf(node))) return emptyText(key);
  // OpenTUI truncates in the middle; Ink's other truncations clip.
  // OpenTUI の省略（truncate）は中央省略のみなので、Ink の truncate-middle だけを対応付け、
  // それ以外の省略指定（truncate-end 等）は折り返しなしで単に切り取る。
  // 【補足】maxLines 指定がある場合は、高さを制限した box（overflow hidden）で包んで行数を制限する。
  const wrap = modBandWrap(props, inScroller);
  const truncation: { wrapMode?: 'none'; truncate?: true } =
    wrap === 'truncate-middle'
      ? { wrapMode: 'none', truncate: true }
      : wrap !== undefined && wrap !== 'wrap'
        ? { wrapMode: 'none' }
        : {};
  const text = (
    <text key={key} {...textProps(props, false)} {...truncation}>
      {children}
    </text>
  );
  const lines = modBandMaxLines(props, inScroller);
  return lines === undefined ? (
    text
  ) : (
    <box key={key} maxHeight={lines} overflow="hidden" flexShrink={1}>
      {text}
    </box>
  );
}

/** Draws a tree the runtime accepted, as Claude Code's terminal draws it. （ランタイムが受理したツリーを、Claude Code のターミナルと同じように描画する） */
export function drawOpenTuiModTree(tree: ModRenderElement): ReactNode {
  return drawNode(tree, 'root', false, false);
}

export interface OpenTuiModBandProps {
  band: ModBand | undefined;
  maxRows: number;
}

/**
 * The band above the prompt, clipped to `maxRows`. A tree that throws while
 * drawn shows nothing, and the next answer is drawn afresh.
 *
 * 日本語
 * プロンプトの上に表示する帯。`maxRows` 行までに切り詰める。描画中に例外を投げたツリーは
 * 何も表示せず、次の回答（Mod の次回の描画結果）は改めて最初から描画される。
 * 【補足】ErrorBoundary の key に band.revision を使うことで、新しい回答が来るたびに
 * エラー状態がリセットされる（React は key が変わるとコンポーネントを作り直すため）。
 * marginRight に MOD_BAND_RESERVED_COLUMNS を確保して右端に余白を残す。
 */
export const OpenTuiModBand = ({ band, maxRows }: OpenTuiModBandProps) => {
  if (!band) return null;
  return (
    <OpenTuiErrorBoundary
      key={band.revision}
      fallback={() => null}
      onError={(error) =>
        logger.debug(
          `${band.owner}: ui.render (AbovePrompt) threw while drawn: ${error.message}; nothing was drawn`,
        )
      }
    >
      <box
        flexDirection="column"
        flexShrink={0}
        maxHeight={maxRows}
        overflow="hidden"
      >
        <box
          flexDirection="column"
          flexShrink={0}
          marginRight={MOD_BAND_RESERVED_COLUMNS}
        >
          {drawOpenTuiModTree(band.tree)}
        </box>
      </box>
    </OpenTuiErrorBoundary>
  );
};
