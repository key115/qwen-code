/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: SDK（stream-json 入力）から届いたメッセージが「人間が入力したプロンプト」かを
// 判定し、そうであればテキストを HumanPromptInput として取り出す。
// ツール結果の返送やサブエージェント（parent_tool_use_id 付き）のメッセージは人間の入力ではないので除外する。
// 主な呼び出し元: packages/cli/src/nonInteractive/session.ts（ユーザーメッセージ処理時に
// ワークフローの意図判定へ渡す人間入力を取り出す）。
import type { HumanPromptInput } from '@qwen-code/qwen-code-core/core/workflow-intent.js';

// 【補足】型ガード（戻り値型 `value is ...`）: true を返した分岐では value がオブジェクトとして扱える。
// Java の instanceof 後のキャストを関数として切り出したようなもの。配列と null は除外する。

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 【補足】SDK メッセージ（型不明の unknown）から人間の入力テキストを取り出す。該当しなければ undefined。
 * 条件: type が 'user'、origin.kind が 'human'、parent_tool_use_id が無い（null/undefined。`!= null` は両方を判定）、
 * message.role が 'user'。content が文字列ならそのまま、配列なら tool_result/tool_use を含む場合は除外し、
 * text ブロックのみを改行で連結する。空文字なら undefined。
 */
export function readHumanInputFromSdkMessage(
  value: unknown,
): HumanPromptInput | undefined {
  if (
    !isRecord(value) ||
    value['type'] !== 'user' ||
    !isRecord(value['origin']) ||
    value['origin']['kind'] !== 'human' ||
    value['parent_tool_use_id'] != null ||
    !isRecord(value['message']) ||
    value['message']['role'] !== 'user'
  ) {
    return undefined;
  }

  const content = value['message']['content'];
  if (typeof content === 'string') {
    return { text: content };
  }
  if (!Array.isArray(content)) return undefined;
  if (
    content.some(
      (block) =>
        isRecord(block) &&
        (block['type'] === 'tool_result' || block['type'] === 'tool_use'),
    )
  ) {
    return undefined;
  }

  const text = content
    .flatMap((block) =>
      isRecord(block) &&
      block['type'] === 'text' &&
      typeof block['text'] === 'string'
        ? [block['text']]
        : [],
    )
    .join('\n');
  return text.length > 0 ? { text } : undefined;
}
