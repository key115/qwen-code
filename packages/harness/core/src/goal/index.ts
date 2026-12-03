/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: goal モジュールの公開窓口（バレルファイル）。型・GoalManager・GoalStorage・
// 排他ロック（AsyncMutex）・プロンプトテンプレートの描画関数などを再エクスポートする。
// 外部（packages/harness/core/src/config/config.ts、CLI の /goal コマンド等）はここ経由で import する。

export * from './types.js';
export { GoalManager, DEFAULT_GOAL_MAX_TURNS } from './GoalManager.js';
export { GoalStorage } from './GoalStorage.js';
export { AsyncMutex } from './mutex.js';
export {
  escapeXmlText,
  renderContinuationTemplate,
  renderTurnLimitTemplate,
  renderSparseContinuationTemplate,
  renderWrapUpTemplate,
  renderFirstTurnTemplate,
  renderObjectiveUpdatedSteering,
  wrapUntrustedObjective,
  selectContinuationKind,
  GOAL_PROMPT_CADENCE,
  type ContinuationPromptKind,
} from './template-renderer.js';

export { renderGoalKickoffPrompt } from './kickoff.js';

export type {
  GoalChange,
  GoalMutationResult,
  GoalMutationContext,
  GoalClearOptions,
  GoalResumeOptions,
  GoalStateSnapshot,
  GoalTriggerSource,
  GoalStateReason,
} from './goal-change.js';
