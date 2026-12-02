/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen daemon <start|status|logs|stop|restart|token>` の実装。
// 「デーモン」とはバックグラウンドで常駐する `qwen serve`（HTTP/ACP サーバー）プロセスのこと。
// - start: `qwen serve` を切り離した（detached）子プロセスとして起動し、検出用レコード（discovery record）の
//   公開を待って成功を報告する。--wait ならランタイムの準備完了まで待つ。
// - status / logs / stop / restart / token: 検出用ディレクトリのレコード（packages/cli/src/serve/daemon-discovery.ts）
//   を読んで対象デーモンを特定し、HTTP（/health, /daemon/status）や OS のプロセス情報で状態を調べる。
// PID の再利用や別コンテナ（PID 名前空間）のレコードを誤って操作しないよう、PID 名前空間・プロセス開始時刻・
// コマンドラインを照合してからシグナルを送ったり Bearer トークンを送ったりする点が設計上の要。
// 親コマンド登録は packages/cli/src/commands/register-top-level-commands.ts。
// プロセス照合のヘルパー（listenerIdentityVerified 等）は packages/cli/src/commands/attach.ts からも使われる。

import type { DaemonStatusResponse } from '../serve/daemon-status.js';
import { commandMetadata } from './command-metadata.js';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import type { CommandModule, Argv } from 'yargs';
import {
  currentPidNamespace,
  isProcessAlive,
  readDaemonDiscoveries,
  readDaemonToken,
  removeDaemonDiscovery,
  removeDaemonToken,
  removeStaleDaemonTokens,
  resolveDaemonDiscoveryDir,
  writeDaemonToken,
  type DaemonDiscoveryEntry,
  type DaemonDiscoveryRecord,
} from '../serve/daemon-discovery.js';
import { isFullyQualifiedPath } from '../config/storage-paths-lite.js';
import { isLoopbackBind } from '../serve/loopback-binds.js';
import {
  ignoreBrokenPipe,
  writeStderrLine,
  writeStdoutLine,
} from '../utils/stdioHelpers.js';
import { sanitizeTerminalText } from '../ui/utils/textUtils.js';

// 【補足】タイムアウト/ポーリング間隔の定数群（単位はミリ秒。`1_000` の `_` は数値区切りで値は 1000）。
// HEALTH/DETAIL: /health と /daemon/status の HTTP 待ち時間、STOP: 停止待ち、FOLLOW: logs --follow の監視間隔、
// PROCESS_START_*: レコード記録時刻とプロセス開始時刻の照合許容幅（前 10 分・後 5 秒）、
// START_*: 子プロセスがレコードを公開するまで、START_READY_*: --wait 時のランタイム準備完了まで。
const HEALTH_TIMEOUT_MS = 1_000;
const DETAIL_TIMEOUT_MS = 1_500;
const STOP_TIMEOUT_MS = 10_000;
const STOP_POLL_MS = 100;
const FOLLOW_POLL_MS = 250;
const PROCESS_START_TOLERANCE_MS = 5_000;
const PROCESS_START_LEAD_MS = 10 * 60_000;
const START_TIMEOUT_MS = 30_000;
const START_POLL_MS = 100;
const START_READY_TIMEOUT_MS = 30_000;
const START_READY_POLL_MS = 250;
// How long a published record must stay live and keep answering
// /daemon/status before `daemon start` reports success. The record is written
// from the listener callback, before the deferred runtime graph is built, so a
// startup failure can arrive shortly after it. The window covers that gap, not
// the whole runtime boot that `--wait` owns: a healthy start waits it out
// while the runtime is still booting, and a failure that surfaces after it is
// not observed without `--wait`.
// daemon start が成功を報告する前に、公開された記録のプロセスが生きて /daemon/status に応答し続けるべき時間。
// リスナーのコールバックが記録を書いた後でランタイムの構成を組み立てるため、その直後に起動失敗が判明する場合がある。
// この猶予は両者の間を埋めるもので、ランタイム起動全体は --wait の対象。
// 正常ならランタイムの準備中でも猶予の終了を待ち、それより後に発生する失敗を把握するには --wait が必要。
const START_SETTLE_TIMEOUT_MS = 3_000;
const START_SETTLE_POLL_MS = 100;

// 【補足】文字列リテラルのユニオン型（Java の enum に近いが、実体はただの文字列）。
// running: HTTP 応答あり / unreachable: 応答なしだが死亡とも断定できない / stale: プロセスが消えた古いレコード。
type DaemonHealth = 'running' | 'unreachable' | 'stale';

interface DaemonStatusRow {
  entry: DaemonDiscoveryEntry;
  health: DaemonHealth;
}

interface StatusArgs {
  json?: boolean;
  prune?: boolean;
  detail?: boolean;
}

// 【補足】条件型（conditional type）と mapped type を使った「再帰的にすべてのプロパティを省略可能にする」型。
// オブジェクトならキーごとに `?` を付けて中身にも再帰適用し、プリミティブならそのまま。
// 旧版デーモンが一部項目を返さない可能性があるため、メモリー詳細をこの型で受ける。
// Pick<T, K> は型 T からキー K だけを抜き出すユーティリティ型。
type PartialMemory<T> = T extends object
  ? { [K in keyof T]?: PartialMemory<T[K]> }
  : T;
type DaemonMemoryDetail = PartialMemory<{
  runtime: Pick<DaemonStatusResponse['runtime'], 'process' | 'memory'>;
  limits: Pick<DaemonStatusResponse['limits'], 'memory'>;
}>;

// 【補足】/daemon/status?detail=summary の応答を CLI 表示用に要約した形。summarizeDaemonStatus() が作る。
// starting=true はランタイムがまだ起動中（issue code が daemon_runtime_starting）であることを示す。
interface DaemonDetailSummary extends DaemonMemoryDetail {
  status: string;
  version?: string;
  uptimeMs?: number;
  sessions?: { active: number; admissionInFlight?: number };
  issues: string[];
  starting?: boolean;
}

interface LogsArgs {
  port?: number;
  follow?: boolean;
  lines?: number;
}

interface StopArgs {
  port?: number;
  all?: boolean;
  force?: boolean;
}

interface RestartArgs {
  port?: number;
  token?: string;
  web?: boolean;
  'require-auth'?: boolean;
  force?: boolean;
}

interface StartArgs {
  port?: number;
  hostname: string;
  workspace?: string | string[];
  'conversations-dir'?: string | string[];
  web: boolean;
  'require-auth': boolean;
  token?: string;
  'save-token'?: boolean;
  wait?: boolean;
  json?: boolean;
}

interface TokenArgs {
  port?: number;
  json?: boolean;
  remove?: boolean;
}

// 【補足】ISO 8601 形式の時刻文字列から現在までの経過ミリ秒を返す（解釈できなければ 0、負にはしない）。
function age(iso: string, now = Date.now()): number {
  const started = Date.parse(iso);
  return Number.isFinite(started) ? Math.max(0, now - started) : 0;
}

/**
 * The recorded daemon's process start time: ps's lstart on POSIX, and
 * Get-Process StartTime through PowerShell on Windows. undefined means the
 * start time cannot be established, and callers refuse rather than signal.
 */
// 記録されたデーモンプロセスの開始時刻。
// POSIX では ps の lstart、Windows では PowerShell の Get-Process の StartTime を使う。
// 時刻を確認できなければ undefined を返し、呼び出し側はシグナルの送信を見送る。
// 【補足】spawnSync は外部コマンドを同期実行して終了まで待つ（Java の ProcessBuilder + waitFor に近い）。
// POSIX では LC_ALL=C / LANG=C を指定し、ps の日付出力を英語ロケールに固定して Date.parse で読めるようにする。
// 戻り値は epoch ミリ秒。
export function processStartTime(pid: number): number | undefined {
  if (process.platform === 'win32') {
    const result = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().ToString('o')`,
      ],
      { encoding: 'utf8' },
    );
    if (result.status !== 0 || typeof result.stdout !== 'string') {
      return undefined;
    }
    const parsed = Date.parse(result.stdout.trim());
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  const result = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
    encoding: 'utf8',
    env: { ...process.env, LC_ALL: 'C', LANG: 'C' },
  });
  if (result.status !== 0 || typeof result.stdout !== 'string') {
    return undefined;
  }
  const parsed = Date.parse(result.stdout.trim());
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * A reused PID belongs to a process that started after the daemon wrote its
 * record. The daemon's own process starts before that write, so the check is
 * one-sided on purpose: a slow startup may start well before the record, while
 * a later start cannot be the recorded daemon.
 */
// PID が再利用された場合、そのプロセスの開始はデーモンが記録を書いた後になる。
// デーモン自身は記録より前に開始するので、ここでは意図的に片側だけを調べる。
// 起動が遅ければプロセスは記録よりかなり前に開始しうるが、後から始まったプロセスは記録のデーモンではない。
export function processStartMatchesRecord(
  recordStartedAt: string,
  processStartedAt: number | undefined,
): boolean {
  // 【補足】開始時刻やレコード時刻が不明な場合は「一致しない」と断定できないので true（判定保留）を返す。
  // 許容範囲は [記録時刻 - 10 分, 記録時刻 + 5 秒]。
  // 【注意: 実装との差異】上の JSDoc は「意図的に片側だけ」と説明しているが、実装は
  // PROCESS_START_LEAD_MS による下限も設けた両側チェックになっている（下の行内コメントがその理由を説明）。
  if (processStartedAt === undefined) return true;
  const recorded = Date.parse(recordStartedAt);
  if (!Number.isFinite(recorded)) return true;
  // The daemon starts shortly before it writes the record. A process that
  // started much earlier cannot be it (a pid from another namespace or an
  // older unrelated process), and a later start is a reused pid.
  // デーモンが記録を書くのは起動から間もない時点。
  // はるか前に起動したプロセスなら別の名前空間の同じ PID か無関係の古いプロセスであり、後から起動したなら PID の再利用に当たる。
  return (
    processStartedAt >= recorded - PROCESS_START_LEAD_MS &&
    processStartedAt <= recorded + PROCESS_START_TOLERANCE_MS
  );
}

/** The target's command line, used to reject a pid that only shares the
 * number across a PID namespace. */
// 対象プロセスのコマンドライン。
// 異なる PID 名前空間でたまたま番号だけが一致するプロセスを除くのに使う。
export function processCommand(pid: number): string | undefined {
  if (process.platform === 'win32') {
    const result = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`,
      ],
      { encoding: 'utf8' },
    );
    if (result.status !== 0 || typeof result.stdout !== 'string') {
      return undefined;
    }
    return result.stdout.trim() || undefined;
  }
  const result = spawnSync('ps', ['-o', 'command=', '-p', String(pid)], {
    encoding: 'utf8',
    env: { ...process.env, LC_ALL: 'C', LANG: 'C' },
  });
  if (result.status !== 0 || typeof result.stdout !== 'string') {
    return undefined;
  }
  return result.stdout.trim() || undefined;
}

/**
 * Every process's parent from one snapshot: `ps` on POSIX, CIM on Windows.
 * undefined means the table could not be read.
 */
// 一度のスナップショットで各プロセスの親を調べる。
// POSIX は ps、Windows は CIM を使い、一覧を取得できなければ undefined を返す。
export function processParentTable(): Map<number, number> | undefined {
  const result =
    process.platform === 'win32'
      ? spawnSync(
          'powershell.exe',
          [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId)" }',
          ],
          { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 },
        )
      : spawnSync('ps', ['-A', '-o', 'pid=,ppid='], {
          encoding: 'utf8',
          maxBuffer: 8 * 1024 * 1024,
          env: { ...process.env, LC_ALL: 'C', LANG: 'C' },
        });
  if (result.status !== 0 || typeof result.stdout !== 'string') {
    return undefined;
  }
  // 【補足】各行「PID 親PID」を数値に分解して Map<PID, 親PID> を作る。`pid!` の `!` は
  // 非 null アサーション（undefined でないとコンパイラに伝えるだけで実行時チェックはしない）。
  const parents = new Map<number, number>();
  for (const line of result.stdout.split(/\r?\n/)) {
    const [pid, parent] = line.trim().split(/\s+/).map(Number);
    if (Number.isInteger(pid) && Number.isInteger(parent)) {
      parents.set(pid!, parent!);
    }
  }
  return parents;
}

/** Whether `ancestor` is on `pid`'s parent chain. */
// ancestor が pid から親をたどった先にあるかを調べる。
export function isProcessAncestor(
  ancestor: number,
  pid: number,
  parents: ReadonlyMap<number, number>,
): boolean {
  // 【補足】親をたどるループ。seen で訪問済みを記録し、親子表の循環（PID 再利用で起こりうる）で
  // 無限ループにならないようにする。PID 0 以下（カーネル/ルート）に達したら終了。
  const seen = new Set<number>();
  let current = parents.get(pid);
  while (current !== undefined && current > 0 && !seen.has(current)) {
    if (current === ancestor) return true;
    seen.add(current);
    current = parents.get(current);
  }
  return false;
}

/**
 * Windows has no graceful signal: `process.kill` there is TerminateProcess,
 * which runs no handler and leaves the daemon's children orphaned. The tree is
 * therefore killed as one unit, through the trusted OS-root `taskkill`.
 */
// Windows の process.kill は TerminateProcess で、終了ハンドラーを実行せずデーモンの子プロセスが残る。
// そこで OS の信頼できる場所にある taskkill を使い、ツリーをまとめて終了する。
// 【補足】Windows では force に関係なく taskkill /T（子孫ごと）/F（強制）で終了する。PATH 上の taskkill ではなく
// %SystemRoot%\System32 の絶対パスを使うのは、PATH 汚染で偽の実行ファイルを起動しないため。
// POSIX では SIGTERM（通常終了要求。デーモン側で後始末できる）か SIGKILL（強制終了）を送る。
export function terminateTree(pid: number, force: boolean): void {
  if (process.platform === 'win32') {
    const taskkill = `${process.env['SystemRoot'] ?? 'C:\\Windows'}\\System32\\taskkill.exe`;
    spawnSync(taskkill, ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' });
    return;
  }
  process.kill(pid, force ? 'SIGKILL' : 'SIGTERM');
}

// 【補足】経過時間を「45s / 12m / 3h / 2d」のように最上位の単位 1 つで丸めて表示する。
export function formatDaemonAge(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

// 【補足】デーモンから受け取った文字列を端末に出す前に、制御文字（ANSI エスケープ等）とタブ・改行を除去する。
// 外部由来の値で端末表示や 1 行 1 レコードの出力形式を崩されないための防御。
function sanitize(value: string): string {
  return sanitizeTerminalText(value).replace(/[\t\n]/g, '');
}

/**
 * Whether `record.pid` names the daemon in this process's PID namespace. A
 * record written in another container (or on another kernel) shares only the
 * number: the pid is neither evidence of life nor of death here, and it must
 * never be signalled. A v1 record without the field keeps the pid check.
 */
// 現在のプロセスの PID 名前空間で record.pid がデーモンを指すかを調べる。
// 他のコンテナやカーネルが書いた記録と共通なのは番号だけなので、生存や終了の根拠にせずシグナルも送らない。
// このフィールドのない v1 の記録では従来の PID 確認を行う。
export function pidResolvableHere(
  record: DaemonDiscoveryRecord,
  currentNamespace: string | undefined,
): boolean {
  if (record.pidNamespace === undefined) return true;
  if (currentNamespace === undefined) return false;
  return record.pidNamespace === currentNamespace;
}

/**
 * A discovery record and an answering /health prove that a listener exists,
 * not that it is the daemon that wrote the record: a foreign namespace cannot
 * address the pid, and a recycled pid can answer for an unrelated listener.
 * Only call this when the recorded process is addressable here, alive, and
 * started when the record says it did.
 */
// 検出用の記録があり /health が応答しても、リスナーの存在が分かるだけで、記録を書いたデーモンとまでは確認できない。
// 別の名前空間からはその PID を参照できず、再利用された PID では無関係なリスナーが応答することもある。
// 記録のプロセスをここから参照でき、生存と開始時刻の一致を確認した場合だけ呼ぶ。
export function listenerIdentityVerified(
  record: DaemonDiscoveryRecord,
  currentNamespace: string | undefined = currentPidNamespace(),
  alive: (pid: number) => boolean = isProcessAlive,
  startedAt: (pid: number) => number | undefined = processStartTime,
): boolean {
  // 【補足】引数の既定値に関数を渡しているのは依存性注入（DI）のため。テストで生存判定や開始時刻取得を
  // 差し替えられる。判定は 名前空間一致 → 生存 → 記録時刻が有効 → 開始時刻取得可 → 時刻が整合 の順で、
  // どれか 1 つでも満たさなければ false（＝トークン送信やシグナル送信をしない安全側）。
  if (!pidResolvableHere(record, currentNamespace)) return false;
  if (!alive(record.pid)) return false;
  if (!Number.isFinite(Date.parse(record.startedAt))) return false;
  const started = startedAt(record.pid);
  if (started === undefined) return false;
  return processStartMatchesRecord(record.startedAt, started);
}

// 【補足】レコードの URL の /health に 1 秒タイムアウトで GET し、DaemonHealth を判定する。
// AbortSignal.timeout() は指定時間後に自動で中断される中断シグナル（AbortSignal）。
// redirect: 'manual' はリダイレクトを追わない設定（【推測】別ホストへ誘導されるのを防ぐため）。
// 応答の中身は見ず、「HTTP 応答が返ったか」だけを生存の証拠として使う。
export async function probeHealth(
  record: DaemonDiscoveryRecord,
): Promise<DaemonHealth> {
  const pidResolvable = pidResolvableHere(record, currentPidNamespace());
  try {
    await fetch(new URL('/health', record.url), {
      signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
      redirect: 'manual',
    });
    // Any HTTP answer — including 401 from --require-auth — proves the
    // listener is alive. The recorded pid can only veto that where it is
    // resolvable: inside one namespace another application may have taken a
    // recycled port, while a foreign namespace simply cannot see the pid.
    // --require-auth による 401 を含むどの HTTP 応答でもリスナーの生存が分かる。
    // 記録の PID がそれを否定できるのは、その PID を参照できる場合だけ。
    // 同じ名前空間なら再利用されたポートに別のアプリケーションが応答している可能性があるが、別の名前空間からはそもそも PID が見えない（ので否定の根拠にならない）。
    return pidResolvable && !isProcessAlive(record.pid) ? 'stale' : 'running';
  } catch {
    // The same asymmetry guards the record: an addressable pid that is gone
    // is stale, but a pid this namespace cannot resolve says nothing.
    // 記録の扱いにも同じ判断を使う。
    // 参照可能な PID が消えていれば古い記録だが、この名前空間から参照できない PID については判定できない。
    return pidResolvable && !isProcessAlive(record.pid)
      ? 'stale'
      : 'unreachable';
  }
}

// 【補足】値が「空でない普通のオブジェクト」ならそのまま返し、null・配列・空オブジェクト・プリミティブなら undefined。
function nonemptyStatusObject(
  value: unknown,
): Record<string, unknown> | undefined {
  return value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).length > 0
    ? (value as Record<string, unknown>)
    : undefined;
}

// 【補足】/daemon/status の JSON（型が信用できない unknown）を検証しながら DaemonDetailSummary に要約する。
// v=1 かつ status が文字列でなければ undefined（非対応の応答）。各項目は typeof で型を確かめたものだけ採用し、
// `...(条件 ? { key } : {})` の条件付きスプレッドで「値があるときだけプロパティを追加」している。
// `(issue): issue is Record<...> => ...` は型ガード関数で、filter 後の配列要素の型を絞り込む。
// 外部プロセスの応答なので、旧版・壊れた応答でも例外を出さずに表示できることを優先している。
export function summarizeDaemonStatus(
  value: unknown,
): DaemonDetailSummary | undefined {
  if (value === null || typeof value !== 'object') return undefined;
  const response = value as Record<string, unknown>;
  if (response['v'] !== 1 || typeof response['status'] !== 'string') {
    return undefined;
  }
  const daemon =
    response['daemon'] !== null && typeof response['daemon'] === 'object'
      ? (response['daemon'] as Record<string, unknown>)
      : undefined;
  const runtime =
    response['runtime'] !== null && typeof response['runtime'] === 'object'
      ? (response['runtime'] as Record<string, unknown>)
      : undefined;
  const rawSessions = runtime?.['sessions'];
  const sessions =
    rawSessions !== null && typeof rawSessions === 'object'
      ? (rawSessions as Record<string, unknown>)
      : undefined;
  const issueRecords = Array.isArray(response['issues'])
    ? response['issues'].filter(
        (issue): issue is Record<string, unknown> =>
          issue !== null && typeof issue === 'object',
      )
    : [];
  const issues = issueRecords
    .map((issue) => issue['message'])
    .filter((message): message is string => typeof message === 'string');
  const starting = issueRecords.some(
    (issue) => issue['code'] === 'daemon_runtime_starting',
  );
  // Preserve only the endpoint's established memory subtrees, not the rest
  // of the runtime/limits diagnostics. Older daemons may omit any of them.
  // エンドポイントで以前から提供しているメモリー関連の項目だけを残す。
  // ランタイムや制限値の診断全体は含めない。
  // 旧版ではこれらの項目が欠けていることもある。
  const process = nonemptyStatusObject(runtime?.['process']);
  const memory = nonemptyStatusObject(runtime?.['memory']);
  const limits = nonemptyStatusObject(response['limits']);
  const memoryLimits =
    limits?.['memory'] === null
      ? null
      : nonemptyStatusObject(limits?.['memory']);
  const memoryDetail = {
    ...(process || memory
      ? {
          runtime: {
            ...(process ? { process } : {}),
            ...(memory ? { memory } : {}),
          },
        }
      : {}),
    ...(memoryLimits !== undefined ? { limits: { memory: memoryLimits } } : {}),
  } as DaemonMemoryDetail;
  const version = daemon?.['qwenCodeVersion'];
  const uptimeMs = daemon?.['uptimeMs'];
  const active = sessions?.['active'];
  const admissionInFlight = sessions?.['admissionInFlight'];
  return {
    ...memoryDetail,
    status: response['status'],
    ...(typeof version === 'string' ? { version } : {}),
    ...(typeof uptimeMs === 'number' ? { uptimeMs } : {}),
    ...(typeof active === 'number'
      ? {
          sessions: {
            active,
            ...(typeof admissionInFlight === 'number'
              ? { admissionInFlight }
              : {}),
          },
        }
      : {}),
    issues,
    ...(starting ? { starting: true } : {}),
  };
}

// 【補足】要約を取得できており（文字列＝エラー説明ではない）、status が error でなく、起動中でもなければ準備完了。
// 戻り値型 `detail is DaemonDetailSummary` は型述語で、true のとき呼び出し側で detail の型が絞り込まれる。
export function isDaemonReady(
  detail: DaemonDetailSummary | string,
): detail is DaemonDetailSummary {
  return (
    typeof detail !== 'string' &&
    detail.status !== 'error' &&
    detail.starting !== true
  );
}

// 【補足】/daemon/status?detail=summary を取得して要約を返す。失敗時は例外ではなく理由の文字列を返す
// （戻り値のユニオン型 `DaemonDetailSummary | string` で成功/失敗を表す）。
// Bearer 認証のデーモンには tokenOverride か環境変数 QWEN_SERVER_TOKEN を送るが、allowToken=false
// （リスナーの身元未確認）なら送らない。PID 再利用で別プロセスがポートを握っている場合に、
// 秘密のトークンを第三者へ渡してしまうのを防ぐため。
export async function fetchDaemonDetail(
  record: DaemonDiscoveryRecord,
  allowToken: boolean,
  tokenOverride?: string,
): Promise<DaemonDetailSummary | string> {
  const token =
    record.auth === 'bearer'
      ? tokenOverride?.trim() || process.env['QWEN_SERVER_TOKEN']?.trim()
      : undefined;
  if (token && !allowToken) {
    return 'listener identity unverified; not sending QWEN_SERVER_TOKEN';
  }
  try {
    const response = await fetch(
      new URL('/daemon/status?detail=summary', record.url),
      {
        signal: AbortSignal.timeout(DETAIL_TIMEOUT_MS),
        redirect: 'manual',
        ...(token ? { headers: { Authorization: `Bearer ${token}` } } : {}),
      },
    );
    if (response.status === 401 || response.status === 403) {
      return 'auth required; set QWEN_SERVER_TOKEN';
    }
    if (!response.ok) {
      return `status endpoint returned HTTP ${response.status}`;
    }
    const summary = summarizeDaemonStatus(await response.json());
    return summary ?? 'invalid status response';
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

// 【補足】`daemon start --wait` 用。期限まで pollMs ごとに状態を取得し、準備完了になるまで待つ。
// 各周回の前後でプロセスの身元（listenerIdentityVerified）を確かめ、途中で終了・入れ替わったら即失敗を返す。
// 期限切れなら最後に得た結果（要約または理由文字列）を返す。
// `await new Promise((resolve) => setTimeout(resolve, pollMs))` は Java の Thread.sleep に相当する非同期の待機。
export async function waitForDaemonReady(
  record: DaemonDiscoveryRecord,
  token: string | undefined,
  timeoutMs: number = START_READY_TIMEOUT_MS,
  pollMs: number = START_READY_POLL_MS,
  fetchDetail: (
    record: DaemonDiscoveryRecord,
    allowToken: boolean,
  ) => Promise<DaemonDetailSummary | string> = (candidate, allowToken) =>
    fetchDaemonDetail(candidate, allowToken, token),
  identityVerified: () => boolean = () => listenerIdentityVerified(record),
): Promise<DaemonDetailSummary | string> {
  const deadline = Date.now() + timeoutMs;
  let result: DaemonDetailSummary | string = 'daemon status unavailable';
  while (true) {
    if (!identityVerified()) {
      return 'daemon process exited before readiness';
    }
    result = await fetchDetail(record, true);
    if (isDaemonReady(result)) {
      return identityVerified()
        ? result
        : 'daemon process exited before readiness';
    }
    if (Date.now() >= deadline) return result;
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

/**
 * Whether a published record belongs to a daemon that is still coming up:
 * - `exited`: the child is gone, or its runtime reported an error;
 * - `starting`: the daemon answers that its runtime is still coming up, so
 *   `start` keeps its published-record contract and reports success;
 * - `serving`: the runtime is mounted.
 */
// 公開された記録のデーモンがどこまで起動したかを表す。
// exited は子プロセスが終了したかランタイムがエラーを返した状態。
// starting は準備中という応答があり、start は記録が公開された時点で成功を返す従来の動作を維持する。
// serving はランタイムが組み込まれた状態。
export type DaemonStartupSettlement = 'serving' | 'starting' | 'exited';

export function classifyDaemonStartupSettlement(
  detail: DaemonDetailSummary | string,
  exited: boolean,
): DaemonStartupSettlement {
  if (exited) return 'exited';
  // A status summary means the listener answered. An `error` summary is the
  // runtime reporting that it failed, which is the failure `start` must not
  // hide; any other summary keeps the published-record contract unless the
  // runtime had already mounted.
  // 状態の要約を取得できればリスナーが応答したと分かる。
  // error はランタイム自身が報告した失敗で、start からも伝える必要がある。
  // ランタイムがすでに組み込まれている場合を除き、それ以外の要約では記録公開時点の従来の動作を維持する。
  if (typeof detail !== 'string' && detail.status === 'error') return 'exited';
  return isDaemonReady(detail) ? 'serving' : 'starting';
}

/**
 * Watch a published record for the short grace window: the process must stay
 * up and keep answering /daemon/status. A dead pid or a runtime error summary
 * fails immediately; a runtime that is still booting when the window closes is
 * reported as `starting` rather than as a failure. A probe that cannot read the
 * summary (including a bearer record without a verified token) also counts as
 * still starting, so only process liveness applies there.
 */
// 記録公開後の短い猶予中に、プロセスの生存と /daemon/status への継続した応答を確かめる。
// PID が消えたかランタイムがエラーを返したら直ちに失敗とし、猶予終了時に準備中なら starting とする。
// 確認済みトークンがない Bearer 認証の記録など、状態の要約を読めない場合も準備中とみなし、プロセスの生存だけで判断する。
export async function awaitDaemonStartupSettled(
  record: DaemonDiscoveryRecord,
  child: Pick<ChildProcess, 'exitCode' | 'signalCode'>,
  timeoutMs: number = START_SETTLE_TIMEOUT_MS,
  pollMs: number = START_SETTLE_POLL_MS,
  probe: (
    record: DaemonDiscoveryRecord,
  ) => Promise<DaemonDetailSummary | string> = (candidate) =>
    fetchDaemonDetail(candidate, false),
  alive: (pid: number) => boolean = isProcessAlive,
): Promise<DaemonStartupSettlement> {
  // 【補足】died() は子プロセスの終了コード/終了シグナルが設定されたか、PID が消えたかを判定する。
  // probe の await 中に死ぬこともあるため、取得前・分類時・結果返却前の各時点で毎回確認している。
  const died = (): boolean =>
    child.exitCode !== null || child.signalCode !== null || !alive(record.pid);
  const deadline = Date.now() + timeoutMs;
  while (true) {
    if (died()) return 'exited';
    const settlement = classifyDaemonStartupSettlement(
      await probe(record),
      died(),
    );
    if (settlement !== 'starting') {
      return died() ? 'exited' : settlement;
    }
    if (Date.now() >= deadline) {
      // Out of window: an answering daemon keeps the published-record contract
      // `start` has without `--wait`.
      // 猶予が過ぎてもデーモンが応答していれば、--wait を使わない start で従来どおり記録公開をもって成功とする。
      return 'starting';
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

// 【補足】`daemon status --detail` の 1 行表示を作る。例:
// `qwen daemon: port 4170: status=ok version=0.x uptime=3h sessions=2(+1 admitting) issues=0`
// デーモン由来の文字列は sanitize() を通す。
export function formatDaemonDetail(
  record: DaemonDiscoveryRecord,
  detail: DaemonDetailSummary | string,
): string {
  if (typeof detail === 'string') {
    return `qwen daemon: port ${record.port}: detail unavailable: ${sanitize(detail)}`;
  }
  const uptime =
    detail.uptimeMs === undefined
      ? 'unknown'
      : formatDaemonAge(detail.uptimeMs);
  const sessions =
    detail.sessions === undefined
      ? ''
      : ` sessions=${detail.sessions.active}` +
        (detail.sessions.admissionInFlight === undefined
          ? ''
          : `(+${detail.sessions.admissionInFlight} admitting)`);
  return (
    `qwen daemon: port ${record.port}: status=${sanitize(detail.status)}` +
    ` version=${sanitize(detail.version ?? 'unknown')} uptime=${uptime}` +
    `${sessions} issues=${detail.issues.length}`
  );
}

// 【補足】操作対象のデーモンを選ぶ規則: --port 指定ならそのポートのもの、--all なら全件、
// 指定なしで登録が 1 件だけならそれ、複数あれば空配列（曖昧なので選ばない）。
// 空になった理由の説明は selectionError() が作る。
export function selectDaemonEntries(
  entries: readonly DaemonDiscoveryEntry[],
  options: { port?: number; all?: boolean },
): DaemonDiscoveryEntry[] {
  if (options.port !== undefined) {
    return entries.filter((entry) => entry.record.port === options.port);
  }
  if (options.all === true) {
    return [...entries];
  }
  if (entries.length === 1) {
    return [entries[0]!];
  }
  return [];
}

function selectionError(
  entries: readonly DaemonDiscoveryEntry[],
  options: { port?: number; all?: boolean },
): string | undefined {
  if (options.port !== undefined) {
    return entries.some((entry) => entry.record.port === options.port)
      ? undefined
      : `No daemon is registered on port ${options.port}.`;
  }
  if (options.all === true) return undefined;
  if (entries.length > 1) {
    return (
      `${entries.length} daemons are registered; pass --port <port> ` +
      'or --all to choose one.'
    );
  }
  return undefined;
}

// 【補足】テキストの末尾 count 行を返す（末尾の改行で生じる空行は除く）。CRLF にも対応。
export function tailLines(text: string, count: number): string[] {
  const lines = text.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines.slice(-count);
}

// 【補足】レコードに logPath が無い（旧版デーモン等）場合のログの既定位置。
// 検出用ディレクトリの親の下の debug/daemon/daemon.log。
function fallbackLogPath(): string {
  return path.join(
    path.dirname(resolveDaemonDiscoveryDir()),
    'debug',
    'daemon',
    'daemon.log',
  );
}

function logPathFor(record: DaemonDiscoveryRecord): string {
  return record.logPath && record.logPath.length > 0
    ? record.logPath
    : fallbackLogPath();
}

// 【補足】PID が消えるまで STOP_POLL_MS ごとに確認し、期限内に終了したら true を返す。
async function waitForExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, STOP_POLL_MS));
  }
  return !isProcessAlive(pid);
}

// 【補足】デーモン（`serve`）や restart の stop/start 段階として起動する CLI 本体の場所を決める（handleStart / handleRestart から使う）。環境変数 QWEN_CLI_ENTRY があれば優先し、
// なければ現在のプロセスのスクリプト（process.argv[1]）を使う。
function resolveCliEntry(): string | undefined {
  const configured = process.env['QWEN_CLI_ENTRY'];
  if (configured) return path.resolve(configured);
  const entry = process.argv[1];
  return entry ? path.resolve(entry) : undefined;
}

function isJavaScriptEntry(entry: string): boolean {
  return /\.(?:c|m)?js$|\.tsx?$/i.test(entry);
}

// 【補足】子プロセスとして起動する `serve` のコマンドラインを組み立てる。
// エントリが .js/.cjs/.mjs/.ts/.tsx なら Node 実行ファイル（process.execPath）＋現在の Node オプション
// （process.execArgv。例: tsx ローダー）＋スクリプトで起動し、それ以外（単一バイナリ等）は直接実行する。
// --no-token-qr は QR コード表示の抑止（バックグラウンドでは見る人がいないため）。
export function buildDaemonStartArgs(options: {
  entry: string;
  port: number;
  hostname: string;
  workspaces: readonly string[];
  conversationsDir?: string;
  web: boolean;
  requireAuth: boolean;
}): { command: string; args: string[] } {
  const childArgs = [
    'serve',
    '--port',
    String(options.port),
    '--hostname',
    options.hostname,
    '--no-token-qr',
  ];
  if (!options.web) childArgs.push('--no-web');
  if (options.requireAuth) childArgs.push('--require-auth');
  if (options.conversationsDir !== undefined) {
    childArgs.push('--conversations-dir', options.conversationsDir);
  }
  for (const workspace of options.workspaces) {
    childArgs.push('--workspace', workspace);
  }
  return isJavaScriptEntry(options.entry)
    ? {
        command: process.execPath,
        args: [...process.execArgv, options.entry, ...childArgs],
      }
    : { command: options.entry, args: childArgs };
}

export function formatDaemonStartSummary(
  record: DaemonDiscoveryRecord,
): string {
  return [
    `qwen daemon: started pid ${record.pid} on ${record.url}`,
    `qwen daemon: workspace ${record.primaryWorkspace}`,
    `qwen daemon: logs ${logPathFor(record)}`,
    `qwen daemon: stop with \`qwen daemon stop --port ${record.port}\``,
  ].join('\n');
}

// 【補足】デーモンを起動するとき子プロセスの環境変数から削除するキー。起動元 CLI セッションの ID や
// 内部用トークン・ソケットを引き継ぐと、デーモンが起動元セッションの一部として振る舞ったり、
// 秘密情報が漏れたりするため。`as const` で readonly なリテラル型のタプルになる。
const START_ENV_DROP = [
  'QWEN_CODE_CLI',
  'QWEN_CODE_NO_RELAUNCH',
  'QWEN_CODE_SESSION_ID',
  'QWEN_CODE_PROMPT_ID',
  'QWEN_CODE_PROJECT_DIR',
  'QWEN_CODE_SERVE',
  // A daemon started from inside a Managed session is a new independent
  // daemon, not a Hosted Harness worker; it must not inherit the attribution.
  // Managed セッションから起動しても、新しいデーモンは独立しており Hosted Harness のワーカーではない。
  // 起動元への帰属情報を引き継がない。
  'QWEN_CODE_MANAGED_RUNTIME',
  'QWEN_CODE_AGENT_ID',
  'QWEN_DAEMON_TOKEN',
  'QWEN_CODE_MESSAGING_TOKEN',
  'QWEN_CODE_MESSAGING_SOCKET',
] as const;

// 【補足】起動失敗ログ（start-*.log）の保持期間。24 時間。
const START_LOG_MAX_AGE_MS = 24 * 60 * 60_000;

/**
 * Resolve a runtime/config directory against the launching directory unless
 * it is already fully qualified. On Windows, `\runtime` and `/runtime` are
 * absolute but depend on the current drive, so only drive-letter and UNC
 * forms are fixed.
 */
// 完全修飾されていないランタイムや設定のディレクトリは、起動時のディレクトリを基準に解決する。
// Windows の `\runtime` や `/runtime` は絶対パスだが現在のドライブに依存するので、ドライブ文字か UNC の形式だけを固定済みとみなす。
export function resolveStartEnvPath(
  value: string | undefined,
  cwd: string,
  pathApi: Pick<typeof path, 'isAbsolute' | 'resolve'> = path,
  fullyQualified: (candidate: string) => boolean = isFullyQualifiedPath,
): string | undefined {
  if (value === undefined) return undefined;
  // An explicit empty value is meaningful: the environment bootstrap uses
  // Object.hasOwn to distinguish it from an unset variable.
  // 明示的な空文字列にも意味があり、環境の初期化処理は Object.hasOwn で未設定と区別する。
  if (value === '') return '';
  // 【補足】`~` 始まりはホームディレクトリ展開を子プロセス側に任せるため、そのまま渡す。
  if (value === '~' || value.startsWith('~/') || value.startsWith('~\\')) {
    return value;
  }
  return fullyQualified(value) ? value : pathApi.resolve(cwd, value);
}

/**
 * The child is a new daemon, not a worker of the session that launched it.
 * Drop the parent's session/worker bindings and every private marker, then
 * pin relative runtime directories to the launching directory so the parent
 * and child keep using the same discovery/config namespace after the child
 * changes its cwd to the workspace. The operator's model/auth environment is
 * kept.
 */
// 子プロセスで起動するのは独立したデーモンであり、起動元セッションのワーカーではない。
// 親のセッション・ワーカーへのひも付けと内部マーカーを外す。
// 子が作業ディレクトリをワークスペースに変更しても検出や設定で親と同じ名前空間を参照できるよう、相対指定のランタイムディレクトリは起動時のディレクトリに固定する。
// 運用者のモデル・認証関連の環境は保持する。
export function buildDaemonStartEnv(
  env: NodeJS.ProcessEnv,
  token: string | undefined,
  cwd: string = process.cwd(),
): NodeJS.ProcessEnv {
  // 【補足】手順: 1) env をコピー（元の process.env は変更しない） 2) START_ENV_DROP と QWEN_CODE_PRIVATE_*
  // を削除 3) QWEN_RUNTIME_DIR / QWEN_HOME の相対パスを cwd 基準で絶対化 4) token があれば QWEN_SERVER_TOKEN に設定。
  const child = { ...env };
  for (const key of START_ENV_DROP) {
    delete child[key];
  }
  for (const key of Object.keys(child)) {
    if (key.startsWith('QWEN_CODE_PRIVATE_')) {
      delete child[key];
    }
  }
  for (const key of ['QWEN_RUNTIME_DIR', 'QWEN_HOME'] as const) {
    const resolved = resolveStartEnvPath(child[key], cwd);
    if (resolved === undefined) {
      delete child[key];
    } else {
      child[key] = resolved;
    }
  }
  if (token) child['QWEN_SERVER_TOKEN'] = token;
  return child;
}

/**
 * Remove startup logs left by failed starts after a retention window.
 */
// 起動失敗時に残ったログは、保持期間を過ぎてから削除する。
export function sweepStaleStartLogs(dir: string, now = Date.now()): void {
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!name.startsWith('start-') || !name.endsWith('.log')) continue;
      const file = path.join(dir, name);
      try {
        if (now - fs.statSync(file).mtimeMs > START_LOG_MAX_AGE_MS) {
          fs.rmSync(file, { force: true });
        }
      } catch {
        // Best-effort sweep.
        // 可能な範囲で後始末する。
      }
    }
  } catch {
    // The discovery directory may not exist yet.
    // 検出用ディレクトリはまだ作成されていないことがある。
  }
}

// 【補足】--workspace の各値を絶対パス化し、serve 本体と同じ検証・正規化（validateAndCanonicalizeWorkspaceInput）
// を通す。run-qwen-serve.js は重いモジュールなので、必要時だけ動的 import する。
// 不正なワークスペースはここで例外となり、子プロセスを起動する前に失敗できる。
export async function canonicalizeStartWorkspaces(
  rawWorkspaces: readonly string[],
): Promise<string[]> {
  const { validateAndCanonicalizeWorkspaceInput } = await import(
    '../serve/run-qwen-serve.js'
  );
  return rawWorkspaces.map((workspace) =>
    validateAndCanonicalizeWorkspaceInput(path.resolve(workspace)),
  );
}

// 【補足】起動失敗時に、子プロセスのログの末尾 40 行を stderr に出して原因の手がかりにする。
async function printStartLogTail(file: string): Promise<void> {
  try {
    const text = await fsp.readFile(file, 'utf8');
    for (const line of tailLines(text, 40)) {
      writeStderrLine(line);
    }
  } catch {
    // The spawn may fail before the log has any content.
    // 起動に失敗した時点ではログがまだ空のことがある。
  }
}

// 【補足】`qwen daemon start` の本体。処理の流れ:
//  1. 引数検証: --conversations-dir の重複、CLI エントリの特定、ワークスペースの正規化。
//  2. 認証まわりの検証: --require-auth / --save-token はトークン必須。ループバック以外（外部公開）の
//     bind もトークン必須。--token はプロセス一覧（ps）から見えるので環境変数を推奨する警告を出す。
//  3. 同じ主ワークスペースのデーモンが既に動いていれば（--port 指定時を除き）拒否。
//  4. 検出用ディレクトリに起動ログ start-<この CLI の pid>-<時刻>.log を作り、`serve` を detached で spawn。
//  5. 子の PID を持つ検出用レコードが現れるまで最大 30 秒ポーリング。
//  6. レコードが出たら: 古いトークンを掃除し、--save-token なら保存、--wait なら準備完了を待ち、
//     そうでなければ短い猶予（awaitDaemonStartupSettled）で即死しないかを確認。結果を表示する。
//  7. 失敗時は起動ログの末尾を表示して終了コード 1。成功時は起動ログを削除する。
// エラーは process.exit() ではなく process.exitCode = 1 を設定して return する（【推測】出力のフラッシュを妨げないため）。
async function handleStart(argv: StartArgs): Promise<void> {
  ignoreBrokenPipe();
  const conversationsDir = argv['conversations-dir'];
  if (Array.isArray(conversationsDir)) {
    writeStderrLine('qwen daemon: pass --conversations-dir once.');
    process.exitCode = 1;
    return;
  }
  const entry = resolveCliEntry();
  if (!entry) {
    writeStderrLine(
      'qwen daemon: cannot determine the CLI entry; run `qwen serve` directly.',
    );
    process.exitCode = 1;
    return;
  }

  // 【補足】yargs は同じオプションが複数回指定されると配列、1 回なら文字列を渡すので両方に対応する。
  // 未指定ならカレントディレクトリを唯一のワークスペースとする。先頭が主ワークスペース（primary）になる。
  const rawWorkspaces = Array.isArray(argv.workspace)
    ? argv.workspace
    : argv.workspace
      ? [argv.workspace]
      : [process.cwd()];
  let workspaces: string[];
  try {
    workspaces = await canonicalizeStartWorkspaces(rawWorkspaces);
  } catch (error) {
    writeStderrLine(
      `qwen daemon: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
    return;
  }

  const hostname = argv.hostname;
  const port = argv.port ?? 4170;
  const token =
    argv.token?.trim() || process.env['QWEN_SERVER_TOKEN']?.trim() || undefined;
  if (argv['require-auth'] && !token) {
    writeStderrLine(
      'qwen daemon: --require-auth requires --token or QWEN_SERVER_TOKEN.',
    );
    process.exitCode = 1;
    return;
  }
  if (argv['save-token'] && !token) {
    writeStderrLine(
      'qwen daemon: --save-token requires --token or QWEN_SERVER_TOKEN.',
    );
    process.exitCode = 1;
    return;
  }
  if (!isLoopbackBind(hostname) && !token) {
    writeStderrLine(
      'qwen daemon: a non-loopback bind requires QWEN_SERVER_TOKEN; ' +
        'run `qwen serve` directly if you want an ephemeral token.',
    );
    process.exitCode = 1;
    return;
  }
  if (argv.token) {
    writeStderrLine(
      'qwen daemon: --token is visible in this shell process list; prefer QWEN_SERVER_TOKEN.',
    );
  }

  // 【補足】重複起動の検出。レコードが残っていても PID が死んでいる・PID が再利用されている場合は
  // 「動いていない」とみなす（processStartMatchesRecord で開始時刻を照合）。
  const primary = workspaces[0]!;
  const existing = readDaemonDiscoveries().entries.find(
    (candidate) =>
      candidate.record.primaryWorkspace === primary &&
      isProcessAlive(candidate.record.pid) &&
      processStartMatchesRecord(
        candidate.record.startedAt,
        processStartTime(candidate.record.pid),
      ),
  );
  if (existing && argv.port === undefined) {
    writeStderrLine(
      `qwen daemon: a daemon is already running for ${primary} on port ${existing.record.port}; pass --port to start another.`,
    );
    process.exitCode = 1;
    return;
  }

  // 【補足】ディレクトリは所有者のみアクセス可（0o700）、起動ログも所有者のみ読み書き可（0o600）で作る。
  // ログのファイルディスクリプタを子の stdout/stderr に渡すため、同期 API（openSync）で開いている。
  const logDir = resolveDaemonDiscoveryDir();
  fs.mkdirSync(logDir, { recursive: true, mode: 0o700 });
  sweepStaleStartLogs(logDir);
  const startLog = path.join(logDir, `start-${process.pid}-${Date.now()}.log`);
  const logFd = fs.openSync(startLog, 'a', 0o600);
  const { command, args } = buildDaemonStartArgs({
    entry,
    port,
    hostname,
    workspaces,
    conversationsDir,
    web: argv.web,
    requireAuth: argv['require-auth'],
  });
  const env = buildDaemonStartEnv(process.env, token);
  // 【補足】spawn のオプション: cwd=主ワークスペース、detached=true で親（この CLI）から切り離した
  // 別プロセスグループにし、stdin は無視、stdout/stderr は起動ログへ。windowsHide でコンソール窓を出さない。
  // 子にファイルディスクリプタを渡した後は親側で閉じてよい（子は複製を保持している）。
  // ReturnType<typeof spawn> は「spawn 関数の戻り値の型」を取り出す型演算（ChildProcess と同じ）。
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(command, args, {
      cwd: primary,
      env,
      detached: true,
      stdio: ['ignore', logFd, logFd],
      windowsHide: true,
    });
  } catch (error) {
    fs.closeSync(logFd);
    writeStderrLine(
      `qwen daemon: could not spawn the daemon: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    process.exitCode = 1;
    return;
  }
  fs.closeSync(logFd);

  if (child.pid === undefined) {
    writeStderrLine('qwen daemon: the daemon process did not start.');
    process.exitCode = 1;
    return;
  }
  // 【補足】unref() で、子プロセスが生きていても親のイベントループが終了を待たないようにする
  // （これにより `daemon start` コマンド自体はすぐ終了でき、デーモンだけが残る）。
  // 'error' イベント（実行ファイルが見つからない等）は非同期に届くので、変数に記録して下のループで確認する。
  child.unref();

  let spawnError: Error | undefined;
  child.once('error', (error) => {
    spawnError = error;
  });

  // The record pid is the spawned child: serve blocks in blockForever() after
  // its listener is ready, so the CLI relaunch path cannot replace it.
  // 記録の PID は起動した子プロセスを指す。
  // serve はリスナーの準備後に blockForever() で待つため、CLI の再起動（relaunch）経路がこのプロセスを別プロセスに置き換えることはない。
  const deadline = Date.now() + START_TIMEOUT_MS;
  let record: DaemonDiscoveryRecord | undefined;
  while (Date.now() < deadline) {
    if (spawnError) break;
    record = readDaemonDiscoveries().entries.find(
      (candidate) => candidate.record.pid === child.pid,
    )?.record;
    if (record) break;
    if (child.exitCode !== null || child.signalCode !== null) break;
    await new Promise((resolve) => setTimeout(resolve, START_POLL_MS));
  }

  if (record) {
    // 【補足】同じポートで過去のデーモン（別 PID）用に保存されたトークンを削除し、--save-token 指定時は今回の PID に紐づけて保存する。
    // `token!` は --save-token 時にトークン必須を検証済みなので非 null アサーションで済ませている。
    removeStaleDaemonTokens(record.port, record.pid);
    if (argv['save-token']) {
      try {
        writeDaemonToken(record.port, record.pid, token!);
      } catch (error) {
        writeStderrLine(
          `qwen daemon: could not persist the token: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        process.exitCode = 1;
        return;
      }
    }
    const ready =
      argv.wait === true ? await waitForDaemonReady(record, token) : undefined;
    const readyFailed = ready !== undefined && !isDaemonReady(ready);
    // The record is published from the listener callback, before the daemon
    // starts its runtime graph, so a record alone does not mean the daemon
    // will serve. Without --wait, give it a short grace window to either
    // survive it or fail it, instead of reporting a start that cannot be
    // stopped because the process is already gone.
    // 記録を公開するのはリスナーのコールバックで、その後にデーモンがランタイムを構築する。
    // そのため記録があるだけではサービスを提供するとは限らない。すでに終了して停止もできないものを起動成功と報告しないよう、--wait なしでも短い猶予を設けて生き残るか失敗するかを確かめる。
    const settled: DaemonStartupSettlement | undefined =
      ready !== undefined
        ? undefined
        : await awaitDaemonStartupSettled(record, child);
    const startupFailed = readyFailed || settled === 'exited';

    // 【補足】--json 指定時は、起動の成否に関わらず機械可読な JSON を 1 行出力する（失敗は終了コードで判別）。
    if (argv.json === true) {
      writeStdoutLine(
        JSON.stringify({
          pid: record.pid,
          port: record.port,
          url: record.url,
          workspaces: record.workspaces,
          primaryWorkspace: record.primaryWorkspace,
          logPath: logPathFor(record),
        }),
      );
    } else if (!startupFailed) {
      writeStdoutLine(formatDaemonStartSummary(record));
    }

    if (startupFailed) {
      const gone =
        child.exitCode !== null ||
        child.signalCode !== null ||
        !isProcessAlive(record.pid);
      if (gone) {
        writeStderrLine(
          `qwen daemon: daemon pid ${record.pid} exited during runtime startup; the daemon did not start.`,
        );
      } else if (readyFailed) {
        writeStderrLine(
          `qwen daemon: daemon pid ${record.pid} is running but did not report ready within ${
            START_READY_TIMEOUT_MS / 1000
          }s.`,
        );
        if (typeof ready === 'string') {
          writeStderrLine(`qwen daemon: ${ready}`);
        }
      } else {
        writeStderrLine(
          `qwen daemon: daemon pid ${record.pid} reported a runtime startup error; the daemon did not serve.`,
        );
      }
    }

    if (startupFailed) {
      writeStderrLine(`qwen daemon: startup log: ${startLog}`);
      await printStartLogTail(startLog);
      process.exitCode = 1;
      return;
    }

    try {
      fs.rmSync(startLog, { force: true });
    } catch {
      // Startup output is no longer needed after the record is published.
      // 記録の公開が済めば、起動中の出力は不要。
    }
    return;
  }

  writeStderrLine(
    `qwen daemon: daemon pid ${child.pid} did not publish a discovery record within ${
      START_TIMEOUT_MS / 1000
    }s. The detached child may still start; run \`qwen daemon status\` to check.`,
  );
  if (spawnError) {
    writeStderrLine(`qwen daemon: spawn failed: ${spawnError.message}`);
  }
  writeStderrLine(`qwen daemon: startup log: ${startLog}`);
  await printStartLogTail(startLog);
  process.exitCode = 1;
}

// 【補足】`qwen daemon status` の本体。検出用レコードをすべて読み、各デーモンの /health を順に確認する。
// - --prune: stale（PID 消滅）のレコードと保存トークンを削除する。削除時に expectedPid を渡し、
//   別インスタンスが同じポートで書き直したレコードを誤って消さないようにしている。
// - --detail: running のものだけ /daemon/status を並列（Promise.all）で取得。Bearer 認証のデーモンには
//   身元確認が取れた場合だけトークンを送る。
// - --json: 1 デーモン 1 行の JSON（JSON Lines 形式）、それ以外は表形式で表示する。
// ignoreBrokenPipe() は `| head` などで出力先が先に閉じても EPIPE で異常終了しないようにする設定。
async function handleStatus(argv: StatusArgs): Promise<void> {
  ignoreBrokenPipe();
  const { entries, invalid } = readDaemonDiscoveries();
  let rows: DaemonStatusRow[] = [];
  for (const entry of entries) {
    rows.push({ entry, health: await probeHealth(entry.record) });
  }

  if (argv.prune === true) {
    const kept: DaemonStatusRow[] = [];
    for (const row of rows) {
      if (row.health !== 'stale') {
        kept.push(row);
        continue;
      }
      // A refused removal means the record is still there — a concurrent
      // instance republished it — so it stays listed under its own pid.
      // 記録の削除を拒まれたなら、別インスタンスが同時に公開し直した記録がまだ存在するので、この行は自分の PID のまま一覧に残す。
      if (
        !removeDaemonDiscovery(row.entry.record.port, {
          expectedPid: row.entry.record.pid,
        })
      ) {
        kept.push(row);
      } else {
        removeDaemonToken(row.entry.record.port, row.entry.record.pid);
      }
    }
    rows = kept;
  }

  for (const bad of invalid) {
    writeStderrLine(
      `qwen daemon: ignoring ${sanitize(bad.path)}: ${sanitize(bad.reason)}`,
    );
  }

  const details = new Map<number, DaemonDetailSummary | string>();
  if (argv.detail === true) {
    await Promise.all(
      rows
        .filter((row) => row.health === 'running')
        .map(async (row) => {
          const record = row.entry.record;
          const allowToken =
            record.auth === 'bearer' && listenerIdentityVerified(record);
          details.set(record.port, await fetchDaemonDetail(record, allowToken));
        }),
    );
  }

  if (argv.json === true) {
    for (const row of rows) {
      writeStdoutLine(
        JSON.stringify({
          status: row.health,
          pid: row.entry.record.pid,
          port: row.entry.record.port,
          url: row.entry.record.url,
          workspaces: row.entry.record.workspaces,
          primaryWorkspace: row.entry.record.primaryWorkspace,
          auth: row.entry.record.auth,
          startedAt: row.entry.record.startedAt,
          ageMs: age(row.entry.record.startedAt),
          ...(argv.detail === true
            ? { detail: details.get(row.entry.record.port) ?? null }
            : {}),
          logPath: logPathFor(row.entry.record),
        }),
      );
    }
    return;
  }

  if (rows.length === 0) {
    writeStdoutLine(
      'No local qwen serve daemon is registered. Start one with `qwen serve`.',
    );
    return;
  }

  writeStdoutLine('STATUS       PID       PORT   AGE   WORKSPACES / URL');
  for (const row of rows) {
    const { record } = row.entry;
    const workspaces = record.workspaces
      .map((workspace) => sanitize(workspace))
      .join(', ');
    writeStdoutLine(
      `${row.health.padEnd(12)}${String(record.pid).padEnd(10)}` +
        `${String(record.port).padEnd(7)}` +
        `${formatDaemonAge(age(record.startedAt)).padEnd(6)}` +
        `${workspaces}  ${sanitize(record.url)}`,
    );
  }
  if (argv.detail === true) {
    for (const row of rows) {
      const detail = details.get(row.entry.record.port);
      if (detail !== undefined) {
        writeStdoutLine(formatDaemonDetail(row.entry.record, detail));
      } else {
        writeStdoutLine(
          `qwen daemon: port ${row.entry.record.port}: detail unavailable (${row.health})`,
        );
      }
    }
  }
  writeStdoutLine('');
  writeStdoutLine('Use `qwen daemon logs --port <port> --follow` to tail one.');
}

// 【補足】ログファイルの末尾 count 行を表示し、続けて --follow で追跡を始めるためのバイト位置（ファイルサイズ）を返す。
// ファイルが無ければメッセージを出して 0 を返し、それ以外の読み込みエラーは呼び出し元へ再送出する。
async function printTail(file: string, count: number): Promise<number> {
  let text: string;
  try {
    text = await fsp.readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      writeStderrLine(`qwen daemon: log file not found: ${file}`);
      return 0;
    }
    throw error;
  }
  for (const line of tailLines(text, count)) {
    writeStdoutLine(line);
  }
  try {
    return fs.statSync(file).size;
  } catch {
    return Buffer.byteLength(text, 'utf8');
  }
}

// 【補足】`tail -F` 相当のログ追跡。startOffset から FOLLOW_POLL_MS（250ms）ごとにファイルを確認し、
// 増えた分（drain）だけ読んで出力する。
// - ファイルの inode が変わった（ログローテーションで差し替え）: 旧ファイルの残りを読み切ってから新ファイルを先頭から読む。
// - サイズが offset より小さくなった（切り詰め）: 先頭から読み直す。
// - ファイルが無い: 次の周回で再オープンを試みる。
// 終了条件: SIGINT（Ctrl+C）/ SIGTERM を受けた、stdout が閉じた（EPIPE 等）。終了時は finally でハンドルを閉じる。
// Awaited<ReturnType<typeof fsp.open>> は「fsp.open が返す Promise の中身の型」（FileHandle）を取り出す型演算。
export async function followFile(
  file: string,
  startOffset: number,
): Promise<void> {
  let offset = startOffset;
  let handle: Awaited<ReturnType<typeof fsp.open>> | undefined;
  let inode: number | undefined;
  const openCurrent = async (): Promise<void> => {
    try {
      const next = await fsp.open(file, 'r');
      const stat = await next.stat();
      handle = next;
      inode = stat.ino;
    } catch {
      handle = undefined;
      inode = undefined;
    }
  };
  const drain = async (from: number): Promise<number> => {
    if (!handle) return from;
    const stat = await handle.stat();
    if (stat.size <= from) return stat.size;
    const buffer = Buffer.alloc(stat.size - from);
    await handle.read(buffer, 0, buffer.length, from);
    for (const line of buffer.toString('utf8').split(/\r?\n/)) {
      if (line.length > 0) writeStdoutLine(line);
    }
    return stat.size;
  };
  await openCurrent();
  writeStderrLine(`qwen daemon: following ${file} (Ctrl+C to stop)`);
  // 【補足】シグナルハンドラーで stopped フラグを立て、ループを自然に抜けさせる（即 exit しないので
  // finally のクローズ処理が確実に走る）。一度呼ばれたら自分自身の登録を解除する。
  let stopped = false;
  const stop = () => {
    stopped = true;
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  try {
    while (!stopped) {
      try {
        const stat = await fsp.stat(file);
        if (!handle) {
          await openCurrent();
          offset = 0;
        } else if (inode !== undefined && stat.ino !== inode) {
          // Drain the abandoned file before switching to the replacement.
          // 置き換え後のファイルに移る前に、古いファイルの残りを読み切る。
          offset = await drain(offset);
          await handle.close();
          handle = undefined;
          await openCurrent();
          offset = 0;
        } else {
          if (stat.size < offset) offset = 0;
          offset = await drain(offset);
        }
      } catch (error) {
        // A rotated or removed file is picked up on the next poll; a closed
        // stdout ends the follow instead of spinning.
        // ファイルのローテーションや削除は次のポーリングで検出する。
        // 標準出力が閉じたら空回りせずに追跡を終える。
        if ((error as NodeJS.ErrnoException).code === 'EPIPE') break;
      }
      if (process.stdout.destroyed || !process.stdout.writable) break;
      await new Promise((resolve) => setTimeout(resolve, FOLLOW_POLL_MS));
    }
  } finally {
    if (handle) await handle.close();
  }
}

// 【補足】`qwen daemon logs [--port] [--lines N] [--follow]` の本体。対象デーモンを 1 つ選び、
// レコードの logPath（無ければ既定位置）の末尾 N 行（既定 50）を表示、--follow なら追跡を続ける。
async function handleLogs(argv: LogsArgs): Promise<void> {
  ignoreBrokenPipe();
  const { entries } = readDaemonDiscoveries();
  const error = selectionError(entries, argv);
  if (error) {
    writeStderrLine(`qwen daemon: ${error}`);
    process.exitCode = 1;
    return;
  }
  const selected = selectDaemonEntries(entries, argv);
  const entry = selected[0];
  if (!entry) {
    writeStderrLine(
      'qwen daemon: no daemon is registered. Start one with `qwen serve`.',
    );
    process.exitCode = 1;
    return;
  }
  const file = logPathFor(entry.record);
  const count = argv.lines ?? 50;
  if (!Number.isInteger(count) || count <= 0) {
    writeStderrLine('qwen daemon: --lines must be a positive integer.');
    process.exitCode = 1;
    return;
  }
  const offset = await printTail(file, count);
  if (argv.follow === true) {
    await followFile(file, offset);
  }
}

// 【補足】`qwen daemon stop [--port | --all] [--force]` の本体。選択した各デーモンについて:
//  1. /health で stale ならレコードとトークンを掃除するだけで終了。
//  2. シグナル送信前の安全確認（どれか 1 つでも不合格なら拒否して failed=true）:
//     自分自身の PID でない / PID 名前空間が一致 / 開始時刻が読める / 開始時刻がレコードと整合 /
//     コマンドラインに "serve" と "qwen" または "cli.js" を含む / Windows では --force 必須（強制終了しかないため）。
//     これらは PID 再利用で無関係なプロセスを kill する事故を防ぐための多重チェック。
//  3. SIGTERM（Windows は taskkill）を送り、最大 10 秒終了を待つ。終了すればレコードとトークンを削除。
//  4. 終わらなければ --force 時のみ SIGKILL で再試行。それでも残れば失敗を報告。
// 1 件でも失敗があれば終了コード 1。
async function handleStop(argv: StopArgs): Promise<void> {
  ignoreBrokenPipe();
  const { entries } = readDaemonDiscoveries();
  const error = selectionError(entries, argv);
  if (error) {
    writeStderrLine(`qwen daemon: ${error}`);
    process.exitCode = 1;
    return;
  }
  const selected = selectDaemonEntries(entries, argv);
  if (selected.length === 0) {
    writeStderrLine(
      'qwen daemon: no daemon is registered. Start one with `qwen serve`.',
    );
    process.exitCode = 1;
    return;
  }

  let failed = false;
  for (const entry of selected) {
    const { record } = entry;
    const health = await probeHealth(record);
    if (health === 'stale') {
      if (removeDaemonDiscovery(record.port, { expectedPid: record.pid })) {
        removeDaemonToken(record.port, record.pid);
      }
      writeStdoutLine(
        `qwen daemon: removed stale record for port ${record.port} (pid ${record.pid} is gone).`,
      );
      continue;
    }
    if (record.pid === process.pid) {
      writeStderrLine('qwen daemon: refusing to stop the current process.');
      failed = true;
      continue;
    }
    if (!pidResolvableHere(record, currentPidNamespace())) {
      writeStderrLine(
        `qwen daemon: refusing to signal pid ${record.pid}: the record was written in PID namespace ${record.pidNamespace}, which this process cannot address.`,
      );
      failed = true;
      continue;
    }
    const processStarted = processStartTime(record.pid);
    if (processStarted === undefined) {
      writeStderrLine(
        `qwen daemon: refusing to signal pid ${record.pid}: its process start time could not be read.`,
      );
      failed = true;
      continue;
    }
    if (!processStartMatchesRecord(record.startedAt, processStarted)) {
      writeStderrLine(
        `qwen daemon: refusing to signal pid ${record.pid}: its start time does not match the daemon recorded at ${record.startedAt}.`,
      );
      failed = true;
      continue;
    }
    const command = processCommand(record.pid);
    if (
      command === undefined ||
      !command.includes('serve') ||
      !/(qwen|cli\.js)/.test(command)
    ) {
      writeStderrLine(
        `qwen daemon: refusing to signal pid ${record.pid}: its command line is not the recorded daemon.`,
      );
      failed = true;
      continue;
    }
    if (process.platform === 'win32' && argv.force !== true) {
      writeStderrLine(
        'qwen daemon: Windows stop is a hard kill; pass --force to confirm (shutdown handlers do not run).',
      );
      failed = true;
      continue;
    }
    try {
      terminateTree(record.pid, false);
    } catch (killError) {
      writeStderrLine(
        `qwen daemon: could not signal pid ${record.pid}: ${
          killError instanceof Error ? killError.message : String(killError)
        }`,
      );
      failed = true;
      continue;
    }
    const exited = await waitForExit(record.pid, STOP_TIMEOUT_MS);
    if (exited) {
      if (removeDaemonDiscovery(record.port, { expectedPid: record.pid })) {
        removeDaemonToken(record.port, record.pid);
      }
      writeStdoutLine(
        `qwen daemon: ${
          process.platform === 'win32' ? 'hard-killed' : 'stopped'
        } port ${record.port} (pid ${record.pid}).`,
      );
      continue;
    }
    if (argv.force === true) {
      try {
        terminateTree(record.pid, true);
      } catch {
        // Reported below by the final liveness check.
        // この後の最終的な生存確認で報告する。
      }
      const forced = await waitForExit(record.pid, STOP_TIMEOUT_MS);
      if (forced) {
        if (removeDaemonDiscovery(record.port, { expectedPid: record.pid })) {
          removeDaemonToken(record.port, record.pid);
        }
        writeStdoutLine(
          `qwen daemon: force-stopped port ${record.port} (pid ${record.pid}).`,
        );
        continue;
      }
    }
    writeStderrLine(
      `qwen daemon: port ${record.port} (pid ${record.pid}) did not exit within ${STOP_TIMEOUT_MS / 1000}s; ` +
        'retry with --force if it is safe to SIGKILL it.',
    );
    failed = true;
  }
  if (failed) process.exitCode = 1;
}

// 【補足】`qwen daemon token [--port] [--remove] [--json]` の本体。`daemon start --save-token` で
// 保存したトークンを表示（または --remove で削除）する。対象はちょうど 1 つのデーモンでなければならない。
// トークンは (port, pid) の組で保存されるため、同じポートでも別 PID のデーモン用トークンは読まれない。
// 【補足】表示したトークンは端末やログに残るので、取り扱いは利用者の責任になる。
async function handleToken(argv: TokenArgs): Promise<void> {
  ignoreBrokenPipe();
  const { entries } = readDaemonDiscoveries();
  const error = selectionError(entries, { port: argv.port });
  if (error) {
    writeStderrLine(`qwen daemon: ${error}`);
    process.exitCode = 1;
    return;
  }
  const selected = selectDaemonEntries(entries, { port: argv.port });
  if (selected.length !== 1) {
    writeStderrLine(
      'qwen daemon: token needs exactly one registered daemon; pass --port.',
    );
    process.exitCode = 1;
    return;
  }

  const record = selected[0]!.record;
  if (argv.remove === true) {
    const removed = removeDaemonToken(record.port, record.pid);
    if (!removed) {
      writeStderrLine(
        `qwen daemon: no persisted token for port ${record.port}.`,
      );
      process.exitCode = 1;
      return;
    }
    writeStdoutLine(
      argv.json === true
        ? JSON.stringify({ port: record.port, removed: true })
        : `qwen daemon: removed persisted token for port ${record.port}.`,
    );
    return;
  }

  const token = readDaemonToken(record.port, record.pid);
  if (!token) {
    writeStderrLine(
      `qwen daemon: no persisted token for port ${record.port}; start with --save-token or use QWEN_SERVER_TOKEN.`,
    );
    process.exitCode = 1;
    return;
  }
  writeStdoutLine(
    argv.json === true
      ? JSON.stringify({ port: record.port, token })
      : `qwen daemon: token for port ${record.port}: ${token}`,
  );
}

// 【補足】`daemon restart` の実行計画。buildDaemonRestartPlan() が作り、runDaemonRestart() が実行する。
// error があれば再起動不可（他のフィールドは無い）。command + stopArgs / startArgs は、この CLI 自身を
// 子プロセスとして `daemon stop` / `daemon start --wait` で呼び出すためのコマンドライン。
// 計画（純粋な計算）と実行（副作用）を分けているのはテストしやすくするため【推測】。
export interface DaemonRestartPlan {
  error?: string;
  /** Lines printed before the stop leg. */
  // 再起動の停止段階より前に表示する行。
  notices?: string[];
  command?: string;
  stopArgs?: string[];
  startArgs?: string[];
  workspaces?: string[];
  env?: NodeJS.ProcessEnv;
}

export function buildDaemonRestartPlan(
  record: DaemonDiscoveryRecord,
  options: {
    token?: string;
    web?: boolean;
    requireAuth?: boolean;
    force?: boolean;
  },
  entry: string,
  execArgv: readonly string[] = process.execArgv,
  baseEnv: NodeJS.ProcessEnv = process.env,
): DaemonRestartPlan {
  // 【補足】レコードから元の起動条件を復元して再起動計画を作る。判定の順序:
  //  1. HTTPS（TLS 設定はレコードに無い）は非対応。
  //  2. 起動時ワークスペース（startupWorkspaces）を決める。旧版レコードで判別できなければエラー。
  //  3. Web Shell / --require-auth は「引数 → レコード → 既定」の優先順（`??` の連鎖）で決め、
  //     レコードに情報が無く推測した場合は notices で利用者に知らせる。
  //  4. Bearer 認証が必要なのにトークンが無ければエラー（起動時生成トークンは記録されないため復元不可）。
  //  5. 子プロセス用の環境変数・stop/start の引数を組み立てる。
  let protocol = '';
  try {
    protocol = new URL(record.url).protocol;
  } catch {
    // An unparseable record was already rejected by the discovery reader.
    // 解析できない記録は検出用の読み取り処理がすでに除いている。
  }
  if (protocol === 'https:') {
    return {
      error:
        'restarting an HTTPS daemon is not supported; restart it with qwen serve and the original TLS settings.',
    };
  }

  // `workspaces` also holds the registrations restored at boot. Replaying
  // those as `--workspace` would turn a forgettable registration into a
  // startup workspace, so an older record is replayable only when it cannot
  // contain one.
  // workspaces には起動時に復元した登録も含まれる。
  // それを --workspace として再適用すると、後から登録解除できるものが起動時のワークスペースになってしまう。
  // 古い記録の再適用は、そのような登録を含みえない場合に限る。
  const workspaces = record.startupWorkspaces?.length
    ? record.startupWorkspaces
    : record.workspaces.length <= 1
      ? [record.primaryWorkspace]
      : undefined;
  if (!workspaces) {
    return {
      error:
        `the daemon on port ${record.port} was started by an older qwen that did not record its startup workspaces; ` +
        `stop it and start it again with \`qwen daemon start --port ${record.port} --workspace <path>\`.`,
    };
  }

  const notices: string[] = [];
  const web = options.web ?? record.web;
  if (web === undefined) {
    notices.push(
      'the record does not say whether the Web Shell was enabled; restarting with it (pass --no-web for API-only).',
    );
  }
  const requireAuth =
    options.requireAuth ?? record.requireAuth ?? record.auth === 'bearer';
  if (
    options.requireAuth === undefined &&
    record.requireAuth === undefined &&
    record.auth === 'bearer'
  ) {
    notices.push(
      'the record does not say whether --require-auth was set; restarting with it (pass --no-require-auth to keep /health open on loopback).',
    );
  }

  const explicitToken = options.token?.trim() || undefined;
  const token =
    explicitToken ?? (baseEnv['QWEN_SERVER_TOKEN']?.trim() || undefined);
  // An explicit --token configures bearer auth, as it does for `daemon start`;
  // an inherited QWEN_SERVER_TOKEN must not add auth to an auth-none daemon.
  // daemon start と同じく、明示的な --token は Bearer 認証を有効にする。
  // 認証なしのデーモンが環境から QWEN_SERVER_TOKEN を継承しただけでは認証を追加しない。
  const bearer =
    record.auth === 'bearer' || requireAuth || explicitToken !== undefined;
  if (bearer && !token) {
    return {
      error:
        record.auth !== 'bearer'
          ? '--require-auth requires --token or QWEN_SERVER_TOKEN.'
          : record.tokenGenerated === true
            ? `the daemon on port ${record.port} uses a token generated at startup, which is not recorded; ` +
              'pass that token with --token or QWEN_SERVER_TOKEN, or stop the daemon and run `qwen serve` again.'
            : 'restarting a bearer daemon requires --token or QWEN_SERVER_TOKEN; ' +
              'a token in a workspace .env or settings file is not read here.',
    };
  }
  if (options.token) {
    notices.push(
      '--token is visible in this shell process list; prefer QWEN_SERVER_TOKEN.',
    );
  }

  // 【補足】トークンはコマンドライン引数ではなく環境変数 QWEN_SERVER_TOKEN で子に渡す（ps から見えないように）。
  // Bearer 不要なら継承した QWEN_SERVER_TOKEN を削除し、認証なしデーモンに認証が付かないようにする。
  // `token!` は bearer 時に token の存在を上で検証済みのための非 null アサーション。
  const javaScriptEntry = isJavaScriptEntry(entry);
  const command = javaScriptEntry ? process.execPath : entry;
  const prefix = javaScriptEntry ? [...execArgv, entry] : [];
  const env = { ...baseEnv };
  if (bearer) {
    env['QWEN_SERVER_TOKEN'] = token!;
  } else {
    delete env['QWEN_SERVER_TOKEN'];
  }

  const stopArgs = [...prefix, 'daemon', 'stop', '--port', String(record.port)];
  if (options.force) stopArgs.push('--force');

  const startArgs = [
    ...prefix,
    'daemon',
    'start',
    '--port',
    String(record.port),
    '--hostname',
    record.hostname,
    '--wait',
  ];
  if (record.conversationsDir !== undefined) {
    startArgs.push('--conversations-dir', record.conversationsDir);
  }
  for (const workspace of workspaces) {
    startArgs.push('--workspace', workspace);
  }
  if (web === false) startArgs.push('--no-web');
  if (requireAuth) startArgs.push('--require-auth');

  return { notices, command, stopArgs, startArgs, workspaces, env };
}

/**
 * Restart addresses one daemon, so it does not borrow `stop`'s `--all`
 * advice.
 */
// restart が対象にするのは1つのデーモンだけなので、stop の --all に関する案内は使わない。
export function selectRestartTarget(
  entries: readonly DaemonDiscoveryEntry[],
  port: number | undefined,
): { entry?: DaemonDiscoveryEntry; error?: string } {
  if (port !== undefined) {
    const entry = entries.find((candidate) => candidate.record.port === port);
    return entry
      ? { entry }
      : { error: `No daemon is registered on port ${port}.` };
  }
  if (entries.length === 0) {
    return { error: 'no daemon is registered. Start one with `qwen serve`.' };
  }
  if (entries.length > 1) {
    return {
      error: `${entries.length} daemons are registered; pass --port <port> to choose one.`,
    };
  }
  return { entry: entries[0]! };
}

/**
 * Whether a running bearer daemon rejects `token`. Only a verified listener
 * is sent the credential, and only a 401 proves a mismatch.
 */
// 稼働中の Bearer 認証デーモンが token を拒否するか調べる。
// 認証情報を送るのは確認済みのリスナーだけで、不一致の確証とするのは 401 だけ。
export async function daemonRejectsToken(
  record: DaemonDiscoveryRecord,
  token: string,
  allowToken: boolean = listenerIdentityVerified(record),
): Promise<boolean> {
  if (!allowToken) return false;
  try {
    const response = await fetch(
      new URL('/daemon/status?detail=summary', record.url),
      {
        signal: AbortSignal.timeout(DETAIL_TIMEOUT_MS),
        redirect: 'manual',
        headers: { Authorization: `Bearer ${token}` },
      },
    );
    return response.status === 401;
  } catch {
    return false;
  }
}

// 【補足】runDaemonRestart() が使う外部依存（子プロセス実行・レコード読み込み・親子関係判定・
// ワークスペース検証・トークン検証）をまとめたインターフェース。本番では defaultRestartDeps を使い、
// テストではモックに差し替える（コンストラクタ注入の代わりに引数で渡す DI）。
export interface DaemonRestartDeps {
  run(
    command: string,
    args: readonly string[],
    env: NodeJS.ProcessEnv,
  ): { status: number | null; error?: Error };
  entries(): readonly DaemonDiscoveryEntry[];
  hostedBy(pid: number): boolean;
  validateWorkspaces(workspaces: readonly string[]): Promise<unknown>;
  rejectsToken(record: DaemonDiscoveryRecord, token: string): Promise<boolean>;
}

// 【補足】本番用の依存実装。run は stdio: 'inherit' で子の出力をそのまま端末に流し、終了まで同期的に待つ。
// hostedBy(pid) は「この CLI プロセスが pid の子孫か」（＝デーモン配下のシェルから実行されているか）を判定する。
const defaultRestartDeps: DaemonRestartDeps = {
  run: (command, args, env) =>
    spawnSync(command, [...args], { stdio: 'inherit', env }),
  entries: () => readDaemonDiscoveries().entries,
  hostedBy: (pid) => {
    const parents = processParentTable();
    return (
      parents !== undefined && isProcessAncestor(pid, process.pid, parents)
    );
  },
  validateWorkspaces: canonicalizeStartWorkspaces,
  rejectsToken: (record, token) => daemonRejectsToken(record, token),
};

/**
 * Run the stop and start legs of a restart and return the exit code. Every
 * refusal that can be decided while the daemon still runs is decided before
 * the stop leg.
 */
// 再起動の停止段階と起動段階を実行し、終了コードを返す。
// デーモンの稼働中に判定できる拒否条件は、すべて停止する前に判定する。
export async function runDaemonRestart(
  record: DaemonDiscoveryRecord,
  plan: DaemonRestartPlan,
  deps: DaemonRestartDeps = defaultRestartDeps,
): Promise<number> {
  // 【補足】処理の流れ:
  //  1. 計画エラー・通知を表示。
  //  2. 停止前チェック: 自分がそのデーモン配下で動いていないか / ワークスペースが今も有効か /
  //     稼働中デーモンが渡すトークンを拒否しないか（拒否されるなら中止。restart はデーモンの資格情報を引き継ぐ前提のため）。
  //  3. 保存済みトークンを停止前に読み取っておく。
  //  4. `daemon stop` を実行。失敗してもレコードが消えていれば（自然終了済み）起動へ進む。
  //  5. `daemon start --wait` を実行し、同じポートに新しい PID/開始時刻のレコードが出たか確認。
  //  6. 保存済みトークンがあれば新しい PID 用に保存し直す。
  // 戻り値は終了コード（0 = 成功）。
  if (plan.error) {
    writeStderrLine(`qwen daemon: ${plan.error}`);
    return 1;
  }
  for (const notice of plan.notices ?? []) {
    writeStderrLine(`qwen daemon: ${notice}`);
  }
  // Stopping the daemon tears down the shells it hosts (Web Shell terminals
  // and agent shell tools), and this command with them, before the start leg.
  // デーモンを停止すると、ホストしている Web Shell の端末やエージェントのシェルツールも終了する。
  // その中でこのコマンドを実行していれば、再び起動する前にコマンド自身も終了する。
  if (
    pidResolvableHere(record, currentPidNamespace()) &&
    deps.hostedBy(record.pid)
  ) {
    writeStderrLine(
      `qwen daemon: refusing to restart port ${record.port} from a process that daemon hosts, such as its Web Shell terminal; ` +
        'stopping it would end this command before the new daemon starts. Run restart from a shell outside the daemon.',
    );
    return 1;
  }
  try {
    await deps.validateWorkspaces(plan.workspaces!);
  } catch (error) {
    writeStderrLine(
      `qwen daemon: cannot restart: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return 1;
  }
  const token = plan.env?.['QWEN_SERVER_TOKEN'];
  if (
    record.auth === 'bearer' &&
    token &&
    (await deps.rejectsToken(record, token))
  ) {
    writeStderrLine(
      `qwen daemon: the daemon on port ${record.port} rejected the supplied token. ` +
        'Restart keeps the daemon credential; pass its current token, or stop it and start it with the new one.',
    );
    return 1;
  }

  // Preserve an opted-in persisted token across the instance change. The
  // sidecar belongs to the old pid and is removed by the stop leg; capture it
  // before stopping, then recreate it for the pid that actually started.
  // 保存を有効にしたトークンはインスタンスが変わっても保持する。
  // 付随ファイルは古い PID に属し停止段階で削除されるので、停止前に値を取得し、実際に起動した PID 用のファイルを作り直す。
  const persistedToken = readDaemonToken(record.port, record.pid);

  const stopped = deps.run(plan.command!, plan.stopArgs!, plan.env!);
  if (stopped.error) {
    writeStderrLine(
      `qwen daemon: could not run daemon stop: ${stopped.error.message}`,
    );
    return 1;
  }
  if (stopped.status !== 0) {
    // Every stop refusal leaves the record in place. A missing record means
    // the daemon exited on its own while the stop leg started.
    // 停止を拒否した場合は必ず記録が残る。
    // （停止が失敗したのに）記録が無ければ、停止段階の開始と前後してデーモンが自ら終了したことを意味する。
    if (deps.entries().some((entry) => entry.record.port === record.port)) {
      return 1;
    }
    writeStdoutLine(
      `qwen daemon: the daemon on port ${record.port} already exited; starting it again.`,
    );
  }

  const started = deps.run(plan.command!, plan.startArgs!, plan.env!);
  if (started.error) {
    writeStderrLine(
      `qwen daemon: could not run daemon start: ${started.error.message}`,
    );
    writeStderrLine(
      `qwen daemon: the daemon on port ${record.port} is stopped.`,
    );
    return 1;
  }
  if (started.status !== 0) return 1;

  // serve moves to the next free port when the recorded one is taken, and
  // the start leg succeeds wherever it landed.
  // 記録のポートが使用中なら serve は次の空きポートへ移り、その場所で起動できれば再起動の起動段階は成功となる。
  const restarted = deps
    .entries()
    .find(
      (entry) =>
        entry.record.port === record.port &&
        (entry.record.pid !== record.pid ||
          entry.record.startedAt !== record.startedAt),
    );
  if (!restarted) {
    writeStderrLine(
      `qwen daemon: the restarted daemon is not on port ${record.port}; the port may be in use. Run \`qwen daemon status\` to find it.`,
    );
    return 1;
  }
  if (persistedToken !== undefined) {
    const tokenToPersist = plan.env?.['QWEN_SERVER_TOKEN'] ?? persistedToken;
    try {
      writeDaemonToken(record.port, restarted.record.pid, tokenToPersist);
    } catch (error) {
      writeStderrLine(
        `qwen daemon: could not persist the token for the restarted daemon: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return 1;
    }
  }
  return 0;
}

// 【補足】`qwen daemon restart` の本体。対象を 1 つ選び、CLI エントリを特定して計画を作り、実行する。
async function handleRestart(argv: RestartArgs): Promise<void> {
  ignoreBrokenPipe();
  const target = selectRestartTarget(
    readDaemonDiscoveries().entries,
    argv.port,
  );
  if (!target.entry) {
    writeStderrLine(`qwen daemon: ${target.error}`);
    process.exitCode = 1;
    return;
  }

  const entry = resolveCliEntry();
  if (!entry) {
    writeStderrLine(
      'qwen daemon: cannot determine the CLI entry; restart requires the qwen CLI.',
    );
    process.exitCode = 1;
    return;
  }

  const { record } = target.entry;
  const plan = buildDaemonRestartPlan(
    record,
    {
      token: argv.token,
      web: argv.web,
      requireAuth: argv['require-auth'],
      force: argv.force,
    },
    entry,
  );
  if ((await runDaemonRestart(record, plan)) !== 0) process.exitCode = 1;
}

// 【補足】以下は各サブコマンドの yargs 定義（オプション宣言と handler への受け渡し）。
// CommandModule<unknown, StartArgs> のジェネリクスで handler の argv が StartArgs 型になる。
// boolean オプションは yargs が自動で `--no-xxx` 形式（例: --no-web）も受け付ける。
const startCommand: CommandModule<unknown, StartArgs> = {
  command: 'start',
  describe: 'Start a local qwen serve daemon in the background',
  builder: (yargs: Argv) =>
    yargs
      .option('port', {
        type: 'number',
        describe: 'TCP port (default 4170; 0 picks an ephemeral port)',
      })
      .option('hostname', {
        type: 'string',
        default: '127.0.0.1',
        describe: 'Interface to bind',
      })
      .option('workspace', {
        type: 'string',
        array: true,
        requiresArg: true,
        describe:
          'Workspace path; repeat for multiple; defaults to the current directory',
      })
      .option('conversations-dir', {
        type: 'string',
        requiresArg: true,
        describe:
          'Absolute Conversations working-directory root (overrides QWEN_CONVERSATIONS_DIR)',
      })
      .option('web', {
        type: 'boolean',
        default: true,
        describe: 'Serve the Web Shell; use --no-web for API-only',
      })
      .option('require-auth', {
        type: 'boolean',
        default: false,
        describe: 'Require the bearer token even on loopback',
      })
      .option('token', {
        type: 'string',
        describe: 'Bearer token for the child; prefer QWEN_SERVER_TOKEN',
      })
      .option('save-token', {
        type: 'boolean',
        default: false,
        describe: 'Persist the bearer token in a 0600 sidecar for daemon token',
      })
      .option('wait', {
        type: 'boolean',
        default: false,
        describe: 'Wait until the daemon runtime is serving before returning',
      })
      .option('json', {
        type: 'boolean',
        default: false,
        describe: 'Output a JSON summary',
      }),
  handler: async (argv) => {
    await handleStart(argv);
  },
};

const statusCommand: CommandModule<unknown, StatusArgs> = {
  command: 'status',
  describe: 'List local qwen serve daemons and their health',
  builder: (yargs: Argv) =>
    yargs
      .option('json', {
        type: 'boolean',
        default: false,
        describe: 'Output one JSON object per daemon',
      })
      .option('prune', {
        type: 'boolean',
        default: false,
        describe: 'Remove records whose process is gone',
      })
      .option('detail', {
        type: 'boolean',
        default: false,
        describe:
          'Fetch /daemon/status for version, uptime, active sessions, and issue count',
      }),
  handler: async (argv) => {
    await handleStatus(argv);
  },
};

const logsCommand: CommandModule<unknown, LogsArgs> = {
  command: 'logs',
  describe: 'Show or follow a local daemon log file',
  builder: (yargs: Argv) =>
    yargs
      .option('port', {
        type: 'number',
        describe: 'Daemon port; required when more than one is registered',
      })
      .option('follow', {
        alias: 'f',
        type: 'boolean',
        default: false,
        describe: 'Keep printing new lines',
      })
      .option('lines', {
        alias: 'n',
        type: 'number',
        default: 50,
        describe: 'Number of trailing lines to print first',
      }),
  handler: async (argv) => {
    await handleLogs(argv);
  },
};

const stopCommand: CommandModule<unknown, StopArgs> = {
  command: 'stop',
  describe: 'Stop a local qwen serve daemon',
  builder: (yargs: Argv) =>
    yargs
      .option('port', {
        type: 'number',
        describe: 'Daemon port; required when more than one is registered',
      })
      .option('all', {
        type: 'boolean',
        default: false,
        describe: 'Stop every registered daemon',
      })
      .option('force', {
        type: 'boolean',
        default: false,
        describe: 'SIGKILL a daemon that does not exit after SIGTERM',
      }),
  handler: async (argv) => {
    await handleStop(argv);
  },
};

const restartCommand: CommandModule<unknown, RestartArgs> = {
  command: 'restart',
  describe:
    'Restart a local qwen serve daemon on its recorded port and workspaces',
  builder: (yargs: Argv) =>
    yargs
      .option('port', {
        type: 'number',
        describe: 'Daemon port; required when more than one is registered',
      })
      .option('token', {
        type: 'string',
        describe:
          'Bearer token for the restarted daemon; a running bearer daemon must accept it. Prefer QWEN_SERVER_TOKEN',
      })
      .option('web', {
        type: 'boolean',
        describe:
          'Serve the Web Shell; defaults to the recorded mode, use --no-web for API-only',
      })
      .option('require-auth', {
        type: 'boolean',
        describe:
          'Require the bearer token even on loopback; defaults to the recorded setting',
      })
      .option('force', {
        type: 'boolean',
        default: false,
        describe:
          'Pass --force to daemon stop: confirm the Windows hard kill, or SIGKILL a POSIX daemon that does not exit after SIGTERM',
      }),
  handler: async (argv) => {
    await handleRestart(argv);
  },
};

const tokenCommand: CommandModule<unknown, TokenArgs> = {
  command: 'token',
  describe: 'Show or remove a persisted daemon bearer token',
  builder: (yargs: Argv) =>
    yargs
      .option('port', {
        type: 'number',
        describe: 'Daemon port; required when more than one is registered',
      })
      .option('json', {
        type: 'boolean',
        default: false,
        describe: 'Output a JSON object',
      })
      .option('remove', {
        type: 'boolean',
        default: false,
        describe: 'Remove the persisted token',
      }),
  handler: async (argv) => {
    await handleToken(argv);
  },
};

// 【補足】`qwen daemon` の親コマンド。6 つのサブコマンドを登録し、サブコマンド無しはエラー＋ヘルプ表示。
// register-top-level-commands.ts から遅延読み込みで登録される。handler は空（サブコマンドが処理する）。
export const daemonCommand: CommandModule = {
  ...commandMetadata.daemon,
  builder: (yargs: Argv) =>
    yargs
      .command(startCommand)
      .command(statusCommand)
      .command(logsCommand)
      .command(stopCommand)
      .command(restartCommand)
      .command(tokenCommand)
      .demandCommand(1, 'You need at least one command before continuing.')
      .version(false),
  handler: () => {},
};
