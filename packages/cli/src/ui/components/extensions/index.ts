/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 拡張機能管理ダイアログ関連の公開 API をまとめて再エクスポートするバレル（barrel）ファイル。
// ダイアログ本体（ExtensionsManagerDialog）と、types.ts の定数・型を 1 か所から import できるようにする。
// `type` 付きの export は型だけの再エクスポートで、コンパイル後の JS には残らない。
// 【補足】なお DialogManager.tsx はこの index.ts を経由せず、ExtensionsManagerDialog.js を直接 import している。
export {
  ExtensionsManagerDialog,
  type StatusMessage,
} from './ExtensionsManagerDialog.js';
export type { ExtensionsManagerDialogProps } from './types.js';
export { MANAGEMENT_STEPS, EXTENSIONS_TABS } from './types.js';
export type { ExtensionsTab } from './types.js';
