/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// UI helpers only. Submitted references are handled by core attachments.
// UI 用の補助処理。
// 送信した参照はコアの添付データ処理が扱う。

/**
 * Escapes unescaped @ symbols so they are not interpreted as @path commands.
 */
// エスケープされていない @ をエスケープし、@path コマンドとして解釈されないようにする。
export function escapeAtSymbols(text: string): string {
  return text.replace(/(?<!\\)@/g, '\\@');
}

/**
 * Highlighting pattern for the path/command part of an @ reference.
 * It uses strict ASCII whitespace delimiters to allow Unicode characters like NNBSP in filenames.
 *
 * 1. "(?:[^"]*)" matches a double-quoted string (for Windows paths with spaces).
 * 2. \\. matches any escaped character (e.g., \ ).
 * 3. [^ \t\n\r,;!?()\[\]{}.] matches any character that is NOT a delimiter and NOT a period.
 * 4. \.(?!$|[ \t\n\r]) matches a period ONLY if it is NOT followed by whitespace or end-of-string.
 */
// @ 参照のうちパスまたはコマンド部分を強調するパターン。
// ファイル名に NNBSP などの Unicode 文字を含められるよう、空白による区切りには ASCII の空白類だけを使う。
// ①二重引用符に囲まれた文字列に一致する（空白を含む Windows パス用）。
// ②エスケープされた任意の 1 文字に一致する。
// ③区切り文字でもピリオドでもない文字に一致する。
// ④ピリオドの直後が空白類でも文字列の末尾でもない場合に限り、そのピリオドに一致する。
export const AT_MENTION_HIGHLIGHT_REGEX_SOURCE =
  '(?:(?:"(?:[^"]*)")|(?:\\\\.|[^ \\t\\n\\r,;!?()\\[\\]{}.]|\\.(?!$|[ \\t\\n\\r])))+';
