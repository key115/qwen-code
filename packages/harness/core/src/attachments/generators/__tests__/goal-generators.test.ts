/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: goal-generators.ts の getGoalStateAttachment()（現在の「ゴール」の状態を
// goal_state 添付として生成する関数）の単体テスト。
// ゴールはユーザーが設定した目標とターン予算で、この添付は毎ターン <system-reminder> としてモデルに渡され、
// 目標と残りターン数を思い出させる。ゴールが無い・一時停止中なら何も出さない。
// パイプライン全体（getAttachments → 正規化）の結合テストは attachments/__tests__/goal-reminder-pipeline.test.ts。
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { GoalStatus } from '../../../goal/types.js';

import type { Config } from '../../../config/config.js';
import { getGoalStateAttachment } from '../goal-generators.js';

// 【補足】config.getGoalManager() をモック関数にし、テストごとに返すゴールマネージャーを差し替える。
const mockGetGoalManager = vi.fn();
const config = { getGoalManager: mockGetGoalManager } as unknown as Config;

// 【補足】指定したゴール（または null＝ゴールなし）を getGoal() で返すゴールマネージャーのスタブを作る。
function makeManager(
  goal: {
    objective: string;
    status: GoalStatus;
    turnsUsed: number;
    maxTurns?: number;
    timeUsedSeconds: number;
  } | null,
) {
  return {
    getGoal: vi.fn().mockReturnValue(goal),
  };
}

describe('getGoalStateAttachment', () => {
  // 【補足】vi.clearAllMocks() で各モックの呼び出し履歴と戻り値設定をリセットし、テスト間の影響を無くす。
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // 【補足】実行中（Active）のゴールがあれば、目標・使用ターン数・最大ターン数・経過秒数を持つ
  // goal_state 添付を 1 件出すことを検証する。
  it('emits a goal_state attachment for an owned active goal', () => {
    mockGetGoalManager.mockReturnValue(
      makeManager({
        objective: 'Ship the feature',
        status: GoalStatus.Active,
        turnsUsed: 3,
        maxTurns: 20,
        timeUsedSeconds: 42,
      }),
    );

    const [attachment] = getGoalStateAttachment(config);

    expect(attachment).toMatchObject({
      type: 'goal_state',
      objective: 'Ship the feature',
      turnsUsed: 3,
      maxTurns: 20,
      timeUsedSeconds: 42,
    });
    // currentTime is stamped per turn so the model can reason about elapsed time.
    // （日本語訳）currentTime はターンごとに付与される。モデルが経過時間を推論できるようにするため。
    // 【補足】正規表現で ISO 8601 形式（YYYY-MM-DDT...）の日時であることだけを確認している（値は実行時刻なので固定できない）。
    expect(attachment.currentTime).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  // 【補足】maxTurns: -1（ターン数無制限）の場合、リマインダーに「150/unlimited turns used」と表示し、
  // 「自動で一時停止する」「上限に達した」といった警告を出さないことを検証する。
  // 無制限なのに上限の警告を出すと、モデルが不要に作業を切り上げてしまう恐れがあるため。
  it('describes unlimited turns without an automatic-pause warning', () => {
    mockGetGoalManager.mockReturnValue(
      makeManager({
        objective: 'Keep working',
        status: GoalStatus.Active,
        turnsUsed: 150,
        maxTurns: -1,
        timeUsedSeconds: 42,
      }),
    );

    const [attachment] = getGoalStateAttachment(config);
    const reminder = JSON.stringify(attachment.toUserMessages());

    expect(reminder).toContain('150/unlimited turns used');
    expect(reminder).not.toContain('auto-paused');
    expect(reminder).not.toContain('limit reached');
  });

  // 【補足】ゴールが設定されていなければ添付を出さない（空配列）。
  it('emits nothing when there is no goal', () => {
    mockGetGoalManager.mockReturnValue(makeManager(null));
    expect(getGoalStateAttachment(config)).toEqual([]);
  });

  // 【補足】一時停止中（Paused）のゴールは添付を出さないことを検証する。
  // 停止中に目標を毎ターン思い出させると、モデルが止めたはずの作業を続けようとしてしまうため。
  it('emits nothing for a paused goal', () => {
    mockGetGoalManager.mockReturnValue(
      makeManager({
        objective: 'Paused work',
        status: GoalStatus.Paused,
        turnsUsed: 20,
        maxTurns: 20,
        timeUsedSeconds: 10,
      }),
    );
    expect(getGoalStateAttachment(config)).toEqual([]);
  });
});
