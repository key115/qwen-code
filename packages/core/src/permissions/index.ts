/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: permissions（ツール実行の権限管理）モジュールのバレル（barrel）ファイル。
// 配下の各ファイルの公開 API をまとめて再エクスポートし、`../permissions/index.js` から一括で import できるようにする。
// 主な内容:
//   - PermissionManager: 設定のルール（allow/ask/deny）からツール呼び出しの可否を判定する中心クラス
//   - rule-parser / shell-semantics: ルール文字列の解析と、シェルコマンドを操作単位に分解する処理
//   - autoMode / denialTracking: auto モード（分類器 LLM が自動で許可・拒否を判断）の判定と、拒否回数の追跡・フォールバック
//   - destructive-commands: 作業内容やインフラを破棄する破壊的なコマンド（git reset --hard、terraform destroy 等）の検出
// `export type { ... }` / `type Foo` 指定は型だけの再エクスポートで、コンパイル後の JS からは消える
// （verbatimModuleSyntax 有効時は型を明示的に区別する必要がある）。

export * from './types.js';
export * from './rule-parser.js';
export { PermissionManager } from './permission-manager.js';
export type { PermissionManagerConfig } from './permission-manager.js';
export { extractShellOperations } from './shell-semantics.js';
export type { ShellOperation } from './shell-semantics.js';
export {
  applyAutoModeDecision,
  confirmAutomaticReviewOnAllow,
  decorateAutoModeFallbackConfirmation,
  decorateClassifierUnavailableConfirmation,
  evaluateAutoMode,
  getAutoModeActionFingerprint,
  prepareAutoModeFallback,
  formatClassifierBlockMessage,
  formatClassifierUnavailableFallbackMessage,
  type AutoModeUnavailableReason,
  getAutoModePermissionDeniedReason,
  type AutoModeDecision,
  type FallbackToAskReason,
  type AutoModeOutcome,
  type EvaluateAutoModeInput,
  type PermissionDeniedReason,
  SAFE_TOOL_ALLOWLIST,
  isInSafeToolAllowlist,
  passesAcceptEditsFastPath,
  shouldFirePermissionDeniedForAutoMode,
  shouldClassifyAllShellForAutoMode,
  shouldForceAutoModeReviewForAllow,
  shouldRequireAutoModeReviewForAllow,
  shouldRunAutoModeForCall,
} from './autoMode.js';
export {
  type AutoModeDenialState,
  type DenialFallbackReason,
  AUTO_MODE_DENIAL_LIMITS,
  createDenialState,
  formatDenialStateLog,
  isApproveOutcome,
  isDenialFallbackReason,
  recordAllow,
  recordBlock,
  recordFallbackApprove,
  recordUnavailable,
  resetDenialState,
  shouldFallback,
} from './denialTracking.js';
export { MAX_TRANSCRIPT_MESSAGES } from './classifier-transcript.js';
export {
  isDestructiveCommand,
  extractLastUserPrompt,
  registerSessionCommit,
  clearSessionCommits,
  type DestructiveCommandResult,
} from './destructive-commands.js';
