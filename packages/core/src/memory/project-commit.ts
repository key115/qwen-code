/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: プロジェクト層メモリへの書き込みを「コミット」として直列化する
// 排他制御と、状態ディレクトリ内の状態ファイル（extract-cursor.json、meta.json）の読み書きを担う。
// - withProjectMemoryCommit(): 同一プロセス内は Promise チェーンのキューで、プロセス間は
//   proper-lockfile によるファイルロックで、同じメモリルートへの操作を 1 つずつ実行する。
// - 抽出カーソル（extract cursor）: どのセッションの会話ログをどこまで処理したか、
//   MEMORY.md インデックスの再構築が保留中か（projectIndexRebuildPending）を記録する JSON。
//   壊れていれば退避（.corrupted）して修復する。
// 主な呼び出し元: project-write.ts、extract.ts、dream.ts、indexer.ts、forget.ts、store.ts、
// metadata-migration.ts。関数名の末尾 `Locked` は「コミットロック保持中に呼ぶこと」を意味する。

import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import lockfile from 'proper-lockfile';
import { atomicWriteFile } from '../utils/atomicFileWrite.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { openNoFollow } from '../utils/no-follow-open.js';
import { isSubpath, realpathNearestExisting } from '../utils/paths.js';
import {
  AUTO_MEMORY_EXTRACT_CURSOR_FILENAME,
  AUTO_MEMORY_METADATA_FILENAME,
  getAutoMemoryRoot,
  getMemoryRootTrustedAnchor,
  type ProjectMemoryOwner,
} from './paths.js';
import { resolveTrustedMemoryRoot } from './trusted-memory-filesystem.js';
import type { AutoMemoryExtractCursor, AutoMemoryMetadata } from './types.js';

// 【補足】メモリルート（実体パス）ごとの「最後に積まれた処理」の Promise。プロセス内キューの末尾。
const pending = new Map<string, Promise<unknown>>();
const debugLogger = createDebugLogger('PROJECT_MEMORY_COMMIT');
// 【補足】カーソルの updatedAt が無い/不正なときに使う既定値（1970-01-01T00:00:00.000Z）。
const EMPTY_CURSOR_TIMESTAMP = new Date(0).toISOString();

// 【補足】メモリルートの親ディレクトリ（= 状態ディレクトリ）を、信頼アンカー内であることを検証した
// うえで実体パスとして返す。
// - 既に存在する場合: resolveTrustedMemoryRoot で検証済みのパスを返す（状態ディレクトリ自体が
//   アンカーと同じ場所なら、ルートのシンボリックリンクを辿ることを許可する）。
// - 存在せず create=false: 未解決のパスをそのまま返す（後続の読み込みで ENOENT になる）。
// - 存在せず create=true: 実体パスがアンカー内にあることを確認してから mkdir する。
async function trustedStateDirectory(
  root: string,
  create: boolean,
  owner?: ProjectMemoryOwner,
): Promise<string> {
  const anchor = getMemoryRootTrustedAnchor(root, owner);
  const directory = path.dirname(root);
  const trusted = await resolveTrustedMemoryRoot(directory, anchor, {
    followRootSymlink: path.relative(anchor, directory) === '',
  });
  if (trusted || !create) return trusted ?? directory;

  const resolved = realpathNearestExisting(directory);
  if (!isSubpath(realpathNearestExisting(anchor), resolved)) {
    throw new Error('Project memory state is outside its runtime directory.');
  }
  await fs.mkdir(resolved, { recursive: true });
  return resolved;
}

// 【補足】状態ファイルをシンボリックリンクを辿らずに開いて読む（openNoFollow = O_NOFOLLOW 相当）。
// nonBlocking は FIFO などの特殊ファイルでブロックしないため。通常ファイル以外は拒否する。
// try/finally で必ずファイルハンドルを閉じる（Java の try-with-resources に相当）。
async function readStateFile(file: string): Promise<Buffer> {
  const handle = await openNoFollow(file, { nonBlocking: true });
  try {
    if (!(await handle.stat()).isFile()) {
      throw new Error(`Project memory state requires a regular file: ${file}`);
    }
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

async function readState<T>(
  root: string,
  filename: string,
  owner?: ProjectMemoryOwner,
): Promise<T> {
  const directory = await trustedStateDirectory(root, false, owner);
  const contents = await readStateFile(path.join(directory, filename));
  return JSON.parse(contents.toString('utf-8')) as T;
}

// 【補足】同じメモリルートに対する operation を直列に実行する（コミットロック）。手順:
//   1. 実体パスをキーに、プロセス内キューの末尾 Promise（previous）を取得する。
//   2. previous の失敗は無視し（.catch(() => undefined)）、その完了後に次の処理を始める。
//   3. 状態ディレクトリ内の `.<memoryルート名>-commit` をロック対象としてファイルロックを取得する
//      （他プロセスとの排他。最大 120 回、10〜100ms 間隔でリトライ）。
//   4. operation を実行し、finally で必ずロックを解放する。
//   5. 自分がキュー末尾のままなら Map から削除する（メモリリーク防止）。
// ジェネリクス <T> は operation の戻り値型をそのまま呼び出し元へ返すため（Java のジェネリックメソッドと同様）。
export async function withProjectMemoryCommit<T>(
  memoryRoot: string,
  operation: () => Promise<T>,
  owner?: ProjectMemoryOwner,
): Promise<T> {
  const queueKey = getProjectMemoryQueueKey(memoryRoot);
  const previous = pending.get(queueKey) ?? Promise.resolve();
  const next = previous
    .catch(() => undefined)
    .then(async () => {
      const target = path.join(
        await trustedStateDirectory(memoryRoot, true, owner),
        `.${path.basename(memoryRoot)}-commit`,
      );
      const release = await lockfile.lock(target, {
        realpath: false,
        retries: { retries: 120, minTimeout: 10, maxTimeout: 100 },
      });
      try {
        return await operation();
      } finally {
        await release();
      }
    });
  pending.set(queueKey, next);
  try {
    return await next;
  } finally {
    if (pending.get(queueKey) === next) pending.delete(queueKey);
  }
}

// 【補足】キューのキー。シンボリックリンクや別名パスでも同じルートなら同じキーになるよう、
// 最も近い既存パスまで実体解決する。manager.ts もこのキーでタスクの重複を判定している。
export function getProjectMemoryQueueKey(memoryRoot: string): string {
  return realpathNearestExisting(memoryRoot);
}

// 【補足】`value is Record<...>` は型ガード（type guard）: true を返すと呼び出し側で value の型が
// 絞り込まれる（Java の instanceof 後のキャストを型システムが自動で行うイメージ）。
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// 【補足】JSON.parse 済みの任意の値を、抽出カーソル型（AutoMemoryExtractCursor）として
// 検証・正規化する。不正なフィールドは安全な既定値（offset=0、updatedAt=親の値など）に
// 置き換え、1 つでも修正したら needsRepair=true を返す。未知のフィールドは `...extra` で
// そのまま保持する（前方互換のため）。
// `...(cond && { key })` は「cond が真のときだけプロパティを追加する」TypeScript/JS の慣用句
// （false をスプレッドしても何も追加されない）。
function decodeProjectMemoryCursor(value: unknown): {
  cursor: AutoMemoryExtractCursor;
  needsRepair: boolean;
} {
  const raw = isRecord(value) ? value : {};
  const {
    sessionId,
    processedOffset,
    projectIndexRebuildPending,
    sessions,
    updatedAt: rawUpdatedAt,
    ...extra
  } = raw;
  const updatedAt =
    typeof rawUpdatedAt === 'string' ? rawUpdatedAt : EMPTY_CURSOR_TIMESTAMP;
  let needsRepair =
    typeof rawUpdatedAt !== 'string' ||
    (sessionId !== undefined && typeof sessionId !== 'string') ||
    (projectIndexRebuildPending !== undefined &&
      projectIndexRebuildPending !== true);
  const checkedOffset = (offset: unknown): number | undefined => {
    if (offset === undefined) return undefined;
    if (
      typeof offset === 'number' &&
      Number.isSafeInteger(offset) &&
      offset >= 0
    ) {
      return offset;
    }
    needsRepair = true;
    return 0;
  };
  const offset = checkedOffset(processedOffset);
  const cursor: AutoMemoryExtractCursor = {
    ...extra,
    ...(typeof sessionId === 'string' && { sessionId }),
    ...(offset !== undefined && { processedOffset: offset }),
    ...(projectIndexRebuildPending === true && { projectIndexRebuildPending }),
    updatedAt,
  };
  if (isRecord(sessions)) {
    cursor.sessions = Object.fromEntries(
      Object.entries(sessions).map(([id, session]) => {
        if (!isRecord(session)) {
          needsRepair = true;
          return [id, { processedOffset: 0, updatedAt }];
        }
        return [
          id,
          {
            processedOffset: checkedOffset(session['processedOffset']),
            updatedAt:
              typeof session['updatedAt'] === 'string'
                ? session['updatedAt']
                : updatedAt,
          },
        ];
      }),
    );
  } else if (sessions !== undefined) {
    needsRepair = true;
  }
  return { cursor, needsRepair };
}

// 【補足】extract-cursor.json を読み込む。
// - ファイルが無ければ undefined。
// - EACCES（読み取り権限なし）でも、自分所有の通常ファイルで所有者読み取りビット（0o400）が
//   落ちているだけなら「壊れたカーソル」として扱い、修復対象にする（それ以外は例外を再送出）。
// - JSON 構文エラーも壊れたカーソル扱い（raw=undefined → 空カーソルにデコード）。
// - 修復が必要なら projectIndexRebuildPending=true を立て、repair=true のとき（＝ロック保持中）は
//   元ファイルを `<file>.<UUID>.corrupted` に退避してから書き直す。
async function loadProjectMemoryCursor(
  memoryRoot: string,
  owner: ProjectMemoryOwner | undefined,
  repair: boolean,
): Promise<AutoMemoryExtractCursor | undefined> {
  const directory = await trustedStateDirectory(memoryRoot, false, owner);
  const file = path.join(directory, AUTO_MEMORY_EXTRACT_CURSOR_FILENAME);
  let contents: Buffer | undefined;
  try {
    contents = await readStateFile(file);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return undefined;
    if (code !== 'EACCES') throw error;
    const stats = await fs.lstat(file);
    if (
      !stats.isFile() ||
      stats.uid !== process.geteuid?.() ||
      (stats.mode & 0o400) !== 0
    ) {
      throw error;
    }
  }
  let raw: unknown;
  try {
    if (contents) raw = JSON.parse(contents.toString('utf-8'));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  const { cursor, needsRepair } = decodeProjectMemoryCursor(raw);
  if (!needsRepair) return cursor;

  cursor.projectIndexRebuildPending = true;
  if (repair) {
    const backup = `${file}.${randomUUID()}.corrupted`;
    // Leave the original in place until the replacement has the pending bit.
    // （置き換え後のファイルに pending ビットが立つまでは、元ファイルをその場に残しておく。）
    // 【補足】内容が読めたときはコピー（flag 'wx' = 既存なら失敗）、読めなかった（権限なし）ときは
    // ハードリンクで退避する。
    if (contents) {
      await fs.writeFile(backup, contents, { flag: 'wx', mode: 0o600 });
    } else {
      await fs.link(file, backup);
    }
    await writeCursorFile(file, cursor, contents === undefined);
    debugLogger.warn('Preserved an invalid project memory cursor at', backup);
  }
  return cursor;
}

// 【補足】ロック無しでカーソルを読む（修復は書き込まず、メモリ上で pending を立てた値を返すだけ）。
// status.ts の状態表示や、indexer.ts の事前チェックなどから呼ばれる。
export function readProjectMemoryCursor(
  memoryRoot: string,
  owner?: ProjectMemoryOwner,
): Promise<AutoMemoryExtractCursor | undefined> {
  return loadProjectMemoryCursor(memoryRoot, owner, false);
}

/** Read and repair a cursor while holding the project commit lock. （プロジェクトのコミットロックを保持した状態で、カーソルを読み込み・修復する。） */
export function readProjectMemoryCursorLocked(
  memoryRoot: string,
  owner?: ProjectMemoryOwner,
): Promise<AutoMemoryExtractCursor | undefined> {
  return loadProjectMemoryCursor(memoryRoot, owner, true);
}

// 【補足】カーソルを整形 JSON として原子的に書き込む（一時ファイル → rename）。
// restoreReadPermission=true のときは mode 0o600 を強制し、読み取り権限が落ちていたファイルを復旧する。
function writeCursorFile(
  file: string,
  cursor: AutoMemoryExtractCursor,
  restoreReadPermission = false,
): Promise<void> {
  return atomicWriteFile(file, `${JSON.stringify(cursor, null, 2)}\n`, {
    encoding: 'utf-8',
    noFollow: true,
    ...(restoreReadPermission && { mode: 0o600, forceMode: true }),
  });
}

export function writeProjectMemoryCursorLocked(
  memoryRoot: string,
  cursor: AutoMemoryExtractCursor,
): Promise<void> {
  return writeCursorFile(
    path.join(path.dirname(memoryRoot), AUTO_MEMORY_EXTRACT_CURSOR_FILENAME),
    cursor,
  );
}

// 【補足】トピックファイルを書き換える「前」に、カーソルへ projectIndexRebuildPending=true を記録する。
// 書き込み途中でクラッシュしても、次回起動時に MEMORY.md の再構築が必要だと分かるようにするため
// （書き込み先行ログ（write-ahead）的な設計）。既に立っていれば何もしない。
export async function markProjectMemoryIndexPendingLocked(
  memoryRoot: string,
  owner?: ProjectMemoryOwner,
): Promise<void> {
  const cursor = (await readProjectMemoryCursorLocked(memoryRoot, owner)) ?? {
    updatedAt: EMPTY_CURSOR_TIMESTAMP,
  };
  if (!cursor.projectIndexRebuildPending) {
    await writeProjectMemoryCursorLocked(memoryRoot, {
      ...cursor,
      projectIndexRebuildPending: true,
    });
  }
}

// 【補足】コミットロック内で meta.json を読み → update コールバックで変更 → 書き戻す
// （read-modify-write）。updatedAt は now が既存値より新しい場合のみ更新する（ISO 文字列の
// 辞書順比較 = 時刻順比較）。meta.json が無い場合は readState が例外を投げる。
export async function updateProjectMemoryMetadata(
  projectRoot: string,
  now: Date,
  update: (metadata: AutoMemoryMetadata) => void,
  owner?: ProjectMemoryOwner,
): Promise<void> {
  const root = getAutoMemoryRoot(projectRoot, owner);
  await withProjectMemoryCommit(
    root,
    async () => {
      const filePath = path.join(
        path.dirname(root),
        AUTO_MEMORY_METADATA_FILENAME,
      );
      const metadata = await readState<AutoMemoryMetadata>(
        root,
        AUTO_MEMORY_METADATA_FILENAME,
        owner,
      );
      update(metadata);
      const updatedAt = now.toISOString();
      if (updatedAt > metadata.updatedAt) metadata.updatedAt = updatedAt;
      await atomicWriteFile(
        filePath,
        `${JSON.stringify(metadata, null, 2)}\n`,
        {
          encoding: 'utf-8',
          noFollow: true,
        },
      );
    },
    owner,
  );
}

export function readProjectMemoryMetadata(
  projectRoot: string,
  owner?: ProjectMemoryOwner,
): Promise<AutoMemoryMetadata> {
  return readState<AutoMemoryMetadata>(
    getAutoMemoryRoot(projectRoot, owner),
    AUTO_MEMORY_METADATA_FILENAME,
    owner,
  );
}
