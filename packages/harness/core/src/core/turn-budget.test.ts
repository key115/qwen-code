/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: createDynamicTurnBudget()（core/turn-budget.ts）の単体テスト。
// 動的ターン予算は、エージェントのターン数上限を段階的（例: 14 → 24 → 47）に引き上げる仕組みで、
// 各段階に入った直後だけ「追加で何ターン使えるか（additionalTurns）」をモデルへのリマインダーに出す。
import { describe, expect, it } from 'vitest';
import { createDynamicTurnBudget } from './turn-budget.js';

describe('dynamic turn budget', () => {
  // 【補足】累積上限 [14, 24, 47] の場合、各段階に入った時点で「差分」だけが追加付与されることを確認する。
  // 例: 14 ターン使った時点で次の段階 24 に入り、残り 10・追加 10。47 に達したら使い切り（exhausted）。
  it('grants only the difference between cumulative stages', () => {
    const budget = createDynamicTurnBudget([14, 24, 47])!;
    expect(budget.finalLimit).toBe(47);
    expect(budget.getSnapshot(0)).toEqual({ remainingTurns: 14 });
    expect(budget.getSnapshot(13)).toEqual({ remainingTurns: 1 });
    expect(budget.getSnapshot(14)).toEqual({
      remainingTurns: 10,
      additionalTurns: 10,
    });
    expect(budget.getSnapshot(15)).toEqual({ remainingTurns: 9 });
    expect(budget.getSnapshot(24)).toEqual({
      remainingTurns: 23,
      additionalTurns: 23,
    });
    expect(budget.getSnapshot(46)).toEqual({ remainingTurns: 1 });
    expect(budget.getSnapshot(47)).toEqual({ remainingTurns: 0, exhausted: true });
    expect(budget.getSnapshot(50)).toEqual({ remainingTurns: 0, exhausted: true });
  });

  // 【補足】呼び出し側の固定上限（cap）があれば、最終上限は min(cap, 47) に切り詰められる。
  // 例: cap 20 なら段階は [14, 20] となり、14 ターン目で追加 6。$cap はオブジェクト引数のプロパティを名前に埋め込む書式。
  it.each([
    { cap: 10, at: 0, snapshot: { remainingTurns: 10 } },
    { cap: 14, at: 13, snapshot: { remainingTurns: 1 } },
    { cap: 20, at: 14, snapshot: { remainingTurns: 6, additionalTurns: 6 } },
    { cap: 100, at: 24, snapshot: { remainingTurns: 23, additionalTurns: 23 } },
  ])('respects a caller hard limit of $cap', ({ cap, at, snapshot }) => {
    const budget = createDynamicTurnBudget([14, 24, 47], cap)!;
    expect(budget.finalLimit).toBe(Math.min(cap, 47));
    expect(budget.getSnapshot(at)).toEqual(snapshot);
    expect(budget.getSnapshot(budget.finalLimit)).toEqual({ remainingTurns: 0, exhausted: true });
  });

  // 【補足】固定上限 0 のときは予算そのものを作らない（undefined）＝モデル要求を開始しない、という意味を保つ。
  // また予算オブジェクトはクエリごとに新規作成され、前のクエリの消費状況を引き継がないことを確認する。
  it('preserves a zero caller limit and starts each query with a fresh budget', () => {
    expect(createDynamicTurnBudget([14, 24, 47], 0)).toBeUndefined();
    createDynamicTurnBudget([14, 24, 47])!.getSnapshot(24);
    expect(createDynamicTurnBudget([14, 24, 47])!.getSnapshot(0)).toEqual({
      remainingTurns: 14,
    });
  });
});
