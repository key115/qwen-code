/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Path detection helpers extracted from filesystem.ts to
 * avoid circular dependencies between filesystem.ts and internalPaths.ts.
 *
 * These functions detect auto-memory paths (user-scope and project-scope)
 * for permission exemption purposes.
 *
 * 日本語
 * filesystem.ts から切り出したパス判定ヘルパー。filesystem.ts と internalPaths.ts の間の
 * 循環依存（circular dependency）を避けるために分けている。
 * これらの関数は、権限チェックの免除対象とするために自動メモリ（auto-memory）のパス
 * （ユーザースコープとプロジェクトスコープ）を判定する。
 * 【補足】自動メモリ: エージェントが会話から学んだ事項を自動で書き溜める Markdown ファイル群
 * （例: ~/.qwen/memory/ や ~/.qwen/projects/<id>/memory/）。エージェント自身が書き込むので、
 * 毎回ユーザーに確認を求めないよう権限判定で特別扱いする。
 */

import { posix } from 'node:path';
import type { InternalPathContext } from './internal-path-deps.js';
import { getPlatform } from '../../utils/platform.js';
import { windowsPathToPosixPath } from '../../utils/windowsPaths.js';

// ============================================================================
// Local path helpers (duplicated from filesystem.ts to avoid circular dep)
// ローカルのパスヘルパー（循環依存を避けるため filesystem.ts から複製したもの）
// ============================================================================

// 【補足】Windows パス（C:\foo）を POSIX 形式（/c/foo）に変換する。比較を 1 つの表現にそろえるため。

function toPosixPath(filePath: string): string {
  if (getPlatform() === 'windows') {
    return windowsPathToPosixPath(filePath);
  }
  return filePath;
}

function normalizeCaseForComparison(path: string): string {
  return path.toLowerCase();
}

// 【補足】filePath が dirPath そのもの、またはその配下にあるかを判定する。
// 末尾のスラッシュを取り除き、小文字化してから比較する（大文字小文字を区別しないファイルシステム対策）。
// `${dir}/` で前方一致させるのは、/foo/bar が /foo/barbaz に誤ってマッチしないようにするため。
function isUnderPosixDir(filePath: string, dirPath: string): boolean {
  const normalizedFile = normalizeCaseForComparison(
    toPosixPath(filePath).replace(/\/+$/, ''),
  );
  const normalizedDir = normalizeCaseForComparison(
    toPosixPath(dirPath).replace(/\/+$/, ''),
  );
  return (
    normalizedFile === normalizedDir ||
    normalizedFile.startsWith(`${normalizedDir}/`)
  );
}

// ============================================================================
// Auto-memory path detection
// 自動メモリのパス判定
// ============================================================================

// 【補足】segments[index] が設定ディレクトリ名（例: .qwen）のとき、その後が
// `projects/<プロジェクトID>/memory` という並びになっているかを判定する。
// 例: ['home','u','.qwen','projects','-home-u-repo','memory','x.md'] で index=2 なら true。

function isProjectAutoMemoryPath(segments: readonly string[], index: number) {
  return (
    segments[index + 1]?.toLowerCase() === 'projects' &&
    segments[index + 3]?.toLowerCase() === 'memory'
  );
}

/**
 * Checks if a path is an auto-memory path (user-scope or project-scope).
 * Used by both the permission pipeline (for exemption) and the dangerous-file
 * detector (to exclude auto-memory from dangerous path checks).
 *
 * 日本語
 * パスが自動メモリのパス（ユーザースコープまたはプロジェクトスコープ）かを判定する。
 * 権限パイプライン（免除のため）と、危険ファイル検出器（自動メモリを危険パス判定から外すため）の両方で使う。
 * 【補足】判定は 2 段階:
 * 1. ctx.autoMemoryDirs（例: ~/.qwen/memory）のいずれかの配下なら true
 * 2. パス中に設定ディレクトリ名（projectConfigDir の basename）があり、その後ろが
 *    projects/<id>/memory なら true（プロジェクトスコープのメモリ）
 * ctx の既定値 `= {}` は、引数省略時に空オブジェクトを使う TS のデフォルト引数。
 */
export function isAutoMemoryPath(
  posixPath: string,
  ctx: InternalPathContext = {},
): boolean {
  if (
    (ctx.autoMemoryDirs ?? []).some((dir) => isUnderPosixDir(posixPath, dir))
  ) {
    return true;
  }

  const segments = posixPath.split('/').filter(Boolean);
  return segments.some(
    (segment, index) =>
      !!ctx.projectConfigDir &&
      segment.toLowerCase() ===
        posix.basename(toPosixPath(ctx.projectConfigDir)).toLowerCase() &&
      isProjectAutoMemoryPath(segments, index),
  );
}
