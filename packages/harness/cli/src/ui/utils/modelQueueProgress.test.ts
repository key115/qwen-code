/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: modelQueueProgress.ts の modelQueueFromStatusEvent() のテスト。
// 混雑時に API が順番待ち（queue）になると、サーバーから「待ち状態」イベントが繰り返し届く。それを前回の値と合わせて
// 進捗バー用のデータ（進捗 %、最初の待ち人数など）に変換する処理を検証する（hooks/useLocalTuiSessionOrchestrator.ts から呼ばれる）。
// 進捗の計算規則（優先順）:
// 1. 待ち人数（queue_count）がわかれば「最初の人数からどれだけ減ったか」× 95%。
// 2. なければ「経過時間 / 最大待ち時間」× 95%。
// 3. どちらもなければ前回値 + 4%。
// いずれも 3〜95% の範囲に収め、100% は ready（実行開始）のときだけ。また前回より後退しない。
import { describe, expect, it } from 'vitest';
import { modelQueueFromStatusEvent } from './modelQueueProgress.js';

describe('modelQueueFromStatusEvent', () => {
  // 【補足】最初のイベントの人数 2000 を基準として保持する。1 回目は進んでいないので最低値 3%。
  // 2 回目に 1000 人に減ると (2000 - 1000) / 2000 × 95 = 47.5 → 四捨五入で 48%。
  // 1 回目は待ち人数があるので、経過時間などの値は表示用に保持されるだけで計算には使われない。
  it('keeps one baseline queue count and advances progress as queue count drops', () => {
    const first = modelQueueFromStatusEvent({
      status: 'queued',
      request_set_id: 'set-1',
      queue_count: 2000,
      wait_time_ms: 90_000,
      queue_wait_elapsed_ms: 10_000,
      queue_max_wait_ms: 3_600_000,
    });
    const second = modelQueueFromStatusEvent(
      {
        status: 'queued',
        request_set_id: 'set-1',
        queue_count: 1000,
        wait_time_ms: 45_000,
      },
      first,
    );

    expect(first.initialQueueCount).toBe(2000);
    expect(first.progress).toBe(3);
    expect(first.waitElapsedMs).toBe(10_000);
    expect(first.maxWaitMs).toBe(3_600_000);
    expect(second.initialQueueCount).toBe(2000);
    expect(second.progress).toBe(48);
  });

  // 【補足】ready（順番が来て実行開始）になったら、進捗は 100%。モデルのキーも引き継がれる。
  it('marks ready events as complete', () => {
    const ready = modelQueueFromStatusEvent(
      {
        status: 'ready',
        request_set_id: 'set-1',
        model_key: 'qmodel',
      },
      {
        status: 'queued',
        requestSetId: 'set-1',
        modelKey: 'qmodel',
        queueCount: 10,
        initialQueueCount: 20,
        progress: 50,
      },
    );

    expect(ready.status).toBe('ready');
    expect(ready.progress).toBe(100);
    expect(ready.modelKey).toBe('qmodel');
  });

  // 【補足】待ち人数がない場合は経過時間の割合を使う。720,000 / 3,600,000 = 0.2 → 19%、
  // 1,200,000 / 3,600,000 ≒ 0.333 → 31.67 → 32%。
  it('uses wait budget for progress when queue count is unavailable', () => {
    const first = modelQueueFromStatusEvent({
      status: 'queued',
      request_set_id: 'set-1',
      wait_time_ms: 10_000,
      queue_wait_elapsed_ms: 720_000,
      queue_max_wait_ms: 3_600_000,
    });
    const second = modelQueueFromStatusEvent(
      {
        status: 'queued',
        request_set_id: 'set-1',
        wait_time_ms: 8_000,
        queue_wait_elapsed_ms: 1_200_000,
        queue_max_wait_ms: 3_600_000,
      },
      first,
    );

    expect(first.progress).toBe(19);
    expect(first.waitElapsedMs).toBe(720_000);
    expect(first.maxWaitMs).toBe(3_600_000);
    expect(second.progress).toBe(32);
  });

  // 【補足】手がかりが何もなければ 4% ずつ進める（0 + 4 = 4%、4 + 4 = 8%）。止まって見えないようにするため。
  it('falls back to small progress steps without queue count or wait budget', () => {
    const first = modelQueueFromStatusEvent({
      status: 'queued',
      request_set_id: 'set-1',
      wait_time_ms: 10_000,
    });
    const second = modelQueueFromStatusEvent(
      {
        status: 'queued',
        request_set_id: 'set-1',
        wait_time_ms: 8_000,
      },
      first,
    );

    expect(first.progress).toBe(4);
    expect(second.progress).toBe(8);
  });

  // 【補足】request_set_id がなくても、request_id もどちらもない（undefined 同士）なら同じキューとみなして基準を引き継ぐ。
  it('keeps progress stable when request set id is omitted', () => {
    const first = modelQueueFromStatusEvent({
      status: 'queued',
      queue_count: 2000,
    });
    const second = modelQueueFromStatusEvent(
      {
        status: 'queued',
        queue_count: 1000,
      },
      first,
    );

    expect(second.initialQueueCount).toBe(2000);
    expect(second.progress).toBe(48);
  });

  // 【補足】request_id が変わったら別のリクエストなので前回の値を引き継がず、1000 人を新しい基準にする（進捗は最低値 3%）。
  it('resets progress when request id changes without a request set id', () => {
    const first = modelQueueFromStatusEvent({
      status: 'queued',
      request_id: 'request-1',
      queue_count: 2000,
    });
    const second = modelQueueFromStatusEvent(
      {
        status: 'queued',
        request_id: 'request-2',
        queue_count: 1000,
      },
      first,
    );

    expect(second.initialQueueCount).toBe(1000);
    expect(second.progress).toBe(3);
  });

  // 【補足】最初のイベントで待ち人数が 0 の場合、それを基準にすると「0 人中 0 人」で計算が壊れるため、基準にしない。
  // 進捗は手がかりなしの扱い（4%）になる。
  it('does not jump to near-complete for an initial queued zero count', () => {
    const first = modelQueueFromStatusEvent({
      status: 'queued',
      request_set_id: 'set-1',
      queue_count: 0,
    });

    expect(first.initialQueueCount).toBeUndefined();
    expect(first.progress).toBe(4);
  });

  // 【補足】前回が ready（100%）でも、その後また queued に戻ったら新しい待ちとして最初から数え直す。
  // 100% のバーのまま待たされる表示を防ぐため。
  it('does not reuse ready progress for a later queued update', () => {
    const queued = modelQueueFromStatusEvent(
      {
        status: 'queued',
        request_set_id: 'set-1',
        queue_count: 50,
      },
      {
        status: 'ready',
        requestSetId: 'set-1',
        modelKey: 'qmodel',
        progress: 100,
      },
    );

    expect(queued.status).toBe('queued');
    expect(queued.initialQueueCount).toBe(50);
    expect(queued.progress).toBe(3);
  });
});
