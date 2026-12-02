/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Live 機能（音声/画面共有のリアルタイム対話）のネイティブ Host アプリ等が
// 「どのデーモンに接続すればよいか」を知るための discovery ファイル（`<runtimeBaseDir>/live/daemon.json`、
// 中身は URL・トークン・プロトコル版・PID・インスタンス nonce）を安全に書き込み・引き継ぎ・削除する。
// - run-qwen-serve.ts の Live discovery 公開処理から handoffLiveDiscoveryOwner() / writeLiveDiscoveryFile() /
//   removeLiveDiscoveryFile() が呼ばれる。
// - server.ts の liveCoordinator.setHandlers() の beforeStart から assertLiveDiscoveryPublisher() が呼ばれ、
//   自プロセスが discovery の正当な発行者であることを確認する。
// 【補足】ファイルにはベアラートークンが入るため、セキュリティ上の検査が非常に厳格:
// - ファイルは 0600・ディレクトリは 0700・所有者は自 UID・シンボリックリンク不可・ハードリンク数 1。
// - ディレクトリの (dev, ino) を記録し、操作の前後で同一ディレクトリか再確認する（差し替え攻撃の検出）。
// - 書き込みは proper-lockfile によるディレクトリロック下で「一時ファイル → fsync → rename → ディレクトリ fsync」
//   の原子的な手順で行う。
import { randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import * as fs from 'node:fs/promises';
import { isIP } from 'node:net';
import { homedir } from 'node:os';
import * as path from 'node:path';
import type { LockOptions } from 'proper-lockfile';
import { LIVE_HOST_PROTOCOL_VERSION } from './types.js';
import {
  ConversationRuntimeOwnershipError,
  conversationRuntimeInUseError,
  conversationRuntimeUnavailableError,
  conversationRuntimeOwnershipCompromisedError,
} from '../conversations/conversation-runtime-errors.js';

// 【補足】定数: discovery ファイルの相対パス、最大サイズ（16 KiB）、nonce の書式（16〜256 文字の URL セーフ文字）、
// 所有者引き継ぎ後の猶予時間、ロック設定（10 秒更新が無ければ stale とみなし、2 秒ごとに更新、
// 最大 120 回・10〜100ms の間隔でランダム化しつつ再試行）。
export const LIVE_DISCOVERY_RELATIVE_PATH = path.join('live', 'daemon.json');
const MAX_DISCOVERY_BYTES = 16 * 1024;
const NONCE_PATTERN = /^[A-Za-z0-9_-]{16,256}$/;
const DEFAULT_HANDOFF_GRACE_MS = 1_000;
const LOCK_OPTIONS: LockOptions = {
  realpath: false,
  stale: 10_000,
  update: 2_000,
  retries: {
    retries: 120,
    minTimeout: 10,
    maxTimeout: 100,
    factor: 1.2,
    randomize: true,
  },
};

// 【補足】書き込むレコード。protocolVersion は `typeof LIVE_HOST_PROTOCOL_VERSION`（リテラル型 9）なので、
// 現行バージョン以外の値は型レベルで書けない。読み取った既存レコード（ExistingLiveDiscoveryRecord）は
// 古い/新しいデーモンが書いたものかもしれないので number として扱う。
export interface LiveDiscoveryRecord {
  url: string;
  token?: string;
  protocolVersion: typeof LIVE_HOST_PROTOCOL_VERSION;
  pid: number;
  instanceNonce: string;
}

// 【補足】所有者の識別子。PID だけでは再利用（PID reuse）があるため、プロセス起動ごとに生成される nonce と組で比較する。
export interface LiveDiscoveryOwner {
  pid: number;
  instanceNonce: string;
}

interface ExistingLiveDiscoveryRecord {
  url: string;
  token?: string;
  protocolVersion: number;
  pid: number;
  instanceNonce: string;
}

// 【補足】ディレクトリの同一性（デバイス番号 dev と inode 番号 ino）。パスが同じでも中身が別ディレクトリに
// すり替わっていないかを検出するために使う。
interface LiveDiscoveryDirectory {
  directory: string;
  dev: number | bigint;
  ino: number | bigint;
}

// 【補足】独自エラー 3 種:
// - OwnerActiveError: 別の生きているデーモンが discovery を所有している（上書きしない）。
// - StateError: 既存ファイル/ディレクトリ/ロックの状態が不正・安全でない。
// - PublicationError: ファイルは公開（rename）できたが後始末でエラーが出た。published=true で呼び出し側
//   （run-qwen-serve.ts）が「公開済みなのでロールバック対象に入れる」と判断できる。
// `constructor(readonly ownerPid: number)` は TypeScript のパラメータプロパティで、フィールド宣言と代入を兼ねる。
export class LiveDiscoveryOwnerActiveError extends Error {
  constructor(readonly ownerPid: number) {
    super(`Live discovery is owned by active daemon pid ${ownerPid}.`);
    this.name = 'LiveDiscoveryOwnerActiveError';
  }
}

export class LiveDiscoveryStateError extends Error {
  constructor(cause?: unknown) {
    super('Existing Live discovery record is invalid.', { cause });
    this.name = 'LiveDiscoveryStateError';
  }
}

export class LiveDiscoveryPublicationError extends Error {
  readonly published = true;

  constructor(cause: unknown) {
    super('Live discovery publication completed with cleanup errors.', {
      cause,
    });
    this.name = 'LiveDiscoveryPublicationError';
  }
}

// 【補足】ランタイムの保存先が環境変数等で変わっても、Host アプリが必ず見つけられる固定の場所（~/.qwen）。
// run-qwen-serve.ts は実際のランタイム基底ディレクトリとこの固定ディレクトリの両方に公開する。
export function getStableLiveDiscoveryBaseDir(
  homeDirectory = homedir(),
): string {
  return path.join(homeDirectory, '.qwen');
}

export function getLiveDiscoveryPath(runtimeBaseDir: string): string {
  return path.join(runtimeBaseDir, LIVE_DISCOVERY_RELATIVE_PATH);
}

// 【補足】レコードの安全性検査。URL はループバック（localhost / ::1 / 127.x.x.x）の http(s) のみ許可し、
// URL 内の認証情報は禁止する。これは、改ざんされた discovery ファイルによってトークンが外部ホストに送られる
// ことを防ぐため。IPv6 の `[::1]` は URL.hostname が角括弧付きなので除去してから判定する。
function assertSafeRecord(record: ExistingLiveDiscoveryRecord): void {
  if (
    typeof record.url !== 'string' ||
    typeof record.instanceNonce !== 'string' ||
    (record.token !== undefined && typeof record.token !== 'string')
  ) {
    throw new Error('Live discovery record is invalid.');
  }
  let url: URL;
  try {
    url = new URL(record.url);
  } catch {
    throw new Error('Live discovery URL is invalid.');
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const loopback =
    hostname === 'localhost' ||
    hostname === '::1' ||
    (isIP(hostname) === 4 && hostname.startsWith('127.'));
  if (
    (url.protocol !== 'http:' && url.protocol !== 'https:') ||
    !loopback ||
    url.username.length > 0 ||
    url.password.length > 0
  ) {
    throw new Error('Live discovery URL must be a loopback HTTP URL.');
  }
  if (
    !Number.isSafeInteger(record.protocolVersion) ||
    record.protocolVersion <= 0 ||
    !Number.isSafeInteger(record.pid) ||
    record.pid <= 0 ||
    !NONCE_PATTERN.test(record.instanceNonce) ||
    (record.token !== undefined &&
      (record.token.length === 0 || record.token.length > 4096))
  ) {
    throw new Error('Live discovery record is invalid.');
  }
}

// 【補足】自分が書くレコードはさらに「現行プロトコル版であること」も要求する。
function assertRecord(record: LiveDiscoveryRecord): void {
  assertSafeRecord(record);
  if (record.protocolVersion !== LIVE_HOST_PROTOCOL_VERSION) {
    throw new Error('Live discovery record is invalid.');
  }
}

function processIsAlive(pid: number): boolean {
  // PID reuse is intentionally fail-closed. The locator has no independent
  // authenticated nonce probe, so a live replacement process must not be
  // mistaken for proof that the recorded daemon is stale.
  //
  // 日本語
  // PID の再利用は意図的にフェイルクローズ（fail-closed: 判断できないときは安全側＝「生きている」とみなす）で扱う。
  // ロケーターには独立した認証付きの nonce 確認手段が無いので、同じ PID の別プロセスが生きていることを
  // 「記録されたデーモンは既に死んでいる（stale）」証拠と取り違えてはならない。
  // 【補足】`process.kill(pid, 0)` はシグナルを送らずにプロセスの存在だけを確かめる Unix の慣用句。
  // ESRCH（該当プロセスなし）のときだけ死亡と判定し、EPERM（権限なし＝存在はする）等は生存とみなす。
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

// 【補足】既存の discovery ファイルを安全に読む。無ければ undefined。手順:
// 1. lstat（リンクを辿らない stat）で種類・リンク数・パーミッション・所有者・サイズを検査。
// 2. O_NOFOLLOW で開き（シンボリックリンクなら ELOOP で失敗）、開いたハンドルの fstat が手順 1 と同じ
//    ファイル（dev/ino/size 一致）か確認する — 検査と使用の間の差し替え（TOCTOU 攻撃）を防ぐ。
// 3. JSON としてパースし、assertSafeRecord() で中身を検証。問題があれば LiveDiscoveryStateError。
// Windows では POSIX のパーミッションや UID が無いので、その検査は省略する。
async function readExistingRecord(
  filePath: string,
): Promise<ExistingLiveDiscoveryRecord | undefined> {
  let stat: Awaited<ReturnType<typeof fs.lstat>>;
  try {
    stat = await fs.lstat(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  if (
    !stat.isFile() ||
    stat.isSymbolicLink() ||
    stat.nlink !== 1 ||
    (process.platform !== 'win32' &&
      ((stat.mode & 0o777) !== 0o600 ||
        (typeof process.getuid === 'function' &&
          stat.uid !== process.getuid()))) ||
    stat.size <= 0 ||
    stat.size > MAX_DISCOVERY_BYTES
  ) {
    throw new LiveDiscoveryStateError();
  }
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(
      filePath,
      process.platform === 'win32'
        ? fsConstants.O_RDONLY
        : fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ELOOP') {
      throw new LiveDiscoveryStateError(error);
    }
    throw error;
  }
  try {
    const handleStat = await handle.stat();
    if (
      !handleStat.isFile() ||
      handleStat.nlink !== 1 ||
      handleStat.dev !== stat.dev ||
      handleStat.ino !== stat.ino ||
      handleStat.size !== stat.size ||
      (process.platform !== 'win32' &&
        ((handleStat.mode & 0o777) !== 0o600 ||
          (typeof process.getuid === 'function' &&
            handleStat.uid !== process.getuid())))
    ) {
      throw new LiveDiscoveryStateError();
    }
    const serialized = await handle.readFile('utf8');
    let parsed: unknown;
    try {
      parsed = JSON.parse(serialized);
    } catch (error) {
      throw new LiveDiscoveryStateError(error);
    }
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      throw new LiveDiscoveryStateError();
    }
    const record = parsed as ExistingLiveDiscoveryRecord;
    try {
      assertSafeRecord(record);
    } catch {
      throw new LiveDiscoveryStateError();
    }
    return record;
  } finally {
    await handle.close();
  }
}

// 【補足】ディレクトリの検査（実ディレクトリ・非シンボリックリンク・自 UID 所有、必要なら 0700）と同一性の取得。
async function inspectDirectory(
  directory: string,
  requirePrivateMode = true,
): Promise<LiveDiscoveryDirectory> {
  const stat = await fs.lstat(directory);
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    (process.platform !== 'win32' &&
      ((requirePrivateMode && (stat.mode & 0o777) !== 0o700) ||
        (typeof process.getuid === 'function' &&
          stat.uid !== process.getuid())))
  ) {
    throw new LiveDiscoveryStateError();
  }
  return { directory, dev: stat.dev, ino: stat.ino };
}

// 【補足】以前取得した同一性（dev/ino）と現在のディレクトリが一致するか確認する。各ファイル操作の前後で呼ぶ。
async function assertDirectoryIdentity(
  expected: LiveDiscoveryDirectory,
  requirePrivateMode = true,
): Promise<void> {
  const current = await inspectDirectory(
    expected.directory,
    requirePrivateMode,
  );
  if (current.dev !== expected.dev || current.ino !== expected.ino) {
    throw new LiveDiscoveryStateError();
  }
}

// 【補足】ディレクトリが無ければ親から再帰的に作成する（mkdir -p 相当だが、各段で安全性を検査する）。
// 既に存在して検査に落ちた場合はエラーを投げる（ENOENT のときだけ作成に進む）。作成後に chmod するのは
// umask によって mkdir の mode が狭められる可能性があるため。親の同一性を作成前後で確認する。
async function ensureDirectory(
  directory: string,
  requirePrivateMode: boolean,
): Promise<LiveDiscoveryDirectory> {
  try {
    return await inspectDirectory(directory, requirePrivateMode);
  } catch (error) {
    try {
      await fs.lstat(directory);
      throw error;
    } catch (statError) {
      if ((statError as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }

  const parent = path.dirname(directory);
  if (parent === directory) throw new LiveDiscoveryStateError();
  const parentIdentity = await ensureDirectory(parent, false);
  await assertDirectoryIdentity(parentIdentity, false);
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
  await assertDirectoryIdentity(parentIdentity, false);
  return inspectDirectory(directory, requirePrivateMode);
}

// 【補足】proper-lockfile はロックを「ディレクトリの作成」で表現する。既存のロックパスが自分所有の実ディレクトリか確認する。
async function assertLockShapeIfPresent(lockPath: string): Promise<void> {
  let stat: Awaited<ReturnType<typeof fs.lstat>>;
  try {
    stat = await fs.lstat(lockPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    (process.platform !== 'win32' &&
      typeof process.getuid === 'function' &&
      stat.uid !== process.getuid())
  ) {
    throw new LiveDiscoveryStateError();
  }
}

// 【補足】`<runtimeBaseDir>/live` ディレクトリを用意して同一性を返す。create=false のときは作成せず、
// 存在しなければ undefined（「まだ誰も公開していない」の意味）を返す。runtimeBaseDir 自体は 0700 を要求しない
// （~/.qwen などは他の用途もあるため）が、live ディレクトリは 0700 必須。
async function prepareDirectory(
  runtimeBaseDir: string,
  create = true,
): Promise<LiveDiscoveryDirectory | undefined> {
  const directory = path.dirname(getLiveDiscoveryPath(runtimeBaseDir));
  let runtimeBaseIdentity: LiveDiscoveryDirectory;
  try {
    runtimeBaseIdentity = await inspectDirectory(runtimeBaseDir, false);
  } catch (error) {
    try {
      await fs.lstat(runtimeBaseDir);
      throw error;
    } catch (statError) {
      if ((statError as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (!create) return undefined;
    runtimeBaseIdentity = await ensureDirectory(runtimeBaseDir, false);
  }
  let created = false;
  try {
    const identity = await inspectDirectory(directory);
    await assertDirectoryIdentity(runtimeBaseIdentity, false);
    return identity;
  } catch (error) {
    try {
      await fs.lstat(directory);
      throw error;
    } catch (statError) {
      if ((statError as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  if (!create) return undefined;
  await assertDirectoryIdentity(runtimeBaseIdentity, false);
  try {
    await fs.mkdir(directory, { mode: 0o700 });
    created = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  if (created && process.platform !== 'win32') {
    await fs.chmod(directory, 0o700);
  }
  await assertDirectoryIdentity(runtimeBaseIdentity, false);
  return inspectDirectory(directory);
}

// 【補足】live ディレクトリに対するプロセス間ロックを取る。proper-lockfile は動的 import（必要時のみ読み込み）。
// ロックが他者に奪われた/更新に失敗した場合は onCompromised で compromised を立て、以後 assertHealthy() が
// 例外を投げるようにする（ロックを失ったまま書き込みを続けないため）。
async function lockDirectory(target: LiveDiscoveryDirectory): Promise<{
  release: () => Promise<void>;
  assertHealthy: () => void;
}> {
  const lockPath = path.join(target.directory, '.daemon.lock');
  await assertLockShapeIfPresent(lockPath);
  const lockfile = (await import('proper-lockfile')).default;
  let compromised = false;
  const release = await lockfile.lock(target.directory, {
    ...LOCK_OPTIONS,
    lockfilePath: lockPath,
    onCompromised: () => {
      compromised = true;
    },
  });
  try {
    await assertLockShapeIfPresent(lockPath);
  } catch (error) {
    let releaseError: unknown;
    await release().catch((candidate: unknown) => {
      releaseError = candidate;
    });
    throw new LiveDiscoveryStateError(
      releaseError
        ? new AggregateError(
            [error, releaseError],
            'Live discovery lock validation cleanup failed.',
          )
        : error,
    );
  }
  return {
    release,
    assertHealthy: () => {
      if (compromised) throw new LiveDiscoveryStateError();
    },
  };
}

// 【補足】ディレクトリを fsync して rename/unlink の結果をディスクに確定させる（電源断対策）。Windows では不可なので省略。
async function syncDirectory(directory: string): Promise<void> {
  if (process.platform === 'win32') return;
  const handle = await fs.open(directory, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

// 【補足】Live セッション開始前（server.ts の beforeStart）に、固定ディレクトリの discovery が「自分（pid+nonce）」の
// 公開したものかを確認する。エラーは会話ランタイム所有権のエラー（conversation-runtime-errors.ts）に変換する:
// - discovery が無い → unavailable（利用不可）
// - 他者が所有 → in use（使用中）
// - 状態不正・ロック喪失（ECOMPROMISED） → ownership compromised（所有権が損なわれた）
// 本処理のエラーとロック解放のエラーを両方保持し、解放失敗時は AggregateError にまとめる。
export async function assertLiveDiscoveryPublisher(
  stableBaseDir: string,
  owner: LiveDiscoveryOwner,
): Promise<void> {
  try {
    const target = await prepareDirectory(stableBaseDir, false);
    if (!target) throw conversationRuntimeUnavailableError();
    const lock = await lockDirectory(target);
    let operationError: unknown;
    try {
      lock.assertHealthy();
      await assertDirectoryIdentity(target);
      const current = await readExistingRecord(
        getLiveDiscoveryPath(stableBaseDir),
      );
      await assertDirectoryIdentity(target);
      lock.assertHealthy();
      if (!current) throw conversationRuntimeUnavailableError();
      if (
        current.pid !== owner.pid ||
        current.instanceNonce !== owner.instanceNonce
      ) {
        throw conversationRuntimeInUseError();
      }
      if (current.protocolVersion !== LIVE_HOST_PROTOCOL_VERSION) {
        throw new LiveDiscoveryStateError();
      }
    } catch (error) {
      operationError = error;
    }
    try {
      await lock.release();
      lock.assertHealthy();
    } catch (error) {
      throw new LiveDiscoveryStateError(
        operationError
          ? new AggregateError(
              [operationError, error],
              'Live discovery admission cleanup failed.',
            )
          : error,
      );
    }
    if (operationError) throw operationError;
  } catch (error) {
    if (error instanceof ConversationRuntimeOwnershipError) throw error;
    if (
      error instanceof LiveDiscoveryStateError ||
      (error as NodeJS.ErrnoException).code === 'ECOMPROMISED'
    ) {
      throw conversationRuntimeOwnershipCompromisedError(error);
    }
    throw conversationRuntimeUnavailableError(error);
  }
}

// 【補足】discovery の所有権を自分に引き継ぐ（前のデーモンが異常終了してファイルが残った場合の回収）。手順:
// 1. ディレクトリが無ければ commitOwner() を呼んで終わり（回収不要）。
// 2. ロックを取り、既存レコードを読む。別所有者のレコードがあり、その PID が生きていれば OwnerActiveError。
// 3. 死んでいれば commitOwner()（呼び出し側の所有確定処理）を実行し、レコードが変わっていないことを再確認してから
//    ファイルを削除する（reclaimed: true）。レコードが無いか自分のものなら commitOwner() だけ行う（reclaimed: false）。
// 4. ロック解放後、回収した場合は（waitForHandoffGrace が false でなければ）handoffGraceMs だけ待つ
//    （旧 Host アプリの接続が落ち着くのを待つ）【推測】。
// 【補足】`current.pid === owner.pid` で nonce が違う場合も「生存」扱いにするのは、その PID は自プロセスとして
// 確実に生きており、processIsAlive() と同じくフェイルクローズで扱うため【推測】。
// 主な呼び出し元: run-qwen-serve.ts の discovery 公開処理（commitOwner は何もしない関数）と、
// conversations/conversation-runtime-ownership.ts（会話ランタイム所有権の確定を commitOwner で行う）。
export async function handoffLiveDiscoveryOwner(
  runtimeBaseDir: string,
  owner: LiveDiscoveryOwner,
  commitOwner: () => Promise<void>,
  options: {
    isProcessAlive?: (pid: number) => boolean;
    wait?: (milliseconds: number) => Promise<void>;
    handoffGraceMs?: number;
    waitForHandoffGrace?: boolean;
  } = {},
): Promise<{ reclaimed: boolean }> {
  const target = await prepareDirectory(runtimeBaseDir, false);
  if (!target) {
    await commitOwner();
    return { reclaimed: false };
  }
  const lock = await lockDirectory(target);
  let result: { reclaimed: boolean } | undefined;
  let operationError: unknown;
  try {
    lock.assertHealthy();
    await assertDirectoryIdentity(target);
    const filePath = getLiveDiscoveryPath(runtimeBaseDir);
    const current = await readExistingRecord(filePath);
    if (
      current &&
      (current.pid !== owner.pid ||
        current.instanceNonce !== owner.instanceNonce)
    ) {
      if (
        current.pid === owner.pid ||
        (options.isProcessAlive ?? processIsAlive)(current.pid)
      ) {
        throw new LiveDiscoveryOwnerActiveError(current.pid);
      }
      await commitOwner();
      lock.assertHealthy();
      await assertDirectoryIdentity(target);
      const confirmed = await readExistingRecord(filePath);
      if (
        !confirmed ||
        confirmed.pid !== current.pid ||
        confirmed.instanceNonce !== current.instanceNonce
      ) {
        throw new LiveDiscoveryStateError();
      }
      lock.assertHealthy();
      await assertDirectoryIdentity(target);
      await fs.unlink(filePath);
      await syncDirectory(target.directory);
      lock.assertHealthy();
      result = { reclaimed: true };
    } else {
      await commitOwner();
      lock.assertHealthy();
      result = { reclaimed: false };
    }
  } catch (error) {
    operationError = error;
  }
  let releaseError: unknown;
  await lock.release().catch((error: unknown) => {
    releaseError = error;
  });
  if (releaseError) {
    throw new LiveDiscoveryStateError(
      operationError
        ? new AggregateError(
            [operationError, releaseError],
            'Live discovery handoff cleanup failed.',
          )
        : releaseError,
    );
  }
  if (operationError) throw operationError;
  if (result?.reclaimed && options.waitForHandoffGrace !== false) {
    await (options.wait ?? delay)(
      options.handoffGraceMs ?? DEFAULT_HANDOFF_GRACE_MS,
    );
  }
  return result!;
}

// 【補足】discovery ファイルを原子的に公開する。手順:
// 1. レコードを検証し、ディレクトリを用意してロックを取る。
// 2. 既存レコードが他者のものなら書かない（生存なら OwnerActiveError、死亡でも StateError — 回収は
//    handoffLiveDiscoveryOwner() の役目）。
// 3. 一意な一時ファイルを 'wx'（排他作成）・0600 で作成し、書き込み → chmod → fsync。
// 4. 同一性を再確認して rename で本来のパスへ置き換え（ここで published=true）、ディレクトリを fsync。
// 5. 後始末（ハンドルを閉じる、一時ファイルを消す、ロック解放）のエラーは集めて、公開済みかどうかで
//    LiveDiscoveryPublicationError か元のエラーかを選んで投げる。
export async function writeLiveDiscoveryFile(
  runtimeBaseDir: string,
  record: LiveDiscoveryRecord,
  options: { isProcessAlive?: (pid: number) => boolean } = {},
): Promise<string> {
  assertRecord(record);
  const target = await prepareDirectory(runtimeBaseDir);
  if (!target) throw new LiveDiscoveryStateError();
  const { directory } = target;
  const filePath = getLiveDiscoveryPath(runtimeBaseDir);
  const temporaryPath = path.join(
    directory,
    `.daemon.${process.pid}.${randomUUID()}.tmp`,
  );
  const lock = await lockDirectory(target);
  let handle: fs.FileHandle | undefined;
  let operationError: unknown;
  let operationSucceeded = false;
  let published = false;
  try {
    lock.assertHealthy();
    await assertDirectoryIdentity(target);
    const current = await readExistingRecord(filePath);
    if (
      current &&
      (current.pid !== record.pid ||
        current.instanceNonce !== record.instanceNonce)
    ) {
      if ((options.isProcessAlive ?? processIsAlive)(current.pid)) {
        throw new LiveDiscoveryOwnerActiveError(current.pid);
      }
      throw new LiveDiscoveryStateError();
    }
    handle = await fs.open(temporaryPath, 'wx', 0o600);
    const serialized = `${JSON.stringify(record)}\n`;
    if (Buffer.byteLength(serialized) > MAX_DISCOVERY_BYTES) {
      throw new Error('Live discovery record is too large.');
    }
    await handle.writeFile(serialized, 'utf8');
    await handle.chmod(0o600);
    await handle.sync();
    await handle.close();
    handle = undefined;
    lock.assertHealthy();
    await assertDirectoryIdentity(target);
    await fs.rename(temporaryPath, filePath);
    published = true;
    await syncDirectory(directory);
    lock.assertHealthy();
    operationSucceeded = true;
  } catch (error) {
    operationError = error;
  }
  const cleanupErrors: unknown[] = [];
  await handle?.close().catch((error: unknown) => cleanupErrors.push(error));
  await fs.unlink(temporaryPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') cleanupErrors.push(error);
  });
  await lock.release().catch((error: unknown) => cleanupErrors.push(error));
  if (!operationSucceeded) {
    const cause =
      cleanupErrors.length > 0
        ? new AggregateError(
            [operationError, ...cleanupErrors],
            'Live discovery publication cleanup failed.',
          )
        : operationError;
    if (published) throw new LiveDiscoveryPublicationError(cause);
    if (cleanupErrors.length > 0) {
      throw cause;
    }
    throw operationError;
  }
  if (cleanupErrors.length > 0) {
    throw new LiveDiscoveryPublicationError(
      new AggregateError(
        cleanupErrors,
        'Live discovery publication cleanup failed.',
      ),
    );
  }
  return filePath;
}

// 【補足】自分（pid+nonce）が公開した discovery ファイルを削除する。デーモン終了時や公開のロールバック時に
// run-qwen-serve.ts から呼ばれる。他者のレコードなら削除せず StateError。削除したら true。
export async function removeLiveDiscoveryFile(
  runtimeBaseDir: string,
  owner: LiveDiscoveryOwner,
): Promise<boolean> {
  if (
    !NONCE_PATTERN.test(owner.instanceNonce) ||
    !Number.isSafeInteger(owner.pid) ||
    owner.pid <= 0
  ) {
    throw new LiveDiscoveryStateError();
  }
  const target = await prepareDirectory(runtimeBaseDir, false);
  if (!target) return false;
  const filePath = getLiveDiscoveryPath(runtimeBaseDir);
  const lock = await lockDirectory(target);
  try {
    lock.assertHealthy();
    await assertDirectoryIdentity(target);
    const current = await readExistingRecord(filePath);
    if (!current) return false;
    if (
      current.instanceNonce !== owner.instanceNonce ||
      current.pid !== owner.pid
    ) {
      throw new LiveDiscoveryStateError();
    }
    lock.assertHealthy();
    await assertDirectoryIdentity(target);
    await fs.unlink(filePath);
    await syncDirectory(target.directory);
    lock.assertHealthy();
    return true;
  } finally {
    await lock.release();
  }
}
