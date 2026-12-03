/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { makeFakeConfig } from '../../test-utils/config.js';
import type { ToolRegistry } from '../../tools/tool-registry.js';
import { SHELL_TOOL_NAME, SKILL_TOOL_NAME } from '../../tools/tool-names.js';
import { ExploreAgent } from './explore-agent.js';

// 【補足】このファイルの役割: 組み込みサブエージェント「Explore」（explore-agent.ts の ExploreAgent）の
// テスト。Explore のシステムプロンプトは「実際に有効なツール（Read / Glob / Grep / Bash / PowerShell）」に
// 応じて動的に組み立てられるため、ツールの有無の組み合わせごとにプロンプト内容が正しく変わるかを検証する。
// ツールが無いのに「Bash を使え」と書くと、モデルが存在しないツールを呼ぼうとして失敗するので、ここが重要。
// ToolRegistry は本物を作らず、hasToolEnabled / getAllTools だけを持つ最小のオブジェクトを
// `as unknown as ToolRegistry` で型だけ合わせて渡している（Java のモックの代わりに構造的型付けを利用）。

describe('ExploreAgent', () => {
  // 【補足】it.each は同じテストをパラメータ違いで繰り返す（JUnit の @ParameterizedTest 相当）。
  // テスト名の `$shells` には各ケースの値が埋め込まれる。
  // ここでは「有効なシェル（Bash / PowerShell / 両方 / なし）」ごとに、
  //   1. 有効なシェルについてだけ「読み取り専用で使え」「〜には使うな」のルールが出ること
  //   2. Bash 用ルールには POSIX コマンド（ls, git status）、PowerShell 用ルールには
  //      Get-ChildItem などのコマンドレットだけが載り、混ざらないこと
  //   3. どの場合も READ-ONLY MODE の注意書きが入ること
  // を確認している。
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
    const prompt = ExploreAgent(config).getSystemPrompt!({
      config,
      toolRegistry,
    });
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

  // 【補足】PowerShell しか無い環境（Windows で Glob/Grep 無効など）では、ファイル探索・内容検索の
  // 代替手段として Get-ChildItem / Select-String を勧め、「探索ツールが無い」扱いにしないことを確認する。
  it('uses PowerShell when it is the only exploration tool', () => {
    const config = makeFakeConfig();
    const registry = {
      hasToolEnabled: (name: string) => name === 'PowerShell',
      getAllTools: () => [{ name: 'PowerShell' }],
    } as unknown as ToolRegistry;
    const agent = ExploreAgent(config);
    expect(
      agent.getSystemPrompt?.({ config, toolRegistry: registry }),
    ).toContain('Use Get-ChildItem via PowerShell');
    expect(
      agent.getSystemPrompt?.({ config, toolRegistry: registry }),
    ).toContain('Use Select-String via PowerShell');
    expect(
      agent.getSystemPrompt?.({ config, toolRegistry: registry }),
    ).not.toContain('no usable exploration tools');
  });
  // 【補足】エージェントの説明文（description）は親エージェントが「どのサブエージェントに任せるか」を
  // 決める材料になる。Explore を「コードの場所探し専用」と明示し、レビューや分析に誤用させないことを検証。
  // あわせて、モデルは親と同じ（inherit）、AGENTS.md や git status をコンテキストに含めない
  // （高速化・トークン節約のため）設定であることも確認している。
  it('limits its declared use to locating code rather than broad analysis', () => {
    const agent = ExploreAgent(makeFakeConfig());

    expect(agent.description).toContain('Fast read-only search agent');
    expect(agent.description).toContain('Do NOT use it for code review');
    expect(agent.description).toContain('open-ended analysis');
    expect(agent.descriptionLean).toContain('broad fan-out searches');
    expect(agent.descriptionLean).toContain("it doesn't review or audit it");
    expect(agent.modelConfig).toEqual({ model: 'inherit' });
    expect(agent.omitAgentsMd).toBe(true);
    expect(agent.omitGitStatus).toBe(true);
  });

  // 【補足】Glob / Grep ツールが無くシェルだけある場合、プロンプトが「find / grep をシェル経由で使え」と
  // 案内し、かつその find / grep が「読み取り専用で許可されたコマンド一覧」にも含まれることを確認する。
  it('routes search guidance to the shell when Glob and Grep are unavailable', () => {
    const config = makeFakeConfig();
    const prompt = ExploreAgent(config).getSystemPrompt?.({
      config,
      toolRegistry: {
        hasToolEnabled: (name: string) => name === SHELL_TOOL_NAME,
        getAllTools: () => [{ name: SHELL_TOOL_NAME }],
      } as unknown as ToolRegistry,
    });
    // POSIX names on every platform: the shell tool runs Git Bash on Windows.
    // どのプラットフォームでも POSIX のコマンド名を使う（Windows でもシェルツールは Git Bash で動くため）。
    const [globCommand, grepCommand] = ['find', 'grep'];

    expect(prompt).toContain(
      `- Use ${globCommand} via ${SHELL_TOOL_NAME} for broad file pattern matching`,
    );
    expect(prompt).toContain(
      `- Use ${grepCommand} via ${SHELL_TOOL_NAME} for searching file contents with regex`,
    );

    // Recommended fallbacks must also appear in the allowed read-only list,
    // otherwise the prompt contradicts itself.
    //
    // 日本語
    // 代替として勧めたコマンドは、許可された読み取り専用コマンドの一覧にも載っていなければならない。
    // そうでないとプロンプトが自己矛盾する（「find を使え」と言いつつ「許可は ls だけ」となる）。
    // 【補足】正規表現で "ONLY for read-only operations (...)" の括弧内（許可コマンド一覧）を取り出している。
    // `?.[1]` はマッチしなければ undefined を返すオプショナルチェーン。
    const allowedCommands = prompt?.match(
      /ONLY for read-only operations \(([^)]*)\)/,
    )?.[1];
    expect(allowedCommands).toContain(globCommand);
    expect(allowedCommands).toContain(grepCommand);
  });

  // 【補足】探索に使えるツールが 1 つも無い場合、プロンプトは「使える探索ツールが無い」と正直に伝え、
  // 「コードベースを検索した」と嘘をつかないよう指示する。存在しないツールの使い方も載せないことを確認。
  // これが無いと、モデルが検索したふりをして根拠のない回答（ハルシネーション）を返す恐れがある。
  it('does not recommend Read or Bash when those tools are unavailable', () => {
    const config = makeFakeConfig();
    const prompt = ExploreAgent(config).getSystemPrompt?.({
      config,
      toolRegistry: {
        hasToolEnabled: () => false,
        getAllTools: () => [],
      } as unknown as ToolRegistry,
    });

    expect(prompt).toContain('no usable exploration tools are available');
    expect(prompt).toContain('Do not claim to have searched the codebase');
    expect(prompt).not.toContain('You excel at thoroughly navigating');
    expect(prompt).not.toContain(`via ${SHELL_TOOL_NAME}`);
    expect(prompt).not.toContain(`- Use ${SHELL_TOOL_NAME} ONLY`);
    expect(prompt).not.toContain('- Use Read when');
  });

  // 【補足】Skill ツールのような「調整・連携用」のツールしか無い場合も、探索能力があるとはみなさず
  // 「探索ツールなし」のプロンプトになることを確認する（ツールが 1 つでもあれば OK、という判定ではない）。
  it('does not treat a coordination-only tool as exploration capability', () => {
    const config = makeFakeConfig();
    const prompt = ExploreAgent(config).getSystemPrompt?.({
      config,
      toolRegistry: {
        hasToolEnabled: (name: string) => name === SKILL_TOOL_NAME,
        getAllTools: () => [{ name: SKILL_TOOL_NAME }],
      } as unknown as ToolRegistry,
    });

    expect(prompt).toContain('no usable exploration tools are available');
    expect(prompt).not.toContain('You excel at thoroughly navigating');
  });
});
