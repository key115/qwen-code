/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Public API for the agent engine module.
 *
 * SDK 投影原语、压缩管线、模型路由、生命周期观察者，以及 SessionQueryRunner /
 * TUI 共用的类型。
 *
 * 日本語
 * エージェントエンジンモジュールの公開 API。
 * SDK 向け投影（projection）のプリミティブ、圧縮パイプライン、モデルルーティング、
 * ライフサイクルオブザーバー、そして SessionQueryRunner と TUI が共用する型を再エクスポートする。
 */

// 【補足】このファイルの役割:
// engine/ 配下や関連モジュールの公開シンボルをまとめて再エクスポートする「バレル（barrel）」ファイル。
// 利用側（主に packages/harness/cli の sessionQueryRunner.ts など）は
// 個々のファイルではなくここ（さらに上位の @qwen-code/core エントリ）から import する。
// Java でいう package の公開窓口に近いが、ESM では `export { ... } from` で明示的に列挙する必要がある。
// `export type` は型だけの再エクスポートで、実行時の JS には残らない。

// SDK projection helpers — shared by SessionQueryRunner and headless slash handler
// SDK 投影ヘルパー（内部メッセージを SDK 出力形式へ変換する）。SessionQueryRunner と headless のスラッシュハンドラーが共用する
export {
  cloneUsageForSdkOutput,
  projectCompactUsageForSdk,
  cloneUsageForSdkResult,
  cloneUsageWithDefaults,
  deriveSdkProjectionUuid,
  isSyntheticTranscriptMessage,
  maskModelUsageForSdkOutput,
  projectModelStreamEventForSdk,
  projectModelMessageForSdk,
  parseSdkInputBlock,
  projectInputBlockForSdk,
  projectUserInputForSdk,
  projectCompactBoundaryForSdk,
  shouldEmitChildAssistantBlock,
  splitAssistantForSdk,
  splitUserForSdk,
} from './headless-projection.js';

// Types
// 型定義
export type {
  QueryEngineSlashCommandContext,
  QueryEngineSlashCommandHandler,
  ToolRegistryFactory,
} from './types.js';
export type {
  HookBeforeResult,
  HookAfterResult,
} from '../core/hook-coordinator-types.js';

// Compression pipeline
// 圧縮パイプライン（コンテキストウィンドウ節約のため会話履歴を要約・圧縮する仕組み）
export { CompressionPipeline } from '../compression-v2/pipeline.js';
export type { CompressionRequestModel } from '../compression-v2/types.js';
export { finalizePostCompact } from '../compression-v2/post-compact-finalize.js';
export type {
  FinalizePostCompactArgs,
  FinalizePostCompactResult,
} from '../compression-v2/post-compact-finalize.js';
export { applyPostCompact } from '../compression-v2/apply-post-compact.js';
export type { ApplyPostCompactCallbacks } from '../compression-v2/apply-post-compact.js';

export type { HookCoordinatorAdapter } from '../core/hook-coordinator-types.js';

// Query lifecycle observers
// クエリのライフサイクルオブザーバー（開始・終了・エラーを観察する拡張ポイント）
export {
  QueryLifecycleRunner,
  DEFAULT_LIFECYCLE_OBSERVER_TIMEOUT_MS,
  type QueryLifecycleContext,
  type QueryLifecycleObserver,
  type QueryLifecycleRunnerOptions,
} from './query-lifecycle-observer.js';
export type { QueryBusinessContext } from '../core/query-business-context.js';
