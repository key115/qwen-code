/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Core state manager for the Goal system.
 *
 * GoalManager owns the in-memory Goal state, orchestrates creation / update /
 * deletion, tracks elapsed wall-clock time, and auto-transitions to
 * `TurnLimited` when interaction turns exceed the configured maxTurns.
 *
 * 日本語
 * Goal システムの中核となる状態管理クラス。
 *
 * GoalManager はメモリ上の Goal 状態を所有し、作成・更新・削除を取りまとめ、経過した実時間（wall-clock）を記録し、
 * ターン数が設定された maxTurns を超えると自動的に `TurnLimited` へ遷移する。
 * 【注意: 実装との差異】GoalStatus に TurnLimited は存在しない。実装ではターン上限に達すると
 * pauseForSafetyLimit() により Paused へ遷移する（goalLoopStopHook 参照）。
 * 【補足】主な連携先:
 *   - ./GoalStorage.ts: Goal の JSON ファイル保存（セッション単位）
 *   - ./registerGoalHooks.ts → goalLoopStopHook(): ターン終了時に継続するか判定
 *   - ./template-renderer.ts: 継続プロンプトの生成
 *   - ../utils/events.js の coreEvents: GoalUpdated / GoalCleared イベントで UI（バッジ等）に通知
 * インスタンスは Config がセッションごとに保持し、config.getGoalManager() で取得される。
 */

import {
  type Goal,
  type GoalSetParams,
  type GoalLoopStopResult,
  GoalStatus,
  hasReachedGoalTurnLimit,
  isUnlimitedGoalTurns,
  validateObjective,
  validateMaxTurns,
  validateCreditsBudget,
  generateGoalId,
} from './types.js';
import type { HookInput } from '../hooks/types.js';
import type { GoalStorage } from './GoalStorage.js';
import { coreEvents } from '../utils/events.js';
import {
  renderContinuationTemplate,
  renderTurnLimitTemplate,
  renderSparseContinuationTemplate,
  renderWrapUpTemplate,
  selectContinuationKind,
  type ContinuationPromptKind,
} from './template-renderer.js';
import { AsyncMutex } from './mutex.js';
import { snapshotCustomContext } from '../utils/sessionIdContext.js';
import type {
  GoalChange,
  GoalClearOptions,
  GoalMutationContext,
  GoalMutationResult,
  GoalResumeOptions,
  GoalStateSnapshot,
} from './goal-change.js';

/**
 * Default safety ceiling for bounded goal-loop iterations.
 *
 * Every goal carries an explicit `maxTurns`: when the caller does not supply
 * one, DEFAULT_GOAL_MAX_TURNS is written into the goal at creation time so the
 * limit is always visible to the model (GetGoal / goal context) and to the
 * user (/goal status). Callers may explicitly choose `-1`, in which
 * case turn count never triggers an automatic pause; other terminal states
 * and resource limits continue to apply.
 *
 * 日本語
 * 上限付き Goal ループの反復回数に対する既定の安全上限。
 *
 * すべての Goal は明示的な `maxTurns` を持つ。呼び出し側が指定しなければ作成時に DEFAULT_GOAL_MAX_TURNS を書き込むので、
 * 上限は常にモデル（GetGoal / Goal コンテキスト）とユーザー（/goal status）から見える。
 * 呼び出し側は明示的に `-1` を選ぶこともでき、その場合はターン数による自動一時停止は起きない。
 * ただし、その他の終端状態やリソース上限は引き続き適用される。
 */
export const DEFAULT_GOAL_MAX_TURNS = 100;

// 【補足】GoalSetParams.creditsBudget の null（解除）を、Goal に保存する undefined（未設定）へ変換する。
function normalizeCreditsBudget(
  value: number | null | undefined,
): number | undefined {
  return value === null ? undefined : value;
}

// 【補足】1 セッションに 1 つの Goal を管理するクラス。主な公開メソッド:
//   - setGoal(): 作成・置き換え・部分更新
//   - markBlocked() / pauseForInterrupt() / pauseForSafetyLimit() / activateAfterResume(): 状態遷移
//   - clearGoal(): 削除
//   - goalLoopStopHook(): ターン終了時に「続けるか止めるか」を判定する Stop Hook 本体
// 状態遷移系メソッドは continuationLock（AsyncMutex）で直列化され、毎回 refresh() でディスクの最新状態を読み直してから変更する。
export class GoalManager {
  // 【補足】インスタンス生成をファクトリ関数経由にして、製品（ブランド）ごとにサブクラスへ差し替えられるようにしている。
  // Java の static ファクトリ＋差し替え可能な Supplier に近い。
  private static factory = (
    storage: GoalStorage,
    sessionId: string,
  ): GoalManager => new GoalManager(storage, sessionId);

  static create(storage: GoalStorage, sessionId: string): GoalManager {
    return GoalManager.factory(storage, sessionId);
  }

  /** Product installation affects new instances; session ownership stays in Config. （製品側のファクトリ設定は以後に作られるインスタンスに効く。どのセッションがどのインスタンスを持つかは Config が管理する） */
  // 【補足】戻り値は「元のファクトリに戻す」関数。自分が設定したファクトリのままのときだけ戻す（他が上書きしていたら触らない）。
  static setFactory(
    factory: (storage: GoalStorage, sessionId: string) => GoalManager,
  ): () => void {
    const previous = GoalManager.factory;
    GoalManager.factory = factory;
    return () => {
      if (GoalManager.factory === factory) GoalManager.factory = previous;
    };
  }

  // 【補足】GoalChange の before/after に入れる、凍結（Object.freeze）した状態のコピーを作る。
  private changeSnapshot(goal: Goal): GoalStateSnapshot {
    return Object.freeze({
      id: goal.id,
      status: goal.status,
      turnsUsed: goal.turnsUsed,
      maxTurns: goal.maxTurns,
      timeUsedSeconds: goal.timeUsedSeconds,
    });
  }

  // 【補足】操作結果と変更内容をまとめて返す。change と context も凍結し、受け取った側が書き換えられないようにする。
  private mutationResult<T>(
    value: T,
    change: GoalChange,
  ): GoalMutationResult<T> {
    return {
      value,
      change: Object.freeze({
        ...change,
        context: change.context
          ? Object.freeze({ ...change.context })
          : undefined,
      }),
    };
  }

  // 【補足】状態フィールド:
  //   - currentGoal: メモリ上の Goal（無ければ null）
  //   - goalMaxTurns: 新規 Goal に使う既定の maxTurns（setGoalMaxTurns で設定から変更可能）
  //   - goalStartTime: Active になった時刻。getGoal() で経過時間をリアルタイムに加算するのに使う
  //   - continuationLock / continuationTurnId: 継続ターンの排他制御と、どのターンが Goal ループの継続ターンかの記録
  private currentGoal: Goal | null = null;
  private goalMaxTurns = DEFAULT_GOAL_MAX_TURNS;
  private goalStartTime: number | null = null;
  private storage: GoalStorage;

  private continuationLock = new AsyncMutex();
  private continuationTurnId: string | null = null;

  // Wall clock accounting
  // 実時間（wall-clock）の集計用。どの Goal の時間をいつまで集計済みかを記録する。
  private wallClockLastAccountedAt: number = Date.now();
  private wallClockActiveGoalId: string | null = null;

  /** The session that owns this manager instance. （このマネージャーインスタンスを所有するセッション） */
  readonly sessionId: string;

  /**
   * Sync plan-mode active state into the persisted goal so that
   * `/goal resume` can restore plan after a process restart.
   *
   * 日本語
   * プランモードの有効状態を永続化された Goal に同期し、プロセス再起動後でも `/goal resume` でプランモードを復元できるようにする。
   */
  syncPlanState(active: boolean): void {
    if (!this.currentGoal) return;
    if (this.currentGoal.planWasActive === active) return;
    this.currentGoal.planWasActive = active;
    this.storage.save(this.currentGoal);
  }

  constructor(storage: GoalStorage, sessionId: string) {
    this.storage = storage;
    this.sessionId = sessionId;
    // Restore this session's persisted goal (if any). Goals are
    // session-scoped, so whatever is in this file belongs to us — a goal left
    // Active by a crashed process is picked up again on `--resume`.
    // （訳）このセッションの永続化済み Goal があれば復元する。Goal はセッション単位なので、このファイルの中身は自分のものであり、
    // クラッシュしたプロセスが Active のまま残した Goal も `--resume` で再び拾われる。
    this.currentGoal = this.storage.load();
  }

  // 【補足】新規 Goal の既定ターン上限を設定する。null なら DEFAULT_GOAL_MAX_TURNS に戻す。検証済みの値を返す。
  setGoalMaxTurns(maxTurns: number | null): number {
    const next = maxTurns ?? DEFAULT_GOAL_MAX_TURNS;
    validateMaxTurns(next);
    this.goalMaxTurns = next;
    return this.goalMaxTurns;
  }

  /**
   * Re-read the persisted goal from disk so out-of-band changes (external
   * cleanup, another process resuming this session) become visible to this
   * process. Wall-clock accounting is preserved while the same goal remains
   * active.
   *
   * 日本語
   * ディスクから永続化済みの Goal を読み直し、外部からの変更（外部での削除、別プロセスによるこのセッションの再開）を
   * このプロセスに反映する。同じ Goal が Active のままなら、実時間の集計は維持される。
   */
  refresh(): void {
    const persisted = this.storage.load({ fresh: true });
    const sameGoal =
      persisted !== null && persisted.id === this.currentGoal?.id;
    this.currentGoal = persisted;
    if (!sameGoal || persisted?.status !== GoalStatus.Active) {
      this.goalStartTime = null;
    }
    if (!sameGoal) {
      this.clearWallClockActiveGoal();
    }
  }

  /**
   * Create or update the current goal.
   *
   * Replacement vs. incremental update rules:
   *   - If a goal already exists **and** the caller supplies a new objective
   *     that differs from the existing one → full replacement (stats reset).
   *   - If the objective is identical or omitted → incremental update (stats
   *     preserved, only status / maxTurns / updatedAt change).
   *   - If no goal exists the caller **must** supply an objective.
   *
   * 日本語
   * 現在の Goal を作成または更新する。
   *
   * 置き換えと部分更新のルール:
   *   - Goal が既に存在し、**かつ**既存と異なる新しい目標が渡された → 完全な置き換え（統計をリセット）
   *   - 目標が同一または省略 → 部分更新（統計は維持し、status / maxTurns / updatedAt だけ変更）
   *   - Goal が存在しない場合、呼び出し側は目標を**必ず**指定しなければならない
   * 【補足】処理後はファイルに保存し、時間計測を開始／停止し、GoalUpdated イベントを発行する。
   * 呼び出し元: create_goal ツール、/goal コマンド、SDK の set_goal など（GoalTriggerSource 参照）。
   */
  setGoal(
    params: GoalSetParams,
    context?: GoalMutationContext,
  ): GoalMutationResult<Goal> {
    this.refresh();
    const before = this.currentGoal
      ? this.changeSnapshot(this.currentGoal)
      : null;
    const previousGoal = this.currentGoal ? { ...this.currentGoal } : null;

    // ── Validation ──────────────────────────────────────────────────────
    // （訳）入力の検証
    if (params.objective !== undefined) {
      validateObjective(params.objective);
    }
    if (params.maxTurns !== undefined) {
      validateMaxTurns(params.maxTurns);
    }
    if (params.creditsBudget !== undefined && params.creditsBudget !== null) {
      validateCreditsBudget(params.creditsBudget);
    }

    const now = Date.now();

    if (this.currentGoal) {
      const isNewObjective =
        params.objective !== undefined &&
        params.objective !== this.currentGoal.objective;

      if (isNewObjective) {
        // Full replacement – reset statistics.
        // 完全な置き換え — 統計をリセットする。
        // 【補足】customContext（推論用の識別情報）は、新たに渡されなければ前の Goal のものを引き継ぐ。
        this.currentGoal = {
          id: generateGoalId(),
          objective: params.objective!,
          status: params.status ?? GoalStatus.Active,
          maxTurns: params.maxTurns ?? this.goalMaxTurns,
          turnsUsed: 0,
          timeUsedSeconds: 0,
          creditsBudget:
            normalizeCreditsBudget(params.creditsBudget),
          creditsUsed: 0,
          createdAt: now,
          updatedAt: now,
          ...(params.customContext !== undefined ||
          previousGoal?.customContext !== undefined
            ? {
                customContext: snapshotCustomContext(
                  params.customContext ?? previousGoal?.customContext,
                ),
              }
            : {}),
        };
      } else {
        // Incremental update – preserve accumulated stats.
        // 部分更新 — 累積した統計は維持する。
        if (params.customContext !== undefined) {
          this.currentGoal.customContext = snapshotCustomContext(
            params.customContext,
          );
        }
        if (params.status !== undefined) {
          this.currentGoal.status = params.status;
        }
        if (params.maxTurns !== undefined) {
          this.currentGoal.maxTurns = params.maxTurns;
        }
        if (params.creditsBudget !== undefined) {
          // null explicitly clears the budget; omitted leaves it unchanged.
          // null は予算を明示的に解除する。省略時は変更しない。
          this.currentGoal.creditsBudget =
            normalizeCreditsBudget(params.creditsBudget);
        }
        this.currentGoal.updatedAt = now;
      }
    } else {
      // No existing goal – objective is mandatory.
      // 既存の Goal が無い — 目標の指定は必須。
      if (params.objective === undefined) {
        throw new Error('An objective is required when creating a new goal.');
      }
      this.currentGoal = {
        id: generateGoalId(),
        objective: params.objective,
        status: params.status ?? GoalStatus.Active,
        maxTurns: params.maxTurns ?? this.goalMaxTurns,
        turnsUsed: 0,
        timeUsedSeconds: 0,
        creditsBudget:
          normalizeCreditsBudget(params.creditsBudget),
        creditsUsed: 0,
        createdAt: now,
        updatedAt: now,
        ...(params.customContext !== undefined
          ? { customContext: snapshotCustomContext(params.customContext) }
          : {}),
      };
    }

    // ── Persist ─────────────────────────────────────────────────────────
    // （訳）ファイルへの永続化
    this.storage.save(this.currentGoal);

    // ── Time tracking ───────────────────────────────────────────────────
    // （訳）時間計測（Active なら計測開始、それ以外なら経過分を加算して停止）
    if (this.currentGoal.status === GoalStatus.Active) {
      this.goalStartTime = this.goalStartTime ?? now;
      this.markWallClockActiveGoal(this.currentGoal.id);
    } else {
      this.updateTimeUsed();
      this.goalStartTime = null;
    }

    // ── Emit event ──────────────────────────────────────────────────────
    // （訳）イベント発行（UI のバッジ表示などが購読する）
    coreEvents.emitGoalUpdated({
      sessionId: this.sessionId,
      goal: {
        id: this.currentGoal.id,
        objective: this.currentGoal.objective,
        status: this.currentGoal.status,
        turnsUsed: this.currentGoal.turnsUsed,
        maxTurns: this.currentGoal.maxTurns,
        timeUsedSeconds: this.currentGoal.timeUsedSeconds,
      },
    });

    return this.mutationResult(this.currentGoal, {
      operation: 'set',
      before,
      after: this.changeSnapshot(this.currentGoal),
      context,
    });
  }

  /**
   * Returns the current goal with real-time `timeUsedSeconds`.
   *
   * 日本語
   * リアルタイムの `timeUsedSeconds` を含む現在の Goal を返す。
   * 【注意: 実装との差異】この JSDoc は直後の isGoalActive ではなく getGoal() の説明が取り残されたもの【推測】。
   */
  /**
   * Whether a goal is currently active (status === Active) AND owned by this
   * session.
   *
   * Used by UI and tool-schema refresh paths that need to know whether the
   * autonomous goal loop is currently running.
   *
   * 日本語
   * Goal が現在アクティブ（status === Active）で、**かつ**このセッションが所有しているか。
   *
   * 自律的な Goal ループが動作中かを知る必要がある UI やツールスキーマ更新処理で使われる。
   * 【補足】`get` 付きなので getter（プロパティのように manager.isGoalActive で読む）。Goal はセッション単位なので所有判定は暗黙に満たされる。
   */
  get isGoalActive(): boolean {
    return this.currentGoal?.status === GoalStatus.Active;
  }

  /**
   * Status to surface in the UI goal badge.
   *
   * An Active or Paused goal owned by this session stays visible until it is
   * cleared or completed. Completed goals and goals owned by other sessions
   * surface nothing.
   *
   * 日本語
   * UI の Goal バッジに表示する状態。
   *
   * このセッションが所有する Active または Paused の Goal は、クリアされるか完了するまで表示され続ける。
   * 完了した Goal や他セッションの Goal は何も表示しない。
   * 【補足】実装上は Complete 以外のすべての状態（Blocked 等も含む）をそのまま返す。
   */
  getBadgeStatus(): GoalStatus | null {
    if (!this.currentGoal) return null;
    if (this.currentGoal.status === GoalStatus.Complete) return null;
    return this.currentGoal.status;
  }

  /**
   * Halt the goal loop because the agent reported an impasse. Accepted
   * directly (the three-turn rule is a prompt convention, not runtime
   * counting). Only an active goal can be blocked; reviving is the user's job.
   *
   * 日本語
   * エージェントが行き詰まりを報告したので Goal ループを停止する。報告はそのまま受け入れる
   * （「3 ターンルール」はプロンプト上の約束事で、実行時に数えてはいない）。
   * ブロックできるのはアクティブな Goal だけで、復帰させるのはユーザーの役目。
   * 【補足】update_goal ツールで status=blocked が指定されたときに呼ばれる【推測】。
   */
  async markBlocked(
    context?: GoalMutationContext,
  ): Promise<GoalMutationResult<boolean>> {
    const releaseLock = await this.acquireContinuationLock();
    try {
      this.refresh();
      if (!this.currentGoal || this.currentGoal.status !== GoalStatus.Active) {
        return { value: false };
      }

      const before = this.changeSnapshot(this.currentGoal);
      this.updateTimeUsed();
      this.currentGoal.status = GoalStatus.Blocked;
      this.currentGoal.updatedAt = Date.now();
      this.storage.save(this.currentGoal);

      this.clearWallClockActiveGoal();
      this.goalStartTime = null;

      coreEvents.emitGoalUpdated({
        sessionId: this.sessionId,
        goal: {
          id: this.currentGoal.id,
          objective: this.currentGoal.objective,
          status: this.currentGoal.status,
          turnsUsed: this.currentGoal.turnsUsed,
          maxTurns: this.currentGoal.maxTurns,
          timeUsedSeconds: this.currentGoal.timeUsedSeconds,
        },
        reason: 'blocked',
      });

      return this.mutationResult(true, {
        operation: 'block',
        before,
        after: this.changeSnapshot(this.currentGoal),
        context,
      });
    } finally {
      releaseLock();
    }
  }

  /**
   * The active goal's id without cloning the goal or recomputing elapsed time
   * — for callers that only need to correlate.
   *
   * 日本語
   * Goal を複製したり経過時間を再計算したりせずに、アクティブな Goal の ID だけを返す（対応付けだけが必要な呼び出し元向け）。
   */
  getGoalId(): string | undefined {
    return this.currentGoal?.id;
  }

  // 【補足】現在の Goal を返す。計測中（goalStartTime あり）なら、保存済みの timeUsedSeconds に現在までの経過秒を足した
  // コピーを返す（元オブジェクトは変更しない）。計測中でなければ内部オブジェクトをそのまま返す点に注意。
  getGoal(): Goal | null {
    if (this.currentGoal && this.goalStartTime) {
      return {
        ...this.currentGoal,
        timeUsedSeconds:
          this.currentGoal.timeUsedSeconds +
          Math.floor((Date.now() - this.goalStartTime) / 1000),
      };
    }
    return this.currentGoal;
  }

  /**
   * Removes the current goal entirely and wipes the persisted file.
   *
   * 日本語
   * 現在の Goal を完全に削除し、永続化ファイルも消す。GoalCleared イベントを発行する。
   *
   * @param options.reason - Why the goal was cleared ('completed' | 'user'). （クリアした理由）
   * @returns The clear result and its committed change, or value=false when absent. （クリア結果と確定した変更。Goal が無ければ value=false）
   */
  clearGoal(options?: GoalClearOptions): GoalMutationResult<boolean> {
    this.refresh();
    if (!this.currentGoal) return { value: false };
    this.updateTimeUsed();
    const clearedGoal = { ...this.currentGoal };
    this.currentGoal = null;
    this.goalStartTime = null;
    this.clearWallClockActiveGoal();
    this.continuationTurnId = null;
    this.storage.delete();

    coreEvents.emitGoalCleared({
      sessionId: this.sessionId,
      goalId: clearedGoal.id,
      timestamp: Date.now(),
      reason: options?.reason,
    });

    return this.mutationResult(true, {
      operation: 'clear',
      before: this.changeSnapshot(clearedGoal),
      after: null,
      context: options,
    });
  }

  /**
   * Record one interaction turn against the active goal.
   * Only the owner session accumulates turns.
   *
   * 日本語
   * アクティブな Goal に対してやり取りのターンを 1 回記録する。
   * ターンを積算するのは所有セッションだけ。
   * 【補足】goalLoopStopHook() が継続を決めたとき（stop を拒否したとき）に呼ばれる。
   */
  recordTurn(): void {
    this.refresh();
    if (!this.currentGoal) return;
    if (this.currentGoal.status !== GoalStatus.Active) return;

    this.currentGoal.turnsUsed += 1;
    this.currentGoal.updatedAt = Date.now();
    this.storage.save(this.currentGoal);

    // 每轮发布更新，宿主才能实时刷新已用轮次。
    // 用 getGoal() 携带实时用时，避免端上计时回退。
    // （訳）毎ターン更新を発行することで、ホスト側が使用ターン数をリアルタイムに更新できる。
    // getGoal() でリアルタイムの経過時間を載せ、クライアント側の時間表示が巻き戻らないようにする。
    const goal = this.getGoal();
    if (!goal) return;
    coreEvents.emitGoalUpdated({
      sessionId: this.sessionId,
      goal: {
        id: goal.id,
        objective: goal.objective,
        status: goal.status,
        turnsUsed: goal.turnsUsed,
        maxTurns: goal.maxTurns,
        timeUsedSeconds: goal.timeUsedSeconds,
      },
    });
  }

  /**
   * Returns `true` when the current goal has reached or exceeded its turn limit.
   * This is advisory only — it does not change the goal status.
   *
   * 日本語
   * 現在の Goal がターン上限に達した（または超えた）とき `true` を返す。
   * これは参考情報にすぎず、Goal の状態は変更しない。
   * 【補足】maxTurns が未設定（0 や undefined）なら false。-1（無制限）は hasReachedGoalTurnLimit 内で false になる。
   */
  isOverTurnLimit(): boolean {
    if (!this.currentGoal?.maxTurns) return false;
    return hasReachedGoalTurnLimit(
      this.currentGoal.turnsUsed,
      this.currentGoal.maxTurns,
    );
  }

  /**
   * The always-on hard iteration ceiling for the current goal.
   *
   * New goals always persist an explicit `maxTurns` (default
   * DEFAULT_GOAL_MAX_TURNS); the fallback below only covers legacy on-disk
   * goals created before the default was introduced.
   *
   * 日本語
   * 現在の Goal に常に適用される反復回数の絶対上限。
   *
   * 新しい Goal は必ず明示的な `maxTurns`（既定は DEFAULT_GOAL_MAX_TURNS）を保存する。
   * 下のフォールバックは、既定値が導入される前に作られたディスク上の古い Goal のためだけにある。
   */
  hardTurnLimit(): number {
    return this.currentGoal?.maxTurns ?? DEFAULT_GOAL_MAX_TURNS;
  }

  /**
   * Returns `true` once the goal has crossed its hard ceiling. Unlike
   * `isOverTurnLimit()` this is NOT advisory: the stop hook uses it to
   * force-pause the goal and allow the agent to stop.
   *
   * 日本語
   * Goal が絶対上限を超えたら `true` を返す。`isOverTurnLimit()` と違って参考情報ではなく、
   * Stop Hook はこれを使って Goal を強制一時停止し、エージェントの停止を許可する。
   */
  isOverHardTurnLimit(): boolean {
    if (!this.currentGoal) return false;
    return hasReachedGoalTurnLimit(
      this.currentGoal.turnsUsed,
      this.hardTurnLimit(),
    );
  }

  // ── Prompt rendering ───────────────────────────────────────────────────
  // （訳）プロンプトの描画

  /**
   * Render the continuation prompt (continuation template).
   * Used to inject into the model when auto-continuing after a turn.
   *
   * 日本語
   * 継続プロンプト（continuation テンプレート）を描画する。
   * ターン後に自動継続するとき、モデルへ注入するために使う。
   */
  renderContinuationPrompt(): string | null {
    if (!this.currentGoal) return null;
    const goal = this.getGoal()!;
    return renderContinuationTemplate(goal);
  }

  /**
   * Render the turn-limit prompt.
   *
   * 日本語
   * ターン上限プロンプトを描画する。
   */
  renderTurnLimitPrompt(): string | null {
    if (!this.currentGoal) return null;
    const goal = this.getGoal()!;
    return renderTurnLimitTemplate(goal);
  }

  /**
   * Render the prompt for the current continuation turn, picking the cadence
   * (full / sparse / wrap-up / turn-limit) from the goal's turn budget.
   *
   * This is what the Stop hook injects. Sending the full instruction block on
   * every turn would accumulate thousands of near-duplicate tokens over a long
   * loop, so only the first turn and a periodic refresher carry it.
   *
   * 日本語
   * 現在の継続ターン用のプロンプトを描画する。頻度（full / sparse / wrap-up / turn-limit）は Goal のターン予算から選ぶ。
   *
   * Stop Hook が注入するのはこれ。毎ターン指示ブロック全体を送ると長いループでほぼ重複したトークンが数千単位で積み上がるので、
   * 全体を載せるのは最初のターンと定期的なリフレッシュだけにしている。
   * 【補足】default 節の `const exhaustive: never = kind` は網羅性チェック。ContinuationPromptKind に新しい値が追加され、
   * case を書き忘れるとコンパイルエラーになる（Java の switch 式の網羅性チェックに相当）。
   */
  renderTurnPrompt(): { kind: ContinuationPromptKind; text: string } | null {
    if (!this.currentGoal) return null;
    const goal = this.getGoal()!;
    const kind = selectContinuationKind(goal);
    switch (kind) {
      case 'turn_limit':
        return { kind, text: renderTurnLimitTemplate(goal) };
      case 'wrap_up':
        return { kind, text: renderWrapUpTemplate(goal) };
      case 'full':
        return { kind, text: renderContinuationTemplate(goal) };
      case 'sparse':
        return { kind, text: renderSparseContinuationTemplate(goal) };
      default: {
        const exhaustive: never = kind;
        return exhaustive;
      }
    }
  }

  // ── Continuation Turn ID ────────────────────────────────────────────────
  // （訳）継続ターン ID

  // 【補足】Goal ループが自動で開始したターンの ID を覚えておく。takeContinuationTurn() は、そのターンが該当すれば
  // 記録を消して true を返す（1 回だけ消費できる）。ターン終了時に「これは Goal の継続ターンだったか」を判定するのに使う【推測】。
  markContinuationTurnStarted(turnId: string): void {
    this.continuationTurnId = turnId;
  }

  takeContinuationTurn(turnId: string): boolean {
    if (this.continuationTurnId === turnId) {
      this.continuationTurnId = null;
      return true;
    }
    return false;
  }

  // ── Finish Goal Turn ────────────────────────────────────────────────────
  // （訳）Goal ターンの終了処理

  finishGoalTurn(turnId: string, _turnCompleted: boolean): void {
    this.takeContinuationTurn(turnId);
  }

  // ── Continuation Lock ──────────────────────────────────────────────────
  // （訳）継続処理のロック（状態遷移を直列化する AsyncMutex。外部からも取得できる）

  async acquireContinuationLock(): Promise<() => void> {
    return this.continuationLock.acquire();
  }

  // ── Wall Clock Accounting ──────────────────────────────────────────────
  // （訳）実時間（wall-clock）の集計。最後に集計した時刻からの経過秒を求め、集計済み時刻を更新する

  wallClockDeltaSeconds(): number {
    return Math.floor((Date.now() - this.wallClockLastAccountedAt) / 1000);
  }

  markWallClockAccounted(): void {
    this.wallClockLastAccountedAt = Date.now();
  }

  markWallClockActiveGoal(goalId: string): void {
    this.wallClockActiveGoalId = goalId;
    this.wallClockLastAccountedAt = Date.now();
  }

  clearWallClockActiveGoal(): void {
    this.wallClockActiveGoalId = null;
  }

  getWallClockActiveGoalId(): string | null {
    return this.wallClockActiveGoalId;
  }

  // ── Pause / Resume ─────────────────────────────────────────────────────
  // （訳）一時停止・再開

  // 【補足】ユーザーの中断（Ctrl+C 等）で Active な Goal を Paused にする。経過時間を加算して保存し、GoalUpdated を発行する。
  async pauseForInterrupt(
    context?: GoalMutationContext,
  ): Promise<GoalMutationResult<boolean>> {
    const releaseLock = await this.acquireContinuationLock();
    try {
      this.refresh();
      if (!this.currentGoal || this.currentGoal.status !== GoalStatus.Active) {
        return { value: false };
      }

      // Wall clock accounting
      // 実時間の集計
      const before = this.changeSnapshot(this.currentGoal);
      const timeDelta = this.wallClockDeltaSeconds();
      if (timeDelta > 0) {
        this.currentGoal.timeUsedSeconds += timeDelta;
      }

      this.currentGoal.status = GoalStatus.Paused;
      this.currentGoal.updatedAt = Date.now();
      this.storage.save(this.currentGoal);

      this.clearWallClockActiveGoal();
      this.goalStartTime = null;

      coreEvents.emitGoalUpdated({
        sessionId: this.sessionId,
        goal: {
          id: this.currentGoal.id,
          objective: this.currentGoal.objective,
          status: this.currentGoal.status,
          turnsUsed: this.currentGoal.turnsUsed,
          maxTurns: this.currentGoal.maxTurns,
          timeUsedSeconds: this.currentGoal.timeUsedSeconds,
        },
      });

      return this.mutationResult(true, {
        operation: 'interrupt',
        before,
        after: this.changeSnapshot(this.currentGoal),
        context,
      });
    } finally {
      releaseLock();
    }
  }

  /**
   * Force-pause the goal because it crossed the hard iteration ceiling.
   *
   * Safety circuit breaker for the goal loop: unlike `pauseForInterrupt()`
   * (a user action), this is triggered by the stop hook to stop an
   * indefinitely-spinning goal. It transitions Active → Paused, persists, and
   * emits GoalUpdated so the badge reflects the paused state. The user can
   * `/goal resume` to deliberately continue.
   *
   * 日本語
   * 絶対的な反復上限を超えたので Goal を強制一時停止する。
   *
   * Goal ループの安全用サーキットブレーカー: ユーザー操作である `pauseForInterrupt()` と違い、これは Stop Hook が
   * 際限なく回り続ける Goal を止めるために起動する。Active → Paused へ遷移し、保存し、バッジに一時停止状態が反映されるよう
   * GoalUpdated を発行する。ユーザーは `/goal resume` で意図的に続行できる。
   *
   * @returns The pause result and its committed change, or value=false when inactive. （一時停止の結果と確定した変更。非アクティブなら value=false）
   */
  async pauseForSafetyLimit(): Promise<GoalMutationResult<boolean>> {
    const releaseLock = await this.acquireContinuationLock();
    try {
      this.refresh();
      if (!this.currentGoal || this.currentGoal.status !== GoalStatus.Active) {
        return { value: false };
      }

      const before = this.changeSnapshot(this.currentGoal);
      const timeDelta = this.wallClockDeltaSeconds();
      if (timeDelta > 0) {
        this.currentGoal.timeUsedSeconds += timeDelta;
      }

      this.currentGoal.status = GoalStatus.Paused;
      this.currentGoal.updatedAt = Date.now();
      this.storage.save(this.currentGoal);

      this.clearWallClockActiveGoal();
      this.goalStartTime = null;

      coreEvents.emitGoalUpdated({
        sessionId: this.sessionId,
        goal: {
          id: this.currentGoal.id,
          objective: this.currentGoal.objective,
          status: this.currentGoal.status,
          turnsUsed: this.currentGoal.turnsUsed,
          maxTurns: this.currentGoal.maxTurns,
          timeUsedSeconds: this.currentGoal.timeUsedSeconds,
        },
        reason: 'safety-limit',
      });

      return this.mutationResult(true, {
        operation: 'safety_limit',
        before,
        after: this.changeSnapshot(this.currentGoal),
      });
    } finally {
      releaseLock();
    }
  }

  /** 仅预算耗尽时按当前配置补充轮次，保留累计用量。 （ターン予算を使い切っているときだけ、現在の設定に従ってターンを補充する。累積使用量は維持する） */
  // 【補足】例: turnsUsed=100, goalMaxTurns=100 なら maxTurns を 200 にする（使用済み 100 ターンは残したまま、さらに 100 ターン使える）。
  private grantFreshTurnBudget(): boolean {
    if (!this.currentGoal || !this.isOverHardTurnLimit()) return false;
    this.currentGoal.maxTurns = isUnlimitedGoalTurns(this.goalMaxTurns)
      ? this.goalMaxTurns
      : this.currentGoal.turnsUsed + this.goalMaxTurns;
    return true;
  }

  /**
   * Reactivate a Paused goal.
   *
   * A Blocked goal is also accepted: the UpdateGoal "blocked" contract tells
   * the user to revive the goal with `/goal resume`, so the user-initiated
   * resume must be able to un-block it. Only this user-facing path accepts
   * Blocked; the agent cannot revive a blocked goal on its own.
   *
   * 用户显式恢复且轮次已耗尽时，按当前 goalMaxTurns 配置续额。
   * 模型侧 UpdateGoal 不得申请续额，避免绕过轮次上限。
   *
   * 日本語
   * Paused の Goal を再びアクティブにする。
   *
   * Blocked の Goal も受け付ける。UpdateGoal の "blocked" 契約はユーザーに `/goal resume` で Goal を復帰させるよう伝えるので、
   * ユーザー起点の再開でブロックを解除できなければならない。Blocked を受け付けるのはこのユーザー向けの経路だけで、
   * エージェントが自分でブロック済みの Goal を復帰させることはできない。
   *
   * ユーザーが明示的に再開し、かつターンを使い切っている場合は、現在の goalMaxTurns 設定に従って予算を補充する。
   * モデル側の UpdateGoal からは補充を要求できない。ターン上限を迂回されないようにするため。
   */
  async activateAfterResume(
    options?: GoalResumeOptions,
  ): Promise<GoalMutationResult<boolean>> {
    const releaseLock = await this.acquireContinuationLock();
    try {
      this.refresh();
      if (!this.currentGoal) {
        this.clearWallClockActiveGoal();
        return { value: false };
      }

      const before = this.changeSnapshot(this.currentGoal);
      const previousStatus = this.currentGoal.status;
      if (
        previousStatus !== GoalStatus.Paused &&
        previousStatus !== GoalStatus.Blocked
      ) {
        if (previousStatus === GoalStatus.Active) {
          this.markWallClockActiveGoal(this.currentGoal.id);
        } else {
          this.clearWallClockActiveGoal();
        }
        return { value: false };
      }

      this.currentGoal.status = GoalStatus.Active;
      const turnBudgetExtended =
        options?.grantFreshBudget === true && this.grantFreshTurnBudget();
      this.currentGoal.updatedAt = Date.now();
      this.goalStartTime = Date.now();
      this.storage.save(this.currentGoal);

      this.markWallClockActiveGoal(this.currentGoal.id);

      coreEvents.emitGoalUpdated({
        sessionId: this.sessionId,
        goal: {
          id: this.currentGoal.id,
          objective: this.currentGoal.objective,
          status: this.currentGoal.status,
          turnsUsed: this.currentGoal.turnsUsed,
          maxTurns: this.currentGoal.maxTurns,
          timeUsedSeconds: this.currentGoal.timeUsedSeconds,
        },
      });

      return this.mutationResult(true, {
        operation: 'resume',
        before,
        after: this.changeSnapshot(this.currentGoal),
        context: options,
        turnBudgetExtended,
      });
    } finally {
      releaseLock();
    }
  }

  /**
   * Built-in Stop hook handler for goal mode.
   *
   * This hook is invoked when the agent is about to stop. It evaluates
   * the goal status to determine if the agent should continue iterating
   * or allow the stop to proceed.
   *
   * Each time the hook denies a stop (goal still active), it records one
   * interaction turn against the goal.
   *
   * Bounded `maxTurns` values are hard stop limits: once a goal reaches one the
   * hook force-pauses it and allows the stop. Explicitly unlimited goals skip
   * that turn-count pause while all other halt and resource-limit states remain
   * effective.
   *
   * 日本語
   * Goal モード用の組み込み Stop Hook ハンドラー。
   *
   * エージェントが停止しようとするときに呼ばれ、Goal の状態を評価して、エージェントに反復を続けさせるか停止を許可するかを決める。
   *
   * Hook が停止を拒否する（Goal がまだアクティブ）たびに、Goal に対してターンを 1 回記録する。
   *
   * 上限付きの `maxTurns` は絶対的な停止上限で、到達すると Hook は Goal を強制一時停止して停止を許可する。
   * 明示的に無制限とした Goal はターン数による一時停止をスキップするが、その他の停止状態やリソース上限は引き続き有効。
   * 【補足】判定の流れ:
   *   1. Goal なし → allow（停止を許可）
   *   2. Complete → Goal をクリアして allow
   *   3. Paused / Blocked / UsageLimited / BudgetLimited → allow
   *   4. Active → recordTurn() でターンを加算
   *   5. 絶対上限に到達 → pauseForSafetyLimit() で Paused にして allow
   *   6. それ以外 → deny（停止を拒否）し、modelInjection に継続プロンプトを入れて次のターンを始めさせる
   * なお 5 があるため、上限付き Goal では template-renderer の turn_limit 種別がこの経路で選ばれることは実質ない【推測】。
   */
  async goalLoopStopHook(
    _input: HookInput,
    _options?: { signal: AbortSignal },
  ): Promise<GoalLoopStopResult> {
    // Re-read persisted state so out-of-band changes (external cleanup, another
    // process resuming this session) are honored before deciding to block.
    // （訳）永続化された状態を読み直し、外部からの変更（外部での削除、別プロセスによるこのセッションの再開）を、停止を拒否するか決める前に反映する。
    this.refresh();
    const goal = this.getGoal();

    // No goal → allow stop
    // Goal なし → 停止を許可
    if (!goal) {
      return { decision: 'allow' };
    }
    const effectiveMaxTurns = this.hardTurnLimit();

    // Goal completed (model called update_goal(status="complete")) → clear and allow stop.
    // Goal 完了（モデルが update_goal(status="complete") を呼んだ）→ クリアして停止を許可
    if (goal.status === GoalStatus.Complete) {
      this.clearGoal({
        reason: 'completed',
        triggerSource: 'stop_hook',
      });
      // 【補足】NonNullable<T> は T から null/undefined を除いた型。outcome?（省略可能）の中身の型を取り出すために使っている。
      const outcome: NonNullable<GoalLoopStopResult['outcome']> = {
        goalId: goal.id,
        status: 'complete',
        reason: 'completed',
        continuationKind: 'none',
        turnsUsed: goal.turnsUsed,
        maxTurns: effectiveMaxTurns,
        timeUsedSeconds: goal.timeUsedSeconds,
        turnLimitReached: hasReachedGoalTurnLimit(
          goal.turnsUsed,
          effectiveMaxTurns,
        ),
      };
      return {
        outcome,
        decision: 'allow',
        reason: 'Goal completed via update_goal tool',
      };
    }

    // Paused by user → allow stop
    // ユーザーが一時停止した → 停止を許可
    if (goal.status === GoalStatus.Paused) {
      const outcome: NonNullable<GoalLoopStopResult['outcome']> = {
        goalId: goal.id,
        status: 'paused',
        reason: 'paused',
        continuationKind: 'none',
        turnsUsed: goal.turnsUsed,
        maxTurns: effectiveMaxTurns,
        timeUsedSeconds: goal.timeUsedSeconds,
        turnLimitReached: hasReachedGoalTurnLimit(
          goal.turnsUsed,
          effectiveMaxTurns,
        ),
      };
      return { outcome, decision: 'allow', reason: 'Goal paused by user' };
    }

    // Blocked / usage-limited / budget-limited → allow stop. These halt states
    // are set via the SDK control plane or by budget/quota exhaustion; only an
    // explicit user action (/goal resume or an external set) can revive them.
    // （訳）Blocked / 使用量上限 / 予算上限 → 停止を許可する。これらの停止状態は SDK の制御プレーン、または予算・クォータの枯渇によって設定され、
    // 明示的なユーザー操作（/goal resume や外部からの set）でしか復帰できない。
    if (
      goal.status === GoalStatus.Blocked ||
      goal.status === GoalStatus.UsageLimited ||
      goal.status === GoalStatus.BudgetLimited
    ) {
      const outcome: NonNullable<GoalLoopStopResult['outcome']> = {
        goalId: goal.id,
        status: goal.status,
        reason: goal.status,
        continuationKind: 'none',
        turnsUsed: goal.turnsUsed,
        maxTurns: effectiveMaxTurns,
        timeUsedSeconds: goal.timeUsedSeconds,
        turnLimitReached: hasReachedGoalTurnLimit(
          goal.turnsUsed,
          effectiveMaxTurns,
        ),
      };
      return {
        outcome,
        decision: 'allow',
        reason: `Goal halted: ${goal.status}`,
      };
    }

    // Goal still active — record one interaction turn
    // Goal はまだアクティブ — ターンを 1 回記録する
    this.recordTurn();

    // Hard ceiling reached → force-pause and allow stop. This is the always-on
    // circuit breaker that prevents unbounded credit burn when the model keeps
    // refusing to complete (e.g. dead-waiting on a background workflow).
    // （訳）絶対上限に到達 → 強制一時停止して停止を許可する。これは常時有効のサーキットブレーカーで、
    // モデルが完了を拒み続ける場合（例: バックグラウンドのワークフローを延々と待ち続ける）にクレジットが際限なく消費されるのを防ぐ。
    if (this.isOverHardTurnLimit()) {
      await this.pauseForSafetyLimit();
      const pausedGoal = this.getGoal() ?? goal;
      const outcome: NonNullable<GoalLoopStopResult['outcome']> = {
        goalId: pausedGoal.id,
        status: 'paused',
        reason: 'safety_limit',
        continuationKind: 'none',
        turnsUsed: pausedGoal.turnsUsed,
        maxTurns: effectiveMaxTurns,
        timeUsedSeconds: pausedGoal.timeUsedSeconds,
        turnLimitReached: true,
      };
      return {
        outcome,
        decision: 'allow',
        reason: `Goal auto-paused after reaching the hard turn limit (${this.hardTurnLimit()} turns). Use /goal resume to continue.`,
      };
    }

    // Pick the prompt cadence for this turn: the full instruction block only on
    // the first continuation turn and a periodic refresher, a short nudge in
    // between, and a wrap-up prompt as the budget runs out. Re-injecting the full
    // block every turn would pile up near-duplicate tokens for the whole loop.
    // （訳）このターンのプロンプト頻度を選ぶ: 指示ブロック全体は最初の継続ターンと定期的なリフレッシュのときだけ、
    // その間は短い促し、予算が尽きかけたら wrap-up プロンプト。毎ターン全体を再注入するとループ全体でほぼ重複したトークンが積み上がる。
    const prompt = this.renderTurnPrompt();
    const continuedGoal = this.getGoal() ?? goal;

    const outcome: NonNullable<GoalLoopStopResult['outcome']> = {
      goalId: continuedGoal.id,
      status: 'active',
      reason: 'active_continue',
      continuationKind: prompt?.kind ?? 'none',
      turnsUsed: continuedGoal.turnsUsed,
      maxTurns: effectiveMaxTurns,
      timeUsedSeconds: continuedGoal.timeUsedSeconds,
      turnLimitReached: hasReachedGoalTurnLimit(
        continuedGoal.turnsUsed,
        effectiveMaxTurns,
      ),
    };

    // 【補足】decision: 'deny' は「停止を拒否＝続けよ」の意味。Hook 実行側は modelInjection の文字列を次のユーザーメッセージとしてモデルに送る【推測】。
    return {
      outcome,
      decision: 'deny',
      reason:
        'Goal still active - model has not called update_goal(status="complete")',
      modelInjection: prompt?.text ?? undefined,
    };
  }

  // ── Private helpers ─────────────────────────────────────────────────────
  // （訳）非公開ヘルパー

  // 【補足】計測開始時刻（goalStartTime）から現在までの経過秒を timeUsedSeconds に加算する。呼び出し後に goalStartTime を null にするのは呼び出し側の責任。
  private updateTimeUsed(): void {
    if (this.currentGoal && this.goalStartTime) {
      this.currentGoal.timeUsedSeconds += Math.floor(
        (Date.now() - this.goalStartTime) / 1000,
      );
    }
  }
}
