/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 「ゴール（goal）」機能（エージェントが長期目標を持って複数ターン自律的に進める仕組み）の
// バレル（まとめ再エクスポート）ファイル。packages/core/src/index.ts の `export * from './goals/index.js'` 経由でパッケージ外へ公開される。
// 主な構成:
//   - goal-protocol: データ型・定数の定義 / goal-reducer: 状態遷移（reduce）と入力のパース
//   - goal-persistence: 永続化 / goal-card・goal-legacy-cards: UI 表示用カードへの投影
//   - goal-evidence・goal-verifier・goal-tool-result-provenance: 達成判定の根拠（エビデンス）と検証
//   - goal-runtime: 実行時の制御 / goal-tools: ProposeGoalTool などのツール
//   - goal-turn-context: ターン単位の許可を伝える AsyncLocalStorage / goal-continuation-prompt: 継続ターン用プロンプト生成
// 型だけのものは `export type { ... }` で再エクスポートしている（verbatimModuleSyntax 設定下で必要）。
export * from './goal-protocol.js';
export {
  GoalConflictError,
  GoalInvalidTransitionError,
  elapsedActiveTime,
  parseGoalControlRequest,
  parseGoalSnapshotV2,
  parseGoalStateCause,
  parseGoalStateRecordPayloadV2,
  reduceGoalControl,
  reduceGoalTurnFinished,
} from './goal-reducer.js';
export type {
  GoalControlTransition,
  GoalTurnFinishedTransition,
} from './goal-reducer.js';
export * from './goal-persistence.js';
export * from './goal-legacy-cards.js';
export {
  isGoalCheckpointBookkeepingRecord,
  projectGoalCard,
} from './goal-card.js';
export type { GoalCard, GoalCardKind } from './goal-card.js';
export * from './goal-evidence.js';
export * from './goal-tool-result-provenance.js';
export * from './goal-verifier.js';
export * from './goal-runtime.js';
export {
  applyPendingGoalProposal,
  formatProposeGoalRecoveryFailed,
  formatProposeGoalRecoveryNotStarted,
  ProposeGoalTool,
} from './goal-tools.js';
export type { PendingGoalProposal } from './goal-tools.js';
export { goalTurnContext } from './goal-turn-context.js';
export {
  buildGoalContinuationParts,
  renderGoalContinuationPrompt,
  renderGoalContinuationTurn,
} from './goal-continuation-prompt.js';
export type {
  GoalContinuationPromptInput,
  GoalContinuationTurn,
  GoalContinuationUsage,
} from './goal-continuation-prompt.js';
