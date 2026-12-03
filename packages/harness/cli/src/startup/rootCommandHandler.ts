/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { FrameworkMode } from '../framework/appFramework.js';
import type { SettingsService } from '@qwen-code/resource';
import type { StartFramework } from './frameworkFactory.js';
import {
  type Config,
  beginStartupStep,
  coreEvents,
  ENV_PROFILE_DIR,
  ENV_PROFILE_LOG_INTERVAL_MS,
  ENV_PROFILING,
  ExitCodes,
  flushPendingAsyncRewakeHooks,
  getErrorMessage,
  getOrInitRuntimeProfiler,
  getRuntimeProfiler,
  initializeRuntimeProfiler,
  installStartupTraceRecorder,
  isHeadlessMode,
  parseProfileLogIntervalMs,
  registerProfilingSignalHandlers,
  resolveLatestSameRepoTranscriptSession,
  resolveSameRepoTranscriptSession,
  runLogger,
  StartupDiagnostics,
  sessionLogger,
  type SessionResumeData,
  setPkillSelfProtectionEnabled,
  startupProfiler,
  flushTelemetry,
  reportCliStartedEvent,
  type StartupTraceRecorderOptions,
  type StartupWarning,
  TranscriptSessionError,
  WarningPriority,
  writeToStderr,
} from '@qwen-code/core';
import {
  resolveStartupWorkspace,
  type StartupWorkspace,
} from './startupWorkspace.js';
import type { WorktreeStartupRequest } from '../utils/worktreeStartupRequest.js';
import * as cliConfig from '../config/config.js';
import {
  type CliArgs,
  loadCliConfig,
  resolveConfigTargetDir,
} from '../config/config.js';
import {
  determineStartupMode,
  isMultiSessionHost,
  usesSharedRuntime,
} from './determineStartupMode.js';
import { buildStartupPolicy, type StartupPolicy } from './startupPolicy.js';
import { shouldEagerPreloadInteractiveUI } from './startupPreload.js';
import { selectBuiltinExitOption } from './selectBuiltinExitOption.js';
import { logRouteEntered } from './route/routeLogging.js';
import type {
  ConfiguredStartupContext,
  SettingsBootstrap,
  ShellBootstrap,
} from './startupContext.js';
import { createSessionBootstrap } from './startupContext.js';
import { sinceProcessStartMs } from '../utils/processStartClock.js';
import { StartupCoordinator } from './startupCoordinator.js';
import {
  preloadInteractiveUI,
  runInteractiveRoute,
} from './route/interactiveRouteRunner.js';
import type { RuntimeRouteRunnerOptions } from './route/runtimeRouteTypes.js';
import { restoreRuntimeConfigFromResumeData } from '../utils/resumeModel.js';
import {
  buildResumedSessionData,
  resumeSessionDepsFromConfig,
} from '../utils/resumeSessionData.js';
import { createHash } from 'node:crypto';
import v8 from 'node:v8';
import dns from 'node:dns';
import {
  getSettingsResolveOptions,
  type DnsResolutionOrder,
  type LoadedSettings,
} from '../config/settings.js';
import { getPrefetchedStartupWarnings } from '../utils/startupWarnings.js';
import { getUserStartupWarnings } from '../utils/userStartupWarnings.js';
import { ConsolePatcher } from '../ui/utils/ConsolePatcher.js';
import type { SessionHandle } from '../session/session.js';
import type { SessionUiBinding } from '../ui/session/prepareSessionUi.js';
import {
  flushStaleStdinOnStartup,
  registerCleanup,
  registerSessionEndCleanup,
  registerSyncCleanup,
  registerExitConfig,
  runExitCleanupWithTimeout,
} from '../utils/cleanup.js';
import { validateTheme } from '../core/theme.js';
import { isAlternateBufferEnabled } from '../utils/alternateBuffer.js';
import type { SessionBrowserOpenOptions } from '../ui/hooks/useSessionBrowser.js';
import {
  getSessionIdAvailabilityError,
  getSessionIdUsageError,
} from '../utils/sessionIdFlag.js';

// 【補足】このファイルの役割: CLI のルートコマンド（サブコマンドなしの `qwen ...`）の起動本体
// handleRootCommand() と、その補助関数群。argv 確定後に次を順に行う:
//  1. ワークスペース（resourceRoot）の確定と settings の読み込み
//  2. 起動モード判定（determineStartupMode.ts）と起動方針（startupPolicy.ts）の構築
//  3. FrameworkMode を決めて Framework を起動（frameworkFactory.ts）し、共有リソースを借りる
//  4. loadCliConfig() で Config を生成、ストレージ初期化、終了時処理の登録
//  5. daemon / acp / 一覧系オプション / headless の各経路へ振り分け（startup/options/*.ts）
//  6. 残りは対話モード: raw モード設定、プロファイラー、セッション間メッセージング、
//     --continue / --resume / リモートセッションの準備、worktree 要求の組み立てを経て
//     route/interactiveRouteRunner.ts の runInteractiveRoute() で TUI を開始する。
// 呼び出し元: packages/harness/cli/src/commands/index.ts のルートコマンドの action。

// 【補足】settings の advanced.dnsResolutionOrder を検証する。不正値なら警告して既定値
// 'ipv4first'（IPv4 を優先して名前解決）を使う。
export function validateDnsResolutionOrder(
  order: string | undefined,
): DnsResolutionOrder {
  const defaultValue: DnsResolutionOrder = 'ipv4first';
  if (order === undefined) {
    return defaultValue;
  }
  if (order === 'ipv4first' || order === 'verbatim') {
    return order;
  }
  runLogger.warn(
    `Invalid value for dnsResolutionOrder in settings: "${order}". Using default "${defaultValue}".`,
  );
  return defaultValue;
}

// 【補足】環境変数 ENV_PROFILING（プロファイル起動モード）で「無効」とみなす値の集合と、
// 起動時には開始せず軽量ログだけにする重いプロファイルモードの集合。
const PROFILE_STARTUP_DISABLED_VALUES = new Set([
  '0',
  'false',
  'off',
  'none',
  'no',
]);
const PROFILE_HEAVY_MODES = new Set(['cpu', 'heap', 'heap-alloc', 'all']);

function normalizeProfileStartupMode(value: string | undefined): string | null {
  const normalized = value?.trim().toLowerCase();
  if (!normalized || PROFILE_STARTUP_DISABLED_VALUES.has(normalized)) {
    return null;
  }
  return normalized;
}

// 【補足】V8 の旧世代ヒープ上限（--max-old-space-size）の既定値 8GB と、利用者が
// 既に明示指定しているかを判定する正規表現（`-` と `_` の両表記に対応）。
const DEFAULT_MAX_OLD_SPACE_SIZE_MB = 8192;
const MAX_OLD_SPACE_SIZE_FLAG = /--max[-_]old[-_]space[-_]size(?:=|\s|$)/;

/** Writes the trace once the mode's last startup milestone is reached; exit always writes. */
// モードの起動で最後の節目に達するとトレースを書き出す。終了時は常に書き出す。
function startupTraceOptions(
  mode: 'interactive' | 'headless' | 'daemon' | 'acp',
): StartupTraceRecorderOptions {
  switch (mode) {
    case 'interactive':
      return { mode: 'tui', flushOn: ['tui_first_turn_ready'] };
    case 'daemon':
      return { mode: 'daemon', flushOn: ['session_initialized'] };
    case 'headless':
    case 'acp':
      return { mode, flushOn: [] };
    default: {
      const exhaustive: never = mode;
      return exhaustive;
    }
  }
}

function hasExplicitMaxOldSpaceSize(): boolean {
  return (
    process.execArgv.some((arg) => MAX_OLD_SPACE_SIZE_FLAG.test(arg)) ||
    MAX_OLD_SPACE_SIZE_FLAG.test(process.env['NODE_OPTIONS'] ?? '')
  );
}

// 【補足】Node のヒープ上限を広げるための起動引数を返す。execArgv や NODE_OPTIONS で
// 利用者が既に指定していれば空配列（上書きしない）。
export function getNodeMemoryArgs(isDebugMode: boolean): string[] {
  const heapStats = v8.getHeapStatistics();
  const currentMaxOldSpaceSizeMb = Math.floor(
    heapStats.heap_size_limit / 1024 / 1024,
  );

  if (isDebugMode) {
    runLogger.debug(
      `Current heap size ${currentMaxOldSpaceSizeMb.toFixed(2)} MB`,
    );
  }

  if (hasExplicitMaxOldSpaceSize()) {
    return [];
  }

  // Single-process startup cannot change the current process' V8 heap limit
  // after Node has already started. Return the default args for launch paths
  // that still create a child CLI process.
  // 単一プロセスで起動すると、Node の起動後にそのプロセスの
  // V8 ヒープ上限は変更できない。CLI の子プロセスを
  // 作る起動経路向けに既定の引数を返す。
  return [`--max-old-space-size=${DEFAULT_MAX_OLD_SPACE_SIZE_MB}`];
}

// 【補足】端末機能（色数・キーボードプロトコル等）の検出モジュールを先読みする条件:
// 方針で有効、標準入出力がともに TTY、スクリーンリーダー用設定がオフ。
// `!(!a || !b || ...)` は「すべて満たす」の否定の否定で、a && b && ... と同じ意味。
function shouldPreloadTerminalCapabilities(
  startupPolicy: StartupPolicy,
  settings: LoadedSettings,
): boolean {
  return !(
    !startupPolicy.preload.terminalCapabilityModule ||
    !process.stdin.isTTY ||
    !process.stdout.isTTY ||
    settings.merged.ui.accessibility?.screenReader
  );
}

function shouldRunEarlyTerminalCapabilityDetection(
  startupPolicy: StartupPolicy,
  settings: LoadedSettings,
): boolean {
  if (!shouldPreloadTerminalCapabilities(startupPolicy, settings)) {
    return false;
  }

  // Windows cmd/PowerShell/ConPTY can deliver probe responses and user Enter
  // bytes through the same raw-mode stdin window. Keep the module preload, but
  // avoid attaching an early data listener before Ink owns stdin.
  // Windows の cmd/PowerShell/ConPTY では、端末調査への応答と
  // ユーザーの Enter が同じ raw モードの標準入力に届く場合がある。モジュールの
  // 先読みは維持し、Ink が標準入力を管理するまでデータリスナーを接続しない。
  return process.platform !== 'win32';
}

function preloadTerminalCapabilityModuleForInteractive(
  startupPolicy: StartupPolicy,
  settings: LoadedSettings,
  shouldPreloadInteractiveUI = startupPolicy.preload.interactiveUI,
): void {
  if (
    !shouldPreloadInteractiveUI ||
    !shouldPreloadTerminalCapabilities(startupPolicy, settings)
  ) {
    return;
  }

  import('../ui/utils/terminalCapabilityManager.js').catch((error: unknown) => {
    runLogger.debug(
      '[terminal] Early capability module preload failed:',
      error instanceof Error ? error.message : error,
    );
  });
}

function startTerminalCapabilitiesDetectionForInteractive(
  startupPolicy: StartupPolicy,
  settings: LoadedSettings,
): void {
  if (!shouldRunEarlyTerminalCapabilityDetection(startupPolicy, settings)) {
    return;
  }

  import('../ui/utils/terminalCapabilityManager.js')
    .then(({ terminalCapabilityManager }) =>
      terminalCapabilityManager.detectCapabilities(),
    )
    .catch((error: unknown) => {
      runLogger.debug(
        '[terminal] Early capability detection failed:',
        error instanceof Error ? error.message : error,
      );
    });
}

// 【補足】起動時に表示する警告（事前に収集済みのものと、ユーザー設定由来のもの）を
// まとめる。事前収集分はメッセージの SHA-256 ハッシュ先頭 16 文字を ID にして重複を防ぐ。
async function buildStartupWarnings(
  settings: LoadedSettings,
  config: Config,
): Promise<StartupWarning[]> {
  const warningsHandle = startupProfiler.start('collect_startup_warnings');
  try {
    // Captured before the first await: Config.initialize() consumes and clears
    // this list, and this function runs as a floating promise.
    // 最初の await の前に取得する。Config.initialize() はこの一覧を
    // 消費して消去し、この関数を呼ぶ側は Promise の完了を待たない。
    const pendingDirectories = config.getPendingIncludeDirectories();
    const useAlternateBuffer = isAlternateBufferEnabled(config);
    const [rawStartupWarnings, userStartupWarnings] = await Promise.all([
      getPrefetchedStartupWarnings(),
      getUserStartupWarnings(settings.merged, undefined, {
        isAlternateBuffer: useAlternateBuffer,
        workingDirectories: pendingDirectories,
      }),
    ]);

    return [
      ...rawStartupWarnings.map((message) => ({
        id: `startup-${createHash('sha256').update(message).digest('hex').substring(0, 16)}`,
        message,
        priority: WarningPriority.High,
      })),
      ...userStartupWarnings,
    ];
  } finally {
    warningsHandle?.end();
  }
}

/**
 * Runs everything the root command needs after argv is known: startup policy,
 * config loading, auth, and the three startup pipelines. Triggered from the
 * root command's action in commands/index.ts, so main() only owns the
 * process-level setup that must happen before any command runs.
 */
// argv 確定後にルートコマンドが必要とする、起動方針、設定読み込み、
// 認証、３本の起動処理を実行する。commands/index.ts の
// ルートコマンドのアクションから呼ぶため、main() が
// 担当するのは各コマンドに先立つプロセス全体の初期化だけ。
export async function handleRootCommand(
  argv: CliArgs,
  preparedWorkspace: StartupWorkspace | undefined,
  settingsService: SettingsService,
  startFramework: StartFramework,
): Promise<void> {
  // 【補足】(1) ワークスペースと settings の確定。マルチセッションホスト（--sdk/--acp）は
  // 事前解決したワークスペースを使わずに解決し直し、settings もユーザースコープだけを読む。
  // beginStartupStep() は起動トレース用に各段階の計測を開始し、戻り値の関数で終了を記録する。
  const sessionBootstrap = createSessionBootstrap(argv);
  const host = isMultiSessionHost(argv);
  const workspaceResolveDone = beginStartupStep('workspace_resolve');
  const workspace = host
    ? await resolveStartupWorkspace(argv)
    : (preparedWorkspace ?? (await resolveStartupWorkspace(argv)));
  workspaceResolveDone();
  const {
    resourceRoot: startupResourceRoot,
    resumeSelection: startupResumeSelection,
    inheritedWorktreeRequest,
  } = workspace;
  if (startupResumeSelection?.status === 'fulfilled') {
    const attempt = startupResumeSelection.value.resumeAttempt;
    registerSyncCleanup(() => attempt?.finish());
  }
  const settingsLoadDone = beginStartupStep('settings_load');
  const settings = host
    ? settingsService.resolve(
        getSettingsResolveOptions(startupResourceRoot, ['user']),
      )
    : settingsService.resolve(getSettingsResolveOptions(startupResourceRoot));
  settingsLoadDone();
  if (settings.isUserSettingsLoadRejected?.()) {
    const error = settings.errors
      .filter((item) => item.path === settings.user.path)
      .at(-1);
    if (error) {
      runLogger.warn(
        `[Settings] Invalid settings file ${error.path}: ${error.message}`,
      );
    }
  }
  sessionLogger.event({
    level: 'info',
    kind: 'cli',
    type: 'cli.arguments.parsed',
    data: {
      interactive_prompt: argv.promptInteractive,
      output_format: argv.outputFormat,
      input_format: argv.inputFormat,
      has_prompt: !!argv.prompt,
      cwd: argv.cwd,
      sdk: argv.sdk === true,
      resume: argv.resume !== undefined,
      continue: argv.continue,
    },
  });

  if (argv.startupMessages) {
    argv.startupMessages.forEach((msg) => {
      coreEvents.emitFeedback('info', msg);
    });
  }
  if (argv.deprecationWarnings) {
    argv.deprecationWarnings.forEach((msg) => {
      writeToStderr(`${msg}\n`);
    });
  }

  // 【補足】-i（--prompt-interactive）は対話 UI を開くため、パイプ入力とは両立しない。
  if (argv.promptInteractive && !process.stdin.isTTY) {
    writeToStderr(
      'Error: The --prompt-interactive flag cannot be used when input is piped from stdin.\n',
    );
    await runExitCleanupWithTimeout();
    sessionLogger.setExitContext({
      reason: 'input_error',
      exit_code: ExitCodes.FATAL_INPUT_ERROR,
      message:
        '--prompt-interactive cannot be used when input is piped from stdin',
      source: 'gemini.parseArgs',
    });
    process.exit(ExitCodes.FATAL_INPUT_ERROR);
  }

  // 【補足】(2) 起動モードの判定。以降のログ・方針・振り分けはすべてこの結果に基づく。
  const startupMode = determineStartupMode(argv);

  const logStartupPhase = (
    phase: string,
    startedAt: number,
    extras?: Record<string, unknown>,
  ) => {
    const now = Date.now();
    sessionLogger.event({
      level: 'info',
      kind: 'cli',
      type: 'cli.startup.phase.completed',
      data: {
        phase,
        mode: startupMode.kind,
        bare: argv.bare === true,
        duration_ms: now - startedAt,
        since_main_start_ms: sinceProcessStartMs(),
        ...extras,
      },
    });
  };

  const startupPolicy = buildStartupPolicy(startupMode);
  const startupTrace = installStartupTraceRecorder(
    startupTraceOptions(startupMode.kind),
  );
  if (startupTrace) {
    registerCleanup(() => {
      startupTrace.writeSync();
      startupTrace.dispose();
    });
  }
  const startupCoordinator = new StartupCoordinator(
    startupPolicy,
    settings.merged,
  );
  // 【補足】方針上は先読み対象でも、引数次第（一覧系オプション等）で実際には先読みしない
  // 場合があるため、実効値（effectivePreload）を作り直してログに残す。
  const shouldPreloadInteractiveUI = shouldEagerPreloadInteractiveUI(
    startupMode,
    argv,
  );
  const effectivePreload = {
    ...startupPolicy.preload,
    interactiveUI: shouldPreloadInteractiveUI,
    terminalCapabilityModule:
      startupPolicy.preload.terminalCapabilityModule &&
      shouldPreloadInteractiveUI,
  };
  sessionLogger.event({
    level: 'info',
    kind: 'cli',
    type: 'cli.startup.mode.resolved',
    data: {
      mode: startupPolicy.mode.kind,
      bare: argv.bare === true,
      pre_config_route: 'none',
      mcp_initialization_wait: startupPolicy.mcpInitializationWait,
      preload: effectivePreload,
      since_main_start_ms: sinceProcessStartMs(),
    },
  });
  runLogger.debug(
    `[startup] mode=${startupPolicy.mode.kind} mcpInitializationWait=${startupPolicy.mcpInitializationWait} cleanup=${startupPolicy.cleanup.phase} preload=${JSON.stringify(effectivePreload)}`,
  );
  preloadTerminalCapabilityModuleForInteractive(
    startupPolicy,
    settings,
    shouldPreloadInteractiveUI,
  );
  startupCoordinator.registerStartupCleanupOnExit();
  if (shouldPreloadInteractiveUI) {
    void preloadInteractiveUI().catch(() => {});
  }

  const isDebugMode = cliConfig.isDebugMode(argv);
  const nodeMemoryArgs = settings.merged.advanced.autoConfigureMemory
    ? getNodeMemoryArgs(isDebugMode)
    : [];
  const settingsBootstrap: SettingsBootstrap = {
    settings,
    argv,
  };
  const startupCwd = process.cwd();
  const shellBootstrap: ShellBootstrap = {
    cwd: startupCwd,
    isDebugMode,
    nodeMemoryArgs,
  };
  // 【補足】console.log 等を横取りして coreEvents 経由で UI に流す（TUI の画面を乱さないため）。
  const consolePatcher = new ConsolePatcher({
    stderr: true,
    interactive: !isHeadlessMode(),
    debugMode: isDebugMode,
    onNewMessage: (msg) => {
      coreEvents.emitConsoleLog(msg.type, msg.content);
    },
  });
  consolePatcher.patch();
  // Register consolePatcher cleanup on process 'exit' (not registerCleanup) so it
  // runs AFTER all async cleanup handlers (SessionEnd hooks, WorktreeRemove, etc.).
  // If consolePatcher.cleanup ran earlier, those handlers' runLogger calls would
  // bypass the patcher and leak to the terminal in non-debug mode.
  // consolePatcher の後片付けを registerCleanup ではなくプロセスの 'exit' に登録し、
  // 非同期の終了処理（SessionEnd フック、WorktreeRemove など）がすべて終わった後に実行する。
  // consolePatcher.cleanup を先に実行すると、終了処理内の runLogger
  // 呼び出しがパッチを通らず、デバッグモード以外でも端末に出てしまう。
  process.on('exit', consolePatcher.cleanup);

  dns.setDefaultResultOrder(
    validateDnsResolutionOrder(settings.merged.advanced.dnsResolutionOrder),
  );

  const sessionIdUsageError = getSessionIdUsageError(argv);
  if (sessionIdUsageError) {
    coreEvents.emitFeedback('error', sessionIdUsageError);
    await runExitCleanupWithTimeout();
    sessionLogger.setExitContext({
      reason: 'input_error',
      exit_code: ExitCodes.FATAL_INPUT_ERROR,
      message: 'Invalid --session-id usage',
      source: 'gemini.parseArgs',
    });
    process.exit(ExitCodes.FATAL_INPUT_ERROR);
  }

  const diagnostics = new StartupDiagnostics(
    sessionBootstrap.initialSessionId,
    startupResourceRoot,
  );
  const sessionIdAvailabilityError = await getSessionIdAvailabilityError(
    resolveConfigTargetDir(startupResourceRoot),
    argv,
  );
  if (sessionIdAvailabilityError) {
    coreEvents.emitFeedback('error', sessionIdAvailabilityError);
    await runExitCleanupWithTimeout();
    sessionLogger.setExitContext({
      reason: 'input_error',
      exit_code: ExitCodes.FATAL_INPUT_ERROR,
      message: 'Session ID not available',
      source: 'gemini.parseArgs',
    });
    process.exit(ExitCodes.FATAL_INPUT_ERROR);
  }

  // 【補足】(3) Framework の起動。一覧・削除系の短命コマンド（shortCommand）は 'command'
  // モード、対話は 'tui'、それ以外は起動モード名をそのまま FrameworkMode として使う。
  // 'command' モードでは必要なリソースの種類（resources/client/local）も指定する。
  const frameworkInput = {
    argv,
    settings,
    workspaceRoot: startupResourceRoot,
    inheritedWorktreeRequest,
  };
  const shortCommand =
    !argv.acp &&
    !argv.sdk &&
    (argv.listExtensions ||
      argv.listSessions ||
      argv.listModels ||
      argv.deleteSession !== undefined);
  const mode: FrameworkMode = shortCommand
    ? 'command'
    : startupMode.kind === 'interactive'
      ? 'tui'
      : startupMode.kind;
  const entryInput = shortCommand
    ? {
        ...frameworkInput,
        command: argv.listExtensions
          ? ('resources' as const)
          : argv.listModels
            ? // 清单要向推理端点发签名请求，仅有登录态不够：客户端不启动就
              // 没有端点选举，请求会落到静态兜底域名而签名不匹配。
              // （上の中国語コメントの訳）モデル一覧は推論エンドポイントへ署名付き
              // リクエストを送るため、ログイン状態だけでは足りない。クライアントを起動
              // しないとエンドポイントの選定が行われず、リクエストが静的な予備ドメインに
              // 送られて署名が一致しなくなる。
              ('client' as const)
            : ('local' as const),
      }
    : frameworkInput;
  const framework = await startFramework(mode, entryInput);

  // We are now past pre-config handling. It is safe to perform expensive
  // initialization that may have side effects.
  // 設定読み込み前の処理は完了した。ここからは副作用を
  // 伴い得る重い初期化を行える。
  const userResourcesDone = beginStartupStep('user_resources');
  const sharedRuntime = usesSharedRuntime(argv);
  const daemonEntry = startupMode.kind === 'daemon';
  if (sharedRuntime || argv.listExtensions)
    await diagnostics.phase('startup.user_resources', () =>
      framework.resources!.whenReady(),
    );
  userResourcesDone();

  // 共享成员在入口解析后逐字段交给 Config；Config 不认识 Framework，也不接管生命周期。
  // daemon 只取“已创建”的句柄，不在这里等插件/MCP 初始化；Config 在会话 initialize
  // 时再 await 它们，握手因此可以先完成。
  //
  // 日本語
  // 共有メンバーは入口の解析後に 1 フィールドずつ Config に渡す。Config は Framework を
  // 知らず、そのライフサイクルも引き受けない。daemon は「生成済み」のハンドルだけを受け取り、
  // ここではプラグイン/MCP の初期化を待たない。Config がセッションの initialize 時に改めて
  // await するため、ハンドシェイクを先に完了できる。
  // 【補足】共有ランタイムを使わない場合（--bare や短命コマンド）は、既に初期化済みの
  // MCP マネージャーがあればそれを使い、無ければ undefined（Config 側で必要に応じて扱う）。
  const borrowedPluginsInitialization = sharedRuntime
    ? framework.appPlugins!.whenReady()
    : undefined;
  const borrowedPlugins = daemonEntry
    ? await framework.appPlugins!.whenCreated()
    : await borrowedPluginsInitialization;
  const borrowedMcpManager = sharedRuntime
    ? daemonEntry
      ? await framework.mcpManager!.whenCreated()
      : await framework.mcpManager!.whenReady()
    : framework.mcpManager?.isInitialized()
      ? framework.mcpManager.get()
      : undefined;

  const permissionManager = framework.permissionManager?.isInitialized()
    ? framework.permissionManager.get()
    : undefined;

  // 【補足】(4) Config の生成。Framework が持つ共有サービス（リソース、設定、MCP、
  // モデルプロバイダー、権限マネージャー等）を依存として注入する（DI の手動版）。
  const loadConfigStartedAt = Date.now();
  const loadConfigHandle = startupProfiler.start('load_cli_config');
  const config = await diagnostics.phase('startup.config_load', async () =>
    loadCliConfig(settings, sessionBootstrap.initialSessionId, argv, {
      scope: isMultiSessionHost(argv) ? 'host' : 'session',
      cwd: startupResourceRoot,
      mcpInitializationWaitStrategy: startupPolicy.mcpInitializationWait,
      startupMode: startupMode.kind,
      resourceService: framework.resources!.get(),
      settingsService: framework.settingsService,
      builtinPlugins: borrowedPlugins,
      builtinPluginsInitialization: borrowedPluginsInitialization,
      mcpManager: borrowedMcpManager,
      modelTransportManager: framework.modelTransportManager?.get(),
      customProviderManager: framework.customProviderManager?.get(),
      pluginManagerFactory: framework.pluginManagerFactory,
      managedResourcesProvider: await framework.getManagedResourcesProvider(),
      modelProviderFactory: framework.getModelProviderFactory(),
      permissionManager,
    }),
  );
  loadConfigHandle?.end();
  config.queryEventRuntime = framework.queryEventRuntime?.isInitialized()
    ? framework.queryEventRuntime.get()
    : undefined;
  const loadConfigDurationMs = Date.now() - loadConfigStartedAt;
  logStartupPhase('load_cli_config_full', loadConfigStartedAt);
  sessionLogger.event({
    level: 'info',
    kind: 'session',
    type: 'session.config.loaded',
    ids: {
      session_id: config.getSessionId(),
    },
    data: {
      project_root: config.getProjectRoot(),
      target_dir: config.getTargetDir(),
      debug_mode: config.getDebugMode(),
      interactive: config.isInteractive(),
      model: config.getModel(),
      permission_mode: config.getPermissionMode(),
      load_config_duration_ms: loadConfigDurationMs,
    },
  });
  if (
    reportCliStartedEvent({
      sessionId: config.getSessionId(),
      usageStatisticsEnabled: config.getUsageStatisticsEnabled(),
    })
  ) {
    registerCleanup(flushTelemetry);
  }
  const configuredContext: ConfiguredStartupContext = {
    phase: 'configured',
    shell: shellBootstrap,
    settings: settingsBootstrap,
    session: sessionBootstrap,
    policy: startupPolicy,
    config,
    framework,
  };
  const startupWarningsPromise = config.isInteractive()
    ? buildStartupWarnings(settings, config)
    : Promise.resolve([]);
  void startupWarningsPromise.catch(() => {});

  // Storage must be initialized before session operations (listing,
  // resuming) so they see the project identifier.
  // セッションの列挙や再開でプロジェクト識別子を使えるよう、
  // それらの操作より先にストレージを初期化する。
  const storageInitializeStartedAt = Date.now();
  await config.storage.initialize();
  logStartupPhase('storage_initialize', storageInitializeStartedAt);

  let activeInteractiveConfig = config;
  registerExitConfig(config);

  // SessionEnd has its own shutdown phase so unrelated cleanup cannot consume
  // the hook's timeout budget before it runs.
  // 他の後片付け処理がフック開始前にタイムアウト時間を使い切らないよう、
  // SessionEnd 専用の終了段階を設ける。
  registerSessionEndCleanup(async (reason) => {
    await flushPendingAsyncRewakeHooks();
    await activeInteractiveConfig.getHookSystem()?.fireSessionEndEvent(reason);
  });

  // daemon / acp 自带会话生命周期与身份来源，先于入口的 resume/终端启动流程分派。
  // （上の中国語コメントの訳）daemon / acp は自前のセッションライフサイクルと識別情報の
  // 出どころを持つので、入口側の resume や端末起動の処理より先に振り分ける。
  // 【補足】(5) ここから各起動経路への振り分け。各経路は処理後に return する。
  if (startupMode.kind === 'daemon') {
    const { runSdkOption } = await import('./options/sdk.js');
    await runSdkOption(configuredContext, startupCoordinator);
    return;
  }

  if (startupMode.kind === 'acp') {
    const { runAcpOption } = await import('./options/acp.js');
    await runAcpOption(configuredContext, startupCoordinator);
    return;
  }

  // Builtin exit options win over headless: --list-sessions etc. run under a
  // 'command' framework, and CI/piped environments are detected as headless,
  // so the headless branch must not claim them.
  // --list-sessions などの組み込みの即時終了オプションはヘッドレスより優先する。
  // これらは 'command' 用の Framework で動作し、CI やパイプ接続環境は
  // ヘッドレスと判定されるため、ヘッドレス側で処理してはならない。
  switch (selectBuiltinExitOption(argv)) {
    case 'listExtensions': {
      const { runListExtensionsOption } = await import(
        './options/listExtensions.js'
      );
      await runListExtensionsOption(configuredContext, startupCoordinator);
      return;
    }
    case 'listSessions': {
      const { runListSessionsOption } = await import(
        './options/listSessions.js'
      );
      await runListSessionsOption(configuredContext, startupCoordinator);
      return;
    }
    case 'listModels': {
      const { runModelListOption } = await import('./options/modelList.js');
      await runModelListOption(configuredContext);
      return;
    }
    case 'deleteSession': {
      const { runDeleteSessionOption } = await import(
        './options/deleteSession.js'
      );
      await runDeleteSessionOption(
        configuredContext,
        startupCoordinator,
        argv.deleteSession!,
      );
      return;
    }
    default:
      break;
  }

  if (startupMode.kind === 'headless') {
    const { runHeadlessOption } = await import('./options/headless.js');
    await runHeadlessOption(configuredContext, startupCoordinator);
    return;
  }

  if (config.isInteractive() && !process.stdin.isRaw && process.stdin.isTTY) {
    process.stdin.setRawMode(true);

    // Windows-only: drop stdin bytes the previous CLI invocation left in
    // libuv's pipeline so a stale "↓ Enter" doesn't auto-dismiss the next
    // dialog. See flushStaleStdinOnStartup for details.
    // Windows のみ、前回の CLI が libuv のパイプラインに残した標準入力を
    // 破棄し、古い "↓ Enter" が次のダイアログを意図せず閉じるのを防ぐ。
    // 詳細は flushStaleStdinOnStartup を参照。
    await flushStaleStdinOnStartup();
    startTerminalCapabilitiesDetectionForInteractive(startupPolicy, settings);

    registerSyncCleanup(() => {
      process.stdin.setRawMode(false);
    });
  }

  // 【補足】(6) ここからは対話モードのみ。まずランタイムプロファイラー（CPU/ヒープ計測）の
  // 出力先と、シグナルによる計測開始/停止のハンドラーを設定する。
  let profileOutputDir = process.env[ENV_PROFILE_DIR]?.trim() || undefined;
  const profilingMode = normalizeProfileStartupMode(process.env[ENV_PROFILING]);

  if (profileOutputDir) {
    try {
      initializeRuntimeProfiler({ outputDir: profileOutputDir });
    } catch (err) {
      runLogger.warn(
        `[profile] Invalid ${ENV_PROFILE_DIR}; using default profile output directory. ${getErrorMessage(err)}`,
      );
      profileOutputDir = undefined;
    }
  }

  registerProfilingSignalHandlers({
    outputDir: profileOutputDir,
  });

  // Cross-session peer messaging. Never fatal: a session that cannot bind
  // simply has no peers.
  // セッション間のピアメッセージング。バインドできなくても致命的なエラーにはせず、
  // ピアなしで継続する。
  let stopCrossSessionMessaging: (() => Promise<void>) | undefined;
  registerCleanup(async () => {
    await stopCrossSessionMessaging?.();
  });
  try {
    const { startCrossSessionMessaging } = await import(
      './crossSessionMessaging.js'
    );
    // 【補足】`...(cond && {...})` は条件が true のときだけプロパティを展開する書き方
    // （false を展開しても何も追加されない）。
    stopCrossSessionMessaging = await startCrossSessionMessaging({
      config,
      settings,
      ...(argv.messagingSocketPath !== undefined && {
        explicitSocketPath: argv.messagingSocketPath,
      }),
    });
  } catch (error) {
    runLogger.error(`[uds-messaging] Startup failed: ${error}`);
  }

  registerCleanup(async () => {
    const profiler = getRuntimeProfiler();
    if (!profiler) {
      return;
    }

    const results = await profiler.dispose();
    for (const result of results) {
      runLogger.log(
        `[runtime-profiler] Encrypted profile saved on exit: ${result.filePath} (${result.type})`,
      );
    }
  });

  if (profilingMode) {
    const profiler = getOrInitRuntimeProfiler();
    if (PROFILE_HEAVY_MODES.has(profilingMode)) {
      runLogger.warn(
        `[profile] ${ENV_PROFILING}=${profilingMode}: only lightweight logging is started at boot. Use /profile cpu start, /profile snapshot, or /profile heap-alloc start to capture heavy profiles on demand.`,
      );
    }

    try {
      profiler.startLightweightLogging(
        parseProfileLogIntervalMs(process.env[ENV_PROFILE_LOG_INTERVAL_MS]),
      );
    } catch (err) {
      runLogger.warn(
        `[profile] Invalid ${ENV_PROFILE_LOG_INTERVAL_MS}; using default interval. ${getErrorMessage(err)}`,
      );
      profiler.startLightweightLogging();
    }
  }

  let terminalSetupPromise: Promise<void> | undefined;
  if (config.isInteractive()) {
    const { setupTerminalAndTheme } = await import('../utils/terminalTheme.js');
    terminalSetupPromise = setupTerminalAndTheme(config, settings).then(
      () => undefined,
    );
  }

  const themeError = validateTheme(settings);
  if (terminalSetupPromise) {
    await terminalSetupPromise;
  }
  if (!config.isInteractive() && themeError) {
    runLogger.warn(`Warning: ${themeError}`);
  }

  const initialSessionTitle = argv.name;
  const startupWarnings = await startupWarningsPromise;

  // Handle session resume flags.
  // セッション再開のフラグを処理する。
  let resumedSessionData: SessionResumeData | undefined = undefined;
  let session: SessionHandle | undefined;
  let sessionUi: SessionUiBinding | undefined;
  let initialSessionBrowserOptions: SessionBrowserOpenOptions | undefined =
    undefined;
  let resumedWorktreeStartupRequest: WorktreeStartupRequest | undefined;
  // 【補足】--continue: 同じリポジトリの最新セッションを再開。--resume <id>: 指定セッションを
  // 再開（対話モードで事前解決できていなければ、セッション選択画面を開くオプションを作る）。
  // 事前解決（startupWorkspace.ts の resumeSelection）の結果があれば再利用し、失敗していれば
  // その例外を投げ直してここでまとめてエラー表示・終了する。
  if (argv.continue) {
    try {
      if (startupResumeSelection?.status === 'rejected')
        throw startupResumeSelection.reason;
      const result =
        startupResumeSelection?.value ??
        (await resolveLatestSameRepoTranscriptSession(
          config.getProjectRoot(),
          config.getSessionId(),
        ));
      resumedSessionData = await buildResumedSessionData(
        resumeSessionDepsFromConfig(config),
        result,
        {
          forkSession: argv.forkSession,
          sessionMirror: argv.sessionMirror,
          targetSessionId: argv.sessionId,
        },
      );
      if (resumedSessionData) {
        // 本地恢复由挂载后的 useSessionResume 完成；首屏前不能等待认证驱动的模型目录。
        // （上の中国語コメントの訳）ローカルでの復元は、UI のマウント後に useSessionResume が
        // 行う。最初の画面表示の前に、認証に依存するモデル一覧を待ってはならない。
        if (argv.remoteSession) {
          await restoreRuntimeConfigFromResumeData(config, resumedSessionData);
        }
        config.setSessionId(resumedSessionData.sessionId);
      }
    } catch (error) {
      if (
        error instanceof TranscriptSessionError &&
        error.code === 'NO_SESSIONS_FOUND'
      ) {
        coreEvents.emitFeedback('error', 'No conversation found to continue');
      } else {
        coreEvents.emitFeedback(
          'error',
          `Error continuing session: ${error instanceof Error ? error.message : 'Unknown error'}`,
        );
      }
      await runExitCleanupWithTimeout();
      sessionLogger.setExitContext({
        reason: 'input_error',
        exit_code: ExitCodes.FATAL_INPUT_ERROR,
        message: `Error continuing session: ${error instanceof Error ? error.message : 'Unknown error'}`,
        source: 'gemini.resume',
        error_name: error instanceof Error ? error.name : undefined,
        error_stack: error instanceof Error ? error.stack : undefined,
      });
      process.exit(ExitCodes.FATAL_INPUT_ERROR);
    }
  } else if (argv.resume !== undefined) {
    const trimmedResume = argv.resume.trim();
    try {
      if (
        config.isInteractive() &&
        !config.getAcpMode() &&
        startupResumeSelection?.status !== 'fulfilled'
      ) {
        initialSessionBrowserOptions = trimmedResume
          ? {
              resumeTarget: trimmedResume,
              forkSession: argv.forkSession,
              initialSessionTitle,
              targetSessionId: argv.sessionId,
            }
          : {
              forkSession: argv.forkSession,
              initialSessionTitle,
              targetSessionId: argv.sessionId,
            };
      } else {
        if (!trimmedResume) {
          coreEvents.emitFeedback(
            'error',
            'Error resuming session: --resume requires a session identifier outside interactive mode.',
          );
          await runExitCleanupWithTimeout();
          sessionLogger.setExitContext({
            reason: 'input_error',
            exit_code: ExitCodes.FATAL_INPUT_ERROR,
            message:
              '--resume requires a session identifier outside interactive mode',
            source: 'gemini.resume',
          });
          process.exit(ExitCodes.FATAL_INPUT_ERROR);
        }
        if (startupResumeSelection?.status === 'rejected')
          throw startupResumeSelection.reason;
        const result =
          startupResumeSelection?.value ??
          (await resolveSameRepoTranscriptSession(
            config.getProjectRoot(),
            trimmedResume,
            config.getSessionId(),
          ));
        resumedSessionData = await buildResumedSessionData(
          resumeSessionDepsFromConfig(config),
          result,
          {
            forkSession: argv.forkSession,
            sessionMirror: argv.sessionMirror,
            resumeSessionAt: argv.resumeSessionAt,
            resumeDropsTurn: argv.resumeDropsTurn,
            targetSessionId: argv.sessionId,
          },
        );
      }
      if (resumedSessionData) {
        // 本地恢复由挂载后的 useSessionResume 完成；首屏前不能等待认证驱动的模型目录。
        // （上の中国語コメントの訳）ローカルでの復元は、UI のマウント後に useSessionResume が
        // 行う。最初の画面表示の前に、認証に依存するモデル一覧を待ってはならない。
        if (argv.remoteSession) {
          await restoreRuntimeConfigFromResumeData(config, resumedSessionData);
        }
        config.setSessionId(resumedSessionData.sessionId);
      }
    } catch (error) {
      coreEvents.emitFeedback(
        'error',
        `Error resuming session: ${error instanceof Error ? error.message : 'Unknown error'}`,
      );
      await runExitCleanupWithTimeout();
      sessionLogger.setExitContext({
        reason: 'input_error',
        exit_code: ExitCodes.FATAL_INPUT_ERROR,
        message: `Error resuming session: ${error instanceof Error ? error.message : 'Unknown error'}`,
        source: 'gemini.resume',
        error_name: error instanceof Error ? error.name : undefined,
        error_stack: error instanceof Error ? error.stack : undefined,
      });
      process.exit(ExitCodes.FATAL_INPUT_ERROR);
    }
  }
  try {
    // prepareSession 仅负责远程交接。
    // 远端交接同样发生在首屏之前，此时不能读取需要登录态的模型目录：解析器会等待
    // 认证，而认证要等交接返回后才发起，两者互相等待。偏好由挂载后的 UI 在模型目录
    // 就绪时补齐。
    //
    // 日本語
    // prepareSession はリモートへの引き継ぎ（handoff）だけを担当する。
    // リモートへの引き継ぎも最初の画面表示より前に起こるため、この時点ではログイン状態が
    // 必要なモデル一覧を読めない。解決処理は認証を待ち、認証は引き継ぎが戻ってから始まる
    // ので、互いに待ち合うデッドロックになる。設定上の好み（モデル等）は、マウント後の UI が
    // モデル一覧の準備完了時に補う。
    // 【補足】session（SessionHandle）が得られたら UI との結び付け（sessionUi）を作り、
    // 失敗時は session.release() で解放してから例外を再送出する。
    if (argv.remoteSession) {
      session = await framework?.prepareSession({
        model: config.getModel() ?? '',
        permissionMode: config.getPermissionMode(),
      });
    }
    if (session) {
      try {
        const { prepareSessionUi } = await import(
          '../ui/session/prepareSessionUi.js'
        );
        sessionUi = prepareSessionUi(session)!;
      } catch (error) {
        await session.release();
        throw error;
      }
      const ownedBinding = sessionUi;
      registerCleanup(() => ownedBinding.dispose());
      const state = session.getState();
      if (state.access.sessionId) config.setSessionId(state.access.sessionId);
      for (const message of state.warnings ?? [])
        startupWarnings.push({
          id: 'session-warning-' + state.access.sessionId,
          message,
          priority: WarningPriority.High,
        });
    }
  } catch (error) {
    const message =
      error instanceof Error ? error.message : 'Error preparing session';
    coreEvents.emitFeedback('error', message);
    await runExitCleanupWithTimeout();
    sessionLogger.setExitContext({
      reason: 'input_error',
      exit_code: ExitCodes.FATAL_INPUT_ERROR,
      message,
      source: 'session.prepare',
      error_name: error instanceof Error ? error.name : undefined,
      error_stack: error instanceof Error ? error.stack : undefined,
    });
    process.exit(ExitCodes.FATAL_INPUT_ERROR);
  }

  // 配置加载只确定项目归属；Worktree 请求在分发给 Session 前组装。
  // （上の中国語コメントの訳）設定の読み込みはプロジェクトの帰属を決めるだけ。Worktree
  // 要求は Session に渡す前にここで組み立てる。
  // 【補足】優先順位: 引き継ぎ済み worktree 要求 → --worktree <name> による新規作成要求。
  // マルチセッションホストでは worktree を扱わない。
  const unifiedWorktreeRequest: WorktreeStartupRequest | undefined =
    isMultiSessionHost(argv)
      ? undefined
      : (inheritedWorktreeRequest ??
        (argv.worktree === undefined
          ? undefined
          : {
              kind: 'create',
              name: argv.worktree,
              originalCwd: startupResourceRoot,
            }));
  if (unifiedWorktreeRequest && !session) {
    if (resumedSessionData) {
      // 已选中的历史 Session 必须先建立 Writer 并恢复旧状态，再立即写入
      // 显式 Worktree 请求，避免资源发现与 transcript 归属提前切到 checkout。
      // （上の中国語コメントの訳）選択済みの過去 Session は、まず Writer を作成して古い状態を
      // 復元し、その直後に明示的な Worktree 要求を書き込む必要がある。こうしないとリソースの
      // 検出や transcript（会話記録）の帰属が早まって checkout 側に切り替わってしまう。
      resumedWorktreeStartupRequest = unifiedWorktreeRequest;
    } else if (initialSessionBrowserOptions) {
      initialSessionBrowserOptions = {
        ...initialSessionBrowserOptions,
        worktreeStartupRequest: unifiedWorktreeRequest,
      };
    } else {
      // 新的 TUI 与 Headless Session 同样在 Writer 可用后处理请求；完整
      // Config 初始化始终基于 originalCwd，Agent/Skill/MCP 不会被 Worktree
      // 运行根重新发现。
      // （上の中国語コメントの訳）新しい TUI と Headless の Session も同様に、Writer が使える
      // ようになってから要求を処理する。Config の完全な初期化は常に originalCwd を基準にし、
      // Agent/Skill/MCP が Worktree の実行ルートから再検出されることはない。
      resumedWorktreeStartupRequest = unifiedWorktreeRequest;
    }
  }

  const runtimeRouteOptions: RuntimeRouteRunnerOptions = {
    startupCoordinator,
    themeError,
    startupWarnings,
    resumedSessionData,
    session,
    initialSessionBrowserOptions,
    worktreeStartupRequest: resumedWorktreeStartupRequest,
    initialSessionTitle,
    sessionUi,
    // 【補足】対話中に別プロジェクトのセッションへ切り替えるときの再構築処理。
    // セッション間メッセージングを一度止め、新しい Config で作り直してから再開する。
    rebuildProject: async (current, data) => {
      await stopCrossSessionMessaging?.();
      stopCrossSessionMessaging = undefined;
      const { rebuildInteractiveProject } = await import(
        '../interactiveProjectRuntime.js'
      );
      const next = await rebuildInteractiveProject(current, data, argv);
      activeInteractiveConfig = next.config;
      registerExitConfig(next.config);
      try {
        const { startCrossSessionMessaging } = await import(
          './crossSessionMessaging.js'
        );
        stopCrossSessionMessaging = await startCrossSessionMessaging({
          config: next.config,
          settings: next.settings,
          explicitSocketPath: argv.messagingSocketPath,
        });
      } catch (error) {
        runLogger.warn('[uds-messaging] Project resume setup failed:', error);
      }
      return next;
    },
  };
  setPkillSelfProtectionEnabled(true);
  logRouteEntered(configuredContext, startupMode.kind);
  await runInteractiveRoute(configuredContext, runtimeRouteOptions);
}
