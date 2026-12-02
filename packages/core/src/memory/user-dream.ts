/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ユーザーメモリ（プロジェクト横断の User Memory）の「dream」
// （既存メモリの統合・整理）の状態管理と実行本体。
// - メタデータ JSON（getUserAutoMemoryMetadataPath()）を、ファイルロック（proper-lockfile）+
//   アトミック書き込みで安全に読み書きする。
// - ユーザーメモリへの書き込み回数（dirtyMutations）や文書数から、dream が必要か（pending）を判定する。
// - runManagedUserAutoMemoryDream で、サブエージェント実行 → 変更の検証 → 削除操作の適用 →
//   インデックス（MEMORY.md）再構築までを行う。
// 呼び出し元: packages/core/src/memory/manager.ts（record/mark/complete/fail 各関数と
// runManagedUserAutoMemoryDream、スケジューリング判定で readUserAutoMemoryMetadata と各定数を使う）。
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import lockfile from 'proper-lockfile';
import type { Config } from '../config/config.js';
import { atomicWriteFile } from '../utils/atomicFileWrite.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import {
  diffDreamSnapshots,
  dreamRelativePaths,
  snapshotDreamFiles,
  validateDreamSnapshotChanges,
  type AutoMemoryDreamResult,
  type DreamSnapshotEntry,
} from './dream.js';
import {
  applyDreamOperations,
  type AppliedDreamOperations,
  DREAM_OPERATIONS_FILENAME,
} from './dream-operations.js';
import { rebuildAutoMemoryIndexAtRoot } from './indexer.js';
import {
  getMemoryBaseDir,
  getUserAutoMemoryMetadataPath,
  getUserAutoMemoryRoot,
} from './paths.js';
import { scanUserAutoMemoryTopicDocuments } from './scan.js';
import { ensureUserAutoMemoryScaffold } from './store.js';
import {
  AUTO_MEMORY_SCHEMA_VERSION,
  type UserAutoMemoryDreamStatus,
  type UserAutoMemoryMetadata,
} from './types.js';
import { planUserAutoMemoryDreamByAgent } from './user-dream-agent-planner.js';

const debugLogger = createDebugLogger('AUTO_MEMORY_USER_DREAM');

// 【補足】dream を必要と判定するしきい値と、実行間隔の制御値。
// - DIRTY_MUTATIONS: 前回 dream 以降の書き込みがこの回数以上なら pending
// - MIN_HOURS: 前回成功から最低この時間は空ける（manager.ts で使用）
// - FAILURE_BACKOFF_HOURS: 失敗後、次の試行まで空ける時間（manager.ts で使用）
// - DOCUMENT_LIMIT: ユーザーメモリの文書数がこれ以上なら pending
const DEFAULT_USER_DREAM_DIRTY_MUTATIONS = 10;
export const DEFAULT_USER_DREAM_MIN_HOURS = 24;
export const DEFAULT_USER_DREAM_FAILURE_BACKOFF_HOURS = 1;
const DEFAULT_USER_DREAM_DOCUMENT_LIMIT = 120;

// 【補足】メタデータファイルのロック設定。複数の CLI プロセスが同時に更新しても壊れないよう
// 排他する。ロック取得失敗時は最大 8 回、25ms から倍々（上限 500ms）で再試行する。
// stale: 10 秒以上更新されないロックは異常終了したプロセスの残骸とみなす。
const METADATA_LOCK_OPTIONS: lockfile.LockOptions = {
  realpath: false,
  retries: { retries: 8, minTimeout: 25, maxTimeout: 500, factor: 2 },
  stale: 10_000,
};

interface UserMemoryMutationState {
  metadata: UserAutoMemoryMetadata;
  documentCount: number;
}

// 【補足】JSON から読んだ status が正当な値かを実行時に検証するための集合。
// TypeScript のユニオン型は実行時には消えるため、検証用に値の一覧を別途持つ必要がある。
const USER_DREAM_STATUSES = new Set<UserAutoMemoryDreamStatus>([
  'idle',
  'pending',
  'running',
  'updated',
  'noop',
  'failed',
  'cancelled',
]);

// 【補足】`value is string` は型ガード（type guard）。true を返した後の呼び出し側では
// value が string 型として扱われる（Java の instanceof 後のキャストを型システムが自動で行うイメージ）。
function isValidTimestamp(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

function defaultUserMetadata(now: Date): UserAutoMemoryMetadata {
  const timestamp = now.toISOString();
  return {
    version: AUTO_MEMORY_SCHEMA_VERSION,
    createdAt: timestamp,
    updatedAt: timestamp,
    dirtyMutations: 0,
    status: 'idle',
  };
}

// 【補足】メタデータファイルが無ければ既定値で作る。flag: 'wx' は「存在しない場合のみ作成」
// （存在すれば EEXIST で失敗）なので、他プロセスと競合しても既存ファイルを上書きしない。
async function ensureUserMetadata(now: Date): Promise<void> {
  await fs.mkdir(getMemoryBaseDir(), { recursive: true });
  try {
    await fs.writeFile(
      getUserAutoMemoryMetadataPath(),
      `${JSON.stringify(defaultUserMetadata(now), null, 2)}\n`,
      { encoding: 'utf-8', flag: 'wx' },
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
}

// 【補足】メタデータを読み込み、内容を検証する。JSON が壊れている・バージョン違い・
// 不正な値が 1 つでもある場合は、既定値で上書き（アトミック書き込み）してそれを返す。
// 呼び出し元: manager.ts（dream を実行すべきか判定）と mutateUserMetadata()。
export async function readUserAutoMemoryMetadata(
  now = new Date(),
): Promise<UserAutoMemoryMetadata> {
  await ensureUserMetadata(now);
  const metadataPath = getUserAutoMemoryMetadataPath();
  const raw = await fs.readFile(metadataPath, 'utf-8');
  let value: Partial<UserAutoMemoryMetadata>;
  try {
    const parsed = JSON.parse(raw) as unknown;
    value =
      parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Partial<UserAutoMemoryMetadata>)
        : {};
  } catch {
    value = {};
  }
  if (
    value.version !== AUTO_MEMORY_SCHEMA_VERSION ||
    !isValidTimestamp(value.createdAt) ||
    !isValidTimestamp(value.updatedAt) ||
    !Number.isSafeInteger(value.dirtyMutations) ||
    value.dirtyMutations! < 0 ||
    typeof value.status !== 'string' ||
    !USER_DREAM_STATUSES.has(value.status as UserAutoMemoryDreamStatus) ||
    (value.pendingReason !== undefined &&
      value.pendingReason !== 'dirty_mutations' &&
      value.pendingReason !== 'document_limit') ||
    (value.lastDreamAt !== undefined && !isValidTimestamp(value.lastDreamAt)) ||
    (value.lastAttemptAt !== undefined &&
      !isValidTimestamp(value.lastAttemptAt))
  ) {
    const replacement = defaultUserMetadata(now);
    await atomicWriteFile(
      metadataPath,
      `${JSON.stringify(replacement, null, 2)}\n`,
      { encoding: 'utf-8' },
    );
    return replacement;
  }
  return value as UserAutoMemoryMetadata;
}

// 【補足】ファイルロックを取って「読み込み → mutate コールバックで変更 → updatedAt 更新 →
// アトミック書き込み」を行う共通処理（read-modify-write を排他的に行う）。
// finally で必ずロックを解放する（解放失敗は無視）。
async function mutateUserMetadata(
  now: Date,
  mutate: (metadata: UserAutoMemoryMetadata) => void,
): Promise<UserAutoMemoryMetadata> {
  await ensureUserMetadata(now);
  const metadataPath = getUserAutoMemoryMetadataPath();
  const release = await lockfile.lock(metadataPath, METADATA_LOCK_OPTIONS);
  try {
    const metadata = await readUserAutoMemoryMetadata(now);
    mutate(metadata);
    metadata.updatedAt = now.toISOString();
    await atomicWriteFile(
      metadataPath,
      `${JSON.stringify(metadata, null, 2)}\n`,
      { encoding: 'utf-8' },
    );
    return metadata;
  } finally {
    await release().catch(() => {});
  }
}

async function countUserDocuments(): Promise<number> {
  // Fail soft like every other caller of this scan. Both callers sit on paths
  // that must not throw: recordUserAutoMemoryMutation runs on every user
  // memory write, and completeUserAutoMemoryDream persists the throttle
  // timestamp — an unreadable subdirectory would break the write path and lose
  // the timestamp, so the next dream would not be throttled either. A count of
  // 0 is the conservative reading: it cannot claim a document_limit that was
  // never measured. Logged because the 0 is otherwise indistinguishable from
  // an empty corpus.
  //
  // 日本語
  // このスキャンの他の呼び出し元と同様に、失敗しても例外にしない（fail soft）。呼び出し元は
  // どちらも例外を投げてはいけない経路にある。recordUserAutoMemoryMutation はユーザーメモリへの
  // 書き込みのたびに実行され、completeUserAutoMemoryDream は実行間隔制御（throttle）用の
  // タイムスタンプを保存する。読めないサブディレクトリがあるだけで書き込み経路が壊れ、
  // タイムスタンプも失われると、次の dream も間隔制御されなくなる。件数 0 は保守的な解釈で、
  // 実際には測定していない document_limit を主張することはない。0 は空のメモリと区別が
  // つかないので、ログに残しておく。
  return (
    await scanUserAutoMemoryTopicDocuments().catch((error: unknown) => {
      debugLogger.error('User memory document count scan failed:', error);
      return [];
    })
  ).length;
}

// 【補足】dream が必要な理由を判定する。文書数上限を優先し、次に書き込み回数を見る。
// どちらにも該当しなければ undefined（dream 不要）。
// 戻り値の型 `UserAutoMemoryMetadata['pendingReason']` はインデックスアクセス型で、
// インターフェースのプロパティの型をそのまま参照している。
function pendingReason(
  dirtyMutations: number,
  documentCount: number,
): UserAutoMemoryMetadata['pendingReason'] {
  if (documentCount >= DEFAULT_USER_DREAM_DOCUMENT_LIMIT) {
    return 'document_limit';
  }
  if (dirtyMutations >= DEFAULT_USER_DREAM_DIRTY_MUTATIONS) {
    return 'dirty_mutations';
  }
  return undefined;
}

// 【補足】ユーザーメモリへの書き込みが 1 回発生したことを記録する。dirtyMutations を +1 し、
// pending 判定を更新する。dream 実行中（running）の場合は status を変えない。
// 呼び出し元: manager.ts（ユーザーメモリ書き込み後）。戻り値の documentCount も判定に使われる。
export async function recordUserAutoMemoryMutation(
  now = new Date(),
): Promise<UserMemoryMutationState> {
  const documentCount = await countUserDocuments();
  const metadata = await mutateUserMetadata(now, (current) => {
    current.dirtyMutations += 1;
    current.pendingReason = pendingReason(
      current.dirtyMutations,
      documentCount,
    );
    if (current.status !== 'running') {
      current.status = current.pendingReason ? 'pending' : 'idle';
    }
  });
  return { metadata, documentCount };
}

// 【補足】dream 開始時に status を running にする。manager.ts は戻り値の dirtyMutations を
// dirtyAtStart として保持し、完了時に completeUserAutoMemoryDream へ渡す。
export async function markUserAutoMemoryDreamRunning(
  now = new Date(),
): Promise<UserAutoMemoryMetadata> {
  return mutateUserMetadata(now, (metadata) => {
    metadata.status = 'running';
  });
}

// 【補足】dream 成功時のメタデータ更新。dirtyMutations から「開始時点の回数」を差し引く
// （dream 実行中に新たに発生した書き込みは残す）。lastDreamAt を更新し、
// まだ pending 条件を満たしていれば pending、そうでなければ変更有無で updated / noop にする。
export async function completeUserAutoMemoryDream(
  dirtyAtStart: number,
  result: AutoMemoryDreamResult,
  now = new Date(),
): Promise<UserAutoMemoryMetadata> {
  const documentCount = await countUserDocuments();
  return mutateUserMetadata(now, (metadata) => {
    metadata.dirtyMutations = Math.max(
      0,
      metadata.dirtyMutations - dirtyAtStart,
    );
    metadata.lastDreamAt = now.toISOString();
    metadata.pendingReason = pendingReason(
      metadata.dirtyMutations,
      documentCount,
    );
    metadata.status = metadata.pendingReason
      ? 'pending'
      : result.touchedTopics.length > 0
        ? 'updated'
        : 'noop';
  });
}

// 【補足】dream 失敗／キャンセル時に状態と lastAttemptAt を記録する。
// lastAttemptAt は manager.ts で DEFAULT_USER_DREAM_FAILURE_BACKOFF_HOURS の判定に使われる。
export async function failUserAutoMemoryDream(
  status: 'failed' | 'cancelled',
  now = new Date(),
): Promise<UserAutoMemoryMetadata> {
  return mutateUserMetadata(now, (metadata) => {
    metadata.status = status;
    metadata.lastAttemptAt = now.toISOString();
  });
}

// 【補足】ユーザーメモリ dream の実行本体。手順:
// 1. ディレクトリの雛形を用意し、前回の残骸の操作ファイル（DREAM_OPERATIONS_FILENAME）を削除する。
// 2. 実行前のファイルスナップショット（before）を取る。
// 3. サブエージェント（user-dream-agent-planner.ts）を実行する。失敗時は操作ファイルを消して再スロー。
// 4. 実行後のスナップショットを取り、エージェントが書き込んだと申告したファイルのうち内容が
//    変わったものが有効なメモリ文書になっているかを validateDreamSnapshotChanges で検証する。
// 5. 中断されていれば throwIfAborted() で例外にする。そうでなければ操作ファイルに書かれた
//    削除・統合・分割を applyDreamOperations で適用し、削除したパスも変更対象に加える。
// 6. before と after の差分を集計し、中断されていなければインデックス（MEMORY.md）を再構築する。
// 7. エージェントの最終応答の先頭 300 文字を要約として結果に含めて返す。
// 呼び出し元: packages/core/src/memory/manager.ts。
export async function runManagedUserAutoMemoryDream(
  projectRoot: string,
  config: Config,
  abortSignal?: AbortSignal,
): Promise<AutoMemoryDreamResult> {
  await ensureUserAutoMemoryScaffold();
  const memoryRoot = getUserAutoMemoryRoot();
  await fs.rm(path.join(memoryRoot, DREAM_OPERATIONS_FILENAME), {
    force: true,
  });
  const before = await snapshotDreamFiles(memoryRoot, 'user');
  // 【補足】型注釈なしの `let agent;` は、代入された値から型が推論される（制御フロー解析）。
  let agent;
  try {
    agent = await planUserAutoMemoryDreamByAgent(
      config,
      projectRoot,
      abortSignal,
    );
  } catch (error) {
    await fs
      .rm(path.join(memoryRoot, DREAM_OPERATIONS_FILENAME), { force: true })
      .catch(() => {});
    throw error;
  }
  let operations: AppliedDreamOperations;
  let after: Map<string, DreamSnapshotEntry>;
  const writtenPaths = dreamRelativePaths(
    memoryRoot,
    agent.filesWritten ?? agent.filesTouched,
  );
  try {
    const written = await snapshotDreamFiles(memoryRoot, 'user');
    validateDreamSnapshotChanges(before, written, writtenPaths);
    abortSignal?.throwIfAborted();
    operations = await applyDreamOperations(memoryRoot, before, abortSignal);
    after = await snapshotDreamFiles(memoryRoot, 'user');
    for (const deletedPath of operations.deletedPaths) {
      writtenPaths.add(deletedPath);
    }
  } catch (error) {
    await fs
      .rm(path.join(memoryRoot, DREAM_OPERATIONS_FILENAME), { force: true })
      .catch(() => {});
    throw error;
  }
  const changes = diffDreamSnapshots(before, after, writtenPaths);
  if (!abortSignal?.aborted) {
    await rebuildAutoMemoryIndexAtRoot(memoryRoot, 'user');
  }
  const summary = agent.finalText?.trim().slice(0, 300) ?? 'completed';
  const result: AutoMemoryDreamResult = {
    ...changes,
    dedupedEntries: operations.dedupedEntries,
    splitEntries: operations.splitEntries,
    systemMessage: `Managed User Memory dream: ${summary}`,
  };

  return result;
}
