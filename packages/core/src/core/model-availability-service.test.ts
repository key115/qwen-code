/**
 * @license
 * Copyright 2026 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: model-availability-service.ts の ModelAvailabilityService
// （モデルごとの利用可否を記録する状態機械）の単体テスト。llm-chat.ts のモデルフォールバックが
// このサービスで「枯渇したモデルを飛ばす」判断をするため、状態遷移を固定している:
//   - 未記録 → 利用可
//   - markRetryOncePerTurn（sticky）→ まだ利用可。consumeStickyAttempt で使い切ると利用不可、
//     resetTurn / 別キーの beginTurn で再び利用可（ターンごとに 1 回だけ再試行）
//   - markTerminal（quota / capacity）→ ターンをまたいでも利用不可。sticky で上書きされない
//   - markHealthy → 状態を消して利用可に戻す
// beforeEach で毎回新しいインスタンスを作り、テスト間で状態を共有しない。
import { describe, expect, it, beforeEach } from 'vitest';
import { ModelAvailabilityService } from './model-availability-service.js';

describe('ModelAvailabilityService', () => {
  let service: ModelAvailabilityService;
  const model = 'test-model';

  beforeEach(() => {
    service = new ModelAvailabilityService();
  });

  it('returns available snapshot when no state recorded', () => {
    expect(service.snapshot(model)).toEqual({ available: true });
  });

  // 【補足】sticky 状態の基本サイクル: 印を付けただけでは利用可 → 消費で利用不可 → ターン境界で復活。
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

  it('tracks a terminal capacity failure and upgrades a consumed sticky mark', () => {
    // markTerminal is retained ported API (its terminal/quota-marking caller is
    // a separate feature); pin both terminal reasons and that a terminal mark
    // upgrades an already-consumed sticky mark rather than being ignored.
    // markTerminal は移植時に残した API（terminal / quota の印を付ける呼び出し元は別機能）。
    // ここでは両方の terminal 理由と、terminal の印が既に消費済みの sticky の印を
    // 無視されずに上書き（格上げ）することを固定する。
    service.markRetryOncePerTurn(model);
    service.consumeStickyAttempt(model);
    expect(service.snapshot(model)).toEqual({
      available: false,
      reason: 'retry_once_per_turn',
    });

    service.markTerminal(model, 'capacity');
    expect(service.snapshot(model)).toEqual({
      available: false,
      reason: 'capacity',
    });

    // A turn boundary must not revive the terminal mark.
    // ターン境界で terminal の印が復活（利用可に戻る）してはならない。
    service.resetTurn();
    expect(service.snapshot(model)).toEqual({
      available: false,
      reason: 'capacity',
    });
  });

  // 【補足】より重い terminal の状態が、後から来た軽い sticky の印で上書きされないことの確認。
  it('does not override terminal failure with sticky failure', () => {
    service.markTerminal(model, 'quota');
    service.markRetryOncePerTurn(model);
    expect(service.snapshot(model)).toEqual({
      available: false,
      reason: 'quota',
    });
  });

  it('preserves consumed state when marking retry-once-per-turn again', () => {
    service.markRetryOncePerTurn(model);
    service.consumeStickyAttempt(model);

    // It is currently consumed
    // 現在は消費済みである
    expect(service.snapshot(model).available).toBe(false);

    // Marking it again should not reset the consumed flag
    // 再度印を付けても consumed フラグはリセットされないはず
    // 【補足】同じターン中に同じモデルが再び失敗しても、再試行の機会が増えないようにするため。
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
    // 再び sticky の印を付けると、新しい状態（未消費）になるはず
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

  it('resetTurn does not affect terminal models', () => {
    service.markTerminal(model, 'quota');
    service.resetTurn();
    expect(service.snapshot(model)).toEqual({
      available: false,
      reason: 'quota',
    });
  });

  // 【補足】beginTurn(key) はターンキーが変わったときだけ resetTurn 相当の処理をする。
  // 同じターン内の複数リクエスト（ツール呼び出し後の続きなど）で何度呼ばれても消費状態を保つため。
  it('beginTurn re-probes sticky models only when the turn key changes', () => {
    service.beginTurn('turn-1');
    service.markRetryOncePerTurn(model);
    service.consumeStickyAttempt(model);
    expect(service.snapshot(model).available).toBe(false);

    // Same turn: consumed state survives repeated requests.
    // 同じターン: 繰り返しのリクエストでも消費済み状態は残る。
    service.beginTurn('turn-1');
    expect(service.snapshot(model).available).toBe(false);

    // New turn: sticky model is re-probed once.
    // 新しいターン: sticky のモデルは 1 回だけ再度試される。
    service.beginTurn('turn-2');
    expect(service.snapshot(model).available).toBe(true);
  });

  it('beginTurn does not revive terminal models', () => {
    service.beginTurn('turn-1');
    service.markTerminal(model, 'quota');
    service.beginTurn('turn-2');
    expect(service.snapshot(model)).toEqual({
      available: false,
      reason: 'quota',
    });
  });
});
