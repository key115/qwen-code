/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `@google/genai` SDK の型・ヘルパーのうち、プロバイダーアダプター外で使う
// 最小限の部分を「型は SDK から import type、実行時の値は自前定義」で再提供する互換レイヤー。
// `import type` はコンパイル後に消えるため、SDK 本体を実行時にロードせずに済む（起動・テストの負荷軽減が目的と【推測】）。
// 主な利用元: core/llm-chat.ts, core/turn.ts, core/client.ts, core/baseLlmClient.ts,
// services/chatRecordingService.ts, agents/runtime/agent-core.ts。

import type {
  Content,
  FinishReason as GenAiFinishReason,
  FunctionCallingConfigMode as GenAiFunctionCallingConfigMode,
  Part,
  PartListUnion,
} from '@google/genai';

// 【補足】同じ名前 `FinishReason` で「型（type）」と「値（const オブジェクト）」を両方 export している。
// TypeScript では型と値の名前空間が別なので可能で、利用側は `FinishReason.STOP` を値として、
// `FinishReason` を型注釈として使える（Java の enum に近い使い心地を再現するイディオム）。
export type FinishReason = GenAiFinishReason;
// Keep runtime values limited to the subset used outside provider adapters.
// 実行時の値は、プロバイダーアダプター外で使われるサブセットだけに絞っておく。
export const FinishReason = {
  STOP: 'STOP' as GenAiFinishReason,
  MAX_TOKENS: 'MAX_TOKENS' as GenAiFinishReason,
  // Content-filter family (mirrors mapLlmFinishReasonToOpenAI's
  // 'content_filter' grouping) — the quiet-completion gate in llmChat
  // must keep all of these fatal.
  // コンテンツフィルター系（mapLlmFinishReasonToOpenAI の 'content_filter' グループと対応）。
  // llmChat の「静かな完了（quiet-completion）」判定は、これらすべてを致命的（fatal）として扱い続ける必要がある。
  SAFETY: 'SAFETY' as GenAiFinishReason,
  RECITATION: 'RECITATION' as GenAiFinishReason,
  BLOCKLIST: 'BLOCKLIST' as GenAiFinishReason,
  PROHIBITED_CONTENT: 'PROHIBITED_CONTENT' as GenAiFinishReason,
  SPII: 'SPII' as GenAiFinishReason,
  IMAGE_SAFETY: 'IMAGE_SAFETY' as GenAiFinishReason,
  IMAGE_RECITATION: 'IMAGE_RECITATION' as GenAiFinishReason,
  IMAGE_PROHIBITED_CONTENT: 'IMAGE_PROHIBITED_CONTENT' as GenAiFinishReason,
  IMAGE_OTHER: 'IMAGE_OTHER' as GenAiFinishReason,
} as const;

export type FunctionCallingConfigMode = GenAiFunctionCallingConfigMode;
export const FunctionCallingConfigMode = {
  ANY: 'ANY' as GenAiFunctionCallingConfigMode,
  NONE: 'NONE' as GenAiFunctionCallingConfigMode,
} as const;

// Content conversion is adapted from @google/genai 2.6.0's `_isPart` and
// `_toParts` helpers (Copyright 2025 Google LLC, Apache-2.0); re-check parity
// on SDK upgrades.
// Content 変換は @google/genai 2.6.0 の `_isPart` / `_toParts` ヘルパーを移植したもの
// （Copyright 2025 Google LLC, Apache-2.0）。SDK を更新したら挙動が一致しているか再確認すること。
//
// 【補足】戻り値型 `value is Part` は型ガード（type guard）。true を返した分岐内では value が Part 型に
// 絞り込まれる（Java の instanceof 後のキャストを関数化したようなもの）。既知キーのいずれかを持つかで判定する。
function isPart(value: unknown): value is Part {
  return (
    typeof value === 'object' &&
    value !== null &&
    ('fileData' in value ||
      'text' in value ||
      'functionCall' in value ||
      'functionResponse' in value ||
      'inlineData' in value ||
      'videoMetadata' in value ||
      'codeExecutionResult' in value ||
      'executableCode' in value)
  );
}

// 【補足】文字列 / Part / (文字列|Part) の配列 のいずれかを受け取り、Part 配列に正規化する。
// 空配列や想定外の要素は例外にする。
function toParts(partOrString: PartListUnion): Part[] {
  if (typeof partOrString === 'string') {
    return [{ text: partOrString }];
  }

  if (isPart(partOrString)) {
    return [partOrString];
  }

  if (!Array.isArray(partOrString)) {
    throw new Error('partOrString must be a Part object, string, or array');
  }

  if (partOrString.length === 0) {
    throw new Error('partOrString cannot be an empty array');
  }

  return partOrString.map((part) => {
    if (typeof part === 'string') {
      return { text: part };
    }
    if (isPart(part)) {
      return part;
    }
    throw new Error('element in PartUnion must be a Part object or string');
  });
}

function createContent(role: 'user' | 'model', value: PartListUnion): Content {
  return { role, parts: toParts(value) };
}

// 【補足】会話履歴の 1 エントリ（Content）を作る公開ヘルパー。role が 'user' か 'model' かだけが異なる。
// 例: createUserContent('hello') → { role: 'user', parts: [{ text: 'hello' }] }
export function createUserContent(value: PartListUnion): Content {
  return createContent('user', value);
}

export function createModelContent(value: PartListUnion): Content {
  return createContent('model', value);
}
