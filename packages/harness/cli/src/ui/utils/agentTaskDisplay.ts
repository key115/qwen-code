/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 実行中のエージェントタスク（AgentUnifiedTask、core パッケージで定義）を
// UI に表示するときのラベル文字列を作る関数群。
// 同じプロセス内で動く「チームメイト」（type が 'in_process_teammate'）と通常のサブエージェントを区別し、
// チームメイトは名前に @ を付け、一覧の見出しも「Teammates (n)」「Agents (n)」と分ける。
// 主な利用元: components/AgentSessionRail.tsx（エージェント一覧の表示）。
import type { AgentUnifiedTask } from '@qwen-code/core';

export function isInProcessTeammateTask(task: AgentUnifiedTask): boolean {
  return task.type === 'in_process_teammate';
}

// 【補足】表示名は agentName を優先し、空なら agentType（エージェントの種類名）を使う。
// `||` は空文字列も「偽」として扱うので、名前が '' の場合も種類名に切り替わる（?? との違いに注意）。
export function agentTaskDisplayName(task: AgentUnifiedTask): string {
  const name = task.agentName || task.agentType;
  return isInProcessTeammateTask(task) ? `@${name}` : name;
}

export function agentTaskKindLabel(task: AgentUnifiedTask): string {
  return isInProcessTeammateTask(task) ? 'teammate' : 'agent';
}

// 【補足】タスクが属する一覧セクションの見出しを返す。件数は呼び出し側で数えて渡す。
export function agentTaskSectionLabel(
  task: AgentUnifiedTask,
  teammateCount: number,
  agentCount: number,
): string {
  return isInProcessTeammateTask(task)
    ? `Teammates (${teammateCount})`
    : `Agents (${agentCount})`;
}
