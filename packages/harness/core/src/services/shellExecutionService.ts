/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import stripAnsi from 'strip-ansi';
import {
  emitShellBackgrounded,
  emitShellFailed,
  emitShellFinished,
  emitShellKillRequested,
  emitShellStarted,
} from '../utils/diagnosticInterceptors.js';
import { tailFile } from '../utils/fsOperations.js';
import { runLogger } from '../utils/runLogger.js';
import { exec as shellExec, type ExecOptions } from '../utils/Shell.js';
import {
  DEFAULT_SHELL_TYPE,
  type ShellSessionContext,
  type ShellType,
} from '../utils/shell/shellProvider.js';
import {
  ShellTerminationError,
  type ExecResult,
  type ShellCommand,
} from '../utils/ShellCommand.js';
import { PROGRESS_TAIL_BYTES, TaskOutput } from '../utils/task/TaskOutput.js';
import { isBinary, truncateString } from '../utils/textUtils.js';
import type { EnvironmentSanitizationConfig } from './environmentSanitization.js';
import {
  ExecutionLifecycleService,
  type BackgroundReason,
  type CompletionBehavior,
  type ExecutionHandle,
  type ExecutionOutputEvent,
  type ExecutionResult,
} from './executionLifecycleService.js';
import {
  buildShellSpawnTransform,
  type ShellSpawnPreparationConfig,
} from './shellSpawnPreparation.js';
import { startStallWatchdog } from './stallDetection.js';

// 【補足】このファイルの役割: シェルコマンド（Bash / PowerShell 等）を子プロセスとして実行し、
// 出力のストリーミング、終了結果の組み立て、バックグラウンド化、強制終了を一元管理するサービス。
// - 主な呼び出し元: packages/harness/core/src/tools/shell.ts（モデルの Bash ツール）、
//   tools/powerShell.ts、tools/monitor.ts、tools/user-shell-command-runner.ts（ユーザーの ! コマンド）、
//   packages/core/src/sandbox/*（サンドボックス実行）など。
// - 実際のプロセス起動・CWD 追跡は utils/Shell.js の exec()、実行中タスクの登録・完了通知・
//   バックグラウンド管理は executionLifecycleService.ts に委譲し、本クラスはその橋渡しを担う。
// - 全メソッドが static。Java の static ユーティリティクラスに近く、PID をキーにした Map で
//   実行中コマンドの状態をプロセス全体で共有している。

// 【補足】子プロセスに「この CLI から起動された」ことを知らせる環境変数名とその値。
// `export { A as B } from '...'` は別モジュールの export を名前を変えて再公開する ESM 構文。
export { BRAND_CLI_IDENTIFICATION_ENV_VAR as CLI_IDENTIFICATION_ENV_VAR } from '../config/brand.js';
export const CLI_IDENTIFICATION_ENV_VAR_VALUE = '1';

// We want to allow shell outputs that are close to the context window in size.
// 300,000 lines is roughly equivalent to a large context window, ensuring
// we capture significant output from long-running commands.
//
// 日本語
// シェル出力は、コンテキストウィンドウ（LLM が一度に読める量）に近いサイズまで許容したい。
// 30 万行はおおよそ大きなコンテキストウィンドウに相当し、長時間実行されるコマンドの
// 重要な出力を取りこぼさないようにする。
export const SCROLLBACK_LIMIT = 300000;

/** A structured result from a shell command execution. （シェルコマンド実行の構造化された結果） */
export type ShellExecutionResult = ExecutionResult;

/** A handle for an ongoing shell execution. （実行中のシェルコマンドを操作するためのハンドル） */
// 【補足】ハンドルは { pid, result } を持つ。result は完了時に解決される Promise
// （Java の CompletableFuture に相当）で、呼び出し側はこれを await して結果を受け取る。
export type ShellExecutionHandle = ExecutionHandle;

// 【補足】execute() に渡す実行設定。多くは省略可能で、ツールごとに必要なものだけを指定する。
export interface ShellExecutionConfig {
  /** Exact line counts are opt-in and only used for foreground Bash output. （正確な行数カウントはオプトインで、フォアグラウンドの Bash 出力にのみ使う） */
  exactOutputLineCount?: boolean;
  shellType?: ShellType;
  pager?: string;
  // 【補足】子プロセスに渡す環境変数から秘密情報などを取り除く設定（environmentSanitization.ts）。
  sanitizationConfig: EnvironmentSanitizationConfig;
  // Used for testing
  // テスト用
  disableDynamicLineTrimming?: boolean;
  // 【補足】ラップ前の元コマンド文字列。バックグラウンド履歴やログの表示用。
  originalCommand?: string;
  sessionId?: string;
  turnId?: string;
  toolCallId?: string;
  /** Absolute timeout in ms passed from model's timeout parameter. （モデルが timeout パラメータで指定した絶対タイムアウト（ミリ秒）） */
  absoluteTimeout?: number;
  /** Time limit in ms starting when the command moves to the background. （コマンドがバックグラウンドへ移った時点から数える制限時間（ミリ秒）） */
  backgroundTimeout?: number;
  /** Keep internal or programmatic commands bound to their foreground caller. （内部・プログラム的なコマンドをフォアグラウンドの呼び出し元に縛ったままにする＝バックグラウンド化させない） */
  foregroundOnly?: boolean;
  /** Move the command to the background instead of killing it when the absolute timeout expires. （絶対タイムアウト到達時に kill せずバックグラウンドへ移す） */
  autoBackgroundOnTimeout?: boolean;
  /** Register the command as background work before returning its execution handle. （実行ハンドルを返す前に、最初からバックグラウンド作業として登録する） */
  startInBackground?: {
    reason: BackgroundReason;
    disableStallWatchdog?: boolean;
  };
  /** Prevent CWD updates after command execution. Set to true for subagent shell commands. （コマンド実行後のカレントディレクトリ（CWD）更新を防ぐ。サブエージェントのシェルコマンドでは true にする） */
  preventCwdChanges?: boolean;
  /** Controls background completion notification behavior for this execution. （この実行がバックグラウンドで完了したときの通知方法を制御する） */
  completionBehavior?: CompletionBehavior;
  /** Model metadata of the current invocation, interpreted by product tools. （現在の呼び出しのモデル情報。製品側のツールが解釈する） */
  modelDisplayName?: string;
  modelKey?: string;
  // 【補足】`ShellSpawnPreparationConfig['environmentPreparation']` はインデックスアクセス型で、
  // 別の型の特定プロパティの型をそのまま参照する（型定義の重複を避ける TypeScript の書き方）。
  environmentPreparation?: ShellSpawnPreparationConfig['environmentPreparation'];
  /** Preserve stdout and stderr as separate result fields. （stdout と stderr を結果の別フィールドとして保持する） */
  preserveStdoutAndStderr?: boolean;
  /** Stable task ID exposed to tools and SDK consumers. （ツールや SDK 利用者に公開される安定したタスク ID） */
  taskId?: string;
  ownerAgentId?: string;
  taskKind?: 'bash' | 'monitor';
  taskDescription?: string;
  toolUseId?: string;
  /** Per-turn identity snapshot inherited by background task notifications. （バックグラウンドタスクの通知に引き継がれる、ターン単位の識別情報のスナップショット） */
  customContext?: Readonly<Record<string, string>>;
  /** Monitor uses pipe mode so stdout can be decoded as events. （Monitor ツールは stdout をイベントとして解釈できるようパイプモードを使う） */
  // 【補足】true（既定）なら出力を一時ファイルに書き出す「ファイルモード」、false ならパイプで直接読む。
  stdoutToFile?: boolean;
  persistOutputToFile?: boolean;
  onStdout?: (chunk: string) => void;
  /**
   * Session-owned shell inputs, normally the Config that produced this bag via
   * `Config.getShellExecutionConfig()`. Forwarded verbatim to Shell.exec so the
   * shared per-shell-type provider reads the calling session's values.
   *
   * 日本語
   * セッションが所有するシェル入力。通常は `Config.getShellExecutionConfig()` でこの設定一式を
   * 作った Config そのもの。Shell.exec にそのまま渡され、シェル種別ごとに共有されるプロバイダーが
   * 呼び出し元セッションの値を読めるようにする。
   */
  sessionContext?: ShellSessionContext;
}

/**
 * Describes a structured event emitted during shell command execution.
 *
 * 日本語
 * シェルコマンド実行中に発行される構造化イベント（出力データ 'data' や終了 'exit' など）。
 */
export type ShellOutputEvent = ExecutionOutputEvent;

// 【補足】バックグラウンドに移したプロセスの履歴 1 件分。/bashes 等の一覧表示や出力ファイル参照に使う。
export type BackgroundProcessRecord = {
  command: string;
  status: 'running' | 'exited';
  exitCode?: number | null;
  signal?: number | null;
  outputPath?: string;
  startTime: number;
  endTime?: number;
};

// 【補足】実行中コマンド 1 件の内部管理情報。detach はバックグラウンドへ切り離す関数で、
// 成功（または既にバックグラウンド）なら true を返す。
interface ActiveShellCommand {
  command: ShellCommand;
  detach: (taskId?: string) => boolean;
}

/**
 * A centralized service for executing shell commands with robust process
 * management, cross-platform compatibility, and streaming output capabilities.
 *
 * Phase 5: Internally delegates to Shell.exec() for command assembly,
 * process lifecycle, and CWD tracking. Retains responsibility for:
 * - Environment sanitization (via transformSpawn)
 * - Binary output detection
 * - ExecutionLifecycleService bridging
 * - Background process logging and history
 *
 * 日本語
 * 堅牢なプロセス管理、クロスプラットフォーム対応、出力のストリーミングを備えた、
 * シェルコマンド実行の集中管理サービス。
 *
 * フェーズ 5: コマンドの組み立て、プロセスのライフサイクル、CWD 追跡は内部で Shell.exec() に
 * 委譲する。本クラスに残っている責務は次のとおり:
 * - 環境変数のサニタイズ（transformSpawn 経由）
 * - バイナリ出力の検出
 * - ExecutionLifecycleService との橋渡し
 * - バックグラウンドプロセスのログと履歴
 */
export class ShellExecutionService {
  // 【補足】セッション ID → (PID → 履歴レコード) の 2 段 Map。セッションごとに最大 100 件保持。
  private static backgroundProcessHistory = new Map<
    string, // sessionId （キーはセッション ID）
    Map<number, BackgroundProcessRecord>
  >();
  /** Tracks the ShellCommand for each active execution by PID. （実行中の各コマンドの ShellCommand を PID ごとに追跡する） */
  private static activeCommands = new Map<number, ActiveShellCommand>();
  /** Tracks the accumulated output getter for each execution (closure over local state). （各実行の累積出力を返す getter を追跡する。getter は executeImpl のローカル変数を捕捉したクロージャ） */
  private static activeOutputGetters = new Map<number, () => string>();
  /** Tracks stall watchdog cancel functions by PID. （停滞監視（stall watchdog）の停止関数を PID ごとに追跡する） */
  private static stallWatchdogCancels = new Map<number, () => void>();

  // 【補足】バックグラウンドコマンド完了時に、会話へ差し込む短い完了メッセージを作る。
  private static formatShellBackgroundCompletion(
    _output: string,
    error?: Error,
  ): string {
    const status = error ? `with error: ${error.message}` : 'successfully';
    return `[Background command completed ${status}]`;
  }

  /** Returns the output file path for a background process by PID. （PID からバックグラウンドプロセスの出力ファイルパスを返す） */
  static getOutputFilePath(pid: number): string | undefined {
    const cmd = this.activeCommands.get(pid)?.command;
    if (cmd?.taskOutput) {
      return cmd.taskOutput.path;
    }
    // Fallback to stored outputPath in history
    // 実行中でなければ、履歴に保存された outputPath にフォールバックする
    // 【補足】static メソッド内の `this` はクラス自身（ShellExecutionService）を指す。
    for (const history of this.backgroundProcessHistory.values()) {
      const record = history.get(pid);
      if (record?.outputPath) {
        return record.outputPath;
      }
    }
    return undefined;
  }

  /**
   * Executes a shell command using Shell.exec(), capturing all output and
   * lifecycle events. Uses file mode (stdoutToFile) with onProgress callback
   * for output streaming.
   *
   * 日本語
   * Shell.exec() でシェルコマンドを実行し、すべての出力とライフサイクルイベントを捕捉する。
   * 出力のストリーミングには、ファイルモード（stdoutToFile）と onProgress コールバックを使う。
   *
   * 【補足】引数:
   * - commandToExecute: 実行するコマンド文字列
   * - cwd: 作業ディレクトリ
   * - onOutputEvent: 出力・終了イベントを受け取るコールバック（UI のライブ表示などに使う）
   * - abortSignal: ユーザーのキャンセル（Esc 等）でコマンドを中断するための AbortSignal
   * - shellExecutionConfig: 上記 ShellExecutionConfig
   * 戻り値はプロセス完了を待たずに返るハンドル。結果は handle.result を await して得る。
   */
  static async execute(
    commandToExecute: string,
    cwd: string,
    onOutputEvent: (event: ShellOutputEvent) => void,
    abortSignal: AbortSignal,
    shellExecutionConfig: ShellExecutionConfig,
  ): Promise<ShellExecutionHandle> {
    return this.executeImpl(
      commandToExecute,
      cwd,
      onOutputEvent,
      abortSignal,
      shellExecutionConfig,
    );
  }

  // 【補足】execute() の本体。全体の流れ:
  //  1. 診断イベント（emitShellStarted）を発行
  //  2. 進捗コールバック付きの ExecOptions を組み立て、shellExec() でプロセスを起動
  //  3. 結果 Promise に「異常終了時の救済（catch）」と「結果組み立て（then）」をつなぐ
  //  4. PID を取得したら出力ポーリング開始、activeCommands と ExecutionLifecycleService に登録
  //  5. 必要なら最初から／タイムアウト時にバックグラウンド化
  //  6. { pid, result } を返す（result はライフサイクル側の完了 Promise）
  // 起動自体が失敗した場合は catch で失敗結果を即座に解決する Promise を返す。
  private static async executeImpl(
    commandToExecute: string,
    cwd: string,
    onOutputEvent: (event: ShellOutputEvent) => void,
    abortSignal: AbortSignal,
    shellExecutionConfig: ShellExecutionConfig,
  ): Promise<ShellExecutionHandle> {
    try {
      runLogger.debug(
        `[ShellExecService] execute: command=${truncateString(commandToExecute, 120, '...')}, ` +
          `cwd=${cwd}, session=${shellExecutionConfig.sessionId ?? 'default'}`,
      );
      emitShellStarted({
        sessionId: shellExecutionConfig.sessionId,
        turnId: shellExecutionConfig.turnId,
        toolCallId: shellExecutionConfig.toolCallId,
        command: commandToExecute,
        cwd,
        shellType: shellExecutionConfig.shellType ?? DEFAULT_SHELL_TYPE,
      });

      // Output state — progress snapshots replace rather than accumulate
      // 出力状態 — 進捗スナップショットは追記ではなく置き換えで更新する
      // 【補足】下の currentPid / taskOutput は shellExec() の後で代入されるが、それより前に定義する
      // クロージャ（onProgress 等）から参照するため let で先に宣言している（eslint の prefer-const を抑止）。
      let latestOutput = '';
      let completedOutput = '';
      let completedProcessTiming: ExecResult['processTiming'];
      let latestTotalBytes = 0;
      let latestExactLines: number | undefined;
      // eslint-disable-next-line prefer-const -- assigned after shellExec(), but captured by execOptions and result handlers below
      let currentPid: number | undefined;
      // eslint-disable-next-line prefer-const -- assigned after shellExec(), but captured by closures in execOptions above
      let taskOutput: TaskOutput | undefined;
      // 【補足】正確な行数カウントを有効にする条件: オプトイン指定あり、最初からバックグラウンドでない、
      // ファイルモード、シェルが bash、タスク種別が bash のすべてを満たすとき。
      const exactLineCounting =
        shellExecutionConfig.exactOutputLineCount === true &&
        !shellExecutionConfig.startInBackground &&
        (shellExecutionConfig.stdoutToFile ??
          !shellExecutionConfig.preserveStdoutAndStderr) &&
        (shellExecutionConfig.shellType ?? DEFAULT_SHELL_TYPE) === 'bash' &&
        (shellExecutionConfig.taskKind ?? 'bash') === 'bash';

      // 【補足】起動直前に環境変数のサニタイズ等を施す変換関数（shellSpawnPreparation.ts）。
      const transformSpawn = buildShellSpawnTransform(shellExecutionConfig);

      // 【補足】Shell.exec に渡すオプション。onProgress は TaskOutput のポーリングごとに呼ばれ、
      // 最新の出力スナップショットを onOutputEvent と ExecutionLifecycleService の購読者へ配信する。
      const execOptions: ExecOptions = {
        cwd,
        sessionContext: shellExecutionConfig.sessionContext,
        preventCwdChanges: shellExecutionConfig.preventCwdChanges ?? false,
        transformSpawn,
        stdoutToFile:
          shellExecutionConfig.stdoutToFile ??
          !shellExecutionConfig.preserveStdoutAndStderr,
        persistOutputToFile: shellExecutionConfig.persistOutputToFile ?? false,
        taskId: shellExecutionConfig.taskId,
        onStdout: shellExecutionConfig.onStdout,
        timeout: shellExecutionConfig.absoluteTimeout,
        shouldAutoBackground: shellExecutionConfig.autoBackgroundOnTimeout,
        onProgress: (
          _lastLines: string,
          allLines: string,
          _totalLines: number,
          _totalBytes: number,
          _isIncomplete: boolean,
          exactTotalLines?: number,
        ) => {
          // Skip no-op updates when neither content nor file size changed.
          // Content alone is insufficient: for repetitive output (e.g.
          // `while true; do echo "test"; done`), the tail-100-lines window
          // returns the same string even as the file grows. Checking
          // totalBytes ensures we still propagate progress.
          //
          // 日本語
          // 内容もファイルサイズも変わっていない無意味な更新はスキップする。
          // 内容だけで判定するのは不十分: 繰り返し出力（例: `while true; do echo "test"; done`）では、
          // ファイルが増え続けても末尾 100 行の窓は同じ文字列を返す。totalBytes も確認することで、
          // その場合でも進捗を確実に伝える。
          if (
            allLines === latestOutput &&
            _totalBytes === latestTotalBytes &&
            exactTotalLines === latestExactLines
          )
            return;
          if (runLogger.isDebugEnabled) {
            runLogger.debug(
              `[ShellExecService] onProgress: totalLines=${_totalLines}, totalBytes=${_totalBytes}, outputLen=${allLines.length}, isIncomplete=${_isIncomplete}`,
            );
          }
          latestOutput = allLines;
          latestTotalBytes = _totalBytes;
          latestExactLines = exactTotalLines;

          const event: ShellOutputEvent = {
            type: 'data',
            chunk: allLines,
            totalLines:
              exactLineCounting && taskOutput?.exactLineCountingEnabled
                ? exactTotalLines
                : _totalLines,
            totalBytes: _totalBytes,
            isSnapshot: true,
          };
          onOutputEvent(event);
          if (currentPid) {
            ExecutionLifecycleService.emitEvent(currentPid, event);
          }
        },
      };

      // Execute via the new Shell infrastructure
      // 新しい Shell 基盤経由で実行する
      // 【補足】await で返るのはプロセス起動後の ShellCommand（完了ではない）。完了は shellCommand.result。
      const shellCommand: ShellCommand = await shellExec(
        commandToExecute,
        abortSignal,
        shellExecutionConfig.shellType ?? DEFAULT_SHELL_TYPE,
        execOptions,
      );

      taskOutput = shellCommand.taskOutput;
      // 单次结算入口：正常完成、终止失败和完成链异常都走这里，保证 cleanup
      // 与 completeWithResult 不会被遗漏；重复调用时 lifecycle 会直接跳过。
      //
      // 日本語（上の中国語コメントの訳）
      // 一回きりの決着（settle）入口: 正常完了、終了処理の失敗、完了チェーン内の例外のすべてがここを
      // 通るので、後始末（cleanup）と completeWithResult が漏れない。重複して呼ばれても
      // lifecycle 側がそのままスキップする。
      // 【補足】後始末の内容: 停滞監視の停止、出力ポーリング停止、各 Map からの削除、
      // shellCommand.cleanup()。後始末が失敗しても finally で必ず完了を通知する。
      const settleShellExecution = (
        resultPayload: ShellExecutionResult,
      ): void => {
        if (!currentPid) {
          return;
        }
        try {
          ShellExecutionService.stallWatchdogCancels.get(currentPid)?.();
          ShellExecutionService.stallWatchdogCancels.delete(currentPid);
          if (shellCommand.taskOutput) {
            TaskOutput.stopPolling(shellCommand.taskOutput.taskId);
          }
          ShellExecutionService.activeCommands.delete(currentPid);
          ShellExecutionService.activeOutputGetters.delete(currentPid);
          shellCommand.cleanup();
        } catch (cleanupError) {
          runLogger.warn(
            `[ShellExecService] pid=${currentPid} cleanup failed after execution: ${String(cleanupError)}`,
          );
        } finally {
          ExecutionLifecycleService.completeWithResult(
            currentPid,
            resultPayload,
          );
        }
      };

      // ShellCommand 在进程树终止失败时会 reject result（例如超时 kill 与
      // 进程自然退出竞争，taskkill 因 leader 已退出而失败）。这里必须转换
      // 成失败结果：否则下面的完成链不会执行，lifecycle 永远不会结算，
      // 工具调用会永久挂起，只能靠中断会话恢复。
      //
      // 日本語（上の中国語コメントの訳）
      // ShellCommand はプロセスツリーの終了に失敗すると result を reject する（例: タイムアウトによる
      // kill とプロセスの自然終了が競合し、リーダープロセスが既に終了していて taskkill が失敗する）。
      // ここでは必ず失敗結果に変換しなければならない。さもないと下の完了チェーンが実行されず、
      // lifecycle が永久に決着せず、ツール呼び出しが永久にハングし、セッションを中断するしか
      // 復旧手段がなくなる。
      // 【補足】catch 内では、取得できる範囲で stdout/stderr を集め、stderr の末尾に
      // 「プロセスツリーの終了に失敗した」旨の通知を足して、終了コード 1 の ExecResult を作る。
      const commandResult = shellCommand.result.catch(
        async (error: unknown): Promise<ExecResult> => {
          const terminationError =
            error instanceof Error ? error : new Error(String(error));
          const terminationResult =
            error instanceof ShellTerminationError ? error.result : undefined;
          let stdout = terminationResult?.stdout ?? latestOutput;
          let stderr = terminationResult?.stderr ?? '';
          if (
            !terminationResult &&
            shellExecutionConfig.preserveStdoutAndStderr === true
          ) {
            try {
              await shellCommand.taskOutput?.flush();
              stdout =
                (await shellCommand.taskOutput?.getStdout()) || latestOutput;
              stderr = shellCommand.taskOutput?.getStderr() ?? '';
            } catch {
              stdout = latestOutput;
              stderr = '';
            }
          }
          const terminationNotice =
            `Process tree termination failed; the command result could not be confirmed.\n` +
            terminationError.message;
          stderr = stderr
            ? `${stderr}\n${terminationNotice}`
            : terminationNotice;
          runLogger.warn(
            `[ShellExecService] pid=${shellCommand.pid} shell result rejected before completion: ${terminationError.message}`,
          );
          return {
            ...terminationResult,
            stdout,
            stderr,
            code: terminationResult?.code ?? 1,
            interrupted: terminationResult?.interrupted ?? false,
            timedOut: terminationResult?.timedOut,
            timeoutMs: terminationResult?.timeoutMs,
            outputLimitExceeded: terminationResult?.outputLimitExceeded,
            terminationError: terminationError.message,
          };
        },
      );

      // 【補足】完了チェーン本体: ExecResult（低レベルの実行結果）を ShellExecutionResult
      // （ツールに返す形）へ変換し、診断イベント・exit イベント・履歴更新を行い、最後に settle する。
      const resultPromise = commandResult.then(
        async (execResult: ExecResult): Promise<ShellExecutionResult> => {
          completedProcessTiming = execResult.processTiming;
          const preserveStreams =
            shellExecutionConfig.preserveStdoutAndStderr === true;
          let stdout = '';
          let stderr = '';

          // Read final output from TaskOutput in file mode. Stream-preserving
          // callers use pipe mode so stdout/stderr remain independently
          // available without changing the existing Bash result contract.
          //
          // 日本語
          // ファイルモードでは TaskOutput から最終出力を読む。ストリームを分けて保持したい呼び出し元は
          // パイプモードを使うので、既存の Bash 結果の仕様（契約）を変えずに stdout と stderr を
          // それぞれ独立して取得できる。
          let finalOutput: string;
          if (preserveStreams) {
            stdout = stripAnsi(execResult.stdout).trimEnd();
            stderr = stripAnsi(execResult.stderr).trimEnd();
            finalOutput = [stdout, stderr].filter(Boolean).join('\n');
          } else {
            try {
              await shellCommand.taskOutput?.flush();
              finalOutput = await shellCommand.taskOutput!.getStdout();
            } catch {
              finalOutput = latestOutput;
            }
          }

          // Clean up foreground .output files: delete small ones (already in
          // memory), pass large ones to shell.ts for persistence.
          //
          // 日本語
          // フォアグラウンド実行の .output ファイルを片付ける: 小さいもの（すでにメモリ上にある）は削除し、
          // 大きいものは永続化のため shell.ts に渡す（結果の outputFilePath に載せる）。
          const isForegroundFileOutput =
            shellCommand.taskOutput?.stdoutToFile &&
            !execResult.backgroundTaskId;
          const hasSpilledPipeOutput =
            preserveStreams &&
            shellCommand.taskOutput?.isOverflowed === true &&
            !execResult.backgroundTaskId;
          let hasLargeOutputFile = false;
          if (isForegroundFileOutput) {
            if (shellCommand.taskOutput!.outputFileRedundant) {
              void shellCommand.taskOutput!.deleteOutputFile();
            } else {
              hasLargeOutputFile = true;
            }
          }

          const outputIsBinary = isBinary(Buffer.from(finalOutput));
          // Binary detection is diagnostic only: mixed output can contain useful text.
          // バイナリ判定は診断用のみ: 混在した出力にも有用なテキストが含まれうるので、出力自体は捨てない。
          // 【補足】正規表現は先頭の空行（空白だけの行を含む）をまとめて取り除く。
          const output = finalOutput.replace(/^(?:[^\S\n]*\n)+/, '').trimEnd();
          // 完成链后续步骤若抛错，兜底结算仍能带回已经读取到的输出。
          // （訳）完了チェーンの後続ステップで例外が出ても、フォールバックの決着処理が
          // 既に読み取った出力を返せるようにしておく。
          completedOutput = output;

          // Exit codes are ordinary numeric process results and cannot prove
          // that a signal occurred (`exit 137` is valid). Only propagate the
          // signal captured from the child process exit event.
          //
          // 日本語
          // 終了コードはただの数値の結果であり、シグナルが発生した証拠にはならない（`exit 137` は
          // 正当なコマンド）。子プロセスの exit イベントで実際に捕捉したシグナルだけを伝える。
          const exitSignal = execResult.signal ?? null;

          // 【補足】error の決定: 起動前エラー（preSpawnError）→ 通常の Error、
          // 終了処理エラー（terminationError）→ ShellTerminationError、どちらも無ければ null。
          // `...(cond ? {...} : {})` は条件付きでプロパティを足す TypeScript/JS の定番イディオム。
          const resultPayload: ShellExecutionResult = {
            processTiming: execResult.processTiming,
            rawOutput: Buffer.from(''),
            output,
            ...(preserveStreams ? { stdout, stderr } : {}),
            exitCode: execResult.code,
            signal: exitSignal,
            error: execResult.preSpawnError
              ? Object.assign(new Error(execResult.preSpawnError), {
                  ...(shellExecutionConfig.shellType === 'powershell'
                    ? { code: execResult.preSpawnErrorCode }
                    : {}),
                })
              : execResult.terminationError
                ? new ShellTerminationError(
                    execResult.terminationError,
                    undefined,
                    execResult,
                  )
                : null,
            aborted: execResult.interrupted || abortSignal.aborted,
            timedOut: execResult.timedOut,
            timeoutMs: execResult.timeoutMs,
            outputLimitExceeded: execResult.outputLimitExceeded,
            pid: currentPid,
            executionMethod: 'child_process',
            ...(hasLargeOutputFile || hasSpilledPipeOutput
              ? {
                  outputFilePath: shellCommand.taskOutput!.path,
                  outputFileSize: hasSpilledPipeOutput
                    ? shellCommand.taskOutput!.totalBytes
                    : shellCommand.taskOutput!.outputFileSize,
                }
              : {}),
          };

          runLogger.debug(
            `[ShellExecService] pid=${currentPid} completed: exitCode=${execResult.code}, ` +
              `signal=${exitSignal ?? 'none'}, aborted=${resultPayload.aborted}, ` +
              `binary=${outputIsBinary}, outputLen=${output.length}`,
          );
          try {
            emitShellFinished({
              sessionId: shellExecutionConfig.sessionId,
              turnId: shellExecutionConfig.turnId,
              toolCallId: shellExecutionConfig.toolCallId,
              pid: currentPid,
              exitCode: execResult.code,
              signal: exitSignal ?? undefined,
              aborted: resultPayload.aborted,
              binaryOutput: outputIsBinary,
              outputLength: output.length,
              outputPath: shellCommand.taskOutput?.path,
              error: resultPayload.error?.message,
            });
          } catch (diagnosticError) {
            runLogger.warn(
              `[ShellExecService] pid=${currentPid} emitShellFinished failed: ${String(diagnosticError)}`,
            );
          }

          // Emit exit event. A listener failure must not rewrite the command
          // result; lifecycle settlement still publishes its own exit event.
          //
          // 日本語
          // exit イベントを発行する。リスナー側の失敗でコマンド結果を書き換えてはならない。
          // lifecycle の決着処理は別途、独自の exit イベントを発行する。
          const exitEvent: ShellOutputEvent = {
            type: 'exit',
            exitCode: execResult.code,
            signal: exitSignal,
          };
          try {
            onOutputEvent(exitEvent);
          } catch (callbackError) {
            runLogger.warn(
              `[ShellExecService] pid=${currentPid} onOutputEvent failed: ${String(callbackError)}`,
            );
          }

          // Update background process history
          // バックグラウンドプロセス履歴を「終了済み」に更新する
          const sessionId = shellExecutionConfig.sessionId ?? 'default';
          if (currentPid) {
            const history =
              ShellExecutionService.backgroundProcessHistory.get(sessionId);
            const historyItem = history?.get(currentPid);
            if (historyItem) {
              historyItem.status = 'exited';
              historyItem.exitCode = execResult.code ?? undefined;
              historyItem.signal = exitSignal ?? undefined;
              historyItem.endTime = Date.now();
            }
          }

          settleShellExecution(resultPayload);
          return resultPayload;
        },
      );

      // 完成链自身抛错时也必须结算，否则同样会把工具调用永久挂起。
      // （訳）完了チェーン自体が例外を投げた場合も必ず決着させる。さもないと同様にツール呼び出しが
      // 永久にハングする。
      // 【補足】`void` は「Promise を意図的に待たない」ことを示す（未処理 Promise の lint 警告を抑える）。
      void resultPromise.catch((error: unknown) => {
        const completionError =
          error instanceof Error ? error : new Error(String(error));
        runLogger.error(
          `[ShellExecService] pid=${currentPid} completion failed: ${completionError.message}`,
        );
        settleShellExecution({
          processTiming: completedProcessTiming,
          rawOutput: Buffer.from(''),
          output: completedOutput || latestOutput,
          exitCode: 1,
          signal: null,
          error: completionError,
          aborted: abortSignal.aborted,
          pid: currentPid,
          executionMethod: 'child_process',
        });
      });

      // Extract PID from ShellCommand for lifecycle registration
      // lifecycle への登録用に ShellCommand から PID を取り出す
      currentPid = shellCommand.pid;

      // Start TaskOutput polling so onProgress fires for foreground commands too.
      // Without this, file-mode stdout is never read back into JS during execution.
      //
      // 日本語
      // フォアグラウンドのコマンドでも onProgress が発火するよう、TaskOutput のポーリングを開始する。
      // これが無いと、ファイルモードの stdout は実行中に一度も JS 側へ読み戻されない
      // （＝完了まで UI にライブ出力が出ない）。
      if (shellCommand.taskOutput) {
        shellCommand.taskOutput.setExactLineCounting(exactLineCounting);
        TaskOutput.startPolling(shellCommand.taskOutput.taskId);
      }

      if (currentPid) {
        const pid = currentPid;
        // 【補足】プロセスをバックグラウンドへ切り離す関数。foregroundOnly なら拒否（false）、
        // 既にバックグラウンドなら true。切り離しに成功したら正確な行数カウントを止める
        // （フォアグラウンド表示専用の機能のため）。
        const detach = (taskId?: string): boolean => {
          if (shellExecutionConfig.foregroundOnly) return false;
          if (shellCommand.status === 'backgrounded') return true;
          const backgrounded = shellCommand.background(
            taskId ?? shellExecutionConfig.taskId ?? `bg-${pid}`,
            shellExecutionConfig.backgroundTimeout,
            (timeoutMs) => ExecutionLifecycleService.notifyBackgroundTimeoutStopFailed(pid, timeoutMs),
          );
          if (backgrounded) shellCommand.taskOutput?.setExactLineCounting(false);
          return backgrounded;
        };
        this.activeCommands.set(pid, { command: shellCommand, detach });
        this.activeOutputGetters.set(currentPid, () => latestOutput);

        // Register with ExecutionLifecycleService
        // ExecutionLifecycleService に登録する
        // 【補足】ここで渡すのはライフサイクル管理側が必要とするコールバック群（Java でいう
        // インターフェース実装を匿名オブジェクトで渡すイメージ）。kill・background・出力取得などを
        // lifecycle 側から呼べるようにし、バックグラウンドタスク一覧や完了通知が機能する。
        const lifecycleHandle = ExecutionLifecycleService.attachExecution(
          currentPid,
          {
            executionMethod: 'child_process',
            taskId: shellExecutionConfig.taskId,
            sessionId: shellExecutionConfig.sessionId,
            ownerAgentId: shellExecutionConfig.ownerAgentId,
            taskKind: shellExecutionConfig.taskKind ?? 'bash',
            toolUseId: shellExecutionConfig.toolUseId,
            customContext: shellExecutionConfig.customContext,
            backgroundControlType:
              shellExecutionConfig.taskKind === 'bash' &&
              !shellExecutionConfig.foregroundOnly
                ? 'local_bash'
                : undefined,
            label: shellExecutionConfig.taskDescription ?? commandToExecute,
            command: commandToExecute,
            shellType: shellExecutionConfig.shellType,
            outputPath: shellCommand.taskOutput?.path,
            getBackgroundOutput: () => {
              const getter = this.activeOutputGetters.get(currentPid);
              return getter ? getter() : latestOutput;
            },
            getSubscriptionSnapshot: () => latestOutput || undefined,
            writeInput: () => {
              // stdin is redirected to /dev/null by bashProvider
              // stdin は bashProvider によって /dev/null にリダイレクトされているので何もしない
            },
            // Legacy callers retain their foreground limits on a lifecycle-only
            // transfer. Explicit shell-service transfers still detach the process.
            //
            // 日本語
            // 旧来の呼び出し元は、lifecycle だけでの移管ではフォアグラウンドの制限を保持する。
            // shell サービスを明示的に通した移管では、引き続きプロセスを切り離す。
            // 【補足】foregroundOnly か backgroundTimeout 指定ありのときだけ detach を渡す。
            background:
              shellExecutionConfig.foregroundOnly ||
              shellExecutionConfig.backgroundTimeout !== undefined
                ? detach
                : undefined,
            kill: async () => {
              await shellCommand.kill();
              // A stop that joins a timeout must let the real result publish
              // the deadline failure before the lifecycle synthesizes a stop.
              //
              // 日本語
              // タイムアウトと同時に起きた停止要求では、lifecycle が「停止された」という合成結果を
              // 作る前に、本物の結果に「期限切れによる失敗」を発行させなければならない。
              if (shellCommand.timedOut) {
                await resultPromise.catch(() => {});
                return;
              }
              if (currentPid) {
                this.activeCommands.delete(currentPid);
              }
            },
            isActive: () =>
              shellCommand.status === 'running' ||
              shellCommand.status === 'backgrounded',
            formatInjection: (output, error) =>
              ShellExecutionService.formatShellBackgroundCompletion(
                output,
                error ?? undefined,
              ),
            completionBehavior:
              shellExecutionConfig.completionBehavior ?? 'notify',
          },
        );

        // 【補足】最初からバックグラウンド実行を指定された場合（例: run_in_background）は即座に移す。
        if (shellExecutionConfig.startInBackground) {
          ShellExecutionService.background(
            currentPid,
            shellExecutionConfig.sessionId,
            shellExecutionConfig.originalCommand ?? commandToExecute,
            shellExecutionConfig.startInBackground.reason,
            shellExecutionConfig.taskId,
            shellExecutionConfig.startInBackground.disableStallWatchdog,
          );
        }

        // 【補足】タイムアウト時に kill せずバックグラウンドへ逃がす設定なら、タイムアウトコールバックを登録。
        // `onTimeout?.(...)` は onTimeout が存在するときだけ呼ぶオプショナル呼び出し。
        if (shellExecutionConfig.autoBackgroundOnTimeout) {
          shellCommand.onTimeout?.(() => {
            if (!currentPid) {
              return;
            }
            ShellExecutionService.background(
              currentPid,
              shellExecutionConfig.sessionId,
              shellExecutionConfig.originalCommand ?? commandToExecute,
              'timeout',
              shellExecutionConfig.taskId,
            );
          });
        }

        return {
          pid: currentPid,
          result: lifecycleHandle.result,
        };
      }

      // No pid available (shouldn't happen in practice)
      // PID が取れなかった場合（実際には起きないはず）。lifecycle を通さず結果 Promise を直接返す。
      return {
        pid: undefined,
        result: resultPromise,
      };
    } catch (e) {
      // 【補足】起動段階での失敗。例外を投げ返さず、終了コード 1 の失敗結果で即解決する
      // ハンドルを返すので、呼び出し側は常に handle.result を await するだけでよい。
      const error = e as Error;
      runLogger.error(`[ShellExecService] execute failed: ${error.message}`);
      emitShellFailed({
        sessionId: shellExecutionConfig.sessionId,
        turnId: shellExecutionConfig.turnId,
        toolCallId: shellExecutionConfig.toolCallId,
        command: commandToExecute,
        cwd,
        error: error.stack || error.message,
      });
      return {
        pid: undefined,
        result: Promise.resolve({
          error,
          rawOutput: Buffer.from(''),
          output: '',
          exitCode: 1,
          signal: null,
          aborted: false,
          pid: undefined,
          executionMethod: 'none',
        }),
      };
    }
  }

  /**
   * Writes a string to the stdin of a running process.
   *
   * 日本語
   * 実行中プロセスの標準入力（stdin）に文字列を書き込む。
   * 【補足】child_process 実行では stdin が /dev/null なので実質何も起きない（上の writeInput 参照）。
   */
  static writeInput(pid: number, input: string): void {
    ExecutionLifecycleService.writeInput(pid, input);
  }

  // 【補足】指定 PID の実行がまだ生きているか（running / backgrounded）を返す。
  static isActive(pid: number): boolean {
    return ExecutionLifecycleService.isActive(pid);
  }

  /**
   * Registers a callback to be invoked when the process with the given PID exits.
   *
   * 日本語
   * 指定 PID のプロセス終了時に呼ばれるコールバックを登録する。戻り値は登録解除用の関数。
   */
  static onExit(
    pid: number,
    callback: (exitCode: number, signal?: number) => void,
  ): () => void {
    return ExecutionLifecycleService.onExit(pid, callback);
  }

  /**
   * Kills a process by its PID.
   *
   * 日本語
   * PID を指定してプロセスを強制終了する（停滞監視の停止 → lifecycle 経由の kill → 後始末）。
   */
  static async kill(pid: number): Promise<void> {
    runLogger.debug(`[ShellExecService] kill: pid=${pid}`);
    emitShellKillRequested(pid);
    // Cancel stall watchdog if running
    // 停滞監視が動いていれば止める
    this.stallWatchdogCancels.get(pid)?.();
    this.stallWatchdogCancels.delete(pid);
    const cmd = this.activeCommands.get(pid)?.command;
    await ExecutionLifecycleService.kill(pid);
    if (cmd) {
      cmd.cleanup();
    }
  }

  /**
   * Moves a running shell command to the background.
   *
   * 日本語
   * 実行中のシェルコマンドをバックグラウンドへ移す。
   * 【補足】手順:
   *  1. detach() でプロセスを切り離す（foregroundOnly 等で拒否されたら終了）
   *  2. ExecutionLifecycleService 側でもバックグラウンド扱いにする（失敗なら終了）
   *  3. セッションごとの履歴に記録（最大 100 件、超えたら最古を削除。Map は挿入順を保つので
   *     keys().next() が最古）
   *  4. 出力ポーリングを開始し、現在の出力ファイル末尾を即座に 1 回配信
   *  5. 出力ファイルがあれば停滞監視（stallDetection.ts）を開始し、対話プロンプト待ちで
   *     止まっていないかを監視する
   * 呼び出し元: 本ファイルの executeImpl()（startInBackground / タイムアウト時）、
   * tools/shell.ts など（ユーザーの Ctrl+B 等によるバックグラウンド化【推測】）。
   */
  static background(
    pid: number,
    sessionId?: string,
    command?: string,
    reason?: BackgroundReason,
    taskId?: string,
    disableStallWatchdog = false,
  ): void {
    const active = this.activeCommands.get(pid);
    if (active && !active.detach(taskId)) return;
    const backgroundInfo = ExecutionLifecycleService.background(pid, reason);
    if (!backgroundInfo) return;

    runLogger.debug(
      `[ShellExecService] background: pid=${pid}, session=${sessionId ?? 'default'}, ` +
        `command=${truncateString(command ?? 'unknown', 80, '...')}`,
    );
    emitShellBackgrounded({
      sessionId,
      pid,
      command,
    });
    const shellCmd = active?.command;
    const resolvedSessionId = sessionId || 'default';
    const resolvedCommand = command || 'unknown command';

    const MAX_BACKGROUND_PROCESS_HISTORY_SIZE = 100;
    const history =
      this.backgroundProcessHistory.get(resolvedSessionId) ??
      new Map<number, BackgroundProcessRecord>();

    if (history.size >= MAX_BACKGROUND_PROCESS_HISTORY_SIZE) {
      const oldestPid = history.keys().next().value;
      if (oldestPid !== undefined) {
        history.delete(oldestPid);
      }
    }

    // Store the output file path from the ShellCommand's TaskOutput
    // ShellCommand の TaskOutput から出力ファイルパスを取得して履歴に保存する
    const outputPath = shellCmd?.taskOutput?.path;

    history.set(pid, {
      command: resolvedCommand,
      status: 'running',
      startTime: Date.now(),
      outputPath,
    });
    this.backgroundProcessHistory.set(resolvedSessionId, history);

    // Start TaskOutput polling so onProgress fires while backgrounded.
    // This drives live output updates to UI subscribers via ExecutionLifecycleService.
    //
    // 日本語
    // バックグラウンド中も onProgress が発火するよう TaskOutput のポーリングを開始する。
    // これにより ExecutionLifecycleService 経由で UI の購読者へライブ出力が届く。
    if (shellCmd?.taskOutput) {
      TaskOutput.startPolling(shellCmd.taskOutput.taskId);
    }

    // 【補足】次のポーリングを待たず、出力ファイルの末尾を読んで即座にスナップショットを配信する。
    if (shellCmd?.taskOutput) {
      const taskOutputPath = shellCmd.taskOutput.path;
      void tailFile(taskOutputPath, PROGRESS_TAIL_BYTES).then(
        ({ content, bytesTotal }) => {
          if (!content) return;
          ExecutionLifecycleService.emitEvent(pid, {
            type: 'data',
            chunk: content,
            totalBytes: bytesTotal,
            isSnapshot: true,
          });
        },
        () => {
          // Output file may not be ready yet; regular polling will retry.
          // 出力ファイルがまだ準備できていない可能性がある。通常のポーリングが再試行するので無視する。
        },
      );
    }

    // Start stall watchdog for background commands with output files
    // 出力ファイルを持つバックグラウンドコマンドに対して停滞監視を開始する
    if (outputPath && backgroundInfo.taskId && !disableStallWatchdog) {
      const cancel = startStallWatchdog({
        taskId: backgroundInfo.taskId,
        outputPath: backgroundInfo.outputPath ?? outputPath,
        description:
          backgroundInfo.command ?? backgroundInfo.label ?? resolvedCommand,
        toolUseId: backgroundInfo.toolUseId,
        targetAgentId: backgroundInfo.ownerAgentId,
        sessionId: backgroundInfo.sessionId,
        customContext: backgroundInfo.customContext,
      });
      this.stallWatchdogCancels.set(pid, cancel);
    }
  }

  // 【補足】指定 PID の出力イベントを購読する。戻り値は購読解除関数。
  static subscribe(
    pid: number,
    listener: (event: ShellOutputEvent) => void,
  ): () => void {
    return ExecutionLifecycleService.subscribe(pid, listener);
  }
}
