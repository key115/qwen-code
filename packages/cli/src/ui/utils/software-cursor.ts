/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import chalk from 'chalk';
import { resolveColor } from '../themes/color-utils.js';
import { getEffectiveTerminalBackground } from './theme-background.js';

// 【補足】このファイルの役割: 入力欄に描く「ソフトウェアカーソル」（ターミナル本来の
// ハードウェアカーソルではなく、文字に背景色や下線を付けて擬似的に描くカーソル）の見た目を決める。
// ターミナル背景の明暗に応じて背景色を選び、IME（日本語・中国語入力）の変換中表示と衝突する
// 環境では下線スタイルに切り替える。
// 主な利用元: packages/cli/src/ui/components/BaseTextInput.tsx、InputPrompt.tsx、
// shared/TextInput.tsx、SettingInputPrompt.tsx の renderSoftwareCursor()。

// 【補足】明るい背景用/暗い背景用のカーソル背景色、および Ink（React ベースの CLI UI
// ライブラリ）の色名を 16 進カラーへ変換する対応表。Readonly<Record<K, V>> は読み取り専用の
// 連想配列型（Java の Collections.unmodifiableMap(Map<String,String>) に相当）。
const LIGHT_CURSOR_BACKGROUND = '#D4D4D4';
const DARK_CURSOR_BACKGROUND = '#3A3A3A';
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

// 【補足】テーマの色指定を "#rrggbb" 形式に正規化する。"#abc" のような 3 桁表記は各桁を
// 2 回繰り返して 6 桁に展開し、Ink の色名は対応表で変換する。変換できなければ undefined。
function toHex(color: string): string | undefined {
  const resolved = resolveColor(color) ?? color;
  const lower = resolved.toLowerCase();

  if (/^#[0-9a-f]{3}$/.test(lower)) {
    return `#${lower
      .slice(1)
      .split('')
      .map((c) => c + c)
      .join('')}`;
  }

  if (/^#[0-9a-f]{6}$/.test(lower)) {
    return lower;
  }

  return INK_NAME_TO_HEX[lower];
}

// 【補足】背景色の輝度（luminance、ITU-R BT.601 の重み 0.299/0.587/0.114）を計算し、
// 明るい背景（128 以上）なら暗いカーソル色、暗い背景なら明るいカーソル色を返す。
// 色が判定できない場合は明るいカーソル色にする。引数の既定値は呼び出し時に評価される。
export function getSoftwareCursorBackground(
  backgroundColor = getEffectiveTerminalBackground(),
): string {
  const hex = backgroundColor ? toHex(backgroundColor) : undefined;
  if (!hex) {
    return LIGHT_CURSOR_BACKGROUND;
  }

  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  const luminance = (r * 299 + g * 587 + b * 114) / 1000;

  return luminance >= 128 ? DARK_CURSOR_BACKGROUND : LIGHT_CURSOR_BACKGROUND;
}

/**
 * Whether the IME composition overlay can land on the software cursor cell
 * while frames are being redrawn.
 *
 * Terminals render the IME preedit string at the hardware cursor, which Ink
 * positions on the software cursor cell of the active input (see
 * `useCursor()` in BaseTextInput). When output frames cannot be applied
 * atomically (DECSET 2026 synchronized output), every redraw repaints that
 * cell mid-composition and the fixed cursor background SGR corrupts the
 * composition overlay:
 *  - Windows terminals style IME text with their own composition highlight
 *    (#9666, fixed by #9803).
 *  - tmux sessions disable synchronized output (`TMUX` guard in
 *    synchronizedOutput.ts) and tmux <= 3.6 lacks application-side 2026
 *    support entirely, so each Ink frame clears and repaints the preedit
 *    cell, displacing the cursor and mixing pinyin fragments into the
 *    rendered input (#8177).
 * In those environments the cursor uses an underline style that leaves the
 * composition cell's background untouched.
 *
 * 日本語
 * フレームの再描画中に、IME の変換中表示（composition overlay）がソフトウェアカーソルの
 * セルに重なり得るかどうか。
 *
 * ターミナルは IME の未確定文字列（preedit）をハードウェアカーソル位置に描画し、Ink はその
 * カーソルをアクティブな入力欄のソフトウェアカーソルのセルに置く（BaseTextInput の
 * `useCursor()` を参照）。出力フレームを原子的に適用できない（DECSET 2026 の同期出力が無い）
 * 場合、再描画のたびに変換中にそのセルが塗り直され、固定のカーソル背景 SGR（色指定の
 * エスケープシーケンス）が変換中表示を壊してしまう:
 *  - Windows のターミナルは IME テキストに独自の変換ハイライトを付ける（#9666、#9803 で修正）。
 *  - tmux セッションでは同期出力を無効にしている（synchronizedOutput.ts の `TMUX` ガード）。
 *    また tmux 3.6 以下はアプリ側の 2026 サポート自体が無いため、Ink のフレームごとに
 *    preedit セルが消去・再描画され、カーソルがずれ、ピンインの断片が入力表示に混ざる（#8177）。
 * これらの環境では、カーソルは変換セルの背景に触れない下線スタイルを使う。
 */
export function compositionOverlaysSoftwareCursor(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform === 'win32') {
    return true;
  }
  if (!env['TMUX']) {
    return false;
  }
  // With synchronized output forced on, frames apply atomically again, so
  // the block cursor is safe (e.g. future tmux releases with 2026 support).
  // 同期出力を強制的に有効にしていれば、フレームは再び原子的に適用されるので、
  // ブロックカーソルでも安全（例: 2026 をサポートする将来の tmux リリース）。
  return !(
    env['QWEN_CODE_SYNCHRONIZED_OUTPUT'] === '1' ||
    env['QWEN_CODE_FORCE_SYNCHRONIZED_OUTPUT'] === '1'
  );
}

// 【補足】カーソル位置の文字（空なら空白 1 文字）を、chalk（ANSI 装飾ライブラリ）で下線付き、
// または背景色付きの文字列にして返す。
export function renderSoftwareCursor(text: string): string {
  const cursorText = text || ' ';
  return compositionOverlaysSoftwareCursor()
    ? chalk.underline(cursorText)
    : chalk.bgHex(getSoftwareCursorBackground())(cursorText);
}
