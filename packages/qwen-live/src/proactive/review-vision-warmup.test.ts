/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_PROACTIVE_CONFIG } from '../config.js';
import { ProactiveScheduler } from './scheduler.js';
// 【補足】このファイルの役割: PR #11369 レビュー第 1 ラウンド指摘 R1-28 の再現テスト。
// 映像キャプチャが遅い環境（1 枚あたり 300ms かかり、名目 fps を達成できない）でも、
// scheduler.ts の hasWarmEvidence() が「途切れず続いた観測の経過時間」でウォームアップ完了と判定し、
// いずれ評価（requestEvaluation）に進めることを確認する。以前はフレーム枚数条件
// （minEvalDurationSec × fps 枚）だけだったため、遅い環境では永遠に評価されない恐れがあった。

// 【補足】各テスト後に偽タイマーを本物に戻し、他テストへの影響を防ぐ。
afterEach(() => vi.useRealTimers());

// 【補足】1 つの条件（fps と最低評価時間）で 10 秒間の動作を模擬し、観測値をまとめて返すヘルパー（「アーム」=比較群）。
// 戻り値: キャプチャ回数、評価要求回数、失敗回数、タスク状態、判定ログ、直近 2 秒窓に残るフレーム数とその時間幅。
async function slowCaptureArm(fps: number, minEvalDurationSec: number) {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-09-09T00:00:00Z'));
  const config = structuredClone(DEFAULT_PROACTIVE_CONFIG);
  config.vision = { fps, minEvalDurationSec, windowSizeSec: 2 };
  const captures: number[] = [];
  const requestEvaluation = vi.fn(() => true);
  const onTaskFailed = vi.fn();
  const gates: Array<Record<string, unknown>> = [];
  const scheduler = new ProactiveScheduler({
    config,
    realtime: { endpoint: 'https://review.example.test', model: 'test' },
    onEvent: () => true,
    onTaskFailed,
    // 【補足】captureVision はスケジューラーが定期的に呼ぶ映像取得関数のモック。
    // 300ms 待ってから返すので、5fps（200ms 間隔）の名目レートには届かない「遅いが成功する」キャプチャになる。
    captureVision: async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 300));
      captures.push(Date.now());
      return '/9j/2Q==';
    },
    // 【補足】Realtime 接続の代わりのスタブ。即座に onReady を呼び、評価要求の回数だけ数える。
    createMonitor: (options, callbacks) => ({
      start: async () => {
        callbacks.onReady?.(options.taskGeneration);
      },
      feedAudio: () => true,
      feedImage: () => true,
      requestEvaluation,
      resetPendingCapture: () => {},
      close: () => {},
    }),
    now: Date.now,
    debug: (event, details) => {
      if (event === 'proactive.evaluation_gate') gates.push(details);
    },
  });
  try {
    scheduler.createPerceptionMonitor({
      title: 'Synthetic slow successful capture',
      modalities: ['vision'],
      condition: 'The synthetic shape changes.',
      triggerResponse: 'Report the change.',
      repeat: false,
    });
    // 【補足】10 秒進めたあと、窓（windowSizeSec = 2 秒）内に残るはずのフレームを数える。
    await vi.advanceTimersByTimeAsync(10_000);
    const retained = captures.filter((at) => at >= Date.now() - 2_000);
    return {
      fps,
      minEvalDurationSec,
      captures: captures.length,
      evaluations: requestEvaluation.mock.calls.length,
      failures: onTaskFailed.mock.calls.length,
      task: scheduler.listTasks()[0],
      gates,
      retainedFrames: retained.length,
      retainedSpanSec:
        retained.length > 0 ? (retained.at(-1)! - retained[0]!) / 1_000 : 0,
    };
  } finally {
    scheduler.dispose();
    vi.useRealTimers();
  }
}

describe('PR #11369 vision warm-up review reproduction', () => {
  // 【補足】3 つの比較群を走らせる:
  // - observed: 5fps・最低 2 秒（必要枚数 10 枚だが遅いキャプチャでは 2 秒窓に 10 枚溜まらない）
  // - noWarmup: 最低評価時間 0 秒（ウォームアップ不要なら当然評価される、の対照群）
  // - achievableRate: 1fps・最低 2 秒（必要 2 枚で達成可能なレート、の対照群）
  // 期待: observed でも枚数条件・時間幅条件はどちらも満たさない（窓内の枚数 < 10、幅 < 2 秒）のに、
  // 連続観測の経過時間で評価要求が出され、タスクは失敗扱いにならず running のままであること。
  it('R1-28: eventually evaluates slow successful captures with an allowed positive warm-up', async () => {
    const observed = await slowCaptureArm(5, 2);
    const noWarmup = await slowCaptureArm(5, 0);
    const achievableRate = await slowCaptureArm(1, 2);
    expect(observed.captures).toBeGreaterThan(20);
    expect(observed.retainedFrames).toBeLessThan(
      Math.ceil(observed.fps * observed.minEvalDurationSec),
    );
    expect(observed.retainedSpanSec).toBeLessThan(observed.minEvalDurationSec);
    expect(
      observed.gates.some((gate) => gate['reason'] === 'evaluation_requested'),
    ).toBe(true);
    expect(observed.failures).toBe(0);
    expect(observed.task).toMatchObject({ status: 'running', failureCount: 0 });
    expect(noWarmup.evaluations).toBeGreaterThan(0);
    expect(achievableRate.evaluations).toBeGreaterThan(0);
    expect(observed.evaluations).toBeGreaterThan(0);
  });
});
