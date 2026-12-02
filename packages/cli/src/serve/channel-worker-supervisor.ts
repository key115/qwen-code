// 【補足】このファイルの役割: `qwen serve` デーモンが、外部チャット連携（DingTalk/Telegram/Feishu 等の
// チャネルアダプタ）を動かす「チャネルワーカー」子プロセスを fork で起動・監視・再起動・停止する
// スーパーバイザー（監督役）を提供する。Erlang/Akka の supervisor と同じ考え方。
// - ワーカーとは Node.js の IPC チャネルで通信し、ready / heartbeat / 起動レポート / webhook タスク /
//   チャネル配信 / channel-loop MCP 等のメッセージをやり取りする。
// - 子プロセスの stdout/stderr を行単位で読み取り、秘密情報を伏せて（redact）デーモンのログに転送する。
// - 異常終了時は再起動ポリシー（回数・時間窓・遅延）に従って自動再起動し、heartbeat が途絶えたら強制終了する。
// - 自己署名 TLS で待ち受けるデーモンにワーカーが接続できるよう、NODE_EXTRA_CA_CERTS 用の CA バンドルを用意する。
// 主な呼び出し元: packages/cli/src/serve/run-qwen-serve.ts（遅延 import して createChannelWorkerSupervisor /
// resolveWorkerCaCertPath を使う）。ワークスペースごとのグループ分けは channel-workspace-grouping.ts。
import { fork } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { channelSelectionNames } from './channel-selection.js';
import {
  ExtraCaInspectionError,
  extractCertificateBlocks,
} from './pem-certificate-blocks.js';
import type { ServeChannelSelection } from './types.js';
import {
  CHANNEL_DAEMON_WORKER_SENTINEL,
  CHANNEL_WORKER_HEARTBEAT_INTERVAL_MS,
  MANAGED_RUNTIME_BROKER_TOKEN_ENV,
  QWEN_DAEMON_TOKEN_ENV,
  QWEN_DAEMON_URL_ENV,
  QWEN_DAEMON_WORKSPACE_ENV,
  QWEN_SERVER_TOKEN_ENV,
} from './channel-worker-env.js';
import { sanitizeLogText } from '@qwen-code/channel-base';
import type { ChannelWebhookTask } from '@qwen-code/channel-base';
import {
  CHANNEL_WORKER_KILL_GRACE_MS,
  CHANNEL_WORKER_STARTUP_TIMEOUT_MS,
  CHANNEL_WORKER_STOP_GRACE_MS,
} from '@qwen-code/acp-bridge/channelControlTimeouts';
import { EXTERNAL_TOOL_GUARD_TOKEN_ENV } from '@qwen-code/acp-bridge/externalToolGuard';
import {
  CHANNEL_WEBHOOK_TASK_IPC_TIMEOUT_MS,
  ChannelWebhookEnqueueError,
  createChannelWebhookTaskMessage,
  isChannelWebhookEnqueueErrorCode,
  isChannelWebhookTaskResultMessage,
  type ChannelWebhookAccepted,
  type ChannelWebhookEnqueueErrorCode,
} from './channel-webhook-ipc.js';
import {
  CHANNEL_DELIVERY_IPC_TIMEOUT_MS,
  ChannelDeliveryError,
  createChannelDeliveryMessage,
  isChannelDeliveryResultMessage,
  MAX_CHANNEL_DELIVERIES_IN_FLIGHT,
  type ChannelDeliveryAccepted,
  type ChannelDeliveryErrorCode,
  type ChannelDeliveryRequest,
} from '../runtime/channel-delivery-ipc.js';
import {
  createWorkerDiagnosticRedactor,
  normalizeWorkerDiagnostic,
  sanitizeWorkerDiagnostic,
  type WorkerDiagnosticRedactionOptions,
} from './channel-worker-diagnostics.js';
import {
  isChannelStartupReportMessage,
  isChannelStartupReportType,
  MAX_CHANNEL_STARTUP_FAILURES,
  MAX_CHANNEL_STARTUP_FAILURE_CHANNEL_LENGTH,
  MAX_CHANNEL_STARTUP_FAILURE_CODE_LENGTH,
  MAX_CHANNEL_STARTUP_FAILURE_MESSAGE_LENGTH,
  type ChannelAdapterSnapshot,
  type ChannelStartupFailure,
} from './channel-worker-startup-ipc.js';
import {
  registerChannelWorkerPromptAuthorization,
  revokeChannelWorkerPromptAuthorization,
} from './channel-worker-prompt-authorization.js';
import {
  CHANNEL_LOOP_MCP_IPC_TIMEOUT_MS,
  createChannelLoopMcpRequest,
  isChannelLoopMcpControlMessage,
  isChannelLoopMcpResultMessage,
  MAX_CHANNEL_LOOP_MCP_IN_FLIGHT,
  type ChannelLoopMcpControlMessage,
  type ChannelLoopMcpIpcSend,
} from './channel-loop-mcp-ipc.js';

// 【補足】heartbeat が 45 秒途絶えたらワーカーを「固まった」とみなす。ログは 1 行 4096 文字、
// 改行なしで溜められるバッファは 64KiB まで（それを超える巨大行は切り詰めて残りを捨てる）。
const DEFAULT_CHANNEL_WORKER_HEARTBEAT_TIMEOUT_MS = 45_000;
const MAX_WORKER_LOG_LINE_LENGTH = 4096;
const MAX_WORKER_LOG_BUFFER_LENGTH = 64 * 1024;
const MAX_WORKER_LOG_DISCARDED_REMAINDER_LENGTH = MAX_WORKER_LOG_BUFFER_LENGTH;

// 【補足】再起動ポリシー: windowMs の時間窓内で最大 maxRestarts 回まで、delaysMs[i] 待ってから再起動する。
export interface ChannelWorkerRestartPolicy {
  maxRestarts: number;
  windowMs: number;
  delaysMs: number[];
}

// 【補足】SIGKILL を送ってもワーカーが終了しなかったときの停止エラー。
export class ChannelWorkerStopError extends Error {
  constructor(message = 'Channel worker did not exit after SIGKILL.') {
    super(message);
    this.name = 'ChannelWorkerStopError';
  }
}

export interface ChannelStartupAttemptFailure extends ChannelStartupFailure {
  workspaceCwd: string;
}

// 【補足】ワーカー起動失敗のエラー。ワーカーが報告したチャネルごとの起動失敗に、
// どのワークスペースのワーカーだったか（workspaceCwd）を付けて保持する。
export class ChannelWorkerStartupError extends Error {
  readonly startupFailures: ChannelStartupAttemptFailure[];
  readonly startupFailuresTruncated: boolean;

  constructor(
    message: string,
    details: {
      workspaceCwd: string;
      startupFailures: readonly ChannelStartupFailure[];
      startupFailuresTruncated?: boolean;
    },
  ) {
    super(message);
    this.name = 'ChannelWorkerStartupError';
    this.startupFailures = details.startupFailures.map((failure) => ({
      ...failure,
      workspaceCwd: details.workspaceCwd,
    }));
    this.startupFailuresTruncated = details.startupFailuresTruncated === true;
  }
}

const DEFAULT_RESTART_POLICY: ChannelWorkerRestartPolicy = {
  maxRestarts: 3,
  windowMs: 5 * 60_000,
  delaysMs: [1_000, 5_000, 15_000],
};

// 【補足】ワーカーの状態: disabled（未起動）→ starting → running →（異常終了）exited/failed、
// 明示的な stop() 後は stopped。
export type ChannelWorkerState =
  | 'disabled'
  | 'starting'
  | 'running'
  | 'exited'
  | 'failed'
  | 'stopped';

// 【補足】ワーカー状態のスナップショット（ステータス API で返す読み取り専用の写し）。
// channels は実際に起動したチャネル、requestedChannels は要求されたチャネル名。
export interface ChannelWorkerSnapshot {
  enabled: boolean;
  state: ChannelWorkerState;
  channels: string[];
  requestedChannels?: string[];
  pid?: number;
  startedAt?: string;
  exitCode?: number | null;
  signal?: NodeJS.Signals | null;
  error?: string;
  restartCount?: number;
  lastExitAt?: string;
  lastRestartAt?: string;
  nextRestartAt?: string;
  lastHeartbeatAt?: string;
  staleHeartbeatAt?: string;
  startupFailures?: ChannelStartupFailure[];
  startupFailuresTruncated?: boolean;
  adapters?: ChannelAdapterSnapshot[];
}

// 【補足】スーパーバイザーの公開 API。start/stop/restart、プロセス終了時に同期的に全停止する killAllSync、
// 状態取得 snapshot、チャネルへのメッセージ配信 deliverChannelMessage、webhook タスク投入 enqueueWebhookTask。
export interface ChannelWorkerSupervisor {
  start(): Promise<void>;
  stop(): Promise<void>;
  /**
   * Stop the current worker (if any) and relaunch it. The relaunched worker
   * re-reads settings.json, so this is how settings changes are applied
   * without restarting the whole daemon. Rejects if the relaunch fails.
   *
   * 日本語
   * 現在のワーカー（あれば）を停止して再起動する。再起動したワーカーは settings.json を読み直すため、
   * デーモン全体を再起動せずに設定変更を反映する手段となる。再起動に失敗すると reject する。
   */
  restart(): Promise<ChannelWorkerSnapshot>;
  killAllSync(): void;
  snapshot(): ChannelWorkerSnapshot;
  deliverChannelMessage?(
    request: ChannelDeliveryRequest,
  ): Promise<ChannelDeliveryAccepted>;
  enqueueWebhookTask(task: ChannelWebhookTask): Promise<ChannelWebhookAccepted>;
}

// 【補足】子プロセスに必要な最小限のインターフェース（Node の ChildProcess の部分集合）。
// テストで偽の子プロセスを渡せるように独自に定義している（構造的型付けなので ChildProcess もそのまま適合する）。
export interface ChannelWorkerChild {
  pid?: number;
  killed?: boolean;
  stdout?: WorkerLogStream;
  stderr?: WorkerLogStream;
  send?(message: unknown, callback?: (err: Error | null) => void): boolean;
  kill(signal?: NodeJS.Signals | number): boolean;
  on(event: 'message', listener: (message: unknown) => void): this;
  removeListener(event: 'message', listener: (message: unknown) => void): this;
  removeListener(
    event: 'exit',
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): this;
  once(event: 'message', listener: (message: unknown) => void): this;
  once(
    event: 'exit',
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): this;
  once(event: 'error', listener: (err: Error) => void): this;
}

// 【補足】ワーカー起動関数の型。stdio の 4 番目 'ipc' で親子間の IPC チャネル（process.send）を開く。
export type SpawnChannelWorker = (
  execPath: string,
  argv: string[],
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'];
  },
) => ChannelWorkerChild;

export interface ChannelWorkerLogEntry {
  stream: 'stdout' | 'stderr';
  line: string;
}

export interface WorkerLogStream {
  on(
    event: 'data',
    listener: (chunk: Buffer | string | Uint8Array) => void,
  ): unknown;
  on(event: 'end' | 'close', listener: () => void): unknown;
  on(event: 'error', listener: (err: Error) => void): unknown;
}

export interface CreateChannelWorkerSupervisorOptions {
  cliEntryPath: string;
  daemonUrl: string;
  daemonToken?: string;
  workspace: string;
  selection: ServeChannelSelection;
  /**
   * Base environment for the spawned worker. Defaults to `process.env`. In
   * multi-workspace mode the caller passes the owning runtime's effective env
   * overlay so the worker inherits that workspace's `.env` instead of the
   * daemon base env.
   *
   * 日本語
   * 起動するワーカーの基礎となる環境変数。既定は `process.env`。マルチワークスペースモードでは
   * 呼び出し側が所有ランタイムの実効環境変数オーバーレイを渡すため、ワーカーはデーモンの基本環境ではなく
   * そのワークスペースの `.env` を引き継ぐ。
   */
  workerBaseEnv?: Readonly<NodeJS.ProcessEnv>;
  /**
   * PEM cert the worker must additionally trust when calling the daemon
   * over a self-signed TLS listener, injected as their `NODE_EXTRA_CA_CERTS`.
   *
   * With no operator CA set this is handed over as a PATH, and Node re-reads
   * it at every (re)spawn — while the daemon keeps serving the bytes it read
   * at boot. Rotating this file in place without restarting the daemon
   * therefore leaves respawned workers trusting the NEW contents against the
   * OLD served cert, and they restart-loop until the daemon restarts. An
   * operator CA gives no cover: `resolveWorkerCaCertPath` stamps BOTH sources,
   * so rotating this file in place invalidates the merged bundle and rebuilds
   * it from the NEW contents — the same restart loop. Either way, rotating
   * `--tls-cert` requires a daemon restart; see the HTTPS / TLS notes in
   * docs/users/qwen-serve.md.
   *
   * 日本語
   * 自己署名 TLS で待ち受けるデーモンを呼び出す際にワーカーが追加で信頼すべき PEM 証明書。
   * ワーカーの `NODE_EXTRA_CA_CERTS` として注入される。
   *
   * 運用者の CA が設定されていない場合はパスとして渡され、Node は（再）起動のたびにそれを読み直す —
   * 一方デーモンは起動時に読んだバイト列で配信し続ける。そのためデーモンを再起動せずにこのファイルを
   * その場で差し替えると、再起動されたワーカーは「新しい」内容を信頼し「古い」配信証明書と照合することになり、
   * デーモンが再起動されるまで再起動ループに陥る。運用者 CA があっても防げない: `resolveWorkerCaCertPath` は
   * 両方のソースのスタンプを取るため、このファイルをその場で差し替えるとマージ済みバンドルが無効になり、
   * 新しい内容から再構築される — 同じ再起動ループになる。いずれにせよ `--tls-cert` の差し替えには
   * デーモンの再起動が必要である。docs/users/qwen-serve.md の HTTPS / TLS の注記を参照。
   */
  tlsCaCertPath?: string;
  startupTimeoutMs?: number;
  spawnWorker?: SpawnChannelWorker;
  onExit?: (snapshot: ChannelWorkerSnapshot) => void;
  onReady?: (snapshot: ChannelWorkerSnapshot) => void;
  onLog?: (entry: ChannelWorkerLogEntry) => void;
  restartPolicy?: ChannelWorkerRestartPolicy;
  heartbeatTimeoutMs?: number;
  // 【補足】channel-loop MCP（ワーカー側セッションが MCP ツール経由でデーモンとやり取りする仕組み）の
  // 登録/解除コールバック。ワーカーから IPC で要求が来たときに呼ばれる。
  registerChannelLoopMcp?: (request: {
    sessionId: string;
    ownerId: string;
    sendMessage: (payload: unknown) => Promise<unknown>;
  }) => Promise<void>;
  unregisterChannelLoopMcp?: (
    sessionId: string,
    ownerId: string,
  ) => Promise<void>;
}

// 【補足】チャネル選択をワーカーのコマンドライン引数 `--channel=<name>` の配列に変換する。
function selectionChannelArgs(selection: ServeChannelSelection): string[] {
  return channelSelectionNames(selection).map((name) => `--channel=${name}`);
}

// 【補足】既定のワーカー起動: child_process.fork で Node スクリプト（CLI エントリ）を子プロセスとして起動する。
// fork は IPC チャネル付きの spawn。argv[0] がスクリプト、残りが引数。
function defaultSpawnWorker(
  execPath: string,
  argv: string[],
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'];
  },
): ChannelWorkerChild {
  const child = fork(argv[0]!, argv.slice(1), {
    execPath,
    cwd: options.cwd,
    env: options.env,
    stdio: options.stdio,
  });
  return child as ChildProcess & ChannelWorkerChild;
}

// 【補足】IPC メッセージの型ガード（type guard）。`message is {...}` が true を返した分岐では型が絞り込まれる。
function isReadyMessage(message: unknown): message is {
  type: 'ready';
  pid?: number;
  channels?: string[];
  requestedChannels?: string[];
} {
  return (
    typeof message === 'object' &&
    message !== null &&
    (message as { type?: unknown }).type === 'ready'
  );
}

function isHeartbeatMessage(message: unknown): message is {
  type: 'heartbeat';
  pid?: number;
  at?: string;
} {
  return (
    typeof message === 'object' &&
    message !== null &&
    (message as { type?: unknown }).type === 'heartbeat'
  );
}

function requestedChannelNames(
  selection: ServeChannelSelection,
): string[] | undefined {
  return selection.mode === 'names' ? [...selection.names] : undefined;
}

// 【補足】ワーカーのログやエラーから伏せるべき秘密（デーモントークンと、ワーカー環境変数中の秘密値）。
function workerLogRedactionOptions(
  daemonToken: string | undefined,
  workerEnv: NodeJS.ProcessEnv,
): WorkerDiagnosticRedactionOptions {
  return {
    ...(daemonToken ? { daemonToken } : {}),
    workerEnv,
  };
}

function sanitizeWorkerError(
  error: string,
  redaction?: WorkerDiagnosticRedactionOptions,
): string {
  return redaction
    ? sanitizeWorkerDiagnostic(error, 512, redaction)
    : sanitizeLogText(normalizeWorkerDiagnostic(error), 512);
}

function notifyExit(
  onExit: ((snapshot: ChannelWorkerSnapshot) => void) | undefined,
  snapshot: ChannelWorkerSnapshot,
): void {
  try {
    onExit?.(snapshot);
  } catch {
    // onExit is bookkeeping; worker exit handling must not crash the daemon.
    // onExit は記録用にすぎない。ワーカー終了処理がデーモンをクラッシュさせてはならない。
  }
}

function notifyReady(
  onReady: ((snapshot: ChannelWorkerSnapshot) => void) | undefined,
  snapshot: ChannelWorkerSnapshot,
): void {
  try {
    onReady?.(snapshot);
  } catch {
    // onReady is bookkeeping; worker readiness must not crash the daemon.
    // onReady は記録用にすぎない。ワーカーの準備完了処理がデーモンをクラッシュさせてはならない。
  }
}

function notifyLog(
  onLog: ((entry: ChannelWorkerLogEntry) => void) | undefined,
  entry: ChannelWorkerLogEntry,
): void {
  try {
    onLog?.(entry);
  } catch {
    // onLog is bookkeeping; worker log forwarding must not crash the daemon.
    // onLog は記録用にすぎない。ワーカーログの転送がデーモンをクラッシュさせてはならない。
  }
}

// 【補足】子プロセスの 'exit' イベントを最大 timeoutMs 待つ。終了すれば true、タイムアウトなら false。
// settled フラグで二重解決を防ぎ、timer.unref() でこのタイマーがプロセス終了を妨げないようにしている。
function waitForExit(
  child: ChannelWorkerChild,
  timeoutMs: number,
): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const onExit = () => done(true);
    const done = (exited: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.removeListener('exit', onExit);
      resolve(exited);
    };
    const timer = setTimeout(() => done(false), timeoutMs);
    timer.unref();
    child.once('exit', onExit);
  });
}

function hasObservedExit(snapshot: ChannelWorkerSnapshot): boolean {
  return snapshot.exitCode !== undefined || snapshot.signal !== undefined;
}

const NODE_EXTRA_CA_CERTS_ENV = 'NODE_EXTRA_CA_CERTS';

/**
 * Merged bundles keyed by `${operatorCaPath}\0${daemonCertPath}`. Workers are
 * respawned on every restart, so without this the daemon would mint a fresh
 * bundle directory per spawn and leak all of them.
 *
 * 日本語
 * `${operatorCaPath}\0${daemonCertPath}` をキーとするマージ済みバンドル。ワーカーは再起動のたびに
 * 起動し直されるので、これが無いとデーモンは起動ごとに新しいバンドルディレクトリを作り、そのすべてを漏らしてしまう。
 */
const mergedWorkerCaBundles = new Map<string, MergedWorkerCaBundle>();

interface MergedWorkerCaBundle {
  bundlePath: string;
  /** `${mtimeMs}:${size}` of each source file, in merge order. （マージ順に並べた各ソースファイルの `${mtimeMs}:${size}`） */
  sourceStamps: readonly string[];
}

// 【補足】ファイルの更新時刻とサイズから簡易スタンプを作り、内容の差し替えを検出する。
function sourceStamp(filePath: string): string {
  const stat = fs.statSync(filePath);
  return `${stat.mtimeMs}:${stat.size}`;
}

/**
 * Path pairs already warned about, keyed the way `mergedWorkerCaBundles` is.
 * Every fallback branch returns without caching, `launch()` rebuilds the env
 * on every 'initial' and 'restart' spawn, and `process.emitWarning` does not
 * dedup identical text — so without this a crash-looping worker appends one
 * identical multi-line warning per restart, burying the very log stream the
 * operator reads to diagnose the loop.
 *
 * 日本語
 * 既に警告済みのパスの組。キーは `mergedWorkerCaBundles` と同じ形式。フォールバック分岐はどれも
 * キャッシュせずに戻り、`launch()` は 'initial' と 'restart' の起動ごとに環境変数を作り直し、
 * `process.emitWarning` は同一テキストを重複排除しない — そのためこれが無いと、クラッシュループ中の
 * ワーカーが再起動のたびに同じ複数行の警告を追加し、運用者がループの診断に読むログそのものを埋もれさせてしまう。
 */
const warnedWorkerCaMergeFallbacks = new Set<string>();

/**
 * The coarse reason a merge fell back, so a CHANGED failure mode re-warns once
 * while a crash loop stays deduped. `reason` itself carries errno text and
 * would let a flapping message defeat the dedup entirely; the paths alone
 * swallowed the second, now-accurate diagnosis (`ENOENT` before a mount
 * appears, then a DER export afterwards sends the operator to fix mounts).
 *
 * 日本語
 * マージがフォールバックした大まかな理由。失敗の種類が「変わった」ときは一度だけ再警告し、
 * クラッシュループ中は重複排除されたままにするため。`reason` 自体は errno のテキストを含み、
 * メッセージが揺れると重複排除が完全に効かなくなる。逆にパスだけをキーにすると、2 回目の（今度は正確な）
 * 診断が握りつぶされてしまう（マウント前の `ENOENT` の後に DER 形式の書き出しが来ると、運用者は
 * マウントを直しに行ってしまう）。
 * 【補足】`as const` で配列を読み取り専用のリテラル型タプルにし、下の型定義で `[number]` により
 * 要素のユニオン型（'read-error' | ...）を取り出している。
 */
const WORKER_CA_MERGE_FALLBACK_FAMILIES = [
  'read-error',
  'inspection-failed',
  'no-operator-blocks',
  'no-daemon-blocks',
] as const;

type WorkerCaMergeFallbackFamily =
  (typeof WORKER_CA_MERGE_FALLBACK_FAMILIES)[number];

function workerCaMergeFallbackKey(
  operatorCaPath: string,
  daemonCertPath: string,
  family: WorkerCaMergeFallbackFamily,
): string {
  return `${operatorCaPath}\0${daemonCertPath}\0${family}`;
}

function warnWorkerCaMergeFallback(
  operatorCaPath: string,
  daemonCertPath: string,
  family: WorkerCaMergeFallbackFamily,
  reason: string,
): void {
  const key = workerCaMergeFallbackKey(operatorCaPath, daemonCertPath, family);
  if (warnedWorkerCaMergeFallbacks.has(key)) return;
  warnedWorkerCaMergeFallbacks.add(key);
  // Falling back to the daemon cert alone silently drops the operator CA
  // the merge above exists to preserve, and Node says nothing when the
  // remaining cert loads fine — so say it here.
  // デーモン証明書だけにフォールバックすると、上のマージが守ろうとしている運用者 CA が黙って外れる。
  // しかも残った証明書が正常に読み込めれば Node は何も言わない — だからここで警告する。
  process.emitWarning(
    `qwen: failed to merge ${NODE_EXTRA_CA_CERTS_ENV} "${operatorCaPath}" ` +
      `with the daemon cert "${daemonCertPath}": ${reason}; channel ` +
      `workers will trust only the daemon cert`,
  );
}

/**
 * Bundle directories minted this process, cleaned up together. One
 * `process.once('exit')` per mint accumulated a listener, a closure and an
 * orphaned directory per rebuild — and the merge cache is rebuilt on purpose
 * (in-place operator CA rotation, tmp-cleaner aging), so a long-lived daemon
 * crossed Node's `MaxListenersExceededWarning` threshold and printed that
 * leak warning into the very log stream `warnWorkerCaMergeFallback` dedups to
 * keep readable.
 *
 * 日本語
 * このプロセスが作成したバンドルディレクトリ。まとめて後始末される。作成ごとに `process.once('exit')`
 * を登録していた以前の実装では、再構築のたびにリスナー・クロージャ・孤立ディレクトリが 1 つずつ溜まった —
 * そしてマージキャッシュは意図的に再構築される（運用者 CA のその場差し替え、tmp クリーナーによる削除）ため、
 * 長時間動くデーモンは Node の `MaxListenersExceededWarning` のしきい値を超え、`warnWorkerCaMergeFallback`
 * が読みやすく保つために重複排除しているまさにそのログにリーク警告を出力していた。
 */
const mintedWorkerCaBundleDirs = new Set<string>();
let workerCaBundleExitHookRegistered = false;

function cleanupWorkerCaBundleDir(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Best effort: a tmp cleaner may already have taken it.
    // ベストエフォート: tmp クリーナーが既に削除しているかもしれない。
  }
}

function writeMergedWorkerCaBundle(contents: string): string {
  // mkdtempSync gives a 0700 directory with a random suffix, so the bundle
  // path cannot be pre-planted the way a fixed `qwen-worker-ca-<pid>.pem` in
  // the shared tmpdir can (CWE-377/CWE-59: a pre-planted symlink redirects
  // the write, a pre-planted regular file keeps attacker ownership and mode
  // while receiving the cert — the private key too, for a combined PEM).
  // Same defence as standalone-update.ts's extract dir.
  // mkdtempSync はランダムな接尾辞付きの 0700 ディレクトリを作るため、共有 tmpdir 内の固定名
  // `qwen-worker-ca-<pid>.pem` のようにバンドルパスを事前に仕込まれることがない（CWE-377/CWE-59:
  // 事前に仕込まれたシンボリックリンクは書き込み先をリダイレクトし、事前に仕込まれた通常ファイルは
  // 攻撃者の所有権と権限を保ったまま証明書を — 結合 PEM なら秘密鍵まで — 受け取ってしまう）。
  // standalone-update.ts の展開ディレクトリと同じ防御。
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-worker-ca-'));
  // Nothing else references this directory, so the daemon owns its lifetime —
  // and it owns it from the moment it exists, not from the moment the write
  // succeeds. A throw at the write (ENOSPC/EDQUOT on a size-capped tmpfs
  // /tmp: the directory entry fits, the ~2 KB body does not) lands in
  // `resolveWorkerCaCertPath`'s read-error fallback, which returns the daemon
  // cert and never unwinds this. Registering afterwards left every failing
  // respawn one more untracked 0700 directory that the exit hook — which
  // walks the registry and nothing else — could not see.
  // このディレクトリは他から参照されないので、その寿命はデーモンが管理する — それも書き込み成功時からではなく、
  // 存在した瞬間から。書き込みで例外が出ると（サイズ制限付き tmpfs の /tmp で ENOSPC/EDQUOT: ディレクトリ
  // エントリは入るが約 2KB の本体が入らない）、`resolveWorkerCaCertPath` の read-error フォールバックに落ち、
  // デーモン証明書を返してここを巻き戻さない。書き込み後に登録していた以前は、失敗する再起動ごとに
  // 追跡されない 0700 ディレクトリが 1 つずつ増え、登録簿だけを見る exit フックからは見えなかった。
  mintedWorkerCaBundleDirs.add(dir);
  if (!workerCaBundleExitHookRegistered) {
    workerCaBundleExitHookRegistered = true;
    process.once('exit', cleanupMintedWorkerCaBundleDirs);
  }
  const bundlePath = path.join(dir, 'ca-bundle.pem');
  fs.writeFileSync(bundlePath, contents, { mode: 0o600 });
  return bundlePath;
}

/**
 * Removes every merged-bundle directory this process minted and empties the
 * registry, returning the directories it swept. This is the `exit` hook's
 * whole body, named so a test can run it: nothing else observes process exit,
 * so the registration, the sweep and the reset were all unpinned, and what it
 * swept is what makes "a superseded bundle leaves the registry" observable.
 *
 * 日本語
 * このプロセスが作成したマージ済みバンドルディレクトリをすべて削除して登録簿を空にし、削除した
 * ディレクトリを返す。これは `exit` フックの本体そのもので、テストから実行できるよう名前を付けている:
 * プロセス終了を観測するものは他に無いため、登録・掃除・リセットはどれも検証されておらず、
 * 掃除した内容を返すことで「置き換えられたバンドルは登録簿から外れる」ことが観測可能になる。
 */
export function cleanupMintedWorkerCaBundleDirs(): string[] {
  const swept = [...mintedWorkerCaBundleDirs];
  for (const minted of swept) {
    cleanupWorkerCaBundleDir(minted);
  }
  mintedWorkerCaBundleDirs.clear();
  return swept;
}

// 【補足】ワーカーの NODE_EXTRA_CA_CERTS に設定するパスを決める。
// - 既存設定（運用者 CA）が無い、またはデーモン証明書と同じ → デーモン証明書のパスをそのまま返す。
// - 両方ある → NODE_EXTRA_CA_CERTS は 1 ファイルしか受け付けないため、両者の PEM ブロックを連結した
//   バンドルを一時ディレクトリに作って返す（スタンプが変わらない限りキャッシュを再利用）。
// - マージできない（読めない・PEM ブロックが無い等）→ 警告を出してデーモン証明書だけを返す。
// 呼び出し元: createWorkerEnv()、および packages/cli/src/serve/run-qwen-serve.ts。
export function resolveWorkerCaCertPath(
  daemonCertPath: string,
  existing: string | undefined,
): string {
  if (!existing || existing === daemonCertPath) return daemonCertPath;
  const cacheKey = `${existing}\0${daemonCertPath}`;
  const sources = [existing, daemonCertPath];
  const cached = mergedWorkerCaBundles.get(cacheKey);
  if (cached) {
    try {
      // Two ways a hit goes stale, both ending in workers that restart-loop
      // while the daemon stays green: the operator rotates their CA file in
      // place (before this bundle existed a respawned worker read that file
      // live), and an external tmp cleaner ages out the bundle directory,
      // leaving the cache pointing at a dead path. Re-stat both ends.
      // キャッシュヒットが古くなる経路は 2 つあり、どちらもデーモンは正常に見えたままワーカーが
      // 再起動ループに陥る: 運用者が CA ファイルをその場で差し替える（このバンドル導入前は、
      // 再起動したワーカーがそのファイルを直接読んでいた）場合と、外部の tmp クリーナーがバンドル
      // ディレクトリを削除し、キャッシュが存在しないパスを指す場合。両端を stat し直す。
      fs.statSync(cached.bundlePath);
      if (
        sources.every((src, i) => sourceStamp(src) === cached.sourceStamps[i])
      ) {
        return cached.bundlePath;
      }
    } catch {
      // Unreadable source or vanished bundle: rebuild below.
      // ソースが読めない、またはバンドルが消えた: 下で再構築する。
    }
    // No eviction here on purpose. Control always reaches the rebuild below,
    // which overwrites this key on success, and every future hit re-stats the
    // bundle and re-compares both stamps before returning it — so a stale
    // entry can never be handed out, and deleting it changes no observable
    // behaviour. The rebuild itself is pinned by the rotation and tmp-cleaner
    // tests.
    // ここで意図的に削除（eviction）はしない。制御は必ず下の再構築に到達し、成功すればこのキーを上書きする。
    // また今後のヒットはすべて返す前にバンドルを stat し直し両スタンプを比較するので、古いエントリが
    // 渡されることはなく、削除しても観測可能な挙動は変わらない。再構築自体は差し替えと tmp クリーナーの
    // テストで検証されている。
  }
  try {
    const sourceStamps = sources.map(sourceStamp);
    // NODE_EXTRA_CA_CERTS takes a single file; merge so an operator-set CA
    // (e.g. corporate proxy) keeps working alongside the daemon cert. A
    // merely *readable* operator file is not enough — one Node's loader
    // rejects takes the daemon cert down with it, which is strictly worse
    // than the fallback below.
    // NODE_EXTRA_CA_CERTS は単一ファイルしか取らないため、運用者が設定した CA（例: 社内プロキシ）が
    // デーモン証明書と並んで機能し続けるようにマージする。運用者ファイルが単に「読める」だけでは不十分 —
    // Node のローダーが拒否するファイルはデーモン証明書まで道連れにし、下のフォールバックより明確に悪い。
    const operatorBlocks = extractCertificateBlocks(
      fs.readFileSync(existing, 'utf8'),
      existing,
    );
    if (!operatorBlocks) {
      warnWorkerCaMergeFallback(
        existing,
        daemonCertPath,
        'no-operator-blocks',
        // Three causes reject a file, not one: markers, decoding, and DER.
        // Blaming markers alone tells an operator whose CA is truncated or
        // hand-edited to fix lines that are already correct — and after boot
        // this warning is the only diagnostic they get, so it has to name the
        // same three the boot-time check does.
        // ファイルが拒否される原因は 1 つではなく 3 つある: マーカー、デコード、DER。マーカーだけを原因と
        // すると、CA が途中で切れていたり手編集されている運用者に、既に正しい行を直させてしまう — そして起動後は
        // この警告が唯一の診断情報なので、起動時のチェックと同じ 3 つを挙げなければならない。
        'it holds no PEM certificate block Node can load (every ' +
          '-----BEGIN/END CERTIFICATE----- marker must sit alone on its own ' +
          'line and every block must decode, and a DER file is never read ' +
          'at all)',
      );
      return daemonCertPath;
    }
    const daemonBlocks = extractCertificateBlocks(
      fs.readFileSync(daemonCertPath, 'utf8'),
      daemonCertPath,
    );
    if (!daemonBlocks) {
      warnWorkerCaMergeFallback(
        existing,
        daemonCertPath,
        'no-daemon-blocks',
        'the daemon cert holds no PEM certificate block to merge into',
      );
      return daemonCertPath;
    }
    const bundlePath = writeMergedWorkerCaBundle(
      `${[...operatorBlocks, ...daemonBlocks].join('\n')}\n`,
    );
    const superseded = mergedWorkerCaBundles.get(cacheKey);
    mergedWorkerCaBundles.set(cacheKey, { bundlePath, sourceStamps });
    if (superseded) {
      // This rebuild orphaned the previous bundle; the exit hook would hold
      // one per rotation until the daemon stops.
      // この再構築で以前のバンドルは孤立した。放置すると exit フックが差し替えごとに 1 つずつ
      // デーモン停止まで抱え込むことになる。
      const dir = path.dirname(superseded.bundlePath);
      mintedWorkerCaBundleDirs.delete(dir);
      cleanupWorkerCaBundleDir(dir);
    }
    // The merge works again, so a LATER failure of the same pair is new
    // information — without this, the first failure's key silenced it forever
    // and the workers restart-looped with no diagnostic at all.
    // マージが再び成功したので、同じ組の「後の」失敗は新しい情報である — これが無いと最初の失敗の
    // キーがそれを永久に黙らせ、ワーカーは何の診断もなく再起動ループしていた。
    for (const family of WORKER_CA_MERGE_FALLBACK_FAMILIES) {
      warnedWorkerCaMergeFallbacks.delete(
        workerCaMergeFallbackKey(existing, daemonCertPath, family),
      );
    }
    return bundlePath;
  } catch (err) {
    warnWorkerCaMergeFallback(
      existing,
      daemonCertPath,
      // An inspection that could not run blames nothing about the file's
      // contents; sharing the read-error family would let a first ENOENT
      // silence the later, now-accurate inspection-failure diagnosis.
      // 実行できなかった検査はファイル内容のせいにしない。read-error と同じ種類にすると、最初の ENOENT が
      // 後の（今度は正確な）検査失敗の診断を黙らせてしまう。
      err instanceof ExtraCaInspectionError
        ? 'inspection-failed'
        : 'read-error',
      err instanceof Error ? err.message : String(err),
    );
    return daemonCertPath;
  }
}

// 【補足】ワーカープロセスの環境変数を組み立てる:
// - 子プロセス側での自己再起動（relaunch: メモリ設定等のため Node を起動し直す処理）を無効化（QWEN_CODE_NO_RELAUNCH）し、デーモン起動であることを示す QWEN_CODE_SERVE=1 を付与。
// - TLS 用 CA、ワーカー識別用センチネル（ランダム UUID）、デーモン URL・ワークスペースを設定。
// - 親の各種トークン（サーバートークン・外部ツールガード・マネージドランタイムブローカー等）は削除し、
//   ワーカーに渡すべきデーモントークンだけを改めて設定する（秘密の最小権限化）。
function createWorkerEnv(opts: {
  daemonUrl: string;
  daemonToken?: string;
  workspace: string;
  baseEnv?: Readonly<NodeJS.ProcessEnv>;
  tlsCaCertPath?: string;
}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...(opts.baseEnv ?? process.env) };
  env['QWEN_CODE_NO_RELAUNCH'] = 'true';
  // Marks the worker (and the ACP children it spawns) as daemon-spawned so
  // the ACP channel fallback reports channel=daemon in usage statistics
  // (see cli/src/config/acp-channel-fallback.ts).
  // ワーカー（およびそれが起動する ACP 子プロセス）をデーモン起動であると印付けし、ACP チャネルの
  // フォールバックが利用統計で channel=daemon と報告するようにする（cli/src/config/acp-channel-fallback.ts 参照）。
  env['QWEN_CODE_SERVE'] = '1';
  if (opts.tlsCaCertPath) {
    env[NODE_EXTRA_CA_CERTS_ENV] = resolveWorkerCaCertPath(
      opts.tlsCaCertPath,
      env[NODE_EXTRA_CA_CERTS_ENV],
    );
  }
  env[CHANNEL_DAEMON_WORKER_SENTINEL] = randomUUID();
  env[QWEN_DAEMON_URL_ENV] = opts.daemonUrl;
  env[QWEN_DAEMON_WORKSPACE_ENV] = opts.workspace;
  delete env[QWEN_SERVER_TOKEN_ENV];
  delete env[QWEN_DAEMON_TOKEN_ENV];
  delete env[EXTERNAL_TOOL_GUARD_TOKEN_ENV];
  delete env[MANAGED_RUNTIME_BROKER_TOKEN_ENV];
  if (opts.daemonToken) {
    env[QWEN_DAEMON_TOKEN_ENV] = opts.daemonToken;
  }
  return env;
}

// 【補足】ワーカーの stdout/stderr ストリームを行単位に分割し、タブ置換・正規化・秘密の伏せ字・長さ制限を
// 施して onLog に渡す。戻り値は改行で終わっていない残りバッファを吐き出す関数（終了時に呼ぶ）。
// 巨大な 1 行（64KiB 超）は 1 エントリだけ切り詰めて出し、次の改行まで（最大 64KiB 分）の残りを捨てる。
function attachWorkerLogStream(
  stream: WorkerLogStream | undefined,
  streamName: ChannelWorkerLogEntry['stream'],
  opts: {
    daemonToken?: string;
    workerEnv: NodeJS.ProcessEnv;
    onLog?: (entry: ChannelWorkerLogEntry) => void;
  },
): () => void {
  if (!stream) return () => {};
  let buffer = '';
  let discardingOversizedLineRemainder = false;
  let discardedOversizedLineRemainderLength = 0;
  const redactWorkerLogLineForStream = createWorkerDiagnosticRedactor({
    ...(opts.daemonToken ? { daemonToken: opts.daemonToken } : {}),
    workerEnv: opts.workerEnv,
  });
  const flushLine = (line: string) => {
    const displayLine = line.replace(/\t/gu, ' ');
    const redacted = redactWorkerLogLineForStream(
      normalizeWorkerDiagnostic(displayLine),
    );
    notifyLog(opts.onLog, {
      stream: streamName,
      line: sanitizeLogText(redacted, MAX_WORKER_LOG_LINE_LENGTH),
    });
  };
  const flushPartial = () => {
    if (buffer.length === 0) return;
    flushLine(buffer);
    buffer = '';
  };
  const flushOversizedBuffer = () => {
    if (buffer.length <= MAX_WORKER_LOG_BUFFER_LENGTH) return;
    // Keep one truncated entry for the huge logical line, then drop its tail
    // until the next newline so a single worker write cannot flood daemon logs.
    // 巨大な論理行は切り詰めた 1 エントリだけを残し、次の改行までの残りを捨てる。これによりワーカーの
    // 1 回の書き込みでデーモンのログが溢れないようにする。
    flushLine(buffer);
    buffer = '';
    discardingOversizedLineRemainder = true;
    discardedOversizedLineRemainderLength = 0;
  };
  stream.on('data', (chunk) => {
    buffer +=
      typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    for (;;) {
      const newlineIndex = buffer.search(/\r?\n/);
      if (newlineIndex < 0) break;
      const line = buffer.slice(0, newlineIndex);
      const newlineLength =
        buffer[newlineIndex] === '\r' && buffer[newlineIndex + 1] === '\n'
          ? 2
          : 1;
      buffer = buffer.slice(newlineIndex + newlineLength);
      if (!discardingOversizedLineRemainder) {
        flushLine(line);
      }
      discardingOversizedLineRemainder = false;
      discardedOversizedLineRemainderLength = 0;
    }
    if (discardingOversizedLineRemainder) {
      discardedOversizedLineRemainderLength += buffer.length;
      buffer = '';
      if (
        discardedOversizedLineRemainderLength >=
        MAX_WORKER_LOG_DISCARDED_REMAINDER_LENGTH
      ) {
        discardingOversizedLineRemainder = false;
        discardedOversizedLineRemainderLength = 0;
      }
      return;
    }
    flushOversizedBuffer();
  });
  stream.on('end', flushPartial);
  stream.on('close', flushPartial);
  stream.on('error', () => {
    flushPartial();
  });
  return flushPartial;
}

// 【補足】スーパーバイザー本体を生成するファクトリ関数。クラスではなくクロージャ（関数内のローカル変数を
// 状態として保持する内部関数群）で実装されている。Java のクラスの private フィールドに相当するのが
// 以下の let/const 変数。
export function createChannelWorkerSupervisor(
  opts: CreateChannelWorkerSupervisorOptions,
): ChannelWorkerSupervisor {
  const spawnWorker = opts.spawnWorker ?? defaultSpawnWorker;
  const restartPolicy = opts.restartPolicy ?? DEFAULT_RESTART_POLICY;
  if (restartPolicy.delaysMs.length === 0) {
    throw new Error('restartPolicy.delaysMs must be non-empty.');
  }
  const heartbeatTimeoutMs =
    opts.heartbeatTimeoutMs ?? DEFAULT_CHANNEL_WORKER_HEARTBEAT_TIMEOUT_MS;
  if (
    heartbeatTimeoutMs > 0 &&
    heartbeatTimeoutMs <= CHANNEL_WORKER_HEARTBEAT_INTERVAL_MS
  ) {
    throw new Error(
      `heartbeatTimeoutMs (${heartbeatTimeoutMs}) must exceed the worker heartbeat interval (${CHANNEL_WORKER_HEARTBEAT_INTERVAL_MS}ms) or be 0 to disable.`,
    );
  }
  // 【補足】主な状態:
  // - child: 現在のワーカー子プロセス。activePromptAuthorization: そのワーカーに発行したプロンプト認可トークン。
  // - snapshot: 外部に見せる状態。stopping: stop 中フラグ（終了を異常扱いせず再起動しない）。
  // - restartTimer / staleHeartbeatTimer: 再起動待ちと heartbeat 途絶検出のタイマー。
  // - restartAttemptTimes: 時間窓内の再起動回数を数えるための時刻リスト。
  // - pendingXxx: IPC 要求 ID → 応答待ち Promise の resolve/reject とタイムアウトタイマー（要求/応答の相関付け）。
  let child: ChannelWorkerChild | undefined;
  let activePromptAuthorization: string | undefined;
  let snapshot: ChannelWorkerSnapshot = {
    enabled: true,
    state: 'disabled',
    channels: channelSelectionNames(opts.selection),
    restartCount: 0,
  };
  let stopping = false;
  let restartTimer: NodeJS.Timeout | undefined;
  let staleHeartbeatTimer: NodeJS.Timeout | undefined;
  let restartAttemptTimes: number[] = [];
  const pendingWebhookTasks = new Map<
    string,
    {
      resolve: (accepted: ChannelWebhookAccepted) => void;
      reject: (err: Error) => void;
      timer: NodeJS.Timeout;
    }
  >();
  const pendingChannelDeliveries = new Map<
    string,
    {
      resolve: (accepted: ChannelDeliveryAccepted) => void;
      reject: (err: Error) => void;
      timer: NodeJS.Timeout;
    }
  >();
  const pendingChannelLoopMcpMessages = new Map<
    string,
    {
      resolve: (payload: unknown) => void;
      reject: (error: Error) => void;
      timer: NodeJS.Timeout;
    }
  >();
  let cleanupChannelLoopMcpRegistrations: (() => void) | undefined;
  let restarting: Promise<ChannelWorkerSnapshot> | undefined;
  let disposed = false;

  // 【補足】内部状態を外部に漏らさないよう、配列・オブジェクトを複製したスナップショットを返す（防御的コピー）。
  const snapshotCopy = (): ChannelWorkerSnapshot => ({
    ...snapshot,
    channels: [...snapshot.channels],
    ...(snapshot.requestedChannels
      ? { requestedChannels: [...snapshot.requestedChannels] }
      : {}),
    ...(snapshot.startupFailures
      ? {
          startupFailures: snapshot.startupFailures.map((failure) => ({
            ...failure,
          })),
        }
      : {}),
    ...(snapshot.adapters
      ? { adapters: snapshot.adapters.map((adapter) => ({ ...adapter })) }
      : {}),
  });

  const clearRestartTimer = () => {
    if (restartTimer) {
      clearTimeout(restartTimer);
      restartTimer = undefined;
    }
    if (snapshot.nextRestartAt) {
      const next = { ...snapshot };
      delete next.nextRestartAt;
      snapshot = next;
    }
  };

  const clearStaleHeartbeatTimer = () => {
    if (!staleHeartbeatTimer) return;
    clearTimeout(staleHeartbeatTimer);
    staleHeartbeatTimer = undefined;
  };

  const rejectPendingWebhookTasks = (
    code: ChannelWebhookEnqueueErrorCode,
    message: string,
  ) => {
    for (const pending of pendingWebhookTasks.values()) {
      clearTimeout(pending.timer);
      pending.reject(new ChannelWebhookEnqueueError(code, message));
    }
    pendingWebhookTasks.clear();
  };

  const rejectPendingWebhookTask = (id: string, err: Error) => {
    const pending = pendingWebhookTasks.get(id);
    if (!pending) return;
    pendingWebhookTasks.delete(id);
    clearTimeout(pending.timer);
    pending.reject(err);
  };

  // 【補足】ワーカーからの webhook タスク結果メッセージを、対応する待機中 Promise に結び付けて解決/拒否する。
  // 結果メッセージであれば（対応する待機が無くても）true を返し、他のハンドラに回さない。
  const settleWebhookTask = (message: unknown): boolean => {
    if (!isChannelWebhookTaskResultMessage(message)) return false;
    const pending = pendingWebhookTasks.get(message.id);
    if (!pending) return true;
    if (message.ok) {
      pendingWebhookTasks.delete(message.id);
      clearTimeout(pending.timer);
      pending.resolve({ accepted: true });
    } else {
      const code = isChannelWebhookEnqueueErrorCode(message.code)
        ? message.code
        : 'channel_webhook_enqueue_failed';
      rejectPendingWebhookTask(
        message.id,
        new ChannelWebhookEnqueueError(
          code,
          message.error || 'Channel webhook task failed.',
        ),
      );
    }
    return true;
  };

  const rejectPendingChannelDeliveries = (
    code: ChannelDeliveryErrorCode,
    message: string,
  ) => {
    for (const pending of pendingChannelDeliveries.values()) {
      clearTimeout(pending.timer);
      pending.reject(new ChannelDeliveryError(code, message));
    }
    pendingChannelDeliveries.clear();
  };

  const rejectPendingChannelDelivery = (id: string, error: Error) => {
    const pending = pendingChannelDeliveries.get(id);
    if (!pending) return;
    pendingChannelDeliveries.delete(id);
    clearTimeout(pending.timer);
    pending.reject(error);
  };

  const settleChannelDelivery = (message: unknown): boolean => {
    if (!isChannelDeliveryResultMessage(message)) return false;
    const pending = pendingChannelDeliveries.get(message.id);
    if (!pending) return true;
    if (message.ok) {
      pendingChannelDeliveries.delete(message.id);
      clearTimeout(pending.timer);
      pending.resolve({ delivered: true });
    } else {
      rejectPendingChannelDelivery(
        message.id,
        new ChannelDeliveryError(
          message.code,
          message.error || 'Channel delivery failed.',
        ),
      );
    }
    return true;
  };

  const rejectPendingChannelLoopMcpMessages = (message: string) => {
    for (const pending of pendingChannelLoopMcpMessages.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error(message));
    }
    pendingChannelLoopMcpMessages.clear();
  };

  const settleChannelLoopMcpMessage = (message: unknown): boolean => {
    if (!isChannelLoopMcpResultMessage(message)) return false;
    const pending = pendingChannelLoopMcpMessages.get(message.id);
    if (!pending) return true;
    pendingChannelLoopMcpMessages.delete(message.id);
    clearTimeout(pending.timer);
    if (message.ok) {
      pending.resolve(message.payload ?? {});
    } else {
      pending.reject(
        new Error(message.error ?? 'Channel loop MCP request failed.'),
      );
    }
    return true;
  };

  // 【補足】再起動予算（restart budget）の管理: 時間窓（windowMs）より古い再起動記録を捨て、
  // 窓内の回数が maxRestarts 未満なら再起動可能。遅延は回数に応じて delaysMs から選ぶ（末尾で頭打ち）。
  const pruneRestartAttempts = (nowMs: number) => {
    restartAttemptTimes = restartAttemptTimes.filter(
      (attemptMs) => nowMs - attemptMs < restartPolicy.windowMs,
    );
  };

  const canScheduleRestart = (nowMs: number): boolean => {
    pruneRestartAttempts(nowMs);
    return restartAttemptTimes.length < restartPolicy.maxRestarts;
  };

  const nextRestartDelayMs = (): number => {
    const index = Math.min(
      restartAttemptTimes.length,
      restartPolicy.delaysMs.length - 1,
    );
    return restartPolicy.delaysMs[index] ?? 0;
  };

  const setExited = (
    state: ChannelWorkerState,
    code: number | null,
    signal: NodeJS.Signals | null,
    error?: string,
  ) => {
    const next: ChannelWorkerSnapshot = {
      ...snapshot,
      state,
      exitCode: code,
      signal,
      lastExitAt: new Date().toISOString(),
    };
    if (error) {
      next.error = error;
    } else {
      delete next.error;
    }
    snapshot = {
      ...next,
    };
  };

  // 【補足】再起動を予約する。stop 中なら何もしない。予算切れなら state='failed' にして諦める。
  // 予約時は nextRestartAt を記録し、遅延後に launch('restart') を実行する（失敗時は再度ここに戻る）。
  const scheduleRestart = (): boolean => {
    if (stopping) return false;
    const nowMs = Date.now();
    if (!canScheduleRestart(nowMs)) {
      const lastError = snapshot.error;
      snapshot = {
        ...snapshot,
        state: 'failed',
        error: lastError
          ? `Channel worker restart budget exhausted. Last error: ${lastError}`
          : 'Channel worker restart budget exhausted.',
        nextRestartAt: undefined,
      };
      return false;
    }
    clearRestartTimer();
    const delayMs = nextRestartDelayMs();
    const nextRestartAt = new Date(nowMs + delayMs).toISOString();
    snapshot = {
      ...snapshot,
      nextRestartAt,
    };
    restartTimer = setTimeout(() => {
      restartTimer = undefined;
      void launch('restart').catch((err: unknown) => {
        handleRestartFailure(err instanceof Error ? err.message : String(err));
      });
    }, delayMs);
    restartTimer.unref();
    return true;
  };

  const handleRestartFailure = (
    error: string,
    redaction?: WorkerDiagnosticRedactionOptions,
  ) => {
    snapshot = {
      ...snapshot,
      state: 'failed',
      error: sanitizeWorkerError(error, redaction),
    };
    scheduleRestart();
    notifyExit(opts.onExit, snapshotCopy());
  };

  // 【補足】heartbeat 監視タイマーを（再）設定する。heartbeat を受け取るたびに呼ばれ、期限までに次が来なければ
  // ワーカーが固まったとみなして SIGKILL する（その後の exit で通常の再起動経路に乗る）。0 以下なら監視しない。
  const armStaleHeartbeatTimer = (startedChild: ChannelWorkerChild) => {
    clearStaleHeartbeatTimer();
    if (heartbeatTimeoutMs <= 0) return;
    staleHeartbeatTimer = setTimeout(() => {
      if (child !== startedChild || stopping) return;
      snapshot = {
        ...snapshot,
        error: 'Channel worker heartbeat timed out.',
        staleHeartbeatAt: new Date().toISOString(),
      };
      startedChild.kill('SIGKILL');
    }, heartbeatTimeoutMs);
    staleHeartbeatTimer.unref();
  };

  // 【補足】ワーカーを 1 回起動する中核処理。流れ:
  // 1. 引数（`<cli> channel daemon-worker --channel=...`）と環境変数を作る。
  // 2. センチネル UUID をプロンプト認可トークンとして登録（ワーカーからのプロンプト要求を認可するため）。
  // 3. snapshot を starting に更新（restart なら再起動回数を加算）。
  // 4. spawnWorker で起動し、stdout/stderr のログ転送と IPC ハンドラを設定。
  // 5. 返す Promise は ready メッセージ受信で解決、起動前の終了・エラー・タイムアウトで失敗。
  //    initial では呼び出し元へ reject、restart では resolve して再起動経路で処理する。
  const launch = async (kind: 'initial' | 'restart'): Promise<void> => {
    clearStaleHeartbeatTimer();
    const argv = [
      opts.cliEntryPath,
      'channel',
      'daemon-worker',
      ...selectionChannelArgs(opts.selection),
    ];
    const env = createWorkerEnv({
      daemonUrl: opts.daemonUrl,
      workspace: opts.workspace,
      ...(opts.daemonToken ? { daemonToken: opts.daemonToken } : {}),
      ...(opts.workerBaseEnv ? { baseEnv: opts.workerBaseEnv } : {}),
      ...(opts.tlsCaCertPath ? { tlsCaCertPath: opts.tlsCaCertPath } : {}),
    });
    const promptAuthorization = env[CHANNEL_DAEMON_WORKER_SENTINEL]!;
    registerChannelWorkerPromptAuthorization(
      promptAuthorization,
      opts.workspace,
    );
    activePromptAuthorization = promptAuthorization;
    const revokePromptAuthorization = () => {
      revokeChannelWorkerPromptAuthorization(promptAuthorization);
      if (activePromptAuthorization === promptAuthorization) {
        activePromptAuthorization = undefined;
      }
    };
    const redaction = workerLogRedactionOptions(opts.daemonToken, env);
    const requestedChannels = requestedChannelNames(opts.selection);
    const startedAt = new Date().toISOString();
    snapshot = {
      enabled: true,
      state: 'starting',
      channels: channelSelectionNames(opts.selection),
      ...(requestedChannels ? { requestedChannels } : {}),
      ...(requestedChannels
        ? {
            adapters: requestedChannels.map((name) => ({
              name,
              state: 'starting' as const,
            })),
          }
        : {}),
      startedAt,
      restartCount: snapshot.restartCount ?? 0,
      ...(snapshot.lastExitAt ? { lastExitAt: snapshot.lastExitAt } : {}),
      ...(snapshot.lastHeartbeatAt
        ? { lastHeartbeatAt: snapshot.lastHeartbeatAt }
        : {}),
      ...(snapshot.staleHeartbeatAt
        ? { staleHeartbeatAt: snapshot.staleHeartbeatAt }
        : {}),
    };
    if (kind === 'restart') {
      const nowMs = Date.now();
      restartAttemptTimes.push(nowMs);
      snapshot = {
        ...snapshot,
        restartCount: (snapshot.restartCount ?? 0) + 1,
        lastRestartAt: new Date(nowMs).toISOString(),
        nextRestartAt: undefined,
      };
    }

    let startedChild: ChannelWorkerChild;
    try {
      startedChild = spawnWorker(process.execPath, argv, {
        cwd: opts.workspace,
        env,
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      });
    } catch (err) {
      revokePromptAuthorization();
      const message = err instanceof Error ? err.message : String(err);
      const error = sanitizeWorkerError(message, redaction);
      if (kind === 'initial') {
        snapshot = {
          ...snapshot,
          state: 'failed',
          error,
        };
        throw new Error(error);
      }
      handleRestartFailure(message, redaction);
      return;
    }

    child = startedChild;
    attachWorkerLogStream(startedChild.stdout, 'stdout', {
      ...redaction,
      onLog: opts.onLog,
    });
    attachWorkerLogStream(startedChild.stderr, 'stderr', {
      ...redaction,
      onLog: opts.onLog,
    });
    if (startedChild.pid !== undefined) {
      snapshot = { ...snapshot, pid: startedChild.pid };
    }

    // 【補足】channel-loop MCP の登録は起動（launch）ごとに一意の ownerId で行い、このワーカーが終了したら
    // 自分が登録したセッションだけを解除できるようにする。
    const channelLoopMcpOwnerId = `channel-worker:${randomUUID()}`;
    const registeredChannelLoopMcpSessions = new Set<string>();
    const activeChannelLoopMcpControls = new Set<string>();
    const sendToStartedChild: ChannelLoopMcpIpcSend = (message, callback) => {
      if (child !== startedChild || !startedChild.send) {
        throw new Error('Channel worker IPC is unavailable.');
      }
      return callback
        ? startedChild.send.call(startedChild, message, callback)
        : startedChild.send.call(startedChild, message);
    };
    // 【補足】デーモン → ワーカーへ MCP メッセージを送り、結果メッセージ（同じ id）を待つ。
    // 同時実行数の上限とタイムアウトを持ち、送信失敗時は即座に reject する。
    const sendChannelLoopMcpMessage = (
      sessionId: string,
      payload: unknown,
    ): Promise<unknown> => {
      if (
        pendingChannelLoopMcpMessages.size >= MAX_CHANNEL_LOOP_MCP_IN_FLIGHT
      ) {
        return Promise.reject(new Error('Channel loop MCP IPC queue is full.'));
      }
      const message = createChannelLoopMcpRequest(sessionId, payload);
      return new Promise<unknown>((resolve, reject) => {
        const timer = setTimeout(() => {
          pendingChannelLoopMcpMessages.delete(message.id);
          reject(new Error('Channel loop MCP IPC timed out.'));
        }, CHANNEL_LOOP_MCP_IPC_TIMEOUT_MS);
        timer.unref();
        pendingChannelLoopMcpMessages.set(message.id, {
          resolve,
          reject,
          timer,
        });
        try {
          sendToStartedChild(message, (error) => {
            if (!error) return;
            const pending = pendingChannelLoopMcpMessages.get(message.id);
            if (!pending) return;
            pendingChannelLoopMcpMessages.delete(message.id);
            clearTimeout(pending.timer);
            pending.reject(new Error('Channel loop MCP IPC send failed.'));
          });
        } catch {
          const pending = pendingChannelLoopMcpMessages.get(message.id);
          if (!pending) return;
          pendingChannelLoopMcpMessages.delete(message.id);
          clearTimeout(pending.timer);
          pending.reject(new Error('Channel loop MCP IPC send failed.'));
        }
      });
    };
    const cleanupLaunchChannelLoopMcpRegistrations = () => {
      for (const sessionId of registeredChannelLoopMcpSessions) {
        void opts
          .unregisterChannelLoopMcp?.(sessionId, channelLoopMcpOwnerId)
          .catch(() => {});
      }
      registeredChannelLoopMcpSessions.clear();
    };
    cleanupChannelLoopMcpRegistrations =
      cleanupLaunchChannelLoopMcpRegistrations;

    // 【補足】起動完了（ready）までを待つ Promise。内部フラグ:
    // settled=Promise を確定済み、ready=ready 受信済み、exitObserved=exit 受信済み、
    // terminatingBeforeReady=ready 前の強制終了処理中。
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let ready = false;
      let exitObserved = false;
      let terminatingBeforeReady = false;
      let startupTimer: NodeJS.Timeout | undefined;
      const cleanupStartupTimer = () => {
        if (!startupTimer) return;
        clearTimeout(startupTimer);
        startupTimer = undefined;
      };
      const cleanupLaunch = () => {
        cleanupStartupTimer();
        startedChild.removeListener('message', handleMessage);
        clearStaleHeartbeatTimer();
      };
      // 【補足】ready 前に失敗したワーカーを終了させる: SIGTERM → 猶予後も生きていれば SIGKILL →
      // それでも終了しなければ自動再起動を無効化（stopping=true）して failed にする（ゾンビ化したワーカーを
      // 増やさないため）。
      const terminateBeforeReady = () => {
        cleanupLaunch();
        if (terminatingBeforeReady) return;
        terminatingBeforeReady = true;
        const exited = waitForExit(startedChild, CHANNEL_WORKER_KILL_GRACE_MS);
        startedChild.kill('SIGTERM');
        void exited.then(async (didExit) => {
          if (!didExit && child === startedChild && !exitObserved) {
            const killed = waitForExit(
              startedChild,
              CHANNEL_WORKER_KILL_GRACE_MS,
            );
            startedChild.kill('SIGKILL');
            if (!(await killed) && child === startedChild && !exitObserved) {
              stopping = true;
              notifyLog(opts.onLog, {
                stream: 'stderr',
                line: 'Channel worker did not exit after SIGKILL; automatic restart is disabled.',
              });
              snapshot = {
                ...snapshot,
                state: 'failed',
                error:
                  snapshot.error ??
                  'Channel worker did not exit after SIGKILL.',
              };
              notifyExit(opts.onExit, snapshotCopy());
            }
          }
        });
      };
      const failBeforeReady = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanupStartupTimer();
        if (kind === 'initial') {
          reject(err);
        } else {
          resolve();
        }
      };
      // 【補足】ワーカーがチャネルごとの起動失敗を報告済みなら、詳細付きの ChannelWorkerStartupError にする。
      const startupError = (message: string): Error => {
        const failures = snapshot.startupFailures;
        return failures && failures.length > 0
          ? new ChannelWorkerStartupError(message, {
              workspaceCwd: opts.workspace,
              startupFailures: failures,
              ...(snapshot.startupFailuresTruncated
                ? { startupFailuresTruncated: true }
                : {}),
            })
          : new Error(message);
      };
      const failStartupProtocol = (detail: string) => {
        if (settled || ready || child !== startedChild) return;
        const error = sanitizeWorkerError(
          `Channel worker startup IPC protocol error: ${detail}`,
          redaction,
        );
        snapshot = { ...snapshot, state: 'failed', error };
        failBeforeReady(startupError(error));
        terminateBeforeReady();
      };
      // 【補足】起動レポートを受け取るたびに ack を返す（ワーカー側は ack を待ってから次を送るフロー制御）。
      const acknowledgeStartupReport = () => {
        const send = startedChild.send;
        if (!send) {
          failStartupProtocol('acknowledgement is unavailable.');
          return;
        }
        try {
          send.call(
            startedChild,
            { type: 'channel_startup_report_ack' },
            (err) => {
              if (err) {
                failStartupProtocol('acknowledgement failed.');
              }
            },
          );
        } catch {
          failStartupProtocol('acknowledgement failed.');
        }
      };
      // 【補足】ワーカーからの起動失敗レポートを処理する。件数上限（MAX_CHANNEL_STARTUP_FAILURES）を超えたら
      // 「切り詰め」マーカーのみ許可し、それ以外はプロトコル違反として起動失敗にする。各フィールドは
      // 秘密の伏せ字と長さ制限をかけてから snapshot に積み、該当アダプタの状態を error にする。
      const handleStartupReport = (message: unknown) => {
        if (!isChannelStartupReportMessage(message)) {
          failStartupProtocol('invalid startup report.');
          return;
        }
        if (message.type === 'channel_startup_failures_truncated') {
          if (
            snapshot.startupFailuresTruncated ||
            snapshot.startupFailures?.length !== MAX_CHANNEL_STARTUP_FAILURES
          ) {
            failStartupProtocol('invalid truncation marker.');
            return;
          }
          snapshot = { ...snapshot, startupFailuresTruncated: true };
          acknowledgeStartupReport();
          return;
        }
        if (
          snapshot.startupFailuresTruncated ||
          (snapshot.startupFailures?.length ?? 0) >=
            MAX_CHANNEL_STARTUP_FAILURES
        ) {
          failStartupProtocol('too many startup failures.');
          return;
        }
        const safeChannel =
          sanitizeWorkerDiagnostic(
            message.failure.channel,
            MAX_CHANNEL_STARTUP_FAILURE_CHANNEL_LENGTH,
            redaction,
          ) || '<unnamed>';
        const safeMessage =
          sanitizeWorkerDiagnostic(
            message.failure.message,
            MAX_CHANNEL_STARTUP_FAILURE_MESSAGE_LENGTH,
            redaction,
          ) || 'Channel connection failed.';
        const safeCode = message.failure.code
          ? sanitizeWorkerDiagnostic(
              message.failure.code,
              MAX_CHANNEL_STARTUP_FAILURE_CODE_LENGTH,
              redaction,
            )
          : undefined;
        const failure: ChannelStartupFailure = {
          channel: safeChannel,
          phase: 'connect',
          ...(safeCode ? { code: safeCode } : {}),
          message: safeMessage,
        };
        snapshot = {
          ...snapshot,
          startupFailures: [...(snapshot.startupFailures ?? []), failure],
          adapters: snapshot.adapters?.map((adapter) =>
            adapter.name === failure.channel
              ? {
                  name: adapter.name,
                  state: 'error' as const,
                  error: failure.message,
                }
              : adapter,
          ),
        };
        acknowledgeStartupReport();
      };
      // 【補足】ready 受信時の処理: state='running' にし、実際に接続したチャネル（channels）と要求チャネルから
      // アダプタごとの状態（connected / error）を組み立て、heartbeat 監視を開始し、onReady を通知して resolve する。
      const completeReady = (message: {
        pid?: number;
        channels?: string[];
        requestedChannels?: string[];
      }) => {
        if (settled || child !== startedChild) return;
        settled = true;
        ready = true;
        cleanupStartupTimer();
        const next: ChannelWorkerSnapshot = {
          ...snapshot,
          state: 'running',
          pid: message.pid ?? startedChild.pid,
          channels:
            message.channels && message.channels.length > 0
              ? [...message.channels]
              : [...snapshot.channels],
        };
        delete next.error;
        delete next.lastHeartbeatAt;
        delete next.nextRestartAt;
        delete next.staleHeartbeatAt;
        if (message.requestedChannels?.length) {
          next.requestedChannels = [...message.requestedChannels];
        }
        const adapterNames = message.requestedChannels?.length
          ? message.requestedChannels
          : (next.requestedChannels ?? next.channels);
        const connected = new Set(next.channels);
        const failures = new Map(
          next.startupFailures?.map((failure) => [failure.channel, failure]),
        );
        next.adapters = adapterNames.map((name) => {
          if (connected.has(name)) {
            return { name, state: 'connected' as const };
          }
          const failure = failures.get(name);
          return {
            name,
            state: 'error' as const,
            ...(failure ? { error: failure.message } : {}),
          };
        });
        snapshot = next;
        armStaleHeartbeatTimer(startedChild);
        notifyReady(opts.onReady, snapshotCopy());
        resolve();
      };
      const handleHeartbeat = (message: { pid?: number; at?: string }) => {
        if (!ready || child !== startedChild) return;
        const currentPid = snapshot.pid ?? startedChild.pid;
        if (message.pid !== undefined && currentPid !== undefined) {
          if (message.pid !== currentPid) return;
        }
        // Use daemon clock, not worker-supplied message.at — a compromised
        // adapter could inject arbitrary data via the IPC heartbeat.
        // ワーカーから送られた message.at ではなくデーモンの時計を使う — 侵害されたアダプタが IPC の
        // heartbeat 経由で任意のデータを注入できてしまうため。
        snapshot = {
          ...snapshot,
          lastHeartbeatAt: new Date().toISOString(),
        };
        armStaleHeartbeatTimer(startedChild);
      };
      const sendChannelLoopMcpControlResult = (
        id: string,
        result: { ok: true } | { ok: false; error: string },
      ) => {
        try {
          sendToStartedChild({
            type: 'channel_loop_mcp_control_result',
            id,
            ...result,
          });
        } catch {
          // The worker request owns the timeout when IPC is already closed.
          // IPC が既に閉じている場合、タイムアウト処理はワーカー側の要求が受け持つ。
        }
      };
      // 【補足】ワーカーからの channel-loop MCP 登録/解除要求を処理し、結果を IPC で返す。
      // 登録完了時点でワーカーが入れ替わっていたら（child !== startedChild）登録を取り消して失敗扱いにする。
      const handleChannelLoopMcpControl = (
        message: ChannelLoopMcpControlMessage,
      ) => {
        if (
          activeChannelLoopMcpControls.size >= MAX_CHANNEL_LOOP_MCP_IN_FLIGHT
        ) {
          sendChannelLoopMcpControlResult(message.id, {
            ok: false,
            error: 'Channel loop MCP IPC queue is full.',
          });
          return;
        }
        activeChannelLoopMcpControls.add(message.id);
        const operation =
          message.type === 'channel_loop_mcp_register'
            ? (opts
                .registerChannelLoopMcp?.({
                  sessionId: message.sessionId,
                  ownerId: channelLoopMcpOwnerId,
                  sendMessage: (payload) =>
                    sendChannelLoopMcpMessage(message.sessionId, payload),
                })
                .then(async () => {
                  if (child !== startedChild) {
                    await opts.unregisterChannelLoopMcp?.(
                      message.sessionId,
                      channelLoopMcpOwnerId,
                    );
                    throw new Error('Channel worker exited during MCP setup.');
                  }
                  registeredChannelLoopMcpSessions.add(message.sessionId);
                }) ??
              Promise.reject(
                new Error('Channel loop MCP registration is unavailable.'),
              ))
            : (opts
                .unregisterChannelLoopMcp?.(
                  message.sessionId,
                  channelLoopMcpOwnerId,
                )
                .then(() => {
                  registeredChannelLoopMcpSessions.delete(message.sessionId);
                }) ?? Promise.resolve());
        void operation
          .then(() => {
            sendChannelLoopMcpControlResult(message.id, { ok: true });
          })
          .catch((error: unknown) => {
            sendChannelLoopMcpControlResult(message.id, {
              ok: false,
              error:
                sanitizeWorkerDiagnostic(
                  error instanceof Error ? error.message : String(error),
                  512,
                  redaction,
                ) || 'Channel loop MCP operation failed.',
            });
          })
          .finally(() => {
            activeChannelLoopMcpControls.delete(message.id);
          });
      };
      // 【補足】ワーカーからの IPC メッセージの振り分け。応答系（配信結果・webhook 結果・MCP 結果）を先に処理し、
      // 次に MCP 制御要求、最後に起動レポート / ready（ready 前のみ）/ heartbeat を処理する。
      // 古いワーカー（child !== startedChild）からのメッセージは無視する。
      // 【補足】function 宣言は巻き上げ（hoisting）されるため、上の cleanupLaunch から先に参照できる。
      function handleMessage(message: unknown) {
        if (child !== startedChild) return;
        if (settleChannelDelivery(message)) {
          return;
        }
        if (settleWebhookTask(message)) {
          return;
        }
        if (settleChannelLoopMcpMessage(message)) {
          return;
        }
        if (isChannelLoopMcpControlMessage(message)) {
          handleChannelLoopMcpControl(message);
          return;
        }
        if (!ready && isChannelStartupReportType(message)) {
          handleStartupReport(message);
        } else if (!ready && isReadyMessage(message)) {
          completeReady(message);
        } else if (isHeartbeatMessage(message)) {
          handleHeartbeat(message);
        }
      }
      // 【補足】ワーカー終了時の処理: 認可トークンを失効、状態を exited（ready 後）/ failed（ready 前）に更新、
      // 応答待ちの IPC 要求をすべて reject、MCP 登録を解除。ready 後または再起動中の終了なら再起動を予約し、
      // まだ Promise が確定していなければ起動失敗として確定させる。
      function settleExit(code: number | null, signal: NodeJS.Signals | null) {
        if (child !== startedChild) return;
        revokePromptAuthorization();
        exitObserved = true;
        cleanupLaunch();
        const state = ready ? 'exited' : 'failed';
        const message = `Channel worker exited before ready (code=${code ?? 'null'}, signal=${signal ?? 'null'}).`;
        setExited(
          state,
          code,
          signal,
          snapshot.error ??
            (ready ? undefined : sanitizeWorkerError(message, redaction)),
        );
        rejectPendingWebhookTasks(
          'channel_worker_unavailable',
          'Channel worker exited.',
        );
        rejectPendingChannelDeliveries(
          'channel_worker_unavailable',
          'Channel worker exited.',
        );
        rejectPendingChannelLoopMcpMessages('Channel worker exited.');
        cleanupLaunchChannelLoopMcpRegistrations();
        if (
          cleanupChannelLoopMcpRegistrations ===
          cleanupLaunchChannelLoopMcpRegistrations
        ) {
          cleanupChannelLoopMcpRegistrations = undefined;
        }
        child = undefined;
        if ((ready || kind === 'restart') && !stopping) {
          scheduleRestart();
          notifyExit(opts.onExit, snapshotCopy());
        }
        if (!settled) {
          failBeforeReady(startupError(snapshot.error ?? message));
        }
      }
      // 【補足】子プロセスの 'error' イベント（起動失敗や IPC 送信失敗など）。ready 後なら SIGTERM して
      // exit 経由で再起動させ、ready 前なら起動失敗として終了処理を行う。
      function settleError(err: Error) {
        if (child !== startedChild || exitObserved) return;
        if (settled && ready) {
          snapshot = {
            ...snapshot,
            error: sanitizeWorkerError(err.message, redaction),
          };
          startedChild.kill('SIGTERM');
          return;
        }
        snapshot = {
          ...snapshot,
          state: 'failed',
          error: sanitizeWorkerError(err.message, redaction),
        };
        terminateBeforeReady();
        if (!settled) {
          failBeforeReady(
            startupError(snapshot.error ?? 'Channel worker failed to start.'),
          );
        }
      }
      // 【補足】起動タイムアウト: 期限までに ready が来なければ failed にしてワーカーを終了させる。
      startupTimer = setTimeout(() => {
        const timeoutMs =
          opts.startupTimeoutMs ?? CHANNEL_WORKER_STARTUP_TIMEOUT_MS;
        const error = `Channel worker did not become ready within ${timeoutMs}ms.`;
        snapshot = {
          ...snapshot,
          state: 'failed',
          error: sanitizeWorkerError(error, redaction),
        };
        failBeforeReady(startupError(error));
        if (child === startedChild) {
          terminateBeforeReady();
        }
      }, opts.startupTimeoutMs ?? CHANNEL_WORKER_STARTUP_TIMEOUT_MS);
      startupTimer.unref();
      startedChild.on('message', handleMessage);
      startedChild.once('exit', settleExit);
      startedChild.once('error', settleError);
    });
  };

  const supervisor: ChannelWorkerSupervisor = {
    async start() {
      // `disposed` is latched only by killAllSync() (hard shutdown), so the
      // supported stop()/start() reuse lifecycle is preserved; this guard just
      // prevents a relaunch into a daemon that is being force-torn-down.
      // `disposed` は killAllSync()（強制シャットダウン）でのみ立てられるため、サポートされている
      // stop()/start() の再利用ライフサイクルは維持される。このガードは強制的に解体中のデーモンへの
      // 再起動を防ぐだけである。
      if (disposed) return;
      if (child) {
        if (stopping) {
          throw new ChannelWorkerStopError(
            'Channel worker stop is not yet confirmed.',
          );
        }
        return;
      }
      stopping = false;
      clearRestartTimer();
      restartAttemptTimes = [];
      await launch('initial');
    },
    // 【補足】正常停止: 再起動・heartbeat タイマーを止め、応答待ちを reject し、SIGTERM →（猶予後）SIGKILL。
    // SIGKILL でも終了しなければ ChannelWorkerStopError を投げる。
    async stop() {
      clearRestartTimer();
      clearStaleHeartbeatTimer();
      rejectPendingWebhookTasks(
        'channel_worker_unavailable',
        'Channel worker stopped.',
      );
      rejectPendingChannelDeliveries(
        'channel_worker_unavailable',
        'Channel worker stopped.',
      );
      rejectPendingChannelLoopMcpMessages('Channel worker stopped.');
      if (
        !child ||
        snapshot.state === 'exited' ||
        (snapshot.state === 'failed' && hasObservedExit(snapshot)) ||
        snapshot.state === 'stopped'
      ) {
        child = undefined;
        snapshot = { ...snapshot, state: 'stopped' };
        return;
      }
      const stoppingChild = child;
      const exited = waitForExit(stoppingChild, CHANNEL_WORKER_STOP_GRACE_MS);
      stopping = true;
      stoppingChild.kill('SIGTERM');
      if (!(await exited) && child === stoppingChild) {
        const killed = waitForExit(stoppingChild, CHANNEL_WORKER_KILL_GRACE_MS);
        stoppingChild.kill('SIGKILL');
        if (!(await killed)) {
          snapshot = {
            ...snapshot,
            state: 'failed',
            error: 'Channel worker did not exit after SIGKILL.',
          };
          throw new ChannelWorkerStopError();
        }
      }
      child = undefined;
      stopping = false;
      snapshot = { ...snapshot, state: 'stopped' };
    },
    async restart() {
      // A hard shutdown (killAllSync) latches `disposed`; a reload racing that
      // must not relaunch a worker into a tearing-down daemon.
      // 強制シャットダウン（killAllSync）は `disposed` を立てる。それと競合する再読み込みは、
      // 解体中のデーモンにワーカーを再起動してはならない。
      if (disposed) return snapshotCopy();
      // Coalesce concurrent reloads onto one stop+relaunch so a burst of
      // reload requests cannot fork multiple workers.
      // 同時の再読み込みを 1 回の stop + 再起動にまとめ、再読み込み要求が殺到しても複数のワーカーを
      // fork しないようにする。
      // 【補足】`??=` は「未設定のときだけ代入」。進行中の restarting Promise があればそれを共有する。
      restarting ??= (async () => {
        try {
          await supervisor.stop();
          // start() bails if a child is still attached (stop cleared it) or if
          // killAllSync latched `disposed` mid-reload — avoiding an orphaned
          // fork. It also resets the restart budget, so a worker previously
          // parked in `failed` recovers on an explicit reload.
          // start() は子プロセスがまだ付いている場合（stop がクリアしたはず）や、再読み込み中に killAllSync が
          // `disposed` を立てた場合に何もせず戻る — 孤立した fork を避けるため。また再起動予算もリセットするので、
          // 以前 `failed` で止まっていたワーカーも明示的な再読み込みで回復する。
          await supervisor.start();
          return snapshotCopy();
        } finally {
          restarting = undefined;
        }
      })();
      return restarting;
    },
    // 【補足】プロセス終了時などに同期的に呼ばれる強制停止。await できない文脈のため SIGKILL を送るだけで
    // 終了は待たない。以後 start/restart は何もしない（disposed）。
    killAllSync() {
      disposed = true;
      rejectPendingWebhookTasks(
        'channel_worker_unavailable',
        'Channel worker stopped.',
      );
      rejectPendingChannelDeliveries(
        'channel_worker_unavailable',
        'Channel worker stopped.',
      );
      rejectPendingChannelLoopMcpMessages('Channel worker stopped.');
      cleanupChannelLoopMcpRegistrations?.();
      cleanupChannelLoopMcpRegistrations = undefined;
      if (
        !child ||
        snapshot.state === 'exited' ||
        (snapshot.state === 'failed' && hasObservedExit(snapshot)) ||
        snapshot.state === 'stopped'
      ) {
        clearRestartTimer();
        clearStaleHeartbeatTimer();
        return;
      }
      const preserveFailure =
        snapshot.state === 'failed' && !hasObservedExit(snapshot);
      clearRestartTimer();
      clearStaleHeartbeatTimer();
      stopping = true;
      if (activePromptAuthorization) {
        revokeChannelWorkerPromptAuthorization(activePromptAuthorization);
        activePromptAuthorization = undefined;
      }
      child.kill('SIGKILL');
      child = undefined;
      if (!preserveFailure) {
        snapshot = {
          ...snapshot,
          state: 'stopped',
          signal: 'SIGKILL',
        };
      }
    },
    snapshot() {
      return snapshotCopy();
    },
    // 【補足】デーモン → ワーカーへチャネル配信（外部チャットへのメッセージ送信）を依頼する。
    // running 中のみ受け付け、同時実行数の上限・IPC タイムアウトを持つ。結果はワーカーからの結果メッセージで
    // settleChannelDelivery() により解決される。
    async deliverChannelMessage(request) {
      const startedChild = child;
      if (!startedChild || snapshot.state !== 'running') {
        throw new ChannelDeliveryError(
          'channel_worker_unavailable',
          'Channel worker is not running.',
        );
      }
      const send = startedChild.send;
      if (!send) {
        throw new ChannelDeliveryError(
          'channel_worker_unavailable',
          'Channel worker IPC send failed.',
        );
      }
      if (pendingChannelDeliveries.size >= MAX_CHANNEL_DELIVERIES_IN_FLIGHT) {
        throw new ChannelDeliveryError(
          'channel_delivery_queue_full',
          'Channel delivery queue is full.',
        );
      }
      const message = createChannelDeliveryMessage(request);
      return await new Promise<ChannelDeliveryAccepted>((resolve, reject) => {
        const timer = setTimeout(() => {
          pendingChannelDeliveries.delete(message.id);
          reject(
            new ChannelDeliveryError(
              'channel_delivery_timeout',
              'Channel delivery IPC timed out.',
            ),
          );
        }, CHANNEL_DELIVERY_IPC_TIMEOUT_MS);
        timer.unref();
        pendingChannelDeliveries.set(message.id, { resolve, reject, timer });
        try {
          send.call(startedChild, message, (error) => {
            if (!error) return;
            rejectPendingChannelDelivery(
              message.id,
              new ChannelDeliveryError(
                'channel_worker_unavailable',
                `Channel worker IPC send failed: ${error.message}`,
              ),
            );
          });
        } catch (error) {
          rejectPendingChannelDelivery(
            message.id,
            new ChannelDeliveryError(
              'channel_worker_unavailable',
              `Channel worker IPC send failed: ${
                error instanceof Error ? error.message : String(error)
              }`,
            ),
          );
        }
      });
    },
    // 【補足】受信した webhook（外部サービスからの HTTP 通知）をワーカーにタスクとして渡す。
    // 仕組みは deliverChannelMessage と同じ要求/応答の相関付け（id → pending）。
    async enqueueWebhookTask(task) {
      const startedChild = child;
      if (!startedChild || snapshot.state !== 'running') {
        throw new ChannelWebhookEnqueueError(
          'channel_worker_unavailable',
          'Channel worker is not running.',
        );
      }
      const send = startedChild.send;
      if (!send) {
        throw new ChannelWebhookEnqueueError(
          'channel_worker_unavailable',
          'Channel worker IPC send failed.',
        );
      }
      const message = createChannelWebhookTaskMessage(task);
      return await new Promise<ChannelWebhookAccepted>((resolve, reject) => {
        const timer = setTimeout(() => {
          pendingWebhookTasks.delete(message.id);
          reject(
            new ChannelWebhookEnqueueError(
              'channel_webhook_enqueue_timeout',
              'Channel webhook task IPC timed out.',
            ),
          );
        }, CHANNEL_WEBHOOK_TASK_IPC_TIMEOUT_MS);
        timer.unref();
        pendingWebhookTasks.set(message.id, { resolve, reject, timer });
        try {
          send.call(startedChild, message, (err) => {
            if (err) {
              rejectPendingWebhookTask(
                message.id,
                new ChannelWebhookEnqueueError(
                  'channel_worker_unavailable',
                  `Channel worker IPC send failed: ${err.message}`,
                ),
              );
            }
          });
        } catch (err) {
          rejectPendingWebhookTask(
            message.id,
            new ChannelWebhookEnqueueError(
              'channel_worker_unavailable',
              `Channel worker IPC send failed: ${
                err instanceof Error ? err.message : String(err)
              }`,
            ),
          );
        }
      });
    },
  };
  return supervisor;
}
