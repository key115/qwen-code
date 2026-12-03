/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ui/state ディレクトリのフォーカス管理関連 API をまとめて再エクスポート
// （re-export）する入口（バレルファイル、barrel file）。
// AppFocusStateMachine.ts（状態機械本体）と AppFocusContext.tsx（React から使うための
// Provider とフック）を、利用側が 1 か所から import できるようにする。
// `type X` 付きの名前は型だけのエクスポートで、実行時の JavaScript には残らない。

export {
  AppFocusStateMachine,
  type AppFocusEvent,
  type AppFocusSnapshot,
  type BaseFocus,
  type EffectiveFocus,
  type FocusChangeListener,
  type OverlayFocus,
} from './AppFocusStateMachine.js';

export {
  AppFocusProvider,
  useAppFocus,
  useAppFocusContextSync,
  useAppFocusMachine,
} from './AppFocusContext.js';
