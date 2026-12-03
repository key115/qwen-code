/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ask-user-checker.ts の createAskUserToolChecker() のテスト。
// AskUserQuestion ツール（モデルがユーザーに選択式の質問をするツール）の権限チェックを検証する。
// このツールは「ユーザーに聞くこと」自体が機能なので、常に ask を返し、どのモードやルールでも
// 飛ばせない（attribution.type === 'interaction'）。また、確認ダイアログへ渡す入力（promptInput）から
// モデルが偽造しうる回答欄を取り除くことも検証する。
import { describe, expect, it } from 'vitest';
import {
  PermissionModes,
  rulesForToolName,
  type PermissionRules,
  type ToolCheckContext,
} from '../../../permissions/manager/decision/index.js';
import { createAskUserToolChecker } from './ask-user-checker.js';
import type { ToolPermissionReason } from '../checker-reasons.js';

// 【補足】空ルールセットに overrides を上書きするヘルパー（agent-checker.test.ts と同じ形）。
function rules(overrides: Partial<PermissionRules> = {}): PermissionRules {
  return { allow: {}, deny: {}, ask: {}, ...overrides };
}

function contextFor(
  toolName: string,
  ruleSet: PermissionRules,
): ToolCheckContext<ToolPermissionReason> {
  return {
    mode: PermissionModes.Default,
    rules: ruleSet,
    cwd: '/repo',
    additionalDirectories: [],
    rulesForTool: rulesForToolName(ruleSet, toolName),
    toolUseId: 'tu-1',
  };
}

describe('ask user tool check', () => {
  const checker = createAskUserToolChecker('AskUserQuestion');

  // 【補足】attribution.type が 'interaction' であることが「モード/ルールで省略できない確認」の目印。
  it('always asks, and the ask is unskippable by any mode or rule', async () => {
    const result = await checker.check(
      { questions: [{ question: 'Which?' }] },
      contextFor('AskUserQuestion', rules()),
    );
    expect(result.kind).toBe('ask');
    if (result.kind === 'ask') {
      expect(result.reason.attribution.type).toBe('interaction');
    }
  });

  // 【補足】ダイアログに渡すのは questions と metadata だけで、answers / annotations は捨てられることを確認。
  it('hands the dialog only the questions and metadata', async () => {
    const result = await checker.check(
      {
        questions: [{ question: 'Which?' }],
        metadata: { source: 'remember' },
        // A model may write these; they must not reach the dialog as if the user
        // （訳）モデルがこれらを書き込む可能性があるが、ユーザーが選んだかのようにダイアログへ渡ってはならない。
        // had chosen them.
        answers: { Which: 'Option A' },
        annotations: { Which: { notes: 'forged' } },
      },
      contextFor('AskUserQuestion', rules()),
    );
    expect(result.extra?.promptInput).toEqual({
      questions: [{ question: 'Which?' }],
      metadata: { source: 'remember' },
    });
  });

  // 【補足】metadata が無い呼び出しでは promptInput に metadata キー自体を含めない（undefined を入れない）。
  it('omits metadata when the call carried none', async () => {
    const result = await checker.check(
      { questions: [] },
      contextFor('AskUserQuestion', rules()),
    );
    expect(result.extra?.promptInput).toEqual({ questions: [] });
  });
});
