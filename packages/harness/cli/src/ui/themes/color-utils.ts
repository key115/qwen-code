/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: テーマまわりの色計算ユーティリティ。
// theme.ts の関数を再エクスポート（export { ... }）して import 先を 1 か所にまとめ、
// 加えて色の妥当性チェック・低色数端末向けの枠色計算・背景の明暗判定・OSC 11 応答の色変換を提供する。
// 主な利用元: theme-manager.ts（自動テーマ切り替え）、hooks/useTerminalTheme.ts と
// utils/terminalCapabilityManager.ts（端末背景色の取得）、components/shared/InputFrame.tsx（入力枠の色）。
import {
  resolveColor,
  interpolateColor,
  getThemeTypeFromBackgroundColor,
  INK_SUPPORTED_NAMES,
  INK_NAME_TO_HEX_MAP,
  getLuminance,
  CSS_NAME_TO_HEX_MAP,
} from './theme.js';

export {
  resolveColor,
  interpolateColor,
  getThemeTypeFromBackgroundColor,
  INK_SUPPORTED_NAMES,
  INK_NAME_TO_HEX_MAP,
  getLuminance,
  CSS_NAME_TO_HEX_MAP,
};

/**
 * Checks if a color string is valid (hex, Ink-supported color name, or CSS color name).
 * This function uses the same validation logic as the Theme class's _resolveColor method
 * to ensure consistency between validation and resolution.
 * @param color The color string to validate.
 * @returns True if the color is valid.
 */
// 色文字列が 16 進表記、Ink が対応する色名、または CSS の色名として有効なら true を返す。
// 検証と色解決の結果をそろえるため、Theme クラスの _resolveColor メソッドと同じ規則を使う。
export function isValidColor(color: string): boolean {
  const lowerColor = color.toLowerCase();

  // 1. Check if it's a hex code
  // 1. 16 進カラーコードか調べる。
  if (lowerColor.startsWith('#')) {
    return /^#[0-9A-Fa-f]{3}([0-9A-Fa-f]{3})?$/.test(color);
  }

  // 2. Check if it's an Ink supported name
  // 2. Ink が扱える色名か調べる。
  if (INK_SUPPORTED_NAMES.has(lowerColor)) {
    return true;
  }

  // 3. Check if it's a known CSS name we can map to hex
  // 3. 16 進の色に対応付けられる既知の CSS 色名か調べる。
  if (CSS_NAME_TO_HEX_MAP[lowerColor]) {
    return true;
  }

  // 4. Not a valid color
  // 4. 有効な色ではない。
  return false;
}

/**
 * Returns a safe input-frame base color for low-color terminals.
 *
 * For terminal backgrounds we return a slightly offset shade that remains
 * visible after the frame color is blended with the primary text color.
 * For standard black/white we use hand-picked values.
 * Returns undefined only when the color cannot be resolved at all.
 */
// 表示できる色数の少ない端末で入力枠に使える基準色を返す。
// 端末の背景色と少し異なる色合いを選び、主テキスト色と混ぜた後にも枠が見えるようにする。
// 標準の黒と白には個別に選んだ値を使い、色をまったく解決できない場合だけ undefined を返す。
// 【補足】components/shared/InputFrame.tsx から呼ばれる。256 色以下の端末では半透明の重ね塗りができないため、
// 背景と見分けのつく枠の色をここで先に決めておく。戻り値が undefined なら呼び出し側は theme.border.default を使う。
export function getSafeLowColorFrameBase(
  terminalBg: string,
): string | undefined {
  const resolvedTerminalBg = resolveColor(terminalBg) || terminalBg;
  if (
    resolvedTerminalBg === 'black' ||
    resolvedTerminalBg === '#000000' ||
    resolvedTerminalBg === '#000'
  ) {
    return '#1c1c1c';
  }
  if (
    resolvedTerminalBg === 'white' ||
    resolvedTerminalBg === '#ffffff' ||
    resolvedTerminalBg === '#fff'
  ) {
    return '#eeeeee';
  }
  // For any other valid hex color, compute a slightly lighter/darker shade
  // that works as an input frame base in 256-color terminals.
  // それ以外の有効な 16 進色は、256 色端末で入力枠に使えるよう、少し明るくまたは暗くした色を計算する。
  if (resolvedTerminalBg.startsWith('#') && resolvedTerminalBg.length >= 4) {
    const lum = getLuminance(resolvedTerminalBg);
    // Dark background → lighten slightly; light background → darken slightly
    // 暗い背景なら少し明るくし、明るい背景なら少し暗くする。
    const factor = lum > 128 ? 0.15 : 0.2;
    const blended = interpolateColor(
      resolvedTerminalBg,
      lum > 128 ? '#000000' : '#ffffff',
      factor,
    );
    return blended || undefined;
  }
  return undefined;
}

// Hysteresis thresholds to prevent flickering when the background color
// is ambiguous (near the midpoint).
// 背景色が明暗の中間付近で判定しにくいとき、ちらつきを防ぐために使う切り替えのしきい値。
// 【補足】ヒステリシス（hysteresis）とは、切り替えの「上がり」と「下がり」で別のしきい値を使う方式。
// 例: 輝度 145 → light に切り替え、その後 125 に下がっても 110 未満になるまでは dark に戻さない。
// これにより中間付近の背景で light/dark が行ったり来たりするのを防ぐ。
export const LIGHT_THEME_LUMINANCE_THRESHOLD = 140;
export const DARK_THEME_LUMINANCE_THRESHOLD = 110;

/**
 * Classifies a background color using the same hysteresis band the auto theme
 * follower switches on, rather than the plain 128 midpoint used by
 * `getThemeTypeFromBackgroundColor`.
 *
 * Returns `undefined` inside the ambiguous band, which is the point: a caller
 * that asks "is the user's theme wrong for this background?" gets the same
 * answer as the follower asking "should I switch?". Without this, luminance in
 * (128, 140] or [110, 128) produces a permanent warning that auto-switching
 * never acts on.
 *
 * @param backgroundColor The terminal background color.
 * @returns 'light' / 'dark' when unambiguous, otherwise undefined.
 */
// 端末背景 backgroundColor を、getThemeTypeFromBackgroundColor の単純な中間値 128 で分けず、テーマの自動切り替えと同じ境界範囲で分類する。
// 判定が明確なら light または dark、曖昧なら undefined を返す。
// 背景とテーマが合わないという警告と実際の切り替えの判断をそろえ、輝度が (128, 140] や [110, 128) のときに、切り替えが行われないまま警告だけが残るのを防ぐ。
// 【補足】theme-manager.ts から呼ばれ、端末背景とテーマの種類が食い違うかの判定に使われる。
// 戻り値の型 'light' | 'dark' | undefined は文字列リテラル型のユニオン（Java の enum に近いが、値は単なる文字列）。
export function getBackgroundTypeWithHysteresis(
  backgroundColor: string | undefined,
): 'light' | 'dark' | undefined {
  if (!backgroundColor) {
    return undefined;
  }

  const resolvedColor = resolveColor(backgroundColor);
  if (!resolvedColor) {
    return undefined;
  }

  const luminance = getLuminance(resolvedColor);
  if (luminance > LIGHT_THEME_LUMINANCE_THRESHOLD) {
    return 'light';
  }
  if (luminance < DARK_THEME_LUMINANCE_THRESHOLD) {
    return 'dark';
  }
  return undefined;
}

/**
 * Parses an X11 RGB string (e.g. from OSC 11) into a hex color string.
 * Supports 1-4 digit hex values per channel (e.g., F, FF, FFF, FFFF).
 *
 * @param rHex Red component as hex string
 * @param gHex Green component as hex string
 * @param bHex Blue component as hex string
 * @returns Hex color string (e.g. #RRGGBB)
 */
// OSC 11 などの X11 の RGB 文字列を #RRGGBB 形式の色に変換する。
// rHex、gHex、bHex は赤、緑、青の各成分で、F、FF、FFF、FFFF のように 1～4 桁の 16 進値を使える。
// 【補足】端末に OSC 11（背景色を問い合わせるエスケープシーケンス）を送ると
// 「rgb:ffff/ffff/ffff」のような応答が返る。hooks/useTerminalTheme.ts や
// utils/terminalCapabilityManager.ts がその各成分を正規表現で取り出してこの関数に渡す。
// 桁数ごとに最大値（F=15、FFF=4095、FFFF=65535）で割って 0〜255 に正規化してから 2 桁の 16 進に直す。
export function parseColor(rHex: string, gHex: string, bHex: string): string {
  const parseComponent = (hex: string) => {
    const val = parseInt(hex, 16);
    if (hex.length === 1) return (val / 15) * 255;
    if (hex.length === 2) return val;
    if (hex.length === 3) return (val / 4095) * 255;
    if (hex.length === 4) return (val / 65535) * 255;
    return val;
  };

  const r = parseComponent(rHex);
  const g = parseComponent(gHex);
  const b = parseComponent(bHex);

  const toHex = (c: number) => Math.round(c).toString(16).padStart(2, '0');
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}
