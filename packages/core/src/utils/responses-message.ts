/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: OpenAI Responses API の「メッセージ」単位のメタデータ（id と phase）を、
// Gemini 形式の Part オブジェクトに付加して扱うためのヘルパー。
// Responses API ではアシスタント出力が message アイテム（id 付き）として返るため、どのテキストパートが
// 同じメッセージに属するかを記録しておき、次ターンでの再送や連続テキストの結合判定に使う。
// 付加する側: packages/core/src/core/openaiResponsesContentGenerator/responses-converter.ts
// 判定する側: packages/core/src/core/llm-chat.ts（sameResponsesMessage でパートを結合してよいか判定）
import type { Part } from '@google/genai';

// 【補足】phase は Responses API のメッセージ種別: 'commentary'（途中経過の発話）か 'final_answer'（最終回答）。
// `'a' | 'b'` は文字列リテラルのユニオン型で、Java の enum のように取り得る値を限定する。
export interface ResponsesMessageMetadata {
  id: string;
  phase?: 'commentary' | 'final_answer';
}

// 【補足】`Part & {...}` は交差型（intersection type）。Part の全プロパティに加えて、
// 任意の responsesMessage プロパティを持つ型を表す（Java の継承とは異なり、型の合成）。
export type ResponsesTextPart = Part & {
  responsesMessage?: ResponsesMessageMetadata;
};

// 【補足】Part から Responses メッセージのメタデータを取り出す。
// - id が文字列でなければ「メタデータなし」として undefined を返す
// - phase が未知の値なら phase を落として id だけ返す（不正な値を後段へ流さないため）
export function getResponsesMessage(
  part: Part,
): ResponsesMessageMetadata | undefined {
  const value = (part as ResponsesTextPart).responsesMessage;
  if (!value || typeof value.id !== 'string') return undefined;
  if (
    value.phase !== undefined &&
    value.phase !== 'commentary' &&
    value.phase !== 'final_answer'
  ) {
    return { id: value.id };
  }
  return value;
}

// 【補足】2 つのパートが同じ Responses メッセージ（id と phase が一致）に属するかを判定する。
// 両方ともメタデータが無い場合も undefined === undefined で true になる点に注意。
export function sameResponsesMessage(left: Part, right: Part): boolean {
  const a = getResponsesMessage(left);
  const b = getResponsesMessage(right);
  return a?.id === b?.id && a?.phase === b?.phase;
}
