/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { TimelineModel, TimelineSpan } from './buildTimeline';
import type { TrajectoryRow } from './types';
import { rowKeysInRange } from './timelineRange';

// 【補足】このファイルの役割: trajectory/timelineRange.ts の rowKeysInRange() を検証する。
// タイムライン（buildTimeline のモデル）上でユーザーがドラッグして範囲を選ぶと、その範囲内のどこかで
// 動いていた帯（span）の行キーを返し、表（buildTrajectoryLayout の trajectoryRowsInRange）の絞り込みに使う。
// 範囲は両端を含む閉区間なので、端にちょうど触れている帯や長さ 0 の帯も含まれる。

// 【補足】span / model はテスト用の帯とタイムラインモデルを作るヘルパー、keys は結果の Set をソート済み配列にする。
const ROW = { kind: 'request', key: 'x' } as unknown as TrajectoryRow;

function span(rowKey: string, start: number, end: number): TimelineSpan {
  return { rowKey, row: ROW, lane: 0, start, end, error: false };
}

function model(spans: TimelineSpan[]): TimelineModel {
  return {
    spans,
    turnMarks: [],
    mode: 'active',
    total: Math.max(0, ...spans.map((s) => s.end)),
    activeMs: Math.max(0, ...spans.map((s) => s.end)),
    originMs: 0,
    droppedRows: 0,
  };
}

const keys = (set: Set<string>) => [...set].sort();

describe('rowKeysInRange', () => {
  const MODEL = model([
    span('a', 0, 100),
    span('b', 100, 300),
    span('c', 300, 400),
    span('d', 500, 900),
  ]);

  // 【補足】範囲 150〜550 と一部でも重なる b・c・d を返す。
  it('keeps every span running at any point in the range', () => {
    expect(keys(rowKeysInRange(MODEL, { start: 150, end: 550 }))).toEqual([
      'b',
      'c',
      'd',
    ]);
  });

  it('counts a span that only touches either end', () => {
    // `a` ends where the range starts and `c` starts where it ends.
    // `a` は範囲の開始点でちょうど終わり、`c` は範囲の終了点でちょうど始まる（どちらも含める）。
    expect(keys(rowKeysInRange(MODEL, { start: 100, end: 300 }))).toEqual([
      'a',
      'b',
      'c',
    ]);
  });

  // 【補足】長さ 0 の帯（0ms で終わったツール等）は、範囲内なら含め、範囲外なら含めない。
  it('keeps a zero-length span inside the range and drops one outside', () => {
    const zero = model([span('in', 200, 200), span('out', 800, 800)]);
    expect(keys(rowKeysInRange(zero, { start: 100, end: 300 }))).toEqual([
      'in',
    ]);
  });

  // 【補足】帯と帯の隙間（400〜500 の間）だけを選んだ場合は空集合（clock モードでは普通に起こりうる）。
  it('finds nothing in a gap between spans', () => {
    expect(rowKeysInRange(MODEL, { start: 420, end: 480 }).size).toBe(0);
  });

  // 【補足】範囲全体を覆う長い帯 d（両端とも範囲外）も含める。
  it('keeps a span that covers the whole range', () => {
    expect(keys(rowKeysInRange(MODEL, { start: 600, end: 700 }))).toEqual([
      'd',
    ]);
  });
});
