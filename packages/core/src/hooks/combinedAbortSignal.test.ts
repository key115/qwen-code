/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import { createCombinedAbortSignal } from './combinedAbortSignal.js';

// 【補足】このファイルの役割: combinedAbortSignal.ts の createCombinedAbortSignal() のテスト。
// この関数は「外部の中断シグナル（AbortSignal）」と「タイムアウト」を 1 つの AbortSignal にまとめ、
// 後片付け用の cleanup() を返す。ここでは、既定で未中断であること、タイムアウト／外部中断のどちらでも中断されること、
// cleanup() でタイマーとイベントリスナーが解除されること（リーク防止）を検証する。
// 本番コードからの呼び出しは見当たらず、現状はこのテストのみが利用している（combinedAbortSignal.ts の補足参照）。
// タイムアウト系は vi.useFakeTimers() を使わず実時間（50ms/100ms）で待っている点に注意。

describe('createCombinedAbortSignal', () => {
  // 【補足】引数なしなら中断要因が無いので、シグナルは未中断のまま。
  it('should return a non-aborted signal by default', () => {
    const { signal, cleanup } = createCombinedAbortSignal();
    expect(signal.aborted).toBe(false);
    cleanup();
  });

  // 【補足】timeoutMs（50ms）経過後に中断されることを、実際に 100ms 待って確認する。
  it('should abort after timeout', async () => {
    const { signal, cleanup } = createCombinedAbortSignal(undefined, {
      timeoutMs: 50,
    });
    expect(signal.aborted).toBe(false);

    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(signal.aborted).toBe(true);
    cleanup();
  });

  // 【補足】外部の AbortController.abort() が、結合シグナルに同期的に伝播することを確認する。
  it('should abort when external signal is aborted', () => {
    const externalController = new AbortController();
    const { signal, cleanup } = createCombinedAbortSignal(
      externalController.signal,
    );
    expect(signal.aborted).toBe(false);

    externalController.abort();
    expect(signal.aborted).toBe(true);
    cleanup();
  });

  // 【補足】既に中断済みの外部シグナルを渡した場合、'abort' イベントは二度と発火しないので、
  // 作成時点で即座に中断済みにする必要がある（このケースを取りこぼさないことの確認）。
  it('should abort immediately if external signal is already aborted', () => {
    const externalController = new AbortController();
    externalController.abort();

    const { signal, cleanup } = createCombinedAbortSignal(
      externalController.signal,
    );
    expect(signal.aborted).toBe(true);
    cleanup();
  });

  it('should cleanup timeout timer', async () => {
    const { signal, cleanup } = createCombinedAbortSignal(undefined, {
      timeoutMs: 50,
    });

    cleanup();

    // Wait longer than timeout - should not abort because timer was cleared
    // タイムアウトより長く待つ。タイマーは解除済みなので中断されないはず。
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(signal.aborted).toBe(false);
  });

  // 【補足】vi.spyOn で removeEventListener を監視し、cleanup() が外部シグナルの 'abort' リスナーを外すことを確認する。
  // 外さないと長寿命の外部シグナルにリスナーが溜まり続けてメモリリークになる。
  it('should remove external abort listener on cleanup', () => {
    const externalController = new AbortController();
    const removeListenerSpy = vi.spyOn(
      externalController.signal,
      'removeEventListener',
    );
    const { signal, cleanup } = createCombinedAbortSignal(
      externalController.signal,
    );

    cleanup();
    externalController.abort();

    expect(removeListenerSpy).toHaveBeenCalledWith(
      'abort',
      expect.any(Function),
    );
    expect(signal.aborted).toBe(false);
  });

  // 【補足】外部シグナルとタイムアウトを併用した場合、先に起きた外部中断で即座に中断されることを確認する。
  it('should work with both external signal and timeout', async () => {
    const externalController = new AbortController();
    const { signal, cleanup } = createCombinedAbortSignal(
      externalController.signal,
      { timeoutMs: 200 },
    );

    // Abort external signal before timeout
    // タイムアウト前に外部シグナルを中断する。
    externalController.abort();
    expect(signal.aborted).toBe(true);
    cleanup();
  });

  // 【補足】外部シグナルより先にタイムアウトした場合に結合シグナルだけが中断されることを確認する。
  it('should timeout before external signal', async () => {
    const externalController = new AbortController();
    const { signal, cleanup } = createCombinedAbortSignal(
      externalController.signal,
      { timeoutMs: 50 },
    );

    // Wait for timeout
    // タイムアウトまで待つ。
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(signal.aborted).toBe(true);

    // External signal is still not aborted
    // 外部シグナルはまだ中断されていない（結合シグナルの中断は外部へは逆流しない）。
    expect(externalController.signal.aborted).toBe(false);
    cleanup();
  });
});
