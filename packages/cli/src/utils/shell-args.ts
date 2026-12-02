/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Shell-ish argument tokenization for skill argument strings, shared by the
// review and audit parse-args subcommands from the CLI-level shared home.
//
// 日本語
// スキルの引数文字列をシェル風にトークンへ分ける。
// レビューと監査の parse-args サブコマンドで使うため、CLI 共通の場所に置く。

/**
 * Split a raw argument string on whitespace, honoring single and double
 * quotes (quotes are stripped, their content kept verbatim — a quoted path
 * with spaces or shell metacharacters survives as one literal token).
 *
 * 日本語
 * 引数文字列を空白で分割し、単一引用符と二重引用符を解釈する。
 * 引用符自体は除くが、中身はそのまま保持する。空白やシェルの特殊文字を含む
 * パスを引用符で囲めば、文字どおりの 1 トークンとして残る。
 */
export function tokenizeArgs(raw: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let sawAny = false;
  for (const ch of raw) {
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      sawAny = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current || sawAny) tokens.push(current);
      current = '';
      sawAny = false;
      continue;
    }
    current += ch;
  }
  if (current || sawAny) tokens.push(current);
  return tokens;
}
