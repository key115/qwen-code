/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: サブエージェントの種類（agentType）を、業務計測用のラベル
// business.sub_task（例: 'agent_sub_explore'）に変換する。
// 呼び出し元: core/agent-lifecycle-state.ts、event-bus/llm/inference-round.ts（要求に付ける業務情報の作成時）。
/**
 * 稳定的子 Agent 业务标签。
 *
 * 业务标签只区分受控的内置 Agent 与内部 fork。用户、项目、插件和 SDK
 * 动态定义的 Agent 名称不进入 business.sub_task，避免产生无界枚举值。
 *
 * 日本語
 * 安定したサブエージェントの業務ラベル。
 * 業務ラベルは、管理された組み込み Agent と内部 fork だけを区別する。ユーザー・プロジェクト・
 * プラグイン・SDK が動的に定義した Agent 名は business.sub_task に入れず、値の種類が無制限に
 * 増える（高カーディナリティ）のを防ぐ。
 */
const BUILT_IN_SUBAGENT_BUSINESS_SUB_TASKS: Readonly<
  Record<string, string>
> = {
  'general-purpose': 'agent_sub_general_purpose',
  explore: 'agent_sub_explore',
  plan: 'agent_sub_plan',
  'qoder-guide': 'agent_sub_qoder_guide',
  'statusline-setup': 'agent_sub_statusline_setup',
  'workflow-subagent': 'agent_sub_workflow',
  'team-lead': 'agent_sub_team_lead',
  compact: 'agent_sub_compact',
  'partial-compact': 'agent_sub_partial_compact',
  session_memory: 'agent_sub_session_memory',
  'memory-fork': 'agent_sub_memory_extraction',
  auto_dream: 'agent_sub_auto_dream',
  'skill-evolution-fork': 'agent_sub_skill_evolution',
};

// 【補足】組み込み以外（カスタム定義）のサブエージェントをまとめて表すラベル。
export const CUSTOM_SUBAGENT_BUSINESS_SUB_TASK = 'agent_sub_custom';

/** 将运行时 Agent 类型映射为低基数、可长期使用的 business.sub_task。 （実行時の Agent 種別を、値の種類が少なく長期的に使える business.sub_task に変換する） */
export function resolveSubagentBusinessSubTask(
  agentType: string | undefined,
): string {
  // 【補足】前後の空白を除き小文字化して表に引く。未指定・未知の種別はすべて 'agent_sub_custom' になる。
  const normalizedAgentType = agentType?.trim().toLowerCase();
  if (!normalizedAgentType) {
    return CUSTOM_SUBAGENT_BUSINESS_SUB_TASK;
  }
  return (
    BUILT_IN_SUBAGENT_BUSINESS_SUB_TASKS[normalizedAgentType] ??
    CUSTOM_SUBAGENT_BUSINESS_SUB_TASK
  );
}
