/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { getTaskOutputDir, isNodeError, runLogger } from '@qwen-code/core';

// 【補足】このファイルの役割: バックグラウンドタスク（バックグラウンド実行したシェルコマンド等）の
// 出力ファイル（TaskOutput ディレクトリの *.output）のうち、最終更新から 7 日以上経ったものを削除する。
// deferredStartupTasks.ts の runStartupCleanup() から起動時に（1 日 1 回程度）呼ばれる。
// 結果の failed が 1 以上だと、呼び出し側は「完了」の印（センチネル）を更新せず次回再試行する。
const RETENTION_PERIOD_MS = 7 * 24 * 60 * 60 * 1000; // 7 days （7 日間）

export interface BackgroundLogCleanupResult {
  scanned: number;
  deleted: number;
  failed: number;
}

/**
 * Cleans up task output files older than 7 days.
 * Scans the TaskOutput directory for .output files.
 *
 * @param debugMode Whether to log detailed debug information.
 */
// 7 日より古いタスク出力ファイルを削除する。
// TaskOutput ディレクトリで .output ファイルを探す。
// 引数：debugMode：詳細なデバッグ情報を記録するかどうか。
export async function cleanupBackgroundLogs(
  debugMode: boolean = false,
): Promise<BackgroundLogCleanupResult> {
  const result: BackgroundLogCleanupResult = {
    scanned: 0,
    deleted: 0,
    failed: 0,
  };
  try {
    const outputDir = getTaskOutputDir();

    let entries;
    try {
      entries = await fs.readdir(outputDir, { withFileTypes: true });
    } catch (error) {
      // Directory doesn't exist, nothing to clean up
      // ディレクトリがないので削除対象もない。
      if (!(isNodeError(error) && error.code === 'ENOENT')) {
        result.failed++;
      }
      return result;
    }

    const now = Date.now();

    for (const entry of entries) {
      if (entry.isFile() && entry.name.endsWith('.output')) {
        result.scanned++;
        const filePath = path.join(outputDir, entry.name);
        try {
          const stats = await fs.stat(filePath);
          if (now - stats.mtime.getTime() > RETENTION_PERIOD_MS) {
            await fs.unlink(filePath);
            result.deleted++;
          }
        } catch (error) {
          result.failed++;
          if (debugMode) {
            runLogger.debug(
              `Failed to process output file ${entry.name}:`,
              error,
            );
          }
        }
      }
    }

    if (result.deleted > 0 && debugMode) {
      runLogger.debug(
        `Cleaned up ${result.deleted} expired task output files.`,
      );
    }
  } catch (error) {
    result.failed++;
    // Best-effort cleanup, don't let it crash the CLI
    // 後片付けは可能な範囲で行い、失敗しても CLI を異常終了させない。
    if (debugMode) {
      runLogger.warn('Task output cleanup failed:', error);
    }
  }
  return result;
}
