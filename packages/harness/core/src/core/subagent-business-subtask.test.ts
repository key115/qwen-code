/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: resolveSubagentBusinessSubTask()（core/subagent-business-subtask.ts）の単体テスト。
// サブエージェントの種類（agentType）を、業務計測（テレメトリ）用の固定ラベルに変換する対応表を検証する。
import { describe, expect, it } from 'vitest';
import {
  CUSTOM_SUBAGENT_BUSINESS_SUB_TASK,
  resolveSubagentBusinessSubTask,
} from './subagent-business-subtask.js';

describe('resolveSubagentBusinessSubTask', () => {
  // 【補足】組み込みエージェントの対応表。大文字小文字や前後の空白（' explore '）は正規化されて同じラベルになる。
  it.each([
    ['general-purpose', 'agent_sub_general_purpose'],
    ['Explore', 'agent_sub_explore'],
    [' explore ', 'agent_sub_explore'],
    ['Plan', 'agent_sub_plan'],
    ['qoder-guide', 'agent_sub_qoder_guide'],
    ['statusline-setup', 'agent_sub_statusline_setup'],
    ['workflow-subagent', 'agent_sub_workflow'],
    ['team-lead', 'agent_sub_team_lead'],
    ['compact', 'agent_sub_compact'],
    ['partial-compact', 'agent_sub_partial_compact'],
    ['session_memory', 'agent_sub_session_memory'],
    ['memory-fork', 'agent_sub_memory_extraction'],
    ['auto_dream', 'agent_sub_auto_dream'],
    ['skill-evolution-fork', 'agent_sub_skill_evolution'],
  ])('maps the built-in agent %s to %s', (agentType, expected) => {
    expect(resolveSubagentBusinessSubTask(agentType)).toBe(expected);
  });

  // 【補足】未指定・空・カスタム定義（プラグイン提供含む）のエージェントは、すべて 1 つの共通ラベルにまとめる。
  // 任意の名前をそのままラベルにすると計測データの種類が無制限に増える（高カーディナリティ）ため、上限のある値にする。
  it.each([undefined, '', '   ', 'Reviewer', 'plugin:security:reviewer'])(
    'maps the custom agent %s to one bounded label',
    (agentType) => {
      expect(resolveSubagentBusinessSubTask(agentType)).toBe(
        CUSTOM_SUBAGENT_BUSINESS_SUB_TASK,
      );
    },
  );
});
