/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 「ドリーム（dream）」= 自動メモリの定期的な整理（重複統合・分割）処理で、
// エージェントが書き出した操作マニフェスト `.dream-operations.json` を検証し、旧ファイルの削除を安全に適用する。
// エージェントは置き換え後のファイルを先に書き、削除したいファイルだけをマニフェストに列挙する。
// このモジュールは「パスがメモリルート内か」「シンボリックリンクでないか」「実行前スナップショットから変わっていないか」
// 「統合先・分割先が有効なメモリか」をすべて確認してから削除する（不正な操作は例外で全体を中止）。
// 主な呼び出し元: packages/core/src/memory/dream.ts（プロジェクトのドリーム）と user-dream.ts（ユーザーメモリのドリーム）。

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { validateStructuredAutoMemoryDocument } from './scan.js';
import {
  AUTO_MEMORY_INDEX_FILENAME,
  AUTO_MEMORY_PINNED_DIRNAME,
} from './paths.js';

export const DREAM_OPERATIONS_FILENAME = '.dream-operations.json';

// 【補足】重複統合: sources（削除される複数ファイル）の内容を target（残るファイル）にまとめた、という宣言。
interface DedupeOperation {
  type: 'dedupe';
  sources: string[];
  target: string;
}

// 【補足】分割: source（削除される 1 ファイル）を targets（2 つ以上の残るファイル）に分けた、という宣言。
interface SplitOperation {
  type: 'split';
  source: string;
  targets: string[];
}

// 【補足】`type` プロパティで判別する判別共用体（discriminated union）。`operation.type === 'dedupe'` で
// 分岐すると、その中では DedupeOperation 型として扱える（Java の sealed interface + instanceof に近い）。
type DreamOperation = DedupeOperation | SplitOperation;

interface DreamOperationsManifest {
  version: 1;
  delete: string[];
  operations: DreamOperation[];
}

export interface AppliedDreamOperations {
  deletedPaths: string[];
  dedupedEntries: number;
  splitEntries: number;
}

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((item) => typeof item === 'string')
  );
}

// 【補足】JSON.parse 結果（unknown）を手作業で検証し、型付きのマニフェストに変換する。
// version は 1 固定、dedupe は sources が 1 件以上、split は targets が 2 件以上でなければ不正。
function parseManifest(value: unknown): DreamOperationsManifest {
  if (!value || typeof value !== 'object') {
    throw new Error('Dream operations manifest must be an object.');
  }
  const record = value as Record<string, unknown>;
  if (
    record['version'] !== 1 ||
    !isStringArray(record['delete']) ||
    !Array.isArray(record['operations'])
  ) {
    throw new Error('Dream operations manifest has an invalid schema.');
  }

  const operations: DreamOperation[] = record['operations'].map((item) => {
    if (!item || typeof item !== 'object') {
      throw new Error('Dream operation must be an object.');
    }
    const operation = item as Record<string, unknown>;
    if (
      operation['type'] === 'dedupe' &&
      isStringArray(operation['sources']) &&
      operation['sources'].length > 0 &&
      typeof operation['target'] === 'string'
    ) {
      return {
        type: 'dedupe',
        sources: operation['sources'],
        target: operation['target'],
      };
    }
    if (
      operation['type'] === 'split' &&
      typeof operation['source'] === 'string' &&
      isStringArray(operation['targets']) &&
      operation['targets'].length >= 2
    ) {
      return {
        type: 'split',
        source: operation['source'],
        targets: operation['targets'],
      };
    }
    throw new Error('Dream operation has an invalid schema.');
  });

  return { version: 1, delete: record['delete'], operations };
}

// 【補足】エージェントが書いたパスを POSIX 形式に正規化し、危険なパスを拒否する。拒否条件:
// 空文字、絶対パス、`..` を含む（ディレクトリトラバーサル）、pinned/ 配下（ユーザーが固定したメモリ）、
// MEMORY.md（インデックスファイル）、拡張子 .md 以外。大文字小文字を無視して保護対象を判定する。
function normalizeRelativeMarkdownPath(value: string): string {
  const normalized = value.replaceAll('\\', '/');
  const canonical = path.posix.normalize(normalized);
  const protectedPath = canonical.toLowerCase();
  if (
    normalized.length === 0 ||
    path.posix.isAbsolute(normalized) ||
    normalized.split('/').includes('..') ||
    protectedPath.split('/')[0] === AUTO_MEMORY_PINNED_DIRNAME.toLowerCase() ||
    path.posix.basename(protectedPath) ===
      AUTO_MEMORY_INDEX_FILENAME.toLowerCase() ||
    !normalized.endsWith('.md')
  ) {
    throw new Error(`Dream operation contains an unsafe path: ${value}`);
  }
  return canonical;
}

// 【補足】filePath が root の「内側」（root 自身は除く）にあるかを path.relative の結果で判定する。
function isWithinRoot(filePath: string, root: string): boolean {
  const relative = path.relative(root, filePath);
  return (
    relative !== '' &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

// 【補足】相対パスを実在ファイルの実パスに解決する。途中のパス要素を 1 つずつ lstat して
// シンボリックリンクを拒否し（リンク経由でメモリルート外のファイルを消させない）、
// realpath 後もルート内にあること、通常ファイルであることを確認する。存在しなければ lstat が例外を投げる。
async function resolveExistingFile(
  memoryRoot: string,
  relativePath: string,
): Promise<string> {
  const realRoot = await fs.realpath(memoryRoot);
  let literalFile = realRoot;
  for (const segment of relativePath.split('/')) {
    literalFile = path.join(literalFile, segment);
    const stats = await fs.lstat(literalFile);
    if (stats.isSymbolicLink()) {
      throw new Error(`Dream operation cannot use symlinks: ${relativePath}`);
    }
  }

  const realFile = await fs.realpath(literalFile);
  if (!isWithinRoot(realFile, realRoot)) {
    throw new Error(`Dream operation escapes memory root: ${relativePath}`);
  }
  const stats = await fs.lstat(realFile);
  if (!stats.isFile()) {
    throw new Error(`Dream operation path is not a file: ${relativePath}`);
  }
  return realFile;
}

// 【補足】統合先・分割先のファイルが、構造化された有効な自動メモリ文書（scan.ts の検証）であることを確認する。
// 中身の無いファイルに置き換えて元を消す、といった情報消失を防ぐ。
async function validateTarget(
  filePath: string,
  relativePath: string,
): Promise<void> {
  const content = await fs.readFile(filePath, 'utf-8');
  if (!validateStructuredAutoMemoryDocument(content).valid) {
    throw new Error(`Dream target is not a valid memory: ${relativePath}`);
  }
}

// 【補足】マニフェストを読み込んで適用する本体。手順:
// 1. マニフェストが無ければ何もしない（削除なし）
// 2. delete の各パスを正規化し、ドリーム実行前のスナップショット（beforeSnapshot）に含まれることを確認
// 3. 実ファイルに解決し、内容がスナップショットから変わっていないこと（実行中の他者の更新を消さない）と重複が無いことを確認
// 4. 各操作を検証: 統合元・分割元は必ず削除対象であり、1 つの元ファイルは 1 つの操作にしか属さない。
//    統合先・分割先は削除対象ではなく、有効なメモリであること
// 5. 削除が 1 件以上あれば beforeDelete コールバックを呼んでから、中断シグナル（AbortSignal）を確認しつつ順に削除
// finally でマニフェスト自体は成功・失敗に関係なく必ず削除する（次回の実行に持ち越さないため）。
// 戻り値は削除したパスと、統合・分割された件数（ログ・ユーザーへの報告用）。
export async function applyDreamOperations(
  memoryRoot: string,
  beforeSnapshot: ReadonlyMap<string, { readonly content: string }>,
  abortSignal?: AbortSignal,
  beforeDelete?: () => Promise<void>,
): Promise<AppliedDreamOperations> {
  const manifestPath = path.join(memoryRoot, DREAM_OPERATIONS_FILENAME);
  let raw: string;
  try {
    raw = await fs.readFile(manifestPath, 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { deletedPaths: [], dedupedEntries: 0, splitEntries: 0 };
    }
    throw error;
  }

  try {
    const manifest = parseManifest(JSON.parse(raw) as unknown);
    const deletePaths = manifest.delete.map(normalizeRelativeMarkdownPath);
    if (deletePaths.some((relativePath) => !beforeSnapshot.has(relativePath))) {
      throw new Error(
        'Dream operations can only delete files from the pre-dream snapshot.',
      );
    }
    const resolvedDeletes = await Promise.all(
      deletePaths.map(async (relativePath) => ({
        relativePath,
        filePath: await resolveExistingFile(memoryRoot, relativePath),
      })),
    );
    await Promise.all(
      resolvedDeletes.map(async ({ relativePath, filePath }) => {
        const current = await fs.readFile(filePath, 'utf-8');
        if (current !== beforeSnapshot.get(relativePath)?.content) {
          throw new Error(
            `Dream delete source changed during the run: ${relativePath}`,
          );
        }
      }),
    );
    const deleteSet = new Set(resolvedDeletes.map(({ filePath }) => filePath));
    if (deleteSet.size !== resolvedDeletes.length) {
      throw new Error('Dream operations manifest contains duplicate deletes.');
    }
    const dedupedSources = new Set<string>();
    const claimedSources = new Set<string>();
    let splitEntries = 0;

    for (const operation of manifest.operations) {
      if (operation.type === 'dedupe') {
        const target = normalizeRelativeMarkdownPath(operation.target);
        const targetFile = await resolveExistingFile(memoryRoot, target);
        if (deleteSet.has(targetFile)) {
          throw new Error('Dream dedupe target cannot also be deleted.');
        }
        await validateTarget(targetFile, target);
        for (const sourceValue of operation.sources) {
          const source = normalizeRelativeMarkdownPath(sourceValue);
          const sourceFile = await resolveExistingFile(memoryRoot, source);
          if (!deleteSet.has(sourceFile) || sourceFile === targetFile) {
            throw new Error('Dream dedupe sources must be deleted files.');
          }
          if (claimedSources.has(sourceFile)) {
            throw new Error('Dream source cannot belong to two operations.');
          }
          claimedSources.add(sourceFile);
          dedupedSources.add(sourceFile);
        }
      } else {
        const source = normalizeRelativeMarkdownPath(operation.source);
        const sourceFile = await resolveExistingFile(memoryRoot, source);
        if (!deleteSet.has(sourceFile)) {
          throw new Error('Dream split source must be deleted.');
        }
        if (claimedSources.has(sourceFile)) {
          throw new Error('Dream source cannot belong to two operations.');
        }
        claimedSources.add(sourceFile);
        const targets = operation.targets.map(normalizeRelativeMarkdownPath);
        const resolvedTargets = await Promise.all(
          targets.map(async (relativePath) => ({
            relativePath,
            filePath: await resolveExistingFile(memoryRoot, relativePath),
          })),
        );
        const targetFiles = resolvedTargets.map(({ filePath }) => filePath);
        if (
          new Set(targetFiles).size !== targetFiles.length ||
          targetFiles.some((target) => deleteSet.has(target))
        ) {
          throw new Error(
            'Dream split targets must be unique surviving files.',
          );
        }
        await Promise.all(
          resolvedTargets.map(({ relativePath, filePath }) =>
            validateTarget(filePath, relativePath),
          ),
        );
        splitEntries += 1;
      }
    }

    if (resolvedDeletes.length > 0) await beforeDelete?.();
    for (const { filePath } of resolvedDeletes) {
      abortSignal?.throwIfAborted();
      await fs.unlink(filePath);
    }

    return {
      deletedPaths: resolvedDeletes.map(({ relativePath }) => relativePath),
      dedupedEntries: dedupedSources.size,
      splitEntries,
    };
  } finally {
    await fs.rm(manifestPath, { force: true });
  }
}
