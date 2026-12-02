/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 旧ステップ型 UI の各ステップコンポーネントを再エクスポートするバレルファイル。
// 【補足】現在の本番コードで使われているのは UninstallConfirmStep のみ（views/ExtensionActionsView.tsx が
// 個別ファイルを直接 import）。その他のステップはテストからのみ参照されている（2026-12 時点の Grep 結果）。
export { ExtensionListStep } from './ExtensionListStep.js';
export { ExtensionDetailStep } from './ExtensionDetailStep.js';
export { ActionSelectionStep } from './ActionSelectionStep.js';
export { UninstallConfirmStep } from './UninstallConfirmStep.js';
export { ScopeSelectStep } from './ScopeSelectStep.js';
