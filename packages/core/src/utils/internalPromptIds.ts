/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 *
 * Internal Prompt ID utilities
 *
 * Centralises the set of prompt IDs used by background operations
 * (suggestion generation, forked queries) so that logging, recording,
 * and UI layers can consistently recognise and filter them.
 */

// 日本語（上のヘッダー内の説明の訳）
// 内部用プロンプト ID のユーティリティ。
// バックグラウンド処理（入力候補の生成、フォークしたクエリ）が使うプロンプト ID の集合を一箇所に
// まとめ、ログ・記録・UI の各層がそれらを一貫して識別し、除外できるようにする。
// 【補足】このファイルの役割: prompt_id が「ユーザーには見せない内部処理」のものかを判定する。
// - 主な呼び出し元: packages/core/src/telemetry/loggers.ts、packages/core/src/telemetry/request-lifecycle.ts
//   （テレメトリの除外）、packages/cli/src/services/mod-session.ts。
// - LLM へのリクエストには prompt_id が付き、それをもとに会話記録やテレメトリへの記録有無を決める。

/** Prompt IDs that belong to internal background operations. （内部のバックグラウンド処理に属するプロンプト ID） */
const INTERNAL_PROMPT_IDS: ReadonlySet<string> = new Set([
  'prompt_suggestion',
  'forked_query',
  'speculation',
]);

/**
 * Prefix for IDs minted by `runSideQuery`. Recognised as internal so new
 * side-query call sites don't have to opt in to filtering one-by-one.
 *
 * 日本語
 * `runSideQuery` が発行する ID の接頭辞。内部用として扱うので、新しいサイドクエリの呼び出し箇所を
 * 1 つずつ除外対象に登録する必要がない。
 * 【補足】runSideQuery は ./sideQuery.ts にあり、権限分類器（packages/core/src/permissions/classifier.ts）
 * などがメインの会話とは別に LLM を呼ぶために使う。
 */
const SIDE_QUERY_PROMPT_PREFIX = 'side-query:';

/**
 * Returns true if the prompt_id belongs to an internal background operation
 * whose events should not be recorded to the chatRecordingService,
 * telemetry payloads, or other persistent stores visible in the UI.
 *
 * 日本語
 * prompt_id が内部のバックグラウンド処理に属するなら true を返す。その処理のイベントは
 * chatRecordingService、テレメトリのペイロード、その他 UI から見える永続ストアに記録すべきでない。
 */
export function isInternalPromptId(promptId: string | undefined): boolean {
  if (!promptId) return false;
  return (
    INTERNAL_PROMPT_IDS.has(promptId) ||
    promptId.startsWith(SIDE_QUERY_PROMPT_PREFIX)
  );
}
