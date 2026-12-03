/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Message helpers for compression-v2.
 *
 * compression-v2 directly uses the runtime `Message` type from
 * `protocol/transcript/message.ts` (the `UserMessage | AssistantMessage | …`
 * discriminated union).  This module re-exports block-level types and provides
 * thin accessor helpers so compression stages don't need to know the internal
 * shape of each message variant.
 *
 * 日本語
 * compression-v2 用のメッセージヘルパー。
 *
 * compression-v2 は `protocol/transcript/message.ts` の実行時 `Message` 型
 * （`UserMessage | AssistantMessage | …` の判別共用体）を直接使う。このモジュールはブロック単位の型を
 * 再エクスポートし、各圧縮ステージが各メッセージ種別の内部構造を知らなくて済むよう薄いアクセサーを提供する。
 * 【補足】利用元: pipeline.ts、fork-compact.ts、ptl-retry.ts、tool-result-budget.ts、compact-utils.ts など
 * compression-v2 のほぼ全ステージ。トークン見積もり関数 estimateBlocksTokenCount は harness/core の index.ts からも公開されている。
 */

// ---------------------------------------------------------------------------
// Re-exports: content block types already defined elsewhere
// 再エクスポート: 他所で定義済みのコンテンツブロック型
// ---------------------------------------------------------------------------

// Re-export the runtime Message union so compression-v2 consumers can import
// from a single module.
// compression-v2 の利用側が単一モジュールから import できるよう、実行時 Message ユニオン型を再エクスポートする。
// 【補足】`export type { ... } from` は型だけの再エクスポートで、実行時の JS には何も出力されない（ESM + verbatimModuleSyntax）。
export type {
  Message,
  UserMessage,
  AssistantMessage,
  ContentBlockParam,
} from '../protocol/transcript/message.js';

// ---------------------------------------------------------------------------
// MessageBlock — union of all block types that can appear in message content
// MessageBlock — メッセージ content に現れうる全ブロック型のユニオン
// ---------------------------------------------------------------------------

import type {
  ContentBlock,
  TextBlock,
  ToolUseBlock,
} from '../protocol/transcript/message.js';
import type {
  Message,
  ContentBlockParam,
  ToolResultBlockParam,
} from '../protocol/transcript/message.js';

/** A single content block in a message (union of assistant-side and user-side blocks). （メッセージ内の 1 つのコンテンツブロック。assistant 側と user 側のブロック型のユニオン。） */
export type MessageBlock = ContentBlock | ContentBlockParam;

// ---------------------------------------------------------------------------
// Accessor helpers — uniform access to role / content across message variants
// アクセサーヘルパー — メッセージ種別をまたいで role / content へ統一的にアクセスする
// ---------------------------------------------------------------------------

/**
 * Get the wire role ('user' | 'assistant') from a runtime Message.
 * Only UserMessage and AssistantMessage are expected in compression;
 * other variants return 'user' as a safe fallback.
 *
 * 日本語
 * 実行時 Message から送信時のロール（'user' | 'assistant'）を得る。
 * 圧縮で扱うのは UserMessage と AssistantMessage のみを想定しており、その他の種別は安全側として 'user' を返す。
 */
export function getRole(msg: Message): 'user' | 'assistant' {
  if (msg.type === 'assistant') {
    return 'assistant';
  }
  return 'user';
}

/**
 * Get content blocks from a runtime Message as a flat `MessageBlock[]`.
 *
 * - `UserMessage.message.content` may be `string` → normalised to `[{type:'text', text}]`
 * - `AssistantMessage.message.content` 使用独立会话 `ContentBlock[]`
 * - Other message variants are treated as empty.
 *
 * 日本語
 * 実行時 Message の content ブロックを平坦な `MessageBlock[]` として取得する。
 *
 * - `UserMessage.message.content` は `string` の場合がある → `[{type:'text', text}]` に正規化する
 * - `AssistantMessage.message.content` は独立した `ContentBlock[]` を使う（元の中国語の意味）
 * - その他のメッセージ種別は空として扱う。
 * 【補足】返す配列はスプレッド／slice() によるコピーなので、呼び出し側が配列を変更しても元メッセージには影響しない
 * （ただしブロック自体は同じ参照＝浅いコピー）。
 */
export function getContentBlocks(msg: Message): MessageBlock[] {
  switch (msg.type) {
    case 'user': {
      const content = msg.message.content;
      if (!content) return [];
      if (typeof content === 'string') {
        return [{ type: 'text', text: content }];
      }
      return [...content];
    }
    case 'assistant':
      return msg.message.content.slice();
    default:
      return [];
  }
}

/**
 * Return a shallow clone of the message with its content blocks replaced.
 * Preserves uuid, timestamp, and all other metadata.
 *
 * 日本語
 * content ブロックを差し替えたメッセージの浅いコピーを返す。uuid・timestamp などその他のメタデータはすべて保持する。
 * 【補足】user メッセージに text/image/tool_result 以外、assistant メッセージに image/tool_result を入れようとすると
 * 例外を投げる（エラーメッセージは中国語で「ユーザー／アシスタントメッセージは ○○ ブロックを含められない」の意）。
 * map のコールバック `(block): ContentBlockParam =>` は戻り値型注釈付きのアロー関数。
 * 主な呼び出し元: tool-result-budget.ts（巨大なツール結果を置換するとき）。
 */
export function withContent(msg: Message, content: MessageBlock[]): Message {
  if (msg.type === 'user') {
    return {
      ...msg,
      message: {
        ...msg.message,
        content: content.map((block): ContentBlockParam => {
          if (
            block.type === 'text' ||
            block.type === 'image' ||
            block.type === 'tool_result'
          ) {
            return block;
          }
          throw new Error(`用户消息不能包含 ${block.type} 块`);
        }),
      },
    };
  }
  if (msg.type === 'assistant') {
    return {
      ...msg,
      message: {
        ...msg.message,
        content: content.map((block): ContentBlock => {
          if (block.type !== 'image' && block.type !== 'tool_result') {
            return block;
          }
          throw new Error(`助手消息不能包含 ${block.type} 块`);
        }),
      },
    };
  }
  // Other variants — return unchanged (shouldn't happen in compression)
  // その他の種別 — 変更せずに返す（圧縮では起こらないはず）
  return msg;
}

// ---------------------------------------------------------------------------
// Type guards — simplify format-checking in compression-v2 internals
// 型ガード — compression-v2 内部での形式チェックを簡潔にする
// 【補足】`block is TextBlock` という戻り値型により、true を返した分岐内で block の型が自動的に絞り込まれる
// （Java の instanceof パターンマッチングに近い）。
// ---------------------------------------------------------------------------

export function isTextBlock(block: MessageBlock): block is TextBlock {
  return block.type === 'text';
}

export function isToolUseBlock(block: MessageBlock): block is ToolUseBlock {
  return block.type === 'tool_use';
}

export function isToolResultBlock(
  block: MessageBlock,
): block is ToolResultBlockParam {
  return block.type === 'tool_result';
}

// ---------------------------------------------------------------------------
// Shared helpers used across compression-v2 stages
// compression-v2 の各ステージで共有するヘルパー
// ---------------------------------------------------------------------------

/**
 * Build a mapping from tool_use_id → tool name by scanning assistant messages
 * for tool_use blocks.
 *
 * 日本語
 * assistant メッセージの tool_use ブロックを走査し、tool_use_id → ツール名 の対応表を作る。
 * 【補足】tool_result ブロックはツール名を持たないので、どのツールの結果かを知るために使う（tool-result-budget.ts）。
 */
export function buildToolUseIdToNameMap(
  history: readonly Message[],
): Map<string, string> {
  const map = new Map<string, string>();
  for (const message of history) {
    if (message.type !== 'assistant') continue;
    for (const block of getContentBlocks(message)) {
      if (isToolUseBlock(block)) {
        map.set(block.id, block.name);
      }
    }
  }
  return map;
}

// ---------------------------------------------------------------------------
// Token estimation bridge
// トークン見積もりへの橋渡し
// 【補足】import 文がファイル途中にあるが、ESM の import は巻き上げ（hoist）されるので動作上はファイル先頭と同じ。
// ---------------------------------------------------------------------------

import { estimateRequestBlockTokens } from '../utils/request-token-count.js';
import { estimateTextTokens } from '../utils/tokenCalculation.js';

/** Count a content fragment using the same rules as a complete request. （完全なリクエストと同じ規則でコンテンツ断片のトークン数を数える。） */
// 【補足】tool_result 以外はブロック単位の見積もり、tool_result は中身（文字列または部品配列）を見積もって合算し、最後に切り捨てる。
// 実際のトークナイザーではなく推定値（圧縮前後のトークン数表示や PTL 再試行の削減量計算に使う）。
export function estimateBlocksTokenCount(
  blocks: readonly MessageBlock[],
): number {
  return Math.floor(
    blocks.reduce((total, block) => {
      if (!isToolResultBlock(block)) {
        return total + estimateRequestBlockTokens(block);
      }
      const content = block.content;
      return (
        total +
        (typeof content === 'string'
          ? estimateTextTokens(content)
          : content.reduce(
              (sum, part) => sum + estimateRequestBlockTokens(part),
              0,
            ))
      );
    }, 0),
  );
}
