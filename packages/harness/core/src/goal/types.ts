/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Type definitions and validation helpers for the Goal system.
 *
 * A Goal represents a high-level user objective that the agent works toward.
 * Goals track interaction turns, elapsed time, and lifecycle status.
 *
 * 日本語
 * Goal（ゴール）システムの型定義とバリデーション用ヘルパー。
 * Goal はエージェントが取り組むユーザーの高レベルな目標を表す。
 * Goal はやり取りのターン数、経過時間、ライフサイクル状態を記録する。
 *
 * 【補足】Goal 機能の概要: ユーザーが `/goal <目標>` などで目標を登録すると、エージェントが 1 ターン終わるたびに
 * Stop Hook（./registerGoalHooks.ts → GoalManager.goalLoopStopHook）が働き、目標が未達なら
 * 継続用プロンプトを注入して自動的に次のターンを始める（goal loop）。ターン数・クレジット予算の上限で止まる。
 * 状態は ./GoalStorage.ts でディスク（JSON）に保存され、./GoalManager.ts が全体を管理する。
 */

import type { HookOutput } from '../hooks/types.js';
import type { ContinuationPromptKind } from './template-renderer.js';

/** Lifecycle status of a Goal. （Goal のライフサイクル状態） */
// 【補足】TypeScript の文字列 enum。値（'active' 等）がそのままディスクに保存される。
// Complete 以外にも BudgetLimited は終端状態。Paused / Blocked / UsageLimited は再開（resume）できる【推測】。
export enum GoalStatus {
  Active = 'active',
  Paused = 'paused',
  /** The agent reported being stuck; auto-continuation is halted. （エージェントが行き詰まったと報告した状態。自動継続は停止される） */
  Blocked = 'blocked',
  /** The account ran out of quota/credits mid-goal. （Goal の途中でアカウントのクォータ／クレジットが尽きた状態） */
  UsageLimited = 'usage_limited',
  /** The goal's credits budget was exhausted. Terminal. （Goal に設定したクレジット予算を使い切った状態。終端（以後は進まない）） */
  BudgetLimited = 'budget_limited',
  Complete = 'complete',
}

/** Explicit sentinel for a Goal whose interaction turns are not capped. （ターン数に上限がない Goal を明示するための番兵値（sentinel）） */
export const UNLIMITED_GOAL_TURNS = -1;

/** A persistent Goal record. （永続化される Goal のレコード） */
export interface Goal {
  /** Unique identifier (timestamp + random suffix). （一意な ID（タイムスタンプ＋ランダムな接尾辞）） */
  id: string;
  /** Human-readable objective description. （人が読める目標の説明） */
  objective: string;
  /** Current lifecycle status. （現在のライフサイクル状態） */
  status: GoalStatus;
  /** Optional upper bound on interaction turns. -1 explicitly means unlimited. （ターン数の上限（任意）。-1 は明示的に無制限を意味する） */
  maxTurns?: number;
  /** Number of interaction turns used so far. （これまでに使ったターン数） */
  turnsUsed: number;
  /** Wall-clock time spent on this goal (seconds). （この Goal に費やした実時間（秒）） */
  timeUsedSeconds: number;
  /** Creation timestamp in milliseconds since epoch. （作成時刻（エポックからのミリ秒）） */
  createdAt: number;
  /** Last-updated timestamp in milliseconds since epoch. （最終更新時刻（エポックからのミリ秒）） */
  updatedAt: number;
  /** Whether plan mode was active when the goal was last persisted. （最後に保存したときにプランモードが有効だったか） */
  planWasActive?: boolean;
  /** Optional credits budget for this goal (opt-in via SDK credits_budget). （この Goal のクレジット予算（任意。SDK の credits_budget で有効化）） */
  creditsBudget?: number;
  /** Credits consumed by this goal so far (absent on legacy goal files). （この Goal がこれまでに消費したクレジット（古い Goal ファイルには無い）） */
  creditsUsed?: number;
  /**
   * Opaque per-turn identity captured when the goal was created. Goal kickoff
   * turns inherit it so a goal that outlives its originating turn keeps the
   * same inference identity.
   *
   * 日本語
   * Goal 作成時に取り込んだ、ターンごとの不透明な（中身を解釈しない）識別情報。
   * Goal のキックオフターンはこれを引き継ぐので、元のターンが終わった後も Goal は同じ推論用の識別情報を使い続ける。
   */
  customContext?: Readonly<Record<string, string>>;
}

/** Parameters accepted when creating or updating a Goal. （Goal の作成・更新時に受け付けるパラメータ） */
export interface GoalSetParams {
  /** New objective text. （新しい目標テキスト） */
  objective?: string;
  /** New status value. （新しい状態） */
  status?: GoalStatus;
  /** Maximum interaction turns (positive integer or -1 for unlimited). （最大ターン数（正の整数、または無制限を表す -1）） */
  maxTurns?: number;
  /**
   * Credits budget for this goal. A positive number sets/updates the budget;
   * explicit `null` clears it; omitted leaves it unchanged.
   *
   * 日本語
   * この Goal のクレジット予算。正の数なら設定・更新し、明示的な `null` なら解除、省略なら変更しない。
   * 【補足】undefined（省略）と null（解除）を区別する TypeScript でよく使う 3 値の表現。
   */
  creditsBudget?: number | null;
  /** Per-turn identity snapshot to carry into goal kickoff turns. （Goal のキックオフターンへ引き継ぐ、ターンごとの識別情報のスナップショット） */
  customContext?: Readonly<Record<string, string>>;
}

/**
 * Validate that an objective string is non-empty after trimming.
 *
 * 日本語
 * 目標文字列が前後の空白除去後に空でないことを検証する。
 *
 * @throws {Error} If the objective is empty or whitespace-only. （目標が空、または空白のみの場合）
 */
export function validateObjective(objective: string): void {
  if (!objective || objective.trim().length === 0) {
    throw new Error('Goal objective must be a non-empty string.');
  }
}

/**
 * Validate that maxTurns is a positive safe integer or -1 for unlimited.
 *
 * 日本語
 * maxTurns が正の安全な整数（Number.isSafeInteger）か、無制限を表す -1 であることを検証する。
 *
 * @throws {Error} If maxTurns is neither a positive safe integer nor -1. （正の安全な整数でも -1 でもない場合）
 */
export function validateMaxTurns(maxTurns: number): void {
  if (maxTurns === UNLIMITED_GOAL_TURNS) return;
  if (!Number.isSafeInteger(maxTurns) || maxTurns <= 0) {
    throw new Error(
      `Goal maxTurns must be a positive safe integer or -1, received ${maxTurns}.`,
    );
  }
}

/** Whether a turn limit explicitly disables the turn-count ceiling. （ターン上限の値が「上限なし」を明示しているか） */
export function isUnlimitedGoalTurns(maxTurns: number): boolean {
  return maxTurns === UNLIMITED_GOAL_TURNS;
}

/** Whether the supplied usage has exhausted a bounded turn limit. （上限ありのターン制限に、使用ターン数が達したか） */
export function hasReachedGoalTurnLimit(
  turnsUsed: number,
  maxTurns: number,
): boolean {
  return !isUnlimitedGoalTurns(maxTurns) && turnsUsed >= maxTurns;
}

/**
 * Validate that creditsBudget is a positive finite number.
 *
 * 日本語
 * creditsBudget が正の有限数であることを検証する。
 *
 * @throws {Error} If creditsBudget is not a positive finite number. （正の有限数でない場合）
 */
export function validateCreditsBudget(creditsBudget: number): void {
  if (!Number.isFinite(creditsBudget) || creditsBudget <= 0) {
    throw new Error(
      `Goal creditsBudget must be a positive number, received ${creditsBudget}.`,
    );
  }
}

/**
 * Generate a unique Goal ID composed of the current timestamp and a random
 * hexadecimal suffix to avoid collisions.
 *
 * 日本語
 * 現在時刻と 16 進数のランダムな接尾辞を組み合わせた一意な Goal ID を生成する（衝突回避のため）。
 * 例: "1764720000000-a1b2c3"
 */
export function generateGoalId(): string {
  const timestamp = Date.now();
  const suffix = Math.random().toString(16).slice(2, 8);
  return `${timestamp}-${suffix}`;
}

/** Stop decision with a detached snapshot of the evaluated Goal state. （Stop 判定の結果と、評価時点の Goal 状態の切り離されたスナップショット） */
// 【補足】GoalManager.goalLoopStopHook() の戻り値。HookOutput（Hook 共通の出力: 継続するか、注入するプロンプト等）に
// outcome（なぜ止まった／続けたか）を追加したもの。`${GoalStatus}` はテンプレートリテラル型で、
// enum の値（'active' 等）の文字列ユニオン型を意味する。
export interface GoalLoopStopResult extends HookOutput {
  outcome?: {
    goalId: string;
    status: `${GoalStatus}`;
    reason:
      | 'active_continue'
      | 'completed'
      | 'paused'
      | 'safety_limit'
      | 'blocked'
      | 'usage_limited'
      | 'budget_limited';
    continuationKind: 'none' | ContinuationPromptKind;
    turnsUsed: number;
    maxTurns: number;
    timeUsedSeconds: number;
    turnLimitReached: boolean;
  };
}
