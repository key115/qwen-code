/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /simplify バンドルスキル（simplify.ts）の起動時プロンプト生成のテスト。
// simplify は変更コードを「再利用（Reuse）・簡素化（Simplification）・効率（Efficiency）・
// 抽象度（Altitude）」の 4 観点で見直すスキルで、使える状況なら 4 つのサブエージェント（Agent ツール）を
// 並列に起動し、使えなければ 1 つのエージェントが 4 観点を順に見る「インライン」版にフォールバックする。
// prepareSkillBody()（inlineSkillActivation.ts）が、利用可能なツールやサブエージェントの入れ子深さを見て
// どちらの本文にするかを決めるので、その分岐を検証している。
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../../config/config.js';
import type { SkillDefinition } from '@qwen-code/resource';
import { ENV_MAX_SUBAGENT_SPAWN_DEPTH } from '../../config/brand.js';
import { AGENT_TOOL_NAME } from '../../tools/definitions/base-declarations.js';
import {
  prepareSkillBody,
  type InlineSkillActivationOptions,
} from '../inlineSkillActivation.js';
import { registerSimplifySkill } from './simplify.js';

// 【補足】registerSimplifySkill に偽のレジストラを渡して登録内容を捕まえ、SkillDefinition の形に補って返す。
function loadSkill(): SkillDefinition {
  let skill: SkillDefinition | undefined;
  registerSimplifySkill({
    registerBundledSkill(definition) {
      skill = { ...definition, skillRoot: '', isBuiltin: true } as SkillDefinition;
    },
  });
  return skill!;
}

const skill = loadSkill();

// 【補足】activate() の引数の型。InlineSkillActivationOptions（toolNames・agentDepth など）に、
// テスト用の registryTools と args を足した交差型（&。Java にはない「両方の型を併せ持つ型」）。
type ActivateOptions = InlineSkillActivationOptions & {
  /** Tools the main registry reports; only consulted when `toolNames` is absent. （メインのツールレジストリが報告するツール。`toolNames` が無いときだけ参照される） */
  registryTools?: string[];
  args?: string;
};

// 【補足】必要なメソッドだけを持つ偽の Config を作り、prepareSkillBody() でスキル本文（プロンプト）を生成する。
// getToolRegistry() は registryTools をツール宣言の一覧として返す＝「メインセッションで使えるツール」の模擬。
async function activate({
  registryTools = [],
  args,
  ...options
}: ActivateOptions = {}) {
  const config = {
    getSessionId: () => 'simplify-test',
    getModel: () => 'test-model',
    getToolRegistry: () => ({
      getFunctionDeclarations: () => registryTools.map((name) => ({ name })),
    }),
  } as unknown as Config;
  return prepareSkillBody(config, skill, 'simplify', '', args, undefined, options);
}

// 【補足】インライン版の本文に含まれるべき 4 観点の見出し。
const ANGLES = ['Reuse', 'Simplification', 'Efficiency', 'Altitude'];

describe('simplify activation', () => {
  // 【補足】テスト内で vi.stubEnv した環境変数（サブエージェントの深さ上限など）を毎回元に戻す。
  afterEach(() => vi.unstubAllEnvs());

  // 【補足】simplify はユーザーだけが呼べ、モデルが自発的に呼ぶことはできない。
  it('is invocable only by the user', () => {
    expect(skill.userInvocable).toBe(true);
    expect(skill.disableModelInvocation).toBe(true);
  });

  // 【補足】Agent ツールが使えるときは既定で 4 エージェントの並列版になり、引数の前後空白を除いた
  // レビュー対象（src/a.ts）が本文の先頭に「Review target:」として入ること。
  it('delegates by default and preserves an explicit target', async () => {
    const prompt = await activate({
      registryTools: [AGENT_TOOL_NAME],
      args: '  src/a.ts  ',
    });
    expect(prompt).toMatch(/^Review target: `src\/a.ts`\n\n/);
    expect(prompt).toContain('4 cleanup agents in parallel');
    expect(prompt).toContain('Wait for all four agents to complete.');
  });

  // 【補足】呼び出し側が toolNames（このエージェントが実際に使えるツール一覧）を明示した場合は、
  // メインのレジストリより優先される。空配列＝Agent ツール無しなのでインライン版（single pass）になる。
  it('prefers caller tools over the main registry', async () => {
    const prompt = await activate({
      registryTools: [AGENT_TOOL_NAME],
      toolNames: [],
    });
    expect(prompt).toContain('4 cleanup angles, single pass');
    expect(prompt).toContain('State clearly in the summary');
    expect(prompt).not.toContain('Launch four independent review agents');
    for (const angle of ANGLES) {
      expect(prompt).toContain(`### ${angle}`);
    }
  });

  // 【補足】メインセッションに Agent ツールが無ければインライン版にフォールバックする。
  it('falls back inline when the main session has no Agent tool', async () => {
    expect(await activate({ registryTools: ['Read'] })).toContain(
      '4 cleanup angles, single pass',
    );
  });

  // 【補足】サブエージェントの入れ子深さ上限（ENV_MAX_SUBAGENT_SPAWN_DEPTH=2）に達している場合は、
  // toolNames に Agent が含まれていても（親のツールをそのまま引き継いだフォーク等）さらに子を作れないため
  // インライン版にする。深さ 1 なら並列版、深さ 2 ならインライン版。無制限の再帰起動を防ぐための仕組み。
  it('falls back at the depth cap even when an exact fork retains Agent', async () => {
    vi.stubEnv(ENV_MAX_SUBAGENT_SPAWN_DEPTH, '2');
    const toolNames = [AGENT_TOOL_NAME, 'Read'];
    expect(await activate({ toolNames, agentDepth: 1 })).toContain(
      '4 cleanup agents in parallel',
    );
    expect(await activate({ toolNames, agentDepth: 2 })).toContain(
      '4 cleanup angles, single pass',
    );
  });

  // 【補足】空白だけの引数は対象指定なしとして扱い「Review target:」を出さない。
  // ツール情報が無い getBody() 直接呼び出しでは、Agent が使える前提（並列版）になる。
  it('omits a blank target and assumes delegation when tool context is unknown', async () => {
    const prompt = await skill.getBody!('   ');
    expect(prompt).not.toContain('Review target:');
    expect(prompt).toContain('4 cleanup agents in parallel');
  });
});
