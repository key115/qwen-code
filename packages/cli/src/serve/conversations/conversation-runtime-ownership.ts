/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { LockOptions } from 'proper-lockfile';
import {
  ConversationRuntimeOwnershipError,
  conversationRuntimeInUseError,
  conversationRuntimeOwnershipCompromisedError,
  conversationRuntimeUnavailableError,
} from './conversation-runtime-errors.js';

// 【補足】このファイルの役割: 同一マシン上で複数の `qwen serve` デーモンが起動した場合に、
// Conversations ランタイムを「1 プロセスだけが所有する」ことをファイルで保証する排他制御。
// <stableBaseDir>/conversations/runtime-owner.json に所有者（pid + インスタンス固有の nonce）を書き、
// その読み書きは proper-lockfile（ディレクトリ作成ベースのプロセス間ロック）で保護する。
// 所有者プロセスが死んでいれば記録を回収（reclaim）して引き継ぐ。
// - checkLegacyConversationRuntimeOwner(): packages/cli/src/serve/server.ts の ConversationRuntimeManager
//   生成時に checkLegacyOwner として注入され、旧方式の所有記録が生きていれば in_use エラーにする。
// - createConversationRuntimeOwnership(): 取得/解放 API。現状はテスト
//   （conversation-runtime-ownership.test.ts）からのみ呼ばれている。
// 所有権の引き継ぎは packages/cli/src/serve/live/discovery.ts の handoffLiveDiscoveryOwner() と連携する。
// ファイルやディレクトリの改ざん・すり替えを検出したら「compromised（再試行不可）」の終端エラーにする。

// 【補足】定数: 所有者ディレクトリ名・ファイル名・ロック名、所有者ファイルの最大サイズ、
// nonce の形式、回収後に旧所有者の後始末を待つ猶予時間（ミリ秒）。
const OWNER_DIRECTORY = 'conversations';
const OWNER_FILE = 'runtime-owner.json';
const OWNER_LOCK = '.runtime-owner.lock';
const MAX_OWNER_BYTES = 4 * 1024;
const NONCE_PATTERN = /^[A-Za-z0-9_-]{16,256}$/;
const DEFAULT_HANDOFF_GRACE_MS = 1_000;

interface ConversationRuntimeOwnerRecord {
  version: 1;
  pid: number;
  instanceNonce: string;
}

// 【補足】ディレクトリの同一性（device + inode）。すり替え検出に使う。
interface DirectoryIdentity {
  dev: number | bigint;
  ino: number | bigint;
}

// 【補足】ファイル内部でのみ使う「状態が安全でない（改ざん・不正形式）」マーカー例外。
// 外へ出す前に conversationRuntimeOwnershipCompromisedError（再試行不可）へ変換される。
class UnsafeOwnershipStateError extends Error {}

// 【補足】所有権の公開インターフェース。acquire は取得（reclaimed=死んだ旧所有者から回収したか）、
// release は解放（実際に解放したら true、未取得なら false）。
export interface ConversationRuntimeOwnership {
  acquire(): Promise<{ reclaimed: boolean }>;
  release(): Promise<boolean>;
}

// 【補足】isProcessAlive / wait / lockOptions はテストで差し替えるための注入ポイント。
export interface ConversationRuntimeOwnershipOptions {
  stableBaseDir: string;
  pid: number;
  instanceNonce: string;
  isProcessAlive?: (pid: number) => boolean;
  wait?: (milliseconds: number) => Promise<void>;
  handoffGraceMs?: number;
  lockOptions?: Pick<LockOptions, 'stale' | 'update' | 'retries'>;
}

export function getConversationRuntimeOwnerPath(stableBaseDir: string): string {
  return path.join(stableBaseDir, OWNER_DIRECTORY, OWNER_FILE);
}

// 【補足】シグナル 0 を送るとプロセスの存在確認だけができる（実際には何も送らない）。
// ESRCH（該当プロセス無し）以外のエラー（EPERM: 他ユーザーのプロセス等）は「生存」とみなす（安全側）。
function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, milliseconds);
  });
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

// 【補足】JSON から読んだ値が所有者レコードとして正しい形か厳格に検証する
// （キーがちょうど 3 つ、version=1、pid は正の安全整数、nonce は規定パターン）。
function assertOwnerRecord(value: unknown): ConversationRuntimeOwnerRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new UnsafeOwnershipStateError();
  }
  const keys = Object.keys(value).sort();
  if (
    keys.length !== 3 ||
    keys[0] !== 'instanceNonce' ||
    keys[1] !== 'pid' ||
    keys[2] !== 'version'
  ) {
    throw new UnsafeOwnershipStateError();
  }
  const record = value as Record<string, unknown>;
  if (
    record['version'] !== 1 ||
    !Number.isSafeInteger(record['pid']) ||
    (record['pid'] as number) <= 0 ||
    typeof record['instanceNonce'] !== 'string' ||
    !NONCE_PATTERN.test(record['instanceNonce'])
  ) {
    throw new UnsafeOwnershipStateError();
  }
  return {
    version: 1,
    pid: record['pid'] as number,
    instanceNonce: record['instanceNonce'],
  };
}

function sameRecord(
  left: ConversationRuntimeOwnerRecord,
  right: ConversationRuntimeOwnerRecord,
): boolean {
  return (
    left.version === right.version &&
    left.pid === right.pid &&
    left.instanceNonce === right.instanceNonce
  );
}

// 【補足】ディレクトリが実ディレクトリ（非シンボリックリンク）で、POSIX では自ユーザー所有、
// requirePrivateMode なら権限 0700 であることを確認し、その同一性を返す。
async function inspectDirectory(
  directory: string,
  requirePrivateMode: boolean,
): Promise<DirectoryIdentity> {
  const stat = await fs.lstat(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new UnsafeOwnershipStateError();
  }
  if (
    process.platform !== 'win32' &&
    ((typeof process.getuid === 'function' && stat.uid !== process.getuid()) ||
      (requirePrivateMode && (stat.mode & 0o777) !== 0o700))
  ) {
    throw new UnsafeOwnershipStateError();
  }
  return { dev: stat.dev, ino: stat.ino };
}

// 【補足】ディレクトリが無ければ親から再帰的に作成する。作成前後で親の同一性が変わらないことを確認し、
// 作成時は 0700 に chmod する（umask の影響を打ち消すため）。
async function ensureDirectory(
  directory: string,
  requirePrivateMode: boolean,
): Promise<DirectoryIdentity> {
  try {
    return await inspectDirectory(directory, requirePrivateMode);
  } catch (error) {
    if (error instanceof UnsafeOwnershipStateError || !isMissing(error)) {
      throw error;
    }
  }

  const parent = path.dirname(directory);
  if (parent === directory) throw new UnsafeOwnershipStateError();
  const parentIdentity = await ensureDirectory(parent, false);
  await assertDirectoryIdentity(parent, parentIdentity, false);
  let created = false;
  try {
    await fs.mkdir(directory, { mode: 0o700 });
    created = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  if (created && process.platform !== 'win32') {
    await fs.chmod(directory, 0o700);
  }
  await assertDirectoryIdentity(parent, parentIdentity, false);
  return inspectDirectory(directory, requirePrivateMode);
}

async function assertDirectoryIdentity(
  directory: string,
  expected: DirectoryIdentity,
  requirePrivateMode = true,
): Promise<void> {
  const current = await inspectDirectory(directory, requirePrivateMode);
  if (current.dev !== expected.dev || current.ino !== expected.ino) {
    throw new UnsafeOwnershipStateError();
  }
}

// 【補足】proper-lockfile のロックはディレクトリとして作られるため、ロックパスが存在するなら
// 自ユーザー所有の実ディレクトリでなければならない（シンボリックリンク等による攻撃を拒否）。
async function assertLockShapeIfPresent(lockPath: string): Promise<void> {
  let stat: Awaited<ReturnType<typeof fs.lstat>>;
  try {
    stat = await fs.lstat(lockPath);
  } catch (error) {
    if (isMissing(error)) return;
    throw error;
  }
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    (process.platform !== 'win32' &&
      typeof process.getuid === 'function' &&
      stat.uid !== process.getuid())
  ) {
    throw new UnsafeOwnershipStateError();
  }
}

// 【補足】所有者ファイルを安全に読む: lstat で属性検査 → O_NOFOLLOW で開く → 開いたハンドルの stat が
// lstat と同じ実体であることを確認 → JSON 解析 → 形式検証。ファイルが無ければ undefined。
async function readOwnerRecord(
  ownerPath: string,
): Promise<ConversationRuntimeOwnerRecord | undefined> {
  let pathStat: Awaited<ReturnType<typeof fs.lstat>>;
  try {
    pathStat = await fs.lstat(ownerPath);
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
  if (
    !pathStat.isFile() ||
    pathStat.isSymbolicLink() ||
    pathStat.nlink !== 1 ||
    pathStat.size <= 0 ||
    pathStat.size > MAX_OWNER_BYTES ||
    (process.platform !== 'win32' &&
      ((pathStat.mode & 0o777) !== 0o600 ||
        (typeof process.getuid === 'function' &&
          pathStat.uid !== process.getuid())))
  ) {
    throw new UnsafeOwnershipStateError();
  }

  let handle: fs.FileHandle;
  try {
    handle = await fs.open(
      ownerPath,
      process.platform === 'win32'
        ? fsConstants.O_RDONLY
        : fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ELOOP') {
      throw new UnsafeOwnershipStateError(undefined, { cause: error });
    }
    throw error;
  }
  try {
    const handleStat = await handle.stat();
    if (
      !handleStat.isFile() ||
      handleStat.nlink !== 1 ||
      handleStat.dev !== pathStat.dev ||
      handleStat.ino !== pathStat.ino ||
      handleStat.size !== pathStat.size ||
      (process.platform !== 'win32' &&
        ((handleStat.mode & 0o777) !== 0o600 ||
          (typeof process.getuid === 'function' &&
            handleStat.uid !== process.getuid())))
    ) {
      throw new UnsafeOwnershipStateError();
    }
    const serialized = await handle.readFile('utf8');
    let parsed: unknown;
    try {
      parsed = JSON.parse(serialized);
    } catch (error) {
      throw new UnsafeOwnershipStateError(undefined, { cause: error });
    }
    return assertOwnerRecord(parsed);
  } finally {
    await handle.close();
  }
}

// 【補足】ディレクトリを fsync し、rename/unlink を永続化する（Windows ではディレクトリ fsync をしない）。
async function syncDirectory(directory: string): Promise<void> {
  if (process.platform === 'win32') return;
  const handle = await fs.open(directory, fsConstants.O_RDONLY);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

// 【補足】ファイルベースの所有権実装。状態遷移:
//   unclaimed（未取得）→ provisional（記録を書いたが確定前）→ owned（取得完了）→ released（解放済み）
// 一度 compromise（terminalError 設定）されたら以後の acquire/release は常にそのエラーを投げる。
// acquire/release はそれぞれ single-flight（同時呼び出しは同じ Promise を共有）。
class FileConversationRuntimeOwnership implements ConversationRuntimeOwnership {
  private readonly stableBaseDir: string;
  private readonly ownerDirectory: string;
  private readonly ownerPath: string;
  private readonly lockPath: string;
  private readonly current: ConversationRuntimeOwnerRecord;
  private readonly isProcessAlive: (pid: number) => boolean;
  private readonly wait: (milliseconds: number) => Promise<void>;
  private readonly handoffGraceMs: number;
  private readonly lockOptions: Pick<
    LockOptions,
    'stale' | 'update' | 'retries'
  >;
  private state: 'unclaimed' | 'provisional' | 'owned' | 'released' =
    'unclaimed';
  private terminalError?: ConversationRuntimeOwnershipError;
  private acquirePending?: Promise<{ reclaimed: boolean }>;
  private releasePending?: Promise<boolean>;

  constructor(options: ConversationRuntimeOwnershipOptions) {
    this.stableBaseDir = options.stableBaseDir;
    this.ownerDirectory = path.dirname(
      getConversationRuntimeOwnerPath(options.stableBaseDir),
    );
    this.ownerPath = getConversationRuntimeOwnerPath(options.stableBaseDir);
    this.lockPath = path.join(this.ownerDirectory, OWNER_LOCK);
    this.current = {
      version: 1,
      pid: options.pid,
      instanceNonce: options.instanceNonce,
    };
    this.isProcessAlive = options.isProcessAlive ?? processIsAlive;
    this.wait = options.wait ?? delay;
    this.handoffGraceMs = options.handoffGraceMs ?? DEFAULT_HANDOFF_GRACE_MS;
    // 【補足】既定のロック設定: 5 秒更新が無ければ stale（放棄）とみなし、1 秒ごとに更新、
    // 取得失敗時は最大 40 回、10〜50ms のランダム化した間隔で再試行する。
    this.lockOptions = options.lockOptions ?? {
      stale: 5_000,
      update: 1_000,
      retries: {
        retries: 40,
        minTimeout: 10,
        maxTimeout: 50,
        factor: 1.2,
        randomize: true,
      },
    };
  }

  acquire(): Promise<{ reclaimed: boolean }> {
    if (this.acquirePending) return this.acquirePending;
    const pending = this.acquireOnce().finally(() => {
      if (this.acquirePending === pending) this.acquirePending = undefined;
    });
    this.acquirePending = pending;
    return pending;
  }

  release(): Promise<boolean> {
    if (this.releasePending) return this.releasePending;
    const pending = this.releaseOnce().finally(() => {
      if (this.releasePending === pending) this.releasePending = undefined;
    });
    this.releasePending = pending;
    return pending;
  }

  // 【補足】所有権取得の手順:
  // 1. 終端エラー・解放済み・解放中なら compromise。
  // 2. 所有者ディレクトリを用意し、proper-lockfile でロックを取得（動的 import で必要時のみ読み込む）。
  // 3. ロック・ディレクトリの形と同一性を再確認し、既存の所有者レコードを読む。
  // 4. commitOwner: 既に自分なら provisional、他人が生きていれば in_use、死んでいれば回収して書き込み、
  //    無ければ新規書き込み。これを Live discovery の所有権引き継ぎ（handoffLiveDiscoveryOwner）内で実行する。
  // 5. ロックを解放。ロックが侵害（onCompromised）されていたり解放に失敗したら compromise。
  // 6. 回収した場合は旧所有者の後始末のため handoffGraceMs 待ち、provisional を owned に確定する。
  private async acquireOnce(): Promise<{ reclaimed: boolean }> {
    if (this.terminalError) throw this.terminalError;
    if (this.state === 'released') {
      throw this.compromise();
    }
    if (this.releasePending) {
      await this.releasePending.catch(() => undefined);
      throw this.compromise();
    }

    const identity = await this.prepareOwnerDirectory();
    let releaseLock: (() => Promise<void>) | undefined;
    let operationError: unknown;
    let reclaimed = false;
    let lockCompromise: unknown;
    try {
      await assertLockShapeIfPresent(this.lockPath);
      const lockfile = (await import('proper-lockfile')).default;
      releaseLock = await lockfile.lock(this.ownerDirectory, {
        realpath: false,
        lockfilePath: this.lockPath,
        ...this.lockOptions,
        onCompromised: (error) => {
          lockCompromise = error;
        },
      });
      await assertLockShapeIfPresent(this.lockPath);
      await assertDirectoryIdentity(this.ownerDirectory, identity);
      if (lockCompromise) throw new UnsafeOwnershipStateError();
      const existing = await readOwnerRecord(this.ownerPath);
      const commitOwner = async (): Promise<void> => {
        if (this.state === 'owned') {
          if (!existing || !sameRecord(existing, this.current)) {
            throw new UnsafeOwnershipStateError();
          }
        } else if (existing && sameRecord(existing, this.current)) {
          this.state = 'provisional';
        } else if (existing) {
          if (
            existing.pid === this.current.pid ||
            this.isProcessAlive(existing.pid)
          ) {
            throw conversationRuntimeInUseError();
          }
          reclaimed = true;
          await this.commitRecord(identity, existing);
        } else {
          await this.commitRecord(identity, undefined);
        }
      };
      const liveDiscovery = await import('../live/discovery.js');
      const handoff = await liveDiscovery.handoffLiveDiscoveryOwner(
        this.stableBaseDir,
        this.current,
        commitOwner,
        {
          isProcessAlive: this.isProcessAlive,
          waitForHandoffGrace: false,
        },
      );
      // 【補足】`||=` は論理和代入（reclaimed が false のときだけ右辺を代入）。
      reclaimed ||= handoff.reclaimed;
    } catch (error) {
      operationError = error;
    }

    let releaseError: unknown;
    if (releaseLock) {
      try {
        await releaseLock();
      } catch (error) {
        releaseError = error;
      }
    }
    if (lockCompromise || releaseError) {
      throw this.compromise(lockCompromise ?? releaseError);
    }
    if (operationError) {
      throw this.mapAcquireError(operationError);
    }

    if (reclaimed) {
      try {
        await this.wait(this.handoffGraceMs);
      } catch (error) {
        throw this.compromise(error);
      }
    }
    if (this.state === 'provisional') this.state = 'owned';
    return { reclaimed };
  }

  // 【補足】所有権解放の手順: 進行中の acquire を待つ → 未取得/解放済みなら false →
  // ロック取得 → 所有者レコードが自分のものであることを確認 → unlink → released → ディレクトリ fsync。
  // 自分の記録でなければ（他者に奪われた・改ざん）compromise。
  private async releaseOnce(): Promise<boolean> {
    if (this.acquirePending) {
      await this.acquirePending.catch(() => undefined);
    }
    if (this.state === 'unclaimed' || this.state === 'released') return false;
    if (this.state === 'provisional' || this.terminalError) {
      throw this.terminalError ?? this.compromise();
    }

    const identity = await this.prepareOwnerDirectory();
    let releaseLock: (() => Promise<void>) | undefined;
    let operationError: unknown;
    let lockCompromise: unknown;
    try {
      await assertLockShapeIfPresent(this.lockPath);
      const lockfile = (await import('proper-lockfile')).default;
      releaseLock = await lockfile.lock(this.ownerDirectory, {
        realpath: false,
        lockfilePath: this.lockPath,
        ...this.lockOptions,
        onCompromised: (error) => {
          lockCompromise = error;
        },
      });
      await assertLockShapeIfPresent(this.lockPath);
      await assertDirectoryIdentity(this.ownerDirectory, identity);
      const existing = await readOwnerRecord(this.ownerPath);
      if (lockCompromise || !existing || !sameRecord(existing, this.current)) {
        throw new UnsafeOwnershipStateError();
      }
      await assertDirectoryIdentity(this.ownerDirectory, identity);
      await fs.unlink(this.ownerPath);
      this.state = 'released';
      await syncDirectory(this.ownerDirectory);
    } catch (error) {
      operationError = error;
    }

    let releaseError: unknown;
    if (releaseLock) {
      try {
        await releaseLock();
      } catch (error) {
        releaseError = error;
      }
    }
    if (lockCompromise || releaseError) {
      if (this.state !== 'released') this.compromise(lockCompromise);
      throw conversationRuntimeOwnershipCompromisedError(
        lockCompromise ?? releaseError,
      );
    }
    if (operationError) {
      if (this.state === 'released') {
        throw conversationRuntimeOwnershipCompromisedError(operationError);
      }
      if (operationError instanceof UnsafeOwnershipStateError) {
        throw this.compromise(operationError);
      }
      throw conversationRuntimeUnavailableError(operationError);
    }
    return true;
  }

  // 【補足】未取得時はディレクトリを作成、取得後は存在と同一性を検査するのみ
  // （取得後に消えていたら改ざんとみなして compromise）。
  private async prepareOwnerDirectory(): Promise<DirectoryIdentity> {
    try {
      if (this.state === 'unclaimed') {
        await ensureDirectory(this.stableBaseDir, false);
        return await ensureDirectory(this.ownerDirectory, true);
      }
      await inspectDirectory(this.stableBaseDir, false);
      return await inspectDirectory(this.ownerDirectory, true);
    } catch (error) {
      if (
        error instanceof UnsafeOwnershipStateError ||
        (this.state !== 'unclaimed' && isMissing(error))
      ) {
        throw this.compromise(error);
      }
      throw conversationRuntimeUnavailableError(error);
    }
  }

  // 【補足】所有者レコードをアトミックに書き込む（一時ファイル 'wx'=排他作成 → fsync → rename）。
  // rename 直前に、既存レコードが expected（回収対象または無し）のままであることを再確認する。
  // Windows では既存ファイルへの rename が失敗しうるため、先に unlink してから rename する。
  private async commitRecord(
    identity: DirectoryIdentity,
    expected: ConversationRuntimeOwnerRecord | undefined,
  ): Promise<void> {
    const temporaryPath = path.join(
      this.ownerDirectory,
      `.runtime-owner.${this.current.pid}.${randomUUID()}.tmp`,
    );
    let handle: fs.FileHandle | undefined;
    let renamed = false;
    try {
      handle = await fs.open(temporaryPath, 'wx', 0o600);
      await handle.writeFile(`${JSON.stringify(this.current)}\n`, 'utf8');
      await handle.sync();
      if (process.platform !== 'win32') await handle.chmod(0o600);
      await handle.close();
      handle = undefined;

      await assertDirectoryIdentity(this.ownerDirectory, identity);
      const observed = await readOwnerRecord(this.ownerPath);
      if (
        (expected === undefined && observed !== undefined) ||
        (expected !== undefined &&
          (!observed || !sameRecord(observed, expected)))
      ) {
        throw new UnsafeOwnershipStateError();
      }
      await assertDirectoryIdentity(this.ownerDirectory, identity);

      if (process.platform === 'win32' && observed) {
        await fs.unlink(this.ownerPath);
        try {
          await fs.rename(temporaryPath, this.ownerPath);
        } catch (error) {
          await this.wait(this.handoffGraceMs);
          throw error;
        }
      } else {
        await fs.rename(temporaryPath, this.ownerPath);
      }
      renamed = true;
      this.state = 'provisional';
      await syncDirectory(this.ownerDirectory);
    } finally {
      await handle?.close().catch(() => undefined);
      if (!renamed) {
        await fs.unlink(temporaryPath).catch(() => undefined);
      }
    }
  }

  // 【補足】acquire 中の例外を公開エラーに分類する: 所有者が生きている → in_use（再試行可）、
  // 改ざん・Live discovery の状態異常・provisional 中の失敗・ロック侵害 → compromise（終端）、
  // その他の I/O 失敗 → unavailable（再試行可）。
  private mapAcquireError(error: unknown): ConversationRuntimeOwnershipError {
    if (error instanceof ConversationRuntimeOwnershipError) return error;
    if (
      error instanceof Error &&
      error.name === 'LiveDiscoveryOwnerActiveError'
    ) {
      return conversationRuntimeInUseError();
    }
    if (error instanceof UnsafeOwnershipStateError) {
      return this.compromise(error);
    }
    if (
      this.state === 'provisional' ||
      (error instanceof Error && error.name === 'LiveDiscoveryStateError')
    ) {
      return this.compromise(error);
    }
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ECOMPROMISED') return this.compromise(error);
    return conversationRuntimeUnavailableError(error);
  }

  // 【補足】最初の compromise 原因だけを終端エラーとして記録する（`??=` は未設定時のみ代入）。
  private compromise(cause?: unknown): ConversationRuntimeOwnershipError {
    this.terminalError ??= conversationRuntimeOwnershipCompromisedError(cause);
    return this.terminalError;
  }
}

// 【補足】旧方式の所有者ファイルが残っていないか確認する。ディレクトリが無ければ何もしない。
// 所有者が生きていれば in_use、死んでいればロック下で再確認してからファイルを削除（回収）し、
// 猶予時間だけ待つ。ConversationRuntimeManager.ensureOnce() から初回取得時に呼ばれる。
export async function checkLegacyConversationRuntimeOwner(
  options: Pick<
    ConversationRuntimeOwnershipOptions,
    | 'stableBaseDir'
    | 'isProcessAlive'
    | 'wait'
    | 'handoffGraceMs'
    | 'lockOptions'
  >,
): Promise<void> {
  const ownerPath = getConversationRuntimeOwnerPath(options.stableBaseDir);
  const directory = path.dirname(ownerPath);
  const lockPath = path.join(directory, OWNER_LOCK);
  let reclaimed = false;
  try {
    let base: DirectoryIdentity;
    let identity: DirectoryIdentity;
    try {
      base = await inspectDirectory(options.stableBaseDir, false);
      identity = await inspectDirectory(directory, true);
    } catch (error) {
      if (isMissing(error)) return;
      throw error;
    }
    await assertLockShapeIfPresent(lockPath);
    const lockfile = (await import('proper-lockfile')).default;
    let compromised = false;
    const release = await lockfile.lock(directory, {
      realpath: false,
      lockfilePath: lockPath,
      stale: 5_000,
      update: 1_000,
      retries: { retries: 40, minTimeout: 10, maxTimeout: 50 },
      ...options.lockOptions,
      onCompromised: () => {
        compromised = true;
      },
    });
    let operationError: unknown;
    try {
      await assertLockShapeIfPresent(lockPath);
      await assertDirectoryIdentity(options.stableBaseDir, base, false);
      await assertDirectoryIdentity(directory, identity);
      const existing = await readOwnerRecord(ownerPath);
      if (compromised) throw new UnsafeOwnershipStateError();
      if (existing) {
        if ((options.isProcessAlive ?? processIsAlive)(existing.pid)) {
          throw conversationRuntimeInUseError();
        }
        const confirmed = await readOwnerRecord(ownerPath);
        if (!confirmed || !sameRecord(existing, confirmed)) {
          throw new UnsafeOwnershipStateError();
        }
        await assertDirectoryIdentity(options.stableBaseDir, base, false);
        await assertDirectoryIdentity(directory, identity);
        if (compromised) throw new UnsafeOwnershipStateError();
        await fs.unlink(ownerPath);
        await syncDirectory(directory);
        reclaimed = true;
      }
    } catch (error) {
      operationError = error;
    }
    try {
      await release();
    } catch (error) {
      throw new UnsafeOwnershipStateError(undefined, { cause: error });
    }
    if (compromised) throw new UnsafeOwnershipStateError();
    if (operationError) throw operationError;
    if (reclaimed) {
      await (options.wait ?? delay)(
        options.handoffGraceMs ?? DEFAULT_HANDOFF_GRACE_MS,
      );
    }
  } catch (error) {
    if (error instanceof ConversationRuntimeOwnershipError) throw error;
    if (
      error instanceof UnsafeOwnershipStateError ||
      (error as NodeJS.ErrnoException).code === 'ECOMPROMISED'
    ) {
      throw conversationRuntimeOwnershipCompromisedError(error);
    }
    throw conversationRuntimeUnavailableError(error);
  }
}

// 【補足】ファクトリ関数。オプション（絶対パス・正の pid・nonce 形式・猶予時間）を検証してから実装を返す。
// 実装クラスを export せずインターフェースだけを公開する設計。
export function createConversationRuntimeOwnership(
  options: ConversationRuntimeOwnershipOptions,
): ConversationRuntimeOwnership {
  if (
    !path.isAbsolute(options.stableBaseDir) ||
    !Number.isSafeInteger(options.pid) ||
    options.pid <= 0 ||
    !NONCE_PATTERN.test(options.instanceNonce) ||
    !Number.isSafeInteger(options.handoffGraceMs ?? DEFAULT_HANDOFF_GRACE_MS) ||
    (options.handoffGraceMs ?? DEFAULT_HANDOFF_GRACE_MS) < 0
  ) {
    throw new TypeError('Invalid Conversations runtime ownership options.');
  }
  return new FileConversationRuntimeOwnership(options);
}
