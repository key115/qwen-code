/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 规则集上的工具名匹配。只按工具名筛选；ruleContent 是否命中调用输入
// 由宿主自检判断（本包不知道工具输入的形状）。
// ルール集合に対するツール名のマッチング。ツール名だけで絞り込む。ruleContent（括弧内の内容）が
// 呼び出しの入力に一致するかは、ホスト側の各ツールのチェッカーが判断する（このパッケージはツール入力の形を知らない）。
//
// 【補足】このファイルの役割: ルール文字列（例: 'Bash(git *)', 'Read', 'mcp__github__*'）の集合から、
// 特定ツールに関係するルールだけを取り出し、「ツール単位（引数なし）」と「詳細（引数あり）」に分類する。
// manager/tool-check.ts がチェッカーに渡す ctx.rulesForTool を作るのに使う。

import type {
  PermissionBehavior,
  PermissionRule,
  PermissionRuleSource,
  PermissionRules,
  PermissionRulesBySourceForTool,
  RulesForTool,
} from '../types/decision.js';
import { permissionRuleValueFromString } from './parser.js';
import { isMcpName, mcpToolNameMatchesRule } from './mcp-names.js';

// 【補足】指定した behavior（allow/deny/ask）のルール文字列を、出所（source）ごとに走査して
// PermissionRule オブジェクト（出所・挙動・パース済みの値）の配列に変換する。
function collectRules(
  rules: PermissionRules,
  behavior: PermissionBehavior,
  aliases: Record<string, string> = {},
): PermissionRule[] {
  let bucket;
  if (behavior === 'allow') {
    bucket = rules.allow;
  } else if (behavior === 'deny') {
    bucket = rules.deny;
  } else {
    bucket = rules.ask;
  }

  const result: PermissionRule[] = [];
  const sources = Object.keys(bucket);
  for (const source of sources) {
    const ruleSource = source as PermissionRuleSource;
    const ruleStrings = bucket[ruleSource];
    if (!ruleStrings) continue;
    for (const ruleString of ruleStrings) {
      result.push({
        source: ruleSource,
        ruleBehavior: behavior,
        ruleValue: permissionRuleValueFromString(ruleString, aliases),
      });
    }
  }
  return result;
}


// 精确相等、裸通配 *，任一侧是 MCP 名字则走 MCP 通配约定。
// 完全一致、または素のワイルドカード * なら一致。どちらかが MCP 名ならば MCP のワイルドカード規約で判定する。
export function toolNameMatchesRule(
  toolName: string,
  ruleToolName: string,
): boolean {
  if (toolName === ruleToolName) return true;
  if (ruleToolName === '*') return true;
  if (isMcpName(toolName) || isMcpName(ruleToolName)) {
    return mcpToolNameMatchesRule(toolName, ruleToolName);
  }
  return false;
}

// 取某工具名下的规则，按粒度×行为×来源索引；只出现确有规则的来源。
// あるツール名に該当するルールを取り出し、粒度 × 挙動 × 出所 で索引付けする。実際にルールがある出所だけが現れる。
// 【補足】戻り値の形の例（toolName='Bash'）:
//   toolLevel.deny.user = [Bash]                   ← 'Bash'（Bash 全体を禁止）
//   toolDetailLevel.allow.project = [Bash(git *)]  ← 'Bash(git *)'（特定コマンドだけ許可）
export function rulesForToolName(
  rules: PermissionRules,
  toolName: string,
  aliases: Record<string, string> = {},
): RulesForTool {
  const toolLevel: RulesForTool['toolLevel'] = { allow: {}, deny: {}, ask: {} };
  const toolDetailLevel: RulesForTool['toolDetailLevel'] = {
    allow: {},
    deny: {},
    ask: {},
  };

  const behaviors: PermissionBehavior[] = ['allow', 'deny', 'ask'];
  for (const behavior of behaviors) {
    // 本行为下、按来源分组的两个粒度桶。
    // この挙動について、出所ごとにまとめた 2 つの粒度のバケツ。
    const perSourceLevel: PermissionRulesBySourceForTool = {};
    const perSourceDetail: PermissionRulesBySourceForTool = {};

    const allRules = collectRules(rules, behavior, aliases);
    for (const rule of allRules) {
      if (!toolNameMatchesRule(toolName, rule.ruleValue.toolName)) continue;
      // 无 ruleContent 归工具级，有则归明细级。
      // ruleContent がなければツール単位、あれば詳細レベルに振り分ける。
      const target =
        rule.ruleValue.ruleContent === undefined
          ? perSourceLevel
          : perSourceDetail;
      const existing = target[rule.source] as PermissionRule[] | undefined;
      if (existing) {
        existing.push(rule);
      } else {
        target[rule.source] = [rule];
      }
    }

    toolLevel[behavior] = perSourceLevel;
    toolDetailLevel[behavior] = perSourceDetail;
  }

  return { toolLevel, toolDetailLevel };
}
