// 【補足】このファイルの役割: チャネルサービスの PID ファイル（~/.qwen/channels/service.pid）の読み書き。
// 「どのプロセスがチャネルサービスを動かしているか」を記録し、二重起動の防止と停止（シグナル送信）に使う。
// - 書き手: `qwen channel start`（start.ts、owner='channel'）と `qwen serve`（serve/run-qwen-serve.ts、owner='serve'）。
// - 読み手: start.ts / stop.ts / status.ts / run-qwen-serve.ts の readServiceInfo()。
// - 安全性の要点:
//   1. 全操作を pidfile-lock.ts のプロセス間ロックで直列化する。
//   2. PID 再利用対策として procStart（プロセス開始時刻トークン）を記録し、同じ PID でも別プロセスなら無視する。
//   3. ~/.qwen が複数マシン・コンテナ（PID 名前空間）で共有される場合に備え、boot ID と pidNs で
//      「自分の側で書かれた記録か」を判定し、判定できない記録は勝手に消さない。
import {
  existsSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  unlinkSync,
  openSync,
  closeSync,
  constants,
  ftruncateSync,
  writeSync,
} from 'node:fs';
import * as path from 'node:path';
import {
  isSameProcess,
  readLocalBootId,
  readPidNamespaceId,
  readProcStartToken,
  Storage,
} from '@qwen-code/qwen-code-core';
import { withChannelPidfileLock } from './pidfile-lock.js';

export interface ServiceInfoWorker {
  workspaceId?: string;
  workspaceCwd?: string;
  channels: string[];
  workerPid?: number;
}

// 【補足】PID ファイルに JSON で保存される内容。owner は書き手の種類:
// 'channel' = `qwen channel start` の単独プロセス、'serve' = `qwen serve` がチャネルワーカーを子プロセスで管理する形態。
export interface ServiceInfo {
  owner: 'channel' | 'serve';
  pid: number;
  /** Start-time token guarding against PID reuse; absent in legacy files. */
  // PID の再利用を見分ける開始時刻のトークン。
  // 旧形式のファイルにはない。
  procStart?: string | null;
  /**
   * PID-namespace inode of the writer. One `~/.qwen` can be shared across
   * namespaces and machines, where a PID number resolves to a different
   * process, so a reader needs this to recognise a record that is not its
   * own; absent in legacy files.
   */
  // 書き込み元の PID 名前空間の inode。
  // 1つの ~/.qwen を複数の名前空間やマシンで共有でき、同じ番号が別のプロセスを指すことがあるため、読み手が自身の記録でないことを判断するのに使う。
  // 旧形式のファイルにはない。
  pidNs?: number | null;
  startedAt: string;
  channels: string[];
  servePid?: number;
  workerPid?: number;
  /**
   * Per-workspace channel workers for a multi-workspace `qwen serve`. Additive
   * to the single-worker `channels` / `workerPid` fields, which stay populated
   * (union of channels; primary worker pid) for older readers.
   */
  // 複数ワークスペースを持つ qwen serve のワークスペース別チャネルワーカー。
  // 旧版の読み手のために、単一ワーカー用の channels に全チャネルの和集合、workerPid に主ワーカーの PID を残し、これらに追加する。
  workers?: ServiceInfoWorker[];
}

export function pidFilePath(): string {
  return path.join(Storage.getGlobalQwenDir(), 'channels', 'service.pid');
}

// 【補足】正の安全な整数（2^53 未満）だけを PID として認める型ガード。
function isValidPid(pid: unknown): pid is number {
  return typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0;
}

// 【補足】JSON.parse の結果（unknown）を検証して ServiceInfo にする。不正なら null。
// owner が無い旧形式は 'channel' とみなす。Partial<T> は T の全プロパティを省略可能にした型。
// 任意項目は「存在するときだけ」結果に含め、元のファイルにない undefined キーを増やさない。
function parseServiceInfo(value: unknown): ServiceInfo | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }

  const info = value as Partial<ServiceInfo>;
  const owner = info.owner ?? 'channel';
  if (owner !== 'channel' && owner !== 'serve') return null;
  if (
    !isValidPid(info.pid) ||
    typeof info.startedAt !== 'string' ||
    Number.isNaN(Date.parse(info.startedAt)) ||
    !Array.isArray(info.channels) ||
    !info.channels.every((channel) => typeof channel === 'string')
  ) {
    return null;
  }
  if (info.servePid !== undefined && !isValidPid(info.servePid)) return null;
  if (info.workerPid !== undefined && !isValidPid(info.workerPid)) return null;
  if (
    info.procStart !== undefined &&
    info.procStart !== null &&
    typeof info.procStart !== 'string'
  ) {
    return null;
  }
  if (
    info.pidNs !== undefined &&
    info.pidNs !== null &&
    typeof info.pidNs !== 'number'
  ) {
    return null;
  }

  const workers = parseServiceInfoWorkers(info.workers);
  if (workers === null) return null;

  return {
    owner,
    pid: info.pid,
    ...(info.procStart !== undefined ? { procStart: info.procStart } : {}),
    ...(info.pidNs !== undefined ? { pidNs: info.pidNs } : {}),
    startedAt: info.startedAt,
    channels: info.channels,
    ...(info.servePid !== undefined ? { servePid: info.servePid } : {}),
    ...(info.workerPid !== undefined ? { workerPid: info.workerPid } : {}),
    ...(workers !== undefined ? { workers } : {}),
  };
}

/**
 * Validate the additive `workers[]` list. Returns `undefined` when absent,
 * `null` when malformed (rejects the whole pidfile), or the parsed list.
 */
// 追加フィールド workers[] の一覧を検証する。
// 項目がなければ undefined、形式が不正なら null として PID ファイル全体を拒否し、正常なら解析済みの一覧を返す。
function parseServiceInfoWorkers(
  value: unknown,
): ServiceInfoWorker[] | null | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) return null;
  const workers: ServiceInfoWorker[] = [];
  for (const raw of value) {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      return null;
    }
    const worker = raw as Partial<ServiceInfoWorker>;
    if (
      !Array.isArray(worker.channels) ||
      !worker.channels.every((channel) => typeof channel === 'string')
    ) {
      return null;
    }
    if (
      worker.workspaceId !== undefined &&
      typeof worker.workspaceId !== 'string'
    ) {
      return null;
    }
    if (
      worker.workspaceCwd !== undefined &&
      typeof worker.workspaceCwd !== 'string'
    ) {
      return null;
    }
    if (worker.workerPid !== undefined && !isValidPid(worker.workerPid)) {
      return null;
    }
    workers.push({
      channels: worker.channels,
      ...(worker.workspaceId !== undefined
        ? { workspaceId: worker.workspaceId }
        : {}),
      ...(worker.workspaceCwd !== undefined
        ? { workspaceCwd: worker.workspaceCwd }
        : {}),
      ...(worker.workerPid !== undefined
        ? { workerPid: worker.workerPid }
        : {}),
    });
  }
  return workers;
}

// 【補足】削除を試み、成功なら true。既に無い等の失敗は false で握りつぶす。
function unlinkPidFile(filePath: string): boolean {
  try {
    unlinkSync(filePath);
    return true;
  } catch {
    return false;
  }
}

/** The boot-id prefix of a `<boot_id>:<starttime>` token, or null. */
// <boot_id>:<starttime> 形式のトークンの起動 ID 部分。
// なければ null。
function bootIdOf(procStart: string | null | undefined): string | null {
  // 【補足】== null（二重イコール）は null と undefined の両方に一致する JS の慣用句。
  if (procStart == null) return null;
  const separator = procStart.indexOf(':');
  return separator === -1 ? null : procStart.slice(0, separator);
}

/**
 * True when this machine and PID namespace could have written `info`. A record
 * from another boot or namespace describes PIDs that resolve to different
 * processes here, so whatever a local probe says about that number proves
 * nothing about the writer; an identity this side cannot read is likewise no
 * evidence, and a legacy record carries none at all.
 */
// このマシンと PID 名前空間が info を書き得た場合に true。
// 別の起動、別のマシン、別の PID 名前空間の記録では、同じ番号がここで違うプロセスを指すため、ローカルでの確認は書き手の状態を示さない。
// こちらから識別情報を読めない場合も判断できず、旧形式の記録には識別情報自体がない。
export function isLocalIdentity(info: {
  procStart?: string | null;
  pidNs?: number | null;
}): boolean {
  // 【補足】判定順: (1) 記録に pidNs があり自分の名前空間と違えば別環境。
  // (2) procStart の boot ID が自分の boot ID と違えば別の起動（再起動前）か別マシン。
  // boot ID を持たない記録（旧形式や Linux 以外）は「ローカル」として扱う。
  if (info.pidNs !== undefined && info.pidNs !== readPidNamespaceId()) {
    return false;
  }
  const recordBootId = bootIdOf(info.procStart);
  return recordBootId === null || recordBootId === readLocalBootId();
}

/**
 * True when `info` is the serve reservation `servePid` made from this side.
 * Another boot, machine, or PID namespace sharing this home can hold the same
 * PID number, so the number alone does not authorize replacing or deleting the
 * record. The recorded token is deliberately not compared: the update path
 * carries a reservation's token forward, and a legacy record has none.
 */
// info がこの側の servePid が作った serve の予約なら true。
// 同じホームを共有する別の起動、マシン、PID 名前空間で同じ番号を使えるため、番号だけで記録の置換や削除を許可しない。
// 更新時には予約のトークンを引き継ぎ、旧形式にはトークンがないので、記録されたトークンとの比較は意図的に行わない。
function isOwnServeReservation(
  info: ServiceInfo | null,
  servePid: number,
): info is ServiceInfo {
  return (
    info !== null &&
    info.owner === 'serve' &&
    info.pid === servePid &&
    info.servePid === servePid &&
    isLocalIdentity(info)
  );
}

/**
 * Serialize all pidfile readers and writers. `proper-lockfile` uses an atomic
 * lock directory and recovers abandoned locks after their acquisition is stale.
 */
// PID ファイルのすべての読み書きを直列化する。
// proper-lockfile は不可分に作成するロックディレクトリを使い、取得から時間が経過して古くなった放置ロックを回収する。
function withPidFileLock<T>(operation: (filePath: string) => T): T {
  const filePath = pidFilePath();
  return withChannelPidfileLock(filePath, () => operation(filePath));
}

/**
 * Read the PID file and return service info if the process is still alive.
 * Returns null if no file, invalid file, stale (dead process), or a record
 * another boot, machine, or PID namespace wrote.
 * Automatically cleans up stale PID files.
 */
// PID ファイルを読み、プロセスが生きていればサービスの情報を返す。
// ファイルなし、不正、終了済み、別の起動・マシン・PID 名前空間が書いた記録なら null。
// 古い PID ファイルは自動で片付ける。
export function readServiceInfo(): ServiceInfo | null {
  const filePath = pidFilePath();
  // Taking the lock creates the channels directory, so it costs write access
  // a diagnostic read must not require: skip it when there is nothing to
  // read, and degrade when it cannot be taken (a read-only or shared home).
  // ロックを取ると channels ディレクトリを作成し、診断目的の読み取りにも書き込み権限が必要になってしまう。
  // 読むものがなければ省略し、読み取り専用や共有ホームなどでロックを取得できなければ可能な範囲で読む。
  if (!existsSync(filePath)) return null;
  try {
    return withChannelPidfileLock(filePath, () =>
      readServiceInfoRecord(filePath, true),
    );
  } catch {
    // The unlocked fallback never sweeps: unlinking without the lock would
    // race a concurrent writer on the paths the lock serializes.
    // ロックなしの代替経路ではファイルを削除しない。
    // ロックが本来直列化するパスで、並行して書き込む側と競合するため。
    return readServiceInfoRecord(filePath, false);
  }
}

// 【補足】実際の読み取りと判定。sweep=true（ロック取得済み）のときだけ不要な記録を削除する。
// 戻り値が非 null になるのは「ローカルで書かれ、そのプロセスが今も同一プロセスとして生存している」場合のみ。
function readServiceInfoRecord(
  filePath: string,
  sweep: boolean,
): ServiceInfo | null {
  if (!existsSync(filePath)) return null;

  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf-8');
  } catch {
    // An unreadable file is not a corrupt one: its bytes were never seen,
    // so leave the record for a side that can read it.
    // 読めないファイルを破損扱いしない。
    // 中身を確認できていないので、読める側のために記録を残す。
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Corrupt file — clean up while holding the shared pidfile lock.
    // 破損ファイルは共通の PID ファイルロックを保持した状態で片付ける。
    if (sweep) unlinkPidFile(filePath);
    return null;
  }

  const info = parseServiceInfo(parsed);
  if (!info) {
    // Invalid file — clean up before treating it as a running service.
    // 無効なファイルは実行中のサービスとして扱う前に片付ける。
    if (sweep) unlinkPidFile(filePath);
    return null;
  }

  if (!isLocalIdentity(info)) {
    // Another boot, machine, or PID namespace wrote this record: a local
    // probe of its PID proves nothing about the writer — the number can be
    // free here and alive there, or alive here and owned by an unrelated
    // process. Leave it for a reader on its own side.
    // この記録は別の起動、マシン、PID 名前空間が書いたもので、ローカルの PID 確認から書き手の状態は分からない。
    // こちらで未使用の番号でも向こうでは稼働していたり、こちらでは無関係のプロセスが使っていたりする。
    // 書き手側の読者のために残す。
    return null;
  }

  if (!isSameProcess(info.pid, info.procStart)) {
    // Stale PID or recycled PID — clean up without signalling its new owner.
    // 終了した PID や再利用された PID の記録は片付け、新しい所有者へはシグナルを送らない。
    if (sweep) unlinkPidFile(filePath);
    return null;
  }

  return info;
}

// 【補足】flag 'wx' は「ファイルが既に存在したら EEXIST で失敗する」排他的作成（O_CREAT|O_EXCL 相当）。
// 'w' は上書き。二重起動防止は 'wx' の失敗で検出する。
function writeInfo(info: ServiceInfo, flag: 'w' | 'wx' = 'w'): void {
  const filePath = pidFilePath();
  const dir = path.dirname(filePath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }

  writeFileSync(filePath, JSON.stringify(info, null, 2), {
    encoding: 'utf-8',
    flag,
  });
}

function fileExistsError(message: string): NodeJS.ErrnoException {
  const err = new Error(message) as NodeJS.ErrnoException;
  err.code = 'EEXIST';
  return err;
}

/**
 * Exclusive creates meet a record the caller's own earlier read did not: seconds
 * of startup pass between the two, so a record that was live then can be dead
 * now. Re-run the read path's sweep decision under the lock this call already
 * holds, once — only a live record, or one this side can never verify, blocks
 * the write. The latter was written before a reboot, or by another machine or
 * PID namespace sharing this home; it is kept on purpose, no retry clears it,
 * so name the file instead of letting callers report a concurrent startup.
 */
// 排他的な作成時に、呼び出し元の前の読み取りで確認できなかった記録に出会う場合がある。
// その間の数秒で以前は生きていたプロセスも終了し得るため、取得済みのロック下で読み取り経路と同じ削除判定を一度だけやり直す。
// 書き込みを妨げるのは生存する記録か、この側では検証できない記録だけ。
// 後者は再起動前や同じホームを共有する他のマシン・PID 名前空間の記録で、意図して残し再試行では消さない。
// 並行起動と誤報しないよう、ファイル名を示す。
// 【補足】既存ファイルがあった場合の分岐:
// 1. 読めない/JSON が壊れている → 元の EEXIST をそのまま投げる。
// 2. 自分の側で検証できない記録 → code 'channel_service_conflict' のエラー（手動削除を案内）。
// 3. 生存中の自分側の記録 → EEXIST に channelServiceHolder（保持者情報）を付けて投げる。
// 4. 終了済み・無効なローカル記録 → 削除して 1 回だけ再作成。
function writeInfoExclusive(info: ServiceInfo): void {
  const filePath = pidFilePath();
  try {
    writeInfo(info, 'wx');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;

    let existing: ServiceInfo | null = null;
    try {
      existing = parseServiceInfo(JSON.parse(readFileSync(filePath, 'utf-8')));
    } catch {
      throw err;
    }

    if (existing && !isLocalIdentity(existing)) {
      // The code serve's channel routes already answer with a 409 carrying this
      // message; an unmapped one would be replaced by a generic failure.
      // serve のチャネル系ルートは、このコードに対してすでにこのメッセージ付きの 409 を返すようになっている。
      // 対応付けのないコードにすると、汎用的な失敗レスポンスに置き換えられてしまう。
      const conflict = new Error(
        `Channel service pidfile ${filePath} holds a record this machine cannot verify, written before a reboot or by another machine or PID namespace sharing this home. Confirm no channel service is running, then delete that file to start again.`,
      ) as NodeJS.ErrnoException;
      conflict.code = 'channel_service_conflict';
      throw conflict;
    }

    if (existing && isSameProcess(existing.pid, existing.procStart)) {
      // A live record this side wrote: a genuine concurrent startup. Carry the
      // holder out of the locked check so a caller retrying the exclusive
      // create can distinguish a real holder from the transient starting race.
      // この側が書いた稼働中の記録なら、本当に同時起動している。
      // ロック下で確認した保持者を外へ返し、排他的作成をやり直す側が、実際に保持者がいる場合と起動時の一時的な競合を区別できるようにする。
      throw Object.assign(err as NodeJS.ErrnoException, {
        channelServiceHolder: existing,
      });
    }

    // A dead or invalid local record is transient: sweep it and retry the
    // exclusive create once, still under the lock this call already holds.
    // ローカルで終了済みか無効になった記録は一時的なもの。
    // すでに取得したロックのまま片付け、排他的な作成を一度だけ再試行する。
    unlinkPidFile(filePath);
    writeInfo(info, 'wx');
  }
}

// 【補足】PID ファイルに書く開始時刻トークンを読む。Linux では読めないまま書くと別プロセスに
// なりすまされ得る（PID 再利用を見分けられない）ため、1 回再試行してもダメなら例外にする。
// Linux 以外ではトークンが取れなくても null のまま許容する。
export function readPidfileProcessToken(pid: number): string | null {
  let procStart = readProcStartToken(pid);
  if (process.platform !== 'linux' || procStart !== null) return procStart;

  // Linux token reads can fail transiently under file-descriptor pressure.
  // Linux ではファイル記述子が逼迫するとトークンを一時的に読めないことがある。
  procStart = readProcStartToken(pid);
  if (procStart !== null) return procStart;

  throw new Error(
    `Unable to read the process start token for PID ${pid}; refusing to write an impersonable Channel pidfile.`,
  );
}

export function readPidfileNamespaceId(): number | null {
  let pidNs = readPidNamespaceId();
  if (process.platform !== 'linux' || pidNs !== null) return pidNs;

  // Retried and refused exactly like the token above: `isLocalIdentity` never
  // resolves a namespace-less Linux record, so writing one leaves litter no
  // reader can sweep and not even its own writer can remove.
  // 先のトークンと同様に再試行し、それでも読めなければ拒否する。
  // isLocalIdentity は Linux の名前空間のない記録を識別できないため、書き込んでもどの読者も回収できず、書き手自身も削除できない記録が残ってしまう。
  pidNs = readPidNamespaceId();
  if (pidNs !== null) return pidNs;

  throw new Error(
    'Unable to read the PID namespace id; refusing to write an unreclaimable Channel pidfile.',
  );
}

/** Write PID file with current standalone channel process info. */
// 現在の独立したチャネルプロセスの情報を PID ファイルに書き込む。
export function writeServiceInfo(channels: string[]): void {
  const info: ServiceInfo = {
    owner: 'channel',
    pid: process.pid,
    procStart: readPidfileProcessToken(process.pid),
    pidNs: readPidfileNamespaceId(),
    startedAt: new Date().toISOString(),
    channels,
  };

  withPidFileLock(() => writeInfoExclusive(info));
}

// 【補足】`qwen serve`（serve/run-qwen-serve.ts）が、起動時に reserveServeServiceInfo() で作った予約を
// ワーカー起動後の情報（workerPid / workers 等）で更新する。手順:
// 1. O_NOFOLLOW（シンボリックリンクを辿らない）で開く。ファイルが無ければ新規に排他的作成して終了。
// 2. 中身が自分の serve 予約（isOwnServeReservation）でなければ EEXIST エラー（他者の記録は上書きしない）。
// 3. startedAt と procStart は予約時の値を引き継ぎ、同じファイル記述子で切り詰めて書き直す。
// 引数の { channels, servePid = process.pid, ... } は分割代入とデフォルト値（Java にない書き方）。
export function writeServeServiceInfo({
  channels,
  servePid = process.pid,
  workerPid,
  workers,
}: {
  channels: string[];
  servePid?: number;
  workerPid?: number;
  workers?: ServiceInfoWorker[];
}): void {
  const buildInfo = (
    startedAt: string,
    procStart: string | null,
  ): ServiceInfo => ({
    owner: 'serve',
    pid: servePid,
    procStart,
    pidNs: readPidfileNamespaceId(),
    startedAt,
    channels,
    servePid,
    ...(workerPid !== undefined ? { workerPid } : {}),
    ...(workers !== undefined ? { workers } : {}),
  });

  withPidFileLock((filePath) => {
    let fd: number;
    try {
      fd = openSync(filePath, constants.O_RDWR | constants.O_NOFOLLOW);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        writeInfo(
          buildInfo(
            new Date().toISOString(),
            readPidfileProcessToken(servePid),
          ),
          'wx',
        );
        return;
      }
      throw err;
    }

    try {
      let existing: ServiceInfo | null = null;
      try {
        existing = parseServiceInfo(JSON.parse(readFileSync(fd, 'utf-8')));
      } catch {
        // Treat corrupt data as owned by another process. This updater must only
        // replace the serve reservation it created earlier in startup.
        // 破損したデータは他プロセスの所有として扱う。
        // この更新処理が置き換えてよいのは、自身が起動時に作った serve の予約だけ。
      }
      if (!isOwnServeReservation(existing, servePid)) {
        throw fileExistsError(
          'Channel service pidfile is owned by another process.',
        );
      }
      const info = buildInfo(
        existing.startedAt,
        existing.procStart ?? readPidfileProcessToken(servePid),
      );
      ftruncateSync(fd, 0);
      writeSync(fd, JSON.stringify(info, null, 2), 0, 'utf-8');
    } finally {
      closeSync(fd);
    }
  });
}

// 【補足】`qwen serve` の起動初期に PID ファイルを排他的に作成して「予約」する（二重起動防止）。
// まだワーカー情報は無く、後で writeServeServiceInfo() が埋める。
export function reserveServeServiceInfo({
  channels,
  servePid = process.pid,
}: {
  channels: string[];
  servePid?: number;
}): void {
  const info: ServiceInfo = {
    owner: 'serve',
    pid: servePid,
    procStart: readPidfileProcessToken(servePid),
    pidNs: readPidfileNamespaceId(),
    startedAt: new Date().toISOString(),
    channels,
    servePid,
  };

  withPidFileLock(() => writeInfoExclusive(info));
}

/** Delete the PID file. */
// PID ファイルを削除する。
// 【補足】expected を渡すと、現在のファイルが owner・pid・procStart・startedAt すべて一致する場合だけ削除する
// （別プロセスが書き直した後の記録を誤って消さないため）。省略時は無条件に削除。
// start.ts の終了処理や stop.ts、run-qwen-serve.ts から呼ばれる。
export function removeServiceInfo(expected?: ServiceInfo): void {
  try {
    withPidFileLock((filePath) => {
      if (!expected) {
        if (existsSync(filePath)) unlinkPidFile(filePath);
        return;
      }

      try {
        const current = parseServiceInfo(
          JSON.parse(readFileSync(filePath, 'utf-8')),
        );
        if (
          current?.owner === expected.owner &&
          current.pid === expected.pid &&
          current.procStart === expected.procStart &&
          current.startedAt === expected.startedAt
        ) {
          unlinkPidFile(filePath);
        }
      } catch {
        // The original service already removed its pidfile.
        // 元のサービスがすでに自身の PID ファイルを削除している。
      }
    });
  } catch {
    // Fire-and-forget cleanup must not abort its caller's exit path; a record
    // left behind is swept on the next read that can take the lock.
    // 結果を待たない（fire-and-forget）後始末なので、失敗しても呼び出し元の終了処理を中断させてはならない。
    // 残った記録は、次にロックを取得できた読み取りで回収する。
  }
}

// 【補足】`qwen serve` の終了時に、自分（servePid）の serve 予約である場合だけ PID ファイルを削除する。
// 削除できたら true。ロック取得失敗などあらゆる失敗は false。
export function removeServeServiceInfo(
  servePid: number = process.pid,
): boolean {
  try {
    return withPidFileLock((filePath) => {
      if (!existsSync(filePath)) return false;

      let parsed: unknown;
      try {
        parsed = JSON.parse(readFileSync(filePath, 'utf-8'));
      } catch {
        return false;
      }

      if (!isOwnServeReservation(parseServiceInfo(parsed), servePid)) {
        return false;
      }

      return unlinkPidFile(filePath);
    });
  } catch {
    return false;
  }
}

// 【補足】signalService() の結果。stop.ts がこの値で「停止待ち」「記録削除」「権限エラー表示」を分岐する。
export type SignalServiceOutcome = 'sent' | 'refused' | 'not-permitted';

/**
 * Send a signal to the running service.
 * Returns 'sent' if the signal was delivered, 'not-permitted' if the OS
 * refused it for lack of permission (a live process owned by another user),
 * or 'refused' if the process is gone or its recorded start token could not
 * be confirmed.
 */
// 稼働中のサービスへシグナルを送る。
// 送信できれば sent、他の利用者が所有するプロセスなどで OS が権限不足として拒否すれば not-permitted、終了済みか記録上の開始トークンを確認できなければ refused。
export function signalService(
  pid: number,
  signal: NodeJS.Signals = 'SIGTERM',
  procStart?: string | null,
): SignalServiceOutcome {
  if (!isValidPid(pid)) {
    return 'refused';
  }

  if (procStart != null) {
    // An unreadable token and a recycled PID both compare unequal, and the
    // caller treats a refusal as licence to drop the record: retry once, as
    // the write path does, before concluding the PID belongs to someone else.
    // トークンを読めなかった場合も PID が再利用された場合も比較は不一致になる。
    // 呼び出し元は拒否を記録削除の根拠にするため、他者の PID と決める前に書き込み経路と同様に一度読み直す。
    const current = readProcStartToken(pid) ?? readProcStartToken(pid);
    if (current !== procStart) return 'refused';
  }

  // 【補足】process.kill() は名前に反して「シグナルを送る」API（既定の SIGTERM は終了要求）。
  // 権限不足は EPERM、プロセスが存在しない場合は ESRCH の例外になる。
  try {
    process.kill(pid, signal);
    return 'sent';
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
      ? 'not-permitted'
      : 'refused';
  }
}

/**
 * Wait for a process to exit, polling at intervals.
 * Returns true if process exited, false if timeout.
 */
// 定期的に状態を確認しながらプロセスの終了を待つ。
// 終了すれば true、時間切れなら false。
export async function waitForExit(
  pid: number,
  timeoutMs: number = 5000,
  pollMs: number = 200,
  procStart?: string | null,
): Promise<boolean> {
  // 【補足】pollMs ごとに生存確認し、setTimeout を Promise で包んだ非同期スリープで待つ
  // （イベントループは止めない。pidfile-lock.ts の同期スリープとの違いに注意）。
  // procStart を渡すと、PID が別プロセスに再利用された場合も「元のプロセスは終了した」と判定できる。
  const isOriginalProcessAlive = () => isSameProcess(pid, procStart);
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (!isOriginalProcessAlive()) return true;
    await new Promise((r) => setTimeout(r, pollMs));
  }
  return !isOriginalProcessAlive();
}
