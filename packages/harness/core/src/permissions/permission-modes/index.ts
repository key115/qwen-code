/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Permission mode behaviour for this host. Mode *names* come from
 * `../manager/decision/index.js` — import `PermissionModes` / `PermissionMode`
 * from there, and everything else from here.
 *
 * 日本語
 * このホストにおける権限モード（permission mode）の振る舞いをまとめた入口。
 * モードの「名前」は `../manager/decision/index.js` 側で定義されているので、
 * `PermissionModes` / `PermissionMode` はそちらから import し、それ以外はここから import する。
 */

// 【補足】このファイルの役割: permission-modes ディレクトリの公開 API をまとめる
// バレルファイル（barrel file。Java のパッケージ公開クラスを 1 か所に集めるイメージ）。
// - modes.ts: モードの判定・遷移（Shift+Tab で回す順序など）・プランモード時のメッセージ
// - display.ts: TUI 上でのモード表示（タイトル・記号・色）
// packages/harness/core/src/index.ts や CLI の UI コンポーネントがここ経由で利用する。

export {
  PERMISSION_MODE_CYCLE,
  PLAN_MODE_BLOCKED_MESSAGE,
  PLAN_MODE_FORCE_EXITED_MESSAGE,
  BYPASS_PERMISSIONS_DISABLED_MESSAGE,
  AUTO_MODE_UNSUPPORTED_MESSAGE,
  permissionModeQueueEffect,
  getNextPermissionMode,
  isAcceptEditsMode,
  isAutoMode,
  isDefaultMode,
  isDontAskMode,
  isPlanStateBlockedByMode,
  isYoloMode,
  parsePermissionMode,
  resolveEffectiveMode,
} from './modes.js';

export {
  WORK_STATE_COLORS,
  permissionModeColor,
  permissionModeDescription,
  permissionModeShortTitle,
  permissionModeSymbol,
  permissionModeTitle,
  type PermissionModeDisplay,
} from './display.js';
