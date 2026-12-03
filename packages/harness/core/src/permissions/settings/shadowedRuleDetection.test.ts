/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import {
  isSharedSettingSource,
  permissionRuleSourceDisplayString,
  getAllowRules,
  getDenyRules,
  getAskRules,
  detectUnreachableRules,
} from './shadowedRuleDetection.js';
import type { PermissionRules } from '../manager/decision/index.js';

// 【補足】このファイルの役割: shadowedRuleDetection.ts の単体テスト。
// 「書いても決して効かない allow ルール」（到達不能ルール）の検出と、その周辺ヘルパー
// （ソースの共有判定・表示名・ルール抽出）を検証する。
// 例: deny に "Bash"（Bash 全体）があると、allow の "Bash(git:*)" は deny が先に評価されるため永遠に使われない。
// 本番では /permissions 画面（packages/harness/cli/src/ui/components/permissions/AddPermissionRules.tsx）で
// ユーザーに警告を出すのに使われる。
// PermissionRules の形: { allow: { <ソース名>: ['ルール文字列', ...] }, deny: {...}, ask: {...} }

/** A rule set with only the buckets a case cares about filled in. （各テストケースが関心を持つ区分（allow/deny/ask）だけを埋めたルール集合を作る） */
// 【補足】Partial<T> は T の全プロパティを省略可能にする型。スプレッド構文 `...overrides` で既定値を上書きする。
function makeRules(overrides: Partial<PermissionRules> = {}): PermissionRules {
  return { allow: {}, deny: {}, ask: {}, ...overrides };
}

describe('shadowedRuleDetection', () => {
  // ========================================================================
  // Source Classification
  // ========================================================================
  // ソースの分類
  // 【補足】ルールの出所が「チームで共有される設定」（プロジェクト設定・管理者ポリシー・コマンド）か、
  // 「個人の設定」（ユーザー設定・ローカル設定・セッション・CLI 引数）かを判定する。修正案の文言などに影響する。

  describe('isSharedSettingSource', () => {
    it('should return true for projectSettings', () => {
      expect(isSharedSettingSource('projectSettings')).toBe(true);
    });

    it('should return true for policySettings', () => {
      expect(isSharedSettingSource('policySettings')).toBe(true);
    });

    it('should return true for command', () => {
      expect(isSharedSettingSource('command')).toBe(true);
    });

    it('should return false for userSettings', () => {
      expect(isSharedSettingSource('userSettings')).toBe(false);
    });

    it('should return false for localSettings', () => {
      expect(isSharedSettingSource('localSettings')).toBe(false);
    });

    it('should return false for session', () => {
      expect(isSharedSettingSource('session')).toBe(false);
    });

    it('should return false for cliArg', () => {
      expect(isSharedSettingSource('cliArg')).toBe(false);
    });
  });

  // ========================================================================
  // Source Display
  // ========================================================================
  // ソースの表示名
  // 【補足】UI に表示する人間向けの名前（'userSettings' → 'user settings' など）を確認する。

  describe('permissionRuleSourceDisplayString', () => {
    it('should return readable names', () => {
      expect(permissionRuleSourceDisplayString('userSettings')).toBe(
        'user settings',
      );
      expect(permissionRuleSourceDisplayString('projectSettings')).toBe(
        'project settings',
      );
      expect(permissionRuleSourceDisplayString('localSettings')).toBe(
        'local settings',
      );
      expect(permissionRuleSourceDisplayString('cliArg')).toBe('CLI argument');
      expect(permissionRuleSourceDisplayString('session')).toBe('session');
    });
  });

  // ========================================================================
  // Rule Extraction
  // ========================================================================
  // ルールの抽出
  // 【補足】ソース別のマップから、ルール文字列（例: 'Bash(git:*)'）をパースして
  // { source, ruleBehavior, ruleValue: { toolName: 'Bash', ruleContent: 'git:*' } } の平坦な配列に変換する処理。

  describe('getAllowRules', () => {
    it('should extract allow rules from context', () => {
      const ctx = makeRules({
        allow: {
          localSettings: [
            'Bash(git:*)',
            'Bash(npm install)',
          ],
        },
      });
      const rules = getAllowRules(ctx);
      expect(rules).toHaveLength(2);
      expect(rules[0].source).toBe('localSettings');
      expect(rules[0].ruleBehavior).toBe('allow');
      expect(rules[0].ruleValue.toolName).toBe('Bash');
      expect(rules[0].ruleValue.ruleContent).toBe('git:*');
    });

    it('should return empty array when no allow rules', () => {
      const ctx = makeRules();
      expect(getAllowRules(ctx)).toEqual([]);
    });

    it('should merge rules from multiple sources', () => {
      const ctx = makeRules({
        allow: {
          userSettings: ['Bash(git:*)'],
          localSettings: ['Bash(npm install)'],
        },
      });
      const rules = getAllowRules(ctx);
      expect(rules).toHaveLength(2);
      expect(rules.map((r) => r.source)).toContain('userSettings');
      expect(rules.map((r) => r.source)).toContain('localSettings');
    });
  });

  describe('getDenyRules', () => {
    it('should extract deny rules from context', () => {
      const ctx = makeRules({
        deny: {
          projectSettings: ['Bash'],
        },
      });
      const rules = getDenyRules(ctx);
      expect(rules).toHaveLength(1);
      expect(rules[0].ruleBehavior).toBe('deny');
      expect(rules[0].ruleValue.toolName).toBe('Bash');
    });
  });

  describe('getAskRules', () => {
    it('should extract ask rules from context', () => {
      const ctx = makeRules({
        ask: {
          userSettings: ['Bash'],
        },
      });
      const rules = getAskRules(ctx);
      expect(rules).toHaveLength(1);
      expect(rules[0].ruleBehavior).toBe('ask');
    });
  });

  // ========================================================================
  // detectUnreachableRules
  // ========================================================================
  // 到達不能ルールの検出
  // 【補足】検出対象は「ツール全体の deny/ask」×「内容指定付きの allow」の組み合わせ。
  // shadowType は覆い隠している側の種類、shadowedBy はその原因となったルール、fix は修正案の文言。

  describe('detectUnreachableRules', () => {

    it('should return empty array when no rules conflict', () => {
      const ctx = makeRules({
        allow: {
          localSettings: ['Bash(git:*)'],
        },
      });
      const result = detectUnreachableRules(ctx);
      expect(result).toEqual([]);
    });

    it('should detect allow rule shadowed by tool-wide deny', () => {
      const ctx = makeRules({
        allow: {
          localSettings: ['Bash(git:*)'],
        },
        deny: {
          projectSettings: ['Bash'],
        },
      });
      const result = detectUnreachableRules(ctx);
      expect(result).toHaveLength(1);
      expect(result[0].shadowType).toBe('deny');
      expect(result[0].rule.ruleValue.ruleContent).toBe('git:*');
      expect(result[0].shadowedBy.source).toBe('projectSettings');
    });

    it('should detect allow rule shadowed by tool-wide ask', () => {
      const ctx = makeRules({
        allow: {
          localSettings: ['Bash(npm install)'],
        },
        ask: {
          projectSettings: ['Bash'],
        },
      });
      const result = detectUnreachableRules(ctx);
      expect(result).toHaveLength(1);
      expect(result[0].shadowType).toBe('ask');
    });

    // 【補足】deny と ask の両方が覆い隠す場合は、より強い deny を原因として 1 件だけ報告すること。
    it('should prefer deny over ask when both shadow', () => {
      const ctx = makeRules({
        allow: {
          localSettings: ['Bash(git:*)'],
        },
        deny: {
          projectSettings: ['Bash'],
        },
        ask: {
          userSettings: ['Bash'],
        },
      });
      const result = detectUnreachableRules(ctx);
      expect(result).toHaveLength(1);
      expect(result[0].shadowType).toBe('deny');
    });

    // 【補足】内容指定のない allow（'Bash' 全体）は検出対象外。ツール全体同士の衝突は別の問題として扱う。
    it('should not flag tool-wide allow rules (no content)', () => {
      const ctx = makeRules({
        allow: {
          localSettings: ['Bash'],
        },
        deny: {
          projectSettings: ['Bash'],
        },
      });
      const result = detectUnreachableRules(ctx);
      expect(result).toHaveLength(0);
    });

    it('should not flag when deny is for different tool', () => {
      const ctx = makeRules({
        allow: {
          localSettings: ['Bash(git:*)'],
        },
        deny: {
          projectSettings: ['Edit'],
        },
      });
      const result = detectUnreachableRules(ctx);
      expect(result).toHaveLength(0);
    });

    // 【補足】ask ルールの出所が個人設定でも共有設定でも、同様に検出されること。
    it('should flag shell ask rules from personal settings', () => {
      const ctx = makeRules({
        allow: {
          localSettings: ['Bash(git:*)'],
        },
        ask: {
          userSettings: ['Bash'],
        },
      });
      const result = detectUnreachableRules(ctx);
      expect(result).toHaveLength(1);
    });

    it('should flag shell ask rules from shared settings', () => {
      const ctx = makeRules({
        allow: {
          localSettings: ['Bash(git:*)'],
        },
        ask: {
          projectSettings: ['Bash'],
        },
      });
      const result = detectUnreachableRules(ctx);
      expect(result).toHaveLength(1);
      expect(result[0].shadowType).toBe('ask');
    });

    // 【補足】修正案に、原因のルール種別（deny rule）と出所の表示名（project settings）が含まれること。
    it('should include fix suggestions', () => {
      const ctx = makeRules({
        allow: {
          localSettings: ['Bash(git:*)'],
        },
        deny: {
          projectSettings: ['Bash'],
        },
      });
      const result = detectUnreachableRules(ctx);
      expect(result[0].fix).toContain('deny rule');
      expect(result[0].fix).toContain('project settings');
    });
  });
});
