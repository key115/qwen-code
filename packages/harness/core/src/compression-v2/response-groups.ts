/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 同期圧縮で「古い応答グループは要約し、最新の応答グループはそのまま残す」ための分割処理。
// 「応答グループ」= モデルの 1 回の応答（複数の assistant ブロックレコードに分かれることがある）と、
// それに続くツール結果・ユーザー入力のまとまり。
// 呼び出し元: fork-compact.ts（splitForCompaction で分割し、canPreserveResponseGroup で末尾を保持できるか判定）。
import {
  getContentBlocks,
  type AssistantMessage,
  type Message,
} from './message-types.js';

export interface CompactionResponseSplit {
  /** Only these messages may be sent to the summary generator. （要約生成に送ってよいのはこのメッセージだけ。） */
  summaryHistory: Message[];
  /** The latest response group, including its results and subsequent input. （最新の応答グループ。そのツール結果と後続の入力を含む。そのまま保持される。） */
  preservedMessages: Message[];
}

// 【補足】実際のモデル応答か（仮想メッセージや API エラー表示用メッセージを除く）を判定する型ガード。
function isResponse(message: Message): message is AssistantMessage {
  return (
    message.type === 'assistant' &&
    !message.isVirtual &&
    !message.isApiErrorMessage
  );
}

// 【補足】同じ応答に属するレコードを束ねるためのキー。優先順位は
// ローカルの responseGroupId → requestId → プロバイダーのメッセージ ID。どれも無ければ識別不能（undefined）。
function responseKey(message: AssistantMessage): string | undefined {
  if (message.responseGroupId) return `local:${message.responseGroupId}`;
  if (message.requestId) return `request:${message.requestId}`;
  if (message.message.id) return `provider:${message.message.id}`;
  return undefined;
}

/**
 * Split at the beginning of the latest model response, never at a tool result
 * or user-role boundary. A response may occupy several assistant block records.
 * Records without enough legacy identity are kept rather than guessed apart.
 *
 * 日本語
 * 最新のモデル応答の先頭で分割する。ツール結果や user ロールの境界では決して分割しない。
 * 1 つの応答が複数の assistant ブロックレコードにまたがることがある。
 * 識別情報が不十分な旧形式のレコードがあれば、推測で切り分けずに全体を保持する。
 * 【補足】戻り値で summaryHistory が空の場合（応答が 1 つしかない／識別不能）、呼び出し側は
 * 「全体を要約する」フォールバック（full-summary recovery）に切り替える。progress メッセージは最初に除外する。
 */
export function splitForCompaction(
  history: readonly Message[],
): CompactionResponseSplit {
  const messages = history.filter((message) => message.type !== 'progress');
  let previousKey: string | undefined;
  let latestStart = 0;
  let hasSummaryResponse = false;

  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]!;
    if (!isResponse(message)) continue;
    const key = responseKey(message);
    if (key === undefined) {
      return { summaryHistory: [], preservedMessages: messages };
    }
    if (key !== previousKey) {
      hasSummaryResponse ||= previousKey !== undefined;
      latestStart = index;
      previousKey = key;
    }
  }

  if (!hasSummaryResponse) {
    return { summaryHistory: [], preservedMessages: messages };
  }
  return {
    summaryHistory: messages.slice(0, latestStart),
    preservedMessages: messages.slice(latestStart),
  };
}

/** Do not replay old orphan calls whose results were seen before compaction. （圧縮前に結果をすでに見た古い孤立ツール呼び出しを再生しない。） */
// 【補足】保持しようとする区間内に「tool_use はあるが対応する tool_result が区間内に無く、
// しかもその結果は圧縮前に既に処理済み（seenFunctionResponseIds に含まれる）」呼び出しがあれば false。
// そのまま残すと、結果の無い tool_use（孤立呼び出し）をモデルに送ってしまい API エラーや再実行の原因になるため。
export function canPreserveResponseGroup(
  messages: readonly Message[],
  seenFunctionResponseIds: ReadonlySet<string>,
): boolean {
  const results = new Set<string>();
  for (const message of messages) {
    if (message.type !== 'user') continue;
    for (const block of getContentBlocks(message)) {
      if (block.type === 'tool_result') results.add(block.tool_use_id);
    }
  }
  for (const message of messages) {
    if (message.type !== 'assistant') continue;
    for (const block of message.message.content) {
      if (
        block.type === 'tool_use' &&
        seenFunctionResponseIds.has(block.id) &&
        !results.has(block.id)
      )
        return false;
    }
  }
  return true;
}
