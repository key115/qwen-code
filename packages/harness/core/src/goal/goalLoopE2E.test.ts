/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/* eslint-disable @typescript-eslint/no-explicit-any */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_GOAL_MAX_TURNS, GoalManager } from './GoalManager.js';
import { GoalStorage } from './GoalStorage.js';
import { GoalStatus } from './types.js';
import { selectContinuationKind } from './template-renderer.js';
import type { HookInput } from '../hooks/types.js';

import type { Config } from '../config/config.js';

// 【補足】このファイルの役割:
// - ゴールループ（/goal で設定した目的を達成するまで、Stop フックが停止を拒否してモデルに作業を続けさせる仕組み）を、
//   複数ターンにまたがる流れとして通しで検証する「E2E 風」テスト。実際の LLM は呼ばない。
// - goalLoopHook.test.ts が 1 回の判定を固定値のモックで見るのに対し、こちらは
//   1. 状態を持つシミュレーション版 GoalManager（createSimulatedGoalManager）で、ターン数の増加や
//      ステータス変更が次の判定に反映される流れを見る
//   2. 一部のテストでは本物の GoalManager + GoalStorage（一時ディレクトリ）を使う
// - 主なシナリオ: 完了宣言で停止許可 / 未完了なら継続 / 既定上限 100 で旧 20 ターン境界を越えても継続 /
//   full・sparse・wrap_up の切り替え / ハード上限での強制一時停止 / ユーザーの一時停止 / 完了→クリアの一連の流れ。

// 【補足】config.getGoalManager() をモック化し、テストごとに返す GoalManager を差し替える。
const mockGetGoalManager = vi.fn();
const config = { getGoalManager: mockGetGoalManager } as unknown as Config;

function makeHookInput(): HookInput {
  return {
    session_id: 'test-session',
    transcript_path: '/tmp/transcript',
    cwd: '/tmp',
    hook_event_name: 'Stop',
  };
}

/**
 * Creates a mock GoalManager that simulates the real GoalManager's behavior
 * for end-to-end testing of the goal loop flow.
 *
 * 日本語
 * ゴールループの流れを通しでテストするために、本物の GoalManager の振る舞いを真似るモックを作る。
 *
 * 【補足】
 * - goal はクロージャ（関数内のローカル変数を内側の関数が捕捉する仕組み）で保持され、
 *   recordTurn / setGoal / clearGoal などのモックがそれを書き換えるので、呼び出しをまたいで状態が変化する。
 * - goalLoopStopHook は本物（GoalManager.prototype）を借りており、this 経由でこれらのモックを呼ぶ。
 * - ハード上限（isOverHardTurnLimit）は maxTurns と同じ値で、猶予ターンは無い。
 * - renderTurnPrompt は本物の selectContinuationKind() を使い、`[種類] working on: 目的` という文字列を返す。
 *   テストはこの `[種類]` を見て、どのプロンプトが選ばれたかを判定する。
 * - _getInternalGoal はテストから内部状態を覗くための補助関数。
 */
function createSimulatedGoalManager(
  initialObjective: string,
  maxTurns?: number,
) {
  let goal: {
    id: string;
    objective: string;
    status: GoalStatus;
    turnsUsed: number;
    maxTurns?: number;
    timeUsedSeconds: number;
    createdAt: number;
    updatedAt: number;
  } | null = {
    id: 'e2e-goal-1',
    objective: initialObjective,
    status: GoalStatus.Active,
    turnsUsed: 0,
    maxTurns: maxTurns ?? DEFAULT_GOAL_MAX_TURNS,
    timeUsedSeconds: 0,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };

  return {
    goalLoopStopHook: GoalManager.prototype.goalLoopStopHook,
    refresh: vi.fn(),
    getGoal: vi.fn(() => goal),
    clearGoal: vi.fn(() => {
      goal = null;
      return true;
    }),
    renderContinuationPrompt: vi.fn(() =>
      goal ? `Continue working on: ${goal.objective}` : null,
    ),
    setGoal: vi.fn((params: { status?: GoalStatus }) => {
      if (goal && params.status !== undefined) {
        goal.status = params.status;
        goal.updatedAt = Date.now();
      }
      return goal;
    }),
    recordTurn: vi.fn(() => {
      if (!goal) return;
      if (goal.status !== GoalStatus.Active) return;
      goal.turnsUsed += 1;
      goal.updatedAt = Date.now();
    }),
    isOverTurnLimit: vi.fn(() => {
      if (!goal?.maxTurns) return false;
      return goal.turnsUsed >= goal.maxTurns;
    }),
    hardTurnLimit: vi.fn(() =>
      goal?.maxTurns ? goal.maxTurns : DEFAULT_GOAL_MAX_TURNS,
    ),
    isOverHardTurnLimit: vi.fn(() => {
      if (!goal) return false;
      const ceiling = goal.maxTurns
        ? goal.maxTurns
        : DEFAULT_GOAL_MAX_TURNS;
      return goal.turnsUsed >= ceiling;
    }),
    pauseForSafetyLimit: vi.fn(async () => {
      if (!goal || goal.status !== GoalStatus.Active) return false;
      goal.status = GoalStatus.Paused;
      goal.updatedAt = Date.now();
      return true;
    }),
    renderTurnLimitPrompt: vi.fn(() =>
      goal ? `Turn limit reached for: ${goal.objective}` : null,
    ),
    // Exercise the real cadence selector against the live goal state so the
    // end-to-end flow covers full / sparse / wrap-up switching, not just a
    // canned string.
    //
    // 日本語
    // 固定文字列ではなく、現在のゴール状態に対して本物の周期選択関数（selectContinuationKind）を動かす。
    // これにより、通しの流れの中で full / sparse / wrap-up の切り替えまで検証できる。
    renderTurnPrompt: vi.fn(() => {
      if (!goal) return null;
      const kind = selectContinuationKind(goal);
      return { kind, text: `[${kind}] working on: ${goal.objective}` };
    }),
    sessionId: 'test-session',
    _getInternalGoal: () => goal,
  };
}

describe('Goal Loop end-to-end flow', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('should allow stop when model has called update_goal(status="complete")', async () => {
    const mgr = createSimulatedGoalManager('Fix the critical bug');
    mockGetGoalManager.mockReturnValue(mgr as any);

    // Verify it blocks while Active (and records a turn)
    // Active の間は停止を拒否する（そしてターンを記録する）ことを確認する。
    const blockResult = await config.getGoalManager().goalLoopStopHook(makeHookInput());
    expect(blockResult!.decision).toBe('deny');
    expect(mgr.recordTurn).toHaveBeenCalled();

    // Simulate model calling update_goal(status="complete")
    // モデルが update_goal(status="complete") ツールを呼んだ状況を模擬する。
    mgr.setGoal({ status: GoalStatus.Complete });

    // Now the stop hook should allow
    // 今度は Stop フックが停止を許可するはず。
    const allowResult = await config.getGoalManager().goalLoopStopHook(makeHookInput());
    expect(allowResult!.decision).toBe('allow');
    expect(allowResult!.reason).toContain('completed');
    expect(mgr.clearGoal).toHaveBeenCalled();
  });

  it('should block stop when model has NOT called update_goal', async () => {
    const mgr = createSimulatedGoalManager('Implement the new feature');
    mockGetGoalManager.mockReturnValue(mgr as any);

    const result = await config.getGoalManager().goalLoopStopHook(makeHookInput());

    expect(result!.decision).toBe('deny');
    // First continuation turn carries the full instruction block.
    // 最初の継続ターンでは完全な指示ブロック（full）が送られる。
    expect(result!.modelInjection).toContain('[full]');
    expect(result!.modelInjection).toContain('working on');
    expect(mgr.recordTurn).toHaveBeenCalled();
    expect(mgr.renderTurnPrompt).toHaveBeenCalled();
  });

  // 【補足】本物の GoalManager と GoalStorage を使う回帰テスト。以前の既定上限は 20 ターンだったが、
  // 現在の既定は 100 ターン（DEFAULT_GOAL_MAX_TURNS）。maxTurns を指定しないゴールが 20 ターン目でも
  // 停止させられず Active のままであることを確認する。
  // expect の第 2 引数 `turn ${turn}` は失敗時のメッセージで、何ターン目で失敗したか分かるようにしている。
  it('keeps a default goal active through the old 20-turn boundary with the real manager', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'goal-loop-20-turns-'));
    try {
      const manager = new GoalManager(
        new GoalStorage(stateDir, 'real-manager-session'),
        'real-manager-session',
      );
      manager.setGoal({ objective: 'Cross the old turn boundary' });
      mockGetGoalManager.mockReturnValue(manager);

      for (let turn = 1; turn <= 20; turn++) {
        const result = await config.getGoalManager().goalLoopStopHook(makeHookInput());
        expect(result?.decision, `turn ${turn}`).toBe('deny');
      }

      expect(manager.getGoal()).toMatchObject({
        status: GoalStatus.Active,
        turnsUsed: 20,
        maxTurns: 100,
      });
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('drops to the sparse nudge on ordinary turns and warns before the auto-pause', async () => {
    // maxTurns 20 keeps the loop clear of the hard ceiling for this walk.
    // 上限 20 にしておけば、19 ターン分たどる間にハード上限に引っかからない。
    // 【補足】各ターンの modelInjection 先頭の `[種類]` を正規表現で取り出し kinds 配列に溜める。
    // 取り出せなければ 'none'。
    const mgr = createSimulatedGoalManager('Long running goal', 20);
    mockGetGoalManager.mockReturnValue(mgr as any);

    const kinds: string[] = [];
    for (let i = 0; i < 19; i++) {
      const result = await config.getGoalManager().goalLoopStopHook(makeHookInput());
      const injection = result!.modelInjection ?? '';
      kinds.push((injection.match(/^\[(\w+)\]/) || [])[1] ?? 'none');
    }

    // turn 1 full, 2-4 sparse, 6/11 refreshers, 17-19 wrap-up
    // 1 ターン目は full、2〜4 は sparse、6・11 ターン目は再確認の full、17〜19 は wrap-up。
    // 【補足】kinds は 0 始まりなので kinds[5] が 6 ターン目、slice(16, 19) が 17〜19 ターン目。
    expect(kinds[0]).toBe('full');
    expect(kinds[1]).toBe('sparse');
    expect(kinds[5]).toBe('full');
    expect(kinds.slice(16, 19)).toEqual(['wrap_up', 'wrap_up', 'wrap_up']);
    // The expensive full block is the exception, not the rule.
    // コストの高い full ブロックは例外であって、通常は sparse であるべき。
    expect(kinds.filter((k) => k === 'full').length).toBeLessThan(
      kinds.filter((k) => k === 'sparse').length,
    );
  });

  it('should force-pause and allow stop once maxTurns (the hard ceiling) is reached', async () => {
    // Set up goal with maxTurns of 2 — the hard ceiling equals maxTurns (no grace)
    // 上限 2 ターンのゴールを用意する。ハード上限は maxTurns と同じ（猶予なし）。
    const mgr = createSimulatedGoalManager('Refactor the module', 2);
    mockGetGoalManager.mockReturnValue(mgr as any);

    // First stop hook: records turn 1, still under the ceiling → deny with continuation
    // 1 回目の Stop フック: 1 ターン目を記録、まだ上限未満 → 継続プロンプト付きで停止拒否
    const result1 = await config.getGoalManager().goalLoopStopHook(makeHookInput());
    expect(result1!.decision).toBe('deny');

    // Second stop hook: records turn 2, reaches the hard ceiling → force-pause + allow
    // 2 回目の Stop フック: 2 ターン目を記録、ハード上限に到達 → 強制一時停止して停止を許可
    const result2 = await config.getGoalManager().goalLoopStopHook(makeHookInput());
    expect(result2!.decision).toBe('allow');
    expect(result2!.reason?.toLowerCase()).toContain('hard turn limit');
    expect(mgr.pauseForSafetyLimit).toHaveBeenCalled();
  });

  it('should allow stop after goal is paused by user', async () => {
    const mgr = createSimulatedGoalManager('Deploy to production');
    mockGetGoalManager.mockReturnValue(mgr as any);

    // Initially blocks
    // 最初は停止を拒否する。
    const blockResult = await config.getGoalManager().goalLoopStopHook(makeHookInput());
    expect(blockResult!.decision).toBe('deny');

    // Simulate user pausing the goal via /goal pause
    // ユーザーが /goal pause でゴールを一時停止した状況を模擬する。
    mgr.setGoal({ status: GoalStatus.Paused });

    // Stop hook should allow
    // Stop フックは停止を許可するはず。
    const allowResult = await config.getGoalManager().goalLoopStopHook(makeHookInput());
    expect(allowResult!.decision).toBe('allow');
    expect(allowResult!.reason?.toLowerCase()).toContain('paused');
  });

  it('should handle full lifecycle: active → complete → cleared', async () => {
    const mgr = createSimulatedGoalManager('Write unit tests');
    mockGetGoalManager.mockReturnValue(mgr as any);

    // Active → deny
    // 進行中 → 停止を拒否する
    expect((await config.getGoalManager().goalLoopStopHook(makeHookInput()))!.decision).toBe('deny');

    // Model calls update_goal → Complete
    // モデルが update_goal を呼ぶ → 完了状態へ
    mgr.setGoal({ status: GoalStatus.Complete });

    // Complete → allow (and clears goal)
    // 完了 → 停止許可（そしてゴールを消去）
    const result = await config.getGoalManager().goalLoopStopHook(makeHookInput());
    expect(result!.decision).toBe('allow');
    expect(mgr.clearGoal).toHaveBeenCalled();

    // After clearing, goal is null → allow
    // 消去後はゴールが null → 停止許可（reason なしの素の allow）
    const afterClear = await config.getGoalManager().goalLoopStopHook(makeHookInput());
    expect(afterClear).toEqual({ decision: 'allow' });
  });
});
