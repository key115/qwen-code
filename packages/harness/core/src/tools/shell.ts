/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// - モデル（LLM）がシェルコマンドを実行するための Shell（Bash）ツール本体。
// - 主な責務:
//   1. 作業ディレクトリ（cwd）の解決と、ワークスペース外に出た場合のリセット。
//   2. フォアグラウンド / バックグラウンド / PTY（疑似端末）のどれで実行するかの判断。
//   3. ../services/shellExecutionService.ts の ShellExecutionService に実際の起動を任せ、
//      途中出力を UI へ流す（updateOutput）。
//   4. 結果（完了・キャンセル・バックグラウンド化）を ./shell-result.ts の型・整形関数でまとめ、
//      モデル向けテキスト（llmContent）と UI 表示（returnDisplay）を作る。
//   5. 大きな出力のディスク退避、出力の要約（summarize 設定時）、ファイル読み取り状態キャッシュとの連携
//      （cat/sed/head 等で読んだファイルを「読んだ」扱いにする、変更されたファイルを知らせる）。
// - ツール登録は config 側（ShellTool をレジストリに登録）で行われ、CodeMode からは shellContract 経由で呼ばれる。
// - 権限判定（読み取り専用コマンドかどうか）は ./shell-permissions/ 配下を使う。

import { shellContract } from '../codemode/contracts.js';
import type { Config } from '../config/config.js';
import { parse as parseShell } from 'shell-quote';
import type {
  PrepareShellEnvironment,
  ShellEnvironmentInvocation,
} from './shell-environment.js';
import type {
  ShellEnvironmentPreparation,
  ShellSpawnPreparationConfig,
} from '../services/shellSpawnPreparation.js';
import {
  normalizeFileStateContent,
  trackFileStateResult,
  type FileStateCache,
} from '../utils/fileStateCache.js';
import fs from 'node:fs';
import path from 'node:path';
import { runLogger } from '../utils/runLogger.js';
import { truncateString } from '../utils/textUtils.js';
import { ToolErrorType } from './tool-error.js';
import {
  BaseDeclarativeTool,
  BaseToolInvocation,
  Kind,
  type ToolInvocation,
  type ToolResult,
  type ToolLiveOutput,
  type ExecuteOptions,
  isShellLiveOutput,
} from './tools.js';

import { getErrorMessage } from '../utils/errors.js';
import { summarizeToolOutput } from '../utils/summarizer.js';
import {
  ShellExecutionService,
  type ShellExecutionConfig,
  type ShellOutputEvent,
} from '../services/shellExecutionService.js';
import {
  getCwd,
  runWithShellSession,
  getOriginalCwd,
  resolveShellCwd,
  setCwdAndNotify,
} from '../utils/Shell.js';
import {
  resetCwdIfOutsideWorkspace,
  stdErrAppendShellResetMessage,
} from '../utils/cwd-reset.js';
import type { BackgroundReason } from '../services/executionLifecycleService.js';
import {
  getCommandRoots,
  getBashClampCommandSegments,
  initializeShellParsers,
  stripShellWrapper,
} from '../utils/shell-utils.js';
import { SHELL_TOOL_NAME } from './tool-names.js';
import type { InterruptBehavior, ToolUseContext } from './tool-types.js';
import {
  getShellDeclaration,
  defaultTimeoutMs,
  maxTimeoutMs,
  defaultBackgroundTimeoutMs,
  maxBackgroundTimeoutMs,
  longBashSleepSeconds,
} from './definitions/dynamic-declaration-helpers.js';
import type { AgentLoopContext } from '../config/agent-loop-context.js';
import { checkReadOnlyShellCommand } from './shell-permissions/shellReadOnlyValidation.js';
import { executeBashPtyCommand } from './bash-pty.js';
import {
  isBashPtyToolsEnabled,
  ENV_ENABLE_BASH_PTY_TOOLS,
} from './bash-pty-feature-gate.js';
import {
  formatCompletedShellModelContent,
  formatShellExecutionOutput,
  formatShellTerminationReason,
  persistShellOutput,
  prependCompletedShellFailureStatus,
  SHELL_INLINE_OUTPUT_MAX_BYTES,
  SHELL_PROGRESS_THRESHOLD_MS,
  shellOutputBody,
  type PersistedShellOutput,
  type ShellToolExecutionData,
} from './shell-result.js';
import { interpretShellExitStatus } from './shell-exit-status.js';
import {
  getCustomContextFromContext,
  getSessionIdFromContext,
  snapshotCustomContext,
} from '../utils/sessionIdContext.js';
import { createLocalBashTaskId } from '../tasks/task-id.js';
import { getToolCallContext } from '../utils/toolCallContext.js';
import { resolvePromptBundleForModel } from '../prompts/bundle-resolver.js';
import {
  shellChangedFilesHint,
  snapshotShellFileState,
} from './shell-file-state.js';

// 【補足】途中出力の UI 更新間隔（ミリ秒）。外部から参照するために export されている。
export const OUTPUT_UPDATE_INTERVAL_MS = 1000;

/**
 * Initial wait before showing progress UI for foreground commands.
 * Commands completing within this window skip progress display entirely,
 * avoiding UI flicker for short commands.
 *
 * 日本語
 * フォアグラウンドのコマンドで、進捗 UI を表示し始めるまでの初期待ち時間。
 * この時間内に完了したコマンドは進捗表示を一切出さないので、短いコマンドで UI がちらつくのを防げる。
 */
export { SHELL_PROGRESS_THRESHOLD_MS } from './shell-result.js';
// 【補足】タイムアウト時に自動でバックグラウンドへ移さないコマンド（先頭コマンド名で判定）。
// sleep をバックグラウンドへ逃がしても意味が無い（単に待っているだけ）ため。
const DISALLOWED_AUTO_BACKGROUND_COMMANDS = new Set(['sleep']);
// 【補足】sleep の時間単位サフィックス（s/m/h/d）を秒に換算する表。
const SLEEP_UNIT_SECONDS: Readonly<Record<string, number>> = {
  s: 1,
  m: 60,
  h: 3600,
  d: 86400,
};

// 【補足】バックグラウンド実行中の出力ファイルパスがあれば、その案内文を返す（無ければ空文字）。
function formatOutputInfo(pid: number | undefined): string {
  if (!pid) return '';
  const outputPath = ShellExecutionService.getOutputFilePath(pid);
  return outputPath ? ` Output is being written to: ${outputPath}` : '';
}

// 【補足】バックグラウンド化した理由ごとに、モデル/ユーザー向けの案内文を作る。
//   user    = ユーザーが手動でバックグラウンドへ移した
//   model   = モデルが run_in_background=true で起動した（完了時に通知される、途中経過は出力ファイルを Read）
//   timeout = タイムアウトを超えたので自動でバックグラウンドへ移した
//   auto    = 長い sleep で始まるコマンドなどを自動でバックグラウンド起動した
function formatBackgroundMessage(
  taskId: string,
  reason: BackgroundReason | undefined,
  outputInfo = '',
): string {
  switch (reason) {
    case 'user':
      return `Command was manually moved to background by the user (ID: ${taskId}).${outputInfo} Use /tasks to view.`;
    case 'model':
      return `Command running in background with ID: ${taskId}.${outputInfo} You will be notified when it completes.${outputInfo ? ' To check interim output, use Read on that file path.' : ''}`;
    case 'timeout':
      return `Command exceeded its timeout and was moved to background (ID: ${taskId}).${outputInfo} Use /tasks to view.`;
    case 'auto':
      return `Command was automatically moved to background (ID: ${taskId}).${outputInfo} You will be notified when it completes. Use /tasks to view.`;
    default:
      return `Command moved to background (ID: ${taskId}).${outputInfo} Use /tasks to view.`;
  }
}

// 【補足】途中出力オブジェクトから行数・バイト数だけを取り出す（文字列のみの出力なら空オブジェクト）。
function extractLiveOutputStats(
  output: ToolLiveOutput,
): { totalLines?: number; totalBytes: number } | Record<string, never> {
  return isShellLiveOutput(output)
    ? { totalLines: output.totalLines, totalBytes: output.totalBytes }
    : {};
}

// 【補足】タイムアウト時に自動バックグラウンド化してよいか。先頭コマンドが解析できなければ許可、
// sleep なら不許可。
function shouldAutoBackgroundOnTimeout(command: string): boolean {
  const rootCommand = getCommandRoots(command, 'bash')[0];
  if (!rootCommand) {
    return true;
  }
  return !DISALLOWED_AUTO_BACKGROUND_COMMANDS.has(rootCommand);
}

// 【補足】コマンドが「長い sleep」で始まるか（例: `sleep 300 && make test`）。該当すれば最初から
// バックグラウンドで起動する（フォアグラウンドで何分も待たせないため）。閾値は longBashSleepSeconds。
function startsWithLongSleep(command: string): boolean {
  // Only recognize a simple leading sleep with a literal duration.
  // 先頭にある単純な sleep（時間がリテラルで書かれているもの）だけを認識する。
  // 【補足】正規表現の意味: `sleep`、任意の `--`、引用符付きでもよい数値（小数可）と単位 [smhd]、
  // その後に `&&`・`||`・`;`・改行・行末・コメント（#）のいずれかが続く。`$VAR` などは対象外。
  const match =
    /^sleep[ \t]+(?:--[ \t]+)?(?<quote>['"]?)(?<duration>\d+(?:\.\d*)?|\.\d+)(?<unit>[smhd]?)\k<quote>(?=[ \t]*(?:&&|\|\||[;\r\n]|$)|[ \t]+#)/u.exec(
      command,
    );
  if (!match?.groups) return false;
  const { duration, unit } = match.groups;
  const seconds = Number(duration) * (SLEEP_UNIT_SECONDS[unit] ?? 1);
  return Number.isFinite(seconds) && seconds >= longBashSleepSeconds;
}

// 【補足】作業ディレクトリが存在しない（またはディレクトリでない）ときのエラー結果。
function workingDirectoryError(requestedPath: string): ToolResult {
  const message = `Working directory does not exist or is not a directory: ${requestedPath}`;
  return {
    llmContent: message,
    returnDisplay: message,
    error: {
      message,
      type: ToolErrorType.EXECUTION_FAILED,
    },
  };
}

// ============================================================================

// 【補足】Shell ツールの引数。
//   command           実行するコマンド
//   risk              モデルが付ける「危険度」のシグナル（ルーティング用）
//   description       コマンドの説明（UI 表示用）
//   run_in_background バックグラウンドで実行するか
//   timeout           タイムアウト（ミリ秒、上限 maxTimeoutMs）
//   pty/cols/rows     疑似端末（PTY）で対話的に実行する場合の指定と端末サイズ
//   wait_ms/idle_ms   PTY 実行時の初回スナップショットまでの待ち時間など
export interface ShellToolParams {
  command: string;
  risk?: boolean;
  description?: string;
  run_in_background?: boolean;
  timeout?: number;
  pty?: boolean;
  cols?: number;
  rows?: number;
  wait_ms?: number;
  idle_ms?: number;
}

// 【補足】Shell ツールの 1 回の呼び出し。context（AgentLoopContext）には Config やファイル読み取り状態が入る。
// prepareEnvironment は環境変数などの起動前準備を差し込むためのフック（ShellTool から渡される）。
export class ShellToolInvocation extends BaseToolInvocation<
  ShellToolParams,
  ToolResult
> {
  constructor(
    private readonly context: AgentLoopContext,
    params: ShellToolParams,
    _toolName?: string,
    _toolDisplayName?: string,
    private readonly prepareEnvironment?: PrepareShellEnvironment,
  ) {
    super(params, _toolName, _toolDisplayName);
  }

  private getContextualDetails(): string {
    let details = `[current working directory ${runWithShellSession(this.context.config, getCwd)}]`;
    // append optional (description), replacing any line breaks with spaces
    // 任意の説明（description）があれば、改行を空白に置き換えて追記する
    if (this.params.description) {
      details += ` (${this.params.description.replace(/\n/g, ' ')})`;
    }
    if (this.params.run_in_background) {
      details += ' [background]';
    }
    if (this.params.pty) {
      details += ' [pty]';
    }
    return details;
  }

  getDescription(): string {
    return this.params.description?.trim()
      ? this.params.description
      : this.params.command;
  }

  override getDisplayTitle(): string {
    return this.params.command;
  }

  override getExplanation(): string {
    return this.getContextualDetails().trim();
  }

  // 【補足】runWithShellSession は「このセッション専用のシェル状態（cd による cwd など）」の中で
  // 処理を実行するためのラッパー。複数セッションが同じプロセスで動いても cwd が混ざらないようにする。
  async execute(
    signal: AbortSignal,
    updateOutput?: (output: ToolLiveOutput) => void,
    options?: ExecuteOptions,
  ): Promise<ToolResult> {
    return runWithShellSession(this.context.config, () =>
      this._executeInternal(signal, updateOutput, options),
    );
  }

  // 【補足】推奨の実行入口。CodeMode スクリプトから（resultConsumption === 'programmatic'）呼ばれた場合、
  // PTY とバックグラウンド実行は使えない（スクリプトは結果をその場で受け取る必要があるため）のでエラーを返す。
  override executeWithContext(ctx: ToolUseContext): Promise<ToolResult> {
    if (
      ctx.resultConsumption === 'programmatic' &&
      (this.params.pty || this.params.run_in_background)
    ) {
      const message =
        'CodeMode Bash supports foreground commands only; pty and run_in_background are unavailable.';
      return Promise.resolve({
        llmContent: message,
        returnDisplay: message,
        error: { type: ToolErrorType.EXECUTION_FAILED, message },
      });
    }
    return runWithShellSession(this.context.config, () =>
      this._executeInternal(
        ctx.signal,
        ctx.updateOutput,
        ctx.options,
        ctx.internalExecutionOwner,
        ctx,
      ),
    );
  }

  // 【補足】cwd を解決してから _executeInDirectory を呼ぶ。
  //   1. 既に中断済みなら、解決せず現在の cwd のまま進む（すぐキャンセル結果になる）。
  //   2. resolveShellCwd で cwd を確認。存在しなければ元の起動ディレクトリ（cwd 変更が許される場合）
  //      に復旧する。復旧もできなければ「作業ディレクトリが無い」エラー。
  //   3. 復旧した場合は、結果の先頭に「cwd を X から Y に復旧した」通知を付けて、モデルとユーザーに知らせる。
  private async _executeInternal(
    signal: AbortSignal,
    updateOutput?: (output: ToolLiveOutput) => void,
    options?: ExecuteOptions,
    internalExecutionOwner?: ToolUseContext['internalExecutionOwner'],
    toolUseContext?: ToolUseContext,
  ): Promise<ToolResult> {
    if (signal.aborted) {
      return this._executeInDirectory(
        getCwd(),
        signal,
        updateOutput,
        options,
        internalExecutionOwner,
        toolUseContext,
      );
    }
    const requestedCwd = getCwd();
    let resolved: ReturnType<typeof resolveShellCwd>;
    try {
      resolved = resolveShellCwd(
        requestedCwd,
        !options?.shellExecutionConfig?.preventCwdChanges
          ? getOriginalCwd()
          : undefined,
      );
    } catch {
      return workingDirectoryError(requestedCwd);
    }
    if (resolved.recoveredFrom) setCwdAndNotify(resolved.cwd);
    const result = await this._executeInDirectory(
      resolved.cwd,
      signal,
      updateOutput,
      options,
      internalExecutionOwner,
      toolUseContext,
    );
    if (!resolved.recoveredFrom) return result;
    const notice = `Shell cwd was recovered from ${resolved.recoveredFrom} to ${resolved.cwd}.`;
    return {
      ...result,
      llmContent:
        typeof result.llmContent === 'string'
          ? `${notice}\n${result.llmContent}`
          : [
              { text: notice },
              ...(Array.isArray(result.llmContent)
                ? result.llmContent
                : [result.llmContent]),
            ],
      returnDisplay:
        typeof result.returnDisplay === 'string'
          ? `${notice}\n${result.returnDisplay}`
          : result.returnDisplay,
    };
  }

  // 【補足】実際の実行処理（このファイルの中心）。大まかな流れ:
  //   1. バックグラウンド実行を抑止すべきか判定（foregroundOnly / CodeMode / ワークフローエージェント）。
  //   2. 中断済みなら「開始前にキャンセル」の結果を返す。
  //   3. 実行設定（pager=cat、サニタイズ設定、セッション、環境準備）を組み立てる。
  //   4. pty=true なら PTY 実行（./bash-pty.ts）に任せて終了。
  //   5. タイムアウトとバックグラウンド起動の要否を決める。
  //   6. ファイル状態のスナップショットを取り、ShellExecutionService.execute() で起動する。
  //   7. バックグラウンド起動なら即座に「起動した」結果を返す。
  //   8. フォアグラウンドなら完了を待ち、結果を cancelled / backgrounded / completed に分類して整形する。
  //   9. cwd リセット、表示文作成、ファイル読み取りの記録、要約、変更ファイルの通知を行って返す。
  private async _executeInDirectory(
    cwd: string,
    signal: AbortSignal,
    updateOutput?: (output: ToolLiveOutput) => void,
    options?: ExecuteOptions,
    internalExecutionOwner?: ToolUseContext['internalExecutionOwner'],
    toolUseContext?: ToolUseContext,
  ): Promise<ToolResult> {
    const { shellExecutionConfig, setExecutionIdCallback } = options ?? {};
    const strippedCommand = stripShellWrapper(this.params.command);
    // 【補足】バックグラウンド化（モデル指定・自動とも）を禁止する条件:
    //   - 呼び出し側が foregroundOnly を指定した
    //   - CodeMode スクリプトからの呼び出し（結果をその場で使うため）
    //   - ワークフローエージェントで自動バックグラウンドが無効化されている
    const suppressBackground =
      shellExecutionConfig?.foregroundOnly === true ||
      toolUseContext?.resultConsumption === 'programmatic' ||
      (internalExecutionOwner?.kind === 'workflow-agent' &&
        internalExecutionOwner.disableShellAutoBackground);
    const requestedBackground =
      this.params.run_in_background === true && !suppressBackground;
    const taskId = createLocalBashTaskId();
    const callContext = getToolCallContext();

    runLogger.debug(
      `[ShellTool] _executeInternal: command=${truncateString(strippedCommand, 120, '...')}, ` +
        `run_in_background=${requestedBackground}`,
    );

    if (signal.aborted) {
      const data: ShellToolExecutionData = {
        kind: 'cancelled',
        processStarted: false,
        stdout: '',
        stderr: '',
        timedOut: false,
      };
      return {
        llmContent: 'Command was cancelled by user before it could start.',
        returnDisplay: 'Command cancelled by user.',
        data,
        toolUseResult: data,
      };
    }

    const sessionId =
      getSessionIdFromContext() ??
      toolUseContext?.sessionId ??
      this.context.config?.getSessionId?.() ??
      'default';
    const contextualShellExecutionConfig: ShellExecutionConfig = {
      ...shellExecutionConfig,
      pager: shellExecutionConfig?.pager ?? 'cat',
      sanitizationConfig:
        shellExecutionConfig?.sanitizationConfig ??
        this.context.config.sanitizationConfig,
      // 调度器之外的调用路径不会带 shellExecutionConfig，兜底用本工具自己的
      // Config，保证插件 bin 目录始终按当前会话解析。
      // スケジューラー以外の呼び出し経路では shellExecutionConfig が渡されないので、このツール自身の
      // Config をフォールバックとして使い、プラグインの bin ディレクトリが常に現在のセッションに
      // 基づいて解決されるようにする。
      sessionContext:
        shellExecutionConfig?.sessionContext ?? this.context.config,
    };
    const effectiveShellExecutionConfig: ShellExecutionConfig = {
      ...contextualShellExecutionConfig,
      // Tool preparation replaces the session default; do not run both.
      // ツール側の環境準備はセッション既定の準備を置き換える。両方は実行しない。
      // 【補足】prepareEnvironment が undefined を返した場合だけ、既定の environmentPreparation を使う。
      environmentPreparation: await this.prepareEnvironment?.(
        { ...contextualShellExecutionConfig, sessionId },
        { command: strippedCommand, pty: this.params.pty, context: toolUseContext },
      ) ?? contextualShellExecutionConfig.environmentPreparation,
    };

    // 【補足】PTY 実行（対話的なコマンド向け）。機能フラグ（環境変数）で有効化されていなければエラー。
    if (this.params.pty) {
      if (!isBashPtyToolsEnabled()) {
        const message = `Bash PTY tools are disabled. Set ${ENV_ENABLE_BASH_PTY_TOOLS}=1 to enable pty=true, BashInput, BashOutput, and BashResize.`;
        return {
          llmContent: message,
          returnDisplay: message,
          error: {
            message,
            type: ToolErrorType.EXECUTION_FAILED,
          },
        };
      }

      return executeBashPtyCommand(
        this.context,
        {
          command: strippedCommand,
          cwd,
          cols: this.params.cols,
          rows: this.params.rows,
          wait_ms: this.params.wait_ms,
          idle_ms: this.params.idle_ms,
        },
        signal,
        {
          ...options,
          shellExecutionConfig: {
            ...effectiveShellExecutionConfig,
            sessionId,
            ownerAgentId: toolUseContext?.agentId,
          },
        },
        internalExecutionOwner,
      );
    }

    // 【補足】タイムアウトとバックグラウンド起動の決定:
    //   - absoluteTimeoutMs: 指定値（無ければ既定値）を 0〜maxTimeoutMs に収めたもの。0 は無制限の意味。
    //   - startInBackground: モデルが run_in_background を指定 → reason 'model'。
    //     そうでなくても、ユーザーの !コマンドではなく、タイムアウトが長い sleep より長い（または無制限）で、
    //     かつ長い sleep で始まるコマンドなら → reason 'auto'。
    //   - backgroundTimeoutMs: バックグラウンド時のタイムアウト（指定があれば上限付きで採用、無ければ既定）。
    const requestedTimeout = this.params.timeout;
    const absoluteTimeoutMs = Math.min(
      Math.max(requestedTimeout ?? defaultTimeoutMs, 0),
      maxTimeoutMs,
    );
    let startInBackground: ShellExecutionConfig['startInBackground'];
    if (requestedBackground) {
      startInBackground = { reason: 'model' };
    } else if (
      !suppressBackground &&
      toolUseContext?.invocationOrigin !== 'user-shell' &&
      (absoluteTimeoutMs === 0 ||
        absoluteTimeoutMs >= longBashSleepSeconds * 1000) &&
      startsWithLongSleep(strippedCommand)
    ) {
      startInBackground = { reason: 'auto' };
    }
    const backgroundTimeoutMs =
      startInBackground &&
      requestedTimeout !== undefined &&
      requestedTimeout > 0
        ? Math.min(requestedTimeout, maxBackgroundTimeoutMs)
        : defaultBackgroundTimeoutMs;

    const commandToExecute = strippedCommand;

    let cumulativeOutput = '';
    let progressEnabled = false;
    let latestLiveOutput: ToolLiveOutput = '';

    // A `!command` user-shell run is not a model tool call: no read tracking.
    // ユーザーが `!command` で直接実行したものはモデルのツール呼び出しではないので、読み取り追跡はしない。
    // 【補足】fileStateCache は「モデルがどのファイルをどの時点の内容で読んだか」のキャッシュ。
    // Edit ツールが「読まずに編集」や「古い内容のまま編集」を防ぐために使う。
    // watchedFiles は実行前のファイル状態のスナップショットで、実行後に変更されたファイルを検出するために使う
    // （対話モードかつ ACP モードでない、フォアグラウンド実行のときだけ）。
    const fileStateCache =
      toolUseContext?.invocationOrigin === 'user-shell'
        ? undefined
        : (toolUseContext?.fileReadState ?? this.context.fileReadState);
    const watchedFiles =
      fileStateCache &&
      !startInBackground &&
      this.context.config.isInteractive() &&
      !this.context.config.getAcpMode()
        ? await snapshotShellFileState(strippedCommand, fileStateCache, {
            cwd,
            signal,
          })
        : [];
    // 【補足】プロセスを起動する。戻り値の result は完了時に解決される Promise、pid はプロセス ID。
    // 第 3 引数のコールバックで出力イベントを受け取る。'data' イベントの chunk はその時点までの
    // 累積出力で、進捗表示が有効（progressEnabled）になっていれば UI に流す。
    const { result: resultPromise, pid } = await ShellExecutionService.execute(
      commandToExecute,
      cwd,
      (event: ShellOutputEvent) => {
        switch (event.type) {
          case 'data':
            cumulativeOutput = event.chunk;
            latestLiveOutput =
              event.totalLines != null || event.totalBytes != null
                ? {
                    isShellLiveOutput: true,
                    output: cumulativeOutput,
                    totalLines: event.totalLines,
                    totalBytes: event.totalBytes ?? 0,
                  }
                : cumulativeOutput;
            if (updateOutput && !startInBackground && progressEnabled) {
              updateOutput(latestLiveOutput);
            }
            break;
          case 'exit':
            break;
          default: {
            throw new Error('An unhandled ShellOutputEvent was found.');
          }
        }
      },
      signal,
      {
        ...effectiveShellExecutionConfig,
        // Background and subagent commands never advance the main session CWD.
        // バックグラウンドやサブエージェントのコマンドは、メインセッションの CWD を変更しない。
        preventCwdChanges:
          shellExecutionConfig?.preventCwdChanges === true ||
          startInBackground !== undefined,
        absoluteTimeout: startInBackground ? 0 : absoluteTimeoutMs,
        backgroundTimeout: suppressBackground ? undefined : backgroundTimeoutMs,
        foregroundOnly: suppressBackground,
        autoBackgroundOnTimeout:
          !startInBackground &&
          !suppressBackground &&
          shouldAutoBackgroundOnTimeout(strippedCommand),
        startInBackground,
        sessionId,
        pager: 'cat',
        sanitizationConfig: effectiveShellExecutionConfig.sanitizationConfig,
        originalCommand: strippedCommand,
        completionBehavior: suppressBackground
          ? 'silent'
          : shellExecutionConfig?.completionBehavior,
        taskId,
        taskKind: 'bash',
        taskDescription: this.params.description,
        ownerAgentId: toolUseContext?.agentId,
        toolUseId: toolUseContext?.callId ?? callContext?.callId,
        customContext: snapshotCustomContext(
          toolUseContext?.customContext ?? getCustomContextFromContext(),
        ),
      },
    );
    // 【補足】起動できたら pid を呼び出し側に通知する（UI からの中断・バックグラウンド移動などで使う）。
    // 最初からバックグラウンド起動なら、完了を待たずに「起動した」という結果をすぐ返す。
    if (pid) {
      if (setExecutionIdCallback) {
        setExecutionIdCallback(pid);
      }

      if (startInBackground) {
        const outputInfo = formatOutputInfo(pid);
        const message = formatBackgroundMessage(
          taskId,
          startInBackground.reason,
          outputInfo,
        );
        const toolUseResult: ShellToolExecutionData = {
          kind: 'backgrounded',
          taskId,
          outputFile: ShellExecutionService.getOutputFilePath(pid),
          command: this.params.command,
          stdout: `Background process started with ID ${taskId}.`,
          initialOutput: cumulativeOutput,
          pid,
          backgroundReason: startInBackground.reason,
          ...extractLiveOutputStats(latestLiveOutput),
        };
        return {
          llmContent: `${message}${cumulativeOutput ? ` Initial output:\n${cumulativeOutput}` : ''}`,
          returnDisplay: `Background process started with ID ${taskId}.`,
          data: toolUseResult,
          toolUseResult,
        };
      }
    }

    // 【補足】フォアグラウンド時: SHELL_PROGRESS_THRESHOLD_MS 以内に終われば進捗表示を出さない。
    // Promise.race で「完了」と「閾値タイマー」のどちらが先かを比べ、タイマーが先なら進捗表示を有効にして
    // それまでの出力を一度 UI に流す。unref() はこのタイマーがプロセス終了を妨げないようにする指定。
    if (!startInBackground) {
      let thresholdTimer: ReturnType<typeof setTimeout> | undefined;
      const earlyResult = await Promise.race([
        resultPromise,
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
          updateOutput(latestLiveOutput);
        }
      }
    }

    const result = await resultPromise;
    // Lifecycle-generated background results carry the execution ID in
    // result.pid. Fall back to the ID returned by the execution handle so a
    // structurally valid but partially populated result cannot leak an
    // undefined PID into ShellToolExecutionData.
    // ライフサイクル側で生成されたバックグラウンド結果は、実行 ID を result.pid に持っている。
    // 構造上は正しいが一部しか埋まっていない結果によって、ShellToolExecutionData に undefined の PID が
    // 紛れ込まないよう、実行ハンドルが返した ID にフォールバックする。
    const backgroundPid = result.pid ?? pid;

    runLogger.debug(
      `[ShellTool] result: exitCode=${result.exitCode}, signal=${result.signal ?? 'none'}, ` +
        `aborted=${result.aborted}, backgrounded=${result.backgrounded ?? false}, ` +
        `outputLen=${result.output?.length ?? 0}`,
    );

    // Promote large foreground output into the session-managed tool-output
    // directory. A persistence failure must not turn a completed command
    // into a failed command.
    // 大きなフォアグラウンド出力を、セッション管理下のツール出力ディレクトリへ昇格させる。
    // 保存に失敗しても、完了したコマンドを失敗扱いにしてはならない（そのため catch して警告ログだけ出す）。
    let persistedOutput: PersistedShellOutput | undefined;
    if (
      !result.backgrounded &&
      result.outputFilePath &&
      result.outputFileSize
    ) {
      try {
        const projectTempDir = this.context.config?.storage.getProjectTempDir();
        if (projectTempDir) {
          persistedOutput = await persistShellOutput({
            sourcePath: result.outputFilePath,
            output: result.output,
            originalSizeBytes: result.outputFileSize,
            projectTempDir,
            sessionId,
          });
          runLogger.debug(
            `[ShellTool] persisted large output (${result.outputFileSize} bytes) to ${persistedOutput.path}`,
          );
        }
      } catch (err) {
        runLogger.warn(
          `[ShellTool] failed to persist large output file: ${getErrorMessage(err)}`,
        );
      }
    }

    // A timeout may terminate via a signal without setting the explicit-abort
    // flag. Keep that outcome distinct from a command that exited normally.
    // タイムアウトでは、明示的な中断フラグ（aborted）を立てずにシグナルで終了することがある。
    // その結果を、正常に終了したコマンドとは区別して扱う。
    // 【補足】つまりユーザー中断・タイムアウト・出力上限超過のいずれも「cancelled」として扱う。
    const terminatedByLimit =
      result.timedOut === true || result.outputLimitExceeded === true;
    const cancelled = result.aborted || terminatedByLimit;
    let data: ShellToolExecutionData;

    let llmContent = '';
    let terminationReason = '';
    // Set when a foreground command escaped the workspace and we reset the
    // shell CWD back to the project. Surfaced in stderr and returnDisplay so
    // the model and the user both know the next command will start from the
    // project root again.
    // フォアグラウンドのコマンドがワークスペースの外へ出てしまい、シェルの CWD をプロジェクトへ戻した
    // ときにセットされる。stderr と returnDisplay の両方に表示し、次のコマンドが再びプロジェクトの
    // ルートから始まることを、モデルとユーザーの両方に知らせる。
    let cwdResetMessage = '';
    // 【補足】ここから結果を 3 種類に分類する:
    //   cancelled    → 理由（タイムアウト等）+ キャンセル前までの出力
    //   backgrounded → 実行途中でバックグラウンドへ移された（タイムアウトや手動操作）
    //   completed    → 終了コード・シグナル・エラーと、その解釈（interpretShellExitStatus）
    if (cancelled) {
      terminationReason = formatShellTerminationReason({
        timedOut: result.timedOut,
        timeoutMs: absoluteTimeoutMs,
        outputLimitExceeded: result.outputLimitExceeded,
      });
      if (result.timedOut) {
        runLogger.warn(
          `[ShellTool] command timed out after ${absoluteTimeoutMs}ms`,
        );
      }
      llmContent =
        terminationReason ||
        'Command was cancelled by user before it could complete.';
      data = {
        kind: 'cancelled',
        stdout: result.output ?? '',
        stderr: result.error?.message ?? '',
        timedOut: result.timedOut ?? false,
        ...(result.timedOut ? { timeoutMs: absoluteTimeoutMs } : {}),
        outputLimitExceeded: result.outputLimitExceeded,
        ...(terminatedByLimit ? { isError: true as const } : {}),
        persistedOutput,
        ...extractLiveOutputStats(latestLiveOutput),
      };
      const cancelledBody = shellOutputBody(data).trim();
      llmContent += cancelledBody
        ? ` Below is the output before it was cancelled:\n${cancelledBody}`
        : ' There was no output before it was cancelled.';
    } else if (result.backgrounded && backgroundPid !== undefined) {
      const outputInfo = formatOutputInfo(backgroundPid);
      llmContent = formatBackgroundMessage(
        taskId,
        result.backgroundReason,
        outputInfo,
      );
      data = {
        kind: 'backgrounded',
        pid: backgroundPid,
        taskId,
        outputFile: ShellExecutionService.getOutputFilePath(backgroundPid),
        command: this.params.command,
        stdout: formatBackgroundMessage(taskId, result.backgroundReason),
        initialOutput: result.output,
        backgroundReason: result.backgroundReason,
        ...extractLiveOutputStats(latestLiveOutput),
      };
    } else {
      // 【補足】エラーメッセージ内のコマンド文字列を、モデルが書いた元のコマンドに置き換える
      // （現状 commandToExecute と元コマンドの違いはシェルラッパーの除去分だけ）。
      const finalError = result.error
        ? result.error.message.replaceAll(commandToExecute, this.params.command)
        : '';

      const exitStatus = interpretShellExitStatus(
        this.params.command,
        result.exitCode,
        result.signal,
      );

      data = {
        kind: 'completed',
        stdout: result.output ?? '',
        stderr: finalError,
        exitCode: result.exitCode,
        signal: result.signal,
        interrupted: false,
        isImage: false,
        noOutputExpected: false,
        ...exitStatus,
        ...(finalError ? { errorMessage: finalError } : {}),
        persistedOutput,
        ...extractLiveOutputStats(latestLiveOutput),
      };
    }

    data['processStarted'] = pid !== undefined;

    // Reset CWD if a foreground (non-subagent) command escaped the
    // workspace, so subsequent commands don't keep operating outside it.
    // Subagents pass `preventCwdChanges: true` and have their own ALS
    // overlay — skip the reset for them. Backgrounded commands are still
    // running so we leave their CWD alone.
    // フォアグラウンドの（サブエージェントでない）コマンドがワークスペースの外へ出た場合は CWD を
    // リセットし、後続のコマンドがワークスペース外で動き続けないようにする。サブエージェントは
    // `preventCwdChanges: true` を渡し、独自の ALS（AsyncLocalStorage）オーバーレイを持つので、
    // リセットの対象外。バックグラウンド化したコマンドはまだ実行中なので、その CWD には触れない。
    if (
      !shellExecutionConfig?.preventCwdChanges &&
      !startInBackground &&
      !result.backgrounded &&
      resetCwdIfOutsideWorkspace(this.context.config.getWorkspaceContext())
    ) {
      cwdResetMessage = stdErrAppendShellResetMessage('');
      // Fold reset notice into the model-facing stderr when data was built
      // データが作られていれば、リセット通知をモデル向けの stderr に織り込む
      if (data.kind !== 'backgrounded') {
        data.stderr = `${data.stderr}${cwdResetMessage}`;
      }
    }

    // Narrow once: the completed payload is the only kind that carries a
    // process status, and three later steps need it.
    // 型の絞り込みを 1 回で済ませる: プロセス状態を持つのは completed の結果だけで、
    // 後続の 3 つの処理（内容整形・ファイル読み取り記録・要約後の状態復元）がそれを必要とする。
    const completed = data.kind === 'completed' ? data : undefined;
    if (completed) {
      llmContent = formatCompletedShellModelContent(completed);
    }

    // 【補足】UI 表示（returnDisplay）を決める。デバッグモードならモデル向け内容をそのまま表示。
    // それ以外は、バックグラウンド化 → キャンセル → ディスク退避 → 通常出力 → 出力なしの
    // 場合（シグナル・エラー・非 0 終了コード）の順に表示文を選ぶ。
    let returnDisplay = '';
    if (this.context.config.getDebugMode()) {
      returnDisplay = llmContent;
    } else {
      if (result.backgrounded) {
        returnDisplay = formatBackgroundMessage(
          taskId,
          result.backgroundReason,
        );
      } else if (cancelled) {
        const cancelMsg = terminationReason || 'Command cancelled by user.';
        if (persistedOutput || result.output.trim()) {
          returnDisplay = `${cancelMsg}\n\nOutput before cancellation:\n${formatShellExecutionOutput(data)}`;
        } else {
          returnDisplay = cancelMsg;
        }
      } else if (persistedOutput) {
        returnDisplay = formatShellExecutionOutput(data);
      } else if (result.output.trim()) {
        returnDisplay = result.output;
      } else {
        if (result.signal) {
          returnDisplay = `Command terminated by signal: ${result.signal}`;
        } else if (result.error) {
          returnDisplay = `Command failed: ${getErrorMessage(result.error)}`;
        } else if (result.exitCode !== null && result.exitCode !== 0) {
          returnDisplay = `Command exited with code: ${result.exitCode}`;
        }
        // If output is empty and command succeeded (code 0, no error/signal/abort),
        // returnDisplay will remain empty, which is fine.
        // 出力が空で、コマンドが成功した（終了コード 0、エラー/シグナル/中断なし）場合、
        // returnDisplay は空のままになるが、それで問題ない。
      }
    }

    // Append the CWD-reset notice so the user/model sees it in tool output
    // CWD リセットの通知を付け足し、ユーザー/モデルがツール出力の中でそれを見られるようにする
    if (cwdResetMessage) {
      returnDisplay = returnDisplay
        ? `${returnDisplay}${cwdResetMessage}`
        : cwdResetMessage.trimStart();
    }

    // 【補足】`cat foo.ts` のような単純な読み取りコマンドが成功した場合、そのファイルを「モデルが読んだ」
    // ものとしてファイル状態キャッシュに登録する（recordShellFileReads）。これにより、その後の Edit ツールが
    // 「読んでいないファイルの編集」として拒否しないで済む。出力がディスク退避・要約されてモデルが内容を
    // 完全には見ていない場合は、その旨（outputHidden）を記録する。
    let recordedFile: string | undefined;
    if (
      completed &&
      completed.exitCode === 0 &&
      !completed.signal &&
      !signal.aborted &&
      fileStateCache
    ) {
      recordedFile = await recordShellFileReads(
        this.params.command,
        cwd,
        fileStateCache,
        completed.exitCode,
        signal,
        Boolean(
          completed.persistedOutput ||
            (toolUseContext?.resultConsumption !== 'programmatic' &&
              this.context.config.getSummarizeToolOutputConfig()?.[
                SHELL_TOOL_NAME
              ]),
        ),
      );
    }

    // 【補足】設定で Shell ツールの出力要約が有効なら、LLM で出力を要約してトークンを節約する
    // （ユーザーの !コマンドと CodeMode からの呼び出しは対象外）。
    const summarizeConfig = this.context.config.getSummarizeToolOutputConfig();
    const executionError = result.error
      ? {
          error: {
            message: result.error.message,
            type: ToolErrorType.SHELL_EXECUTE_ERROR,
          },
        }
      : {};
    if (
      toolUseContext?.invocationOrigin !== 'user-shell' &&
      toolUseContext?.resultConsumption !== 'programmatic' &&
      summarizeConfig &&
      summarizeConfig[SHELL_TOOL_NAME]
    ) {
      const summary = await summarizeToolOutput(
        this.context.config,
        llmContent,
        signal,
      );
      // Summarization is lossy, so restore the deterministic process status.
      // 要約では情報が欠落しうるので、決定的なプロセス状態（終了コード等）を先頭に復元する。
      llmContent = completed
        ? prependCompletedShellFailureStatus(summary, completed)
        : summary;
      if (terminationReason && !llmContent.startsWith(terminationReason)) {
        llmContent = `${terminationReason}\n${llmContent}`;
      }
    }

    if (completed && fileStateCache && !signal.aborted) {
      const hint = await shellChangedFilesHint(
        watchedFiles,
        fileStateCache,
        this.context.config,
        {
          ...toolUseContext,
          signal,
          agentLoopContext: toolUseContext?.agentLoopContext ?? this.context,
        },
      );
      if (hint) {
        // Append after summarization so a lossy summary cannot hide the notice.
        // 要約の後に付け足すことで、情報が欠落しうる要約によってこの通知が消されないようにする。
        // 【補足】hint は「このコマンドで、以前読んだファイルが変更された。編集前に読み直すこと」という案内。
        completed.staleReadFileStateHint = hint;
        llmContent = `${llmContent}\n${hint}`;
      }
    }

    const toolResult = {
      llmContent,
      returnDisplay,
      data,
      toolUseResult: data,
      ...(data.isError === true ? { isError: true as const } : {}),
      ...executionError,
    };
    return recordedFile && fileStateCache
      ? trackFileStateResult(toolResult, fileStateCache, recordedFile)
      : toolResult;
  }
}

// 【補足】シェルの読み取りコマンドを解析し、読まれたファイル（と範囲）をファイル状態キャッシュに登録する。
// 安全側に倒すため、少しでも複雑なコマンドは登録しない（undefined を返す）:
//   - パイプ・リダイレクト・バッククォート・変数展開・改行を含む、複数コマンドの連結、引数に式を含む
//   - 未知のオプション、ワイルドカード（* ? [ {）付きのファイル名、標準入力（-）
// 対応コマンドと解釈:
//   cat/nl/bat/batcat FILE      → ファイル全体
//   sed -n 'A,Bp' FILE          → A 行目から B 行目
//   head/tail [-n N] FILE       → 先頭/末尾 N 行（既定 10 行）
//   rg/grep/egrep/fgrep PAT FILE → 検索（search=true。内容はモデルに全部は見えていない扱い）
// 10 MiB を超えるファイル、既にキャッシュにあるファイルは対象外。登録したらそのパスを返す。
// 呼び出し元: 上の _executeInDirectory()。
/** Register only literal read commands whose output has finished. （出力が完了した、リテラルな読み取りコマンドだけを登録する） */
export async function recordShellFileReads(
  command: string,
  cwd: string,
  cache: FileStateCache,
  exitCode: number | null,
  signal: AbortSignal,
  outputHidden = false,
): Promise<string | undefined> {
  if (signal.aborted || /[|<>`$\n]/.test(command)) return;
  await initializeShellParsers();
  const segments = getBashClampCommandSegments(command);
  if (!segments || segments.length !== 1) return;
  const entries = parseShell(command);
  if (!entries.every((entry): entry is string => typeof entry === 'string'))
    return;
  const [name, ...args] = entries;
  let file: string | undefined;
  let offset: number | undefined;
  let limit: number | undefined;
  let tail = false;
  let search = false;
  const plainFlags: Record<string, string[]> = {
    cat: ['-n', '--number'],
    nl: [],
    bat: ['-n', '--number', '-p', '--plain'],
    batcat: ['-n', '--number', '-p', '--plain'],
  };
  if (name in plainFlags) {
    for (const arg of args) {
      if (plainFlags[name].includes(arg)) continue;
      if (arg.startsWith('-') || file) return;
      file = arg;
    }
  } else if (name === 'sed') {
    if (args.length !== 3 || !['-n', '--quiet', '--silent'].includes(args[0]))
      return;
    const range = /^(\d+)(?:,(\d+))?p$/.exec(args[1]);
    if (!range) return;
    offset = Number(range[1]);
    limit = Number(range[2] ?? range[1]) - offset + 1;
    file = args[2];
  } else if (name === 'head' || name === 'tail') {
    limit = 10;
    tail = name === 'tail';
    offset = 1;
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (arg === '-n' || arg === '--lines') {
        if (!/^\d+$/.test(args[i + 1] ?? '')) return;
        limit = Number(args[++i]);
      } else if (/^(?:-n?\d+|--lines=\d+)$/.test(arg))
        limit = Number(arg.replace(/^(?:--lines=|-n?)/, ''));
      else {
        if (arg.startsWith('-') || file) return;
        file = arg;
      }
    }
  } else if (['rg', 'grep', 'egrep', 'fgrep'].includes(name)) {
    search = true;
    if (exitCode !== 0) return;
    let pattern: string | undefined;
    const flags = name === 'rg' ? /^-[iSswxFnNHUP]+$/ : /^-[niwxEFGPHh]+$/;
    const long = new Set([
      '--line-number',
      '--no-line-number',
      '--ignore-case',
      '--smart-case',
      '--case-sensitive',
      '--word-regexp',
      '--line-regexp',
      '--fixed-strings',
      '--with-filename',
      '--no-filename',
      '--multiline',
      '--pcre2',
      '--extended-regexp',
      '--basic-regexp',
      '--perl-regexp',
      '--color=never',
      '--color=auto',
    ]);
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (
        [
          '-A',
          '-B',
          '-C',
          '--after-context',
          '--before-context',
          '--context',
        ].includes(arg)
      ) {
        if (!/^\d+$/.test(args[++i] ?? '')) return;
        continue;
      }
      if (
        /^-[ABC]\d+$/.test(arg) ||
        /^--(?:after-context|before-context|context)=\d+$/.test(arg) ||
        flags.test(arg) ||
        long.has(arg)
      )
        continue;
      if (arg.startsWith('-')) return;
      if (pattern === undefined) pattern = arg;
      else if (!file) file = arg;
      else return;
    }
  } else return;
  if (
    !file ||
    file === '-' ||
    /[*?[{]/.test(file) ||
    (limit !== undefined && (!Number.isSafeInteger(limit) || limit <= 0)) ||
    (offset !== undefined && offset < 1)
  )
    return;
  const filePath = path.resolve(cwd, file);
  if (cache.has(filePath)) return;
  try {
    const stat = await fs.promises.stat(filePath);
    if (!stat.isFile() || stat.size > 10 * 1024 * 1024 || signal.aborted)
      return;
    let content = normalizeFileStateContent(
      await fs.promises.readFile(filePath, 'utf8'),
    );
    if (limit !== undefined) {
      const lines = content.split('\n');
      if (tail) {
        if (lines.at(-1) === '') lines.pop();
        if (!lines.length) return;
        limit = Math.min(limit, lines.length);
        offset = lines.length - limit + 1;
      }
      if ((offset ?? 1) > lines.length) return;
      content = lines
        .slice((offset ?? 1) - 1, (offset ?? 1) - 1 + limit)
        .join('\n');
    }
    if (signal.aborted || cache.has(filePath)) return;
    cache.set(filePath, {
      content,
      timestamp: Math.floor(stat.mtimeMs),
      offset,
      limit,
      contentNotInModelContext: search || outputHidden,
    });
    return filePath;
  } catch {
    /* Shell success is independent of optional baseline registration. */
    // シェルの成功は、任意で行うこの基準状態（baseline）の登録とは無関係（失敗しても無視する）。
  }
  return undefined;
}

// 【補足】Shell ツールの宣言クラス。
// - programmatic: CodeMode からの呼び出し契約（shellContract）。
// - maxResultSizeChars: 結果の最大サイズ。超えた分はディスク退避などで扱う。
// - context が無い状態（未バインド）で作られることがあり、build 時に Config へバインドし直す。
export class ShellTool extends BaseDeclarativeTool<
  ShellToolParams,
  ToolResult
> {
  static readonly Name = SHELL_TOOL_NAME;
  override readonly configurationName = 'ShellTool';

  override get programmatic() {
    return shellContract;
  }

  override get maxResultSizeChars(): number {
    return SHELL_INLINE_OUTPUT_MAX_BYTES;
  }

  constructor(protected readonly context?: AgentLoopContext) {
    void initializeShellParsers().catch(() => {
      // Errors are surfaced when parsing commands.
      // エラーは（ここでは握りつぶし）実際にコマンドを解析するときに表面化する。
      // 【補足】シェル構文パーサー（tree-sitter 等）の初期化を先行して始めておくための投げっぱなし呼び出し。
    });
    const declaration = getShellDeclaration(isBashPtyToolsEnabled());
    super(
      ShellTool.Name,
      ShellTool.Name,
      declaration.description!,
      Kind.Execute,
      declaration.parametersJsonSchema,
      false, // output is not markdown （出力は Markdown ではない）
      true, // output can be updated （実行中に出力を逐次更新できる）
    );
  }

  get isBoundToConfig(): boolean {
    return this.context !== undefined;
  }

  bindToConfig(config: Config): ShellTool {
    return new ShellTool(config);
  }

  // 【補足】呼び出し時のコンテキストに別の Config（例: サブエージェントやスコープ付き Config）が
  // 入っていれば、その Config にバインドした新しい ShellTool で build し直す。
  override build(
    params: ShellToolParams,
    context?: ToolUseContext,
  ): ToolInvocation<ShellToolParams, ToolResult> {
    if (context?.config && this.context?.config !== context.config) {
      return this.bindToConfig(context.config).build(params, context);
    }
    return super.build(params, context);
  }

  /** Overridden by product tools; also supplies defaults for non-tool spawns. （製品側のツールがオーバーライドする。ツール経由でないプロセス起動に対しても既定値を提供する） */
  async prepareEnvironment(
    _config: ShellSpawnPreparationConfig,
    _invocation?: ShellEnvironmentInvocation,
  ): Promise<ShellEnvironmentPreparation | undefined> {
    return undefined;
  }

  // 【補足】並列実行してよいか。設定で「読み取り専用シェルの並列化」が有効で、PTY でなく、
  // コマンドが読み取り専用（ls, cat, grep など）と判定できた場合だけ true。判定中の例外は安全側で false。
  override isConcurrencySafe(input?: ShellToolParams): boolean {
    try {
      if (
        !this.context?.config.isParallelReadOnlyShellEnabled() ||
        !input?.command ||
        input.pty
      ) {
        return false;
      }
      return checkReadOnlyShellCommand(input.command, undefined, {
        cwd: runWithShellSession(this.context.config, getCwd),
      }).readonly;
    } catch {
      return false;
    }
  }

  // 【補足】シェルは何でもできるので、常に破壊的な操作になりうるものとして扱う。
  override isDestructive(_input?: ShellToolParams): boolean {
    return true;
  }

  // 【補足】ユーザーが割り込み（中断）したとき、シェルはキャンセルせずバックグラウンドへ移す。
  override interruptBehavior(): InterruptBehavior {
    return 'background';
  }

  override validateToolParams(
    params: ShellToolParams,
    context?: ToolUseContext,
  ): string | null {
    // The shared validator coerces booleans; risk is a model routing signal.
    // 共通のバリデーターは真偽値を型変換（coerce）してしまう。risk はモデルのルーティング用シグナルなので、
    // 文字列 "true" などを受け付けないよう、ここで厳密に boolean かを確認する。
    if (params.risk !== undefined && typeof params.risk !== 'boolean') {
      return 'risk must be a boolean';
    }
    return super.validateToolParams(params, context);
  }

  // 【補足】スキーマでは表現しにくい値の検証:
  //   - 廃止された dir_path 引数が渡された → 代わりの書き方を案内する。
  //   - pty と run_in_background/timeout の併用は不可。
  //   - 空のコマンドは不可。
  protected override validateToolParamValues(
    params: ShellToolParams,
  ): string | null {
    if ('dir_path' in params) {
      return 'Bash no longer accepts dir_path. Use an absolute path or run (cd "path" && command) for a one-call directory change.';
    }

    if (params.pty && (params.run_in_background === true || params.timeout !== undefined)) {
      return 'Use timeout and run_in_background with non-PTY Bash commands. Use wait_ms to control the initial snapshot wait with pty=true.';
    }

    if (!params.command.trim()) {
      return 'Command cannot be empty.';
    }

    return null;
  }

  protected createInvocation(
    params: ShellToolParams,
    _toolName?: string,
    _toolDisplayName?: string,
  ): ToolInvocation<ShellToolParams, ToolResult> {
    if (!this.context) {
      throw new Error('ShellTool requires a tool context with a session config');
    }
    return new ShellToolInvocation(
      this.context,
      params,
      _toolName,
      _toolDisplayName,
      this.prepareEnvironment.bind(this),
    );
  }

  override getSchema(modelId?: string) {
    return getShellDeclaration(
      isBashPtyToolsEnabled(),
      resolvePromptBundleForModel(modelId),
    );
  }

  // === Permission Pipeline methods ===
  // （権限判定パイプライン用のメソッド。分類器にはコマンド文字列だけを渡す）

  override toClassifierInput(input: ShellToolParams): unknown {
    return input.command;
  }
}
