/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: delay.ts の delay(ms, signal?)（中断可能な待機）の単体テスト。
// delay は指定ミリ秒後に resolve する Promise を返し、AbortSignal が中断されると AbortError で reject する。
// リトライ待ちなどで使われ、ユーザーが Ctrl+C 等で処理を中断したときに待機をすぐ打ち切れるようにする。
// 検証の観点: 正常完了・中断済みシグナル・待機中の中断・後片付け（イベントリスナーとタイマーの解除）。
// 後片付けを怠ると、長時間動く CLI でリスナーやタイマーが溜まり続ける（メモリリーク）ため重要。
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { delay } from './delay.js';

describe('abortableDelay', () => {
  // 【補足】偽タイマーを使い、advanceTimersByTimeAsync で時間を進める（Async 版は進めた後に Promise の処理も流す）。
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('resolves after the specified duration without a signal', async () => {
    const promise = delay(100);
    await vi.advanceTimersByTimeAsync(100);
    await expect(promise).resolves.toBeUndefined();
  });

  it('resolves when a non-aborted signal is provided', async () => {
    const controller = new AbortController();
    const promise = delay(200, controller.signal);

    await vi.advanceTimersByTimeAsync(200);

    await expect(promise).resolves.toBeUndefined();
  });

  // 【補足】すでに中断済みのシグナルを渡したら、待たずに即 AbortError（message: 'Aborted'）で reject する。
  it('rejects immediately if the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();

    await expect(delay(50, controller.signal)).rejects.toMatchObject({
      name: 'AbortError',
      message: 'Aborted',
    });
  });

  it('rejects if the signal aborts while waiting', async () => {
    const controller = new AbortController();
    const promise = delay(500, controller.signal);

    await vi.advanceTimersByTimeAsync(100);
    controller.abort();

    await expect(promise).rejects.toMatchObject({
      name: 'AbortError',
      message: 'Aborted',
    });
  });

  // 【補足】正常完了時に abort リスナーが解除されることを、偽の AbortSignal で確認する。
  // addEventListener に渡されたリスナーを記録し、removeEventListener に同じ関数が渡されたかを比較している。
  // `as unknown as 型` は、本物の AbortSignal ではないオブジェクトを型チェック上だけ AbortSignal として扱うための二段キャスト。
  it('cleans up signal listeners after resolving', async () => {
    const removeEventListener = vi.fn();
    const mockSignal = {
      aborted: false,
      addEventListener: vi
        .fn()
        .mockImplementation((_type: string, listener: () => void) => {
          mockSignal.__listener = listener;
        }),
      removeEventListener,
      __listener: undefined as (() => void) | undefined,
    } as unknown as AbortSignal & { __listener?: () => void };

    const promise = delay(150, mockSignal);
    await vi.advanceTimersByTimeAsync(150);
    await promise;

    expect(mockSignal.addEventListener).toHaveBeenCalledTimes(1);
    expect(removeEventListener).toHaveBeenCalledTimes(1);
    expect(removeEventListener.mock.calls[0][1]).toBe(mockSignal.__listener);
  });

  // Technically unnecessary due to `onceTrue` but good sanity check
  // （日本語）`onceTrue` があるので厳密には不要だが、念のための健全性チェック（sanity check）
  it('cleans up signal listeners when aborted before completion', async () => {
    const controller = new AbortController();
    const removeEventListenerSpy = vi.spyOn(
      controller.signal,
      'removeEventListener',
    );

    const promise = delay(400, controller.signal);

    await vi.advanceTimersByTimeAsync(50);
    controller.abort();

    await expect(promise).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(removeEventListenerSpy).toHaveBeenCalledTimes(1);
  });

  // 【補足】中断時に setTimeout のタイマーも clearTimeout で解除されることを確認する（中断後にタイマーが残らない）。
  it('cleans up timeout when aborted before completion', async () => {
    const clearTimeoutSpy = vi.spyOn(global, 'clearTimeout');
    const controller = new AbortController();
    const promise = delay(400, controller.signal);

    await vi.advanceTimersByTimeAsync(50);
    controller.abort();

    await expect(promise).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(clearTimeoutSpy).toHaveBeenCalled();
  });
});
