/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { PermissionModes } from '../permissions/manager/decision/index.js';
import { randomUUID } from 'node:crypto';
import type { Config } from '../config/config.js';
import {
  createConversationMessageAccessors,
  type AgentLoopContext,
} from '../config/agent-loop-context.js';
import { InMemoryToolCallSnapshotStore } from '../tool-executor/tool-call-snapshot.js';
import type { LocalAgentDefinition } from './types.js';
import type { PermissionContext } from '../permissions/manager/types.js';

// 【補足】このファイルの役割: ユーザーが付き添わない「バックグラウンド／フォーク」エージェント用に、
// 権限コンテキスト（PermissionContext）とエージェントループ用コンテキスト（AgentLoopContext）を組み立てる
// 小さなファクトリ関数群。主な呼び出し元:
//   - src/services/autoMemoryExtractionService.ts（記憶抽出のフォーク）
//   - src/services/autoDream/autoDreamService.ts、src/services/skillEvolutionReviewService.ts
//   - src/services/auto-memory-generation/independent-model-incremental-agent.ts
//   - src/tools/activate-skill.ts（resolveSkillForkAgent でスキルを実行するエージェントを決める）
// ここで作る権限設定は「ユーザーに確認ダイアログを出せない」前提（canPrompt: false）である点が重要。

/**
 * The permission context a fork agent runs under.
 *
 * A fork has no user attached, so both shapes say `canPrompt: false`: an ask
 * that reaches the session is refused because there is no channel to present it,
 * and the declared mode is authoritative for that reason.
 *
 *
 * 日本語
 * フォークエージェントが動作する権限コンテキスト。
 *
 * フォークにはユーザーが付いていないため、どちらの形でも `canPrompt: false` とする。
 * セッションに「確認（ask）」が届いても提示する経路がないので拒否される。
 * そのため、宣言されたモードがそのまま最終的な判断基準になる。
 *
 * 【補足】2 パターンの戻り値:
 *   1. allowedTools あり → Default モード + 指定ツールだけをセッションルールで許可（許可リスト方式）。
 *      それ以外のツールは ask 判定になり、確認できないので結果的に拒否される。
 *   2. allowedTools なし → Yolo モード（すべて自動承認）。
 * `Set<string> | string[]` はユニオン型で、どちらの型でも受け取れる（Array.from で配列に正規化）。
 *
 * @param allowedTools When given, the fork stays in Default mode and these tools
 *                     are granted by session rule; anything else asks, and so is
 *                     refused. When absent, the fork runs in Yolo.
 *                     （指定時: フォークは Default モードのままで、これらのツールだけが
 *                     セッションルールで許可される。それ以外は ask になり、結果として拒否される。
 *                     省略時: フォークは Yolo モードで動く。）
 */
export function buildPermissionContext(
  allowedTools?: Set<string> | string[],
): PermissionContext {
  if (allowedTools) {
    return {
      mode: PermissionModes.Default,
      rules: {
        allow: { session: Array.from(allowedTools) },
        deny: {},
        ask: {},
      },
      canPrompt: false,
    };
  }

  return {
    mode: PermissionModes.Yolo,
    rules: { allow: {}, deny: {}, ask: {} },
    canPrompt: false,
  };
}

/**
 * Builds an AgentLoopContext with an auto-approve policy for background agents.
 * Shared by memory extraction, skill extraction, and other background services.
 *
 * 日本語
 * バックグラウンドエージェント向けに、自動承認ポリシー付きの AgentLoopContext を組み立てる。
 * 記憶抽出・スキル抽出などのバックグラウンドサービスで共用される。
 *
 * 【補足】
 * - promptId は `<接頭辞>-<UUID 先頭 8 文字>` 形式で、ログ・テレメトリ上の識別に使う。
 * - parentContext があれば親のツールレジストリ・エージェント深さ・権限マネージャを引き継ぐ。
 *   `?.` はオプショナルチェーン（null/undefined なら undefined を返す）、`??` は null 合体演算子で、
 *   Java の Optional.map(...).orElse(...) に近い。
 * - permissionContext は関数（遅延評価）。親がいる場合、親の deny（拒否）ルールだけは必ず引き継ぐ。
 *   これにより、ユーザーが禁止したツールをバックグラウンドエージェントが自動承認で実行してしまう
 *   ことを防ぐ（allow は引き継がず、このエージェント用の許可リストのみ）。
 */
export function buildAutoApproveAgentContext(
  config: Config,
  promptIdPrefix: string,
  allowedTools?: Set<string> | string[],
  parentContext?: AgentLoopContext,
): AgentLoopContext {
  return {
    config,
    promptId: `${promptIdPrefix}-${randomUUID().slice(0, 8)}`,
    toolRegistry: parentContext?.toolRegistry ?? config.getToolRegistry(),
    agentDepth: parentContext?.agentDepth,
    toolCallSnapshots: new InMemoryToolCallSnapshotStore(),
    permission: parentContext ? parentContext.permission : config.permission,
    permissionContext: () => {
      const context = buildPermissionContext(allowedTools);
      if (!parentContext?.permission) return context;
      const parentRules =
        parentContext.permissionContext?.()?.rules ??
        parentContext.permission.getRules();
      const rules = context.rules ?? { allow: {}, deny: {}, ask: {} };
      return {
        ...context,
        rules: { ...rules, deny: { ...parentRules.deny } },
      };
    },
    ...createConversationMessageAccessors(config),
  };
}

// 【補足】スキル（skill）をフォーク実行するときに使うエージェント定義を選ぶ。
// agentName が指定されレジストリに存在すればそれを、無ければ登録済み定義の先頭を返す。
// レジストリ未初期化なら undefined。呼び出し元: src/tools/activate-skill.ts。
export function resolveSkillForkAgent(
  config: Config,
  agentName?: string,
): LocalAgentDefinition | undefined {
  const registry = config.getAgentRegistry();
  if (!registry) return undefined;

  if (agentName) {
    const specified = registry.getDefinition(agentName);
    if (specified) return specified;
  }

  return registry.getAllDefinitions()[0];
}
