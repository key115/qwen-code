/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 存在しないスラッシュコマンドが入力されたときに「もしかして /update ?」
// のような候補を出すための、文字列の近さ（編集距離）計算。
// 主な呼び出し元: nonInteractiveCliCommands.ts、commands/index.ts の findClosestCommand()。

/**
 * Optimal-string-alignment (OSA) edit distance between two strings.
 *
 * Like Levenshtein but counts a single adjacent transposition as one edit, so
 * common two-key typos (e.g. "udpate" -> "update") score 1 instead of 2. OSA
 * does not allow a substring to be edited more than once; that restriction is
 * irrelevant for short command names and keeps the implementation small.
 */
// ２つの文字列の最適文字列整列（OSA）編集距離。
// レーベンシュタイン距離と似ているが、隣接文字の入れ替えを１回と数えるため、
// ２キーの順序間違い（例 "udpate" → "update"）の
// 距離は 2 ではなく 1 になる。OSA は同じ部分文字列を
// 複数回編集できないが、短いコマンド名には影響せず、実装を簡素に保てる。
export function damerauLevenshtein(a: string, b: string): number {
  if (a === b) {
    return 0;
  }
  const rows = a.length;
  const cols = b.length;
  if (rows === 0) {
    return cols;
  }
  if (cols === 0) {
    return rows;
  }

  // 【補足】動的計画法（DP）の表。dp[i][j] は「a の先頭 i 文字」を「b の先頭 j 文字」に変える最小編集回数。
  // 1 行目と 1 列目は空文字との距離（＝文字数）で初期化する。
  // `dp[i]![j]!` の `!` は「undefined ではない」とコンパイラに伝える非 null アサーション
  // （noUncheckedIndexedAccess 設定下では配列アクセスが undefined になりうる型になるため）。
  const dp: number[][] = Array.from({ length: rows + 1 }, (_, i) =>
    Array.from({ length: cols + 1 }, (__, j) => (i === 0 ? j : j === 0 ? i : 0)),
  );

  for (let i = 1; i <= rows; i++) {
    for (let j = 1; j <= cols; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i]![j] = Math.min(
        dp[i - 1]![j]! + 1, // deletion （削除する）
        dp[i]![j - 1]! + 1, // insertion （挿入する）
        dp[i - 1]![j - 1]! + cost, // substitution （置き換える）
      );
      if (
        i > 1 &&
        j > 1 &&
        a[i - 1] === b[j - 2] &&
        a[i - 2] === b[j - 1]
      ) {
        dp[i]![j] = Math.min(dp[i]![j]!, dp[i - 2]![j - 2]! + 1); // transposition （隣接文字の入れ替え）
      }
    }
  }

  return dp[rows]![cols]!;
}

/**
 * Returns the candidate name (or alias) closest to `input` within
 * `maxEditDistance`, or `undefined` when nothing is close enough.
 *
 * Each candidate contributes its name plus any aliases; the exact matched
 * string that achieves the minimum distance is returned (which may be an
 * alias). Ties keep the first candidate in iteration order. A length prune
 * skips candidates that cannot possibly be within range before the (cheap, but
 * still avoidable) distance is computed.
 */
// `maxEditDistance` 以内で `input` に最も
// 近い候補名または別名を返す。該当する候補がなければ `undefined`。
// 候補ごとに正式名と別名を調べ、最小距離に
// なった文字列そのものを返すため、別名が返る場合もある。
// 同点なら反復順で先の候補を残す。
// 距離の計算は軽いが、長さの差だけで範囲外と
// 分かる候補では省略する。
export function findClosestCommand(
  input: string,
  candidates: ReadonlyArray<{ name: string; aliases?: readonly string[] }>,
  options: { maxEditDistance?: number } = {},
): string | undefined {
  // 【補足】既定の許容距離は 1（1 文字の誤字・脱字・入れ替えまで）。大きくすると無関係な候補が出やすくなる。
  const maxEditDistance = options.maxEditDistance ?? 1;
  const names = candidates.flatMap((candidate) => [
    candidate.name,
    ...(candidate.aliases ?? []),
  ]);

  let best: string | undefined;
  let bestDistance = maxEditDistance + 1;

  for (const name of names) {
    if (Math.abs(name.length - input.length) > maxEditDistance) {
      continue;
    }
    const distance = damerauLevenshtein(input, name);
    if (distance < bestDistance) {
      bestDistance = distance;
      best = name;
    }
  }

  return best;
}
