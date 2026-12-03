/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

// 【補足】このファイルの役割: 文字列を表示する Ink の基本コンポーネント <Text> を定義する。
// props（色・太字・折り返し方法など）を 'ink-text' ホスト要素の style / textStyles に変換して
// 返すだけで、実際の折り返し計算は dom.ts の measureTextNode()（wrap-text.ts）、
// ANSI への変換・出力は render-node-to-output.ts が行う。UI 全体（src/ui/**）で最も多く使われる部品。
// 次行の `/// <reference>` は JSX 要素 'ink-text' の型宣言（../types.d.ts）を読み込む指令で、
// 関数本体は React Compiler の自動メモ化出力（Box.tsx の補足を参照）。
/// <reference path="../types.d.ts" />
import { c as _c } from 'react/compiler-runtime';
import type { ReactNode } from 'react';
import type { Color, Styles } from '../styles.js';
type BaseProps = {
  /**
   * Change text color. Accepts a raw color value (rgb, hex, ansi).
   */
  // テキストの色を変える。
  // RGB、16 進表記、ANSI などの実際の色を受け取る。
  readonly color?: Color;

  /**
   * Same as `color`, but for background.
   */
  // color と同じ方法で背景色を指定する。
  readonly backgroundColor?: Color;

  /**
   * Make the text italic.
   */
  // テキストを斜体にする。
  readonly italic?: boolean;

  /**
   * Make the text underlined.
   */
  // テキストに下線を引く。
  readonly underline?: boolean;

  /**
   * Make the text crossed with a line.
   */
  // テキストに取り消し線を引く。
  readonly strikethrough?: boolean;

  /**
   * Inverse background and foreground colors.
   */
  // 背景色と前景色を入れ替える。
  readonly inverse?: boolean;

  /**
   * This property tells Ink to wrap or truncate text if its width is larger than container.
   * If `wrap` is passed (by default), Ink will wrap text and split it into multiple lines.
   * If `truncate-*` is passed, Ink will truncate text instead, which will result in one line of text with the rest cut off.
   */
  // テキストがコンテナより広い場合に折り返すか切り詰めるかを指定する。
  // 既定の wrap では複数行に折り返す。
  // truncate-* では収まらない部分を切り、1 行にする。
  readonly wrap?: Styles['textWrap'];
  readonly children?: ReactNode;
};

/**
 * Bold and dim are mutually exclusive in terminals.
 * This type ensures you can use one or the other, but not both.
 */
// 端末の太字と淡色は排他的。
// この型ではどちらか一方だけを指定できる。
// 【補足】`never` 型は「値を取り得ない」型。`bold?: never` は「bold を指定してはいけない」という意味になり、
// 3 つのオブジェクト型のユニオンで「bold だけ / dim だけ / どちらも無し」のいずれかに制約している。
// <Text bold dim> と書くとコンパイルエラーになる（Java のオーバーロードでは表現しにくい制約を型で表現）。
type WeightProps =
  | {
      bold?: never;
      dim?: never;
    }
  | {
      bold: boolean;
      dim?: never;
    }
  | {
      dim: boolean;
      bold?: never;
    };
export type Props = BaseProps & WeightProps;
// 【補足】折り返しモードごとのスタイルを事前に作っておく定数表。毎回新しいオブジェクトを作ると
// 参照が変わって再描画・再レイアウトの比較が無駄に走るため、同じ参照を使い回す。
// `Record<K, V>` は「キー K → 値 V」のマップ型（Java の Map<K, V> に相当する型だが実体は普通のオブジェクト）。
// `as const` はリテラル値を読み取り専用・最も狭い型として扱わせる指定。
const memoizedStylesForWrap: Record<NonNullable<Styles['textWrap']>, Styles> = {
  wrap: {
    flexGrow: 0,
    flexShrink: 1,
    flexDirection: 'row',
    textWrap: 'wrap',
  },
  'wrap-trim': {
    flexGrow: 0,
    flexShrink: 1,
    flexDirection: 'row',
    textWrap: 'wrap-trim',
  },
  end: {
    flexGrow: 0,
    flexShrink: 1,
    flexDirection: 'row',
    textWrap: 'end',
  },
  middle: {
    flexGrow: 0,
    flexShrink: 1,
    flexDirection: 'row',
    textWrap: 'middle',
  },
  'truncate-end': {
    flexGrow: 0,
    flexShrink: 1,
    flexDirection: 'row',
    textWrap: 'truncate-end',
  },
  truncate: {
    flexGrow: 0,
    flexShrink: 1,
    flexDirection: 'row',
    textWrap: 'truncate',
  },
  'truncate-middle': {
    flexGrow: 0,
    flexShrink: 1,
    flexDirection: 'row',
    textWrap: 'truncate-middle',
  },
  'truncate-start': {
    flexGrow: 0,
    flexShrink: 1,
    flexDirection: 'row',
    textWrap: 'truncate-start',
  },
} as const;

/**
 * This component can display text, and change its style to make it colorful, bold, underline, italic or strikethrough.
 */
// テキストを表示し、色、太字、下線、斜体、取り消し線などの装飾を適用できるコンポーネント。
export default function Text(t0: any) {
  const $ = _c(29);
  const {
    color,
    backgroundColor,
    bold,
    dim,
    italic: t1,
    underline: t2,
    strikethrough: t3,
    inverse: t4,
    wrap: t5,
    children,
  } = t0;
  const italic = t1 === undefined ? false : t1;
  const underline = t2 === undefined ? false : t2;
  const strikethrough = t3 === undefined ? false : t3;
  const inverse = t4 === undefined ? false : t4;
  const wrap = t5 === undefined ? 'wrap' : t5;
  // 【補足】children が無ければ何も描画しない。以下 t6〜t13 は、指定された装飾だけを
  // `{ color }` のような小さなオブジェクトにし（未指定なら false/undefined）、t14 でスプレッド構文
  // `...` により 1 つの textStyles に合成している（false/undefined のスプレッドは何も足さない）。
  if (children === undefined || children === null) {
    return null;
  }
  let t6;
  if ($[0] !== color) {
    t6 = color && {
      color,
    };
    $[0] = color;
    $[1] = t6;
  } else {
    t6 = $[1];
  }
  let t7;
  if ($[2] !== backgroundColor) {
    t7 = backgroundColor && {
      backgroundColor,
    };
    $[2] = backgroundColor;
    $[3] = t7;
  } else {
    t7 = $[3];
  }
  let t8;
  if ($[4] !== dim) {
    t8 = dim && {
      dim,
    };
    $[4] = dim;
    $[5] = t8;
  } else {
    t8 = $[5];
  }
  let t9;
  if ($[6] !== bold) {
    t9 = bold && {
      bold,
    };
    $[6] = bold;
    $[7] = t9;
  } else {
    t9 = $[7];
  }
  let t10;
  if ($[8] !== italic) {
    t10 = italic && {
      italic,
    };
    $[8] = italic;
    $[9] = t10;
  } else {
    t10 = $[9];
  }
  let t11;
  if ($[10] !== underline) {
    t11 = underline && {
      underline,
    };
    $[10] = underline;
    $[11] = t11;
  } else {
    t11 = $[11];
  }
  let t12;
  if ($[12] !== strikethrough) {
    t12 = strikethrough && {
      strikethrough,
    };
    $[12] = strikethrough;
    $[13] = t12;
  } else {
    t12 = $[13];
  }
  let t13;
  if ($[14] !== inverse) {
    t13 = inverse && {
      inverse,
    };
    $[14] = inverse;
    $[15] = t13;
  } else {
    t13 = $[15];
  }
  let t14;
  if (
    $[16] !== t10 ||
    $[17] !== t11 ||
    $[18] !== t12 ||
    $[19] !== t13 ||
    $[20] !== t6 ||
    $[21] !== t7 ||
    $[22] !== t8 ||
    $[23] !== t9
  ) {
    t14 = {
      ...t6,
      ...t7,
      ...t8,
      ...t9,
      ...t10,
      ...t11,
      ...t12,
      ...t13,
    };
    $[16] = t10;
    $[17] = t11;
    $[18] = t12;
    $[19] = t13;
    $[20] = t6;
    $[21] = t7;
    $[22] = t8;
    $[23] = t9;
    $[24] = t14;
  } else {
    t14 = $[24];
  }
  const textStyles = t14;
  const t15 = memoizedStylesForWrap[wrap as keyof typeof memoizedStylesForWrap];
  let t16;
  if ($[25] !== children || $[26] !== t15 || $[27] !== textStyles) {
    t16 = (
      <ink-text style={t15} textStyles={textStyles}>
        {children}
      </ink-text>
    );
    $[25] = children;
    $[26] = t15;
    $[27] = textStyles;
    $[28] = t16;
  } else {
    t16 = $[28];
  }
  return t16;
}
