/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/* eslint-disable @typescript-eslint/no-explicit-any */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { CreateGoalTool, GetGoalTool, UpdateGoalTool } from './goalTools.js';
import { GoalStatus } from '../goal/types.js';

import type { Config } from '../config/config.js';

// 【補足】このファイルの役割: goalTools.ts の 3 つのツール（CreateGoalTool / GetGoalTool /
// UpdateGoalTool）の単体テスト。「ゴール（goal）」はエージェントに長時間の目標
// （例: 「バグを直す」）を持たせ、ターン数上限まで自律的に作業させる仕組みで、
// これらのツールで LLM がゴールを作成・参照・完了/ブロック報告する。
// ツールは config/config.ts でツールレジストリに登録される。状態の実体は GoalManager が持つため、
// ここでは GoalManager をモックして「ツールが正しい引数で GoalManager を呼び、LLM 向け結果を整形するか」を確認する。

// 【補足】config.getGoalManager() がモックの GoalManager を返すよう、各テストで
// mockGetGoalManager.mockReturnValue(...) を設定する。
const mockGetGoalManager = vi.fn();
const config = { getGoalManager: mockGetGoalManager } as unknown as Config;

// 【補足】GoalManager のモック。getGoal は渡されたゴールを返し、setGoal は { value: goal } を、
// markBlocked は Promise で { value: true }（ブロック成功）を返す。
function makeMockGoalManager(goal: any) {
  return {
    refresh: vi.fn(),
    getGoal: vi.fn().mockReturnValue(goal),
    setGoal: vi.fn().mockReturnValue({ value: goal }),
    markBlocked: vi.fn().mockResolvedValue({ value: true }),
  };
}

function makeGoal(overrides?: Partial<{ status: GoalStatus }>) {
  return {
    id: 'goal-1',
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

// 【補足】各ツールを build（引数検証＋呼び出しオブジェクト生成）→ execute（実行）するヘルパー。
// build はスキーマ違反なら例外を投げる。AbortController().signal は中断されない普通のシグナル。
async function invoke(params: Record<string, unknown>) {
  const tool = new UpdateGoalTool(config);
  const invocation = tool.build(params as any);
  return invocation.execute(new AbortController().signal);
}

async function invokeCreate(params: Record<string, unknown>) {
  const tool = new CreateGoalTool(config);
  const invocation = tool.build(params as any);
  return invocation.execute(new AbortController().signal);
}

async function invokeGet() {
  const tool = new GetGoalTool(config);
  const invocation = tool.build({});
  return invocation.execute(new AbortController().signal);
}

describe('CreateGoalTool', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  // 【補足】max_turns を省略したらツール側で既定値を決めず undefined のまま GoalManager に渡し、
  // GoalManager が決めた値（ここでは 220）が LLM への結果に反映されること。既定値の二重管理を防ぐ。
  it('leaves an omitted max_turns to GoalManager', async () => {
    const goal = { ...makeGoal(), maxTurns: 220, turnsUsed: 0 };
    const mgr = makeMockGoalManager(null);
    mgr.setGoal.mockReturnValue({ value: goal });
    mockGetGoalManager.mockReturnValue(mgr as any);

    const result = await invokeCreate({ objective: 'Natural language goal' });

    expect(mgr.setGoal).toHaveBeenCalledWith({
      objective: 'Natural language goal',
      status: GoalStatus.Active,
      maxTurns: undefined,
    });
    expect(JSON.parse(result.llmContent as string).max_turns).toBe(220);
  });
});

describe('GetGoalTool', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  // 【補足】maxTurns = -1 は「無制限」を表す番兵値（sentinel）。残りターン数は計算できないので
  // remaining_turns は数値（-151 など）ではなく null で返すこと。
  it('returns the unlimited sentinel without a numeric remainder', async () => {
    const mgr = makeMockGoalManager({
      ...makeGoal(),
      maxTurns: -1,
      turnsUsed: 150,
    });
    mockGetGoalManager.mockReturnValue(mgr as any);

    const result = await invokeGet();

    expect(JSON.parse(result.llmContent as string)).toMatchObject({
      max_turns: -1,
      remaining_turns: null,
    });
  });
});

describe('UpdateGoalTool', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('rejects statuses outside the complete/blocked enum at validation', () => {
    mockGetGoalManager.mockReturnValue(
      makeMockGoalManager(makeGoal()) as any,
    );

    // The schema enum blocks anything but complete/blocked before the tool
    // ever runs — the model cannot pause/clear a goal on its own.
    //
    // 日本語
    // スキーマの enum により、complete / blocked 以外の値はツール実行前に弾かれる。
    // つまりモデル（LLM）は自分の判断でゴールを一時停止（pause）したり消去（clear）したりできない。
    // 【補足】一時停止や消去はユーザー操作だけに許す設計。LLM が勝手に目標を放棄するのを防ぐ。
    const tool = new UpdateGoalTool(config);
    expect(() => tool.build({ status: 'paused' } as any)).toThrow(
      /must be equal to one of the allowed values/,
    );
  });

  // 【補足】以前はあった「LLM が自分で active に戻す（自己再開）」経路が削除されたことを固定する。
  it('rejects the removed "active" self-resume path at validation', () => {
    mockGetGoalManager.mockReturnValue(
      makeMockGoalManager(makeGoal()) as any,
    );

    const tool = new UpdateGoalTool(config);
    expect(() => tool.build({ status: 'active' } as any)).toThrow(
      /must be equal to one of the allowed values/,
    );
  });

  it('marks the goal complete', async () => {
    const mgr = makeMockGoalManager(makeGoal());
    mockGetGoalManager.mockReturnValue(mgr as any);

    const result = await invoke({ status: 'complete' });

    expect(mgr.setGoal).toHaveBeenCalledWith({ status: GoalStatus.Complete });
    expect(result.error).toBeUndefined();
  });

  // 【補足】完了報告（completion_report）で無制限ゴールを「150 of unlimited」と表示し、
  // 内部表現の -1 を LLM やユーザーに見せないこと。
  it('reports unlimited completion usage without exposing the sentinel', async () => {
    const mgr = makeMockGoalManager({
      ...makeGoal(),
      maxTurns: -1,
      turnsUsed: 150,
    });
    mockGetGoalManager.mockReturnValue(mgr as any);

    const result = await invoke({ status: 'complete' });
    const report = JSON.parse(result.llmContent as string).completion_report;

    expect(report).toContain('turns used: 150 of unlimited');
    expect(report).not.toContain('-1');
  });

  // 【補足】blocked（行き詰まり）は即座に markBlocked で反映する。「3 ターン連続で進展がなければ
  // blocked にする」というルールはプロンプト上の約束事であり、ツールのコードでは強制しない。
  it('marks the goal blocked directly (three-turn rule is a prompt convention)', async () => {
    const mgr = makeMockGoalManager(makeGoal());
    mockGetGoalManager.mockReturnValue(mgr as any);

    const result = await invoke({ status: 'blocked' });

    expect(mgr.markBlocked).toHaveBeenCalledWith();
    expect(result.error).toBeUndefined();
    expect(result.llmContent as string).toContain('"status":"blocked"');
    expect(result.returnDisplay).toContain('Goal blocked');
  });

  // 【補足】markBlocked が { value: false }（対象のアクティブなゴールが無い）を返したら、結果に error を設定する。
  it('errors when there is no active goal to mark blocked', async () => {
    const mgr = makeMockGoalManager(makeGoal());
    mgr.markBlocked.mockResolvedValue({ value: false });
    mockGetGoalManager.mockReturnValue(mgr as any);

    const result = await invoke({ status: 'blocked' });

    expect(result.error).toBeDefined();
  });
});
