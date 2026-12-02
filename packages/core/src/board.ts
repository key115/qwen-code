/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// A dedicated subpath keeps the board dependency chain out of ACP startup.
// 専用のサブパスにすることで、board（タスクボード）関連の依存チェーンを ACP 起動時の読み込みから外す。
//
// 【補足】このファイルの役割: `@qwen-code/qwen-code-core/board` サブパス
// （packages/core/package.json の exports "./board"）の公開窓口（バレルファイル）。
// チームエージェント用のタスクボード（board-tasks.ts）と問い合わせ（asks.ts）の API だけを再エクスポートする。
// 主な利用元: packages/cli/src/commands/board.ts、board/context.ts、board/render.ts。
// パッケージルート（index.ts）経由だとコア全体が評価されて起動が遅くなるため、
// 必要な部分だけを読み込めるよう分離している。`type X` は型のみの再エクスポート（実行時には消える）。
export { assertSafeName } from './agents/team/board-lock.js';
export {
  claimBoardTask,
  completeBoardTask,
  createBoardTask,
  listBoardTasks,
  pruneBoardTasks,
  type BoardTaskRecord,
  type BoardTaskStatus,
} from './agents/team/board-tasks.js';
export {
  answerAsk,
  createAsk,
  declineAsk,
  getAsk,
  listAsks,
  pruneAsks,
  type AskRecord,
  type AskState,
} from './agents/team/asks.js';
