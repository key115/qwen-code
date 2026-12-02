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
 * ANSI Control Characters and Escape Sequence Introducers
 *
 * Based on ECMA-48 / ANSI X3.64 standards.
 */
// ECMA-48 と ANSI X3.64 に基づく ANSI 制御文字と、エスケープシーケンスの導入子。

/**
 * C0 (7-bit) control characters
 */
// 7ビットの C0 制御文字。
export const C0 = {
  NUL: 0x00,
  SOH: 0x01,
  STX: 0x02,
  ETX: 0x03,
  EOT: 0x04,
  ENQ: 0x05,
  ACK: 0x06,
  BEL: 0x07,
  BS: 0x08,
  HT: 0x09,
  LF: 0x0a,
  VT: 0x0b,
  FF: 0x0c,
  CR: 0x0d,
  SO: 0x0e,
  SI: 0x0f,
  DLE: 0x10,
  DC1: 0x11,
  DC2: 0x12,
  DC3: 0x13,
  DC4: 0x14,
  NAK: 0x15,
  SYN: 0x16,
  ETB: 0x17,
  CAN: 0x18,
  EM: 0x19,
  SUB: 0x1a,
  ESC: 0x1b,
  FS: 0x1c,
  GS: 0x1d,
  RS: 0x1e,
  US: 0x1f,
  DEL: 0x7f,
} as const;

// String constants for output generation
// 出力の生成に使う文字列定数。
export const ESC = '\x1b';
export const BEL = '\x07';
export const SEP = ';';

/**
 * Escape sequence type introducers (byte after ESC)
 */
// ESC の直後に来て、シーケンスの種類を示す導入バイト。
export const ESC_TYPE = {
  CSI: 0x5b, // [ - Control Sequence Introducer（開き角括弧は制御シーケンスの導入子。）
  OSC: 0x5d, // ] - Operating System Command（閉じ角括弧はオペレーティングシステムコマンドの導入子。）
  DCS: 0x50, // P - Device Control String （P - デバイス制御文字列）
  APC: 0x5f, // _ - Application Program Command（アンダースコアはアプリケーションプログラムコマンドの導入子。）
  PM: 0x5e, // ^ - Privacy Message（キャレットはプライバシーメッセージの導入子。）
  SOS: 0x58, // X - Start of String （X - 文字列の開始）
  ST: 0x5c, // \ - String Terminator（バックスラッシュは文字列終端を示す。）
} as const;

/**
 * Check if a byte is an ESC sequence final byte (0-9, :, ;, <, =, >, ?, @ through ~)
 * ESC sequences have a wider final byte range than CSI
 */
// ESC シーケンスの終端バイトかを調べる。
// 数字やその後に並ぶ記号から ~ までを終端に使え、CSI より範囲が広い。
export function isEscFinal(byte: number): boolean {
  return byte >= 0x30 && byte <= 0x7e;
}
