/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Permission check for spawning a subagent.
 *
 * Rules name the agent type — `Agent(Explore)` — and the default is to allow:
 * the agent's own tool calls are each checked on their own, so gating the spawn
 * as well would double-prompt.
 *
 * 日本語
 * サブエージェント起動の権限チェック。
 *
 * ルールはエージェントの種類を指定し（`Agent(Explore)`）、既定は allow。エージェント自身の
 * ツール呼び出しはそれぞれ個別にチェックされるので、起動そのものまで制限すると二重に確認が出てしまう。
 */

import type { ToolCheckContext } from '../../../permissions/manager/decision/index.js';
import { suggestAllow, type ToolPermissionReason } from '../checker-reasons.js';
import {
  checkContentRules,
  isManagedAsk,
  type HostToolChecker,
  type ToolPermissionResult,
} from '../rule-precedence.js';
import { stringField } from '../content-checkers.js';

// 【補足】このファイルの役割: Agent ツール（サブエージェントの起動）の権限チェッカーを作る。
// checker-registry.ts の createToolCheckerMap() で AGENT_TOOL_NAME に登録される。
// 判定手順: 入力の subagent_type（省略時 'general-purpose'）をキーに、コンテンツルール
// （`Agent(<種類>)`）を checkContentRules() で照合 → 一致があればその結果、なければ allow。

/**
 * Rule content is matched against the agent type case-insensitively: users
 * write agent names in whatever casing they remember, and `Agent(Explore)`
 * must govern an `explore` spawn.
 *
 * 日本語
 * ルールの中身はエージェント種類と大文字小文字を区別せずに照合する。ユーザーはエージェント名を
 * 覚えている通りの表記で書くので、`Agent(Explore)` は `explore` の起動にも効かなければならない。
 */
export function createAgentToolChecker(toolName: string): HostToolChecker {
  return {
    check(
      input: Record<string, unknown>,
      ctx: ToolCheckContext<ToolPermissionReason>,
    ): ToolPermissionResult {
      const agentType = stringField(input, 'subagent_type') ?? 'general-purpose';
      const byContentRule = checkContentRules(
        toolName,
        ctx,
        (content) => content.toLowerCase() === agentType.toLowerCase(),
        {
          deny: 'agent.rule.deny',
          ask: 'agent.rule.ask',
          allow: 'agent.rule.allow',
        },
      );
      if (byContentRule) {
        // Only a local content ask may offer a reusable grant for the agent type.
        // そのエージェント種類を「常に許可」する提案を付けてよいのは、ローカルのコンテンツ ask だけ
        // （管理ルールの ask は毎回の要求なので、記憶用の提案は出さない）。
        if (byContentRule.kind === 'ask' && !isManagedAsk(byContentRule)) {
          return {
            ...byContentRule,
            suggestions: [suggestAllow({ toolName, ruleContent: agentType })],
          };
        }
        return byContentRule;
      }

      return {
        kind: 'allow',
        extra: { decisionPoint: 'agent.no_deny_rule.allow' },
      };
    },
  };
}
