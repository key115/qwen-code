/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  ASK_USER_TOOL_NAME,
  ASK_USER_DISPLAY_NAME,
  EXIT_PLAN_MODE_TOOL_NAME,
  type SerializableConfirmationDetails,
} from '@qwen-code/core';
import { ToolCallStatus } from '../types.js';

/** Completed display statuses for which AskUser results should be fully shown. */
// AskUser の結果をすべて表示する、完了済みの表示ステータス。
const COMPLETED_STATUSES: ReadonlySet<string> = new Set([
  ToolCallStatus.Success,
  ToolCallStatus.Error,
  ToolCallStatus.Canceled,
]);

/**
 * Returns true for tool types that render their own dialog chrome
 * (AskUserQuestion, ExitPlanMode) instead of using the standard
 * RadioButtonSelect confirmation UI.
 */
// 標準の RadioButtonSelect 確認 UI の代わりに、AskUserQuestion や ExitPlanMode のように自らダイアログ枠を描画するツール種別なら true を返す。
export function isOwnUITool(type: string): boolean {
  return type === ASK_USER_TOOL_NAME || type === EXIT_PLAN_MODE_TOOL_NAME;
}

/**
 * Returns the dialog title for a tool confirmation prompt.
 */
// ツールの確認プロンプトに表示するダイアログのタイトルを返す。
export function getConfirmationTitle(
  details: SerializableConfirmationDetails | undefined,
): string {
  if (details?.type === ASK_USER_TOOL_NAME) return 'Answer Questions';
  if (details?.type === EXIT_PLAN_MODE_TOOL_NAME)
    return 'Ready to start implementation?';
  if (details?.type === 'workflow') return 'Run a dynamic workflow?';
  return 'Permission Required';
}

/**
 * Returns true if the tool name and status correspond to a completed
 * AskUser tool call. Used to suppress the header description because the
 * result display already contains the question and answer content.
 */
// ツール名とステータスが完了済みの AskUser の呼び出しに対応する場合に true を返す。
// 結果欄に質問と回答が既に含まれるため、ヘッダーの説明を省く判定に使う。
export function isCompletedAskUserTool(name: string, status: string): boolean {
  return name === ASK_USER_DISPLAY_NAME && COMPLETED_STATUSES.has(status);
}
