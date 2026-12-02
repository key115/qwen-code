/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 起動中の `qwen serve` デーモンを他プロセスから見つけるための
// 「ディスカバリーレコード（discovery record）」と、任意保存のトークンファイルを読み書きする。
// - 置き場所: `<QWEN_RUNTIME_DIR または QWEN_HOME(~/.qwen)>/daemon/` 配下の
//   `daemon-<port>.json`（レコード）と `daemon-<port>-<pid>.token`（トークン）。
// - 書き手: packages/cli/src/serve/run-qwen-serve.ts（listen 成功後に writeDaemonDiscovery()、
//   終了時に removeDaemonDiscovery()/removeDaemonToken()）。
// - 読み手: packages/cli/src/commands/daemon.ts（`qwen daemon` の一覧・停止・再起動、トークン保存）、
//   packages/cli/src/commands/attach.ts（`qwen attach` が接続先デーモンを探す）。
// - 依存は node:fs / node:path と軽量な storage-paths-lite のみで、core パッケージを
//   読み込まない（CLI の高速起動経路から安全に使えるようにするため【推測】）。
// - ファイル I/O はすべて同期 API（*Sync）。短い CLI コマンドや終了処理から呼ばれるため。
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  getGlobalQwenDirLite,
  isFullyQualifiedPath,
  resolveConfigPathLite,
} from '../config/storage-paths-lite.js';

// 【補足】レコード形式のバージョン。読み込み時に isValidRecord() が `v === 1` を要求するので、
// 形式を互換性なく変えるときはこの値を上げ、古い読み手には「invalid record」として扱わせる。
export const DAEMON_DISCOVERY_VERSION = 1;

const DISCOVERY_DIR_NAME = 'daemon';
const RECORD_PREFIX = 'daemon-';
const RECORD_SUFFIX = '.json';

// 【補足】文字列リテラルのユニオン型（union type）。Java の enum に近いが、実体はただの文字列で、
// 'none'（認証なし）か 'bearer'（Authorization: Bearer トークン必須）のどちらかしか代入できない。
export type DaemonDiscoveryAuth = 'none' | 'bearer';

/**
 * A machine-readable record of one live `qwen serve` listener. It is written
 * by the daemon and read by `qwen daemon`. It deliberately carries no bearer
 * token: a served workspace can expose files the daemon owns, so a record
 * inside one must never be a credential store.
 *
 * 日本語
 * 起動中の `qwen serve` リスナー 1 つ分を表す機械可読なレコード。デーモンが書き込み、
 * `qwen daemon` が読む。Bearer トークンは意図的に含めない。サーブ中のワークスペースは
 * デーモンが所有するファイルを公開し得るため、そこに置かれ得るレコードが資格情報の
 * 保管場所になってはならない。
 *
 * 【補足】JSON にそのまま直列化されるデータ型（Java の DTO 相当）。`?:` の付いた
 * プロパティは省略可能（optional）で、古いバージョンのデーモンが書いたレコードには存在しない。
 * 実行時の形チェックは下の isValidRecord() が担う（TypeScript の型は実行時に残らないため）。
 */
export interface DaemonDiscoveryRecord {
  // 【補足】`typeof DAEMON_DISCOVERY_VERSION` は定数 1 のリテラル型。つまり v は 1 以外を許さない。
  v: typeof DAEMON_DISCOVERY_VERSION;
  pid: number;
  port: number;
  hostname: string;
  url: string;
  workspaces: string[];
  primaryWorkspace: string;
  startedAt: string;
  auth: DaemonDiscoveryAuth;
  // 【補足】トークンを起動時に自動生成したか（ユーザー指定ではないか）の印。トークン自体は書かない。
  tokenGenerated?: boolean;
  /**
   * The explicit startup workspaces, without the persisted registrations the
   * daemon restored at boot. `workspaces` merges both, so only this list can
   * be replayed as `--workspace` without pinning a restored registration.
   * Absent on records written before this field existed.
   *
   * 日本語
   * 起動時に明示指定されたワークスペースのみ（起動時に復元した永続登録分は含まない）。
   * `workspaces` は両方をマージしたものなので、復元された登録を固定化せずに
   * `--workspace` として再指定（再起動時など）できるのはこのリストだけである。
   * このフィールド導入前に書かれたレコードには存在しない。
   */
  startupWorkspaces?: string[];
  /** Resolved configured Conversations root, retained across daemon restart. （解決済みの Conversations ルートディレクトリ。デーモン再起動をまたいで引き継ぐ） */
  conversationsDir?: string;
  /** Whether the Web Shell was enabled at startup. （起動時に Web Shell が有効だったか） */
  web?: boolean;
  /** Whether `--require-auth` was set at startup. （起動時に `--require-auth` が指定されていたか） */
  requireAuth?: boolean;
  // 【補足】デーモンのログファイルのパス。commands/daemon.ts の logPathFor() が参照し、
  // 無ければ既定位置にフォールバックする。
  logPath?: string;
  /**
   * The writer's PID namespace (`pid:[4026531836]`). A reader outside it
   * cannot resolve `pid`, so the number must not be read as proof of life
   * or death, and must never be signalled. Absent on kernels without PID
   * namespaces and on v1 records written before this field existed.
   *
   * 日本語
   * 書き手の PID 名前空間（PID namespace、例 `pid:[4026531836]`）。この名前空間の外にいる
   * 読み手は `pid` を正しく解決できないため、その番号を生存・死亡の証拠として扱ってはならず、
   * シグナルを送ってもならない。PID 名前空間を持たないカーネルや、このフィールド導入前の
   * v1 レコードには存在しない。
   *
   * 【補足】コンテナ（Docker など）内のデーモンとホスト側の CLI では同じ PID 番号が別プロセスを
   * 指し得る。誤って無関係なプロセスを kill しないための安全策。値は currentPidNamespace() で取得する。
   */
  pidNamespace?: string;
}

// 【補足】読み込んだレコードと、その元ファイルのパスの組。
export interface DaemonDiscoveryEntry {
  record: DaemonDiscoveryRecord;
  path: string;
}

// 【補足】readDaemonDiscoveries() の戻り値。正常に読めたもの（entries）と、
// 読めなかった/形式不正だったファイル（invalid、理由付き）を分けて返し、呼び出し側で警告表示などに使う。
export interface DaemonDiscoveryReadResult {
  entries: DaemonDiscoveryEntry[];
  invalid: Array<{ path: string; reason: string }>;
}

/**
 * Resolve the directory that holds discovery records. `QWEN_RUNTIME_DIR`
 * wins over `QWEN_HOME`, matching `Storage.getRuntimeBaseDir()` for the
 * standalone CLI case; a daemon started with a different environment writes
 * to a different namespace by design.
 *
 * 日本語
 * ディスカバリーレコードを置くディレクトリを決定する。`QWEN_RUNTIME_DIR` が
 * `QWEN_HOME` より優先され、単体 CLI における `Storage.getRuntimeBaseDir()` と同じ規則になる。
 * 異なる環境変数で起動したデーモンは別の名前空間（別ディレクトリ）に書き込むが、これは設計どおり。
 *
 * 【補足】`env` を引数で受け取れるのはテストで任意の環境変数を注入するため。
 * `Readonly<NodeJS.ProcessEnv>` は読み取り専用にした process.env の型。
 */
export function resolveDaemonDiscoveryDir(
  env: Readonly<NodeJS.ProcessEnv> = process.env,
): string {
  const runtimeDir = env['QWEN_RUNTIME_DIR'];
  const base = runtimeDir
    ? resolveConfigPathLite(runtimeDir)
    : getGlobalQwenDirLite(env);
  return path.join(base, DISCOVERY_DIR_NAME);
}

// 【補足】ポート番号からレコードファイルのパス（`<dir>/daemon-<port>.json`）を作る。
// 1 ポートにつき 1 ファイルなので、同じポートで再起動したデーモンは同じファイルを上書きする。
export function daemonDiscoveryFilePath(
  port: number,
  dir: string = resolveDaemonDiscoveryDir(),
): string {
  return path.join(dir, `${RECORD_PREFIX}${port}${RECORD_SUFFIX}`);
}

// 【補足】トークンファイルのパス（`<dir>/daemon-<port>-<pid>.token`）。PID まで含めることで、
// 同じポートを再利用した別インスタンスのトークンと区別できる（removeStaleDaemonTokens() 参照）。
// 拡張子が .json ではないため、readDaemonDiscoveries() の走査対象には入らない。
export function daemonTokenFilePath(
  port: number,
  pid: number,
  dir: string = resolveDaemonDiscoveryDir(),
): string {
  return path.join(dir, `${RECORD_PREFIX}${port}-${pid}.token`);
}

/**
 * Opt-in token persistence. The file is scoped to the daemon instance's pid,
 * sits beside the 0600 discovery record, and is never referenced by the
 * record or written to the daemon log.
 *
 * 日本語
 * オプトイン（明示指定時のみ）のトークン永続化。ファイルはデーモンインスタンスの pid 単位で
 * 分けられ、パーミッション 0600 のディスカバリーレコードと同じ場所に置かれる。レコードから
 * 参照されることも、デーモンのログに書かれることもない。
 *
 * 【補足】呼び出し元は commands/daemon.ts（デーモン起動時に `--save-token` が指定された場合や、再起動時の
 * トークン引き継ぎ）。戻り値は書き込んだファイルパス。
 * 手順: 1) 空トークンを拒否 → 2) ディレクトリを 0700 で作成 → 3) 0600 で書き込み →
 * 4) POSIX 環境では chmod で 0600 を再設定（既存ファイルを上書きした場合、writeFileSync の
 *    mode は新規作成時にしか効かないため）。
 */
export function writeDaemonToken(
  port: number,
  pid: number,
  token: string,
  dir: string = resolveDaemonDiscoveryDir(),
): string {
  if (token.length === 0) {
    throw new TypeError('A daemon token cannot be empty.');
  }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = daemonTokenFilePath(port, pid, dir);
  fs.writeFileSync(target, `${token}\n`, { mode: 0o600 });
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(target, 0o600);
    } catch {
      // Filesystems without POSIX modes cannot enforce this.
      // POSIX のパーミッションを持たないファイルシステムでは、これを強制できない（失敗は無視する）。
    }
  }
  return target;
}

// 【補足】保存済みトークンを読む。ファイルが無ければ undefined（＝保存されていない）を返し、
// それ以外の I/O エラー（権限不足など）は呼び出し元へ再 throw する。末尾改行は trim() で除く。
// 呼び出し元: commands/attach.ts（環境変数 QWEN_SERVER_TOKEN が無いときの代替）、commands/daemon.ts。
export function readDaemonToken(
  port: number,
  pid: number,
  dir: string = resolveDaemonDiscoveryDir(),
): string | undefined {
  try {
    return fs.readFileSync(daemonTokenFilePath(port, pid, dir), 'utf8').trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

// 【補足】トークンファイルを削除する。削除できたら true、元から無ければ false。
// run-qwen-serve.ts の終了処理（レコード削除と同時）や commands/daemon.ts から呼ばれる。
export function removeDaemonToken(
  port: number,
  pid: number,
  dir: string = resolveDaemonDiscoveryDir(),
): boolean {
  try {
    fs.unlinkSync(daemonTokenFilePath(port, pid, dir));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/**
 * Remove token sidecars for the same port that belong to other instances.
 * A new daemon on a reused port must not inherit the previous instance's
 * plaintext credential.
 *
 * 日本語
 * 同じポートに属する、他インスタンス（別 pid）のトークンファイルを削除する。
 * ポートを再利用して起動した新しいデーモンが、前のインスタンスの平文資格情報を
 * 引き継いではならないため。
 *
 * 【補足】処理の流れ: ディレクトリを列挙 → `daemon-<port>-` で始まり `.token` で終わる名前だけを対象に
 * → 名前の中間部分を pid として数値化 → 整数でない、または keepPid と一致するものは残す → 残りを削除。
 * 削除したファイル名の配列を返す。削除の競合（他プロセスが先に消した ENOENT）は無視する。
 * 呼び出し元: commands/daemon.ts（新デーモンのレコードを確認した直後）。
 */
export function removeStaleDaemonTokens(
  port: number,
  keepPid: number,
  dir: string = resolveDaemonDiscoveryDir(),
): string[] {
  const prefix = `${RECORD_PREFIX}${port}-`;
  const suffix = '.token';
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const removed: string[] = [];
  for (const name of names) {
    if (!name.startsWith(prefix) || !name.endsWith(suffix)) continue;
    const pid = Number(name.slice(prefix.length, -suffix.length));
    if (!Number.isInteger(pid) || pid === keepPid) continue;
    try {
      fs.unlinkSync(path.join(dir, name));
      removed.push(name);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return removed;
}

/**
 * The URL a local client can dial. A wildcard bind (`0.0.0.0` / `[::]`) is
 * reachable, but not addressable as written; probe it through loopback the
 * same way `--open` rewrites its browser URL.
 *
 * 日本語
 * ローカルのクライアントが接続できる URL を返す。ワイルドカードでの bind（`0.0.0.0` / `[::]`）は
 * 到達可能ではあるが、そのままの表記では接続先アドレスとして使えない。そのため `--open` が
 * ブラウザ用 URL を書き換えるのと同じ方法で、ループバック（127.0.0.1）経由で接続させる。
 *
 * 【補足】run-qwen-serve.ts がレコードの `url` を書く際に通す。URL として解析できない文字列は
 * そのまま返し、末尾のスラッシュは除去する（例: `http://0.0.0.0:4170/` → `http://127.0.0.1:4170`）。
 */
export function daemonDiscoveryUrl(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  if (parsed.hostname === '0.0.0.0' || parsed.hostname === '[::]') {
    parsed.hostname = '127.0.0.1';
  }
  return parsed.toString().replace(/\/$/, '');
}

// 【補足】実行時の形チェックを行う型ガード（type guard）。戻り値型 `value is DaemonDiscoveryRecord` により、
// true を返した後の呼び出し側では value が DaemonDiscoveryRecord として扱える（Java の instanceof 後の
// キャストを関数で表現したもの）。ディスクから読んだ JSON は信用できないため、全フィールドの型・範囲
// （pid > 0、1 <= port <= 65535、ワークスペースは空文字不可、conversationsDir は NUL 文字を含まない
// 完全修飾パス等）を検査する。書き込み前（writeDaemonDiscovery）と読み込み後の両方で使われる。
function isValidRecord(value: unknown): value is DaemonDiscoveryRecord {
  if (value === null || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return (
    record['v'] === DAEMON_DISCOVERY_VERSION &&
    typeof record['pid'] === 'number' &&
    Number.isInteger(record['pid']) &&
    record['pid'] > 0 &&
    typeof record['port'] === 'number' &&
    Number.isInteger(record['port']) &&
    record['port'] > 0 &&
    record['port'] <= 65535 &&
    typeof record['hostname'] === 'string' &&
    typeof record['url'] === 'string' &&
    Array.isArray(record['workspaces']) &&
    record['workspaces'].every(
      (workspace) => typeof workspace === 'string' && workspace.length > 0,
    ) &&
    typeof record['primaryWorkspace'] === 'string' &&
    typeof record['startedAt'] === 'string' &&
    (record['auth'] === 'none' || record['auth'] === 'bearer') &&
    (record['tokenGenerated'] === undefined ||
      typeof record['tokenGenerated'] === 'boolean') &&
    (record['startupWorkspaces'] === undefined ||
      (Array.isArray(record['startupWorkspaces']) &&
        record['startupWorkspaces'].every(
          (workspace) => typeof workspace === 'string' && workspace.length > 0,
        ))) &&
    (record['conversationsDir'] === undefined ||
      (typeof record['conversationsDir'] === 'string' &&
        !record['conversationsDir'].includes('\0') &&
        isFullyQualifiedPath(record['conversationsDir']))) &&
    (record['web'] === undefined || typeof record['web'] === 'boolean') &&
    (record['requireAuth'] === undefined ||
      typeof record['requireAuth'] === 'boolean') &&
    (record['logPath'] === undefined ||
      typeof record['logPath'] === 'string') &&
    (record['pidNamespace'] === undefined ||
      typeof record['pidNamespace'] === 'string')
  );
}

/**
 * This process's PID namespace identity, or undefined where the kernel has
 * none. `pid` only names a process inside the namespace it was read in.
 *
 * 日本語
 * このプロセスの PID 名前空間の識別子を返す。カーネルに PID 名前空間が無い場合は undefined。
 * `pid` は、それを読み取った名前空間の中でしかプロセスを特定できない。
 *
 * 【補足】Linux では `/proc/self/ns/pid` のシンボリックリンク先（例 `pid:[4026531836]`）が識別子になる。
 * Linux 以外や読めない環境では undefined。デーモン側（レコード書き込み）と読み手側
 * （commands/daemon.ts, commands/attach.ts）で値を比較し、一致しなければ pid を信用しない。
 */
export function currentPidNamespace(): string | undefined {
  if (process.platform !== 'linux') return undefined;
  try {
    return fs.readlinkSync('/proc/self/ns/pid');
  } catch {
    return undefined;
  }
}

/**
 * Atomically publish `record` at `daemon-<port>.json`. The directory is
 * private (0700) and the file is private (0600) on POSIX. Returns the path
 * written so the daemon can remove exactly this record on shutdown.
 *
 * 日本語
 * `record` を `daemon-<port>.json` としてアトミック（atomic）に公開する。POSIX では
 * ディレクトリを非公開（0700）、ファイルを非公開（0600）にする。デーモンが終了時に
 * まさにこのレコードを削除できるよう、書き込んだパスを返す。
 *
 * 【補足】アトミック書き込みの手順:
 * 1. isValidRecord() で不正なレコードの書き込みを防ぐ（読み手が invalid と判定する物を作らない）。
 * 2. 一意な一時ファイル名（`<target>.<pid>.<時刻>.tmp`）に全内容を書く。
 * 3. renameSync で本来の名前に置き換える。同一ディレクトリ内の rename は原子的なので、
 *    読み手（readDaemonDiscoveries）が書きかけの JSON を読むことがない。
 * 4. 失敗時は一時ファイルを掃除し、元のエラーを再 throw する。
 * 呼び出し元: run-qwen-serve.ts（HTTP サーバーの listen 成功後）。
 */
export function writeDaemonDiscovery(
  record: DaemonDiscoveryRecord,
  dir: string = resolveDaemonDiscoveryDir(),
): string {
  if (!isValidRecord(record)) {
    throw new TypeError('Invalid daemon discovery record.');
  }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // An existing directory on a filesystem without POSIX modes is usable.
      // POSIX のパーミッションを持たないファイルシステム上の既存ディレクトリでも使用は可能（失敗は無視）。
    }
  }
  const target = daemonDiscoveryFilePath(record.port, dir);
  const temporary = `${target}.${process.pid}.${Date.now()}.tmp`;
  const payload = `${JSON.stringify(record, null, 2)}\n`;
  try {
    fs.writeFileSync(temporary, payload, { mode: 0o600 });
    fs.renameSync(temporary, target);
  } catch (error) {
    try {
      fs.rmSync(temporary, { force: true });
    } catch {
      // The original error is the useful one.
      // 有用なのは元のエラーの方なので、掃除の失敗は握りつぶす。
    }
    throw error;
  }
  return target;
}

// 【補足】ディスカバリーディレクトリ内の全レコードを読む。呼び出し元: commands/daemon.ts
// （一覧表示・起動待ちのポーリング）、commands/attach.ts（接続先探索）。
// - ディレクトリが無ければ空の結果を返す（デーモンが一度も起動していない状態）。
// - `daemon-*.json` だけを対象にし、lstat でシンボリックリンク等の非通常ファイルを読まずに
//   invalid（理由 'not a regular file'）へ回す（リンク経由で別ファイルを読ませる細工への対策【推測】）。
// - 1 ファイルの読み込み・JSON 解析・形式検証に失敗しても全体を止めず、invalid に理由付きで積む。
// - 結果はポート番号の昇順に並べ替える（列挙順の差によらず出力を安定させるため）。
export function readDaemonDiscoveries(
  dir: string = resolveDaemonDiscoveryDir(),
): DaemonDiscoveryReadResult {
  const entries: DaemonDiscoveryEntry[] = [];
  const invalid: Array<{ path: string; reason: string }> = [];
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { entries, invalid };
    }
    throw error;
  }

  for (const name of names.sort()) {
    if (!name.startsWith(RECORD_PREFIX) || !name.endsWith(RECORD_SUFFIX)) {
      continue;
    }
    const filePath = path.join(dir, name);
    try {
      const stat = fs.lstatSync(filePath);
      if (!stat.isFile()) {
        invalid.push({ path: filePath, reason: 'not a regular file' });
        continue;
      }
      const parsed: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (!isValidRecord(parsed)) {
        invalid.push({ path: filePath, reason: 'invalid record' });
        continue;
      }
      entries.push({ record: parsed, path: filePath });
    } catch (error) {
      invalid.push({
        path: filePath,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }

  entries.sort((a, b) => a.record.port - b.record.port);
  return { entries, invalid };
}

/**
 * Remove the record for `port`. When `expectedPid` is given, a record owned
 * by another process is left untouched — a restarted daemon must not delete
 * the record a concurrent instance just published.
 *
 * 日本語
 * `port` のレコードを削除する。`expectedPid` が指定された場合、別プロセスが所有する
 * レコードには手を付けない。再起動したデーモンが、並行して動く別インスタンスが
 * 直前に公開したレコードを消してはならないため。
 *
 * 【補足】run-qwen-serve.ts の終了処理は `{ expectedPid: process.pid }` 付きで呼ぶ。
 * expectedPid 指定時、ファイルの読み込みや JSON 解析に失敗した場合は（ENOENT かどうかに関係なく）
 * 「所有者を確認できない」として削除せず false を返す（ENOENT 判定と後続の `return false` は同じ結果）。
 * 戻り値: 実際に削除したら true。
 */
export function removeDaemonDiscovery(
  port: number,
  options: {
    dir?: string;
    expectedPid?: number;
  } = {},
): boolean {
  const dir = options.dir ?? resolveDaemonDiscoveryDir();
  const target = daemonDiscoveryFilePath(port, dir);
  if (options.expectedPid !== undefined) {
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(target, 'utf8'));
      if (!isValidRecord(parsed) || parsed.pid !== options.expectedPid) {
        return false;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      return false;
    }
  }
  try {
    fs.unlinkSync(target);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

// 【補足】pid のプロセスが生きているかを判定する。`process.kill(pid, 0)` はシグナル 0 を送る
// （実際には何も送らず、存在確認と権限チェックだけを行う Unix の慣用句）。成功すれば生存、
// EPERM 以外のエラー（ESRCH: プロセスが存在しない など）なら false。PID 名前空間が異なる場合は結果が信用できない点に注意
// （DaemonDiscoveryRecord.pidNamespace の説明を参照）。呼び出し元: commands/daemon.ts, commands/attach.ts。
export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but belongs to another user.
    // EPERM は、プロセスは存在するが別ユーザーの所有であることを意味する（＝生存とみなす）。
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}
