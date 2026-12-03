/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { z } from 'zod';
import {
  EXTERNAL_CONTEXT_NOTICE,
  MAX_EXTERNAL_CONTEXT_ITEM_CONTENT_CHARACTERS,
  MAX_EXTERNAL_CONTEXT_ITEMS,
  MAX_SEARCH_QUERY_CHARACTERS,
} from './context.js';

// 【補足】このファイルの役割: MCP ツール context_search の入力・出力スキーマ（zod）を定義する。
// mcp.ts の registerTool() に渡され、MCP の tools/list で JSON Schema としてクライアント（Qwen Code）に公開される。
// これは「External Context Provider Extension Profile v1」（docs/design/external-context-provider-extensions.md）
// の契約でもあり、examples/provider-extension-local/src/profile.ts が同じ形を独自に再定義している。
// 上限値は context.ts の定数と揃えてあり、renderExternalContext() の出力は必ずこのスキーマを満たす。

// 【補足】入力: query（空白以外を 1 文字以上含み、2000 コードポイント以下）。`.strict()` で他のキーは拒否。
export const contextSearchInputSchema = z
  .object({
    query: z
      .string()
      .regex(/\S/u, 'Search query must not be empty.')
      .regex(
        unicodeBoundPattern(MAX_SEARCH_QUERY_CHARACTERS),
        `Search query must contain at most ${MAX_SEARCH_QUERY_CHARACTERS} Unicode characters.`,
      ),
  })
  .strict();

const externalContextItemSchema = z
  .object({
    id: boundedString(128),
    content: boundedString(MAX_EXTERNAL_CONTEXT_ITEM_CONTENT_CHARACTERS),
    title: boundedString(200).optional(),
    uri: boundedString(500).optional(),
    score: z.number().finite().optional(),
    updatedAt: boundedString(64).optional(),
  })
  .strict();

// 【補足】1〜maximumCharacters コードポイントの文字列を表すスキーマ。
// zod の .max() は UTF-16 コード単位で数えるため、コードポイント数で制限したいときは正規表現を使っている。
function boundedString(maximumCharacters: number) {
  return z
    .string()
    .regex(
      unicodeBoundPattern(maximumCharacters),
      `Value must contain at most ${maximumCharacters} Unicode characters.`,
    );
}

// 【補足】「1〜N 個のコードポイント」に一致する正規表現を作る。選択肢は次の 3 つで、どれも 1 文字として数える:
//   - 上位サロゲート + 下位サロゲート（正しいペア = 絵文字など 1 文字）
//   - 後ろに下位サロゲートが続かない単独の上位サロゲート
//   - それ以外の 1 コード単位
// 【推測】refine（任意の関数による検証）ではなく正規表現にしているのは、JSON Schema の pattern として
// MCP クライアントにも制約をそのまま公開できるため。
function unicodeBoundPattern(maximumCharacters: number): RegExp {
  return new RegExp(
    `^(?:[\\uD800-\\uDBFF][\\uDC00-\\uDFFF]|[\\uD800-\\uDBFF](?![\\uDC00-\\uDFFF])|[^\\uD800-\\uDBFF]){1,${maximumCharacters}}$`,
    'u',
  );
}

// 【補足】出力: { untrusted_external_context: { notice: 固定文言, items: 最大 5 件 } }。
// MCP の structuredContent として返す構造化結果の形で、notice はリテラル型で固定文言のみ許可。
export const contextSearchOutputSchema = z
  .object({
    untrusted_external_context: z
      .object({
        notice: z.literal(EXTERNAL_CONTEXT_NOTICE),
        items: z
          .array(externalContextItemSchema)
          .max(MAX_EXTERNAL_CONTEXT_ITEMS),
      })
      .strict(),
  })
  .strict();
