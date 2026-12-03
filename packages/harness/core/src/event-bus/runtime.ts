/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { QueryEventBus } from './bus.js';
import { ConversationHandler } from './conversation/conversation-handler.js';
import { LlmHandler } from './llm/llm-handler.js';
import { createQueryStateStore, type QueryStateStore } from './state.js';
import { ToolHandler } from './tool/tool-handler.js';

// 【補足】このファイルの役割:
// イベントバス方式のエージェントループを動かすための「部品一式」を組み立てる。
// QueryEventBus（bus.ts）と状態ストア（state.ts）を生成し、Conversation / Llm / Tool の
// 3 ハンドラーを購読登録する。呼び出し元は query/query-stream.ts（options.eventBus が無い場合に生成）。
// Java でいう DI コンテナの組み立て（composition root）に相当する。

/**
 * One event bus, query state store and the three handlers; shareable across sessions.
 *
 * 日本語
 * 1 つのイベントバス、クエリ状態ストア、3 つのハンドラーのセット。複数セッションで共有してよい。
 *
 * 【補足】共有できるのは、イベントが queryId でルーティングされ、状態もクエリ単位でストアに分かれているため。
 */
export interface QueryEventRuntime {
  readonly bus: QueryEventBus;
  readonly store: QueryStateStore;
  dispose(): void;
}

// 【補足】dispose() は 3 ハンドラーの購読を解除する。生成したランタイムを使い終えたら呼ぶ。
export function createQueryEventBus(): QueryEventRuntime {
  const bus = new QueryEventBus();
  const store = createQueryStateStore();
  const unsubscribe = [
    new ConversationHandler(bus, store).register(),
    new LlmHandler(bus, store).register(),
    new ToolHandler(bus, store).register(),
  ];
  return {
    bus,
    store,
    dispose: () => {
      for (const off of unsubscribe) off();
    },
  };
}
