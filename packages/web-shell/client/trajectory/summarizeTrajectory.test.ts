/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { summarizeTrajectory } from './summarizeTrajectory';
import type { Trajectory, TrajectoryRow } from './types';

// 【補足】このファイルの役割: trajectory/summarizeTrajectory.ts の summarizeTrajectory() を検証する。
// この関数はトラジェクトリ全体の集計（ターン数、リクエスト/ツール数、失敗数、メインセッションのリクエスト合計時間、
// 経過時間 elapsedMs、稼働時間 activeMs、タイムラインに描けた行数、開始時刻欠落・計測欠落の件数）を計算し、
// トラジェクトリパネルの概要表示（client/components/artifacts/TrajectoryOverview.tsx 等）で使われる。
// 方針: 「記録が無い」と「0」を区別する（記録が無ければ undefined、実測 0 なら 0）。

// 【補足】T は基準のエポックミリ秒。request / tool は時間情報の有無を細かく制御できる行ファクトリ。
const T = 1_700_000_000_000;

function request(
  key: string,
  depth: number,
  startedAt: number | undefined,
  durationMs: number,
  status: 'ok' | 'error' = 'ok',
): TrajectoryRow {
  return {
    kind: 'request',
    key,
    turnIndex: 1,
    depth,
    status,
    timing: { durationMs, ...(startedAt === undefined ? {} : { startedAt }) },
  };
}

function tool(
  key: string,
  startedAt: number | undefined,
  durationMs: number | undefined,
  blockStatus: 'success' | 'error' | 'cancelled' = 'success',
  toolStatus?: 'success' | 'error' | 'cancelled',
): TrajectoryRow {
  return {
    kind: 'tool',
    key,
    turnIndex: 1,
    depth: 0,
    block: { kind: 'tool', status: blockStatus } as Extract<
      TrajectoryRow,
      { kind: 'tool' }
    >['block'],
    ...(durationMs === undefined
      ? {}
      : {
          timing: {
            durationMs,
            ...(startedAt === undefined ? {} : { startedAt }),
          },
        }),
    ...(toolStatus === undefined ? {} : { toolStatus }),
  };
}

function trajectory(rows: TrajectoryRow[]): Trajectory {
  return {
    rows,
    turns: [
      {
        index: 1,
        rowKeys: rows.map((row) => row.key),
        requestCount: 0,
        toolCount: 0,
        requestMs: 0,
        partial: true,
      },
    ],
    rowIndexByKey: new Map(rows.map((row, index) => [row.key, index])),
  };
}

describe('summarizeTrajectory', () => {
  // 【補足】代表的な入力での全項目の期待値:
  // - requestCount 3（A, S, B）、toolCount 4、失敗はリクエスト B とツール Y の 1 件ずつ
  // - mainRequestMs = A(1000) + B(500) = 1500（サブエージェント S は含めない）
  // - elapsedMs = 最初の開始 T から最後の終了 T+4500 まで = 4500
  // - activeMs = 0〜1600ms と 4000〜4500ms の稼働区間の合計 = 2100（並列区間は重複して数えない）
  // - plottedCount 5（開始時刻のある行）、missingStartCount 1（Z: 所要時間だけ）、missingTimingCount 1（W: 計測なし）
  it('counts projected rows and measures parallel spans and idle gaps', () => {
    const summary = summarizeTrajectory(
      trajectory([
        request('A', 0, T, 1000),
        request('S', 1, T + 200, 600),
        tool('X', T + 800, 600),
        tool('Y', T + 1000, 600, 'error'),
        request('B', 0, T + 4000, 500, 'error'),
        tool('Z', undefined, 300),
        tool('W', undefined, undefined, 'cancelled'),
      ]),
    );
    expect(summary).toEqual({
      turnCount: 1,
      requestCount: 3,
      toolCount: 4,
      requestFailures: 1,
      toolFailures: 1,
      mainRequestMs: 1500,
      elapsedMs: 4500,
      activeMs: 2100,
      plottedCount: 5,
      missingStartCount: 1,
      missingTimingCount: 1,
    });
  });

  // 【補足】開始時刻の欠落（A, B）と計測自体の欠落（C）を別々に数える。開始時刻のある行が 1 つも無ければ
  // 経過時間・稼働時間は計算できないので undefined。所要時間の合計（mainRequestMs）は開始時刻が無くても出せる。
  it('keeps missing starts distinct from missing durations', () => {
    const summary = summarizeTrajectory(
      trajectory([
        request('A', 0, undefined, 250),
        tool('B', undefined, 100),
        tool('C', undefined, undefined),
      ]),
    );
    expect(summary.mainRequestMs).toBe(250);
    expect(summary.elapsedMs).toBeUndefined();
    expect(summary.activeMs).toBeUndefined();
    expect(summary.missingStartCount).toBe(2);
    expect(summary.missingTimingCount).toBe(1);
  });

  // 【補足】実測 0ms のメインリクエストは 0 として表示する。メインのリクエストが無くサブエージェントだけなら
  // mainRequestMs は undefined（0 ではない）だが、リクエスト数と稼働時間には含める。
  it('distinguishes measured zero and absent main requests', () => {
    expect(
      summarizeTrajectory(trajectory([request('A', 0, T, 0)])),
    ).toMatchObject({
      mainRequestMs: 0,
      elapsedMs: 0,
      activeMs: 0,
    });
    const subagent = summarizeTrajectory(trajectory([request('S', 1, T, 300)]));
    expect(subagent.mainRequestMs).toBeUndefined();
    expect(subagent.requestCount).toBe(1);
    expect(subagent.activeMs).toBe(300);
  });

  // 【補足】ツールの失敗判定では、計測フレーム由来の toolStatus をブロックの status より優先する（失敗は B の 1 件）。
  it('uses tool status in preference to the block status', () => {
    const summary = summarizeTrajectory(
      trajectory([
        tool('A', T, 10, 'error', 'success'),
        tool('B', T, 10, 'success', 'error'),
      ]),
    );
    expect(summary.toolFailures).toBe(1);
  });
});
