/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: agent-checker.ts の createAgentToolChecker() のテスト。
// Agent ツール（サブエージェントを起動するツール）の権限チェックを検証する。
// ルールは `Agent(Explore)` のように括弧内にエージェント種別（subagent_type）を書く形式。
// デフォルトは allow（サブエージェント自身のツール呼び出しが個別にチェックされるので、
// 起動時にも確認すると二重に確認ダイアログが出てしまうため）。
// ルールの優先順位は deny > ask > allow で、種別名の比較は大文字小文字を区別しない。

import { describe, expect, it } from 'vitest';
import {
  PermissionModes,
  rulesForToolName,
  type PermissionRules,
  type ToolCheckContext,
} from '../../../permissions/manager/decision/index.js';
import { createAgentToolChecker } from './agent-checker.js';
import type { ToolPermissionReason } from '../checker-reasons.js';

// 【補足】空のルールセットを作り、overrides で allow/deny/ask の一部だけ差し替えるヘルパー。
// Partial<PermissionRules> は「全プロパティを省略可能にした型」（TypeScript のユーティリティ型）。
function rules(overrides: Partial<PermissionRules> = {}): PermissionRules {
  return { allow: {}, deny: {}, ask: {}, ...overrides };
}

// 【補足】Default モードのチェックコンテキストを作る。rulesForTool には該当ツールのルールだけを入れる。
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

describe('agent tool check', () => {
  const checker = createAgentToolChecker('Agent');
  const input = { subagent_type: 'Explore' };

  // 【補足】ルールが無ければ allow。decisionPoint は判定箇所の識別子（ログ/権限レポート用）。
  it('allows by default: the agent\'s own calls are checked individually', async () => {
    const result = await checker.check(input, contextFor('Agent', rules()));
    expect(result.kind).toBe('allow');
    expect(result.extra?.decisionPoint).toBe('agent.no_deny_rule.allow');
  });

  // 【補足】`Agent(Explore)` の deny ルールで Explore 種別の起動が拒否される。
  it('denies the named agent type', async () => {
    const ruleSet = rules({ deny: { userSettings: ['Agent(Explore)'] } });
    const result = await checker.check(input, contextFor('Agent', ruleSet));
    expect(result.kind).toBe('deny');
    expect(result.extra?.denialReason?.decisionPoint).toBe('agent.rule.deny');
  });

  // 【補足】別種別（Plan）の deny ルールは Explore には効かない。
  it('leaves other agent types alone', async () => {
    const ruleSet = rules({ deny: { userSettings: ['Agent(Plan)'] } });
    const result = await checker.check(input, contextFor('Agent', ruleSet));
    expect(result.kind).toBe('allow');
  });

  // 【補足】subagent_type 省略時は 'general-purpose' として扱われ、その種別のルールが適用される。
  it('defaults the type when the input omits it', async () => {
    const ruleSet = rules({ deny: { userSettings: ['Agent(general-purpose)'] } });
    const result = await checker.check({}, contextFor('Agent', ruleSet));
    expect(result.kind).toBe('deny');
  });

  // 【補足】以下 3 つは大文字小文字を無視した比較の確認（ユーザーは種別名を正確な表記で覚えていないため）。
  it('matches deny rules case-insensitively', async () => {
    const ruleSet = rules({ deny: { userSettings: ['Agent(EXPLORE)'] } });
    const result = await checker.check(input, contextFor('Agent', ruleSet));
    expect(result.kind).toBe('deny');
  });

  it('matches allow rules case-insensitively', async () => {
    const ruleSet = rules({ allow: { userSettings: ['Agent(EXPLORE)'] } });
    const result = await checker.check(input, contextFor('Agent', ruleSet));
    expect(result.kind).toBe('allow');
    expect(result.extra?.decisionPoint).toBe('agent.rule.allow');
  });

  // 【補足】ask ルールに一致したら ask になり、「この種別を今後許可する」ルール追加の提案
  // （destination: 'localSettings'）が付く。ユーザーが確認時に選べば次回から確認不要になる。
  it('asks when an ask rule matches, offering to remember the type', async () => {
    const ruleSet = rules({ ask: { userSettings: ['Agent(Explore)'] } });
    const result = await checker.check(input, contextFor('Agent', ruleSet));
    expect(result.kind).toBe('ask');
    if (result.kind === 'ask') {
      expect(result.reason.decisionPoint).toBe('agent.rule.ask');
      expect(result.suggestions).toEqual([
        {
          type: 'addRules',
          destination: 'localSettings',
          rules: [{ toolName: 'Agent', ruleContent: 'Explore' }],
          behavior: 'allow',
        },
      ]);
    }
  });

  it('matches ask rules case-insensitively', async () => {
    const ruleSet = rules({ ask: { userSettings: ['Agent(explore)'] } });
    const result = await checker.check(input, contextFor('Agent', ruleSet));
    expect(result.kind).toBe('ask');
  });

  // 【補足】優先順位の確認: deny > ask > allow。
  it('prefers deny over ask when both match', async () => {
    const ruleSet = rules({
      deny: { userSettings: ['Agent(Explore)'] },
      ask: { userSettings: ['Agent(Explore)'] },
    });
    const result = await checker.check(input, contextFor('Agent', ruleSet));
    expect(result.kind).toBe('deny');
  });

  it('prefers ask over allow when both match', async () => {
    const ruleSet = rules({
      ask: { userSettings: ['Agent(Explore)'] },
      allow: { userSettings: ['Agent(Explore)'] },
    });
    const result = await checker.check(input, contextFor('Agent', ruleSet));
    expect(result.kind).toBe('ask');
  });
});
