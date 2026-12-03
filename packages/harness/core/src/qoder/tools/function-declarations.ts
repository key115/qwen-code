/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { FunctionDeclaration } from '@google/genai';
import type { ModelStreamTool } from '../../provider/modelStreamRequest.js';
import { sanitizeToolName } from '../../utils/tool-name-utils.js';
import { isRecord } from '../../utils/markdownUtils.js';

// 【補足】このファイルの役割: ツールレジストリが持つ Gemini 形式の FunctionDeclaration（@google/genai の型）を、
// プロバイダー非依存の ModelStreamTool（name / description / JSON Schema の parameters）に変換する。
// - 呼び出し元: core/src/tools/tool-registry.ts（モデルに渡すツール定義の生成）、
//   cli/src/services/contextUsage/contextUsageCollector.ts（ツール定義が占めるトークン量の集計）。
// - LLM の Tool Calling では、ここで作ったツール名・説明・引数スキーマがモデルに提示される。

/** 从宿主工具注册表生成标准模型工具声明，不创建协议包装。 （ホストのツールレジストリから標準のモデル用ツール宣言を生成する。プロトコル固有のラッパーは作らない） */
// 【補足】sanitizeToolName でプロバイダーが受け付けない文字をツール名から取り除く【推測】。
export function buildModelStreamTools(
  declarations: readonly FunctionDeclaration[],
): ModelStreamTool[] {
  return declarations.map((fd) => ({
    name: sanitizeToolName(fd.name ?? ''),
    description: fd.description ?? '',
    parameters: readParametersJsonSchema(fd.parametersJsonSchema),
  }));
}

// 【補足】引数スキーマがオブジェクトでなければ「引数なし」を表す空のオブジェクトスキーマにする
// （プロバイダーによっては parameters の欠落でエラーになるため）。
function readParametersJsonSchema(value: unknown): Record<string, unknown> {
  if (isRecord(value)) return value;
  return { type: 'object', properties: {} };
}
