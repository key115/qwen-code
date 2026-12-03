/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { BRAND_FIXED_ENV_PREFIX } from '../config/brand.js';

import { parseBoolean } from '../config-service/features/gateParseUtils.js';
import type { SystemPrompt } from './types.js';

// 【補足】このファイルの役割: system prompt をテキストブロックの配列（SystemPrompt 型）として扱うための
// 小さなユーティリティ集。文字列 ⇔ ブロック配列の変換や、既存ブロックを壊さない追記を提供する。
// ブロック配列で持つのは、stable / dynamic のように分けて送ることで、プロバイダー側の prompt cache
// （先頭が同じ部分の再利用）を効かせやすくするため。

/** Controls system prompt block assembly and outbound wire representation. （system prompt をブロック単位で組み立て、送信時もブロック形式で表現するかを制御する。） */
// 【補足】環境変数 `${BRAND_FIXED_ENV_PREFIX}SYSTEM_PROMPT_BLOCKS`（既定では QWEN_SYSTEM_PROMPT_BLOCKS）が
// 'false' / '0' でない限り true（既定で有効）。parseBoolean は未設定・不正値で undefined を返すので、その場合も true。
export function areSystemPromptBlocksEnabled(): boolean {
  return (
    parseBoolean(
      process.env[`${BRAND_FIXED_ENV_PREFIX}SYSTEM_PROMPT_BLOCKS`],
    ) !== false
  );
}

/** Converts authored text into the canonical model-request representation. （手書きのテキストを、モデルリクエスト用の標準表現（ブロック配列）に変換する。空文字なら空配列。） */
export function systemPromptFromText(text: string): SystemPrompt {
  return text.length > 0 ? [{ type: 'text', text }] : [];
}

/** Text projection for display and token estimation; not for request inheritance. （表示やトークン数の見積もり用に 1 本のテキストへ変換する。リクエストを引き継ぐ用途には使わないこと。） */
// 【補足】ブロック境界の情報が失われるため、これを再びリクエストに使うと prompt cache の区切りが崩れる。
export function systemPromptToText(prompt: SystemPrompt): string {
  return prompt.map((block) => block.text).join('\n\n');
}

/** Appends instructions without flattening or mutating existing blocks. （既存ブロックを 1 本にまとめたり書き換えたりせずに、指示文を追記する。） */
// 【補足】最後のブロックだけを separator 付きで延長した「新しい配列」を返す（元の配列は不変）。
// 前方のブロックが変わらないので、その部分の prompt cache はそのまま効く。
// ブロックが 1 つも無ければ text だけのブロックを新規に作る。
export function appendSystemPromptText(
  prompt: SystemPrompt,
  text: string,
  separator = '\n\n',
): SystemPrompt {
  if (text.length === 0) return prompt;
  const last = prompt.at(-1);
  if (!last) return systemPromptFromText(text);
  return [
    ...prompt.slice(0, -1),
    { ...last, text: `${last.text}${separator}${text}` },
  ];
}
