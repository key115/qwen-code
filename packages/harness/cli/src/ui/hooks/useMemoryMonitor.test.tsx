/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { render } from '../../test-utils/render.js';
import { vi } from 'vitest';
import {
  useMemoryMonitor,
  MEMORY_CHECK_INTERVAL,
  MEMORY_WARNING_THRESHOLD,
} from './useMemoryMonitor.js';
import process from 'node:process';
import { MessageType } from '../types.js';

// 【補足】このファイルの役割: useMemoryMonitor.ts（AppContainer.tsx から呼ばれる）の単体テスト。
// useMemoryMonitor は一定間隔（MEMORY_CHECK_INTERVAL = 1 分）で process.memoryUsage().rss を確認し、
// しきい値（MEMORY_WARNING_THRESHOLD = 7 GB）を超えたら履歴に警告メッセージを 1 回だけ追加する。
// フェイクタイマー（vi.useFakeTimers）で時間を早送りし、実際に 1 分待たずに検証している。
// process.memoryUsage は vi.spyOn で差し替え、任意のメモリ使用量を返させる。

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

  function TestComponent() {
    useMemoryMonitor({ addItem });
    return null;
  }

  // 【補足】しきい値未満なら時間を進めても警告しない。
  it('should not warn when memory usage is below threshold', async () => {
    memoryUsageSpy.mockReturnValue({
      rss: MEMORY_WARNING_THRESHOLD / 2,
    } as NodeJS.MemoryUsage);
    await render(<TestComponent />);
    vi.advanceTimersByTime(10000);
    expect(addItem).not.toHaveBeenCalled();
  });

  // 【補足】しきい値の 1.5 倍（10.5 GB）を返させ、1 周期後に WARNING が 1 回追加されることを確認する。
  // expect.any(Number) は addItem の第 2 引数（タイムスタンプ）を「何かの数値」として許容するマッチャー。
  it('should warn when memory usage is above threshold', async () => {
    memoryUsageSpy.mockReturnValue({
      rss: MEMORY_WARNING_THRESHOLD * 1.5,
    } as NodeJS.MemoryUsage);
    await render(<TestComponent />);
    vi.advanceTimersByTime(MEMORY_CHECK_INTERVAL);
    expect(addItem).toHaveBeenCalledTimes(1);
    expect(addItem).toHaveBeenCalledWith(
      {
        type: MessageType.WARNING,
        text: 'High memory usage detected: 10.50 GB. If you experience a crash, please file a bug report by running `/bug`',
      },
      expect.any(Number),
    );
  });

  // 【補足】警告が出続けると履歴が埋まるため、高メモリ状態が続いても警告は 1 回だけであることを確認する。
  it('should only warn once', async () => {
    memoryUsageSpy.mockReturnValue({
      rss: MEMORY_WARNING_THRESHOLD * 1.5,
    } as NodeJS.MemoryUsage);
    const { rerender } = await render(<TestComponent />);
    vi.advanceTimersByTime(MEMORY_CHECK_INTERVAL);
    expect(addItem).toHaveBeenCalledTimes(1);

    // Rerender and advance timers, should not warn again
    // 再描画してタイマーを進めても、警告は繰り返されないはずです。
    memoryUsageSpy.mockReturnValue({
      rss: MEMORY_WARNING_THRESHOLD * 1.5,
    } as NodeJS.MemoryUsage);
    rerender(<TestComponent />);
    vi.advanceTimersByTime(MEMORY_CHECK_INTERVAL);
    expect(addItem).toHaveBeenCalledTimes(1);
  });
});
