/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { createDebugLogger } from './debugLogger.js';

const debugLogger = createDebugLogger('TOOL_RESULT_CLEANUP');

// 【補足】このファイルの役割: 大きなツール出力をファイルに退避した一時ファイル
// （`<グローバル一時ディレクトリ>/<プロジェクトハッシュ>/tool-results/*` と、旧形式の `<プロジェクトハッシュ>/*.output`）
// のうち、一定時間以上古いものを削除してディスクを解放する。
// 呼び出し元: packages/core/src/core/client.ts（Storage.getGlobalTempDir() と 24 時間を渡し、
// `void` を付けて await せずにバックグラウンドで実行する = 起動や会話をブロックしない）。
// すべての失敗は例外にせずログとカウントに留める（ベストエフォートの掃除処理のため）。

// 【補足】掃除結果の集計: 削除したファイル数、解放したバイト数、エラー件数。
export interface CleanupResult {
  filesDeleted: number;
  bytesFreed: number;
  errors: number;
}

// 【補足】globalTempDir 直下の各プロジェクトディレクトリを順に処理し、maxAgeMs（ミリ秒）より
// 更新日時（mtime）が古いファイルを削除する。for...of 内で await するので 1 ファイルずつ逐次処理になる
// （並列化しないことでファイルシステムへの負荷を抑える【推測】）。
export async function cleanupOldToolResults(
  globalTempDir: string,
  maxAgeMs: number,
): Promise<CleanupResult> {
  const result: CleanupResult = { filesDeleted: 0, bytesFreed: 0, errors: 0 };

  let projectDirs: string[];
  try {
    projectDirs = await fs.readdir(globalTempDir);
  } catch (error) {
    debugLogger.debug(`Cannot read globalTempDir ${globalTempDir}:`, error);
    return result;
  }

  const now = Date.now();

  for (const projectHash of projectDirs) {
    const projectDir = path.join(globalTempDir, projectHash);

    // 【補足】lstat はシンボリックリンクを辿らずにリンク自体の情報を返す。リンク先のディレクトリを
    // 誤って掃除しないよう、実ディレクトリのみ対象にしている。
    let projectStat;
    try {
      projectStat = await fs.lstat(projectDir);
    } catch (error) {
      debugLogger.debug(`Cannot stat ${projectDir}:`, error);
      result.errors++;
      continue;
    }
    if (!projectStat.isDirectory()) continue;

    await cleanupDirectory(
      path.join(projectDir, 'tool-results'),
      now,
      maxAgeMs,
      result,
    );
    await cleanupLegacyOutputFiles(projectDir, now, maxAgeMs, result);
  }

  if (result.filesDeleted > 0) {
    debugLogger.debug(
      `Cleaned up ${result.filesDeleted} tool result files, freed ${Math.round(result.bytesFreed / 1024)} KB`,
    );
  }
  if (result.errors > 0) {
    debugLogger.warn(`${result.errors} errors during tool result cleanup`);
  }

  return result;
}

// 【補足】tool-results ディレクトリ内の全エントリについて古ければ削除する。ディレクトリが無ければ何もしない。
async function cleanupDirectory(
  dir: string,
  now: number,
  maxAgeMs: number,
  result: CleanupResult,
): Promise<void> {
  let entries: string[];
  try {
    entries = await fs.readdir(dir);
  } catch (error) {
    debugLogger.debug(`Cannot read directory ${dir}:`, error);
    return;
  }

  for (const entry of entries) {
    await tryDeleteIfOld(path.join(dir, entry), now, maxAgeMs, result);
  }
}

// 【補足】旧バージョンがプロジェクトディレクトリ直下に置いていた `*.output` ファイルの掃除（後方互換）。
async function cleanupLegacyOutputFiles(
  dir: string,
  now: number,
  maxAgeMs: number,
  result: CleanupResult,
): Promise<void> {
  let entries: string[];
  try {
    entries = await fs.readdir(dir);
  } catch (error) {
    debugLogger.debug(`Cannot read directory ${dir}:`, error);
    return;
  }

  for (const entry of entries) {
    if (!entry.endsWith('.output')) continue;
    await tryDeleteIfOld(path.join(dir, entry), now, maxAgeMs, result);
  }
}

// 【補足】通常ファイルで、かつ mtime から maxAgeMs 以上経過していれば削除し、結果を集計する。
// 削除の間に他プロセスが先に消した場合（ENOENT）はエラーとして数えない（競合を許容する）。
async function tryDeleteIfOld(
  filePath: string,
  now: number,
  maxAgeMs: number,
  result: CleanupResult,
): Promise<void> {
  try {
    const stat = await fs.lstat(filePath);
    if (!stat.isFile()) return;
    if (now - stat.mtimeMs < maxAgeMs) return;

    await fs.unlink(filePath);
    result.filesDeleted++;
    result.bytesFreed += stat.size;
  } catch (error) {
    if (
      error &&
      typeof error === 'object' &&
      'code' in error &&
      error.code === 'ENOENT'
    ) {
      return;
    }
    debugLogger.debug(`Failed to clean up ${filePath}:`, error);
    result.errors++;
  }
}
