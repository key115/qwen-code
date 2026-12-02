/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: src/agents/runtime/subagent-plan-tool-policy.ts の単体テスト。
// 「プランモード（plan mode: 実装前に計画を立て、承認を得てから変更する動作モード）」の開始・終了ツールを、
// サブエージェントやチームメイトの中では使わせない方針（policy）と、サブエージェントの設定で
// Skill ツールが使えるかの判定（toolConfigAllowsSkill）を検証する。
// 本体の主な利用元: src/tools/exitPlanMode.ts、src/tools/task-update.ts、src/tools/agent/agent.ts、
// src/subagents/subagent-manager.ts。実行コンテキストは runWithAgentContext / runWithTeammateIdentity で作る。
import { describe, expect, it, vi } from 'vitest';
import { ToolNames } from '../../tools/tool-names.js';
import { runWithTeammateIdentity } from '../team/identity.js';
import { runWithAgentContext } from './agent-context.js';
import {
  buildSubagentPlanToolBlockedResult,
  getSubagentPlanToolUnavailableMessage,
  isPlanRequiredTeammatePreApprovalAllowedTool,
  isPlanLifecycleToolUnavailableInSubagent,
  shouldUsePlanOnlyReminderInSubagentContext,
  isSubagentLikeExecutionContext,
  SUBAGENT_PLAN_LIFECYCLE_TOOLS,
  toolConfigAllowsSkill,
} from './subagent-plan-tool-policy.js';

describe('subagent plan tool policy', () => {
  // 【補足】最上位（メイン会話）では false、サブエージェントのフレーム内やチームメイトとして実行中は true になることを確認する。
  it('recognizes subagent and teammate execution contexts', async () => {
    expect(isSubagentLikeExecutionContext()).toBe(false);

    await runWithAgentContext('agent-1', async () => {
      expect(isSubagentLikeExecutionContext()).toBe(true);
    });

    runWithTeammateIdentity(
      {
        agentId: 'agent@test',
        agentName: 'agent',
        teamName: 'test',
        isTeamLead: false,
      },
      () => {
        expect(isSubagentLikeExecutionContext()).toBe(true);
      },
    );
  });

  // 【補足】サブエージェント内で禁止されるのはプランの開始/終了ツールだけで、read_file などの通常ツールは使える。
  // 最上位では禁止されない。
  it('blocks only plan lifecycle tools inside subagent-like contexts', async () => {
    expect(SUBAGENT_PLAN_LIFECYCLE_TOOLS.has(ToolNames.ENTER_PLAN_MODE)).toBe(
      true,
    );
    expect(SUBAGENT_PLAN_LIFECYCLE_TOOLS.has(ToolNames.EXIT_PLAN_MODE)).toBe(
      true,
    );
    expect(
      isPlanLifecycleToolUnavailableInSubagent(ToolNames.ENTER_PLAN_MODE),
    ).toBe(false);

    await runWithAgentContext('agent-1', async () => {
      expect(
        isPlanLifecycleToolUnavailableInSubagent(ToolNames.ENTER_PLAN_MODE),
      ).toBe(true);
      expect(
        isPlanLifecycleToolUnavailableInSubagent(ToolNames.EXIT_PLAN_MODE),
      ).toBe(true);
      expect(
        isPlanLifecycleToolUnavailableInSubagent(ToolNames.READ_FILE),
      ).toBe(false);
    });
  });

  // 【補足】planModeRequired（計画の承認を必須とする）チームメイトは、計画を提出するために exit_plan_mode だけは使える。
  // plan 開始ツールは使えず、「計画のみ」のリマインダーも出さない。
  it('allows only exit_plan_mode for plan-required teammates', () => {
    runWithTeammateIdentity(
      {
        agentId: 'planner@test',
        agentName: 'planner',
        teamName: 'test',
        isTeamLead: false,
        planModeRequired: true,
      },
      () => {
        expect(
          isPlanLifecycleToolUnavailableInSubagent(ToolNames.ENTER_PLAN_MODE),
        ).toBe(true);
        expect(
          isPlanLifecycleToolUnavailableInSubagent(ToolNames.EXIT_PLAN_MODE),
        ).toBe(false);
        expect(shouldUsePlanOnlyReminderInSubagentContext()).toBe(false);
      },
    );
  });

  // 【補足】通常のチームメイトやサブエージェントには「計画だけを行う」旨のリマインダーを使う。
  it('keeps plan-only reminders for ordinary teammates and subagents', async () => {
    runWithTeammateIdentity(
      {
        agentId: 'worker@test',
        agentName: 'worker',
        teamName: 'test',
        isTeamLead: false,
      },
      () => {
        expect(shouldUsePlanOnlyReminderInSubagentContext()).toBe(true);
      },
    );

    await runWithAgentContext('agent-1', async () => {
      expect(shouldUsePlanOnlyReminderInSubagentContext()).toBe(true);
    });
  });

  // 【補足】計画承認前の planModeRequired チームメイトが使えるツールの判定。task_update は
  // 「自分（planner）をオーナーにして in_progress にする」というタスクの引き受け（claim）の形だけ許可し、
  // 完了・他人への割り当て・内容や依存関係の変更などは拒否する。読み取り系（read_file）は許可、
  // メッセージ送信（send_message）は拒否される。
  it('allows only claim-shaped task updates before leader approval', () => {
    runWithTeammateIdentity(
      {
        agentId: 'planner@test',
        agentName: 'planner',
        teamName: 'test',
        isTeamLead: false,
        planModeRequired: true,
      },
      () => {
        const taskUpdateCases: Array<{
          params: unknown;
          expected: boolean;
        }> = [
          {
            params: {
              taskId: 'TASK-1',
              status: 'in_progress',
              owner: 'planner',
            },
            expected: true,
          },
          { params: { status: 'in_progress' }, expected: false },
          {
            params: {
              taskId: 'TASK-1',
              status: 'in_progress',
              owner: 'worker',
            },
            expected: false,
          },
          {
            params: { taskId: 'TASK-1', status: 'completed' },
            expected: false,
          },
          {
            params: {
              taskId: 'TASK-1',
              status: 'in_progress',
              newContent: [],
            },
            expected: false,
          },
          {
            params: {
              taskId: 'TASK-1',
              status: 'in_progress',
              oldContent: [],
            },
            expected: false,
          },
          {
            params: {
              taskId: 'TASK-1',
              status: 'in_progress',
              addBlocks: ['TASK-2'],
            },
            expected: false,
          },
          {
            params: {
              taskId: 'TASK-1',
              status: 'in_progress',
              addBlockedBy: ['TASK-2'],
            },
            expected: false,
          },
          { params: null, expected: false },
        ];

        for (const { params, expected } of taskUpdateCases) {
          expect(
            isPlanRequiredTeammatePreApprovalAllowedTool(
              ToolNames.TASK_UPDATE,
              params,
            ),
          ).toBe(expected);
        }
        expect(
          isPlanRequiredTeammatePreApprovalAllowedTool(ToolNames.READ_FILE, {
            taskId: 'TASK-1',
            status: 'in_progress',
          }),
        ).toBe(true);
        expect(
          isPlanRequiredTeammatePreApprovalAllowedTool(ToolNames.SEND_MESSAGE, {
            taskId: 'TASK-1',
            status: 'in_progress',
          }),
        ).toBe(false);
      },
    );
  });

  // 【補足】ブロックした際にツールの戻り値（LLM に返す内容・画面表示・エラー）として同じ案内メッセージを返し、
  // 警告ログを出すことを確認する。
  it('builds a logged blocked result with caller guidance', () => {
    const logger = { warn: vi.fn() };

    const result = buildSubagentPlanToolBlockedResult(
      ToolNames.EXIT_PLAN_MODE,
      'ExitPlanModeTool',
      logger,
    );

    const message = getSubagentPlanToolUnavailableMessage(
      ToolNames.EXIT_PLAN_MODE,
    );
    expect(result).toEqual({
      llmContent: message,
      returnDisplay: message,
      error: { message },
    });
    expect(logger.warn).toHaveBeenCalledWith(
      `[ExitPlanModeTool] Blocked plan lifecycle tool call from subagent: ${ToolNames.EXIT_PLAN_MODE}`,
    );
  });

  // 【補足】サブエージェントのツール設定から Skill ツールが利用可能かを判定する関数の検証。
  // 未指定・ワイルドカード '*'・Skill を明示した一覧では許可し、一覧に無い・disallowedTools で禁止された場合などは拒否する。
  describe('toolConfigAllowsSkill', () => {
    it.each([
      ['no tool config', undefined],
      ['a wildcard', { tools: ['*'] }],
      ['an explicit list naming skill', { tools: [ToolNames.SKILL] }],
      [
        'a blocklist that leaves skill alone',
        { tools: ['*'], disallowedTools: [ToolNames.SHELL] },
      ],
    ])('allows skills for %s', (_label, toolConfig) => {
      expect(toolConfigAllowsSkill(toolConfig)).toBe(true);
    });

    it.each([
      ['an explicit list without skill', { tools: [ToolNames.READ_FILE] }],
      [
        'a wildcard with skill disallowed',
        { tools: ['*'], disallowedTools: [ToolNames.SKILL] },
      ],
      [
        'an explicit list naming skill and disallowing it',
        { tools: [ToolNames.SKILL], disallowedTools: [ToolNames.SKILL] },
      ],
      // prepareTools declares exactly the inline entries here; nothing is
      // inherited from the registry.
      //
      // 日本語
      // prepareTools はここでインラインに指定した項目だけを宣言し、
      // レジストリからは何も継承しません。
      ['an inline-only declaration set', { tools: [{ name: 'custom' }] }],
      // An explicit empty list is the documented deny-all contract, so it
      // inherits nothing — no tools at all, and no skill tool.
      //
      // 日本語
      // 明示的な空のリストは、仕様上すべて拒否する指定です。
      // レジストリから何も継承せず、Skill を含め使えるツールはありません。
      ['an empty list', { tools: [] }],
    ])('withholds skills for %s', (_label, toolConfig) => {
      expect(toolConfigAllowsSkill(toolConfig)).toBe(false);
    });

    // 【補足】CodeModeOnly（ツールを exec 経由のコードからのみ呼ぶモード）の場合に限り、exec を許可していれば
    // exec 経由で Skill も使えるとみなす。第 2 引数を省略すると false（通常モード）扱いになる。
    it('credits the exec gateway only under CodeModeOnly', () => {
      const execList = { tools: [ToolNames.EXEC, ToolNames.READ_FILE] };
      expect(toolConfigAllowsSkill(execList, true)).toBe(true);
      expect(toolConfigAllowsSkill(execList, false)).toBe(false);
      expect(toolConfigAllowsSkill(execList)).toBe(false);
      expect(
        toolConfigAllowsSkill(
          { ...execList, disallowedTools: [ToolNames.SKILL] },
          true,
        ),
      ).toBe(false);
      expect(toolConfigAllowsSkill({ tools: [] }, true)).toBe(false);
    });
  });
});
