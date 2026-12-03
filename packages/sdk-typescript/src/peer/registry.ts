/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The session registry: one small JSON file per running session, in a flat
 * directory under the Qwen home.
 *
 * A running session is found by reading this directory, and a record is
 * believed only when the process it names is still the one that wrote it
 * (see `identity.ts`). This module writes and removes this process's own
 * record and reads everyone's — and never deletes anyone else's. Clearing
 * out the records of sessions that died is left to Qwen Code sessions
 * themselves: a program that joins the directory has no business removing
 * what other processes wrote.
 *
 * 日本語
 * セッション登録簿（session registry）: 動作中のセッション 1 つにつき小さな JSON ファイル 1 つを、
 * Qwen ホーム配下のフラットなディレクトリに置く。
 *
 * 動作中のセッションはこのディレクトリを読むことで見つける。レコードは、そこに書かれたプロセスが
 * 今もそれを書いた本人である場合にだけ信用する（`identity.ts` 参照）。このモジュールは
 * 自プロセスのレコードを書き込み・削除し、全員のレコードを読む — しかし他人のレコードは決して消さない。
 * 死んだセッションのレコードの掃除は Qwen Code セッション自身に任せる。ディレクトリに参加するだけの
 * プログラムが、他プロセスの書いたものを消す筋合いはない。
 *
 * 【補足】このファイルの役割: 既定では ~/.qwen/sessions/<pid>.json を読み書きする。
 * endpoint.ts の PeerEndpoint.start() が writeOwnRecord() で自分を登録し、list()/send() が
 * readLiveSessionRecords() で相手を探す。Qwen Code 本体側の同等実装は
 * packages/harness/core/src/messaging/session-registry.ts。両者で形式（SessionRecord）を揃える必要がある。
 */

import { randomBytes } from 'node:crypto';
import * as fsSync from 'node:fs';
import * as fs from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  bootIdOf,
  isSameProcess,
  readLocalBootId,
  readPidNamespaceId,
  readProcStartToken,
} from './identity.js';

// 【補足】レコード形式のバージョン。これより大きい schemaVersion のレコードは「新しすぎる」として読み飛ばす。
// ディレクトリは 0700、レコードファイルは 0600（所有者のみ読み書き可）。ipcToken を含むため他ユーザーに見せない。
export const SESSION_REGISTRY_SCHEMA_VERSION = 1;

const REGISTRY_DIR_MODE = 0o700;
const RECORD_FILE_MODE = 0o600;

/** A record is a few hundred bytes; anything this large is not one. （レコードは数百バイト程度。これほど大きいものはレコードではない） */
const MAX_RECORD_BYTES = 64 * 1024;

/**
 * `<pid>.json`, or the `<pid>-<8 hex>.json` a process holding more than one
 * record writes. Strict on purpose: a lenient match would read a stray
 * `2026-notes.json` as PID 2026.
 *
 * 日本語
 * `<pid>.json`、または複数のレコードを持つプロセスが書く `<pid>-<16進8桁>.json`。
 * あえて厳密にしている。緩い一致だと、紛れ込んだ `2026-notes.json` を PID 2026 と読んでしまうため。
 */
const RECORD_FILENAME = /^(\d+)(?:-[0-9a-f]{8})?\.json$/;

/** What a reader keeps in `kind`: wider than what any one build writes. （読み手が `kind` として受け入れる範囲。どのビルドが書く値よりも広くとる） */
const KIND_RE = /^[a-z][a-z0-9-]{0,15}$/;

// 【補足】登録簿 JSON 1 ファイル分の内容。`?` 付きは省略可能なプロパティ（古い書き手は持たない）。
export interface SessionRecord {
  schemaVersion: number;
  pid: number;
  /** `<boot id>:<start ticks>` on Linux; null elsewhere. （Linux では `<boot id>:<start ticks>`、それ以外は null） */
  procStart: string | null;
  /** PID-namespace inode on Linux; null elsewhere. （Linux では PID 名前空間の inode、それ以外は null） */
  pidNs: number | null;
  sessionId: string;
  cwd: string;
  name: string;
  /** Epoch milliseconds. （エポックミリ秒） */
  startedAt: number;
  qwenVersion: string | null;
  /** What registered: `tui`, `headless`, `serve`, `external`, or newer. （登録した主体の種類。今後新しい値が増え得る） */
  kind?: string;
  /** The inbox socket; absent means discoverable but not messageable. （受信用ソケットのパス。無ければ一覧には出るがメッセージは送れない） */
  ipcPath?: string;
  /** What a connection to `ipcPath` presents on its auth line. （`ipcPath` に接続したとき認証行（auth line）で提示するトークン） */
  ipcToken?: string;
}

export function isValidSessionKind(kind: string): boolean {
  return KIND_RE.test(kind);
}

/**
 * The Qwen home this process should use: `explicit`, else `QWEN_HOME`, else
 * `~/.qwen`. A leading `~` is expanded and a relative path is resolved
 * against the working directory, the way Qwen Code itself reads the
 * variable — two programs that disagree on this never see each other.
 *
 * 日本語
 * このプロセスが使うべき Qwen ホーム: 引数 `explicit`、なければ環境変数 `QWEN_HOME`、なければ `~/.qwen`。
 * 先頭の `~` はホームディレクトリに展開し、相対パスはカレントディレクトリ基準で解決する。
 * Qwen Code 本体がこの変数を読むのと同じ方法にしている — ここで解釈が食い違う 2 つのプログラムは
 * 互いを見つけられないため。
 * 【補足】ホームディレクトリが取得できない環境では OS の一時ディレクトリ配下の .qwen を使う。
 */
export function resolveQwenHome(explicit?: string): string {
  const configured = explicit || process.env['QWEN_HOME'];
  if (configured) {
    let resolved = configured;
    if (
      resolved === '~' ||
      resolved.startsWith('~/') ||
      resolved.startsWith('~\\')
    ) {
      resolved = path.join(
        os.homedir(),
        ...resolved
          .slice(2)
          .split(/[/\\]+/)
          .filter(Boolean),
      );
    }
    return path.resolve(resolved);
  }
  const home = os.homedir();
  return home ? path.join(home, '.qwen') : path.join(os.tmpdir(), '.qwen');
}

export function sessionRegistryDir(qwenHome: string): string {
  return path.join(qwenHome, 'sessions');
}

/** The PID a record filename is keyed by, or null when it is not a record. （レコードのファイル名が示す PID。レコードのファイル名でなければ null） */
export function pidOfRecordFilename(name: string): number | null {
  const match = RECORD_FILENAME.exec(name);
  if (!match) return null;
  const digits = match[1]!;
  const pid = Number.parseInt(digits, 10);
  // Canonical decimal only: nothing writes `007.json`, so a file named that
  // belongs to something else.
  // 正規の 10 進表記のみ受け付ける。`007.json` を書くものは存在しないので、その名前のファイルは別物。
  return Number.isSafeInteger(pid) && pid > 0 && String(pid) === digits
    ? pid
    : null;
}

// 【補足】レコード 1 件の読み取り結果を表す判別共用体（discriminated union）。
// `status` の値で分岐すると、TypeScript が残りのプロパティ（record など）の有無を型として絞り込む。
// Java の sealed interface + record の組み合わせに近い。
type RecordRead =
  | { status: 'ok'; record: SessionRecord }
  /** Absent. （存在しない） */
  | { status: 'missing' }
  /** Not a record this schema can describe: torn, malformed, oversized. （このスキーマで表せない: 書きかけ・不正形式・サイズ超過） */
  | { status: 'unusable' }
  /** A well-formed record from a newer schema. （新しいスキーマで書かれた正しい形式のレコード） */
  | { status: 'newer' }
  /** The read failed for a reason other than absence; the file may be fine. （不在以外の理由で読めなかった。ファイル自体は正常かもしれない） */
  | { status: 'read-error' };

// 【補足】JSON 文字列を検証しつつ SessionRecord に変換する。他プロセスが書いた（信用できない）
// データなので、必須項目の型を 1 つずつ確認し、任意項目は型が合わなければ null/省略にする。
function parseRecordText(raw: string): RecordRead {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { status: 'unusable' };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { status: 'unusable' };
  }
  const value = parsed as Record<string, unknown>;
  const schemaVersion = value['schemaVersion'];
  if (typeof schemaVersion !== 'number') return { status: 'unusable' };
  if (schemaVersion > SESSION_REGISTRY_SCHEMA_VERSION) {
    return { status: 'newer' };
  }
  const { pid, sessionId, cwd, name, startedAt } = value;
  if (
    typeof pid !== 'number' ||
    !Number.isInteger(pid) ||
    pid <= 0 ||
    typeof sessionId !== 'string' ||
    typeof cwd !== 'string' ||
    typeof name !== 'string' ||
    typeof startedAt !== 'number' ||
    !Number.isFinite(startedAt)
  ) {
    return { status: 'unusable' };
  }
  const { procStart, pidNs, qwenVersion, kind, ipcPath, ipcToken } = value;
  return {
    status: 'ok',
    record: {
      schemaVersion,
      pid,
      procStart: typeof procStart === 'string' ? procStart : null,
      pidNs: typeof pidNs === 'number' && Number.isFinite(pidNs) ? pidNs : null,
      sessionId,
      cwd,
      name,
      startedAt,
      qwenVersion: typeof qwenVersion === 'string' ? qwenVersion : null,
      // Absent means a writer older than the field, which reads differently
      // from a malformed one; a kind this build does not know is kept.
      // 不在は「このフィールドより古い書き手」を意味し、不正形式とは別扱いになる。
      // このビルドが知らない kind でも（形式が正しければ）保持する。
      // 【補足】`...(cond ? { kind } : {})` は条件付きでプロパティを追加するスプレッド構文の定番パターン。
      ...(typeof kind === 'string' && KIND_RE.test(kind) ? { kind } : {}),
      ...(typeof ipcPath === 'string' && ipcPath.length > 0 ? { ipcPath } : {}),
      ...(typeof ipcToken === 'string' && ipcToken.length > 0
        ? { ipcToken }
        : {}),
    },
  };
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === 'ENOENT';
}

// 【補足】レコードファイルを非同期で読む。通常ファイル以外・サイズ超過は unusable、ENOENT は missing。
// 下の readRecordFileSync() は同じ処理の同期版（プロセス終了ハンドラ用）。
async function readRecordFile(filePath: string): Promise<RecordRead> {
  try {
    const stats = await fs.stat(filePath);
    if (!stats.isFile() || stats.size > MAX_RECORD_BYTES) {
      return { status: 'unusable' };
    }
    return parseRecordText(await fs.readFile(filePath, 'utf8'));
  } catch (error) {
    return isMissing(error) ? { status: 'missing' } : { status: 'read-error' };
  }
}

function readRecordFileSync(filePath: string): RecordRead {
  try {
    const stats = fsSync.statSync(filePath);
    if (!stats.isFile() || stats.size > MAX_RECORD_BYTES) {
      return { status: 'unusable' };
    }
    return parseRecordText(fsSync.readFileSync(filePath, 'utf8'));
  } catch (error) {
    return isMissing(error) ? { status: 'missing' } : { status: 'read-error' };
  }
}

/**
 * Every record whose process is still the one that wrote it, newest first.
 *
 * A record is skipped — never deleted — when its file name and `pid`
 * disagree, when it was written from another PID namespace or another boot
 * (its PIDs resolve to different processes here), or when its process is
 * gone. An unreadable directory is an empty list.
 *
 * 日本語
 * プロセスが今もそれを書いた本人であるレコードをすべて、新しい順に返す。
 *
 * 次の場合はレコードを読み飛ばす（決して削除はしない）: ファイル名と `pid` が一致しない、
 * 別の PID 名前空間や別の起動（boot）で書かれた（その PID はここでは別プロセスを指す）、
 * そのプロセスがもういない。ディレクトリが読めなければ空リスト。
 *
 * 【補足】処理手順:
 *   1. ディレクトリ内のファイル名からレコード名（<pid>.json 等）だけを選ぶ
 *   2. 各ファイルを並行に読み（Promise.all）、status が ok のものだけ残す
 *   3. ファイル名の PID・PID 名前空間・boot id が自分の環境と一致するか確認
 *   4. isSameProcess() で PID の生存と開始トークン一致を確認
 *   5. startedAt の降順に並べて返す
 * endpoint.ts の list() / send() の宛先解決から呼ばれる。
 */
export async function readLiveSessionRecords(
  dir: string,
): Promise<SessionRecord[]> {
  let entries: string[];
  try {
    entries = await fs.readdir(dir);
  } catch {
    return [];
  }
  const ownNamespace = readPidNamespaceId();
  const ownBootId = readLocalBootId();
  const live: SessionRecord[] = [];
  await Promise.all(
    entries.map(async (name) => {
      const pid = pidOfRecordFilename(name);
      if (pid === null) return;
      const read = await readRecordFile(path.join(dir, name));
      if (read.status !== 'ok') return;
      const record = read.record;
      if (record.pid !== pid) return;
      if (record.pidNs !== ownNamespace) return;
      const recordBootId =
        record.procStart === null ? null : bootIdOf(record.procStart);
      if (recordBootId !== null && recordBootId !== ownBootId) return;
      if (!isSameProcess(record.pid, record.procStart)) return;
      live.push(record);
    }),
  );
  return live.sort((a, b) => b.startedAt - a.startedAt);
}

/**
 * True when a record at this process's PID-keyed path was left by an
 * earlier process that held the same PID number, in this namespace and this
 * boot. Only that record is provably nobody's now: a record from this very
 * process belongs to whatever else in it registered, and one without a start
 * token cannot be told apart from a live one.
 *
 * 日本語
 * このプロセスの PID をキーとするパスにあるレコードが、「同じ PID 番号を（同じ名前空間・同じ起動中に）
 * 以前使っていた、もう終了したプロセス」が残したものであれば true。
 * そのようなレコードだけが「今は誰のものでもない」と証明できる。このプロセス自身のレコードは、
 * プロセス内で登録した別の何かのものであり、開始トークンのないレコードは生きているものと区別できない。
 */
function isDeadPredecessor(record: SessionRecord): boolean {
  if (record.pid !== process.pid) return false;
  if (record.pidNs !== readPidNamespaceId()) return false;
  if (record.procStart === null) return false;
  const current = readProcStartToken(process.pid);
  if (current === null) return false;
  return (
    bootIdOf(record.procStart) === bootIdOf(current) &&
    record.procStart !== current
  );
}

// 【補足】`filePath` に自分のレコードを書いてよいか（＝その名前を取得（claim）できるか）を判定する。
// shared=true は共有名 `<pid>.json`、false は自分で乱数生成した名前。存在しなければ取得可能。
async function isClaimable(
  filePath: string,
  shared: boolean,
): Promise<boolean> {
  let stats: fsSync.Stats;
  try {
    stats = await fs.lstat(filePath);
  } catch (error) {
    return isMissing(error);
  }
  // A minted name is never reused, and nothing but a plain file is ever
  // replaced: a symlink here was planted, not written by a session.
  // 生成した名前は再利用しないし、通常ファイル以外は決して置き換えない。
  // ここにシンボリックリンクがあるなら、セッションが書いたのではなく誰かが仕掛けたもの。
  // 【補足】lstat はリンク先ではなくリンク自体を調べる（symlink 攻撃対策）。
  if (!shared || !stats.isFile()) return false;
  const existing = await readRecordFile(filePath);
  switch (existing.status) {
    case 'missing':
    case 'unusable':
      return true;
    case 'ok':
      return isDeadPredecessor(existing.record);
    default:
      return false;
  }
}

// 【補足】登録簿ディレクトリを作成し、確実に 0700（所有者のみアクセス可）にする。
async function ensureRegistryDir(dir: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true, mode: REGISTRY_DIR_MODE });
  try {
    // mkdir's mode is masked by the umask and ignored for an existing
    // directory; chmod is what actually makes it 0700.
    // mkdir の mode は umask でマスクされ、既存ディレクトリには適用されない。
    // 実際に 0700 にするのは chmod の方。
    await fs.chmod(dir, REGISTRY_DIR_MODE);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // Filesystems without POSIX permissions cannot honour it at all.
    // POSIX パーミッションのないファイルシステムでは、そもそも設定できない（そのエラーは無視する）。
    if (code !== 'ENOSYS' && code !== 'ENOTSUP') throw error;
  }
}

/**
 * Write `contents` beside `filePath` and rename it into place, so a reader
 * sees either the old file or the whole new one. The temporary is created
 * exclusively, which also refuses to follow a symlink planted at its name.
 *
 * 日本語
 * `contents` を `filePath` の隣に書いてから rename で所定の位置に移す。これにより読み手からは
 * 古いファイルか新しいファイル全体のどちらかしか見えない（書きかけが見えない＝アトミック書き込み）。
 * 一時ファイルは排他作成（'wx' フラグ）するので、その名前に仕掛けられたシンボリックリンクも辿らない。
 * 【補足】sync() でディスクへ確実に書き出してから rename する。失敗時は一時ファイルを片付けて再 throw。
 */
async function writeAtomically(
  filePath: string,
  contents: string,
): Promise<void> {
  const temporary = `${filePath}.${randomBytes(6).toString('hex')}.tmp`;
  let handle: FileHandle | undefined;
  try {
    handle = await fs.open(temporary, 'wx', RECORD_FILE_MODE);
    await handle.writeFile(contents, 'utf8');
    await handle.sync();
    await handle.close();
    handle = undefined;
    await fs.rename(temporary, filePath);
  } catch (error) {
    await handle?.close().catch(() => {});
    await fs.unlink(temporary).catch(() => {});
    throw error;
  }
}

/**
 * Registrations in this process, one at a time.
 *
 * Claiming the PID-keyed name is a read and then a rename. Two claims that
 * overlap inside one process would both find the name free and both take
 * it, the second silently replacing the first and leaving that endpoint in
 * no file at all. In sequence, the second finds the first's record and
 * mints a name of its own. Other processes cannot collide on the name: it
 * is keyed by this PID.
 *
 * 日本語
 * このプロセス内の登録処理を 1 つずつ順番に実行するための仕組み。
 *
 * PID をキーとする名前の取得は「読み取り → rename」の 2 段階。同じプロセス内で 2 つの取得が重なると、
 * 両方が名前を空きと判断して両方が取得し、2 つ目が 1 つ目を黙って上書きし、1 つ目のエンドポイントは
 * どのファイルにも載らなくなる。順番に実行すれば、2 つ目は 1 つ目のレコードを見つけて自分用の名前を生成する。
 * 他プロセスとはこの名前で衝突し得ない（自分の PID がキーなので）。
 * 【補足】Promise チェーンを簡易的なミューテックス（直列化キュー）として使っている。
 * Java の synchronized の代わりに、前の処理の Promise に then で次をつなぐ。
 */
let registrations: Promise<unknown> = Promise.resolve();

/**
 * Publish `record` for this process and return where it went.
 *
 * The PID-keyed `<pid>.json` is the name every reader understands, so it is
 * taken when it is free. When it is held — by another registration in this
 * same process, by a record from another namespace or machine that shares
 * this PID number, by a newer schema — the record goes to a freshly minted
 * `<pid>-<8 hex>.json` instead of overwriting something that may be live.
 *
 * 日本語
 * このプロセスの `record` を公開（ファイルに書き込み）し、書いた場所のパスを返す。
 *
 * PID をキーとする `<pid>.json` はすべての読み手が理解する名前なので、空いていればそれを使う。
 * 埋まっている場合 — 同じプロセス内の別の登録、同じ PID 番号を持つ別名前空間・別マシンのレコード、
 * 新しいスキーマのレコードなど — は、生きているかもしれないものを上書きせず、新たに生成した
 * `<pid>-<16進8桁>.json` に書く。
 * 【補足】`registrations.then(run, run)` は前の登録が成功・失敗どちらでも次を実行する。
 * `registrations` 側は catch で失敗を握りつぶし、キューが止まらないようにしている（呼び出し元には written で失敗が伝わる）。
 * endpoint.ts の PeerEndpoint.start() から呼ばれる。
 */
export function writeOwnRecord(
  dir: string,
  record: SessionRecord,
): Promise<string> {
  const run = () => claimAndWrite(dir, record);
  const written = registrations.then(run, run);
  registrations = written.catch(() => {});
  return written;
}

// 【補足】実際の書き込み処理。共有名が取れなければ乱数名を最大 3 回試し、全滅なら例外。
async function claimAndWrite(
  dir: string,
  record: SessionRecord,
): Promise<string> {
  await ensureRegistryDir(dir);
  const contents = JSON.stringify(record, null, 2);
  const shared = path.join(dir, `${record.pid}.json`);
  if (await isClaimable(shared, true)) {
    await writeAtomically(shared, contents);
    return shared;
  }
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const minted = path.join(
      dir,
      `${record.pid}-${randomBytes(4).toString('hex')}.json`,
    );
    if (await isClaimable(minted, false)) {
      await writeAtomically(minted, contents);
      return minted;
    }
  }
  throw new Error(`no free record name for PID ${record.pid} in ${dir}`);
}

function isOwnRecord(read: RecordRead, sessionId: string): boolean {
  return (
    read.status === 'ok' &&
    read.record.pid === process.pid &&
    read.record.sessionId === sessionId
  );
}

/**
 * Remove this process's record for `sessionId`. Anything else found at the
 * path — a record another registration has since written there — stays.
 *
 * 日本語
 * `sessionId` についてのこのプロセスのレコードを削除する。そのパスにそれ以外のもの
 * （その後に別の登録が書いたレコードなど）があれば残す。
 * 【補足】endpoint.ts の close() から呼ばれる。
 */
export async function removeOwnRecord(
  filePath: string,
  sessionId: string,
): Promise<void> {
  if (!isOwnRecord(await readRecordFile(filePath), sessionId)) return;
  await fs.unlink(filePath).catch(() => {});
}

/** {@link removeOwnRecord} for an exit handler, where nothing can await. （await できない終了ハンドラ（process 'exit'）用の {@link removeOwnRecord} の同期版） */
export function removeOwnRecordSync(filePath: string, sessionId: string): void {
  if (!isOwnRecord(readRecordFileSync(filePath), sessionId)) return;
  try {
    fsSync.unlinkSync(filePath);
  } catch {
    // Already gone.
    // 既に消えている。
  }
}
