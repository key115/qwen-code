/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import type { Stats } from 'node:fs';
import * as path from 'node:path';
import { atomicWriteFile } from '../utils/atomicFileWrite.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { openNoFollow } from '../utils/no-follow-open.js';
import {
  rebuildProjectMemoryIndexLocked,
  recoverProjectMemoryIndex,
} from './indexer.js';
import {
  readProjectMemoryCursorLocked,
  withProjectMemoryCommit,
  writeProjectMemoryCursorLocked,
} from './project-commit.js';
import {
  AUTO_MEMORY_INDEX_FILENAME,
  AUTO_MEMORY_METADATA_FILENAME,
  getAutoMemoryRoot,
  getMemoryRootTrustedAnchor,
  getUserAutoMemoryIndexPath,
  getUserAutoMemoryRoot,
  type ProjectMemoryOwner,
} from './paths.js';
import { resolveTrustedMemoryRoot } from './trusted-memory-filesystem.js';
import {
  AUTO_MEMORY_SCHEMA_VERSION,
  type AutoMemoryExtractCursor,
  type AutoMemoryMetadata,
} from './types.js';

// 【補足】このファイルの役割: 自動メモリのディスク上の「器」（scaffold: ディレクトリ・メタデータ・
// 抽出カーソル・MEMORY.md 索引）を用意し、索引ファイルを安全に読み出す低レベルストア層。
//   - プロジェクトメモリ: ~/.qwen/projects/<hash>/memory/（./paths.ts の getAutoMemoryRoot）
//   - ユーザーメモリ   : ~/.qwen/memories/（getUserAutoMemoryRoot）
// 主な呼び出し元: ./remember.ts、./status.ts、./manager.ts、./extract.ts 等。
// セキュリティ面: プロジェクト側はシンボリックリンク経由の読み書きを防ぐため、no-follow オープンや
// 信頼済みルート解決（./trusted-memory-filesystem.ts）を経由する。書き込みは
// withProjectMemoryCommit（./project-commit.ts）のロック内で行い、他プロセスとの競合を避ける。

const debugLogger = createDebugLogger('AUTO_MEMORY_STORE');

// 【補足】メタデータ（スキーマバージョン・作成/更新日時）の初期値を作る。
// 引数 `now = new Date()` はデフォルト引数（【推測】テストで時刻を固定できるようにするため）。
export function createDefaultAutoMemoryMetadata(
  now = new Date(),
): AutoMemoryMetadata {
  const iso = now.toISOString();
  return {
    version: AUTO_MEMORY_SCHEMA_VERSION,
    createdAt: iso,
    updatedAt: iso,
  };
}

// 【補足】抽出カーソルの初期値。カーソルは会話のどこまでメモリ抽出を終えたかを記録する。
export function createDefaultAutoMemoryExtractCursor(
  now = new Date(),
): AutoMemoryExtractCursor {
  return {
    updatedAt: now.toISOString(),
  };
}

export function createDefaultAutoMemoryIndex(): string {
  return '';
}

// 【補足】索引の内容とファイル統計（Stats: mtime・サイズ等）。
// config.ts の Config.recordAutoMemoryIndexRead() が stats をファイル読み取りキャッシュ
// （getFileReadCache().recordRead）に記録する。
export interface AutoMemoryIndexRead {
  content: string;
  stats: Stats;
}

// 【補足】ファイルが存在しない場合だけ書き込む。flag 'wx' は「排他的作成」（既存なら EEXIST で失敗）で、
// 存在確認と作成をアトミックに行える（check-then-write の競合を避ける）。EEXIST は正常として無視。
async function writeFileIfMissing(
  filePath: string,
  content: string,
): Promise<void> {
  try {
    await fs.writeFile(filePath, content, {
      encoding: 'utf-8',
      flag: 'wx',
    });
  } catch (error) {
    const nodeError = error as NodeJS.ErrnoException;
    if (nodeError.code !== 'EEXIST') {
      throw error;
    }
  }
}

// 【補足】プロジェクトメモリの器を用意する（冪等: 何度呼んでも同じ結果）。コミットロック内で:
//   1. メモリルートを再帰的に作成
//   2. ルートの親ディレクトリにあるメタデータファイルを確認。通常ファイル以外（シンボリックリンク等）
//      なら拒否、無ければアトミック書き込みで作成（noFollow でリンク追従を禁止）
//   3. 抽出カーソルが無ければ初期値を書く
//   4. MEMORY.md が無ければトピック文書から索引を構築（失敗は警告のみ）
export async function ensureAutoMemoryScaffold(
  projectRoot: string,
  now = new Date(),
  owner?: ProjectMemoryOwner,
): Promise<void> {
  const root = getAutoMemoryRoot(projectRoot, owner);
  await withProjectMemoryCommit(
    root,
    async () => {
      await fs.mkdir(root, { recursive: true });
      const metadataFile = path.join(
        path.dirname(root),
        AUTO_MEMORY_METADATA_FILENAME,
      );
      try {
        if (!(await fs.lstat(metadataFile)).isFile()) {
          throw new Error(
            `Project memory state requires a regular file: ${metadataFile}`,
          );
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        await atomicWriteFile(
          metadataFile,
          `${JSON.stringify(createDefaultAutoMemoryMetadata(now), null, 2)}\n`,
          { encoding: 'utf-8', noFollow: true },
        );
      }
      if (!(await readProjectMemoryCursorLocked(root, owner))) {
        await writeProjectMemoryCursorLocked(
          root,
          createDefaultAutoMemoryExtractCursor(now),
        );
      }
      const indexExists = await fs
        .lstat(path.join(root, AUTO_MEMORY_INDEX_FILENAME))
        .then(
          () => true,
          (error: NodeJS.ErrnoException) => {
            if (error.code !== 'ENOENT') throw error;
            return false;
          },
        );
      if (!indexExists) {
        await rebuildProjectMemoryIndexLocked(root, owner).catch((error) => {
          debugLogger.warn(
            'Failed to bootstrap the project memory index:',
            error,
          );
        });
      }
    },
    owner,
  );
}

// 【補足】プロジェクトの MEMORY.md 内容を返す。存在しなければ null。
export async function readAutoMemoryIndex(
  projectRoot: string,
  owner?: ProjectMemoryOwner,
): Promise<string | null> {
  return (
    (await readAutoMemoryIndexWithStats(projectRoot, owner))?.content ?? null
  );
}

// 【補足】索引ファイルを開いて stat と内容を読む共通処理。ENOENT（不存在）は null。
// verifyRegularFile=true（プロジェクト側）では openNoFollow でシンボリックリンクを開かず、
// nonBlocking で FIFO 等による読み取りハングを避け、通常ファイルでなければ拒否する。
// 同じファイルハンドルで stat と read を行うので、間にファイルが差し替えられても一貫した結果になる。
async function readMemoryIndexWithStats(
  indexPath: string,
  verifyRegularFile = false,
): Promise<AutoMemoryIndexRead | null> {
  try {
    const handle = await (verifyRegularFile
      ? openNoFollow(indexPath, { nonBlocking: true })
      : fs.open(indexPath, 'r'));
    try {
      const stats = await handle.stat();
      if (verifyRegularFile && !stats.isFile()) {
        throw new Error(
          `Project memory index requires a regular file: ${indexPath}`,
        );
      }
      const content = await handle.readFile('utf-8');
      return { content, stats };
    } finally {
      await handle.close();
    }
  } catch (error) {
    const nodeError = error as NodeJS.ErrnoException;
    if (nodeError.code === 'ENOENT') {
      return null;
    }
    throw error;
  }
}

// 【補足】プロジェクト索引を読む前に、中断された索引再構築があれば復旧（recoverProjectMemoryIndex）し、
// メモリルートを信頼済みアンカーから解決する。解決できない（ルートが信頼できない）場合は null。
export async function readAutoMemoryIndexWithStats(
  projectRoot: string,
  owner?: ProjectMemoryOwner,
): Promise<AutoMemoryIndexRead | null> {
  const root = getAutoMemoryRoot(projectRoot, owner);
  const anchor = getMemoryRootTrustedAnchor(root, owner);
  await recoverProjectMemoryIndex(root, owner).catch((error: unknown) => {
    debugLogger.warn('Failed to repair the project memory index:', error);
  });
  const trustedRoot = await resolveTrustedMemoryRoot(root, anchor);
  return trustedRoot
    ? readMemoryIndexWithStats(
        path.join(trustedRoot, AUTO_MEMORY_INDEX_FILENAME),
        true,
      )
    : null;
}

/**
 * Ensure the user-level (cross-project) auto-memory dir + empty index exist.
 * Unlike the per-project scaffold, this does NOT seed meta.json or
 * extract-cursor.json — user memory has no per-project state to track.
 *
 * 日本語
 * ユーザーレベル（プロジェクト横断）の自動メモリディレクトリと空の索引が存在することを保証する。
 * プロジェクト単位の器と違い、meta.json や extract-cursor.json は作らない。ユーザーメモリには
 * 追跡すべきプロジェクト単位の状態がないため。
 */
export async function ensureUserAutoMemoryScaffold(): Promise<void> {
  await fs.mkdir(getUserAutoMemoryRoot(), { recursive: true });
  await writeFileIfMissing(
    getUserAutoMemoryIndexPath(),
    createDefaultAutoMemoryIndex(),
  );
}

// 【補足】ユーザー索引を読む。存在しなければ null。プロジェクト側と違い no-follow 検査はしない。
export async function readUserAutoMemoryIndex(): Promise<string | null> {
  try {
    return await fs.readFile(getUserAutoMemoryIndexPath(), 'utf-8');
  } catch (error) {
    const nodeError = error as NodeJS.ErrnoException;
    if (nodeError.code === 'ENOENT') {
      return null;
    }
    throw error;
  }
}

export async function readUserAutoMemoryIndexWithStats(): Promise<AutoMemoryIndexRead | null> {
  return readMemoryIndexWithStats(getUserAutoMemoryIndexPath());
}

export { AUTO_MEMORY_INDEX_FILENAME };
