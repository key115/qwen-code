/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { renderHook } from '@testing-library/react';
import { vi } from 'vitest';

// 【補足】このファイルの役割: useMemoryMonitor.ts（CLI プロセスのメモリ使用量を定期監視するフック）のテスト。
// フックは 2 つのタイマーを持つ:
//   1. MEMORY_CHECK_INTERVAL（1 分）ごと: RSS が警告しきい値を超えたら履歴に警告を 1 回だけ出し、自身を停止。
//   2. MEMORY_DEBUG_INTERVAL（30 秒）ごと: V8 ヒープ使用量が上限の 65% を超えたら compactOldItems（古い UI 履歴の圧縮）
//      を呼ぶ（5 分のクールダウン付き）。
// process.memoryUsage() をスパイで差し替えて任意のメモリ量を返し、偽タイマーで時間を進めて検証する。
// 長時間セッションでの OOM（メモリ不足）クラッシュを防ぐ仕組みなので、タイマーが止まらないことが重要。
//
// 【補足】debugLogger をモックに差し替え、compactOldItems の例外がログに記録されたかを確認できるようにする。
const { mockDebugLogger } = vi.hoisted(() => ({
  mockDebugLogger: {
    isEnabled: vi.fn().mockReturnValue(false),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));
vi.mock('@qwen-code/qwen-code-core/utils/debugLogger.js', () => ({
  createDebugLogger: () => mockDebugLogger,
}));

import {
  useMemoryMonitor,
  MEMORY_CHECK_INTERVAL,
  MEMORY_WARNING_THRESHOLD,
  MEMORY_UI_COMPACT_THRESHOLD,
  MEMORY_DEBUG_INTERVAL,
  UI_COMPACT_COOLDOWN_MS,
} from './useMemoryMonitor.js';
import process from 'node:process';
import { MessageType } from '../types.js';

describe('useMemoryMonitor', () => {
  const memoryUsageSpy = vi.spyOn(process, 'memoryUsage');
  const addItem = vi.fn();

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('should not warn when memory usage is below threshold', () => {
    memoryUsageSpy.mockReturnValue({
      rss: MEMORY_WARNING_THRESHOLD / 2,
    } as NodeJS.MemoryUsage);
    renderHook(() => useMemoryMonitor({ addItem }));
    vi.advanceTimersByTime(10000);
    expect(addItem).not.toHaveBeenCalled();
  });

  it('should warn when memory usage is above threshold', () => {
    memoryUsageSpy.mockReturnValue({
      rss: MEMORY_WARNING_THRESHOLD * 1.5,
    } as NodeJS.MemoryUsage);
    renderHook(() => useMemoryMonitor({ addItem }));
    vi.advanceTimersByTime(MEMORY_CHECK_INTERVAL);
    expect(addItem).toHaveBeenCalledTimes(1);
    expect(addItem).toHaveBeenCalledWith(
      {
        type: MessageType.WARNING,
        text: `High memory usage detected: ${((MEMORY_WARNING_THRESHOLD * 1.5) / (1024 * 1024 * 1024)).toFixed(2)} GB. If you experience a crash, please file a bug report by running \`/bug\``,
      },
      expect.any(Number),
    );
  });

  it('should only warn once', () => {
    memoryUsageSpy.mockReturnValue({
      rss: MEMORY_WARNING_THRESHOLD * 1.5,
    } as NodeJS.MemoryUsage);
    const { rerender } = renderHook(() => useMemoryMonitor({ addItem }));
    vi.advanceTimersByTime(MEMORY_CHECK_INTERVAL);
    expect(addItem).toHaveBeenCalledTimes(1);

    // Rerender and advance timers, should not warn again
    //
    // 日本語
    // 再描画してタイマーを進めても、警告は繰り返されないはずです。
    memoryUsageSpy.mockReturnValue({
      rss: MEMORY_WARNING_THRESHOLD * 1.5,
    } as NodeJS.MemoryUsage);
    rerender();
    vi.advanceTimersByTime(MEMORY_CHECK_INTERVAL);
    expect(addItem).toHaveBeenCalledTimes(1);
  });

  // 【補足】テスト名に「5GB」とあるが、実装のしきい値は固定値ではなく V8 ヒープ上限の 65%
  // （MEMORY_UI_COMPACT_THRESHOLD()）。テストもその関数の値 +1 を使っている。
  it('should call compactOldItems when heapUsed exceeds 5GB threshold', () => {
    const compactOldItems = vi.fn();
    memoryUsageSpy.mockReturnValue({
      rss: 1024,
      heapUsed: MEMORY_UI_COMPACT_THRESHOLD() + 1,
      heapTotal: MEMORY_UI_COMPACT_THRESHOLD() * 2,
    } as NodeJS.MemoryUsage);
    renderHook(() => useMemoryMonitor({ addItem, compactOldItems }));
    vi.advanceTimersByTime(MEMORY_DEBUG_INTERVAL);
    expect(compactOldItems).toHaveBeenCalledTimes(1);
  });

  it('should not call compactOldItems when heapUsed is below threshold', () => {
    const compactOldItems = vi.fn();
    memoryUsageSpy.mockReturnValue({
      rss: 1024,
      heapUsed: MEMORY_UI_COMPACT_THRESHOLD() - 1,
      heapTotal: MEMORY_UI_COMPACT_THRESHOLD() * 2,
    } as NodeJS.MemoryUsage);
    renderHook(() => useMemoryMonitor({ addItem, compactOldItems }));
    vi.advanceTimersByTime(MEMORY_DEBUG_INTERVAL);
    expect(compactOldItems).not.toHaveBeenCalled();
  });

  it('should respect 5-minute cooldown for compactOldItems', () => {
    const compactOldItems = vi.fn();
    memoryUsageSpy.mockReturnValue({
      rss: 1024,
      heapUsed: MEMORY_UI_COMPACT_THRESHOLD() + 1,
      heapTotal: MEMORY_UI_COMPACT_THRESHOLD() * 2,
    } as NodeJS.MemoryUsage);
    renderHook(() => useMemoryMonitor({ addItem, compactOldItems }));

    // First call triggers compaction
    // 最初の呼び出しで圧縮が実行される。
    vi.advanceTimersByTime(MEMORY_DEBUG_INTERVAL);
    expect(compactOldItems).toHaveBeenCalledTimes(1);

    // Within cooldown — should not trigger again
    // クールダウン中 — 再実行されないはず。
    vi.advanceTimersByTime(MEMORY_DEBUG_INTERVAL);
    expect(compactOldItems).toHaveBeenCalledTimes(1);

    // After cooldown — should trigger again
    // クールダウン後 — 再び実行されるはず。
    vi.advanceTimersByTime(UI_COMPACT_COOLDOWN_MS);
    expect(compactOldItems).toHaveBeenCalledTimes(2);
  });

  // 【補足】警告用タイマーが停止（clearInterval）した後も、圧縮用タイマーは動き続けることを確認する。
  // 実装で圧縮チェックを警告用タイマーとは別のタイマーに置いている理由そのものを固定するテスト。
  it('should keep running compactOldItems after warning interval self-destructs', () => {
    const compactOldItems = vi.fn();
    // RSS above warning threshold, heap below compaction threshold initially
    // 最初は RSS が警告しきい値を超え、ヒープは圧縮しきい値未満。
    memoryUsageSpy.mockReturnValue({
      rss: MEMORY_WARNING_THRESHOLD + 1,
      heapUsed: MEMORY_UI_COMPACT_THRESHOLD() - 1,
      heapTotal: MEMORY_UI_COMPACT_THRESHOLD() * 2,
    } as NodeJS.MemoryUsage);
    renderHook(() => useMemoryMonitor({ addItem, compactOldItems }));

    // Warning fires and self-destructs
    // 警告が出て、警告用タイマーは自身を停止する。
    vi.advanceTimersByTime(MEMORY_CHECK_INTERVAL);
    expect(addItem).toHaveBeenCalledTimes(1);

    // Now heap exceeds threshold — compaction should still work
    // ここでヒープがしきい値を超える — 圧縮は引き続き動くはず。
    memoryUsageSpy.mockReturnValue({
      rss: MEMORY_WARNING_THRESHOLD + 1,
      heapUsed: MEMORY_UI_COMPACT_THRESHOLD() + 1,
      heapTotal: MEMORY_UI_COMPACT_THRESHOLD() * 2,
    } as NodeJS.MemoryUsage);
    vi.advanceTimersByTime(MEMORY_DEBUG_INTERVAL);
    expect(compactOldItems).toHaveBeenCalledTimes(1);
  });

  // 【補足】compactOldItems が例外を投げても、エラーログに記録してタイマーは止まらないこと。
  // 例外がタイマーのコールバックから漏れると、以後の監視が止まったりプロセスが落ちたりするため。
  it('continues interval when compactOldItems throws', () => {
    const compactOldItems = vi
      .fn()
      .mockImplementationOnce(() => {
        throw new Error('compact boom');
      })
      .mockImplementation(() => {});
    memoryUsageSpy.mockReturnValue({
      rss: 1024,
      heapUsed: MEMORY_UI_COMPACT_THRESHOLD() + 1,
      heapTotal: MEMORY_UI_COMPACT_THRESHOLD() * 2,
    } as NodeJS.MemoryUsage);
    mockDebugLogger.error.mockClear();

    renderHook(() => useMemoryMonitor({ addItem, compactOldItems }));

    // First tick — compactOldItems throws, error is caught
    // 最初のティック — compactOldItems が例外を投げ、それが捕捉される。
    vi.advanceTimersByTime(MEMORY_DEBUG_INTERVAL);
    expect(compactOldItems).toHaveBeenCalledTimes(1);
    expect(mockDebugLogger.error).toHaveBeenCalledTimes(1);
    expect(mockDebugLogger.error).toHaveBeenCalledWith(
      expect.stringContaining('compactOldItems failed: compact boom'),
    );

    // Advance past cooldown + one more interval tick — compactOldItems is called again and succeeds
    // クールダウン + 1 ティック分進める — compactOldItems が再度呼ばれ、今度は成功する。
    vi.advanceTimersByTime(UI_COMPACT_COOLDOWN_MS + MEMORY_DEBUG_INTERVAL);
    expect(compactOldItems).toHaveBeenCalledTimes(2);
  });
});
