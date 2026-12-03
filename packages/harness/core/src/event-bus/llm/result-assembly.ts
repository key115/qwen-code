/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '../../config/config.js';
import { captureMcpToolIdentity } from '../../mcp/tools/mcp-tool-history.js';
import type { McpInfo } from '../../mcp/tools/mcp-tool.js';
import type { NonNullableUsage } from '../../protocol/schemas/common.js';
import { normalizeModelToolUseBlock } from '../../protocol/provider/tool-input.js';
import {
  createAssistantMessage,
  modelMessageToAssistantPayload,
} from '../../protocol/transcript/conversions.js';
import type { AssistantMessage } from '../../protocol/transcript/message.js';
import type { NormalizeMessagesForAPIOptions } from '../../protocol/provider/request-converter.js';
import { CUSTOM_PROVIDER_SOURCE } from '../../provider/custom/types.js';
import type {
  ModelContentBlock,
  ModelMessage,
  ModelToolUseBlock,
} from '../../provider/event/modelCompleteEvent.js';

// 【補足】このファイルの役割:
// モデル応答（ModelMessage = プロバイダー共通形式の完成メッセージ）を、会話履歴（transcript）に
// 保存できる形へ変換する補助関数群。主な呼び出し元は llm-handler.ts の assembleModelResult()、
// inference.ts の toTurnStepResult()、inference-round.ts（ツール呼び出しの早期 dispatch）。
// - extractToolUseBlocks(): 応答からツール呼び出しブロックだけを取り出す
// - splitAssistantMessage(): 応答を「1 ブロック = 1 アシスタントメッセージ」に分割する
// - attributeSessionRoute(): カスタムプロバイダー経由の応答であることを記録する

/**
 * 直接提取标准工具块；参数保留校验，MCP 身份仅保存到宿主请求上下文。
 *
 * 日本語
 * 標準形式のツール呼び出しブロックを直接取り出す。引数は検証のため元のまま保持し、
 * MCP ツールの識別情報はホスト側のリクエストコンテキスト（capturedMcpIdentities）にだけ保存する。
 *
 * 【補足】flatMap で「tool_use 以外は空配列 = 除外、tool_use は正規化して 1 要素の配列」にしている
 * （Java Stream の filter + map を 1 回で行う書き方）。
 */
export function extractToolUseBlocks(
  message: ModelMessage,
  config?: Config,
  capturedMcpIdentities?: Map<string, McpInfo>,
): ModelToolUseBlock[] {
  return message.blocks.flatMap((block) => {
    if (block.type !== 'tool_use') return [];
    const tool = normalizeModelToolUseBlock(block);
    captureMcpToolIdentity(tool, config, capturedMcpIdentities);
    return [tool];
  });
}

/**
 * 标准模型消息按块放入历史宿主，保留原始 index 和末块计量归属。
 *
 * 日本語
 * 標準形式のモデルメッセージをブロック単位で履歴に入れる。元のブロック添字（index）と、
 * 「使用量（usage）は最後のブロックに帰属させる」という計量の扱いを保つ。
 *
 * 【補足】例: [thinking, text, tool_use] の応答 → 3 つの AssistantMessage になる。
 * - stopReason と usage は最後のメッセージにだけ付ける（合計の二重計上を防ぐ）
 * - ストリーム中に早期 dispatch したツールは、既に作ったメッセージ（streamedToolAssistantMessages）を
 *   再利用して中身だけ更新する。uuid が変わらないので、ツール結果との対応関係が崩れない
 * - 中断された応答では partialStreamIndex に元の添字を記録する
 * - ブロックが 0 個のときは includeEmpty が true の場合だけ空メッセージを 1 件作る
 */
export function splitAssistantMessage(
  message: ModelMessage,
  options: {
    requestId: string;
    responseGroupId: string;
    usage: NonNullableUsage;
    config?: Config;
    capturedMcpIdentities?: Map<string, McpInfo>;
    interrupted: boolean;
    includeEmpty: boolean;
    streamedToolAssistantMessages?: ReadonlyMap<string, AssistantMessage>;
  },
): AssistantMessage[] {
  const indexedBlocks = message.blocks.flatMap((block, index) => [
    { block, index },
  ]);
  if (!indexedBlocks.length) {
    return options.includeEmpty
      ? [
          createAssistantMessage(
            message,
            options.requestId,
            undefined,
            options.usage,
            options.responseGroupId,
          ),
        ]
      : [];
  }
  return indexedBlocks.map(({ block, index }, position) => {
    const isLastBlock = position === indexedBlocks.length - 1;
    const blockMessage: ModelMessage = {
      ...message,
      stopReason: isLastBlock ? message.stopReason : undefined,
      usage: isLastBlock ? message.usage : undefined,
      blocks: [normalizeModelBlockForHistory(block)],
    };
    const identities =
      block.type === 'tool_use' && options.capturedMcpIdentities?.has(block.id)
        ? { [block.id]: options.capturedMcpIdentities.get(block.id)! }
        : undefined;
    const usage = isLastBlock ? options.usage : undefined;
    let assistant =
      block.type === 'tool_use'
        ? options.streamedToolAssistantMessages?.get(block.id)
        : undefined;
    if (assistant) {
      assistant.message = modelMessageToAssistantPayload(
        blockMessage,
        identities,
        usage,
      );
      assistant.requestId = options.requestId;
    } else {
      assistant = createAssistantMessage(
        blockMessage,
        options.requestId,
        identities,
        usage,
        options.responseGroupId,
      );
    }
    if (options.interrupted) assistant.partialStreamIndex = index;
    return assistant;
  });
}

// 【補足】履歴に保存する前にブロックを正規化する。ツール呼び出しは引数を正規化、それ以外は深いコピー
// （元のストリーム用オブジェクトと履歴が同じ参照を共有しないようにするため）。
export function normalizeModelBlockForHistory(
  block: ModelContentBlock,
): ModelContentBlock {
  return block.type === 'tool_use'
    ? normalizeModelToolUseBlock(block)
    : structuredClone(block);
}
/**
 * Marks history produced through a custom provider route.
 *
 * 日本語
 * カスタムプロバイダー経由で生成された履歴であることを記録する。
 *
 * 【補足】【推測】後で履歴をモデルへ再送するとき、どのプロバイダー向けに変換すべきかの判断に使う。
 */
export function attributeSessionRoute(
  assistantMessage: AssistantMessage,
  servesCustomProvider: boolean,
  projectionOptions: NormalizeMessagesForAPIOptions,
): void {
  if (!servesCustomProvider) return;
  assistantMessage.modelSource = CUSTOM_PROVIDER_SOURCE;
  if (projectionOptions.targetCustomProviderId) {
    assistantMessage.customProviderId = projectionOptions.targetCustomProviderId;
  }
}
