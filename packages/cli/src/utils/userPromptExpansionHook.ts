/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { PartListUnion } from '@google/genai';
import { sanitizeUserPromptExpansionAdditionalContext } from '@qwen-code/qwen-code-core/hooks/types.js';
import { partToString } from '@qwen-code/qwen-code-core/utils/partUtils.js';

// 【補足】このファイルの役割: UserPromptExpansion フック（スラッシュコマンドが展開してプロンプトを生成した後に
// 呼ばれるユーザー定義フック）と、スラッシュコマンド処理の間をつなぐ小さなヘルパー群。
// 主な呼び出し元: packages/cli/src/ui/hooks/slashCommandProcessor.ts。
// PartListUnion は @google/genai の型で「文字列 / Part 1 つ / Part の配列」のユニオン型（LLM に送るメッセージ内容）。
//
// 【補足】appendUserPromptExpansionAdditionalContext(): フックが返した追加コンテキスト（additionalContext）を、
// 展開済みプロンプトの末尾に改行 2 つ（`\n\n`、つまり空行 1 行）を挟んで付け足す。content の形（文字列 / 配列 / 単一 Part）に応じて
// 同じ形を保ったまま追加する。追加コンテキストが空なら元の content をそのまま返す。
export function appendUserPromptExpansionAdditionalContext(
  content: PartListUnion,
  additionalContext: string | undefined,
): PartListUnion {
  if (!additionalContext) {
    return content;
  }

  const suffix = `\n\n${additionalContext}`;
  if (typeof content === 'string') {
    return `${content}${suffix}`;
  }
  if (Array.isArray(content)) {
    return [...content, { text: suffix }];
  }
  return [content, { text: suffix }];
}

// 【補足】フックへの入力（JSON で渡す prompt）用に、PartListUnion を詳細形式（verbose）の文字列へ変換する。
export function serializeUserPromptExpansionPrompt(
  content: PartListUnion,
): string {
  // Hook inputs should see the same verbose text form the model receives after
  // slash-command expansion, including non-text parts that would otherwise be
  // hidden by the compact serializer.
  //
  // 日本語
  // フックの入力には、スラッシュコマンドを展開した後の、
  // モデルが受け取るものと同じ詳細なテキスト形式を使う。
  // 簡易形式のシリアライザーで隠れる非テキスト部分も含む。
  return partToString(content, { verbose: true });
}

// 【補足】フックがプロンプトをブロックしたときに表示するエラーメッセージを作る。理由文字列はフック（外部スクリプト）
// 由来なので、core の sanitizeUserPromptExpansionAdditionalContext() で無害化してから埋め込む。
export function formatUserPromptExpansionBlockedMessage(
  reason: string,
): string {
  const sanitizedReason = sanitizeUserPromptExpansionAdditionalContext(reason);
  return `UserPromptExpansion blocked: ${sanitizedReason}`;
}
