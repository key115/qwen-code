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
 * <Ansi> — Parses ANSI escape sequences and renders them as styled Ink <Text>
 * nodes.  Use this as an escape hatch when you have pre-formatted ANSI strings
 * (e.g. from a user-provided statusline script) that need to display colours,
 * bold, dim, italic, etc. inside Ink.
 *
 * Under the hood it uses the project's own termio parser (same parser that
 * powers the terminal screen buffer) to produce semantic actions, then maps
 * each styled text span to an Ink <Text> element with the appropriate props.
 */
// Ansi は ANSI エスケープシーケンスを解析し、装飾付きの Ink の Text ノードに変換する。
// ユーザー指定のステータス行スクリプトなどが返す整形済みの ANSI 文字列で、色、太字、淡色、斜体などを Ink 内に表示したい場合に使う。
// 内部では端末の画面バッファーと同じ termio パーサーで操作に変換し、各書式区間を対応するプロパティの Text 要素にする。
//
// 【補足】このファイルの役割: ANSI 付き文字列 → <Text> 要素の配列への変換コンポーネント。
// 主な利用箇所: src/ui/components/StatusLine.tsx（ユーザー定義のステータスライン出力の表示）、
// src/ui/components/shared/RawAnsi.tsx。処理は 3 段階:
// 1. termio の Parser（termio/parser.ts）で文字列を「テキスト/カーソル移動/消去…」の
//    アクション列に変換する。
// 2. テキストアクションだけを取り出し、同じ書式が続く部分を 1 つの Span にまとめる。
// 3. 各 Span を <Text color=... bold ...> に変換して並べる。

import React, { memo } from 'react';
import Text from './Text.js';
import type { Color } from '../styles.js';
import { Parser } from '../termio/parser.js';
import type {
  NamedColor,
  Color as TermioColor,
  TextStyle,
} from '../termio/types.js';

// ─── Types ───────────────────────────────────────────────────────────────────
// ─── 型 ───────────────────────────────────────────────────────────────────

type AnsiProps = {
  children: string;
  /** When true, force all text to be rendered with dim styling. */
  // true のときは、すべてのテキストを強制的に淡色で描画する。
  dimColor?: boolean;
};

type SpanProps = {
  color?: Color;
  backgroundColor?: Color;
  dim?: boolean;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strikethrough?: boolean;
  inverse?: boolean;
};

type Span = {
  text: string;
  props: SpanProps;
};

// ─── Named-color mapping (termio → Ink Color) ───────────────────────────────
// termio の色名と Ink の色の対応。

const NAMED_COLOR_MAP: Record<NamedColor, Color> = {
  black: 'ansi:black',
  red: 'ansi:red',
  green: 'ansi:green',
  yellow: 'ansi:yellow',
  blue: 'ansi:blue',
  magenta: 'ansi:magenta',
  cyan: 'ansi:cyan',
  white: 'ansi:white',
  brightBlack: 'ansi:blackBright',
  brightRed: 'ansi:redBright',
  brightGreen: 'ansi:greenBright',
  brightYellow: 'ansi:yellowBright',
  brightBlue: 'ansi:blueBright',
  brightMagenta: 'ansi:magentaBright',
  brightCyan: 'ansi:cyanBright',
  brightWhite: 'ansi:whiteBright',
};

// ─── Helpers ─────────────────────────────────────────────────────────────────
// ─── 補助関数（ヘルパー） ─────────────────────────────────────────────────────

// 【補足】termio の色表現（判別可能なユニオン型。color.type で種類を判別）を、Ink の <Text> が
// 受け付ける色文字列（'ansi:red'、'ansi256(n)'、'rgb(r,g,b)'）に変換する。
// 'default'（端末の既定色）は undefined を返して色指定なしにする。
// `as Color` は型アサーション（Java のキャストに近いが実行時チェックは無い）。
function colorToString(color: TermioColor): Color | undefined {
  switch (color.type) {
    case 'named':
      return NAMED_COLOR_MAP[color.name];
    case 'indexed':
      return `ansi256(${color.index})` as Color;
    case 'rgb':
      return `rgb(${color.r},${color.g},${color.b})` as Color;
    case 'default':
      return undefined;
  }
}

function textStyleToSpanProps(style: TextStyle): SpanProps {
  const props: SpanProps = {};
  if (style.bold) props.bold = true;
  if (style.dim) props.dim = true;
  if (style.italic) props.italic = true;
  if (style.underline !== 'none') props.underline = true;
  if (style.strikethrough) props.strikethrough = true;
  if (style.inverse) props.inverse = true;
  const fgColor = colorToString(style.fg);
  if (fgColor) props.color = fgColor;
  const bgColor = colorToString(style.bg);
  if (bgColor) props.backgroundColor = bgColor;
  return props;
}

function propsEqual(a: SpanProps, b: SpanProps): boolean {
  return (
    a.color === b.color &&
    a.backgroundColor === b.backgroundColor &&
    a.bold === b.bold &&
    a.dim === b.dim &&
    a.italic === b.italic &&
    a.underline === b.underline &&
    a.strikethrough === b.strikethrough &&
    a.inverse === b.inverse
  );
}

function hasAnyProps(props: SpanProps): boolean {
  return (
    props.color !== undefined ||
    props.backgroundColor !== undefined ||
    props.dim === true ||
    props.bold === true ||
    props.italic === true ||
    props.underline === true ||
    props.strikethrough === true ||
    props.inverse === true
  );
}

/**
 * Parse an ANSI string into spans using the termio parser.
 */
// termio パーサーで ANSI 文字列を書式区間に分ける。
function parseToSpans(input: string): Span[] {
  const parser = new Parser();
  const actions = parser.feed(input);
  const spans: Span[] = [];

  for (const action of actions) {
    if (action.type === 'text') {
      const text = action.graphemes.map((g) => g.value).join('');
      if (!text) continue;

      const props = textStyleToSpanProps(action.style);

      // Try to merge with previous span if props match
      // プロパティが同じなら直前の区間との結合を試す。
      const lastSpan = spans[spans.length - 1];
      if (lastSpan && propsEqual(lastSpan.props, props)) {
        lastSpan.text += text;
      } else {
        spans.push({ text, props });
      }
    }
    // Ignore cursor, erase, scroll, mode, link and other actions — we only
    // care about styled text output.
    // 対象は書式付きのテキスト出力だけなので、カーソル、消去、スクロール、モード、リンクなどの操作は無視する。
  }

  return spans;
}

// ─── StyledText (handles bold/dim mutual exclusivity) ────────────────────────
// StyledText。
// 太字と淡色の排他を扱う。

// 【補足】Ink の <Text> では bold と dim を同時に指定すると片方が打ち消される（どちらも
// SGR 22 で終了するため）ので、dim を優先していずれか一方だけを渡す。
// `...rest` は残余プロパティ（rest properties）で、bold/dim/children 以外の props をまとめて受け取る。
function StyledText({
  bold,
  dim,
  children,
  ...rest
}: SpanProps & { children: React.ReactNode }): React.ReactElement {
  if (dim) {
    return (
      <Text {...rest} dim>
        {children}
      </Text>
    );
  }
  if (bold) {
    return (
      <Text {...rest} bold>
        {children}
      </Text>
    );
  }
  return <Text {...rest}>{children}</Text>;
}

// ─── <Ansi> component ────────────────────────────────────────────────────────
// Ansi コンポーネント。

/**
 * Parses ANSI escape codes in `children` and renders them as styled Ink <Text>
 * nodes.  Memoized to prevent unnecessary re-renders.
 */
// children に含まれる ANSI エスケープコードを解析して装飾付きの Ink の Text ノードを描く。
// 不要な再描画を避けるためメモ化する。
// 【補足】React.memo は props が前回と同じなら再描画を省略する高階コンポーネント。
// ANSI 解析は文字列ごとにコストがかかるため、同じ文字列での再解析を避ける。
// 型上 children は string だが、実行時に文字列以外が渡された場合は String() で表示する防御をしている。
export const Ansi = memo(function Ansi({
  children,
  dimColor,
}: AnsiProps): React.ReactElement | null {
  if (typeof children !== 'string') {
    return dimColor ? (
      <Text dim>{String(children)}</Text>
    ) : (
      <Text>{String(children)}</Text>
    );
  }

  if (children === '') {
    return null;
  }

  const spans = parseToSpans(children);

  if (spans.length === 0) {
    return null;
  }

  // Fast path: single unstyled span — just render plain text.
  // 装飾のない区間が一つだけなら、プレーンテキストを直接表示する。
  if (spans.length === 1 && !hasAnyProps(spans[0]!.props)) {
    return dimColor ? (
      <Text dim>{spans[0]!.text}</Text>
    ) : (
      <Text>{spans[0]!.text}</Text>
    );
  }

  const content = spans.map((span, i) => {
    const p = { ...span.props };
    if (dimColor) {
      p.dim = true;
    }

    return hasAnyProps(p) ? (
      <StyledText key={i} {...p}>
        {span.text}
      </StyledText>
    ) : (
      span.text
    );
  });

  return dimColor ? <Text dim>{content}</Text> : <Text>{content}</Text>;
});
