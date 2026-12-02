/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

/**
 * ANSI Parser - Semantic Types
 *
 * These types represent the semantic meaning of ANSI escape sequences,
 * not their string representation. Inspired by ghostty's action-based design.
 */
// ANSI エスケープシーケンスの文字列表現ではなく、その意味を表す型。
// Ghostty の操作を中心にした設計を参考にしている。

// =============================================================================
// Colors
// =============================================================================
// 色を表す型。

/** Named colors from the 16-color palette */
// 16色パレットの名前付きの色。
export type NamedColor =
  | 'black'
  | 'red'
  | 'green'
  | 'yellow'
  | 'blue'
  | 'magenta'
  | 'cyan'
  | 'white'
  | 'brightBlack'
  | 'brightRed'
  | 'brightGreen'
  | 'brightYellow'
  | 'brightBlue'
  | 'brightMagenta'
  | 'brightCyan'
  | 'brightWhite';

/** Color specification - can be named, indexed (256), or RGB */
// 色の指定は名前、256色の添字、RGB に対応する。
export type Color =
  | { type: 'named'; name: NamedColor }
  | { type: 'indexed'; index: number } // 0-255
  | { type: 'rgb'; r: number; g: number; b: number }
  | { type: 'default' };

// =============================================================================
// Text Styles
// =============================================================================
// テキストスタイル

/** Underline style variants */
// 下線のスタイルの種類。
export type UnderlineStyle =
  | 'none'
  | 'single'
  | 'double'
  | 'curly'
  | 'dotted'
  | 'dashed';

/** Text style attributes - represents current styling state */
// 現在の文字の装飾状態を表す属性。
export type TextStyle = {
  bold: boolean;
  dim: boolean;
  italic: boolean;
  underline: UnderlineStyle;
  blink: boolean;
  inverse: boolean;
  hidden: boolean;
  strikethrough: boolean;
  overline: boolean;
  fg: Color;
  bg: Color;
  underlineColor: Color;
};

/** Create a default (reset) text style */
// 装飾をリセットした既定の文字スタイルを作る。
export function defaultStyle(): TextStyle {
  return {
    bold: false,
    dim: false,
    italic: false,
    underline: 'none',
    blink: false,
    inverse: false,
    hidden: false,
    strikethrough: false,
    overline: false,
    fg: { type: 'default' },
    bg: { type: 'default' },
    underlineColor: { type: 'default' },
  };
}

/** Check if two styles are equal */
// 2つのスタイルが等しいかを調べる。
export function stylesEqual(a: TextStyle, b: TextStyle): boolean {
  return (
    a.bold === b.bold &&
    a.dim === b.dim &&
    a.italic === b.italic &&
    a.underline === b.underline &&
    a.blink === b.blink &&
    a.inverse === b.inverse &&
    a.hidden === b.hidden &&
    a.strikethrough === b.strikethrough &&
    a.overline === b.overline &&
    colorsEqual(a.fg, b.fg) &&
    colorsEqual(a.bg, b.bg) &&
    colorsEqual(a.underlineColor, b.underlineColor)
  );
}

/** Check if two colors are equal */
// 2つの色が等しいかを調べる。
export function colorsEqual(a: Color, b: Color): boolean {
  if (a.type !== b.type) return false;
  switch (a.type) {
    case 'named':
      return a.name === (b as typeof a).name;
    case 'indexed':
      return a.index === (b as typeof a).index;
    case 'rgb':
      return (
        a.r === (b as typeof a).r &&
        a.g === (b as typeof a).g &&
        a.b === (b as typeof a).b
      );
    case 'default':
      return true;
  }
}

// =============================================================================
// Cursor Actions
// =============================================================================
// カーソル操作。

export type CursorDirection = 'up' | 'down' | 'forward' | 'back';

export type CursorAction =
  | { type: 'move'; direction: CursorDirection; count: number }
  | { type: 'position'; row: number; col: number }
  | { type: 'column'; col: number }
  | { type: 'row'; row: number }
  | { type: 'save' }
  | { type: 'restore' }
  | { type: 'show' }
  | { type: 'hide' }
  | {
      type: 'style';
      style: 'block' | 'underline' | 'bar';
      blinking: boolean;
    }
  | { type: 'nextLine'; count: number }
  | { type: 'prevLine'; count: number };

// =============================================================================
// Erase Actions
// =============================================================================
// 消去操作。

export type EraseAction =
  | { type: 'display'; region: 'toEnd' | 'toStart' | 'all' | 'scrollback' }
  | { type: 'line'; region: 'toEnd' | 'toStart' | 'all' }
  | { type: 'chars'; count: number };

// =============================================================================
// Scroll Actions
// =============================================================================
// スクロール操作

export type ScrollAction =
  | { type: 'up'; count: number }
  | { type: 'down'; count: number }
  | { type: 'setRegion'; top: number; bottom: number };

// =============================================================================
// Mode Actions
// =============================================================================
// モード操作

export type ModeAction =
  | { type: 'alternateScreen'; enabled: boolean }
  | { type: 'bracketedPaste'; enabled: boolean }
  | { type: 'mouseTracking'; mode: 'off' | 'normal' | 'button' | 'any' }
  | { type: 'focusEvents'; enabled: boolean };

// =============================================================================
// Link Actions (OSC 8)
// =============================================================================
// リンク操作（OSC 8）

export type LinkAction =
  | { type: 'start'; url: string; params?: Record<string, string> }
  | { type: 'end' };

// =============================================================================
// Title Actions (OSC 0/1/2)
// =============================================================================
// タイトル操作（OSC 0、1、2）。

export type TitleAction =
  | { type: 'windowTitle'; title: string }
  | { type: 'iconName'; name: string }
  | { type: 'both'; title: string };

// =============================================================================
// Tab Status Action (OSC 21337)
// =============================================================================
// タブ状態の操作（OSC 21337）。

/**
 * Per-tab chrome metadata. Tristate for each field:
 *  - property absent → not mentioned in sequence, no change
 *  - null → explicitly cleared (bare key or key= with empty value)
 *  - value → set to this
 */
// タブごとの外観に関するメタデータ。
// 各フィールドは3状態をとる。
// プロパティなしはシーケンスで指定されていないので変更なし、null はキーだけまたは等号の後が空の明示的な消去、値があればその値に設定する。
export type TabStatusAction = {
  indicator?: Color | null;
  status?: string | null;
  statusColor?: Color | null;
};

// =============================================================================
// Parsed Segments - The output of the parser
// =============================================================================
// 解析結果として返すテキスト断片。

/** A segment of styled text */
// スタイル付きテキストの断片。
export type TextSegment = {
  type: 'text';
  text: string;
  style: TextStyle;
};

/** A grapheme (visual character unit) with width info */
// 表示幅の情報を持つ書記素。
// 見た目上の1文字に対応する。
export type Grapheme = {
  value: string;
  width: 1 | 2; // Display width in columns（表示列数で測った幅。）
};

/** All possible parsed actions */
// 解析結果として取りうるすべての操作。
export type Action =
  | { type: 'text'; graphemes: Grapheme[]; style: TextStyle }
  | { type: 'cursor'; action: CursorAction }
  | { type: 'erase'; action: EraseAction }
  | { type: 'scroll'; action: ScrollAction }
  | { type: 'mode'; action: ModeAction }
  | { type: 'link'; action: LinkAction }
  | { type: 'title'; action: TitleAction }
  | { type: 'tabStatus'; action: TabStatusAction }
  | { type: 'sgr'; params: string } // Select Graphic Rendition (style change)（文字の表示属性を変える SGR 操作。）
  | { type: 'bell' }
  | { type: 'reset' } // Full terminal reset (ESC c)（ESC c による端末全体のリセット。）
  | { type: 'unknown'; sequence: string }; // Unrecognized sequence（認識できないシーケンス。）
