/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { formatExecutionSandbox } from './utils/execution-sandbox-display.js';
import process from 'node:process';
import os from 'node:os';
import { execFile } from 'node:child_process';
import type { CommandContext } from './commands/types.js';
import { getCliVersion } from '../utils/version.js';
import { formatAuxModelSelectorForDisplay } from '../utils/aux-model-selector.js';
import {
  IdeClient,
  AuthType,
  createDebugLogger,
  formatMemoryUsage,
  type LspStatusSnapshot,
} from '@qwen-code/qwen-code-core';
import type { AgentLoopSurface } from '@qwen-code/qwen-code-core/config/agent-loop-rollout.js';
import { GIT_COMMIT_INFO } from '../generated/git-commit.js';
import { getTuiRendererOfRecord } from './tui-renderer-of-record.js';

// 【補足】このファイルの役割: /about・/bug・設定ダイアログの Status タブ・/doctor で表示する
// システム情報（CLI バージョン、OS、Node/npm バージョン、サンドボックス、モデル、認証方式、
// セッション ID、LSP 状態、エージェントループ経路など）を収集する。
// 主な呼び出し元: commands/aboutCommand.ts と commands/bugCommand.ts の getExtendedSystemInfo()、
// components/SettingsDialog.tsx と opentui/dialogs-settings.tsx、commands/doctorChecks.ts と serve/daemon-status-provider.ts（npm/git の版確認）。
// 収集結果の表示用整形は ./systemInfoFields.ts が担う。

const debugLogger = createDebugLogger('STATUS');

/**
 * The subset of {@link CommandContext} these helpers actually read: only
 * `services.config` and `services.settings`. Narrowing the parameter to this
 * shape lets call sites that don't have a full `CommandContext` (e.g. the
 * Settings dialog, which holds `config` + `settings` as props) pass a plain
 * object without an unsafe cast. A full `CommandContext` is still assignable.
 *
 * 日本語
 * {@link CommandContext} のうち、ここのヘルパーが実際に読む部分（`services.config` と
 * `services.settings` のみ）。引数の型をこの形に絞ることで、完全な `CommandContext` を持たない
 * 呼び出し元（たとえば `config` と `settings` を props として持つだけの設定ダイアログ）でも、
 * 安全でない型キャストなしに素のオブジェクトを渡せる。完全な `CommandContext` もそのまま代入できる。
 * 【補足】TypeScript は構造的型付け（structural typing）なので、必要なプロパティさえ持っていれば
 * どの型の値でも渡せる（Java のように明示的な implements は不要）。
 */
type SystemInfoContext = {
  services: Partial<Pick<CommandContext['services'], 'config' | 'settings'>>;
  /**
   * Present for command invocations; absent for the Settings dialog, which
   * has no execution mode and therefore omits the agent-loop line rather
   * than guessing a surface.
   *
   * 日本語
   * コマンド実行時には存在する。設定ダイアログでは存在しない（実行モードを持たないため）。
   * その場合は surface（実行面）を推測せず、エージェントループの行自体を省略する。
   */
  executionMode?: CommandContext['executionMode'];
};

/**
 * System information interface containing all system-related details
 * that can be collected for debugging and reporting purposes.
 *
 * 日本語
 * デバッグや報告のために収集できる、システム関連の詳細情報をすべて持つインターフェース。
 */
export interface SystemInfo {
  cliVersion: string;
  osPlatform: string;
  osArch: string;
  osRelease: string;
  nodeVersion: string;
  npmVersion: string;
  sandboxEnv: string;
  modelVersion: string;
  selectedAuthType: string;
  ideClient: string;
  sessionId: string;
  proxy?: string;
}

/**
 * Additional system information for bug reports
 * （バグ報告用に追加されるシステム情報）
 */
export interface ExtendedSystemInfo extends SystemInfo {
  memoryUsage: string;
  baseUrl?: string;
  apiKeyEnvKey?: string;
  gitCommit?: string;
  proxy?: string;
  fastModel?: string;
  lspStatus?: string;
  /** The current surface and the loop path it resolves to, e.g. `ink: legacy`. （現在の実行面と、それが解決されるループ経路。例: `ink: legacy`） */
  agentLoop?: string;
}

// `execFile` (not the shell-spawning `exec`) so a hostile binary on PATH
// can't inject shell metacharacters. The timeout protects the daemon's
// event loop from a hung `git` / `npm` (NFS stall, Gatekeeper prompt,
// broken install) — `execSync` would have blocked indefinitely.
//
// 日本語
// シェルを起動する `exec` ではなく `execFile` を使うので、PATH 上の悪意あるバイナリが
// シェルのメタ文字を注入することはできない。タイムアウトは、`git` / `npm` がハングした場合
// （NFS の停止、macOS Gatekeeper のダイアログ、壊れたインストールなど）にデーモンの
// イベントループを守るためのもの。`execSync` だったら無期限にブロックしていた。
const VERSION_PROBE_TIMEOUT_MS = 5_000;

/**
 * Run a tiny `<binary> --version` probe with a hard timeout, return stdout
 * trimmed, or `'unknown'` on any failure (including timeout). Helper kept
 * inline (rather than `const probeVersion = promisify(execFile)`) so a
 * `vi.mock('node:child_process', { execFile: vi.fn() })` test can override
 * each call individually — the promisified value would otherwise capture
 * the original `execFile` reference at module load.
 *
 * 日本語
 * 小さな `<binary> --version` の問い合わせを厳格なタイムアウト付きで実行し、標準出力を trim して返す。
 * 失敗時（タイムアウト含む）は `'unknown'` を返す。`const probeVersion = promisify(execFile)` とせず
 * この形で関数内に書いているのは、テストで `vi.mock('node:child_process', { execFile: vi.fn() })`
 * により呼び出しごとに差し替えられるようにするため。promisify した値だとモジュール読み込み時点の
 * 元の `execFile` 参照を捕まえてしまう。
 * 【補足】コールバック形式の API を `new Promise((resolve) => ...)` で包んで async 化している。
 * reject は使わず必ず resolve するので、呼び出し側で try/catch は不要。
 */
function probeVersion(binary: string): Promise<string> {
  return new Promise<string>((resolve) => {
    execFile(
      binary,
      ['--version'],
      { timeout: VERSION_PROBE_TIMEOUT_MS, encoding: 'utf-8' },
      (err, stdout) => {
        if (err) {
          resolve('unknown');
          return;
        }
        resolve(typeof stdout === 'string' ? stdout.trim() : 'unknown');
      },
    );
  });
}

/**
 * Gets the NPM version, handling cases where npm might not be available.
 * Returns 'unknown' if npm command fails, is not found, or exceeds the
 * version-probe timeout.
 *
 * 日本語
 * npm のバージョンを取得する。npm が使えない場合も扱う。
 * npm コマンドが失敗した、見つからない、またはバージョン確認のタイムアウトを超えた場合は 'unknown' を返す。
 */
export async function getNpmVersion(): Promise<string> {
  return probeVersion('npm');
}

/**
 * Gets the Git version, handling cases where git might not be available.
 * Returns 'unknown' if git command fails, is not found, or exceeds the
 * version-probe timeout.
 *
 * 日本語
 * Git のバージョンを取得する。git が使えない場合も扱う。
 * git コマンドが失敗した、見つからない、またはバージョン確認のタイムアウトを超えた場合は 'unknown' を返す。
 */
export async function getGitVersion(): Promise<string> {
  return probeVersion('git');
}

/**
 * Gets the IDE client name if IDE mode is enabled.
 * Returns empty string if IDE mode is disabled or IDE client is not detected.
 *
 * 日本語
 * IDE モードが有効なら IDE クライアント名を取得する。
 * IDE モードが無効、または IDE クライアントが検出されない場合は空文字を返す。
 * 【補足】IdeClient.getInstance() はシングルトン取得の非同期処理。例外は握りつぶして空文字にし、
 * 情報表示のために本体処理を失敗させない。
 */
export async function getIdeClientName(
  context: SystemInfoContext,
): Promise<string> {
  if (!context.services.config?.getIdeMode()) {
    return '';
  }
  try {
    const ideClient = await IdeClient.getInstance();
    return ideClient?.getDetectedIdeDisplayName() ?? '';
  } catch {
    return '';
  }
}

/**
 * Gets the sandbox environment information.
 * Handles different sandbox types including sandbox-exec and custom sandbox environments.
 * For bug reports, removes 'qwen-' or 'qwen-code-' prefixes from sandbox names.
 *
 *
 * 日本語
 * サンドボックス環境の情報を取得する。
 * sandbox-exec（macOS の Seatbelt）や独自のサンドボックス環境など、種類の違いを扱う。
 * バグ報告用には、サンドボックス名から 'qwen-' または 'qwen-code-' の接頭辞を取り除く。
 * 【補足】SANDBOX 環境変数はサンドボックス内で CLI を起動する際に設定される値。
 * 'sandbox-exec' の場合は SEATBELT_PROFILE（使用中のプロファイル名）も併記する。
 *
 * @param stripPrefix - Whether to strip 'qwen-' prefix (used for bug reports)（'qwen-' 接頭辞を除くか。バグ報告で使用）
 */
export function getSandboxEnv(stripPrefix = false): string {
  const sandbox = process.env['SANDBOX'];

  if (!sandbox || sandbox === 'sandbox-exec') {
    if (sandbox === 'sandbox-exec') {
      const profile = process.env['SEATBELT_PROFILE'] || 'unknown';
      return `sandbox-exec (${profile})`;
    }
    return 'no sandbox';
  }

  // For bug reports, remove qwen- prefix
  // バグ報告用に qwen- 接頭辞を取り除く
  if (stripPrefix) {
    return sandbox.replace(/^qwen-(?:code-)?/, '');
  }

  return sandbox;
}

/**
 * Collects comprehensive system information for debugging and reporting.
 * This function gathers all system-related details including OS, versions,
 * sandbox environment, authentication, and session information.
 *
 *
 * 日本語
 * デバッグや報告のために包括的なシステム情報を収集する。
 * OS、各種バージョン、サンドボックス環境、認証、セッション情報など、システム関連の詳細をすべて集める。
 * 【補足】ツール実行サンドボックスが有効なときは npm のバージョン確認（外部プロセス起動）を行わず、
 * サンドボックス表示もそちらを優先する。
 *
 * @param context - Command context containing config and settings（config と settings を含むコマンドコンテキスト）
 * @returns Promise resolving to SystemInfo object with all collected information（収集した全情報を持つ SystemInfo に解決される Promise）
 */
export async function getSystemInfo(
  context: SystemInfoContext,
): Promise<SystemInfo> {
  const osPlatform = process.platform;
  const osArch = process.arch;
  const osRelease = os.release();
  const nodeVersion = process.version;
  const executionSandbox = formatExecutionSandbox(context.services.config);
  const npmVersion = executionSandbox
    ? 'not probed (tool execution sandbox active)'
    : await getNpmVersion();
  const sandboxEnv = executionSandbox ?? getSandboxEnv();
  const modelVersion = context.services.config?.getModel() || 'Unknown';
  const cliVersion = await getCliVersion();
  const selectedAuthType = context.services.config?.getAuthType() || '';
  const ideClient = await getIdeClientName(context);
  const sessionId = context.services.config?.getSessionId() || 'unknown';
  const proxy = context.services.config?.getProxy();

  return {
    cliVersion,
    osPlatform,
    osArch,
    osRelease,
    nodeVersion,
    npmVersion,
    sandboxEnv,
    modelVersion,
    selectedAuthType,
    ideClient,
    sessionId,
    proxy,
  };
}

/**
 * Collects extended system information for bug reports.
 * Includes all standard system info plus memory usage and optional base URL.
 *
 *
 * 日本語
 * バグ報告用の拡張システム情報を収集する。
 * 標準のシステム情報に加えて、メモリ使用量や（必要に応じて）Base URL などを含む。
 *
 * @param context - Command context containing config and settings（config と settings を含むコマンドコンテキスト）
 * @returns Promise resolving to ExtendedSystemInfo object（ExtendedSystemInfo に解決される Promise）
 */
export async function getExtendedSystemInfo(
  context: SystemInfoContext,
): Promise<ExtendedSystemInfo> {
  const baseInfo = await getSystemInfo(context);
  const memoryUsage = formatMemoryUsage(process.memoryUsage().rss);

  // For bug reports, use sandbox name without prefix
  // バグ報告では接頭辞を除いたサンドボックス名を使う
  const sandboxEnv =
    formatExecutionSandbox(context.services.config) ?? getSandboxEnv(true);

  // Get base URL and apiKeyEnvKey if using OpenAI or Anthropic auth
  // OpenAI 互換 / Anthropic 認証を使っている場合のみ、Base URL と API キーの環境変数名を取得する
  // 【補足】API キーの値そのものではなく「どの環境変数から読むか」の名前だけを扱う（秘密情報を出さない）。
  const contentGeneratorConfig =
    baseInfo.selectedAuthType === AuthType.USE_OPENAI ||
    baseInfo.selectedAuthType === AuthType.USE_OPENAI_RESPONSES ||
    baseInfo.selectedAuthType === AuthType.USE_ANTHROPIC
      ? context.services.config?.getContentGeneratorConfig()
      : undefined;
  const baseUrl = contentGeneratorConfig?.baseUrl;
  const apiKeyEnvKey = contentGeneratorConfig?.apiKeyEnvKey;

  // Get git commit info
  // git コミット情報を取得する
  // 【補足】GIT_COMMIT_INFO はビルド時に生成される ../generated/git-commit.ts の値。取得できないビルドでは 'N/A'。
  const gitCommit =
    GIT_COMMIT_INFO && !['N/A'].includes(GIT_COMMIT_INFO)
      ? GIT_COMMIT_INFO
      : undefined;

  // Get fast model from settings. The persisted selector can carry a
  // userinfo-bearing baseUrl suffix — bug reports must not embed it.
  // 設定から fast model を取得する。保存されたセレクタ文字列には認証情報（userinfo）を含む
  // baseUrl の接尾辞が付いていることがあり、バグ報告に埋め込んではならない。
  // 【補足】そのため formatAuxModelSelectorForDisplay() で表示用に整形してから使う。
  const fastModelSetting =
    context.services.settings?.merged?.fastModel || undefined;
  const fastModel = fastModelSetting
    ? formatAuxModelSelectorForDisplay(fastModelSetting)
    : undefined;
  const lspStatus = getLspStatus(context);
  const agentLoop = getAgentLoopInfo(context);

  return {
    ...baseInfo,
    sandboxEnv,
    memoryUsage,
    baseUrl,
    apiKeyEnvKey,
    gitCommit,
    fastModel,
    lspStatus,
    agentLoop,
  };
}

/**
 * The current surface and the loop path it resolves to, for /about and /bug.
 * The surface comes from the execution mode; the interactive surface is the
 * renderer that actually mounted (recorded by the entry after a successful
 * boot, so an OpenTUI-to-ink fallback is reported as ink). Returns undefined
 * when there is no execution mode (Settings dialog) or no config, so the line
 * is omitted rather than guessed. Read-only: never throws.
 *
 * 日本語
 * /about と /bug 向けに、現在の実行面（surface）と、それが解決されるループ経路を返す。
 * surface は実行モードから決まる。対話モードの surface は「実際にマウントされたレンダラー」
 * （起動成功後にエントリーポイントが記録したもの。OpenTUI から ink へフォールバックした場合は ink と報告）。
 * 実行モードが無い（設定ダイアログ）または config が無い場合は undefined を返し、推測せずにその行を省略する。
 * 読み取り専用で、例外は投げない。
 * 【補足】surface の対応: non_interactive → headless、acp → acp、interactive → マウント済みレンダラー。
 * `config.getAgentLoopPath?.(surface)` の `?.` はメソッドが存在しない場合（テスト用モック等）に
 * 呼び出しを省略して undefined を返すオプショナル呼び出し。
 */
function getAgentLoopInfo(context: SystemInfoContext): string | undefined {
  const config = context.services.config;
  if (!config) return undefined;

  let surface: AgentLoopSurface;
  switch (context.executionMode) {
    case 'non_interactive':
      surface = 'headless';
      break;
    case 'acp':
      surface = 'acp';
      break;
    case 'interactive': {
      // Report the renderer that actually mounted: a requested OpenTUI can
      // fail to boot and fall back to ink without the environment changing,
      // and re-deriving the gate would then name the wrong renderer and loop.
      // When nothing has been recorded, omit the line rather than re-deriving
      // the gate (the entry records the renderer on both the OpenTUI success
      // path and the ink fallback, so a serving session always has a record).
      // 実際にマウントされたレンダラーを報告する。要求された OpenTUI が起動に失敗し、環境変数は
      // 変わらないまま ink にフォールバックすることがあり、そこで判定ゲートを再計算すると
      // 間違ったレンダラーとループを示してしまう。何も記録されていなければ、ゲートを再計算せずに
      // 行を省略する（エントリーは OpenTUI 成功経路と ink フォールバックの両方でレンダラーを記録するので、
      // 稼働中のセッションには必ず記録がある）。
      const mounted = getTuiRendererOfRecord();
      if (!mounted) return undefined;
      surface = mounted;
      break;
    }
    default:
      return undefined;
  }

  const path = config.getAgentLoopPath?.(surface);
  return path === undefined ? undefined : `${surface}: ${path}`;
}

// 【補足】LSP（Language Server Protocol）連携の状態を 1 行の文字列にまとめる。
// スナップショット取得で例外が出ても表示を壊さないよう undefined を返す（デバッグモード時のみログ出力）。
function getLspStatus(context: SystemInfoContext): string | undefined {
  try {
    const snapshot = context.services.config?.getLspStatusSnapshot?.();
    if (!snapshot) {
      return undefined;
    }

    if (context.services.config?.getDebugMode?.()) {
      debugLogger.debug('LSP status snapshot for /status:', snapshot);
    }

    return formatLspStatusSnapshot(snapshot);
  } catch (error) {
    if (context.services.config?.getDebugMode?.()) {
      debugLogger.debug(
        'Unable to read LSP status snapshot for /status:',
        error,
      );
    }
    return undefined;
  }
}

// 【補足】LSP 状態の文字列化。無効 → 初期化失敗 → 状態取得不可 → サーバー未設定 の順に判定し、
// それ以外は "enabled, 準備完了数/設定数 ready (失敗数 failed, 起動中数 starting, ...)" の形式にする。
function formatLspStatusSnapshot(snapshot: LspStatusSnapshot): string {
  if (!snapshot.enabled) {
    return 'disabled';
  }

  if (snapshot.initializationError) {
    return `enabled, initialization failed: ${snapshot.initializationError}`;
  }

  if (snapshot.statusUnavailable) {
    return 'enabled, status unavailable';
  }

  if (snapshot.configuredServers === 0) {
    return 'enabled, no servers configured';
  }

  const details = [
    snapshot.failedServers > 0 ? `${snapshot.failedServers} failed` : '',
    snapshot.inProgressServers > 0
      ? `${snapshot.inProgressServers} starting`
      : '',
    snapshot.notStartedServers > 0
      ? `${snapshot.notStartedServers} not started`
      : '',
  ].filter(Boolean);

  const detailText = details.length > 0 ? ` (${details.join(', ')})` : '';
  return `enabled, ${snapshot.readyServers}/${snapshot.configuredServers} ready${detailText}`;
}
