/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Command quoting utilities for safe shell execution.
 * Handles heredocs, multiline strings, stdin redirection, and Windows null redirect rewriting.
 *
 * 日本語
 * シェルで安全に実行するためのコマンドのクォート（quoting）ユーティリティ。
 * ヒアドキュメント、複数行文字列、標準入力リダイレクト、Windows 形式の null リダイレクト書き換えを扱う。
 */

// 【補足】このファイルの役割: LLM が生成したシェルコマンド文字列を `eval` に渡せる形に変換する。
// - 主な呼び出し元: packages/harness/core/src/utils/shell/bashProvider.ts（Shell ツールのコマンド組み立て）。
// - `< /dev/null` を付けるのは、コマンドが標準入力待ちで止まる（対話プロンプト等）のを防ぐため。
// - クォートを誤ると、コマンドが別のコマンドとして解釈される（インジェクション）や改行が壊れる危険がある。

import { quote } from 'shell-quote';

/**
 * Detects heredoc syntax in a command string.
 * Matches <<EOF, <<'EOF', <<"EOF", <<-EOF, <<\EOF patterns.
 * Excludes bit-shift operators (e.g., `1 << 2`).
 *
 * 日本語
 * コマンド文字列中のヒアドキュメント（heredoc）構文を検出する。
 * <<EOF, <<'EOF', <<"EOF", <<-EOF, <<\EOF の形式に一致する。
 * ビットシフト演算子（例: `1 << 2`）は除外する。
 *
 * 【注意: 実装との差異】「ビットシフトを除外する」とあるが、実際の containsHeredoc() は
 * ビットシフト/算術式が見つかっても保守的に true（ヒアドキュメント扱い）を返すため、除外はしていない。
 */
// Pre-compiled regex patterns for heredoc detection
// ヒアドキュメント検出用に事前コンパイルした正規表現（呼び出しごとの再生成を避ける）
const HEREDOC_PATTERN = /<<[-~]?\s*\\?['"]?\w+['"]?/;
const BIT_SHIFT_PATTERN = /\d\s*<<\s*\d/;
const ARITHMETIC_PATTERN = /\$\(\(/;

function containsHeredoc(command: string): boolean {
  const heredocPattern = HEREDOC_PATTERN;
  const bitShiftPattern = BIT_SHIFT_PATTERN;
  const arithmeticPattern = ARITHMETIC_PATTERN;

  if (!heredocPattern.test(command)) {
    return false;
  }

  // If it looks like arithmetic or bit-shift, it's not a heredoc
  // 算術式やビットシフトに見える場合はヒアドキュメントではない（とコメントにはあるが、下の処理を参照）
  if (bitShiftPattern.test(command) || arithmeticPattern.test(command)) {
    // Could still have heredocs alongside arithmetic, but conservatively treat as heredoc
    // to avoid breaking valid heredoc commands
    // 算術式と並んでヒアドキュメントがある可能性もあるため、正しいヒアドキュメントのコマンドを
    // 壊さないよう保守的にヒアドキュメントとして扱う（結果としてこの分岐も true を返す）
    return true;
  }

  return true;
}

/**
 * Detects actual newlines inside quoted strings (single or double).
 *
 * 日本語
 * クォートされた文字列（シングル/ダブル）の内部に実際の改行が含まれるかを検出する。
 */
// Pre-compiled regex patterns for multiline string detection
// 複数行文字列検出用に事前コンパイルした正規表現（`s` フラグで `.` が改行にも一致）
const SINGLE_QUOTE_MULTILINE = /'[^']*\n[^']*'/s;
const DOUBLE_QUOTE_MULTILINE = /"[^"]*\n[^"]*"/s;

function containsMultilineString(command: string): boolean {
  return (
    SINGLE_QUOTE_MULTILINE.test(command) || DOUBLE_QUOTE_MULTILINE.test(command)
  );
}

/**
 * Single-quote a string for use inside `eval`.
 * Escapes existing single quotes using the `'"'"'` technique.
 *
 * 日本語
 * `eval` 内で使うために文字列をシングルクォートで囲む。
 * 文字列中の既存のシングルクォートは `'"'"'` の手法でエスケープする。
 *
 * 【補足】例: `it's` → `'it'"'"'s'`。シングルクォート内ではエスケープが効かないため、
 * 一度クォートを閉じ、`"'"` で `'` 1 文字を連結し、再びクォートを開く。
 */
export function singleQuoteForEval(s: string): string {
  return "'" + s.replace(/'/g, "'\"'\"'") + "'";
}

/**
 * Quotes a shell command for safe execution via `eval`.
 *
 * Three paths:
 * 1. Heredoc commands: Manual single-quote escaping, no stdin redirect.
 * 2. Multiline string commands: Manual single-quote escaping, with optional stdin redirect.
 * 3. Regular commands: Uses shell-quote library, with optional stdin redirect.
 *
 * 日本語
 * `eval` で安全に実行できるようシェルコマンドをクォートする。
 *
 * 3 つの経路がある:
 * 1. ヒアドキュメントを含むコマンド: 手動でシングルクォートのエスケープを行い、stdin リダイレクトは付けない。
 * 2. 複数行文字列を含むコマンド: 手動でシングルクォートのエスケープを行い、必要なら stdin リダイレクトを付ける。
 * 3. 通常のコマンド: shell-quote ライブラリを使い、必要なら stdin リダイレクトを付ける。
 *
 * @param command - The raw command string.（加工前のコマンド文字列）
 * @param addStdinRedirect - Whether to append `< /dev/null` for stdin safety.（stdin 待ちを防ぐため `< /dev/null` を付けるか。既定 true）
 */
export function quoteShellCommand(
  command: string,
  addStdinRedirect: boolean = true,
): string {
  if (containsHeredoc(command)) {
    // Heredocs cannot have stdin redirected (they ARE stdin)
    // ヒアドキュメントには stdin リダイレクトを付けられない（ヒアドキュメント自体が stdin のため）
    return singleQuoteForEval(command);
  }

  if (containsMultilineString(command)) {
    // Multiline strings need manual quoting to preserve newlines
    // 複数行文字列は改行を保つために手動でクォートする必要がある
    const quoted = singleQuoteForEval(command);
    if (addStdinRedirect) {
      return quoted + ' < /dev/null';
    }
    return quoted;
  }

  // Regular command: use shell-quote for proper escaping
  // 通常のコマンド: shell-quote で適切にエスケープする。
  // 【補足】`{ op: '<' }` は shell-quote の「演算子トークン」で、クォートされずに `<` として出力される。
  // `as Parameters<typeof quote>[0]` は quote() の第 1 引数の型を取り出して型を合わせるための型アサーション。
  const args = addStdinRedirect
    ? [command, { op: '<' }, '/dev/null']
    : [command];
  return quote(args as Parameters<typeof quote>[0]);
}

/**
 * Checks if a command already has stdin redirection (e.g., `< file`, `< /dev/null`).
 * Does not match heredocs (`<<`) or process substitution (`<(`).
 *
 * 日本語
 * コマンドに既に stdin リダイレクト（例: `< file`, `< /dev/null`）があるかを確認する。
 * ヒアドキュメント（`<<`）やプロセス置換（`<(`）には一致しない（否定先読み `(?![<(])` で除外）。
 */
export function hasStdinRedirect(command: string): boolean {
  return /(?:^|[\s;&|])<(?![<(])\s*\S+/.test(command);
}

/**
 * Determines whether `< /dev/null` should be added to a command.
 * Returns false if the command uses heredocs or already has stdin redirection.
 *
 * 日本語
 * コマンドに `< /dev/null` を付けるべきかを判定する。
 * ヒアドキュメントを使っている、または既に stdin リダイレクトがある場合は false を返す。
 */
export function shouldAddStdinRedirect(command: string): boolean {
  if (containsHeredoc(command)) {
    return false;
  }
  if (hasStdinRedirect(command)) {
    return false;
  }
  return true;
}

/**
 * Rewrites Windows-style null redirects (`>nul`, `2>nul`, `&>nul`, `>>nul`)
 * to Unix equivalents (`>/dev/null`, etc.).
 *
 * 日本語
 * Windows 形式の null リダイレクト（`>nul`, `2>nul`, `&>nul`, `>>nul`）を
 * Unix の同等表現（`>/dev/null` など）に書き換える。
 *
 * 【補足】LLM が Windows 向けの書き方をしても Git Bash 等で動くようにするため。
 * 書き換えずに bash で実行すると `nul` という名前のファイルが作られてしまう。
 * 後続の先読み `(?=\s|$|...)` により `>null.txt` のような通常のファイル名は書き換えない。
 */
export function rewriteWindowsNullRedirect(command: string): string {
  return command.replace(
    /(\d?&?>+\s*)[Nn][Uu][Ll](?=\s|$|[|&;)\n])/g,
    '$1/dev/null',
  );
}
