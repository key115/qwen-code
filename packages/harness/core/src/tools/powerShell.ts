/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Windows 向けの PowerShell ツール（LLM が PowerShell コマンドを実行するツール）の実装。
// Bash 用のシェルツールの PowerShell 版で、powerShellFeatureGate.ts の判定で公開が決まり、
// config/config.ts で new PowerShellTool(config, edition) として登録される。
// edition は 'core'（PowerShell 7+）か Windows PowerShell 5.1 で、構文の違い（&& や ?? が使えるか等）を
// ツール説明文に反映して LLM に伝える。
// 主な処理:
// - コマンド実行（services/shellExecutionService.ts）、タイムアウト・自動バックグラウンド化
// - 長い前景 sleep の禁止（Monitor ツールを使わせる）
// - 終了コードの解釈（where/fc/diff/git diff など「1 = 失敗ではない」コマンドの特別扱い）
// - 大きな出力のファイル保存、コマンドによるファイル変更の検出ヒント
// - 読み取り専用コマンド判定（並行実行可否・破壊的操作か）は shell-permissions/powerShellPermissions.ts に委譲

import { MODEL_ONLY_HINTS } from '../codemode/types.js';
import type { Config } from '../config/config.js';
import type {
  PrepareShellEnvironment,
  ShellEnvironmentInvocation,
} from './shell-environment.js';
import type {
  ShellEnvironmentPreparation,
  ShellSpawnPreparationConfig,
} from '../services/shellSpawnPreparation.js';
import { createLocalBashTaskId } from '../tasks/task-id.js';
import {
  snapshotKnownShellFileState,
  shellChangedFilesHint,
} from './shell-file-state.js';
import {
  interpretKnownShellExitStatus,
  shellStatusText,
  type ShellExitStatusFields,
} from './shell-exit-status.js';
import fs from 'node:fs/promises';
import path from 'node:path';

import type { AgentLoopContext } from '../config/agent-loop-context.js';
import {
  isPowerShellAutoBackgroundAllowed,
  isPowerShellReadOnlyCached,
} from './shell-permissions/powerShellPermissions.js';
import {
  ShellExecutionService,
  type ShellExecutionResult,
  type ShellOutputEvent,
} from '../services/shellExecutionService.js';
import type { BackgroundReason } from '../services/executionLifecycleService.js';
import { getCwd } from '../utils/Shell.js';
import {
  resetCwdIfOutsideWorkspace,
  stdErrAppendShellResetMessage,
} from '../utils/cwd-reset.js';
import {
  formatFileSize,
  sanitizeFilenamePart,
  TOOL_OUTPUTS_DIR,
} from '../utils/fileUtils.js';
import { runLogger } from '../utils/runLogger.js';
import type { PowerShellEdition } from '../utils/shell/powerShell.js';
import { ToolErrorType } from './tool-error.js';
import type { InterruptBehavior, ToolUseContext } from './tool-types.js';
import {
  POWERSHELL_TOOL_NAME,
  SHELL_TOOL_NAME,
  MONITOR_TOOL_NAME,
} from './tool-names.js';
import {
  BaseDeclarativeTool,
  BaseToolInvocation,
  Kind,
  type ExecuteOptions,
  type ToolInvocation,
  type ToolLiveOutput,
  type ToolResult,
} from './tools.js';
import {
  defaultTimeoutMs,
  maxTimeoutMs,
} from './definitions/dynamic-declaration-helpers.js';
import {
  SHELL_PERSISTED_OUTPUT_MAX_BYTES,
  SHELL_PROGRESS_THRESHOLD_MS,
} from '../utils/shellOutputPolicy.js';

// 【補足】既定のタイムアウト（ミリ秒）。環境変数 BASH_DEFAULT_TIMEOUT_MS が正の数ならそれを使う
// （Bash ツールと同じ環境変数を共有）。不正値なら定義ファイルの既定値。
function getDefaultShellTimeoutMs(): number {
  const value = Number(process.env['BASH_DEFAULT_TIMEOUT_MS']);
  return Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : defaultTimeoutMs;
}

// 【補足】タイムアウトの上限。BASH_MAX_TIMEOUT_MS（無ければ既定上限）と、既定タイムアウトの大きい方
// （既定値が上限を超える矛盾した設定でも、既定値を上限として許容するため）。
function getMaxShellTimeoutMs(): number {
  const value = Number(process.env['BASH_MAX_TIMEOUT_MS']);
  return Math.max(
    Number.isFinite(value) && value > 0 ? Math.floor(value) : maxTimeoutMs,
    getDefaultShellTimeoutMs(),
  );
}

// 【補足】LLM が渡す引数。command=実行するコマンド、timeout=ミリ秒、description=何をするかの短い説明、
// run_in_background=true ならバックグラウンドで実行し、完了は自動で通知される。
export interface PowerShellToolParams {
  command: string;
  timeout?: number;
  description?: string;
  run_in_background?: boolean;
}

// 【補足】LLM に渡すツール説明文（システムプロンプトの一部）を組み立てる。
// エディションに応じた構文の注意、コマンドの書き方のルール、Bash コマンドとの対応表、
// タイムアウト値などを含む。文字列はプロンプトそのものなので変更しないこと。
function getPowerShellDescription(edition: PowerShellEdition): string {
  const defaultTimeoutMs = getDefaultShellTimeoutMs();
  const maxTimeoutMs = getMaxShellTimeoutMs();
  const editionGuidance =
    edition === 'core'
      ? `This tool uses PowerShell 7+. Use && and || when commands depend on the previous command's success. Ternary expressions, ??, and ?. are supported. The default file encoding is UTF-8 without a BOM.`
      : `This tool uses Windows PowerShell 5.1. Do not use &&, ||, ternary expressions, ??, or ?.. For conditional chaining use \`A; if ($?) { B }\`; for unconditional chaining use \`A; B\`. Avoid \`2>&1\` with native executables because 5.1 can wrap stderr as NativeCommandError and set $? to false even when the executable exits successfully. Specify \`-Encoding utf8\` for files shared with other tools; ordinary tool commands default Out-File and redirection to UTF-8 with a BOM. Other cmdlets and scripts starting with declarations retain their own defaults. ConvertFrom-Json does not support -AsHashtable.`;

  return `Executes PowerShell commands with an optional timeout.

The working directory persists between calls, but PowerShell variables, functions, aliases, imported modules, and environment changes made inside a command do not. Use this tool for terminal operations such as git, npm, docker, native programs, and PowerShell cmdlets. Prefer the dedicated Read, Write, Edit, Grep, and Glob tools for file content and file discovery operations.

${editionGuidance}

Command rules:
- The tool already starts in the current working directory. Do not prepend Set-Location to every command.
- Verify a parent directory with Get-ChildItem before creating files or directories in it. Quote paths containing spaces.
- Make independent PowerShell calls in parallel. Chain dependent operations in one call.
- Outside quoted strings and here-strings, use semicolons rather than newlines to separate commands.
- Capture command output. Do not start interactive prompts or interfaces such as Read-Host, Get-Credential, Out-GridView, PromptForChoice, pause, or an editor-opening git command.
- For destructive cmdlets that would prompt, add -Confirm:$false only when the destructive operation was requested.

PowerShell syntax reminders:
- Variables use $, and the escape character is the backtick.
- Single-quoted strings are literal. Double-quoted strings expand variables and subexpressions; use \${name} when text immediately follows a variable name.
- Cmdlets use Verb-Noun names. Common aliases include ls/Get-ChildItem, cd/Set-Location, cat/Get-Content, and rm/Remove-Item.
- Pipelines pass objects. Use Select-Object, Where-Object, and ForEach-Object instead of assuming text-only pipelines.
- Environment variables use $env:NAME. Registry paths use Registry:: or HKLM:/HKCU: drives.
- Invoke a native executable whose path contains spaces with the call operator: & "C:\\Program Files\\tool.exe".

Common command translations:
- head/tail: Get-Content -Head/-Tail
- which: Get-Command
- touch an existing file: (Get-Item path).LastWriteTime = Get-Date; do not use New-Item -Force because it can truncate an existing file
- wc -l: Measure-Object -Line
- mkdir -p: New-Item -ItemType Directory -Force
- rm -rf: Remove-Item -Recurse -Force
- ln -s: New-Item -ItemType SymbolicLink -Path link -Target target
- chmod/chown: inspect and update the access control list with Get-Acl and Set-Acl
- /dev/null: $null
- inline environment variable: $env:NAME='value'; command
- shell control flow: use if/elseif/else, foreach, and try/catch/finally instead of Bash test, for, or trap syntax

For native programs with multiline arguments, prefer a single-quoted here-string. Its closing '@ marker must begin in column zero. Use a double-quoted here-string only when interpolation is required. Use --% only when PowerShell must stop parsing the remaining native arguments.

MSVC tools may only be available after initializing a Visual Studio developer shell. Run the developer-shell initialization and the dependent build command in the same PowerShell call because environment changes do not persist between calls.

-ErrorAction SilentlyContinue hides error output but does not guarantee a successful tool exit. To intentionally ignore a cmdlet error, use try { ... -ErrorAction Stop } catch {}.

The default timeout is ${Math.round(defaultTimeoutMs / 1000)} seconds and the maximum is ${Math.round(maxTimeoutMs / 1000)} seconds. Provide a short active-voice description. Large outputs may be truncated or saved to a file. Set run_in_background to start a long-running command in the background; completion is reported automatically, so do not poll. Avoid unnecessary sleep commands and sleep-based retry loops.

For git, create a new commit by default instead of amending. Before destructive git operations, consider a safer alternative. Do not bypass hooks or signing unless the user explicitly requests it.`;
}

// 【補足】ツール名・説明・引数の JSON Schema をまとめたツール宣言。timeout の上限はスキーマにも反映する。
function getPowerShellSchema(edition: PowerShellEdition) {
  const maxTimeoutMs = getMaxShellTimeoutMs();
  return {
    name: POWERSHELL_TOOL_NAME,
    description: getPowerShellDescription(edition),
    parametersJsonSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        command: {
          type: 'string',
          description: 'The PowerShell command to execute',
        },
        timeout: {
          type: 'number',
          minimum: 0,
          maximum: maxTimeoutMs,
          description: `Optional timeout in milliseconds. Maximum ${maxTimeoutMs}ms.`,
        },
        description: {
          type: 'string',
          description:
            'Clear, concise description of what this command does in active voice.',
        },
        run_in_background: {
          type: 'boolean',
          description: 'Set to true to run this command in the background.',
        },
      },
      required: ['command'],
    },
  };
}

// 【補足】バックグラウンドに移ったときに LLM へ返すメッセージ。理由（reason）ごとに文言を変える:
// model=LLM が run_in_background を指定、timeout=タイムアウト超過で自動移行、user=ユーザー操作で移行。
function formatBackgroundMessage(
  id: string,
  reason: BackgroundReason | undefined,
  outputPath?: string,
): string {
  const output = outputPath
    ? ` Output is being written to: ${outputPath}.`
    : '';
  switch (reason) {
    case 'model':
      return `PowerShell command is running in the background (task ${id}).${output}`;
    case 'timeout':
      return `PowerShell command exceeded its timeout and was moved to the background (task ${id}).${output}`;
    case 'user':
      return `PowerShell command was moved to the background by the user (task ${id}).${output}`;
    default:
      return `PowerShell command moved to the background (task ${id}).${output}`;
  }
}

// 【補足】終了コードを解釈し、エラー扱いにするか・どう説明するかを決める。
// 例: `where.exe foo` が 1 で終わるのは「見つからなかった」だけで失敗ではない。`git diff` の 1 は「差分あり」。
// 手順:
// 1. シグナル終了・終了コード不明・0 の場合は共通処理に任せる。
// 2. 最後のコマンド（lastPowerShellCommand）から実行ファイル名を取り出す（`&` や `.` の呼び出し演算子は除く）。
// 3. where.exe / fc.exe / diff.exe が 1 で終わった場合: 出力が何も無ければエラー、あれば「見つからない」「差分あり」。
// 4. 拡張子なしの where/fc/diff は PowerShell のエイリアス（Where-Object など）なので特別扱いしない。
// 5. git の場合はサブコマンド（-C/-c の値を読み飛ばして最初の非オプション引数）が diff/grep なら `git diff` 等として扱う。
// 6. 共通の interpretKnownShellExitStatus()（shell-exit-status.ts）で最終判定する。
export async function interpretPowerShellExitStatus(
  command: string,
  exitCode: number | null,
  signal: number | null,
  stdout = '',
  stderr = '',
): Promise<ShellExitStatusFields> {
  if (signal !== null || exitCode === null || exitCode === 0)
    return interpretKnownShellExitStatus(undefined, exitCode, signal);
  // Result interpretation is independent of permission analysis. In particular,
  // a restricted host may execute an approved command but prohibit AST parsing.
  // 結果の解釈は権限の解析とは独立している。特に、制限された環境（ホスト）では承認済みコマンドの
  // 実行はできても AST（構文木）解析が禁止されている場合がある（だからここでは簡易的な文字列解析を使う）。
  const lastCommand = lastPowerShellCommand(command)
    .trim()
    .replace(/^[&.]\s+/u, '');
  const token = /^(?:"[^"]*"|'[^']*'|\S+)/u.exec(lastCommand)?.[0] ?? '';
  const executableName = path.win32
    .basename(token.replace(/^["']|["']$/gu, ''))
    .toLowerCase();
  let key: string | undefined = executableName.replace(
    /\.(?:exe|cmd|bat)$/u,
    '',
  );
  if (
    exitCode === 1 &&
    executableName.endsWith('.exe') &&
    ['where', 'fc', 'diff'].includes(key)
  ) {
    if (!stdout.trim() && !stderr.trim()) return { isError: true };
    return {
      returnCodeInterpretation:
        key === 'where' ? 'No matching files found' : 'Files differ',
    };
  }
  // Bare fc/diff/where are PowerShell aliases, not the native executables.
  // 拡張子なしの fc/diff/where は PowerShell のエイリアスであり、ネイティブ実行ファイルではない。
  if (['where', 'fc', 'diff'].includes(key)) key = undefined;
  if (key === 'git') {
    const args = lastCommand.slice(token.length).trim().split(/\s+/u);
    key = undefined;
    for (let index = 0; index < args.length; index++) {
      const argument = args[index];
      if (argument === '-C' || argument === '-c') {
        index++;
        continue;
      }
      if (argument.startsWith('-')) continue;
      if (argument === 'diff' || argument === 'grep') key = `git ${argument}`;
      break;
    }
  }
  return interpretKnownShellExitStatus(key, exitCode, signal);
}

/** Lightweight result attribution only; never use this to authorize a command. （結果を対応付けるための軽量な処理にすぎない。コマンドの許可判定には絶対に使わないこと） */
// 【補足】コマンド文字列を `;` `|` 改行 `&&`（およびコマンド途中の単独 `&`）で区切り、最後の空でない区間を返す。
// 引用符（'...' / "..."、" 内ではバッククォートでのエスケープ）の中の区切り文字は無視し、
// `#` から行末まではコメントとして除外する。厳密な構文解析ではないので、セキュリティ判定に使うと
// 細工されたコマンドで誤判定されうる（だから上のような注意書きがある）。
// `findLast` は ES2023 の配列メソッドで、条件を満たす最後の要素を返す。
function lastPowerShellCommand(source: string): string {
  const segments: string[] = [];
  let start = 0;
  let quote: "'" | '"' | undefined;
  for (let index = 0; index < source.length; index++) {
    const char = source[index];
    if (quote) {
      if (quote === '"' && char === '`') index++;
      else if (char === quote) quote = undefined;
      continue;
    }
    if (char === '#' && (index === 0 || /[ \t\r\n]/u.test(source[index - 1]))) {
      segments.push(source.slice(start, index));
      while (index + 1 < source.length && !/[\r\n]/u.test(source[index + 1]))
        index++;
      start = index + 1;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    if (
      /[;|\r\n]/u.test(char) ||
      (char === '&' &&
        (source[index + 1] === '&' ||
          (/[ \t]/u.test(source[index - 1] ?? '') &&
            source.slice(start, index).trim() !== '')))
    ) {
      segments.push(source.slice(start, index));
      if (char === '&' && source[index + 1] === '&') index++;
      start = index + 1;
    }
  }
  segments.push(source.slice(start));
  return segments.findLast((segment) => segment.trim()) ?? source;
}

// 【補足】実行結果の出力が一時ファイルに書き出されている（大きな出力）場合、それをプロジェクトの
// 一時ディレクトリ配下のセッション別フォルダに移動し、上限サイズ（SHELL_PERSISTED_OUTPUT_MAX_BYTES）で切り詰める。
// LLM には「全出力はこのパスに保存した」と伝え、必要なら Read ツールで読ませる。
// rename が失敗（別ドライブ間の移動など）したらコピー + 削除で代替する。失敗しても空オブジェクトを返すだけ。
async function persistLargeOutput(
  context: AgentLoopContext,
  sessionId: string,
  result: ShellExecutionResult,
): Promise<{ path?: string; size?: number }> {
  if (!result.outputFilePath || !result.outputFileSize) return {};
  try {
    const projectTempDir = context.config.storage.getProjectTempDir();
    if (!projectTempDir) return {};
    const outputDirectory = path.join(
      projectTempDir,
      TOOL_OUTPUTS_DIR,
      `session-${sanitizeFilenamePart(sessionId)}`,
    );
    await fs.mkdir(outputDirectory, { recursive: true });
    const destination = path.join(
      outputDirectory,
      path.basename(result.outputFilePath),
    );
    try {
      await fs.rename(result.outputFilePath, destination);
    } catch {
      await fs.copyFile(result.outputFilePath, destination);
      await fs.unlink(result.outputFilePath).catch(() => undefined);
    }
    if (result.outputFileSize > SHELL_PERSISTED_OUTPUT_MAX_BYTES) {
      await fs.truncate(destination, SHELL_PERSISTED_OUTPUT_MAX_BYTES);
    }
    return {
      path: destination,
      size: Math.min(result.outputFileSize, SHELL_PERSISTED_OUTPUT_MAX_BYTES),
    };
  } catch (error) {
    runLogger.warn('[PowerShellTool] Failed to persist large output', {
      error: error instanceof Error ? error.message : String(error),
    });
    return {};
  }
}

// 【補足】PowerShell ツール 1 回分の呼び出し。execute（旧経路）と executeWithContext（ToolUseContext 付き）の
// 両方から executeInternal() に集約する。
class PowerShellToolInvocation extends BaseToolInvocation<
  PowerShellToolParams,
  ToolResult
> {
  constructor(
    private readonly context: AgentLoopContext,
    params: PowerShellToolParams,
    private readonly edition: PowerShellEdition,
    toolName?: string,
    toolDisplayName?: string,
    private readonly prepareEnvironment?: PrepareShellEnvironment,
  ) {
    super(params, toolName, toolDisplayName);
  }

  getDescription(): string {
    return this.params.description?.trim() || this.params.command;
  }

  override getDisplayTitle(): string {
    return this.params.command;
  }

  // 【補足】承認ダイアログなどに出す補足説明。改行を除いた description、現在の作業ディレクトリ、
  // バックグラウンド実行かどうかを 1 行にまとめる。
  override getExplanation(): string {
    const description = this.params.description
      ?.replace(/[\r\n]+/gu, ' ')
      .trim();
    return `${description ? `(${description}) ` : ''}[current working directory ${getCwd()}]${this.params.run_in_background ? ' [background]' : ''}`;
  }

  execute(
    signal: AbortSignal,
    updateOutput?: (output: ToolLiveOutput) => void,
    options?: ExecuteOptions,
  ): Promise<ToolResult> {
    return this.executeInternal(signal, updateOutput, options);
  }

  override executeWithContext(context: ToolUseContext): Promise<ToolResult> {
    return this.executeInternal(
      context.signal,
      context.updateOutput,
      context.options,
      context,
    );
  }

  // 【補足】実行本体。おおまかな流れ:
  // 1. 既に中断されていれば「開始前にキャンセル」の結果を返す。
  // 2. シェル実行設定を用意し、ツール固有の環境準備（prepareEnvironment）があればセッション既定の代わりに使う。
  // 3. Bash ツールと Monitor ツールが有効なのに 25 秒以上の前景 sleep をしようとしたら拒否する
  //    （待ち合わせは Monitor か run_in_background を使わせる）。
  // 4. タイムアウトを決め、自動バックグラウンド化してよいコマンドか判定する。
  // 5. 対話モードで、書き込みの可能性があるコマンドなら、既知ファイルの状態を事前にスナップショットする
  //    （実行後に「Read 済みファイルが変更された」ことを LLM に伝えるため）。
  // 6. ShellExecutionService.execute() で起動し、出力イベントを受け取る。
  // 7. ユーザー中断時は、自動バックグラウンド可能ならバックグラウンドへ移し、そうでなければ kill する。
  // 8. 一定時間（SHELL_PROGRESS_THRESHOLD_MS）以内に終わらなければ、ライブ出力の表示を有効にする。
  // 9. 結果がバックグラウンド化ならその旨を、完了なら stdout/stderr/終了状態などを整形して返す。
  private async executeInternal(
    signal: AbortSignal,
    updateOutput?: (output: ToolLiveOutput) => void,
    options?: ExecuteOptions,
    toolUseContext?: ToolUseContext,
  ): Promise<ToolResult> {
    if (signal.aborted) {
      const data = {
        stdout: '',
        stderr: '',
        interrupted: true,
        isError: true,
        isImage: false,
      };
      return {
        llmContent: 'PowerShell command was cancelled before it could start.',
        returnDisplay: 'PowerShell command cancelled.',
        data,
        toolUseResult: data,
        isError: true,
      };
    }

    const originalConfig = options?.shellExecutionConfig;
    const preparationConfig = {
      ...originalConfig,
      sessionContext: originalConfig?.sessionContext ?? this.context.config,
      sanitizationConfig: originalConfig?.sanitizationConfig ?? this.context.config.sanitizationConfig,
    };
    const shellExecutionConfig = {
      ...originalConfig,
      // Tool preparation replaces the session default; do not run both.
      // ツール側の環境準備はセッション既定のものを置き換える。両方を実行してはいけない。
      environmentPreparation: await this.prepareEnvironment?.(preparationConfig, {
        command: this.params.command,
        context: toolUseContext,
      }) ?? originalConfig?.environmentPreparation,
    };
    const sessionId =
      toolUseContext?.sessionId ??
      this.context.config.getSessionId() ??
      'default';
    const suppressBackground =
      toolUseContext?.internalExecutionOwner?.disableShellAutoBackground ===
      true;
    const requestedBackground =
      this.params.run_in_background === true && !suppressBackground;
    const registry = (toolUseContext?.agentLoopContext ?? this.context)
      .toolRegistry;
    // 【補足】最初の文が `Start-Sleep 30` / `sleep -Seconds 30` のような単純な sleep かを正規表現で調べる。
    const firstStatement = this.params.command
      .trim()
      .split(/[;|&\r\n]/u)[0]
      .trim();
    const sleep =
      /^(?:start-sleep|sleep)(?:\s+-s(?:econds)?)?\s+(\d+(?:\.\d*)?)\s*$/iu.exec(
        firstStatement,
      );
    if (
      toolUseContext?.invocationOrigin !== 'user-shell' &&
      !suppressBackground &&
      !this.params.run_in_background &&
      registry?.hasToolEnabled(SHELL_TOOL_NAME) &&
      registry.hasToolEnabled(MONITOR_TOOL_NAME) &&
      sleep &&
      Number(sleep[1]) >= 25
    ) {
      const message =
        'Long foreground sleeps are not supported when Monitor is available. Use Monitor to watch a condition, or run_in_background to wait for a command. Do not chain shorter sleeps to bypass this check.';
      return {
        llmContent: message,
        returnDisplay: message,
        isError: true,
        error: { message, type: ToolErrorType.INVALID_TOOL_PARAMS },
      };
    }
    const defaultTimeoutMs = getDefaultShellTimeoutMs();
    const maxTimeoutMs = getMaxShellTimeoutMs();
    const timeoutMs = Math.min(
      Math.max(this.params.timeout || defaultTimeoutMs, 0),
      maxTimeoutMs,
    );
    const autoBackground =
      !requestedBackground &&
      !suppressBackground &&
      (await isPowerShellAutoBackgroundAllowed(this.params.command));

    // 【補足】出力イベントで更新される最新の出力・行数・バイト数。progressEnabled になるまでは UI に流さない
    // （すぐ終わるコマンドで表示がちらつかないようにするため）。
    let cumulativeOutput = '';
    let latestLines = 0;
    let latestBytes = 0;
    let progressEnabled = false;

    // 【補足】ユーザーが直接打ったシェルコマンド（user-shell）ではファイル変更の追跡をしない。
    // スナップショットは、前景実行・対話モード・ACP モードでない・読み取り専用でない場合だけ取る。
    const fileStateCache =
      toolUseContext?.invocationOrigin === 'user-shell'
        ? undefined
        : (toolUseContext?.fileReadState ?? this.context.fileReadState);
    const watchedFiles =
      fileStateCache &&
      !requestedBackground &&
      this.context.config.isInteractive() &&
      !this.context.config.getAcpMode() &&
      !isPowerShellReadOnlyCached(this.params.command, { cwd: getCwd() })
        ? await snapshotKnownShellFileState(fileStateCache, signal)
        : [];

    const taskId = createLocalBashTaskId();
    const handle = await ShellExecutionService.execute(
      this.params.command,
      getCwd(),
      (event: ShellOutputEvent) => {
        if (event.type !== 'data') return;
        cumulativeOutput = event.chunk;
        latestLines = event.totalLines ?? latestLines;
        latestBytes = event.totalBytes ?? latestBytes;
        if (progressEnabled && updateOutput) {
          updateOutput({
            isShellLiveOutput: true,
            output: cumulativeOutput,
            totalLines: latestLines,
            totalBytes: latestBytes,
          });
        }
      },
      signal,
      {
        ...shellExecutionConfig,
        shellType: 'powershell',
        taskId,
        taskKind: 'bash',
        taskDescription: this.params.description,
        ownerAgentId: toolUseContext?.agentId,
        toolUseId: toolUseContext?.callId,
        startInBackground: requestedBackground
          ? { reason: 'model' }
          : undefined,
        preventCwdChanges:
          requestedBackground ||
          shellExecutionConfig?.preventCwdChanges === true,
        absoluteTimeout: timeoutMs,
        autoBackgroundOnTimeout: autoBackground,
        originalCommand: this.params.command,
        sessionId,
        sanitizationConfig:
          shellExecutionConfig?.sanitizationConfig ??
          this.context.config.sanitizationConfig,
        preserveStdoutAndStderr: true,
        completionBehavior: suppressBackground
          ? 'silent'
          : shellExecutionConfig?.completionBehavior,
      },
    );

    if (handle.pid !== undefined) {
      options?.setExecutionIdCallback?.(handle.pid);
    }

    // 【補足】中断（abort）時のハンドラー。理由が 'interrupt'（ユーザーの割り込み）で、プロセスがまだ動いている
    // 場合だけ処理する。自動バックグラウンドが許されるコマンドなら停止せずバックグラウンドへ移す。
    const executionId = handle.pid;
    const onInterrupt = (): void => {
      if (
        signal.reason !== 'interrupt' ||
        executionId === undefined ||
        !ShellExecutionService.isActive(executionId)
      ) {
        return;
      }
      if (autoBackground) {
        ShellExecutionService.background(
          executionId,
          sessionId,
          this.params.command,
          'user',
          taskId,
        );
      } else {
        void ShellExecutionService.kill(executionId).catch((error: unknown) => {
          runLogger.warn('[PowerShellTool] Interrupt kill failed', {
            executionId,
            error: String(error),
          });
        });
      }
    };
    if (!requestedBackground) {
      signal.addEventListener('abort', onInterrupt, { once: true });
    }

    // 【補足】Promise.race で「実行完了」と「しきい値時間経過」のどちらが先かを競わせる。
    // しきい値を過ぎたらライブ出力を有効にし、それまでの出力をまとめて UI に送る。
    // timer.unref() は、このタイマーだけが残っていても Node.js プロセスの終了を妨げないようにする指定。
    if (!requestedBackground) {
      let thresholdTimer: ReturnType<typeof setTimeout> | undefined;
      const earlyResult = await Promise.race([
        handle.result,
        new Promise<null>((resolve) => {
          thresholdTimer = setTimeout(
            () => resolve(null),
            SHELL_PROGRESS_THRESHOLD_MS,
          );
          thresholdTimer.unref();
        }),
      ]);
      if (earlyResult !== null) {
        clearTimeout(thresholdTimer);
      } else {
        progressEnabled = true;
        if (updateOutput && cumulativeOutput) {
          updateOutput({
            isShellLiveOutput: true,
            output: cumulativeOutput,
            totalLines: latestLines,
            totalBytes: latestBytes,
          });
        }
      }
    }

    const result = await handle.result;
    signal.removeEventListener('abort', onInterrupt);
    if (result.backgrounded) {
      const outputPath = result.pid
        ? ShellExecutionService.getOutputFilePath(result.pid)
        : undefined;
      const message = formatBackgroundMessage(
        taskId,
        result.backgroundReason,
        outputPath,
      );
      const data = {
        stdout: result.stdout ?? '',
        stderr: result.stderr ?? '',
        interrupted: false,
        backgroundTaskId: taskId,
        backgroundReason: result.backgroundReason,
        ...(result.backgroundReason === 'user'
          ? { backgroundedByUser: true }
          : {}),
        ...(result.backgroundReason === 'timeout'
          ? { timedOutAfterMs: timeoutMs }
          : {}),
        pid: result.pid,
        command: this.params.command,
        initialOutput: result.output,
        totalLines: latestLines,
        totalBytes: latestBytes,
      };
      return {
        llmContent: `${message}${result.output ? `\nInitial output:\n${result.output}` : ''}`,
        returnDisplay: message,
        data,
        toolUseResult: data,
      };
    }

    // 【補足】ここからは前景で完了した場合の結果整形。stdout の先頭の改行 1 つと末尾の空白を除き、
    // 起動失敗/実行失敗のメッセージを stderr に追記する。コマンドが作業ディレクトリをワークスペース外へ
    // 移した場合は元に戻し、その旨を stderr に付け加える。
    const stdout = (result.stdout ?? '').replace(/^\r?\n/u, '').trimEnd();
    const executionFailure = result.error
      ? `PowerShell ${result.pid === undefined ? 'could not start' : 'execution failed'}: ${result.error.message}`
      : undefined;
    let stderr = [result.stderr?.trim(), executionFailure]
      .filter(Boolean)
      .join('\n');
    if (
      !shellExecutionConfig?.preventCwdChanges &&
      resetCwdIfOutsideWorkspace(this.context.config.getWorkspaceContext())
    ) {
      stderr = stdErrAppendShellResetMessage(stderr);
    }

    const persisted = await persistLargeOutput(this.context, sessionId, result);
    const exitStatus: ShellExitStatusFields =
      result.error || result.aborted
        ? { isError: true }
        : await interpretPowerShellExitStatus(
            this.params.command,
            result.exitCode,
            result.signal,
            stdout,
            stderr,
          );
    const interrupted = result.aborted;
    const data = {
      stdout,
      stderr,
      interrupted,
      ...(result.timedOut ? { timedOut: true } : {}),
      ...exitStatus,
      isImage: false,
      ...(persisted.path ? { persistedOutputPath: persisted.path } : {}),
      ...(persisted.size ? { persistedOutputSize: persisted.size } : {}),
      ...(result.exitCode !== null ? { exitCode: result.exitCode } : {}),
    };

    // 【補足】事前スナップショットと比較して、Read 済みファイルがコマンドで変更されていればヒント文を作る。
    const fileChangeHint =
      fileStateCache && !signal.aborted
        ? await shellChangedFilesHint(
            watchedFiles,
            fileStateCache,
            this.context.config,
            {
              ...toolUseContext,
              signal,
              agentLoopContext:
                toolUseContext?.agentLoopContext ?? this.context,
            },
          )
        : undefined;
    const content = [
      fileChangeHint,
      `stdout:\n${stdout || '(empty)'}`,
      `stderr:\n${stderr || '(empty)'}`,
      shellStatusText(exitStatus, result.exitCode, result.signal),
      interrupted ? '[Command was interrupted]' : '',
      persisted.path && persisted.size
        ? `Full output (${formatFileSize(persisted.size)}) saved to: ${persisted.path}`
        : '',
    ]
      .filter(Boolean)
      .join('\n');
    // 【補足】失敗時はどの段階（起動・タイムアウト・キャンセル・実行）で失敗したかをログに残す。
    const failed = exitStatus.isError === true;
    if (failed) {
      runLogger.warn('[PowerShellTool] Execution failed', {
        taskId,
        toolUseId: toolUseContext?.callId,
        edition: this.edition,
        phase:
          result.error && result.pid === undefined
            ? 'startup'
            : result.timedOut
              ? 'timeout'
              : result.aborted
                ? 'cancelled'
                : 'execution',
        exitCode: result.exitCode,
        signal: result.signal,
        errorCode: (result.error as NodeJS.ErrnoException | null)?.code,
      });
    }
    const display = [stdout, stderr].filter(Boolean).join('\n') || content;

    return {
      llmContent: content,
      returnDisplay: display,
      data,
      toolUseResult: data,
      ...(failed
        ? {
            isError: true,
            error: {
              message:
                executionFailure ??
                (result.aborted
                  ? 'PowerShell command was interrupted.'
                  : `PowerShell command exited with code ${String(result.exitCode)}.`),
              type: ToolErrorType.SHELL_EXECUTE_ERROR,
            },
          }
        : {}),
    };
  }
}

// 【補足】PowerShell のツール定義。モデル専用（MODEL_ONLY_HINTS）。Kind.Execute。
// configurationName は設定ファイル上でこのツールを指す名前。
export class PowerShellTool extends BaseDeclarativeTool<
  PowerShellToolParams,
  ToolResult
> {
  static readonly Name = POWERSHELL_TOOL_NAME;
  override readonly configurationName = 'PowerShellTool';

  override get exposureHints() {
    return MODEL_ONLY_HINTS;
  }

  private readonly cachedSchema: ReturnType<typeof getPowerShellSchema>;

  constructor(
    protected readonly context?: AgentLoopContext,
    readonly edition: PowerShellEdition = 'core',
  ) {
    const schema = getPowerShellSchema(edition);
    super(
      schema.name,
      schema.name,
      schema.description,
      Kind.Execute,
      schema.parametersJsonSchema,
      false,
      true,
    );
    this.cachedSchema = schema;
  }

  // 【補足】設定（セッションのコンテキスト）に紐付いているか。context なしで作られた定義だけのインスタンスもありうる。
  get isBoundToConfig(): boolean {
    return this.context !== undefined;
  }

  bindToConfig(
    config: Config,
    edition: PowerShellEdition = this.edition,
  ): PowerShellTool {
    return new PowerShellTool(config, edition);
  }

  // 【補足】呼び出し時のコンテキストの config がこのインスタンスのものと異なる場合（別セッション/サブエージェント等）は、
  // その config に紐付けた新しいインスタンスで build し直す。セッション間で設定が混ざらないようにするため。
  override build(
    params: PowerShellToolParams,
    context?: ToolUseContext,
  ): ToolInvocation<PowerShellToolParams, ToolResult> {
    if (context?.config && this.context?.config !== context.config) {
      return this.bindToConfig(context.config).build(params, context);
    }
    return super.build(params, context);
  }

  // 【補足】ツール固有の実行環境準備のフック。既定では何もしない（undefined）。サブクラスで上書きする想定【推測】。
  async prepareEnvironment(
    _config: ShellSpawnPreparationConfig,
    _invocation?: ShellEnvironmentInvocation,
  ): Promise<ShellEnvironmentPreparation | undefined> {
    return undefined;
  }

  // 【補足】ツール結果として会話に入れる最大文字数。
  override get maxResultSizeChars(): number {
    return 30_000;
  }

  // 【補足】読み取り専用と判定できたコマンドだけ並行実行可・非破壊とする。判定できなければ安全側（並行不可・破壊的）。
  override isConcurrencySafe(input?: PowerShellToolParams): boolean {
    if (!input) return false;
    return isPowerShellReadOnlyCached(input.command, { cwd: getCwd() });
  }

  override isDestructive(input?: PowerShellToolParams): boolean {
    return input
      ? !isPowerShellReadOnlyCached(input.command, { cwd: getCwd() })
      : true;
  }

  // 【補足】ユーザーが割り込んだときの既定動作はバックグラウンドへの移行（kill ではない）。
  override interruptBehavior(): InterruptBehavior {
    return 'background';
  }

  protected override validateToolParamValues(
    params: PowerShellToolParams,
  ): string | null {
    if (!params.command.trim()) return 'Command cannot be empty.';
    if (
      params.timeout !== undefined &&
      (!Number.isFinite(params.timeout) || params.timeout < 0)
    ) {
      return 'Timeout must be a finite, non-negative number.';
    }
    // CRLF is a visible line break; a lone CR can conceal text in the dialog.
    // CRLF は目に見える改行だが、単独の CR は（行頭に戻って上書き表示されるため）ダイアログ上でテキストを隠せてしまう。
    // 【補足】タブ（9）と LF（10）以外の制御文字（C0: 0〜31、C1: 127〜159）を含むコマンドは拒否する。
    for (const character of params.command.replaceAll('\r\n', '\n')) {
      const codePoint = character.codePointAt(0)!;
      if (
        (codePoint < 32 && codePoint !== 9 && codePoint !== 10) ||
        (codePoint >= 127 && codePoint <= 159)
      ) {
        return `Command contains control character U+${codePoint
          .toString(16)
          .toUpperCase()
          .padStart(4, '0')}, which may be invisible in the permission dialog.`;
      }
    }
    return null;
  }

  // 【補足】呼び出しオブジェクトを作る。context が無いインスタンスでは実行できないので例外。
  // prepareEnvironment.bind(this) は、メソッドを関数として渡しても this がこのインスタンスを指すよう固定する
  // （JS では関数として切り出すと this が失われるため）。
  protected createInvocation(
    params: PowerShellToolParams,
    toolName?: string,
    toolDisplayName?: string,
  ): ToolInvocation<PowerShellToolParams, ToolResult> {
    if (!this.context) {
      throw new Error('PowerShellTool requires a tool context with a session config');
    }
    return new PowerShellToolInvocation(
      this.context,
      params,
      this.edition,
      toolName,
      toolDisplayName,
      this.prepareEnvironment.bind(this),
    );
  }

  override getSchema() {
    return this.cachedSchema;
  }

  override toClassifierInput(input: PowerShellToolParams): unknown {
    return input.command;
  }
}
