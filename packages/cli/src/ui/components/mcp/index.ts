/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: MCP 管理 UI（components/mcp ディレクトリ）の公開 API をまとめて再エクスポートする
// バレル（barrel）ファイル。利用側は個別ファイルではなくここから import できる。
// 【推測】現状 packages/cli/src 内ではこの index.ts 経由の import は見当たらず、DialogManager.tsx などは
// './mcp/MCPManagementDialog.js' を直接 import している。
// 【補足】ESM では import パスに `.js` 拡張子を付ける（TS ソースでもビルド後の JS ファイル名で書く）。

// Main Dialog
// メインのダイアログ
export { MCPManagementDialog } from './MCPManagementDialog.js';

// Steps
// 各ステップ（画面）コンポーネント
export { ServerListStep } from './steps/ServerListStep.js';
export { ServerDetailStep } from './steps/ServerDetailStep.js';
export { ToolListStep } from './steps/ToolListStep.js';
export { ToolDetailStep } from './steps/ToolDetailStep.js';
export { ResourceListStep } from './steps/ResourceListStep.js';
export { ResourceDetailStep } from './steps/ResourceDetailStep.js';

// Types
// 型定義（`export type` は型のみの再エクスポートで、実行時には何も出力されない）
export type {
  MCPManagementDialogProps,
  MCPServerDisplayInfo,
  MCPToolDisplayInfo,
  MCPPromptDisplayInfo,
  MCPResourceDisplayInfo,
  ServerListStepProps,
  ServerDetailStepProps,
  ToolListStepProps,
  ToolDetailStepProps,
  ResourceListStepProps,
  ResourceDetailStepProps,
  MCPManagementStep,
} from './types.js';

// Constants
// 定数（ステップ識別子）の再エクスポート
export { MCP_MANAGEMENT_STEPS } from './types.js';
