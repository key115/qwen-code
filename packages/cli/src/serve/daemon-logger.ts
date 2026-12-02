/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as nodeFs from 'node:fs';
import * as nodePath from 'node:path';
import * as crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { isSpanContextValid, trace, TraceFlags } from '@opentelemetry/api';
import lockfile from 'proper-lockfile';
import {
  getGlobalQwenDirLite,
  resolveConfigPathLite,
} from '../config/storage-paths-lite.js';
import { writeStderrLine } from '../utils/stdioHelpers.js';

// 【補足】このファイルの役割: `qwen serve` デーモン専用のロガー。各ログ行を stderr に出すと同時に
// （tee）、ファイル（既定 `~/.qwen/debug/daemon/daemon.log`）にも非同期で追記する。
// 主な機能:
// - ログ行の整形（タイムスタンプ・レベル・pid/port・OpenTelemetry の trace_id/span_id・文脈キー）
// - ファイルのサイズ上限によるローテーション（archive/ に世代番号付きで退避）と保持数の上限
// - 複数デーモンが同じディレクトリを使う場合の排他: proper-lockfile による「リース（lease）」で
//   stable（共有の daemon.log）を 1 プロセスだけが所有し、取れなかったプロセスは
//   runs/run-<runId>/ の fallback ファイルに書く
// - 書き込みキューの上限（バックプレッシャー）と破棄レコードの集計、劣化状態（degraded）の報告
// - ファイル出力が使えない／オプトアウト（QWEN_DAEMON_LOG_FILE=0）時は stderr のみのロガーに縮退
// 呼び出し元: packages/cli/src/serve/run-qwen-serve.ts が resolveDaemonLogBaseDir() でディレクトリを決め、
// initDaemonLogger({...}) で生成する。getStatus() の結果はデーモンのステータス API（daemon-status.ts）に載る。

// 【補足】以下は文字列リテラルのユニオン型（Java の enum 相当）。
// DaemonLogMode: stable=共有の daemon.log に書く / fallback=実行ごとの別ファイル / stderr-only=ファイル無し
// DaemonLogIssue: ロガーが劣化（degraded）した理由の種類。getStatus().issues に並ぶ。
export type DaemonLogLevel = 'INFO' | 'WARN' | 'ERROR';
export type DaemonLogMode = 'stable' | 'fallback' | 'stderr-only';
export type DaemonLogHealth = 'ok' | 'degraded';
export type DaemonLogIssue =
  | 'init_failed'
  | 'rotation_failed'
  | 'retention_failed'
  | 'queue_overflow'
  | 'write_failed'
  | 'lease_compromised';

export interface DaemonLoggerStatus {
  runId: string;
  mode: DaemonLogMode;
  health: DaemonLogHealth;
  issues: readonly DaemonLogIssue[];
  droppedRecords: number;
  droppedBytes: number;
}

// 【補足】ログ行に付与する文脈情報。既知のキー（route など）に加えて、
// `[key: string]: unknown` のインデックスシグネチャにより任意のキーも渡せる（Java の Map<String,Object> に近い）。
export interface DaemonLogContext {
  route?: string;
  sessionId?: string;
  clientId?: string;
  childPid?: number;
  channelId?: string;
  [key: string]: unknown;
}

interface DaemonTraceContext {
  traceId: string;
  spanId: string;
}

// 【補足】文脈キーの出力順を固定するための並び。`as const` で readonly のタプル型（各要素はリテラル型）になる。
// 固定キー以外は renderCtx() で名前順にソートして後ろに並べるため、ログ行の形が安定し grep しやすい。
const FIXED_CTX_ORDER = [
  'route',
  'sessionId',
  'clientId',
  'childPid',
  'channelId',
] as const;

const FIXED_CTX_SET: ReadonlySet<string> = new Set(FIXED_CTX_ORDER);
const RESERVED_TRACE_CTX_KEYS: ReadonlySet<string> = new Set([
  'trace_id',
  'span_id',
]);
const ISSUE_ORDER: readonly DaemonLogIssue[] = [
  'init_failed',
  'rotation_failed',
  'retention_failed',
  'queue_overflow',
  'write_failed',
  'lease_compromised',
];

// 【補足】既定のポリシー値:
// - maxBytes: アクティブファイル 1 つあたり 10 MiB を超えたらローテーション
// - maxArchives: アーカイブは最大 4 世代保持
// - maxRecordBytes: 1 レコード 256 KiB を超えたら切り詰め（capUtf8Record）
// - maxPendingBytes: 未書き込みキュー合計 4 MiB を超えたらファイル側のコピーを破棄
// - stable/maintenanceAcquireBudgetMs: ロック取得の再試行に使う時間予算
// - lockStaleMs / lockUpdateMs: ロックを「放置された」とみなす時間と、mtime 更新の間隔
// - rotationRetryIntervalMs: ローテーション失敗後に再試行するまでの間隔
// - closeDrainBudgetMs: close() 時に未書き込みキューの排出を待つ最大時間
const DEFAULT_POLICY: DaemonLoggerPolicy = {
  maxBytes: 10 * 1024 * 1024,
  maxArchives: 4,
  maxRecordBytes: 256 * 1024,
  maxPendingBytes: 4 * 1024 * 1024,
  stableAcquireBudgetMs: 1_000,
  maintenanceAcquireBudgetMs: 250,
  lockStaleMs: 60_000,
  lockUpdateMs: 10_000,
  rotationRetryIntervalMs: 60_000,
  closeDrainBudgetMs: 2_000,
};

// 【補足】アーカイブ名の形式: daemon-<12 桁の世代番号>-<ISO 時刻から記号を除いたもの>-<8 桁の乱数 16 進>.log
// fallback ディレクトリ名の形式: run-<32 桁 16 進の runId>。
// ファイルは所有者のみ読み書き可（0o600）、ディレクトリは所有者のみ（0o700）。ログに機微情報が載りうるため。
const ARCHIVE_RE = /^daemon-(\d{12})-(\d{8}T\d{9}Z)-([0-9a-f]{8})\.log$/;
const FALLBACK_DIR_RE = /^run-[0-9a-f]{32}$/;
const ARCHIVE_NAME_ATTEMPTS = 3;
const FILE_MODE = 0o600;
const DIRECTORY_MODE = 0o700;

// 【補足】値に空白や `=` が含まれると `key=value` 形式が崩れるため、その場合だけ JSON 文字列としてクォートする。
function renderCtxValue(value: unknown): string {
  const s = String(value);
  return /[\s=]/.test(s) ? JSON.stringify(s) : s;
}

// 【補足】文脈オブジェクトを `key=value key=value ` 形式の文字列にする。固定キーを先に、その他のキーを
// 名前順で後に並べる。trace_id/span_id は renderTraceContext() 側で出すので ctx からは除外する。
function renderCtx(ctx: DaemonLogContext | undefined): string {
  if (!ctx) return '';
  const parts: string[] = [];
  for (const key of FIXED_CTX_ORDER) {
    const v = ctx[key];
    if (v !== undefined && v !== null) {
      parts.push(`${key}=${String(v)}`);
    }
  }
  const extraKeys = Object.keys(ctx)
    .filter(
      (key) =>
        !FIXED_CTX_SET.has(key) &&
        !RESERVED_TRACE_CTX_KEYS.has(key) &&
        ctx[key] !== undefined &&
        ctx[key] !== null,
    )
    .sort();
  for (const key of extraKeys) {
    parts.push(`${key}=${renderCtxValue(ctx[key])}`);
  }
  return parts.length > 0 ? parts.join(' ') + ' ' : '';
}

// 【補足】現在アクティブな OpenTelemetry のスパンから trace_id / span_id を取り出す。
// 記録中（isRecording）で、有効かつサンプリング対象（SAMPLED フラグあり）のスパンに限る。
// 取得中の例外は握りつぶして undefined を返す（ログ出力がトレーシングの不具合で失敗しないように）。
function getActiveTraceContext(): DaemonTraceContext | undefined {
  try {
    const span = trace.getActiveSpan();
    if (!span?.isRecording()) return undefined;
    const spanContext = span.spanContext();
    if (
      !isSpanContextValid(spanContext) ||
      (spanContext.traceFlags & TraceFlags.SAMPLED) === 0
    ) {
      return undefined;
    }
    return {
      traceId: spanContext.traceId,
      spanId: spanContext.spanId,
    };
  } catch {
    return undefined;
  }
}

function renderTraceContext(
  traceContext: DaemonTraceContext | undefined,
): string {
  return traceContext
    ? `[trace_id=${traceContext.traceId} span_id=${traceContext.spanId}] `
    : '';
}

// 【補足】エラーのスタックトレース（無ければ "名前: メッセージ"）を、各行 2 スペース字下げして本文の後に付ける。
function renderErr(err: Error | undefined): string {
  if (!err) return '';
  const body = err.stack ?? `${err.name ?? 'Error'}: ${err.message}`;
  return (
    body
      .split('\n')
      .map((line) => `  ${line}`)
      .join('\n') + '\n'
  );
}

export interface BuildDaemonLogLineArgs {
  level: DaemonLogLevel;
  message: string;
  now: Date;
  ctx?: DaemonLogContext;
  err?: Error;
  pid?: number;
  port?: number;
}

interface BuildDaemonLogRecordArgs extends BuildDaemonLogLineArgs {
  traceContext?: DaemonTraceContext;
}

// The daemon's own log identity, shared by reference so the late-bound port
// (set once listening) reaches every stderr line — including the bare
// diagnostics that bypass the tee — without each sink keeping its own copy.
// デーモン自身のログ上の識別情報。参照で共有されるので、後から決まるポート（listen 開始後に設定）が
// すべての stderr 行（tee を経由しない素の診断出力も含む）に反映される。各出力先が個別のコピーを
// 持つ必要がない。
interface DaemonLogIdentity {
  pid: number;
  port?: number;
}

function renderIdentityPrefix(identity: DaemonLogIdentity): string {
  return identity.port === undefined
    ? `pid=${identity.pid} `
    : `pid=${identity.pid} port=${identity.port} `;
}

// Identity keys belong to the daemon prefix, never to caller context: a
// worker pid travels as `childPid`, so a stray `pid`/`port`/`runId` in ctx
// must not produce a second, conflicting key in either sink.
// 識別キーはデーモンのプレフィックスに属し、呼び出し側の文脈には決して属さない。ワーカーの pid は
// `childPid` として渡されるので、ctx に紛れ込んだ `pid`/`port`/`runId` が、どちらの出力先でも
// 2 つ目の矛盾するキーを生まないようにする（stripIdentityCtx() で除去する）。
const IDENTITY_CTX_KEYS: ReadonlySet<string> = new Set([
  'runId',
  'pid',
  'port',
]);

function stripIdentityCtx(
  ctx: DaemonLogContext | undefined,
): DaemonLogContext | undefined {
  if (!ctx) return undefined;
  return Object.fromEntries(
    Object.entries(ctx).filter(([key]) => !IDENTITY_CTX_KEYS.has(key)),
  );
}

// 【補足】stderr 用のログ行を組み立てる。形式の例:
// `2026-01-01T00:00:00.000Z [INFO] [DAEMON] pid=123 port=4170 [trace_id=… span_id=…] route=/x メッセージ`
// ファイル用（buildDaemonFileLogLine）との違いは、先頭に runId を含むかどうか。
function formatDaemonLogLine(args: BuildDaemonLogRecordArgs): string {
  const ts = args.now.toISOString();
  const identityStr =
    args.pid === undefined
      ? ''
      : renderIdentityPrefix({ pid: args.pid, port: args.port });
  const traceStr = renderTraceContext(args.traceContext);
  const ctxStr = renderCtx(stripIdentityCtx(args.ctx));
  return `${ts} [${args.level}] [DAEMON] ${identityStr}${traceStr}${ctxStr}${args.message}\n${renderErr(args.err)}`;
}

export function buildDaemonLogLine(args: BuildDaemonLogLineArgs): string {
  return formatDaemonLogLine(args);
}

// 【補足】ファイル用のログ行。複数デーモンの実行を見分けられるよう runId を必ず含める
// （stable の daemon.log は再起動をまたいで追記されるため）。
function buildDaemonFileLogLine(
  args: BuildDaemonLogRecordArgs,
  runId: string,
  pid: number,
  port?: number,
): string {
  const callerCtx = stripIdentityCtx(args.ctx);
  const traceStr = renderTraceContext(args.traceContext);
  const ctxStr = renderCtx(callerCtx);
  const portStr = port === undefined ? '' : ` port=${port}`;
  return `${args.now.toISOString()} [${args.level}] [DAEMON] runId=${runId} pid=${pid}${portStr} ${traceStr}${ctxStr}${args.message}\n${renderErr(args.err)}`;
}

// 【補足】デーモンロガーの公開インターフェース。
// - info/warn/error: stderr とファイルの両方に出す（tee）。呼び出しは同期で、ファイル書き込みは裏で非同期に進む。
// - raw: 整形済みの行をファイルにだけ出す（stderr には出さない）。
// - getStatus: 劣化状態・破棄件数などのスナップショット（ステータス API 用）。
// - flush: 現時点のキューが書き終わるまで待つ Promise。close: 排出してリースを解放する（時間予算付き、reject しない）。
export interface DaemonLogger {
  info(message: string, ctx?: DaemonLogContext): void;
  warn(message: string, ctx?: DaemonLogContext): void;
  error(message: string, err?: Error | null, ctx?: DaemonLogContext): void;
  raw(line: string, level?: 'info' | 'warn' | 'error'): void;
  // The listening port is only known after listen succeeds (ephemeral port 0,
  // EADDRINUSE fallback), so it cannot be an init option.
  // listen するポートは listen 成功後にしか分からない（エフェメラルポート 0 の指定や、
  // EADDRINUSE 時のフォールバックがあるため）ので、初期化オプションにはできない。
  setPort(port: number): void;
  getLogPath(): string;
  getDaemonId(): string;
  getStatus(): DaemonLoggerStatus;
  flush(): Promise<void>;
  close(): Promise<void>;
}

export interface DaemonLoggerPolicy {
  maxBytes: number;
  maxArchives: number;
  maxRecordBytes: number;
  maxPendingBytes: number;
  stableAcquireBudgetMs: number;
  maintenanceAcquireBudgetMs: number;
  lockStaleMs: number;
  lockUpdateMs: number;
  rotationRetryIntervalMs: number;
  closeDrainBudgetMs: number;
}

// 【補足】`Pick<T, K>` は型 T から指定キーだけを抜き出すユーティリティ型。ロガーが使う fs.promises の
// メソッドだけを型として定義し、テストでは偽の fs（InitDaemonLoggerOptions.fs）を差し込めるようにしている。
type DaemonLoggerFs = Pick<
  typeof nodeFs.promises,
  | 'appendFile'
  | 'chmod'
  | 'lstat'
  | 'mkdir'
  | 'open'
  | 'readFile'
  | 'readdir'
  | 'rename'
  | 'rm'
  | 'stat'
  | 'symlink'
  | 'unlink'
  | 'writeFile'
>;

type AcquireLock = typeof lockfile.lock;

// 【補足】initDaemonLogger の引数。boundWorkspace 以外は省略可能で、主にテスト用の差し込み口
// （時計・stderr 出力先・fs・ロック取得関数・runId・ポリシー上書きなど）。
export interface InitDaemonLoggerOptions {
  boundWorkspace: string;
  pid?: number;
  now?: () => Date;
  monotonicNow?: () => number;
  stderr?: (line: string) => void;
  baseDir?: string;
  runId?: string;
  policy?: Partial<DaemonLoggerPolicy>;
  fs?: DaemonLoggerFs;
  acquireLock?: AcquireLock;
}

// 【補足】ロック（リース）の状態。compromised=ロックが他者に奪われた・更新できなくなった
// （proper-lockfile の onCompromised で検知）。released=自分で解放済み。
// どちらかが真になったら、そのリースで守られたファイルへの変更は一切行わない（fileMutationAllowed 等で確認）。
interface LeaseHandle {
  compromised: boolean;
  released: boolean;
  release(): Promise<void>;
}

interface ArchiveEntry {
  name: string;
  generation: number;
}

// 【補足】「ファミリー」= アクティブなログファイルとそのアーカイブディレクトリ、およびそれを守るリースの組。
// stable: <baseDir>/daemon/daemon.log + daemon/archive/
// fallback: <baseDir>/daemon/runs/run-<runId>/daemon.log + .../archive/
interface DaemonLogFamily {
  mode: 'stable' | 'fallback';
  activePath: string;
  archiveDir: string;
  familyDir: string;
  releaseLease: () => Promise<void>;
  lease: LeaseHandle;
}

// 【補足】ファイル出力側の可変状態。
// - currentBytes: アクティブファイルの現在サイズ（ローテーション判定に使う）
// - exclusiveBootCreate: fallback の最初の書き込みは 'wx'（既存なら失敗）で新規作成する
// - poisoned: 書き込み失敗やリース喪失で、この実行中はファイル出力を停止したことを示す
// - nextRotationRetryAt: ローテーション失敗後、次に試してよい単調時計（performance.now）上の時刻
interface FileSinkState {
  currentBytes: number;
  archives: ArchiveEntry[];
  nextArchiveGeneration: number;
  archiveAvailable: boolean;
  exclusiveBootCreate: boolean;
  poisoned: boolean;
  nextRotationRetryAt: number;
}

interface ConcreteLoggerHandle {
  logger: DaemonLogger;
  writeInitialRecord(
    record: string,
    forceRotation?: boolean,
  ): Promise<'written' | 'dropped' | 'unknown'>;
}

// 【補足】ログの基準ディレクトリの決定順: 環境変数 QWEN_RUNTIME_DIR → 設定の runtimeOutputDir →
// グローバルの ~/.qwen。resolveDaemonLogBaseDir() はその下の `debug` を返す。
function getRuntimeBaseDir(runtimeOutputDir?: string, cwd?: string): string {
  const envDir = process.env['QWEN_RUNTIME_DIR'];
  if (envDir) return resolveConfigPathLite(envDir);
  if (runtimeOutputDir) return resolveConfigPathLite(runtimeOutputDir, cwd);
  return getGlobalQwenDirLite();
}

export function resolveDaemonLogBaseDir(
  runtimeOutputDir?: string,
  cwd?: string,
): string {
  return nodePath.join(getRuntimeBaseDir(runtimeOutputDir, cwd), 'debug');
}

// 【補足】QWEN_DAEMON_LOG_FILE=0/false/off/no ならファイル出力をしない（stderr のみ）。
function isOptedOut(): boolean {
  const raw = process.env['QWEN_DAEMON_LOG_FILE'];
  if (!raw) return false;
  return ['0', 'false', 'off', 'no'].includes(raw.trim().toLowerCase());
}

// 【補足】ワークスペースパスの SHA-256 の先頭 8 桁。起動ログに載せ、パスを見ずにワークスペースを識別できるようにする。
function computeWorkspaceHash(boundWorkspace: string): string {
  return crypto
    .createHash('sha256')
    .update(boundWorkspace)
    .digest('hex')
    .slice(0, 8);
}

function computeDaemonId(pid: number): string {
  return `daemon:${pid}`;
}

// 【補足】Node のシステムエラー（ErrnoException）で、code が指定値（ENOENT / ELOCKED 等）かを判定する型安全なヘルパー。
// catch した値は TS では unknown 型なので、instanceof と 'code' in で絞り込んでから参照する。
function isErrno(error: unknown, code: string): boolean {
  return (
    error instanceof Error &&
    'code' in error &&
    (error as NodeJS.ErrnoException).code === code
  );
}

// 【補足】既定ポリシーに上書き値をマージし、妥当性を検証する（負数・非有限値・サイズ系の 0・
// レコード上限がファイル上限やキュー上限を超える設定は TypeError）。
function resolvePolicy(
  overrides: Partial<DaemonLoggerPolicy> | undefined,
): DaemonLoggerPolicy {
  const policy = { ...DEFAULT_POLICY, ...overrides };
  for (const [name, value] of Object.entries(policy)) {
    if (!Number.isFinite(value) || value < 0) {
      throw new TypeError(`Invalid daemon logger policy ${name}=${value}`);
    }
  }
  if (
    policy.maxBytes === 0 ||
    policy.maxArchives === 0 ||
    policy.maxRecordBytes === 0 ||
    policy.maxPendingBytes === 0
  ) {
    throw new TypeError(
      'Daemon logger size/count policy values must be positive',
    );
  }
  if (policy.maxRecordBytes > policy.maxBytes) {
    throw new TypeError(
      'Daemon logger maxRecordBytes must not exceed maxBytes',
    );
  }
  if (policy.maxRecordBytes > policy.maxPendingBytes) {
    throw new TypeError(
      'Daemon logger maxRecordBytes must not exceed maxPendingBytes',
    );
  }
  return policy;
}

function statusSnapshot(
  runId: string,
  mode: DaemonLogMode,
  issues: ReadonlySet<DaemonLogIssue>,
  droppedRecords: number,
  droppedBytes: number,
): DaemonLoggerStatus {
  return {
    runId,
    mode,
    health: issues.size === 0 ? 'ok' : 'degraded',
    issues: ISSUE_ORDER.filter((issue) => issues.has(issue)),
    droppedRecords,
    droppedBytes,
  };
}

// 【補足】ファイル出力なしの縮退ロガー。オプトアウト時や、ファイル出力の初期化に失敗した場合に使う。
// raw() は何もしない（ファイル専用のため）。getLogPath() は空文字列を返す。
function createStderrOnlyLogger(input: {
  runId: string;
  identity: DaemonLogIdentity;
  daemonId: string;
  now: () => Date;
  stderr: (line: string) => void;
  issues: ReadonlySet<DaemonLogIssue>;
}): DaemonLogger {
  const tee = (
    level: DaemonLogLevel,
    message: string,
    ctx?: DaemonLogContext,
    err?: Error,
  ) => {
    const traceContext = getActiveTraceContext();
    input.stderr(
      formatDaemonLogLine({
        level,
        message,
        now: input.now(),
        ctx,
        err,
        traceContext,
        pid: input.identity.pid,
        port: input.identity.port,
      }).trimEnd(),
    );
  };
  return {
    info: (message, ctx) => tee('INFO', message, ctx),
    warn: (message, ctx) => tee('WARN', message, ctx),
    error: (message, err, ctx) => tee('ERROR', message, ctx, err ?? undefined),
    raw: () => {},
    setPort: (value) => {
      input.identity.port = value;
    },
    getLogPath: () => '',
    getDaemonId: () => input.daemonId,
    getStatus: () =>
      statusSnapshot(input.runId, 'stderr-only', input.issues, 0, 0),
    flush: () => Promise.resolve(),
    close: () => Promise.resolve(),
  };
}

// 【補足】レコードを UTF-8 で maxBytes 以内に切り詰め、末尾に `[truncated originalBytes=N]` を付ける。
// while ループは、切断位置が UTF-8 のマルチバイト文字の途中（継続バイト 0b10xxxxxx）にならないよう、
// 文字の先頭バイトまで戻している（日本語などが文字化けしないように）。
function capUtf8Record(record: string, maxBytes: number): string {
  const bytes = Buffer.from(record, 'utf8');
  if (bytes.length <= maxBytes) return record;
  const marker = `\n[truncated originalBytes=${bytes.length}]\n`;
  const markerBytes = Buffer.from(marker, 'utf8');
  if (markerBytes.length >= maxBytes) {
    return Buffer.from('[truncated]\n', 'utf8')
      .subarray(0, maxBytes)
      .toString('utf8');
  }
  let prefixBytes = maxBytes - markerBytes.length;
  while (prefixBytes > 0 && (bytes[prefixBytes] & 0xc0) === 0x80) {
    prefixBytes -= 1;
  }
  return bytes.subarray(0, prefixBytes).toString('utf8') + marker;
}

// 【補足】dirPath が「シンボリックリンクではない本物のディレクトリ」であることを保証する（無ければ 0o700 で作成）。
// lstat（リンクを辿らない stat）を使うのは、シンボリックリンク経由で他の場所へ書かせる攻撃を防ぐため。
// mutationAllowed が false（リースを失った等）なら作成しない。
async function ensureRealDirectory(
  fs: DaemonLoggerFs,
  dirPath: string,
  mutationAllowed: () => boolean = () => true,
): Promise<void> {
  try {
    const existing = await fs.lstat(dirPath);
    if (!existing.isDirectory() || existing.isSymbolicLink()) {
      throw new Error(`${dirPath} is not a real directory`);
    }
    return;
  } catch (error) {
    if (!isErrno(error, 'ENOENT')) throw error;
  }
  if (!mutationAllowed()) {
    throw new Error(`File mutation is no longer allowed for ${dirPath}`);
  }
  await fs.mkdir(dirPath, { recursive: true, mode: DIRECTORY_MODE });
  const created = await fs.lstat(dirPath);
  if (!created.isDirectory() || created.isSymbolicLink()) {
    throw new Error(`${dirPath} is not a real directory`);
  }
}

async function activeFileSize(
  fs: DaemonLoggerFs,
  activePath: string,
): Promise<number> {
  try {
    const stat = await fs.lstat(activePath);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new Error(`${activePath} is not a regular file`);
    }
    return stat.size;
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return 0;
    throw error;
  }
}

// 【補足】既存ファイルの最後の 1 バイトが改行かを確認する。前回のプロセスが行の途中でクラッシュした場合、
// 起動ログの前に改行を補い、previousTailIncomplete=true を記録するために使う（initDaemonLogger の tryFamily 参照）。
async function lastByteIsNewline(
  fs: DaemonLoggerFs,
  activePath: string,
  size: number,
): Promise<boolean> {
  if (size === 0) return true;
  const handle = await fs.open(activePath, 'r');
  try {
    const buffer = Buffer.allocUnsafe(1);
    const result = await handle.read(buffer, 0, 1, size - 1);
    return result.bytesRead === 1 && buffer[0] === 0x0a;
  } finally {
    await handle.close();
  }
}

function archiveTimestamp(now: Date): string {
  return now.toISOString().replace(/[-:.]/g, '');
}

// 【補足】アーカイブディレクトリから命名規則に合うファイルだけを集め、世代番号（同じなら名前）の昇順に並べる。
// 先頭が最古、末尾が最新。
async function scanArchives(
  fs: DaemonLoggerFs,
  archiveDir: string,
): Promise<ArchiveEntry[]> {
  const entries = await fs.readdir(archiveDir, { withFileTypes: true });
  const archives: ArchiveEntry[] = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const match = ARCHIVE_RE.exec(entry.name);
    if (!match) continue;
    archives.push({ name: entry.name, generation: Number(match[1]) });
  }
  archives.sort(
    (a, b) => a.generation - b.generation || a.name.localeCompare(b.name),
  );
  return archives;
}

// 【補足】ロック取得の再試行設定。予算 0 なら再試行しない（即座に ELOCKED で失敗）。それ以外は
// 50ms から最大 400ms まで倍々に待つ指数バックオフ（ランダム揺らぎ付き）で、合計 maxRetryTime まで。
function lockRetries(maxRetryTime: number): lockfile.LockOptions['retries'] {
  if (maxRetryTime <= 0) return 0;
  return {
    retries: 4,
    factor: 2,
    minTimeout: 50,
    maxTimeout: 400,
    randomize: true,
    maxRetryTime,
  };
}

// 【補足】proper-lockfile でロック（リース）を取得し、LeaseHandle に包んで返す。
// proper-lockfile はロックディレクトリ（lockPath）を作り、update 間隔で mtime を更新し続ける。
// stale 時間を超えて更新されていないロックは「放置」とみなされ他者が奪える。奪われた等の異常は
// onCompromised で通知されるので、lease.compromised を立てて以降のファイル変更を止める。
// 取得直後にロックディレクトリの権限を 0o700 にし、失敗したらロックを解放して例外を投げ直す。
async function acquireLease(input: {
  fs: DaemonLoggerFs;
  acquireLock: AcquireLock;
  targetPath: string;
  lockPath: string;
  policy: DaemonLoggerPolicy;
  retryBudgetMs: number;
  onCompromised?: (error: Error) => void;
}): Promise<LeaseHandle> {
  const lease: LeaseHandle = {
    compromised: false,
    released: false,
    release: async () => {},
  };
  const release = await input.acquireLock(input.targetPath, {
    lockfilePath: input.lockPath,
    realpath: true,
    stale: input.policy.lockStaleMs,
    update: input.policy.lockUpdateMs,
    retries: lockRetries(input.retryBudgetMs),
    onCompromised: (error) => {
      if (lease.released) return;
      lease.compromised = true;
      try {
        input.onCompromised?.(error);
      } catch {
        // A diagnostic sink failure must not restore proper-lockfile's
        // default process-throwing compromise behavior.
        // 診断出力先の失敗によって、proper-lockfile 既定の「compromise 時にプロセスで例外を投げる」
        // 振る舞いに戻ってしまってはならない（ここで例外を握りつぶすのはそのため）。
      }
    },
  });
  try {
    if (lease.compromised) {
      throw new Error(
        `Lease was compromised while acquiring ${input.lockPath}`,
      );
    }
    await input.fs.chmod(input.lockPath, DIRECTORY_MODE);
  } catch (error) {
    lease.released = true;
    await release().catch(() => {});
    throw error;
  }
  lease.release = async () => {
    if (lease.released) return;
    lease.released = true;
    await release();
  };
  return lease;
}

// 【補足】daemon/latest というシンボリックリンクを現在のアクティブログに向け直す（ベストエフォート）。
// 運用者が `tail -f .../daemon/latest` のように最新ログを辿れるようにするため。
async function updateLatestBestEffort(
  fs: DaemonLoggerFs,
  daemonDir: string,
  targetPath: string,
  mutationAllowed: () => boolean,
): Promise<void> {
  const linkPath = nodePath.join(daemonDir, 'latest');
  if (!mutationAllowed()) return;
  try {
    await fs.unlink(linkPath);
  } catch {
    // Missing or inaccessible aliases are non-fatal.
    // エイリアス（latest リンク）が無い・アクセスできない場合も致命的ではない。
  }
  if (!mutationAllowed()) return;
  try {
    await fs.symlink(nodePath.relative(daemonDir, targetPath), linkPath);
  } catch {
    // Symlink creation is best-effort, especially on Windows.
    // シンボリックリンクの作成はベストエフォート（特に Windows では権限の都合で失敗しやすい）。
  }
}

// 【補足】runs/recent-fallback ファイル（「直近の fallback ディレクトリ名」を記録したロケーター）を読む。
// 内容が命名規則に合わなければ無視する。writeRecentFallback() は一時ファイルに書いてから rename する
// （rename はアトミックなので、読み手が書きかけの内容を見ることがない）。
async function readRecentFallback(
  fs: DaemonLoggerFs,
  runsDir: string,
): Promise<string | undefined> {
  try {
    const raw = await fs.readFile(
      nodePath.join(runsDir, 'recent-fallback'),
      'utf8',
    );
    const name = raw.trim();
    return FALLBACK_DIR_RE.test(name) ? name : undefined;
  } catch {
    return undefined;
  }
}

async function writeRecentFallback(
  fs: DaemonLoggerFs,
  runsDir: string,
  name: string | undefined,
  mutationAllowed: () => boolean = () => true,
): Promise<void> {
  const locatorPath = nodePath.join(runsDir, 'recent-fallback');
  if (!name) {
    if (!mutationAllowed()) {
      throw new Error('Fallback locator mutation is no longer allowed');
    }
    try {
      await fs.unlink(locatorPath);
    } catch (error) {
      if (!isErrno(error, 'ENOENT')) throw error;
    }
    return;
  }
  if (!FALLBACK_DIR_RE.test(name)) {
    throw new Error(`Invalid fallback locator target: ${name}`);
  }
  const tempPath = nodePath.join(runsDir, '.recent-fallback.tmp');
  try {
    const tempStat = await fs.lstat(tempPath);
    if (!tempStat.isFile() || tempStat.isSymbolicLink()) {
      throw new Error(`${tempPath} is not a regular file`);
    }
    if (!mutationAllowed()) {
      throw new Error('Fallback locator mutation is no longer allowed');
    }
    await fs.unlink(tempPath);
  } catch (error) {
    if (!isErrno(error, 'ENOENT')) throw error;
  }
  if (!mutationAllowed()) {
    throw new Error('Fallback locator mutation is no longer allowed');
  }
  await fs.writeFile(tempPath, `${name}\n`, {
    encoding: 'utf8',
    mode: FILE_MODE,
    flag: 'wx',
  });
  if (!mutationAllowed()) {
    throw new Error('Fallback locator mutation is no longer allowed');
  }
  await fs.rename(tempPath, locatorPath);
}

async function listFallbackDirectories(
  fs: DaemonLoggerFs,
  runsDir: string,
): Promise<string[]> {
  const entries = await fs.readdir(runsDir, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isDirectory() && FALLBACK_DIR_RE.test(entry.name))
    .map((entry) => entry.name)
    .sort();
}

async function fallbackActivityMtime(
  fs: DaemonLoggerFs,
  familyDir: string,
): Promise<number> {
  try {
    return (await fs.lstat(nodePath.join(familyDir, 'daemon.log'))).mtimeMs;
  } catch (error) {
    if (!isErrno(error, 'ENOENT')) throw error;
    return (await fs.lstat(familyDir)).mtimeMs;
  }
}

// 【補足】runs/ 配下の古い fallback ディレクトリを掃除する。手順:
// 1. 各 run-* ディレクトリの所有者ロック（.owner.lock）を再試行なしで取得を試みる
//    - ELOCKED（他のデーモンが使用中）なら live として残す
//    - 取れたものは非アクティブ（inactive）として最終更新時刻と共に保持
// 2. 非アクティブのうち 1 つだけを残す（優先順: preferredInactive → ロケーターが指すもの → 最も新しいもの）
// 3. 残り以外の非アクティブなディレクトリを削除し、ロケーター（recent-fallback）を更新
// 4. finally で、まだ解放していないロックをすべて解放
// 呼び出し元: allocateFallbackFamily / closeFallbackFamily / cleanupFallbacksBestEffort（いずれもメンテナンスロック保持中）。
async function cleanupFallbackFamilies(input: {
  fs: DaemonLoggerFs;
  acquireLock: AcquireLock;
  policy: DaemonLoggerPolicy;
  runsDir: string;
  preferredInactive?: string;
  mutationAllowed?: () => boolean;
}): Promise<void> {
  const mutationAllowed = input.mutationAllowed ?? (() => true);
  const locator = await readRecentFallback(input.fs, input.runsDir);
  const names = await listFallbackDirectories(input.fs, input.runsDir);
  const live = new Set<string>();
  const inactive: Array<{
    name: string;
    mtimeMs: number;
    lease: LeaseHandle;
  }> = [];
  try {
    for (const name of names) {
      if (!mutationAllowed()) {
        throw new Error('Fallback cleanup lease was compromised');
      }
      const familyDir = nodePath.join(input.runsDir, name);
      let lease: LeaseHandle | undefined;
      try {
        lease = await acquireLease({
          fs: input.fs,
          acquireLock: input.acquireLock,
          targetPath: familyDir,
          lockPath: nodePath.join(familyDir, '.owner.lock'),
          policy: input.policy,
          retryBudgetMs: 0,
        });
        if (!mutationAllowed()) {
          throw new Error('Fallback cleanup lease was compromised');
        }
        if (lease.compromised) {
          await lease.release().catch(() => {});
          throw new Error(`Fallback owner lease was compromised: ${familyDir}`);
        }
        inactive.push({
          name,
          mtimeMs: await fallbackActivityMtime(input.fs, familyDir),
          lease,
        });
      } catch (error) {
        await lease?.release().catch(() => {});
        if (isErrno(error, 'ELOCKED')) {
          live.add(name);
          continue;
        }
        throw error;
      }
    }

    const inactiveNames = new Set(inactive.map((entry) => entry.name));
    const retainedInactive =
      (input.preferredInactive && inactiveNames.has(input.preferredInactive)
        ? input.preferredInactive
        : undefined) ??
      (locator && inactiveNames.has(locator) ? locator : undefined) ??
      inactive
        .slice()
        .sort(
          (a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name),
        )[0]?.name;

    for (const entry of inactive) {
      await entry.lease.release();
      if (entry.name === retainedInactive) continue;
      if (!mutationAllowed()) {
        throw new Error('Fallback cleanup lease was compromised');
      }
      await input.fs.rm(nodePath.join(input.runsDir, entry.name), {
        recursive: true,
        force: true,
      });
    }
    const remaining = [...live, ...(retainedInactive ? [retainedInactive] : [])]
      .filter((name, index, all) => all.indexOf(name) === index)
      .sort();
    const nextLocator =
      retainedInactive ??
      (locator && remaining.includes(locator) ? locator : remaining.at(-1));
    if (locator !== nextLocator) {
      await writeRecentFallback(
        input.fs,
        input.runsDir,
        nextLocator,
        mutationAllowed,
      ).catch(() => {});
    }
  } finally {
    await Promise.all(
      inactive
        .filter((entry) => !entry.lease.released)
        .map((entry) => entry.lease.release().catch(() => {})),
    );
  }
}

// 【補足】runs/ ディレクトリ全体の保守用ロック（.maintenance.lock）。fallback ディレクトリの作成・削除・
// ロケーター更新を複数デーモン間で直列化するために使う。
async function acquireMaintenanceLease(input: {
  fs: DaemonLoggerFs;
  acquireLock: AcquireLock;
  policy: DaemonLoggerPolicy;
  runsDir: string;
  retryBudgetMs: number;
}): Promise<LeaseHandle> {
  await ensureRealDirectory(input.fs, input.runsDir);
  return acquireLease({
    fs: input.fs,
    acquireLock: input.acquireLock,
    targetPath: input.runsDir,
    lockPath: nodePath.join(input.runsDir, '.maintenance.lock'),
    policy: input.policy,
    retryBudgetMs: input.retryBudgetMs,
  });
}

// 【補足】stable ログが他のデーモンに所有されている等で使えないとき、この実行専用の fallback ファミリー
// （runs/run-<runId>/）を確保する。保守ロック取得 → 古い fallback の掃除 → ディレクトリ作成 →
// 所有者ロック取得 → 保守ロック解放、の順。途中で失敗したら作ったディレクトリとロックを片付けて例外を投げ直す。
async function allocateFallbackFamily(input: {
  fs: DaemonLoggerFs;
  acquireLock: AcquireLock;
  policy: DaemonLoggerPolicy;
  daemonDir: string;
  runId: string;
  onCompromised: (error: Error) => void;
}): Promise<DaemonLogFamily> {
  const runsDir = nodePath.join(input.daemonDir, 'runs');
  const maintenance = await acquireMaintenanceLease({
    ...input,
    runsDir,
    retryBudgetMs: input.policy.maintenanceAcquireBudgetMs,
  });
  let familyDir: string | undefined;
  let familyCreated = false;
  let lease: LeaseHandle | undefined;
  const maintenanceAllowsMutation = () =>
    !maintenance.compromised && !maintenance.released;
  try {
    if (!maintenanceAllowsMutation()) {
      throw new Error('Fallback maintenance lease was compromised');
    }
    await cleanupFallbackFamilies({
      ...input,
      runsDir,
      mutationAllowed: maintenanceAllowsMutation,
    });
    if (!maintenanceAllowsMutation()) {
      throw new Error('Fallback maintenance lease was compromised');
    }
    const name = `run-${input.runId}`;
    familyDir = nodePath.join(runsDir, name);
    await input.fs.mkdir(familyDir, { mode: DIRECTORY_MODE });
    familyCreated = true;
    if (!maintenanceAllowsMutation()) {
      throw new Error('Fallback maintenance lease was compromised');
    }
    lease = await acquireLease({
      fs: input.fs,
      acquireLock: input.acquireLock,
      targetPath: familyDir,
      lockPath: nodePath.join(familyDir, '.owner.lock'),
      policy: input.policy,
      retryBudgetMs: 0,
      onCompromised: input.onCompromised,
    });
    if (!maintenanceAllowsMutation()) {
      throw new Error('Fallback maintenance lease was compromised');
    }
  } catch (error) {
    await lease?.release().catch(() => {});
    if (familyCreated && familyDir && maintenanceAllowsMutation()) {
      await input.fs
        .rm(familyDir, { recursive: true, force: true })
        .catch(() => {});
    }
    await maintenance.release().catch(() => {});
    throw error;
  }
  try {
    await maintenance.release();
  } catch (error) {
    await lease.release().catch(() => {});
    throw error;
  }
  return {
    mode: 'fallback',
    activePath: nodePath.join(familyDir, 'daemon.log'),
    archiveDir: nodePath.join(familyDir, 'archive'),
    familyDir,
    lease,
    releaseLease: lease.release,
  };
}

// 【補足】確保したが初期化に失敗した fallback ディレクトリを（可能なら）削除する。保守ロックが取れない・
// リースが奪われている場合は削除せずロック解放だけ行う（他者の管理下にあるかもしれないため）。
async function removeFailedFallbackBestEffort(input: {
  fs: DaemonLoggerFs;
  acquireLock: AcquireLock;
  policy: DaemonLoggerPolicy;
  family: DaemonLogFamily;
}): Promise<void> {
  if (input.family.lease.compromised) {
    await input.family.releaseLease().catch(() => {});
    return;
  }
  const runsDir = nodePath.dirname(input.family.familyDir);
  let maintenance: LeaseHandle | undefined;
  try {
    maintenance = await acquireMaintenanceLease({
      ...input,
      runsDir,
      retryBudgetMs: 0,
    });
  } catch {
    await input.family.releaseLease().catch(() => {});
    return;
  }
  try {
    if (maintenance.compromised) {
      await input.family.releaseLease().catch(() => {});
      return;
    }
    try {
      await input.family.releaseLease();
    } catch {
      return;
    }
    if (maintenance.compromised || input.family.lease.compromised) return;
    await input.fs
      .rm(input.family.familyDir, { recursive: true, force: true })
      .catch(() => {});
  } finally {
    await maintenance.release().catch(() => {});
  }
}

// 【補足】fallback ロガーの close 時処理。所有者ロックを解放した上で、自分のディレクトリを
// 「残す非アクティブ」に指定して掃除し、ロケーターを自分に向ける（次回の調査で直近のログを見つけやすくするため）。
async function closeFallbackFamily(input: {
  fs: DaemonLoggerFs;
  acquireLock: AcquireLock;
  policy: DaemonLoggerPolicy;
  family: DaemonLogFamily;
  onRetentionError: (error: unknown) => void;
}): Promise<void> {
  if (input.family.lease.compromised) {
    await input.family.releaseLease().catch(() => {});
    return;
  }
  const runsDir = nodePath.dirname(input.family.familyDir);
  let maintenance: LeaseHandle | undefined;
  try {
    maintenance = await acquireMaintenanceLease({
      ...input,
      runsDir,
      retryBudgetMs: 0,
    });
  } catch {
    await input.family.releaseLease().catch(input.onRetentionError);
    return;
  }
  try {
    if (maintenance.compromised) {
      throw new Error('Fallback maintenance lease was compromised');
    }
    await input.family.releaseLease();
    const name = nodePath.basename(input.family.familyDir);
    const mutationAllowed = () =>
      !maintenance.compromised && !input.family.lease.compromised;
    await cleanupFallbackFamilies({
      ...input,
      runsDir,
      preferredInactive: name,
      mutationAllowed,
    });
    await writeRecentFallback(input.fs, runsDir, name, mutationAllowed);
  } catch (error) {
    await input.family.releaseLease().catch(input.onRetentionError);
    input.onRetentionError(error);
  } finally {
    await maintenance.release().catch(input.onRetentionError);
  }
}

// 【補足】stable ログを確保できたデーモンが、起動時に古い fallback ディレクトリを掃除する（ベストエフォート）。
// runs/ が無ければ何もしない。保守ロックが他者に取られていれば（ELOCKED）黙って諦める。
async function cleanupFallbacksBestEffort(input: {
  fs: DaemonLoggerFs;
  acquireLock: AcquireLock;
  policy: DaemonLoggerPolicy;
  daemonDir: string;
  onRetentionError: (error: unknown) => void;
  mutationAllowed?: () => boolean;
}): Promise<void> {
  const runsDir = nodePath.join(input.daemonDir, 'runs');
  try {
    const stat = await input.fs.lstat(runsDir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new Error(`${runsDir} is not a real directory`);
    }
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return;
    input.onRetentionError(error);
    return;
  }
  let maintenance: LeaseHandle | undefined;
  try {
    const currentMaintenance = await acquireMaintenanceLease({
      ...input,
      runsDir,
      retryBudgetMs: 0,
    });
    maintenance = currentMaintenance;
    const mutationAllowed = () =>
      !currentMaintenance.compromised &&
      !currentMaintenance.released &&
      (input.mutationAllowed?.() ?? true);
    if (!mutationAllowed()) {
      throw new Error('Fallback maintenance lease was compromised');
    }
    await cleanupFallbackFamilies({
      ...input,
      runsDir,
      mutationAllowed,
    });
  } catch (error) {
    if (!isErrno(error, 'ELOCKED')) input.onRetentionError(error);
  } finally {
    await maintenance?.release().catch(input.onRetentionError);
  }
}

// 【補足】ファイル出力ありのロガー本体を作る。設計の要点:
// - 書き込みは `pending` という Promise チェーンに順番に連結し、1 件ずつ直列に appendFile する
//   （Node はシングルスレッドだが、非同期 I/O の完了順を保証するためにチェーンで直列化する）。
// - pendingBytes がポリシー上限を超えると、新しいレコードのファイル側コピーは破棄して件数・バイト数を数える
//   （stderr 側には常に出る）。後で「破棄された」旨の要約レコードをファイルに書く。
// - ローテーション: 書き込むとサイズ上限を超える場合、アクティブファイルを archive/ に rename してから書く。
// - 書き込み失敗やリース喪失時は poisoned にして、この実行中はファイル出力を止める。
// 戻り値の writeInitialRecord は initDaemonLogger が起動ログを同期的に（await して）書くために使う。
function createConcreteLogger(input: {
  fs: DaemonLoggerFs;
  acquireLock: AcquireLock;
  policy: DaemonLoggerPolicy;
  family: DaemonLogFamily;
  state: FileSinkState;
  runId: string;
  identity: DaemonLogIdentity;
  daemonId: string;
  now: () => Date;
  monotonicNow: () => number;
  stderr: (line: string) => void;
  issues: Set<DaemonLogIssue>;
  warnOnce: (key: string, message: string) => void;
}): ConcreteLoggerHandle {
  let pending: Promise<void> = Promise.resolve();
  let pendingBytes = 0;
  let droppedRecords = 0;
  let droppedBytes = 0;
  let reportedDroppedRecords = 0;
  let reportedDroppedBytes = 0;
  let overflowEpisode = false;
  let dropSummaryPending = false;
  let acceptingFileRecords = true;
  let closePromise: Promise<void> | undefined;

  // 【補足】ファイルに書けなかったレコードを計上する。キュー溢れの場合は、溢れが続いている間（overflowEpisode）
  // 最初の 1 回だけ stderr に通知する。
  const markDropped = (bytes: number, queueOverflow = false) => {
    droppedRecords += 1;
    droppedBytes += bytes;
    if (queueOverflow) {
      input.issues.add('queue_overflow');
      if (!overflowEpisode) {
        overflowEpisode = true;
        input.stderr(
          `${renderIdentityPrefix(input.identity)}qwen serve: daemon log queue limit reached; dropping file copies until capacity recovers`,
        );
      }
    }
  };

  const markRotationFailure = (message: string, error?: unknown) => {
    input.issues.add('rotation_failed');
    input.state.nextRotationRetryAt =
      input.monotonicNow() + input.policy.rotationRetryIntervalMs;
    input.warnOnce(
      `rotation:${message}`,
      `qwen serve: daemon log rotation failed; ${message}${
        error
          ? `: ${error instanceof Error ? error.message : String(error)}`
          : ''
      }`,
    );
  };

  const markRetentionFailure = (error: unknown) => {
    input.issues.add('retention_failed');
    input.warnOnce(
      'retention',
      `qwen serve: daemon log retention cleanup failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  };

  // 【補足】ファイルを変更してよいかの判定。poisoned でなく、リースが奪われても解放されてもいないこと。
  // 非同期処理の各 await の前後で何度も確認しているのは、待っている間にリースを失う可能性があるため。
  const fileMutationAllowed = (): boolean =>
    !input.state.poisoned &&
    !input.family.lease.compromised &&
    !input.family.lease.released;

  // 【補足】ローテーション前にアーカイブディレクトリを用意し、既存アーカイブを再スキャンして次の世代番号を決める。
  // 以前失敗していて再試行時刻前なら何もせず false を返す。
  const prepareArchives = async (): Promise<boolean> => {
    if (
      !input.state.archiveAvailable &&
      input.monotonicNow() < input.state.nextRotationRetryAt
    ) {
      return false;
    }
    try {
      await ensureRealDirectory(
        input.fs,
        input.family.archiveDir,
        fileMutationAllowed,
      );
      if (!fileMutationAllowed()) return false;
      input.state.archives = await scanArchives(
        input.fs,
        input.family.archiveDir,
      );
      input.state.nextArchiveGeneration =
        (input.state.archives.at(-1)?.generation ?? 0) + 1;
      input.state.archiveAvailable = true;
      input.state.nextRotationRetryAt = 0;
      return true;
    } catch (error) {
      if (!fileMutationAllowed()) return false;
      input.state.archiveAvailable = false;
      markRotationFailure('continuing without file rotation', error);
      return false;
    }
  };

  // 【補足】新しいアーカイブを 1 つ追加しても maxArchives を超えないよう、最古のアーカイブから削除する。
  const pruneForRotation = async (): Promise<boolean> => {
    while (input.state.archives.length >= input.policy.maxArchives) {
      if (!fileMutationAllowed()) return false;
      const oldest = input.state.archives[0];
      try {
        await input.fs.unlink(
          nodePath.join(input.family.archiveDir, oldest.name),
        );
        input.state.archives.shift();
      } catch (error) {
        if (isErrno(error, 'ENOENT')) {
          input.state.archives.shift();
          continue;
        }
        markRetentionFailure(error);
        input.state.nextRotationRetryAt =
          input.monotonicNow() + input.policy.rotationRetryIntervalMs;
        return false;
      }
    }
    return true;
  };

  // 【補足】次のアーカイブファイル名を決める。乱数部分が既存ファイルと衝突しないかを lstat で確認し、
  // 最大 ARCHIVE_NAME_ATTEMPTS 回まで作り直す。世代番号が 12 桁を超える場合は諦める。
  const archivePath = async (): Promise<ArchiveEntry | undefined> => {
    const generation = input.state.nextArchiveGeneration;
    if (generation > 999_999_999_999) {
      markRotationFailure('archive generation limit reached');
      return undefined;
    }
    for (let attempt = 0; attempt < ARCHIVE_NAME_ATTEMPTS; attempt += 1) {
      let name: string;
      try {
        name = `daemon-${String(generation).padStart(12, '0')}-${archiveTimestamp(input.now())}-${crypto.randomBytes(4).toString('hex')}.log`;
      } catch (error) {
        markRotationFailure('archive filename generation failed', error);
        return undefined;
      }
      const candidate = nodePath.join(input.family.archiveDir, name);
      try {
        await input.fs.lstat(candidate);
      } catch (error) {
        if (isErrno(error, 'ENOENT')) return { name, generation };
        markRotationFailure('archive target validation failed', error);
        return undefined;
      }
    }
    markRotationFailure('archive filename collision limit reached');
    return undefined;
  };

  // 【補足】アクティブファイルに 1 レコードを書く中核処理。戻り値:
  // 'written'=書けた / 'dropped'=書かなかった（ローテーション不能・リース喪失など）/
  // 'unknown'=書き込み中に失敗し、書けたかどうか分からない（以降 poisoned）。
  // 手順: (1) ローテーション要否を判定 → (2) 必要ならアーカイブ準備・古いものの削除・rename
  // → (3) fallback の初回は 'wx' で新規作成、それ以外は 'a'（追記）で書く。
  const appendActive = async (
    record: string,
    forceRotation = false,
  ): Promise<'written' | 'dropped' | 'unknown'> => {
    if (!fileMutationAllowed()) return 'dropped';
    const bytes = Buffer.byteLength(record, 'utf8');
    const needsRotation =
      input.state.currentBytes > 0 &&
      (forceRotation ||
        input.state.currentBytes + bytes > input.policy.maxBytes);
    if (needsRotation) {
      if (input.monotonicNow() < input.state.nextRotationRetryAt) {
        return 'dropped';
      }
      if (!(await prepareArchives())) return 'dropped';
      if (!fileMutationAllowed()) return 'dropped';
      if (!(await pruneForRotation())) return 'dropped';
      const archive = await archivePath();
      if (!archive) return 'dropped';
      if (!fileMutationAllowed()) return 'dropped';
      try {
        await input.fs.rename(
          input.family.activePath,
          nodePath.join(input.family.archiveDir, archive.name),
        );
      } catch (error) {
        markRotationFailure('active file rename failed', error);
        return 'dropped';
      }
      input.state.archives.push(archive);
      input.state.archives.sort(
        (a, b) => a.generation - b.generation || a.name.localeCompare(b.name),
      );
      input.state.nextArchiveGeneration = archive.generation + 1;
      input.state.currentBytes = 0;
      if (!fileMutationAllowed()) return 'dropped';
    }

    if (!fileMutationAllowed()) return 'dropped';
    try {
      if (input.state.exclusiveBootCreate) {
        await input.fs.writeFile(input.family.activePath, record, {
          encoding: 'utf8',
          mode: FILE_MODE,
          flag: 'wx',
        });
        input.state.exclusiveBootCreate = false;
      } else {
        await input.fs.appendFile(input.family.activePath, record, {
          encoding: 'utf8',
          mode: FILE_MODE,
          flag: 'a',
        });
      }
      input.state.currentBytes += bytes;
      return 'written';
    } catch (error) {
      input.state.poisoned = true;
      input.issues.add('write_failed');
      input.warnOnce(
        'write-failed',
        `qwen serve: daemon log write failed; file logging disabled for this run: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return 'unknown';
    }
  };

  // 【補足】まだファイルに報告していない破棄件数・バイト数があれば、その要約 WARN レコードを作る。
  const unreportedDropRecord = (): string | undefined => {
    const records = droppedRecords - reportedDroppedRecords;
    const bytes = droppedBytes - reportedDroppedBytes;
    if (records <= 0) return undefined;
    return capUtf8Record(
      buildDaemonFileLogLine(
        {
          level: 'WARN',
          message: 'daemon file log records dropped',
          now: input.now(),
          ctx: { droppedRecords: records, droppedBytes: bytes },
        },
        input.runId,
        input.identity.pid,
        input.identity.port,
      ),
      input.policy.maxRecordBytes,
    );
  };

  // 【補足】レコードを書き込みキュー（pending チェーン）に積む。キュー上限を超えるなら積まずに false を返す。
  // callerOriginated=true は利用者のログ（破棄時に計上する）、false はロガー内部の要約レコード。
  // `.catch(() => {})` でチェーンが reject 状態にならないようにし、後続のレコードの書き込みを止めない。
  // `.finally` で書き込み完了（成否問わず）時に pendingBytes を減らす。
  const enqueueRecord = (
    record: string,
    callerOriginated: boolean,
    onSettled?: (outcome: 'written' | 'dropped' | 'unknown') => void,
  ): boolean => {
    const bytes = Buffer.byteLength(record, 'utf8');
    if (pendingBytes + bytes > input.policy.maxPendingBytes) {
      if (callerOriginated) markDropped(bytes, true);
      return false;
    }
    pendingBytes += bytes;
    pending = pending
      .then(async () => {
        let outcome: 'written' | 'dropped' | 'unknown' = 'unknown';
        try {
          outcome = await appendActive(record);
          if (callerOriginated && outcome === 'dropped') markDropped(bytes);
        } catch (error) {
          input.state.poisoned = true;
          input.issues.add('write_failed');
          input.warnOnce(
            'queue-failed',
            `qwen serve: daemon log queue failed; file logging disabled for this run: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        } finally {
          onSettled?.(outcome);
        }
      })
      .catch(() => {})
      .finally(() => {
        pendingBytes -= bytes;
      });
    return true;
  };

  // 【補足】未報告の破棄があれば、次のレコードの前に要約レコードを積む。要約が書けたときだけ「報告済み」の値を進める。
  // 同時に複数の要約を積まないよう dropSummaryPending で制御する。
  const enqueueDropSummary = (): void => {
    if (dropSummaryPending) return;
    const summary = unreportedDropRecord();
    if (!summary) return;
    const summaryRecords = droppedRecords;
    const summaryBytes = droppedBytes;
    if (
      enqueueRecord(summary, false, (outcome) => {
        if (outcome === 'written') {
          reportedDroppedRecords = summaryRecords;
          reportedDroppedBytes = summaryBytes;
        }
        dropSummaryPending = false;
      })
    ) {
      dropSummaryPending = true;
      overflowEpisode = false;
    }
  };

  const submitFileRecord = (record: string): void => {
    if (!acceptingFileRecords) return;
    const bytes = Buffer.byteLength(record, 'utf8');
    if (!fileMutationAllowed()) {
      markDropped(bytes);
      return;
    }
    enqueueDropSummary();
    enqueueRecord(record, true);
  };

  // 【補足】tee（T 字分岐）: 同じログを stderr へ同期的に出し、ファイル用のレコードもキューに積む。
  // stderr とファイルで同じタイムスタンプ・トレース情報を使うため、先に 1 回だけ取得している。
  const tee = (
    level: DaemonLogLevel,
    message: string,
    ctx?: DaemonLogContext,
    err?: Error,
  ): void => {
    const timestamp = input.now();
    const traceContext = getActiveTraceContext();
    input.stderr(
      formatDaemonLogLine({
        level,
        message,
        now: timestamp,
        ctx,
        err,
        traceContext,
        pid: input.identity.pid,
        port: input.identity.port,
      }).trimEnd(),
    );
    submitFileRecord(
      capUtf8Record(
        buildDaemonFileLogLine(
          { level, message, now: timestamp, ctx, err, traceContext },
          input.runId,
          input.identity.pid,
          input.identity.port,
        ),
        input.policy.maxRecordBytes,
      ),
    );
  };

  // 【補足】close 時の後始末: キューの排出を待ち、未報告の破棄要約を書き、ファミリーに応じてリースを解放する
  // （fallback なら closeFallbackFamily で掃除とロケーター更新も行う）。
  const finalize = async (): Promise<void> => {
    await pending;
    const summary = unreportedDropRecord();
    if (summary && !input.state.poisoned && !input.family.lease.compromised) {
      if ((await appendActive(summary)) === 'written') {
        reportedDroppedRecords = droppedRecords;
        reportedDroppedBytes = droppedBytes;
      }
    }
    if (input.family.mode === 'fallback') {
      await closeFallbackFamily({
        ...input,
        onRetentionError: markRetentionFailure,
      });
    } else {
      await input.family.releaseLease().catch((error) => {
        input.warnOnce(
          'release-failed',
          `qwen serve: daemon log lease release failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      });
    }
  };

  const logger: DaemonLogger = {
    info: (message, ctx) => tee('INFO', message, ctx),
    warn: (message, ctx) => tee('WARN', message, ctx),
    error: (message, err, ctx) => tee('ERROR', message, ctx, err ?? undefined),
    raw: (line, level = 'info') => {
      submitFileRecord(
        capUtf8Record(
          buildDaemonFileLogLine(
            {
              level: level.toUpperCase() as DaemonLogLevel,
              message: line,
              now: input.now(),
            },
            input.runId,
            input.identity.pid,
            input.identity.port,
          ),
          input.policy.maxRecordBytes,
        ),
      );
    },
    setPort: (value) => {
      input.identity.port = value;
    },
    getLogPath: () => input.family.activePath,
    getDaemonId: () => input.daemonId,
    getStatus: () =>
      statusSnapshot(
        input.runId,
        input.family.mode,
        input.issues,
        droppedRecords,
        droppedBytes,
      ),
    flush: () => pending,
    // 【補足】close は冪等（2 回目以降は同じ Promise を返す）。finalize と期限（closeDrainBudgetMs）の
    // Promise.race で、時間予算を超えたら警告を出して先に resolve する（シャットダウンを止めないため）。
    // タイマーは unref() しており、このタイマーだけが原因でプロセス終了が遅れることはない。
    close: () => {
      if (closePromise) return closePromise;
      acceptingFileRecords = false;
      const finalizer = finalize().catch((error) => {
        try {
          input.warnOnce(
            'close-failed',
            `qwen serve: daemon log close failed: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        } catch {
          // close() is non-rejecting even if stderr itself is unavailable.
          // stderr 自体が使えない場合でも close() は reject しない。
        }
      });
      let timeout: NodeJS.Timeout | undefined;
      const deadline = new Promise<void>((resolve) => {
        timeout = setTimeout(() => {
          try {
            input.warnOnce(
              'close-timeout',
              `qwen serve: daemon log close drain exceeded ${input.policy.closeDrainBudgetMs}ms; ownership will release after pending I/O settles or process exit`,
            );
          } catch {
            // close() is non-rejecting even if stderr itself is unavailable.
            // stderr 自体が使えない場合でも close() は reject しない。
          } finally {
            resolve();
          }
        }, input.policy.closeDrainBudgetMs);
        timeout.unref();
      });
      closePromise = Promise.race([finalizer, deadline]).then(() => {
        if (timeout) clearTimeout(timeout);
      });
      return closePromise;
    },
  };
  return { logger, writeInitialRecord: appendActive };
}

// 【補足】デーモンロガーを初期化して返すエントリポイント（run-qwen-serve.ts から呼ばれる）。
// どの経路でも例外は投げず、最悪でも stderr のみのロガーを返す。決定の流れ:
// 1. オプトアウトなら stderr のみ
// 2. <baseDir>/daemon ディレクトリを用意（失敗なら stderr のみ）
// 3. stable ログのロック（.stable-writer.lock）を最大 stableAcquireBudgetMs まで再試行して取得
//    → 取れたら daemon.log で初期化し、latest リンク更新と古い fallback の掃除をして返す
//    → ELOCKED（他のデーモンが所有）や失敗なら 4 へ
// 4. fallback ファミリー（runs/run-<runId>/）を確保して初期化し、ロケーターを更新して返す
// 5. それも失敗したら stderr のみ
export async function initDaemonLogger(
  opts: InitDaemonLoggerOptions,
): Promise<DaemonLogger> {
  const pid = opts.pid ?? process.pid;
  const identity: DaemonLogIdentity = { pid };
  const now = opts.now ?? (() => new Date());
  const monotonicNow = opts.monotonicNow ?? (() => performance.now());
  const stderr = opts.stderr ?? writeStderrLine;
  const baseDir = opts.baseDir ?? resolveDaemonLogBaseDir();
  const runId = opts.runId ?? crypto.randomBytes(16).toString('hex');
  const policy = resolvePolicy(opts.policy);
  const fs = opts.fs ?? nodeFs.promises;
  const acquireLock = opts.acquireLock ?? lockfile.lock;
  const issues = new Set<DaemonLogIssue>();
  const warned = new Set<string>();
  // 【補足】同じキーの警告は 1 回だけ stderr に出す（ログ出力の失敗が延々と stderr を埋めないように）。
  const warnOnce = (key: string, message: string) => {
    if (warned.has(key)) return;
    warned.add(key);
    try {
      // Bare diagnostics bypass the tee, so they carry the identity here —
      // the write-failure line is the one an operator greps in a shared sink.
      // 素の診断出力は tee を経由しないので、ここで識別情報（pid/port）を付ける。
      // 書き込み失敗の行は、運用者が共有のログ収集先で grep する対象になるため。
      stderr(`${renderIdentityPrefix(identity)}${message}`);
    } catch {
      // Internal diagnostics must not bypass lease cleanup paths.
      // 内部診断の失敗（例外）によって、リースの後始末処理が飛ばされてはならない。
    }
  };

  if (isOptedOut()) {
    return createStderrOnlyLogger({
      runId,
      identity,
      daemonId: computeDaemonId(pid),
      now,
      stderr,
      issues,
    });
  }

  const daemonDir = nodePath.join(baseDir, 'daemon');
  try {
    await ensureRealDirectory(fs, daemonDir);
  } catch (error) {
    issues.add('init_failed');
    warnOnce(
      'init',
      `qwen serve: daemon log disabled — init failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return createStderrOnlyLogger({
      runId,
      identity,
      daemonId: computeDaemonId(pid),
      now,
      stderr,
      issues,
    });
  }

  // 【補足】リースが奪われたら、現在のファイル状態を poisoned にしてファイル出力を即座に止める。
  let currentState: FileSinkState | undefined;
  const onCompromised = (error: Error) => {
    issues.add('lease_compromised');
    if (currentState) currentState.poisoned = true;
    warnOnce(
      'lease-compromised',
      `qwen serve: daemon log lease compromised; file logging disabled for this run: ${error.message}`,
    );
  };

  // 【補足】指定ファミリー（stable / fallback）でファイルロガーの構築を試みる。成功ならロガー、失敗なら undefined。
  // 手順: 既存サイズと末尾改行を確認 → アーカイブをスキャン → 状態を作る → 起動ログ "daemon started" を書く
  // （書けなければ失敗扱い）→ 保持数を超えた古いアーカイブを削除。
  // 末尾が改行でない（前回が途中で終わった）場合は、先頭に改行を補い previousTailIncomplete=true を付けた
  // 起動レコードを使う。ただしローテーションが起きる場合は新ファイルに書くので補正は不要。
  const tryFamily = async (
    family: DaemonLogFamily,
  ): Promise<DaemonLogger | undefined> => {
    let state: FileSinkState;
    try {
      const currentBytes = await activeFileSize(fs, family.activePath);
      if (family.mode === 'fallback' && currentBytes !== 0) {
        throw new Error(
          'New fallback family unexpectedly contains an active log',
        );
      }
      const completeTail = await lastByteIsNewline(
        fs,
        family.activePath,
        currentBytes,
      );
      let archiveAvailable = true;
      let archives: ArchiveEntry[] = [];
      const familyMutationAllowed = () =>
        !family.lease.compromised && !family.lease.released;
      try {
        await ensureRealDirectory(fs, family.archiveDir, familyMutationAllowed);
        if (!familyMutationAllowed()) {
          throw new Error('Daemon log family lease was compromised');
        }
        archives = await scanArchives(fs, family.archiveDir);
      } catch (error) {
        archiveAvailable = false;
        if (familyMutationAllowed()) {
          issues.add('rotation_failed');
          warnOnce(
            `archive-init:${family.mode}`,
            `qwen serve: daemon log archive unavailable; active file will remain bounded: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }
      state = {
        currentBytes,
        archives,
        nextArchiveGeneration: (archives.at(-1)?.generation ?? 0) + 1,
        archiveAvailable,
        exclusiveBootCreate: family.mode === 'fallback',
        poisoned: false,
        nextRotationRetryAt: archiveAvailable
          ? 0
          : monotonicNow() + policy.rotationRetryIntervalMs,
      };
      currentState = state;
      const concrete = createConcreteLogger({
        fs,
        acquireLock,
        policy,
        family,
        state,
        runId,
        identity,
        daemonId: computeDaemonId(pid),
        now,
        monotonicNow,
        stderr,
        issues,
        warnOnce,
      });
      const bootCtx: DaemonLogContext = {
        workspace: opts.boundWorkspace,
        workspaceHash: computeWorkspaceHash(opts.boundWorkspace),
      };
      const bootTime = now();
      const plainBoot = capUtf8Record(
        buildDaemonFileLogLine(
          {
            level: 'INFO',
            message: 'daemon started',
            now: bootTime,
            ctx: bootCtx,
          },
          runId,
          pid,
        ),
        policy.maxRecordBytes,
      );
      const incompleteTailBoot = !completeTail
        ? `\n${capUtf8Record(
            buildDaemonFileLogLine(
              {
                level: 'INFO',
                message: 'daemon started',
                now: bootTime,
                ctx: { ...bootCtx, previousTailIncomplete: true },
              },
              runId,
              pid,
            ),
            policy.maxRecordBytes - 1,
          )}`
        : plainBoot;
      const wouldRotate =
        currentBytes > 0 &&
        currentBytes + Buffer.byteLength(incompleteTailBoot, 'utf8') >
          policy.maxBytes;
      const bootRecord =
        !completeTail && !wouldRotate ? incompleteTailBoot : plainBoot;
      const bootOutcome = await concrete.writeInitialRecord(
        bootRecord,
        wouldRotate,
      );
      if (
        bootOutcome !== 'written' ||
        state.poisoned ||
        family.lease.compromised
      ) {
        return undefined;
      }
      if (
        state.archiveAvailable &&
        state.archives.length > policy.maxArchives
      ) {
        try {
          while (state.archives.length > policy.maxArchives) {
            if (family.lease.compromised || family.lease.released) break;
            const oldest = state.archives[0];
            if (!oldest) break;
            try {
              await fs.unlink(nodePath.join(family.archiveDir, oldest.name));
            } catch (error) {
              if (!isErrno(error, 'ENOENT')) throw error;
            }
            state.archives.shift();
          }
        } catch (error) {
          issues.add('retention_failed');
          state.nextRotationRetryAt =
            monotonicNow() + policy.rotationRetryIntervalMs;
          warnOnce(
            'startup-retention',
            `qwen serve: daemon log retention cleanup failed: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }
      return concrete.logger;
    } catch (error) {
      warnOnce(
        `family-init:${family.mode}`,
        `qwen serve: daemon ${family.mode} log initialization failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return undefined;
    }
  };

  // 【補足】stable ログ（共有の daemon/daemon.log）の確保を試みる。
  try {
    const stableLease = await acquireLease({
      fs,
      acquireLock,
      targetPath: daemonDir,
      lockPath: nodePath.join(daemonDir, '.stable-writer.lock'),
      policy,
      retryBudgetMs: policy.stableAcquireBudgetMs,
      onCompromised,
    });
    const stableFamily: DaemonLogFamily = {
      mode: 'stable',
      activePath: nodePath.join(daemonDir, 'daemon.log'),
      archiveDir: nodePath.join(daemonDir, 'archive'),
      familyDir: daemonDir,
      lease: stableLease,
      releaseLease: stableLease.release,
    };
    const stableLogger = await tryFamily(stableFamily);
    if (stableLogger) {
      if (!stableLease.compromised && !stableLease.released) {
        await updateLatestBestEffort(
          fs,
          daemonDir,
          stableFamily.activePath,
          () => !stableLease.compromised && !stableLease.released,
        );
      }
      if (!stableLease.compromised && !stableLease.released) {
        await cleanupFallbacksBestEffort({
          fs,
          acquireLock,
          policy,
          daemonDir,
          mutationAllowed: () =>
            !stableLease.compromised && !stableLease.released,
          onRetentionError: (error) => {
            issues.add('retention_failed');
            warnOnce(
              'fallback-retention',
              `qwen serve: daemon fallback log cleanup failed: ${
                error instanceof Error ? error.message : String(error)
              }`,
            );
          },
        });
      }
      return stableLogger;
    }
    issues.add('init_failed');
    try {
      await stableLease.release();
    } catch (error) {
      warnOnce(
        'stable-release',
        `qwen serve: daemon stable log lease release failed; trying fallback: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  } catch (error) {
    if (isErrno(error, 'ELOCKED')) {
      warnOnce(
        'stable-contention',
        `qwen serve: daemon stable log is owned by another daemon instance; using a fallback log for runId=${runId}`,
      );
    } else {
      issues.add('init_failed');
      warnOnce(
        'stable-lock',
        `qwen serve: daemon stable log unavailable; trying a fallback: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  // 【補足】stable が使えなかったので、この実行専用の fallback ログで初期化を試みる。
  let fallbackFamily: DaemonLogFamily | undefined;
  try {
    fallbackFamily = await allocateFallbackFamily({
      fs,
      acquireLock,
      policy,
      daemonDir,
      runId,
      onCompromised,
    });
    const activeFallbackFamily = fallbackFamily;
    const fallbackLogger = await tryFamily(activeFallbackFamily);
    if (!fallbackLogger) {
      issues.add('init_failed');
      await removeFailedFallbackBestEffort({
        fs,
        acquireLock,
        policy,
        family: activeFallbackFamily,
      });
      return createStderrOnlyLogger({
        runId,
        identity,
        daemonId: computeDaemonId(pid),
        now,
        stderr,
        issues,
      });
    }
    const runsDir = nodePath.dirname(activeFallbackFamily.familyDir);
    try {
      if (activeFallbackFamily.lease.compromised) return fallbackLogger;
      const maintenance = await acquireMaintenanceLease({
        fs,
        acquireLock,
        policy,
        runsDir,
        retryBudgetMs: 0,
      });
      try {
        if (!activeFallbackFamily.lease.compromised) {
          await writeRecentFallback(
            fs,
            runsDir,
            nodePath.basename(activeFallbackFamily.familyDir),
            () =>
              !maintenance.compromised &&
              !maintenance.released &&
              !activeFallbackFamily.lease.compromised,
          );
        }
      } finally {
        await maintenance.release();
      }
    } catch (error) {
      warnOnce(
        'fallback-locator',
        `qwen serve: daemon fallback locator update failed; use ${activeFallbackFamily.activePath}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    return fallbackLogger;
  } catch (error) {
    issues.add('init_failed');
    await fallbackFamily?.releaseLease().catch(() => {});
    warnOnce(
      'fallback-init',
      `qwen serve: daemon log disabled — fallback init failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return createStderrOnlyLogger({
      runId,
      identity,
      daemonId: computeDaemonId(pid),
      now,
      stderr,
      issues,
    });
  }
}
