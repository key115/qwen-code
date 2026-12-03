/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Goal の状態変更（作成・一時停止・再開・クリア等）を記述するための型定義。
// GoalManager の各操作は GoalMutationResult（結果値＋変更内容 GoalChange）を返し、
// 呼び出し側（CLI の /goal コマンド、SDK、通知処理など）は before/after のスナップショットを見て
// 「何が・なぜ・誰によって」変わったかをユーザーへの通知やイベント送出に使う。

import type { Goal } from './types.js';

// 【補足】状態変更を引き起こした入口。slash_* は TUI のスラッシュコマンド、sdk_* は SDK の制御リクエスト、
// *_tool はモデルが呼ぶツール（create_goal / update_goal）、stop_hook はターン終了時の Goal ループ Hook。
export type GoalTriggerSource =
  | 'goal_manager'
  | 'create_goal_tool'
  | 'update_goal_tool'
  | 'slash_set'
  | 'slash_pause'
  | 'slash_resume'
  | 'slash_clear'
  | 'stop_hook'
  | 'user_interrupt'
  | 'session_reset'
  | 'exit_plan_mode'
  | 'sdk_resume'
  | 'sdk_set'
  | 'sdk_clear';

// 【補足】状態変更の理由（ユーザー操作・エージェントの判断・完了・置き換え・安全上限・中断・セッションリセット・行き詰まり）。
export type GoalStateReason =
  | 'user'
  | 'agent'
  | 'completed'
  | 'replacement'
  | 'safety_limit'
  | 'user_interrupt'
  | 'session_reset'
  | 'blocked';

/** Detached state at a committed Goal operation boundary. （確定した Goal 操作の境界時点での、切り離された状態） */
// 【補足】Pick<Goal, ...> は Goal 型から指定したプロパティだけを抜き出した型。Readonly で読み取り専用にしている。
// 「切り離された（detached）」とは、元の Goal オブジェクトが後で変更されてもこのスナップショットは変わらないという意味。
export type GoalStateSnapshot = Readonly<
  Pick<Goal, 'id' | 'status' | 'turnsUsed' | 'maxTurns' | 'timeUsedSeconds'>
>;

// 【補足】変更操作に添える文脈情報（誰が・なぜ）。GoalChange.context として結果に記録される。
export interface GoalMutationContext {
  triggerSource?: GoalTriggerSource;
  reason?: GoalStateReason;
}

export interface GoalClearOptions extends GoalMutationContext {
  /** Reason exposed by the GoalCleared business notification. （GoalCleared 業務通知で公開される理由） */
  reason?: 'completed' | 'user';
  /** More specific operation cause, such as session reset. （セッションリセットなど、より具体的な操作の原因） */
  cause?: GoalStateReason;
}

// 【補足】再開時のオプション。grantFreshBudget=true ならターン数の予算を新たに付与し直す（上限到達で止まった Goal の再開用）【推測】。
export interface GoalResumeOptions extends GoalMutationContext {
  grantFreshBudget?: boolean;
}

// 【補足】1 回の状態変更の記録。operation（操作種別）、before/after（変更前後のスナップショット。存在しなければ null）、
// context（誰が・なぜ）、turnBudgetExtended（ターン予算が延長されたか）を持つ。
export interface GoalChange {
  readonly operation:
    | 'set'
    | 'block'
    | 'clear'
    | 'interrupt'
    | 'safety_limit'
    | 'resume';
  readonly before: GoalStateSnapshot | null;
  readonly after: GoalStateSnapshot | null;
  readonly context?: Readonly<
    GoalMutationContext & { cause?: GoalStateReason }
  >;
  readonly turnBudgetExtended?: boolean;
}

// 【補足】ジェネリクス型 T は操作本来の戻り値（例: 作成した Goal）。change は実際に状態が変わったときだけ入る。
export interface GoalMutationResult<T> {
  readonly value: T;
  readonly change?: GoalChange;
}
