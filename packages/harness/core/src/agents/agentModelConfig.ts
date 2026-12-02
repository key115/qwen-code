/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { GenerateContentConfig } from '@google/genai';
import type { ReasoningEffortLevel } from '../config/model-values.js';
import type { Model } from '../provider/model/model.js';
import type { ModelResolver } from '../provider/model/modelResolver.js';
import { resolveModelName } from '../provider/model/resolveModelName.js';
import { ModelNotFoundError } from '../utils/httpErrors.js';
import type { Config } from '../config/config.js';
import type { ReadAgentSelectionDefaults } from '../provider/model/modelSelector.js';
import { isAgentTask } from '../tasks/unified-task.js';
import { RESOLVED_AGENT_REASONING, type LocalAgentDefinition } from './types.js';
import {
  modelConfigFromGeneration,
  normalizeLlmGenerationConfig,
  type LlmGenerationConfig,
} from '../config/generation-config.js';

// 【補足】このファイルの役割: サブエージェントが「どのモデルを、どの生成設定（温度・推論強度など）で
// 使うか」を決めるための補助関数群。
//   - readAgentSelectionDefaults: モデル選択器（SessionModelSelector）に渡す、エージェント別の既定値
//   - resolveConfiguredAgentModel: 設定に書かれたモデル名を実際の Model に解決（あいまいならエラー）
//   - mergeAgentModelConfig: 定義の modelConfig に上書き設定を重ねる（src/agents/registry/agentRegistry.ts）
// 主な呼び出し元: src/config/config.ts（モデルプロバイダ管理にコールバックとして登録）、
// src/agents/run-agent.ts、src/agents/run-subagent.ts。

// 【補足】エージェント（agentId/agentType）に対するモデル選択の既定値を返す。
//   1. タスクレジストリに `a-<agentId>` のエージェントタスクがあり種別が一致すれば、起動時に
//      確定したモデル（resolvedModel）を key として使う（再開時にも同じモデルを使い続けるため）。
//   2. purpose が 'fork' なら key だけを返す（フォークは合成された定義を使うため、通常の定義は読まない）。
//   3. それ以外はレジストリからローカル定義を取り、生成設定と推論強度（reasoningEffort）を合わせて返す。
// 引数の `{ agentId, agentType }` は分割代入（destructuring）、`Parameters<F>[0]` は関数型 F の第 1 引数の型、
// `Pick<Config, ...>` は Config から必要なメンバーだけを取り出した型（テストでのモック作成を容易にする）。
export function readAgentSelectionDefaults(
  config: Pick<Config, 'taskRegistry' | 'getAgentRegistry'>,
  { agentId, agentType }: Parameters<ReadAgentSelectionDefaults>[0],
  purpose: 'task' | 'fork' = 'task',
): ReturnType<ReadAgentSelectionDefaults> {
  if (!agentType) return undefined;
  const task = agentId ? config.taskRegistry?.get(`a-${agentId}`) : undefined;
  const key =
    task && isAgentTask(task) && task.agentType === agentType
      ? task.resolvedModel
      : undefined;
  // Agent fork 使用合成定义，只读取启动时登记的模型，不读取普通 Agent 配置。
  // （日本語訳）Agent のフォークは合成された定義を使うので、起動時に登録されたモデルだけを読み、
  // 通常の Agent 設定は読まない。
  if (purpose === 'fork') return key ? { key } : undefined;
  const definition = config.getAgentRegistry?.()?.getDefinition(agentType);
  if (!definition || definition.kind !== 'local') return undefined;
  const reasoning = definition[RESOLVED_AGENT_REASONING];
  // 仅预算的内部继承规则仍走原兼容入口，本轮不改其 effort 语义。
  // （日本語訳）思考予算（thinkingBudget）だけを持つ内部継承ルールは、従来の互換経路を通す。
  // 今回の変更ではその effort（推論強度）の意味は変えない。
  // 【補足】つまり thinkingBudget のみ指定で reasoningEffort 未指定の場合は undefined を返し、
  // ここでは既定値を与えず別経路の処理に任せる。
  if (
    reasoning?.thinkingBudget !== undefined &&
    reasoning.reasoningEffort === undefined
  )
    return undefined;
  return {
    key,
    config: modelConfigFromGeneration(
      generationOverridesFromDefinition(definition),
      reasoning?.reasoningEffort,
    ),
  };
}

/** Reasoning 由 registry 归一化；这里只投影 Agent 显式声明的生成配置。 （日本語訳: 推論設定はレジストリ側で正規化済み。ここでは Agent が明示的に宣言した生成設定だけを写し取る。） */
// 【補足】Gemini 形式の generateContentConfig（maxOutputTokens 等）を、プロバイダ非依存の
// LlmGenerationConfig（maxTokens 等）へ名前を変換して正規化する。
export function generationOverridesFromDefinition(
  definition: LocalAgentDefinition,
): LlmGenerationConfig | undefined {
  const config = definition.modelConfig.generateContentConfig;
  if (!config) return undefined;
  return normalizeLlmGenerationConfig({
    temperature: config.temperature,
    topP: config.topP,
    topK: config.topK,
    maxTokens: config.maxOutputTokens,
  });
}

/** Resolve agent input names without changing the provider's key-only contract. （プロバイダの「キーのみで引く」という契約を変えずに、エージェントに入力されたモデル名を解決する。） */
// 【補足】表示名や大文字小文字違いも含めてカタログから一意に解決する。複数候補にあてはまる
// （ambiguous）場合は ModelNotFoundError を投げ、モデル ID での指定を促す。
export async function resolveConfiguredAgentModel(
  resolver: ModelResolver,
  name: string,
): Promise<Model | undefined> {
  const { model, ambiguous } = resolveModelName(
    await resolver.listModels(),
    name,
  );
  if (ambiguous) {
    throw new ModelNotFoundError(
      `configured model "${name}" is ambiguous. Use a model ID: ${ambiguous.map((model) => model.key).join(', ')}.`,
    );
  }
  // Resolve catalog names (including case-insensitive keys) before provider
  // lookup, which may otherwise choose the first ambiguous key. Keep unlisted
  // provider routing keys, such as utility models, available as a fallback.
  // プロバイダでの検索より先にカタログ名（大文字小文字を区別しないキーを含む）を解決する。
  // そうしないとプロバイダ側があいまいなキーの最初の候補を選んでしまう可能性がある。
  // ユーティリティモデルのような、一覧に載らないプロバイダのルーティングキーはフォールバックとして使えるようにしておく。
  return model ?? resolver.getModel(name);
}

/** Model and generation settings declared by an agent definition or override. （エージェント定義または上書き設定で宣言された、モデルと生成設定。） */
export interface AgentModelConfig {
  model?: string;
  generateContentConfig?: GenerateContentConfig;
  reasoningEffort?: ReasoningEffortLevel;
}

// 【補足】配列や null を除いた「素のオブジェクト」かを判定する型ガード（deepMerge で再帰するかの判断に使う）。
function isPlainObject(item: unknown): item is Record<string, unknown> {
  return !!item && typeof item === 'object' && !Array.isArray(item);
}

/** Objects merge recursively; arrays and scalars are replaced. （オブジェクトは再帰的にマージし、配列とスカラー値は置き換える。） */
function deepMerge(
  base: Record<string, unknown> | undefined,
  override: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(override ?? {})) {
    const current = merged[key];
    merged[key] =
      isPlainObject(current) && isPlainObject(value)
        ? deepMerge(current, value)
        : value;
  }
  return merged;
}

/** Layers an override onto an agent model config. （エージェントのモデル設定に上書き設定を重ねる。） */
// 【補足】model と reasoningEffort は上書き側が優先（`??` で未指定なら元の値）、
// generateContentConfig は deepMerge で項目単位にマージする。
export function mergeAgentModelConfig(
  base: AgentModelConfig,
  override: AgentModelConfig,
): AgentModelConfig {
  return {
    model: override.model ?? base.model,
    generateContentConfig: deepMerge(
      base.generateContentConfig as Record<string, unknown> | undefined,
      override.generateContentConfig as Record<string, unknown> | undefined,
    ) as GenerateContentConfig,
    reasoningEffort: override.reasoningEffort ?? base.reasoningEffort,
  };
}
