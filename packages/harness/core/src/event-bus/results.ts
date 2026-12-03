/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { HandlerName } from './events.js';
import type { TaskStartedFacts } from './task-start.js';

// 【補足】このファイルの役割:
// 各ハンドラーの handle() が返す「処理結果」の型を定義する（event-handler.ts の EventHandler 参照）。
// 実際に意味のある結果を返すのは conversation だけで、最初のモデル要求時に
// タスク開始の事実（TaskStartedFacts, task-start.ts）を返す。llm / tool / query は void。
// HandlerResultMap はハンドラー名 → 結果型の対応表で、ジェネリクスで source と result の組み合わせを保証する。

export interface ConversationResult {
  readonly taskStarted?: TaskStartedFacts;
}

export interface HandlerResultMap {
  conversation: ConversationResult | void;
  llm: void;
  tool: void;
  query: void;
}

export interface HandlerResult<H extends HandlerName = HandlerName> {
  /** Which handler produced it; attribution only. （どのハンドラーが生成したか。記録用のみ） */
  source: H;
  result: HandlerResultMap[H];
}

// 【補足】events.ts の AnyBusEvent と同じ書き方で、全ハンドラー分の HandlerResult のユニオン型を作る。
export type AnyHandleResult = {
  [H in HandlerName]: HandlerResult<H>;
}[HandlerName];
