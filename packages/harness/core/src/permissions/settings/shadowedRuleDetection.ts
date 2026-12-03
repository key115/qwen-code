/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  PermissionRule,
  PermissionRuleSource,
  PermissionRules,
} from '../manager/decision/index.js';
import { permissionRuleValueFromString } from '../manager/decision/index.js';

// 【補足】このファイルの役割: 「書いても決して効かない allow ルール」（到達不能ルール、
// unreachable rule）を検出し、理由と修正案を返す。
// 例: deny に "Bash"（ツール全体）、allow に "Bash(ls:*)" があると、deny が先に評価されるので
// allow は永遠に使われない。ユーザーは「許可したはずなのに動かない」と混乱するため警告する。
// 呼び出し元: packages/harness/cli/src/ui/components/permissions/AddPermissionRules.tsx
// （/permissions 画面でルールを追加するときの警告表示）。
// 現状の検出対象は「ツール全体の deny/ask」×「内容指定付きの allow」の組み合わせだけ。

// ============================================================================
// Constants
// ============================================================================
// 定数（ルールのソース一覧）

/**
 * All permission rule sources in evaluation order.
 * Used to flatten rules from the context maps.
 *
 * 日本語
 * 評価順に並べた、すべての権限ルールのソース。コンテキストのマップからルールを平坦化するのに使う。
 */
const PERMISSION_RULE_SOURCES: readonly PermissionRuleSource[] = [
  'userSettings',
  'projectSettings',
  'localSettings',
  'flagSettings',
  'policySettings',
  'cliArg',
  'command',
  'session',
] as const;

// ============================================================================
// Types
// ============================================================================
// 型定義

/**
 * Type of shadowing that makes a rule unreachable.
 * - 'deny': rule is completely blocked by a deny rule (severe)
 * - 'ask': rule is shadowed by an ask rule (user will always be prompted)
 *
 * 日本語
 * ルールを到達不能にしている「覆い隠し（shadowing）」の種類。
 * - 'deny': deny ルールで完全にブロックされる（深刻）
 * - 'ask': ask ルールに覆い隠される（ユーザーには常に確認が出る）
 */
export type ShadowType = 'ask' | 'deny';

/**
 * Represents an unreachable permission rule with explanation.
 *
 * 日本語
 * 到達不能な権限ルールとその説明を表す。
 */
export type UnreachableRule = {
  /** The rule that is unreachable （到達不能なルール） */
  rule: PermissionRule;
  /** Human-readable explanation of why it's unreachable （なぜ到達不能かの人間向け説明） */
  reason: string;
  /** The rule that shadows it （それを覆い隠しているルール） */
  shadowedBy: PermissionRule;
  /** Whether it's blocked by deny or ask （deny と ask のどちらでブロックされているか） */
  shadowType: ShadowType;
  /** Suggestion for fixing the configuration （設定の修正案） */
  fix: string;
};

/**
 * Result of checking if a rule is shadowed.
 * Uses discriminated union for type safety.
 *
 * 日本語
 * ルールが覆い隠されているかのチェック結果。型安全のため判別共用体（discriminated union）を使う。
 * 【補足】`if (result.shadowed)` の分岐内では shadowedBy / shadowType に安全にアクセスできる
 * （コンパイラが shadowed: true 側の型に絞り込むため）。
 */
type ShadowResult =
  | { shadowed: false }
  | { shadowed: true; shadowedBy: PermissionRule; shadowType: ShadowType };

// ============================================================================
// Source Display & Classification
// ============================================================================
// ソースの表示名と分類

/**
 * Display strings for permission rule sources.
 *
 * 日本語
 * 権限ルールの各ソースの表示用文字列。
 */
const SOURCE_DISPLAY_NAMES: Record<PermissionRuleSource, string> = {
  userSettings: 'user settings',
  projectSettings: 'project settings',
  localSettings: 'local settings',
  flagSettings: 'flag settings',
  policySettings: 'policy settings',
  cliArg: 'CLI argument',
  command: 'command',
  session: 'session',
};

/**
 * Get a human-readable display string for a permission rule source.
 *
 * 日本語
 * 権限ルールのソースを人間向けの表示文字列にして返す（未知のソースはそのまま返す）。
 */
export function permissionRuleSourceDisplayString(
  source: PermissionRuleSource,
): string {
  return SOURCE_DISPLAY_NAMES[source] ?? source;
}

/**
 * Whether a rule source is shared with other users: project settings (git),
 * policy settings (enterprise), and command frontmatter. User, local, flag,
 * CLI-arg and session sources are personal.
 *
 * 日本語
 * そのルールのソースが他のユーザーと共有されるものかどうか: プロジェクト設定（git で共有）、
 * ポリシー設定（企業）、コマンドの frontmatter は共有。ユーザー・ローカル・フラグ・CLI 引数・
 * セッションは個人のもの。
 */
export function isSharedSettingSource(source: PermissionRuleSource): boolean {
  return (
    source === 'projectSettings' ||
    source === 'policySettings' ||
    source === 'command'
  );
}

// ============================================================================
// Rule Extraction from Context
// ============================================================================
// コンテキストからのルール抽出

/**
 * Extract all allow rules from the rule set, tagged with source.
 *
 * 日本語
 * ルール集合からすべての allow ルールを、ソース情報付きで取り出す。
 * 【補足】PermissionRules（{ allow: { userSettings: ["Bash(ls)"] } } のような索引形）を、
 * permissionsLoader.ts の rulesToPermissionRules() とは逆向きにフラットな配列へ戻す。
 */
export function getAllowRules(
  rules: PermissionRules,
): PermissionRule[] {
  return PERMISSION_RULE_SOURCES.flatMap((source) =>
    (rules.allow[source] || []).map(
      (ruleString): PermissionRule => ({
        source,
        ruleBehavior: 'allow',
        ruleValue: permissionRuleValueFromString(ruleString),
      }),
    ),
  );
}

/**
 * Extract all deny rules from the rule set, tagged with source.
 *
 * 日本語
 * ルール集合からすべての deny ルールを、ソース情報付きで取り出す。
 */
export function getDenyRules(rules: PermissionRules): PermissionRule[] {
  return PERMISSION_RULE_SOURCES.flatMap((source) =>
    (rules.deny[source] || []).map(
      (ruleString): PermissionRule => ({
        source,
        ruleBehavior: 'deny',
        ruleValue: permissionRuleValueFromString(ruleString),
      }),
    ),
  );
}

/**
 * Extract all ask rules from the rule set, tagged with source.
 *
 * 日本語
 * ルール集合からすべての ask ルールを、ソース情報付きで取り出す。
 */
export function getAskRules(rules: PermissionRules): PermissionRule[] {
  return PERMISSION_RULE_SOURCES.flatMap((source) =>
    (rules.ask[source] || []).map(
      (ruleString): PermissionRule => ({
        source,
        ruleBehavior: 'ask',
        ruleValue: permissionRuleValueFromString(ruleString),
      }),
    ),
  );
}

// ============================================================================
// Shadow Detection Helpers
// ============================================================================
// 覆い隠し検出のヘルパー

/**
 * Format a rule source for display in warning messages.
 *
 * 日本語
 * 警告メッセージに表示するためにルールのソースを整形する。
 */
function formatSource(source: PermissionRuleSource): string {
  return permissionRuleSourceDisplayString(source);
}

/**
 * Generate a fix suggestion based on the shadow type.
 *
 * 日本語
 * 覆い隠しの種類に応じた修正案の文言を生成する（「deny/ask ルールを消すか、個別の allow ルールを消す」）。
 */
function generateFixSuggestion(
  shadowType: ShadowType,
  shadowingRule: PermissionRule,
  shadowedRule: PermissionRule,
): string {
  const shadowingSource = formatSource(shadowingRule.source);
  const shadowedSource = formatSource(shadowedRule.source);
  const toolName = shadowingRule.ruleValue.toolName;

  if (shadowType === 'deny') {
    return `Remove the "${toolName}" deny rule from ${shadowingSource}, or remove the specific allow rule from ${shadowedSource}`;
  }
  return `Remove the "${toolName}" ask rule from ${shadowingSource}, or remove the specific allow rule from ${shadowedSource}`;
}

/**
 * Check if a specific allow rule is shadowed (unreachable) by an ask rule.
 *
 * An allow rule is unreachable when:
 * 1. There's a tool-wide ask rule (e.g., "Bash" in ask list)
 * 2. And a specific allow rule (e.g., "Bash(ls:*)" in allow list)
 *
 * The ask rule takes precedence, making the specific allow rule unreachable
 * because the user will always be prompted first.
 *
 * 日本語
 * 個別の allow ルールが ask ルールによって覆い隠されて（到達不能になって）いるかを調べる。
 *
 * allow ルールが到達不能になるのは次の場合:
 * 1. ツール全体に対する ask ルールがある（例: ask リストに "Bash"）
 * 2. かつ、内容指定付きの allow ルールがある（例: allow リストに "Bash(ls:*)"）
 *
 * ask ルールが優先されるため、ユーザーには常に先に確認が出て、個別の allow ルールには到達しない。
 */
function isAllowRuleShadowedByAskRule(
  allowRule: PermissionRule,
  askRules: PermissionRule[],
): ShadowResult {
  const { toolName, ruleContent } = allowRule.ruleValue;

  // Only check allow rules that have specific content (e.g., "Shell(ls:*)")
  // Tool-wide allow rules cannot be shadowed by ask rules
  // 内容指定付き（例: "Shell(ls:*)"）の allow ルールだけを調べる。ツール全体の allow ルールは ask ルールに覆い隠されない。
  if (ruleContent === undefined) {
    return { shadowed: false };
  }

  // Find any tool-wide ask rule for the same tool
  // 同じツールに対するツール全体の ask ルールを探す
  const shadowingAskRule = askRules.find(
    (askRule) =>
      askRule.ruleValue.toolName === toolName &&
      askRule.ruleValue.ruleContent === undefined,
  );

  if (!shadowingAskRule) {
    return { shadowed: false };
  }

  return { shadowed: true, shadowedBy: shadowingAskRule, shadowType: 'ask' };
}

/**
 * Check if an allow rule is shadowed (completely blocked) by a deny rule.
 *
 * An allow rule is unreachable when:
 * 1. There's a tool-wide deny rule (e.g., "Bash" in deny list)
 * 2. And a specific allow rule (e.g., "Bash(ls:*)" in allow list)
 *
 * Deny rules are checked first in the permission evaluation order,
 * so the allow rule will never be reached — the tool is always denied.
 *
 * 日本語
 * allow ルールが deny ルールによって覆い隠されて（完全にブロックされて）いるかを調べる。
 *
 * allow ルールが到達不能になるのは次の場合:
 * 1. ツール全体に対する deny ルールがある（例: deny リストに "Bash"）
 * 2. かつ、内容指定付きの allow ルールがある（例: allow リストに "Bash(ls:*)"）
 *
 * 権限の評価順では deny ルールが最初に調べられるので、allow ルールには決して到達せず、
 * そのツールは常に拒否される。
 */
function isAllowRuleShadowedByDenyRule(
  allowRule: PermissionRule,
  denyRules: PermissionRule[],
): ShadowResult {
  const { toolName, ruleContent } = allowRule.ruleValue;

  // Only check allow rules that have specific content
  // Tool-wide allow rules conflict with tool-wide deny rules but are not "shadowed"
  // 内容指定付きの allow ルールだけを調べる。ツール全体の allow と deny は「衝突」しているが、「覆い隠し」とは扱わない。
  if (ruleContent === undefined) {
    return { shadowed: false };
  }

  // Find any tool-wide deny rule for the same tool
  // 同じツールに対するツール全体の deny ルールを探す
  const shadowingDenyRule = denyRules.find(
    (denyRule) =>
      denyRule.ruleValue.toolName === toolName &&
      denyRule.ruleValue.ruleContent === undefined,
  );

  if (!shadowingDenyRule) {
    return { shadowed: false };
  }

  return { shadowed: true, shadowedBy: shadowingDenyRule, shadowType: 'deny' };
}

// ============================================================================
// Main Detection
// ============================================================================
// 検出のメイン処理

/**
 * Detect all unreachable permission rules in the given rule set.
 *
 * Currently detects:
 * - Allow rules shadowed by tool-wide deny rules (more severe — completely blocked)
 * - Allow rules shadowed by tool-wide ask rules (will always prompt)
 *
 * 日本語
 * 与えられたルール集合から、到達不能な権限ルールをすべて検出する。
 *
 * 現在検出するもの:
 * - ツール全体の deny ルールに覆い隠された allow ルール（より深刻 — 完全にブロック）
 * - ツール全体の ask ルールに覆い隠された allow ルール（常に確認が出る）
 *
 * 【補足】ソースをまたいで判定する点に注意（例: ユーザー設定の deny がプロジェクト設定の allow を覆い隠す）。
 *
 * @returns Array of unreachable rules with explanations and fix suggestions （到達不能ルールの配列。説明と修正案付き）
 */
export function detectUnreachableRules(
  rules: PermissionRules,
): UnreachableRule[] {
  const unreachable: UnreachableRule[] = [];

  const allowRules = getAllowRules(rules);
  const askRules = getAskRules(rules);
  const denyRules = getDenyRules(rules);

  // Check each allow rule for shadowing
  // 各 allow ルールについて覆い隠しを調べる
  for (const allowRule of allowRules) {
    // Check deny shadowing first (more severe)
    // より深刻な deny による覆い隠しを先に調べる
    const denyResult = isAllowRuleShadowedByDenyRule(allowRule, denyRules);
    if (denyResult.shadowed) {
      const shadowSource = formatSource(denyResult.shadowedBy.source);
      unreachable.push({
        rule: allowRule,
        reason: `Blocked by "${denyResult.shadowedBy.ruleValue.toolName}" deny rule (from ${shadowSource})`,
        shadowedBy: denyResult.shadowedBy,
        shadowType: 'deny',
        fix: generateFixSuggestion('deny', denyResult.shadowedBy, allowRule),
      });
      continue; // Don't also report ask-shadowing if deny-shadowed （deny で覆い隠されていれば ask の方は重ねて報告しない）
    }

    // Check ask shadowing
    // ask による覆い隠しを調べる
    const askResult = isAllowRuleShadowedByAskRule(
      allowRule,
      askRules,
    );
    if (askResult.shadowed) {
      const shadowSource = formatSource(askResult.shadowedBy.source);
      unreachable.push({
        rule: allowRule,
        reason: `Shadowed by "${askResult.shadowedBy.ruleValue.toolName}" ask rule (from ${shadowSource})`,
        shadowedBy: askResult.shadowedBy,
        shadowType: 'ask',
        fix: generateFixSuggestion('ask', askResult.shadowedBy, allowRule),
      });
    }
  }

  return unreachable;
}
