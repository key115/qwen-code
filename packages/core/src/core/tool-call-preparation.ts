/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { GenerateContentResponse } from '@google/genai';

// 【補足】このファイルの役割: ストリーミング応答のチャンク（GenerateContentResponse）に、
// 「ツール呼び出しの準備中（引数を受信中）」という情報（呼び出し ID とツール名）を付随させる仕組み。
// ツールの引数がすべて届く前に「〇〇ツールを準備中」と UI に表示するために使う。
// - 設定側: openaiContentGenerator/converter.ts、anthropicContentGenerator.ts が受信途中のツール呼び出しを見つけて付与し、
//   llm-chat.ts の送信ループが ID を正規化済みの ID（reserveModelToolCallId）に置き換えて付け直す。
// - 読み取り側: turn.ts・llm-chat.ts（core 内でのイベント化・ID の付け直し）、
//   packages/cli/src/acp-integration/session/tool-call-preparation-tracker.ts（ACP クライアントへの準備中通知）など。
// GenerateContentResponse は外部パッケージ（@google/genai）の型で、フィールドを足せないため WeakMap で関連付ける
// （stream-transport-retry.ts の markFlushedToolCallPark と同じ手法）。

// 【補足】準備中のツール呼び出し 1 件分の情報。
export interface ToolCallPreparation {
  callId: string;
  toolName: string;
}

// 【補足】応答チャンク → 準備中情報の対応表。WeakMap なのでチャンクが不要になれば自動で GC される。
const preparationsByResponse = new WeakMap<
  GenerateContentResponse,
  readonly ToolCallPreparation[]
>();

// 【補足】チャンクに準備中情報を付与する（既存の値は上書き）。
export function setToolCallPreparations(
  response: GenerateContentResponse,
  preparations: readonly ToolCallPreparation[],
): void {
  preparationsByResponse.set(response, preparations);
}

// 【補足】チャンクに付与された準備中情報を返す。付与されていなければ空配列。
export function getToolCallPreparations(
  response: GenerateContentResponse,
): readonly ToolCallPreparation[] {
  return preparationsByResponse.get(response) ?? [];
}
