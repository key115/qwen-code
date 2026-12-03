/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 公开入口。判定执行在会话 manager 的 check 里；这里只保留契约类型与规则工具。
// 公開の入口。判定の実行はセッションの manager の check で行う。ここには契約（インターフェース）の型と
// ルール用ユーティリティだけを置く。
// 【補足】このファイルの役割: permissions/manager/decision 配下の型・関数をまとめて再エクスポートする
// バレルファイル。ask-handler.ts、file-read.ts、agent-tool-constraints.ts など権限まわりの多くのファイルが
// ここから import する。`export type {...}` は型だけの再エクスポートで、実行時には消える。

// 模式词表统一收在这里，宿主、模块、落盘配置三方不会各拼各的。
// モード名の語彙はここに一元化し、ホスト・モジュール・保存される設定の三者がそれぞれ独自に綴らないようにする。
export {
  PERMISSION_MODES,
  PermissionModes,
  normalizePermissionMode,
  isDefaultMode,
  isAcceptEditsMode,
  isAutoMode,
  isDontAskMode,
  isYoloMode,
} from './types/decision.js';

export type {
  AskSettlementKind,
  DecisionKind,
  PermissionBehavior,
  PermissionDecision,
  PermissionMode,
  PermissionRequest,
  PermissionRule,
  PermissionRules,
  PermissionRulesBySource,
  PermissionRulesBySourceForTool,
  PermissionRuleSource,
  PermissionRuleValue,
  PreToolUseHookVerdict,
  RulesForTool,
  StageKind,
  ToolCheckResult,
} from './types/decision.js';

export type {
  AskHandleContext,
  AskHandleResult,
  AskHandler,
  PermissionOptions,
  CheckPermissionOptions,
} from './types/options.js';

export type {
  ToolCheckContext,
  AutoClassifierView,
  ToolPermissionChecker,
} from './types/tool-check.js';

// 规则字符串工具：纯数据变换，无 I/O、不感知工具形状。
// ルール文字列のユーティリティ: 純粋なデータ変換で、I/O もなく、ツールの入力形状も知らない。
export {
  escapeRuleContent,
  getLegacyToolNames,
  normalizeLegacyToolName,
  permissionRuleValueFromString,
  permissionRuleValueToString,
  unescapeRuleContent,
} from './rules/parser.js';

export {
  MCP_GLOBAL_WILDCARD,
  composeMcpRuleName,
  composeMcpServerWildcard,
  isMcpName,
  mcpToolNameMatchesRule,
  normalizeMcpSegment,
} from './rules/mcp-names.js';

// rulesForToolName 即递给 checker 的 ctx.rulesForTool；
// toolNameMatchesRule 用于自检之外判断规则是否针对某工具。
// rulesForToolName はチェッカーに渡す ctx.rulesForTool そのもの。
// toolNameMatchesRule は、自己チェック以外の場面で、あるルールが特定ツールを対象にしているかを判断するのに使う。
export {
  rulesForToolName,
  toolNameMatchesRule,
} from './rules/matching.js';
