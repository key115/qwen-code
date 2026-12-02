/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CLI プロセスのメモリ使用量を定期的に監視するフック。2 つのタイマーを持つ:
//   1. 30 秒ごと: デバッグログ出力と、V8 ヒープ使用量が上限の 65% を超えたときの UI 履歴圧縮
//      （useHistoryManager.ts の compactOldItems。5 分のクールダウン付き）。
//   2. 1 分ごと: RSS（プロセス全体の常駐メモリ）が警告しきい値を超えたら、履歴に警告を 1 回だけ出して自身を停止。
// 長時間のセッションで履歴が肥大化し、Node.js がメモリ不足（OOM）で落ちるのを防ぐための仕組み。
// 主な呼び出し元: ui/AppContainer.tsx。
import { useEffect, useRef } from 'react';
import process from 'node:process';
import os from 'node:os';
import v8 from 'v8';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { type HistoryItemWithoutId, MessageType } from '../types.js';

const debugLogger = createDebugLogger('MEMORY_MONITOR');

// Warn at the lower of 7 GB or 85% of system RAM — prevents OOM on
// machines with less than ~8 GB while keeping the threshold high enough
// on larger systems to avoid false positives.
//
// 日本語
// 7 GB とシステム RAM の 85% のうち低い方で警告する。RAM が約 8 GB 未満のマシンでのメモリ不足（OOM）を防ぎつつ、
// 大きなシステムでは誤検知を避けられる程度にしきい値を高く保つ。
export const MEMORY_WARNING_THRESHOLD = Math.min(
  7 * 1024 * 1024 * 1024,
  Math.floor(os.totalmem() * 0.85),
);
// 【補足】V8 のヒープ上限（heap_size_limit）の 65%。関数にしているのは呼び出しのたびに現在値を取得するため。
export const MEMORY_UI_COMPACT_THRESHOLD = () =>
  Math.floor(v8.getHeapStatistics().heap_size_limit * 0.65);
export const MEMORY_CHECK_INTERVAL = 60 * 1000; // one minute （1 分ごと）
export const MEMORY_DEBUG_INTERVAL = 30 * 1000; // 30 seconds for debug logging （デバッグログ用に 30 秒）
export const UI_COMPACT_COOLDOWN_MS = 5 * 60 * 1000; // 5 minutes （5 分のクールダウン）

interface MemoryMonitorOptions {
  addItem: (item: HistoryItemWithoutId, timestamp: number) => void;
  compactOldItems?: () => void;
}

export const useMemoryMonitor = ({
  addItem,
  compactOldItems,
}: MemoryMonitorOptions) => {
  const lastCompactRef = useRef(0);

  useEffect(() => {
    // Debug logging + UI compaction interval — runs every 30 s, never cleared.
    // UI compaction lives here (not in the warning interval) because the
    // warning interval self-destructs via clearInterval once RSS exceeds 7 GB,
    // which would also kill the compaction check.
    //
    // 日本語
    // デバッグログ + UI 圧縮用のインターバル — 30 秒ごとに実行し、（途中で）停止しない。
    // UI 圧縮を警告用インターバルではなくここに置いているのは、警告用インターバルは RSS が 7 GB を超えると
    // clearInterval で自身を停止するため、そこに置くと圧縮チェックまで止まってしまうからである。
    const debugIntervalId = setInterval(() => {
      const memUsage = process.memoryUsage();
      const heapUsed = memUsage.heapUsed / 1024 / 1024;
      const heapTotal = memUsage.heapTotal / 1024 / 1024;
      const rss = memUsage.rss / 1024 / 1024;
      const external = memUsage.external / 1024 / 1024;
      const arrayBuffers = memUsage.arrayBuffers / 1024 / 1024;

      if (debugLogger.isEnabled()) {
        debugLogger.debug(
          `[MEMORY_USAGE] ` +
            `heapUsed=${heapUsed.toFixed(1)}MB, ` +
            `heapTotal=${heapTotal.toFixed(1)}MB, ` +
            `rss=${rss.toFixed(1)}MB, ` +
            `external=${external.toFixed(1)}MB, ` +
            `arrayBuffers=${arrayBuffers.toFixed(1)}MB, ` +
            `heapUtilization=${((heapUsed / heapTotal) * 100).toFixed(1)}%`,
        );
      }

      // UI history compaction when heap exceeds threshold
      // ヒープがしきい値を超えたら UI 履歴を圧縮する（前回からクールダウン時間が経過している場合のみ）。
      const now = Date.now();
      if (
        compactOldItems &&
        memUsage.heapUsed > MEMORY_UI_COMPACT_THRESHOLD() &&
        now - lastCompactRef.current > UI_COMPACT_COOLDOWN_MS
      ) {
        lastCompactRef.current = now;
        if (debugLogger.isEnabled()) {
          debugLogger.debug(
            `[UI_COMPACT] heapUsed=${heapUsed.toFixed(1)}MB ` +
              `exceeds ${(MEMORY_UI_COMPACT_THRESHOLD() / 1024 / 1024).toFixed(0)}MB threshold, ` +
              `compacting UI history`,
          );
        }
        try {
          compactOldItems();
        } catch (err) {
          debugLogger.error(
            `[UI_COMPACT] compactOldItems failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }, MEMORY_DEBUG_INTERVAL);

    // Warning interval — warns once then self-destructs.
    // 警告用インターバル — 一度だけ警告し、その後は自身を停止する。
    // 【補足】しきい値は「7 GB または RAM の 85%」の低い方（MEMORY_WARNING_THRESHOLD）。
    const warningIntervalId = setInterval(() => {
      const usage = process.memoryUsage();

      if (usage.rss > MEMORY_WARNING_THRESHOLD) {
        debugLogger.warn(
          `[MEMORY_WARNING] High memory usage detected: ${(usage.rss / (1024 * 1024 * 1024)).toFixed(2)} GB`,
        );
        addItem(
          {
            type: MessageType.WARNING,
            text:
              `High memory usage detected: ${(
                usage.rss /
                (1024 * 1024 * 1024)
              ).toFixed(2)} GB. ` +
              'If you experience a crash, please file a bug report by running `/bug`',
          },
          Date.now(),
        );
        clearInterval(warningIntervalId);
      }
    }, MEMORY_CHECK_INTERVAL);

    return () => {
      clearInterval(debugIntervalId);
      clearInterval(warningIntervalId);
    };
  }, [addItem, compactOldItems]);
};
