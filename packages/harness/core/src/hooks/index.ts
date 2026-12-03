/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: hooks モジュールの公開窓口（barrel ファイル）。
// ユーザー設定（settings.json）やプラグインで定義された「フック（hook）」—
// ツール実行前後・セッション開始/終了などのイベント時に外部コマンドや HTTP を呼ぶ仕組み — の
// 主要クラス・型をここからまとめて再エクスポートする。
// packages/harness/core/src/index.ts などがここ経由で HookSystem 等を取り込む。
// Java でいうパッケージの public API を 1 か所に集約した facade のようなもの。

// Export types
// 型定義を再エクスポートする
export * from './types.js';

// Export core components
// 中核コンポーネントを再エクスポートする
// 【補足】HookSystem（全体の入口）→ HookEventHandler（イベント処理）→ HookPlanner（実行計画）→
// HookRunner（実際の実行）→ HookAggregator（結果の集約）という流れで協調する。HookRegistry は設定から
// フック定義を集めて保持する。
export { HookSystem } from './hookSystem.js';
export { HookRegistry } from './hookRegistry.js';
export { HookRunner } from './hookRunner.js';
export { HookAggregator } from './hookAggregator.js';
export { HookPlanner } from './hookPlanner.js';
export { HookEventHandler } from './hookEventHandler.js';
export {
  composeRewakeNotification,
  extractDynamicRewakeSummary,
  flushPendingAsyncRewakeHooks,
  ASYNC_REWAKE_FLUSH_TIMEOUT_MS,
} from './hookEventHandler.js';
export {
  hookOutputSchema,
  normalizeHookOutput,
  validateHookOutput,
} from './hookOutputSchema.js';

// Export interfaces and enums
// インターフェースと列挙型を再エクスポートする
// 【補足】`export type { ... }` は型だけを再エクスポートする TypeScript 構文で、実行時の JS には残らない。
export type { HookRegistryEntry } from './hookRegistry.js';
export { ConfigSource } from './types.js';
export type { AggregatedHookResult } from './hookAggregator.js';
export type { ValidatedHookOutput } from './hookOutputSchema.js';
export { hasBlockingResult } from './hookAggregator.js';
export type { HookEventContext } from './hookPlanner.js';

// Export hook coordinator implementations
// フックコーディネーター（hook coordinator）の実装を再エクスポートする
export {
  NoopHookCoordinator,
  DefaultHookCoordinator,
  SubagentHookCoordinator,
} from './coordinators.js';

// Export session hooks utilities
// セッション単位のフック（スキル/エージェントのフロントマターで定義されるもの）用ユーティリティ
export {
  registerFrontmatterHooks,
  clearFrontmatterHooks,
} from './sessionHooks.js';

// Export structured hook events emitter
// フックの開始/進行/完了を構造化イベントとして通知するエミッターを再エクスポートする
export {
  hookEvents,
  HookEventEmitter,
  setAllHookEventsEnabled,
  type HookStartedEvent,
  type HookProgressEvent,
  type HookResponseEvent,
} from './hookEvents.js';

export { createHookConfigurationRef } from './hookConfigurationRef.js';
