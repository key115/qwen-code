/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ワークフローのトークン予算（src/agents/runtime/workflow-budget.ts の WorkflowBudgetImpl）が、
// ユーザーがメッセージに書いた「+500k」のようなターン予算（src/core/turn-budget.ts の TurnBudget）に対して、
// メインループとサブエージェント両方の出力トークンを正しく数えるかを検証する結合寄りのテスト。
// トークン数の集計元（台帳 = ledger）は uiTelemetryService で、LoggingContentGenerator が LLM 応答ごとに記録する。
// WorkflowBudgetImpl の利用元: src/agents/runtime/workflow-runner.ts、src/tools/workflow/workflow.ts。
import { randomUUID } from 'node:crypto';
import { GenerateContentResponse } from '@google/genai';
import { describe, expect, it } from 'vitest';
import type { Config } from '../../config/config.js';
import {
  AuthType,
  type ContentGenerator,
} from '../../core/contentGenerator.js';
import { LoggingContentGenerator } from '../../core/loggingContentGenerator/loggingContentGenerator.js';
import { TurnBudget } from '../../core/turn-budget.js';
import { uiTelemetryService } from '../../telemetry/uiTelemetry.js';
import { subagentNameContext } from '../../utils/subagentNameContext.js';
import { WorkflowBudgetImpl } from './workflow-budget.js';

// The turn budget is only as good as the ledger it reads. This drives the real
// logging generator — the one every provider is wrapped in, and the one a
// subagent's per-agent view is built with — and checks that a main-loop call
// and a subagent call both land in the session's total that a `+500k` workflow
// budget is measured against. Nothing on the telemetry path is mocked.
//
// 日本語
// ターン予算の正確さは、参照する台帳に依存します。このテストは
// 全てのプロバイダーを包み、サブエージェントごとの集計にも使われる
// 実際のログ付き生成器を通します。メインループの呼び出しと
// サブエージェントの呼び出しが両方、+500k のワークフロー予算の基準になる
// セッション合計に加わるか確認します。テレメトリの経路はモックしません。
describe('workflow turn budget ledger', () => {
  // 【補足】手順:
  //   1. 必要なメソッドだけを持つ偽の Config と、指定した出力トークン数を返す偽の ContentGenerator を用意し、
  //      本物の LoggingContentGenerator で包む（テレメトリ記録の経路は本物）。
  //   2. ターン開始前に 1000 トークン使う（このターンには計上されないはず）。
  //   3. beginTurn で +500k のターン予算を開始し、開始時点の累計出力トークンを記録する。
  //   4. メインループで 300、サブエージェント（subagentNameContext.run で 'reviewer' として実行）で 700 使う。
  //   5. spent() = 1000（300 + 700）、remaining() = 499,000、source = 'directive'（ユーザー指定由来）を確認する。
  // sessionId に randomUUID を含めるのは、グローバルな uiTelemetryService に他テストの集計が混ざらないようにするため。
  it("counts the main loop's and a subagent's output tokens against the turn", async () => {
    const sessionId = `ledger-${randomUUID()}`;
    const turns = new TurnBudget();
    const config = {
      getSessionId: () => sessionId,
      getTurnBudget: () => turns,
      getContentGeneratorConfig: () => ({
        model: 'qwen-ledger',
        authType: AuthType.USE_OPENAI,
      }),
      getAuthType: () => AuthType.USE_OPENAI,
      getWorkingDir: () => process.cwd(),
      getTelemetryIncludeSensitiveSpanAttributes: () => false,
      getTelemetryLogPromptsEnabled: () => false,
      getTelemetrySensitiveSpanAttributeMaxLength: () => 1024,
      getTelemetryUserId: () => undefined,
      getUserMemory: () => '',
      getAutoMemoryPrompt: () => '',
      getAutoCompactThreshold: () => undefined,
      getToolRegistry: () => ({ getTool: () => undefined }),
      getSkillManager: () => null,
      getUsageStatisticsEnabled: () => false,
      getChatRecordingService: () => undefined,
    } as unknown as Config;

    let nextOutputTokens = 0;
    const wrapped = {
      generateContent: async () => {
        const response = new GenerateContentResponse();
        response.responseId = randomUUID();
        response.modelVersion = 'qwen-ledger';
        response.usageMetadata = {
          promptTokenCount: 10,
          candidatesTokenCount: nextOutputTokens,
          totalTokenCount: 10 + nextOutputTokens,
        };
        response.candidates = [
          {
            content: { role: 'model', parts: [{ text: 'ok' }] },
            index: 0,
          },
        ];
        return response;
      },
      generateContentStream: async () => {
        throw new Error('not used');
      },
      countTokens: async () => ({ totalTokens: 0 }),
      embedContent: async () => ({}),
    } as unknown as ContentGenerator;
    const generator = new LoggingContentGenerator(wrapped, config, {
      model: 'qwen-ledger',
      authType: AuthType.USE_OPENAI,
    });
    const call = async (outputTokens: number, promptId: string) => {
      nextOutputTokens = outputTokens;
      await generator.generateContent(
        {
          model: 'qwen-ledger',
          contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
        },
        promptId,
      );
    };

    // Spent before the turn: not this turn's.
    //
    // 日本語
    // ターン開始前の使用量であり、今回のターンには計上しません。
    await call(1_000, 'earlier-turn');
    turns.beginTurn({
      promptId: 'turn',
      sessionId,
      budget: 500_000,
      directiveText: '+500k',
      outputTokensAtTurnStart:
        uiTelemetryService.getTotalOutputTokens(sessionId),
    });
    const budget = WorkflowBudgetImpl.fromConfig(config, {});

    await call(300, 'turn');
    await subagentNameContext.run('reviewer', () => call(700, 'turn'));

    expect(budget.source).toBe('directive');
    expect(budget.spent()).toBe(1_000);
    expect(budget.remaining()).toBe(499_000);
    // The run's own agents reported nothing through `recordSpent`: the whole
    // 1000 is turn spend, and none of it is mistaken for this run's.
    //
    // 日本語
    // この実行のエージェントは recordSpent から使用量を報告していません。
    // 1000 トークンの全てがターンの使用量であり、今回の実行の使用量には含まれません。
    expect(budget.runSpent()).toBe(0);
  });
});
