/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/* eslint-disable @typescript-eslint/no-explicit-any */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { GoalManager } from './GoalManager.js';
import { GoalStatus } from './types.js';
import type { HookInput } from '../hooks/types.js';
import type { Config } from '../config/config.js';

// 【補足】このファイルの役割:
// - GoalManager.goalLoopStopHook()（registerGoalHooks.ts で Stop イベントに登録されるランタイムフック）の
//   判定ロジックを単体で検証する。Stop イベントは「モデルがこのターンを終えて停止しようとした」タイミングで発火する。
// - 戻り値の decision の意味:
//   - 'allow' … 停止を許可する（ゴール無し・完了・一時停止・安全上限到達）
//   - 'deny'  … 停止を拒否し、modelInjection（継続プロンプト）をモデルに差し込んで次のターンを自動開始する
// - モックの工夫: GoalManager の本物のメソッド goalLoopStopHook だけを prototype から借り、
//   それが内部で呼ぶ getGoal / recordTurn / renderTurnPrompt などは vi.fn() に差し替える。
//   こうすると「フックの分岐判断」だけを、ファイル I/O やプロンプト生成から切り離して検証できる。
// - config.getGoalManager() も mockGetGoalManager に差し替え、各テストで返すモックを切り替えている。

// 【補足】Config のスタブ。getGoalManager() だけを持つ。
const mockGetGoalManager = vi.fn();
const config = { getGoalManager: mockGetGoalManager } as unknown as Config;

// 【補足】Stop イベントのフック入力（HookInput）を作る。session_id 等はフックに渡される共通項目。
function makeHookInput(overrides?: Partial<HookInput>): HookInput {
  return {
    session_id: 'test-session',
    transcript_path: '/tmp/transcript',
    cwd: '/tmp',
    hook_event_name: 'Stop',
    ...overrides,
  };
}

// 【補足】GoalManager のモックを作る。引数 goal が getGoal() の戻り値になる（null ならゴール無し）。
// `ReturnType<typeof makeGoal>` は「makeGoal 関数の戻り値の型」を取り出す型演算。
// goalLoopStopHook だけは本物（GoalManager.prototype のメソッド）なので、mgr.goalLoopStopHook() として
// 呼ぶと this が mgr になり、mgr のモック群を内部で使う。
// 既定値: 上限未到達（isOverTurnLimit=false）、安全上限未到達（isOverHardTurnLimit=false）、
// renderTurnPrompt は sparse 種別の継続プロンプトを返す。
function makeMockGoalManager(goal: ReturnType<typeof makeGoal> | null) {
  return {
    goalLoopStopHook: GoalManager.prototype.goalLoopStopHook,
    refresh: vi.fn(),
    getGoal: vi.fn().mockReturnValue(goal),
    clearGoal: vi.fn().mockReturnValue(true),
    renderContinuationPrompt: vi
      .fn()
      .mockReturnValue('Continue working on the goal.'),
    renderTurnLimitPrompt: vi
      .fn()
      .mockReturnValue('Turn limit reached, consider wrapping up.'),
    // The hook asks for one prompt and the manager picks the cadence
    // (full / sparse / wrap-up / turn-limit) internally.
    // フックはプロンプトを 1 つ要求するだけで、どの種類（full / sparse / wrap-up / turn-limit）にするかは
    // GoalManager が内部で選ぶ。
    renderTurnPrompt: vi
      .fn()
      .mockReturnValue({
        kind: 'sparse',
        text: 'Continue working on the goal.',
      }),
    isOverTurnLimit: vi.fn().mockReturnValue(false),
    isOverHardTurnLimit: vi.fn().mockReturnValue(false),
    // 【補足】`goal?.maxTurns ?? 100` は「goal が null なら undefined、maxTurns が null/undefined なら 100」。
    // `?.` はオプショナルチェーン、`??` は null 合体演算子（Java の Optional.orElse に近い）。
    hardTurnLimit: vi.fn(() => goal?.maxTurns ?? 100),
    pauseForSafetyLimit: vi.fn().mockResolvedValue(true),
    sessionId: 'test-session',
    setGoal: vi.fn(),
    recordTurn: vi.fn(),
  };
}

function makeGoal(
  overrides?: Partial<{
    status: GoalStatus;
    objective: string;
    maxTurns: number;
    turnsUsed: number;
  }>,
) {
  return {
    id: 'test-goal-1',
    objective: 'Fix the bug',
    status: GoalStatus.Active,
    turnsUsed: 2,
    maxTurns: 10,
    timeUsedSeconds: 30,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...overrides,
  };
}

describe('goalLoopStopHook', () => {
  // 【補足】各テストの前に全モックの呼び出し履歴と戻り値設定をリセットし、テスト間の干渉を防ぐ。
  beforeEach(() => {
    vi.resetAllMocks();
  });

  // Decision path 1: No active goal → allow
  // 判定パス 1: アクティブなゴールが無い → 停止を許可
  // 【補足】`mgr as any` はモックを本物の GoalManager 型として渡すための型チェック回避（ファイル冒頭の eslint-disable はこのため）。
  it('should return allow when no active goal exists', async () => {
    const mgr = makeMockGoalManager(null);
    mockGetGoalManager.mockReturnValue(mgr as any);

    const result = await config
      .getGoalManager()
      .goalLoopStopHook(makeHookInput());

    expect(result).toEqual({ decision: 'allow' });
    expect(mgr.clearGoal).not.toHaveBeenCalled();
  });

  // Decision path 2: Goal completed via update_goal → clear and allow
  // 判定パス 2: モデルが update_goal ツールでゴールを完了にした → ゴールを消して停止を許可
  // 【補足】`result!` の `!` は「undefined ではない」と型チェッカーに伝える非 null アサーション。
  it('should clear goal and return allow when goal.status is Complete', async () => {
    const mgr = makeMockGoalManager(makeGoal({ status: GoalStatus.Complete }));
    mockGetGoalManager.mockReturnValue(mgr as any);

    const result = await config
      .getGoalManager()
      .goalLoopStopHook(makeHookInput());

    expect(mgr.clearGoal).toHaveBeenCalled();
    expect(result).toBeDefined();
    expect(result!.decision).toBe('allow');
    expect(result!.reason).toContain('completed');
  });

  // Decision path 3: Turn limit reached (soft) → deny with the turn-limit prompt.
  // Cadence selection lives in the manager, so the hook just relays whatever
  // renderTurnPrompt() returns.
  //
  // 日本語
  // 判定パス 3: ターン上限（ソフト上限）に到達 → ターン上限用プロンプトを付けて停止を拒否する。
  // どのプロンプトを送るかの選択は GoalManager 側にあるので、フックは renderTurnPrompt() の戻り値を
  // そのまま中継するだけ。
  // 【補足】ターンの記録（recordTurn）も行われることを確認している。
  it('should return deny with turn limit prompt when over turn limit', async () => {
    const mgr = makeMockGoalManager(makeGoal({ status: GoalStatus.Active }));
    mgr.isOverTurnLimit.mockReturnValue(true);
    mgr.renderTurnPrompt.mockReturnValue({
      kind: 'turn_limit',
      text: 'Turn limit reached, consider wrapping up.',
    });
    mockGetGoalManager.mockReturnValue(mgr as any);

    const result = await config
      .getGoalManager()
      .goalLoopStopHook(makeHookInput());

    expect(result).toBeDefined();
    expect(result!.decision).toBe('deny');
    expect(result!.modelInjection).toBe(
      'Turn limit reached, consider wrapping up.',
    );
    expect(mgr.recordTurn).toHaveBeenCalled();
    expect(mgr.renderTurnPrompt).toHaveBeenCalled();
  });

  // Decision path 4: Goal paused → allow
  // 判定パス 4: ゴールが一時停止中 → 停止を許可（ゴール自体は消さない。/goal resume で再開できるように）
  it('should return allow with paused reason when goal.status is Paused', async () => {
    const mgr = makeMockGoalManager(makeGoal({ status: GoalStatus.Paused }));
    mockGetGoalManager.mockReturnValue(mgr as any);

    const result = await config
      .getGoalManager()
      .goalLoopStopHook(makeHookInput());

    expect(result).toBeDefined();
    expect(result!.decision).toBe('allow');
    expect(result!.reason?.toLowerCase()).toContain('paused');
    expect(mgr.clearGoal).not.toHaveBeenCalled();
  });

  // Decision path 5: Goal still active → record turn, block with continuation prompt
  // 判定パス 5: ゴールがまだ進行中 → ターンを記録し、継続プロンプトを付けて停止を拒否
  // 【補足】outcome はフック結果に添える構造化された状況報告（UI・テレメトリ向け）。
  // 理由 'active_continue'、プロンプト種別 'sparse' などが正しく入ることも確認する。
  it('should record turn and return deny with modelInjection when goal.status is Active', async () => {
    const mgr = makeMockGoalManager(makeGoal({ status: GoalStatus.Active }));
    mockGetGoalManager.mockReturnValue(mgr as any);

    const result = await config
      .getGoalManager()
      .goalLoopStopHook(makeHookInput());

    expect(result).toBeDefined();
    expect(result!.decision).toBe('deny');
    expect(result!.modelInjection).toBe('Continue working on the goal.');
    expect(mgr.recordTurn).toHaveBeenCalled();
    expect(mgr.renderTurnPrompt).toHaveBeenCalled();
    expect(mgr.clearGoal).not.toHaveBeenCalled();
    expect(result.outcome).toEqual({
      goalId: 'test-goal-1',
      status: 'active',
      reason: 'active_continue',
      continuationKind: 'sparse',
      turnsUsed: 2,
      maxTurns: 10,
      timeUsedSeconds: 30,
      turnLimitReached: false,
    });
  });

  // 【補足】maxTurns を持たない古い形式（legacy）のゴールでは、outcome の maxTurns に
  // 実際に適用される既定上限（hardTurnLimit() の 100）が入ることを確認する。
  it('should return the effective default limit for a legacy goal', async () => {
    const mgr = makeMockGoalManager(
      makeGoal({ status: GoalStatus.Active, maxTurns: undefined }),
    );
    mockGetGoalManager.mockReturnValue(mgr as any);

    const result = await config
      .getGoalManager()
      .goalLoopStopHook(makeHookInput());

    expect(result.outcome).toEqual(
      expect.objectContaining({
        goalId: 'test-goal-1',
        maxTurns: 100,
        turnLimitReached: false,
      }),
    );
  });

  // 【補足】maxTurns = -1（無制限を表す番兵値 sentinel）のゴールは 150 ターン目でも継続し、
  // 安全上限による一時停止（pauseForSafetyLimit）も呼ばれない。outcome には -1 がそのまま残る。
  it('should continue an unlimited goal and keep the numeric sentinel in the outcome', async () => {
    const mgr = makeMockGoalManager(
      makeGoal({
        status: GoalStatus.Active,
        maxTurns: -1,
        turnsUsed: 150,
      }),
    );
    mockGetGoalManager.mockReturnValue(mgr as any);

    const result = await config
      .getGoalManager()
      .goalLoopStopHook(makeHookInput());

    expect(result?.decision).toBe('deny');
    expect(mgr.pauseForSafetyLimit).not.toHaveBeenCalled();
    expect(result.outcome).toEqual(
      expect.objectContaining({
        goalId: 'test-goal-1',
        maxTurns: -1,
        turnLimitReached: false,
      }),
    );
  });

  // Edge case: Active goal with no prompt available
  // 境界ケース: ゴールは進行中だが、送るプロンプトが無い（renderTurnPrompt が null）
  // 【補足】その場合でも停止は拒否（継続）し、modelInjection は undefined になる。
  it('should return deny with undefined modelInjection when continuation prompt is null', async () => {
    const mgr = makeMockGoalManager(makeGoal({ status: GoalStatus.Active }));
    mgr.renderTurnPrompt.mockReturnValue(null);
    mockGetGoalManager.mockReturnValue(mgr as any);

    const result = await config
      .getGoalManager()
      .goalLoopStopHook(makeHookInput());

    expect(result).toBeDefined();
    expect(result!.decision).toBe('deny');
    expect(result!.modelInjection).toBeUndefined();
  });

  // Circuit breaker: over the hard ceiling → force-pause and allow stop
  // サーキットブレーカー: ハード上限を超えた → 強制的に一時停止し、停止を許可する
  // 【補足】モデルが完了宣言しないまま延々とループし、トークンを浪費し続けるのを防ぐ最後の安全装置。
  it('should force-pause and allow stop when over the hard turn limit', async () => {
    const mgr = makeMockGoalManager(makeGoal({ status: GoalStatus.Active }));
    mgr.isOverHardTurnLimit.mockReturnValue(true);
    mockGetGoalManager.mockReturnValue(mgr as any);

    const result = await config
      .getGoalManager()
      .goalLoopStopHook(makeHookInput());

    expect(mgr.recordTurn).toHaveBeenCalled();
    expect(mgr.pauseForSafetyLimit).toHaveBeenCalled();
    expect(result).toBeDefined();
    expect(result!.decision).toBe('allow');
    expect(result!.reason?.toLowerCase()).toContain('hard turn limit');
    expect(result.outcome).toEqual(
      expect.objectContaining({
        status: 'paused',
        reason: 'safety_limit',
        continuationKind: 'none',
        turnLimitReached: true,
      }),
    );
  });

  // The hard breaker takes precedence over the soft turn-limit prompt path
  // ハード上限のブレーカーは、ソフト上限のプロンプト経路より優先される
  // 【補足】両方の上限を超えていても、プロンプトは生成されず（renderTurnPrompt 未呼び出し）停止が許可される。
  it('should not inject a continuation/turn-limit prompt once the hard limit trips', async () => {
    const mgr = makeMockGoalManager(makeGoal({ status: GoalStatus.Active }));
    mgr.isOverTurnLimit.mockReturnValue(true);
    mgr.isOverHardTurnLimit.mockReturnValue(true);
    mockGetGoalManager.mockReturnValue(mgr as any);

    const result = await config
      .getGoalManager()
      .goalLoopStopHook(makeHookInput());

    expect(result!.decision).toBe('allow');
    expect(result!.modelInjection).toBeUndefined();
    expect(mgr.renderTurnPrompt).not.toHaveBeenCalled();
  });
});
