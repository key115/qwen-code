/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /review が起動するレビューエージェントのプロンプト先頭にある
// 「You are review agent `<role>` — ...」という識別行（identity line）を解析し、
// 表示用ラベル（`chunk 3` / `agent <role> (round 2)` / `agent <role> (<path>)` など）に変換する。
// 主な呼び出し元:
//   - packages/cli/src/commands/review/cost-ledger.ts（labelFromIdentityLine: コスト台帳の行ラベル）
//   - packages/cli/src/commands/review/lib/coverage.ts（labelFromLaunchPrompt: カバレッジ開示のラベル）
// 識別行を生成する側は agent-prompt（起動プロンプトの組み立て）で、書式を変えるときはここも合わせる必要がある。

// The identity line `agent-prompt` bakes into every launch it builds —
// `You are review agent `<role>` — <label>[ (round N)].[ Your file: `<path>`.]`
// — and the ONE parser for it. Two independent copies existed (cost-ledger's
// row labels and coverage's disclosure labels), which is how the format and
// its readers drift apart: when the builder changes and a copy is missed,
// that reader silently falls back to first-line prose.
//
// What each caller decides for itself is WHICH line to feed the parser.
// cost-ledger trusts only the prompt's first line (the text below can QUOTE
// other agents' identity lines, and a whole-launch match would hand the
// quoted label to the agent carrying the quote); coverage scans for the
// first line-anchored identity line, because orchestrators prepend context
// lines to the launches they write (measured: twelve finders shared one
// PR-summary first line, and every disclosure rendered the same PR quote).
// `agent-prompt` が毎回の起動プロンプトに組み込む、役割・ラベル・任意のラウンド番号とファイルパスを含む識別行と、その共通のパーサー。
// cost-ledger の行ラベル用と coverage の開示ラベル用に別々の実装があると、生成形式の変更に片方が追従せず、黙って先頭の説明文に戻る。
// どの行を解析するかは呼び出し側が選ぶ。
// cost-ledger は他のエージェントの識別行を引用した部分を本人と取り違えないよう、先頭行だけを調べる。
// coverage はオーケストレーターの前置きの後にある本人の識別行を見つけるため、行頭に一致する最初の行を探す。
// 実測では12個の探索エージェントに同じ PR 要約が前置きされ、以前はすべてに同じ引用が表示された。

/**
 * A role that IS a chunk assignment — `chunk 3 of 7` — labels as its id.
 * The shape matches coverage's `CHUNK_RE` (whitespace-tolerant,
 * case-insensitive) so both readers resolve the same role the same way; a
 * hand-edited `Chunk 3 of 7` used to resolve as a chunk owner in the posted
 * body and a role agent in the ledger row. Anchored, because here the whole
 * role slot is the candidate, not a substring of a prompt.
 */
// `chunk 3 of 7` のような差分区画の担当は区画 ID で表示する。
// coverage の `CHUNK_RE` と同様に空白の違いや大小文字を許容し、二つの読み取り経路で同じ役割を同じように扱う。
// 以前は手で `Chunk 3 of 7` に変えると、投稿本文では区画の担当、台帳ではその他の役割になっていた。
// ここではプロンプト中の任意の文字列でなく役割欄全体を判定するので、先頭と末尾を固定する。
const CHUNK_ROLE_RE = /^chunk\s+(\d+)\s+of\s+\d+$/i;

// 【補足】識別行そのものの正規表現。キャプチャ1 = バッククォート内の役割名、キャプチャ2 = 残り（ラベル・
// `(round N)`・`Your file: ...` を含む）。行全体に `^...$` で固定しているので、行の途中に引用された識別行には一致しない。
const IDENTITY_LINE_RE = /^You are review agent `([^`\n]+)`(.*)$/;

/**
 * The label for ONE identity line, or null when the line is not one.
 *
 * Precedence mirrors what each suffix distinguishes: a chunk role is its
 * chunk id; a round suffix separates pipeline stages that share a role
 * (verify round 1 vs 2); the owned-file suffix separates the per-heavy-file
 * launches of an invariant role. Round wins over file when both appear —
 * the same order cost-ledger's rows always used.
 */
// 一行の識別行に対応するラベルを返し、識別行でなければ null。
// 優先順位は各接尾辞が何を区別するかに従う。
// 区画担当は区画 ID、ラウンド接尾辞は同じ役割を共有するパイプライン段階（検証ラウンド1と2など）、ファイル接尾辞は不変条件役割の重いファイルごとの起動を区別する。
// 両方あれば cost-ledger の従来の行と同じくラウンドを優先する。
export function labelFromIdentityLine(line: string): string | null {
  // CRLF tolerance: callers hand over lines split on `\n` alone (and
  // cost-ledger slices at the first `\n`), so a prompt recorded with CRLF
  // endings leaves a trailing `\r` that `$` will not anchor past — every
  // parse would fail and every label fall back to first-line prose, the
  // exact defect the parser exists to end.
  // CRLF にも対応する。
  // 呼び出し元は LF だけで分割し、cost-ledger は最初の LF で切るので、CRLF の行末には CR が残り、`$` が期待する末尾と一致しない。
  // そのため全行の解析が失敗し、どのラベルも先頭の説明文に戻る事態を防ぐ。
  const m = IDENTITY_LINE_RE.exec(line.replace(/\r$/, ''));
  if (!m) return null;
  // 【補足】配列の分割代入（destructuring）。先頭要素（一致全体）を読み飛ばし、キャプチャ1・2を role・rest に受け取る。
  // 以下は優先順位どおりに判定する: 区画担当 → ラウンド番号 → 担当ファイル → 役割名のみ。
  const [, role, rest] = m;
  const chunk = CHUNK_ROLE_RE.exec(role);
  if (chunk) return `chunk ${chunk[1]}`;
  const round = /\(round (\d+)\)/.exec(rest);
  if (round) return `agent ${role} (round ${round[1]})`;
  const file = /Your file: `([^`\n]+)`/.exec(rest);
  if (file) return `agent ${role} (${file[1]})`;
  return `agent ${role}`;
}

/**
 * The first line-anchored identity line in a launch prompt, parsed. For a
 * CLI-built launch the identity IS line one, so its own line always wins
 * over anything quoted below it; a launcher-prepended context line is prose
 * and never matches, so the agent's own line is still the first hit.
 */
// 起動プロンプトで最初に行頭から一致する識別行を解析する。
// CLI が作るプロンプトでは一行目が本人の行なので、その後の引用より先に一致する。
// 起動側が前に付けたコンテキストは通常の文章であり、識別行には一致しない。
export function labelFromLaunchPrompt(prompt: string): string | null {
  // One multiline scan, not a split: this runs for every agent record of
  // every coverage pass, and launcher-built prompts carry a diff-sized tail
  // that a line-array materializes for nothing.
  // 行の配列に分けず、複数行の文字列を一回走査する。
  // カバレッジを調べるたびに全エージェントの記録に対して呼ぶため、差分ほどの長さがあるプロンプトの末尾まで配列に展開する無駄を避ける。
  // 【補足】`m` フラグ（multiline）で `^` が各行頭に一致する。最初に見つかった識別行 1 行だけを取り出し、
  // 解析自体は labelFromIdentityLine に任せる（書式の解釈を 1 箇所にまとめるため）。
  const m = /^You are review agent `[^`\n]+`[^\n]*/m.exec(prompt);
  return m ? labelFromIdentityLine(m[0]) : null;
}
