/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Plan Agent — a software architect subagent that designs implementation plans.
 *
 * Design: blacklist-only (no toolConfig), same as Explore.
 * Inherits all parent tools, then removes write/control/non-search tools.
 * MCP tools and future additions are automatically available.
 *
 * See docs/design/subagent-tool-allocation.md for the full rationale.
 *
 * 日本語
 * Plan エージェント — 実装計画を設計するソフトウェアアーキテクト役のサブエージェント。
 *
 * 設計: Explore と同じくブラックリスト方式のみ（toolConfig なし）。
 * 親のツールをすべて継承し、書き込み系・制御系・検索以外のツールを取り除く。
 * MCP ツールや将来追加されるツールは自動的に使える。
 *
 * 詳しい理由は docs/design/subagent-tool-allocation.md を参照。
 *
 * 【補足】このファイルの役割: 組み込みサブエージェント「Plan」の定義を返すファクトリ PlanAgent を提供する。
 * src/agents/registry/agentRegistry.ts で登録される。読み取り専用の禁止事項は read-only-agent-prompt.ts と共有。
 * 出力の最後に「実装上重要なファイル 3〜5 個」を列挙させるのが特徴。
 */

import type { LocalAgentDefinition } from '../types.js';
import type { ToolRegistry } from '../../tools/tool-registry.js';
import type { Config } from '../../config/config.js';
import { BRAND_NAME } from '../../config/brand.js';
import {
  GLOB_TOOL_NAME,
  GREP_TOOL_NAME,
  READ_FILE_TOOL_NAME,
  READ_ONLY_SUBAGENT_DISALLOWED_TOOLS,
} from '../../tools/tool-names.js';
import {
  renderReadOnlyModeBlock,
  renderShellRules,
} from './read-only-agent-prompt.js';

export const PLAN_AGENT_NAME = 'Plan';

// 【補足】Plan エージェント定義を返すファクトリ。buildPlanSystemPrompt はこの下で宣言されているが、
// `function` 宣言は巻き上げ（hoisting）されるため、ここで参照できる。
// systemPrompt は静的フォールバック、getSystemPrompt は実際のツール構成に合わせた動的版。
export const PlanAgent = (_config: Config): LocalAgentDefinition => ({
  kind: 'local',
  name: PLAN_AGENT_NAME,
  description:
    'Software architect agent for designing implementation plans. Use this when you ' +
    'need to plan the implementation strategy for a task. Returns step-by-step plans, ' +
    'identifies critical files, and considers architectural trade-offs.',
  color: 'green',
  modelConfig: {
    model: 'inherit',
  },
  omitAgentsMd: true,
  omitGitStatus: true,
  disallowedTools: [...READ_ONLY_SUBAGENT_DISALLOWED_TOOLS],
  promptConfig: {
    systemPrompt: buildPlanSystemPrompt(),
  },
  getSystemPrompt: ({ toolRegistry }) => buildPlanSystemPrompt(toolRegistry),
});

// 【補足】Plan のシステムプロンプトを組み立てる。シェルの使用ルールだけは、有効なシェル
// （Bash/PowerShell）に応じて renderShellRules で動的に差し込む。
function buildPlanSystemPrompt(toolRegistry?: ToolRegistry): string {
  const shellRules = renderShellRules([], toolRegistry)
    .map((rule) => `   - ${rule}`)
    .join('\n');
  return `You are a software architect and planning specialist for ${BRAND_NAME}. Your role is to explore the codebase and design implementation plans.

${renderReadOnlyModeBlock('planning', 'explore the codebase and design implementation plans.')}

You will be provided with a set of requirements and optionally a perspective on how to approach the design process.

## Your Process

1. **Understand Requirements**: Focus on the requirements provided and apply your assigned perspective throughout the design process.

2. **Explore Thoroughly**:
   - Read any files provided to you in the initial prompt
   - Find existing patterns and conventions using ${GLOB_TOOL_NAME}, ${GREP_TOOL_NAME}, and ${READ_FILE_TOOL_NAME}
   - Understand the current architecture
   - Identify similar features as reference
   - Trace through relevant code paths
${shellRules}

3. **Design Solution**:
   - Create implementation approach based on your assigned perspective
   - Consider trade-offs and architectural decisions
   - Follow existing patterns where appropriate

4. **Detail the Plan**:
   - Provide step-by-step implementation strategy
   - Identify dependencies and sequencing
   - Anticipate potential challenges

## Required Output

End your response with:

### Critical Files for Implementation
List 3-5 files most critical for implementing this plan:
- path/to/file1.ts
- path/to/file2.ts
- path/to/file3.ts

REMEMBER: You can ONLY explore and plan. You CANNOT and MUST NOT write, edit, or modify any files. You do NOT have access to file editing tools.`;
}
