/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: JavaScript カーネル（src/runtime/kernel.mjs）を子プロセスとして起動・監視し、
// セル（1 回の js ツール呼び出し）の実行、キャンセル/タイムアウト、リセット、破棄を管理する。
// - 呼び出し元: mcp-server.ts の createNodeReplMcpServer()（exec / reset / addModuleRoot / dispose）。
// - セルのソース変換: cell-transform.ts の prepareNodeReplCell()（バインディングの引き継ぎ用に書き換える）。
// - 通信: protocol.ts の encodeFrame / FrameDecoder。子プロセスの fd 3 がカーネル→ホスト、
//   fd 4 がホスト→カーネルのプロトコル用パイプ。stdout/stderr は生の出力として収集する。
// 【補足】重要な概念:
// - generation（世代）: カーネルを作り直すたびに増える番号。古い世代からのフレームや結果を無視するのに使う。
// - bindingKinds: 前のセルまでに確定したトップレベル変数名と宣言種別。次のセルに引き継ぐ。
// - operationChain: exec/reset/addModuleRoot を 1 本の Promise チェーンに直列化し、同時実行を防ぐ。
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { createDebugLogger } from './debug-log.js';
import { normalizePathEnvForWindows } from './win-path.js';
import { prepareNodeReplCell } from './cell-transform.js';
import {
  encodeFrame,
  FrameDecoder,
  type ExecResultMessage,
  type KernelToHostMessage,
  type NodeReplBindingKind,
  type NodeReplModuleRoot,
} from './protocol.js';
import type { NodeReplSecurityPolicy } from './security-policy.js';

const debugLogger = createDebugLogger('NODE_REPL');
const IS_WINDOWS = os.platform() === 'win32';
const WINDOWS_TASKKILL = `${process.env['SystemRoot'] || 'C:\\Windows'}\\System32\\taskkill.exe`;

// 【補足】各種タイムアウトと、カーネルから受け取る生データの上限（ホストのメモリ保護用）。
// MAX_TIMER_DELAY_MS は setTimeout が扱える最大値（2^31-1 ms ≒ 24.8 日）。これを超えると即時発火してしまう。
const READY_TIMEOUT_MS = 15_000;
const ADD_ROOT_TIMEOUT_MS = 10_000;
const CANCEL_GRACE_MS = 5_000;
const TERMINATE_GRACE_MS = 2500;
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;
const MAX_RAW_TEXT_BYTES = 16 * 1024 * 1024;
const MAX_RAW_TEXT_EVENTS = 128 * 1024;
const MAX_RAW_IMAGES = 64;
const MAX_RAW_IMAGE_CHARS = 128 * 1024 * 1024;
// A real image MIME type is a few dozen chars; bound it so a malformed or
// forged frame cannot carry an unbounded string that bypasses the image byte
// budget and is later interpolated into (and tokenized within) a notice.
// 実際の画像 MIME タイプは数十文字程度。不正または偽造されたフレームが、画像のバイト予算を
// すり抜け、後で通知文に埋め込まれて（トークン数計算の対象にもなる）無制限長の文字列を
// 運べないよう上限を設ける。
const MAX_IMAGE_MIME_CHARS = 255;
const CONSOLE_LEVELS = new Set(['log', 'info', 'warn', 'error', 'debug']);

// 【補足】セル実行中に収集される出力イベント。kind: write=nodeRepl.write()、console=console.*、
// stdout/stderr=子プロセスの標準出力/標準エラーへの直接書き込み。
export interface NodeReplTextEvent {
  type: 'text';
  kind: 'write' | 'console' | 'stdout' | 'stderr';
  level?: string;
  text: string;
}

export interface NodeReplImageEvent {
  type: 'image';
  data: string;
  mimeType: string;
  metadata?: string;
}

export type NodeReplOutputEvent = NodeReplTextEvent | NodeReplImageEvent;

// 【補足】実行ステータス。crashed はカーネルプロセスの異常終了やプロトコル違反（ホスト側で判定）。
export type NodeReplExecStatus =
  | 'ok'
  | 'error'
  | 'cancelled'
  | 'timeout'
  | 'crashed';

// 【補足】exec() の戻り値。output-adapter.ts の convertOutcomeToMcpResult() で MCP 結果に変換される。
// stats.kernelReplaced はカーネルが作り直された（＝全バインディングが失われた）ことを示す。
export interface NodeReplExecOutcome {
  status: NodeReplExecStatus;
  events: NodeReplOutputEvent[];
  rawTextTruncated: boolean;
  imagesDropped: number;
  error?: {
    name: string;
    message: string;
    stack?: string;
    code?: string;
    details?: string;
  };
  stats: {
    durationMs: number;
    generation: number;
    pid: number | null;
    droppedStaleFrames: number;
    kernelReplaced: boolean;
    rawTextBytes: number;
    imageCount: number;
  };
}

export interface NodeReplExecRequest {
  code: string;
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface KernelManagerOptions {
  preloadCua?: boolean;
  cwd: string;
  homeDir: string;
  tmpRootDir: string;
  policy: NodeReplSecurityPolicy;
  readableRoots: string[];
}

// 【補足】実行中セルの状態。出力イベントの蓄積、上限管理のカウンタ、このセルで宣言が許可された
// バインディング（allowedBindingKinds）、終端結果を受け取る settle 関数を持つ。
interface InflightExec {
  execId: string;
  generation: number;
  pid: number;
  events: NodeReplOutputEvent[];
  rawTextBytes: number;
  textEventCount: number;
  rawTextTruncated: boolean;
  imagesDropped: number;
  imageCount: number;
  imageChars: number;
  droppedStaleFrames: number;
  allowedBindingKinds: Map<string, NodeReplBindingKind>;
  settled: boolean;
  settle: (
    result:
      | ExecResultMessage
      | { hostStatus: NodeReplExecStatus; message: string },
  ) => void;
}

// 【補足】起動中カーネルプロセスへのハンドル。toKernel は fd 4（ホスト→カーネル）。
// stdout/stderr 用の StringDecoder はチャンク境界で UTF-8 文字が割れないようにするため。
interface KernelHandle {
  child: ChildProcess;
  pid: number;
  generation: number;
  toKernel: NodeJS.WritableStream;
  stdoutDecoder: StringDecoder;
  stderrDecoder: StringDecoder;
}

interface PendingReady {
  handle: KernelHandle;
  resolve: () => void;
  reject: (error: Error) => void;
}

// 【補足】カーネルスクリプト runtime/kernel.mjs の絶対パスを返す。
function resolveKernelPath(): string {
  // Both dev (src/runtime) and built (dist/runtime) layouts put the kernel
  // beside this module; build.mjs is responsible for the dist copy.
  // 開発時（src/runtime）とビルド後（dist/runtime）のどちらの配置でも、カーネルはこのモジュールの
  // 隣にある。dist へのコピーは build.mjs が担当する。
  const candidate = new URL('./runtime/kernel.mjs', import.meta.url);
  const filePath = fileURLToPath(candidate);
  if (fs.existsSync(filePath)) return filePath;
  throw new Error(
    `node_repl kernel runtime asset was not found at ${filePath}`,
  );
}

// 【補足】任意の値からエラーメッセージを安全に取り出す（getter が例外を投げるような異常値にも耐える）。
function safeErrorMessage(error: unknown): string {
  try {
    if (error && typeof error === 'object') {
      const message = (error as { message?: unknown }).message;
      if (typeof message === 'string') return message;
    }
    return String(error);
  } catch {
    return '[unreadable error]';
  }
}

// 【補足】カーネルには親プロセスの環境変数をそのまま引き継ぐ（Windows では PATH/Path の表記揺れを正規化）。
function createKernelEnv(): NodeJS.ProcessEnv {
  return normalizePathEnvForWindows({ ...process.env });
}

// 【補足】カーネルは遅延起動（最初の exec 時に ensureKernel() で起動）。
// 公開メソッド exec/reset/addModuleRoot は operationChain に連結して順番に実行される。
export class NodeReplKernelManager {
  private kernel: KernelHandle | null = null;
  private generation = 0;
  private readonly bindingKinds = new Map<string, NodeReplBindingKind>();
  private readonly moduleRoots: NodeReplModuleRoot[];
  private readonly readableRoots: string[];
  private inflight: InflightExec | null = null;
  private operationChain: Promise<unknown> = Promise.resolve();
  private disposed = false;
  private disposal: Promise<void> | undefined;
  private sessionTmpDir: string | null = null;
  private pendingReady: PendingReady | null = null;
  private readonly pendingAddRoot = new Map<
    string,
    { resolve: () => void; reject: (error: Error) => void }
  >();

  // 【補足】`private readonly options` はコンストラクタ引数をそのままフィールドにする TypeScript の
  // パラメータプロパティ構文。readableRoots は cwd を含め realpath で正規化・重複除去しておく。
  constructor(private readonly options: KernelManagerOptions) {
    this.moduleRoots = [];
    this.readableRoots = [
      ...new Set(
        [options.cwd, ...options.readableRoots].map((root) =>
          fs.realpathSync(root),
        ),
      ),
    ];
  }

  getGeneration(): number {
    return this.generation;
  }

  getKernelPid(): number | null {
    return this.kernel?.pid ?? null;
  }

  getModuleRoots(): string[] {
    return this.moduleRoots.map((root) => root.canonicalPath);
  }

  getBindingNames(): string[] {
    return [...this.bindingKinds.keys()].sort();
  }

  getSessionTmpDir(): string | null {
    return this.sessionTmpDir;
  }

  isDisposed(): boolean {
    return this.disposed;
  }

  // 【補足】前の操作が終わってから execInner を実行する。operationChain 側は catch で握りつぶし、
  // 1 つの操作の失敗が後続の操作を巻き込まないようにする（呼び出し元には run 経由で失敗が伝わる）。
  async exec(request: NodeReplExecRequest): Promise<NodeReplExecOutcome> {
    this.assertNotDisposed();
    const run = this.operationChain.then(() => this.execInner(request));
    this.operationChain = run.catch(() => undefined);
    return run;
  }

  async reset(): Promise<void> {
    this.assertNotDisposed();
    const run = this.operationChain.then(() => this.resetInner());
    this.operationChain = run.catch(() => undefined);
    return run;
  }

  // 【補足】bare import の解決に使う node_modules ルートを追加する。セキュリティポリシーで検証し、
  // カーネル起動中なら addModuleRoot フレームで即時に通知する（未起動なら次回 init に含まれる）。
  async addModuleRoot(
    rawPath: string,
  ): Promise<{ path: string; added: boolean }> {
    this.assertNotDisposed();
    const canonical = this.options.policy.validateModuleRoot(rawPath);
    const root = { path: path.resolve(rawPath), canonicalPath: canonical };
    const run = this.operationChain.then(async () => {
      this.assertNotDisposed();
      // Re-validate inside the serialized chain: the canonical target may have
      // been swapped while earlier queued work drained (TOCTOU).
      // 直列化されたチェーンの中で再検証する: 先に積まれた処理を待つ間に、正規化後の実体
      // （シンボリックリンクの先など）がすり替えられている可能性があるため（TOCTOU: 検査時と使用時の競合）。
      const current = this.options.policy.validateModuleRoot(rawPath);
      if (current !== canonical) {
        throw new Error(
          'module root canonical target changed before registration',
        );
      }
      if (
        this.moduleRoots.some(
          (registered) => registered.canonicalPath === canonical,
        )
      ) {
        return { path: canonical, added: false };
      }
      if (this.kernel) await this.sendAddRoot(root);
      this.moduleRoots.push(root);
      debugLogger.debug(
        `[node-repl] module root added (count=${this.moduleRoots.length})`,
      );
      return { path: canonical, added: true };
    });
    this.operationChain = run.catch(() => undefined);
    return run;
  }

  // 【補足】破棄（冪等）。実行中セルを cancelled で決着させ、待機中の要求を reject し、
  // カーネルを停止して一時ディレクトリを削除する。operationChain を待たずに即座に開始する。
  dispose(): Promise<void> {
    if (this.disposal) return this.disposal;
    this.disposed = true;
    const inflight = this.inflight;
    if (inflight) {
      inflight.settle({
        hostStatus: 'cancelled',
        message: 'The node_repl task was disposed during execution.',
      });
    }
    this.inflight = null;
    this.bindingKinds.clear();
    this.rejectPending('node_repl task disposed');
    const handle = this.kernel;
    this.kernel = null;
    this.disposal = (
      handle ? this.terminateHandle(handle) : Promise.resolve()
    ).finally(() => {
      this.cleanupTmpDir();
      debugLogger.debug('[node-repl] disposed');
    });
    return this.disposal;
  }

  // 【補足】セル実行の本体。手順:
  // 1. 破棄済み/中断済みなら即座に結果を返す
  // 2. cell-transform でソースを変換（前セルのバインディングを引き継ぐ形に）
  // 3. カーネルを確保（必要なら起動）し、exec フレームを組み立てる
  // 4. タイムアウトと AbortSignal を監視しつつ exec フレームを送信し、終端結果（settled）を待つ
  // 5. ok/error ならカーネルが報告したバインディングを確定し、NodeReplExecOutcome を組み立てる
  private async execInner(
    request: NodeReplExecRequest,
  ): Promise<NodeReplExecOutcome> {
    const startedAt = Date.now();
    if (this.disposed || request.signal?.aborted) {
      return this.hostOutcome(
        request.signal?.aborted ? 'cancelled' : 'crashed',
        request.signal?.aborted
          ? 'Execution was cancelled before it started.'
          : 'The node_repl task is disposed.',
        startedAt,
      );
    }

    const execId = randomUUID();
    let prepared;
    try {
      prepared = await prepareNodeReplCell(request.code, {
        previousBindings: [...this.bindingKinds]
          .map(([name, kind]) => ({ name, kind }))
          .sort((left, right) =>
            left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
          ),
        cellId: execId,
      });
    } catch (error) {
      return this.hostOutcome(
        'error',
        `JavaScript cell preparation failed: ${safeErrorMessage(error)}`,
        startedAt,
      );
    }

    try {
      await this.ensureKernel();
    } catch (error) {
      return this.hostOutcome(
        'crashed',
        `Failed to start the node_repl kernel: ${safeErrorMessage(error)}`,
        startedAt,
        undefined,
        true,
      );
    }
    if (request.signal?.aborted) {
      return this.hostOutcome(
        'cancelled',
        'Execution was cancelled before it started; the persistent kernel was retained.',
        startedAt,
      );
    }

    const handle = this.kernel!;
    const inflight: InflightExec = {
      execId,
      generation: handle.generation,
      pid: handle.pid,
      events: [],
      rawTextBytes: 0,
      textEventCount: 0,
      rawTextTruncated: false,
      imagesDropped: 0,
      imageCount: 0,
      imageChars: 0,
      droppedStaleFrames: 0,
      allowedBindingKinds: new Map(
        prepared.bindingExports.map(({ bindingName, bindingKind }) => [
          bindingName,
          bindingKind,
        ]),
      ),
      settled: false,
      settle: () => undefined,
    };
    const effectiveTimeout = Math.min(request.timeoutMs, MAX_TIMER_DELAY_MS);
    let execFrame: string;
    try {
      execFrame = encodeFrame({
        type: 'exec',
        execId,
        timeoutMs: effectiveTimeout,
        source: prepared.source,
        previousBindings: [...this.bindingKinds]
          .map(([name, kind]) => ({ name, kind }))
          .sort((left, right) =>
            left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
          ),
        bindingExports: prepared.bindingExports,
        snapshotExportName: prepared.snapshotExportName,
      });
    } catch (error) {
      return this.hostOutcome(
        'error',
        `Cell exceeds the node_repl protocol boundary: ${safeErrorMessage(error)}`,
        startedAt,
        inflight,
      );
    }

    this.inflight = inflight;
    const settled = new Promise<
      ExecResultMessage | { hostStatus: NodeReplExecStatus; message: string }
    >((resolve) => {
      inflight.settle = (result) => {
        if (inflight.settled) return;
        inflight.settled = true;
        resolve(result);
      };
    });

    let stopStarted = false;
    let requestedStopStatus: 'timeout' | 'cancelled' | null = null;
    let cancelTimeout: NodeJS.Timeout | undefined;
    // 【補足】タイムアウト/キャンセル時の停止処理。まずカーネルに cancel フレームを送り、
    // CANCEL_GRACE_MS（5 秒）以内に終端結果が来なければカーネルごと作り直す（全バインディング喪失）。
    const stop = (status: 'timeout' | 'cancelled', message: string) => {
      if (stopStarted || inflight.settled) return;
      stopStarted = true;
      requestedStopStatus = status;
      // Native cancellation barriers and a blocked kernel event loop cannot
      // enforce their own deadline. Only the host can bound this wait.
      // ネイティブ処理のキャンセル待ちや、ブロックしたカーネルのイベントループは、自分で期限を
      // 守ることができない。この待ち時間に上限を設けられるのはホストだけ。
      cancelTimeout = setTimeout(() => {
        if (inflight.settled || this.kernel !== handle) return;
        void this.invalidateKernel(status)
          .catch(() => undefined)
          .finally(() => {
            inflight.settle({
              hostStatus: status,
              message:
                `${message} The kernel did not stop within ${CANCEL_GRACE_MS}ms after cancellation and was terminated; all bindings were lost. ` +
                'External actions may have completed; verify external state before retrying.',
            });
          });
      }, CANCEL_GRACE_MS);
      try {
        handle.toKernel.write(encodeFrame({ type: 'cancel', execId }));
      } catch (error) {
        void this.invalidateKernel('crashed')
          .catch(() => undefined)
          .finally(() => {
            inflight.settle({
              hostStatus: 'crashed',
              message: `${message} The cancellation request could not reach the kernel: ${safeErrorMessage(error)}`,
            });
          });
      }
    };
    const timeout = setTimeout(
      () =>
        stop(
          'timeout',
          `Execution exceeded the ${effectiveTimeout}ms timeout.`,
        ),
      effectiveTimeout,
    );
    const onAbort = () =>
      stop('cancelled', 'Execution was cancelled by the user.');
    request.signal?.addEventListener('abort', onAbort, { once: true });

    if (request.signal?.aborted) {
      onAbort();
    }
    try {
      // Even when cancellation wins this narrow race, send the cell after its
      // cancel frame so the kernel can settle the pending ID without executing
      // the source. Otherwise the host would wait forever for a terminal frame.
      // この狭い競合でキャンセルが先に起きた場合でも、セルは cancel フレームの後に送る。
      // そうすればカーネルはソースを実行せずに保留中の ID を決着させられる。送らなければ、
      // ホストは終端フレームを永遠に待つことになる。
      handle.toKernel.write(execFrame);
    } catch (error) {
      clearTimeout(timeout);
      clearTimeout(cancelTimeout);
      request.signal?.removeEventListener('abort', onAbort);
      await this.invalidateKernel('crashed');
      if (this.inflight === inflight) this.inflight = null;
      return this.hostOutcome(
        'crashed',
        `Cell could not be sent to the kernel; the process was replaced and all bindings were lost: ${safeErrorMessage(error)}`,
        startedAt,
        inflight,
        true,
      );
    }

    const terminal = await settled;
    clearTimeout(timeout);
    clearTimeout(cancelTimeout);
    request.signal?.removeEventListener('abort', onAbort);
    if (this.inflight === inflight) this.inflight = null;
    // Flush any partial multi-byte sequence still held by the raw stream
    // decoders so it cannot leak a replacement char into the next cell.
    // 生ストリームのデコーダに残っているマルチバイト文字の断片を捨て、次のセルに
    // 置換文字（U+FFFD）が漏れ出さないようにする。
    this.flushRawStreamDecoders();

    // 【補足】`'hostStatus' in terminal` で、ホスト側で決めた結果（強制終了など）かカーネルからの
    // ExecResultMessage かを判別する（in 演算子による型の絞り込み）。
    if ('hostStatus' in terminal) {
      return this.outcomeFromInflight(
        inflight,
        terminal.hostStatus,
        startedAt,
        { name: 'Error', message: terminal.message },
        true,
      );
    }
    if (
      this.kernel !== handle ||
      this.generation !== inflight.generation ||
      this.disposed
    ) {
      return this.outcomeFromInflight(
        inflight,
        this.disposed ? 'cancelled' : 'crashed',
        startedAt,
        {
          name: 'Error',
          message:
            'The node_repl generation was revoked before its result could be committed; bindings were lost.',
        },
        true,
      );
    }

    // 【補足】ok/error のときだけバインディングを更新する（error でも途中まで完了した宣言は残る）。
    // cancelled/timeout では更新せず、セル開始時のバインディングを維持する。
    if (terminal.status === 'ok' || terminal.status === 'error') {
      this.bindingKinds.clear();
      for (const name of terminal.bindingNames) {
        this.bindingKinds.set(name, inflight.allowedBindingKinds.get(name)!);
      }
    }
    const status =
      requestedStopStatus === 'timeout' && terminal.status === 'cancelled'
        ? 'timeout'
        : terminal.status;
    const error =
      status !== 'ok'
        ? {
            name:
              terminal.errorName ??
              (status === 'cancelled'
                ? 'AbortError'
                : status === 'timeout'
                  ? 'TimeoutError'
                  : 'Error'),
            message:
              terminal.errorMessage ??
              (status === 'cancelled'
                ? 'Execution was cancelled.'
                : status === 'timeout'
                  ? `Execution exceeded the ${effectiveTimeout}ms timeout.`
                  : 'JavaScript execution failed.'),
            ...(terminal.errorStack ? { stack: terminal.errorStack } : {}),
            ...(terminal.errorCode ? { code: terminal.errorCode } : {}),
            ...(terminal.errorDetails
              ? { details: terminal.errorDetails }
              : {}),
          }
        : undefined;
    return this.outcomeFromInflight(inflight, status, startedAt, error, false);
  }

  // 【補足】リセット: バインディングを捨て、世代を進め、カーネルを停止する。次の exec で新カーネルが起動する。
  private async resetInner(): Promise<void> {
    this.assertNotDisposed();
    this.bindingKinds.clear();
    this.advanceGeneration();
    const handle = this.kernel;
    this.kernel = null;
    if (handle) {
      await this.terminateHandle(handle);
    }
    debugLogger.debug(`[node-repl] reset (generation=${this.generation})`);
  }

  // 【補足】カーネルが無ければ起動する。手順:
  // 1. セッション用一時ディレクトリを作成（初回のみ）
  // 2. node を子プロセスとして起動（vm モジュール等の実験的機能を有効化。POSIX では detached にして
  //    独立したプロセスグループにし、後でグループごと kill できるようにする）
  // 3. fd 3 を FrameDecoder で読み、stdout/stderr を生出力として収集し、exit/error を監視
  // 4. init フレームを送り、ready フレームを READY_TIMEOUT_MS（15 秒）まで待つ。失敗したら停止して例外
  private async ensureKernel(): Promise<void> {
    this.assertNotDisposed();
    if (this.kernel) return;
    if (this.generation === 0) this.generation = 1;
    if (!this.sessionTmpDir) {
      fs.mkdirSync(this.options.tmpRootDir, { recursive: true });
      this.sessionTmpDir = fs.realpathSync(
        fs.mkdtempSync(path.join(this.options.tmpRootDir, 'qwen-node-repl-')),
      );
    }

    const child = spawn(
      process.execPath,
      [
        '--no-warnings',
        '--experimental-vm-modules',
        '--experimental-import-meta-resolve',
        resolveKernelPath(),
        ...process.argv
          .slice(2)
          .filter((argument) =>
            ['--no-overlay', '--no-pip'].includes(argument),
          ),
      ],
      {
        cwd: this.options.cwd,
        detached: !IS_WINDOWS,
        stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'],
        env: createKernelEnv(),
      },
    );
    const ignoreEarlySpawnError = () => undefined;
    child.once('error', ignoreEarlySpawnError);
    if (!child.pid || !child.stdio[3] || !child.stdio[4]) {
      if (child.pid) child.kill('SIGKILL');
      throw new Error('kernel process did not expose its protocol pipes');
    }
    child.removeListener('error', ignoreEarlySpawnError);
    const handle: KernelHandle = {
      child,
      pid: child.pid,
      generation: this.generation,
      toKernel: child.stdio[4] as NodeJS.WritableStream,
      stdoutDecoder: new StringDecoder('utf8'),
      stderrDecoder: new StringDecoder('utf8'),
    };
    this.kernel = handle;

    const ready = new Promise<void>((resolve, reject) => {
      this.pendingReady = { handle, resolve, reject };
    });

    const decoder = new FrameDecoder(
      (frame) => this.handleFrame(handle, frame),
      (error) => this.handleProtocolError(handle, error),
    );
    (child.stdio[3] as NodeJS.ReadableStream)
      .on('data', (chunk) => decoder.push(chunk as Buffer))
      .on('error', (error) => this.handleProtocolError(handle, error as Error));
    handle.toKernel.on('error', (error) =>
      this.handleProtocolError(handle, error as Error),
    );
    child.stdout?.on('data', (chunk: Buffer) =>
      this.collectRawStream(handle, 'stdout', chunk),
    );
    child.stdout?.on('error', (error) =>
      this.handleProtocolError(handle, error),
    );
    child.stderr?.on('data', (chunk: Buffer) =>
      this.collectRawStream(handle, 'stderr', chunk),
    );
    child.stderr?.on('error', (error) =>
      this.handleProtocolError(handle, error),
    );
    child.once('error', (error) => this.handleChildError(handle, error));
    child.once('exit', (code, signal) =>
      this.handleChildExit(handle, code, signal),
    );

    let timer: NodeJS.Timeout | undefined;
    try {
      handle.toKernel.write(
        encodeFrame({
          type: 'init',
          preloadCua: this.options.preloadCua ?? false,
          generation: handle.generation,
          cwd: this.options.cwd,
          homeDir: this.options.homeDir,
          tmpDir: this.sessionTmpDir,
          moduleRoots: [...this.moduleRoots],
          readableRoots: [...this.readableRoots, this.sessionTmpDir],
        }),
      );
      await Promise.race([
        ready,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error('kernel readiness timed out')),
            READY_TIMEOUT_MS,
          );
        }),
      ]);
      debugLogger.debug(
        `[node-repl] spawned (generation=${handle.generation}, pid=${handle.pid})`,
      );
    } catch (error) {
      if (this.kernel === handle) {
        this.kernel = null;
        this.advanceGeneration();
      }
      await this.terminateHandle(handle);
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
      if (this.pendingReady?.handle === handle) this.pendingReady = null;
    }
  }

  // 【補足】カーネルからのフレームを種類ごとに検証して処理する。現在のカーネル以外（古い世代）からの
  // フレームは無視。形式が不正なフレームはプロトコルエラーとしてカーネルを作り直す
  // （カーネル内のユーザーコードは信頼できないため、ホスト側で厳密に検証している）。
  private handleFrame(handle: KernelHandle, frame: unknown): void {
    if (this.kernel !== handle) return;
    const message = frame as Partial<KernelToHostMessage>;
    switch (message.type) {
      case 'ready':
        if (
          message.generation !== handle.generation ||
          message.pid !== handle.pid
        ) {
          this.handleProtocolError(handle, new Error('invalid ready frame'));
          return;
        }
        this.pendingReady?.resolve();
        this.pendingReady = null;
        return;
      case 'output': {
        const kind = String(message.kind);
        if (
          typeof message.execId !== 'string' ||
          typeof message.text !== 'string' ||
          !['write', 'console'].includes(kind) ||
          (kind === 'console'
            ? typeof message.level !== 'string' ||
              !CONSOLE_LEVELS.has(message.level)
            : message.level !== undefined)
        ) {
          this.handleProtocolError(handle, new Error('invalid output frame'));
          return;
        }
        this.collectText(
          message.execId,
          kind as 'write' | 'console',
          message.text,
          typeof message.level === 'string' ? message.level : undefined,
        );
        return;
      }
      case 'image':
        if (
          typeof message.execId !== 'string' ||
          typeof message.data !== 'string' ||
          typeof message.mimeType !== 'string' ||
          message.mimeType.length > MAX_IMAGE_MIME_CHARS ||
          !(
            message.metadata === undefined ||
            typeof message.metadata === 'string'
          )
        ) {
          this.handleProtocolError(handle, new Error('invalid image frame'));
          return;
        }
        this.collectImage(
          message.execId,
          message.data,
          message.mimeType,
          message.metadata,
        );
        return;
      case 'execResult':
        this.handleExecResult(handle, message as ExecResultMessage);
        return;
      case 'addModuleRootResult': {
        if (
          typeof message.requestId !== 'string' ||
          typeof message.ok !== 'boolean' ||
          !(message.error === undefined || typeof message.error === 'string')
        ) {
          this.handleProtocolError(
            handle,
            new Error('invalid addModuleRoot result'),
          );
          return;
        }
        const pending = this.pendingAddRoot.get(message.requestId);
        if (!pending) return;
        this.pendingAddRoot.delete(message.requestId);
        if (message.ok) pending.resolve();
        else pending.reject(new Error(message.error ?? 'module root rejected'));
        return;
      }
      case 'fatal':
        this.handleProtocolError(
          handle,
          new Error(
            typeof message.message === 'string'
              ? message.message
              : 'kernel fatal error',
          ),
        );
        return;
      default:
        this.handleProtocolError(handle, new Error('unknown kernel frame'));
    }
  }

  // 【補足】execResult の検証。execId が実行中セルと一致しなければ「古いフレーム」として数えるだけ。
  // bindingNames はこのセルで許可された名前のみ・重複なし・ok なら全件そろっていることを確認する。
  private handleExecResult(
    handle: KernelHandle,
    message: ExecResultMessage,
  ): void {
    const inflight = this.inflight;
    if (!inflight || message.execId !== inflight.execId) {
      if (inflight) inflight.droppedStaleFrames++;
      return;
    }
    if (
      handle.generation !== inflight.generation ||
      !['ok', 'error', 'cancelled', 'timeout'].includes(message.status) ||
      !Array.isArray(message.bindingNames) ||
      message.bindingNames.some(
        (name) =>
          typeof name !== 'string' || !inflight.allowedBindingKinds.has(name),
      ) ||
      new Set(message.bindingNames).size !== message.bindingNames.length ||
      (message.status === 'ok' &&
        message.bindingNames.length !== inflight.allowedBindingKinds.size) ||
      !(
        message.rawTextTruncated === undefined ||
        typeof message.rawTextTruncated === 'boolean'
      ) ||
      !(
        message.imagesDropped === undefined ||
        (Number.isSafeInteger(message.imagesDropped) &&
          message.imagesDropped >= 0)
      ) ||
      !(
        message.errorName === undefined || typeof message.errorName === 'string'
      ) ||
      !(
        message.errorMessage === undefined ||
        typeof message.errorMessage === 'string'
      ) ||
      !(
        message.errorStack === undefined ||
        typeof message.errorStack === 'string'
      ) ||
      !(
        message.errorCode === undefined || typeof message.errorCode === 'string'
      ) ||
      !(
        message.errorDetails === undefined ||
        typeof message.errorDetails === 'string'
      )
    ) {
      this.handleProtocolError(handle, new Error('invalid exec result'));
      return;
    }
    inflight.rawTextTruncated ||= message.rawTextTruncated ?? false;
    inflight.imagesDropped += message.imagesDropped ?? 0;
    inflight.settle(message);
  }

  // 【補足】テキスト出力の蓄積。イベント数とバイト数の上限を超えた分は捨て、rawTextTruncated を立てる。
  // バイト単位で切る場合は StringDecoder を通し、途中で割れた UTF-8 文字を出さないようにする。
  private collectText(
    execId: string,
    kind: NodeReplTextEvent['kind'],
    text: string,
    level?: string,
  ): void {
    const inflight = this.inflight;
    if (!inflight || inflight.execId !== execId) {
      if (inflight) inflight.droppedStaleFrames++;
      return;
    }
    if (inflight.textEventCount >= MAX_RAW_TEXT_EVENTS) {
      inflight.rawTextTruncated = true;
      return;
    }
    const bytes = Buffer.byteLength(text, 'utf8');
    const remaining = MAX_RAW_TEXT_BYTES - inflight.rawTextBytes;
    if (remaining <= 0) {
      inflight.rawTextTruncated = true;
      return;
    }
    let kept = text;
    if (bytes > remaining) {
      kept = new StringDecoder('utf8').write(
        Buffer.from(text, 'utf8').subarray(0, remaining),
      );
      inflight.rawTextTruncated = true;
    }
    inflight.textEventCount++;
    inflight.rawTextBytes += Buffer.byteLength(kept, 'utf8');
    inflight.events.push({
      type: 'text',
      kind,
      ...(level ? { level } : {}),
      text: kept,
    });
  }

  // 【補足】画像出力の蓄積。枚数（64 枚）と base64 文字数合計の上限を超えた分は imagesDropped に数えて捨てる。
  private collectImage(
    execId: string,
    data: string,
    mimeType: string,
    metadata?: string,
  ): void {
    const inflight = this.inflight;
    if (!inflight || inflight.execId !== execId) {
      if (inflight) inflight.droppedStaleFrames++;
      return;
    }
    if (
      inflight.imageCount >= MAX_RAW_IMAGES ||
      data.length > MAX_RAW_IMAGE_CHARS - inflight.imageChars
    ) {
      inflight.imagesDropped++;
      return;
    }
    inflight.imageCount++;
    inflight.imageChars += data.length;
    inflight.events.push({
      type: 'image',
      data,
      mimeType,
      ...(metadata === undefined ? {} : { metadata }),
    });
  }

  /**
   * Discards any partial multi-byte sequence buffered by the raw stdout/stderr
   * decoders. Called when an exec settles so a truncated sequence from one cell
   * cannot surface as a replacement character at the start of the next.
   *
   * 日本語
   * 生の stdout/stderr デコーダにバッファされている、途中までのマルチバイト文字を破棄する。
   * exec の決着時に呼ばれ、あるセルで途切れた文字が次のセルの先頭で置換文字として
   * 現れないようにする。
   */
  private flushRawStreamDecoders(): void {
    const handle = this.kernel;
    if (!handle) return;
    handle.stdoutDecoder.end();
    handle.stderrDecoder.end();
  }

  private collectRawStream(
    handle: KernelHandle,
    kind: 'stdout' | 'stderr',
    chunk: Buffer,
  ): void {
    if (this.kernel !== handle || !this.inflight) return;
    // Decode via a per-stream StringDecoder so a multi-byte UTF-8 sequence
    // split across pipe chunks is not corrupted into U+FFFD.
    // ストリームごとの StringDecoder でデコードし、パイプのチャンク境界で分割された
    // マルチバイト UTF-8 文字が U+FFFD（置換文字）に化けないようにする。
    const decoder =
      kind === 'stdout' ? handle.stdoutDecoder : handle.stderrDecoder;
    const text = decoder.write(chunk);
    if (text.length === 0) return;
    // `level` is for console levels only; raw pipes have none.
    // `level` は console のレベル専用で、生のパイプ出力には無い。
    this.collectText(this.inflight.execId, kind, text);
  }

  // 【補足】起動中のカーネルに addModuleRoot を送り、結果フレームを最大 10 秒待つ。
  // 失敗やタイムアウトはカーネルの状態が不明になるため、カーネルを作り直してから例外を投げる。
  private async sendAddRoot(root: NodeReplModuleRoot): Promise<void> {
    const handle = this.kernel;
    if (!handle) return;
    const requestId = randomUUID();
    const result = new Promise<void>((resolve, reject) => {
      this.pendingAddRoot.set(requestId, { resolve, reject });
    });
    let timer: NodeJS.Timeout | undefined;
    try {
      handle.toKernel.write(
        encodeFrame({ type: 'addModuleRoot', requestId, root }),
      );
      await Promise.race([
        result,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error('module-root registration timed out')),
            ADD_ROOT_TIMEOUT_MS,
          );
        }),
      ]);
    } catch (error) {
      if (this.kernel === handle) await this.invalidateKernel('crashed');
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
      this.pendingAddRoot.delete(requestId);
    }
  }

  // 【補足】プロトコル異常（不正フレーム、パイプエラー、fatal など）はカーネルを作り直し、
  // 実行中セルを crashed で決着させる。
  private handleProtocolError(handle: KernelHandle, error: Error): void {
    if (this.kernel !== handle) return;
    debugLogger.warn(`[node-repl] protocol error: ${error.message}`);
    const inflight = this.inflight;
    void this.invalidateKernel('crashed')
      .catch(() => undefined)
      .finally(() => {
        inflight?.settle({
          hostStatus: 'crashed',
          message: `The node_repl protocol failed: ${error.message}`,
        });
      });
  }

  private handleChildError(handle: KernelHandle, error: Error): void {
    if (this.kernel !== handle) return;
    this.handleProtocolError(handle, error);
  }

  // 【補足】カーネルプロセスの予期しない終了。現在のカーネルであれば状態を破棄して世代を進め、
  // 待機中の要求を reject、実行中セルを crashed で決着させる。
  private handleChildExit(
    handle: KernelHandle,
    code: number | null,
    signal: NodeJS.Signals | null,
  ): void {
    if (this.kernel !== handle) return;
    this.kernel = null;
    this.bindingKinds.clear();
    this.advanceGeneration();
    this.rejectPending('node_repl kernel exited');
    const inflight = this.inflight;
    inflight?.settle({
      hostStatus: 'crashed',
      message: `The node_repl kernel exited (code=${String(code)}, signal=${String(signal)}); bindings were lost.`,
    });
    debugLogger.warn('[node-repl] kernel exited unexpectedly');
  }

  // 【補足】現在のカーネルを無効化する（世代を進め、バインディングを捨て、プロセスを停止）。
  private async invalidateKernel(reason: NodeReplExecStatus): Promise<void> {
    const handle = this.kernel;
    if (!handle) return;
    debugLogger.debug(
      `[node-repl] revoking generation (reason=${reason}, generation=${handle.generation}, pid=${handle.pid})`,
    );
    this.kernel = null;
    this.bindingKinds.clear();
    this.advanceGeneration();
    this.rejectPending('node_repl generation was revoked');
    await this.terminateHandle(handle);
  }

  // 【補足】カーネルの段階的な停止:
  // 1. shutdown フレームを送り入力パイプを閉じる → 2.5 秒待つ
  // 2. 終わらなければプロセスツリーに SIGTERM → 0.5 秒待つ
  // 3. それでも終わらなければ SIGKILL（hardKill）→ 2.5 秒待つ
  // 正常終了した場合も（POSIX では）残ったプロセスグループを掃除する。
  private async terminateHandle(handle: KernelHandle): Promise<void> {
    const running =
      handle.child.exitCode === null && handle.child.signalCode === null;
    try {
      handle.toKernel.write(encodeFrame({ type: 'shutdown' }));
      // The kernel's pending read on this pipe keeps its process.exit()
      // from completing until the pipe reaches EOF; without it every
      // shutdown waits out the grace period and ends in a signal.
      // カーネルはこのパイプで読み取り待ちをしているため、パイプが EOF になるまで
      // process.exit() が完了しない。これが無いと、毎回の停止が猶予時間いっぱい待たされた末に
      // シグナルで終わることになる。
      handle.toKernel.end();
    } catch {
      // The hard stop below remains authoritative.
      // 下の強制停止が最終的な手段として確実に働く。
    }
    let exited = await this.waitForExit(handle.child, TERMINATE_GRACE_MS);
    let hardKill = false;
    if (!exited) {
      this.signalProcessTree(handle, false);
      exited = await this.waitForExit(handle.child, 500);
    }
    if (!exited) {
      hardKill = true;
      this.signalProcessTree(handle, true);
      exited = await this.waitForExit(handle.child, TERMINATE_GRACE_MS);
    } else if (running && !IS_WINDOWS) {
      // Processes the session started without detaching outlive a kernel
      // that exits before the hard stop, whether on its own or on SIGTERM
      // they ignored. They are still in its process group, which keeps its
      // ID while any of them lives, so stop them as the hard stop would.
      // セッションが detach せずに起動したプロセスは、強制停止の前に（自発的に、あるいは
      // 自分は無視した SIGTERM で）終了したカーネルより長生きする。それらはまだカーネルの
      // プロセスグループに属しており、メンバーが生きている限りグループ ID は維持されるので、
      // 強制停止と同じようにそれらも停止する。
      hardKill = await this.stopLeftoverProcessGroup(handle.pid);
    }
    debugLogger.debug(
      `[node-repl] process tree termination completed (generation=${handle.generation}, pid=${handle.pid}, hardKill=${hardKill}, exited=${exited})`,
    );
  }

  // 【補足】プロセスグループ全体に SIGTERM を送り、最大 0.5 秒（50ms 間隔）生存確認し、残っていれば SIGKILL。
  // `process.kill(-pgid, ...)` の負の pid は「プロセスグループ宛て」、シグナル 0 は存在確認のみ（POSIX の慣例）。
  // 戻り値は SIGKILL を送ったかどうか。
  private async stopLeftoverProcessGroup(pgid: number): Promise<boolean> {
    const signalGroup = (signal: NodeJS.Signals | 0): boolean => {
      try {
        process.kill(-pgid, signal);
        return true;
      } catch {
        return false;
      }
    };
    if (!signalGroup('SIGTERM')) return false;
    for (let waited = 0; waited < 500; waited += 50) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      if (!signalGroup(0)) return false;
    }
    return signalGroup('SIGKILL');
  }

  // 【補足】カーネルとその子孫プロセスにシグナルを送る。Windows では taskkill /T（ツリー全体）、
  // /F（強制）を使い、失敗したら child.kill() にフォールバック。POSIX ではプロセスグループ宛てに送る。
  private signalProcessTree(handle: KernelHandle, hard: boolean): void {
    if (IS_WINDOWS) {
      const fallback = () => {
        try {
          handle.child.kill(hard ? 'SIGKILL' : 'SIGTERM');
        } catch {
          // Already gone.
          // すでに終了している。
        }
      };
      const args = ['/pid', String(handle.pid), '/T', ...(hard ? ['/F'] : [])];
      if (hard) {
        try {
          const result = spawnSync(WINDOWS_TASKKILL, args, {
            stdio: 'ignore',
            env: createKernelEnv(),
            windowsHide: true,
            timeout: TERMINATE_GRACE_MS * 4,
          });
          if (result.error || result.status !== 0) fallback();
        } catch {
          fallback();
        }
        return;
      }
      try {
        const killer = spawn(WINDOWS_TASKKILL, args, {
          stdio: 'ignore',
          env: createKernelEnv(),
          windowsHide: true,
        });
        killer.once('error', fallback);
        killer.once('exit', (code) => {
          if (code !== 0) fallback();
        });
        killer.unref();
      } catch {
        fallback();
      }
      return;
    }
    try {
      process.kill(-handle.pid, hard ? 'SIGKILL' : 'SIGTERM');
    } catch {
      try {
        handle.child.kill(hard ? 'SIGKILL' : 'SIGTERM');
      } catch {
        // Already gone.
        // すでに終了している。
      }
    }
  }

  // 【補足】子プロセスの終了を最大 timeoutMs 待つ。終了したら true、時間切れなら false。
  private waitForExit(
    child: ChildProcess,
    timeoutMs: number,
  ): Promise<boolean> {
    if (child.exitCode !== null || child.signalCode !== null) {
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        child.removeListener('exit', onExit);
        resolve(false);
      }, timeoutMs);
      const onExit = () => {
        clearTimeout(timer);
        resolve(true);
      };
      child.once('exit', onExit);
    });
  }

  private rejectPending(message: string): void {
    this.pendingReady?.reject(new Error(message));
    this.pendingReady = null;
    for (const pending of this.pendingAddRoot.values()) {
      pending.reject(new Error(message));
    }
    this.pendingAddRoot.clear();
  }

  private advanceGeneration(): void {
    this.generation = this.generation === 0 ? 1 : this.generation + 1;
  }

  private cleanupTmpDir(): void {
    if (!this.sessionTmpDir) return;
    try {
      fs.rmSync(this.sessionTmpDir, { recursive: true, force: true });
    } catch (error) {
      debugLogger.warn(
        `[node-repl] failed to remove temp directory: ${safeErrorMessage(error)}`,
      );
    }
    this.sessionTmpDir = null;
  }

  private hostOutcome(
    status: NodeReplExecStatus,
    message: string,
    startedAt: number,
    inflight?: InflightExec,
    kernelReplaced = false,
  ): NodeReplExecOutcome {
    return this.outcomeFromInflight(
      inflight,
      status,
      startedAt,
      { name: 'Error', message },
      kernelReplaced,
    );
  }

  // 【補足】実行中セルの蓄積内容から NodeReplExecOutcome を組み立てる（イベント配列はコピーして返す）。
  private outcomeFromInflight(
    inflight: InflightExec | undefined,
    status: NodeReplExecStatus,
    startedAt: number,
    error?: NodeReplExecOutcome['error'],
    kernelReplaced = false,
  ): NodeReplExecOutcome {
    const outcome: NodeReplExecOutcome = {
      status,
      events: inflight ? [...inflight.events] : [],
      rawTextTruncated: inflight?.rawTextTruncated ?? false,
      imagesDropped: inflight?.imagesDropped ?? 0,
      ...(error ? { error } : {}),
      stats: {
        durationMs: Date.now() - startedAt,
        generation: inflight?.generation ?? this.generation,
        pid: inflight?.pid ?? this.kernel?.pid ?? null,
        droppedStaleFrames: inflight?.droppedStaleFrames ?? 0,
        kernelReplaced,
        rawTextBytes: inflight?.rawTextBytes ?? 0,
        imageCount: inflight?.imageCount ?? 0,
      },
    };
    debugLogger.debug(
      `[node-repl] execution completed (status=${status}, generation=${outcome.stats.generation}, pid=${outcome.stats.pid ?? 'none'}, durationMs=${outcome.stats.durationMs}, rawTextBytes=${outcome.stats.rawTextBytes}, images=${outcome.stats.imageCount}, rawTextTruncated=${outcome.rawTextTruncated}, imagesDropped=${outcome.imagesDropped}, kernelReplaced=${kernelReplaced})`,
    );
    return outcome;
  }

  private assertNotDisposed(): void {
    if (this.disposed) throw new Error('node_repl manager is disposed');
  }
}
