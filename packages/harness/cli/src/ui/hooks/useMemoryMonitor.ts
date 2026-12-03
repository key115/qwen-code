/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect } from 'react';
import process from 'node:process';
import { type HistoryItemWithoutId, MessageType } from '../types.js';

// 【補足】このファイルの役割: CLI プロセスのメモリ使用量を 1 分ごとに監視し、7 GB を超えたら履歴に警告を 1 回だけ出すフック。
// - 呼び出し元: packages/harness/cli/src/ui/AppContainer.tsx（historyManager を渡し、その addItem で警告を履歴に追加する）。
// - process.memoryUsage().rss は常駐セットサイズ（RSS: 実際に物理メモリ上にある量）。Java の Runtime.totalMemory() より広く、
//   ネイティブ領域も含むプロセス全体の値。
// - 警告を出したらタイマーを止めるので、同じ警告が繰り返し表示されることはない。
export const MEMORY_WARNING_THRESHOLD = 7 * 1024 * 1024 * 1024; // 7GB in bytes（7 GB をバイトで表した値。）
export const MEMORY_CHECK_INTERVAL = 60 * 1000; // one minute（1 分。メモリ使用量を確認する間隔。）

interface MemoryMonitorOptions {
  addItem: (item: HistoryItemWithoutId, timestamp: number) => void;
}

export const useMemoryMonitor = ({ addItem }: MemoryMonitorOptions) => {
  useEffect(() => {
    const intervalId = setInterval(() => {
      const usage = process.memoryUsage().rss;
      if (usage > MEMORY_WARNING_THRESHOLD) {
        addItem(
          {
            type: MessageType.WARNING,
            text:
              `High memory usage detected: ${(
                usage /
                (1024 * 1024 * 1024)
              ).toFixed(2)} GB. ` +
              'If you experience a crash, please file a bug report by running `/bug`',
          },
          Date.now(),
        );
        clearInterval(intervalId);
      }
    }, MEMORY_CHECK_INTERVAL);

    return () => clearInterval(intervalId);
  }, [addItem]);
};
