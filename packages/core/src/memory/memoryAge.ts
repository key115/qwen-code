/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 保存済みメモリ（memory ファイル）の「古さ」を、モデルが理解しやすい
// 人間向けの文字列に変換するユーティリティ群。
// - packages/core/src/memory/recall.ts がリコール（関連メモリの想起）結果を整形する際に
//   memoryAge() / memoryFreshnessText() を使う。
// - packages/core/src/tools/read-file.ts がメモリファイルを読み込んだ際、memoryFreshnessNote() で
//   <system-reminder> 付きの「古いかもしれない」警告を先頭に付与する。
// 時刻の基準はファイルの mtime（最終更新時刻、ミリ秒）。外部状態を持たない純粋関数のみ。

/**
 * Days elapsed since mtime. Floor-rounded — 0 for today, 1 for
 * yesterday, 2+ for older. Negative inputs (future mtime, clock skew)
 * clamp to 0.
 *
 * 日本語
 * mtime からの経過日数。切り捨て（floor）で、今日なら 0、昨日なら 1、それ以前なら 2 以上。
 * 負の値（未来の mtime やクロックのずれ（clock skew））は 0 に丸める。
 * 【補足】86_400_000 は 1 日のミリ秒数（24*60*60*1000）。数値リテラル中の `_` は
 * Java と同様の桁区切り（numeric separator）で、値には影響しない。
 */
export function memoryAgeDays(mtimeMs: number): number {
  return Math.max(0, Math.floor((Date.now() - mtimeMs) / 86_400_000));
}

/**
 * Human-readable age string. Models are poor at date arithmetic —
 * a raw ISO timestamp doesn't trigger staleness reasoning the way
 * "47 days ago" does.
 *
 * 日本語
 * 人間が読める形式の経過時間文字列。モデルは日付の計算が苦手で、生の ISO タイムスタンプでは
 * 「47 days ago」のような表現ほど「情報が古いかもしれない」という推論を引き起こさない。
 * 【補足】戻り値は 'today' / 'yesterday' / 'N days ago' のいずれか（英語のまま
 * プロンプトに埋め込まれる）。
 */
export function memoryAge(mtimeMs: number): string {
  const d = memoryAgeDays(mtimeMs);
  if (d === 0) return 'today';
  if (d === 1) return 'yesterday';
  return `${d} days ago`;
}

/**
 * Plain-text staleness caveat for memories >1 day old. Returns ''
 * for fresh (today/yesterday) memories — warning there is noise.
 *
 * 日本語
 * 1 日より古いメモリ向けの、プレーンテキストの「鮮度に関する注意書き」。新しい（今日/昨日の）
 * メモリには '' を返す — その場合の警告はノイズにしかならないため。
 * 【補足】注意書きの内容は「メモリはある時点の観察であり現在の状態ではない。コードの挙動や
 * file:line の引用は古い可能性があるので、事実として述べる前に現在のコードで確認せよ」という
 * モデル向けの指示。
 */
export function memoryFreshnessText(mtimeMs: number): string {
  const d = memoryAgeDays(mtimeMs);
  if (d <= 1) return '';
  return (
    `This memory is ${d} days old. ` +
    'Memories are point-in-time observations, not live state — ' +
    'claims about code behavior or file:line citations may be outdated. ' +
    'Verify against current code before asserting as fact.'
  );
}

/**
 * Per-memory staleness note wrapped in <system-reminder> tags.
 * Returns '' for memories ≤ 1 day old.
 *
 * 日本語
 * メモリごとの鮮度注意書きを <system-reminder> タグで包んだもの。
 * 1 日以内のメモリには '' を返す。
 * 【補足】<system-reminder> はモデルに「ユーザー発言ではなくシステムからの補足情報」と
 * 認識させるための慣習的なタグ。read-file ツールの出力先頭に付与される。
 */
export function memoryFreshnessNote(mtimeMs: number): string {
  const text = memoryFreshnessText(mtimeMs);
  if (!text) return '';
  return `<system-reminder>${text}</system-reminder>\n`;
}
