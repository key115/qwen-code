/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: agent-context-factory.ts の buildAutoApproveAgentContext() のユニットテスト。
// この関数は、ユーザーに確認を出せない（非対話の）子エージェント用の実行コンテキストを作る。
// 主な呼び出し元は tools/activate-skill.ts（スキル実行）と
// services/auto-memory-generation/independent-model-incremental-agent.ts（記憶の自動生成）。
// 検証の要点は「子エージェントの権限が親の権限ルールを引き継がず、指定されたツールだけに限定される」こと。
import { describe, expect, it, vi } from 'vitest';
import { ToolRegistry } from '../tools/tool-registry.js';
import type { Config } from '../config/config.js';
import { buildAutoApproveAgentContext } from './agent-context-factory.js';

// 【補足】必要最小限のメソッドだけを持つ偽 Config。`as unknown as Config` は型チェックを迂回する二段キャスト
// （Java の無検査キャストに近い）。親の権限ルールには allow/deny/ask をわざと入れておき、
// 子のコンテキストにそれらが漏れないことを確認できるようにしている。
function makeConfig(): Config {
  return {
    getToolRegistry: () => new ToolRegistry({} as Config),
    getConversationMessages: () => [],
    stripThoughtsFromConversationHistory: vi.fn(),
    permission: {
      getRules: () => ({
        allow: { userSettings: ['Bash(git status)'] },
        deny: { userSettings: ['Bash(git *)'] },
        ask: { userSettings: ['Read(//secrets/**)'] },
      }),
    },
  } as unknown as Config;
}

describe('buildAutoApproveAgentContext', () => {
  // 【補足】許可ツール（Read, Glob）を渡すと、権限モードは 'default'、確認プロンプト不可（canPrompt: false）、
  // 許可ルールは session スコープの Read/Glob だけで、親の deny/ask ルールは含まれないこと。
  // permissionContext は呼ぶたびに権限上書き設定を返す関数（`!` は「undefined ではない」と TS に伝える非 null アサーション）。
  it('uses an isolated restricted override instead of parent rules', async () => {
    const context = buildAutoApproveAgentContext(makeConfig(), 'skill-test', [
      'Read',
      'Glob',
    ]);

    const override = context.permissionContext!();
    expect(override).toMatchObject({
      mode: 'default',
      canPrompt: false,
      rules: {
        allow: { session: ['Read', 'Glob'] },
        deny: {},
        ask: {},
      },
    });
  });

  // 【補足】許可ツールの指定が無ければ、全ツールを確認なしで実行する 'yolo' モードのままにすること。
  it('keeps unrestricted yolo mode when no allowed tools are provided', async () => {
    const context = buildAutoApproveAgentContext(makeConfig(), 'skill-test');

    const override = context.permissionContext!();
    expect(override).toMatchObject({ mode: 'yolo', canPrompt: false });
  });
});
