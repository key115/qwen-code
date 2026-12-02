/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: テーマ設定で使われる色文字列（16 進カラーコード、Ink の色名、CSS の色名）を
// 検証・正規化するユーティリティ群。
// - resolveColor(): 任意の色文字列を Ink（ターミナル UI ライブラリ）の <Text color> に渡せる形へ変換する。
//   ui/themes/theme.ts の Theme._resolveColor() や ui/utils/software-cursor.ts から使われる。
// - isValidColor(): カスタムテーマの検証用（resolveColor と同じ判定規則）。
// - toHex() / interpolateColor(): 色を #rrggbb に揃え、2 色を RGB 空間で線形補間する。
//   toHex は ui/opentui/theme.ts や ui/opentui/mod-band.tsx から使われる。
import { createDebugLogger } from '@qwen-code/qwen-code-core';

// Mapping from common CSS color names (lowercase) to hex codes (lowercase)
// Excludes names directly supported by Ink
//
// 日本語
// よく使われる CSS 色名（小文字）から 16 進カラーコード（小文字）への対応表。
// Ink がそのまま扱える色名（red、blue など）は含めない。
// 【補足】Readonly<Record<string, string>> は「キーも値も string の読み取り専用オブジェクト」の型。
// Java の Collections.unmodifiableMap(Map<String, String>) に近いが、制約はコンパイル時の型チェックのみ。
export const CSS_NAME_TO_HEX_MAP: Readonly<Record<string, string>> = {
  aliceblue: '#f0f8ff',
  antiquewhite: '#faebd7',
  aqua: '#00ffff',
  aquamarine: '#7fffd4',
  azure: '#f0ffff',
  beige: '#f5f5dc',
  bisque: '#ffe4c4',
  blanchedalmond: '#ffebcd',
  blueviolet: '#8a2be2',
  brown: '#a52a2a',
  burlywood: '#deb887',
  cadetblue: '#5f9ea0',
  chartreuse: '#7fff00',
  chocolate: '#d2691e',
  coral: '#ff7f50',
  cornflowerblue: '#6495ed',
  cornsilk: '#fff8dc',
  crimson: '#dc143c',
  darkblue: '#00008b',
  darkcyan: '#008b8b',
  darkgoldenrod: '#b8860b',
  darkgray: '#a9a9a9',
  darkgrey: '#a9a9a9',
  darkgreen: '#006400',
  darkkhaki: '#bdb76b',
  darkmagenta: '#8b008b',
  darkolivegreen: '#556b2f',
  darkorange: '#ff8c00',
  darkorchid: '#9932cc',
  darkred: '#8b0000',
  darksalmon: '#e9967a',
  darkseagreen: '#8fbc8f',
  darkslateblue: '#483d8b',
  darkslategray: '#2f4f4f',
  darkslategrey: '#2f4f4f',
  darkturquoise: '#00ced1',
  darkviolet: '#9400d3',
  deeppink: '#ff1493',
  deepskyblue: '#00bfff',
  dimgray: '#696969',
  dimgrey: '#696969',
  dodgerblue: '#1e90ff',
  firebrick: '#b22222',
  floralwhite: '#fffaf0',
  forestgreen: '#228b22',
  fuchsia: '#ff00ff',
  gainsboro: '#dcdcdc',
  ghostwhite: '#f8f8ff',
  gold: '#ffd700',
  goldenrod: '#daa520',
  greenyellow: '#adff2f',
  honeydew: '#f0fff0',
  hotpink: '#ff69b4',
  indianred: '#cd5c5c',
  indigo: '#4b0082',
  ivory: '#fffff0',
  khaki: '#f0e68c',
  lavender: '#e6e6fa',
  lavenderblush: '#fff0f5',
  lawngreen: '#7cfc00',
  lemonchiffon: '#fffacd',
  lightblue: '#add8e6',
  lightcoral: '#f08080',
  lightcyan: '#e0ffff',
  lightgoldenrodyellow: '#fafad2',
  lightgray: '#d3d3d3',
  lightgrey: '#d3d3d3',
  lightgreen: '#90ee90',
  lightpink: '#ffb6c1',
  lightsalmon: '#ffa07a',
  lightseagreen: '#20b2aa',
  lightskyblue: '#87cefa',
  lightslategray: '#778899',
  lightslategrey: '#778899',
  lightsteelblue: '#b0c4de',
  lightyellow: '#ffffe0',
  lime: '#00ff00',
  limegreen: '#32cd32',
  linen: '#faf0e6',
  maroon: '#800000',
  mediumaquamarine: '#66cdaa',
  mediumblue: '#0000cd',
  mediumorchid: '#ba55d3',
  mediumpurple: '#9370db',
  mediumseagreen: '#3cb371',
  mediumslateblue: '#7b68ee',
  mediumspringgreen: '#00fa9a',
  mediumturquoise: '#48d1cc',
  mediumvioletred: '#c71585',
  midnightblue: '#191970',
  mintcream: '#f5fffa',
  mistyrose: '#ffe4e1',
  moccasin: '#ffe4b5',
  navajowhite: '#ffdead',
  navy: '#000080',
  oldlace: '#fdf5e6',
  olive: '#808000',
  olivedrab: '#6b8e23',
  orange: '#ffa500',
  orangered: '#ff4500',
  orchid: '#da70d6',
  palegoldenrod: '#eee8aa',
  palegreen: '#98fb98',
  paleturquoise: '#afeeee',
  palevioletred: '#db7093',
  papayawhip: '#ffefd5',
  peachpuff: '#ffdab9',
  peru: '#cd853f',
  pink: '#ffc0cb',
  plum: '#dda0dd',
  powderblue: '#b0e0e6',
  purple: '#800080',
  rebeccapurple: '#663399',
  rosybrown: '#bc8f8f',
  royalblue: '#4169e1',
  saddlebrown: '#8b4513',
  salmon: '#fa8072',
  sandybrown: '#f4a460',
  seagreen: '#2e8b57',
  seashell: '#fff5ee',
  sienna: '#a0522d',
  silver: '#c0c0c0',
  skyblue: '#87ceeb',
  slateblue: '#6a5acd',
  slategray: '#708090',
  slategrey: '#708090',
  snow: '#fffafa',
  springgreen: '#00ff7f',
  steelblue: '#4682b4',
  tan: '#d2b48c',
  teal: '#008080',
  thistle: '#d8bfd8',
  tomato: '#ff6347',
  turquoise: '#40e0d0',
  violet: '#ee82ee',
  wheat: '#f5deb3',
  whitesmoke: '#f5f5f5',
  yellowgreen: '#9acd32',
};

const debugLogger = createDebugLogger('COLOR_UTILS');

// Define the set of Ink's named colors for quick lookup
//
// 日本語
// Ink で使える色名をすばやく検索できるよう、集合を定義する。
// 【補足】Set は Java の HashSet に相当し、has() で O(1) の存在確認ができる。
// 【注意: 実装との差異】Ink（v7）は色名を chalk のメソッド名（'blueBright' のようなキャメルケース）として
// 判定するため、ここに小文字で登録された 'bluebright' などの *bright 系は、resolveColor() がそのまま返しても
// Ink の <Text color> では色が付かない（node_modules/ink/build/colorize.js は `color in chalk` で判定し、
// どの形式にも当たらなければ無着色の文字列を返すため）。
export const INK_SUPPORTED_NAMES = new Set([
  'black',
  'red',
  'green',
  'yellow',
  'blue',
  'cyan',
  'magenta',
  'white',
  'gray',
  'grey',
  'blackbright',
  'redbright',
  'greenbright',
  'yellowbright',
  'bluebright',
  'cyanbright',
  'magentabright',
  'whitebright',
]);

/**
 * Checks if a color string is valid (hex, Ink-supported color name, or CSS color name).
 * This function uses the same validation logic as the Theme class's _resolveColor method
 * to ensure consistency between validation and resolution.
 *
 * 日本語
 * 色文字列が有効か（16 進表記、Ink が扱える色名、CSS 色名のいずれか）を判定する。
 * 検証と変換の結果が食い違わないよう、Theme クラスの _resolveColor メソッドと同じ判定規則を使う。
 * 【補足】resolveColor() と違い、無効でも警告ログは出さない。
 * @param color The color string to validate.（検証する色文字列）
 * @returns True if the color is valid.（有効なら true）
 */
export function isValidColor(color: string): boolean {
  const lowerColor = color.toLowerCase();

  // 1. Check if it's a hex code
  //
  // 日本語
  // 1. 16 進カラーコードか調べる。
  if (lowerColor.startsWith('#')) {
    return /^#[0-9A-Fa-f]{3}([0-9A-Fa-f]{3})?$/.test(color);
  }

  // 2. Check if it's an Ink supported name
  //
  // 日本語
  // 2. Ink が扱える色名か調べる。
  if (INK_SUPPORTED_NAMES.has(lowerColor)) {
    return true;
  }

  // 3. Check if it's a known CSS name we can map to hex
  //
  // 日本語
  // 3. 16 進の色に対応付けられる既知の CSS 色名か調べる。
  if (CSS_NAME_TO_HEX_MAP[lowerColor]) {
    return true;
  }

  // 4. Not a valid color
  // 4. どれにも当てはまらなければ無効な色とする。
  return false;
}

/**
 * Resolves a CSS color value (name or hex) into an Ink-compatible color string.
 *
 * 日本語
 * CSS の色値（色名または 16 進表記）を Ink で使える色文字列に変換する。
 * 【補足】変換規則の例:
 *   - '#FF0000' → '#ff0000'（小文字化。3 桁/6 桁以外の 16 進表記は undefined）
 *   - 'Blue' → 'blue'（Ink の色名はそのまま小文字で返す）
 *   - 'darkkhaki' → '#bdb76b'（CSS 色名は CSS_NAME_TO_HEX_MAP で 16 進に変換）
 *   - 解決できない値は警告ログを出して undefined を返す。
 * @param colorValue The raw color string (e.g., 'blue', '#ff0000', 'darkkhaki').（変換前の色文字列）
 * @returns An Ink-compatible color string (hex or name), or undefined if not resolvable.（Ink 用の色文字列。解決できなければ undefined）
 */
export function resolveColor(colorValue: string): string | undefined {
  const lowerColor = colorValue.toLowerCase();

  // 1. Check if it's already a hex code and valid
  //
  // 日本語
  // 1. 有効な 16 進カラーコードか調べる。
  if (lowerColor.startsWith('#')) {
    if (/^#[0-9A-Fa-f]{3}([0-9A-Fa-f]{3})?$/.test(colorValue)) {
      return lowerColor;
    } else {
      return undefined;
    }
  }
  // 2. Check if it's an Ink supported name (lowercase)
  //
  // 日本語
  // 2. 小文字にした色名が Ink で使えるか調べる。
  else if (INK_SUPPORTED_NAMES.has(lowerColor)) {
    return lowerColor; // Use Ink name directly（Ink の色名をそのまま使う）
  }
  // 3. Check if it's a known CSS name we can map to hex
  //
  // 日本語
  // 3. 16 進の色に対応付けられる既知の CSS 色名か調べる。
  else if (CSS_NAME_TO_HEX_MAP[lowerColor]) {
    return CSS_NAME_TO_HEX_MAP[lowerColor]; // Use mapped hex（対応表の 16 進値を使う）
  }

  // 4. Could not resolve
  // 4. 解決できなかった。デバッグログに警告を残して undefined を返す。
  debugLogger.warn(
    `[ColorUtils] Could not resolve color "${colorValue}" to an Ink-compatible format.`,
  );
  return undefined;
}

// Basic Ink color names that resolveColor passes through as names rather than
// hex. Needed so interpolateColor can blend them numerically.
//
// 日本語
// resolveColor が 16 進に変換せず色名のまま返す、Ink の基本色名の対応表。
// interpolateColor が数値として色を混ぜられるようにするために必要。
// 【補足】実際のターミナルでの色は端末のパレット設定に依存するため、ここの値は代表的な近似値。
const INK_NAME_TO_HEX: Readonly<Record<string, string>> = {
  black: '#000000',
  red: '#ff0000',
  green: '#00ff00',
  yellow: '#ffff00',
  blue: '#0000ff',
  cyan: '#00ffff',
  magenta: '#ff00ff',
  white: '#ffffff',
  gray: '#808080',
  grey: '#808080',
  blackbright: '#808080',
  redbright: '#ff8080',
  greenbright: '#80ff80',
  yellowbright: '#ffff80',
  bluebright: '#8080ff',
  cyanbright: '#80ffff',
  magentabright: '#ff80ff',
  whitebright: '#ffffff',
};

/**
 * Resolves any accepted color string to a 6-digit hex (#rrggbb), or undefined
 * if it cannot be parsed into RGB.
 *
 * 日本語
 * 受け付けられる任意の色文字列を 6 桁の 16 進表記（#rrggbb）に変換する。RGB として解釈できなければ undefined。
 * 【補足】処理の流れ: resolveColor() で正規化（失敗時は元の文字列のまま）→ 3 桁表記 '#abc' は
 * 各桁を重ねて '#aabbcc' に展開 → 色名なら INK_NAME_TO_HEX で 16 進に変換する。
 */
export function toHex(color: string): string | undefined {
  const resolved = (resolveColor(color) ?? color).toLowerCase();
  if (resolved.startsWith('#')) {
    if (/^#[0-9a-f]{3}$/.test(resolved)) {
      return `#${resolved
        .slice(1)
        .split('')
        .map((c) => c + c)
        .join('')}`;
    }
    if (/^#[0-9a-f]{6}$/.test(resolved)) {
      return resolved;
    }
    return undefined;
  }
  return INK_NAME_TO_HEX[resolved];
}

/**
 * Linearly blends two colors in RGB space.
 *
 * 日本語
 * 2 つの色を RGB 空間で線形補間（混色）する。
 * 【補足】例: interpolateColor('#000000', '#ffffff', 0.5) → '#808080'。
 * 各チャンネル（R/G/B）を a + (b - a) * factor で計算し、四捨五入して 0〜255 に収める。
 * @param color1 Returned (unchanged) when factor <= 0.（factor が 0 以下ならこの値を変換せずそのまま返す）
 * @param color2 Returned (unchanged) when factor >= 1.（factor が 1 以上ならこの値を変換せずそのまま返す）
 * @param factor Blend amount in [0, 1] from color1 toward color2.（color1 から color2 へ寄せる割合。0〜1）
 * @returns A #rrggbb hex string, or '' if either color cannot be parsed.（#rrggbb 形式の文字列。どちらかの色を解釈できなければ空文字列）
 */
export function interpolateColor(
  color1: string,
  color2: string,
  factor: number,
): string {
  if (factor <= 0) {
    return color1;
  }
  if (factor >= 1) {
    return color2;
  }
  const h1 = toHex(color1);
  const h2 = toHex(color2);
  if (!h1 || !h2) {
    return '';
  }
  const r1 = parseInt(h1.slice(1, 3), 16);
  const g1 = parseInt(h1.slice(3, 5), 16);
  const b1 = parseInt(h1.slice(5, 7), 16);
  const r2 = parseInt(h2.slice(1, 3), 16);
  const g2 = parseInt(h2.slice(3, 5), 16);
  const b2 = parseInt(h2.slice(5, 7), 16);
  const lerp = (a: number, b: number) => Math.round(a + (b - a) * factor);
  const toByte = (n: number) =>
    Math.max(0, Math.min(255, n)).toString(16).padStart(2, '0');
  return `#${toByte(lerp(r1, r2))}${toByte(lerp(g1, g2))}${toByte(lerp(b1, b2))}`;
}
