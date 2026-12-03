/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Shared judgement primitives for the content-based tool checkers.
 *
 * The tools whose rules key on one value — which agent, which skill, which
 * workflow, which URL — are the same shape: derive the key from the input,
 * then match rule contents against it. That derivation and matching live here;
 * each tool assembles its own check flow in its own file under `checkers/`.
 * The matching is the tool's own business: `Skill(review:*)` covering
 * `review-pr` is a skill convention, and a URL matching a bare hostname is a
 * WebFetch one.
 *
 * 日本語
 * 内容ベースのツールチェッカーが共有する判定用の基本部品。
 *
 * ルールのキーが 1 つの値（どのエージェント、どのスキル、どのワークフロー、どの URL）になる
 * ツールは同じ形をしている: 入力からキーを導き、ルールの中身をそれと照合する。その導出と照合を
 * ここに置き、各ツールは `checkers/` 配下の自分のファイルでチェックの流れを組み立てる。
 * 照合方法はツールごとの事情で決まる: `Skill(review:*)` が `review-pr` を含むのはスキルの慣習、
 * URL が裸のホスト名に一致するのは WebFetch の慣習である。
 */

import type { ToolCheckContext } from '../../permissions/manager/decision/index.js';
import type { ToolPermissionReason } from './checker-reasons.js';

// 【補足】このファイルの役割: checkers/skill-checker.ts・workflow-checker.ts・web-fetch-checker.ts
// などから使われる小さな純粋関数群（入力からキーを取り出す、ルールの中身と照合する）。
// SkillCheckerDeps は Skill チェッカーがスキルレジストリに問い合わせるための依存インターフェースで、
// checker-registry.ts の ToolCheckerRegistryDeps.skill として注入される（依存性注入で、
// チェッカーをスキルのサブシステムから切り離すため）。

/** Extract a non-empty string field from a tool input. （ツール入力から空でない文字列フィールドを取り出す。文字列でない・空文字なら undefined） */
export function stringField(
  input: Record<string, unknown>,
  name: string,
): string | undefined {
  const value = input[name];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/**
 * Whether a skill rule's content covers this skill name. A leading slash is
 * ignored so `Skill(/review)` and `Skill(review)` mean the same, and a trailing
 * `:*` makes the rule a prefix.
 *
 * 日本語
 * スキルルールの中身がこのスキル名を含むか。先頭のスラッシュは無視するので `Skill(/review)` と
 * `Skill(review)` は同じ意味になり、末尾の `:*` はルールを前方一致にする。
 * 例: `review:*` は `review-pr` にも `review` にも一致する（`review` で始まる名前すべて）。
 */
export function skillRuleMatches(
  ruleContent: string,
  skillName: string,
): boolean {
  const normalized = ruleContent.startsWith('/')
    ? ruleContent.slice(1)
    : ruleContent;

  if (normalized === skillName) {
    return true;
  }
  if (normalized.endsWith(':*')) {
    return skillName.startsWith(normalized.slice(0, -2));
  }
  return false;
}

/**
 * What the skill check needs from the skill registry. Supplied at registration
 * so the check itself stays free of the skill subsystem.
 *
 * 日本語
 * Skill チェックがスキルレジストリから必要とするもの。登録時に渡されるので、チェック自体は
 * スキルのサブシステムに依存せずに済む。
 */
export interface SkillCheckerDeps {
  /** Whether this session's allowlist admits the skill at all. （このセッションの許可リストが、そもそもそのスキルを認めているか） */
  isAllowedForMainSession(
    skillName: string,
    ctx: ToolCheckContext<ToolPermissionReason>,
  ): boolean;
  /**
   * Whether settings disabled the skill. A disabled skill is refused before any
   * rule can allow it — the model may remember a name the settings removed.
   *
   * 日本語
   * 設定でそのスキルが無効化されているか。無効なスキルは、どのルールが許可するよりも先に拒否する
   * （設定で消された名前をモデルが覚えていて呼ぶことがあるため）。
   */
  isDisabled(
    skillName: string,
    ctx: ToolCheckContext<ToolPermissionReason>,
  ): boolean;
  /**
   * Whether the skill declares nothing that can act on its own — no hooks, no
   * tool grants. Such a skill is only instructions, so it needs no prompt.
   *
   * 日本語
   * そのスキルが単独で動作し得るものを何も宣言していないか（フックもツール付与もない）。
   * そういうスキルは指示文にすぎないので、プロンプトは不要。
   */
  hasOnlySafeProperties(
    skillName: string,
    ctx: ToolCheckContext<ToolPermissionReason>,
  ): boolean;
}

/** A workflow is identified by its name, or by the script path when unnamed. （ワークフローは名前で識別し、名前がなければスクリプトのパスで識別する） */
export function workflowPermissionContent(
  input: Record<string, unknown>,
): string | undefined {
  return stringField(input, 'name') ?? stringField(input, 'scriptPath');
}

/**
 * The rule keys a URL can match: its hostname, and the hostname with its path.
 * An unparseable URL matches nothing.
 *
 * 日本語
 * URL が一致し得るルールキーの一覧: ホスト名と、ホスト名＋パス。解析できない URL は何にも一致しない。
 * 例: `https://example.com/docs/a` → `['example.com', 'example.com/docs/a']`
 */
export function webFetchRuleCandidates(url: string): string[] {
  try {
    const parsed = new URL(url);
    const candidates = [parsed.hostname];
    if (parsed.pathname && parsed.pathname !== '/') {
      candidates.push(`${parsed.hostname}${parsed.pathname}`);
    }
    return candidates;
  } catch {
    return [];
  }
}
