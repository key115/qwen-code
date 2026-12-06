/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */


// 【補足】このファイルの役割: フック（PostToolUse 等）が「ツール出力をこれに差し替えて」と返した
// 置換値（replacement）を、モデル（LLM）に渡せる GenAI の Part 形式に変換する。
// - 呼び出し元: packages/harness/core/src/core/coreToolHookTriggers.ts。
// - フックは外部プロセス（JSON）なので値の形は保証されない。そのため unknown で受け取り、
//   型ガード関数（isRecord など）で一つずつ形を確認してから変換している。
import type { Part, PartListUnion } from '@google/genai';
import { safeJsonStringify } from '../utils/safeJsonStringify.js';

// 【補足】`value is Record<string, unknown>` は型ガード（type guard）。true を返した後、
// 呼び出し側では value がその型として扱える（Java の instanceof 後のキャストを自動でやってくれるイメージ）。
// 配列もオブジェクト扱いされる JS の仕様があるため、配列は除外している。
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isString(value: unknown): value is string {
  return typeof value === 'string';
}

// 【補足】Anthropic 形式に似た「意味的なテキストブロック」{ type: 'text', text } かを判定する。
function isSemanticTextBlock(
  value: unknown,
): value is { type: 'text'; text: string } {
  return (
    isRecord(value) &&
    value['type'] === 'text' &&
    isString(value['text'])
  );
}

// 【補足】base64 画像ブロック { type: 'image', source: { type: 'base64', media_type, data } } かを判定する。
function isSemanticImageBlock(value: unknown): value is {
  type: 'image';
  source: { type: 'base64'; media_type: string; data: string };
} {
  if (!isRecord(value) || value['type'] !== 'image') return false;
  const source = value['source'];
  return (
    isRecord(source) &&
    source['type'] === 'base64' &&
    isString(source['media_type']) &&
    isString(source['data'])
  );
}

/** Project a semantic hook replacement into the model-facing GenAI parts. */
// （フックが返した意味的な置換値を、モデル向けの GenAI Part に変換する。）
// 【補足】変換ルール（上から順に評価）:
// 1. 文字列ならそのまま返す。
// 2. 配列なら text/image ブロックだけを Part に変換する（未知のブロックは捨てる）。
//    1 つ以上変換できたか、空配列なら Part 配列を返す。1 つも変換できなければ下へ進む。
// 3. { stdout: string } 形式なら stdout の文字列を返す（シェル風の出力に対応）。
// 4. それ以外は JSON 文字列化（失敗時は String() 変換）して返す。
export function projectToolOutputReplacementToLlmContent(
  replacement: unknown,
): PartListUnion {
  if (typeof replacement === 'string') return replacement;

  if (Array.isArray(replacement)) {
    const parts: Part[] = [];
    for (const block of replacement) {
      if (isSemanticTextBlock(block)) {
        parts.push({ text: block.text });
        continue;
      }
      if (isSemanticImageBlock(block)) {
        parts.push({
          inlineData: {
            mimeType: block.source.media_type,
            data: block.source.data,
          },
        });
      }
    }
    if (parts.length > 0 || replacement.length === 0) return parts;
  }

  if (isRecord(replacement) && isString(replacement['stdout'])) {
    return replacement['stdout'];
  }

  return safeJsonStringify(replacement) ?? String(replacement);
}
