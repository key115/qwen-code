/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: QueryGuard（./QueryGuard.ts）の状態遷移テスト。
// QueryGuard は「いまエージェントへのクエリ（ユーザー入力 → LLM 応答の 1 往復）が実行中か」を表す
// 同期的な状態機械で、3 つの状態を持つ:
//   idle（待機）→ dispatching（キューから取り出したが非同期処理がまだ onQuery に届いていない）
//   → running（実行中）→ idle
// 目的は、入力キューの処理（services/queueProcessor.ts、CLI の useQueueProcessor.ts）が
// 非同期処理の隙間に二重にクエリを開始しないようにすること。
// generation（世代番号）は開始ごとに増え、古いクエリの end() が新しいクエリを誤って終了させるのを防ぐ。
// React の useSyncExternalStore（外部ストアの値を React に購読させる API）と組み合わせて
// CLI の AppContainer.tsx で使われるため、subscribe / getSnapshot の契約もテストしている。
import { describe, it, expect, vi } from 'vitest';
import { QueryGuard } from './QueryGuard.js';

describe('QueryGuard', () => {
  describe('initial state', () => {
    it('starts idle', () => {
      const guard = new QueryGuard();
      expect(guard.isActive).toBe(false);
      expect(guard.getSnapshot()).toBe(false);
      expect(guard.generation).toBe(0);
    });
  });

  // 【補足】reserve(): キュー処理がクエリ実行枠を予約する。idle のときだけ成功し、
  // dispatching / running 中は false を返して二重予約を防ぐ。
  describe('reserve', () => {
    it('transitions idle -> dispatching', () => {
      const guard = new QueryGuard();
      expect(guard.reserve()).toBe(true);
      expect(guard.isActive).toBe(true);
    });

    it('returns false if already dispatching', () => {
      const guard = new QueryGuard();
      guard.reserve();
      expect(guard.reserve()).toBe(false);
    });

    it('returns false if running', () => {
      const guard = new QueryGuard();
      guard.tryStart();
      expect(guard.reserve()).toBe(false);
    });
  });

  // 【補足】cancelReservation(): 予約したが処理するものが無かった場合に予約を取り消す。
  // dispatching 以外（idle や running）では何もしない。running 中に呼んでも実行中クエリを止めないことが重要。
  describe('cancelReservation', () => {
    it('transitions dispatching -> idle', () => {
      const guard = new QueryGuard();
      guard.reserve();
      guard.cancelReservation();
      expect(guard.isActive).toBe(false);
    });

    it('no-ops if not dispatching', () => {
      const guard = new QueryGuard();
      guard.cancelReservation(); // idle -> no change （idle なので変化なし）
      expect(guard.isActive).toBe(false);

      guard.tryStart();
      guard.cancelReservation(); // running -> no change （running なので変化なし）
      expect(guard.isActive).toBe(true);
    });
  });

  // 【補足】tryStart(): クエリを開始し、新しい世代番号を返す。idle（ユーザーの直接入力）からも
  // dispatching（キュー経由）からも開始でき、すでに running なら null を返す。
  // `guard.tryStart()!` の `!` は「null ではない」と型に断言する非 null アサーション。
  describe('tryStart', () => {
    it('transitions idle -> running, returns generation', () => {
      const guard = new QueryGuard();
      const gen = guard.tryStart();
      expect(gen).toBe(1);
      expect(guard.isActive).toBe(true);
      expect(guard.generation).toBe(1);
    });

    it('transitions dispatching -> running', () => {
      const guard = new QueryGuard();
      guard.reserve();
      const gen = guard.tryStart();
      expect(gen).toBe(1);
      expect(guard.isActive).toBe(true);
    });

    it('returns null if already running', () => {
      const guard = new QueryGuard();
      guard.tryStart();
      expect(guard.tryStart()).toBeNull();
    });

    it('increments generation each call', () => {
      const guard = new QueryGuard();
      const gen1 = guard.tryStart()!;
      guard.end(gen1);
      const gen2 = guard.tryStart()!;
      expect(gen2).toBe(gen1 + 1);
    });
  });

  // 【補足】end(gen): 自分が開始したクエリ（世代番号が一致）の場合だけ idle に戻す。
  // 例: クエリ A をキャンセル（forceEnd）→ クエリ B 開始 → 遅れて A の終了処理が end(genA) を呼んでも、
  // 世代が違うので B は終了させられない。
  describe('end', () => {
    it('transitions running -> idle when generation matches', () => {
      const guard = new QueryGuard();
      const gen = guard.tryStart()!;
      expect(guard.end(gen)).toBe(true);
      expect(guard.isActive).toBe(false);
    });

    it('returns false for stale generation', () => {
      const guard = new QueryGuard();
      const gen1 = guard.tryStart()!;
      guard.forceEnd();
      // gen1 is now stale
      // gen1 はもう古い世代になっている
      expect(guard.end(gen1)).toBe(false);
    });

    it('returns false if not running', () => {
      const guard = new QueryGuard();
      expect(guard.end(0)).toBe(false);
    });
  });

  // 【補足】forceEnd(): ユーザーのキャンセル（Esc 等）で強制的に idle に戻す。世代番号を進めて、
  // 実行中だった古いクエリの end() を無効化する。すでに idle なら世代を進めない（無駄な通知を避ける）。
  describe('forceEnd', () => {
    it('transitions running -> idle', () => {
      const guard = new QueryGuard();
      guard.tryStart();
      guard.forceEnd();
      expect(guard.isActive).toBe(false);
    });

    it('transitions dispatching -> idle', () => {
      const guard = new QueryGuard();
      guard.reserve();
      guard.forceEnd();
      expect(guard.isActive).toBe(false);
    });

    it('increments generation so stale end() returns false', () => {
      const guard = new QueryGuard();
      const gen = guard.tryStart()!;
      guard.forceEnd();
      expect(guard.end(gen)).toBe(false);
    });

    it('no-ops if already idle', () => {
      const guard = new QueryGuard();
      const gen = guard.generation;
      guard.forceEnd();
      expect(guard.generation).toBe(gen); // no increment （世代は増えない）
    });
  });

  // 【補足】React の useSyncExternalStore 用インターフェース。状態が変わるたびに購読者へ通知し、
  // React が getSnapshot() を呼んで再描画する。subscribe の戻り値は購読解除関数で、解除後は通知されない。
  describe('useSyncExternalStore interface', () => {
    it('subscribe notifies on state changes', () => {
      const guard = new QueryGuard();
      const listener = vi.fn();
      const unsub = guard.subscribe(listener);

      guard.tryStart();
      expect(listener).toHaveBeenCalledTimes(1);

      guard.forceEnd();
      expect(listener).toHaveBeenCalledTimes(2);

      unsub();
      guard.tryStart();
      expect(listener).toHaveBeenCalledTimes(2); // unsubscribed （購読解除済みなので増えない）
    });

    it('getSnapshot returns isActive', () => {
      const guard = new QueryGuard();
      expect(guard.getSnapshot()).toBe(false);
      guard.tryStart();
      expect(guard.getSnapshot()).toBe(true);
    });
  });

  // 【補足】実際の使われ方に沿った一連の流れ（キュー処理 → 実行 → 完了 → 次の予約）を通しで確認する。
  describe('full lifecycle', () => {
    it('reserve -> tryStart -> end cycle', () => {
      const guard = new QueryGuard();

      // Queue processor reserves
      // キュー処理が実行枠を予約する
      expect(guard.reserve()).toBe(true);
      expect(guard.isActive).toBe(true);

      // processQueueIfReady calls tryStart
      // processQueueIfReady が tryStart を呼ぶ
      const gen = guard.tryStart()!;
      expect(gen).toBe(1);
      expect(guard.isActive).toBe(true);

      // Query completes
      // クエリが完了する
      expect(guard.end(gen)).toBe(true);
      expect(guard.isActive).toBe(false);

      // Can start new cycle
      // 次のサイクルを開始できる
      expect(guard.reserve()).toBe(true);
    });

    it('reserve -> cancelReservation when queue empty', () => {
      const guard = new QueryGuard();
      guard.reserve();
      guard.cancelReservation();
      expect(guard.isActive).toBe(false);
      // Can reserve again immediately
      // すぐに再予約できる
      expect(guard.reserve()).toBe(true);
    });
  });
});
