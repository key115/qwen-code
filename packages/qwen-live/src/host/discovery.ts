/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// - Live デーモンの「ディスカバリーファイル」（<baseDir>/live/daemon.json、既定は ~/.qwen/live/daemon.json）
//   を安全に読み書き・削除する。Host（macOS ネイティブアプリ等）はこのファイルをポーリングして、
//   デーモンの URL・Bearer トークン・プロトコルバージョンを知る。
// - 同じファイルを qwen serve の組み込み Live 連携（packages/cli/src/serve/live/discovery.ts、ほぼ同内容の移植元）
//   も使うため、pid と instanceNonce で「所有者」を識別し、同時に 2 つのデーモンが Host を奪い合わないようにする。
// - 呼び出し元: packages/qwen-live/src/daemon.ts の publishDiscovery()（write/handoff）と removeDiscovery()（remove）、
//   packages/qwen-live/src/config.ts（getStableLiveDiscoveryBaseDir で既定ディレクトリを決める）。
// - セキュリティ上の工夫: ファイルは 0600・ディレクトリは 0700 かつ自ユーザー所有であることを確認し、
//   シンボリックリンクやハードリンク、途中でのディレクトリ差し替え（dev/ino の比較）を拒否する。
//   書き込みは proper-lockfile によるディレクトリロック下で、一時ファイル → rename のアトミック置換で行う。
// - テスト: packages/qwen-live/src/host/discovery.test.ts

import { randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import * as fs from 'node:fs/promises';
import { isIP } from 'node:net';
import { homedir } from 'node:os';
import * as path from 'node:path';
import type { LockOptions } from 'proper-lockfile';
import { LIVE_HOST_PROTOCOL_VERSION } from './types.js';

// 【補足】定数:
// - MAX_DISCOVERY_BYTES: ディスカバリーファイルの最大サイズ（16KiB）。異常に大きいファイルの読み込みを防ぐ
// - NONCE_PATTERN: instanceNonce として許可する形式（英数字・_・- の 16〜256 文字。randomUUID は 36 文字）
// - DEFAULT_HANDOFF_GRACE_MS: 古い所有者を回収した後に待つ猶予時間（Host が切り替えに気付く時間）【推測】
// - LOCK_OPTIONS: proper-lockfile の設定。stale=10 秒でロックを放置されたものとみなし、
//   update=2 秒ごとにロックの mtime を更新して生存を示す。retries は取得失敗時の再試行（最大 120 回、10〜100ms）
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

// 【補足】書き込むディスカバリーレコードの形。protocolVersion は `typeof LIVE_HOST_PROTOCOL_VERSION`
// （= リテラル型 9）なので、現在のプロトコルバージョン以外は型レベルで書けない。
// configPath は qwen-live 固有の項目（cli 側の移植元には無い）で、Host が設定ファイルの場所を知るため【推測】。
export interface LiveDiscoveryRecord {
  url: string;
  token?: string;
  configPath?: string;
  protocolVersion: typeof LIVE_HOST_PROTOCOL_VERSION;
  pid: number;
  instanceNonce: string;
}

// 【補足】ディスカバリーファイルの所有者を識別する組（プロセス ID + インスタンスごとの乱数）。
// pid だけだと PID 再利用で誤認するため nonce と組み合わせる。
export interface LiveDiscoveryOwner {
  pid: number;
  instanceNonce: string;
}

// 【補足】既存ファイルから読んだレコード。他のバージョンのデーモンが書いた可能性があるため、
// protocolVersion は任意の number として扱う。
interface ExistingLiveDiscoveryRecord {
  url: string;
  token?: string;
  protocolVersion: number;
  pid: number;
  instanceNonce: string;
}

// 【補足】ディレクトリの同一性（デバイス番号 dev + inode 番号 ino）。処理の途中で同じパスが
// 別のディレクトリ（シンボリックリンク等）に差し替えられていないかを後で確認するために保持する。
interface LiveDiscoveryDirectory {
  directory: string;
  dev: number | bigint;
  ino: number | bigint;
}

// 【補足】生きている別のデーモンがディスカバリーファイルを所有しているときのエラー。
// daemon.ts の publishDiscovery() はこれを受けて「別の Live デーモンが動いている」旨のメッセージで起動を中止する。
// `readonly ownerPid` はコンストラクタ引数に付けたパラメータプロパティ（フィールド宣言を兼ねる）。
export class LiveDiscoveryOwnerActiveError extends Error {
  constructor(readonly ownerPid: number) {
    super(`Live discovery is owned by active daemon pid ${ownerPid}.`);
    this.name = 'LiveDiscoveryOwnerActiveError';
  }
}

// 【補足】ファイル/ディレクトリ/ロックの状態が想定外（権限・所有者・形式不正、差し替え検出など）のときのエラー。
// 原因を cause に保持する（ES2022 の Error cause）。
export class LiveDiscoveryStateError extends Error {
  constructor(cause?: unknown) {
    super('Existing Live discovery record is invalid.', { cause });
    this.name = 'LiveDiscoveryStateError';
  }
}

// 【補足】ファイル自体の公開（rename）は完了したが、その後の後片付け（ロック解放等）で失敗したときのエラー。
// published = true で「ファイルはもう公開済み」であることを呼び出し側に伝える。
export class LiveDiscoveryPublicationError extends Error {
  readonly published = true;

  constructor(cause: unknown) {
    super('Live discovery publication completed with cleanup errors.', {
      cause,
    });
    this.name = 'LiveDiscoveryPublicationError';
  }
}

// 【補足】ディスカバリーファイルの既定ベースディレクトリ（~/.qwen）。config.ts の loadConfig() が
// discoveryDir の既定値として使う。引数でホームディレクトリを差し替えられるのはテスト用。
export function getStableLiveDiscoveryBaseDir(
  homeDirectory = homedir(),
): string {
  return path.join(homeDirectory, '.qwen');
}

export function getLiveDiscoveryPath(runtimeBaseDir: string): string {
  return path.join(runtimeBaseDir, LIVE_DISCOVERY_RELATIVE_PATH);
}

// 【補足】レコードの内容を検証する（バージョンは問わない）。主なチェック:
// - url はループバック（localhost / ::1 / 127.x.x.x）の http/https で、ユーザー名・パスワードを含まない
//   （トークンを外部ホストに送らされる攻撃を防ぐ）
// - protocolVersion・pid は正の安全な整数、instanceNonce は NONCE_PATTERN、token は 1〜4096 文字
// IPv6 アドレスは URL 上で [::1] のように角括弧付きなので、それを取り除いてから比較する。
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

// 【補足】書き込み用の検証。assertSafeRecord に加えて、現在のプロトコルバージョンであることを要求する。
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
  // PID の再利用に対しては意図的に安全側（fail-closed）に倒す。ロケーターには独立した認証付きの
  // nonce 確認手段が無いため、同じ PID の別プロセスが生きていても、それを「記録されたデーモンは
  // もう古い」証拠と誤認してはならない（つまり PID が生きていれば所有者は生きているとみなす）。
  // 【補足】process.kill(pid, 0) はシグナルを送らずに存在確認だけを行う。ESRCH（該当プロセスなし）の
  // 場合のみ「死んでいる」と判断し、EPERM（権限なし＝存在はする）などは生きているとみなす。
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

// 【補足】既存のディスカバリーファイルを安全に読む。存在しなければ undefined。手順:
// 1. lstat で、通常ファイル・シンボリックリンクでない・ハードリンク数 1・権限 0600・自ユーザー所有・
//    サイズが 1〜16KiB であることを確認（Windows では権限/所有者チェックを省く）
// 2. O_NOFOLLOW（シンボリックリンクを辿らない）で開く。リンクなら ELOOP になり状態エラー扱い
// 3. 開いたハンドルの stat が lstat の結果（dev/ino/size 等）と一致することを確認
//    → lstat と open の間にファイルを差し替える TOCTOU（確認と使用の時間差）攻撃を防ぐ
// 4. JSON として解析し、オブジェクトであることと assertSafeRecord を確認
// どれかに失敗したら LiveDiscoveryStateError を投げる。
// Awaited<ReturnType<typeof fs.lstat>> は「fs.lstat が返す Promise の中身の型」を取り出す型演算。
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

// 【補足】ディレクトリが実在のディレクトリ（シンボリックリンクでない）で自ユーザー所有か、
// requirePrivateMode が true なら権限 0700 かを確認し、その同一性（dev/ino）を返す。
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

// 【補足】以前に記録したディレクトリと現在のディレクトリが同じもの（dev/ino 一致）かを確認する。
// 途中で別ディレクトリに差し替えられていたら LiveDiscoveryStateError。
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

// 【補足】ディレクトリが無ければ親から順に再帰的に作成する（mkdir -p 相当だが各段階で安全確認する）。
// 既に存在するが検査に失敗した場合は、作り直さずにそのエラーを投げる。
// mkdir の mode は umask の影響を受けるため、作成後に chmod で 0700 を明示している。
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

// 【補足】ロックファイル（proper-lockfile はディレクトリとして作る）が存在する場合、
// シンボリックリンクでない自ユーザー所有のディレクトリであることを確認する。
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

// 【補足】<runtimeBaseDir>/live ディレクトリを準備し、その同一性を返す。
// create=false の場合はディレクトリが無ければ作らずに undefined を返す（削除/ハンドオフ時に使う）。
// runtimeBaseDir（~/.qwen など）自体は 0700 を要求しないが、live ディレクトリは 0700 を要求する。
// 各段階で親ディレクトリの同一性を再確認し、途中での差し替えを検出する。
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

// 【補足】live ディレクトリ内の .daemon.lock を使って排他ロックを取る（複数プロセス間の排他）。
// proper-lockfile は動的 import（await import(...)）で、ロックが必要になった時点で読み込む。
// 戻り値:
// - release: ロック解放
// - assertHealthy: ロックが奪われた/失効した（onCompromised が呼ばれた）なら例外を投げる。
//   長い処理の各段階で呼び、ロックを失った状態でファイルを書き換えないようにする。
// ロック取得後にロックの形状検査に失敗したら、ロックを解放してから状態エラーを投げる。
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

// 【補足】ディレクトリを fsync して、rename/unlink（ディレクトリエントリの変更）をディスクに確実に反映させる。
// Windows ではディレクトリを開いて sync できないため何もしない。
async function syncDirectory(directory: string): Promise<void> {
  if (process.platform === 'win32') return;
  const handle = await fs.open(directory, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

// 【補足】ディスカバリーの所有権を owner に引き継ぐ（死んだ前所有者のレコードを回収する）。
// 呼び出し元: packages/qwen-live/src/daemon.ts の publishDiscovery()（書き込み失敗時の回収経路）。
// 処理（ディレクトリロック保持中）:
// 1. ディレクトリが無ければ commitOwner() だけ呼んで { reclaimed: false }
// 2. 既存レコードが別の所有者のもので、その pid が生きている（または自分と同じ pid）なら
//    LiveDiscoveryOwnerActiveError
// 3. 死んでいれば commitOwner() を呼び、レコードが変わっていないことを再確認してから削除 → { reclaimed: true }
// 4. レコードが無い/自分のものなら commitOwner() だけ呼んで { reclaimed: false }
// ロック解放後、回収した場合は既定で猶予時間（1 秒）待つ（waitForHandoffGrace: false で省略可）。
// options の isProcessAlive / wait はテストで差し替えるための注入点。
// 操作中のエラーは一旦 operationError に退避し、必ずロックを解放してから投げ直す（try/finally の代替）。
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

// 【補足】ディスカバリーファイルを書き込み、そのパスを返す。手順（ディレクトリロック保持中）:
// 1. レコードを検証し、live ディレクトリを準備してロックを取る
// 2. 既存レコードが他者のものなら、pid が生きていれば LiveDiscoveryOwnerActiveError、
//    死んでいれば LiveDiscoveryStateError（ここでは回収しない。回収は handoffLiveDiscoveryOwner の役目）
// 3. 一時ファイル（.daemon.<pid>.<uuid>.tmp）を 'wx'（排他的新規作成）・0600 で作って書き込み、fsync
// 4. rename で daemon.json にアトミックに置き換え（読み手が中途半端な内容を見ることはない）、ディレクトリを fsync
// 後片付け（ハンドルのクローズ・一時ファイル削除・ロック解放）は成否にかかわらず行い、
// 公開済みかどうか（published）に応じて投げるエラーの種類を変える。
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

// 【補足】owner（pid + nonce）が所有するディスカバリーファイルを削除する。削除したら true、
// ディレクトリやファイルが無ければ false。他者のレコードなら削除せずに LiveDiscoveryStateError。
// 呼び出し元: packages/qwen-live/src/daemon.ts の removeDiscovery()（停止時）。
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
