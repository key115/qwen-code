/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Factory for creating an AgentLoopContext from Config for hook agent execution.
 *
 * Hook agents need a full AgentLoopContext to create a Scheduler, but they
 * don't run in a main agent loop — they're spawned per-hook-execution.
 * This factory assembles the context from Config's existing getter methods.
 *
 * 日本語
 * フック用エージェント（hook agent）の実行のために、Config から AgentLoopContext を組み立てるファクトリ。
 *
 * フックエージェントはスケジューラ（Scheduler）を作るために完全な AgentLoopContext を必要とするが、
 * メインのエージェントループ内で動くわけではなく、フックが実行されるたびに個別に起動される。
 * そこで、このファクトリが Config の既存 getter を使ってコンテキストを組み立てる。
 */

// 【補足】このファイルの役割:
// - フック定義の type が "agent" のとき（LLM エージェントにフック判定をさせる方式）、
//   hookRunner.ts の実行処理から createHookAgentLoopContext() が呼ばれる。
// - AgentLoopContext は「ツール登録簿・権限・会話履歴アクセサ」などをまとめた、
//   エージェントループ 1 回分の実行環境（Java でいうコンテキストオブジェクト／DI コンテナ的な束）。
// - フックエージェントには対話するユーザーがいないため、権限モードを DontAsk に固定し、
//   「本来ユーザーに確認すべき操作」は自動的に拒否される点が最大のポイント。

import {
  createConversationMessageAccessors,
  type AgentLoopContext,
} from '../config/agent-loop-context.js';
import type { Config } from '../config/config.js';
import type { ToolRegistry } from '../tools/tool-registry.js';
import { PermissionModes } from '../permissions/manager/decision/index.js';

/**
 * Create an AgentLoopContext for hook agent execution.
 *
 * @param config   The global Config instance
 * @param promptId Unique prompt ID for this hook execution
 * @param toolRegistry Optional scoped ToolRegistry (e.g. with filtered tools).
 *                     If not provided, uses Config's default registry.
 *
 * 日本語
 * フックエージェント実行用の AgentLoopContext を作る。
 * - config: グローバルな Config インスタンス
 * - promptId: このフック実行に固有のプロンプト ID（ログやツール呼び出しの紐付けに使う）
 * - toolRegistry: スコープを絞った ToolRegistry（例: 使えるツールを絞り込んだもの）。
 *   省略時は Config のデフォルトのレジストリを使う（`??` は左辺が null/undefined のときだけ右辺を使う演算子）。
 */
export function createHookAgentLoopContext(
  config: Config,
  promptId: string,
  toolRegistry?: ToolRegistry,
): AgentLoopContext {
  return {
    config,
    promptId,
    toolRegistry: toolRegistry ?? config.getToolRegistry(),
    toolCallSnapshots: config.toolCallSnapshots,
    permission: config.permission,
    // A hook agent runs with no user attached, so it declares DontAsk and
    // cannot prompt. DontAsk denies anything that would have asked.
    // フックエージェントにはユーザーが付いていないため DontAsk を宣言し、確認プロンプトを出せない。
    // DontAsk モードでは、通常なら確認を求める操作はすべて拒否される。
    // 【補足】`...createConversationMessageAccessors(config)` はスプレッド構文で、
    // 返されたオブジェクトのプロパティ（会話メッセージの取得関数など）をこのオブジェクトに展開する。
    permissionContext: () => ({
      mode: PermissionModes.DontAsk,
      canPrompt: false,
    }),
    ...createConversationMessageAccessors(config),
  };
}

