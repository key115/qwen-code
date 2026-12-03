/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: UI 側でツール名を判定するための定数と判定関数を置く。
// ToolApproval.tsx（isAgentTool）や toolFormatting.ts / ToolGroup.tsx / MessageList.tsx
// （isAskUserQuestionToolName）から使われ、特定ツールの表示を特別扱いするのに使う。

/** Canonical wire name of the Agent (sub-agent) tool. （Agent（サブエージェント）ツールの、通信上の正式名称） */
export const AGENT_TOOL_NAME = 'agent';

/** Whether a tool name identifies the Agent (sub-agent) tool. （ツール名が Agent（サブエージェント）ツールを指すかどうか） */
export function isAgentTool(toolName: string | undefined): boolean {
  return toolName === AGENT_TOOL_NAME;
}

// 【補足】ユーザーへの質問ツールかを判定する。名前の表記揺れ（snake_case と連結形）を
// 大文字小文字を無視して両方受け付ける。
export function isAskUserQuestionToolName(toolName: string): boolean {
  const normalized = toolName.toLowerCase();
  return normalized === 'ask_user_question' || normalized === 'askuserquestion';
}
