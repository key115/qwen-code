/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 指定ディレクトリ配下を幅優先探索（BFS: breadth-first search）し、
// 特定の名前のファイル（例: QWEN.md などのコンテキストファイル）がある場所を集める。
// - 非同期版 bfsFileSearch() はディレクトリをまとめて並列に readdir して高速化する。
// - 同期版 bfsFileSearchSync() は packages/harness/core/src/utils/pathCorrector.ts から呼ばれる。
// - maxDirs で走査ディレクトリ数に上限を設け、巨大なリポジトリでの探索時間を抑える。
// - fileService を渡すと .gitignore 等の無視ルールに従って除外する。
import * as fs from 'node:fs/promises';
import * as fsSync from 'node:fs';
import * as path from 'node:path';
import type { FileDiscoveryService } from '../services/fileDiscoveryService.js';
import type { FileFilteringOptions } from '../config/constants.js';
import { runLogger } from './runLogger.js';
import { getErrorMessage } from './errors.js';
// Simple console logger for now.
// TODO: Integrate with a more robust server-side logger.
// 当面は簡易なコンソールロガーを使う。
// TODO: より堅牢なサーバー側ロガーと統合する。
const logger = {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  debug: (...args: any[]) =>
    runLogger.debug('[DEBUG] [BfsFileSearch]', ...args),
};

// 【補足】探索オプション。`?` 付きのプロパティは省略可能（Java の Optional に近いが、未指定時は undefined になる）。
// fileName: 探すファイル名（完全一致） / ignoreDirs: 降りないディレクトリ名 / maxDirs: 走査上限数
// fileService / fileFilteringOptions: .gitignore 等による除外判定に使う。
interface BfsFileSearchOptions {
  fileName: string;
  ignoreDirs?: string[];
  maxDirs?: number;
  debug?: boolean;
  fileService?: FileDiscoveryService;
  fileFilteringOptions?: FileFilteringOptions;
}

/**
 * Performs a breadth-first search for a specific file within a directory structure.
 *
 * 日本語
 * ディレクトリ構造の中から特定のファイルを幅優先探索で探す（非同期版）。
 *
 * 【補足】処理の流れ:
 * 1. キュー（配列 + 先頭ポインタ queueHead）からまだ訪問していないディレクトリを最大 15 個取り出す
 * 2. それらを Promise.all で並列に readdir する（読めないディレクトリは警告して空扱い）
 * 3. processDirEntries() で、サブディレクトリはキューへ、一致ファイルは結果へ追加
 * 4. キューが空になるか maxDirs に達するまで繰り返す
 *
 * @param rootDir The directory to start the search from.（探索を開始するディレクトリ）
 * @param options Configuration for the search.（探索の設定）
 * @returns A promise that resolves to an array of paths where the file was found.（見つかったファイルパスの配列で解決される Promise）
 */
export async function bfsFileSearch(
  rootDir: string,
  options: BfsFileSearchOptions,
): Promise<string[]> {
  const { ignoreDirs = [], maxDirs = Infinity, debug = false } = options;
  const foundFiles: string[] = [];
  const queue: string[] = [rootDir];
  const visited = new Set<string>();
  let scannedDirCount = 0;
  let queueHead = 0; // Pointer-based queue head to avoid expensive splice operations （コストの高い splice/shift を避けるため、先頭位置をポインタで管理する）

  // Convert ignoreDirs array to Set for O(1) lookup performance
  // ignoreDirs 配列を Set に変換し、O(1) で検索できるようにする
  const ignoreDirsSet = new Set(ignoreDirs);

  // Process directories in parallel batches for maximum performance
  // 性能を最大化するため、ディレクトリを並列バッチで処理する
  const PARALLEL_BATCH_SIZE = 15; // Parallel processing batch size for optimal performance （最適な性能のための並列処理バッチサイズ）

  while (queueHead < queue.length && scannedDirCount < maxDirs) {
    // Fill batch with unvisited directories up to the desired size
    // 未訪問のディレクトリで、目標サイズ（maxDirs の残り以内）までバッチを埋める
    const batchSize = Math.min(PARALLEL_BATCH_SIZE, maxDirs - scannedDirCount);
    const currentBatch = [];
    while (currentBatch.length < batchSize && queueHead < queue.length) {
      const currentDir = queue[queueHead];
      queueHead++;
      if (!visited.has(currentDir)) {
        visited.add(currentDir);
        currentBatch.push(currentDir);
      }
    }
    scannedDirCount += currentBatch.length;

    if (currentBatch.length === 0) continue;

    if (debug) {
      logger.debug(
        `Scanning [${scannedDirCount}/${maxDirs}]: batch of ${currentBatch.length}`,
      );
    }

    // Read directories in parallel instead of one by one
    // 1 つずつではなく並列にディレクトリを読み込む
    const readPromises = currentBatch.map(async (currentDir) => {
      try {
        const entries = await fs.readdir(currentDir, { withFileTypes: true });
        return { currentDir, entries };
      } catch (error) {
        // Warn user that a directory could not be read, as this affects search results.
        // 検索結果に影響するため、ディレクトリを読めなかったことをユーザーに警告する。
        // （例外は投げず、空のエントリとして扱い探索を続行する）
        runLogger.warn(
          `[WARN] Skipping unreadable directory: ${currentDir} (${getErrorMessage(error)})`,
        );
        if (debug) {
          logger.debug(`Full error for ${currentDir}:`, error);
        }
        return { currentDir, entries: [] };
      }
    });

    const results = await Promise.all(readPromises);

    for (const { currentDir, entries } of results) {
      processDirEntries(
        currentDir,
        entries,
        options,
        ignoreDirsSet,
        queue,
        foundFiles,
      );
    }
  }

  return foundFiles;
}

/**
 * Performs a synchronous breadth-first search for a specific file within a directory structure.
 *
 * 日本語
 * ディレクトリ構造の中から特定のファイルを幅優先探索で探す（同期版）。
 * 【補足】非同期版と違い並列化はせず、1 ディレクトリずつ readdirSync する。
 * 同期処理が必要な箇所（pathCorrector.ts など）向け。
 *
 * @param rootDir The directory to start the search from.（探索を開始するディレクトリ）
 * @param options Configuration for the search.（探索の設定）
 * @returns An array of paths where the file was found.（見つかったファイルパスの配列）
 */
export function bfsFileSearchSync(
  rootDir: string,
  options: BfsFileSearchOptions,
): string[] {
  const { ignoreDirs = [], maxDirs = Infinity, debug = false } = options;
  const foundFiles: string[] = [];
  const queue: string[] = [rootDir];
  const visited = new Set<string>();
  let scannedDirCount = 0;
  let queueHead = 0;

  const ignoreDirsSet = new Set(ignoreDirs);

  while (queueHead < queue.length && scannedDirCount < maxDirs) {
    const currentDir = queue[queueHead];
    queueHead++;

    if (!visited.has(currentDir)) {
      visited.add(currentDir);
      scannedDirCount++;

      if (debug) {
        logger.debug(
          `Scanning Sync [${scannedDirCount}/${maxDirs}]: ${currentDir}`,
        );
      }

      try {
        const entries = fsSync.readdirSync(currentDir, { withFileTypes: true });
        processDirEntries(
          currentDir,
          entries,
          options,
          ignoreDirsSet,
          queue,
          foundFiles,
        );
      } catch (error) {
        runLogger.warn(
          `[WARN] Skipping unreadable directory: ${currentDir} (${getErrorMessage(error)})`,
        );
      }
    }
  }

  return foundFiles;
}

// 【補足】1 ディレクトリ分のエントリを振り分ける共通処理（同期/非同期の両方から使う）。
// - ディレクトリ: ignoreDirs に含まれず、fileService の無視ルールにも該当しなければキューに追加
// - ファイル: 名前が options.fileName と一致し、無視ルールに該当しなければ foundFiles に追加
// queue と foundFiles は引数で受け取った配列を直接変更する（呼び出し側の状態を更新する）。
function processDirEntries(
  currentDir: string,
  entries: fsSync.Dirent[],
  options: BfsFileSearchOptions,
  ignoreDirsSet: Set<string>,
  queue: string[],
  foundFiles: string[],
): void {
  for (const entry of entries) {
    const fullPath = path.join(currentDir, entry.name);
    const isDirectory = entry.isDirectory();
    const isMatchingFile = entry.isFile() && entry.name === options.fileName;

    if (!isDirectory && !isMatchingFile) {
      continue;
    }
    if (isDirectory && ignoreDirsSet.has(entry.name)) {
      continue;
    }

    if (
      options.fileService?.shouldIgnoreFile(fullPath, {
        respectGitIgnore: options.fileFilteringOptions?.respectGitIgnore,
        respectBrandIgnore: options.fileFilteringOptions?.respectBrandIgnore,
      })
    ) {
      continue;
    }

    if (isDirectory) {
      queue.push(fullPath);
    } else {
      foundFiles.push(fullPath);
    }
  }
}
