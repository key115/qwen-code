/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { TerminalIdleTracker } from './terminalIdleTracker.js';

// 【補足】このファイルの役割: TerminalIdleTracker（端末出力の「静かになった」タイミングを待つ仕組み）の単体テスト。
// TerminalIdleTracker は packages/harness/core/src/services/pty/ptySessionService.ts などから使われ、
// 「コマンドを送った後、出力が一定時間止まるまで（ただし最大 waitMs まで）待つ」ために使う。
// wait(waitMs, idleMs) の 2 つの終了条件を検証する:
//   1. 出力が一度も来なければ、締め切り（waitMs）まで待って終わる
//   2. 出力が来たら、最後の出力から idleMs 経過した時点で早めに終わる
// 時間依存の処理なので vi.useFakeTimers() で仮想時計を使い、実時間を待たずに決定的に検証する。

describe('TerminalIdleTracker', () => {
  // 【補足】各テストでフェイクタイマーを有効にするので、他テストへ影響しないよう後始末で実時計に戻す。
  afterEach(() => {
    vi.useRealTimers();
  });

  it('waits for the deadline when no output has been observed', async () => {
    vi.useFakeTimers();
    const tracker = new TerminalIdleTracker();
    let completed = false;

    const wait = tracker.wait(1000, 100).then(() => {
      completed = true;
    });

    // 【補足】出力が一度も無い（lastOutputAt === 0）ので idleMs=100 では終わらず、
    // 締め切り 1000ms の 1ms 手前ではまだ未完了であることを確認する。
    await vi.advanceTimersByTimeAsync(999);
    expect(completed).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await wait;
    expect(completed).toBe(true);
  });

  it('returns after first output has been idle for the requested duration', async () => {
    vi.useFakeTimers();
    const tracker = new TerminalIdleTracker();
    let completed = false;

    const wait = tracker.wait(1000, 100).then(() => {
      completed = true;
    });

    // 【補足】50ms 時点で出力を通知 → そこから 100ms 静かなら完了するはず。
    // 99ms 後（合計 149ms）ではまだ未完了、さらに 1ms 進めると完了する（締め切り 1000ms より前に早期終了）。
    await vi.advanceTimersByTimeAsync(50);
    tracker.markOutput();
    await vi.advanceTimersByTimeAsync(99);
    expect(completed).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await wait;
    expect(completed).toBe(true);
  });
});
