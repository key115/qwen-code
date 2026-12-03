/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { AcpPreAttachBudget } from './pre-attach-budget.js';

// 【補足】このファイルの役割: pre-attach-budget.ts の AcpPreAttachBudget（ストリーム接続前に
// バッファされるフレームの、デーモン全体での予算カウンタ）の単体テスト。
// この予算は connection-registry.ts が SSE/WS ストリーム未接続の間に応答・イベントを溜めるときに使われ、
// メモリの使いすぎを防ぐ最後の砦になる。カウンタがずれると、予算が永久に枯渇して新規接続が失敗し続けたり、
// 逆に上限が効かなくなったりするため、加算・減算の対称性を細かく検証している。
describe('AcpPreAttachBudget', () => {
  // 【補足】フレーム数上限とバイト数上限のどちらか一方に達した時点で予約（tryReserve）が失敗すること、
  // そして失敗した予約はカウンタを一切増やさない（"atomically" ＝ 部分的に計上されない）ことを確認する。
  //   - byFrames: 2 フレームまで → 3 個目は 1 バイトでも拒否。usedBytes は 20 のまま、guardFailures が 1。
  //   - byBytes: 20 バイトまで → ちょうど 20 は成功、追加の 1 バイトは拒否。
  // toMatchObject は「指定したプロパティだけが一致すればよい」部分一致の検証。
  it('atomically enforces frame and byte limits', () => {
    const byFrames = new AcpPreAttachBudget({ maxFrames: 2, maxBytes: 100 });
    expect(byFrames.tryReserve(10)).toBeDefined();
    expect(byFrames.tryReserve(10)).toBeDefined();
    expect(byFrames.tryReserve(1)).toBeUndefined();
    expect(byFrames.snapshot()).toMatchObject({
      usedFrames: 2,
      usedBytes: 20,
      guardFailures: 1,
    });

    const byBytes = new AcpPreAttachBudget({ maxFrames: 10, maxBytes: 20 });
    expect(byBytes.tryReserve(20)).toBeDefined();
    expect(byBytes.tryReserve(1)).toBeUndefined();
    expect(byBytes.snapshot()).toMatchObject({
      usedFrames: 1,
      usedBytes: 20,
      guardFailures: 1,
    });
  });

  // 【補足】リース（tryReserve が返す予約の借用権）の操作がそれぞれ 1 回分しか効かない（冪等）ことを確認する。
  //   - markPendingDelivery() を 2 回呼んでも pendingDeliveryFrames は 1。
  //   - release() を 2 回呼んでも usedFrames/usedBytes は 0 で止まり、負数にならない。
  //   - highWater*（過去のピーク値）は解放後も 40 バイト／1 フレームのまま残る。
  // 配送完了・接続破棄など複数の経路から release() が呼ばれ得るため、二重解放で
  // カウンタが壊れない（予算を「水増し」しない）ことが重要。
  // `lease?.release()` の `?.` は lease が undefined なら呼び出しを丸ごとスキップする構文。
  it('tracks delivery ownership and releases leases idempotently', () => {
    const budget = new AcpPreAttachBudget({ maxFrames: 2, maxBytes: 100 });
    const lease = budget.tryReserve(40);
    expect(lease).toBeDefined();
    lease?.markPendingDelivery();
    lease?.markPendingDelivery();
    expect(budget.snapshot()).toMatchObject({
      usedFrames: 1,
      usedBytes: 40,
      pendingDeliveryFrames: 1,
      highWaterFrames: 1,
      highWaterBytes: 40,
    });

    lease?.release();
    lease?.release();
    expect(budget.snapshot()).toMatchObject({
      usedFrames: 0,
      usedBytes: 0,
      pendingDeliveryFrames: 0,
      highWaterFrames: 1,
      highWaterBytes: 40,
    });
  });

  // 【補足】解放（release）済みのリースに後から markPendingDelivery() が呼ばれても、
  // pendingDeliveryFrames が増えないことを確認する。もし増えてしまうと、それを打ち消す release() は
  // もう効かないため、配送待ちカウンタが永久に 1 ずれたままになる（非同期処理の順序が前後した場合の保護）。
  it('keeps counters unchanged when pending delivery is marked after release', () => {
    const budget = new AcpPreAttachBudget({ maxFrames: 1, maxBytes: 100 });
    const lease = budget.tryReserve(40);
    lease?.release();
    lease?.markPendingDelivery();
    expect(budget.snapshot()).toMatchObject({
      usedFrames: 0,
      usedBytes: 0,
      pendingDeliveryFrames: 0,
    });
  });
});
