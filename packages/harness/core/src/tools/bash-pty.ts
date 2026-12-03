/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 擬似端末（PTY: pseudo terminal）上で対話的なコマンド（vim、REPL、TUI アプリ等）を
// モデルに操作させるためのツール群と、その起動処理を定義する。
//   - executeBashPtyCommand(): Bash ツールが pty=true で呼ばれたとき（tools/shell.ts から）PTY セッションを開く。
//   - BashInput: 起動中の PTY にキー入力を書き込む（Enter・Ctrl+C・矢印キーなども送れる）。
//   - BashOutput: 現在の画面を待って読み取る。PTY でない通常のバックグラウンド実行なら出力ファイルの末尾を読む。
//   - BashResize: 端末サイズ（桁数×行数）を変更する。
// セッション管理の実体は services/pty/ptySessionService.ts（PtySessionService）。起動後のプロセスは
// ExecutionLifecycleService にバックグラウンド実行として登録され、終了時に通知される。
// これらのツールは環境変数で有効化される（tools/bash-pty-feature-gate.ts）。

import { MODEL_ONLY_HINTS } from '../codemode/types.js';
import { getErrorMessage } from '../utils/errors.js';
import {
  BaseDeclarativeTool,
  BaseToolInvocation,
  Kind,
  type ExecuteOptions,
  type ToolInvocation,
  type ToolResult,
} from './tools.js';
import type { Config } from '../config/config.js';
import type { AgentLoopContext } from '../config/agent-loop-context.js';
import type { InternalExecutionOwner } from './tool-types.js';
import { ToolErrorType } from './tool-error.js';
import { getCwd } from '../utils/Shell.js';
import { tailFile } from '../utils/fsOperations.js';
import {
  BASH_INPUT_TOOL_NAME,
  BASH_OUTPUT_TOOL_NAME,
  BASH_RESIZE_TOOL_NAME,
} from './tool-names.js';
import {
  ExecutionLifecycleService,
  type ExecutionResult,
} from '../services/executionLifecycleService.js';
import {
  decodePtyInputEscapes,
  isPtyError,
  PtySessionService,
  type PtyErrorCode,
  type PtySnapshotResult,
} from '../services/pty/ptySessionService.js';
import { ShellExecutionService } from '../services/shellExecutionService.js';
import {
  getCustomContextFromContext,
  snapshotCustomContext,
} from '../utils/sessionIdContext.js';
import {
  interpretShellExitStatus,
  shellStatusText,
  type ShellExitStatusFields,
} from './shell-exit-status.js';

// 【補足】PTY ツールが UI/SDK 向けに返す構造化結果。action で操作種別（起動・入力・読取・リサイズ・エラー）を表す。
// screen が現在の描画済み画面、settled は「出力が止まって画面が安定したか」、model_output がモデル向けの整形済み文字列。
interface BashPtyToolUseResult
  extends Record<string, unknown>,
    ShellExitStatusFields {
  kind: 'bash_pty';
  action: 'open' | 'input' | 'output' | 'resize' | 'error';
  pty: true;
  pid?: number;
  output_path?: string;
  command?: string;
  cwd?: string;
  cols?: number;
  rows?: number;
  alive?: boolean;
  exit_code?: number;
  signal?: number;
  input_preview?: string;
  input_events?: string[];
  input_warnings?: string[];
  screen_hash?: string;
  changed_since_input?: boolean;
  settled?: boolean;
  screen?: string;
  stdout?: string;
  stderr?: string;
  model_output?: string;
  backgroundReason?: 'model';
  error_code?: PtyErrorCode | 'bash_pty_unknown';
  error_message?: string;
  timestamp: number;
}

// 【補足】PTY でない通常のバックグラウンド Bash の出力ファイルを読んだときの構造化結果。
interface BashOutputFileToolUseResult extends Record<string, unknown> {
  kind: 'bash_output';
  action: 'output' | 'error';
  pty: false;
  pid: number;
  output_path?: string;
  stdout?: string;
  model_output?: string;
  error_code?: 'bash_output_not_found' | 'bash_output_not_a_pty';
  error_message?: string;
  timestamp: number;
}

// 【補足】以下は各ツールの引数。wait_ms は出力を待つ最大時間、idle_ms は「この時間新しい出力が無ければ
// 画面が安定した」とみなす閾値（どちらもミリ秒）。pid は PTY 起動時に返されたプロセス ID でセッションを特定する。
export interface BashPtyLaunchParams {
  command: string;
  cwd?: string;
  cols?: number;
  rows?: number;
  wait_ms?: number;
  idle_ms?: number;
}

export interface BashInputParams {
  pid: number;
  chars: string;
  submit?: boolean;
  wait_ms?: number;
  idle_ms?: number;
}

export interface BashOutputParams {
  pid: number;
  lines?: number;
  wait_ms?: number;
  idle_ms?: number;
}

export interface BashResizeParams {
  pid: number;
  cols: number;
  rows: number;
  wait_ms?: number;
  idle_ms?: number;
}

// 【補足】PTY セッション管理のシングルトン。セッションは config（= セッション）ごとに区別して管理される。
const service = PtySessionService.getInstance();

// 【補足】入力文字列を人が読める表記に変換する（例: 制御文字 U+0003 → <Ctrl+C>、CR → <Enter>）。
// エスケープ表記（バックスラッシュ e 等）を先に実際の制御文字へデコードしてから置換する。
function previewInput(chars: string, submit?: boolean): string {
  const decodedChars = decodePtyInputEscapes(chars);
  const withSubmit = submit ? `${decodedChars}\r` : decodedChars;
  return withSubmit
    .replaceAll('\u0003', '<Ctrl+C>')
    .replaceAll('\u0004', '<Ctrl+D>')
    .replaceAll('\u001b', '<Esc>')
    .replaceAll('\r', '<Enter>')
    .replaceAll('\n', '<LF>')
    .replaceAll('\t', '<Tab>');
}

/** Cap for the input summary embedded in the BashInput permission message. （BashInput の承認メッセージに埋め込む入力要約の最大文字数） */
const PERMISSION_MESSAGE_PREVIEW_LIMIT = 120;

/**
 * Display-safe, length-bounded summary of a BashInput payload for the
 * permission dialog. The dialog renders only the decision message, so the
 * user must see what will be written to the PTY session.
 *
 * 日本語
 * 承認ダイアログ向けに、BashInput の入力内容を表示しても安全で長さを制限した要約にする。
 * ダイアログは判定メッセージしか描画しないので、PTY セッションに何が書き込まれるのかを
 * ユーザーがそこで確認できなければならない。
 * 【補足】呼び出し元: tools/tool-checkers/checkers/bash-pty-checkers.ts。
 */
export function summarizeInputForPermissionMessage(
  chars: string,
  submit?: boolean,
): string {
  const preview = previewInput(chars, submit);
  if (preview.length <= PERMISSION_MESSAGE_PREVIEW_LIMIT) {
    return preview;
  }
  return `${preview.slice(0, PERMISSION_MESSAGE_PREVIEW_LIMIT)}...`;
}

function snapshotOutput(snapshot: PtySnapshotResult): string {
  return snapshot.screen;
}

// 【補足】画面が空のときの注記。まだ動作中なら「起動失敗と判断する前に BashOutput で描画を待て」とモデルに案内する。
function emptyScreenNote(snapshot: PtySnapshotResult): string {
  if (snapshot.alive && snapshot.pid !== undefined) {
    return `(screen is empty so far; the PTY is still running. Use BashOutput({ pid: ${snapshot.pid}, wait_ms: 15000, idle_ms: 1000 }) to wait for the TUI render before deciding the launch failed.)`;
  }
  return '(empty screen)';
}

// 【補足】モデルへ返すテキストを組み立てる: 終了状態 → 見出し（PID・サイズ・状態）→ command/cwd → 画面 → 入力警告。
function modelOutputFromSnapshot(
  action: BashPtyToolUseResult['action'],
  snapshot: PtySnapshotResult,
  output: string,
  status: string | undefined,
): string {
  const lines: string[] = [];
  if (status) lines.push(status, '');
  lines.push(
    displayHeader(action, snapshot),
    `command: ${snapshot.command}`,
    `cwd: ${snapshot.cwd}`,
    '',
    output.trim() || emptyScreenNote(snapshot),
  );
  if (snapshot.input_warnings?.length) {
    lines.push('', `input warnings: ${snapshot.input_warnings.join('; ')}`);
  }
  return lines.join('\n');
}

// 【補足】スナップショットを構造化結果に変換する。副作用として、セッション単位の「最新画面」キャッシュ
// （config.getPtyLastOutputs()）を更新し、バックグラウンド実行の出力取得に使えるようにする。
function toToolUseResult(
  config: Config,
  action: BashPtyToolUseResult['action'],
  snapshot: PtySnapshotResult,
  options?: {
    inputPreview?: string;
    backgroundReason?: 'model';
  },
): BashPtyToolUseResult {
  const stdout = snapshotOutput(snapshot);
  // A live session carries no exit status yet, which reads as a non-error.
  // 動作中のセッションにはまだ終了状態が無く、それはエラーなしとして解釈される。
  const exitCode = snapshot.exit_code ?? null;
  const signal = snapshot.signal ?? null;
  const exitStatus = interpretShellExitStatus(snapshot.command, exitCode, signal);
  const modelOutput = modelOutputFromSnapshot(
    action,
    snapshot,
    stdout,
    shellStatusText(exitStatus, exitCode, signal),
  );
  if (snapshot.pid !== undefined) {
    config.getPtyLastOutputs().set(snapshot.pid, stdout);
  }
  return {
    kind: 'bash_pty',
    action,
    pty: true,
    pid: snapshot.pid,
    output_path: snapshot.output_path,
    command: snapshot.command,
    cwd: snapshot.cwd,
    cols: snapshot.cols,
    rows: snapshot.rows,
    alive: snapshot.alive,
    exit_code: snapshot.exit_code,
    signal: snapshot.signal,
    input_preview: options?.inputPreview,
    input_events: snapshot.input_events,
    input_warnings: snapshot.input_warnings,
    screen_hash: snapshot.screen_hash,
    changed_since_input: snapshot.changed_since_input,
    settled: snapshot.settled,
    screen: snapshot.screen,
    stdout: stdout || undefined,
    model_output: modelOutput,
    ...exitStatus,
    backgroundReason: options?.backgroundReason,
    timestamp: Date.now(),
  };
}

function displayHeader(action: string, snapshot: PtySnapshotResult): string {
  return `Bash PTY ${action}: PID ${snapshot.pid ?? 'unknown'} (${
    snapshot.cols
  }x${snapshot.rows}, ${snapshot.alive ? 'running' : 'exited'})`;
}

// 【補足】スナップショットから ToolResult（モデル向け・表示向け・構造化データ）を作る共通関数。
// 終了状態が異常なら isError を立てる（`true as const` はリテラル型 true として扱わせる指定）。
function toolResultFromSnapshot(
  config: Config,
  action: BashPtyToolUseResult['action'],
  snapshot: PtySnapshotResult,
  options?: {
    inputPreview?: string;
    backgroundReason?: 'model';
  },
): ToolResult {
  const toolUseResult = toToolUseResult(config, action, snapshot, options);
  const output = toolUseResult.stdout || '(empty screen)';
  return {
    llmContent: toolUseResult.model_output ?? output,
    returnDisplay: output,
    data: toolUseResult,
    toolUseResult,
    ...(toolUseResult.isError ? { isError: true as const } : {}),
  };
}

// 【補足】PTY 操作の例外を、エラーコード付きの ToolResult に変換する（例外を投げずにモデルへ失敗を伝える）。
function bashPtyError(error: unknown): ToolResult {
  const message = getErrorMessage(error);
  const code = isPtyError(error) ? error.code : 'bash_pty_unknown';
  const toolUseResult: BashPtyToolUseResult = {
    kind: 'bash_pty',
    action: 'error',
    pty: true,
    error_code: code,
    error_message: message,
    stderr: message,
    timestamp: Date.now(),
  };
  return {
    llmContent: `Bash PTY failed (${code}): ${message}`,
    returnDisplay: `Bash PTY failed (${code}): ${message}`,
    error: {
      message,
      type: ToolErrorType.EXECUTION_FAILED,
    },
    data: toolUseResult,
    toolUseResult,
  };
}

function bashOutputFileError(
  pid: number,
  code: BashOutputFileToolUseResult['error_code'],
  message: string,
): ToolResult {
  const toolUseResult: BashOutputFileToolUseResult = {
    kind: 'bash_output',
    action: 'error',
    pty: false,
    pid,
    error_code: code,
    error_message: message,
    timestamp: Date.now(),
  };
  return {
    llmContent: `Bash output failed (${code}): ${message}`,
    returnDisplay: `Bash output failed (${code}): ${message}`,
    error: {
      message,
      type: ToolErrorType.EXECUTION_FAILED,
    },
    data: toolUseResult,
    toolUseResult,
  };
}

// 【補足】PTY セッションが見つからないときのフォールバック。通常の（PTY でない）バックグラウンド Bash の
// 出力ファイルから末尾最大 30,000 バイトを読み、省略したバイト数を先頭に注記して返す。
async function bashOutputFileResult(
  params: BashOutputParams,
): Promise<ToolResult> {
  const outputPath = ShellExecutionService.getOutputFilePath(params.pid);
  if (!outputPath) {
    return bashOutputFileError(
      params.pid,
      'bash_output_not_found',
      `No Bash output file found for PID ${params.pid}.`,
    );
  }

  const maxBytes = 30_000;
  let content: string;
  let bytesRead: number;
  let bytesTotal: number;
  try {
    const result = await tailFile(outputPath, maxBytes);
    content = result.content;
    bytesRead = result.bytesRead;
    bytesTotal = result.bytesTotal;
  } catch (error) {
    return bashOutputFileError(
      params.pid,
      'bash_output_not_found',
      `Could not read Bash output file for PID ${params.pid}: ${getErrorMessage(
        error,
      )}`,
    );
  }
  const stdout =
    bytesTotal > bytesRead
      ? `[${bytesTotal - bytesRead} bytes of earlier output omitted]\n${content}`
      : content;
  const toolUseResult: BashOutputFileToolUseResult = {
    kind: 'bash_output',
    action: 'output',
    pty: false,
    pid: params.pid,
    output_path: outputPath,
    stdout,
    model_output: `Bash output: PID ${params.pid}\noutput: ${outputPath}\n\n${stdout}`,
    timestamp: Date.now(),
  };
  return {
    llmContent: toolUseResult.model_output ?? stdout,
    returnDisplay: stdout,
    data: toolUseResult,
    toolUseResult,
  };
}

// 【補足】PTY プロセス終了時に ExecutionLifecycleService へ渡す実行結果を作る。
function completionResult(
  lastOutputs: Map<number, string>,
  pid: number,
  snapshot: PtySnapshotResult,
  error: Error | null,
): ExecutionResult {
  const output = snapshotOutput(snapshot);
  lastOutputs.set(pid, output);
  return {
    rawOutput: Buffer.from(snapshot.raw_tail ?? output, 'utf8'),
    output,
    exitCode: snapshot.exit_code ?? 0,
    signal: snapshot.signal ?? null,
    error,
    aborted: false,
    pid,
    executionMethod: 'child_process',
    outputFilePath: snapshot.output_path,
  };
}

// 【補足】起動した PTY を ExecutionLifecycleService（バックグラウンド実行の管理）に登録する。
//   1. attachExecution: 出力取得・入力書き込み・強制終了・生存確認などのコールバックを登録。
//   2. background(pid, 'model'): モデルが起動したバックグラウンド実行として扱う。
//   3. onDataByPid: PTY の出力を逐次ライフサイクル側へ追記。
//   4. onExitByPid: 終了時に最終スナップショットを取り、完了結果を通知（失敗時もエラー結果で完了させる）。
// ワークフローのエージェントが通知抑制を指定している場合は、メインセッションへの完了通知を出さない（silent）。
function registerPtyLifecycle(
  config: Config,
  pid: number,
  command: string,
  internalExecutionOwner?: InternalExecutionOwner,
  customContext?: Readonly<Record<string, string>>,
  shellConfig?: ExecuteOptions['shellExecutionConfig'],
): void {
  // 会话自己的 PTY 输出缓存：全局 Map 会让持有 pid 的任一会话读到别人的终端输出。
  // （セッション自身の PTY 出力キャッシュを使う。グローバルな Map だと、pid を知っている任意のセッションが
  //   他人の端末出力を読めてしまうため。）
  const lastOutputs = config.getPtyLastOutputs();
  const suppressNotification =
    internalExecutionOwner?.kind === 'workflow-agent' &&
    internalExecutionOwner.suppressMainSessionNotification;
  ExecutionLifecycleService.attachExecution(pid, {
    sessionId: shellConfig?.sessionId,
    ownerAgentId: shellConfig?.ownerAgentId,
    executionMethod: 'child_process',
    label: command,
    initialOutput: lastOutputs.get(pid) ?? '',
    outputPath: service.findByPid(config, pid)?.output_path,
    getBackgroundOutput: () => lastOutputs.get(pid) ?? '',
    getSubscriptionSnapshot: () => lastOutputs.get(pid) || undefined,
    customContext,
    writeInput: (input) => {
      void service
        .writeByPid({ pid, chars: input }, config)
        .then((snapshot) => {
          lastOutputs.set(pid, snapshotOutput(snapshot));
        });
    },
    kill: async () => {
      await service.closeByPid({ pid, force: true }, config);
    },
    isActive: () => service.findByPid(config, pid)?.alive ?? false,
    formatInjection: () => '[Background PTY command completed]',
    completionBehavior: suppressNotification ? 'silent' : 'notify',
  });
  ExecutionLifecycleService.background(pid, 'model');
  service.onDataByPid(config, pid, (data) => {
    ExecutionLifecycleService.appendOutput(pid, data);
  });
  service.onExitByPid(config, pid, (exitCode, signal) => {
    void service
      .snapshotByPid(
        { pid, include_raw_tail: true, include_metadata: true },
        config,
      )
      .then((snapshot) => {
        snapshot.exit_code = exitCode;
        snapshot.signal = signal;
        ExecutionLifecycleService.completeWithResult(
          pid,
          completionResult(lastOutputs, pid, snapshot, null),
        );
      })
      .catch((error) => {
        ExecutionLifecycleService.completeWithResult(pid, {
          rawOutput: Buffer.from(lastOutputs.get(pid) ?? '', 'utf8'),
          output: lastOutputs.get(pid) ?? '',
          exitCode: 1,
          signal: null,
          error: error instanceof Error ? error : new Error(String(error)),
          aborted: false,
          pid,
          executionMethod: 'child_process',
        });
      })
      .finally(() => {
        lastOutputs.delete(pid);
      });
  });
}

// 【補足】Bash ツールの pty=true 実行の本体（呼び出し元: tools/shell.ts）。
//   1. PtySessionService.open() で PTY セッションを開き、wait_ms/idle_ms に従って初期画面を待つ。
//   2. 画面スナップショットを ToolResult に変換。
//   3. プロセスがまだ動いていれば、ライフサイクルに登録してバックグラウンド実行として追跡させる。
// 例外は bashPtyError() でエラー結果に変換するので、この関数は reject しない。
export async function executeBashPtyCommand(
  context: AgentLoopContext,
  params: BashPtyLaunchParams,
  signal: AbortSignal,
  options?: ExecuteOptions,
  internalExecutionOwner?: InternalExecutionOwner,
): Promise<ToolResult> {
  try {
    const snapshot = await service.open(
      {
        command: params.command,
        cwd: params.cwd ?? getCwd(),
        cols: params.cols,
        rows: params.rows,
        wait_ms: params.wait_ms,
        idle_ms: params.idle_ms,
      },
      context.config,
      options?.shellExecutionConfig,
      signal,
    );
    const pid = snapshot.pid;
    const result = toolResultFromSnapshot(context.config, 'open', snapshot, {
      backgroundReason: snapshot.alive ? 'model' : undefined,
    });

    if (pid !== undefined) {
      options?.setExecutionIdCallback?.(pid);
      if (snapshot.alive) {
        registerPtyLifecycle(
          context.config,
          pid,
          params.command,
          internalExecutionOwner,
          snapshotCustomContext(
            options?.shellExecutionConfig?.customContext ??
              getCustomContextFromContext(),
          ),
          options?.shellExecutionConfig,
        );
      }
    }

    return result;
  } catch (error) {
    return bashPtyError(error);
  }
}

// 【補足】3 つの PTY 操作ツールの Invocation 共通基底クラス（config を保持するだけ）。
abstract class BashPtyInvocation<
  TParams extends object,
> extends BaseToolInvocation<TParams, ToolResult> {
  constructor(
    params: TParams,
    toolName: string | undefined,
    toolDisplayName: string | undefined,
    protected readonly config: Config,
  ) {
    super(params, toolName, toolDisplayName);
  }
}

class BashInputInvocation extends BashPtyInvocation<BashInputParams> {
  getDescription(): string {
    return `Write to Bash PTY ${this.params.pid}: ${previewInput(
      this.params.chars,
      this.params.submit,
    )}`;
  }

  async execute(signal: AbortSignal): Promise<ToolResult> {
    try {
      const inputPreview = previewInput(this.params.chars, this.params.submit);
      const snapshot = await service.writeByPid(
        this.params,
        this.config,
        signal,
      );
      return toolResultFromSnapshot(this.config, 'input', snapshot, {
        inputPreview,
      });
    } catch (error) {
      return bashPtyError(error);
    }
  }
}

class BashOutputInvocation extends BashPtyInvocation<BashOutputParams> {
  getDescription(): string {
    return `Read Bash PTY output ${this.params.pid}`;
  }

  async execute(signal: AbortSignal): Promise<ToolResult> {
    try {
      const snapshot = await service.snapshotByPid(
        {
          pid: this.params.pid,
          wait_ms: this.params.wait_ms,
          idle_ms: this.params.idle_ms,
          lines: this.params.lines,
          include_metadata: true,
        },
        this.config,
        signal,
      );
      return toolResultFromSnapshot(this.config, 'output', snapshot);
    } catch (error) {
      // 【補足】PTY セッションが無い pid は、通常のバックグラウンド実行の可能性があるので出力ファイルを読む。
      if (isPtyError(error) && error.code === 'pty_session_not_found') {
        return bashOutputFileResult(this.params);
      }
      return bashPtyError(error);
    }
  }
}

class BashResizeInvocation extends BashPtyInvocation<BashResizeParams> {
  getDescription(): string {
    return `Resize Bash PTY ${this.params.pid} to ${this.params.cols}x${this.params.rows}`;
  }

  async execute(signal: AbortSignal): Promise<ToolResult> {
    try {
      const snapshot = await service.resizeByPid(
        this.params,
        this.config,
        signal,
      );
      return toolResultFromSnapshot(this.config, 'resize', snapshot);
    } catch (error) {
      return bashPtyError(error);
    }
  }
}

// 【補足】PTY ツール共通の基底クラス。表示名は name と同じ、Markdown 出力なし、既定で並列実行不可
// （同じ端末への操作順序が重要なため）。読み取り専用の BashOutput だけ並列実行を許可する。
abstract class BashPtyTool<TParams extends object> extends BaseDeclarativeTool<
  TParams,
  ToolResult
> {
  override get exposureHints() {
    return MODEL_ONLY_HINTS;
  }
  constructor(
    name: string,
    description: string,
    schema: unknown,
    kind: Kind,
    protected readonly config: Config,
  ) {
    super(name, name, description, kind, schema, false);
  }

  override isConcurrencySafe(_input?: TParams): boolean {
    return false;
  }
}

// 【補足】以下は各ツールの引数 JSON スキーマ。description はそのままモデルへの使い方の説明になる。
const bashInputSchema = {
  type: 'object',
  properties: {
    pid: {
      type: 'number',
      description:
        'PID returned by Bash when pty=true was used. This identifies the running interactive PTY session.',
    },
    chars: {
      type: 'string',
      description:
        'Characters or key sequences to write to the PTY stdin. Common escaped control sequences are decoded before writing. Text examples: "hello", "/about". For ordinary text submission, do not append "\\r" manually; use submit=true. Common keys: "\\r" Enter, "\\t" Tab, "\\u001b[Z" Shift+Tab, "\\u001b" or "\\e" Esc, "\\u0003" Ctrl+C, "\\u0004" Ctrl+D, "\\u001b[A" Up, "\\u001b[B" Down, "\\u001b[C" Right, "\\u001b[D" Left, "\\u001b[H" Home, "\\u001b[F" End, "\\u001b[3~" Delete, "\\u007f" Backspace, "\\u001b[5~" PageUp, "\\u001b[6~" PageDown, "\\u001bOP" F1, "\\u001bOQ" F2. Consecutive recognized keys are sent sequentially with internal settling; unrecognized control sequences are sent raw. Empty string writes nothing and only waits before returning output.',
    },
    submit: {
      type: 'boolean',
      description:
        'If true, sends a real Enter/carriage return after chars within the same input transaction, after waiting for the typed text to render or settle. Use submit=true whenever typed text should be executed or sent after input. Leave false for partial typing, cursor/focus movement, menu navigation, function keys, or observing intermediate UI state.',
    },
    wait_ms: {
      type: 'number',
      description:
        'Maximum time to wait for terminal output after writing input before returning.',
    },
    idle_ms: {
      type: 'number',
      description:
        'Consider the rendered screen stable after this many milliseconds without new output.',
    },
  },
  required: ['pid', 'chars'],
};

const bashOutputSchema = {
  type: 'object',
  properties: {
    pid: {
      type: 'number',
      description:
        'PID returned by Bash when pty=true was used. This identifies the running interactive PTY session.',
    },
    lines: {
      type: 'number',
      description:
        'Maximum number of rendered screen lines to return. Omit to return the full current screen.',
    },
    wait_ms: {
      type: 'number',
      description: 'Maximum time to wait for output before returning.',
    },
    idle_ms: {
      type: 'number',
      description:
        'Consider the rendered screen stable after this many milliseconds without new output.',
    },
  },
  required: ['pid'],
};

const bashResizeSchema = {
  type: 'object',
  properties: {
    pid: {
      type: 'number',
      description:
        'PID returned by Bash when pty=true was used. This identifies the running interactive PTY session.',
    },
    cols: {
      type: 'number',
      description: 'New PTY width in character cells, not pixels.',
    },
    rows: {
      type: 'number',
      description: 'New PTY height in character cells, not pixels.',
    },
    wait_ms: {
      type: 'number',
      description:
        'Maximum time to wait for output after resizing before returning.',
    },
    idle_ms: {
      type: 'number',
      description:
        'Consider the rendered screen stable after this many milliseconds without new output.',
    },
  },
  required: ['pid', 'cols', 'rows'],
};

export class BashInputTool extends BashPtyTool<BashInputParams> {
  static readonly Name = BASH_INPUT_TOOL_NAME;

  constructor(config: Config) {
    super(
      BashInputTool.Name,
      'Write input to a running Bash PTY session started with Bash pty=true. Use this for typing text, submitting commands, navigating menus, or sending control/function keys. For normal text that should be executed or sent, use one call with submit=true; BashInput sends text and Enter as one ordered transaction and returns the settled rendered screen.',
      bashInputSchema,
      Kind.Execute,
      config,
    );
  }

  // 【補足】任意のキー入力を送れるため、破壊的操作として扱い承認の対象にする。
  override isDestructive(_input?: BashInputParams): boolean {
    return true;
  }

  protected override validateToolParamValues(
    params: BashInputParams,
  ): string | null {
    if (!Number.isFinite(params.pid) || params.pid <= 0) {
      return 'pid must be a positive number.';
    }
    return null;
  }

  protected createInvocation(
    params: BashInputParams,
    toolName?: string,
    toolDisplayName?: string,
  ): ToolInvocation<BashInputParams, ToolResult> {
    return new BashInputInvocation(
      params,
      toolName,
      toolDisplayName,
      this.config,
    );
  }
}

export class BashOutputTool extends BashPtyTool<BashOutputParams> {
  static readonly Name = BASH_OUTPUT_TOOL_NAME;

  constructor(config: Config) {
    super(
      BashOutputTool.Name,
      'Wait for and read the current rendered screen from a running Bash PTY session. Use this when you need extra waiting or observation, such as an empty/loading screen, long asynchronous output, a previous BashInput with settled=false or input_warnings, or an explicit need to re-read the current screen. It is usually unnecessary immediately after a successful BashInput because BashInput already returns the rendered screen.',
      bashOutputSchema,
      Kind.Read,
      config,
    );
  }

  override isConcurrencySafe(_input?: BashOutputParams): boolean {
    return true;
  }

  protected override validateToolParamValues(
    params: BashOutputParams,
  ): string | null {
    if (!Number.isFinite(params.pid) || params.pid <= 0) {
      return 'pid must be a positive number.';
    }
    return null;
  }

  protected createInvocation(
    params: BashOutputParams,
    toolName?: string,
    toolDisplayName?: string,
  ): ToolInvocation<BashOutputParams, ToolResult> {
    return new BashOutputInvocation(
      params,
      toolName,
      toolDisplayName,
      this.config,
    );
  }
}

export class BashResizeTool extends BashPtyTool<BashResizeParams> {
  static readonly Name = BASH_RESIZE_TOOL_NAME;

  constructor(config: Config) {
    super(
      BashResizeTool.Name,
      'Resize a running Bash PTY session and return the rendered screen after resizing. Use this when a TUI layout is too narrow, clipped, wrapped unexpectedly, or needs a fixed test viewport.',
      bashResizeSchema,
      Kind.Execute,
      config,
    );
  }

  override isDestructive(_input?: BashResizeParams): boolean {
    return true;
  }

  protected override validateToolParamValues(
    params: BashResizeParams,
  ): string | null {
    if (!Number.isFinite(params.pid) || params.pid <= 0) {
      return 'pid must be a positive number.';
    }
    if (params.cols <= 0 || params.rows <= 0) {
      return 'cols and rows must be positive.';
    }
    return null;
  }

  protected createInvocation(
    params: BashResizeParams,
    toolName?: string,
    toolDisplayName?: string,
  ): ToolInvocation<BashResizeParams, ToolResult> {
    return new BashResizeInvocation(
      params,
      toolName,
      toolDisplayName,
      this.config,
    );
  }
}
