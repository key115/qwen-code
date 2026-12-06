/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Permission check for running a workflow.
 *
 * A workflow orchestrates subagents, so the default is to ask; the prompt
 * offers to remember this workflow.
 *
 * 日本語
 * ワークフロー実行の権限チェック。
 *
 * ワークフローは複数のサブエージェントを統括するので、既定は ask。プロンプトではこのワークフローを
 * 記憶する（常に許可する）選択肢を提案する。
 */

import type { ToolCheckContext } from '../../../permissions/manager/decision/index.js';
import { suggestAllow, type ToolPermissionReason } from '../checker-reasons.js';
import {
  checkContentRules,
  type HostToolChecker,
  type ToolPermissionResult,
} from '../rule-precedence.js';
import { workflowPermissionContent } from '../content-checkers.js';

// 【補足】このファイルの役割: Workflow ツールのチェッカーを作る。checker-registry.ts で登録される。
// 判定手順:
// 1. 入力からワークフローのキー（name、なければ scriptPath）を取り出す（workflowPermissionContent）
// 2. キーがあれば `Workflow(<キー>)` 形式のコンテンツルールと完全一致で照合し、一致すればその結果
// 3. それ以外は ask。キーがあれば「このワークフローを常に許可」の提案を付ける
//    （キーがなければ記憶すべき対象がないので提案なし）
export function createWorkflowToolChecker(toolName: string): HostToolChecker {
  return {
    check(
      input: Record<string, unknown>,
      ctx: ToolCheckContext<ToolPermissionReason>,
    ): ToolPermissionResult {
      const content = workflowPermissionContent(input);
      if (content) {
        const byContentRule = checkContentRules(
          toolName,
          ctx,
          (ruleContent) => ruleContent === content,
          {
            deny: 'workflow.rule.deny',
            ask: 'workflow.rule.ask',
            allow: 'workflow.rule.allow',
          },
        );
        if (byContentRule) {
          return byContentRule;
        }
      }

      return {
        kind: 'ask',
        reason: {
          message: content ? `Run workflow ${content}?` : 'Run this workflow?',
          attribution: { type: 'other', reason: 'no rule covers this workflow' },
          decisionPoint: 'workflow.no_rule.ask',
        },
        ...(content
          ? { suggestions: [suggestAllow({ toolName, ruleContent: content })] }
          : {}),
      };
    },
  };
}
