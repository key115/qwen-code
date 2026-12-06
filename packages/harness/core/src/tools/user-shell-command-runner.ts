/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '../config/config.js';
import { ShellExecutionService } from '../services/shellExecutionService.js';
import { POWERSHELL_TOOL_NAME, SHELL_TOOL_NAME } from './tool-names.js';
import { PowerShellTool } from './powerShell.js';
import type { ShellType } from '../utils/shell/shellProvider.js';
import { ShellTool } from './shell.js';
import {
  formatShellExecutionOutput,
  isBoolean,
  isNumber,
  isString,
  isShellToolExecutionData,
  type ShellProgressSnapshot,
  type ShellToolExecutionData,
  type UserShellCommandOutcome,
  type UserShellProgress,
} from './shell-result.js';
import {
  isShellLiveOutput,
  type ToolLiveOutput,
  type ToolResult,
} from './tools.js';
import { MAX_TASK_OUTPUT_BYTES_DISPLAY } from '../utils/task/diskOutput.js';
import { shellStatusText } from './shell-exit-status.js';

// 【補足】このファイルの役割: ユーザーが入力欄で `!` を付けて直接打ったシェルコマンド
// （シェルモード）を実行する。モデルが呼ぶ Shell ツールと同じ実装（ShellTool / PowerShellTool）を
// 流用するが、スケジューラ・権限確認・フックは通さない（ユーザー自身の操作なので）。
// - 呼び出し元: packages/harness/cli/src/ui/hooks/useExecutionLifecycle.ts
// - 結果は UserShellCommandOutcome（shell-result.ts）に正規化し、UI 表示用（displayOutput）と
//   モデルへ渡す用（modelOutput: stdout/stderr）の 2 系統に分けて返す。
//   後者は次のターンでモデルに「ユーザーがこのコマンドを実行した結果」として伝わる。
// - Bash 系と PowerShell 系でツールの構造化結果の形が違うため、それぞれ専用の変換関数がある。

// 【補足】runUserShellCommand の引数。onProgress は実行中の出力を UI に流すコールバック、
// onExecutionId は実行 ID（後でバックグラウンド化するときに使う）を受け取るコールバック。
export interface RunUserShellCommandOptions {
  config: Config;
  command: string;
  signal: AbortSignal;
  callId: string;
  onProgress?: (progress: UserShellProgress) => void;
  onExecutionId?: (executionId: number) => void;
}

// 【補足】ツールのライブ出力（ToolLiveOutput: 文字列またはシェル用の構造体）を、
// UI が扱う UserShellProgress 形式にそろえる。想定外の形なら空出力として扱う。
export function normalizeUserShellProgress(
  output: ToolLiveOutput,
): UserShellProgress {
  if (typeof output === 'string') {
    return { output };
  }
  if (isShellLiveOutput(output)) {
    return {
      output: output.output,
      totalLines: output.totalLines,
      totalBytes: output.totalBytes,
    };
  }
  return { output: '' };
}

// 【補足】総行数・総バイト数のどちらもなければ undefined を返し、あるものだけを詰める。
// `...(cond ? {} : { key })` は「条件付きでプロパティを含める」TypeScript/JS の定番の書き方
// （undefined 値のキーを作らないため）。
function progressFromData(
  data: ShellProgressSnapshot,
): ShellProgressSnapshot | undefined {
  if (data.totalLines === undefined && data.totalBytes === undefined) {
    return undefined;
  }
  return {
    ...(data.totalLines === undefined ? {} : { totalLines: data.totalLines }),
    ...(data.totalBytes === undefined ? {} : { totalBytes: data.totalBytes }),
  };
}

/** Status line for the TUI transcript. （TUI（端末 UI）の会話表示に出すステータス行） */
// 【補足】Extract<Union, { kind: 'completed' }> は、判別可能ユニオン（discriminated union）から
// kind が 'completed' の型だけを取り出すユーティリティ型。
function completedStatusMessage(
  data: Extract<ShellToolExecutionData, { kind: 'completed' }>,
): string {
  if (data.errorMessage) return data.errorMessage;
  if (data.signal !== null) {
    return `Command terminated by signal: ${data.signal}.`;
  }
  if (data.exitCode !== null && data.exitCode !== 0) {
    return `Command exited with code ${data.exitCode}.`;
  }
  return '';
}

/**
 * Status the model sees, in the same wording every other shell-family tool
 * uses — so an expected non-zero exit (a `grep` no-match) reads as its
 * interpretation rather than as a failure.
 *
 * 日本語
 * モデルに見せるステータス。他のシェル系ツールと同じ文言にそろえることで、想定内の
 * 0 以外の終了コード（例: `grep` で一致なし → 終了コード 1）が失敗ではなく
 * その意味の解釈として読まれるようにする。
 */
function modelStatusForCompleted(
  data: Extract<ShellToolExecutionData, { kind: 'completed' }>,
): string {
  return (
    data.errorMessage || shellStatusText(data, data.exitCode, data.signal) || ''
  );
}

// 【補足】モデル向け stderr の先頭にステータスを付ける。ただし stderr に同じ文言が
// 既に含まれていれば二重に付けない。
function modelStderrForCompleted(
  data: Extract<ShellToolExecutionData, { kind: 'completed' }>,
): string {
  const status = modelStatusForCompleted(data);
  if (!status || data.stderr.includes(status)) return data.stderr;
  return data.stderr ? `${status}\n${data.stderr}` : status;
}

// 【補足】Bash 系 Shell ツールの構造化結果（kind: backgrounded / cancelled / completed）を
// UserShellCommandOutcome に変換する。
// - backgrounded: バックグラウンドへ移った。UI には PID と /tasks の案内だけ出す
// - cancelled: 出力上限超過・タイムアウト・ユーザー中断のどれかを文言で区別する
// - completed: 終了コードやシグナルをステータスとして前置する
function mapExecutionDataToOutcome(
  command: string,
  data: ShellToolExecutionData,
): UserShellCommandOutcome {
  const output = formatShellExecutionOutput(data);
  const progress = progressFromData(data);

  if (data.kind === 'backgrounded') {
    return {
      kind: 'backgrounded',
      command,
      pid: data.pid,
      displayOutput: `Command moved to background (PID: ${data.pid}). Output hidden. Use /tasks to view.`,
      modelOutput: {
        stdout: data.initialOutput,
        stderr: '',
      },
      ...(progress ? { progress } : {}),
    };
  }

  if (data.kind === 'cancelled') {
    const cancelMessage = data.outputLimitExceeded
      ? `Command was killed because its output file exceeded ${MAX_TASK_OUTPUT_BYTES_DISPLAY}.`
      : data.timedOut
        ? 'Command was cancelled after reaching its timeout.'
        : 'Command was cancelled.';
    return {
      kind: 'cancelled',
      command,
      timedOut: data.timedOut,
      displayOutput: `${cancelMessage}\n${output}`,
      modelOutput: {
        stdout: output,
        stderr: data.outputLimitExceeded ? cancelMessage : data.stderr,
      },
      ...(progress ? { progress } : {}),
    };
  }

  const status = completedStatusMessage(data);
  return {
    kind: 'completed',
    command,
    displayOutput: status ? `${status}\n${output}` : output,
    modelOutput: {
      stdout: output,
      stderr: modelStderrForCompleted(data),
    },
    exitCode: data.exitCode,
    signal: data.signal,
    ...(data.errorMessage ? { errorMessage: data.errorMessage } : {}),
    ...(progress ? { progress } : {}),
  };
}

// 【補足】PowerShell ツールが result.data に入れる構造化結果の形。Bash 側
// （ShellToolExecutionData）とは別の形なので、ここで独自に定義して型ガードで確認する。
interface PowerShellToolExecutionData extends Record<string, unknown> {
  stdout: string;
  stderr: string;
  interrupted: boolean;
  timedOut?: boolean;
  isError?: boolean;
  returnCodeInterpretation?: string;
  exitCode?: number;
  backgroundTaskId?: string;
  timedOutAfterMs?: number;
  pid?: number;
  initialOutput?: string;
  totalLines?: number;
  totalBytes?: number;
  persistedOutputPath?: string;
  persistedOutputSize?: number;
}

// 【補足】型ガード（type guard）。戻り値の `value is X` により、true のとき呼び出し側で
// value が X 型として扱われる（Java の instanceof 後の自動キャストに近い）。
// unknown な値を実行時に検査してから安全に使うために必要。
function isPowerShellToolExecutionData(
  value: unknown,
): value is PowerShellToolExecutionData {
  if (!value || typeof value !== 'object') return false;
  const data = value as Record<string, unknown>;
  return (
    isString(data['stdout']) &&
    isString(data['stderr']) &&
    isBoolean(data['interrupted']) &&
    (data['exitCode'] === undefined || isNumber(data['exitCode'])) &&
    (data['pid'] === undefined || isNumber(data['pid'])) &&
    (data['initialOutput'] === undefined || isString(data['initialOutput']))
  );
}

function formatPowerShellDisplayOutput(
  data: PowerShellToolExecutionData,
): string {
  const output = [data.stdout.trim(), data.stderr.trim()]
    .filter(Boolean)
    .join('\n');
  const persisted = data.persistedOutputPath
    ? `Full output${data.persistedOutputSize ? ` (${data.persistedOutputSize} bytes)` : ''} saved to:\n${data.persistedOutputPath}`
    : '';
  return (
    [output, persisted].filter(Boolean).join('\n') ||
    '(Command produced no output)'
  );
}

// 【補足】PowerShell ツールの結果を UserShellCommandOutcome に変換する。
// backgroundTaskId と pid があればバックグラウンド化、interrupted/timedOut なら取り消し、
// それ以外は完了として扱う（エラー文言はモデル向け stderr にも前置する）。
function mapPowerShellDataToOutcome(
  command: string,
  data: PowerShellToolExecutionData,
  result: ToolResult,
): UserShellCommandOutcome {
  const progress = progressFromData(data);
  if (data.backgroundTaskId !== undefined && data.pid !== undefined) {
    return {
      kind: 'backgrounded',
      command,
      pid: data.pid,
      displayOutput: `Command moved to background (PID: ${data.pid}). Output hidden. Use /tasks to view.`,
      modelOutput: {
        stdout: data.initialOutput ?? data.stdout,
        stderr: data.stderr,
      },
      ...(progress ? { progress } : {}),
    };
  }

  const displayOutput = formatPowerShellDisplayOutput(data);
  if (data.interrupted || data.timedOut) {
    return {
      kind: 'cancelled',
      command,
      timedOut: data.timedOut === true,
      displayOutput: `${data.timedOut ? 'Command timed out.' : 'Command was cancelled.'}\n${displayOutput}`,
      modelOutput: { stdout: data.stdout, stderr: data.stderr },
      ...(progress ? { progress } : {}),
    };
  }

  const exitCode = data.exitCode ?? null;
  const error =
    result.error?.message ??
    (data.isError ? `Command exited with code ${exitCode}.` : '');
  const status = error || data.returnCodeInterpretation || '';
  return {
    kind: 'completed',
    command,
    displayOutput: status ? `${status}\n${displayOutput}` : displayOutput,
    modelOutput: {
      stdout: data.stdout,
      stderr:
        error && !data.stderr.includes(error)
          ? data.stderr
            ? `${error}\n${data.stderr}`
            : error
          : data.stderr,
    },
    exitCode,
    signal: null,
    ...(result.error ? { errorMessage: result.error.message } : {}),
    ...(progress ? { progress } : {}),
  };
}

/**
 * Runs a user-authored shell-mode command through the registered default shell
 * tool (Bash when available, otherwise PowerShell).
 * This deliberately bypasses the model Scheduler, permission prompt pipeline,
 * and tool hooks while retaining the tool's execution semantics.
 *
 * 日本語
 * ユーザーが書いたシェルモードのコマンドを、登録済みの既定シェルツール
 * （使えれば Bash、なければ PowerShell）で実行する。
 * モデル用のスケジューラ（Scheduler）、権限確認プロンプトの流れ、ツールフックは
 * 意図的に通さないが、ツールの実行時の振る舞い（出力処理・バックグラウンド化等）はそのまま使う。
 *
 * 【補足】処理の流れ:
 * 1. Shell ツールが未登録で PowerShell ツールがあれば PowerShell、そうでなければ Shell を選ぶ
 * 2. 登録済みツールが期待するクラスでなければエラー
 * 3. build({ command }) で呼び出し（invocation）を作り、executeWithContext で実行
 *    （invocationOrigin: 'user-shell' でユーザー起点であることを伝える。pager: 'cat' は
 *    less 等のページャーで対話待ちにならないようにするため）
 * 4. 結果の構造化データを型ガードで確認し、Outcome に変換して返す
 */
export async function runUserShellCommand(
  options: RunUserShellCommandOptions,
): Promise<UserShellCommandOutcome> {
  const { config, command, signal, callId, onProgress, onExecutionId } =
    options;
  const registry = config.getToolRegistry();
  const toolName =
    !registry.getKnownTool(SHELL_TOOL_NAME) &&
    registry.getKnownTool(POWERSHELL_TOOL_NAME)
      ? POWERSHELL_TOOL_NAME
      : SHELL_TOOL_NAME;
  const shellType: ShellType =
    toolName === POWERSHELL_TOOL_NAME ? 'powershell' : 'bash';
  const registeredTool = config.getToolRegistry().getKnownTool(toolName);
  if (
    !(registeredTool instanceof ShellTool) &&
    !(registeredTool instanceof PowerShellTool)
  ) {
    throw new Error(`Registered ${toolName} tool is unavailable.`);
  }

  const invocation = registeredTool.build({ command });
  if (!invocation.executeWithContext) {
    throw new Error(
      `Registered ${toolName} tool does not support contextual execution.`,
    );
  }

  const sessionId = config.getSessionId?.() ?? 'default';
  const result = await invocation.executeWithContext({
    signal,
    config,
    callId,
    sessionId,
    invocationOrigin: 'user-shell',
    updateOutput: onProgress
      ? (output) => onProgress(normalizeUserShellProgress(output))
      : undefined,
    options: {
      shellExecutionConfig: {
        ...config.getShellExecutionConfig(),
        shellType,
        sessionId,
        pager: 'cat',
        originalCommand: command,
      },
      setExecutionIdCallback: onExecutionId,
    },
  });

  if (toolName === SHELL_TOOL_NAME && isShellToolExecutionData(result.data)) {
    return mapExecutionDataToOutcome(command, result.data);
  }
  if (
    toolName === POWERSHELL_TOOL_NAME &&
    isPowerShellToolExecutionData(result.data)
  ) {
    return mapPowerShellDataToOutcome(command, result.data, result);
  }
  throw new Error(
    `${toolName} tool returned an invalid structured execution result.`,
  );
}

// 【補足】実行中のユーザーコマンドをバックグラウンドへ移す（cli の useExecutionLifecycle.ts で Ctrl+B 押下時に呼ばれる）。
// 実処理は ShellExecutionService.background() に委ね、起点を 'user' として記録する。
export function backgroundUserShellCommand(
  executionId: number,
  sessionId: string,
  command: string,
): void {
  ShellExecutionService.background(executionId, sessionId, command, 'user');
}
