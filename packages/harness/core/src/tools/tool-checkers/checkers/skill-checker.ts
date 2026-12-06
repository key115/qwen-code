/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Permission check for activating a skill.
 *
 * A skill can carry instructions, hooks and tool grants, so the default is to
 * ask — the prompt offers to remember this skill by name.
 *
 * 日本語
 * スキル有効化の権限チェック。
 *
 * スキルは指示文・フック・ツール付与を持ち得るので、既定は ask。プロンプトではこのスキルを
 * 名前で記憶する選択肢を提案する。
 */

import type { ToolCheckContext } from '../../../permissions/manager/decision/index.js';
import { suggestAllow, type ToolPermissionReason } from '../checker-reasons.js';
import {
  checkContentRules,
  type HostToolChecker,
  type ToolPermissionResult,
} from '../rule-precedence.js';
import {
  skillRuleMatches,
  stringField,
  type SkillCheckerDeps,
} from '../content-checkers.js';

// 【補足】このファイルの役割: Skill ツールのチェッカーを作る。checker-registry.ts で登録され、
// スキルレジストリへの問い合わせは SkillCheckerDeps（content-checkers.ts）経由で注入される。
// 判定手順:
// 1. スキル名がなければ deny
// 2. 先頭の `/` を除いて正規化
// 3. 設定で無効化されたスキルなら deny（ルールや承認より先）
// 4. メインセッションで許可リスト外なら deny（サブエージェントは対象外）
// 5. `Skill(...)` のコンテンツルールに一致すればその結果
// 6. フックやツール付与を持たない「安全な」スキルなら allow
// 7. それ以外は ask（「このスキルを常に許可」の提案付き）

/**
 * Activating a skill. A skill can carry instructions, hooks and tool grants,
 * so the default is to ask — the prompt offers to remember this skill by name.
 *
 * 日本語
 * スキルの有効化。スキルは指示文・フック・ツール付与を持ち得るので、既定は ask。
 * プロンプトではこのスキルを名前で記憶する選択肢を提案する。
 */
export function createSkillToolChecker(
  toolName: string,
  deps: SkillCheckerDeps,
): HostToolChecker {
  return {
    check(
      input: Record<string, unknown>,
      ctx: ToolCheckContext<ToolPermissionReason>,
    ): ToolPermissionResult {
      const raw = stringField(input, 'skill') ?? stringField(input, 'name');
      if (!raw) {
        return {
          kind: 'deny',
          extra: {
            decisionPoint: 'skill.no_name.deny',
            denialReason: {
              message: 'No skill name was provided, so it cannot be checked.',
              attribution: {
                type: 'other',
                reason: 'skill call without a name',
              },
              denialKind: 'permission-rule',
              decisionPoint: 'skill.no_name.deny',
            },
          },
        };
      }
      // Users write both `review` and `/review`.
      // ユーザーは `review` とも `/review` とも書くので、先頭の `/` を取り除いてそろえる。
      const trimmed = raw.trim();
      const skillName = trimmed.startsWith('/') ? trimmed.slice(1) : trimmed;

      // Settings can disable a skill; the model may still remember its name.
      // Refuse before the allowlist, rules, or any approval can admit it.
      // 設定でスキルを無効化できるが、モデルはその名前を覚えていることがある。
      // 許可リスト・ルール・承認のどれかが通してしまう前に拒否する。
      if (deps.isDisabled(skillName, ctx)) {
        const message = `Skill "${skillName}" is unavailable.`;
        return {
          kind: 'deny',
          extra: {
            decisionPoint: 'skill.disabled.deny',
            denialReason: {
              message,
              attribution: { type: 'other', reason: message },
              denialKind: 'permission-rule',
              decisionPoint: 'skill.disabled.deny',
            },
          },
        };
      }

      // The main session's allowlist is a hard gate: a skill outside it is not
      // approvable, so it is refused before any rule can allow it. Subagents run
      // with their own skill set and are not subject to it.
      // メインセッションの許可リストは絶対的な関門: リスト外のスキルは承認の対象にすらならないので、
      // どのルールが許可するよりも先に拒否する。サブエージェントは自分専用のスキル集合で動くので
      // この制限を受けない。
      // 【補足】ctx.agentId が undefined ならメインセッション、値があればサブエージェントからの呼び出し。
      const isMainSession = ctx.agentId === undefined;
      if (isMainSession && !deps.isAllowedForMainSession(skillName, ctx)) {
        const message = `Skill "${skillName}" is not in this session's skills allowlist`;
        return {
          kind: 'deny',
          extra: {
            decisionPoint: 'skill.not_allowlisted.deny',
            denialReason: {
              message,
              attribution: { type: 'other', reason: message },
              denialKind: 'permission-rule',
              decisionPoint: 'skill.not_allowlisted.deny',
            },
          },
        };
      }

      const byContentRule = checkContentRules(
        toolName,
        ctx,
        (content) => skillRuleMatches(content, skillName),
        {
          deny: 'skill.rule.deny',
          ask: 'skill.rule.ask',
          allow: 'skill.rule.allow',
        },
      );
      if (byContentRule) {
        return byContentRule;
      }

      if (deps.hasOnlySafeProperties(skillName, ctx)) {
        return {
          kind: 'allow',
          extra: { decisionPoint: 'skill.safe_properties.allow' },
        };
      }

      return {
        kind: 'ask',
        reason: {
          message: `Activate skill ${skillName}?`,
          attribution: { type: 'other', reason: 'no rule covers this skill' },
          decisionPoint: 'skill.no_rule.ask',
        },
        suggestions: [suggestAllow({ toolName, ruleContent: skillName })],
      };
    },
  };
}
