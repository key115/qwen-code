/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { MonitorEventPipeline } from './monitorEventPipeline.js';

// 【補足】このファイルの役割: monitorEventPipeline.ts の MonitorEventPipeline の単体テスト。
// MonitorEventPipeline は tools/monitor.ts（バックグラウンドでスクリプトを走らせ、
// その stdout をイベントとしてエージェントに通知する Monitor ツール）から使われ、
//   1. stdout のチャンクを「改行で終わった完全な行」単位に切り出す
//   2. 1 行 500 文字・1 バッチ 3,000 文字で切り詰める
//   3. トークンバケット（容量 10、2 秒ごとに 1 補充）でイベント頻度を制限する
//   4. 過負荷が 30 秒以上続いたら Monitor 自体を停止する
// という処理を担う。出力が多すぎるスクリプトで LLM のコンテキストが溢れるのを防ぐための仕組み。

// 【補足】テスト用のパイプラインを作るヘルパー。
// - now: 現在時刻を返す関数を注入し、Date.now の代わりに任意の時刻で時間経過を再現する
// - schedule: 本来は 200ms 後に flush する setTimeout だが、何もしない関数にして
//   テスト側が flush(false) を明示的に呼んだときだけ配信されるようにする
// 各コールバックは vi.fn() なので、呼び出し回数・引数を検証できる。

function createPipeline(now: () => number) {
  const emitEvent = vi.fn();
  const emitHousekeeping = vi.fn();
  const stopForOverload = vi.fn();
  const pipeline = new MonitorEventPipeline({
    emitEvent,
    emitHousekeeping,
    stopForOverload,
    now,
    schedule: () => () => {},
  });
  return { pipeline, emitEvent, emitHousekeeping, stopForOverload };
}

describe('MonitorEventPipeline', () => {
  // 【補足】改行で終わっていない末尾（'second' 等）は次のチャンクと連結されるまで保留され、
  // close() のときだけ未完了行も吐き出されることを確認する。先頭空白は trim される。
  it('emits only complete stdout lines until the monitor closes', () => {
    const { pipeline, emitEvent } = createPipeline(() => 0);

    pipeline.onData(' first\nsecond');
    pipeline.flush(false);
    expect(emitEvent).toHaveBeenCalledWith('first');

    pipeline.onData(' line\nthird');
    pipeline.flush(false);
    expect(emitEvent).toHaveBeenLastCalledWith('second line');

    pipeline.close();
    expect(emitEvent).toHaveBeenLastCalledWith('third');
  });

  // 【補足】dispose() は「起動に失敗した Monitor」用の後片付けで、予約済みの flush をキャンセルし、
  // バッファ済みの行も配信しないこと（その後に close() や予約コールバックが走っても何も出ない）を確認する。
  it('disposes scheduled and buffered output without delivering it', () => {
    const emitEvent = vi.fn();
    const cancelScheduledFlush = vi.fn();
    let scheduledFlush: (() => void) | undefined;
    const pipeline = new MonitorEventPipeline({
      emitEvent,
      emitHousekeeping: vi.fn(),
      stopForOverload: vi.fn(),
      now: () => 0,
      schedule: (callback) => {
        scheduledFlush = callback;
        return cancelScheduledFlush;
      },
    });

    pipeline.onData('complete\npartial');
    pipeline.dispose();
    scheduledFlush?.();
    pipeline.close();

    expect(cancelScheduledFlush).toHaveBeenCalledOnce();
    expect(emitEvent).not.toHaveBeenCalled();
  });

  // 【補足】サイズ上限の確認。
  // - 501 文字の 1 行 → 先頭 500 文字 + '...(truncated)'
  // - 500 文字 × 7 行（改行込みで 3,500 文字超）のバッチ → 先頭 3,000 文字 + '\n...(truncated)'（計 3,015 文字）
  it('bounds individual lines and batched events', () => {
    const { pipeline, emitEvent } = createPipeline(() => 0);

    pipeline.onData(`${'a'.repeat(501)}\n`);
    pipeline.flush(false);
    expect(emitEvent).toHaveBeenLastCalledWith(
      `${'a'.repeat(500)}...(truncated)`,
    );

    pipeline.onData(`${'b'.repeat(500)}\n`.repeat(7));
    pipeline.flush(false);
    const event = emitEvent.mock.calls.at(-1)?.[0] as string;
    expect(event).toHaveLength(3_015);
    expect(event).toBe(`${event.slice(0, 3_000)}\n...(truncated)`);
  });

  // 【補足】レート制限の確認。時刻 0 のまま 11 件送るとトークン 10 個を使い切り、11 件目は抑止される。
  // 2 秒進めるとトークンが 1 個補充され、次のイベントを配信する直前に
  // 「1 件抑止した」というハウスキーピング（housekeeping）通知を先に出すことを確認する。
  it('reports suppressed events before delivering the next available event', () => {
    let currentTime = 0;
    const { pipeline, emitEvent, emitHousekeeping } = createPipeline(
      () => currentTime,
    );

    for (let index = 0; index < 11; index++) {
      pipeline.onData(`event-${index}\n`);
      pipeline.flush(false);
    }
    expect(emitEvent).toHaveBeenCalledTimes(10);
    expect(emitHousekeeping).not.toHaveBeenCalled();

    currentTime = 2_000;
    pipeline.onData('event-11\n');
    pipeline.flush(false);

    expect(emitHousekeeping).toHaveBeenCalledWith(
      '[1 events suppressed — output rate too high. Consider using TaskStop to restart this monitor with a more selective filter.]',
    );
    expect(emitEvent).toHaveBeenLastCalledWith('event-11');
  });

  // 【補足】1 秒あたり 3 件（補充は 2 秒に 1 件）を 41 秒間送り続け、過負荷が 30 秒を超えた時点で
  // stopForOverload が 1 回だけ呼ばれ、停止理由のメッセージが通知されることを確認する。
  it('stops after more than 30 seconds of continuous overload', () => {
    let currentTime = 0;
    const { pipeline, emitHousekeeping, stopForOverload } = createPipeline(
      () => currentTime,
    );

    for (let second = 0; second <= 40; second++) {
      currentTime = second * 1_000;
      for (let index = 0; index < 3; index++) {
        pipeline.onData(`${second}-${index}\n`);
        pipeline.flush(false);
      }
    }

    expect(stopForOverload).toHaveBeenCalledOnce();
    expect(emitHousekeeping).toHaveBeenLastCalledWith(
      expect.stringMatching(
        /^\[Monitor stopped — your script produced too much output \(\d+ events suppressed over \d+s\)\./,
      ),
    );
  });
});
