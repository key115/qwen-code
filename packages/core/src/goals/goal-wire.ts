/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ゴール機能のうち「通信路（wire）に乗るデータ形式」に関する型・定数・パーサーだけを
// 選んで再エクスポートする軽量なエントリポイント。
// package.json の exports で `@qwen-code/qwen-code-core/goalWire` というサブパスとして公開され、
// packages/cli や packages/acp-bridge から参照される（tsconfig / vitest.config のエイリアスもこのファイルを指す）。
// goals/index.ts（バレル）を経由すると runtime やツール実装まで読み込まれてしまうため、
// プロトコル定義だけが欲しい利用側の読み込みコストと依存を小さく保つ目的と考えられる【推測】。
// `type X` 付きの再エクスポートは型のみ（実行時には消える）、無しは値（関数・定数）。
export {
  GOAL_PAUSE_REASON_COMMAND,
  GOAL_STATE_VERSION,
  goalRequiresExactPermit,
  type GoalActivity,
  type GoalControlRequest,
  type GoalExpectedVersion,
  type GoalRecord,
  type GoalSnapshotV2,
  type GoalStateCause,
  type GoalStateRecordPayloadV2,
  type GoalStateResponse,
  type GoalStatus,
  type GoalTerminalProposal,
  type GoalTurnPermit,
  type TranscriptCursor,
} from './goal-protocol.js';
export {
  parseGoalSnapshotV2,
  parseGoalStateCause,
  parseGoalStateRecordPayloadV2,
} from './goal-reducer.js';
export {
  isGoalCheckpointBookkeepingRecord,
  projectGoalCard,
  type GoalCard,
  type GoalCardKind,
} from './goal-card.js';
