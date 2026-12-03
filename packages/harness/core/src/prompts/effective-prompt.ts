/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: そのターンのシステムプロンプトを「どこから取るか（source）」を決める。
// 優先順位: 1. override（完全上書き）→ 2. agent（メインスレッドのエージェント定義）
//          → 3. custom（カスタムプロンプト）→ 4. default（通常のセクション組み立て）
// 呼び出し元: prompts/turn-prompt-resolver.ts。結果は build-system-prompt.ts の
// buildSystemPromptResultForTurn() に渡され、組み立て方が分岐する。
import type { AgentDefinitionLike } from './types.js';

// 【補足】判別共用体（discriminated union）。source が 'default' 以外なら fixedBody（固定本文）が必ずあり、
// 'default' なら fixedBody は存在しない（`?: never` で「持ってはいけない」ことを型で表す）。
// Java なら sealed interface と 2 つの record で表すような構造。
export type ResolvedPromptSource =
  | {
      readonly source: 'override' | 'agent' | 'custom';
      readonly fixedBody: string;
    }
  | {
      readonly source: 'default';
      readonly fixedBody?: never;
    };

export interface ResolveEffectivePromptSourceOptions {
  readonly overrideSystemPrompt?: string;
  readonly mainThreadAgentDefinition?: AgentDefinitionLike;
  readonly customSystemPrompt?: string;
}

export function resolveEffectivePromptSource(
  options: ResolveEffectivePromptSourceOptions,
): ResolvedPromptSource {
  if (options.overrideSystemPrompt !== undefined) {
    return { source: 'override', fixedBody: options.overrideSystemPrompt };
  }
  if (options.mainThreadAgentDefinition) {
    return {
      source: 'agent',
      fixedBody: options.mainThreadAgentDefinition.getSystemPrompt(),
    };
  }
  if (options.customSystemPrompt !== undefined) {
    return { source: 'custom', fixedBody: options.customSystemPrompt };
  }
  return { source: 'default' };
}
