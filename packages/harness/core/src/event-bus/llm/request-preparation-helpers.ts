/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { AttachmentExternalContext } from '../../attachments/types.js';
import { normalizeMessagesForAPI } from '../../protocol/index.js';
import type { Message } from '../../protocol/transcript/message.js';
import type { ModelStreamMessage } from '../../provider/modelStreamRequest.js';
import { consumeCommandContinuations } from '../../services/messageQueueManager.js';
import {
  clearInFlightDrainBatch,
  consumeInFlightBatchCancellation,
  isMidTurnConsumableCommand,
  remove as removeFromQueue,
  setInFlightDrainBatch,
  type QueuedCommand,
} from '../../services/messageQueueManager.js';
import type { ToolRegistry } from '../../tools/tool-registry.js';
import {
  countRequestTokens,
  type RequestTokenInput,
} from '../../utils/request-token-count.js';
import { runLogger } from '../../utils/runLogger.js';
import {
  getRequestBaseHistory,
  type QueryRuntimeState,
} from '../../core/query-runtime-state.js';

// 【補足】このファイルの役割:
// request-preparation.ts（モデル要求の準備）から使われる補助関数群。
// 1. prepareRequestConversation(): 今回のリクエストで送るメッセージ列とトークン数を決める
// 2. 「ターン途中のキュー消化（mid-turn queue drain）」関連:
//    エージェントが動いている最中にユーザーが追加入力したメッセージやタスク通知は
//    services/messageQueueManager.ts のキューに溜まる。次のモデル要求の準備時にそれらを取り出し、
//    添付（attachment）として会話に差し込むためのヘルパー。
// 3. buildInterTurnExternalContext(): ツールラウンド間で更新されうるメモリ・MCP などの参照先をまとめる

/**
 * 集中确定本轮历史边界、请求专用前缀、对话投影和容量计数。
 *
 * 日本語
 * 今回のラウンドの履歴の範囲、リクエスト専用のプレフィックス、会話の投影（API 形式への変換）、
 * 容量（トークン数）の計算を 1 か所でまとめて決める。
 *
 * 【補足】処理の流れ:
 * 1. getRequestBaseHistory() で送信対象の履歴を決める
 * 2. フォーク（サブエージェントなどが親の会話を引き継ぐ）で事前投影済みメッセージがある場合は、
 *    それに「事前投影以降の履歴 + 今回の新規メッセージ」を API 形式に変換して連結する
 * 3. そうでなければ「起動時メモリのプレフィックス + 履歴 + 新規メッセージ」をまとめて API 形式に変換する
 * 4. countRequestTokens() でリクエスト全体のトークン数を数える（コンテキスト上限の判定に使う）
 * 引数の型 `{...} & Omit<RequestTokenInput, ...>` は 2 つの型を合成した交差型（intersection type）。
 */
export function prepareRequestConversation(
  options: {
    state: QueryRuntimeState;
    pendingTurnMessages: readonly Message[];
    startupMemoryPrefix: readonly Message[];
  } & Omit<RequestTokenInput, 'messages' | 'normalizedMessages'>,
) {
  const { state, pendingTurnMessages, startupMemoryPrefix } = options;
  const projectionOptions = options.projectionOptions ?? {};
  const startedAt = Date.now();
  const history = getRequestBaseHistory(state, pendingTurnMessages);
  const prefixMessages = state.preProjectedMessages ? [] : startupMemoryPrefix;
  let runtimeMessages: readonly Message[];
  let messages: ModelStreamMessage[];
  if (state.preProjectedMessages) {
    // Fork path: pre-projected messages already include memory context.
    // フォーク経路: 事前投影済みのメッセージには既にメモリのコンテキストが含まれている。
    const projectedBoundary = Math.min(
      state.preProjectedMessageCount ?? 0,
      history.length,
    );
    messages = [
      ...state.preProjectedMessages,
      ...normalizeMessagesForAPI(
        [...history.slice(projectedBoundary), ...pendingTurnMessages],
        projectionOptions,
      ),
    ];
    // 预投影前缀没有完整的 transcript 对应关系，计数只使用投影结果。
    // （訳）事前投影のプレフィックスはトランスクリプトとの完全な対応関係を持たないため、トークン数は投影結果だけで数える。
    runtimeMessages = [];
  } else {
    runtimeMessages = [...prefixMessages, ...history, ...pendingTurnMessages];
    // Prefix and history are normalized together so adjacent user messages merge
    // identically in the parent request and every cache-sharing fork. The prefix
    // is ephemeral and never stored in conversation history.
    //
    // 日本語
    // プレフィックスと履歴をまとめて正規化することで、隣接するユーザーメッセージの結合のされ方が
    // 親のリクエストと、キャッシュを共有するすべてのフォークで同一になる。
    // プレフィックスは一時的なもので、会話履歴には決して保存されない。
    // 【補足】送信内容が 1 バイトでも違うとプロバイダーのプロンプトキャッシュが効かないため、変換結果を揃えている。
    messages = normalizeMessagesForAPI(runtimeMessages, projectionOptions);
  }
  const messagesBuildDurationMs = Date.now() - startedAt;
  const tokenCount = countRequestTokens({
    model: options.model,
    systemPrompt: options.systemPrompt,
    tools: options.tools,
    projectionOptions,
    latestUsage: options.latestUsage,
    messages: runtimeMessages,
    normalizedMessages: messages,
  });
  return {
    history,
    prefixMessages,
    messages,
    tokenCount,
    messagesBuildDurationMs,
  };
}

// ── Mid-turn queue drain helpers ──
// ── ターン途中のキュー消化（mid-turn queue drain）用ヘルパー ──

// 【補足】ターン途中で取り込める候補コマンドの取得関数を、drainMidTurnQueue という名前で再エクスポートしている。
export { getMidTurnEligibleCommands as drainMidTurnQueue } from '../../services/messageQueueManager.js';

/**
 * Remove consumed commands from the queue AFTER successful attachment generation.
 *
 * 日本語
 * 添付の生成に成功した「後で」、消費したコマンドをキューから取り除く。
 *
 * 【注意: 実装との差異】この関数自体はキューから削除せず、消費対象（prompt / task-notification）を
 * フィルタして返すだけ。実際の削除は removeConsumedMidTurnCommands() が行う。
 */
export function getConsumedMidTurnCommands(
  commands: readonly QueuedCommand[],
): QueuedCommand[] {
  return commands.filter(isMidTurnConsumableCommand);
}

// 【補足】取り出したコマンド群を「処理中のバッチ（in-flight batch）」として登録した上で operation を実行する。
// 実行中にユーザーがそのバッチのキャンセルを要求した場合は、終了時に dropConsumedBatch=true を返し、
// キューからも取り除く。finally で必ず登録を解除する。
// 【推測】添付生成の最中に「やっぱり取り消し」された入力を、モデルに送らないための仕組み。
export async function runInFlightDrainBatch<T>(
  commands: QueuedCommand[],
  operation: () => Promise<T>,
): Promise<{ value: T; dropConsumedBatch: boolean }> {
  if (commands.length > 0) {
    setInFlightDrainBatch(commands);
  }

  const settleCancellation = () => {
    const dropConsumedBatch = consumeInFlightBatchCancellation(commands);
    if (dropConsumedBatch) {
      removeFromQueue(commands);
    }
    return dropConsumedBatch;
  };

  try {
    const value = await operation();
    return {
      value,
      dropConsumedBatch: settleCancellation(),
    };
  } catch (error) {
    settleCancellation();
    throw error;
  } finally {
    clearInFlightDrainBatch(commands);
  }
}

// 【補足】消費対象のコマンドを確定させる: 継続（continuation）を消化済みにし、キューから削除してログを出す。
// 戻り値は実際に開始されたコマンドの一覧。
export function removeConsumedMidTurnCommands(
  commands: QueuedCommand[],
): QueuedCommand[] {
  if (commands.length === 0) return [];
  const consumed = getConsumedMidTurnCommands(commands);
  if (consumed.length === 0) return [];
  consumeCommandContinuations(consumed);
  removeFromQueue(consumed);
  for (const cmd of consumed) {
    if (cmd.uuid) {
      runLogger.log(`[AgentLoop] Mid-turn command started: uuid=${cmd.uuid}`);
    }
  }
  runLogger.log(
    `[AgentLoop] Mid-turn drain: ${consumed.length} consumed command(s)`,
  );
  return consumed;
}

/**
 * Keep session discovery sources available between tool rounds so new memory
 * and MCP capabilities reach the next model request.
 *
 * 日本語
 * ツールラウンドの合間でもセッションの「発見元」（メモリ、MCP、ツール/エージェント登録簿）を参照可能にしておき、
 * 新しく増えたメモリや MCP の機能が次のモデル要求に反映されるようにする。
 *
 * 【補足】config?.getX?.() は「config が無ければ undefined、メソッドが無ければ undefined」という
 * オプショナルチェーン。どれも無ければ undefined を返し、あるものだけを詰めたオブジェクトを返す。
 */
export function buildInterTurnExternalContext(
  config: import('../../config/config.js').Config | undefined,
  toolRegistryOverride?: ToolRegistry,
): AttachmentExternalContext | undefined {
  const mgr = config?.getMemoryContextManager?.();
  const mcpClientManager = config?.getMcpClientManager?.();
  const toolRegistry = toolRegistryOverride ?? config?.getToolRegistry?.();
  const agentRegistry = config?.getAgentRegistry?.();
  if (!mgr && !mcpClientManager && !toolRegistry && !agentRegistry)
    return undefined;
  return {
    ...(mgr ? { memoryContextManager: mgr } : {}),
    ...(mcpClientManager ? { mcpClientManager } : {}),
    ...(toolRegistry ? { toolRegistry } : {}),
    ...(agentRegistry ? { agentRegistry } : {}),
  };
}
