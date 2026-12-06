/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Process lifecycle wrapper for shell command execution.
 * Encapsulates a child process with state machine, timeout handling,
 * backgrounding, and process tree cleanup.
 *
 * 日本語
 * シェルコマンド実行のためのプロセスのライフサイクル（生成〜終了）ラッパー。
 * 子プロセスを、状態機械（state machine）・タイムアウト処理・バックグラウンド化・
 * プロセスツリー（子孫プロセス群）の後始末とともにカプセル化する。
 * 【補足】このファイルの役割: Node.js の ChildProcess を ShellCommand という統一インターフェースで包む。
 * - 生成元: utils/Shell.ts（wrapSpawn / createAbortedCommand / createFailedCommand）
 * - 利用側: services/shellExecutionService.ts、services/executionLifecycleService.ts、tasks/execution-bridge.ts
 * 状態遷移: running →（background()）→ backgrounded →（終了）→ completed、または kill() で killed。
 * 終了結果は result（Promise<ExecResult>）で受け取る。プロセスツリーの停止に失敗した場合は
 * ShellTerminationError で reject されるので、利用側は必ずそれを処理する必要がある。
 */

import type { ChildProcess } from 'node:child_process';
import os, { constants as osConstants } from 'node:os';
import { performance } from 'node:perf_hooks';
import type { Readable } from 'node:stream';
import { killProcessGroup } from './process-utils.js';
import { stat as fsStat } from 'node:fs/promises';
import type { ShellType } from './shell/shellProvider.js';
import type { TaskOutput } from './task/TaskOutput.js';
import {
  MAX_TASK_OUTPUT_BYTES,
  MAX_TASK_OUTPUT_BYTES_DISPLAY,
} from './task/diskOutput.js';
import { runLogger } from './runLogger.js';

// 【補足】Windows では taskkill が一度で失敗することがあるため、再試行までの待ち時間を置く。
// BACKGROUND_TIMEOUT_RETRY_DELAY_MS はバックグラウンド実行中のタイムアウト停止に失敗したときの再試行間隔。
const WINDOWS_KILL_RETRY_DELAY_MS = 1500;
const BACKGROUND_TIMEOUT_RETRY_DELAY_MS = 250;

/** Root shell process timing, captured before output/cleanup processing. （ルートのシェルプロセスの実行時間。出力処理や後始末の前に記録する） */
export interface ProcessExecutionTiming {
  startedAt: number;
  endedAt: number;
  /** Monotonic elapsed time; wall-clock corrections must not change runtime. （単調増加時計による経過時間。システム時計の補正で実行時間が変わってはならない） */
  durationMs: number;
}

// 【補足】主なフィールド: stdout/stderr（出力）、code（終了コード）、interrupted（中断されたか）、
// timedOut（タイムアウトで停止したか）、outputLimitExceeded（出力ファイルが上限を超えて停止したか）、
// backgroundTaskId 等（バックグラウンド化の情報）、preSpawnError（起動前の失敗理由）。
// `type X = {...}` は型エイリアス。interface とほぼ同じ用途で使える。
/** Result of a shell command execution. （シェルコマンド実行の結果） */
export type ExecResult = {
  processTiming?: ProcessExecutionTiming;
  stdout: string;
  stderr: string;
  code: number;
  /** Actual terminating signal number reported by the child process. （子プロセスが報告した、実際の終了シグナル番号） */
  signal?: number;
  interrupted: boolean;
  timedOut?: boolean;
  timeoutMs?: number;
  outputLimitExceeded?: boolean;
  backgroundTaskId?: string;
  backgroundedByUser?: boolean;
  assistantAutoBackgrounded?: boolean;
  outputFilePath?: string;
  outputFileSize?: number;
  preSpawnError?: string;
  preSpawnErrorCode?: string;
  /**
   * 进程树终止失败时，调用方无法确认命令的最终状态。此时 result 会以
   * rejection 传播，服务层需要把它转换为可结算的失败结果而不是继续等待。
   *
   * 日本語訳（原文は中国語）
   * プロセスツリーの終了に失敗した場合、呼び出し側はコマンドの最終状態を確認できない。このとき result は
   * reject として伝搬するので、サービス層はそれを待ち続けるのではなく、確定（settle）できる失敗結果に変換する必要がある。
   */
  terminationError?: string;
};

/**
 * Rejection reason used when the command exited but its process tree could not
 * be confirmed terminated. `result` is the terminal result computed from the
 * child exit, so consumers can settle with the real exit code, output, and
 * background identity instead of leaving the tool call pending.
 *
 * 日本語
 * コマンド自体は終了したが、そのプロセスツリーの終了を確認できなかったときに使う reject 理由。
 * `result` には子プロセスの終了から計算した最終結果が入っているので、利用側はツール呼び出しを
 * 保留（pending）のまま放置せず、実際の終了コード・出力・バックグラウンド ID で結果を確定できる。
 * 【補足】tasks/execution-bridge.ts などで instanceof により判別される。
 */
export class ShellTerminationError extends Error {
  readonly result: ExecResult;

  constructor(message: string, cause: unknown, result: ExecResult) {
    super(message, { cause });
    this.name = 'ShellTerminationError';
    this.result = result;
  }
}

/** Public interface for a shell command. （シェルコマンドの公開インターフェース） */
export type ShellCommand = {
  /** Process ID of the underlying child process. （内部の子プロセスのプロセス ID） */
  pid: number | undefined;
  /** Attempt to background this command. Returns true if successful. （このコマンドのバックグラウンド化を試みる。成功すれば true） */
  background: (
    backgroundTaskId: string,
    timeoutMs?: number,
    onTimeoutStopFailed?: (timeoutMs: number) => void,
  ) => boolean;
  /**
   * Promise that resolves when the command completes.
   *
   * Rejects with a {@link ShellTerminationError} when the root process exited
   * but the process tree termination failed, so the final state cannot be
   * confirmed. Every consumer must convert that rejection into a settled
   * result; otherwise the tool call stays pending forever.
   *
   * 日本語
   * コマンド完了時に解決される Promise。
   *
   * ルートプロセスは終了したがプロセスツリーの終了に失敗し、最終状態を確認できない場合は
   * {@link ShellTerminationError} で reject される。すべての利用側はこの reject を確定した結果へ
   * 変換しなければならない。さもないとツール呼び出しが永遠に保留状態のままになる。
   */
  result: Promise<ExecResult>;
  /** Kill the process tree. （プロセスツリーを終了させる） */
  kill: () => Promise<void>;
  /** Current state of the command. （コマンドの現在の状態） */
  status: 'running' | 'backgrounded' | 'completed' | 'killed';
  /** Whether the deadline initiated termination. （期限（タイムアウト）によって終了処理が始まったか） */
  readonly timedOut?: boolean;
  /** Cleanup resources. （リソースを解放する） */
  cleanup: () => void;
  /** Register a callback for timeout events. （タイムアウト発生時のコールバックを登録する） */
  onTimeout?: (
    callback: (backgroundFn: (taskId: string) => boolean) => void,
  ) => void;
  /** The TaskOutput instance managing this command's output. May be undefined for synthetic commands. （このコマンドの出力を管理する TaskOutput。合成コマンド（中断済み/起動失敗）では undefined のことがある） */
  taskOutput: TaskOutput | undefined;
};

/**
 * Wraps stdout/stderr data events into string accumulation.
 *
 * 日本語
 * stdout/stderr の data イベントを受け取り、文字列として蓄積するラッパー。
 */
class StreamWrapper {
  #chunks: string[] = [];
  #stream: Readable | null;

  constructor(stream: Readable | null) {
    this.#stream = stream;
    if (stream) {
      stream.setEncoding('utf-8');
      stream.on('data', (data: string) => {
        // Break SlicedString reference to large data buffers
        // （日本語）大きなデータバッファへの SlicedString 参照を断ち切る
        // 【補足】V8 は部分文字列を元の大きな文字列への参照（SlicedString）として持つことがあり、
        // そのままだと元のバッファ全体が GC されない。Buffer を経由してコピーし、参照を切っている。
        this.#chunks.push(Buffer.from(data).toString());
      });
    }
  }

  getOutput(): string {
    return this.#chunks.join('');
  }

  cleanup(): void {
    this.#stream?.removeAllListeners('data');
    this.#stream = null;
    this.#chunks = [];
  }
}

/**
 * Implementation of the ShellCommand interface.
 *
 * 日本語
 * ShellCommand インターフェースの実装。
 * 【補足】主なフィールド（`#` 付きは JavaScript ネイティブの private フィールド）:
 * - #status: 状態（running / backgrounded / completed / killed）
 * - #startedAt / #startedMonotonic: 開始時刻（表示用の時計時刻と、経過時間計測用の単調時計）
 * - #timeoutId: タイムアウト用タイマー。#sizeWatchdogId: 出力ファイルサイズ監視用の定期タイマー
 * - #killedForTimeout / #killedForOutputLimit: 何が原因で停止させたか（結果に反映する）
 * - #killPromise: 実行中の停止処理（多重に kill しないため）。#terminationError: 停止失敗時のエラー
 * - #resultResolve / #resultReject: result Promise を外から解決するための関数（`!` は「後で必ず代入される」宣言）
 */
class ShellCommandImpl implements ShellCommand {
  #status: ShellCommand['status'] = 'running';
  readonly #startedAt = Date.now();
  readonly #startedMonotonic = performance.now();
  #backgroundTaskId?: string;
  #stdoutWrapper: StreamWrapper;
  #stderrWrapper: StreamWrapper;
  #childProcess: ChildProcess;
  #timeoutId: ReturnType<typeof setTimeout> | undefined;
  #onBackgroundTimeoutStopFailed?: (timeoutMs: number) => void;
  #killedForTimeout = false;
  #killedForOutputLimit = false;
  #abortSignal: AbortSignal;
  #onTimeoutCallback?: (backgroundFn: (taskId: string) => boolean) => void;
  #timeout: number;
  #shouldAutoBackground: boolean;
  #resultResolve!: (result: ExecResult) => void;
  #resultReject!: (error: unknown) => void;
  #isExited = false;
  #killPromise: Promise<void> | undefined;
  #terminationError: unknown;
  #killRequested = false;
  #timeoutAttempted = false;
  #outputLimitAttempted = false;
  #boundAbortHandler: () => void;
  #sizeWatchdogId: ReturnType<typeof setInterval> | undefined;

  result: Promise<ExecResult>;
  pid: number | undefined;
  taskOutput: TaskOutput | undefined;

  // 【補足】コンストラクター引数:
  // - timeout: フォアグラウンド実行のタイムアウト（ミリ秒、0 なら無制限）
  // - shouldAutoBackground: タイムアウト時に停止せずバックグラウンドへ移すか
  // - taskOutput: 出力の保存先（メモリ/ファイル）。shellType: bash / powershell 等
  // - terminate: 独自の停止処理（サンドボックス等で使う）。指定が無ければプロセスグループを kill する
  // `private readonly shellType` のように引数に修飾子を付けると、同名のフィールドが自動で宣言・代入される（TS 固有）。
  constructor(
    childProcess: ChildProcess,
    abortSignal: AbortSignal,
    timeout: number,
    shouldAutoBackground: boolean = false,
    taskOutput?: TaskOutput,
    private readonly shellType: ShellType = 'bash',
    private readonly terminate?: () => Promise<void>,
  ) {
    this.#childProcess = childProcess;
    this.pid = childProcess.pid;
    this.#abortSignal = abortSignal;
    this.#timeout = timeout;
    this.#shouldAutoBackground = shouldAutoBackground;
    this.taskOutput = taskOutput;

    this.#stdoutWrapper = new StreamWrapper(childProcess.stdout);
    this.#stderrWrapper = new StreamWrapper(childProcess.stderr);

    // In pipe mode with TaskOutput, forward stream data to TaskOutput
    // （日本語）パイプモードで TaskOutput がある場合、ストリームのデータを TaskOutput へ転送する
    // 【補足】ファイルモード（stdoutToFile）では OS が直接ファイルへ書くため、ここでの転送は不要。
    if (taskOutput && !taskOutput.stdoutToFile) {
      if (childProcess.stdout) {
        childProcess.stdout.on('data', (data: Buffer | string) => {
          taskOutput.writeStdout(
            typeof data === 'string' ? data : data.toString('utf-8'),
          );
        });
      }
      if (childProcess.stderr) {
        childProcess.stderr.on('data', (data: Buffer | string) => {
          taskOutput.writeStderr(
            typeof data === 'string' ? data : data.toString('utf-8'),
          );
        });
      }
    }

    // Write to stdin to close it immediately (stdin safety)
    // （日本語）stdin に書き込みを終える（end）ことで即座に閉じる（stdin の安全策）
    // 【補足】コマンドが入力待ちで永久に止まらないよう、標準入力は空のまま閉じる。
    if (childProcess.stdin) {
      childProcess.stdin.end();
    }

    // Set up result promise
    // （日本語）結果用の Promise を用意する（resolve/reject を保存し、#handleExit から呼ぶ）
    this.result = new Promise<ExecResult>((resolve, reject) => {
      this.#resultResolve = resolve;
      this.#resultReject = reject;
    });

    // Set up timeout
    // （日本語）タイムアウトを設定する
    if (timeout > 0) {
      this.#timeoutId = setTimeout(() => this.#handleTimeout(), timeout);
    }

    // File-mode stdout/stderr bypasses JavaScript and writes directly to disk.
    // Guard it from process start, including while the command is foregrounded.
    //
    // 日本語
    // ファイルモードの stdout/stderr は JavaScript を経由せず直接ディスクへ書かれる。
    // そのためプロセス開始時点から（フォアグラウンド実行中も含めて）監視する。
    this.#startSizeWatchdog();

    // Set up abort handler
    // （日本語）中断（abort）ハンドラーを設定する
    // 【補足】中断理由が 'interrupt'（ユーザーの割り込み）の場合はここでは kill しない。tools/powerShell.ts 等の
    // 呼び出し側が別途ハンドラーを持ち、自動バックグラウンド化などを判断するため。
    this.#boundAbortHandler = () => {
      if (abortSignal.reason === 'interrupt') {
        return;
      }
      void this.kill().catch(() => {}); // Failure is logged; retain ownership. （失敗はログに記録済み。コマンドの所有権は保持し続ける）
    };
    abortSignal.addEventListener('abort', this.#boundAbortHandler, {
      once: true,
    });

    // Listen for exit (not 'close', to avoid waiting for grandchild inherited fds)
    // （日本語）終了を待つのは 'close' ではなく 'exit'。孫プロセスが継承したファイル記述子が閉じるのを待たないため
    // 【補足】'close' は stdout 等がすべて閉じるまで発火しないので、バックグラウンドで動き続ける孫プロセスがあると永遠に待ってしまう。
    childProcess.on('exit', (code, signal) => {
      this.#handleExit(code, signal);
    });

    // Handle spawn errors
    // （日本語）起動エラー（コマンドが見つからない等）を処理する
    childProcess.on('error', (err) => {
      runLogger.error(
        `[ShellCommand] pid=${this.pid} spawn error: ${err.message}`,
      );
      this.#handleExit(1, null, err);
    });
  }

  get status(): ShellCommand['status'] {
    return this.#status;
  }

  get timedOut(): boolean {
    return this.#killedForTimeout;
  }

  // 【補足】実行中のコマンドをバックグラウンドへ移す（ユーザー操作や自動バックグラウンド化から呼ばれる）。
  // 1. running 以外、または停止処理中なら失敗（false）。
  // 2. メモリ上の出力をディスクへ書き出す（以後はファイルに出力を溜める）。
  // 3. フォアグラウンド用のタイムアウトと中断ハンドラーを外し、バックグラウンド用のタイムアウト（任意）を設定する。
  //    unref() により、このタイマーだけが残っていても Node.js プロセスの終了を妨げない。
  background(
    backgroundTaskId: string,
    timeoutMs = 0,
    onTimeoutStopFailed?: (timeoutMs: number) => void,
  ): boolean {
    if (this.#status !== 'running' || this.#killPromise) {
      return false;
    }

    this.#backgroundTaskId = backgroundTaskId;
    this.#status = 'backgrounded';
    runLogger.debug(
      `[ShellCommand] pid=${this.pid} backgrounded, taskId=${backgroundTaskId}`,
    );

    // Spill any in-memory output to disk when backgrounding
    // （日本語）バックグラウンド化するときは、メモリ上の出力をディスクへ書き出す
    this.taskOutput?.spillToDisk();

    // Idempotent: file-mode commands are watched from process start.
    // （日本語）冪等（何度呼んでも同じ）: ファイルモードのコマンドはプロセス開始時から監視済み。
    this.#startSizeWatchdog();

    // The foreground timeout and abort signal end with the foreground call.
    // （日本語）フォアグラウンドのタイムアウトと中断シグナルは、フォアグラウンドの呼び出しとともに終わる。
    this.#clearTimeout();
    this.#abortSignal.removeEventListener('abort', this.#boundAbortHandler);
    this.#timeout = timeoutMs;
    this.#onBackgroundTimeoutStopFailed = onTimeoutStopFailed;
    if (timeoutMs > 0) {
      this.#timeoutId = setTimeout(() => this.#handleTimeout(), timeoutMs);
      this.#timeoutId.unref();
    }

    return true;
  }

  kill(): Promise<void> {
    return this.#startKill(true);
  }

  // 【補足】停止処理の本体。markKilled=false はタイムアウト等「ユーザーの kill ではない」停止で使う。
  // - 既に停止処理中ならその Promise を返す（多重実行しない）
  // - ルートプロセス終了後に停止失敗していたら、そのエラーを返す（PID 再利用の恐れがあるので再試行しない）
  // - 失敗した停止は終了状態ではないので、状態を戻して再試行（TaskStop やシャットダウン時）を可能にする
  #startKill(markKilled: boolean): Promise<void> {
    if (this.#killPromise) {
      return this.#killPromise;
    }
    if (this.#isExited && this.#terminationError !== undefined) {
      // The original leader is gone; do not retry against a possibly reused PID.
      // （日本語）元のリーダー（ルートプロセス）は既にいない。再利用された可能性のある PID に対して再試行しない。
      return Promise.reject(this.#terminationError);
    }
    if (this.#status === 'completed') {
      return Promise.resolve();
    }

    runLogger.debug(
      `[ShellCommand] pid=${this.pid} kill requested, status=${this.#status}`,
    );
    this.#killRequested = true;
    const previousStatus = this.#status;
    if (markKilled) this.#status = 'killed';
    this.#terminationError = undefined;
    this.#killPromise = this.#doKill().catch((error: unknown) => {
      // A rejected attempt is not a terminal state. Keep the command owned
      // and allow TaskStop or shutdown to retry, without reviving an exited PID.
      //
      // 日本語
      // 失敗した試行は終了状態ではない。コマンドの所有権を保持したまま、TaskStop やシャットダウン処理が
      // 再試行できるようにする。ただし既に終了した PID を復活させる（状態を戻す）ことはしない。
      if (!this.#isExited) {
        this.#status = previousStatus;
        this.#killedForTimeout = false;
        this.#killedForOutputLimit = false;
      }
      this.#terminationError = error;
      this.#killPromise = undefined;
      runLogger.warn(
        `[ShellCommand] pid=${this.pid} termination failed: ${String(error)}`,
      );
      throw error;
    });
    return this.#killPromise;
  }

  cleanup(): void {
    this.#clearTimeout();
    this.#clearSizeWatchdog();
    this.#stdoutWrapper.cleanup();
    this.#stderrWrapper.cleanup();
    this.taskOutput?.clear();
    this.#abortSignal.removeEventListener('abort', this.#boundAbortHandler);
  }

  // 【補足】タイムアウト時のコールバックを登録する。コールバックには「バックグラウンド化する関数」が渡され、
  // 呼び出し側（Shell.ts 等）が自動バックグラウンド化するかどうかを決められる。
  onTimeout = (
    callback: (backgroundFn: (taskId: string) => boolean) => void,
  ) => {
    this.#onTimeoutCallback = callback;
  };

  // 【補足】タイムアウト時の処理:
  // - 自動バックグラウンド化が有効でフォアグラウンド実行中なら、コールバックに判断を委ねる（停止しない）
  // - それ以外は停止させる（バックグラウンド中のタイムアウトなら、失敗時に再試行する）
  #handleTimeout(): void {
    const backgrounded = this.#status === 'backgrounded';
    if (this.#killPromise || (!backgrounded && this.#status !== 'running')) {
      return;
    }

    runLogger.warn(
      `[ShellCommand] pid=${this.pid} timed out after ${this.#timeout}ms, backgrounded=${backgrounded}, ` +
        `autoBackground=${!backgrounded && this.#shouldAutoBackground}`,
    );

    if (!backgrounded && this.#shouldAutoBackground && this.#onTimeoutCallback) {
      this.#onTimeoutCallback((taskId: string) => this.background(taskId));
      return;
    }

    this.#stopAtTimeout(backgrounded);
  }

  // 【補足】タイムアウトによる停止。失敗した場合、バックグラウンド中かつルートプロセスが生きていれば
  // 一定時間後に 1 回だけ再試行し、onTimeoutStopFailed で呼び出し側に停止失敗を通知する。
  #stopAtTimeout(retryIfRunning: boolean): void {
    this.#timeoutAttempted = true;
    this.#killedForTimeout = true;
    void this.#startKill(false).catch(() => {
      if (!retryIfRunning || this.#hasLeaderExited()) return;

      this.#timeoutId = setTimeout(() => {
        if (
          this.#status === 'backgrounded' &&
          !this.#killPromise &&
          !this.#hasLeaderExited()
        ) {
          this.#stopAtTimeout(false);
        }
      }, BACKGROUND_TIMEOUT_RETRY_DELAY_MS);
      this.#timeoutId.unref();

      try {
        this.#onBackgroundTimeoutStopFailed?.(this.#timeout);
      } catch (error) {
        runLogger.warn(
          `[ShellCommand] pid=${this.pid} timeout notification failed: ${String(error)}`,
        );
      }
    });
  }

  // 【補足】ルートプロセス（リーダー）が終了済みかどうか。exit イベント前でも exitCode/signalCode で判定する。
  #hasLeaderExited(): boolean {
    return (
      this.#isExited ||
      this.#childProcess.exitCode != null ||
      this.#childProcess.signalCode != null
    );
  }

  // 【補足】実際のプロセス停止処理:
  // 1. 独自の terminate が渡されていればそれに任せる。
  // 2. そうでなければ killProcessGroup でプロセスグループ全体（子孫も含む）を停止する（escalate: SIGTERM → SIGKILL のように段階的に強める【推測】）。
  // 3. Windows は 2 回まで試行する。2 回目の前に待機するが、その間にルートが終了したら再試行しない。
  async #doKill(): Promise<void> {
    if (this.terminate) {
      await this.terminate();
      return;
    }
    const pid = this.#childProcess.pid;
    if (pid === undefined) {
      return;
    }

    const maxAttempts = os.platform() === 'win32' ? 2 : 1;
    const rootExited = () => this.#hasLeaderExited();

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const startedAt = Date.now();
      try {
        await killProcessGroup({
          pid,
          escalate: true,
          isLeaderExited: rootExited,
        });
        runLogger.debug(
          `[ShellCommand] pid=${pid} termination succeeded, attempt=${attempt}/${maxAttempts}, elapsedMs=${Date.now() - startedAt}`,
        );
        return;
      } catch (error) {
        runLogger.warn(
          `[ShellCommand] pid=${pid} termination attempt failed, attempt=${attempt}/${maxAttempts}, elapsedMs=${Date.now() - startedAt}, error=${String(error)}`,
        );
        if (attempt === maxAttempts) throw error;
        if (!rootExited()) {
          runLogger.debug(
            `[ShellCommand] pid=${pid} retrying termination after ${WINDOWS_KILL_RETRY_DELAY_MS}ms`,
          );
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, WINDOWS_KILL_RETRY_DELAY_MS);
            timer.unref?.();
          });
        }
        // Do not send a delayed taskkill to a PID whose original child exited.
        // Root exit alone cannot prove that its descendants were reclaimed.
        //
        // 日本語
        // 元の子プロセスが終了した PID には、遅れて taskkill を送らない（PID が別プロセスに再利用されている恐れがある）。
        // ルートが終了しただけでは、その子孫が回収されたことは証明できない（→ エラーとして扱う）。
        if (rootExited()) {
          runLogger.warn(
            `[ShellCommand] pid=${pid} termination retry skipped: original child exited; descendant cleanup is unconfirmed`,
          );
          throw error;
        }
      }
    }
  }

  #clearTimeout(): void {
    if (this.#timeoutId !== undefined) {
      clearTimeout(this.#timeoutId);
      this.#timeoutId = undefined;
    }
  }

  #clearSizeWatchdog(): void {
    if (this.#sizeWatchdogId !== undefined) {
      clearInterval(this.#sizeWatchdogId);
      this.#sizeWatchdogId = undefined;
    }
  }

  // 【補足】ファイルモードの出力ファイルサイズを 5 秒ごとに監視する（既に監視中なら何もしない）。
  // ファイルモードでは JavaScript を経由しないため、上限超過をこの定期チェックでしか検出できない。
  #startSizeWatchdog(): void {
    if (!this.taskOutput?.stdoutToFile || this.#sizeWatchdogId !== undefined) {
      return;
    }
    this.#sizeWatchdogId = setInterval(() => {
      void this.#checkFileSize();
    }, 5000);
    this.#sizeWatchdogId.unref();
  }

  // 【補足】出力ファイルが MAX_TASK_OUTPUT_BYTES を超えていたら、ディスクを埋め尽くさないようプロセスを停止する。
  async #checkFileSize(): Promise<void> {
    if (!this.taskOutput?.stdoutToFile) {
      return;
    }
    try {
      const stats = await fsStat(this.taskOutput.path);
      if (
        stats.size > MAX_TASK_OUTPUT_BYTES &&
        (this.#status === 'running' || this.#status === 'backgrounded') &&
        !this.#isExited
      ) {
        this.#outputLimitAttempted = true;
        this.#killedForOutputLimit = true;
        this.#clearSizeWatchdog();
        runLogger.warn(
          `[ShellCommand] pid=${this.pid} output file exceeded ${MAX_TASK_OUTPUT_BYTES} bytes ` +
            `(${stats.size}), terminating process group`,
        );
        void this.kill().catch(() => {});
      }
    } catch {
      // File may not exist yet
      // （日本語）ファイルがまだ存在しない可能性がある
    }
  }

  // 【補足】プロセス終了（exit イベント、または起動エラー）時の処理。1 回だけ実行される。
  // 1. 実行時間を記録し、状態を completed にしてタイマー類を解除する。
  // 2. 終了コードを決める（シグナル終了なら 128 + シグナル番号。シェルの慣習と同じ。起動エラーなら 1）。
  // 3. タイムアウト・出力上限・起動エラーの説明を stderr の先頭に付ける（LLM やユーザーが原因を把握できるように）。
  // 4. ExecResult を組み立てる。停止処理が進行中ならその完了を待ってから result を確定し、
  //    停止に失敗していれば ShellTerminationError で reject する。
  #handleExit(
    code: number | null,
    signal: NodeJS.Signals | null,
    error?: Error,
  ): void {
    if (this.#isExited) return;
    this.#isExited = true;
    const processTiming: ProcessExecutionTiming = {
      startedAt: this.#startedAt,
      endedAt: Date.now(),
      durationMs: Math.max(
        0,
        Math.round(performance.now() - this.#startedMonotonic),
      ),
    };

    if (this.#status === 'running' || this.#status === 'backgrounded') {
      this.#status = 'completed';
    }

    this.#clearTimeout();
    this.#clearSizeWatchdog();
    this.#abortSignal.removeEventListener('abort', this.#boundAbortHandler);

    const signalNumber = signal ? osConstants.signals[signal] : undefined;
    let exitCode = code ?? (signalNumber ? 128 + signalNumber : 1);
    if (error) {
      exitCode = 1;
    }

    runLogger.debug(
      `[ShellCommand] pid=${this.pid} exited: code=${exitCode}, signal=${signal ?? 'none'}, ` +
        `timedOut=${this.#killedForTimeout}, status=${this.#status}` +
        (error ? `, error=${error.message}` : ''),
    );

    let stderr = this.#stderrWrapper.getOutput();
    if (this.#killedForTimeout) {
      stderr =
        `Command timed out after ${Math.round(this.#timeout / 1000)}s and was terminated.\n` +
        stderr;
    }
    if (this.#killedForOutputLimit) {
      stderr =
        `Command killed: output file exceeded ${MAX_TASK_OUTPUT_BYTES_DISPLAY}.\n` +
        stderr;
    }
    if (error) {
      stderr = `Process error: ${error.message}\n` + stderr;
    }

    const result: ExecResult = {
      processTiming,
      stdout: this.#stdoutWrapper.getOutput(),
      stderr,
      code: exitCode,
      ...(this.shellType === 'powershell' && error && this.pid === undefined
        ? {
            preSpawnError: error.message,
            preSpawnErrorCode: (error as NodeJS.ErrnoException).code,
          }
        : {}),
      ...(signalNumber ? { signal: signalNumber } : {}),
      interrupted: this.#status === 'killed' || this.#abortSignal.aborted,
      timedOut: this.#killedForTimeout,
      ...(this.#killedForTimeout ? { timeoutMs: this.#timeout } : {}),
      outputLimitExceeded: this.#killedForOutputLimit,
      backgroundTaskId: this.#backgroundTaskId,
      outputFilePath: this.taskOutput?.stdoutToFile
        ? this.taskOutput.path
        : undefined,
    };

    // A root exit can precede termination of its descendants. A cancelled tool
    // must not publish its final result (or release lifecycle ownership) until
    // the termination attempt settles. Propagate failure instead of claiming
    // that an unconfirmed process tree has completed.
    //
    // 日本語
    // ルートプロセスの終了は、その子孫の終了より先に起こり得る。キャンセルされたツールは、停止処理の
    // 試行が確定するまで最終結果を公開（およびライフサイクルの所有権を解放）してはならない。
    // 未確認のプロセスツリーを「完了した」と主張する代わりに、失敗を伝搬させる。
    const buildTerminationError = (cause: unknown): ShellTerminationError => {
      const message = cause instanceof Error ? cause.message : String(cause);
      return new ShellTerminationError(message, cause, {
        ...result,
        interrupted: result.interrupted || this.#killRequested,
        timedOut: result.timedOut === true || this.#timeoutAttempted,
        ...(this.#timeoutAttempted ? { timeoutMs: this.#timeout } : {}),
        outputLimitExceeded:
          result.outputLimitExceeded === true || this.#outputLimitAttempted,
      });
    };

    if (this.#killPromise) {
      void this.#killPromise.then(
        () => this.#resultResolve(result),
        (error: unknown) =>
          this.#resultReject(buildTerminationError(error)),
      );
    } else if (this.#terminationError !== undefined) {
      this.#resultReject(buildTerminationError(this.#terminationError));
    } else {
      this.#resultResolve(result);
    }
  }
}

/**
 * Wraps a spawned child process into a ShellCommand with lifecycle management.
 *
 * 日本語
 * 起動済みの子プロセスを、ライフサイクル管理付きの ShellCommand で包む。
 * 【補足】utils/Shell.ts から、spawn 直後に呼ばれる。
 *
 * @param childProcess - The spawned child process. （起動済みの子プロセス）
 * @param abortSignal - Signal to abort the command. （コマンドを中断するためのシグナル）
 * @param timeout - Timeout in milliseconds (0 = no timeout). （タイムアウト（ミリ秒）。0 ならタイムアウトなし）
 * @param shouldAutoBackground - Whether to auto-background on timeout instead of killing. （タイムアウト時に停止させず自動でバックグラウンド化するか）
 */
export function wrapSpawn(
  childProcess: ChildProcess,
  abortSignal: AbortSignal,
  timeout: number,
  shouldAutoBackground?: boolean,
  taskOutput?: TaskOutput,
  shellType: ShellType = 'bash',
  terminate?: () => Promise<void>,
): ShellCommand {
  return new ShellCommandImpl(
    childProcess,
    abortSignal,
    timeout,
    shouldAutoBackground,
    taskOutput,
    shellType,
    terminate,
  );
}

/**
 * Creates a ShellCommand that represents an already-aborted command.
 *
 * 日本語
 * 既に中断されたコマンドを表す ShellCommand を作る。
 * 【補足】実際のプロセスは起動しない（起動前に中断された場合などに Shell.ts から使う）。
 * 既定の終了コード 145 は、中断を示す値として使われている【推測】。
 */
export function createAbortedCommand(
  backgroundTaskId?: string,
  opts?: { stderr?: string; code?: number },
): ShellCommand {
  const result: ExecResult = {
    stdout: '',
    stderr: opts?.stderr ?? '',
    code: opts?.code ?? 145,
    interrupted: true,
    backgroundTaskId,
  };

  return {
    pid: undefined,
    background: () => false,
    result: Promise.resolve(result),
    kill: async () => {},
    status: 'completed' as const,
    cleanup: () => {},
    taskOutput: undefined,
  };
}

/**
 * Creates a ShellCommand that represents a pre-spawn failure.
 *
 * 日本語
 * 起動前（pre-spawn）の失敗を表す ShellCommand を作る。
 * 【補足】シェルが見つからない等でプロセスを起動できなかったとき、Shell.ts から使う。
 */
export function createFailedCommand(preSpawnError: string): ShellCommand {
  const result: ExecResult = {
    stdout: '',
    stderr: '',
    code: 1,
    interrupted: false,
    preSpawnError,
  };

  return {
    pid: undefined,
    background: () => false,
    result: Promise.resolve(result),
    kill: async () => {},
    status: 'completed' as const,
    cleanup: () => {},
    taskOutput: undefined,
  };
}
