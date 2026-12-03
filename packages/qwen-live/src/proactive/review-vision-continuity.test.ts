/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_PROACTIVE_CONFIG } from '../config.js';
import { ProactiveScheduler } from './scheduler.js';
// 【補足】このファイルの役割: PR #11369 のレビュー第 2 ラウンドで指摘された「映像のウォームアップ判定が、
// 撮影の空白（キャプチャの抜け）をまたいで成立してしまう」問題の再現テスト（回帰テスト）。
// 対象は scheduler.ts の ProactiveScheduler。feedImage() で受けたフレーム間隔が連続性の閾値
// （max(1 秒, 3 / fps 秒)）を超えるとフレーム列をリセットし、hasWarmEvidence() は
// 「途切れずに続いた観測」だけでウォームアップ完了を判断する、という仕様を守っているかを見る。

// 【補足】各テスト後に偽タイマー（fake timers）を本物に戻し、時刻のモックが他のテストへ漏れないようにする。
afterEach(() => vi.useRealTimers());

describe('PR #11369 round 2 vision continuity reproduction', () => {
  // 【補足】シナリオ:
  // 1. 5fps・最低評価時間 2 秒・評価間隔 12 秒の設定で、映像だけを使う知覚モニター（perception monitor）を作る。
  // 2. フレームを 1 枚送り、9.9 秒空けてもう 1 枚送る（間隔 9.9 秒 > 閾値 1 秒なので列はリセットされる）。
  // 3. さらに 2.1 秒進めて合計 12 秒（= evalIntervalSec）にし、評価の判定（evaluation gate）を走らせる。
  // 期待: 最初のフレームからの経過時間は 2 秒を超えるが、途切れているのでウォームアップ未完了
  // （reason='waiting_for_media'、保持フレームは 1 枚）となり、評価要求は一度も出ないこと。
  // これがないと、ほぼ映像が無い状態でモデルに評価させてしまい、誤発火や見落としの原因になる。
  it('R2-28 does not certify visual warm-up across a 9.9 second capture hole', async () => {
    // 【補足】vi.useFakeTimers() で setTimeout/Date を仮想化し、advanceTimersByTimeAsync() で時間を即座に進める。
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-10T00:00:00Z'));
    // 【補足】structuredClone で既定設定をディープコピーし、共有オブジェクトを書き換えないようにする。
    const config = structuredClone(DEFAULT_PROACTIVE_CONFIG);
    config.vision = { fps: 5, windowSizeSec: 10, minEvalDurationSec: 2 };
    config.scheduler.evalIntervalSec = 12;
    const requestEvaluation = vi.fn(() => true);
    const gates: Array<Record<string, unknown>> = [];
    const scheduler = new ProactiveScheduler({
      config,
      realtime: { endpoint: 'https://review.example.test', model: 'test' },
      onEvent: () => true,
      // 【補足】createMonitor は実際の Realtime 接続の代わりのスタブ（stub）。start() で即 onReady を呼んで
      // 「接続完了」を装い、requestEvaluation の呼び出し有無だけを観測する。
      createMonitor: (options, callbacks) => ({
        start: async () => callbacks.onReady?.(options.taskGeneration),
        feedAudio: () => true,
        feedImage: () => true,
        requestEvaluation,
        resetPendingCapture: () => {},
        close: () => {},
      }),
      now: Date.now,
      // 【補足】debug フックで 'proactive.evaluation_gate'（評価を始めるかどうかの判定ログ）を集め、判定理由を検証する。
      debug: (event, details) => {
        if (event === 'proactive.evaluation_gate') gates.push(details);
      },
    });
    try {
      scheduler.createPerceptionMonitor({
        title: 'Synthetic interrupted screen observation',
        modalities: ['vision'],
        condition: 'A synthetic shape changes.',
        triggerResponse: 'Report the shape change.',
        repeat: false,
      });
      // 【補足】'/9j/2Q==' は JPEG の先頭/終端マーカーだけの極小ダミー画像（Base64）。中身は判定に影響しない。
      scheduler.feedImage('/9j/2Q==');
      await vi.advanceTimersByTimeAsync(9_900);
      scheduler.feedImage('/9j/2Q==');
      await vi.advanceTimersByTimeAsync(2_100);
      expect(gates.at(-1)).toMatchObject({
        reason: 'waiting_for_media',
        visionFrames: 1,
      });
      expect(requestEvaluation).not.toHaveBeenCalled();
    } finally {
      scheduler.dispose();
    }
  });
});
