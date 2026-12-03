/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi, beforeEach } from 'vitest';
import { ModelAvailabilityService } from './modelAvailabilityService.js';

// 【補足】このファイルの役割: modelAvailabilityService.ts の ModelAvailabilityService の単体テスト。
// モデルごとの健康状態（terminal = セッション中は回復しない失敗、sticky_retry = 1 ターン 1 回だけ再試行可）が
// snapshot() / selectFirstAvailable() / resetTurn() にどう反映されるかを検証する。
// 本番では config/config.ts の Config がこのサービスを 1 つ保持し、ターン開始時に resetTurn() が呼ばれる。
// 外部依存がない純粋なメモリ上のクラスなので、モックは使わず実インスタンスを直接操作する。

describe('ModelAvailabilityService', () => {
  let service: ModelAvailabilityService;
  const model = 'test-model';

  beforeEach(() => {
    service = new ModelAvailabilityService();
    vi.useRealTimers();
  });

  it('returns available snapshot when no state recorded', () => {
    expect(service.snapshot(model)).toEqual({ available: true });
  });

  // 【補足】sticky_retry の一生を確認する: 印を付けただけでは利用可（まだ 1 回試せる）→
  // consumeStickyAttempt() で今ターンの試行を使い切ると利用不可 → resetTurn() で次ターンは再び利用可。
  it('tracks retry-once-per-turn failures', () => {
    service.markRetryOncePerTurn(model);
    expect(service.snapshot(model)).toEqual({ available: true });

    service.consumeStickyAttempt(model);
    expect(service.snapshot(model)).toEqual({
      available: false,
      reason: 'retry_once_per_turn',
    });

    service.resetTurn();
    expect(service.snapshot(model)).toEqual({ available: true });
  });

  it('tracks terminal failures', () => {
    service.markTerminal(model, 'quota');
    expect(service.snapshot(model)).toEqual({
      available: false,
      reason: 'quota',
    });
  });

  // 【補足】一時的な失敗（sticky）で回復不能な失敗（terminal）が上書きされると、クォータ切れのモデルを
  // 次ターンでまた試してしまう。それを防ぐ優先順位のテスト。
  it('does not override terminal failure with sticky failure', () => {
    service.markTerminal(model, 'quota');
    service.markRetryOncePerTurn(model);
    expect(service.snapshot(model)).toEqual({
      available: false,
      reason: 'quota',
    });
  });

  // 【補足】フォールバック候補リスト [terminal, sticky, 健康] からの選択を 3 段階で確認する:
  // 1. 1 回目: terminal は skipped に入り、sticky モデルが未消費なので選ばれる（attempts: 1 が付く）
  // 2. sticky の試行を消費した後: sticky もスキップされ、健康なモデルが選ばれる（attempts は付かない）
  // 3. resetTurn() 後: sticky が再び試せるようになり、1 回目と同じ結果に戻る
  it('selects models respecting terminal and sticky states', () => {
    const stickyModel = 'stick-model';
    const healthyModel = 'healthy-model';

    service.markTerminal(model, 'capacity');
    service.markRetryOncePerTurn(stickyModel);

    const first = service.selectFirstAvailable([
      model,
      stickyModel,
      healthyModel,
    ]);
    expect(first).toEqual({
      selectedModel: stickyModel,
      attempts: 1,
      skipped: [
        {
          model,
          reason: 'capacity',
        },
      ],
    });

    service.consumeStickyAttempt(stickyModel);
    const second = service.selectFirstAvailable([
      model,
      stickyModel,
      healthyModel,
    ]);
    expect(second).toEqual({
      selectedModel: healthyModel,
      skipped: [
        {
          model,
          reason: 'capacity',
        },
        {
          model: stickyModel,
          reason: 'retry_once_per_turn',
        },
      ],
    });

    service.resetTurn();
    const third = service.selectFirstAvailable([
      model,
      stickyModel,
      healthyModel,
    ]);
    expect(third).toEqual({
      selectedModel: stickyModel,
      attempts: 1,
      skipped: [
        {
          model,
          reason: 'capacity',
        },
      ],
    });
  });

  it('preserves consumed state when marking retry-once-per-turn again', () => {
    service.markRetryOncePerTurn(model);
    service.consumeStickyAttempt(model);

    // It is currently consumed
    // 現時点では消費済み（このターンはもう試せない）
    expect(service.snapshot(model).available).toBe(false);

    // Marking it again should not reset the consumed flag
    // 再度印を付けても consumed フラグがリセットされてはいけない
    // 【補足】同じターン内で失敗のたびに印を付け直すと消費済みが解除され、失敗→再試行→失敗…の
    // 無限ループになる。実装側の「既に sticky_retry なら consumed を引き継ぐ」処理の検証。
    service.markRetryOncePerTurn(model);
    expect(service.snapshot(model).available).toBe(false);
  });

  it('clears consumed state when marked healthy', () => {
    service.markRetryOncePerTurn(model);
    service.consumeStickyAttempt(model);
    expect(service.snapshot(model).available).toBe(false);

    service.markHealthy(model);
    expect(service.snapshot(model).available).toBe(true);

    // If we mark it sticky again, it should be fresh (not consumed)
    // 【補足】markHealthy() は状態エントリ自体を削除するので、その後に sticky の印を付けると
    // 未消費（新品）の状態から始まる。直前のテストとの対比。
    service.markRetryOncePerTurn(model);
    expect(service.snapshot(model).available).toBe(true);
  });

  it('resetTurn resets consumed state for multiple sticky models', () => {
    const model2 = 'model-2';
    service.markRetryOncePerTurn(model);
    service.markRetryOncePerTurn(model2);

    service.consumeStickyAttempt(model);
    service.consumeStickyAttempt(model2);

    expect(service.snapshot(model).available).toBe(false);
    expect(service.snapshot(model2).available).toBe(false);

    service.resetTurn();

    expect(service.snapshot(model).available).toBe(true);
    expect(service.snapshot(model2).available).toBe(true);
  });

  // 【補足】resetTurn() が戻すのは sticky_retry の消費フラグだけで、terminal はターンをまたいでも維持される。
  it('resetTurn does not affect terminal models', () => {
    service.markTerminal(model, 'quota');
    service.resetTurn();
    expect(service.snapshot(model)).toEqual({
      available: false,
      reason: 'quota',
    });
  });
});
