/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { QueryEventBus } from './bus.js';
import type { AnyBusEvent } from './events.js';
import type { AnyHandleResult } from './results.js';
import type { QueryStateStore } from './state.js';

// 【補足】このファイルの役割:
// イベントバス（event-bus/bus.ts の QueryEventBus）に接続する「ハンドラー」の共通インターフェースを定義する。
// 実装は ConversationHandler（conversation/conversation-handler.ts）、LlmHandler（llm/llm-handler.ts）、
// ToolHandler（tool/tool-handler.ts）の 3 つ。event-bus/runtime.ts の createQueryEventBus() が
// それぞれを new して register() を呼び、バスに購読登録する。
// Java でいえば「リスナーインターフェース + そのファクトリ」に相当する。

/**
 * Registers its subscriptions and returns the matching unsubscribe.
 *
 * 日本語
 * 自分の購読（subscription）をバスに登録し、それを解除する関数を返す。
 *
 * 【補足】register() の戻り値 `() => void` は「購読解除関数」。runtime.ts の dispose() でまとめて呼ばれる。
 * handle() はバスから届いたイベント 1 件を処理する本体。同期で結果を返しても Promise を返してもよい。
 */
export interface EventHandler {
  register(): () => void;
  handle(event: AnyBusEvent): AnyHandleResult | Promise<AnyHandleResult>;
}

// 【補足】バスと状態ストアを受け取ってハンドラーを生成する関数の型（ファクトリ）。
export type EventHandlerFactory = (
  bus: QueryEventBus,
  store: QueryStateStore,
) => EventHandler;
