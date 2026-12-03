/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: skill-checker.ts の createSkillToolChecker() のテスト。
// Skill ツール（名前付きのスキル = 手順書/プロンプト集を有効化するツール）の権限チェックを検証する。
// 判定の流れ（おおまかな優先順）:
//   1. スキル名が無い → deny
//   2. 無効化済み（isDisabled）/ メインセッションの許可リスト外（isAllowedForMainSession） → deny
//   3. Skill(...) ルール（deny > ask > allow。`Skill(review:*)` のような前方一致も可）
//   4. 安全なプロパティしか持たないスキル（hasOnlySafeProperties） → 自動 allow
//   5. それ以外 → ask（「このスキルを今後許可」の提案付き）
// 依存（SkillCheckerDeps）は関数として注入されるので、テストでは戻り値を固定したスタブを渡す。
import { describe, expect, it } from 'vitest';
import {
  PermissionModes,
  rulesForToolName,
  type PermissionRules,
  type ToolCheckContext,
} from '../../../permissions/manager/decision/index.js';
import { createSkillToolChecker } from './skill-checker.js';
import type { ToolPermissionReason } from '../checker-reasons.js';
import {
  normalizePluginMarketplaceMetadata,
  type SkillDefinition,
} from '@qwen-code/resource';
import { skillHasOnlySafeProperties } from '../../activate-skill.js';

// 【補足】空ルールセットに overrides を上書きするヘルパー。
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

describe('skill tool check', () => {
  // 【補足】基本のチェッカー: 許可リスト内・無効化なし・安全プロパティのみではない → ルールが無ければ ask。
  const checker = createSkillToolChecker('Skill', {
    isAllowedForMainSession: () => true,
    isDisabled: () => false,
    hasOnlySafeProperties: () => false,
  });

  it('asks by default and offers to remember this skill', async () => {
    const result = await checker.check(
      { skill: 'review-pr' },
      contextFor('Skill', rules()),
    );
    expect(result.kind).toBe('ask');
    if (result.kind === 'ask') {
      expect(result.reason.message).toBe('Activate skill review-pr?');
      expect(result.suggestions).toEqual([
        expect.objectContaining({
          rules: [{ toolName: 'Skill', ruleContent: 'review-pr' }],
          behavior: 'allow',
        }),
      ]);
    }
  });

  // 【補足】`Skill(review:*)` は「review で始まるスキル名」に一致する前方一致ルール。
  it('allows via a prefix rule', async () => {
    const ruleSet = rules({ allow: { localSettings: ['Skill(review:*)'] } });
    const result = await checker.check(
      { skill: 'review-pr' },
      contextFor('Skill', ruleSet),
    );
    expect(result.kind).toBe('allow');
  });

  it('lets deny outrank a matching allow', async () => {
    const ruleSet = rules({
      allow: { localSettings: ['Skill(review:*)'] },
      deny: { policySettings: ['Skill(review-pr)'] },
    });
    const result = await checker.check(
      { skill: 'review-pr' },
      contextFor('Skill', ruleSet),
    );
    expect(result.kind).toBe('deny');
  });

  it('refuses a call with no skill name', async () => {
    const result = await checker.check({}, contextFor('Skill', rules()));
    expect(result.kind).toBe('deny');
    expect(result.extra?.decisionPoint).toBe('skill.no_name.deny');
  });

  // 【補足】モデルが ' review-pr ' や '/review-pr'（スラッシュコマンド風）と書いても同じスキルとして扱う。
  it('normalizes the name: trims it and drops a leading slash', async () => {
    const ruleSet = rules({ allow: { localSettings: ['Skill(review-pr)'] } });
    for (const written of ['review-pr', ' review-pr ', '/review-pr']) {
      const result = await checker.check(
        { skill: written },
        contextFor('Skill', ruleSet),
      );
      expect(result.kind).toBe('allow');
    }
  });

  // 【補足】メインセッション用の許可リスト外のスキルは、allow ルールがあっても拒否される。
  it('refuses a skill outside the main session allowlist, outranking an allow rule', async () => {
    const gated = createSkillToolChecker('Skill', {
      isAllowedForMainSession: () => false,
      isDisabled: () => false,
      hasOnlySafeProperties: () => false,
    });
    const ruleSet = rules({ allow: { localSettings: ['Skill(review-pr)'] } });
    const result = await gated.check(
      { skill: 'review-pr' },
      contextFor('Skill', ruleSet),
    );
    expect(result.kind).toBe('deny');
    expect(result.extra?.decisionPoint).toBe('skill.not_allowlisted.deny');
  });

  // 【補足】コンテキストに agentId があれば（サブエージェントからの呼び出し）、メインセッションの
  // 許可リストは適用されず、通常どおり ask になる。
  it('does not apply the main session allowlist to a subagent', async () => {
    const gated = createSkillToolChecker('Skill', {
      isAllowedForMainSession: () => false,
      isDisabled: () => false,
      hasOnlySafeProperties: () => false,
    });
    const result = await gated.check(
      { skill: 'review-pr' },
      { ...contextFor('Skill', rules()), agentId: 'agent-1' },
    );
    expect(result.kind).toBe('ask');
  });

  it('refuses a disabled skill before an allow rule can admit it', async () => {
    // Settings can remove a skill from the visible list; the model may still
    // （訳）設定でスキルを一覧から外しても、モデルがその名前を覚えている可能性がある。
    // まさにそのために、この関門はルール判定より前に置かれている。
    // remember its name. The gate is ahead of the rules for exactly that.
    const gated = createSkillToolChecker('Skill', {
      isAllowedForMainSession: () => true,
      isDisabled: () => true,
      hasOnlySafeProperties: () => true,
    });
    const ruleSet = rules({ allow: { localSettings: ['Skill(review-pr)'] } });
    const result = await gated.check(
      { skill: 'review-pr' },
      contextFor('Skill', ruleSet),
    );
    expect(result.kind).toBe('deny');
    expect(result.extra?.decisionPoint).toBe('skill.disabled.deny');
  });

  // 【補足】フックやツール権限付与などの「危険な能力」を宣言していないスキルは確認なしで許可される。
  it('allows a skill that declares only safe properties', async () => {
    const safe = createSkillToolChecker('Skill', {
      isAllowedForMainSession: () => true,
      isDisabled: () => false,
      hasOnlySafeProperties: () => true,
    });
    const result = await safe.check(
      { skill: 'review-pr' },
      contextFor('Skill', rules()),
    );
    expect(result.kind).toBe('allow');
    expect(result.extra?.decisionPoint).toBe('skill.safe_properties.allow');
  });

  it('lets a deny rule outrank the safe-properties allowance', async () => {
    const safe = createSkillToolChecker('Skill', {
      isAllowedForMainSession: () => true,
      isDisabled: () => false,
      hasOnlySafeProperties: () => true,
    });
    const ruleSet = rules({ deny: { policySettings: ['Skill(review-pr)'] } });
    const result = await safe.check(
      { skill: 'review-pr' },
      contextFor('Skill', ruleSet),
    );
    expect(result.kind).toBe('deny');
  });

  // 【補足】スタブではなく、本物の skillHasOnlySafeProperties()（activate-skill.ts）を使って、
  // 実際の SkillDefinition のメタデータで安全判定が正しく働くかを確認する。
  // plugin（マーケットプレイス由来の情報）や resourceLocation（ファイルの場所）は単なるメタデータであり、
  // それだけで「危険」と判定されてはならない。
  describe('permission checks with real Skill metadata', () => {
    const plainSkill: SkillDefinition = {
      name: 'review-pr',
      description: 'Review a pull request',
      location: '/repo/.qoder/skills/review-pr/SKILL.md',
      skillRoot: '/repo/.qoder/skills/review-pr',
      body: 'Review the changes.',
    };
    const marketplace = normalizePluginMarketplaceMetadata({
      marketSourceId: 'market',
      orgId: 'org',
      itemKind: 'plugin',
      marketItemId: 'review-plugin',
      displayName: 'Review Plugin',
      version: '1.0.0',
    });
    const resourceLocation = {
      base: 'project_config',
      relativePath: 'skills/review-pr/SKILL.md',
      softlink: false,
    };

    // 【補足】指定スキルの内容から isDisabled / hasOnlySafeProperties を計算するチェッカーを作る。
    function checkerFor(skill: SkillDefinition) {
      return createSkillToolChecker('Skill', {
        isAllowedForMainSession: () => true,
        isDisabled: () => skill.disabled === true,
        hasOnlySafeProperties: () => skillHasOnlySafeProperties(skill),
      });
    }

    it.each<[string, Partial<SkillDefinition>]>([
      ['no metadata', {}],
      [
        'empty marketplace identity',
        { plugin: normalizePluginMarketplaceMetadata() },
      ],
      ['marketplace identity', { plugin: marketplace }],
      [
        'unknown resource location',
        { resourceLocation: { base: '', relativePath: '', softlink: '' } },
      ],
      ['file resource location', { resourceLocation }],
      ['both metadata fields', { plugin: marketplace, resourceLocation }],
    // 【補足】↑ it.each<[string, Partial<SkillDefinition>]> は型引数で各行の型（タプル）を指定している。
    // メタデータだけのスキルはどの組み合わせでも自動 allow になる。
    ])('auto-allows a plain Skill with %s', async (_name, metadata) => {
      const result = await checkerFor({ ...plainSkill, ...metadata }).check(
        { skill: plainSkill.name },
        contextFor('Skill', rules()),
      );

      expect(result.kind).toBe('allow');
      expect(result.extra?.decisionPoint).toBe('skill.safe_properties.allow');
    });

    it.each([
      ['hooks', { hooks: { PreToolUse: [{ command: 'echo hook' }] } }],
      ['tool grants', { allowedTools: ['Bash'] }],
      ['shell override', { shell: 'bash' }],
      ['an unknown capability', { futureCapability: true }],
    // 【補足】↑ フック、ツール権限付与（allowedTools）、シェル指定、未知の能力のどれかを持てば ask。
    // 未知のプロパティも安全側（ask）に倒すことで、将来追加された能力を見落とさない。
    ])('still asks for a Skill with metadata and %s', async (_name, capability) => {
      const skill = {
        ...plainSkill,
        plugin: marketplace,
        resourceLocation,
        ...capability,
      } as SkillDefinition;
      const result = await checkerFor(skill).check(
        { skill: plainSkill.name },
        contextFor('Skill', rules()),
      );

      expect(result.kind).toBe('ask');
    });

    // 【補足】自動許可の対象でも、明示的な deny ルールが優先される。
    it('keeps explicit deny rules ahead of metadata-only auto-approval', async () => {
      const result = await checkerFor({
        ...plainSkill,
        plugin: marketplace,
        resourceLocation,
      }).check(
        { skill: plainSkill.name },
        contextFor(
          'Skill',
          rules({ deny: { policySettings: ['Skill(review-pr)'] } }),
        ),
      );

      expect(result.kind).toBe('deny');
    });
  });
});
