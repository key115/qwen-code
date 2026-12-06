/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

import { describe, it, expect, vi } from 'vitest';
import { createAfterLayoutRegistry } from './layout-effects.js';

// 【補足】このファイルの役割: layout-effects.ts の createAfterLayoutRegistry() のテスト。
// この登録簿は「Yoga のレイアウト計算が終わった直後に実行したいコールバック」（hooks/use-after-layout.ts 経由で
// 登録される）を管理し、ink.tsx の settleLayoutForFrame() が各フレームで hasPending() / runPending() を呼ぶ。
// ここでは、実行待ち（armed / pending）の管理、優先度順の実行、登録解除、同一パス内の再登録の扱いを検証する。
describe('createAfterLayoutRegistry', () => {
  // 【補足】コールバックは「実行待ち」状態のときだけ 1 回実行され、markPending() で再び実行待ちになる。
  // 毎フレーム全コールバックを走らせないための仕組み。
  it('runs a registered callback once per arming', () => {
    const registry = createAfterLayoutRegistry();
    const callback = vi.fn();
    registry.register(callback, 0);

    // Registration arms it, so the first layout picks it up.
    // 登録時に実行待ちになるため、初回のレイアウトで処理される。
    registry.runPending();
    expect(callback).toHaveBeenCalledTimes(1);

    // Nothing committed since, so it must not run again.
    // 以後は何もコミットしていないので、再実行してはならない。
    registry.runPending();
    expect(callback).toHaveBeenCalledTimes(1);

    registry.markPending(callback);
    registry.runPending();
    expect(callback).toHaveBeenCalledTimes(2);
  });

  // 【補足】hasPending() は、収束ループ（settle loop）が「まだ処理すべきコールバックがあるか」を判断するのに使う。
  it('reports pending work so the settle loop knows to keep going', () => {
    const registry = createAfterLayoutRegistry();
    const callback = vi.fn();
    registry.register(callback, 0);

    expect(registry.hasPending()).toBe(true);
    registry.runPending();
    expect(registry.hasPending()).toBe(false);

    registry.markPending(callback);
    expect(registry.hasPending()).toBe(true);
  });

  // 【補足】priority の値が小さいもの（親コンテナ = 0）から実行する。親の計測結果が子の props になることが多く、
  // 逆順だと収束までのパスが 1 回余計にかかるため。
  it('runs lower priorities first regardless of registration order', () => {
    const registry = createAfterLayoutRegistry();
    const order: string[] = [];
    // Registered child-first, which is the order React runs layout effects in.
    // 子を先に登録する。
    // React がレイアウトエフェクトを実行する順序に合わせる。
    registry.register(() => order.push('items'), 1);
    registry.register(() => order.push('diagnostics'), 9);
    registry.register(() => order.push('container'), 0);

    registry.runPending();
    expect(order).toEqual(['container', 'items', 'diagnostics']);
  });

  // 【補足】register() の戻り値（解除関数）を呼ぶと、実行待ちだったコールバックも呼ばれなくなる。
  // アンマウント済みコンポーネントの状態更新を防ぐため。
  it('stops calling a callback after it unregisters', () => {
    const registry = createAfterLayoutRegistry();
    const callback = vi.fn();
    const unregister = registry.register(callback, 0);

    unregister();
    registry.runPending();
    expect(callback).not.toHaveBeenCalled();
    expect(registry.hasPending()).toBe(false);

    // markPending on a gone entry is a no-op, not a crash.
    // 削除済みの項目に対する markPending は、何もせずに終わる。
    registry.markPending(callback);
    expect(registry.hasPending()).toBe(false);
  });

  it('does not run callbacks armed by a callback in the same pass', () => {
    // Otherwise a callback that re-arms itself would spin forever inside one
    // pass instead of yielding to the settle loop's cap.
    // そうしないと、自分を再登録するコールバックが一度の処理内で無限に回り、収束を待つループ側で回数を制限できない。
    const registry = createAfterLayoutRegistry();
    let runs = 0;
    const callback = () => {
      runs++;
      registry.markPending(callback);
    };
    registry.register(callback, 0);

    registry.runPending();
    expect(runs).toBe(1);
    expect(registry.hasPending()).toBe(true);
  });

  // 【補足】何も登録されていなければ、実行待ちは無く runPending() も安全に何もしない。
  it('is inert when nothing is registered', () => {
    const registry = createAfterLayoutRegistry();
    expect(registry.hasPending()).toBe(false);
    expect(() => registry.runPending()).not.toThrow();
  });
});
