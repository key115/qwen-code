/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  copyFile,
  lstat,
  mkdir,
  opendir,
  readlink,
  realpath,
  stat,
  symlink,
} from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

import { isPathContained } from '../utils/pathContainment.js';
import { closeDirHandleQuietly } from '../utils/dirHandle.js';
import { runLogger } from '../utils/runLogger.js';

// 【補足】このファイルの役割: ディレクトリツリーを「安全に」コピーする。プラグインやスキルを
// キャッシュへインストールするときに使い、コピー後のディレクトリが元のディレクトリに依存しないようにする。
// 特にシンボリックリンク（symlink）の扱いが要点で、信頼境界（containmentRoot）の外を指すリンクは
// コピーしない。悪意あるプラグインが `link -> /etc/passwd` や `~/.ssh` を指すリンクを仕込んで
// 機密ファイルを読ませる攻撃を防ぐため。
// 主な呼び出し元: management/pluginInstallationHelpers.ts、management/marketplaceManager.ts、
// packages/harness/cli/src/utils/skillUtils.ts。

export interface ContainedTreeCopyOptions {
  /**
   * Canonical trust boundary for symlink targets. Defaults to `sourceRoot`.
   * Targets inside this root but outside `sourceRoot` are materialized.
   *
   * 日本語
   * シンボリックリンクのリンク先に対する正規化済みの信頼境界。既定は `sourceRoot`。
   * この境界の内側だが `sourceRoot` の外側にあるリンク先は、実体化（materialize: 中身をコピー）される。
   * 【補足】例: git リポジトリのサブディレクトリをプラグインとしてコピーする場合、containmentRoot に
   * リポジトリ全体を渡すと、サブディレクトリ外（同じリポジトリ内）を指すリンクは中身ごとコピーされる。
   */
  containmentRoot?: string;
}

// 【補足】コピー結果の統計。rewritten: コピー先内部を指すよう張り替えたリンク数、
// materialized: 実体化したリンク数、skipped: 危険・壊れている等でスキップしたリンク数。
export interface ContainedTreeCopyResult {
  rewrittenSymlinks: number;
  materializedSymlinks: number;
  skippedSymlinks: number;
}

// 【補足】再帰コピー中に共有する状態（各ルートは realpath で正規化済み）と、結果の集計。
interface CopyState {
  sourceRoot: string;
  destinationRoot: string;
  containmentRoot: string;
  result: ContainedTreeCopyResult;
}

/**
 * Copy a contained source tree without leaving the destination dependent on
 * the source tree.
 *
 * Symlink policy:
 * - target inside sourceRoot: recreate a relative link into destinationRoot
 * - target inside containmentRoot but outside sourceRoot: materialize content
 * - target outside containmentRoot, broken, cyclic, or non-regular: skip + warn
 *
 * 日本語
 * 境界内に収まったソースツリーをコピーする。コピー先がソースツリーに依存した状態にならないようにする。
 *
 * シンボリックリンクの方針:
 * - リンク先が sourceRoot の内側: destinationRoot 内を指す相対リンクとして作り直す
 * - リンク先が containmentRoot の内側だが sourceRoot の外側: 中身を実体化してコピー
 * - リンク先が containmentRoot の外側・壊れている・循環している・通常ファイル/ディレクトリでない:
 *   スキップして警告
 *
 * 【補足】realpath でシンボリックリンクや `..` を解決した「正規パス」で比較するのが要点。
 * 文字列のまま比較すると、`a/../../etc` のようなパスで境界チェックをすり抜けられてしまう。
 */
export async function copyContainedTree(
  sourceRoot: string,
  destinationRoot: string,
  options: ContainedTreeCopyOptions = {},
): Promise<ContainedTreeCopyResult> {
  const canonicalSourceRoot = await realpath(resolve(sourceRoot));
  const canonicalContainmentRoot = await realpath(
    resolve(options.containmentRoot ?? sourceRoot),
  );

  if (!isPathContained(canonicalSourceRoot, canonicalContainmentRoot)) {
    throw new Error(
      `Copy source "${sourceRoot}" resolves outside containment root "${options.containmentRoot}"`,
    );
  }

  const sourceStats = await stat(canonicalSourceRoot);
  if (!sourceStats.isDirectory()) {
    throw new Error(`Copy source is not a directory: ${sourceRoot}`);
  }

  const state: CopyState = {
    sourceRoot: canonicalSourceRoot,
    destinationRoot: resolve(destinationRoot),
    containmentRoot: canonicalContainmentRoot,
    result: {
      rewrittenSymlinks: 0,
      materializedSymlinks: 0,
      skippedSymlinks: 0,
    },
  };

  await copyDirectory(
    canonicalSourceRoot,
    state.destinationRoot,
    state,
    new Set([canonicalSourceRoot]),
  );
  return state.result;
}

/** Backward-compatible plugin-specific name for the shared safe copier. （共通の安全コピー関数に対する、後方互換のためのプラグイン向け別名） */
export const copyPluginTree = copyContainedTree;

// 【補足】ディレクトリ内の各エントリを順にコピーする。opendir + `for await` でエントリを 1 件ずつ
// 非同期に読み出す（巨大ディレクトリでも一括で配列化しない）。ハンドルは finally で必ず閉じる。
// activeDirectories は「現在たどっている経路上のディレクトリ（正規パス）」で、循環検出に使う。
async function copyDirectory(
  sourceDir: string,
  destinationDir: string,
  state: CopyState,
  activeDirectories: Set<string>,
): Promise<void> {
  await mkdir(destinationDir, { recursive: true });
  const handle = await opendir(sourceDir);
  try {
    for await (const entry of handle) {
      await copyEntry(
        join(sourceDir, entry.name),
        join(destinationDir, entry.name),
        state,
        activeDirectories,
      );
    }
  } finally {
    await closeDirHandleQuietly(handle);
  }
}

// 【補足】1 エントリをコピーする。lstat（リンク自体の情報を取る stat）で種類を判定し、
// リンク → copySymlink、ディレクトリ → 循環チェックの上で再帰、通常ファイル → copyFile、
// それ以外（デバイスファイル、FIFO 等）→ 警告してスキップ。
// nextActive を新しい Set で作るのは、兄弟ディレクトリ間で経路情報を共有しないため（経路ごとの循環判定）。
async function copyEntry(
  sourcePath: string,
  destinationPath: string,
  state: CopyState,
  activeDirectories: Set<string>,
): Promise<void> {
  const sourceStats = await lstat(sourcePath);

  if (sourceStats.isSymbolicLink()) {
    await copySymlink(
      sourcePath,
      destinationPath,
      state,
      activeDirectories,
    );
    return;
  }

  if (sourceStats.isDirectory()) {
    const canonicalDirectory = await realpath(sourcePath);
    if (activeDirectories.has(canonicalDirectory)) {
      recordSkippedSymlink(sourcePath, 'directory cycle', state);
      return;
    }
    const nextActive = new Set(activeDirectories);
    nextActive.add(canonicalDirectory);
    await copyDirectory(
      canonicalDirectory,
      destinationPath,
      state,
      nextActive,
    );
    return;
  }

  if (sourceStats.isFile()) {
    await mkdir(dirname(destinationPath), { recursive: true });
    await copyFile(sourcePath, destinationPath);
    return;
  }

  runLogger.warn(`[TreeCopy] Skipping non-regular entry: ${sourcePath}`);
}

// 【補足】シンボリックリンク 1 件を方針どおりに処理する。判定の順番:
//   1. realpath でリンク先を解決できなければ（壊れたリンク）スキップ
//   2. stat できなければスキップ / 通常ファイル・ディレクトリ以外ならスキップ
//   3. 現在の経路上のディレクトリを指す（循環）ならスキップ
//   4. containmentRoot の外ならスキップ（セキュリティ上最も重要なチェック）
//   5. sourceRoot の内側ならコピー先内の同じ位置を指す相対リンクに張り替える
//   6. それ以外（境界内・sourceRoot 外）なら中身を実体化してコピー
async function copySymlink(
  sourcePath: string,
  destinationPath: string,
  state: CopyState,
  activeDirectories: Set<string>,
): Promise<void> {
  let canonicalTarget: string;
  try {
    canonicalTarget = await realpath(sourcePath);
  } catch (error) {
    const declaredTarget = await readlink(sourcePath).catch(() => 'unknown');
    recordSkippedSymlink(
      sourcePath,
      `broken target ${declaredTarget}: ${formatError(error)}`,
      state,
    );
    return;
  }

  let targetStats;
  try {
    targetStats = await stat(canonicalTarget);
  } catch (error) {
    recordSkippedSymlink(
      sourcePath,
      `cannot stat target ${canonicalTarget}: ${formatError(error)}`,
      state,
    );
    return;
  }

  if (!targetStats.isDirectory() && !targetStats.isFile()) {
    recordSkippedSymlink(
      sourcePath,
      `non-regular target ${canonicalTarget}`,
      state,
    );
    return;
  }

  if (
    targetStats.isDirectory() &&
    activeDirectories.has(canonicalTarget)
  ) {
    recordSkippedSymlink(
      sourcePath,
      `cyclic target ${canonicalTarget}`,
      state,
    );
    return;
  }

  if (!isPathContained(canonicalTarget, state.containmentRoot)) {
    recordSkippedSymlink(
      sourcePath,
      `target escapes containment root: ${canonicalTarget}`,
      state,
    );
    return;
  }

  if (isPathContained(canonicalTarget, state.sourceRoot)) {
    const targetRelativeToSource = relative(
      state.sourceRoot,
      canonicalTarget,
    );
    if (
      targetRelativeToSource === '..' ||
      targetRelativeToSource.startsWith(`..${sep}`) ||
      isAbsolute(targetRelativeToSource)
    ) {
      recordSkippedSymlink(
        sourcePath,
        `cannot map internal target ${canonicalTarget}`,
        state,
      );
      return;
    }

    const destinationTarget = join(
      state.destinationRoot,
      targetRelativeToSource,
    );
    const rewrittenTarget = relative(dirname(destinationPath), destinationTarget);
    await mkdir(dirname(destinationPath), { recursive: true });
    await symlink(
      rewrittenTarget || '.',
      destinationPath,
      targetStats.isDirectory() ? 'dir' : 'file',
    );
    state.result.rewrittenSymlinks++;
    return;
  }

  const nextActive = new Set(activeDirectories);
  if (targetStats.isDirectory()) {
    nextActive.add(canonicalTarget);
    await copyDirectory(
      canonicalTarget,
      destinationPath,
      state,
      nextActive,
    );
  } else {
    await mkdir(dirname(destinationPath), { recursive: true });
    await copyFile(canonicalTarget, destinationPath);
  }
  state.result.materializedSymlinks++;
}

// 【補足】スキップしたリンクを集計し、理由付きで警告ログを出す。
function recordSkippedSymlink(
  sourcePath: string,
  reason: string,
  state: CopyState,
): void {
  state.result.skippedSymlinks++;
  runLogger.warn(`[TreeCopy] Skipping symlink ${sourcePath}: ${reason}`);
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
