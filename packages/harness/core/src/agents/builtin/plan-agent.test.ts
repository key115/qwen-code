/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { ToolRegistry } from '../../tools/tool-registry.js';
import { makeFakeConfig } from '../../test-utils/config.js';
import { READ_ONLY_SUBAGENT_DISALLOWED_TOOLS } from '../../tools/tool-names.js';
import { PLAN_AGENT_NAME, PlanAgent } from './plan-agent.js';

// 【補足】このファイルの役割: 組み込みサブエージェント「Plan」（plan-agent.ts の PlanAgent）のテスト。
// Plan は「実装計画を立てるだけで、ファイルは一切変更しない」読み取り専用エージェント。
// Explore と同じく、システムプロンプトは実際に有効なシェル（Bash / PowerShell）に応じて組み立てられるため、
// その切り替えと、読み取り専用の禁止事項・出力フォーマット（重要ファイル一覧）がプロンプトに入ることを検証する。
// ToolRegistry は hasToolEnabled / getAllTools だけを持つ偽物を `as unknown as ToolRegistry` で渡している。

describe('PlanAgent', () => {
  // 【補足】it.each で「有効なシェル」の組み合わせ（Bash のみ / PowerShell のみ / 両方 / なし）ごとに、
  // 有効なシェルについてだけ読み取り専用ルールが出ること、Bash と PowerShell のコマンド例が混ざらないこと、
  // READ-ONLY MODE の注意書きが常に入ることを確認する（explore-agent.test.ts の同名テストと同じ観点）。
  it.each([
    { shells: ['Bash'] },
    { shells: ['PowerShell'] },
    { shells: ['Bash', 'PowerShell'] },
    { shells: [] },
  ])('matches runtime shell availability: $shells', ({ shells }) => {
    const config = makeFakeConfig();
    const toolRegistry = {
      hasToolEnabled: (name: string) =>
        name === 'Read' || shells.includes(name),
      getAllTools: () => [
        { name: 'Read' },
        ...shells.map((name) => ({ name })),
      ],
    } as unknown as ToolRegistry;
    const prompt = PlanAgent(config).getSystemPrompt!({ config, toolRegistry });
    for (const shell of ['Bash', 'PowerShell']) {
      expect(prompt.includes(`Use ${shell} ONLY for read-only`)).toBe(
        shells.includes(shell),
      );
      expect(prompt.includes(`NEVER use ${shell} for:`)).toBe(
        shells.includes(shell),
      );
    }
    const bashRule = prompt
      .split('\n')
      .find((line) => line.includes('Use Bash ONLY'));
    const psRule = prompt
      .split('\n')
      .find((line) => line.includes('Use PowerShell ONLY'));
    if (bashRule) {
      expect(bashRule).toContain('ls, git status');
      expect(bashRule).not.toContain('Get-ChildItem');
    }
    if (psRule) {
      expect(psRule).toContain('Get-ChildItem');
      expect(psRule).toContain('Get-Content');
      expect(psRule).not.toMatch(/\b(ls|cat|head|tail|find)\b/);
    }
    expect(prompt).toContain('READ-ONLY MODE - NO FILE MODIFICATIONS');
  });

  // 【補足】エージェント定義そのものを検証する。ポイントは、使えるツールをホワイトリスト（toolConfig）で
  // 指定せず、親のツールを全部継承したうえで READ_ONLY_SUBAGENT_DISALLOWED_TOOLS（書き込み系などの
  // 共通ブラックリスト）を取り除く設計になっていること。これにより MCP ツールなど後から増えたツールも自動で使える。
  it('declares a read-only planning agent with the shared blacklist', () => {
    const agent = PlanAgent(makeFakeConfig());

    expect(agent.name).toBe(PLAN_AGENT_NAME);
    expect(agent.description).toContain('implementation plans');
    expect(agent.modelConfig).toEqual({ model: 'inherit' });
    expect(agent.omitAgentsMd).toBe(true);
    expect(agent.omitGitStatus).toBe(true);
    // Blacklist-only design: no tools whitelist, inherit then remove.
    // ブラックリストのみの設計: ツールのホワイトリストは持たず、親から継承してから不要なものを除く。
    expect(agent.toolConfig).toBeUndefined();
    expect(agent.disallowedTools).toEqual([
      ...READ_ONLY_SUBAGENT_DISALLOWED_TOOLS,
    ]);
  });

  // 【補足】ToolRegistry を渡さない静的なプロンプト（promptConfig.systemPrompt）にも、
  // 「ファイルを書くな・編集するな」という禁止事項と Bash の読み取り専用ルールが埋め込まれていることを確認する。
  // ツール制限（disallowedTools）とプロンプトでの指示の二重で書き込みを防ぐ意図。
  it('embeds the read-only prohibitions and shell rules in its prompt', () => {
    const prompt = PlanAgent(makeFakeConfig()).promptConfig?.systemPrompt;

    expect(prompt).toContain('READ-ONLY MODE - NO FILE MODIFICATIONS');
    expect(prompt).toContain('READ-ONLY planning task');
    expect(prompt).toContain(`   - Use Bash ONLY for read-only`);
    expect(prompt).toContain(`   - NEVER use Bash for:`);
    expect(prompt).toContain(
      'You CANNOT and MUST NOT write, edit, or modify any files',
    );
  });

  // 【補足】Plan の出力（親エージェントへ返す計画）には「実装に重要なファイル」の節と段階的な実装手順が
  // 必須であることをプロンプトが要求しているか確認する。親はこの節を手がかりに実装に取り掛かる。
  it('requires the critical-files section in its output contract', () => {
    const prompt = PlanAgent(makeFakeConfig()).promptConfig?.systemPrompt;

    expect(prompt).toContain('### Critical Files for Implementation');
    expect(prompt).toContain('step-by-step implementation strategy');
  });
});
