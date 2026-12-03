/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: タスク（ターン）の発生源を表す型 TaskTrigger だけを定義する。
// 利用箇所: core/turn-hooks.ts（turn.run.start の入出力）、core/query-params.ts（taskTrigger）、
// event-bus/state.ts（runStart の結果を保持）など。
/**
 * What started a turn. Carried through the turn hooks and the event-bus state so
 * a consumer can tell a typed prompt from a scheduled fire or a subagent run.
 *
 * 日本語
 * ターンを開始させたもの（発生源）。ターンフックと event-bus の状態を通じて受け渡され、
 * 利用側がユーザーの入力したプロンプトか、スケジュール発火（cron）か、サブエージェント実行かを区別できる。
 * 【補足】値: user_prompt（ユーザー入力）/ continuation（継続）/ scheduled（スケジュール実行）/
 * subagent / workflow / unknown。既定の分類は turn-hooks.ts の TurnHooks.runStart() で決まり、
 * turn.run.start フック（例: cron/cron-turn.ts）が上書きできる。
 */
export type TaskTrigger =
  | 'user_prompt'
  | 'continuation'
  | 'scheduled'
  | 'subagent'
  | 'workflow'
  | 'unknown';
