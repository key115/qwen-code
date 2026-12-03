/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: handler-support.ts の createEventLoopYieldBudget()（ストリーム処理が
// 8ms 以上連続したらイベントループへ制御を返す「時間予算」）のテスト。
// performance.now() を spy で差し替えて時間経過を自由に再現し、
// 「予算内なら undefined（待たずに続行）、予算超過なら Promise（await して譲る）」という契約を検証する。
// 実際の呼び出し元は llm/inference-round.ts のストリーム受信ループや tool/tool-handler.ts。
import { describe, expect, it, vi } from 'vitest';
import { createEventLoopYieldBudget } from './handler-support.js';

describe('stream event-loop budget', () => {
  // 【補足】時刻 0 のままなら 1000 回呼んでも一度も譲らない（バッチ処理される）。時刻を 8ms 進めると
  // Promise が返り、それを待つ間に先に登録しておいた setImmediate のコールバック（他タスク = consumer）が
  // 実行されることを seen の順序で確認する。onTestFinished で spy を確実に元へ戻している。
  it('batches ready events but lets another task run when the budget expires', async ({
    onTestFinished,
  }) => {
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    onTestFinished(() => clock.mockRestore());
    const checkpoint = createEventLoopYieldBudget();
    for (let i = 0; i < 1000; i++) expect(checkpoint()).toBeUndefined();

    const seen: string[] = [];
    setImmediate(() => seen.push('consumer'));
    clock.mockReturnValue(8);
    const pause = checkpoint();
    expect(pause).toBeInstanceOf(Promise);
    await pause;
    seen.push('producer');
    expect(seen).toEqual(['consumer', 'producer']);
    // Resuming does not immediately yield again for the remaining ready events.
    // 日本語: 再開した直後は、残りの準備済みイベントのためにすぐまた譲ることはない
    // （再開時刻 resumedAt が更新され、予算がリセットされるため）。
    expect(checkpoint()).toBeUndefined();
  });

  // 【補足】予算は createEventLoopYieldBudget() の呼び出しごとに独立していることを確認。
  // first は時刻 0、second は時刻 4 で作られるので、時刻 8 では first だけが超過して Promise を返す。
  // 時刻 12 では first は再開時刻 8 から 4ms しか経っておらず undefined、second は 8ms 経過で Promise を返す。
  it('keeps each producer budget independent', async ({ onTestFinished }) => {
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    onTestFinished(() => clock.mockRestore());
    const first = createEventLoopYieldBudget();
    clock.mockReturnValue(4);
    const second = createEventLoopYieldBudget();
    clock.mockReturnValue(8);
    const pause = first();
    expect(pause).toBeInstanceOf(Promise);
    expect(second()).toBeUndefined();
    await pause;
    clock.mockReturnValue(12);
    expect(first()).toBeUndefined();
    await second();
  });
});
