/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: qwen serve（デーモン）でセッションの最終活動時刻を決める小さな純関数を
// 1 つだけ提供する。セッション一覧・ライブタスク・PR バインディングの各ルートが共通で使い、
// 同じセッションの updatedAt が経路ごとに食い違わないようにするための共通ルール。

/**
 * Picks the later of a live and a persisted activity timestamp. The two have
 * different authorities — the live value is the bridge's running-turn terminal
 * watermark, the persisted value is the transcript's mtime — and the recorder
 * writes asynchronously, so an mtime can land a few milliseconds after the
 * terminal that produced the live value. Preferring either source blindly would
 * move the row backward in activity order. An absent or unparseable candidate
 * never displaces a valid one; when neither parses, the live candidate passes
 * through so an unparseable value is reported rather than invented.
 *
 * Every surface that reports a session's recency shares this rule, so a session
 * that is both live and persisted cannot report contradictory recency depending
 * on which route the client asked.
 *
 * 日本語
 * ライブ（実行中）の活動タイムスタンプと永続化済みのタイムスタンプのうち、遅い方を選ぶ。
 * 両者は出どころ（権威）が異なる。ライブ値はブリッジ（bridge）が持つ「実行中ターンの終端」
 * ウォーターマーク、永続値はトランスクリプトファイルの mtime（更新時刻）である。レコーダーは
 * 非同期に書き込むため、ライブ値を生んだ終端より数ミリ秒後に mtime が付くことがある。
 * どちらか一方を盲目的に優先すると、活動順の並びで行が過去側へ戻ってしまう。
 * 存在しない・パースできない候補が有効な候補を押しのけることはない。どちらもパースできない
 * 場合はライブ側をそのまま通し、パース不能な値を捏造せずにそのまま報告する。
 *
 * セッションの「最近さ（recency）」を報告するすべての経路がこの規則を共有するので、
 * ライブかつ永続化済みのセッションが、クライアントが問い合わせたルートによって矛盾した
 * 最近さを返すことはない。
 *
 * 【補足】呼び出し元: packages/cli/src/serve/server/session-list.ts（一覧の updatedAt 合成）、
 * packages/cli/src/serve/live/live-task-service.ts、packages/cli/src/serve/routes/session-pr-bindings.ts。
 * 値は ISO 8601 文字列を想定し、Date.parse() でミリ秒に変換して比較する（不正値は NaN）。
 */
export function laterActivityTimestamp(
  live: string | undefined,
  persisted: string | undefined,
): string | undefined {
  const liveTime = live === undefined ? Number.NaN : Date.parse(live);
  const persistedTime =
    persisted === undefined ? Number.NaN : Date.parse(persisted);
  const liveValid = Number.isFinite(liveTime);
  const persistedValid = Number.isFinite(persistedTime);
  if (liveValid && persistedValid) {
    return liveTime >= persistedTime ? live : persisted;
  }
  if (liveValid) return live;
  if (persistedValid) return persisted;
  // 【補足】両方とも無効な場合。`??`（null 合体演算子）は左辺が undefined/null のときだけ右辺を返す。
  // ライブ値があれば（パース不能でも）それを優先し、無ければ永続値（これも無効 or undefined）を返す。
  return live ?? persisted;
}
