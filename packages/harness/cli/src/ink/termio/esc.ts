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
 * ESC Sequence Parser
 *
 * Handles simple escape sequences: ESC + one or two characters
 */
// ESC シーケンスのパーサー。
// ESC の後に 1～2 文字が続く単純なシーケンスを扱う。

import type { Action } from './types.js';

/** Save cursor state (DECSC, ESC 7). */
// カーソル状態を保存する（DECSC、ESC 7）。
export const SAVE_CURSOR = '\x1b7';

/** Restore cursor state (DECRC, ESC 8). */
// カーソル状態を復元する（DECRC、ESC 8）。
export const RESTORE_CURSOR = '\x1b8';

/**
 * Parse a simple ESC sequence
 *
 * @param chars - Characters after ESC (not including ESC itself)
 */
// 単純な ESC シーケンスを解析する。
// chars には ESC 自体を除き、後に続く文字だけを渡す。
export function parseEsc(chars: string): Action | null {
  if (chars.length === 0) return null;

  const first = chars[0]!;

  // Full reset (RIS)
  // 全リセット（RIS）
  if (first === 'c') {
    return { type: 'reset' };
  }

  // Cursor save (DECSC)
  // カーソルの保存（DECSC）。
  if (first === '7') {
    return { type: 'cursor', action: { type: 'save' } };
  }

  // Cursor restore (DECRC)
  // カーソルの復元（DECRC）。
  if (first === '8') {
    return { type: 'cursor', action: { type: 'restore' } };
  }

  // Index - move cursor down (IND)
  // インデックス（IND）でカーソルを下げる。
  if (first === 'D') {
    return {
      type: 'cursor',
      action: { type: 'move', direction: 'down', count: 1 },
    };
  }

  // Reverse index - move cursor up (RI)
  // 逆インデックス（RI）でカーソルを上げる。
  if (first === 'M') {
    return {
      type: 'cursor',
      action: { type: 'move', direction: 'up', count: 1 },
    };
  }

  // Next line (NEL)
  // 次の行へ移動する（NEL）。
  if (first === 'E') {
    return { type: 'cursor', action: { type: 'nextLine', count: 1 } };
  }

  // Horizontal tab set (HTS)
  // 水平タブ位置を設定（HTS）
  if (first === 'H') {
    return null; // Tab stop, not commonly needed（タブ位置を設定する。必要になることは少ない。）
  }

  // Charset selection (ESC ( X, ESC ) X, etc.) - silently ignore
  // ESC に括弧と指定文字が続く文字集合の選択は、通知せず無視する。
  if ('()'.includes(first) && chars.length >= 2) {
    return null;
  }

  // Unknown
  // 不明
  return { type: 'unknown', sequence: `\x1b${chars}` };
}
