/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { posix } from 'node:path';
import { getPlatform } from '../../utils/platform.js';
import { windowsPathToPosixPath } from '../../utils/windowsPathConvert.js';

// 【補足】このファイルの役割: 権限ルール（例: `Edit(//home/u/.qwen/memory/**)`）のパス部分を
// 生成するための小さなユーティリティ。自動メモリ等の内部エージェントに「このディレクトリ配下だけ
// 編集を許可する」ルールを動的に作るときに使う。
// 主な呼び出し元: core/src/services/autoMemoryExtractionService.ts、
// core/src/services/auto-memory-generation/independent-model-incremental-agent.ts、cli/src/sdkMemory.ts。

/** Use the same path representation when generating and matching rules. （ルールの生成時と照合時で同じパス表現を使う） */
export function toPosixPath(filePath: string): string {
  return getPlatform() === 'windows'
    ? windowsPathToPosixPath(filePath)
    : filePath;
}

/**
 * Build a directory rule using the permission DSL's absolute-path prefix.
 * `/repo/docs` becomes `//repo/docs/**`; `C:\\docs` becomes `//c/docs/**`.
 * Keep leading separators intact so network paths retain their shape.
 *
 * 日本語
 * 権限 DSL の「絶対パス用プレフィックス」を使ってディレクトリ用のルールを組み立てる。
 * `/repo/docs` は `//repo/docs/**` に、`C:\\docs` は `//c/docs/**` になる。
 * ネットワークパス（例: //server/share）の形を保つため、先頭の区切り文字はそのまま残す。
 * 【補足】権限ルールの DSL では `/x` はプロジェクトルートからの相対、`//x` が絶対パスを意味するため、
 * 絶対パスの先頭に / を 1 つ足している。末尾の `/**` は「配下すべて」を表すグロブ。
 */
export function directoryPermissionPattern(dirPath: string): string {
  const normalizedPath = toPosixPath(dirPath);
  const pathForPattern = normalizedPath.replace(/\/+$/, '') || normalizedPath;
  return posix.isAbsolute(pathForPattern)
    ? `/${pathForPattern}/**`
    : `${pathForPattern}/**`;
}
