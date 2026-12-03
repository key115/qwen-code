/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: denial-tracking.ts の createDenialTracker()（auto モードの拒否カウンタ）を検証する。
// このカウンタはサーキットブレーカー（circuit breaker）として、分類器の拒否が「連続 maxConsecutive 回」または
// 「セッション累計 maxTotal 回」に達したら作動し、auto-classifier-view.ts がユーザー確認へ切り替える。
// モデルが拒否された操作を延々と言い換えて試し続ける暴走を止めるための仕組み。

import { describe, it, expect } from 'vitest';
import {
  createDenialTracker,
  DEFAULT_DENIAL_LIMITS,
} from './denial-tracking.js';

describe('createDenialTracker', () => {
  // 【補足】連続拒否が上限（3）に達すると作動し、理由として 'maxConsecutive' を返すこと。2 回ではまだ作動しない。
  it('trips on the consecutive limit and names it', () => {
    const tracker = createDenialTracker({
      maxConsecutive: 3,
      maxTotal: 20,
    });
    tracker.recordDenial();
    tracker.recordDenial();
    expect(tracker.checkCircuitBreaker().tripped).toBe(false);

    tracker.recordDenial();
    const breaker = tracker.checkCircuitBreaker();
    expect(breaker).toMatchObject({ tripped: true, reason: 'maxConsecutive' });
  });

  // 【補足】拒否と許可が交互で連続数は 0 のままでも、累計（ここでは上限 4）で作動し 'maxTotal' を返すこと。
  it('trips on the session total even when no streak ever forms', () => {
    const tracker = createDenialTracker({
      maxConsecutive: 3,
      maxTotal: 4,
    });
    for (let i = 0; i < 4; i++) {
      tracker.recordDenial();
      tracker.recordAllow();
    }
    expect(tracker.getCounters().consecutiveDenials).toBe(0);
    expect(tracker.checkCircuitBreaker()).toMatchObject({
      tripped: true,
      reason: 'maxTotal',
    });
  });

  // 【補足】許可（allow）で連続数だけ 0 に戻り、累計は残ること。
  it('resets only the streak on an allow, so the session total stands', () => {
    const tracker = createDenialTracker();
    tracker.recordDenial();
    tracker.recordAllow();
    expect(tracker.getCounters()).toEqual({
      consecutiveDenials: 0,
      totalDenials: 1,
    });
  });

  // 【補足】reset()（ユーザーに判断を引き継いだ後などに呼ばれる）で両方のカウンタが 0 になり、ブレーカーも解除されること。
  it('clears both counters on reset', () => {
    const tracker = createDenialTracker();
    tracker.recordDenial();
    tracker.recordDenial();
    tracker.reset();
    expect(tracker.getCounters()).toEqual({
      consecutiveDenials: 0,
      totalDenials: 0,
    });
    expect(tracker.checkCircuitBreaker().tripped).toBe(false);
  });

  // 【補足】getCounters() は内部状態のコピーを返すこと。参照を返すと呼び出し側が書き換えたり、
  // 後の記録で取得済みの値が変わってしまったりするため（Java の防御的コピーと同じ考え方）。
  it('hands back a copy of the counters, so a caller cannot mutate them', () => {
    const tracker = createDenialTracker();
    tracker.recordDenial();
    const snapshot = tracker.getCounters();
    tracker.recordDenial();
    expect(snapshot.totalDenials).toBe(1);
    expect(tracker.getCounters().totalDenials).toBe(2);
  });

  // 【補足】既定の上限が「連続 3 回 / 累計 20 回」であり、引数省略時にその値で動くこと。
  it('defaults to the documented limits', () => {
    expect(DEFAULT_DENIAL_LIMITS).toEqual({
      maxConsecutive: 3,
      maxTotal: 20,
    });
    const tracker = createDenialTracker();
    for (let i = 0; i < DEFAULT_DENIAL_LIMITS.maxConsecutive; i++) {
      tracker.recordDenial();
    }
    expect(tracker.checkCircuitBreaker().tripped).toBe(true);
  });
});
