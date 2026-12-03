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
 * DEC (Digital Equipment Corporation) Private Mode Sequences
 *
 * DEC private modes use CSI ? N h (set) and CSI ? N l (reset) format.
 * These are terminal-specific extensions to the ANSI standard.
 */
// DEC（Digital Equipment Corporation）のプライベートモードを扱うシーケンス。
// CSI ? N h で設定し、CSI ? N l で解除する、ANSI 規格に対する端末固有の拡張。
//
// 【補足】このファイルの役割: DEC プライベートモードの番号表と、その有効化/解除シーケンスを定数として提供する。
// 主な利用箇所: packages/harness/cli/src/ink/terminal.ts（BSU/ESU, SHOW_CURSOR/HIDE_CURSOR）、ink.tsx、
// components/App.tsx（ブラケットペーストやフォーカス通知の有効化）、components/AlternateScreen.tsx（代替画面とマウス追跡）。
// 【補足】例: decset(2026) は '\x1b[?2026h'（同期出力の開始 = BSU）、decreset(2026) は '\x1b[?2026l'（終了 = ESU）。

import { csi } from './csi.js';

/**
 * DEC private mode numbers
 */
// DEC プライベートモード番号
// 【補足】`as const` を付けると各値が number ではなくリテラル型（25, 47, ...）になり、オブジェクト全体も readonly になる。
// Java の enum に近い「名前付き定数の集合」として使う TypeScript の定番パターン。
// ALT_SCREEN（47）は定義のみで、実際の代替画面切り替えには画面の保存と消去も行う 1049 を使う。
export const DEC = {
  CURSOR_VISIBLE: 25,
  ALT_SCREEN: 47,
  ALT_SCREEN_CLEAR: 1049,
  MOUSE_NORMAL: 1000,
  MOUSE_BUTTON: 1002,
  MOUSE_ANY: 1003,
  MOUSE_SGR: 1006,
  FOCUS_EVENTS: 1004,
  BRACKETED_PASTE: 2004,
  SYNCHRONIZED_UPDATE: 2026,
} as const;

/** Generate CSI ? N h sequence (set mode) */
// モードを有効にする CSI ? N h を生成する。
export function decset(mode: number): string {
  return csi(`?${mode}h`);
}

/** Generate CSI ? N l sequence (reset mode) */
// モードを解除する CSI ? N l を生成する。
export function decreset(mode: number): string {
  return csi(`?${mode}l`);
}

// Pre-generated sequences for common modes
// よく使うモードのためにあらかじめ生成したシーケンス。
// 【補足】略語: BSU/ESU = 同期更新の開始/終了、EBP/DBP = ブラケットペースト（貼り付け内容を ESC[200~ … ESC[201~ で囲む）の有効化/無効化、
// EFE/DFE = フォーカスイベント通知の有効化/無効化。
export const BSU = decset(DEC.SYNCHRONIZED_UPDATE);
export const ESU = decreset(DEC.SYNCHRONIZED_UPDATE);
export const EBP = decset(DEC.BRACKETED_PASTE);
export const DBP = decreset(DEC.BRACKETED_PASTE);
export const EFE = decset(DEC.FOCUS_EVENTS);
export const DFE = decreset(DEC.FOCUS_EVENTS);
export const SHOW_CURSOR = decset(DEC.CURSOR_VISIBLE);
export const HIDE_CURSOR = decreset(DEC.CURSOR_VISIBLE);
export const ENTER_ALT_SCREEN = decset(DEC.ALT_SCREEN_CLEAR);
export const EXIT_ALT_SCREEN = decreset(DEC.ALT_SCREEN_CLEAR);
// Mouse tracking: 1000 reports button press/release/wheel, 1002 adds drag
// events (button-motion), 1003 adds all-motion (no button held — for
// hover), 1006 uses SGR format (CSI < btn;col;row M/m) instead of legacy
// X10 bytes. Combined: wheel + click/drag for selection + hover.
// マウス追跡の 1000 はボタンの押下・解放とホイール、1002 はボタンを押したままの移動、1003 はホバー用にボタンなしのすべての移動も報告する。
// 1006 は従来の X10 のバイト列の代わりに SGR 形式を使う。
// 組み合わせることでホイール、クリックとドラッグによる選択、ホバーを扱える。
export const ENABLE_MOUSE_TRACKING =
  decset(DEC.MOUSE_NORMAL) +
  decset(DEC.MOUSE_BUTTON) +
  decset(DEC.MOUSE_ANY) +
  decset(DEC.MOUSE_SGR);
// 【補足】無効化は有効化と逆順に解除する（SGR 形式 → 全移動 → ボタン移動 → 通常）。
export const DISABLE_MOUSE_TRACKING =
  decreset(DEC.MOUSE_SGR) +
  decreset(DEC.MOUSE_ANY) +
  decreset(DEC.MOUSE_BUTTON) +
  decreset(DEC.MOUSE_NORMAL);
