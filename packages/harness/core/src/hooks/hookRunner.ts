/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 個々のフックを実際に実行する HookRunner クラス。
// フックの種類（HookType）ごとに実行方法が異なる:
//   - command … シェルコマンドを子プロセスで起動し、標準入力に JSON（HookInput）を渡して
//               標準出力の JSON / 終了コードを結果（HookOutput）として解釈する
//   - runtime … 組み込みプラグインが提供する JS 関数をプロセス内で直接呼ぶ
//   - http    … フック入力を JSON で POST し、レスポンスを結果として解釈する（URL 許可リストあり）
//   - prompt  … LLM に 1 回問い合わせ、{ ok, reason } の JSON で可否を判定させる
//   - agent   … ツールを使えるサブエージェントを起動して検証させ、構造化出力で結果を返させる
// HookEventHandler（hookEventHandler.ts）が HookPlanner の計画に従って executeHooksParallel() /
// executeHooksSequential() を呼ぶ。タイムアウト、ユーザー中断（AbortSignal）、プロセスツリーの kill、
// 環境変数の受け渡し（機密情報の除去を含む）、出力サイズ制限など、外部プロセス実行の安全策が多く含まれる。

import {
  getBusinessInfoFromContext,
  getCustomContextFromContext,
  getRequestSetIdFromContext,
  snapshotCustomContext,
} from '../utils/sessionIdContext.js';

import { buildSkillHookContext } from '../skills/skillHookContext.js';
import type { ModelMessage } from '../provider/event/modelCompleteEvent.js';
import { extractJsonFromText } from '../utils/extractJson.js';
import { DEFAULT_MAX_ATTEMPTS, retryWithBackoff } from '../utils/retry.js';
import {
  BRAND_FIXED_ENV_PREFIX,
  getConfiguredBusinessVersion,
} from '../config/brand.js';
import {
  applyBusinessSubTask,
  resolveBusinessSubTask,
} from '../qoder/business-info.js';
import { resolveBusinessIdentity } from '../core/agent-lifecycle-state.js';
import { getVersion } from '../utils/version.js';
import { spawn } from 'node:child_process';
import {
  guardDetachedProcess,
  prepareDetachedProcessGuard,
} from '../services/detachedProcessGuard.js';
import { randomUUID } from 'node:crypto';
import { stat as fsStat } from 'node:fs/promises';
import treeKill from 'tree-kill';
import { hookEvents } from './hookEvents.js';
import {
  ENV_FILE_EVENTS,
  createEnvFile,
  invalidateSessionEnvCache,
  truncateEnvFile,
} from './sessionEnvironment.js';
import {
  ConfigSource,
  HookEventName,
  HookType,
  type HookConfig,
  type CommandHookConfig,
  type RuntimeHookConfig,
  type HttpHookConfig,
  type PromptHookConfig,
  type AgentHookConfig,
  type HookInput,
  type HookOutput,
  type HookExecutionResult,
  type PreToolUseInput,
  type UserPromptSubmitInput,
  type SchemaFailureMode,
  type HookRequestAttribution,
  getHookDisplayText,
} from './types.js';
import type { Config } from '../config/config.js';
import { resolveModelSelectionOverride } from '../provider/session-model.js';
import { mergeModelConfig } from '../provider/model/modelConfig.js';
import { runLogger } from '../utils/runLogger.js';
import { getErrorMessage, isCancellationError } from '../utils/errors.js';
import { ToolRegistry } from '../tools/tool-registry.js';
import { AGENT_TOOL_NAME } from '../tools/tool-names.js';
import { toError } from '../tools/abort-utils.js';
import { sanitizeEnvironment } from '../services/environmentSanitization.js';
import type { BuiltinRuntimeExecutionContext } from '../builtin-plugins/types.js';
import {
  getShellConfiguration,
  resolveUnixCommandShell,
  type ShellConfiguration,
  type ShellType,
} from '../utils/shell-utils.js';
import { unmanagedRequest } from '../utils/fetch.js';
import {
  findGitBashPath,
  normalizeWindowsBashCommand,
  prependWindowsExecutableDirectoryToPath,
  windowsPathToPosixPath,
} from '../utils/windowsPaths.js';
import { query } from '../core/agent-loop.js';

import { createHookAgentLoopContext } from './hookAgentLoopContext.js';
import {
  STRUCTURED_OUTPUT_TOOL_NAME,
  StructuredOutputResultHolder,
  StructuredOutputDeclarativeTool,
} from './structuredOutputTool.js';
import { isKeptByAllowList } from '../tools/tool-exposure.js';
import { buildSystemPromptForTurn } from '../prompts/build-system-prompt.js';
import { validateHookOutput } from './hookOutputSchema.js';
import { isHttpHookUrlAllowed } from './httpHookPolicy.js';
import {
  ENV_PROJECT_DIR,
  ENV_PLUGIN_ROOT,
  ENV_PLUGIN_DATA,
} from '../config/brand.js';
import { getSensitiveEnvironmentVariables } from '../config/sensitiveEnvironment.js';

import { getPluginDataDir } from '../plugins/pluginDirectories.js';
import { isSDKMode } from '../utils/headless.js';

import {
  resolveShellPrefix,
  wrapPosixShellCommand,
} from '../utils/shell/shellPrefix.js';

/**
 * Default timeout for hook execution (600 seconds)
 *
 * 日本語
 * フック実行の既定タイムアウト（600 秒）。設定の timeout と同じく「秒」単位。
 */
const DEFAULT_HOOK_TIMEOUT = 600;

/**
 * Default timeout for HTTP hook requests (600 seconds)
 *
 * 日本語
 * HTTP フックのリクエストの既定タイムアウト（600 秒）。
 */
const DEFAULT_HTTP_HOOK_TIMEOUT = 600;

/**
 * Default timeout for prompt hook LLM calls (30 seconds)
 *
 * 日本語
 * プロンプトフックの LLM 呼び出しの既定タイムアウト（30 秒）。
 */
const DEFAULT_PROMPT_HOOK_TIMEOUT = 30;

// 【補足】プロンプトフックで LLM に返させる JSON の形（JSON Schema）。ok=true なら許可、false なら reason 付きで拒否。
const PROMPT_HOOK_RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    reason: { type: 'string' },
  },
  required: ['ok'],
};

// 【補足】LLM の応答メッセージからプロンプトフックの判定 { ok, reason } を取り出す。
// テキストブロックを連結 → JSON 部分を抽出（前後に説明文があっても可）→ 形式チェック。
// 形式が合わなければ undefined を返し、呼び出し側でリトライさせる。stopReason が無い（ストリームが
// 途中で切れた）場合は例外を投げる。
function readPromptHookDecision(
  message: ModelMessage,
): { ok: boolean; reason?: string } | undefined {
  if (!message.stopReason) {
    throw new Error('Model stream ended without a stop reason.');
  }
  const text = message.blocks
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('');
  try {
    const result = JSON.parse(extractJsonFromText(text));
    if (
      typeof result?.ok === 'boolean' &&
      (result.reason === undefined || typeof result.reason === 'string')
    ) {
      return result;
    }
  } catch {
    // Invalid JSON is retried like other responses that fail the schema.
    // 不正な JSON は、スキーマに合わない他の応答と同様にリトライ対象とする。
  }
  return undefined;
}

/**
 * Default timeout for agent hook execution in seconds.
 *
 * 日本語
 * エージェントフック実行の既定タイムアウト（秒）。
 */
const DEFAULT_AGENT_HOOK_TIMEOUT_SECONDS = 60;

/**
 * Resolve the timeout that actually governs a hook execution, in seconds.
 * Falls back to the per-type default when the hook config omits `timeout`.
 *
 * 日本語
 * フックの実行を実際に支配するタイムアウトを秒単位で求める。
 * フック設定で `timeout` が省略されていれば、種類ごとの既定値を使う。
 * 【補足】三項演算子のネストで「http → 600 秒、prompt → 30 秒、agent → 60 秒、その他 → 600 秒」を表している。
 */
export function resolveHookTimeoutSeconds(config: HookConfig): number {
  return config.type === HookType.Http
    ? (config.timeout ?? DEFAULT_HTTP_HOOK_TIMEOUT)
    : config.type === HookType.Prompt
      ? (config.timeout ?? DEFAULT_PROMPT_HOOK_TIMEOUT)
      : config.type === HookType.Agent
        ? (config.timeout ?? DEFAULT_AGENT_HOOK_TIMEOUT_SECONDS)
        : (config.timeout ?? DEFAULT_HOOK_TIMEOUT); // command / runtime （コマンド/ランタイムフックの場合）
}

/**
 * Default max turns for agent hooks.
 *
 * 日本語
 * エージェントフックの既定の最大ターン数（モデル応答とツール実行の往復回数の上限）。
 */
const DEFAULT_AGENT_HOOK_MAX_TURNS = 50;

/**
 * Slack added on top of a hook's inner timeout to compute the outer
 * defensive timeout. The inner timeout is the primary boundary; the outer
 * one only fires if the inner settle path is somehow bypassed.
 *
 * 日本語
 * 外側の防御的タイムアウトを計算する際、フックの内側タイムアウトに上乗せする余裕時間。
 * 主な境界は内側のタイムアウトで、外側は内側の完了処理が何らかの理由で通らなかった場合にだけ発動する。
 */
const OUTER_HOOK_TIMEOUT_SLACK_MS = 5_000;

/**
 * Grace period after an abort's SIGTERM before escalating to SIGKILL.
 *
 * 日本語
 * 中断時に SIGTERM（終了要求）を送ってから SIGKILL（強制終了）に切り替えるまでの猶予時間。
 */
const ABORT_GRACE_KILL_MS = 2_000;

/**
 * Terminate a command hook's process tree on POSIX WITHOUT forking a helper
 * process. Unlike `tree-kill` (which spawns `pgrep -P <pid>` per tree node and,
 * on a saturated process table, fails with EAGAIN exactly when cleanup is most
 * needed), this signals the hook's detached process group directly. The hook is
 * spawned with `detached: !win32`, so `child.pid` is a group leader and
 * `-child.pid` reaches every descendant (incl. reparented grandchildren).
 *
 * Safety: `process.kill(-0, …)` targets the caller's OWN process group and
 * `process.kill(-1, …)` every process the user owns, so refuse anything that is
 * not a real child pid (mirrors killProcessGroup in utils/process-utils.ts).
 * Never throws; `ESRCH` (process already gone) is silent, other errors are
 * debug-logged.
 *
 * 日本語
 * POSIX 環境で、補助プロセスを fork せずにコマンドフックのプロセスツリーを終了させる。
 * `tree-kill`（ツリーの各ノードごとに `pgrep -P <pid>` を起動するため、プロセステーブルが飽和すると
 * まさに後片付けが最も必要なときに EAGAIN で失敗する）と違い、フックの切り離された（detached）
 * プロセスグループに直接シグナルを送る。フックは `detached: !win32` で起動されるので `child.pid` は
 * グループリーダーであり、`-child.pid` を指定すれば全子孫（親が変わった孫プロセスも含む）に届く。
 *
 * 安全性: `process.kill(-0, …)` は呼び出し元「自身の」プロセスグループを、`process.kill(-1, …)` は
 * ユーザーが所有する全プロセスを対象にしてしまうため、本物の子プロセスの pid でないもの（1 以下）は
 * 拒否する（utils/process-utils.ts の killProcessGroup と同じ方針）。
 * 例外は投げない。`ESRCH`（プロセスが既に存在しない）は黙って無視し、その他のエラーはデバッグログに残す。
 */
function killHookProcessGroup(pid: number, signal: NodeJS.Signals): void {
  if (!Number.isInteger(pid) || pid <= 1) return;
  try {
    process.kill(-pid, signal);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ESRCH') {
      runLogger.debug(`killHookProcessGroup ${signal} failed: ${err}`);
    }
  }
}

/**
 * Describe why an in-flight hook was aborted by its parent signal.
 *
 * A bare abort (no reason) or a user-cancellation reason keeps the historical
 * "cancelled by user" wording so genuine Esc/permission cancellations stay
 * silent. Any other reason is a real system abort — e.g. the headless output
 * frame guard tripping on an oversized payload — and must surface its actual
 * cause instead of being misreported as a user cancellation.
 *
 * 日本語
 * 実行中のフックが親のシグナルによって中断された理由を説明する文字列を作る。
 * 理由なしの中断や、ユーザーによるキャンセルを示す理由の場合は、従来どおり「cancelled by user」の
 * 文言にして、本当の Esc 押下や権限ダイアログでのキャンセルは目立たせない。それ以外の理由は本物の
 * システム起因の中断（例: ヘッドレスモードの出力フレームガードが巨大なペイロードで作動した）なので、
 * ユーザーキャンセルと誤報せず実際の原因を表示しなければならない。
 */
function describeHookAbortReason(reason: unknown): string {
  if (reason === undefined || isCancellationError(reason)) {
    return 'Hook cancelled by user';
  }
  const detail = getErrorMessage(reason).trim();
  return detail ? `Hook aborted: ${detail}` : 'Hook cancelled by user';
}

/**
 * Wrap a hook execution with an outer defensive timeout and parent-abort
 * propagation. The inner `fn` is the primary settle path; this wrapper is a
 * second line of defense that guarantees the returned promise settles even if
 * `fn` never does.
 *
 * The fallback resolves the result BEFORE aborting the inner signal, so the
 * outcome classification (outer-timeout vs parent-cancel) is stable and cannot
 * be raced/overwritten by the inner abort handler.
 *
 * Never invokes onHookStart/onHookEnd — callers own those lifecycle events.
 *
 * 日本語
 * フック実行を、外側の防御的タイムアウトと親の中断（abort）の伝播で包む。内側の `fn` が主な完了経路で、
 * このラッパーは `fn` が永遠に完了しなくても返す Promise が必ず決着（settle）することを保証する第二の防衛線。
 *
 * フォールバック側は内側のシグナルを中断する「前に」結果を確定させる。これにより結果の分類
 * （外側タイムアウトか親によるキャンセルか）が安定し、内側の中断ハンドラーとの競合で上書きされない。
 *
 * onHookStart/onHookEnd は呼ばない。これらのライフサイクルイベントは呼び出し側が責任を持つ。
 *
 * 【補足】仕組み: Promise.race で「fn の結果」と「タイムアウト/親中断で解決する fallbackPromise」を競わせ、
 * 先に決着した方を採用する。settled フラグで二重解決を防ぎ、finally でタイマーとリスナーを必ず片付ける。
 * timer.unref() はこのタイマーだけが残っていても Node.js プロセスの終了を妨げないようにする指定。
 */
function withOuterHookTimeout<T>(
  fn: (innerSignal: AbortSignal) => Promise<T>,
  outerSignal: AbortSignal | undefined,
  ms: number,
  onOuterTimeout: () => T,
  onParentAbort: (reason: unknown) => T,
): Promise<T> {
  if (outerSignal?.aborted) {
    return Promise.resolve(onParentAbort(outerSignal.reason));
  }

  const controller = new AbortController();
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onParent: (() => void) | undefined;

  const fallbackPromise = new Promise<T>((resolve) => {
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(onOuterTimeout()); // decide result first （先に結果を確定させる）
      controller.abort(); // then abort inner to release its resources （その後で内側を中断してリソースを解放させる）
    }, ms);
    timer.unref?.();

    onParent = () => {
      if (settled) return;
      settled = true;
      resolve(onParentAbort(outerSignal?.reason));
      controller.abort();
    };
    outerSignal?.addEventListener('abort', onParent, { once: true });
  });

  return Promise.race([fn(controller.signal), fallbackPromise]).finally(() => {
    settled = true;
    if (timer) clearTimeout(timer);
    if (onParent) outerSignal?.removeEventListener('abort', onParent);
  });
}

/**
 * Race a promise against an AbortSignal.
 * Ensures we bail out even if the callee ignores the signal.
 *
 * 日本語
 * Promise と AbortSignal を競わせる。
 * 呼び出し先がシグナルを無視する実装でも、こちら側は確実に処理を抜けられるようにする。
 * 【補足】元の promise 自体は止まらない（JS の Promise は外から取り消せない）点に注意。
 */
function abortablePromise<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  timeoutMessage: string,
): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(new Error(timeoutMessage));
  }
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      signal.addEventListener(
        'abort',
        () => reject(new Error(timeoutMessage)),
        {
          once: true,
        },
      );
    }),
  ]);
}

/**
 * Combine an optional external abort signal with a per-hook timeout
 * into a single AbortSignal.
 *
 * 日本語
 * 省略可能な外部の中断シグナルと、フックごとのタイムアウトを 1 つの AbortSignal にまとめる。
 * 【補足】AbortSignal.any() はどれか 1 つが中断されれば中断される合成シグナルを作る。
 */
function combineWithTimeout(
  signal: AbortSignal | undefined,
  timeoutMs: number,
): AbortSignal {
  return signal
    ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
    : AbortSignal.timeout(timeoutMs);
}

/**
 * Exit code constants for hook execution
 *
 * 日本語
 * フック実行の終了コード定数。
 * 【補足】コマンドフックの規約（Claude Code 互換）: 0 = 成功、2 = ブロック（stderr の内容が理由としてモデルへ渡る）、
 * それ以外 = ブロックしないエラー（警告扱いで処理は続行）。
 */
const EXIT_CODE_SUCCESS = 0;
export const EXIT_CODE_BLOCK = 2;

// 【補足】組み込みプラグイン由来のコマンドフックか（hookRegistry.ts が builtinPlugin: true を付ける）。
// env に関数を指定できるのは組み込みフックだけ（ユーザー設定の JSON では関数を書けないため）。
function isBuiltinHook(hookConfig: CommandHookConfig): boolean {
  return (
    hookConfig.source === ConfigSource.System &&
    hookConfig.builtinPlugin === true
  );
}

function resolveBuiltinHookEnv(
  hookConfig: CommandHookConfig,
): Record<string, string | undefined> | undefined {
  if (!isBuiltinHook(hookConfig) || typeof hookConfig.env !== 'function') {
    return undefined;
  }
  try {
    return hookConfig.env();
  } catch (error) {
    runLogger.warn(
      '[hooks] env function failed; continuing without its values:',
      error,
    );
    return undefined;
  }
}

// 【補足】API キーなどの機密環境変数を、フックへ渡す環境変数から取り除く（大文字小文字を区別せず比較）。
// サードパーティのフックスクリプトに資格情報が漏れるのを防ぐため。
function removeSensitiveEnv(env: Record<string, string | undefined>): void {
  const names = new Set(
    getSensitiveEnvironmentVariables().map((name) => name.toUpperCase()),
  );
  for (const key of Object.keys(env)) {
    if (names.has(key.toUpperCase())) {
      delete env[key];
    }
  }
}

function applyHookEnvOverrides(
  env: Record<string, string | undefined>,
  overrides: Record<string, string | undefined>,
): void {
  for (const [key, value] of Object.entries(overrides)) {
    // Remove case variants as well, so inherited Windows-style names cannot
    // retain stale values when the hook replaces or unsets a variable.
    // 大文字小文字違いの同名変数も削除する。Windows 風の名前（例: Path と PATH）が継承されていると、
    // フックが変数を置き換えたり未設定（undefined）にしたりしても古い値が残ってしまうため。
    for (const existingKey of Object.keys(env)) {
      if (existingKey.toUpperCase() === key.toUpperCase()) {
        delete env[existingKey];
      }
    }
    if (value !== undefined) env[key] = value;
  }
}

/**
 * Strips CR, LF, and NUL bytes from header values to prevent CRLF injection attacks.
 *
 * 日本語
 * CRLF インジェクション攻撃（ヘッダー値に改行を混ぜて任意のヘッダーを追加する攻撃）を防ぐため、
 * HTTP ヘッダー値から CR・LF・NUL バイトを取り除く。
 */
function sanitizeHeaderValue(value: string): string {
  return value.replace(/[\r\n\0]/g, '');
}

/**
 * Returns a path converter for hook commands/env. Under bash on Windows,
 * native paths (`C:\...`) must be converted to POSIX form (`/c/...`) so bash
 * doesn't treat backslashes as escape characters. All other shells/platforms
 * use the path as-is.
 *
 * 日本語
 * フックのコマンド/環境変数用のパス変換関数を返す。Windows 上の bash では、ネイティブパス（`C:\...`）を
 * POSIX 形式（`/c/...`）に変換しないと、bash がバックスラッシュをエスケープ文字として扱ってしまう。
 * それ以外のシェル/プラットフォームではパスをそのまま使う。
 */
function getHookPathConverter(shellType: ShellType): (p: string) => string {
  return shellType === 'bash' && process.platform === 'win32'
    ? windowsPathToPosixPath
    : (p: string) => p;
}

/**
 * Hook runner that executes command hooks
 *
 * TODO: Add `outcome` field to HookExecutionResult for command, http, and prompt hooks
 *       (currently only agent hooks set outcome). Map:
 *       - success + allow/defer → 'success'
 *       - success + deny/block → 'blocking'
 *       - error → 'non_blocking_error'
 *       - timeout/cancel → 'cancelled'
 *
 * 日本語
 * コマンドフック等を実行するフックランナー。
 *
 * TODO: command・http・prompt フックについても HookExecutionResult に `outcome` フィールドを追加する
 *       （現状 outcome を設定するのは agent フックだけ）。対応付け:
 *       - 成功 + allow/defer → 'success'
 *       - 成功 + deny/block → 'blocking'
 *       - エラー → 'non_blocking_error'
 *       - タイムアウト/キャンセル → 'cancelled'
 * 【補足】HookSystem のコンストラクタで生成される（CLI は HookSystem.setRunnerFactory() で派生クラスを差し込める。
 * prepareEnv() が protected なのはそのため【推測】）。
 */
export class HookRunner {
  private readonly config: Config;

  constructor(config: Config) {
    this.config = config;
  }

  // 【補足】フックへ渡す環境変数の土台を作る。親プロセスの環境変数を sanitizeEnvironment() で整理し、
  // プロジェクトディレクトリを独自名（ENV_PROJECT_DIR）と Claude Code 互換名（CLAUDE_PROJECT_DIR）の両方で渡す。
  protected async prepareEnv(projectDir: string): Promise<NodeJS.ProcessEnv> {
    return {
      ...sanitizeEnvironment(process.env, this.config.sanitizationConfig),
      [ENV_PROJECT_DIR]: projectDir,
      CLAUDE_PROJECT_DIR: projectDir,
    };
  }

  /**
   * Build a ShellConfiguration for a per-hook shell override.
   * `'bash'`: on Windows uses Git Bash; on Unix prefers bash and falls back to
   * `/bin/sh` when bash is unavailable. `'powershell'` uses pwsh (Linux/Mac) or
   * powershell.exe (Windows).
   *
   * 日本語
   * フック単位のシェル指定（shell フィールド）に対応する ShellConfiguration を作る。
   * `'bash'`: Windows では Git Bash を使い、Unix では bash を優先し、無ければ `/bin/sh` にフォールバックする。
   * `'powershell'`: Linux/Mac では pwsh、Windows では powershell.exe を使う。
   */
  private async getShellConfigForOverride(
    shell: 'bash' | 'powershell',
  ): Promise<{
    executable: string;
    argsPrefix: string[];
    shell: ShellType;
  }> {
    if (shell === 'powershell') {
      const isWin = process.platform === 'win32';
      return {
        executable: isWin ? 'powershell.exe' : 'pwsh',
        argsPrefix: ['-NoProfile', '-NonInteractive', '-Command'],
        shell: 'powershell',
      };
    }
    // shell === 'bash'
    // On Windows, findGitBashPath() is async because it may wait for a
    // background Portable Git download instead of fatally exiting the process.
    // shell が 'bash' の場合。
    // Windows では findGitBashPath() は非同期。プロセスを異常終了させる代わりに、バックグラウンドでの
    // Portable Git のダウンロード完了を待つことがあるため。
    const bashExecutable =
      process.platform === 'win32'
        ? await findGitBashPath()
        : resolveUnixCommandShell();
    return {
      executable: bashExecutable,
      argsPrefix: ['-c'],
      shell: 'bash',
    };
  }

  /**
   * Execute a single hook
   *
   * 日本語
   * フックを 1 つ実行する（実体は executeHookImpl()）。
   */
  async executeHook(
    hookConfig: HookConfig,
    eventName: HookEventName,
    input: HookInput,
    signal?: AbortSignal,
    hookIndex?: number,
    options?: {
      schemaFailureMode?: SchemaFailureMode;
      requestAttribution?: HookRequestAttribution;
    },
  ): Promise<HookExecutionResult> {
    return (async () => {
      const result = await this.executeHookImpl(
        hookConfig,
        eventName,
        input,
        signal,
        hookIndex ?? 0,
        options,
      );

      return result;
    })();
  }

  private getHookId(hookConfig: HookConfig): string {
    return getHookDisplayText(hookConfig);
  }

  // 【補足】「中断後でも実行すべきフックか」の判定。runAfterCancellation: 'completed-file-write' を指定した
  // Runtime フックで、PostToolUse かつファイル書き込みが実際に完了している場合だけ true。
  // 例: ファイル変更の記録（帰属情報）を取るフックは、ユーザーが Esc で中断しても書き込み済みなら記録する必要がある。
  private shouldRunCompletedWriteAfterCancellation(
    hookConfig: HookConfig,
    eventName: HookEventName,
    input: HookInput,
  ): boolean {
    return (
      hookConfig.type === HookType.Runtime &&
      hookConfig.runAfterCancellation === 'completed-file-write' &&
      eventName === HookEventName.PostToolUse &&
      'file_write' in input &&
      input.file_write !== undefined
    );
  }

  // 【補足】フック実行の本体。処理の流れ:
  // 1. 対話モードで信頼されていないフォルダーならブロック（セキュリティ）。
  // 2. 既に中断済みなら実行しない（ただし上記の「完了済み書き込み」用フックは例外）。
  // 3. フックの種類で runtime / http / prompt / agent / command の各実行メソッドに振り分ける。
  // 4. 予期しない例外は「致命的でないエラー」として success: false の結果に変換する（例外を外に漏らさない）。
  private async executeHookImpl(
    hookConfig: HookConfig,
    eventName: HookEventName,
    input: HookInput,
    signal?: AbortSignal,
    hookIndex: number = 0,
    options?: {
      schemaFailureMode?: SchemaFailureMode;
      requestAttribution?: HookRequestAttribution;
    },
  ): Promise<HookExecutionResult> {
    const startTime = Date.now();

    // Workspace-trust gate: in interactive mode, ALL hook sources (project /
    // user / plugin / managed) require workspace trust. Non-interactive sessions
    // (headless, --print, SDK) have implicit trust via trustedFolders auto-trust.
    // ワークスペース信頼のゲート: 対話モードでは、すべての読み込み元（project / user / plugin / managed）の
    // フックがワークスペースの信頼を必要とする。非対話セッション（ヘッドレス、--print、SDK）は
    // trustedFolders の自動信頼により暗黙的に信頼される。
    if (this.config.isInteractive() && !this.config.isTrustedFolder()) {
      const errorMessage = `Security: Blocked execution of hook (${hookConfig.source}) in untrusted folder`;
      runLogger.warn(errorMessage);
      return {
        hookConfig,
        eventName,
        success: false,
        error: new Error(errorMessage),
        duration: 0,
      };
    }

    try {
      const runCompletedWrite = this.shouldRunCompletedWriteAfterCancellation(
        hookConfig,
        eventName,
        input,
      );
      // A successful file write is already externally visible. An explicitly
      // opted-in PostToolUse recorder must start even if cancellation arrived
      // between the write and hook dispatch; every other hook keeps the early bail.
      // 成功したファイル書き込みは既に外部から見える状態になっている。明示的にオプトインした PostToolUse の
      // 記録用フックは、書き込みとフック発火の間にキャンセルが届いていても開始しなければならない。
      // それ以外のフックは従来どおり早期に抜ける。
      if (signal?.aborted && !runCompletedWrite) {
        return {
          hookConfig,
          eventName,
          success: false,
          error: new Error('Hook execution skipped: request already cancelled'),
          duration: Date.now() - startTime,
        };
      }
      if (signal?.aborted && runCompletedWrite) {
        runLogger.debug(
          `[Hooks] Running completed file-write hook after cancellation hook=${this.getHookId(hookConfig)}`,
        );
      }

      if (hookConfig.type === HookType.Runtime) {
        return await this.executeRuntimeHook(
          hookConfig,
          eventName,
          input,
          startTime,
          runCompletedWrite ? undefined : signal,
          options?.requestAttribution,
        );
      }

      if (hookConfig.type === HookType.Http) {
        return await this.executeHttpHook(
          hookConfig,
          eventName,
          input,
          startTime,
          signal,
        );
      }

      if (hookConfig.type === HookType.Prompt) {
        return await this.executePromptHook(
          hookConfig,
          eventName,
          input,
          startTime,
          signal,
        );
      }

      if (hookConfig.type === HookType.Agent) {
        return await this.executeAgentHook(
          hookConfig,
          eventName,
          input,
          startTime,
          signal,
        );
      }

      return await this.executeCommandHook(
        hookConfig,
        eventName,
        input,
        startTime,
        signal,
        hookIndex,
        options,
      );
    } catch (error) {
      const duration = Date.now() - startTime;
      const hookId = this.getHookId(hookConfig);
      const errorMessage = `Hook execution failed for event '${eventName}' (hook: ${hookId}): ${error}`;
      runLogger.warn(`Hook execution error (non-fatal): ${errorMessage}`);

      return {
        hookConfig,
        eventName,
        success: false,
        error: error instanceof Error ? error : new Error(errorMessage),
        duration,
      };
    }
  }

  /**
   * Execute multiple hooks in parallel
   *
   * 日本語
   * 複数のフックを並列に実行する。
   * 【補足】hookEventHandler.ts から、実行計画が sequential でない場合に呼ばれる。各フックを
   * withOuterHookTimeout() で包み、Promise.all で全完了を待つ。onHookStart/onHookEnd は UI 表示
   * （フック実行中の表示など）用のコールバック。
   */
  async executeHooksParallel(
    hookConfigs: HookConfig[],
    eventName: HookEventName,
    input: HookInput,
    onHookStart?: (config: HookConfig, index: number) => void,
    onHookEnd?: (
      config: HookConfig,
      result: HookExecutionResult,
      index: number,
    ) => void,
    signal?: AbortSignal,
    options?: {
      schemaFailureMode?: SchemaFailureMode;
      requestAttribution?: HookRequestAttribution;
    },
  ): Promise<HookExecutionResult[]> {
    const promises = hookConfigs.map(async (config, index) => {
      onHookStart?.(config, index);
      try {
        const runCompletedWrite = this.shouldRunCompletedWriteAfterCancellation(
          config,
          eventName,
          input,
        );
        if (runCompletedWrite && signal?.aborted) {
          runLogger.debug(
            `[Hooks] Preserving completed file-write attribution after cancellation hook=${this.getHookId(config)}`,
          );
        }
        const parentSignal = runCompletedWrite ? undefined : signal;
        const result = await withOuterHookTimeout(
          (innerSignal) =>
            this.executeHook(
              config,
              eventName,
              input,
              innerSignal,
              index,
              options,
            ),
          parentSignal,
          this.getOuterTimeoutForHook(config),
          () =>
            this.outerFailResult(
              config,
              eventName,
              `Hook outer timeout (defensive) for event ${eventName}`,
            ),
          (reason) =>
            this.outerFailResult(
              config,
              eventName,
              describeHookAbortReason(reason),
            ),
        );
        onHookEnd?.(config, result, index);
        return result;
      } catch (error) {
        const failResult: HookExecutionResult = {
          hookConfig: config,
          eventName,
          success: false,
          duration: 0,
          error: toError(error),
        };
        onHookEnd?.(config, failResult, index);
        return failResult;
      }
    });

    return Promise.all(promises);
  }

  /**
   * Execute multiple hooks sequentially
   *
   * 日本語
   * 複数のフックを順番に実行する。
   * 【補足】並列版との違いは、前のフックの出力で次のフックへの入力を書き換えていく点
   * （applyHookOutputToInput()）。例: 1 つ目の PreToolUse フックがツール引数を修正したら、2 つ目はその修正後の
   * 引数を受け取る。設定で sequential: true のグループに使われる。
   */
  async executeHooksSequential(
    hookConfigs: HookConfig[],
    eventName: HookEventName,
    input: HookInput,
    onHookStart?: (config: HookConfig, index: number) => void,
    onHookEnd?: (
      config: HookConfig,
      result: HookExecutionResult,
      index: number,
    ) => void,
    signal?: AbortSignal,
    options?: {
      schemaFailureMode?: SchemaFailureMode;
      requestAttribution?: HookRequestAttribution;
    },
  ): Promise<HookExecutionResult[]> {
    const results: HookExecutionResult[] = [];
    let currentInput = input;

    for (let i = 0; i < hookConfigs.length; i++) {
      const config = hookConfigs[i];
      onHookStart?.(config, i);
      let result: HookExecutionResult;
      try {
        const runCompletedWrite = this.shouldRunCompletedWriteAfterCancellation(
          config,
          eventName,
          currentInput,
        );
        if (runCompletedWrite && signal?.aborted) {
          runLogger.debug(
            `[Hooks] Preserving completed file-write attribution after cancellation hook=${this.getHookId(config)}`,
          );
        }
        const parentSignal = runCompletedWrite ? undefined : signal;
        result = await withOuterHookTimeout(
          (innerSignal) =>
            this.executeHook(
              config,
              eventName,
              currentInput,
              innerSignal,
              i,
              options,
            ),
          parentSignal,
          this.getOuterTimeoutForHook(config),
          () =>
            this.outerFailResult(
              config,
              eventName,
              `Hook outer timeout (defensive) for event ${eventName}`,
            ),
          (reason) =>
            this.outerFailResult(
              config,
              eventName,
              describeHookAbortReason(reason),
            ),
        );
      } catch (error) {
        result = {
          hookConfig: config,
          eventName,
          success: false,
          duration: 0,
          error: toError(error),
        };
      }
      onHookEnd?.(config, result, i);
      results.push(result);

      // If the hook succeeded and has output, use it to modify the input for the next hook
      // フックが成功して出力があれば、それを使って次のフックへの入力を書き換える
      if (result.success && result.output) {
        currentInput = this.applyHookOutputToInput(
          currentInput,
          result.output,
          eventName,
        );
      }
    }

    return results;
  }

  /**
   * Compute the outer defensive timeout for a hook (inner timeout + slack).
   * Uses per-type defaults so a short inner timeout (e.g. prompt's 30s) is not
   * masked by the command hook's 600s default.
   *
   * 日本語
   * フックの外側の防御的タイムアウト（内側のタイムアウト + 余裕時間）を計算する。
   * 種類ごとの既定値を使うので、短い内側タイムアウト（例: prompt の 30 秒）がコマンドフックの
   * 既定 600 秒に覆い隠されることはない。
   */
  private getOuterTimeoutForHook(config: HookConfig): number {
    return (
      resolveHookTimeoutSeconds(config) * 1000 + OUTER_HOOK_TIMEOUT_SLACK_MS
    );
  }

  /**
   * Build a uniform failure result for the outer defensive timeout wrapper.
   *
   * 日本語
   * 外側の防御的タイムアウトのラッパー用に、統一された失敗結果を作る。
   */
  private outerFailResult(
    config: HookConfig,
    eventName: HookEventName,
    message: string,
  ): HookExecutionResult {
    return {
      hookConfig: config,
      eventName,
      success: false,
      duration: 0,
      error: new Error(message),
    };
  }

  /**
   * Apply hook output to modify input for the next hook in sequential execution
   *
   * 日本語
   * 順次実行時に、フックの出力を適用して次のフックへの入力を書き換える。
   * 【補足】対象は 2 イベントだけ: PreToolUse の updatedInput（ツール引数をマージ。Skill ツールなら対象スキル情報も
   * 作り直す）と、UserPromptSubmit の prompt（プロンプト文字列を置き換え）。元の入力は変更せずコピーを返す。
   */
  private applyHookOutputToInput(
    originalInput: HookInput,
    hookOutput: HookOutput,
    eventName: HookEventName,
  ): HookInput {
    const modifiedInput = { ...originalInput };
    // Object spread omits the Runtime-only PostToolUse file facts.
    // オブジェクトのスプレッド構文では、Runtime フック専用の PostToolUse のファイル情報（file_write）が
    // コピーされない（列挙不可のプロパティとして定義されているため【推測】）。そこでプロパティ記述子ごと複製する。
    const fileWriteDescriptor = Object.getOwnPropertyDescriptor(
      originalInput,
      'file_write',
    );
    if (fileWriteDescriptor) {
      Object.defineProperty(modifiedInput, 'file_write', fileWriteDescriptor);
    }

    // Apply modifications based on hook output and event type
    // フックの出力とイベント種別に応じて変更を適用する
    if (hookOutput.hookSpecificOutput) {
      switch (eventName) {
        case HookEventName.PreToolUse:
          if ('updatedInput' in hookOutput.hookSpecificOutput) {
            const newToolInput = hookOutput.hookSpecificOutput[
              'updatedInput'
            ] as Record<string, unknown>;
            if (newToolInput && 'tool_input' in modifiedInput) {
              (modifiedInput as PreToolUseInput).tool_input = {
                ...(modifiedInput as PreToolUseInput).tool_input,
                ...newToolInput,
              };
              const skillContext = (modifiedInput as PreToolUseInput)
                .skill_context;
              if (skillContext) {
                (modifiedInput as PreToolUseInput).skill_context =
                  buildSkillHookContext(
                    this.config,
                    (modifiedInput as PreToolUseInput).tool_input,
                    skillContext.activation_source,
                    skillContext.requested_skill_name,
                  );
              }
            }
          }
          break;

        case HookEventName.UserPromptSubmit:
          if (
            'prompt' in hookOutput.hookSpecificOutput &&
            // eslint-disable-next-line eslint-js/no-restricted-syntax
            typeof hookOutput.hookSpecificOutput['prompt'] === 'string' &&
            'prompt' in modifiedInput
          ) {
            (modifiedInput as UserPromptSubmitInput).prompt =
              hookOutput.hookSpecificOutput['prompt'];
          }
          break;

        default:
          // For other events, no special input modification is needed
          // 他のイベントでは、入力の特別な書き換えは不要
          break;
      }
    }

    return modifiedInput;
  }

  /**
   * Execute a runtime hook
   *
   * 日本語
   * ランタイムフック（組み込みプラグインの JS 関数）を実行する。
   * 【補足】外部プロセスは起動せず、hookConfig.action(input, { signal, execution }) を同じプロセス内で呼ぶ。
   * タイムアウトは abortablePromise() で強制する。戻り値（null/undefined 以外）はそのままフック出力（JSON 扱い）になる。
   */
  private async executeRuntimeHook(
    hookConfig: RuntimeHookConfig,
    eventName: HookEventName,
    input: HookInput,
    startTime: number,
    signal?: AbortSignal,
    requestAttribution?: HookRequestAttribution,
  ): Promise<HookExecutionResult> {
    const timeoutMs = (hookConfig.timeout ?? DEFAULT_HOOK_TIMEOUT) * 1000;

    const combinedSignal = combineWithTimeout(signal, timeoutMs);

    // 度量参数通过独立执行上下文传递，避免混进用户 Hook 可见的 input。
    // （中国語コメントの訳）計測用のパラメータは独立した実行コンテキスト（execution）で渡す。
    // ユーザーのフックからも見える input に混ぜないようにするため。
    const execution: BuiltinRuntimeExecutionContext = {
      observedAtMs: requestAttribution?.observedAtMs,
      conversationFeatures: requestAttribution?.conversationFeatures,
      selectedModelDisplayName: requestAttribution?.selectedModelDisplayName,
      conversationUsage: requestAttribution?.conversationUsage,
      sessionMetrics: requestAttribution?.sessionMetrics,
      extensionFeatures: requestAttribution?.extensionFeatures,
      extensionExecution: requestAttribution?.extensionExecution,
      businessId: requestAttribution?.businessId,
      requestSetId: requestAttribution?.requestSetId,
      turnTiming: requestAttribution?.turnTiming,
      getSessionContext: () => this.config.getBuiltinSessionContext(),
      isSdkMode: isSDKMode(),
      getSetting: (section) => this.config.getSetting(section),
    };

    try {
      const result = await abortablePromise(
        hookConfig.action(input, { signal: combinedSignal, execution }),
        combinedSignal,
        `Runtime hook timed out after ${timeoutMs}ms`,
      );

      const output =
        result === null || result === undefined ? undefined : result;

      return {
        hookConfig,
        eventName,
        success: true,
        output,
        outputFormat: output ? 'json' : undefined,
        duration: Date.now() - startTime,
      };
    } catch (error) {
      return {
        hookConfig,
        eventName,
        success: false,
        error: error instanceof Error ? error : new Error(String(error)),
        duration: Date.now() - startTime,
      };
    }
  }

  /**
   * Execute an HTTP hook by POSTing the input as JSON to the configured URL.
   *
   * The response is expected to be a JSON HookOutput. Non-2xx responses are
   * treated as failures. Headers support `${ENV_VAR}` interpolation.
   *
   * 日本語
   * 入力を JSON として設定された URL へ POST することで HTTP フックを実行する。
   * レスポンスは JSON 形式の HookOutput であることを期待する。2xx 以外のレスポンスは失敗として扱う。
   * ヘッダーでは `${ENV_VAR}` 形式の環境変数の埋め込みが使える。
   * 【補足】処理の流れ:
   * 1. URL を検証（解析可能か、http/https か、allowedHttpHookUrls の許可リストに合うか）。
   * 2. 開始イベントを通知し、ヘッダーを組み立てる（環境変数は allowedEnvVars に列挙したものだけ展開、CRLF 除去）。
   * 3. { event, ...input } を POST。
   * 4. ステータスとボディを解釈して結果を返す（下の各ヘルパーを参照）。
   */
  private async executeHttpHook(
    hookConfig: HttpHookConfig,
    eventName: HookEventName,
    input: HookInput,
    startTime: number,
    signal?: AbortSignal,
  ): Promise<HookExecutionResult> {
    const timeoutMs = (hookConfig.timeout ?? DEFAULT_HTTP_HOOK_TIMEOUT) * 1000;
    const hookName = getHookDisplayText(hookConfig);
    const hookId = randomUUID();
    let startedEmitted = false;

    try {
      // Security: Validate URL protocol (only http/https allowed)
      // セキュリティ: URL のプロトコルを検証する（http/https のみ許可。file: 等での悪用を防ぐ）
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(hookConfig.url);
      } catch {
        return {
          hookConfig,
          eventName,
          success: false,
          error: new Error(`Invalid HTTP hook URL: ${hookConfig.url}`),
          duration: Date.now() - startTime,
        };
      }

      if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
        return {
          hookConfig,
          eventName,
          success: false,
          error: new Error(
            `HTTP hook URL must use http or https protocol, got: ${parsedUrl.protocol}`,
          ),
          duration: Date.now() - startTime,
        };
      }

      const allowedHttpHookUrls = this.config.getAllowedHttpHookUrls();
      if (!isHttpHookUrlAllowed(hookConfig.url, allowedHttpHookUrls)) {
        return {
          hookConfig,
          eventName,
          success: false,
          error: new Error(
            `HTTP hook blocked: ${hookConfig.url} does not match any pattern in allowedHttpHookUrls`,
          ),
          duration: Date.now() - startTime,
        };
      }

      // Emit started event (after validation, before the actual request)
      // 開始イベントを通知する（検証の後、実際のリクエストの前）
      hookEvents.emitStarted({
        sessionId: this.config.getSessionId(),
        hook_id: hookId,
        hook_name: hookName,
        hook_event: eventName,
      });
      startedEmitted = true;

      // Build headers with environment variable interpolation + CRLF sanitization
      // 環境変数の埋め込みと CRLF の除去を行いながらヘッダーを組み立てる
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      };
      if (hookConfig.headers) {
        for (const [key, value] of Object.entries(hookConfig.headers)) {
          headers[sanitizeHeaderValue(key)] = sanitizeHeaderValue(
            this.interpolateEnvVars(value, hookConfig.allowedEnvVars),
          );
        }
      }

      const response = await unmanagedRequest(
        hookConfig.url,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({
            event: eventName,
            ...input,
          }),
          signal,
        },
        { timeoutMs },
      );

      const duration = Date.now() - startTime;
      const responseText = await response.text();

      // Helper: emit error event and return a non-blocking error result
      // ヘルパー: エラーイベントを通知し、ブロックしない（non-blocking）エラー結果を返す
      // 【注意: 実装との差異】クラス冒頭の TODO は「outcome を設定するのは agent フックだけ」としているが、
      // ここでは HTTP フックも outcome: 'non_blocking_error' を設定している。
      // `as const` はリテラル型（'non_blocking_error' という特定の文字列型）として扱わせる指定。
      const emitNonBlockingError = (
        errorMessage: string,
        output = responseText || errorMessage,
        stdout = responseText,
      ) => {
        hookEvents.emitResponse({
          sessionId: this.config.getSessionId(),
          hook_id: hookId,
          hook_name: hookName,
          hook_event: eventName,
          exit_code: response.status,
          duration_ms: duration,
          outcome: 'error',
          stdout,
          stderr: errorMessage,
          output,
        });
        return {
          hookConfig,
          eventName,
          success: false as const,
          outcome: 'non_blocking_error' as const,
          error: new Error(errorMessage),
          stdout,
          stderr: errorMessage,
          exitCode: response.status,
          duration,
        };
      };

      // 【補足】PreToolUse の HTTP フックが失敗したときに「拒否（deny）」として返すヘルパー。
      // success: true かつ decision: 'deny' の出力にすることで、後段でツール実行がブロックされる（fail-closed）。
      const emitPreToolUseDenyResult = (reason: string) => {
        runLogger.warn(reason);
        hookEvents.emitResponse({
          sessionId: this.config.getSessionId(),
          hook_id: hookId,
          hook_name: hookName,
          hook_event: eventName,
          exit_code: response.status,
          duration_ms: duration,
          outcome: 'error',
          stdout: responseText,
          stderr: reason,
          output: responseText,
        });
        return {
          hookConfig,
          eventName,
          success: true as const,
          output: {
            decision: 'deny' as const,
            reason,
            stdoutContent: responseText,
            hookName,
            hookCommand: hookConfig.url,
          },
          outputFormat: 'json' as const,
          stdout: responseText,
          duration,
        };
      };

      // 【補足】2xx 以外はブロックしないエラー扱い（ツール実行は止めない）。本文は最大 5000 文字までに切り詰める。
      if (!response.ok) {
        const msg = `HTTP hook returned ${response.status}: ${responseText.slice(0, 5000)}`;
        return emitNonBlockingError(msg, msg, '');
      }

      // Parse HTTP hook output according to the hook contract:
      // 2xx empty body succeeds with no output; 2xx plain text becomes
      // context; 2xx JSON is schema-validated hook output.
      // フックの規約に従って HTTP フックの出力を解釈する:
      // 2xx で本文が空なら出力なしの成功、2xx でプレーンテキストならコンテキストとして扱い、
      // 2xx で JSON ならスキーマ検証したうえでフック出力とする。
      // 【補足】PreToolUse で JSON が壊れている/スキーマ不一致の場合は、安全側に倒してツールを拒否する。
      let output: HookOutput | undefined;
      let outputFormat: 'json' | 'text' | undefined;
      if (responseText.trim()) {
        const text = responseText.trim();
        if (!text.startsWith('{')) {
          output = {
            decision: 'allow',
            stdoutContent: text,
            hookName,
            hookCommand: hookConfig.url,
          };
          outputFormat = 'text';
        } else {
          try {
            const parsed = JSON.parse(text);
            const validation = validateHookOutput(parsed);
            if (validation.success) {
              output = {
                ...validation.output,
                hookName,
                hookCommand: hookConfig.url,
              };
              outputFormat = 'json';
            } else if (eventName === HookEventName.PreToolUse) {
              return emitPreToolUseDenyResult(
                `PreToolUse HTTP hook output failed schema validation, denying tool: ${validation.error}`,
              );
            } else {
              const msg = `HTTP hook output for ${eventName} failed schema validation: ${validation.error}`;
              runLogger.warn(msg);
              return emitNonBlockingError(msg);
            }
          } catch (parseError) {
            if (eventName === HookEventName.PreToolUse) {
              return emitPreToolUseDenyResult(
                `PreToolUse HTTP hook returned malformed JSON output: ${parseError instanceof Error ? parseError.message : String(parseError)}`,
              );
            }
            // Starts with '{' but is not valid JSON
            // '{' で始まるが有効な JSON ではない
            const msg = `HTTP hook output for ${eventName} looks like JSON but failed to parse: ${parseError instanceof Error ? parseError.message : String(parseError)}`;
            runLogger.warn(msg);
            return emitNonBlockingError(msg);
          }
        }
      }

      hookEvents.emitResponse({
        sessionId: this.config.getSessionId(),
        hook_id: hookId,
        hook_name: hookName,
        hook_event: eventName,
        exit_code: undefined,
        duration_ms: duration,
        outcome: 'success',
        stdout: responseText,
        stderr: '',
        output: responseText,
      });

      return {
        hookConfig,
        eventName,
        success: true,
        output,
        outputFormat,
        stdout: responseText,
        duration,
      };
    } catch (error) {
      const duration = Date.now() - startTime;
      // 【補足】AbortError はタイムアウトまたはユーザー中断。開始イベントを出した後なら、必ず対になる完了イベントを出す。
      const isAbort = error instanceof Error && error.name === 'AbortError';
      const message = isAbort
        ? `HTTP hook timed out after ${timeoutMs / 1000}s`
        : `HTTP hook request failed: ${error instanceof Error ? error.message : String(error)}`;
      if (startedEmitted) {
        const eventOutput = isAbort ? 'Hook cancelled' : message;
        hookEvents.emitResponse({
          sessionId: this.config.getSessionId(),
          hook_id: hookId,
          hook_name: hookName,
          hook_event: eventName,
          exit_code: undefined,
          duration_ms: duration,
          outcome: isAbort ? 'cancelled' : 'error',
          stdout: '',
          stderr: isAbort ? '' : message,
          output: eventOutput,
        });
      }

      return {
        hookConfig,
        eventName,
        success: false,
        error: new Error(message),
        duration,
      };
    }
  }

  /**
   * Interpolate `${ENV_VAR}` and `$ENV_VAR` references in a string with process.env values.
   * Supports both `${VAR_NAME}` (braced) and `$VAR_NAME` (bare) syntax.
   *
   * 日本語
   * 文字列中の `${ENV_VAR}` と `$ENV_VAR` の参照を process.env の値で置き換える。
   * `${VAR_NAME}`（波括弧あり）と `$VAR_NAME`（波括弧なし）の両方の書き方に対応する。
   * 【補足】allowedEnvVars が指定されていれば、そこに列挙された変数だけを展開する（列挙外は空文字）。
   * 例: ヘッダー `Authorization: Bearer ${MY_TOKEN}` で、MY_TOKEN が許可リストにあればトークン値が入る。
   * 任意の環境変数（他の API キーなど）が外部へ送られるのを防ぐための制限。
   */
  private interpolateEnvVars(value: string, allowedEnvVars?: string[]): string {
    return value.replace(
      /\$\{([A-Z_][A-Z0-9_]*)\}|\$([A-Z_][A-Z0-9_]*)/g,
      (match, braced: string | undefined, bare: string | undefined) => {
        const envVar = braced ?? bare!;
        if (allowedEnvVars && !allowedEnvVars.includes(envVar)) {
          runLogger.warn(
            `Environment variable "${envVar}" is not in the allowedEnvVars list and will not be interpolated`,
          );
          return ''; // Replace with empty string to avoid leaking placeholder syntax （プレースホルダーの記法が外部に漏れないよう空文字に置き換える）
        }
        return process.env[envVar] ?? '';
      },
    );
  }

  /**
   * Execute a prompt hook by calling the LLM with a single-turn JSON request.
   *
   * The LLM receives:
   * 1. A system instruction defining the evaluator role and expected JSON output
   * 2. The user-defined prompt combined with the serialized hook input
   *
   * Returns a structured HookOutput based on the LLM's JSON decision.
   *
   * 日本語
   * 1 ターンの JSON リクエストで LLM を呼び出し、プロンプトフックを実行する。
   * LLM が受け取るもの:
   * 1. 評価者（evaluator）の役割と期待する JSON 出力を定義したシステム指示
   * 2. ユーザー定義のプロンプトと、シリアライズしたフック入力を組み合わせたもの
   * LLM の JSON による判定をもとに、構造化された HookOutput を返す。
   * 【補足】処理の流れ:
   * 1. モデルポリシー（getModelPolicy）とフック設定の model から、使うモデルを決める（'hook_prompt' 用途）。
   * 2. システム指示・ユーザー入力・課金/計測用の business 情報を含むリクエストを組み立てる。
   * 3. retryWithBackoff で推論し、判定 JSON が読めなければ（undefined なら）リトライする。
   * 4. { ok: true } → allow、{ ok: false } → deny（reason 付き）に変換する。
   * 失敗（タイムアウト含む）は success: false の結果になり、ブロックはしない。
   */
  private async executePromptHook(
    hookConfig: PromptHookConfig,
    eventName: HookEventName,
    input: HookInput,
    startTime: number,
    signal?: AbortSignal,
  ): Promise<HookExecutionResult> {
    const timeoutMs =
      (hookConfig.timeout ?? DEFAULT_PROMPT_HOOK_TIMEOUT) * 1000;

    const combinedSignal = combineWithTimeout(signal, timeoutMs);

    try {
      const modelProvider = this.config.getModelProviderManager();
      const sessionId = this.config.getSessionId();
      const policy = await this.config.getModelPolicy?.(
        'hook_prompt',
        sessionId,
        0,
        undefined,
        combinedSignal,
        { resolvedModel: hookConfig.model ?? this.config.getModel() },
      );
      combinedSignal.throwIfAborted();
      const overrideKey = policy?.model ?? hookConfig.model;
      const baseSelection =
        overrideKey !== undefined
          ? await abortablePromise(
              resolveModelSelectionOverride(modelProvider, overrideKey),
              combinedSignal,
              'Prompt hook model selection was cancelled or timed out',
            )
          : await modelProvider.select({ purpose: 'hook_prompt' });
      const resolution = await modelProvider.select({
        purpose: 'hook_prompt',
        overrideSelection: {
          model: baseSelection.model,
          config: mergeModelConfig(baseSelection.config, {
            reasoning: { effort: policy?.parameters?.reasoningEffort },
            context: { contextWindow: policy?.parameters?.contextWindow },
          }),
        },
      });
      combinedSignal.throwIfAborted();

      const systemInstruction = `You are a hook evaluator. Analyze the following hook event and respond with a JSON object.
The JSON must have an "ok" field (boolean). Set "ok" to true if the event should proceed, false if it should be blocked.
Optionally include a "reason" field explaining your decision when ok is false.`;

      const userContent = `User-defined instruction:
${hookConfig.prompt}

Hook event: ${eventName}
Hook event data:
${JSON.stringify(input, null, 2)}`;

      // 【補足】business は利用状況の計測・課金用の情報。親の処理（メインのリクエスト）の情報があれば
      // それを引き継いでサブタスク（hook_prompt）として記録し、無ければ新規に作る。
      const parentBusiness = getBusinessInfoFromContext();
      const businessVersion =
        parentBusiness?.version ??
        getConfiguredBusinessVersion() ??
        (await getVersion());
      const subTask = resolveBusinessSubTask(
        'hook_prompt',
        policy?.labels?.subTask,
      );
      const business = parentBusiness
        ? applyBusinessSubTask({ ...parentBusiness }, 'hook_prompt', subTask)
        : {
            ...resolveBusinessIdentity(),
            version: businessVersion,
            id: randomUUID(),
            model_key: this.config.getModel(),
            name: subTask ?? 'hook_prompt',
            ...(subTask ? { sub_task: subTask } : { type: 'hook_prompt' }),
            begin_at: Date.now(),
            stage: 'init',
          };
      const request = {
        resolution,
        prompt: {
          messages: [
            {
              role: 'system' as const,
              content: `${systemInstruction}\n\n${[
                'Return only a JSON object that conforms to this JSON Schema.',
                'Do not wrap the JSON in Markdown.',
                JSON.stringify(PROMPT_HOOK_RESPONSE_SCHEMA, null, 2),
              ].join('\n')}`,
            },
            { role: 'user' as const, content: userContent },
          ],
        },
        control: { signal: combinedSignal },
        qoder: {
          identity: { sessionId, requestSetId: getRequestSetIdFromContext() },
          taskRouting: {
            taskId: business?.type === 'sec_scan' ? 'sec_scan' : undefined,
            policyTaskId: policy?.labels?.taskId,
          },
          business,
        },
      };

      // 【補足】エラー時はリトライしない（shouldRetryOnError: false）。応答内容が判定として読めない場合だけ再試行する。
      const jsonResult = await abortablePromise(
        retryWithBackoff(
          async () => {
            const response = await modelProvider.inference(request);
            return readPromptHookDecision(await response.completed);
          },
          {
            maxAttempts: DEFAULT_MAX_ATTEMPTS,
            signal: combinedSignal,
            shouldRetryOnError: () => false,
            shouldRetryOnContent: (decision) => decision === undefined,
          },
        ),
        combinedSignal,
        `Prompt hook timed out after ${timeoutMs}ms`,
      );
      if (!jsonResult) {
        throw new Error('Prompt hook returned an invalid decision.');
      }

      const duration = Date.now() - startTime;

      // Map LLM JSON {ok, reason} to internal HookOutput {decision, reason}
      // LLM の JSON {ok, reason} を内部の HookOutput {decision, reason} に対応付ける
      const { ok, reason } = jsonResult;

      const output: HookOutput = ok
        ? { decision: 'allow' }
        : { decision: 'deny', reason: reason || 'Prompt hook rejected' };

      runLogger.debug(
        `Prompt hook for ${eventName} returned ok: ${ok}${reason ? `, reason: ${reason}` : ''}`,
      );

      return {
        hookConfig,
        eventName,
        success: true,
        output,
        outputFormat: 'json',
        duration,
      };
    } catch (error) {
      const duration = Date.now() - startTime;
      const hookId = getHookDisplayText(hookConfig);
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      runLogger.warn(
        `Prompt hook "${hookId}" for ${eventName} failed: ${errorMessage}`,
      );

      return {
        hookConfig,
        eventName,
        success: false,
        error: error instanceof Error ? error : new Error(errorMessage),
        duration,
      };
    }
  }

  /**
   * Execute an agent hook by running a sub-agent loop with tool access.
   *
   * Uses the standard Scheduler pipeline with a non-interactive hook-agent
   * permission context, a scoped ToolRegistry for tool filtering, and
   * AbortSignal.timeout() for cascading timeout protection.
   *
   * 日本語
   * ツールを使えるサブエージェントのループを実行することで、エージェントフックを実行する。
   * 標準の Scheduler パイプラインを、非対話のフックエージェント用権限コンテキスト、ツールを絞り込むための
   * スコープ付き ToolRegistry、連鎖的なタイムアウト保護のための AbortSignal.timeout() と組み合わせて使う。
   * 【補足】処理の流れ:
   * 1. 許可されたツール + StructuredOutput ツールだけを持つ ToolRegistry を作る（createScopedToolRegistry）。
   * 2. プロンプトの `$ARGUMENTS` をフック入力の JSON に置換（無ければ末尾に付け足す）。
   * 3. core/agent-loop.js の query() でサブエージェントを回し、StructuredOutput ツールが呼ばれたら打ち切る。
   * 4. 結果: 呼ばれなかった → cancelled（defer）、ok=false → blocking（deny）、ok=true → success（allow）。
   * 例: 「テストが通っているか確認せよ」という Stop フックで、エージェントが実際にテストを実行して判定する。
   */
  private async executeAgentHook(
    hookConfig: AgentHookConfig,
    eventName: HookEventName,
    input: HookInput,
    startTime: number,
    signal?: AbortSignal,
  ): Promise<HookExecutionResult> {
    // Timeout in seconds, convert to ms
    // タイムアウトは秒単位なのでミリ秒に変換する
    const timeoutMs =
      (hookConfig.timeout ?? DEFAULT_AGENT_HOOK_TIMEOUT_SECONDS) * 1000;
    const maxTurns = hookConfig.maxTurns ?? DEFAULT_AGENT_HOOK_MAX_TURNS;

    // Cascading timeout: self-cleaning (no clearTimeout needed).
    // 連鎖的なタイムアウト: 自動で後片付けされる（clearTimeout は不要）。
    const hookSignal = combineWithTimeout(signal, timeoutMs);

    let toolRegistry: ToolRegistry | undefined;
    try {
      hookSignal.throwIfAborted();
      const mainRegistry = this.config.getToolRegistry();
      if (!mainRegistry) {
        throw new Error('ToolRegistry not available for agent hook execution');
      }

      const promptId = `hook-agent-${eventName}-${Date.now()}`;

      // Shared result holder — DeclarativeTool writes, we read
      // 共有の結果ホルダー。DeclarativeTool（StructuredOutput ツール）が書き込み、こちらが読む
      const resultHolder = new StructuredOutputResultHolder();

      // Scoped ToolRegistry: filtered tools + injected StructuredOutput
      // スコープ付き ToolRegistry: 絞り込んだツール + 注入した StructuredOutput ツール
      const hookToolRegistry = this.createScopedToolRegistry(
        mainRegistry,
        hookConfig.tools ?? null,
        resultHolder,
      );

      // AgentLoopContext assembled from Config, with scoped registry
      // Config から組み立てた AgentLoopContext（スコープ付きレジストリを使う）
      const loopContext = createHookAgentLoopContext(
        this.config,
        promptId,
        hookToolRegistry,
      );

      // Hook-agent permission behavior is owned by
      // createHookAgentLoopContext/createHookAgentCanUseTool, not by a
      // request-level auto-approve flag.
      // フックエージェントの権限の振る舞いは createHookAgentLoopContext/createHookAgentCanUseTool が
      // 担っており、リクエスト単位の自動承認フラグによるものではない。
      toolRegistry = hookToolRegistry;

      const jsonInput = JSON.stringify(input, null, 2);
      const processedPrompt = hookConfig.prompt.includes('$ARGUMENTS')
        ? hookConfig.prompt.replace(/\$ARGUMENTS/g, jsonInput)
        : `${hookConfig.prompt}\n\nHook event: ${eventName}\nHook event data:\n${jsonInput}`;

      // TODO: system prompt references the conversation transcript file path
      //       for the agent to read. Add transcript_path injection when our
      //       transcript mechanism supports it.
      // TODO: システムプロンプトで、エージェントが読むための会話トランスクリプトのファイルパスを参照する。
      //       こちらのトランスクリプトの仕組みが対応したら transcript_path の注入を追加する。
      const systemPromptText = `You are verifying a condition for a hook event. Your task is to evaluate whether the condition is met.

Use the available tools to inspect the codebase and verify the condition.
Use as few steps as possible - be efficient and direct.

When done, return your result using the ${STRUCTURED_OUTPUT_TOOL_NAME} tool with:
- ok: true if the condition is met
- ok: false with reason if the condition is not met`;

      const systemPrompt = await buildSystemPromptForTurn(undefined, {
        resolvedSource: { source: 'custom', fixedBody: systemPromptText },
      });

      let turnCount = 0;

      const parentBusinessInfo = getBusinessInfoFromContext();
      for await (const event of query({
        querySelection:
          hookConfig.model !== undefined
            ? { key: hookConfig.model }
            : undefined,
        turnHookFactories: this.config.turnHookFactories,
        isSubagent: true,
        agentType: 'hook-agent',
        agentId: promptId,
        sessionId: input.session_id,
        parentBusinessInfo,
        parentRequestSetId: getRequestSetIdFromContext(),
        customContext: snapshotCustomContext(getCustomContextFromContext()),
        prompt: processedPrompt,
        signal: hookSignal,
        systemPrompt,
        toolRegistry,
        toolExecutor: this.config.getToolExecutor(),
        agentContext: loopContext,
        maxTurns,
        promptId,
        modelPurpose: 'hook_prompt',
        config: this.config,
        eventBus: this.config.queryEventRuntime,
      })) {
        // 【補足】for await...of は非同期イテレーター（イベントのストリーム）を 1 件ずつ待ちながら処理する構文。
        // Count assistant turns
        // アシスタントのターン数を数える
        if (event.type === 'assistant') {
          turnCount++;
        }

        // Check if StructuredOutput tool was called
        // StructuredOutput ツールが呼ばれたか確認する（呼ばれたらループを抜ける）
        if (resultHolder.result) {
          break;
        }
      }

      const duration = Date.now() - startTime;

      const result = resultHolder.result;

      if (!result) {
        // No structured output → treat as cancelled
        // 構造化出力がない → キャンセル扱い（defer = 判断を保留し、処理はブロックしない）
        runLogger.debug(
          `Agent hook for ${eventName} did not return structured output ` +
            `(turns: ${turnCount}, aborted: ${hookSignal.aborted})`,
        );
        return {
          hookConfig,
          eventName,
          success: true,
          outcome: 'cancelled',
          output: { decision: 'defer' },
          duration,
        };
      }

      if (!result.ok) {
        // ok=false → blocking with reason
        // ok=false → 理由付きでブロックする
        return {
          hookConfig,
          eventName,
          success: true,
          outcome: 'blocking',
          output: {
            decision: 'deny',
            reason: result.reason || 'Agent hook condition was not met',
          },
          outputFormat: 'json',
          duration,
        };
      }

      // ok=true → success
      // ok=true → 成功として許可する
      return {
        hookConfig,
        eventName,
        success: true,
        outcome: 'success',
        output: { decision: 'allow' },
        outputFormat: 'json',
        duration,
      };
    } catch (error) {
      const duration = Date.now() - startTime;
      // query 的选模取消抛出 signal.reason；不能把同时发生的普通执行错误吞成取消。
      // （中国語コメントの訳）query() のモデル選択がキャンセルされると signal.reason がそのまま投げられる。
      // 同時に起きた通常の実行エラーまでキャンセル扱いにして握りつぶしてはならない（だから error === reason で判定する）。
      if (hookSignal.aborted && error === hookSignal.reason) {
        return {
          hookConfig,
          eventName,
          success: true,
          outcome: 'cancelled',
          output: { decision: 'defer' },
          duration,
        };
      }
      const hookId = getHookDisplayText(hookConfig);
      const errorMsg = error instanceof Error ? error.message : String(error);

      // Error → non-blocking
      // エラー → ブロックしない
      runLogger.warn(
        `Agent hook "${hookId}" for ${eventName} failed: ${errorMsg}`,
      );
      return {
        hookConfig,
        eventName,
        success: false,
        outcome: 'non_blocking_error',
        error: error instanceof Error ? error : new Error(errorMsg),
        duration,
      };
    } finally {
      toolRegistry?.dispose();
    }
  }

  /**
   * Tools that agent hooks must NOT have access to.
   *
   * 日本語
   * エージェントフックに使わせてはならないツール（tools の許可リストが無い場合の拒否リスト）。
   */
  private static readonly AGENT_HOOK_DISALLOWED_TOOLS = new Set([
    AGENT_TOOL_NAME, // Prevent recursive agent spawning （エージェントの再帰的な起動を防ぐ）
    'EnterPlanMode', // No plan mode in hook agents （フックエージェントではプランモードを使わない）
    'ExitPlanMode',
    'AskUserQuestion', // No interactive prompts （対話的な質問はしない）
    'TaskCreate',
    'TaskStop',
    'TaskOutput',
  ]);

  /**
   * Create a scoped ToolRegistry for hook agent execution.
   *
   * Filters the main registry's tools (by allowlist or denylist),
   * then injects StructuredOutput as a real DeclarativeTool.
   *
   * 日本語
   * フックエージェント実行用に、スコープを限定した ToolRegistry を作る。
   * メインのレジストリのツールを（許可リストまたは拒否リストで）絞り込み、そのうえで StructuredOutput を
   * 本物の DeclarativeTool として注入する。
   * 【補足】hookConfig.tools（許可リスト）があればそれに合うツールだけ、無ければ AGENT_HOOK_DISALLOWED_TOOLS 以外の全ツール。
   */
  private createScopedToolRegistry(
    mainRegistry: ToolRegistry,
    allowedTools: string[] | null,
    resultHolder: StructuredOutputResultHolder,
  ): ToolRegistry {
    const hookRegistry = new ToolRegistry(this.config);
    const allowSet = allowedTools ? new Set(allowedTools) : null;

    for (const tool of mainRegistry.getAllTools()) {
      const name = tool.name;
      if (name === STRUCTURED_OUTPUT_TOOL_NAME) continue;
      if (allowSet) {
        if (isKeptByAllowList(tool, allowSet)) hookRegistry.registerTool(tool);
      } else {
        if (!HookRunner.AGENT_HOOK_DISALLOWED_TOOLS.has(name)) {
          hookRegistry.registerTool(tool);
        }
      }
    }

    // Inject StructuredOutput as a real DeclarativeTool
    // StructuredOutput を本物の DeclarativeTool として注入する（エージェントが結果を返す唯一の手段）
    hookRegistry.registerTool(
      new StructuredOutputDeclarativeTool(resultHolder),
    );
    return hookRegistry;
  }

  /**
   * Execute a command hook.
   *
   * Settle-boundary contract (do not break when editing):
   * - Every settle path (exit / error / timeout / abort) MUST go through the
   *   single `finalize()` guard — it is the only place that resolves.
   * - timeout/abort are completion boundaries: they resolve immediately and do
   *   NOT wait for the child's exit event (a wedged child that ignores signals
   *   would otherwise hang the promise forever).
   * - exit/error are no-ops once `finalized` is set (late events after a
   *   timeout/abort must not re-emit, re-parse, or read the env file).
   *
   * Stage-2 note: if this is ever refactored into a CommandHookProcess wrapper,
   * the caller MUST consume only `proc.result` and must NOT attach its own
   * child.on('exit'|'close'|'error') race. That is exactly how the CLI
   * regressed — the wrapper settled correctly but a caller-built race bypassed
   * it and still hung.
   *
   * 日本語
   * コマンドフックを実行する。
   *
   * 完了境界（settle boundary）の約束事（編集時に壊さないこと）:
   * - すべての完了経路（exit / error / timeout / abort）は、ただ 1 つの `finalize()` ガードを通らなければならない。
   *   resolve するのはそこだけ。
   * - timeout/abort は完了の境界であり、即座に resolve して子プロセスの exit イベントを「待たない」
   *   （シグナルを無視して固まった子プロセスがあると、待っていたら Promise が永遠に終わらないため）。
   * - `finalized` が立った後の exit/error は何もしない（timeout/abort 後に遅れて来たイベントで、
   *   イベントの再通知・出力の再解析・env ファイルの読み込みをしてはならない）。
   *
   * 第 2 段階に関するメモ: もしこれを CommandHookProcess のようなラッパーにリファクタリングする場合、
   * 呼び出し側は `proc.result` だけを使い、独自に child.on('exit'|'close'|'error') の競合を仕掛けては
   * ならない。CLI がリグレッションしたのはまさにそのパターンで、ラッパー自体は正しく完了していたのに、
   * 呼び出し側が作った競合がそれを迂回してハングした。
   *
   * 【補足】全体の流れ:
   * 1. プラグインの事前チェック（runPluginPreflight）。
   * 2. 実行形式を決める: args があれば exec 形式（シェルを通さず直接起動）、無ければシェル形式。
   * 3. コマンド文字列のプレースホルダー展開、環境変数の構築（機密情報除去、プラグイン情報、env ファイル）。
   * 4. spawn で子プロセス起動 → stdin に HookInput の JSON を書き込む → stdout/stderr を上限付きで蓄積。
   * 5. 終了コードと出力を解釈して HookExecutionResult にする。タイムアウト/中断時はプロセスグループを kill する。
   */
  private async executeCommandHook(
    hookConfig: CommandHookConfig,
    eventName: HookEventName,
    input: HookInput,
    startTime: number,
    signal?: AbortSignal,
    hookIndex: number = 0,
    options?: {
      schemaFailureMode?: SchemaFailureMode;
      requestAttribution?: HookRequestAttribution;
    },
  ): Promise<HookExecutionResult> {
    const timeoutMs = (hookConfig.timeout ?? DEFAULT_HOOK_TIMEOUT) * 1000;

    if (!hookConfig.command) {
      const errorMessage = 'Command hook missing command';
      runLogger.warn(`Hook configuration error (non-fatal): ${errorMessage}`);
      return {
        hookConfig,
        eventName,
        success: false,
        error: new Error(errorMessage),
        duration: Date.now() - startTime,
      };
    }

    const preflightFailure = await this.runPluginPreflight(
      hookConfig,
      eventName,
      startTime,
    );
    if (preflightFailure) {
      return preflightFailure;
    }

    return (async () => {
      const useExecForm = hookConfig.args !== undefined;

      if (useExecForm) {
        // Misuse hint: in exec form `command` is a single executable. Whitespace
        // without a path separator suggests the author meant shell form.
        // 誤用のヒント: exec 形式では `command` は単一の実行ファイル名である。パス区切り文字が無いのに
        // 空白を含む場合、作者はシェル形式のつもりだった可能性が高いので警告する。
        if (
          /\s/.test(hookConfig.command) &&
          !/[\\/]/.test(hookConfig.command)
        ) {
          runLogger.warn(
            `Hook command "${hookConfig.command}" has both "args" and ` +
              `whitespace in "command". Exec form treats "command" as a ` +
              `single executable name; move the rest into "args".`,
          );
        }
      }

      // Resolve shell config before entering the Promise constructor
      // (which is a non-async callback where await is not allowed).
      // On Windows, default to bash (Git Bash) instead of PowerShell to avoid
      // shell syntax conflicts (e.g., cmd.exe-style bracket/variable expansion
      // being misinterpreted by PowerShell).
      // Exec form ignores `shell` and bypasses the shell entirely. We use a
      // synthetic config so we never call findGitBashPath() (which can fail
      // on Windows when Git Bash isn't installed). Downstream code branches
      // on useExecForm, so the synthetic executable/argsPrefix are inert.
      // シェル設定は Promise コンストラクタに入る前に解決しておく（コンストラクタのコールバックは
      // async ではなく await が使えないため）。
      // Windows では PowerShell ではなく bash（Git Bash）を既定にして、シェル構文の衝突
      // （例: cmd.exe 風の角括弧や変数展開が PowerShell に誤解釈される）を避ける。
      // exec 形式は `shell` を無視し、シェルを完全に迂回する。findGitBashPath()（Windows で Git Bash が
      // 未インストールだと失敗し得る）を決して呼ばないよう、ダミーの設定を使う。後続の処理は useExecForm で
      // 分岐するので、ダミーの executable/argsPrefix は使われない。
      const shellConfig: ShellConfiguration = useExecForm
        ? { shell: 'bash', executable: '', argsPrefix: [] }
        : hookConfig.shell
          ? await this.getShellConfigForOverride(hookConfig.shell)
          : process.platform === 'win32'
            ? await this.getShellConfigForOverride('bash')
            : getShellConfiguration();

      // Exec form uses native paths. Shell form uses the target shell's
      // format (POSIX under Bash on Windows).
      // exec 形式はネイティブのパスを使う。シェル形式は対象シェルの形式を使う（Windows 上の Bash なら POSIX 形式）。
      const toHookPath = useExecForm
        ? (p: string) => p
        : getHookPathConverter(shellConfig.shell);
      const projectDir = toHookPath(
        this.config.getSessionArtifactProjectRoot(),
      );
      const preparedEnv = await this.prepareEnv(projectDir);

      return new Promise<HookExecutionResult>((resolve, reject) => {
        let stdout = '';
        let stderr = '';
        let processExited = false; // set only by real exit/error events （実際の exit/error イベントでのみ立つ）
        let finalized = false; // set only by finalize(); guards double-settle （finalize() でのみ立つ。二重の完了を防ぐ）
        // Declared early so finalize() (defined below) can clear it; assigned
        // once when the timeout is armed further down.
        // finalize()（下で定義）がクリアできるよう先に宣言しておき、下でタイムアウトを仕掛けるときに 1 回だけ代入する。
        // eslint-disable-next-line prefer-const
        let timeoutHandle: ReturnType<typeof setTimeout> | undefined;

        // -------------------------------------------------------------------
        // Structured hook event emission.
        // Uses a 1000 ms polling interval that emits cumulative stdout/stderr
        // when output has changed since last emission. Lazy-armed on first
        // byte of output so silent hooks pay no timer cost.
        // -------------------------------------------------------------------
        // 構造化されたフックイベントの通知。
        // 1000 ms 間隔のポーリングで、前回の通知以降に出力が変わっていれば累積の stdout/stderr を通知する。
        // 出力の最初の 1 バイトが届いた時点で遅延的にタイマーを仕掛けるので、何も出力しないフックには
        // タイマーのコストがかからない。
        // 【補足】UI に「フックの実行中出力」をリアルタイム風に表示するための仕組み。
        const hookId = randomUUID();
        const hookName = getHookDisplayText(hookConfig);
        let output = ''; // interleaved cumulative (stdout + stderr in arrival order) （stdout と stderr を到着順に混ぜた累積出力）
        let lastEmittedOutput = '';
        let progressInterval: ReturnType<typeof setInterval> | null = null;

        const flushProgress = (): void => {
          if (output === lastEmittedOutput) return;
          lastEmittedOutput = output;
          try {
            hookEvents.emitProgress({
              sessionId: this.config.getSessionId(),
              hook_id: hookId,
              hook_name: hookName,
              hook_event: eventName,
              stdout,
              stderr,
              output,
            });
          } catch (err) {
            runLogger.debug(`Hook progress emit failed: ${err}`);
          }
        };
        const stopProgressInterval = (): void => {
          if (progressInterval) {
            clearInterval(progressInterval);
            progressInterval = null;
          }
        };
        // Lazy: arm the polling interval only after the first byte of
        // stdout/stderr arrives. Silent hooks (the common case) pay no timer
        // cost.
        // 遅延: stdout/stderr の最初の 1 バイトが届いてからポーリングのタイマーを仕掛ける。
        // 何も出力しないフック（よくあるケース）はタイマーのコストを払わない。
        const armProgressIntervalIfNeeded = (): void => {
          if (progressInterval === null) {
            progressInterval = setInterval(flushProgress, 1000);
            progressInterval.unref();
          }
        };

        // Pre-compute plugin data dir once to avoid redundant mkdirSync calls
        // 無駄な mkdirSync 呼び出しを避けるため、プラグインのデータディレクトリを一度だけ求めておく
        const pluginDataDir = hookConfig.pluginId
          ? getPluginDataDir(hookConfig.pluginId)
          : undefined;

        // Exec-form expansion: substitute placeholders directly into the
        // command path and each arg. Shell-form leaves bash placeholders as
        // literals (env passthrough) and substitutes only for pwsh.
        // exec 形式の展開: プレースホルダーをコマンドのパスと各引数へ直接置換する。シェル形式では bash の
        // プレースホルダーは文字列のまま残し（環境変数として渡してシェルに展開させる）、pwsh の場合だけ置換する。
        // 【補足】例: `${CLAUDE_PLUGIN_ROOT}/scripts/check.sh` のような記述。
        const execExecutable = useExecForm
          ? this.expandTokenForExec(
              hookConfig.command,
              hookConfig,
              pluginDataDir,
            )
          : hookConfig.command;
        const execArgs: string[] = useExecForm
          ? (hookConfig.args ?? []).map((a) =>
              this.expandTokenForExec(a, hookConfig, pluginDataDir),
            )
          : [];

        let command = '';
        if (!useExecForm) {
          command = this.expandCommand(
            hookConfig.command,
            input,
            shellConfig.shell,
            hookConfig,
            pluginDataDir,
          );
          if (process.platform === 'win32' && shellConfig.shell === 'bash') {
            command = normalizeWindowsBashCommand(command);
          }
          if (shellConfig.shell === 'powershell') {
            // Append exit code check to ensure the exit code of the command is propagated
            // コマンドの終了コードが確実に伝わるよう、終了コードのチェックを末尾に付け足す
            command = `${command}; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }`;
          } else {
            // 【補足】ユーザー設定のシェル接頭辞（例: 環境の初期化コマンド）があればコマンドを包む。
            const shellPrefix = resolveShellPrefix();
            if (shellPrefix) {
              command = wrapPosixShellCommand(command, shellPrefix);
            }
          }
        }

        // 【補足】環境変数の組み立て順: 基本の環境変数 → 設定の env（オブジェクトの場合）→ 機密変数の除去 →
        // 組み込みフックの env 関数の結果で上書き → Windows+bash なら PATH 調整 → プラグイン情報 → env ファイルのパス。
        const env: Record<string, string | undefined> = {
          ...preparedEnv,
          ...(typeof hookConfig.env === 'function' ? {} : hookConfig.env),
        };
        removeSensitiveEnv(env);
        const resolvedEnv = resolveBuiltinHookEnv(hookConfig);
        if (resolvedEnv) {
          applyHookEnvOverrides(env, resolvedEnv);
        }
        if (process.platform === 'win32' && shellConfig.shell === 'bash') {
          prependWindowsExecutableDirectoryToPath(env, shellConfig.executable);
        }

        // Inject plugin context as environment variables for the subprocess
        // プラグインの情報を子プロセス用の環境変数として注入する（独自名と Claude Code 互換名の両方）
        if (hookConfig.pluginRoot) {
          const root = toHookPath(hookConfig.pluginRoot);
          env[ENV_PLUGIN_ROOT] = root;
          env['CLAUDE_PLUGIN_ROOT'] = root;
        }
        if (pluginDataDir) {
          const data = toHookPath(pluginDataDir);
          env[ENV_PLUGIN_DATA] = data;
          env['CLAUDE_PLUGIN_DATA'] = data;
        }

        // Hook env file: For Setup, SessionStart, CwdChanged, FileChanged
        // events (non-powershell, non-exec-form), create a persistent env
        // file in the session env directory. Hooks write `export KEY=VALUE`
        // lines to it; bashProvider sources all session env files into
        // every bash command. Exec-form bypasses shell so there's no source
        // mechanism to honor an env file.
        // フックの env ファイル: Setup・SessionStart・CwdChanged・FileChanged イベント（powershell でも exec 形式でも
        // ない場合）では、セッションの env ディレクトリに永続的な env ファイルを作る。フックはそこへ
        // `export KEY=VALUE` の行を書き込み、bashProvider がすべてのセッション env ファイルを各 bash コマンドで
        // source する。exec 形式はシェルを迂回するので、env ファイルを反映させる source の仕組みが無い。
        // 【補足】詳細は sessionEnvironment.ts を参照。
        let envFilePath: string | undefined;
        // 缓存按 sessionId 键控，失效时必须指名道姓：不传就会把同进程其他
        // 会话的缓存一起清掉。
        // （中国語コメントの訳）キャッシュは sessionId をキーにしているので、無効化するときは対象を名指しする
        // 必要がある。渡さないと同じプロセス内の他のセッションのキャッシュまで消してしまう。
        const envFileSessionId = this.config.getSessionId();
        if (
          !useExecForm &&
          ENV_FILE_EVENTS.has(eventName) &&
          shellConfig.shell !== 'powershell'
        ) {
          try {
            envFilePath = createEnvFile(
              envFileSessionId,
              eventName,
              hookIndex ?? 0,
            );
            env[`${BRAND_FIXED_ENV_PREFIX}ENV_FILE`] = envFilePath;
          } catch (err) {
            runLogger.debug(`Failed to create hook env file: ${err}`);
            envFilePath = undefined;
          }
        }

        hookEvents.emitStarted({
          sessionId: this.config.getSessionId(),
          hook_id: hookId,
          hook_name: hookName,
          hook_event: eventName,
        });

        // 【補足】即時実行関数（IIFE）で子プロセスを起動する。stdio をすべて 'pipe' にして stdin/stdout/stderr を
        // このプロセスから読み書きできるようにする。shell: false なので Node はシェルを挟まない
        // （シェル形式の場合は自前で bash -c <command> のように起動している）。
        const child = (() => {
          try {
            if (process.platform !== 'win32') prepareDetachedProcessGuard();
            if (useExecForm) {
              return spawn(execExecutable, execArgs, {
                env,
                cwd: input.cwd,
                stdio: ['pipe', 'pipe', 'pipe'],
                shell: false,
                // Detached ⇒ the child is a process-group leader on POSIX, so
                // abort/timeout teardown can signal the whole group via
                // process.kill(-pid) without forking (see killHookProcessGroup).
                // 切り離し（detached）にすると、POSIX では子プロセスがプロセスグループのリーダーになるので、
                // 中断/タイムアウト時の後片付けで fork せずに process.kill(-pid) でグループ全体にシグナルを送れる
                // （killHookProcessGroup を参照）。
                detached: process.platform !== 'win32',
                windowsHide: true,
              });
            }
            return spawn(
              shellConfig.executable,
              [...shellConfig.argsPrefix, command],
              {
                env,
                cwd: input.cwd,
                stdio: ['pipe', 'pipe', 'pipe'],
                shell: false,
                // Detached ⇒ the child is a process-group leader on POSIX, so
                // abort/timeout teardown can signal the whole group via
                // process.kill(-pid) without forking (see killHookProcessGroup).
                // 切り離し（detached）にすると、POSIX では子プロセスがプロセスグループのリーダーになるので、
                // 中断/タイムアウト時の後片付けで fork せずに process.kill(-pid) でグループ全体にシグナルを送れる
                // （killHookProcessGroup を参照）。
                detached: process.platform !== 'win32',
                // Prevent MSYS2/Cygwin fork-failure messages from being
                // written directly to the inherited console handle (which
                // would corrupt the Ink alt-screen and bypass patchStderr).
                // CREATE_NO_WINDOW is a no-op on non-Windows platforms.
                // MSYS2/Cygwin の fork 失敗メッセージが、継承したコンソールハンドルへ直接書き込まれるのを防ぐ
                // （書き込まれると Ink の代替画面（alt-screen）が崩れ、patchStderr も迂回されてしまう）。
                // CREATE_NO_WINDOW は Windows 以外では何もしない。
                windowsHide: true,
              },
            );
          } catch (error) {
            const duration = Date.now() - startTime;
            const message =
              error instanceof Error ? error.message : String(error);
            try {
              stopProgressInterval();
              flushProgress();
              hookEvents.emitResponse({
                sessionId: this.config.getSessionId(),
                hook_id: hookId,
                hook_name: hookName,
                hook_event: eventName,
                exit_code: undefined,
                duration_ms: duration,
                outcome: 'error',
                stdout,
                stderr: message,
                output: output || message,
              });
            } catch (err) {
              runLogger.debug(`Hook response emit failed: ${err}`);
            }
            // 【補足】起動自体に失敗した（例: 実行ファイルが無い）場合。完了イベントを出し、env ファイルを空にしてから reject する。
            if (envFilePath) {
              truncateEnvFile(envFilePath);
              invalidateSessionEnvCache(envFileSessionId);
            }
            reject(error);
            return null;
          }
        })();
        if (!child) {
          return;
        }
        // 【補足】detached で起動した子プロセスが、本体プロセスの終了後に孤児として残らないよう監視対象に登録する【推測】。
        guardDetachedProcess(child);

        // One-shot settle guard. All settle paths (exit / error / timeout /
        // abort) funnel through here. Mechanical only — emitResponse,
        // env-cache invalidation, output parsing and metadata are
        // handled by each caller BEFORE invoking finalize.
        //
        // `forced: true` (timeout / abort) additionally destroys stdio so a
        // grandchild that inherited the fds and ignored the kill cannot keep
        // appending into our buffers after we've settled. Normal exit/error
        // must NOT destroy — it would drop tail chunks still in the event loop.
        //
        // 日本語
        // 1 回限りの完了ガード。すべての完了経路（exit / error / timeout / abort）はここに集まる。
        // ここは機械的な処理だけを行い、emitResponse・env キャッシュの無効化・出力の解析・メタデータの設定は
        // 各呼び出し側が finalize を呼ぶ「前に」済ませる。
        //
        // `forced: true`（timeout / abort）の場合は stdio も破棄する。ファイル記述子を継承して kill を無視した
        // 孫プロセスが、完了後もバッファに追記し続けられないようにするため。通常の exit/error では破棄しては
        // ならない（イベントループにまだ残っている末尾のデータ片を取りこぼすため）。
        const finalize = (
          result: HookExecutionResult,
          opts: { forced?: boolean } = {},
        ): void => {
          if (finalized) return;
          finalized = true;

          if (timeoutHandle) clearTimeout(timeoutHandle);
          signal?.removeEventListener('abort', onAbort);

          // Order: stop interval → flush current buffer → (forced) destroy
          // 順序: タイマー停止 → 現在のバッファを通知 → （強制時のみ）ストリーム破棄
          stopProgressInterval();
          flushProgress();
          if (opts.forced) {
            try {
              child.stdin?.destroy();
            } catch {
              // ignore — stream may already be destroyed
              // 無視する（ストリームは既に破棄されているかもしれない）
            }
            try {
              child.stdout?.destroy();
            } catch {
              // ignore
              // 無視する
            }
            try {
              child.stderr?.destroy();
            } catch {
              // ignore
              // 無視する
            }
          }

          resolve(result);
        };

        // Shared forced-settle logic for timeout and abort paths. Both fill
        // metadata, emit response, clean env file, and finalize — they differ
        // only in `timedOut` flag and the error message.
        // タイムアウトと中断の経路で共通の強制完了処理。どちらもメタデータの設定、完了イベントの通知、
        // env ファイルの後片付け、finalize を行い、違いは `timedOut` フラグとエラーメッセージだけ。
        const settleForced = (opts: {
          timedOut: boolean;
          errorMessage: string;
          kind: 'timeout' | 'cancelled';
        }): void => {
          const duration = Date.now() - startTime;

          try {
            stopProgressInterval();
            flushProgress();
            hookEvents.emitResponse({
              sessionId: this.config.getSessionId(),
              hook_id: hookId,
              hook_name: hookName,
              hook_event: eventName,
              exit_code: undefined,
              duration_ms: duration,
              outcome: 'cancelled',
              stdout,
              stderr,
              output,
            });
          } catch (err) {
            runLogger.debug(`Hook response emit failed: ${err}`);
          }
          if (envFilePath) {
            truncateEnvFile(envFilePath);
            invalidateSessionEnvCache(envFileSessionId);
          }

          finalize(
            {
              hookConfig,
              eventName,
              success: false,
              error: new Error(opts.errorMessage),
              stdout,
              stderr,
              duration,
              failureKind: opts.kind,
            },
            { forced: true },
          );
        };

        // Abort signal: settle immediately as cancelled, then signal the
        // child. We do NOT wait for the child's exit event — a wedged child
        // (ignores signals, or treeKill's underlying kill never reaps it)
        // would otherwise hang this promise forever.
        // 中断シグナル: 直ちにキャンセルとして完了させ、その後で子プロセスにシグナルを送る。子プロセスの exit
        // イベントは待たない。固まった子プロセス（シグナルを無視する、または treeKill の kill で回収されない）が
        // あると、待っていたらこの Promise が永遠に終わらないため。
        const onAbort = () => {
          if (finalized || processExited) return;

          // SIGTERM first (gives the child a chance to clean up), then
          // escalate to SIGKILL after a short grace — but only if the child
          // has not exited in the meantime (avoid killing a reused pid).
          // まず SIGTERM（子プロセスに後片付けの機会を与える）、短い猶予の後に SIGKILL へ格上げする。
          // ただしその間に子プロセスが終了していない場合に限る（再利用された別プロセスの pid を kill しないため）。
          // 【補足】Windows はプロセスグループの仕組みが異なるので tree-kill を使う。
          if (child.pid) {
            if (process.platform === 'win32') {
              treeKill(child.pid, 'SIGTERM', (err) => {
                if (err) {
                  runLogger.debug(`treeKill SIGTERM on abort failed: ${err}`);
                }
              });
            } else {
              killHookProcessGroup(child.pid, 'SIGTERM');
            }
          }
          setTimeout(() => {
            if (processExited) return;
            if (child.pid) {
              if (process.platform === 'win32') {
                treeKill(child.pid, 'SIGKILL', (err) => {
                  if (err) {
                    runLogger.debug(`treeKill SIGKILL grace failed: ${err}`);
                  }
                });
              } else {
                killHookProcessGroup(child.pid, 'SIGKILL');
              }
            }
          }, ABORT_GRACE_KILL_MS).unref();

          settleForced({
            timedOut: false,
            errorMessage: 'Hook cancelled',
            kind: 'cancelled',
          });
        };

        // Timeout: settle immediately as a timeout failure on expiry, then
        // SIGKILL the process tree. Does NOT depend on the child's exit event.
        // タイムアウト: 期限が来たら直ちにタイムアウト失敗として完了させ、その後プロセスツリーを SIGKILL する。
        // 子プロセスの exit イベントには依存しない。
        timeoutHandle = setTimeout(() => {
          if (finalized || processExited) return;

          if (child.pid) {
            if (process.platform === 'win32') {
              treeKill(child.pid, 'SIGKILL', (err) => {
                if (err) {
                  runLogger.debug(`treeKill failed: ${err}`);
                }
              });
            } else {
              killHookProcessGroup(child.pid, 'SIGKILL');
            }
          }

          settleForced({
            timedOut: true,
            errorMessage: `Hook timed out after ${timeoutMs / 1000}s`,
            kind: 'timeout',
          });
        }, timeoutMs);

        // Immediate-abort check. The timeout above already assigned
        // timeoutHandle, so any later exit/error → finalize will clearTimeout
        // (no orphan timer), even if a mock fires exit synchronously on
        // registration below. The `finalized` guard is defensive. If already
        // aborted, run onAbort and bail before writing stdin / attaching data
        // listeners so we don't pump input into a doomed child.
        // 即時中断のチェック。上のタイムアウト設定で timeoutHandle は代入済みなので、この後の exit/error → finalize は
        // 必ず clearTimeout する（タイマーが孤立しない）。たとえテストのモックが下での登録時に同期的に exit を
        // 発火しても同様。`finalized` ガードは防御的なもの。既に中断済みなら onAbort を実行し、stdin への書き込みや
        // data リスナーの登録の前に抜ける（どうせ終わらせる子プロセスに入力を送り込まないため）。
        if (finalized) {
          return;
        }
        if (signal?.aborted) {
          onAbort();
          return;
        }
        signal?.addEventListener('abort', onAbort, { once: true });

        // Send input to stdin
        // 標準入力に入力（HookInput の JSON）を送る
        if (child.stdin) {
          child.stdin.on('error', (err: NodeJS.ErrnoException) => {
            // Ignore EPIPE errors which happen when the child process closes stdin early
            // 子プロセスが標準入力を早めに閉じたときに起きる EPIPE エラーは無視する（入力を読まないフックもあるため）
            if (err.code !== 'EPIPE') {
              runLogger.debug(`Hook stdin error: ${err}`);
            }
          });

          // Wrap write operations in try-catch to handle synchronous EPIPE errors
          // that occur when the child process exits before we finish writing
          // 書き込みが終わる前に子プロセスが終了したときに同期的に起きる EPIPE エラーに備え、書き込みを try-catch で包む
          try {
            child.stdin.write(JSON.stringify(input));
            child.stdin.end();
          } catch (err) {
            // Ignore EPIPE errors which happen when the child process closes stdin early
            // 子プロセスが標準入力を早めに閉じたときに起きる EPIPE エラーは無視する
            if (err instanceof Error && 'code' in err && err.code !== 'EPIPE') {
              runLogger.debug(`Hook stdin write error: ${err}`);
            }
          }
        }

        // 【補足】stdout/stderr のデータは届いた順に文字列として蓄積する（Node.js のストリームはイベント駆動）。
        child.stdout?.on('data', (data: Buffer) => {
          const chunk = data.toString();
          stdout += chunk;
          output += chunk;
          armProgressIntervalIfNeeded();
        });

        child.stderr?.on('data', (data: Buffer) => {
          const chunk = data.toString();
          stderr += chunk;
          output += chunk;
          armProgressIntervalIfNeeded();
        });

        // Use 'exit' not 'close': 'close' waits for stdio to close, which
        // includes grandchild processes that inherit file descriptors (e.g.
        // `sleep 30 &`). 'exit' fires when the shell itself exits.
        // 'close' ではなく 'exit' を使う。'close' は stdio が閉じるのを待つが、それにはファイル記述子を継承した
        // 孫プロセス（例: `sleep 30 &`）も含まれてしまう。'exit' はシェル自体が終了した時点で発火する。
        child.on('exit', (exitCode) => {
          processExited = true;
          // Late event: timeout/abort already settled this hook. Do nothing
          // (no re-parse, no env-file read, no second emitResponse).
          // 遅れて届いたイベント: timeout/abort で既にこのフックは完了している。何もしない
          // （再解析も env ファイルの読み込みも、2 回目の emitResponse もしない）。
          if (finalized) return;

          const duration = Date.now() - startTime;
          // Flush any pending output BEFORE emitting the response
          // so consumers always see the tail chunks via `progress` first.
          // 完了イベントを通知する「前に」未通知の出力を流し、受け手が必ず先に `progress` で末尾のデータを
          // 受け取れるようにする。
          stopProgressInterval();
          flushProgress();

          // Parse output based on exit code
          // 終了コードに応じて出力を解釈する
          let parsedOutput: HookOutput | undefined;
          let outputFormat: 'json' | 'text' | undefined;
          const effectiveExitCode = exitCode ?? EXIT_CODE_SUCCESS;

          let schemaError: string | undefined;

          if (effectiveExitCode === EXIT_CODE_SUCCESS) {
            // Exit 0: success — three-stage parse of stdout
            // 終了コード 0: 成功。stdout を 3 段階で解釈する。
            // 【補足】1) JSON らしくなければプレーンテキスト（モデルに見せるコンテキスト）として扱う。
            // 2) JSON として解析できスキーマにも合えば正式なフック出力とする（JSON 文字列の中に JSON が
            //    入った二重エンコードにも対応）。3) 壊れた JSON / スキーマ不一致は警告し、状況に応じて扱う。
            // PreToolUse だけは 2)3) で失敗するとツールを拒否する（安全側に倒す）。
            const textToParse = stdout.trim();
            if (textToParse) {
              const usePlainTextOutput = () => {
                parsedOutput = {
                  decision: 'allow',
                  stdoutContent: textToParse,
                };
                outputFormat = 'text';
              };

              if (textToParse.startsWith('{') || textToParse.startsWith('"')) {
                try {
                  let parsed: unknown = JSON.parse(textToParse);
                  if (typeof parsed === 'string') {
                    const inner = parsed.trim();
                    parsed = inner.startsWith('{') ? JSON.parse(inner) : parsed;
                  }
                  if (parsed && typeof parsed === 'object') {
                    const validation = validateHookOutput(parsed);
                    if (validation.success) {
                      parsedOutput = validation.output;
                      outputFormat = 'json';
                    } else if (eventName === HookEventName.PreToolUse) {
                      runLogger.warn(
                        `PreToolUse hook output failed schema validation, denying tool: ${validation.error}`,
                      );
                      parsedOutput = {
                        decision: 'deny',
                        reason: `PreToolUse hook returned invalid JSON output: ${validation.error}`,
                        stdoutContent: textToParse,
                      };
                      outputFormat = 'json';
                    } else {
                      // Stage 3: Valid JSON but fails schema validation
                      // 第 3 段階: JSON としては正しいがスキーマ検証に失敗した
                      runLogger.warn(
                        `Hook output for ${eventName} failed schema validation: ${validation.error}`,
                      );
                      const mode = options?.schemaFailureMode ?? 'strict';
                      if (mode === 'strict') {
                        // Sync command hook: surface error to user via
                        // attachment + wire `outcome: 'error'`. Stdout is
                        // NOT injected as plain text context.
                        // 同期のコマンドフック: 添付情報と通信上の `outcome: 'error'` でユーザーにエラーを示す。
                        // stdout はプレーンテキストのコンテキストとして注入「しない」。
                        schemaError = validation.error;
                        parsedOutput = undefined;
                        outputFormat = undefined;
                      } else {
                        // Async / asyncRewake: keep existing behaviour so
                        // pendingAsyncContexts injection in
                        // hookEventHandler keeps working unchanged.
                        // async / asyncRewake: 従来の動作を保ち、hookEventHandler での pendingAsyncContexts の
                        // 注入がそのまま動くようにする。
                        usePlainTextOutput();
                      }
                    }
                  } else {
                    usePlainTextOutput();
                  }
                } catch (parseError) {
                  if (eventName === HookEventName.PreToolUse) {
                    runLogger.warn(
                      `PreToolUse hook output is malformed JSON, denying tool: ${parseError instanceof Error ? parseError.message : String(parseError)}`,
                    );
                    parsedOutput = {
                      decision: 'deny',
                      reason: `PreToolUse hook returned malformed JSON output: ${parseError instanceof Error ? parseError.message : String(parseError)}`,
                      stdoutContent: textToParse,
                    };
                    outputFormat = 'json';
                  } else {
                    // Stage 3: Starts with '{' but is not valid JSON — bad JSON
                    // 第 3 段階: '{' で始まるが有効な JSON ではない（壊れた JSON）→ プレーンテキスト扱い
                    runLogger.warn(
                      `Hook output for ${eventName} looks like JSON but failed to parse: ${parseError instanceof Error ? parseError.message : String(parseError)}`,
                    );
                    usePlainTextOutput();
                  }
                }
              } else {
                // Stage 1: Plain text — convert to model-visible context.
                // 第 1 段階: プレーンテキスト。モデルから見えるコンテキストに変換する。
                // 【補足】.bashrc 等が無条件に echo していると、その出力が混ざってここに来ることがある（ログで注意喚起）。
                runLogger.debug(
                  `[HookRunner] Hook output for ${eventName} does not start with JSON, treating as plain text. ` +
                    `First 100 chars: "${textToParse.slice(0, 100)}". ` +
                    `This may indicate shell profile pollution (.bashrc/.zshrc unconditional echo).`,
                );
                usePlainTextOutput();
              }
            }
          } else if (effectiveExitCode === EXIT_CODE_BLOCK) {
            // Exit 2: blocking error — stderr is feedback to model, stdout JSON ignored
            // 終了コード 2: ブロックするエラー。stderr がモデルへのフィードバックになり、stdout の JSON は無視する。
            parsedOutput = {
              decision: 'deny',
              reason: stderr.trim() || 'Hook blocked with exit code 2',
            };
            outputFormat = 'text';
          } else {
            // Other exit codes (1, >2): non-blocking error — don't parse
            // stderr shown in verbose/debug, continue execution
            // その他の終了コード（1、2 より大きい値）: ブロックしないエラー。出力は解釈しない。
            // stderr は詳細/デバッグ表示に出し、処理は続行する。
            parsedOutput = undefined;
            outputFormat = undefined;
            // Log stderr so that hook failures are diagnosable from qwen.log
            // qwen.log からフックの失敗を調査できるよう stderr をログに残す
            if (stderr.trim()) {
              runLogger.warn(
                `[HookRunner] Hook "${hookName}" (event: ${eventName}) exited with code ${effectiveExitCode}. stderr: ${stderr.trim().slice(0, 2000)}`,
              );
            } else {
              runLogger.warn(
                `[HookRunner] Hook "${hookName}" (event: ${eventName}) exited with code ${effectiveExitCode} (no stderr output).` +
                  (stdout.trim()
                    ? ` stdout: ${stdout.trim().slice(0, 500)}`
                    : ''),
              );
            }
          }

          // 【補足】スキーマ検証エラーがあった場合は、終了コード 0 でもエラー（コード 1）として報告する。
          const reportedExitCode = schemaError ? 1 : effectiveExitCode;
          const reportedStderr = schemaError ?? stderr;
          const reportedOutcome: 'success' | 'error' = schemaError
            ? 'error'
            : effectiveExitCode === EXIT_CODE_SUCCESS
              ? 'success'
              : 'error';

          try {
            hookEvents.emitResponse({
              sessionId: this.config.getSessionId(),
              hook_id: hookId,
              hook_name: hookName,
              hook_event: eventName,
              exit_code: reportedExitCode,
              duration_ms: duration,
              outcome: reportedOutcome,
              stdout,
              stderr: reportedStderr,
              output,
            });
          } catch (err) {
            runLogger.debug(`Hook response emit failed: ${err}`);
          }

          // Invalidate session env cache so bashProvider re-reads the
          // updated env files on the next bash command.
          // 次の bash コマンドで bashProvider が更新済みの env ファイルを読み直すよう、セッション env のキャッシュを
          // 無効化する。失敗したフックの env ファイルは中途半端な内容が残らないよう空にする。
          if (envFilePath) {
            if (effectiveExitCode !== EXIT_CODE_SUCCESS) {
              truncateEnvFile(envFilePath);
            }
            invalidateSessionEnvCache(envFileSessionId);
          }

          // 【補足】最終結果。parsedOutput にはフック名とコマンドを付けて、後段（集約・表示）でどのフックの出力か分かるようにする。
          finalize({
            hookConfig,
            eventName,
            success: schemaError
              ? false
              : effectiveExitCode === EXIT_CODE_SUCCESS,
            outcome: schemaError ? 'non_blocking_error' : undefined,
            output: parsedOutput
              ? {
                  ...parsedOutput,
                  hookName,
                  hookCommand: hookConfig.command,
                }
              : undefined,
            outputFormat,
            stdout,
            stderr: reportedStderr,
            exitCode: reportedExitCode,
            duration,
            failureKind: schemaError ? 'schema' : undefined,
            error: schemaError ? new Error(schemaError) : undefined,
          });
        });

        // Handle process errors
        // プロセスのエラー（起動失敗など）を処理する
        child.on('error', (error) => {
          processExited = true;
          // Late event: timeout/abort already settled this hook.
          // 遅れて届いたイベント: timeout/abort で既にこのフックは完了している。
          if (finalized) return;

          const duration = Date.now() - startTime;

          // Flush pending deltas BEFORE the error response.
          // エラーの完了通知の「前に」未通知の差分を流す。
          stopProgressInterval();
          flushProgress();
          try {
            hookEvents.emitResponse({
              sessionId: this.config.getSessionId(),
              hook_id: hookId,
              hook_name: hookName,
              hook_event: eventName,
              exit_code: undefined,
              duration_ms: duration,
              outcome: 'error',
              stdout,
              stderr,
              output,
            });
          } catch (err) {
            runLogger.debug(`Hook response emit failed: ${err}`);
          }
          if (envFilePath) {
            truncateEnvFile(envFilePath);
            invalidateSessionEnvCache(envFileSessionId);
          }

          finalize({
            hookConfig,
            eventName,
            success: false,
            exitCode: 1,
            error,
            stdout,
            stderr,
            duration,
            failureKind: 'spawn',
          });
        });
      });
    })();
  }

  /**
   * Two-step plugin preflight (run before spawn):
   *
   * 1. Placeholder in non-plugin hook:
   *    Plugin path placeholders referenced from a hook that has
   *    no `pluginRoot` cannot be satisfied. If we let it through, the value
   *    expands to empty and the spawned process is likely to fail with exit
   *    code 2 (a common signal for "missing script"), indistinguishable from
   *    a deliberate hook deny.
   *
   * 2. Plugin directory removed:
   *    `pluginRoot` is configured but the directory no longer exists (orphan
   *    GC race, concurrent uninstall). Same exit-2 indistinguishability rule
   *    applies — pre-check defensively.
   *
   * Both failures return a non-blocking error result (exitCode=1, error +
   * stderr set) and emit a hookEvents response so SDK consumers see the
   * failure. The exit code is intentionally NOT EXIT_CODE_BLOCK so that
   * asyncRewake and attachment-skipping downstream consumers don't mistake
   * the failure for a deny.
   *
   * Returns undefined when the hook passes preflight.
   *
   * 日本語
   * 2 段階のプラグイン事前チェック（spawn の前に実行）:
   *
   * 1. プラグインでないフックでのプレースホルダー使用:
   *    `pluginRoot` を持たないフックからプラグインパスのプレースホルダーを参照しても値を用意できない。
   *    素通りさせると値が空に展開され、起動したプロセスは終了コード 2（「スクリプトが無い」のよくある
   *    シグナル）で失敗しがちで、意図的なフックの拒否（deny）と区別できない。
   *
   * 2. プラグインディレクトリの削除:
   *    `pluginRoot` は設定されているがディレクトリがもう存在しない（孤立ディレクトリの GC との競合、
   *    並行したアンインストール）。同じく終了コード 2 と区別できない問題があるので、防御的に事前確認する。
   *
   * どちらの失敗もブロックしないエラー結果（exitCode=1、error と stderr を設定）を返し、SDK の利用者が失敗に
   * 気づけるよう hookEvents の完了イベントを通知する。終了コードを意図的に EXIT_CODE_BLOCK にしないのは、
   * asyncRewake や添付情報をスキップする後段の処理が、この失敗を拒否と誤解しないようにするため。
   *
   * 事前チェックを通過した場合は undefined を返す。
   */
  private async runPluginPreflight(
    hookConfig: CommandHookConfig,
    eventName: HookEventName,
    startTime: number,
  ): Promise<HookExecutionResult | undefined> {
    const pluginVariables = [
      ENV_PLUGIN_ROOT,
      ENV_PLUGIN_DATA,
      'CLAUDE_PLUGIN_ROOT',
      'CLAUDE_PLUGIN_DATA',
    ];

    const placeholderHit = [
      hookConfig.command,
      ...(hookConfig.args ?? []),
    ].some((s) =>
      pluginVariables.some((name) => s.includes('${' + name + '}')),
    );

    const emitFailure = (message: string): HookExecutionResult => {
      const duration = Date.now() - startTime;
      try {
        hookEvents.emitResponse({
          sessionId: this.config.getSessionId(),
          hook_id: randomUUID(),
          hook_name: getHookDisplayText(hookConfig),
          hook_event: eventName,
          exit_code: 1,
          duration_ms: duration,
          outcome: 'error',
          stdout: '',
          stderr: message,
          output: message,
        });
      } catch (err) {
        runLogger.debug(`Hook preflight response emit failed: ${err}`);
      }
      return {
        hookConfig,
        eventName,
        success: false,
        error: new Error(message),
        stdout: '',
        stderr: message,
        exitCode: 1,
        duration,
      };
    };

    // Check 1: placeholder used outside a plugin context.
    // チェック 1: プラグインの文脈の外でプレースホルダーが使われている。
    if (placeholderHit && !hookConfig.pluginRoot) {
      return emitFailure(
        `Hook references \${${ENV_PLUGIN_ROOT}}/\${${ENV_PLUGIN_DATA}} but is ` +
          `not associated with a plugin. This variable is only available in ` +
          `hooks defined in a plugin's hooks/hooks.json file, not in ` +
          `settings.json. Command: ${hookConfig.command}`,
      );
    }

    // Check 2: plugin root directory missing.
    // Run before getPluginDataDir() (which mkdirSyncs) and before expandCommand,
    // so a stale pluginRoot can't silently produce empty paths.
    // チェック 2: プラグインのルートディレクトリが無い。
    // getPluginDataDir()（mkdirSync を行う）や expandCommand より前に実行し、古い pluginRoot が
    // 黙って空のパスを生み出すことがないようにする。
    if (hookConfig.pluginRoot) {
      let isDir = false;
      try {
        isDir = (await fsStat(hookConfig.pluginRoot)).isDirectory();
      } catch {
        // ENOENT or permission denied → treat as missing
        // ENOENT（存在しない）や権限エラー → 存在しないものとして扱う
      }
      if (!isDir) {
        const idHint = hookConfig.pluginId
          ? ` (${hookConfig.pluginId} — run /plugin to reinstall)`
          : '';
        const message = `Plugin directory does not exist: ${hookConfig.pluginRoot}${idHint}`;
        return emitFailure(message);
      }
    }

    return undefined;
  }

  /**
   * Expand command with placeholder substitutions (pwsh shell-form only).
   *
   * Bash shell-form does NOT inline-substitute placeholders: the values are
   * exported as env vars (see env setup above) and bash expands them itself.
   * This follows POSIX: unquoted parameter expansion is not re-lexed, so a
   * plugin root path containing shell metacharacters (single quotes, `$`,
   * backticks, etc.) is treated as a literal value rather than re-parsed as
   * code.
   *
   * PowerShell shell-form inlines `${...}` placeholders because pwsh env-var
   * expansion uses `$env:NAME` syntax — leaving a plugin-root variable literal
   * would not expand under pwsh. Plugin paths are trusted (controlled by the
   * plugin install machinery) so direct substitution is safe.
   *
   * The branded project-dir variable and its upstream alias are NOT substituted in
   * bash shell-form (env var passthrough) for the same data/code-separation
   * reason. Under pwsh, project-dir inlining is gated on Commit C.
   *
   * On Windows under bash, env-var values are converted to POSIX form so bash
   * doesn't interpret backslashes as escape characters.
   *
   * 日本語
   * コマンドのプレースホルダーを置換して展開する（pwsh のシェル形式のみ）。
   *
   * bash のシェル形式ではプレースホルダーをインラインで置換しない。値は環境変数として export され（上の
   * 環境変数の設定を参照）、bash 自身が展開する。これは POSIX の仕様に従ったもので、引用符なしのパラメーター
   * 展開は再度字句解析されないため、シェルのメタ文字（シングルクォート、`$`、バッククォート等）を含む
   * プラグインのルートパスもコードとして再解析されず、ただの値として扱われる。
   *
   * PowerShell のシェル形式では `${...}` のプレースホルダーをインラインで置換する。pwsh の環境変数展開は
   * `$env:NAME` 構文なので、プラグインルートの変数を文字どおり残しても pwsh では展開されないため。
   * プラグインのパスは信頼できる（プラグインのインストール機構が管理している）ので、直接置換しても安全。
   *
   * ブランド名付きのプロジェクトディレクトリ変数とその上流（Claude Code）互換の別名も、同じデータとコードの
   * 分離の理由から、bash のシェル形式では置換しない（環境変数として素通しする）。pwsh でのプロジェクト
   * ディレクトリのインライン化は Commit C 次第とする。
   * 【注意: 実装との差異】replacePlaceholders() は現状 pwsh でもプロジェクトディレクトリを置換しており、
   * 「Commit C 次第」という記述とは食い違う（既に対応済みで記述が古い可能性がある）。
   *
   * Windows 上の bash では、bash がバックスラッシュをエスケープ文字として解釈しないよう、
   * 環境変数の値を POSIX 形式に変換する。
   */
  private expandCommand(
    command: string,
    input: HookInput,
    shellType: ShellType,
    hookConfig: CommandHookConfig,
    pluginDataDir?: string,
  ): string {
    runLogger.debug(`Expanding hook command: ${command} (cwd: ${input.cwd})`);

    // Bash shell-form: env var passthrough. Bash will expand ${...} itself
    // from the env vars injected in executeHookImpl. JS-layer substitution
    // would feed the expansion result back into bash's lexer, mishandling
    // values that contain shell metacharacters (`'`, `"`, `` ` ``, `$(...)`).
    // bash のシェル形式: 環境変数を素通しする。bash は executeHookImpl で注入された環境変数から ${...} を
    // 自分で展開する。JS 層で置換すると、展開結果が bash の字句解析器に再度渡され、シェルのメタ文字
    // （`'`、`"`、`` ` ``、`$(...)`）を含む値を誤って処理してしまう。
    // 【注意: 実装との差異】環境変数を注入しているのは実際には executeCommandHook() であり、executeHookImpl ではない。
    if (shellType !== 'powershell') {
      return command;
    }
    return this.replacePlaceholders(
      command,
      hookConfig,
      pluginDataDir,
      getHookPathConverter(shellType),
    );
  }

  /**
   * Exec-form token expansion: substitute placeholders directly into a single
   * argv token without shell involvement. Native paths are used (no POSIX
   * conversion) because the value goes straight to `spawn(... { shell: false })`.
   * cwd injection vectors don't apply — no shell, no parsing.
   *
   * 日本語
   * exec 形式のトークン展開: シェルを介さず、1 つの argv トークンへプレースホルダーを直接置換する。
   * 値はそのまま `spawn(... { shell: false })` に渡るので、ネイティブのパスを使う（POSIX 変換はしない）。
   * シェルも構文解析も無いので、cwd を使ったインジェクションの経路は当てはまらない。
   */
  private expandTokenForExec(
    token: string,
    hookConfig: CommandHookConfig,
    pluginDataDir?: string,
  ): string {
    return this.replacePlaceholders(token, hookConfig, pluginDataDir, (p) => p);
  }

  // 【補足】置換対象は ${<ブランド>_PROJECT_DIR} / ${CLAUDE_PROJECT_DIR} / プラグインのルートとデータディレクトリ。
  // 表に無い ${...} はそのまま残す（Map に無ければ match を返す）。
  /** Shared substitution body used by expandCommand (pwsh) and expandTokenForExec. （expandCommand（pwsh）と expandTokenForExec が共用する置換処理の本体） */
  private replacePlaceholders(
    s: string,
    hookConfig: CommandHookConfig,
    pluginDataDir: string | undefined,
    toPath: (p: string) => string,
  ): string {
    const replacements = new Map<string, string>();
    const projectDir = toPath(this.config.getSessionArtifactProjectRoot());
    replacements.set('${' + ENV_PROJECT_DIR + '}', projectDir);
    replacements.set('${CLAUDE_PROJECT_DIR}', projectDir);
    if (hookConfig.pluginRoot) {
      const root = toPath(hookConfig.pluginRoot);
      replacements.set('${' + ENV_PLUGIN_ROOT + '}', root);
      replacements.set('${CLAUDE_PLUGIN_ROOT}', root);
    }
    if (pluginDataDir) {
      const data = toPath(pluginDataDir);
      replacements.set('${' + ENV_PLUGIN_DATA + '}', data);
      replacements.set('${CLAUDE_PLUGIN_DATA}', data);
    }
    return s.replace(
      /\$\{[^{}]+\}/g,
      (match) => replacements.get(match) ?? match,
    );
  }
}
