/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync, spawnSync } from 'node:child_process';
import {
  type Dirent,
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import type { UnprovenSweepReport } from '../runtime/managed-quarantine-report.js';

// 【補足】このファイルの役割: Managed Runtime のセッションワーカー（ツール実行用の子プロセス）が起動した
// Shell のプロセスグループ（pgid）を「台帳（ledger）ファイル」に記録し、ワーカーや親（Managed child）が
// クラッシュしても後から孤児プロセスグループを特定・終了（sweep）できるようにする仕組み。
// 主な構成要素:
//   - ManagedRuntimeLedger クラス: ワーカー側で台帳を書き込み・剪定（prune）・終了時スイープを行う
//   - 起動時スイープ関数群（後半）: ホスト側が残された台帳ファイルを読み、生き残ったグループを終了させる
//   - ps コマンドの出力（プロセス表）を使った「同一性判定」: PID 再利用（recycle）で無関係なプロセスを
//     誤って kill しないよう、プロセスの経過時間と記録時刻を比較する
// 主な利用元: packages/cli/src/serve/managed-runtime-session-worker.ts、managed-runtime-tool-executor.ts、
// managed-runtime-attestation-worker.ts、managed-context-worker.ts、managed-runtime-ssh-worker.ts、
// managed-shell-publisher.ts（processGroupLiveness のみ）。
// 設計の大原則は「証明できないものは kill しない・消さない（unknown は保留＝held）」。

const debugLogger = createDebugLogger('MANAGED_RUNTIME_LEDGER');

/**
 * The launch-environment variable that names a session Runtime worker's
 * ledger file. The host sets it per worker incarnation; the worker keeps its
 * own record and every Shell process group it starts in the file, so a crash
 * of the worker, of the Managed child, or of both leaves the groups
 * attributable without relying on either again.
 *
 * 日本語
 * セッション Runtime ワーカーの台帳ファイルのパスを指定する起動時環境変数。
 * ホストはワーカーの起動（incarnation）ごとにこれを設定し、ワーカーは自分自身の記録と、
 * 自分が起動したすべての Shell プロセスグループをそのファイルに書き込む。
 * これにより、ワーカー・Managed child のどちらか、あるいは両方がクラッシュしても、
 * どちらにも再び頼ることなく、残ったプロセスグループの帰属（誰が起動したか）を判別できる。
 */
export const MANAGED_RUNTIME_LEDGER_ENV = 'QWEN_MANAGED_RUNTIME_LEDGER';

const LEDGER_FILE_VERSION = 1;
/** How long a settled cancel may wait for its Shell's process group. （キャンセル確定後、その Shell のプロセスグループの終了を待てる最大時間） */
export const GROUP_EXIT_EVIDENCE_TIMEOUT_MS = 10_000;
/** How long one sweep waits for a signalled group to die. （1 回のスイープで、シグナルを送ったグループの終了を待つ時間） */
const SWEEP_PROOF_TIMEOUT_MS = 5_000;
/** The worker closes with at most this much extra time for its own sweep. （ワーカーは終了時、自身のスイープのために最大でこの時間だけ余分に待つ） */
export const CLOSE_SWEEP_TIMEOUT_MS = 5_000;
/** The worker's prune cadence, and the interval a failed sweep's reaper starts retrying at before backing off to its cap. （ワーカーの剪定周期。また、失敗したスイープの回収処理（reaper）が上限までバックオフする前の最初の再試行間隔） */
const LEDGER_WATCH_INTERVAL_MS = 1_000;
/** How often an exit proof re-checks the group's liveness. （終了証明の際にグループの生存を再確認する間隔） */
const POLL_GROUP_EXIT_MS = 50;
/**
 * How much younger than its record a true process may read: the lag from
 * its birth to the record's write plus ps's whole-second truncation. A
 * process whose age exceeds the record's by any amount is one-side provable
 * — it was born first; a substantially younger one answers a recycled id.
 *
 * 日本語
 * 本物のプロセスが、記録の経過時間よりどれだけ「若く」見えてよいかの許容幅。
 * プロセス誕生から記録書き込みまでの遅れと、ps の経過時間が秒単位で切り捨てられる分を見込む。
 * 記録より少しでも古いプロセスは一方向に証明可能（記録より先に生まれた＝本物）であり、
 * 大幅に若いプロセスは再利用された PID に応答している別プロセスとみなせる。
 */
const RECORD_LEAD_SKEW_MS = 5_000;
/** A live process table older than this would refuse nothing. （これより時間のかかるプロセス表取得は打ち切る。古いプロセス表では何も否定できないため） */
const PROCESS_QUERY_TIMEOUT_MS = 2_000;
const PROCESS_QUERY_MAX_BUFFER = 8 * 1024 * 1024;
/** How old trash from a crashed writer gets to be before it is deleted. （クラッシュした書き込み側が残した一時ファイルの残骸を削除するまでの経過時間） */
const TMP_DEBRIS_AGE_MS = 60_000;
const POSIX_PS = '/bin/ps';
const WINDOWS_TASKKILL = `${process.env['SystemRoot'] || 'C:\\Windows'}\\System32\\taskkill.exe`;

// 【補足】台帳に記録されるワーカー自身の情報。
//   - groupOwned: ワーカーが自分専用のプロセスグループを持っているか（【推測】detached 起動でグループリーダーになったか）
//   - pid / pgid: ワーカーのプロセス ID とプロセスグループ ID
//   - incarnation: ワーカー起動ごとに振られる一意な識別子（同じ台帳パスの別世代と区別する）
//   - startedAt: 記録時の壁時計（Date.now()）ミリ秒
export interface ManagedRuntimeLedgerWorkerRecord {
  readonly groupOwned?: boolean;
  readonly pid: number;
  /** The worker's own process group; its pid on Windows, which has none. （ワーカー自身のプロセスグループ。プロセスグループの無い Windows ではその PID） */
  readonly pgid: number;
  /**
   * The Managed child that launched the worker (`process.ppid`). The startup
   * sweep's orphan premise is sound only while this pid is dead: a live one
   * marks the ledger as belonging to a live sibling child, which its own
   * lifecycle sweeps. Recorded even when it is 1 — a container without an
   * init has the ACP host itself as pid 1, and the hold tells that host
   * from init by the live table's argv, never by dropping the record.
   *
   * 日本語
   * ワーカーを起動した Managed child（`process.ppid`）。起動時スイープの「孤児である」という前提は、
   * この PID が死んでいる間だけ成り立つ。生きていれば、その台帳は生存中の兄弟 child のものであり、
   * その child 自身のライフサイクルがスイープする。値が 1 でも記録する — init の無いコンテナでは
   * ACP ホスト自身が PID 1 になるため、保留判定ではそのホストと init をプロセス表の argv で見分け、
   * 記録を捨てることは決してしない。
   */
  readonly hostPid?: number;
  readonly incarnation: string;
  readonly startedAt: number;
  /**
   * Boot-clock milliseconds (`os.uptime() * 1000`) at `startedAt`, so
   * identity can be judged against ps's boot-derived elapsed column inside
   * one clock domain. Absent on records written before this field existed;
   * those fall back to the wall clock.
   *
   * 日本語
   * `startedAt` 時点のブート時計（OS 起動からの経過、`os.uptime() * 1000`）ミリ秒。
   * ps のブート基準の経過時間列と同じ時計領域で同一性を判定するために使う。
   * このフィールド導入前に書かれた記録には無く、その場合は壁時計で判定する。
   */
  readonly uptimeMs?: number;
}

// 【補足】ワーカーが起動した 1 つの Shell プロセスグループの記録。callId はそれを起動したツール呼び出しの ID。
export interface ManagedRuntimeLedgerGroupRecord {
  /** The Shell's process group, led by this pid on POSIX; its pid on Windows. （Shell のプロセスグループ。POSIX ではこの PID がリーダー、Windows ではその PID） */
  readonly pgid: number;
  readonly callId: string;
  readonly startedAt: number;
  /** Boot-clock milliseconds at `startedAt`; see the worker record. （`startedAt` 時点のブート時計ミリ秒。ワーカー記録の説明を参照） */
  readonly uptimeMs?: number;
}

// 【補足】台帳ファイル（JSON）全体の構造。version はファイル形式のバージョン（LEDGER_FILE_VERSION）。
interface ManagedRuntimeLedgerDocument {
  readonly version: number;
  readonly worker: ManagedRuntimeLedgerWorkerRecord;
  readonly groups: ManagedRuntimeLedgerGroupRecord[];
}

/** Whether a recorded process (group) still runs: gone, alive, or denied to us. （記録されたプロセス（グループ）がまだ動いているか: 消滅 / 生存 / 権限不足で確認不可） */
export type ProcessLiveness = 'alive' | 'gone' | 'denied';

// 【補足】unknown 型のエラーから Node.js の errno コード（'ESRCH' 等）を取り出す小ヘルパー。
// `?.` はオプショナルチェーンで、error が undefined/null なら例外にせず undefined を返す。
function errnoCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

/**
 * The liveness of `pgid`'s process group. On Windows, which has no process
 * groups, it answers for the process the id names.
 *
 * 日本語
 * `pgid` のプロセスグループの生存状態を返す。プロセスグループの無い Windows では、
 * その ID が指すプロセスについて答える。
 * 【補足】process.kill(pid, 0) はシグナル 0（実際には何も送らない）で存在確認だけを行う慣用句。
 * 負の値 -pgid を渡すと POSIX では「そのプロセスグループ全体」が対象になる。
 * pgid <= 1 は init や全プロセスを指してしまう危険な値なので、常に 'gone' として扱い触れない。
 */
export function processGroupLiveness(pgid: number): ProcessLiveness {
  if (!Number.isSafeInteger(pgid) || pgid <= 1) return 'gone';
  try {
    process.kill(process.platform === 'win32' ? pgid : -pgid, 0);
    return 'alive';
  } catch (error) {
    // A group being torn down can answer EPERM for a few milliseconds: it is
    // not gone yet, and only ESRCH ever proves it gone.
    // 終了処理中のグループは数ミリ秒間 EPERM（権限エラー）を返すことがある。それはまだ消滅しておらず、
    // 消滅を証明できるのは ESRCH（該当プロセスなし）だけである。
    return errnoCode(error) === 'ESRCH' ? 'gone' : 'denied';
  }
}

/** Sends `signal` to `pgid`'s process group (the process itself on Windows). （`pgid` のプロセスグループにシグナルを送る。Windows ではそのプロセス自体に送る） */
// 【補足】Windows では POSIX シグナルが無いため、SIGKILL/SIGTERM は taskkill /f /t（強制・子プロセスツリーごと）で代替する。
// 戻り値: 'sent' 送信成功 / 'gone' 既に存在しない / 'failed' 送信失敗（ログに警告を出す）。
export function signalProcessGroup(
  pgid: number,
  signal: NodeJS.Signals,
): 'sent' | 'gone' | 'failed' {
  if (!Number.isSafeInteger(pgid) || pgid <= 1) return 'gone';
  try {
    if (process.platform === 'win32') {
      if (signal === 'SIGKILL' || signal === 'SIGTERM') {
        const result = spawnSync(
          WINDOWS_TASKKILL,
          ['/f', '/t', '/pid', String(pgid)],
          { encoding: 'utf8', windowsHide: true },
        );
        if (result.error) throw result.error;
        // A non-zero taskkill answers failure even to exit 1: the process
        // may be gone, or the kill may not have reached it.
        // taskkill が 0 以外で終わった場合は、終了コード 1 であっても失敗として扱う。
        // プロセスが既に無いのかもしれないし、kill が届かなかったのかもしれない（区別できない）。
        return result.status === 0 ? 'sent' : 'failed';
      }
    }
    process.kill(process.platform === 'win32' ? pgid : -pgid, signal);
    return 'sent';
  } catch (error) {
    const code = errnoCode(error);
    if (code === 'ESRCH') return 'gone';
    debugLogger.warn(
      `Failed to send ${signal} to Managed Runtime process group ${pgid}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return 'failed';
  }
}

/** One row of the live process table, for the sweeps' identity checks. （スイープの同一性判定に使う、現在のプロセス表の 1 行） */
export interface ProcessTableRow {
  readonly pid: number;
  readonly pgid: number;
  /**
   * Milliseconds the process has been running, from ps's elapsed column.
   * undefined when ps printed an elapsed value this side cannot date (e.g.
   * procps's negative wraparound): the row still COUNTS as a member — a
   * group whose only row is undatable is not gone — but no age judgement
   * may ever be made from it, so the group can only judge 'unknown' (held
   * unproven), never 'gone' and never 'recycled'. A zombie row is the one
   * exception: it runs nothing, so the identity judges drop it first.
   *
   * 日本語
   * ps の経過時間列から得た、プロセスの実行時間（ミリ秒）。
   * ps が解釈できない経過時間を出力した場合（例: procps の負値の折り返し）は undefined になる。
   * その行もメンバーとしては「数える」（唯一の行が日時不明のグループは消滅していない）が、
   * そこから年齢の判断は一切できないため、グループの判定は 'unknown'（未証明として保留）にしかならず、
   * 'gone' にも 'recycled' にもならない。唯一の例外はゾンビ行で、何も実行していないため
   * 同一性判定では最初に除外される。
   */
  readonly runningMs: number | undefined;
  /** ps's STAT column; a leading `Z` is a zombie awaiting reap, not live. （ps の STAT 列。先頭が `Z` なら回収待ちのゾンビで、生存ではない） */
  readonly state?: string;
  readonly args: string;
}

/** Parses ps's elapsed column, `[[dd-]hh:]mm:ss` on Linux and macOS alike. （ps の経過時間列 `[[dd-]hh:]mm:ss` を解析する。Linux・macOS 共通） */
// 【補足】例: "05:03" → 5 分 3 秒、"1-02:03:04" → 1 日 2 時間 3 分 4 秒。戻り値はミリ秒。形式外なら undefined。
export function parsePsElapsed(value: string): number | undefined {
  const trimmed = value.trim();
  // procps's negative-elapsed wraparound prints astronomically large days,
  // whose row would flip every one-sided age comparison; this spelling has
  // four day digits at most, so anything wider is rejected outright.
  // procps の負の経過時間の折り返しでは天文学的に大きな日数が出力され、その行は一方向の年齢比較を
  // すべて反転させてしまう。この表記の日数は最大 4 桁なので、それより長いものは即座に拒否する。
  if (!/^(\d{1,4}-)?\d{1,2}(:\d{2}){1,2}$/u.test(trimmed)) return undefined;
  const days = trimmed.includes('-') ? Number(trimmed.split('-', 2)[0]) : 0;
  const rest = trimmed.includes('-') ? trimmed.split('-', 2)[1]! : trimmed;
  const parts = rest.split(':').map(Number);
  if (parts.some((part) => !Number.isSafeInteger(part))) return undefined;
  const [hours, minutes, seconds] =
    parts.length === 3
      ? (parts as [number, number, number])
      : [0, parts[0]!, parts[1]!];
  return ((days * 24 + hours) * 3600 + minutes * 60 + seconds) * 1000;
}

// 【補足】`ps -o pid=,pgid=,etime=,stat=,args=` の出力を 1 行ずつ正規表現で分解し、PID をキーとする Map にする。
// 形式に合わない行や不正な PID/PGID の行は読み飛ばす。
function parseProcessTable(
  stdout: string,
): ReadonlyMap<number, ProcessTableRow> {
  const rows = new Map<number, ProcessTableRow>();
  for (const line of stdout.split('\n')) {
    const match = /^(\d+)\s+(\d+)\s+(\S+)\s+(\S+)(?:\s+(.*))?$/u.exec(
      line.trim(),
    );
    if (!match) continue;
    const pid = Number.parseInt(match[1]!, 10);
    const pgid = Number.parseInt(match[2]!, 10);
    const runningMs = parsePsElapsed(match[3]!);
    const state = match[4]!;
    if (
      !Number.isSafeInteger(pid) ||
      pid <= 0 ||
      !Number.isSafeInteger(pgid) ||
      pgid <= 0
    ) {
      continue;
    }
    // A row whose elapsed column cannot be dated stays in the table:
    // dropping it would read the group's only member as absent — 'gone',
    // resolved silently, ledger deleted with the live group running.
    // 経過時間列を解釈できない行も表に残す。捨ててしまうとグループの唯一のメンバーが不在と読まれ、
    // 'gone' として黙って解決され、グループが生きたまま台帳が削除されてしまう。
    rows.set(pid, { pid, pgid, runningMs, state, args: match[5] ?? '' });
  }
  return rows;
}

/**
 * The live process table, pid-indexed. Empty on Windows, whose sweeps then
 * get no identity: a witnessed sweep still signals leaders through
 * taskkill, but an unwitnessed one holds everything — signals nothing —
 * until a witness closes it or an operator proves it.
 *
 * 日本語
 * 現在のプロセス表（PID をキーとする）。Windows では空になり、その場合スイープは同一性を得られない:
 * 立会い（witness）付きのスイープは taskkill でリーダーにシグナルを送るが、
 * 立会い無しのスイープはすべてを保留し（何もシグナルしない）、立会い者が閉じるか運用者が証明するまで待つ。
 * 【補足】execFileSync は同期実行（イベントループをブロックする）。タイムアウト 2 秒・出力上限 8MiB 付き。
 * LC_ALL=C でロケール依存の出力書式を避ける。
 */
export function queryProcessTable(): ReadonlyMap<number, ProcessTableRow> {
  if (process.platform === 'win32') return new Map();
  const output = execFileSync(
    POSIX_PS,
    // -ww: procps truncates every row to the terminal width even into a
    // pipe, and the identity markers are matched at the END of the args
    // column — a narrow inherited COLUMNS would cut them off a live row.
    // -ww: procps はパイプ出力でも各行を端末幅で切り詰める。同一性の目印は args 列の末尾で照合するため、
    // 継承した COLUMNS が狭いと生きている行から目印が切り落とされてしまう。
    ['-A', '-ww', '-o', 'pid=,pgid=,etime=,stat=,args='],
    {
      encoding: 'utf8',
      maxBuffer: PROCESS_QUERY_MAX_BUFFER,
      timeout: PROCESS_QUERY_TIMEOUT_MS,
      env: { ...process.env, LC_ALL: 'C', COLUMNS: '4096' },
      windowsHide: true,
    },
  );
  return parseProcessTable(output);
}

/**
 * Whether the record's age is judged on the boot clock — the domain
 * recordAgeMs then reads it in: Linux's ps `etime` is boot-derived, so a
 * boot-stamped record and a live row share a clock the wall steps never
 * move.
 *
 * 日本語
 * 記録の年齢をブート時計で判定するかどうか（recordAgeMs がその時計領域で読む）。
 * Linux の ps `etime` はブート基準なので、ブート時刻付きの記録と生存行は、
 * 壁時計の飛び（時刻修正）に影響されない共通の時計を共有する。
 */
function judgedOnBootClock(
  record: { readonly uptimeMs?: number },
  platform: NodeJS.Platform,
): boolean {
  return record.uptimeMs !== undefined && platform === 'linux';
}

/**
 * The record's age in the judge's clock domain. ps's `etime` is
 * boot-derived on Linux — it does not move with a wall-clock step (chrony
 * `makestep`, a VM snapshot restore, a container clock correction) — while
 * `now() - startedAt` moves with every one, so a one-sided comparison that
 * mixes the domains misreads a group's own live leader as a recycled
 * impostor after a step forward, and anything as a match after a step
 * backward. Both ages therefore come from the uptime domain on Linux;
 * macOS's realtime-derived `etime` (and Windows, which never reaches
 * process-table judgement) compares on the wall clock. Records without
 * `uptimeMs` keep the wall-clock fallback everywhere.
 *
 * 日本語
 * 判定に使う時計領域での記録の年齢。Linux の ps `etime` はブート基準で、壁時計の飛び
 * （chrony の `makestep`、VM スナップショット復元、コンテナの時刻補正）では動かない。一方
 * `now() - startedAt` はそれらすべてで動くため、両領域を混ぜた一方向比較は、時計が前に飛ぶと
 * グループ自身の生きたリーダーを再利用された偽物と誤読し、後ろに飛ぶと何でも一致と誤読する。
 * そのため Linux では両方の年齢を uptime 領域から取る。macOS（etime がリアルタイム基準）と
 * Windows（プロセス表判定まで到達しない）は壁時計で比較する。`uptimeMs` の無い記録は
 * どこでも壁時計のフォールバックを使う。
 */
function recordAgeMs(
  record: { readonly startedAt: number; readonly uptimeMs?: number },
  now: number,
  platform: NodeJS.Platform = process.platform,
): number {
  if (record.uptimeMs !== undefined && platform === 'linux') {
    const bootNow = os.uptime() * 1000;
    // A stamp ahead of this boot belongs to a previous one: the ledger
    // outlived a reboot, and the reboot killed everything it named. Aging
    // it by the wall clock instead could go negative after a backward step
    // (chrony `makestep`, a snapshot restore) and read ANY live process as
    // the record's — the identity guard inverted into an ownership
    // assertion — so such a record matches nothing at all.
    // 現在のブート経過時間より先のスタンプは前回のブートのもの: 台帳が再起動を越えて残っており、
    // 再起動によって記録されたプロセスはすべて終了済み。代わりに壁時計で年齢を測ると、時計が後ろに
    // 飛んだ後（chrony `makestep`、スナップショット復元）に負になり得て、どんな生存プロセスも記録のものと
    // 読んでしまう（同一性の防御が所有権の主張に反転する）。よってそのような記録は何にも一致させない（無限大の年齢）。
    if (record.uptimeMs <= bootNow) return bootNow - record.uptimeMs;
    return Number.POSITIVE_INFINITY;
  }
  return now - record.startedAt;
}

/** What the live table can prove about the pid a worker record names. （ワーカー記録が指す PID について、プロセス表から証明できること） */
type WorkerIdentity = 'ours' | 'recycled' | 'unknown';

/**
 * Whether `row` is the worker `record` names. 'ours': the worker command
 * and a process at least as old as the record — the command carries no
 * incarnation (the boot document arrives on stdin), and only age excludes a
 * recycled id: the true worker was born first, so an impostor answering
 * after its death is always younger, never older. 'recycled': provably not
 * the record's, so the recorded worker is gone. 'unknown': the record
 * cannot be dated against this clock at all — a wall stamp in the future
 * with no boot stamp to judge by — which is no evidence about the pid
 * either way.
 *
 * 日本語
 * `row` が `record` の指すワーカーかどうか。
 * 'ours': ワーカーのコマンドであり、かつ記録以上に古いプロセス。コマンドラインには incarnation が
 *   含まれない（起動用ドキュメントは stdin で渡る）ため、再利用 PID を除外できるのは年齢だけ。
 *   本物のワーカーは先に生まれているので、その死後に同じ PID で応答する偽物は常に若く、古くはならない。
 * 'recycled': 記録のものではないと証明できる＝記録されたワーカーは消滅済み。
 * 'unknown': この時計では記録の日時をまったく判定できない（判定用のブート時刻が無く、壁時計の
 *   スタンプが未来にある）。これは PID についてどちらの証拠にもならない。
 */
function judgeWorkerIdentity(
  row: ProcessTableRow,
  record: ManagedRuntimeLedgerWorkerRecord,
  now: number,
  platform: NodeJS.Platform = process.platform,
): WorkerIdentity {
  if (isZombieRow(row)) return 'recycled';
  if (!row.args.includes('managed-runtime-worker')) return 'recycled';
  // The pid answers but its age cannot be read: nothing here dates the
  // process AS the record's, and nothing proves it a recycler either.
  // PID は応答するが年齢が読めない: 記録のプロセスだと日時で裏付けるものも、
  // 再利用プロセスだと証明するものもここには無い。
  if (row.runningMs === undefined) return 'unknown';
  // A record from the future — the wall clock stepped back past its stamp —
  // matches nothing: a negative age would be older than every live process.
  // A boot-stamped record on Linux is immune: its domain never stepped.
  // 未来の記録（壁時計がスタンプより前に戻った）は何にも一致しない: 負の年齢は全生存プロセスより
  // 「古い」ことになってしまうため。Linux のブート時刻付き記録はこの影響を受けない（時計が飛ばない）。
  if (now < record.startedAt && !judgedOnBootClock(record, platform)) {
    return 'unknown';
  }
  // 【補足】プロセスの実行時間 >= 記録の年齢 − 許容幅 なら「記録時点で既に存在していた」＝本物と判定。
  return row.runningMs >=
    recordAgeMs(record, now, platform) - RECORD_LEAD_SKEW_MS
    ? 'ours'
    : 'recycled';
}

/**
 * Whether some member is at least as old as the record: the recorded group
 * was born before the worker wrote it down, so an id whose every member is
 * younger has been recycled after the recorded group's death.
 *
 * 日本語
 * 記録以上に古いメンバーがいるかどうか。記録されたグループはワーカーが書き留める前に生まれているので、
 * すべてのメンバーがそれより若い ID は、記録されたグループの死後に再利用されたものである。
 */
function groupMatchesRecord(
  members: readonly ProcessTableRow[],
  record: ManagedRuntimeLedgerGroupRecord,
  now: number,
  platform: NodeJS.Platform = process.platform,
): boolean {
  // Same refusal as judgeWorkerIdentity, lapsing the same way: only a
  // record judged on the wall clock is poisoned by a stamp in its future.
  // judgeWorkerIdentity と同じ拒否で、同じ条件で解除される: 未来のスタンプで汚染されるのは
  // 壁時計で判定する記録だけである。
  if (now < record.startedAt && !judgedOnBootClock(record, platform)) {
    return false;
  }
  const recordedAge = recordAgeMs(record, now, platform);
  // An undatable member matches nothing: never the record's 'ours', and
  // (via the leader branch below) never the proof a young holder gives.
  // 日時不明のメンバーは何にも一致しない: 記録の 'ours' にもならず、
  // （下のリーダー分岐を通じて）若い保持者による「再利用」の証明にもならない。
  return members.some(
    (member) =>
      member.runningMs !== undefined &&
      member.runningMs >= recordedAge - RECORD_LEAD_SKEW_MS,
  );
}

/** A zombie has exited and only awaits its parent's reap; it runs nothing.
 * A multithreaded leader in EXIT_ZOMBIE can still have live sibling threads;
 * procps marks that row with `l` (e.g. `Zl`, `Zsl`), so only a zombie without
 * that marker has nothing left to run. */
// 【補足】上の JSDoc の訳: ゾンビは終了済みで親による回収（reap）を待っているだけで、何も実行していない。
// ただしマルチスレッドのリーダーが EXIT_ZOMBIE 状態でも兄弟スレッドが生きていることがあり、
// procps はその行に `l` を付ける（例: `Zl`, `Zsl`）。よって `l` の無いゾンビだけを「何も実行していない」とみなす。
function isZombieRow(row: ProcessTableRow): boolean {
  return row.state?.startsWith('Z') === true && !row.state.includes('l');
}

/** What the live table can prove about the group a record holds. （記録が保持するグループについて、プロセス表から証明できること） */
type GroupIdentity = 'gone' | 'ours' | 'recycled' | 'unknown';

/**
 * Judges the group `record` holds against a live table. `gone`: no live
 * member left (zombies are not live members). `ours`: some member old enough
 * to have been there at the record's
 * write still runs — judged first, so a SIGTERM-ignoring survivor keeps
 * the group accountable even where its dead leader's pid has been recycled
 * to a younger leader. `recycled`: with no old-enough member, a live young
 * leader on the id proves it — pids are assigned at birth, so its holder
 * was born after the recorded group died, where a bare liveness probe
 * cannot tell. `unknown`: the leader is gone and every survivor is younger
 * than the record — the id may be recycled, or the group may live on in
 * children backgrounded late enough to hold no datable member, the same
 * shape as the accepted setsid residual; it provokes neither a signal nor
 * a silent drop. undefined without a witness (a failed query): liveness
 * stays the only evidence and nothing is resolved.
 *
 * 日本語
 * `record` が保持するグループをプロセス表に照らして判定する。
 * `gone`: 生きたメンバーが残っていない（ゾンビは生きたメンバーではない）。
 * `ours`: 記録の書き込み時点で存在していたほど古いメンバーがまだ動いている。これを最初に判定するので、
 *   SIGTERM を無視して生き残ったプロセスは、死んだリーダーの PID がより若いリーダーに再利用されていても
 *   グループの責任を保ち続ける。
 * `recycled`: 十分古いメンバーがおらず、その ID に生きた若いリーダーがいることで証明される。PID は
 *   誕生時に割り当てられるので、その保持者は記録されたグループの死後に生まれたことになる
 *   （単純な生存確認では判別できない）。
 * `unknown`: リーダーは消滅し、残存者はすべて記録より若い。ID が再利用されたのかもしれないし、
 *   日時の判定できるメンバーを持たないほど遅くバックグラウンド化された子でグループが生き続けているのかもしれない
 *   （許容済みの setsid による残存と同じ形）。シグナルも送らず、黙って破棄もしない。
 * 立会い（witness）が無い（プロセス表取得に失敗した）場合は undefined: 生存確認だけが証拠で、何も解決しない。
 */
function judgeGroupIdentity(
  record: ManagedRuntimeLedgerGroupRecord,
  table: ReadonlyMap<number, ProcessTableRow> | undefined,
  now: number,
  platform: NodeJS.Platform = process.platform,
): GroupIdentity | undefined {
  if (table === undefined) return undefined;
  const rows = [...table.values()].filter((row) => row.pgid === record.pgid);
  const members = rows.filter((row) => !isZombieRow(row));
  if (members.length === 0) return 'gone';
  // The age/ownership check reads every row, including a zombie leader: its
  // start time is still evidence that this is the recorded group, and a live
  // child created later than the record must not erase that evidence.
  // 年齢・所有判定はゾンビのリーダーを含む全行を読む: その開始時刻は記録されたグループである証拠のままであり、
  // 記録より後に作られた生きた子がその証拠を消してはならない。
  if (groupMatchesRecord(rows, record, now, platform)) return 'ours';
  // The leader lookup must also see a zombie leader: a young zombie on a
  // reused pgid proves the recorded group is gone ('recycled'), while
  // filtering it out leaves an unrelated live child to be signalled in
  // witnessed mode or the stale ledger held in unwitnessed mode.
  // リーダーの検索もゾンビのリーダーを見なければならない: 再利用された pgid 上の若いゾンビは
  // 記録されたグループの消滅（'recycled'）を証明する。除外してしまうと、立会いありモードでは
  // 無関係な生きた子にシグナルを送ることになり、立会いなしモードでは古い台帳が保留され続ける。
  const leader = rows.find((member) => member.pid === record.pgid);
  if (
    leader !== undefined &&
    leader.runningMs !== undefined &&
    leader.runningMs < recordAgeMs(record, now, platform) - RECORD_LEAD_SKEW_MS
  ) {
    return 'recycled';
  }
  return 'unknown';
}

// 【補足】`value is number` は TypeScript の型ガード（type predicate）。true を返した分岐では
// 呼び出し側で value が number 型として扱われる（Java の instanceof 後のキャストを型システムが自動で行うイメージ）。
function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

// 【補足】台帳ファイルを読み込んで解析する。読めない・壊れている場合は undefined（例外にしない）。
function readLedgerDocument(
  workFile: string,
): ManagedRuntimeLedgerDocument | undefined {
  let raw: string;
  try {
    raw = readFileSync(workFile, 'utf8');
  } catch {
    return undefined;
  }
  return parseLedgerDocument(raw);
}

/** The parsed ledger, or undefined when the bytes are not one. （解析済みの台帳。内容が台帳として不正なら undefined） */
// 【補足】JSON.parse の結果は信頼できない入力として扱い、各フィールドの型と範囲（PID > 1 など）を
// 1 つずつ検証する。1 つでも不正なら台帳全体を不正とみなす（部分的に信じて誤ったプロセスを kill しないため）。
function parseLedgerDocument(
  raw: string,
): ManagedRuntimeLedgerDocument | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const document = parsed as ManagedRuntimeLedgerDocument | null;
  const worker = document?.worker;
  if (
    document?.version !== LEDGER_FILE_VERSION ||
    !Number.isSafeInteger(worker?.pid) ||
    !Number.isSafeInteger(worker?.pgid) ||
    (worker?.pid ?? 0) <= 1 ||
    (worker?.pgid ?? 0) <= 1 ||
    (worker?.hostPid !== undefined &&
      (!Number.isSafeInteger(worker?.hostPid) || worker.hostPid < 1)) ||
    typeof worker?.incarnation !== 'string' ||
    !isFiniteNumber(worker?.startedAt) ||
    (worker?.uptimeMs !== undefined &&
      (!isFiniteNumber(worker?.uptimeMs) || worker.uptimeMs < 0)) ||
    !Array.isArray(document?.groups)
  ) {
    return undefined;
  }
  const groups: ManagedRuntimeLedgerGroupRecord[] = [];
  for (const group of document.groups as ManagedRuntimeLedgerGroupRecord[]) {
    if (
      !Number.isSafeInteger(group?.pgid) ||
      group.pgid <= 1 ||
      typeof group?.callId !== 'string' ||
      !isFiniteNumber(group?.startedAt) ||
      (group?.uptimeMs !== undefined &&
        (!isFiniteNumber(group?.uptimeMs) || group.uptimeMs < 0))
    ) {
      return undefined;
    }
    groups.push(group);
  }
  return { version: LEDGER_FILE_VERSION, worker: worker!, groups };
}

// 【補足】一時ファイル名の連番（プロセス内で一意にするためのモジュールスコープ変数）。
let stagingSerial = 0;

// 【補足】台帳ファイルを原子的（atomic）に書き換える。一時ファイルに書いてから renameSync で置き換えるので、
// 読み手は常に「書き込み前」か「書き込み後」の完全な内容のどちらかだけを見る（途中状態を見ない）。
function writeLedgerDocument(
  workFile: string,
  worker: ManagedRuntimeLedgerWorkerRecord,
  groups: readonly ManagedRuntimeLedgerGroupRecord[],
): void {
  // A unique staging name per write: the worker's own rewrite, the host
  // sweep's closing rewrite, and a sibling child's startup sweep may all
  // touch the same ledger, and one shared `.tmp` would let a loser's rename
  // ENOENT escape into the caller or splice one writer's tail into another's
  // document once it outgrows one write call.
  // 書き込みごとに一意な一時ファイル名を使う: ワーカー自身の書き換え、ホストのスイープによる最終書き換え、
  // 兄弟 child の起動時スイープが同じ台帳に触れ得る。共有の `.tmp` 1 つだと、競争に負けた側の rename が
  // ENOENT で呼び出し元に漏れたり、1 回の write に収まらない大きさになった時点で、ある書き手の末尾が
  // 別の書き手の内容に継ぎはぎされたりしてしまう。
  const temporary = `${workFile}.tmp.${process.pid}-${stagingSerial++}`;
  writeFileSync(
    temporary,
    JSON.stringify({ version: LEDGER_FILE_VERSION, worker, groups }),
    // Worker pids, group ids and call ids are read-side hygiene: another
    // local user who can traverse $HOME/.qwen should not read them, so the
    // file (and, via rename, its finished shape) lands owner-only.
    // ワーカー PID・グループ ID・呼び出し ID は読み取り側の衛生上の情報: $HOME/.qwen を辿れる他のローカルユーザーに
    // 読ませるべきではないので、ファイル（と rename 後の完成形）は所有者のみ読み書き可（0o600）で作る。
    { encoding: 'utf8', mode: 0o600 },
  );
  renameSync(temporary, workFile);
}

/**
 * The ledger directory, owner-only: it guards the same secrets as the files
 * inside it. A recursive mkdirSync's mode would land on every ancestor it
 * creates — the shared tmp tree above the ledger dir is not ours to tighten
 * — and on none it finds existing, so the leaf alone is chmod'd, which also
 * heals a loose directory an earlier build left behind.
 *
 * 日本語
 * 台帳ディレクトリを所有者専用で用意する: 中のファイルと同じ秘密情報を守るため。
 * 再帰的な mkdirSync の mode は、新たに作る祖先ディレクトリすべてに適用され（台帳ディレクトリより上の
 * 共有 tmp ツリーは自分が権限を絞ってよいものではない）、既存のものには適用されない。そのため末端だけを
 * chmod する。これは以前のビルドが残した緩い権限のディレクトリの修復も兼ねる。
 */
export function ensureLedgerDirectory(ledgerDir: string): void {
  mkdirSync(ledgerDir, { recursive: true });
  if (process.platform === 'win32') return;
  try {
    chmodSync(ledgerDir, 0o700);
  } catch (error) {
    // Best-effort: a truly unwritable dir fails the ledger write itself. But
    // a chmod the owner or the mount refuses while the dir stays writable —
    // a root-created leaf, sshfs/CIFS — leaves the ledger readable, and that
    // degradation must not be silent.
    // ベストエフォート: 本当に書き込めないディレクトリなら台帳の書き込み自体が失敗する。しかし書き込みは
    // できるのに所有者やマウントが chmod を拒否する場合（root が作った末端、sshfs/CIFS）は台帳が読めるまま
    // 残るので、その劣化を黙って見過ごしてはならない（警告ログを出す）。
    debugLogger.warn(
      `Managed Runtime ledger directory ${ledgerDir} could not be made owner-only: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

/**
 * The groups a session Runtime worker started: which Shell ran in which
 * process group, durable across a crash of the process that holds the truth.
 * Every write is synchronous and atomic, so no settled step of a tool call
 * can outpace the ledger.
 *
 * 日本語
 * セッション Runtime ワーカーが起動したグループの記録: どの Shell がどのプロセスグループで動いたかを、
 * 真実を保持するプロセスがクラッシュしても失われない形で保存する。書き込みはすべて同期かつ原子的なので、
 * ツール呼び出しの確定したステップが台帳より先行することはない。
 * 【補足】利用例: managed-runtime-ssh-worker.ts / managed-context-worker.ts / managed-runtime-attestation-worker.ts が
 * create() で生成し、managed-runtime-tool-executor.ts（Shell 起動時の addGroup、終了時の killOutstanding）や
 * managed-extension-process.ts（拡張プロセスの addGroup / stopWitnessedGroup）が使う。
 */
export class ManagedRuntimeLedger {
  // 【補足】メモリ上の「終了未証明のグループ」一覧（pgid → 記録）。ディスク上の台帳と常に同じ内容に保つ。
  private readonly groups = new Map<number, ManagedRuntimeLedgerGroupRecord>();
  // 【補足】watch() で開始する定期剪定のタイマー。
  private watchdog?: NodeJS.Timeout;
  // 【補足】台帳の書き込みに一度でも失敗したか。失敗後はディスクとメモリが食い違っている可能性がある。
  private writeFailed = false;

  // 【補足】ゲッター（`get`）はプロパティのように `ledger.hasIntegrityFailure` で読める（Java の getter メソッドに相当）。
  // 呼び出し側は true のとき台帳を信用せず、安全側（グループを終了できたと見なさない等）に倒す。
  get hasIntegrityFailure(): boolean {
    return this.writeFailed;
  }

  // 【補足】コンストラクタは private。生成は必ず static create() 経由にし、初回書き込みの成功を保証する（ファクトリーメソッド）。
  private constructor(
    readonly workFile: string,
    private readonly worker: ManagedRuntimeLedgerWorkerRecord,
  ) {}

  /**
   * Creates the ledger and writes the worker's own record. Throws when the
   * file cannot be written: a worker without a ledger must not run a Shell.
   *
   * 日本語
   * 台帳を作成し、ワーカー自身の記録を書き込む。ファイルを書けない場合は例外を投げる:
   * 台帳を持たないワーカーに Shell を実行させてはならないため。
   */
  static create(options: {
    readonly workFile: string;
    readonly worker: ManagedRuntimeLedgerWorkerRecord;
  }): ManagedRuntimeLedger {
    const ledger = new ManagedRuntimeLedger(options.workFile, options.worker);
    ensureLedgerDirectory(path.dirname(options.workFile));
    ledger.rewrite();
    return ledger;
  }

  /**
   * Records a Shell's group before its invocation can settle. The durable
   * write lands first: a failure escapes with both views holding nothing,
   * never a memory-only group a host sweep would read a stale file past and
   * certify stopped beside.
   *
   * 日本語
   * Shell の呼び出しが確定する前に、そのグループを記録する。永続化の書き込みを先に行う:
   * 失敗した場合は例外が伝播し、ディスクとメモリのどちらにも何も残らない。メモリにだけグループがあり、
   * ホストのスイープが古いファイルを読んで「停止済み」と認定してしまう、という状態は決して作らない。
   */
  addGroup(record: ManagedRuntimeLedgerGroupRecord): void {
    const stamped = {
      ...record,
      // The boot-domain stamp of the caller's own startedAt, so both clocks
      // tell one story even when the caller backdates the record.
      // 呼び出し元の startedAt をブート時計領域に換算したスタンプ。呼び出し元が記録の時刻を遡らせて
      // いても、両方の時計が同じ時点を指すようにする。
      // 【補足】`??` は null 合体演算子。左辺が null/undefined のときだけ右辺を使う。
      uptimeMs:
        record.uptimeMs ??
        Math.max(0, os.uptime() * 1000 - (Date.now() - record.startedAt)),
    };
    // Written as the view memory will hold after it: the new group's record
    // replaces any record the id had, never stacks beside it.
    // 書き込み後にメモリが持つことになる内容そのままで書く: 新しいグループの記録は、同じ ID の既存記録を
    // 置き換え、並べて積み重ねることはしない。
    const updated = [...this.groups.values()].filter(
      (group) => group.pgid !== record.pgid,
    );
    updated.push(stamped);
    try {
      writeLedgerDocument(
        this.workFile,
        this.worker,
        updated.map((group) => ({ ...group })),
      );
    } catch (error) {
      this.writeFailed = true;
      throw error;
    }
    this.groups.set(record.pgid, stamped);
  }

  /** The groups whose exit is not yet proven. （まだ終了が証明されていないグループ） */
  outstandingGroups(): readonly ManagedRuntimeLedgerGroupRecord[] {
    return [...this.groups.values()];
  }

  /**
   * A rewrite whose target cannot be written must not unmake the judgement
   * it records: the truth on disk — if any — stays for the host's sweeps,
   * and the failure is named in the log instead of escaping as a settled
   * call, a cancelled close, or a crashed watchdog.
   *
   * 日本語
   * 書き込み先に書けない書き換えであっても、それが記録する判断を取り消してはならない: ディスク上の真実
   * （あれば）はホストのスイープのために残り、失敗は例外として漏らさずログに記録する
   * （確定した呼び出し、キャンセルされた close、クラッシュした watchdog として外へ伝播させない）。
   */
  private safeRewrite(): void {
    try {
      this.rewrite();
    } catch (error) {
      this.writeFailed = true;
      debugLogger.warn(
        `Managed Runtime ledger ${this.workFile} could not be rewritten: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  /**
   * Drops every group provably gone. By default liveness is the only
   * evidence — the cheap shape the 1 Hz watchdog needs, since asking the
   * whole process table every second while any group is outstanding would
   * fork a blocking `ps` past the loop that pumps PTY output and answers
   * status polls. With `identity: true` a live id whose leader reads
   * younger than the record proves the recorded group gone the same way
   * and must never be settled against or signalled; a group the table
   * cannot date keeps its entry. Without a process table (Windows, or an
   * unreadable one) liveness stays the only evidence either way.
   *
   * 日本語
   * 消滅が証明できたグループをすべて台帳から外す。既定では生存確認だけが証拠となる — 1Hz の watchdog に
   * 必要な軽量な形。グループが残っている間ずっと毎秒プロセス表全体を問い合わせると、PTY 出力を流し
   * 状態ポーリングに応答するイベントループを、ブロッキングな `ps` の fork が止めてしまうため。
   * `identity: true` の場合は、生きている ID でもリーダーが記録より若ければ記録されたグループの消滅が同様に
   * 証明され、そのグループに対して確定処理やシグナル送信をしてはならない。プロセス表で日時を判定できない
   * グループは記録を残す。プロセス表が無い場合（Windows、または読めない場合）はいずれにせよ生存確認だけが証拠。
   */
  prune(identity: boolean = false): void {
    let changed = false;
    let table: ReadonlyMap<number, ProcessTableRow> | undefined;
    let tableRead = false;
    for (const record of [...this.groups.values()]) {
      if (processGroupLiveness(record.pgid) === 'gone') {
        this.groups.delete(record.pgid);
        changed = true;
        continue;
      }
      if (!identity || process.platform === 'win32') continue;
      if (!tableRead) {
        table = queryTableQuietly();
        tableRead = true;
      }
      const judged = judgeGroupIdentity(record, table, Date.now());
      if (judged === 'gone' || judged === 'recycled') {
        this.groups.delete(record.pgid);
        changed = true;
      }
    }
    if (changed) this.safeRewrite();
  }

  /**
   * Waits for `pgid`'s group to exit; a proof drops it from the ledger. A
   * recycled id the live table names as a younger group proves the recorded
   * group gone too — that is the exit a bare liveness probe would hide
   * behind the impostor's liveness for the whole evidence budget. The last
   * parameter is an amortized table reader a caller fans out over several
   * groups with; a direct caller gets its own consult per interval instead.
   *
   * 日本語
   * `pgid` のグループの終了を待つ。終了が証明できたら台帳から外す。プロセス表がより若いグループとして
   * 示す再利用 ID も、記録されたグループの消滅を証明する — 単純な生存確認では、偽物が生きているせいで
   * 証拠待ちの予算時間いっぱいその終了が隠れてしまう。最後の引数は、呼び出し元が複数グループに
   * 分配して使う償却済みのプロセス表読み取り関数。直接呼び出す場合は間隔ごとに独自に問い合わせる。
   * 【補足】処理の流れ: 50ms ごとに kill(0) で生存確認し、1 秒ごとにプロセス表で同一性も判定する。
   * timeoutMs 経過で打ち切り、最後に観測した状態（'gone' / 'alive' / 'denied'）を返す。
   * performance.now() は単調増加時計なので、壁時計の変更に影響されず期限を測れる。
   */
  async waitForGroupExit(
    pgid: number,
    timeoutMs: number,
    tableReader?: () => ReadonlyMap<number, ProcessTableRow> | undefined,
  ): Promise<ProcessLiveness> {
    const record = this.groups.get(pgid);
    const deadline = performance.now() + timeoutMs;
    let state = processGroupLiveness(pgid);
    let identityCheckedAt = 0;
    const readTable = tableReader ?? queryTableQuietly;
    for (;;) {
      if (state === 'gone') break;
      if (
        record !== undefined &&
        process.platform !== 'win32' &&
        Date.now() - identityCheckedAt >= LEDGER_WATCH_INTERVAL_MS
      ) {
        identityCheckedAt = Date.now();
        const identity = judgeGroupIdentity(record, readTable(), Date.now());
        if (identity === 'gone' || identity === 'recycled') {
          state = 'gone';
          break;
        }
      }
      const remaining = deadline - performance.now();
      if (remaining <= 0) break;
      await new Promise((resolve) =>
        setTimeout(resolve, Math.min(POLL_GROUP_EXIT_MS, remaining)),
      );
      state = processGroupLiveness(pgid);
    }
    if (
      state === 'gone' &&
      record !== undefined &&
      this.groups.get(pgid) === record
    ) {
      // Only the record this wait judged is dropped: a group re-recorded on
      // the same id meanwhile is a different truth it proved nothing about.
      // この待機が判定した記録だけを外す: その間に同じ ID で記録し直されたグループは別の事実であり、
      // この待機はそれについて何も証明していない。
      this.groups.delete(pgid);
      this.safeRewrite();
    }
    return state;
  }

  // 【補足】プロセス表で「自分たちのグループ（ours）」と確認できた場合だけ段階的に停止する。
  // managed-extension-process.ts の拡張プロセス停止処理から呼ばれる。手順:
  //   1. 同一性判定。gone/recycled なら台帳から外して終了、ours 以外（unknown や判定不能）は 'denied' を返し何もしない
  //   2. SIGTERM を送り、1 秒待つ
  //   3. まだ残っていれば再度同一性を判定し、ours なら stopGroup()（SIGKILL）へ進む
  // 再判定するのは、待っている間に PID が再利用されている可能性があるため。
  async stopWitnessedGroup(
    pgid: number,
    budgetMs: number,
  ): Promise<ProcessLiveness> {
    const record = this.groups.get(pgid);
    if (record === undefined) return 'gone';
    const identity = judgeGroupIdentity(
      record,
      queryTableQuietly(),
      Date.now(),
    );
    if (identity === 'gone' || identity === 'recycled')
      return this.waitForGroupExit(pgid, 0);
    if (identity !== 'ours') return 'denied';
    signalProcessGroup(pgid, 'SIGTERM');
    if ((await this.waitForGroupExit(pgid, 1000)) === 'gone') return 'gone';
    const remainingIdentity = judgeGroupIdentity(
      record,
      queryTableQuietly(),
      Date.now(),
    );
    if (remainingIdentity === 'gone' || remainingIdentity === 'recycled')
      return this.waitForGroupExit(pgid, 0);
    if (remainingIdentity !== 'ours') return 'denied';
    return this.stopGroup(pgid, budgetMs);
  }

  // 【補足】記録済みグループに SIGKILL を送り、budgetMs 以内の終了を待つ。
  // 送信前に「既に消えていないか」と「記録が差し替わっていないか」を確認する。
  // managed-runtime-tool-executor.ts の Shell 完了処理（SSH フォアグラウンド専用モード時。通常のキャンセルでは
  // waitForGroupExit() を使う）と、上の stopWitnessedGroup() から呼ばれる。
  async stopGroup(pgid: number, budgetMs: number): Promise<ProcessLiveness> {
    const record = this.groups.get(pgid);
    if (record === undefined) return 'gone';
    if ((await this.waitForGroupExit(pgid, 0)) === 'gone') return 'gone';
    if (this.groups.get(pgid) !== record) return 'denied';
    signalProcessGroup(pgid, 'SIGKILL');
    return this.waitForGroupExit(pgid, budgetMs);
  }

  /** Starts pruning dead groups in the background; nothing to await. （終了したグループの剪定をバックグラウンドで開始する。待つ必要のある Promise は無い） */
  // 【補足】setInterval で定期実行し、unref() でこのタイマーがプロセス終了を妨げないようにする
  // （Node.js はアクティブなタイマーがあるとプロセスを終了しないため）。
  watch(intervalMs: number = LEDGER_WATCH_INTERVAL_MS): void {
    if (this.watchdog) return;
    this.watchdog = setInterval(() => {
      try {
        this.prune();
      } catch (error) {
        debugLogger.warn(
          `Managed Runtime ledger prune failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }, intervalMs);
    this.watchdog.unref();
  }

  /**
   * SIGKILLs every group still recorded and proves each one gone within
   * `budgetMs` for them all. Returns the groups that stay unproven.
   *
   * 日本語
   * 記録に残っているすべてのグループに SIGKILL を送り、全体で `budgetMs` 以内にそれぞれの消滅を証明する。
   * 証明できずに残ったグループを返す。
   * 【補足】ワーカー終了時に managed-runtime-tool-executor.ts から呼ばれる。戻り値が空でなければ、
   * 呼び出し側は孤児プロセスが残っている可能性として扱う。
   */
  async killOutstanding(
    budgetMs: number = CLOSE_SWEEP_TIMEOUT_MS,
  ): Promise<readonly ManagedRuntimeLedgerGroupRecord[]> {
    if (this.watchdog) {
      clearInterval(this.watchdog);
      this.watchdog = undefined;
    }
    // Dead groups come out of the ledger before any signal goes out, so a
    // recycled id never gets to look like a survivor worth signalling.
    // シグナルを送る前に消滅済みグループを台帳から外し、再利用された ID が
    // シグナルを送るべき生き残りに見えることのないようにする。
    this.prune(true);
    const deadline = performance.now() + budgetMs;
    // One identity snapshot serves every waiter in this pass: a poll per
    // second per group would otherwise multiply one blocking ps call by the
    // outstanding count, before the budget's first await.
    // このパスでは 1 つの同一性スナップショット（プロセス表）を全待機者で共有する: そうしないと
    // グループごとに毎秒ポーリングすることになり、ブロッキングな ps 呼び出しが、予算の最初の await より前に
    // 残りグループ数の分だけ増えてしまう。（【補足】1 秒以内に読んだ表はキャッシュとして再利用する）
    let sharedTableReference: {
      table: ReadonlyMap<number, ProcessTableRow> | undefined;
      readAt: number;
    } = { table: undefined, readAt: Number.NEGATIVE_INFINITY };
    const sharedTable = () => {
      if (
        Date.now() - sharedTableReference.readAt >=
        LEDGER_WATCH_INTERVAL_MS
      ) {
        sharedTableReference = {
          table: queryTableQuietly(),
          readAt: Date.now(),
        };
      }
      return sharedTableReference.table;
    };
    // 【補足】全グループに SIGKILL を送ってから、各グループの終了待ちを並行に走らせ（Promise.all）、
    // 全体の期限（deadline）までに終了を証明できなかったグループを outstandingGroups() として返す。
    const waiting: Array<Promise<ProcessLiveness>> = [];
    for (const pgid of this.groups.keys()) {
      signalProcessGroup(pgid, 'SIGKILL');
      waiting.push(
        this.waitForGroupExit(
          pgid,
          Math.max(0, deadline - performance.now()),
          sharedTable,
        ),
      );
    }
    await Promise.all(waiting);
    return this.outstandingGroups();
  }

  /**
   * Deletes the ledger once every group is proven gone; returns false while
   * an unproven truth must stay on disk for the host's sweeps.
   *
   * 日本語
   * すべてのグループの消滅が証明されたら台帳を削除する。未証明の事実をホストのスイープのために
   * ディスクに残さなければならない間は false を返す。
   */
  complete(): boolean {
    try {
      this.prune(true);
    } catch {
      // A prune failure means an unproven group may exist; keep the file.
      // 剪定の失敗は未証明のグループが存在し得ることを意味するので、ファイルは残す。
    }
    if (this.groups.size > 0) return false;
    rmSync(this.workFile, { force: true });
    return true;
  }

  // 【補足】メモリ上の groups の内容で台帳ファイル全体を書き直す（失敗時は例外が伝播する）。
  private rewrite(): void {
    writeLedgerDocument(
      this.workFile,
      this.worker,
      [...this.groups.values()].map((group) => ({ ...group })),
    );
  }
}

// ---------------------------------------------------------------------------
// 【補足】ここから下はホスト側（ワーカーの外）で使うスイープ（掃除）処理。
// managed-runtime-session-worker.ts が、ワーカー終了時（sweepWorkerLedger）や
// 子プロセス起動時に台帳ディレクトリ全体（sweepStaleLedgers）を掃除し、
// 証明できない残骸があれば startLedgerReaper で再試行しつつ、エンジンを隔離（quarantine）状態にする。
// ---------------------------------------------------------------------------

/** How a ledger sweep ended for the truth it swept. （台帳スイープが、対象の事実についてどう終わったか） */
export type LedgerSweepVerdict =
  /**
   * Every group the ledger named is proven gone. The file's unlink is
   * best-effort: a failed one is logged, and a lingering file is re-proved
   * by the next sweep rather than read as an unproven stop.
   *
   * 日本語
   * 台帳に記載されたすべてのグループの消滅が証明された。ファイルの削除はベストエフォート:
   * 失敗はログに残し、残ったファイルは「未証明の停止」とは読まず、次回のスイープで再証明する。
   */
  | 'proven'
  /**
   * Nothing was there to judge — no file, or none this sweep may touch:
   * no proof about what an earlier failure named before it vanished.
   *
   * 日本語
   * 判定する対象が無かった — ファイルが無い、またはこのスイープが触れてよいものが無い。
   * 以前の失敗が消える前に記載していたものについては何の証明にもならない。
   */
  | 'absent'
  /** A live sibling child's ledger: its own lifecycle owns the sweep. （生存中の兄弟 child の台帳: スイープはその child 自身のライフサイクルが担う） */
  | 'held';

/** A stop a sweep could not prove; the ledger stays on disk. （スイープが停止を証明できなかった。台帳はディスクに残る） */
// 【補足】remaining には証明できなかった pgid の一覧が入る。UnprovenSweepReport
// （packages/cli/src/runtime/managed-quarantine-report.ts）を implements し、隔離レポートとして扱える。
export class LedgerSweepUnprovenError
  extends Error
  implements UnprovenSweepReport
{
  constructor(
    readonly workFile: string,
    readonly remaining: readonly number[],
    message: string,
  ) {
    super(message);
  }
}

/**
 * A ledger set aside unreadable past the debris age: nothing it named can
 * ever be proven. A rejection, never a verdict — every production caller
 * acts on a rejection, and a resolved value read as a clean stop.
 *
 * 日本語
 * 読めないまま残骸の期限を過ぎ、脇に退けられた台帳: そこに記載されていたものは二度と証明できない。
 * これは判定結果（verdict）ではなく常に例外（reject）として扱う — 本番の呼び出し元はすべて例外に対して
 * 対処し、正常に解決した値は「きれいに停止した」と読んでしまうため。
 */
export class LedgerSweepRetiredError extends Error {
  constructor(
    readonly workFile: string,
    message: string,
  ) {
    super(message);
  }
}

// 【補足】スイープ関数のオプション。now / sys はテストから時計やプロセス操作を差し替えるための注入口（テストシーム）。
export interface LedgerSweepOptions {
  readonly now?: () => number;
  /** Per-file proof budget after signalling. （シグナル送信後、ファイルごとに終了証明を待つ予算時間） */
  readonly proofTimeoutMs?: number;
  /**
   * Ledger files the caller owns through another lifecycle and the sweep
   * must not touch: the workers this host itself launched, however they
   * ended.
   *
   * 日本語
   * 呼び出し元が別のライフサイクルで所有しており、スイープが触れてはならない台帳ファイル:
   * どのように終了したかに関わらず、このホスト自身が起動したワーカーのもの。
   */
  readonly skip?: ReadonlySet<string>;
  /**
   * Set when the caller witnessed the worker's exit: the witness stands in
   * for identity where no live table can be read, and groups the table
   * cannot date stay signalled. Where a table exists it is still consulted —
   * the witness is fresh only at the exit it names, so a reaper's retry
   * resolves a provably recycled id instead of signalling its new holder.
   * Without a witness the sweep proves a recorded process is still the
   * ledger's worker before killing it and resolves recycled group ids
   * without killing anything.
   *
   * 日本語
   * 呼び出し元がワーカーの終了を目撃（witness）した場合に設定する: プロセス表を読めない場面では
   * 目撃が同一性の代わりとなり、表で日時を判定できないグループにもシグナルを送る。表がある場合は
   * それでも参照する — 目撃が新鮮なのはそれが示す終了の時点だけなので、回収処理（reaper）の再試行では、
   * 再利用されたと証明できる ID についてはその新しい保持者にシグナルを送らずに解決する。
   * 目撃が無い場合、スイープは記録されたプロセスがまだ台帳のワーカーであると証明してから kill し、
   * 再利用されたグループ ID は何も kill せずに解決する。
   */
  readonly exitWitnessed?: boolean;
  /** Test seam over the process primitives and the platform shape. （プロセス操作の基本関数とプラットフォームを差し替えるためのテスト用の継ぎ目） */
  readonly sys?: {
    liveness?: (pgid: number) => ProcessLiveness;
    signal?: (
      pgid: number,
      signal: NodeJS.Signals,
    ) => 'sent' | 'gone' | 'failed';
    /** The live table, or explicit undefined where the query itself failed. （現在のプロセス表。取得自体に失敗した場合は明示的に undefined） */
    table?: () => ReadonlyMap<number, ProcessTableRow> | undefined;
    platform?: NodeJS.Platform;
    /** Single-process probe for the hostPid hold; EPERM counts as alive. （hostPid による保留判定用の単一プロセス生存確認。EPERM は生存とみなす） */
    alive?: (pid: number) => boolean;
  };
}

/**
 * Sweeps one worker's ledger: kills the worker itself when it outlived its
 * child, kills every recorded group that can still be the worker's, proves
 * each gone, and removes the file only when nothing is left unproven. With
 * any unproven remainder the file is rewritten with the truth that is left
 * and a {@link LedgerSweepUnprovenError} names the surviving ids.
 *
 * 日本語
 * 1 つのワーカーの台帳をスイープする: ワーカーが自分の child より長生きしていればワーカー自身を kill し、
 * まだワーカーのものであり得る記録済みグループをすべて kill し、それぞれの消滅を証明し、
 * 未証明のものが何も残らない場合にだけファイルを削除する。未証明の残りがあれば、残った事実で
 * ファイルを書き直し、{@link LedgerSweepUnprovenError} で生き残った ID を示す。
 * 【補足】処理の大まかな流れ:
 *   1. 台帳ファイルを読む（無ければ 'absent'、読めなければ未証明エラー、壊れていれば期限後に退避）
 *   2. ワーカー本体の処理: 目撃あり→（再利用でなければ）SIGKILL、目撃なし→生存ホストの台帳なら 'held'、
 *      同一性が ours なら SIGKILL、recycled なら消滅扱い
 *   3. ワーカーの消滅が証明できたら台帳を再読込し、その間に追加・置換された記録も対象に含める
 *   4. 各グループを同一性で判定し、gone/recycled は除外、unknown（目撃なし）は保留、それ以外は SIGKILL
 *   5. 全部証明できればファイル削除で 'proven'、できなければ未証明エラーを投げる
 * 主な呼び出し元: managed-runtime-session-worker.ts（ワーカー終了時・reaper の再試行時）、sweepStaleLedgers()。
 */
export async function sweepWorkerLedger(
  workFile: string,
  options: LedgerSweepOptions = {},
): Promise<LedgerSweepVerdict> {
  const now = options.now ?? Date.now;
  const platform = options.sys?.platform ?? process.platform;
  const liveness = options.sys?.liveness ?? processGroupLiveness;
  const signal = options.sys?.signal ?? signalProcessGroup;
  const proofTimeoutMs = options.proofTimeoutMs ?? SWEEP_PROOF_TIMEOUT_MS;
  // The reader and the bytes are judged apart: a read-side failure — fd
  // exhaustion, a failing or networked tmpdir, ENOMEM — is transient and
  // says nothing about the ledger, so the file stays in place, unproven,
  // for the next pass. Only bytes that are not a ledger can retire it.
  // 読み取り処理と中身（バイト列）は分けて判定する: 読み取り側の失敗（fd 枯渇、故障したりネットワーク上に
  // あったりする tmpdir、ENOMEM）は一時的なもので台帳について何も語らないため、ファイルは未証明のまま
  // 次回のために残す。台帳として不正な中身だけが、その台帳を退役させられる。
  let raw: string;
  try {
    raw = readFileSync(workFile, 'utf8');
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') return 'absent';
    throw new LedgerSweepUnprovenError(
      workFile,
      [],
      `The Managed Runtime ledger ${workFile} cannot be read right now (${
        errnoCode(error) ?? String(error)
      }); the stop it records stays unproven.`,
    );
  }
  const document = parseLedgerDocument(raw);
  // 【補足】ワーカーが自分専用のプロセスグループを持たない（ホストと同じグループにいる）場合、
  // グループ単位で kill するとホストまで巻き込むため、ここでは何もせず未証明として報告する。
  if (document?.worker.groupOwned === false) {
    throw new LedgerSweepUnprovenError(
      workFile,
      [document.worker.pgid],
      'Worker process group belongs to its host; only explicit extension-owner reconciliation may stop its registered groups.',
    );
  }
  if (!document) {
    // A ledger nobody can read is an operator's evidence, not a retryable
    // stop: a reaper would re-read the same immutable bytes forever and
    // the quarantine could never lift. Once it outlives the debris age —
    // a crash window, never a live write — it is set aside where the
    // directory sweep no longer judges it, and the sweep rejects with the
    // retirement: nothing it named can ever be proven.
    // 誰にも読めない台帳は運用者のための証拠であり、再試行可能な停止ではない: 回収処理（reaper）は
    // 同じ不変のバイト列を永遠に読み直し、隔離が解除されることもなくなる。残骸の期限を過ぎたら
    // （クラッシュの時間窓であり、生きている書き込みではない）、ディレクトリスイープが判定しない場所に
    // 退避し、スイープは退役（retirement）として reject する: 記載されていたものは二度と証明できない。
    if (isOlderThan(workFile, TMP_DEBRIS_AGE_MS)) {
      const aside = `${workFile.slice(0, -'.json'.length)}.unreadable`;
      let moved = false;
      try {
        renameSync(workFile, aside);
        moved = true;
      } catch {
        // Could not move it either: fall through to the unproven report.
        // 移動もできなかった: 下の未証明レポートへ進む。
      }
      if (moved) {
        debugLogger.warn(
          `The Managed Runtime ledger ${workFile} cannot be read; moved aside to ${aside}.`,
        );
        throw new LedgerSweepRetiredError(
          workFile,
          `The Managed Runtime ledger ${workFile} cannot be read; set aside to ${aside}. Nothing it named can ever be proven.`,
        );
      }
    }
    throw new LedgerSweepUnprovenError(
      workFile,
      [],
      `The Managed Runtime ledger ${workFile} cannot be read; nothing it held can be proven.`,
    );
  }
  const { worker } = document;
  const remaining = new Map<number, ManagedRuntimeLedgerGroupRecord>(
    document.groups.map((group) => [group.pgid, group]),
  );
  // Every pgid a ledger read has shown this sweep: a record outside the set
  // belongs to a write newer than the snapshot being swept.
  // このスイープ中に台帳の読み込みで現れたすべての pgid: この集合に無い記録は、
  // スイープ中のスナップショットより新しい書き込みに属する。
  const seen = new Set(document.groups.map((group) => group.pgid));
  // 【補足】終了を証明できなかった pgid（ワーカー含む）を集める。最後に空でなければ未証明エラーになる。
  const unproven: number[] = [];

  // One proof budget per process, spent at its own start: a slow exit must
  // not eat the budget owed to everything behind it. The deadline lives on
  // the monotonic clock — a wall step in either direction must not stretch
  // or collapse what a proof gets to wait.
  // 証明の予算はプロセスごとに 1 つで、その証明の開始時点から消費する: 遅い終了が後ろに続く
  // すべての予算を食いつぶしてはならない。期限は単調時計で測る — 壁時計がどちらに飛んでも、
  // 証明の待ち時間が伸び縮みしてはならないため。
  const prove = async (pgid: number): Promise<boolean> => {
    // Only ESRCH (or the caller's idea of 'gone') proves an exit; a transient
    // EPERM during teardown must not end the wait, and a permanent one ends
    // it unproven at the deadline. This stays on the bare liveness probe: a
    // group killed by this very sweep can turn zombie-only after the judge,
    // so one proof may time out; the ledger reaper retries on backoff and the
    // next pass judges the zombie-only group 'gone'.
    // 終了を証明するのは ESRCH（または呼び出し元が 'gone' とみなすもの）だけ。終了処理中の一時的な EPERM で
    // 待機を終えてはならず、恒久的な EPERM なら期限で未証明のまま終わる。ここは単純な生存確認のままにする:
    // このスイープ自身が kill したグループは判定後にゾンビだけになることがあり、1 回の証明がタイムアウトし得るが、
    // 台帳の reaper がバックオフしながら再試行し、次のパスでゾンビだけのグループを 'gone' と判定する。
    const deadline = performance.now() + proofTimeoutMs;
    for (;;) {
      if (liveness(pgid) === 'gone') return true;
      const budget = deadline - performance.now();
      if (budget <= 0) return false;
      await new Promise((resolve) =>
        setTimeout(resolve, Math.min(POLL_GROUP_EXIT_MS, budget)),
      );
    }
  };

  // 【補足】プロセス表の取得。Windows では常に undefined（同一性判定なし）、テストでは sys.table を使う。
  const readTable = (): ReadonlyMap<number, ProcessTableRow> | undefined =>
    platform === 'win32'
      ? undefined
      : options.sys?.table !== undefined
        ? options.sys.table()
        : queryTableQuietly();

  // The worker itself. An orphaned worker that survived its child still runs
  // its Shells, so it must die too; a pid that answers for another process
  // means the worker is gone and its id recycled. Windows offers no identity
  // here, so a live pid neither dies nor resolves without a witness.
  // ワーカー本体。child より長生きした孤児ワーカーはまだ自分の Shell を動かしているので、それも終了させる
  // 必要がある。PID が別プロセスとして応答するなら、ワーカーは消滅して ID が再利用されている。
  // Windows ではここで同一性が得られないため、目撃が無ければ生きている PID は kill も解決もしない。
  let table: ReadonlyMap<number, ProcessTableRow> | undefined;
  let workerProven = liveness(worker.pgid) === 'gone';
  if (!workerProven && platform !== 'win32') table = readTable();
  // Whether a proof wait has aged the snapshot since it was read: only an
  // aged one is re-bought below, never one microseconds old.
  // 読み込み後に証明の待機でスナップショットが古くなったかどうか: 下で読み直すのは古くなった場合だけで、
  // 数マイクロ秒前に読んだものは読み直さない。
  let proofWaited = false;
  if (!workerProven && options.exitWitnessed === true) {
    // The witness is fresh at the exit it names; a retry hours later is not.
    // A table that shows the pid answering for another process proves the
    // worker gone without a signal; without a table the witness stands.
    // 目撃が新鮮なのはそれが示す終了の時点であり、数時間後の再試行ではそうではない。
    // PID が別プロセスとして応答していることを表が示せば、シグナル無しでワーカーの消滅が証明される。
    // 表が無ければ目撃がそのまま有効となる（SIGKILL を送る）。
    const row = table?.get(worker.pid);
    if (
      row !== undefined &&
      judgeWorkerIdentity(row, worker, now(), platform) === 'recycled'
    ) {
      workerProven = true;
    } else {
      signal(worker.pgid, 'SIGKILL');
      proofWaited = true;
      workerProven = await prove(worker.pgid);
    }
  } else if (!workerProven && platform !== 'win32') {
    const alive = options.sys?.alive ?? pidAlive;
    if (holdsForLiveHost(worker, table, now(), alive)) {
      // The ledger's own child still runs an ACP host on its recorded pid:
      // the ledger is that child's to sweep, never a sibling sweep's.
      // 台帳の持ち主である child が、記録された PID でまだ ACP ホストを実行している:
      // この台帳はその child がスイープするもので、兄弟のスイープが触れるものではない。
      return 'held';
    }
    const row = table?.get(worker.pid);
    const identity =
      row === undefined
        ? undefined
        : judgeWorkerIdentity(row, worker, now(), platform);
    if (identity === 'ours') {
      signal(worker.pgid, 'SIGKILL');
      proofWaited = true;
      workerProven = await prove(worker.pgid);
    } else if (identity === 'recycled') {
      // The pid answers for a different process: the worker is gone.
      // PID は別プロセスとして応答している: ワーカーは消滅済み。
      workerProven = true;
    }
    // 'unknown' — a record this clock cannot date — is no evidence about
    // the pid at all: nothing is signalled and the stop stays unproven.
    // 'unknown'（この時計では日時を判定できない記録）は PID について何の証拠にもならない:
    // 何もシグナルせず、停止は未証明のまま。
  }
  // A proven-dead worker can no longer rewrite the ledger, so the file now
  // holds its final truth: a group it persisted after this sweep's first
  // read — a Shell that settled while the kill was being proven — is still
  // this sweep's to resolve, and a proven verdict must not unlink it away.
  // A final truth that cannot be read keeps the stop unproven, the rule the
  // first read already follows.
  // 死亡が証明されたワーカーはもう台帳を書き換えられないので、ファイルは最終的な事実を保持している:
  // このスイープの最初の読み込み後にワーカーが永続化したグループ（kill の証明中に確定した Shell）も
  // このスイープで解決すべきものであり、「証明済み」の判定でそれごと削除してはならない。
  // 最終的な事実が読めない場合は、最初の読み込みと同じ規則で停止を未証明のままにする。
  let groups = document.groups;
  if (workerProven) {
    let finalRaw: string | undefined;
    try {
      finalRaw = readFileSync(workFile, 'utf8');
    } catch (error) {
      // Deleted mid-sweep: the file holds nothing more to learn.
      // スイープ中に削除された: ファイルからこれ以上得るものは無い。
      if (errnoCode(error) !== 'ENOENT') {
        throw new LedgerSweepUnprovenError(
          workFile,
          [],
          `The Managed Runtime ledger ${workFile} cannot be read after its worker was proven stopped; the stop it records stays unproven.`,
        );
      }
    }
    if (finalRaw !== undefined) {
      const finalDocument = parseLedgerDocument(finalRaw);
      if (finalDocument === undefined) {
        throw new LedgerSweepUnprovenError(
          workFile,
          [],
          `The Managed Runtime ledger ${workFile} became unreadable during the sweep; the stop it records stays unproven.`,
        );
      }
      // A pgid is not a record's identity: a worker that stayed alive until
      // its kill was proven may have replaced a group's record under the
      // same pgid (a new call, new stamps) while this sweep held the first
      // snapshot. Only the final document dates what the record now names,
      // so its record displaces the snapshot's — the identity judgement
      // below must never read a replacement's young live group against the
      // stamps of the group its pgid used to name, which would read the
      // live group as 'recycled' and delete the ledger with it still
      // running.
      // pgid は記録の同一性ではない: kill が証明されるまで生きていたワーカーは、このスイープが最初の
      // スナップショットを持っている間に、同じ pgid でグループの記録を置き換えた（新しい呼び出し、新しい
      // スタンプ）かもしれない。記録が今指すものの日時を示せるのは最終ドキュメントだけなので、その記録で
      // スナップショットの記録を置き換える。下の同一性判定で、置き換え後の若い生存グループを、その pgid が
      // かつて指していたグループのスタンプと照らして読むと、生存グループを 'recycled' と誤読し、
      // それが動いたまま台帳を削除してしまうため。
      const finalByPgid = new Map(
        finalDocument.groups.map((group) => [group.pgid, group]),
      );
      groups = groups.map((group) => finalByPgid.get(group.pgid) ?? group);
      for (const [pgid, group] of finalByPgid) {
        remaining.set(pgid, group);
        if (!seen.has(pgid)) {
          groups = [...groups, group];
          seen.add(pgid);
        }
      }
    }
  }
  if (
    platform !== 'win32' &&
    groups.length > 0 &&
    (table === undefined || proofWaited)
  ) {
    // The identity a group is judged with is never older than the proof
    // waits it may have outlasted: re-read the snapshot after them. No
    // groups, no table to read. A re-read that fails keeps the snapshot
    // already paid for rather than folding a transient ps error into the
    // no-identity branch.
    // グループを判定する同一性情報は、それが待ち越したかもしれない証明の待機より古くてはならない:
    // 待機の後でスナップショットを読み直す。グループが無ければ読む表も無い。読み直しに失敗した場合は、
    // 一時的な ps のエラーを「同一性なし」の分岐に落とし込むのではなく、既に取得済みのスナップショットを使い続ける。
    table = readTable() ?? table;
  }
  if (!workerProven) unproven.push(worker.pgid);

  const kills: Array<{
    readonly group: ManagedRuntimeLedgerGroupRecord;
    readonly proven: Promise<boolean>;
  }> = [];
  for (const group of groups) {
    if (options.exitWitnessed !== true && table === undefined) {
      // The no-witness rule, on every platform: what cannot be named is
      // never signalled. A live id without identity is held unproven.
      // 全プラットフォーム共通の「目撃なし」規則: 特定できないものには決してシグナルを送らない。
      // 同一性の無い生存 ID は未証明として保留する。
      if (liveness(group.pgid) === 'gone') remaining.delete(group.pgid);
      else unproven.push(group.pgid);
      continue;
    }
    if (table !== undefined) {
      const identity = judgeGroupIdentity(group, table, now(), platform);
      if (identity === 'gone' || identity === 'recycled') {
        // Empty, or the id provably outlived the group: needs no signal and
        // owns no truth.
        // 空、または ID がグループより長く存続したと証明できる: シグナルは不要で、保持すべき事実も無い。
        remaining.delete(group.pgid);
        continue;
      }
      if (identity === 'unknown' && options.exitWitnessed !== true) {
        // No leader to date the group by and no member old enough to be the
        // record's: indistinguishable from work backgrounded late by the
        // session itself. Hold the truth, signal nothing. A witnessed sweep
        // signals it: the witness names the group the dead worker's.
        // グループの日時を判定するリーダーがおらず、記録のものと言えるほど古いメンバーもいない:
        // セッション自身が後からバックグラウンド化した処理と区別できない。事実は保持し、何もシグナルしない。
        // 目撃ありのスイープではシグナルを送る: 目撃によってそのグループが死んだワーカーのものだと示されるため。
        if (liveness(group.pgid) === 'gone') remaining.delete(group.pgid);
        else unproven.push(group.pgid);
        continue;
      }
    }
    if (liveness(group.pgid) !== 'gone') signal(group.pgid, 'SIGKILL');
    kills.push({ group, proven: prove(group.pgid) });
  }
  // The signalled groups prove concurrently and each spends its own budget:
  // a slow exit no longer consumes the budget owed to everything behind it.
  // シグナルを送ったグループは並行して証明され、それぞれが自分の予算を使う:
  // 遅い終了が後続すべての予算を消費することはもう無い。
  // 【補足】prove() の Promise は上のループで既に開始済み（並行実行）。ここでは順に await して結果を集めるだけ。
  for (const { group, proven } of kills) {
    if (await proven) remaining.delete(group.pgid);
    else unproven.push(group.pgid);
  }

  if (unproven.length === 0) {
    // The stop is proven; the bookkeeping unlink is not what proves it. A
    // failed one is logged and left for the next sweep's retry rather than
    // escalated into an unprovable stop that quarantines the engine.
    // 停止は証明された。記録ファイルの削除は証明そのものではない。削除の失敗はログに残して次回のスイープに
    // 任せ、エンジンを隔離するような「証明不能な停止」には格上げしない。
    try {
      rmSync(workFile, { force: true });
    } catch (error) {
      debugLogger.warn(
        `Managed Runtime ledger ${workFile} could not be removed after a proven stop: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    return 'proven';
  }
  // The ledger of a worker this sweep could not prove stopped is never
  // written: any read the sweep merges from is already stale when the
  // worker's next durable addGroup lands, and the sweep's write would lose
  // that record (the group would then exit unsignalled and unswept). A live
  // worker owns its own file — its writes are the truth and the next sweep
  // re-judges the records this one left. Only a proven-stopped writer's
  // file is rewritten: nobody is left to race.
  // 停止を証明できなかったワーカーの台帳は決して書き込まない: スイープがマージ元にする読み込みは、
  // ワーカーの次の永続的な addGroup が書かれた時点で既に古く、スイープの書き込みはその記録を失わせてしまう
  // （そのグループはシグナルもスイープもされずに抜け出すことになる）。生きているワーカーは自分のファイルを所有し、
  // その書き込みが事実であり、次のスイープがこのスイープの残した記録を再判定する。書き直すのは停止が証明された
  // 書き手のファイルだけ: 競合する相手はもう残っていない。
  if (workerProven) {
    try {
      writeLedgerDocument(workFile, worker, [...remaining.values()]);
    } catch {
      // The previous truth is at least as good as what failed to be written.
      // 以前の事実は、書き込みに失敗した内容と少なくとも同程度には正しい（そのまま残してよい）。
    }
  }
  throw new LedgerSweepUnprovenError(
    workFile,
    unproven,
    `The Managed Runtime ledger ${workFile} names ${
      unproven.length
    } process group(s) that could not be proven stopped: ${unproven.join(', ')}.`,
  );
}

// 【補足】queryProcessTable() の例外を握りつぶして警告ログを出し、undefined（＝同一性なし）を返す版。
function queryTableQuietly(): ReadonlyMap<number, ProcessTableRow> | undefined {
  try {
    return queryProcessTable();
  } catch (error) {
    debugLogger.warn(
      `Managed Runtime ledger sweep could not read the process table: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return undefined;
  }
}

/**
 * Whether the ledger belongs to a Managed child that provably still runs:
 * its `hostPid` answers a process liveness probe AND — whenever the live
 * table is available — its argv holds an ACP host's marker AND the process
 * is old enough to have spawned the worker it is recorded as parenting;
 * any weaker reading holds, because the kill error would land on a live
 * sibling's workers (or sweep a recycled id's host), never on debris
 * nobody owns. Two exceptions: a ledger this process itself parented is
 * its own to sweep — the hold stops a sibling's sweep, never the owner's —
 * and a `hostPid` of 1 holds only with the table's argv to tell an ACP
 * host from init, which is always alive and carries no marker.
 *
 * 日本語
 * 台帳が、まだ動いていると証明できる Managed child のものかどうか: その `hostPid` がプロセスの生存確認に応答し、
 * かつ（プロセス表が使えるときは常に）その argv に ACP ホストの目印があり、かつ記録上の親として
 * ワーカーを起動できるほど古いプロセスであること。それより弱い読み取りなら保留（hold）する。kill の誤りは
 * 誰も所有しない残骸ではなく、生きている兄弟のワーカーに当たる（あるいは再利用 ID のホストを掃除してしまう）ため。
 * 例外が 2 つある: このプロセス自身が親である台帳は自分でスイープしてよい（保留は兄弟のスイープを止めるもので、
 * 所有者のスイープは止めない）。また `hostPid` が 1 の場合は、ACP ホストと init（常に生きていて目印を持たない）を
 * 見分けるために表の argv があるときだけ保留する。
 */
function holdsForLiveHost(
  worker: ManagedRuntimeLedgerWorkerRecord,
  table: ReadonlyMap<number, ProcessTableRow> | undefined,
  now: number,
  alive: (pid: number) => boolean,
): boolean {
  if (worker.hostPid === undefined || worker.hostPid === process.pid) {
    return false;
  }
  // A process probe on the pid itself: the child may lead no group, and an
  // EPERM answer is another uid's process — both are "not ours to judge",
  // never "dead", since only ESRCH ever proves an exit.
  // PID そのものに対するプロセス生存確認: child はグループのリーダーでないかもしれず、EPERM の応答は
  // 別ユーザーのプロセスである — どちらも「死んでいる」ではなく「自分が判定するものではない」。
  // 終了を証明するのは ESRCH だけだからである。
  if (!alive(worker.hostPid)) return false;
  if (table === undefined) return worker.hostPid !== 1;
  const host = table.get(worker.hostPid);
  if (host === undefined || isZombieRow(host)) return false;
  if (
    !host.args.includes('--acp') &&
    !host.args.includes('--experimental-acp')
  ) {
    return false;
  }
  // Genesis needs a date: an undatable host row cannot disprove it spawned
  // the worker — hold rather than touch a possible live sibling.
  // 起源の判定には日時が要る: 日時不明のホスト行では、それがワーカーを起動したことを否定できない —
  // 生きている兄弟かもしれないものに触れるより保留する。
  if (host.runningMs === undefined) return true;
  // A process younger than the worker it is named as parenting is an
  // impostor: the recorded child's id was recycled by some other ACP host.
  // 親とされるワーカーより若いプロセスは偽物: 記録された child の ID が別の ACP ホストに再利用されている。
  return host.runningMs >= recordAgeMs(worker, now) - RECORD_LEAD_SKEW_MS;
}

// 【補足】単一プロセスの生存確認。EPERM（別ユーザーのプロセスで権限なし）も「生存」として扱う。
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errnoCode(error) === 'EPERM';
  }
}

/**
 * The once-per-child sweep of a project's ledger directory: every file whose
 * worker-outlived-child identity the live table can judge is swept; corrupt
 * files and survivors collect into one rejection. A missing directory reads
 * 'absent' — nothing was ever recorded, and nothing was judged either.
 * `onFileJudged` hears about every file this pass itself judged clean, so a
 * caller can pin its own proof to the files it means rather than to anything
 * the directory happened to hold.
 *
 * 日本語
 * child ごとに 1 回行う、プロジェクトの台帳ディレクトリのスイープ: 「ワーカーが child より長生きした」かどうかの
 * 同一性をプロセス表で判定できるファイルはすべてスイープし、壊れたファイルと生き残りは 1 つの reject にまとめる。
 * ディレクトリが無ければ 'absent' — 何も記録されておらず、何も判定もされていない。
 * `onFileJudged` はこのパス自身がクリーンと判定したファイルごとに通知されるので、呼び出し元は
 * ディレクトリにたまたまあったものではなく、自分が意図したファイルに対して証明を紐づけられる。
 * 【補足】managed-runtime-session-worker.ts が子プロセス起動時などに呼ぶ。'.tmp' の残骸は期限を過ぎていれば削除し、
 * '.json' の台帳だけを sweepWorkerLedger() で 1 つずつ判定する。失敗は AggregateError（複数例外の集約）で投げる。
 */
export async function sweepStaleLedgers(
  directory: string,
  options: LedgerSweepOptions = {},
  onFileJudged?: (workFile: string) => void,
): Promise<LedgerSweepVerdict> {
  let entries: Dirent[];
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') return 'absent';
    throw error;
  }
  const failures: Error[] = [];
  // Only a file this pass itself judged clean lets the verdict read
  // 'proven': a directory that held nothing to judge proves nothing about
  // the groups an earlier failure named before its file vanished.
  // このパス自身がクリーンと判定したファイルがある場合だけ 'proven' と判定する: 判定対象が何も無かった
  // ディレクトリは、以前の失敗がファイル消失前に記載していたグループについて何も証明しない。
  let judgedClean = 0;
  for (const entry of entries) {
    // Only what writeLedgerDocument could have made: regular files. A
    // foreign entry named like a ledger — a directory, a socket, a device
    // behind a symlink — is skipped rather than judged, where judging it
    // would abort (rmSync EISDIR) or hang (device read) every future sweep
    // for every genuine ledger sorted after it.
    // writeLedgerDocument が作り得るもの（通常ファイル）だけを対象にする。台帳のような名前の異物
    // （ディレクトリ、ソケット、シンボリックリンク先のデバイス）は判定せず読み飛ばす。判定すると、
    // その後ろに並ぶ本物の台帳すべてについて、以後のスイープが中断（rmSync の EISDIR）したり
    // ハング（デバイスの読み込み）したりするため。
    if (!entry.isFile()) continue;
    const workFile = path.join(directory, entry.name);
    const temporaryName = /\.tmp(?:\..+)?$/.test(entry.name);
    if (temporaryName) {
      // Debris from a crash between write and rename outlives any plausible
      // write stall; a live writer's in-flight staging is milliseconds old
      // and must never be taken for it.
      // 書き込みと rename の間のクラッシュで残った残骸は、あり得るどんな書き込みの停滞よりも長く残る。
      // 生きている書き手の書き込み途中の一時ファイルは数ミリ秒しか経っておらず、決して残骸と取り違えてはならない。
      const ledgerBase = workFile.replace(/\.tmp(?:\..+)?$/, '');
      if (
        !options.skip?.has(ledgerBase) &&
        isOlderThan(workFile, TMP_DEBRIS_AGE_MS)
      ) {
        // Debris that will not delete names no process: a failed unlink is
        // logged, never escalated into an unprovable stop that would
        // quarantine the engine over bookkeeping.
        // 削除できない残骸はどのプロセスも指していない: 削除失敗はログに残すだけで、記録管理の都合で
        // エンジンを隔離するような「証明不能な停止」には格上げしない。
        try {
          rmSync(workFile, { force: true });
        } catch (error) {
          debugLogger.warn(
            `Managed Runtime ledger debris ${workFile} could not be removed: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }
      continue;
    }
    if (!entry.name.endsWith('.json') || options.skip?.has(workFile)) continue;
    try {
      // Each file gets its identity snapshot itself, after its own worker's
      // proof wait; a shared one would age by everything before it.
      // 各ファイルは自分のワーカーの証明待機の後に、自分用の同一性スナップショットを取る。
      // 共有すると、前に処理したものすべての分だけ古くなってしまう。
      if ((await sweepWorkerLedger(workFile, options)) === 'proven') {
        judgedClean += 1;
        onFileJudged?.(workFile);
      }
    } catch (error) {
      failures.push(error as Error);
    }
  }
  if (failures.length > 0) {
    const detail = failures
      .slice(0, 3)
      .map((failure) => {
        const workFile =
          failure instanceof LedgerSweepUnprovenError ||
          failure instanceof LedgerSweepRetiredError
            ? failure.workFile
            : '';
        const message = failure.message;
        return workFile ? `${workFile}: ${message}` : message;
      })
      .join(' | ');
    throw new AggregateError(
      failures,
      `The Managed Runtime ledgers under ${directory} could not be fully swept: ${detail}`,
    );
  }
  return judgedClean > 0 ? 'proven' : 'absent';
}

function isOlderThan(file: string, ageMs: number): boolean {
  try {
    return Date.now() - statSync(file).mtimeMs > ageMs;
  } catch {
    // Unreadable means not fresh debris we can trust to delete either.
    // 読めないということは、安心して削除できる「古い残骸」とも言えないということ。
    return false;
  }
}

/** What one reaper sweep proved about its target. （回収処理（reaper）の 1 回のスイープが対象について証明したこと） */
export type LedgerReaperVerdict =
  /** The remainders are gone: `onProven` fires and the reaper stops. （残りが消滅した: `onProven` が呼ばれ、reaper は停止する） */
  | 'proven'
  /** Still outstanding (a rejection reads the same): retry on the backoff. （まだ残っている（reject も同じ扱い）: バックオフしながら再試行する） */
  | 'unproven'
  /**
   * Never provable — a ledger nobody could read was set aside, so nothing
   * it named can be proven: the reaper stops WITHOUT `onProven`, and the
   * quarantine it armed stands until the child restarts.
   *
   * 日本語
   * 決して証明できない — 誰にも読めない台帳が退避されたので、記載されていたものは証明できない:
   * reaper は `onProven` を呼ばずに停止し、設定された隔離は child が再起動するまで続く。
   */
  | 'terminal';

/**
 * Retries a failed sweep until it proves its remainders gone, then calls
 * `onProven` once. Each retry begins only after the previous one settled: a
 * slow proof never piles retries on top of itself, and a remainder that
 * keeps answering the same way backs off to a bounded cadence — retries
 * that cannot change anything must not cost a `ps` and a signal every
 * second for the lifetime of a quarantine. A sweep that resolves without
 * proving its remainders — a ledger file gone or set aside — is no proof:
 * only the sweep's own verdict lifts. The timer is unref'd: a dying
 * process is not kept alive by the truth another process's startup sweep
 * owns.
 *
 * 日本語
 * 失敗したスイープを、その残りの消滅を証明できるまで再試行し、証明できたら `onProven` を 1 回だけ呼ぶ。
 * 各再試行は前回が確定した後にだけ始まる: 遅い証明の上に再試行が積み重なることはなく、同じ応答を
 * 返し続ける残りに対しては上限付きの間隔までバックオフする — 何も変えられない再試行が、隔離の間ずっと
 * 毎秒 `ps` とシグナルのコストを払ってはならない。残りを証明せずに解決したスイープ（台帳ファイルが消えた、
 * または退避された）は証明ではない: 隔離を解除するのはスイープ自身の判定だけ。タイマーは unref される:
 * 終了しようとしているプロセスを、別プロセスの起動時スイープが所有する事実のために生かし続けることはしない。
 * 【補足】戻り値の stop() で再試行を中止できる。間隔は intervalMs から倍々に増え、maxIntervalMs（既定 30 秒）で頭打ち。
 */
export function startLedgerReaper(
  sweep: () => Promise<LedgerReaperVerdict>,
  onProven: () => void,
  intervalMs: number = LEDGER_WATCH_INTERVAL_MS,
  maxIntervalMs: number = 30_000,
): { stop(): void } {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let interval = intervalMs;
  const tick = async () => {
    let verdict: LedgerReaperVerdict;
    try {
      verdict = await sweep();
    } catch {
      verdict = 'unproven';
    }
    if (stopped) return;
    if (verdict === 'proven') {
      stopped = true;
      onProven();
      return;
    }
    if (verdict === 'terminal') {
      stopped = true;
      return;
    }
    // Retry at the next tick, doubling the wait up to the cap: a resolved
    // 'unproven' backs off exactly like a thrown one.
    // 次の tick で再試行し、待ち時間を上限まで倍にしていく: 正常に返った 'unproven' も、
    // 例外の場合とまったく同じようにバックオフする。
    interval = Math.min(interval * 2, maxIntervalMs);
    timer = setTimeout(() => void tick(), interval);
    timer.unref();
  };
  timer = setTimeout(() => void tick(), interval);
  timer.unref();
  return {
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
    },
  };
}

/**
 * Resolves the worker-side ledger of this process from its environment, when
 * its host named one. A worker that cannot keep the ledger its host will
 * sweep must not start answering calls, so this throws on a write failure.
 *
 * 日本語
 * ホストが台帳を指定していれば、環境変数からこのプロセスのワーカー側台帳を作る。ホストがスイープする
 * 台帳を維持できないワーカーは呼び出しへの応答を始めてはならないので、書き込み失敗時は例外を投げる。
 * 【補足】呼び出し元: packages/cli/src/serve/managed-runtime-attestation-worker.ts。
 */
export function managedRuntimeLedgerFromEnvironment(
  incarnation: string,
): ManagedRuntimeLedger | undefined {
  const workFile = process.env[MANAGED_RUNTIME_LEDGER_ENV];
  if (!workFile) return undefined;
  // The path is for the worker alone: no Shell command it spawns gets to
  // read the name of the file that accounts for it.
  // このパスはワーカー専用: ワーカーが起動する Shell コマンドに、自分を管理するファイル名を読ませない
  // （【補足】環境変数は子プロセスに継承されるため、ここで削除しておく）。
  delete process.env[MANAGED_RUNTIME_LEDGER_ENV];
  return ManagedRuntimeLedger.create({
    workFile,
    worker: {
      pid: process.pid,
      pgid: process.pid,
      // The host's pid as-is, 1 included: a container without an init has
      // the ACP host itself as pid 1, and the sweep's hold tells that host
      // from init by the live table's argv — a dropped record could not.
      // ホストの PID をそのまま記録する（1 も含む）: init の無いコンテナでは ACP ホスト自身が PID 1 であり、
      // スイープの保留判定はプロセス表の argv でそのホストと init を見分ける — 記録を捨てたらそれはできない。
      hostPid: process.ppid,
      incarnation,
      startedAt: Date.now(),
      uptimeMs: os.uptime() * 1000,
    },
  });
}

/** Test hook: the synchronous ps output parser and table builder. （テスト用フック: 同期的な ps 出力パーサーと表の構築関数など。managed-runtime-ledger.test.ts から使う） */
export const testInternals = {
  parseProcessTable,
  readLedgerDocument,
  writeLedgerDocument,
} as const;
