/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The submit receipt is the WRITE half of cleanup's bypass-audit contract:
// `submit` records the writes it was authorised to make, and `cleanup` reads
// them to tell a sanctioned write from a bypass. The id axis differs per
// platform — review ids on GitHub (submit posts a review there, never an
// issue comment), comment ids on Aone (submit posts comments — Aone has no
// review object) — so each axis has its own parse here. Both sides share
// these parsers, so a schema change (new field, renamed key) is a single
// edit both call sites inherit, rather than two implementations that must be
// kept in lockstep.
// 投稿の受領記録は、正規の投稿経路を経由したかを cleanup が調べる仕組みのうち、書き込み側を担う。
// `submit` が許可された書き込みを記録し、`cleanup` がそれを読んで正規の操作とそれ以外を区別する。
// GitHub はレビュー ID（submit は Issue コメントでなくレビューを投稿する）、Aone はコメント ID（レビューオブジェクトがなく、submit はコメントを投稿する）を使うため、個別のパーサーを持つ。
// 両コマンドが同じ実装を共有し、フィールドの追加や名前変更も一か所に反映すればよい。
//
// 【補足】このファイルの役割: submit が書き出す「受領記録（receipt）」JSON ファイルの読み取り用パーサー群。
// - 読み手: commands/review/cleanup.ts（parseReceiptIds / parseReceiptCommentIds で監査に使う）。
// - 書き手: commands/review/submit.ts（parseReceiptObject で既存内容を読み、他プラットフォーム分を保持して書き直す。
//   既存の ID の読み取りには parseReceiptIds / parseReceiptCommentIds も使う）。
// 想定する JSON の形の例: `{ "reviewIds": [123], "commentIds": [456, 789] }`（旧形式は `{ "reviewId": 123 }`）。
// どの関数も例外を投げず、不正な入力には null や空配列を返す設計。

/**
 * The shared receipt-read contract, single home so a schema change or guard
 * fix is one edit BOTH axes inherit: JSON.parse, the object guard, and the
 * numeric filter. Malformed input yields `null`; callers decide what that
 * means. Exported beyond the axis parsers because a writer rewriting the
 * file needs the WHOLE prior object to preserve the other platform's axis.
 */
// JSON の解析、オブジェクトかどうかの検査、数値だけを残す処理を共通化し、スキーマや検査を変更すれば両方のプラットフォームに反映する。
// 形式不正なら `null` とし、その意味は呼び出し側で決める。
// ファイルを書き直す側が他方のプラットフォームの記録を保持するには元のオブジェクト全体が必要なので、ID 用のパーサー以外にも公開する。
export function parseReceiptObject(
  raw: string,
): Record<string, unknown> | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  // `JSON.parse('null')` (and any non-object) succeeds but has no fields to
  // read — dereferencing it would throw, breaking the "never throws"
  // contract callers may rely on.
  // `JSON.parse('null')` やオブジェクト以外の値も解析自体は成功し得るが、読み取り対象のフィールドはない。
  // そのまま参照して例外を投げると、呼び出し元が前提とする「例外を投げない」という契約を破る。
  if (value === null || typeof value !== 'object') return null;
  return value as Record<string, unknown>;
}

/** The numeric ids under `key`, dropping non-numbers rather than trusting them. */
// `key` にある数値の ID を返し、数値以外は信頼せず取り除く。
function numericIds(
  parsed: Record<string, unknown> | null,
  key: string,
): number[] {
  if (!parsed) return [];
  const field = parsed[key];
  if (!Array.isArray(field)) return [];
  // 【補足】`(n): n is number => …` は型ガード付きの述語。filter の戻り値の型が unknown[] ではなく number[] になる。
  return field.filter((n): n is number => typeof n === 'number');
}

/**
 * The review ids a receipt vouches for. Accepts the current
 * `reviewIds: number[]` shape and migrates a legacy single `reviewId` a
 * receipt written by an older CLI carries. Never throws: a malformed shape
 * yields an empty list, and the caller decides what an empty list means.
 */
// 受領記録で裏付けられるレビュー ID。
// 現在の `reviewIds: number[]` を読み、旧 CLI が保存した単一の `reviewId` も移行する。
// 形式が不正でも例外を投げず空リストを返し、空リストの意味は呼び出し側に任せる。
export function parseReceiptIds(raw: string): number[] {
  const parsed = parseReceiptObject(raw);
  if (parsed && Array.isArray(parsed['reviewIds'])) {
    return numericIds(parsed, 'reviewIds');
  }
  const legacy = parsed ? parsed['reviewId'] : undefined;
  return typeof legacy === 'number' ? [legacy] : [];
}

/**
 * The comment ids a receipt vouches for — the Aone axis of the contract:
 * there `submit` posts the inline findings and the summary as MR comments,
 * so the audit's sanctioned-vs-bypass ruling keys on comment ids. Same
 * never-throws contract as {@link parseReceiptIds}: a malformed shape
 * yields an empty list, and the caller decides what that means (no
 * vouched writes — every in-window comment by the account is flagged).
 */
// 受領記録で裏付けられる Aone のコメント ID。
// Aone の `submit` は各指摘と要約を MR コメントとして投稿するため、監査はコメント ID を使って正規の操作かどうかを判定する。
// parseReceiptIds と同じく例外を投げず、不正な形式は空リストにする。
// 呼び出し側ではそれを「裏付けのある書き込みなし」と解釈し、対象期間に当該アカウントが行った全コメントを確認対象にする。
export function parseReceiptCommentIds(raw: string): number[] {
  return numericIds(parseReceiptObject(raw), 'commentIds');
}
