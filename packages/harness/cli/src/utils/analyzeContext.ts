/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Context window analysis — breaks down conversation history
 * token usage by category (tool calls, tool results, user/assistant messages,
 * etc.) using heuristic estimation.
 *
 * Token estimates reuse the provider-request text and content-block rules.
 * Categories describe the local content; the collector reconciles their sum
 * with the measured or estimated complete request.
 *
 * system messages (local_command_output / local_command) are tracked for
 * display purposes but are NOT added to `total` — they are UI-only annotations
 * that are never sent to the model and must not inflate the API-usage estimate.
 */
// 概要：コンテキストウィンドウの分析。会話履歴に含まれる
// ツール呼び出し・結果、ユーザーやアシスタントのメッセージなど、
// 分類ごとのトークン使用量を概算する。
// トークンの推定には、プロバイダー要求のテキストとコンテンツブロックの計算規則を使う。
// 分類はローカルの内容を表す。集計時にその合計を、
// 要求全体の実測値または推定値と照合する。
// システムメッセージ（local_command_output /
// local_command）は表示用に記録するが、`total` に加算しない。
// UI 専用の注記でモデルには送られないため、API 使用量の推定に含めない。

import {
  READ_FILE_TOOL_NAME,
  SKILL_TOOL_NAME,
  estimateTextTokens,
  estimateRequestBlockTokens,
  normalizeMessagesForAPI,
  type Message,
  type ModelStreamMessage,
} from '@qwen-code/core';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------
// 公開する型

export interface DuplicateReadInfo {
  /** Total number of times this file was read */
  // このファイルが読み取られた合計回数。
  count: number;
  /**
   * Estimated "wasted" tokens: avg_tokens_per_read × (count - 1).
   * The first read is considered necessary; subsequent reads are waste.
   */
  // 重複によって余分に使ったトークン数の推定値。avg_tokens_per_read × (count - 1) で計算する。
  // 最初の読み取りは必要なものとし、２回目以降を余分とみなす。
  tokens: number;
}

export interface TokenStats {
  /** tool_use blocks: toolName → tokens */
  // tool_use ブロックの集計（toolName → トークン数）。
  toolRequests: Map<string, number>;
  /** tool_result blocks: toolName → tokens */
  // tool_result ブロックの集計（toolName → トークン数）。
  toolResults: Map<string, number>;
  /** Plain user text (non-tool-result) tokens */
  // ユーザーの通常のテキストに含まれるトークン数（ツール結果を除く）。
  humanMessages: number;
  /** Assistant text (non-tool-use) tokens */
  // アシスタントのテキストに含まれるトークン数（ツール使用を除く）。
  assistantMessages: number;
  /** thinking / redacted_thinking block tokens */
  // thinking / redacted_thinking ブロックのトークン数。
  thinkingTokens: number;
  /**
   * Local command output (system messages with subtype local_command_output).
   * Tracked for the breakdown display only — NOT included in `total` because
   * these messages are UI-only annotations that are never sent to the model.
   */
  // ローカルのコマンド出力（サブタイプ local_command_output のシステムメッセージ）。
  // 内訳表示のためだけに記録する。モデルに送られない
  // UI 専用の注記なので、`total` には含めない。
  localCommandOutputs: number;
  /** Everything else (images, unknown block types, …) */
  // その他（画像、不明なブロック形式など）。
  other: number;

  /** attachmentType → estimated token count for all attachment messages of that type */
  // attachmentType ごとの、その種類に属するすべての添付メッセージの推定トークン数。
  attachments: Map<string, number>;

  /**
   * Skill name → tokens actually injected into the conversation via the
   * Skill tool (tool_result blocks for SKILL_TOOL_NAME calls).
   * Skills that were never invoked will not appear in this map (0 tokens).
   */
  // スキル名と、Skill ツール経由で会話に実際に追加されたトークン数の対応。
  // SKILL_TOOL_NAME の呼び出しに対する tool_result ブロックを数える。
  // 一度も呼び出されていないスキルはこのマップに現れない（0 トークン）。
  skillTokens: Map<string, number>;

  /** file_path → duplicate-read stats (only entries with count > 1) */
  // file_path ごとの重複読み取りの統計（count > 1 の項目だけ）。
  duplicateFileReads: Map<string, DuplicateReadInfo>;

  /**
   * Sum of all estimated tokens across all categories that are actually sent
   * to the model (humanMessages + assistantMessages + thinkingTokens +
   * toolRequests + toolResults + attachments + other).
   *
   * localCommandOutputs is intentionally excluded — those messages never reach
   * the model and must not inflate the estimated context usage.
   */
  // モデルに実際に送られる全分類の推定トークン数の合計（humanMessages +
  // toolResults + attachments + other）。
  // localCommandOutputs はモデルに送られないため、
  // コンテキスト使用量の推定から除く。
  total: number;
}

export function getModelMessageTokens(stats: TokenStats): number {
  const attachmentTokens = [...stats.attachments.values()].reduce(
    (sum, tokens) => sum + tokens,
    0,
  );
  return (
    stats.humanMessages +
    stats.assistantMessages +
    stats.thinkingTokens +
    attachmentTokens
  );
}

// ---------------------------------------------------------------------------
// Estimation helpers
// ---------------------------------------------------------------------------
// 推定用の補助関数

/** Round the shared text heuristic for category display. */
// 分類別の表示に合わせ、共通の推定式で求めたテキストのトークン数を丸める。
export function estimateString(s: string): number {
  return Math.round(estimateTextTokens(s));
}

function estimateContent(content: ModelStreamMessage['content']): number {
  return typeof content === 'string'
    ? estimateString(content)
    : content.reduce(
        (total, block) => total + Math.round(estimateRequestBlockTokens(block)),
        0,
      );
}

/**
 * Rough token estimate for an arbitrary value by JSON-serialising it and using
 * the same context-specific text estimator. Intended for opaque blobs (tool
 * schemas, attachment objects) where per-field extraction is not practical.
 */
// 任意の値を JSON にシリアライズし、同じコンテキスト用の
// 推定式でトークン数を概算する。ツールスキーマや添付オブジェクトなど、
// フィールドごとに取り出しにくいデータを想定する。
export function roughEstimate(value: unknown): number {
  try {
    const s = JSON.stringify(value);
    return s ? estimateString(s) : 0;
  } catch {
    return 0;
  }
}

// ---------------------------------------------------------------------------
// Private helpers
// ---------------------------------------------------------------------------
// 非公開の補助関数

function increment(map: Map<string, number>, key: string, delta: number): void {
  map.set(key, (map.get(key) ?? 0) + delta);
}

// ---------------------------------------------------------------------------
// Core analysis function
// ---------------------------------------------------------------------------
// 主な分析処理

/**
 * Analyse a conversation history and return per-category token estimates.
 *
 * @param messages 会话历史；模型分类只读取标准请求消息，宿主注释单独统计。
 */
// 会話履歴を分析し、分類別に推定トークン数を返す。
export function analyzeContext(messages: readonly Message[]): TokenStats {
  const stats: TokenStats = {
    toolRequests: new Map(),
    toolResults: new Map(),
    humanMessages: 0,
    assistantMessages: 0,
    thinkingTokens: 0,
    localCommandOutputs: 0,
    other: 0,
    attachments: new Map(),
    skillTokens: new Map(),
    duplicateFileReads: new Map(),
    total: 0,
  };

  // Maps tool_use.id → tool name (populated while scanning assistant messages)
  // tool_use.id とツール名の対応。アシスタントのメッセージを調べながら記録する。
  const toolIds = new Map<string, string>();
  // Maps tool_use.id → file_path for read_file tool calls
  // read_file の呼び出しにおける tool_use.id と file_path の対応。
  const readToolPaths = new Map<string, string>();
  // Maps tool_use.id → skill name for Skill tool calls
  // Skill ツールの呼び出しにおける tool_use.id とスキル名の対応。
  const skillToolNames = new Map<string, string>();
  // Cumulative read stats: file_path → { count, totalTokens }
  // 読み取りの累積統計。file_path ごとに { count, totalTokens } を記録する。
  const fileReadStats = new Map<
    string,
    { count: number; totalTokens: number }
  >();

  for (const message of messages) {
    if (message.type === 'attachment') {
      const tokens = normalizeMessagesForAPI([message]).reduce(
        (total, projected) => total + estimateContent(projected.content),
        0,
      );
      increment(stats.attachments, message.attachment.type, tokens);
      stats.total += tokens;
    } else if (
      message.type === 'system' &&
      (message.subtype === 'local_command_output' ||
        message.subtype === 'local_command')
    ) {
      stats.localCommandOutputs += estimateString(message.content);
    }
  }

  const modelMessages = normalizeMessagesForAPI(
    messages.filter((message) => message.type !== 'attachment'),
  );
  for (const message of modelMessages) {
    if (message.role === 'assistant') {
      if (typeof message.content === 'string') {
        const tokens = estimateString(message.content);
        stats.assistantMessages += tokens;
        stats.total += tokens;
      } else {
        for (const block of message.content) {
          const tokens = Math.round(estimateRequestBlockTokens(block));
          stats.total += tokens;
          if (block.type === 'text') stats.assistantMessages += tokens;
          else stats.thinkingTokens += tokens;
        }
      }
      for (const call of message.toolCalls ?? []) {
        const tokens = estimateString(call.id) + estimateString(call.name) +
          estimateString(call.arguments);
        stats.assistantMessages += tokens;
        stats.total += tokens;
        increment(stats.toolRequests, call.name, tokens);
        toolIds.set(call.id, call.name);
        try {
          const input: unknown = JSON.parse(call.arguments);
          if (input !== null && typeof input === 'object') {
            if (call.name === READ_FILE_TOOL_NAME && 'file_path' in input &&
                typeof input.file_path === 'string') {
              readToolPaths.set(call.id, input.file_path);
            } else if (call.name === SKILL_TOOL_NAME && 'skill' in input &&
                       typeof input.skill === 'string') {
              skillToolNames.set(call.id, input.skill);
            }
          }
        } catch {
          // 未完成的 JSON 仍计入请求量，但没有可用的文件或技能归属。
        }
      }
    } else if (message.role === 'tool') {
      const tokens = estimateContent(message.content);
      const toolName = toolIds.get(message.toolCallId) ?? 'unknown';
      stats.humanMessages += tokens;
      stats.total += tokens;
      increment(stats.toolResults, toolName, tokens);
      const filePath = readToolPaths.get(message.toolCallId);
      if (toolName === READ_FILE_TOOL_NAME && filePath) {
        const existing = fileReadStats.get(filePath) ?? { count: 0, totalTokens: 0 };
        fileReadStats.set(filePath, {
          count: existing.count + 1,
          totalTokens: existing.totalTokens + tokens,
        });
      } else if (toolName === SKILL_TOOL_NAME) {
        const skillName = skillToolNames.get(message.toolCallId);
        if (skillName) increment(stats.skillTokens, skillName, tokens);
      }
    } else if (message.role === 'user') {
      if (typeof message.content === 'string') {
        const tokens = estimateString(message.content);
        stats.humanMessages += tokens;
        stats.total += tokens;
      } else {
        for (const block of message.content) {
          const tokens = Math.round(estimateRequestBlockTokens(block));
          stats.total += tokens;
          if (block.type === 'text') stats.humanMessages += tokens;
          else stats.other += tokens;
        }
      }
    }
  }

  // Compute duplicate-read waste: first read is necessary, rest are waste
  // 初回の読み取りだけを必要なものとし、２回目以降に余分に使ったトークン数を算出する。
  fileReadStats.forEach((data, filePath) => {
    if (data.count > 1) {
      const avgTokensPerRead = Math.floor(data.totalTokens / data.count);
      stats.duplicateFileReads.set(filePath, {
        count: data.count,
        tokens: avgTokensPerRead * (data.count - 1),
      });
    }
  });

  return stats;
}
