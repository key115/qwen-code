/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, createHmac, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  openSync,
  readFileSync,
  statfsSync,
  statSync,
} from 'node:fs';
import * as fs from 'node:fs/promises';
import { hostname } from 'node:os';
import * as path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Mutex } from 'async-mutex';
import { renameWithRetry } from '../utils/atomicFileWrite.js';
import { isNodeError } from '../utils/errors.js';
import { openNoFollow } from '../utils/no-follow-open.js';
import {
  isZombie,
  readLocalBootId,
  readPidNamespaceId,
  readProcStartToken,
} from '../utils/process-liveness.js';
import { MOD_MAX_BYTES } from './types.js';

// 【補足】このファイルの役割: Mod の `$.store`（プラグインごとの永続キー・バリューストア）の実装。
// プラグインごとに 1 つの JSON ファイル（~/.qwen/mods/store/<plugin>.json）に保存し、セッションをまたいで残す。
// 呼び出し元: packages/core/src/mods/runtime.ts の answerStore()（ワーカーからの store 依頼に応答）。
// インスタンスは packages/cli/src/services/mod-session.ts で `new ModStore(<globalQwenDir>/mods/store)` として作られる。
// 並行性制御は 2 段構え:
//   1. 同一プロセス内: ファイルごとの Mutex（async-mutex）で書き込みを直列化。
//   2. プロセス間（複数の qwen が同時に動く場合）: "<file>.lock" ディレクトリを rename で原子的に
//      作るロック。所有者のプロセスが死んでいれば（PID・起動時刻・ブート ID などで判定）ロックを回収する。
// 書き込みは一時ファイル → rename の原子的置換で行い、途中でクラッシュしても壊れたファイルを残さない。

/** All of one plugin's store, as JSON text. （1 プラグインのストア全体の上限。JSON テキストのバイト数） */
export const MOD_STORE_MAX_BYTES = 4 * 1024 * 1024;

// Leave room for the worker reply and the nested next(e) result envelope.
// ワーカーの応答と、入れ子になった next(e) の結果エンベロープの分の余裕を残しておく。
// 【補足】store.keys の結果はワーカーへの 1 メッセージ（MOD_MAX_BYTES）に収まる必要があるため、
// キー一覧の JSON サイズに上限を設けている。LOCK_WAIT_MS はプロセス間ロック取得の最大待ち時間。
const MAX_KEY_LIST_BYTES = MOD_MAX_BYTES - 64;
const LOCK_WAIT_MS = 8_000;
const PROC_SUPER_MAGIC = 0x9fa0;
const BOOT_ID_PATH = '/proc/sys/kernel/random/boot_id';
const lockHost = hostname();
const pidNamespace = readPidNamespaceId();
const bootId = process.platform === 'linux' ? readLocalBootId() : null;
const startPrefix = pidNamespace === null ? null : readStartPrefix();
const lockScope = scopeForBoot(bootId);
const machineScope =
  bootId !== null && pidNamespace !== null && hasKernelBootId(bootId)
    ? readMachineScope()
    : null;
const fileLocks = new Map<string, Mutex>();
// 【補足】上のモジュールレベル定数は、ロック所有者がまだ生きているか判定するための自プロセスの識別情報
// （モジュール読み込み時に 1 回だけ計算）:
//   lockHost: ホスト名、pidNamespace: PID 名前空間 ID（コンテナ内外で PID が異なるため）、
//   bootId: Linux のブート ID（再起動を跨いだ PID 再利用の検出用）、
//   startPrefix: 時間名前空間（time namespace）の識別子。プロセス開始時刻の比較に使う、
//   lockScope: ホスト名・PID 名前空間・ブート ID のハッシュ。同じスコープなら PID で生死を確認できる、
//   machineScope: /etc/machine-id から作ったマシン識別子（再起動後に前回ブートのロックを回収するため）。
//   fileLocks: ファイルパスごとのプロセス内 Mutex。

// 【補足】ホスト名・PID 名前空間・ブート ID から 16 桁の識別子（SHA-256 の先頭）を作る。
function scopeForBoot(id: string | null): string {
  return createHash('sha256')
    .update(JSON.stringify([lockHost, pidNamespace, id]))
    .digest('hex')
    .slice(0, 16);
}

// 【補足】/proc/sys/kernel/random/boot_id が本物の procfs 上のファイル（statfs の型が PROC_SUPER_MAGIC）で、
// 内容が expected と一致するかを確かめる。一致すればそのブート ID はカーネル本来の値として信頼できる。
function hasKernelBootId(expected: string): boolean {
  try {
    const fd = openSync(
      BOOT_ID_PATH,
      constants.O_RDONLY | constants.O_NONBLOCK,
    );
    try {
      // Containers can bind-mount a per-container boot ID over this file.
      // コンテナはこのファイルの上にコンテナ固有のブート ID をバインドマウントできるため、procfs かどうかも確認する。
      return (
        statfsSync(`/proc/self/fd/${fd}`).type === PROC_SUPER_MAGIC &&
        readFileSync(fd, 'utf8').trim() === expected
      );
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
}

// 【補足】/etc/machine-id を HMAC でハッシュ化したマシン識別子を返す（生の machine-id をロック名に
// 出さないため）。形式が不正・全ゼロ・読めない場合は null。
function readMachineScope(): string | null {
  try {
    const id = readFileSync('/etc/machine-id', 'utf8').trim();
    if (!/^[a-f0-9]{32}$/i.test(id) || /^0+$/.test(id)) return null;
    return createHmac('sha256', 'Qwen-Code/ModStore/lock-host')
      .update(Buffer.from(id, 'hex'))
      .digest('hex')
      .slice(0, 32);
  } catch {
    return null;
  }
}

// 【補足】/proc に見える PID が自プロセスの PID 名前空間のものか（= /proc から他プロセスの情報を
// 正しく読めるか）を確認する。
function hasLocalProcPids(): boolean {
  if (pidNamespace === null) return false;
  try {
    const status = readFileSync('/proc/self/status', 'utf8');
    // A procfs mounted in an ancestor PID namespace lists multiple IDs.
    // 祖先の PID 名前空間でマウントされた procfs では、NStgid に複数の ID が並ぶ。
    return (
      /^NStgid:[ \t]+(\d+)[ \t]*$/m.exec(status)?.[1] === String(process.pid)
    );
  } catch {
    return false;
  }
}

function readStartPrefix(): string | null {
  try {
    // Procfs reports starttime in the reader's time namespace. The separator
    // also keeps older reapers from interpreting this as a bare start token.
    // procfs は starttime（プロセス開始時刻）を読み手の時間名前空間で報告するため、名前空間の inode を前置する。
    // 区切り文字 `~` は、古いバージョンのロック回収処理がこれを素の開始トークンと誤解しないためでもある。
    return `${statSync('/proc/self/ns/time').ino}~`;
  } catch {
    return null;
  }
}

// 【補足】PID の開始時刻トークン（時間名前空間付き）を返す。取得できなければ '-'。
// PID は再利用されるため、「同じ PID で開始時刻も同じ」ときだけ同一プロセスとみなす。
function processStart(pid: number): string {
  if (startPrefix === null) return '-';
  const token = readProcStartToken(pid);
  return token === null
    ? '-'
    : `${startPrefix}${Buffer.from(token).toString('base64url')}`;
}

// 【補足】ロックディレクトリ内の所有者名 owner（acquireLock() が作る
// "<scope>.<pid>.<start>.<uuid>[.k.<machine>.<boot>]" 形式）から、その所有者が確実に死んでいるかを判定する。
// 確信が持てない場合は常に false（= 生きているとみなしてロックを奪わない）という保守的な設計。
//   - スコープが自分と違う場合: 同じマシン（machine 一致）で別のブート（boot 不一致）の所有者なら、
//     再起動前のロックなので死亡とみなす。それ以外は判定不能。
//   - スコープが同じ場合: process.kill(pid, 0)（シグナルを送らず存在確認）で ESRCH なら死亡。
//     存在していてもゾンビなら死亡、開始時刻が記録と違えば PID 再利用なので死亡。
function deadOwner(owner: string): boolean {
  const identity =
    /^(?<scope>[a-f0-9]{16})\.(?<pid>[1-9]\d{0,9})\.(?<start>(?:\d+~)?[\w-]+)\.[a-f0-9-]{36}(?:(?<kernel>\.k)?\.(?<machine>[a-f0-9]{32})\.(?<boot>[a-f0-9-]+))?$/.exec(
      owner,
    )?.groups;
  if (!identity) return false;
  const {
    scope,
    pid: rawPid,
    start: recordedStart,
    kernel,
    machine,
    boot,
  } = identity;
  if (scope !== lockScope) {
    return (
      kernel !== undefined &&
      machineScope !== null &&
      machine === machineScope &&
      boot !== undefined &&
      boot !== bootId &&
      scope === scopeForBoot(boot)
    );
  }
  if (
    process.platform === 'linux' &&
    (pidNamespace === null || bootId === null)
  )
    return false;
  const pid = Number(rawPid);
  if (pid > 2_147_483_647) return false;
  try {
    process.kill(pid, 0);
  } catch (error) {
    return isNodeError(error) && error.code === 'ESRCH';
  }
  if (!hasLocalProcPids()) return false;
  if (isZombie(pid)) return true;
  if (startPrefix === null || !recordedStart.startsWith(startPrefix))
    return false;
  const start = processStart(pid);
  return start !== '-' && recordedStart !== start;
}

// 【補足】ロックを解放する。所有者ディレクトリを消してから、空になったロックディレクトリを rmdir する。
async function removeLock(lock: string, owner?: string): Promise<void> {
  if (owner)
    await fs.rm(path.join(lock, owner), { recursive: true, force: true });
  try {
    // A contender may already have published a new nonempty directory here.
    // 競合する別プロセスが、既にここへ新しい（空でない）ロックディレクトリを公開しているかもしれない。
    // 【補足】その場合 rmdir は ENOTEMPTY 等で失敗するので、他者のロックを誤って消すことはない。
    await fs.rmdir(lock);
  } catch (error) {
    if (
      !isNodeError(error) ||
      !['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code ?? '')
    )
      throw error;
  }
}

// 【補足】プロセス間ロックを取得し、所有者ディレクトリのパスを返す（一時ファイルの置き場にも使う）。
// 手順:
//   1. "<lock>.<uuid>" という一時ディレクトリ（staging）を作り、その中に所有者名のディレクトリを作る。
//   2. staging を lock に rename する。lock が存在しない（または空）なら成功してロック取得。
//      既に空でない lock があれば rename は失敗する（POSIX の rename はディレクトリが空でないと上書き不可）。
//   3. 失敗時は既存ロックの中身を見て、空なら削除、所有者が 1 つで死んでいれば回収して再試行。
//   4. 50ms 間隔で最大 LOCK_WAIT_MS（8 秒）待ち、取れなければタイムアウトエラー。
// 取得できなかった場合は finally で staging を片付ける。
async function acquireLock(
  lock: string,
  signal?: AbortSignal,
): Promise<string> {
  signal?.throwIfAborted();
  const nonce = randomUUID();
  const staging = `${lock}.${nonce}`;
  const recovery = machineScope && bootId ? `.k.${machineScope}.${bootId}` : '';
  const start = hasLocalProcPids() ? processStart(process.pid) : '-';
  const owner = `${lockScope}.${process.pid}.${start}.${nonce}${recovery}`;
  await fs.mkdir(staging, { mode: 0o700 });
  let acquired = false;
  try {
    await fs.mkdir(path.join(staging, owner));
    const deadline = performance.now() + LOCK_WAIT_MS;
    do {
      signal?.throwIfAborted();
      try {
        // Publish ownership in one rename. A held lock is nonempty and
        // cannot be replaced, even if the owner has stopped running.
        // 所有権を 1 回の rename で公開する。保持中のロックは空でないため、
        // 所有者が既に停止していても置き換えられない。
        await fs.rename(staging, lock);
        acquired = true;
        return path.join(lock, owner);
      } catch (error) {
        if (
          !isNodeError(error) ||
          !['ENOTEMPTY', 'EEXIST', 'EPERM', 'EACCES'].includes(error.code ?? '')
        )
          throw error;
        const owners = await fs
          .lstat(lock)
          .then((stat) => {
            if (!stat.isDirectory()) throw error;
            return fs.readdir(lock);
          })
          .catch((cause: unknown) => {
            if (isNodeError(cause) && cause.code === 'ENOENT') return [];
            throw cause;
          });
        if (owners.length === 0) await removeLock(lock);
        else if (owners.length === 1 && deadOwner(owners[0]))
          await removeLock(lock, owners[0]);
      }
      await delay(50, undefined, { signal });
    } while (performance.now() < deadline);
    throw new Error(`Mod store: timed out waiting for ${lock}.`);
  } finally {
    if (!acquired)
      await fs.rm(staging, { recursive: true, force: true }).catch(() => {});
  }
}

// 【補足】プロセス内 Mutex を、中断シグナル（AbortSignal）付きで取得する。戻り値は解放関数。
// async-mutex の acquire() 自体は取り消せないため、中断されたら呼び出し側には即 reject し、
// 後で Mutex が回ってきた時点で直ちに release() して後続を詰まらせないようにしている。
function acquireLocalLock(
  mutex: Mutex,
  signal?: AbortSignal,
): Promise<() => void> {
  if (!signal) return mutex.acquire();
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    void mutex.acquire().then(
      (release) => {
        signal.removeEventListener('abort', abort);
        // A cancelled waiter still reaches the mutex's front eventually.
        // 取り消された待機者も、いずれは Mutex の先頭に到達する（そのときはすぐ解放する）。
        if (signal.aborted) release();
        else resolve(release);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', abort);
        reject(error);
      },
    );
  });
}

// Entries are kept as pairs, so a key such as "10" keeps its place and
// "__proto__" is a key like any other.
// エントリは [キー, 値] のペア配列で保存する。こうすると "10" のようなキーも挿入順の位置を保ち
// （JS オブジェクトでは整数風キーが先頭に並び替えられてしまう）、"__proto__" も普通のキーとして扱える。
interface StoreFile {
  version: 1;
  entries: Array<[string, unknown]>;
}

/**
 * Each plugin's key-value store, kept between sessions: one JSON file per
 * plugin under `dir`, named after the plugin.
 *
 * 日本語
 * プラグインごとのキー・バリューストア。セッションをまたいで保持される。
 * `dir` の下に、プラグイン名にちなんだ JSON ファイルをプラグインごとに 1 つ置く。
 * 【補足】読み取り（get/keys）はロックを取らずファイルを毎回読む。書き込み（set/delete）は
 * change() でロックを取り、読み込み → 変更 → 原子的置換を行う（read-modify-write）。
 */
export class ModStore {
  constructor(private readonly dir: string) {}

  async get(plugin: string, key: string): Promise<unknown> {
    return (await this.read(this.file(plugin))).get(key);
  }

  async keys(plugin: string): Promise<string[]> {
    return [...(await this.read(this.file(plugin))).keys()];
  }

  // 【補足】新しいキーを追加するとキー一覧が MAX_KEY_LIST_BYTES を超える場合はエラーにする
  // （store.keys の結果がワーカーへ返せなくなるのを防ぐ）。既存キーの更新は対象外。
  async set(
    plugin: string,
    key: string,
    value: unknown,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.change(plugin, signal, (entries) => {
      if (
        !entries.has(key) &&
        Buffer.byteLength(JSON.stringify([...entries.keys(), key])) >
          MAX_KEY_LIST_BYTES
      )
        throw new Error(
          `Mod store: the key list would be over ${MAX_KEY_LIST_BYTES} bytes of JSON.`,
        );
      entries.set(key, value);
      return true;
    });
  }

  async delete(
    plugin: string,
    key: string,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.change(plugin, signal, (entries) => entries.delete(key));
  }

  // 【補足】プラグイン名からストアファイルのパスを決める（パストラバーサル対策を含む）。
  private file(plugin: string): string {
    // Extension names are letters, digits, `-`, `_` and `.`, and match
    // without case; one of dots alone would leave the directory.
    // 拡張機能名は英数字・`-`・`_`・`.` からなり、大文字小文字を区別せずに一致する。
    // ドットだけの名前（"." や ".."）はディレクトリの外に出てしまうので拒否する。
    const name = plugin.toLowerCase();
    if (!/^[a-z0-9_.-]+$/.test(name) || /^\.+$/.test(name))
      throw new Error(`Mod store: no store for the plugin name "${plugin}".`);
    // The hash prefix cannot collide with a short extension name.
    // ハッシュ名の先頭の `~` は名前に使えない文字なので、短い拡張機能名と衝突しない。
    // 【補足】128 文字を超える名前は SHA-256 ハッシュをファイル名にする（ファイル名長の制限を避けるため【推測】）。
    const stem =
      name.length > 128
        ? `~${createHash('sha256').update(name).digest('hex')}`
        : name;
    return path.join(this.dir, `${stem}.json`);
  }

  // 【補足】ストアファイルを読み、Map にして返す。ファイルが無ければ空の Map。
  // シンボリックリンクは辿らずに開き（openNoFollow）、通常ファイル以外や形式不正はエラーにする。
  private async read(file: string): Promise<Map<string, unknown>> {
    let text: string;
    try {
      const handle = await openNoFollow(file, { nonBlocking: true }).catch(
        (error: unknown) => {
          // The no-follow fallback can observe a regular file being replaced.
          // no-follow のフォールバック実装は、通常ファイルが置き換えられる瞬間を観測して ELOOP を返すことがあるので 1 回だけ再試行する。
          if (isNodeError(error) && error.code === 'ELOOP')
            return openNoFollow(file, { nonBlocking: true });
          throw error;
        },
      );
      try {
        if (!(await handle.stat()).isFile())
          throw new Error('The store is not a regular file.');
        text = await handle.readFile('utf8');
      } finally {
        await handle.close();
      }
    } catch (error) {
      if (isNodeError(error) && error.code === 'ENOENT') return new Map();
      throw new Error(
        `Mod store: cannot read ${file}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = undefined;
    }
    const stored = parsed as Partial<StoreFile> | undefined;
    if (
      !stored ||
      stored.version !== 1 ||
      !Array.isArray(stored.entries) ||
      !stored.entries.every(
        (entry) =>
          Array.isArray(entry) &&
          entry.length === 2 &&
          typeof entry[0] === 'string',
      )
    )
      // Left as it is: a write would lose what the file still holds.
      // ファイルはそのまま残す。書き込むとファイルにまだ残っている内容を失ってしまうため（例外で書き込みを止める）。
      throw new Error(
        `Mod store: ${file} is not a store this version reads; it is left unchanged.`,
      );
    return new Map(stored.entries);
  }

  // 【補足】書き込みの共通処理（read-modify-write）。手順:
  //   1. プロセス内 Mutex を取得 → ディレクトリ作成（0o700）→ プロセス間ロック取得
  //   2. 最新のファイル内容を読み、apply() で変更。apply が false（変更なし）なら書かずに終了
  //   3. サイズ上限（MOD_STORE_MAX_BYTES）を確認し、ロックの所有者ディレクトリ内に一時ファイルを書いて
  //      （flag 'wx' = 新規作成のみ、mode 0o600、flush で fsync）、本来のパスへ rename（原子的置換）
  //   4. finally でプロセス間ロック → Mutex の順に解放
  private async change(
    plugin: string,
    signal: AbortSignal | undefined,
    apply: (entries: Map<string, unknown>) => boolean,
  ): Promise<void> {
    const file = this.file(plugin);
    let mutex = fileLocks.get(file);
    if (!mutex) fileLocks.set(file, (mutex = new Mutex()));
    const release = await acquireLocalLock(mutex, signal);
    try {
      signal?.throwIfAborted();
      await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
      const lock = `${file}.lock`;
      const owner = await acquireLock(lock, signal);
      try {
        signal?.throwIfAborted();
        const entries = await this.read(file);
        if (!apply(entries)) return;
        const stored: StoreFile = { version: 1, entries: [...entries] };
        const text = JSON.stringify(stored);
        if (Buffer.byteLength(text) > MOD_STORE_MAX_BYTES)
          throw new Error(
            `Mod store: the store would be over ${MOD_STORE_MAX_BYTES} bytes of JSON.`,
          );
        const temporary = path.join(owner, 'store.json');
        await fs.writeFile(temporary, text, {
          flag: 'wx',
          mode: 0o600,
          flush: true,
        });
        await renameWithRetry(temporary, file, 3, 50);
      } finally {
        await removeLock(lock, path.basename(owner));
      }
    } finally {
      release();
    }
  }
}
