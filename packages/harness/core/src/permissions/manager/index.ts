/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: permissions/manager モジュールの公開窓口（バレルファイル）。
// - PermissionManager: 権限モード（default/plan/auto-edit/yolo など）の定義と判定の中核
// - SessionPermissionManager: セッション単位で判定・確認（ask）・記憶を束ねるクラス
// - SettingsManagedPolicy: 設定ファイル由来の企業/組織ポリシー
// 外部からはこの index.ts 経由で import され、内部ファイル構成を隠す役割がある。
export * from './types.js';
export {
  PermissionManager,
  createPermissionModes,
  type SessionPermissionContext,
} from './permission-manager.js';
export { SessionPermissionManager } from './session-permission-manager.js';
export {
  SettingsManagedPolicy,
} from './managed-policy.js';
