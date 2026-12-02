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
 * CSI (Control Sequence Introducer) Types
 *
 * Enums and types for CSI command parameters.
 */
// CSI（制御シーケンス導入子）コマンドのパラメーターに使う列挙型と型。

import { ESC, ESC_TYPE, SEP } from './ansi.js';

export const CSI_PREFIX = ESC + String.fromCharCode(ESC_TYPE.CSI);

/**
 * CSI parameter byte ranges
 */
// CSI のパラメーターバイトの範囲。
export const CSI_RANGE = {
  PARAM_START: 0x30,
  PARAM_END: 0x3f,
  INTERMEDIATE_START: 0x20,
  INTERMEDIATE_END: 0x2f,
  FINAL_START: 0x40,
  FINAL_END: 0x7e,
} as const;

/** Check if a byte is a CSI parameter byte */
// CSI のパラメーターバイトかを調べる。
export function isCSIParam(byte: number): boolean {
  return byte >= CSI_RANGE.PARAM_START && byte <= CSI_RANGE.PARAM_END;
}

/** Check if a byte is a CSI intermediate byte */
// CSI の中間バイトかを調べる。
export function isCSIIntermediate(byte: number): boolean {
  return (
    byte >= CSI_RANGE.INTERMEDIATE_START && byte <= CSI_RANGE.INTERMEDIATE_END
  );
}

/** Check if a byte is a CSI final byte (@ through ~) */
// CSI の終端バイト（@ から ~）かを調べる。
export function isCSIFinal(byte: number): boolean {
  return byte >= CSI_RANGE.FINAL_START && byte <= CSI_RANGE.FINAL_END;
}

/**
 * Generate a CSI sequence: ESC [ p1;p2;...;pN final
 * Single arg: treated as raw body
 * Multiple args: last is final byte, rest are params joined by ;
 */
// CSI シーケンスを組み立てる。
// 引数が1つなら本体をそのまま使う。
// 複数なら最後が終端バイトで、それ以外の引数はセミコロンで区切ったパラメーターにする。
export function csi(...args: (string | number)[]): string {
  if (args.length === 0) return CSI_PREFIX;
  if (args.length === 1) return `${CSI_PREFIX}${args[0]}`;
  const params = args.slice(0, -1);
  const final = args[args.length - 1];
  return `${CSI_PREFIX}${params.join(SEP)}${final}`;
}

/**
 * CSI final bytes - the command identifier
 */
// CSI のコマンドを識別する終端バイト。
export const CSI = {
  // Cursor movement
  // カーソルの移動
  CUU: 0x41, // A - Cursor Up （A - カーソルを上へ移動）
  CUD: 0x42, // B - Cursor Down（B はカーソルを下へ移す。）
  CUF: 0x43, // C - Cursor Forward（C はカーソルを前方へ移す。）
  CUB: 0x44, // D - Cursor Back（D はカーソルを後方へ移す。）
  CNL: 0x45, // E - Cursor Next Line（E はカーソルを次の行へ移す。）
  CPL: 0x46, // F - Cursor Previous Line（F はカーソルを前の行へ移す。）
  CHA: 0x47, // G - Cursor Horizontal Absolute（G はカーソルを指定列に移す。）
  CUP: 0x48, // H - Cursor Position （H - カーソル位置）
  CHT: 0x49, // I - Cursor Horizontal Tab（I はカーソルを次の水平タブ位置へ進める。）
  VPA: 0x64, // d - Vertical Position Absolute（d はカーソルを指定行に移す。）
  HVP: 0x66, // f - Horizontal Vertical Position（f はカーソルを指定した行と列に移す。）

  // Erase
  // 消去用のコマンド。
  ED: 0x4a, // J - Erase in Display（J は画面の指定範囲を消去する。）
  EL: 0x4b, // K - Erase in Line（K は行内の指定範囲を消去する。）
  ECH: 0x58, // X - Erase Character（X は文字を消去する。）

  // Insert/Delete
  // 挿入/削除
  IL: 0x4c, // L - Insert Lines（L は行を挿入する。）
  DL: 0x4d, // M - Delete Lines（M は行を削除する。）
  ICH: 0x40, // @ - Insert Characters（@ は文字を挿入する。）
  DCH: 0x50, // P - Delete Characters（P は文字を削除する。）

  // Scroll
  // スクロール
  SU: 0x53, // S - Scroll Up （S - 上へスクロール）
  SD: 0x54, // T - Scroll Down （T - 下へスクロール）

  // Modes
  // モード
  SM: 0x68, // h - Set Mode（h はモードを有効にする。）
  RM: 0x6c, // l - Reset Mode （l - モードを解除）

  // SGR
  SGR: 0x6d, // m - Select Graphic Rendition（m は文字の表示属性を選ぶ。）

  // Other
  // その他
  DSR: 0x6e, // n - Device Status Report（n はデバイスの状態報告を要求する。）
  DECSCUSR: 0x71, // q - Set Cursor Style (with space intermediate)（q は中間に空白を置いてカーソルの形状を設定する。）
  DECSTBM: 0x72, // r - Set Top and Bottom Margins（r は上下のマージンを設定する。）
  SCOSC: 0x73, // s - Save Cursor Position（s はカーソル位置を保存する。）
  SCORC: 0x75, // u - Restore Cursor Position（u はカーソル位置を復元する。）
  CBT: 0x5a, // Z - Cursor Backward Tabulation（Z はカーソルを前のタブ位置に戻す。）
} as const;

/**
 * Erase in Display regions (ED command parameter)
 */
// 画面消去の範囲を指定する ED コマンドのパラメーター。
export const ERASE_DISPLAY = ['toEnd', 'toStart', 'all', 'scrollback'] as const;

/**
 * Erase in Line regions (EL command parameter)
 */
// 行消去の範囲を指定する EL コマンドのパラメーター。
export const ERASE_LINE_REGION = ['toEnd', 'toStart', 'all'] as const;

/**
 * Cursor styles (DECSCUSR)
 */
// カーソルの形状（DECSCUSR）
export type CursorStyle = 'block' | 'underline' | 'bar';

export const CURSOR_STYLES: Array<{ style: CursorStyle; blinking: boolean }> = [
  { style: 'block', blinking: true }, // 0 - default（0 は既定値。）
  { style: 'block', blinking: true }, // 1
  { style: 'block', blinking: false }, // 2
  { style: 'underline', blinking: true }, // 3
  { style: 'underline', blinking: false }, // 4
  { style: 'bar', blinking: true }, // 5
  { style: 'bar', blinking: false }, // 6
];

// Cursor movement generators
// カーソル移動シーケンスの生成。

/** Move cursor up n lines (CSI n A) */
// カーソルを n 行上へ移す（CSI n A）。
export function cursorUp(n = 1): string {
  return n === 0 ? '' : csi(n, 'A');
}

/** Move cursor down n lines (CSI n B) */
// カーソルを n 行下へ移す（CSI n B）。
export function cursorDown(n = 1): string {
  return n === 0 ? '' : csi(n, 'B');
}

/** Move cursor forward n columns (CSI n C) */
// カーソルを n 列前方に移す（CSI n C）。
export function cursorForward(n = 1): string {
  return n === 0 ? '' : csi(n, 'C');
}

/** Move cursor back n columns (CSI n D) */
// カーソルを n 列後方に移す（CSI n D）。
export function cursorBack(n = 1): string {
  return n === 0 ? '' : csi(n, 'D');
}

/** Move cursor to column n (1-indexed) (CSI n G) */
// カーソルを 1 から数えた n 列目に移す（CSI n G）。
export function cursorTo(col: number): string {
  return csi(col, 'G');
}

/** Move cursor to column 1 (CSI G) */
// カーソルを 1 列目に移す（CSI G）。
export const CURSOR_LEFT = csi('G');

/** Move cursor to row, col (1-indexed) (CSI row ; col H) */
// カーソルを 1 から数えた指定の行と列へ移す（CSI row ; col H）。
export function cursorPosition(row: number, col: number): string {
  return csi(row, col, 'H');
}

/** Move cursor to home position (CSI H) */
// カーソルをホーム位置に移す（CSI H）。
export const CURSOR_HOME = csi('H');

/**
 * Move cursor relative to current position
 * Positive x = right, negative x = left
 * Positive y = down, negative y = up
 */
// 現在位置からカーソルを相対移動する。
// x が正なら右、負なら左。
// y が正なら下、負なら上。
export function cursorMove(x: number, y: number): string {
  let result = '';
  // Horizontal first (matches ansi-escapes behavior)
  // ansi-escapes の動作と同じく、先に水平方向へ移動する。
  if (x < 0) {
    result += cursorBack(-x);
  } else if (x > 0) {
    result += cursorForward(x);
  }
  // Then vertical
  // 続いて垂直方向へ移動する。
  if (y < 0) {
    result += cursorUp(-y);
  } else if (y > 0) {
    result += cursorDown(y);
  }
  return result;
}

/** Keep relative vertical cursor movement inside the active viewport. */
// 垂直方向の相対移動を、現在の表示領域内に収める。
export function clampCursorMoveY(y: number, terminalRows: number): number {
  const maxMove = Math.max(0, terminalRows - 1);
  return Math.max(-maxMove, Math.min(maxMove, y));
}

// Erase generators
// 消去シーケンスの生成。

/** Erase from cursor to end of line (CSI K) */
// カーソル位置から行末までを消去する（CSI K）。
export function eraseToEndOfLine(): string {
  return csi('K');
}

/** Erase entire line - constant form */
// 行全体を消去する定数形式。
export const ERASE_LINE = csi(2, 'K');

/** Erase from cursor to end of screen (CSI J) */
// カーソル位置から画面の末尾までを消去する（CSI J）。
export function eraseToEndOfScreen(): string {
  return csi('J');
}

/** Erase entire screen - constant form */
// 画面全体を消去する定数形式。
export const ERASE_SCREEN = csi(2, 'J');

/** Erase scrollback buffer (CSI 3 J) */
// スクロールバックバッファを消去する（CSI 3 J）。
export const ERASE_SCROLLBACK = csi(3, 'J');

/**
 * Erase n lines starting from cursor line, moving cursor up
 * This erases each line and moves up, ending at column 1
 */
// カーソルの行から上へ向かって n 行を消去する。
// 各行を消去しながら上へ移動し、最後に 1 列目に置く。
export function eraseLines(n: number): string {
  if (n <= 0) return '';
  let result = '';
  for (let i = 0; i < n; i++) {
    result += ERASE_LINE;
    if (i < n - 1) {
      result += cursorUp(1);
    }
  }
  result += CURSOR_LEFT;
  return result;
}

// Scroll
// スクロール

/** Scroll up n lines (CSI n S) */
// n 行上へスクロールする（CSI n S）。
export function scrollUp(n = 1): string {
  return n === 0 ? '' : csi(n, 'S');
}

/** Scroll down n lines (CSI n T) */
// n 行下へスクロールする（CSI n T）。
export function scrollDown(n = 1): string {
  return n === 0 ? '' : csi(n, 'T');
}

/** Set scroll region (DECSTBM, CSI top;bottom r). 1-indexed, inclusive. */
// スクロール領域の上下端を設定する。
// DECSTBM は 1 から数え、両端を含む。
export function setScrollRegion(top: number, bottom: number): string {
  return csi(top, bottom, 'r');
}

/** Reset scroll region to full screen (DECSTBM, CSI r). Homes the cursor. */
// DECSTBM でスクロール領域を画面全体に戻し、カーソルをホーム位置へ移す。
export const RESET_SCROLL_REGION = csi('r');

// Bracketed paste markers (input from terminal, not output)
// These are sent by the terminal to delimit pasted content when
// bracketed paste mode is enabled (via DEC mode 2004)
// 貼り付け範囲を示す、端末からの入力用マーカー。
// DEC モード 2004 を有効にすると、端末が貼り付け内容の開始と終了を示す。

/** Sent by terminal before pasted content (CSI 200 ~) */
// 端末が貼り付け内容の前に送る（CSI 200 ~）。
export const PASTE_START = csi('200~');

/** Sent by terminal after pasted content (CSI 201 ~) */
// 端末が貼り付け内容の後に送る（CSI 201 ~）。
export const PASTE_END = csi('201~');

// Focus event markers (input from terminal, not output)
// These are sent by the terminal when focus changes while
// focus events mode is enabled (via DEC mode 1004)
// フォーカス変化を示す、端末からの入力用マーカー。
// DEC モード 1004 が有効な状態でフォーカスが変わると送られる。

/** Sent by terminal when it gains focus (CSI I) */
// 端末がフォーカスを得たときに送る（CSI I）。
export const FOCUS_IN = csi('I');

/** Sent by terminal when it loses focus (CSI O) */
// 端末がフォーカスを失ったときに送る（CSI O）。
export const FOCUS_OUT = csi('O');

// Kitty keyboard protocol (CSI u)
// Enables enhanced key reporting with modifier information
// See: https://sw.kovidgoyal.net/kitty/keyboard-protocol/
// Kitty のキーボードプロトコル（CSI u）により、修飾キーの情報を含む拡張キー報告を有効にする。

/**
 * Enable Kitty keyboard protocol with basic modifier reporting
 * CSI > 1 u - pushes mode with flags=1 (disambiguate escape codes)
 * This makes Shift+Enter send CSI 13;2 u instead of just CR
 */
// 基本的な修飾キー報告を有効にする。
// CSI > 1 u は、フラグ 1 でエスケープコードを区別するモードをスタックに積む。
// これにより Shift+Enter は CR ではなく CSI 13;2 u を送る。
export const ENABLE_KITTY_KEYBOARD = csi('>1u');

/**
 * Disable Kitty keyboard protocol
 * CSI < u - pops the keyboard mode stack
 */
// CSI < u でキーボードモードのスタックから1つ戻し、Kitty キーボードプロトコルを無効にする。
export const DISABLE_KITTY_KEYBOARD = csi('<u');

/**
 * Enable xterm modifyOtherKeys level 2.
 * tmux accepts this (not the kitty stack) to enable extended keys — when
 * extended-keys-format is csi-u, tmux then emits keys in kitty format.
 */
// xterm の modifyOtherKeys をレベル2で有効にする。
// tmux で拡張キーを有効にするには Kitty のスタックではなくこちらを使う。
// extended-keys-format が csi-u なら、その後のキーは Kitty 形式で届く。
export const ENABLE_MODIFY_OTHER_KEYS = csi('>4;2m');

/**
 * Disable xterm modifyOtherKeys (reset to default).
 */
// xterm の modifyOtherKeys を既定値に戻して無効にする。
export const DISABLE_MODIFY_OTHER_KEYS = csi('>4m');
