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

// 【補足】このファイルの役割: ツール実行の承認ダイアログ（「このツールを実行してよいか」を
// ユーザーに聞く画面）まわりの小さな判定関数を集めたもの。
// 主な呼び出し元: ui/components/PendingToolConfirmationQueue.tsx、
// ui/permissions/PermissionQueue.tsx、ui/components/messages/ToolConfirmationMessage.tsx、
// ui/components/messages/ToolShared.tsx。
// AskUser（ユーザーへの質問）や ExitPlanMode（計画モード終了）は通常の「許可/拒否」とは
// 異なる専用 UI を持つため、ここで特別扱いを判定する。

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
  // 【補足】details?.type は「details が undefined なら undefined」となるオプショナルチェーン。
  // どれにも当たらない通常のツール（シェル実行やファイル編集など）は 'Permission Required'。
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
