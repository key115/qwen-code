/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: plan-mode-checkers.ts のテスト。
// プランモード（計画だけ立ててファイル変更などを行わないモード）への出入りを行う
// EnterPlanMode / ExitPlanMode ツールの権限チェックを検証する。
//   - EnterPlanMode: モード変更はユーザーに見せるべきなので常に ask（省略不可）。
//     ただし「今後このツールを許可する」提案は付く。ask / deny ルールも尊重する。
//   - ExitPlanMode: 「計画のレビュー」そのものが機能なので常に ask。記憶させる提案は無く、
//     止められるのは deny ルールだけ。
import { describe, expect, it } from 'vitest';
import {
  PermissionModes,
  rulesForToolName,
  type PermissionRules,
  type ToolCheckContext,
} from '../../../permissions/manager/decision/index.js';
import {
  createEnterPlanModeToolChecker,
  createExitPlanModeToolChecker,
} from './plan-mode-checkers.js';
import type { ToolPermissionReason } from '../checker-reasons.js';

// 【補足】Default モード・cwd=/repo のチェックコンテキストを作るヘルパー。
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

const noRules: PermissionRules = { allow: {}, deny: {}, ask: {} };

describe('enter plan mode tool check', () => {
  const checker = createEnterPlanModeToolChecker('EnterPlanMode');

  // 【補足】attribution.type 'interaction' は省略不可の確認であることを示す。
  // suggestions には「EnterPlanMode を localSettings で許可」するルール追加案が入る。
  it('asks, and the ask is unskippable — plan entry is a mode change the user must see', async () => {
    const result = await checker.check({}, contextFor('EnterPlanMode', noRules));
    expect(result.kind).toBe('ask');
    if (result.kind === 'ask') {
      expect(result.reason.attribution.type).toBe('interaction');
      expect(result.suggestions).toEqual([
        {
          type: 'addRules',
          destination: 'localSettings',
          rules: [{ toolName: 'EnterPlanMode' }],
          behavior: 'allow',
        },
      ]);
    }
  });

  // 【補足】素の allow ルールがあってもチェッカー自身は ask を返す。allow ルールによる承認は
  // チェッカーの外側（ルール優先順位の層）で適用されるため、ここでは ask のままが正しい。
  it('still asks when a bare allow rule exists — allow is an endorsement applied outside the checker', async () => {
    const rules: PermissionRules = {
      allow: { userSettings: ['EnterPlanMode'] },
      deny: {},
      ask: {},
    };
    const result = await checker.check({}, contextFor('EnterPlanMode', rules));
    expect(result.kind).toBe('ask');
  });

  // 【補足】ask ルール由来の ask では attribution.type が 'rule' になる（どのルールで確認になったか追跡できる）。
  it('honors an ask rule', async () => {
    const rules: PermissionRules = {
      allow: {},
      deny: {},
      ask: { userSettings: ['EnterPlanMode'] },
    };
    const result = await checker.check({}, contextFor('EnterPlanMode', rules));
    expect(result.kind).toBe('ask');
    if (result.kind === 'ask') {
      expect(result.reason.attribution.type).toBe('rule');
    }
  });

  it('honors a deny rule', async () => {
    const rules: PermissionRules = {
      allow: {},
      deny: { userSettings: ['EnterPlanMode'] },
      ask: {},
    };
    const result = await checker.check({}, contextFor('EnterPlanMode', rules));
    expect(result.kind).toBe('deny');
  });
});

describe('exit plan mode tool check', () => {
  const checker = createExitPlanModeToolChecker('ExitPlanMode');

  // 【補足】ExitPlanMode では suggestions が無い（レビューは毎回必要なので「今後許可」は提示しない）。
  it('asks, and the ask is unskippable — the review prompt is the feature', async () => {
    const result = await checker.check({}, contextFor('ExitPlanMode', noRules));
    expect(result.kind).toBe('ask');
    if (result.kind === 'ask') {
      expect(result.reason.attribution.type).toBe('interaction');
      expect(result.suggestions).toBeUndefined();
    }
  });

  it('honors a deny rule', async () => {
    const rules: PermissionRules = {
      allow: {},
      deny: { userSettings: ['ExitPlanMode'] },
      ask: {},
    };
    const result = await checker.check({}, contextFor('ExitPlanMode', rules));
    expect(result.kind).toBe('deny');
  });
});
