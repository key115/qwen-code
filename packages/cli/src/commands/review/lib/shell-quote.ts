/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `/review` サブコマンド群がエージェント（LLM）やユーザーへ
// 「このコマンドを実行せよ」と提示するコマンド文字列に、ファイルパスを安全に埋め込むための
// POSIX シェル用クォート関数を 1 つだけ提供する小さなユーティリティ。
// 主な利用元: packages/cli/src/commands/review/check-coverage.ts、agent-prompt.ts、
// lib/coverage.ts、scratch-tree.ts、compose-review.ts、commands/autofix-pr/worktree.ts。

/**
 * A path, quoted for a POSIX shell — the form every printed repair command
 * uses. Bare interpolation split a copy-pasted `--plan` at the first space; a
 * plain `'…'` wrap traded that for breaking on the first embedded apostrophe
 * (`~/Documents/John's Projects/…` is an ordinary macOS workspace). The
 * `'\''` dance closes both: end the quote, emit a literal `'`, reopen.
 * Same pattern as `shellQuoteForSh` in ui/standalone-update.ts.
 *
 * 日本語
 * POSIX シェル向けにクォートしたパス。出力する修復コマンドはすべてこの形を使う。
 * そのまま埋め込むと、コピー＆ペーストした `--plan` が最初の空白で分割されてしまう。
 * 単純に `'…'` で囲むだけだと、今度はパス中のアポストロフィ（`'`）で壊れる
 * （`~/Documents/John's Projects/…` は macOS ではごく普通のワークスペース）。
 * `'\''` の手法で両方を防ぐ: クォートを閉じ、リテラルの `'` を出し、再びクォートを開く。
 * ui/standalone-update.ts の `shellQuoteForSh` と同じパターン。
 *
 * 【補足】例: `/a/John's dir` → `'/a/John'\''s dir'`。
 * 呼び出し元: check-coverage.ts / agent-prompt.ts / scratch-tree.ts / compose-review.ts /
 * lib/coverage.ts など、LLM エージェントに提示する `qwen review ...` コマンド文字列を組み立てる箇所。
 */
export function shellQuotePath(p: string): string {
  return `'${p.replace(/'/g, "'\\''")}'`;
}
