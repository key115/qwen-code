/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Ink の KeypressContext が生成する Key オブジェクトを、
// 疑似端末（PTY）へ書き込める ANSI エスケープシーケンス／制御文字に変換する。
// シェルコマンド実行中にユーザーのキー入力をそのまま子プロセスへ転送する用途で使う。
// 主な呼び出し元: ui/components/ShellInputPrompt.tsx、ui/opentui/opentui-app-shell.tsx。

import type { Key } from '../contexts/KeypressContext.js';

export type { Key };

/**
 * Translates a Key object into its corresponding ANSI escape sequence.
 * This is useful for sending control characters to a pseudo-terminal.
 *
 * 日本語
 * Key オブジェクトを対応する ANSI エスケープシーケンスに変換する。
 * 疑似端末（pseudo-terminal）に制御文字を送る際に使う。
 *
 * @param key The Key object to translate.（変換する Key オブジェクト）
 * @returns The ANSI escape sequence as a string, or null if no mapping exists.（ANSI エスケープシーケンス文字列。対応がなければ null）
 */
export function keyToAnsi(key: Key): string | null {
  if (key.ctrl) {
    // Ctrl + letter
    // Ctrl + 英字
    // 【補足】Ctrl+A=0x01 … Ctrl+Z=0x1A という端末の慣例に従い、英字の位置から制御コードを計算する。
    if (key.name >= 'a' && key.name <= 'z') {
      return String.fromCharCode(
        key.name.charCodeAt(0) - 'a'.charCodeAt(0) + 1,
      );
    }
    // Other Ctrl combinations might need specific handling
    // その他の Ctrl の組み合わせは個別対応が必要な場合がある
    // 【補足】'c' は上の英字範囲で既に処理されるため、この case には実際には到達しない。
    switch (key.name) {
      case 'c':
        return '\x03'; // ETX (End of Text), commonly used for interrupt （ETX（テキスト終了）。割り込みによく使われる）
      // Add other special ctrl cases if needed
      // 必要に応じて他の特殊な Ctrl ケースを追加する
      default:
        break;
    }
  }

  // Arrow keys and other special keys
  // 矢印キーなどの特殊キー（CSI シーケンス `ESC [ ...` に変換）
  switch (key.name) {
    case 'up':
      return '\x1b[A';
    case 'down':
      return '\x1b[B';
    case 'right':
      return '\x1b[C';
    case 'left':
      return '\x1b[D';
    case 'escape':
      return '\x1b';
    case 'tab':
      return '\t';
    case 'backspace':
      return '\x7f';
    case 'delete':
      return '\x1b[3~';
    case 'home':
      return '\x1b[H';
    case 'end':
      return '\x1b[F';
    case 'pageup':
      return '\x1b[5~';
    case 'pagedown':
      return '\x1b[6~';
    default:
      break;
  }

  // Enter/Return
  // Enter/Return キー（CR に変換）
  if (key.name === 'return') {
    return '\r';
  }

  // If it's a simple character, return it.
  // 単純な文字であればそのまま返す。
  if (!key.ctrl && !key.meta && key.sequence) {
    return key.sequence;
  }

  return null;
}
