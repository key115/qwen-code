/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Permission queue UI integration.
 *
 * Provides the bridge between the core permission handler chain and
 * the React UI layer:
 * - PermissionQueueStore: observable queue implementing PermissionQueueOps
 * - usePermissionQueue: React hook for subscribing to queue changes
 * - PermissionQueueProvider: React context provider
 */
// 権限要求キューを UI に組み込む。
// コアの権限ハンドラー群と React UI をつなぐのは、PermissionQueueOps を実装し変更を監視できるキュー PermissionQueueStore、変更を購読する React フック usePermissionQueue、React コンテキストを提供する PermissionQueueProvider の三つ。
// 【補足】このファイルの役割: permissions ディレクトリの公開窓口（バレルファイル。Java のパッケージの public API 一覧に近い）。
// 外部からは個々のファイルではなくここから import すると、内部のファイル構成を変えても呼び出し側に影響しにくい。
// 全体の流れ: core のツール実行が「ユーザー確認が必要」と判断 → askHandler がキューに積む →
// React の確認ダイアログ（PermissionQueue など）が usePermissionQueue で表示 → ユーザーの回答で Promise が解決し、ツール実行が再開する。
// `export type { ... }` は型だけを再エクスポートする構文で、実行時の JavaScript には何も残らない。

export type {
  QueueChangeListener,
  PermissionQueueStore,
} from './permissionQueueStore.js';
export { createPermissionQueueStore } from './permissionQueueStore.js';

export {
  usePermissionQueue,
  useOptionalPermissionQueue,
  usePermissionQueueItems,
} from './usePermissionQueue.js';

export {
  PermissionQueueProvider,
  usePermissionQueueStore,
  useOptionalPermissionQueueStore,
} from './PermissionQueueContext.js';
export type { PermissionQueueProviderProps } from './PermissionQueueContext.js';

// 【補足】確認ダイアログを描画する React コンポーネント本体。
export { PermissionQueue } from './PermissionQueue.js';
