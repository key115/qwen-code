/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Staleness helpers for auto-memory files.
 *
 * Models are poor at date arithmetic — a raw ISO timestamp doesn't trigger
 * staleness reasoning the way "47 days ago" does. When an old memory file is
 * surfaced (e.g. via the Read tool), wrapping its content with a human-readable
 * age note prompts the model to verify against current code rather than
 * asserting the memory as fact.
 *
 * 日本語
 * 自動メモリ（auto-memory）ファイルの「古さ（staleness）」を扱うヘルパー。
 *
 * モデルは日付の計算が苦手で、生の ISO タイムスタンプを見ても「47 日前」と書かれたときほど
 * 「古いかもしれない」と推論してくれない。古いメモリファイルが（例えば Read ツール経由で）
 * 表示されるとき、人間が読める経過日数の注記で内容を包むと、モデルはメモリを事実として
 * 断言する代わりに現在のコードと照合するよう促される。
 *
 * 【補足】このファイルの役割: 呼び出し元は tools/read-file.ts（メモリディレクトリ内のファイルを
 * 読むときに memoryFreshnessNote() を先頭に付ける）など。
 */

/**
 * Days elapsed since mtime. Floor-rounded — 0 for today, 1 for yesterday,
 * 2+ for older. Negative inputs (future mtime, clock skew) clamp to 0.
 *
 * 日本語
 * 最終更新時刻（mtime）からの経過日数。切り捨てで、今日なら 0、昨日なら 1、それより前は 2 以上。
 * 負の値（mtime が未来、時計のずれ）は 0 に丸める。
 * 【補足】86_400_000 は 1 日のミリ秒数（`_` は数値リテラルの桁区切りで Java と同じ書き方）。
 */
export function memoryAgeDays(mtimeMs: number): number {
  return Math.max(0, Math.floor((Date.now() - mtimeMs) / 86_400_000));
}

/**
 * Plain-text staleness caveat for memories >1 day old. Returns '' for fresh
 * (today/yesterday) memories — a warning there is noise.
 *
 * 日本語
 * 1 日より古いメモリ向けの、古さに関する注意書き（プレーンテキスト）。新しい（今日・昨日の）
 * メモリには '' を返す。そこで警告を出してもノイズにしかならないため。
 */
export function memoryFreshnessText(mtimeMs: number): string {
  const d = memoryAgeDays(mtimeMs);
  if (d <= 1) return '';
  return (
    `This memory is ${d} days old. ` +
    `Memories are point-in-time observations, not live state — ` +
    `claims about code behavior or file:line citations may be outdated. ` +
    `Verify against current code before asserting as fact.`
  );
}

/**
 * Per-memory staleness note wrapped in <system-reminder> tags, with a trailing
 * newline so callers can concatenate directly with file content. Returns ''
 * for memories ≤1 day old.
 *
 * 日本語
 * メモリごとの古さの注記を <system-reminder> タグで包んだもの。末尾に改行が付くので、
 * 呼び出し側はファイル内容の前にそのまま連結できる。1 日以内のメモリには '' を返す。
 * 【補足】<system-reminder> はモデルに「ユーザーの発言ではなくシステムからの補足情報」と
 * 区別させるための慣習的なタグ。
 */
export function memoryFreshnessNote(mtimeMs: number): string {
  const text = memoryFreshnessText(mtimeMs);
  if (!text) return '';
  return `<system-reminder>${text}</system-reminder>\n`;
}
