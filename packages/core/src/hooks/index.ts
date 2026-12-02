/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: hooks モジュールの公開窓口（バレル / barrel ファイル）。
// HookSystem・各種ランナー・設定一覧化・セッションスコープのフック管理・ユーティリティを
// まとめて再エクスポートする。packages/core/src/index.ts（パッケージ全体の公開 API）と
// packages/core/src/config/config.ts がここから import している。
// Java でいえば、パッケージの公開クラスを 1 か所に集めた facade のような位置付け。

// Export types
// 型をエクスポートする
// 【補足】`export *` は types.ts の全エクスポート（HookEventName 等の enum・型）をそのまま再公開する。
export * from './types.js';

// Export core components
// コアコンポーネントをエクスポートする
export { HookSystem } from './hookSystem.js';
export { HookRegistry } from './hookRegistry.js';
export { HookRunner } from './hookRunner.js';
export { HookAggregator } from './hookAggregator.js';
export { HookPlanner, hookEventSupportsMatcher } from './hookPlanner.js';
export { HookEventHandler } from './hookEventHandler.js';
export { createInstructionsLoadedCallback } from './instructionsLoadedCallback.js';
export { buildHooksListing, describeHookConfig } from './hooks-listing.js';
export type {
  HooksListing,
  HooksListingConfig,
  HooksListingDisabledReason,
  HooksListingOrigin,
  HooksListingRow,
} from './hooks-listing.js';

// Export new hook runners
// 新しいフックランナー（HTTP 型・関数型）をエクスポートする
export { HttpHookRunner } from './httpHookRunner.js';
export { FunctionHookRunner } from './functionHookRunner.js';

// Export session and async hook management
// セッション単位のフック管理と非同期フック管理をエクスポートする
export { SessionHooksManager } from './sessionHooksManager.js';
export type { SessionHookEntry } from './sessionHooksManager.js';
export { AsyncHookRegistry, generateHookId } from './asyncHookRegistry.js';
export {
  registerSkillHooks,
  unregisterSkillHooks,
} from './registerSkillHooks.js';

// Export utilities
// ユーティリティ（環境変数展開・URL 検証・表示用メタ情報・タイムアウト計算）をエクスポートする
export {
  interpolateEnvVars,
  interpolateHeaders,
  interpolateUrl,
  hasEnvVarReferences,
  extractEnvVarNames,
} from './envInterpolator.js';
export { UrlValidator, createUrlValidator } from './urlValidator.js';
export { HOOK_EVENT_DISPLAY, hookEventDisplay } from './hook-event-display.js';
export type { HookEventDisplayMeta } from './hook-event-display.js';
export {
  DEFAULT_COMMAND_HOOK_TIMEOUT_SECONDS,
  DEFAULT_HTTP_HOOK_TIMEOUT_SECONDS,
  DEFAULT_PROMPT_HOOK_TIMEOUT_SECONDS,
  DEFAULT_FUNCTION_HOOK_TIMEOUT_MS,
  describeHookTimeout,
  isLegacyMillisecondHookTimeout,
  resolveCommandHookTimeoutMs,
} from './hook-timeout.js';
export type {
  HookTimeoutDescription,
  HookTimeoutSource,
} from './hook-timeout.js';

// Export interfaces and enums
// インターフェースと列挙型をエクスポートする
// 【補足】`export type { ... }` は型情報だけを再公開し、実行時の JS には何も出力されない
// （verbatimModuleSyntax 設定下で必要な書き方）。`HooksConfigSource as ConfigSource` は別名での再公開。
export type { HookRegistryEntry } from './hookRegistry.js';
export { HooksConfigSource as ConfigSource } from './types.js';
export type { AggregatedHookResult } from './hookAggregator.js';
export type { HookEventContext } from './hookPlanner.js';
