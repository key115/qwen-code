/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import lockfile from 'proper-lockfile';
import { Storage } from '../config/storage.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import {
  createChannelMemoryEntry,
  MAX_CHANNEL_MEMORY_ENTRIES_PER_REQUEST,
  normalizeChannelMemoryText,
  parseChannelMemoryDocument,
  parseLegacyChannelMemory,
  renderChannelMemoryRecall,
  serializeChannelMemoryDocument,
  type ChannelMemoryDocument,
  type ChannelMemoryEntry,
} from './channel-memory-document.js';
import { scanForSecrets } from './secret-scanner.js';

// 【補足】このファイルの役割: チャネル（外部チャット連携）の会話スレッド単位で保存される
// 「チャネルメモリ」の読み書き API。保存先は ~/.qwen/channels/memory/<チャネル名-ハッシュ>/<スレッドハッシュ>/CHANNEL.json。
// - 形式の検証・シリアライズは channel-memory-document.ts に委譲
// - 同一プロセス内の直列化（pendingMutations）と、プロセス間のファイルロック（proper-lockfile）で同時更新を防ぐ
// - 旧形式 CHANNEL.md があれば読み込み時に変換し、初回の書き込み成功後に旧ファイルを削除する（移行）
// - 秘密情報（API キー等）らしき文字列は secret-scanner.ts で検出して保存を拒否する
// 主な呼び出し元: packages/cli/src/commands/channel/start.ts と daemon-worker.ts が readChannelMemory /
// addChannelMemoryEntries / updateChannelMemoryEntry などを channelMemory コールバックとして束ね、
// packages/channels/base/src/ChannelBase.ts（ChannelMemoryCallbacks 経由）から間接的に呼ばれる。

// 【補足】メモリの保存単位。channelName（例: チャネル種別名）+ chatId + 任意の threadId でスレッドを一意に識別する。
export interface ChannelMemoryTarget {
  channelName: string;
  chatId: string;
  threadId?: string;
}

export interface ChannelMemoryMutationResult {
  changed: boolean;
  filePath: string;
}

export interface AddChannelMemoryResult extends ChannelMemoryMutationResult {
  added: ChannelMemoryEntry[];
  duplicateIds: string[];
}

export interface UpdateChannelMemoryResult extends ChannelMemoryMutationResult {
  entry?: ChannelMemoryEntry;
}

export interface RemoveChannelMemoryResult extends ChannelMemoryMutationResult {
  removed: ChannelMemoryEntry[];
}

export type ChannelMemoryWriteResult = ChannelMemoryMutationResult;

export const CHANNEL_MEMORY_FILE_NAME = 'CHANNEL.json';
export const LEGACY_CHANNEL_MEMORY_FILE_NAME = 'CHANNEL.md';
export const MAX_CHANNEL_MEMORY_BYTES = 1024 * 1024;

const debugLogger = createDebugLogger('CHANNEL_MEMORY');

// 【補足】ディレクトリ（= 1 スレッドのメモリ）ごとの「直前の更新処理」の Promise。
// serializeMutation() で同一プロセス内の更新を順番待ちさせるためのキュー。
const pendingMutations = new Map<string, Promise<void>>();
// 【補足】ファイルロックの設定。取得失敗時は指数バックオフ（50ms〜1s、最大 12 回、ランダム揺らぎ付き）で再試行し、
// 5 秒更新されないロックは古い（stale）とみなして奪取できる。ロックが奪われた（compromised）場合は警告ログのみ。
const LOCK_OPTIONS: lockfile.LockOptions = {
  realpath: false,
  retries: {
    retries: 12,
    minTimeout: 50,
    maxTimeout: 1000,
    factor: 2,
    randomize: true,
  },
  stale: 5000,
  onCompromised: (err) => {
    debugLogger.warn('channel memory lock compromised:', err);
  },
};

interface LoadedChannelMemory {
  document: ChannelMemoryDocument;
  legacyBytes?: Buffer;
  legacyHasEntries: boolean;
}

interface Mutation<T> {
  changed: boolean;
  result: T;
}

function isMissingFile(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

function assertNoChannelMemorySecrets(
  content: string | readonly string[],
): void {
  const texts = typeof content === 'string' ? [content] : content;
  if (texts.some((text) => scanForSecrets(text).length > 0)) {
    throw new Error('Channel memory cannot store detected credentials');
  }
}

async function releaseLock(release: () => Promise<void>): Promise<void> {
  try {
    await release();
  } catch {
    // The write/delete already completed; stale-lock cleanup is non-fatal.
    // 書き込み・削除はすでに完了しているので、古いロックの後片付けに失敗しても致命的ではない。
  }
}

// 【補足】新形式 CHANNEL.json の書き込み成功後に旧 CHANNEL.md を削除する。
// 読み込み時点から内容が変わっていた（ハッシュ・バイト列が一致しない）場合は、他者の更新を消さないよう削除しない。
async function cleanupLegacyAfterCommit(
  legacyPath: string,
  expectedBytes: Buffer,
): Promise<void> {
  try {
    const currentBytes = await fs.readFile(legacyPath);
    if (
      legacyHash(currentBytes) !== legacyHash(expectedBytes) ||
      !currentBytes.equals(expectedBytes)
    ) {
      return;
    }
    await fs.unlink(legacyPath);
  } catch {
    // Canonical data is committed; a matching legacy file is safe to retry.
    // 正規のデータ（CHANNEL.json）はコミット済み。内容が一致する旧ファイルが残っても、次回再試行すれば安全に消せる。
  }
}

// 【補足】パス用の安全な名前を作る。チャネル名・chatId/threadId はユーザー由来の任意文字列なので、
// そのままパスに使うとパストラバーサル（../ 等）の危険がある。可読な短いスラッグ + SHA-256 ハッシュで衝突も防ぐ。
function safeChannelName(channelName: string): string {
  const slug = channelName.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 20) || '_';
  const hash = createHash('sha256')
    .update(channelName)
    .digest('hex')
    .slice(0, 16);
  return `${slug}-${hash}`;
}

function hashedThreadPath(target: ChannelMemoryTarget): string {
  return createHash('sha256')
    .update(target.chatId)
    .update('\0')
    .update(target.threadId ?? '')
    .digest('hex')
    .slice(0, 32);
}

function getChannelMemoryDirectory(target: ChannelMemoryTarget): string {
  return path.join(
    Storage.getGlobalQwenDir(),
    'channels',
    'memory',
    safeChannelName(target.channelName),
    hashedThreadPath(target),
  );
}

export function getChannelMemoryFilePath(target: ChannelMemoryTarget): string {
  return path.join(getChannelMemoryDirectory(target), CHANNEL_MEMORY_FILE_NAME);
}

export function getLegacyChannelMemoryFilePath(
  target: ChannelMemoryTarget,
): string {
  return path.join(
    getChannelMemoryDirectory(target),
    LEGACY_CHANNEL_MEMORY_FILE_NAME,
  );
}

async function serializeMutation<T>(
  directory: string,
  task: () => Promise<T>,
): Promise<T> {
  const previous = pendingMutations.get(directory) ?? Promise.resolve();
  let resolveCurrent: () => void = () => {};
  const current = new Promise<void>((resolve) => {
    resolveCurrent = resolve;
  });
  const queued = previous.then(
    () => current,
    () => current,
  );
  pendingMutations.set(directory, queued);

  await previous.catch(() => {});
  try {
    return await task();
  } finally {
    resolveCurrent();
    if (pendingMutations.get(directory) === queued) {
      pendingMutations.delete(directory);
    }
  }
}

async function readFileIfExists(filePath: string): Promise<Buffer | undefined> {
  try {
    return await fs.readFile(filePath);
  } catch (error) {
    if (isMissingFile(error)) {
      return undefined;
    }
    throw error;
  }
}

function legacyHash(legacyBytes: Buffer): string {
  return createHash('sha256').update(legacyBytes).digest('hex');
}

async function lockLegacyIfExists(
  legacyPath: string,
): Promise<(() => Promise<void>) | undefined> {
  try {
    return await lockfile.lock(legacyPath, LOCK_OPTIONS);
  } catch (error) {
    if (isMissingFile(error)) {
      return undefined;
    }
    throw error;
  }
}

function verifyDualFileState(
  document: ChannelMemoryDocument,
  legacyBytes: Buffer | undefined,
): void {
  if (
    legacyBytes !== undefined &&
    document.migration?.legacySha256 !== legacyHash(legacyBytes)
  ) {
    throw new Error('Channel memory migration conflict');
  }
}

async function loadChannelMemory(
  target: ChannelMemoryTarget,
): Promise<LoadedChannelMemory> {
  const filePath = getChannelMemoryFilePath(target);
  const [initialJsonBytes, legacyBytes] = await Promise.all([
    readFileIfExists(filePath),
    readFileIfExists(getLegacyChannelMemoryFilePath(target)),
  ]);
  const jsonBytes =
    initialJsonBytes ??
    (legacyBytes === undefined ? await readFileIfExists(filePath) : undefined);

  if (jsonBytes !== undefined) {
    if (jsonBytes.length > MAX_CHANNEL_MEMORY_BYTES) {
      throw new Error('Channel memory exceeds maximum size');
    }
    const document = parseChannelMemoryDocument(
      new TextDecoder('utf-8', { fatal: true }).decode(jsonBytes),
    );
    verifyDualFileState(document, legacyBytes);
    return {
      document,
      legacyBytes,
      legacyHasEntries:
        legacyBytes !== undefined &&
        parseLegacyChannelMemory(legacyBytes).entries.length > 0,
    };
  }

  if (legacyBytes !== undefined) {
    const document = parseLegacyChannelMemory(legacyBytes);
    return {
      document,
      legacyBytes,
      legacyHasEntries: document.entries.length > 0,
    };
  }

  return { document: { version: 1, entries: [] }, legacyHasEntries: false };
}

async function writeChannelMemory(
  filePath: string,
  serialized: string,
): Promise<void> {
  const tempPath = `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  let committed = false;
  try {
    const handle = await fs.open(tempPath, 'wx', 0o600);
    try {
      await handle.writeFile(serialized, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.rename(tempPath, filePath);
    committed = true;
  } finally {
    if (!committed) {
      await fs.unlink(tempPath).catch((error: unknown) => {
        if (!isMissingFile(error)) {
          throw error;
        }
      });
    }
  }
}

async function mutateChannelMemory<T>(
  target: ChannelMemoryTarget,
  apply: (
    document: ChannelMemoryDocument,
    sourceHasEntries: boolean,
  ) => Mutation<T>,
): Promise<T> {
  const filePath = getChannelMemoryFilePath(target);
  const directory = path.dirname(filePath);
  const legacyPath = getLegacyChannelMemoryFilePath(target);

  return serializeMutation(directory, async () => {
    await fs.mkdir(directory, { recursive: true });
    const lockPath = path.join(directory, '.channel-memory.lock');
    const lockHandle = await fs.open(lockPath, 'a', 0o600);
    await lockHandle.close();
    const release = await lockfile.lock(lockPath, LOCK_OPTIONS);
    let releaseLegacy: (() => Promise<void>) | undefined;
    try {
      releaseLegacy = await lockLegacyIfExists(legacyPath);
      const loaded = await loadChannelMemory(target);
      const mutation = apply(
        loaded.document,
        loaded.document.entries.length > 0 || loaded.legacyHasEntries,
      );
      if (!mutation.changed) {
        return mutation.result;
      }

      const serialized = serializeChannelMemoryDocument(loaded.document);
      if (Buffer.byteLength(serialized, 'utf8') > MAX_CHANNEL_MEMORY_BYTES) {
        throw new Error('Channel memory exceeds maximum size');
      }
      await writeChannelMemory(filePath, serialized);
      if (loaded.legacyBytes !== undefined) {
        await cleanupLegacyAfterCommit(legacyPath, loaded.legacyBytes);
      }
      return mutation.result;
    } finally {
      if (releaseLegacy !== undefined) {
        await releaseLock(releaseLegacy);
      }
      await releaseLock(release);
    }
  });
}

export async function listChannelMemoryEntries(
  target: ChannelMemoryTarget,
): Promise<ChannelMemoryEntry[]> {
  const { document } = await loadChannelMemory(target);
  return document.entries;
}

async function getFileRevision(filePath: string): Promise<string> {
  try {
    const stats = await fs.stat(filePath, { bigint: true });
    return [
      stats.dev,
      stats.ino,
      stats.size,
      stats.mtimeNs,
      stats.ctimeNs,
    ].join(':');
  } catch (error) {
    if (isMissingFile(error)) {
      return 'missing';
    }
    throw error;
  }
}

export async function getChannelMemoryRevision(
  target: ChannelMemoryTarget,
): Promise<string> {
  const [canonical, legacy] = await Promise.all([
    getFileRevision(getChannelMemoryFilePath(target)),
    getFileRevision(getLegacyChannelMemoryFilePath(target)),
  ]);
  return createHash('sha256')
    .update(canonical)
    .update('\0')
    .update(legacy)
    .digest('hex');
}

export async function addChannelMemoryEntries(
  target: ChannelMemoryTarget,
  texts: readonly string[],
  createdBy?: string,
): Promise<AddChannelMemoryResult> {
  const textSnapshot = Array.from(texts);
  if (textSnapshot.length > MAX_CHANNEL_MEMORY_ENTRIES_PER_REQUEST) {
    throw new Error('Channel memory accepts at most 10 entries per request');
  }
  assertNoChannelMemorySecrets(textSnapshot);

  const filePath = getChannelMemoryFilePath(target);
  return mutateChannelMemory<AddChannelMemoryResult>(target, (document) => {
    const entriesByNormalizedText = new Map(
      document.entries.map((entry) => [
        normalizeChannelMemoryText(entry.text),
        entry,
      ]),
    );
    const ids = new Set(document.entries.map((entry) => entry.id));
    const added: ChannelMemoryEntry[] = [];
    const duplicateIds: string[] = [];

    for (const text of textSnapshot) {
      const normalizedText = normalizeChannelMemoryText(text);
      if (!normalizedText) {
        continue;
      }
      const duplicate = entriesByNormalizedText.get(normalizedText);
      if (duplicate !== undefined) {
        duplicateIds.push(duplicate.id);
        continue;
      }

      let randomHex: string;
      do {
        randomHex = randomBytes(6).toString('hex');
      } while (ids.has(`m-${randomHex}`));
      const entry = createChannelMemoryEntry({
        text,
        createdBy,
        now: new Date().toISOString(),
        randomHex,
      });
      ids.add(entry.id);
      entriesByNormalizedText.set(normalizedText, entry);
      document.entries.push(entry);
      added.push(entry);
    }

    return {
      changed: added.length > 0,
      result: {
        changed: added.length > 0,
        filePath,
        added,
        duplicateIds,
      },
    };
  });
}

export async function updateChannelMemoryEntry(
  target: ChannelMemoryTarget,
  mutation: { id: string; text: string; expectedText?: string },
): Promise<UpdateChannelMemoryResult> {
  const id = mutation.id;
  const text = mutation.text;
  const expectedText = mutation.expectedText;
  assertNoChannelMemorySecrets(text);
  const filePath = getChannelMemoryFilePath(target);
  return mutateChannelMemory<UpdateChannelMemoryResult>(target, (document) => {
    const entry = document.entries.find((candidate) => candidate.id === id);
    if (entry === undefined) {
      if (expectedText !== undefined) {
        throw new Error('Channel memory entry changed');
      }
      return { changed: false, result: { changed: false, filePath } };
    }
    if (expectedText !== undefined && entry.text !== expectedText) {
      throw new Error('Channel memory entry changed');
    }

    const replacement = createChannelMemoryEntry({
      text,
      now: new Date().toISOString(),
      randomHex: '000000000000',
    });
    if (
      document.entries.some(
        (candidate) =>
          candidate.id !== entry.id &&
          normalizeChannelMemoryText(candidate.text) ===
            normalizeChannelMemoryText(replacement.text),
      )
    ) {
      throw new Error('Channel memory entry already exists');
    }
    entry.text = replacement.text;
    entry.updatedAt = replacement.updatedAt;
    return {
      changed: true,
      result: { changed: true, filePath, entry: { ...entry } },
    };
  });
}

export async function removeChannelMemoryEntries(
  target: ChannelMemoryTarget,
  mutation: {
    ids: readonly string[];
    expectedTextById?: Readonly<Record<string, string>>;
  },
): Promise<RemoveChannelMemoryResult> {
  const filePath = getChannelMemoryFilePath(target);
  return mutateChannelMemory<RemoveChannelMemoryResult>(target, (document) => {
    const requestedIds = new Set(mutation.ids);
    const entriesById = new Map(
      document.entries.map((entry) => [entry.id, entry]),
    );
    for (const id of requestedIds) {
      const expectedText = mutation.expectedTextById?.[id];
      if (
        expectedText !== undefined &&
        entriesById.get(id)?.text !== expectedText
      ) {
        throw new Error('Channel memory entry changed');
      }
    }
    const removed = document.entries.filter((entry) =>
      requestedIds.has(entry.id),
    );
    if (removed.length === 0) {
      return { changed: false, result: { changed: false, filePath, removed } };
    }
    document.entries = document.entries.filter(
      (entry) => !requestedIds.has(entry.id),
    );
    return { changed: true, result: { changed: true, filePath, removed } };
  });
}

export async function readChannelMemory(
  target: ChannelMemoryTarget,
): Promise<string> {
  return renderChannelMemoryRecall(await listChannelMemoryEntries(target));
}

export async function appendChannelMemory(
  target: ChannelMemoryTarget,
  text: string,
): Promise<ChannelMemoryMutationResult> {
  const { changed, filePath } = await addChannelMemoryEntries(target, [text]);
  return { changed, filePath };
}

export async function clearChannelMemory(
  target: ChannelMemoryTarget,
): Promise<ChannelMemoryMutationResult> {
  const filePath = getChannelMemoryFilePath(target);
  return mutateChannelMemory<ChannelMemoryMutationResult>(
    target,
    (document, sourceHasEntries) => {
      if (!sourceHasEntries) {
        return { changed: false, result: { changed: false, filePath } };
      }
      document.entries = [];
      return { changed: true, result: { changed: true, filePath } };
    },
  );
}
