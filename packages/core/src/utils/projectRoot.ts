/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { createDebugLogger } from './debugLogger.js';

// 【補足】このファイルの役割: 指定ディレクトリから親方向へ遡り、`.git` を持つ最も近い祖先
// （＝プロジェクトのルート）を見つける共通ヘルパー。
// 主な呼び出し元: packages/core/src/memory/memoryDiscovery.ts（QWEN.md 等のメモリファイル探索の上限決定）、
// packages/core/src/utils/memoryImportProcessor.ts（@import のパス解決範囲の決定）。
// 以前は両ファイルにプライベートなコピーがあったものをここに集約している。

const logger = createDebugLogger('PROJECT_ROOT');

/**
 * Walk up from `startDir` looking for the nearest ancestor that contains a
 * `.git` entry, and return that ancestor's path. Returns `null` if no
 * ancestor up to the filesystem root has `.git`.
 *
 * `.git` is a directory in a normal clone but a regular file (containing
 * `gitdir: <path>`) in git worktrees and submodules. Both shapes mark a
 * repo root — this helper accepts either, so callers don't silently break
 * for worktree / submodule users.
 *
 * Symlinks are intentionally not chased: `lstat` reports them as
 * `isSymbolicLink()`, which is neither a directory nor a regular file, so
 * the walk continues past them. That preserves the behavior the previous
 * private copies in `memoryDiscovery.ts` and `memoryImportProcessor.ts`
 * had.
 *
 * 日本語
 * `startDir` から上へ遡り、`.git` エントリを含む最も近い祖先ディレクトリを探してそのパスを返す。
 * ファイルシステムのルートまで `.git` を持つ祖先が無ければ `null` を返す。
 *
 * `.git` は通常のクローンではディレクトリだが、git worktree やサブモジュールでは
 * （`gitdir: <path>` を含む）通常ファイルになる。どちらの形もリポジトリのルートを示すので、
 * このヘルパーは両方を受け付け、worktree / サブモジュール利用者で呼び出し側が
 * 黙って壊れないようにしている。
 *
 * シンボリックリンクは意図的に辿らない: `lstat` はそれを `isSymbolicLink()` と報告し、
 * ディレクトリでも通常ファイルでもないため、探索はそこを通り過ぎて続行する。これは
 * 以前 `memoryDiscovery.ts` と `memoryImportProcessor.ts` にあったプライベートなコピーの
 * 挙動を維持するためである。
 */
export async function findProjectRoot(
  startDir: string,
): Promise<string | null> {
  let currentDir = path.resolve(startDir);
  while (true) {
    const gitPath = path.join(currentDir, '.git');
    try {
      const stats = await fs.lstat(gitPath);
      if (stats.isDirectory() || stats.isFile()) {
        return currentDir;
      }
    } catch (error: unknown) {
      // ENOENT is the expected case while walking up — don't log it.
      // Tests often mock fs in ways that throw non-ENOENT errors; stay
      // quiet there too.
      // 上へ遡る途中では ENOENT（存在しない）が想定どおりのケースなのでログに出さない。
      // テストでは fs をモックして ENOENT 以外の例外を投げることが多いので、そこでも静かにしておく。
      // 【補足】`'code' in error` はプロパティ存在チェックによる型の絞り込み（型ガード）。
      // catch の error は unknown 型なので、Java のように特定の例外クラスで catch できない代わりにこう判定する。
      const isENOENT =
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        (error as { code: string }).code === 'ENOENT';

      const isTestEnv =
        process.env['NODE_ENV'] === 'test' || process.env['VITEST'];

      if (!isENOENT && !isTestEnv) {
        if (typeof error === 'object' && error !== null && 'code' in error) {
          const fsError = error as { code: string; message: string };
          logger.warn(
            `Error checking for .git at ${gitPath}: ${fsError.message}`,
          );
        } else {
          logger.warn(
            `Non-standard error checking for .git at ${gitPath}: ${String(
              error,
            )}`,
          );
        }
      }
    }
    // 【補足】ルート（'/' や 'C:\'）では dirname が自分自身を返すので、それを探索終了条件にしている。
    const parentDir = path.dirname(currentDir);
    if (parentDir === currentDir) {
      return null;
    }
    currentDir = parentDir;
  }
}
