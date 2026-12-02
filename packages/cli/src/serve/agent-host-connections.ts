/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Connections made through `POST …/hosts/connect`, persisted.
 *
 * The credential of a joined Host already survives a restart; this record is
 * what says "reconnect on boot". It sits next to the credentials in
 * `~/.qwen/agent-hosts/connections.json` (0600), and holds no secret.
 * Several daemons on one machine share it, so writes are locked.
 *
 * 日本語
 * `POST …/hosts/connect` で作られた接続を永続化する。
 *
 * 参加（join）済み Host の認証情報（credential）は既に再起動後も残る。このレコードは
 * 「起動時に再接続せよ」という意思を表すもの。認証情報の隣の `~/.qwen/agent-hosts/connections.json`
 * （パーミッション 0600）に置かれ、秘密情報は含まない。1 台のマシン上の複数デーモンが共有するため、
 * 書き込みはロックされる。
 */

// 【補足】このファイルの役割:
// 1. connections.json の読み書き（スキーマ検証、破損・新しいスキーマの区別、一時ファイル + rename による
//    アトミック書き込み、proper-lockfile による複数プロセス間ロック、同一プロセス内の書き込み直列化）。
// 2. restoreAgentHostConnections(): デーモン起動時にバックグラウンドで保存済み接続を監視・再接続するループ。
// 主な呼び出し元: packages/cli/src/serve/routes/agent-host-connection.ts（connect/disconnect ルートで
// save/remove/find を使う）、packages/cli/src/serve/server.ts（起動時に restoreAgentHostConnections を開始）。
// 実際の接続処理は agent-host-client.ts の startAgentHostConnection() が担い、関数内で動的 import（`await import(...)`）して使う。
// 【推測】動的 import にしているのは、重い agent-host-client.ts（アダプターやオーケストレーターを読み込む）を
// 復元ループが実際に始まるまで読み込まないため。

import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import lockfile from 'proper-lockfile';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { writeStderrLine } from '../utils/stdioHelpers.js';
import type { AcpSessionBridge } from './acp-session-bridge.js';
import type { WorkspaceGenerationGuard } from './workspace-registry.js';

// 【補足】保存される 1 接続分のレコード。serverUrl（コーディネーター）・workspaceId（コーディネーター側の
// ワークスペース）・workspaceCwd（このデーモン側のワークスペースのパス）の 3 つ組で接続を識別する。
// allowHttp は平文 HTTP のコーディネーターへの接続を許すかどうか。
export interface AgentHostConnectionRecord {
  serverUrl: string;
  workspaceId: string;
  workspaceCwd: string;
  allowHttp: boolean;
}

interface ConnectionsFile {
  schemaVersion: 1;
  connections: AgentHostConnectionRecord[];
}

export function agentHostConnectionsPath(): string {
  return path.join(
    Storage.getGlobalQwenDir(),
    'agent-hosts',
    'connections.json',
  );
}

// 【補足】`value is X` は型ガード（type guard）。true を返した後、呼び出し側では value が X 型として
// 扱われる。JSON から読んだ unknown な値を実行時に検査するために使う（Java の instanceof + キャストに近い）。
function isRecord(value: unknown): value is AgentHostConnectionRecord {
  if (typeof value !== 'object' || value === null) return false;
  const entry = value as Record<string, unknown>;
  return (
    typeof entry['serverUrl'] === 'string' &&
    typeof entry['workspaceId'] === 'string' &&
    typeof entry['workspaceCwd'] === 'string' &&
    typeof entry['allowHttp'] === 'boolean'
  );
}

type ConnectionKey = Pick<
  AgentHostConnectionRecord,
  'serverUrl' | 'workspaceId' | 'workspaceCwd'
>;

function sameConnection(a: ConnectionKey, b: ConnectionKey): boolean {
  return (
    a.serverUrl === b.serverUrl &&
    a.workspaceId === b.workspaceId &&
    a.workspaceCwd === b.workspaceCwd
  );
}

/** The file's text, or undefined when there is none; any other failure throws. （ファイルの内容。ファイルが無ければ undefined、それ以外の失敗は例外を投げる） */
async function readConnectionsText(): Promise<string | undefined> {
  try {
    return await fs.readFile(agentHostConnectionsPath(), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/**
 * The records in the file's text, or a throw that says why there are none:
 * `ENEWERSCHEMA` for a file a newer version wrote (intact, only not this
 * version's to read or replace), `ECORRUPT` for anything else that is not
 * this version's file.
 *
 * 日本語
 * ファイル内容から得たレコード群、または無い理由を示す例外: 新しいバージョンが書いたファイル
 * （内容は無傷で、このバージョンが読む・置き換えるべきでないだけ）なら `ENEWERSCHEMA`、
 * それ以外でこのバージョンのファイルとして解釈できないものは `ECORRUPT`。
 *
 * 【補足】配列内の個々の不正な要素は isRecord で黙って除外される（ファイル全体は破損扱いにしない）。
 */
function parseConnections(raw: string): AgentHostConnectionRecord[] {
  let parsed: Partial<ConnectionsFile> | null;
  try {
    parsed = JSON.parse(raw) as Partial<ConnectionsFile> | null;
  } catch {
    throw corruptFile();
  }
  const version = parsed?.schemaVersion;
  if (typeof version === 'number' && version > 1) {
    throw Object.assign(
      new Error(
        `${agentHostConnectionsPath()} was written by a newer version of Qwen Code (schema ${version}); not replacing it.`,
      ),
      { code: 'ENEWERSCHEMA' },
    );
  }
  if (version !== 1 || !Array.isArray(parsed?.connections)) {
    throw corruptFile();
  }
  return parsed.connections.filter(isRecord);
}

const corruptFile = () =>
  Object.assign(
    new Error(`unexpected content in ${agentHostConnectionsPath()}`),
    {
      code: 'ECORRUPT',
    },
  );

const codeOf = (error: unknown) => (error as NodeJS.ErrnoException).code;

/**
 * Every saved connection, or a throw when the file cannot be trusted: a
 * missing file (ENOENT) is legitimately empty, but an unreadable one (a
 * transient `EMFILE`/`EIO`, a mode change), a corrupt one or a newer
 * version's is NOT "no connections".
 *
 * 日本語
 * 保存済みの全接続。ファイルが信頼できない場合は例外を投げる: ファイルが無い（ENOENT）のは正当に
 * 「空」だが、読めない（一時的な `EMFILE`/`EIO`、パーミッション変更）、破損している、新しいバージョンの
 * ものである、のいずれも「接続なし」ではない。
 */
async function readAgentHostConnectionsStrict(): Promise<
  AgentHostConnectionRecord[]
> {
  const raw = await readConnectionsText();
  return raw === undefined ? [] : parseConnections(raw);
}

// Files reported as a newer version's since they last read here. This runs
// on every restore tick, and such a file stays as it is until that version
// changes it.
// 前回ここで正常に読めて以降に「新しいバージョンのもの」と報告済みのファイル。この処理は復元ループの
// 毎ティックで走り、そのようなファイルは新しいバージョンが変更するまでそのままなので、警告を何度も
// 出さないために記録しておく。
const reportedNewer = new Set<string>();

/** Every saved connection; an unreadable file reads as none (restore loop). （保存済みの全接続。読めないファイルは「接続なし」として扱う＝復元ループ用の寛容な読み取り） */
export async function readAgentHostConnections(): Promise<
  AgentHostConnectionRecord[]
> {
  const filePath = agentHostConnectionsPath();
  try {
    const connections = await readAgentHostConnectionsStrict();
    // Read here again: a newer version taking it over later is news.
    // 再びここで読めた: 後で新しいバージョンが引き継いだら、それは改めて報告すべき出来事になる。
    reportedNewer.delete(filePath);
    return connections;
  } catch (error) {
    if (codeOf(error) !== 'ENEWERSCHEMA') {
      writeStderrLine(`qwen serve: ignoring unreadable ${filePath}.`);
    } else if (!reportedNewer.has(filePath)) {
      reportedNewer.add(filePath);
      writeStderrLine(
        `qwen serve: not reconnecting from ${filePath}, which a newer version of Qwen Code wrote.`,
      );
    }
    return [];
  }
}

/** proper-lockfile's default, spelled out: every daemon must agree on it. （proper-lockfile のデフォルト値を明示したもの。全デーモンがこの値で一致している必要がある） */
const LOCK_STALE_MS = 10_000;

// How long a writer waits while another process holds the lock. It must
// outlast a lock left by a holder that died holding it (SIGKILL, OOM: no exit
// hook removes it), so a join's save takes that lock over instead of being
// reported unsaved, which a restart would make a lost connection. Writers
// here hold the lock only for one small write. A dead holder's lock goes
// stale `stale` after its last refresh, and up to about 1 s later when
// proper-lockfile stamped it ahead (a process's first lock, or a filesystem
// with 1 s mtime precision). 12 s leaves about 1 s of margin. (A holder that
// takes the lock after the wait began, and then dies, can still outlast it.)
//
// 日本語
// 他プロセスがロックを保持している間、書き込み側が待つ時間。保持したまま死んだプロセス（SIGKILL や
// OOM では終了フックがロックを消さない）が残したロックよりも長く待つ必要がある。そうすれば join の保存は
// 「保存されなかった」と報告される代わりにそのロックを奪取でき、再起動で接続が失われる事態を防げる。
// ここでの書き込み側は小さな書き込み 1 回の間しかロックを持たない。死んだ保持者のロックは最後の更新から
// `stale` 経過で古い（stale）扱いになり、proper-lockfile が時刻を先付けした場合（プロセスの最初のロック、
// または mtime 精度が 1 秒のファイルシステム）は最大約 1 秒遅れる。12 秒なら約 1 秒の余裕がある。
// （待ち始めた後にロックを取ってから死んだ保持者は、なおこの待ち時間を超えうる。）
const LOCK_WAIT_MS = 12_000;

// A writer that has held the lock this long was stalled (a paused VM, a hung
// disk) long enough that another may have taken it over as stale, and must
// not write. proper-lockfile only notices that on its next refresh, up to
// `stale / 2` later. 2 s short of `stale`, since a filesystem with 1 s mtime
// precision can date the lock up to 1 s early. A legitimate write that slow
// is refused too, as a retryable failure; these writes take milliseconds.
//
// What this cannot close: proper-lockfile's stale takeover (stat, rmdir,
// mkdir) is not atomic, and it cannot tell its own lock from one put in its
// place. So two daemons that take over the same dead lock at the same moment
// can both hold it, and a writer that stalled past `stale` removes whatever
// lock is there when it lets go, perhaps its successor's. It does not start
// a write once it knows, though.
//
// 日本語
// これほど長くロックを保持している書き込み側は、（VM の一時停止やディスクのハングなどで）停止していた
// 可能性があり、その間に別プロセスが stale として奪取したかもしれないので、書き込んではならない。
// proper-lockfile がそれに気付くのは次の更新時（最大 `stale / 2` 後）だけ。mtime 精度 1 秒の
// ファイルシステムではロック時刻が最大 1 秒早く記録されうるため、`stale` より 2 秒短くしている。
// これほど遅い正当な書き込みも（再試行可能な失敗として）拒否されるが、ここの書き込みは数ミリ秒で終わる。
//
// これでも防げないこと: proper-lockfile の stale 奪取（stat → rmdir → mkdir）はアトミックではなく、
// 自分のロックと入れ替わったロックを区別できない。そのため、同じ死んだロックを同時に奪取した 2 つの
// デーモンが両方とも保持してしまうことがあり、`stale` を超えて停止していた書き込み側は解放時に
// そこにあるロック（後継者のものかもしれない）を削除してしまう。ただし、それを知った後に書き込みを
// 開始することはない。
const LOCK_HOLD_LIMIT_MS = LOCK_STALE_MS - 2_000;

// Writers in this process take turns ahead of the file lock. Two of them
// waiting behind the same dead lock would otherwise reach proper-lockfile's
// stale takeover together, and both could take it, one overwriting the
// other's record.
// このプロセス内の書き込み側は、ファイルロックより手前で順番待ちをする。そうしないと、同じ死んだロックの
// 後ろで待つ 2 つの書き込み側が同時に proper-lockfile の stale 奪取に到達し、両方が取得して一方が他方の
// レコードを上書きしうる。
// 【補足】`writers` は Promise チェーンの末尾。新しい書き込みは前の Promise の完了を待ってから実行する
// （JavaScript はシングルスレッドだが、await を挟むと処理が交互に進むため、明示的な直列化が必要）。
let writers: Promise<unknown> = Promise.resolve();

const lockBusy = () =>
  Object.assign(new Error('Lock file is already being held'), {
    code: 'ELOCKED',
  });

/**
 * Errors that mean the lock is changing hands rather than that it can never
 * be taken. ENOENT: the lock vanished under this attempt, as when two waiters
 * take over the same stale lock and one removes the other's fresh lock while
 * it checks it. On Windows, a directory being deleted answers EPERM or EBUSY
 * for a moment.
 *
 * 日本語
 * 「ロックが絶対に取れない」のではなく「ロックの持ち主が入れ替わり中」であることを示すエラーか。
 * ENOENT: この試行中にロックが消えた（2 つの待機者が同じ stale ロックを奪取し、一方が確認中に
 * 他方の新しいロックを削除した場合など）。Windows では削除中のディレクトリが一瞬 EPERM や EBUSY を返す。
 */
function isTransient(code: string | undefined): boolean {
  return (
    code === 'ELOCKED' ||
    code === 'ENOENT' ||
    (process.platform === 'win32' && (code === 'EPERM' || code === 'EBUSY'))
  );
}

interface ConnectionsLock {
  /** Throws once another writer may have taken the lock over. （別の書き込み側がロックを奪取した可能性が生じた時点で例外を投げる） */
  assertHeld(): void;
  release(): Promise<void>;
}

/**
 * Takes the lock, waiting only while another process holds it (or it is
 * changing hands), until `deadline`. proper-lockfile's own `retries` would
 * retry every error, so a directory that can never be locked (read-only,
 * full) would also sit through the whole wait before failing.
 *
 * 日本語
 * ロックを取得する。待つのは他プロセスが保持中（または持ち主の入れ替わり中）の間だけで、`deadline` まで。
 * proper-lockfile 自身の `retries` はあらゆるエラーで再試行するため、ロック不能なディレクトリ
 * （読み取り専用、容量不足）でも待ち時間いっぱい待ってから失敗してしまう。
 *
 * 【補足】待ち時間は 50ms から倍々で最大 500ms まで増える指数バックオフ（exponential backoff）で、
 * 0.5〜1.5 倍のジッター（jitter）を掛ける。
 */
async function lockConnections(
  filePath: string,
  deadline: number,
): Promise<ConnectionsLock> {
  for (let wait = 50; ; wait = Math.min(wait * 2, 500)) {
    let compromised: Error | undefined;
    // Counted from the attempt: the lock's mtime is set while it is taken.
    // 試行開始時点から数える: ロックの mtime は取得処理の途中で設定されるため。
    const attemptedAt = Date.now();
    try {
      const release = await lockfile.lock(filePath, {
        realpath: false,
        stale: LOCK_STALE_MS,
        // The default throws from a timer, which would take the daemon down.
        // デフォルトの挙動はタイマー内から例外を投げ、デーモンごと落としてしまうため、記録するだけにする。
        onCompromised: (error) => {
          compromised = error;
          writeStderrLine(
            `qwen serve: lost the lock on ${filePath}: ${error.message}`,
          );
        },
      });
      return {
        assertHeld: () => {
          if (compromised) throw compromised;
          if (Date.now() - attemptedAt >= LOCK_HOLD_LIMIT_MS) {
            throw Object.assign(
              new Error(
                `Held the lock on ${filePath} too long; another writer may have taken it over.`,
              ),
              { code: 'ECOMPROMISED' },
            );
          }
        },
        // proper-lockfile has already let go of a lock it reported lost.
        // 喪失を報告したロックは proper-lockfile が既に手放しているので、解放は何もしない。
        release: () => (compromised ? Promise.resolve() : release()),
      };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // Past the deadline, the error itself: ENOENT and Windows' EPERM can
      // also mean the lock can never be made (a parent that is not
      // writable, an ACL), and a disconnect must still read the file then.
      // 期限を過ぎたらエラーそのものを投げる: ENOENT や Windows の EPERM は、ロックが絶対に作れない
      // （親ディレクトリが書き込み不可、ACL）ことを意味する場合もあり、その場合でも切断処理は
      // ファイルを読めなければならないため。
      if (!isTransient(code) || Date.now() >= deadline) throw error;
      if (code === 'ENOENT') {
        // Or the directory went: no lock can be made without it.
        // あるいはディレクトリ自体が消えた: ディレクトリが無いとロックを作れないので作り直す。
        await fs
          .mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 })
          .catch(() => undefined);
      }
      // Jittered, so waiters in different daemons do not retry in step.
      // ジッターを入れ、別デーモンの待機者が同じタイミングで再試行しないようにする。
      const pause = wait * (0.5 + Math.random());
      await new Promise((resolve) => setTimeout(resolve, pause));
    }
  }
}

// How long past its deadline a writer still waits for its turn: the writer
// ahead may be making its own last attempt (up to 0.75 s after a deadline),
// and if that ends in time, this one gets one look at the lock after it.
// 期限を過ぎても順番を待ち続ける猶予時間: 前の書き込み側が自身の最後の試行中（期限後最大 0.75 秒）の
// 可能性があり、それが間に合って終われば、この書き込み側もその後に 1 回だけロックを確認できる。
const TURN_GRACE_MS = 1_500;

/**
 * Resolves once `previous` settles, or rejects as busy shortly after
 * `deadline`, so a writer stuck ahead (a hung disk) does not hold this one.
 *
 * 日本語
 * `previous` が完了（成功・失敗問わず）したら resolve し、`deadline` を少し過ぎたら busy として
 * reject する。前で詰まった書き込み側（ディスクのハング）にこちらまで足止めされないようにするため。
 *
 * 【補足】`previous` は writers チェーン由来で allSettled 済みのため reject しない前提で、
 * `.then` のみを付けている。
 */
function turnBefore(previous: Promise<unknown>, deadline: number) {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(lockBusy()),
      Math.max(0, deadline + TURN_GRACE_MS - Date.now()),
    );
    void previous.then(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function updateConnections(
  mutate: (
    connections: AgentHostConnectionRecord[],
  ) => AgentHostConnectionRecord[],
): Promise<void> {
  // The wait counts from the call, not from this writer's turn: writers
  // queued behind one that waited out a held lock, or one stuck on a hung
  // disk, give up with it instead of each waiting again.
  // 待ち時間はこの書き込み側の順番が来た時点からではなく、呼び出し時点から数える: ロック待ちで期限切れに
  // なった書き込み側やハングしたディスクで詰まった書き込み側の後ろに並んだ者は、それぞれ改めて待つのではなく
  // 一緒に諦める。
  const deadline = Date.now() + LOCK_WAIT_MS;
  const previous = writers;
  const turn = turnBefore(previous, deadline).then(() =>
    writeConnections(mutate, deadline),
  );
  // The next writer waits for this one, and for the one this one was queued
  // behind, in case this one gave up first. (Settled to nothing, so the chain
  // does not keep every earlier result.)
  // 次の書き込み側は、この書き込み側と、この書き込み側が並んでいた前の書き込み側の両方を待つ
  // （この書き込み側が先に諦めた場合に備えて）。（結果は undefined に畳むので、チェーンが過去の結果を
  // すべて保持し続けることはない。）
  writers = Promise.allSettled([previous, turn]).then(() => undefined);
  return turn;
}

/**
 * The records a write starts from. A file that cannot be read right now
 * (EMFILE, EIO) may still hold other connections, so the write fails rather
 * than replace them all, and so does one a newer version wrote. A corrupt
 * one holds nothing the restore loop would use, and is replaced.
 *
 * 日本語
 * 書き込みの出発点となるレコード群。今読めないファイル（EMFILE、EIO）には他の接続が入っている
 * かもしれないので、全部を置き換えるのではなく書き込み自体を失敗させる。新しいバージョンが書いた
 * ファイルも同様。破損したファイルには復元ループが使えるものが何も無いので置き換える。
 */
async function connectionsToUpdate(): Promise<AgentHostConnectionRecord[]> {
  const raw = await readConnectionsText();
  if (raw === undefined) return [];
  try {
    return parseConnections(raw);
  } catch (error) {
    if (codeOf(error) !== 'ECORRUPT') throw error;
    writeStderrLine(
      `qwen serve: replacing unreadable ${agentHostConnectionsPath()}.`,
    );
    return [];
  }
}

// 【補足】実際の書き込み手順:
// 1. ディレクトリを 0700 で作成 → 2. ファイルロック取得 → 3. 現在の内容を読み mutate で新しい配列を作る
// → 4. ロック保持を確認して一時ファイルに書く（`wx` = 既存なら失敗する排他作成、0600）
// → 5. 再度ロック保持を確認して rename（同一ディレクトリ内の rename はアトミックなので、読み手が
//    書きかけのファイルを見ることがない）→ 6. finally で一時ファイル削除とロック解放（失敗は無視）。
async function writeConnections(
  mutate: (
    connections: AgentHostConnectionRecord[],
  ) => AgentHostConnectionRecord[],
  deadline: number,
): Promise<void> {
  const filePath = agentHostConnectionsPath();
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const lock = await lockConnections(filePath, deadline);
  const temporary = `${filePath}.${randomUUID()}.tmp`;
  try {
    const next: ConnectionsFile = {
      schemaVersion: 1,
      connections: mutate(await connectionsToUpdate()),
    };
    lock.assertHeld();
    await fs.writeFile(temporary, `${JSON.stringify(next, null, 2)}\n`, {
      mode: 0o600,
      flag: 'wx',
    });
    lock.assertHeld();
    await fs.rename(temporary, filePath);
  } finally {
    await fs.rm(temporary, { force: true }).catch(() => undefined);
    await lock.release().catch(() => undefined);
  }
}

// 【補足】同じ接続（3 つ組が一致）の既存レコードを除いてから末尾に追加する＝upsert。
export async function saveAgentHostConnection(
  record: AgentHostConnectionRecord,
): Promise<void> {
  await updateConnections((connections) => [
    ...connections.filter((entry) => !sameConnection(entry, record)),
    record,
  ]);
}

/** Returns true when a record was removed. （レコードを削除した場合に true を返す） */
export async function removeAgentHostConnection(
  target: ConnectionKey,
): Promise<boolean> {
  let removed = false;
  await updateConnections((connections) => {
    const kept = connections.filter((entry) => !sameConnection(entry, target));
    removed = kept.length !== connections.length;
    return kept;
  });
  return removed;
}

/**
 * The saved record for this connection, as the restore loop would find it:
 * read the same way, without the lock, so an unreadable file has none.
 *
 * 日本語
 * この接続の保存済みレコードを、復元ループが見つけるのと同じ方法で返す: 同じ読み方でロック無しに読むので、
 * 読めないファイルなら「レコードなし」になる。
 */
export async function findAgentHostConnection(
  target: ConnectionKey,
): Promise<AgentHostConnectionRecord | undefined> {
  return (await readAgentHostConnections()).find((entry) =>
    sameConnection(entry, target),
  );
}

/**
 * A lookup that tells "no record" apart from "could not read": the disconnect
 * guard may only stop a connection it can confirm is forgotten, and an
 * unreadable file is not an absent record — the restore loop would reconnect.
 * Nor is a newer version's, which that version may reconnect from, nor a
 * corrupt one (`ECORRUPT`): a file that reads as corrupt now may read whole
 * later (a read through a mount that is being replaced), and the restore
 * loop would then reconnect from it.
 *
 * 日本語
 * 「レコードなし」と「読めなかった」を区別する検索結果: 切断ガードは、忘れられたと確認できた接続しか
 * 止めてはならず、読めないファイルはレコード不在ではない（復元ループが再接続してしまう）。新しいバージョンの
 * ファイル（そのバージョンが再接続しうる）も、破損ファイル（`ECORRUPT`）も同様: 今は破損に見えても
 * 後で完全に読める（差し替え中のマウント越しの読み取りなど）場合があり、そうなると復元ループが
 * そこから再接続するため。
 *
 * 【補足】`kind` を判別子にした判別共用体（discriminated union）。`switch (lookup.kind)` で分岐すると
 * TypeScript が各分岐で利用可能なプロパティを絞り込む。Java の sealed interface + record に近い。
 * 利用元: routes/agent-host-connection.ts の切断（DELETE hosts/connect）処理。
 */
export type AgentHostConnectionLookup =
  | { kind: 'found'; record: AgentHostConnectionRecord }
  | { kind: 'absent' }
  | { kind: 'unreadable'; error: Error };

export async function findAgentHostConnectionChecked(
  target: ConnectionKey,
): Promise<AgentHostConnectionLookup> {
  let connections: AgentHostConnectionRecord[];
  try {
    connections = await readAgentHostConnectionsStrict();
  } catch (error) {
    return {
      kind: 'unreadable',
      error: error instanceof Error ? error : new Error(String(error)),
    };
  }
  const record = connections.find((entry) => sameConnection(entry, target));
  return record ? { kind: 'found', record } : { kind: 'absent' };
}

// 【補足】コーディネーター停止時などの再接続間隔（30 秒）。
const RESTORE_RETRY_MS = 30_000;
/** How often a restored connection checks that it is still up. （復元済み接続が稼働中かを確認する間隔） */
const RESTORE_WATCH_MS = 5_000;

export interface AgentHostRestoreRuntime {
  bridge: AcpSessionBridge;
  workspaceCwd: string;
  generationGuard?: WorkspaceGenerationGuard;
}

export interface AgentHostRestoreOptions {
  /**
   * The trusted, active runtime serving `workspaceCwd` right now, or
   * undefined (not registered, not trusted, or between generations).
   *
   * 日本語
   * 現時点で `workspaceCwd` を提供している、信頼済みかつ稼働中のランタイム。無ければ undefined
   * （未登録、未信頼、または世代の切り替え中）。
   * 【補足】server.ts では workspaceRegistry から引き、信頼（trust）判定を通ったものだけ返している。
   */
  runtimeFor(workspaceCwd: string): AgentHostRestoreRuntime | undefined;
  /** Stops every restore loop. （すべての復元ループを停止する中断シグナル） */
  signal?: AbortSignal;
  retryMs?: number;
  watchMs?: number;
}

// 【補足】中断可能なスリープ。`ref: false` によりこのタイマーだけではプロセスを生かし続けない
// （Node.js のイベントループが他に仕事が無ければ終了できる）。中断（AbortSignal）時の reject は握りつぶす。
function pause(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return delay(ms, undefined, { ref: false, signal }).catch(() => undefined);
}

/**
 * Keeps every saved connection up, for every workspace this daemon serves,
 * in the background. Each record waits until its workspace has a trusted
 * active runtime (a workspace registered or trusted later is picked up on
 * the next check, every 5 s), connects, and connects again when that
 * runtime is replaced or the connection stops. A coordinator that is down is
 * retried every 30 s. A record whose credential is gone (revoked) is pruned; a
 * record that was removed (`DELETE hosts/connect`) is let go. Never throws.
 *
 * 日本語
 * このデーモンが提供する全ワークスペースについて、保存済みの全接続をバックグラウンドで維持する。
 * 各レコードは、そのワークスペースに信頼済みの稼働中ランタイムができるまで待ち（後から登録・信頼された
 * ワークスペースも 5 秒ごとの次の確認で拾われる）、接続し、ランタイムが置き換わったり接続が止まったり
 * したら再接続する。停止中のコーディネーターには 30 秒ごとに再試行する。認証情報が消えた（失効した）
 * レコードは削除し、（`DELETE hosts/connect` で）削除されたレコードは手放す。例外は投げない。
 *
 * 【補足】構造:
 * - keep(record): 1 レコードを監視する無限ループ（while）。毎回ファイルを読み直してレコードの存在を確認し、
 *   ランタイム有無 → 認証情報の有無 → 接続開始 → 稼働監視、の順に進む。
 * - supervise(record): 同じレコードに keep が二重起動しないよう supervised Set で管理する。
 * - 末尾の即時実行 async 関数（IIFE）: watchMs ごとにファイルを読み直し、起動後に追加されたレコードも監視対象にする。
 * `void` は Promise を意図的に待たない（fire-and-forget）ことを示す。
 */
export async function restoreAgentHostConnections(
  options: AgentHostRestoreOptions,
): Promise<void> {
  const {
    hasAgentHostCredential,
    isAgentHostConnectionRunning,
    startAgentHostConnection,
  } = await import('./agent-host-client.js');
  const retryMs = options.retryMs ?? RESTORE_RETRY_MS;
  const watchMs = options.watchMs ?? RESTORE_WATCH_MS;
  const { signal } = options;
  const keep = async (saved: AgentHostConnectionRecord) => {
    while (!signal?.aborted) {
      const record = await findAgentHostConnection(saved);
      if (!record || signal?.aborted) return;
      const runtime = options.runtimeFor(record.workspaceCwd);
      if (runtime && !runtime.generationGuard?.closed) {
        const credential = await hasAgentHostCredential(record);
        if (signal?.aborted) return;
        if (credential === undefined) {
          // Unreadable is not revoked: keep the record and try again later.
          // 読めないことは失効ではない: レコードは残して後で再試行する。
          // 【補足】hasAgentHostCredential は true / false / undefined（読み取り不能）の 3 値を返す。
          writeStderrLine(
            `qwen serve: could not read the Agent Host credential for ${record.serverUrl}; retrying.`,
          );
          await pause(retryMs, signal);
          continue;
        }
        if (!credential) {
          await removeAgentHostConnection(record).catch(() => undefined);
          writeStderrLine(
            `qwen serve: dropped the saved Agent Host connection to ${record.serverUrl} (no credential).`,
          );
          return;
        }
        try {
          await startAgentHostConnection({
            ...record,
            bridge: runtime.bridge,
            workspaceCwd: runtime.workspaceCwd,
            ...(runtime.generationGuard
              ? { generationGuard: runtime.generationGuard }
              : {}),
          });
          if (signal?.aborted) return;
          // Up. Watch it: a replaced runtime (trust change, re-registration)
          // closes this generation, and the connection stops with it.
          // 接続できた。監視する: ランタイムが置き換わる（信頼の変更、再登録）とこの世代が閉じられ、
          // 接続もそれと一緒に止まる。
          while (
            !signal?.aborted &&
            !runtime.generationGuard?.closed &&
            isAgentHostConnectionRunning(record)
          ) {
            await pause(watchMs, signal);
          }
        } catch (error) {
          writeStderrLine(
            `qwen serve: could not reconnect to ${record.serverUrl}; retrying: ${error instanceof Error ? error.message : String(error)}`,
          );
          await pause(retryMs, signal);
          continue;
        }
      }
      // No usable runtime yet, or the connection just stopped: look again
      // soon, never in a tight loop.
      // まだ使えるランタイムが無い、または接続が止まったところ: 少し後に再確認する。決して CPU を
      // 使い切る密なループ（busy loop）にはしない。
      await pause(watchMs, signal);
    }
  };
  // One loop per saved connection. The file is read again every watch tick,
  // so a record saved after boot (`qwen agents join` against this running
  // daemon) is supervised too, instead of only on the next restart.
  // 保存済み接続ごとにループを 1 つ。ファイルは監視ティックごとに読み直されるので、起動後に保存された
  // レコード（稼働中のこのデーモンに対する `qwen agents join`）も、次回の再起動を待たずに監視される。
  const supervised = new Set<string>();
  const supervise = (record: AgentHostConnectionRecord) => {
    const key = `${record.serverUrl}\0${record.workspaceId}\0${record.workspaceCwd}`;
    if (supervised.has(key)) return;
    supervised.add(key);
    void keep(record)
      .catch((error: unknown) =>
        writeStderrLine(
          `qwen serve: stopped restoring the Agent Host connection to ${record.serverUrl}: ${error instanceof Error ? error.message : String(error)}`,
        ),
      )
      .finally(() => supervised.delete(key));
  };
  for (const record of await readAgentHostConnections()) supervise(record);
  void (async () => {
    while (!signal?.aborted) {
      await pause(watchMs, signal);
      if (signal?.aborted) return;
      const records = await readAgentHostConnections().catch(
        (): AgentHostConnectionRecord[] => [],
      );
      for (const record of records) supervise(record);
    }
  })();
}
