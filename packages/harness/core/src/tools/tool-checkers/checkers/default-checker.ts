/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Permission check for the session-local tools: writing a todo, managing the
 * task list, goals and topic, scheduling a wakeup, listing cron entries or
 * agents, the codebase investigator, and StructuredOutput — the result-return
 * channel injected into workflow and hook agents.
 *
 * No effect outside the session that a user needs to approve — rules still
 * apply, so a user can deny one; absent a rule it runs. They share one check,
 * so they share one entry.
 *
 * 日本語
 * セッション内で完結するツールの権限チェック: TODO の書き込み、タスク一覧・ゴール・トピックの管理、
 * ウェイクアップの予約、cron エントリーやエージェントの一覧、コードベース調査役、そして
 * StructuredOutput（ワークフローやフックのエージェントに注入される、結果返却用のチャネル）。
 *
 * ユーザーが承認すべきセッション外の影響を持たない。ルールは適用されるのでユーザーは deny できるが、
 * ルールがなければ実行される。チェック内容が同じなので、1 つのエントリーを共有する。
 */

import { alwaysAllowChecker, type HostToolChecker } from '../rule-precedence.js';
import {
  ASK_USER_ASYNC_TOOL_NAME,
  CODE_MODE_TOOL_NAME,
  CODE_MODE_WAIT_TOOL_NAME,
  CODEBASE_INVESTIGATOR_TOOL_NAME,
  COMPLETE_TASK_TOOL_NAME,
  CREATE_GOAL_TOOL_NAME,
  CRON_LIST_TOOL_NAME,
  GET_GOAL_TOOL_NAME,
  LIST_AGENTS_TOOL_NAME,
  SCHEDULE_WAKEUP_TOOL_NAME,
  SLEEP_TOOL_NAME,
  STRUCTURED_OUTPUT_TOOL_NAME,
  TASK_CREATE_TOOL_NAME,
  TASK_GET_TOOL_NAME,
  TASK_LIST_TOOL_NAME,
  TASK_STOP_TOOL_NAME,
  TASK_UPDATE_TOOL_NAME,
  UPDATE_GOAL_TOOL_NAME,
  UPDATE_TOPIC_TOOL_NAME,
  WRITE_TODOS_TOOL_NAME,
} from '../../tool-names.js';

// 【補足】このファイルの役割: 「セッション内で完結するツール」の名前一覧 SESSION_LOCAL_TOOL_NAMES と、
// それらに使う常時許可チェッカーの生成関数を提供する。checker-registry.ts がこの一覧をループして
// 各ツールを createDefaultToolChecker() で登録する。新しいセッション内ツールを追加したら
// この一覧に加えないと、チェック表に載らず未登録ツールとして扱われる。

/** The session-local tools this entry covers. （このエントリーが対象とするセッション内ツール） */
export const SESSION_LOCAL_TOOL_NAMES: readonly string[] = [
  // Only the isolated VM is authorized here. Every nested operation is checked
  // independently through the same permission pipeline as a direct tool call.
  // ここで許可するのは隔離された VM（コードモードの実行環境）だけ。その中で行われる個々の操作は、
  // 直接のツール呼び出しと同じ権限パイプラインで個別にチェックされる。
  CODE_MODE_TOOL_NAME,
  CODE_MODE_WAIT_TOOL_NAME,
  WRITE_TODOS_TOOL_NAME,
  TASK_CREATE_TOOL_NAME,
  TASK_GET_TOOL_NAME,
  TASK_LIST_TOOL_NAME,
  TASK_UPDATE_TOOL_NAME,
  TASK_STOP_TOOL_NAME,
  COMPLETE_TASK_TOOL_NAME,
  CREATE_GOAL_TOOL_NAME,
  GET_GOAL_TOOL_NAME,
  UPDATE_GOAL_TOOL_NAME,
  UPDATE_TOPIC_TOOL_NAME,
  SCHEDULE_WAKEUP_TOOL_NAME,
  CRON_LIST_TOOL_NAME,
  LIST_AGENTS_TOOL_NAME,
  CODEBASE_INVESTIGATOR_TOOL_NAME,
  STRUCTURED_OUTPUT_TOOL_NAME,
  // Publishing questions collects no answer, so it needs no approval prompt.
  // 質問を公開するだけ（非同期版）で回答を集めるわけではないので、承認プロンプトは不要。
  ASK_USER_ASYNC_TOOL_NAME,
  SLEEP_TOOL_NAME,
];

export function createDefaultToolChecker(toolName: string): HostToolChecker {
  return alwaysAllowChecker(toolName);
}
