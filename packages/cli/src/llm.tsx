/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Qwen Code CLI の本体エントリーポイント main() を定義する（旧 gemini.tsx に相当）。
// packages/cli/src/cli.ts の runCliEntryPoint() から動的 import（`await import('./llm.js')`）で読み込まれ、
// 高速パス（--version, help, serve 等）以外の通常起動はすべてここを通る。main() の大まかな流れ:
//   1. 設定（settings）の読み込み・破損検知、i18n 初期化、CLI 引数のパース
//   2. 必要ならメモリー上限を増やした子プロセス／サンドボックス（Docker 等）で自分自身を再起動（relaunch）
//   3. Config（core の中心的な設定・実行コンテキスト）を構築し、認証・拡張機能・MCP・LSP 等を初期化
//   4. モードに応じて分岐: 対話 UI（Ink/React による TUI）、ACP（エディター連携のプロトコル）、
//      非対話（headless: -p やパイプ入力）、stream-json 入出力など
//   5. シグナルハンドラーや終了時クリーンアップの登録、設定ファイル等のホットリロード
// ほかに、未捕捉例外ハンドラー、LSP 設定のホットリロード（registerLspHotReload）、非対話用の
// プロンプト ID 生成（createNonInteractivePromptId）などの補助関数をエクスポートする。
// 拡張子は .tsx だが、現在このファイル自体には JSX が無い（対話 UI の描画は ./ui/startInteractiveUI.tsx 等へ
// 動的 import で委譲している）。.tsx のままなのは過去に JSX を含んでいた名残と思われる【推測】。

import {
  getRelaunchEnvProvenance,
  hasLoadedEnvironmentValues,
} from './config/environment.js';
import { prepareFileWatchersForProcessExit } from '@qwen-code/qwen-code-core/utils/file-watcher-cleanup.js';
import { MODEL_CATALOG_REFRESH_ENV } from '@qwen-code/qwen-code-core/models/model-catalog-refresh.js';
import { validateExecutionSandboxSelection } from './config/execution-sandbox-settings.js';
import { getMemoryBaseDir } from '@qwen-code/qwen-code-core/memory/paths.js';
import {
  AuthType,
  type ChatRecord,
  computeInitialTurnFromHistory,
  type Config,
  InputFormat,
  isDebugLogFileEnabled,
  isDebugLoggingDegraded,
  isBareMode,
  logUserPrompt,
  QWEN_CODE_SIMPLE_ENV_VAR,
  Storage,
  SessionService,
  setStartupEventSink,
  createDebugLogger,
  PRIVATE_ACP_CAPABILITY_ENV,
  PRIVATE_CONVERSATIONS_RUNTIME_ENABLE,
  PRIVATE_CONVERSATIONS_RUNTIME_ENV,
  resolveUsageStatisticsEnabled,
} from '@qwen-code/qwen-code-core';
import {
  EXTERNAL_TOOL_GUARD_PROVIDER_ATTACHED_VALUE,
  EXTERNAL_TOOL_GUARD_REQUIRED_VALUE,
  EXTERNAL_TOOL_GUARD_TOKEN_ENV,
  PRIVATE_EXTERNAL_TOOL_GUARD_ENV,
  PRIVATE_EXTERNAL_TOOL_GUARD_PROVIDER_ENV,
} from '@qwen-code/acp-bridge/externalToolGuard';
import dns from 'node:dns';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import v8 from 'node:v8';
import { validateAuthMethod } from './config/auth.js';
import * as cliConfig from './config/config.js';
import {
  processBootLoaderEnv,
  scrubAndReportInheritedLoaderEnv,
} from './config/shared-env-keys.js';
import { QWEN_CODE_SERVE_ENV } from './config/acp-channel-fallback.js';
import {
  buildDisabledSkillNamesProvider,
  buildEnabledSkillNamesProvider,
  loadCliConfig,
  parseArguments,
} from './config/config.js';
import type { DnsResolutionOrder } from './config/settings.js';
import {
  ENV_CORRUPTED_PATH,
  ENV_WAS_RECOVERED,
  createMinimalSettings,
  getSettingsWarnings,
  getOperatorTrustSettings,
  loadSettings,
  preResolveHomeEnvOverrides,
} from './config/settings.js';
import { SettingsWatcher } from './config/settingsWatcher.js';
import {
  registerMcpHotReload,
  registerModelProvidersHotReload,
} from './config/hot-reload.js';
import { LspConfigWatcher } from './config/lsp-config-watcher.js';
import { ExtensionFileWatcher } from './config/extension-file-watcher.js';
import { ExtensionRefreshState } from './config/extension-refresh-state.js';
import { initializeI18n, resolveLanguageSetting } from './i18n/index.js';
import {
  setupStartupWorktree,
  persistStartupWorktreeSidecar,
  buildStartupWorktreeNotice,
  WorktreeOwnershipConflictError,
  type StartupWorktreeContext,
} from './startup/worktreeStartup.js';
import { startEarlyStartupPrefetches } from './startup/startup-prefetch.js';
import {
  cleanupCheckpoints,
  registerCleanup,
  runExitCleanup,
} from './utils/cleanup.js';
import { persistRunUsageOnExit } from './utils/usage-persistence.js';
import { AppEvent, appEvents } from './utils/events.js';
import { readStdin } from './utils/readStdin.js';
import {
  profileCheckpoint,
  recordStartupEvent,
  setInteractiveMode,
  finalizeStartupProfile,
  isStartupProfilerEnabled,
} from './utils/startupProfiler.js';
import {
  isAcpStartupProfilerEnabled,
  markAcpStartup,
  recordAcpConfigStartupEvent,
} from './utils/acp-startup-profiler.js';
import {
  exitWhenSupervisorExits,
  relaunchAppInChildProcess,
  relaunchOnExitCode,
} from './utils/relaunch.js';
import { start_sandbox } from './serve/sandbox.js';
import { getStartupWarnings } from './utils/startupWarnings.js';
import { getUserStartupWarnings } from './utils/userStartupWarnings.js';
import { getInterruptedWorkflowRunsNotice } from './utils/interrupted-workflow-runs.js';
import { initializeWarningHandler } from './utils/warningHandler.js';
import { writeStderrLine, writeStderrLineSafe } from './utils/stdioHelpers.js';
import {
  getProjectHooksApprovalState,
  getProjectHooksForApproval,
  getProjectHooksHeadlessWarning,
  getSeparatedHookSettings,
} from './config/hook-approvals.js';
import { sanitizeTerminalText } from './ui/utils/textUtils.js';
import { getHeadlessYoloSafetyWarning } from './utils/headlessSafetyWarnings.js';
import { clearInheritedPeerMessagingEnv } from './peerMessaging/env.js';
import { initializeLlmOutputLanguage } from './i18n/languageUtils.js';
import {
  CUSTOM_SANDBOX_IMAGE_ENV_VAR,
  HOST_UPDATE_RELAUNCH_ENV_VAR,
  UPDATE_COMPLETE_EXIT_CODE,
  superviseInProcess,
} from './utils/processUtils.js';
import { getInstallationInfo } from './utils/installationInfo.js';
import { isInteractiveInvocation } from './utils/interactive-mode.js';
import { selectNpmBunHandoff } from './utils/npm-runtime.js';
import { createLocalWorkflowAncestorTrustProvider } from './config/trustedFolders.js';

const debugLogger = createDebugLogger('STARTUP');

// 【補足】以下 3 つの interface は、LSP（Language Server Protocol）設定のホットリロード
// （registerLspHotReload）で使う最小限の型。core 側の実装クラスに直接依存せず、
// 「reinitialize があれば呼ぶ」というダックタイピング（構造的型付け）で扱うための局所的な定義。
// reconcile は再初期化でサーバーがどう変わったか（追加/削除/再起動/変更なし/失敗）を名前で返す。
interface RuntimeLspReinitializeResult {
  reconcile: {
    added: string[];
    removed: string[];
    restarted: string[];
    unchanged: string[];
    failed: string[];
  };
  skipped: Array<{ name: string }>;
}

interface RuntimeLspClient {
  reinitialize?: () => Promise<RuntimeLspReinitializeResult>;
}

interface RuntimeLspConfig {
  reinitializeLsp?: () => Promise<RuntimeLspReinitializeResult | undefined>;
}

// 【補足】settings ファイル破損の検知結果を子プロセスへ伝えるための環境変数を消す。
// 一度ユーザーに通知したら、再起動先で重複して通知しないようにするため【推測】。
function clearCorruptionEnvVars(): void {
  delete process.env[ENV_CORRUPTED_PATH];
  delete process.env[ENV_WAS_RECOVERED];
}

// 【補足】settings の dnsResolutionOrder を検証する。Node の dns.setDefaultResultOrder() に渡す値で、
// 'ipv4first'（IPv4 優先、既定）か 'verbatim'（OS が返した順）のみ許可。不正値は警告して既定値にする。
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
  // We don't want to throw here, just warn and use the default.
  // ここでは例外を投げたくないので、警告を出して既定値を使う。
  writeStderrLine(
    `Invalid value for dnsResolutionOrder in settings: "${order}". Using default "${defaultValue}".`,
  );
  return defaultValue;
}

// 【補足】再起動する子プロセス（またはサンドボックス）に渡す Node のヒープ上限引数を決める。
// V8 の既定ヒープ上限は大きな会話履歴には小さいことがあるため、物理メモリーの 50% まで引き上げる。
// 現在の上限で足りていれば空配列（フラグを付けない）を返す。QWEN_CODE_NO_RELAUNCH 指定時も空。
function getNodeMemoryArgs(isDebugMode: boolean): string[] {
  // Bun accepts --max-old-space-size but it is a no-op (Bun's heap limit
  // starts small and adapts dynamically instead of honouring the flag).
  // The one-process relaunch below happens unconditionally, so under Bun
  // this only stops forwarding a flag that does nothing into the
  // relaunch/sandbox child.
  //
  // 日本語
  // Bun は --max-old-space-size を受け付けるが何の効果もない（Bun のヒープ上限は小さく始まり、
  // このフラグに従わず動的に調整される）。下の 1 プロセス再起動は無条件に行われるので、
  // Bun 環境ではここで「効果のないフラグを再起動先/サンドボックスの子プロセスへ渡すこと」を
  // やめるだけである。
  if ('bun' in process.versions) {
    return [];
  }

  const totalMemoryMB = os.totalmem() / (1024 * 1024);
  const heapStats = v8.getHeapStatistics();
  const currentMaxOldSpaceSizeMb = Math.floor(
    heapStats.heap_size_limit / 1024 / 1024,
  );

  // Set target to 50% of total memory
  // 目標値を物理メモリー総量の 50% にする
  const targetMaxOldSpaceSizeInMB = Math.floor(totalMemoryMB * 0.5);
  if (isDebugMode) {
    writeStderrLine(
      `Current heap size ${currentMaxOldSpaceSizeMb.toFixed(2)} MB`,
    );
  }

  if (process.env['QWEN_CODE_NO_RELAUNCH']) {
    return [];
  }

  if (targetMaxOldSpaceSizeInMB > currentMaxOldSpaceSizeMb) {
    if (isDebugMode) {
      writeStderrLine(
        `Need to relaunch with more memory: ${targetMaxOldSpaceSizeInMB.toFixed(2)} MB`,
      );
    }
    return [`--max-old-space-size=${targetMaxOldSpaceSizeInMB}`];
  }

  return [];
}

import { loadSandboxConfig } from './config/sandboxConfig.js';
import { modsWanted } from './services/display-translation-mod.js';
import {
  handleUncaughtException,
  isExpectedPtyRaceError,
} from './utils/uncaught-exception-handler.js';

// 【補足】現在登録中の未捕捉例外ハンドラー。再登録時に古いものを外すためモジュールスコープで保持する。
let uncaughtExceptionHandler: ((error: unknown) => void) | undefined;

// 【補足】Config（セッション ID やモニター登録簿を持つ）が出来た後に、詳細版の未捕捉例外ハンドラーを登録する。
// 処理: PTY の想定内レースエラーは無視 → デバッグログへ同期書き込み → 代替画面（alternate screen）から
// 抜けて stderr にエラー表示 → 生き残りうるモニター子プロセスを停止 → process.exit(1)。
// 主に main() の中で Config 生成後に呼ばれる。
export function setupUncaughtExceptionHandler(config: Config) {
  // runCliEntryPoint() registered the basic handleUncaughtException at startup,
  // before the session ID existed. Replace it now: two listeners conflict — the
  // first calls process.exit(1) so the second never runs — and the basic one
  // lacks the debug-log write and the alternate-screen handling below. Also drop
  // any handler a previous call installed so exactly one listener is ever active.
  //
  // 日本語
  // runCliEntryPoint() は起動時、セッション ID が存在する前に基本版の handleUncaughtException を登録した。
  // ここでそれを置き換える: リスナーが 2 つあると衝突する（先のものが process.exit(1) を呼ぶので
  // 後のものは実行されない）うえ、基本版には下にあるデバッグログ書き込みと代替画面の処理がない。
  // また、以前の呼び出しで登録したハンドラーも外し、常にリスナーがちょうど 1 つだけ有効になるようにする。
  process.removeListener('uncaughtException', handleUncaughtException);
  if (uncaughtExceptionHandler) {
    process.removeListener('uncaughtException', uncaughtExceptionHandler);
  }
  uncaughtExceptionHandler = (rawError) => {
    if (isExpectedPtyRaceError(rawError)) {
      return;
    }
    const error =
      rawError instanceof Error ? rawError : new Error(String(rawError));
    const timestamp = new Date().toISOString();
    const line = `${timestamp} [ERROR] [STARTUP] [UNCAUGHT_EXCEPTION] ${error.message}\n${error.stack ?? ''}\n`;
    // debugLogger.error() uses async fs.appendFile — the write would be
    // abandoned by the process.exit() below. Write synchronously instead.
    // debugLogger.error() は非同期の fs.appendFile を使うので、下の process.exit() で
    // 書き込みが放棄されてしまう。代わりに同期的に書き込む。
    let logged = false;
    let logPath: string | undefined;
    try {
      logPath = Storage.getDebugLogPath(config.getSessionId());
      fs.mkdirSync(path.dirname(logPath), { recursive: true });
      fs.appendFileSync(logPath, line, 'utf8');
      logged = true;
    } catch {
      // Best-effort: if the debug dir doesn't exist yet or the disk is
      // full, the stderr output below is the fallback record.
      // ベストエフォート: デバッグ用ディレクトリがまだ無い、またはディスクが満杯の場合は、
      // 下の stderr 出力が代わりの記録になる。
    }
    // In VP / alternate-screen mode, stderr is written to the alternate
    // buffer which is discarded on teardown. Leave the alternate screen
    // *before* writing the error so the user actually sees it. Guard on
    // isTTY: with stdout redirected to a file the escapes would corrupt it.
    //
    // 日本語
    // VP / 代替画面（alternate screen）モードでは、stderr は終了時に破棄される代替バッファーへ
    // 書かれる。ユーザーが実際にエラーを見られるよう、エラーを書く「前に」代替画面から抜ける。
    // isTTY で判定するのは、stdout がファイルにリダイレクトされているとエスケープシーケンスが
    // ファイルを汚すため。
    if (process.stdout.isTTY) {
      try {
        process.stdout.write('\x1b[?1049l'); // leave alternate screen （代替画面から抜ける）
        process.stdout.write('\x1b[?25h'); // show cursor （カーソルを表示）
      } catch {
        // stdout may be broken; the debug log above is the primary record.
        // stdout が壊れている可能性がある。上のデバッグログが主たる記録になる。
      }
    }
    writeStderrLineSafe(
      `\nFatal: uncaught exception${logged ? ' (logged to debug file)' : ''}\n${sanitizeTerminalText(error.stack ?? error.message)}`,
    );
    // Monitors are spawned `detached` (their own process group) so the tool
    // can group-kill them; a side effect is that they outlive this process
    // unless something kills them first. Reap whatever is still running on
    // the registry of the Config this handler was installed with — each ACP
    // session builds its own Config with its own MonitorRegistry, and those
    // per-session registries are not covered here (a daemon-wide reap needs
    // process-wide registry tracking; deliberately follow-up work). The
    // crashed session can never consume their terminal events, and the
    // in-memory registry gives a resumed session no way to reattach. The
    // SIGKILL escalation timer in the abort path cannot survive the exit
    // below, so children ignoring SIGTERM may still leak — best-effort, and
    // a crash handler must never throw. (On Windows the taskkill spawn is
    // fire-and-forget for the same reason.)
    // Snapshot the running count before abortAll: the abort path settles and
    // prunes entries, and this summary — written synchronously, since
    // debugLogger is async and abandoned by the exit below — is the only
    // record distinguishing "the reap skipped it" from "signalled but the
    // child ignored SIGTERM".
    //
    // 日本語
    // モニター（バックグラウンド監視プロセス）は、ツールがプロセスグループごと kill できるよう
    // `detached`（独自のプロセスグループ）で起動される。その副作用として、誰かが先に kill しない限り
    // このプロセスより長生きする。そこで、このハンドラーを登録したときの Config の登録簿上で
    // まだ動いているものを刈り取る。各 ACP セッションは独自の MonitorRegistry を持つ独自の Config を
    // 作るため、それらセッション別の登録簿はここでは対象外（daemon 全体で刈り取るにはプロセス全体の
    // 登録簿追跡が必要で、意図的に後続作業としている）。クラッシュしたセッションはそれらの終了イベントを
    // 受け取れず、メモリー上の登録簿では再開したセッションが再接続する手段もない。abort 経路にある
    // SIGKILL へのエスカレーション用タイマーは下の exit を越えて生き残れないので、SIGTERM を無視する
    // 子プロセスは依然リークし得る — ベストエフォートであり、クラッシュハンドラーは決して例外を投げてはならない
    // （Windows での taskkill 起動も同じ理由で投げっぱなし（fire-and-forget）である）。
    // abortAll の前に実行中の数をスナップショットしておく: abort 経路はエントリーを確定・削除するため。
    // また、この要約（debugLogger は非同期で下の exit により放棄されるので同期で書く）は、
    // 「刈り取りがスキップした」のか「シグナルは送ったが子が SIGTERM を無視した」のかを区別する唯一の記録になる。
    const monitorRegistry = config.getMonitorRegistry();
    const reapCount = monitorRegistry.getRunning().length;
    try {
      monitorRegistry.abortAll({ notify: false });
      try {
        if (logPath) {
          fs.appendFileSync(
            logPath,
            `${new Date().toISOString()} [ERROR] [STARTUP] [MONITOR_REAP] reaped=${reapCount}\n`,
            'utf8',
          );
        }
      } catch {
        // Nothing safe left to do.
        // 安全にできることはもう何もない。
      }
    } catch (reapError) {
      // A failed reap means monitors still leak — the one distinguishing
      // fact this path can produce. The crash lines above were written
      // before the reap ran, so record the failure separately.
      // 刈り取りの失敗はモニターがまだリークしていることを意味する — この経路が出せる唯一の
      // 区別可能な事実である。上のクラッシュ行は刈り取り実行前に書かれているので、失敗は別途記録する。
      try {
        if (logPath) {
          const detail =
            reapError instanceof Error ? reapError.stack : String(reapError);
          fs.appendFileSync(
            logPath,
            `${new Date().toISOString()} [ERROR] [STARTUP] [MONITOR_REAP_FAILED] ${detail ?? ''}\n`,
            'utf8',
          );
        }
      } catch {
        // Nothing safe left to do.
        // 安全にできることはもう何もない。
      }
    }
    process.exit(1);
  };
  process.on('uncaughtException', uncaughtExceptionHandler);
}

// 【補足】未処理の Promise 拒否（unhandledRejection、await/catch されなかった reject）を捕まえる。
// プロセスは終了させず、デバッグログと UI のエラーログへ流し、初回だけデバッグコンソールを開く
// （appEvents は UI 側が購読するイベントバス）。
export function setupUnhandledRejectionHandler() {
  let unhandledRejectionOccurred = false;
  process.on('unhandledRejection', (reason, _promise) => {
    const errorMessage = `=========================================
This is an unexpected error. Please file a bug report using the /bug tool.
CRITICAL: Unhandled Promise Rejection!
=========================================
Reason: ${reason}${
      reason instanceof Error && reason.stack
        ? `
Stack trace:
${reason.stack}`
        : ''
    }`;
    debugLogger.error(errorMessage);
    appEvents.emit(AppEvent.LogError, errorMessage);
    if (!unhandledRejectionOccurred) {
      unhandledRejectionOccurred = true;
      appEvents.emit(AppEvent.OpenDebugConsole);
    }
  });
}

// 【補足】シグナル終了時の終了コード。Unix の慣例「128 + シグナル番号」（SIGINT=2→130, SIGHUP=1→129,
// SIGTERM=15→143）に従う。
function getSignalExitCode(signal: NodeJS.Signals): number {
  if (signal === 'SIGINT') return 130;
  if (signal === 'SIGHUP') return 129;
  return 143;
}

// A real SIGINT only reaches the process-level handler while raw mode is
// off (in raw mode Ctrl+C arrives as input and goes through the UI's
// double-press guard). Terminals that toggle raw mode around subprocesses
// (e.g. the PyCharm terminal) deliver real SIGINTs, so mirror the UI's
// press-twice-to-exit window here instead of exiting on the first signal.
//
// 日本語
// 本物の SIGINT がプロセスレベルのハンドラーに届くのは raw モードがオフのときだけ
// （raw モードでは Ctrl+C は入力として届き、UI の二度押しガードを通る）。サブプロセスの前後で
// raw モードを切り替える端末（例: PyCharm のターミナル）では本物の SIGINT が届くので、
// 最初のシグナルで終了せず、ここでも UI の「2 回押したら終了」の時間枠を真似る。
const SIGINT_EXIT_CONFIRM_WINDOW_MS = 1000;

// `when-exit` (pulled in via `atomically`) re-raises the signal from its own
// once-handler after running its callbacks, so one physical Ctrl+C surfaces
// as two SIGINT events microseconds apart. Repeats inside this gap are the
// same press, not a confirmation; a human double-press is far slower.
//
// 日本語
// `when-exit`（`atomically` 経由で入る依存）はコールバック実行後に自身の 1 回限りのハンドラーから
// シグナルを再送出するので、物理的な Ctrl+C 1 回が数マイクロ秒差の 2 つの SIGINT イベントとして現れる。
// この間隔内の繰り返しは同じ押下であって確認（2 回目の押下）ではない。人間の二度押しはずっと遅い。
const SIGINT_RERAISE_IGNORE_MS = 50;

// 【補足】対話モード用のシグナルハンドラー（SIGINT/SIGTERM/SIGHUP 等）を登録し、登録解除関数を返す。
// wasRaw は起動時の stdin の raw モード状態で、終了時に端末をその状態へ戻すために使う。
// 終了時は runExitCleanup()（registerCleanup で登録された後始末）を実行してから、シグナルに応じた
// 終了コードで抜ける。SIGINT は 1 秒以内の 2 回目でのみ終了する（上の定数参照）。
function installInteractiveSignalHandlers(wasRaw: boolean): () => void {
  let cleanupStarted = false;
  let lastSigintAt = 0;

  // The exit cleanup chain removes the named handlers below. Without a
  // stand-in listener, a stray Ctrl+C during cleanup would fall back to
  // Node's default SIGINT handling and kill the process before the
  // terminal is restored (see #6776). Registered when cleanup begins;
  // the process exits at the end of cleanup regardless.
  //
  // 日本語
  // 終了時のクリーンアップ処理は下の名前付きハンドラーを外す。代わりのリスナーが無いと、
  // クリーンアップ中の偶発的な Ctrl+C が Node 既定の SIGINT 処理に落ち、端末が復元される前に
  // プロセスが kill されてしまう（#6776 参照）。クリーンアップ開始時に登録される。
  // いずれにせよプロセスはクリーンアップの最後に終了する。
  const swallowSignalDuringCleanup = () => {};

  // 【補足】終了処理の開始。端末の raw モードを元に戻し、二重実行を防ぎつつクリーンアップ後に exit する。
  const beginExit = (signal: NodeJS.Signals) => {
    if (process.stdin.isTTY) {
      process.stdin.setRawMode(wasRaw);
    }

    if (cleanupStarted) {
      return;
    }
    cleanupStarted = true;
    process.on('SIGINT', swallowSignalDuringCleanup);

    void runExitCleanup()
      .catch((error) => {
        debugLogger.error(`Error during ${signal} cleanup:`, error);
      })
      .finally(() => {
        process.exit(getSignalExitCode(signal));
      });
  };

  const handleSigterm = () => {
    beginExit('SIGTERM');
  };
  const handleSighup = () => {
    beginExit('SIGHUP');
  };
  // 【補足】SIGINT の判定: 前回から 50ms 以内 → 再送出された同一押下なので無視 /
  // 1 秒以内 → 二度押しとみなして終了 / それ以外 → 時刻を記録して「もう一度押すと終了」と表示。
  const handleSigint = () => {
    if (cleanupStarted) {
      return;
    }
    const now = Date.now();
    const sincePrevious = now - lastSigintAt;
    if (sincePrevious <= SIGINT_RERAISE_IGNORE_MS) {
      return;
    }
    if (sincePrevious <= SIGINT_EXIT_CONFIRM_WINDOW_MS) {
      beginExit('SIGINT');
      return;
    }
    lastSigintAt = now;
    writeStderrLine('Press Ctrl+C again to exit.');
  };

  process.on('SIGTERM', handleSigterm);
  process.on('SIGINT', handleSigint);
  process.on('SIGHUP', handleSighup);

  return () => {
    process.removeListener('SIGTERM', handleSigterm);
    process.removeListener('SIGINT', handleSigint);
    process.removeListener('SIGHUP', handleSighup);
  };
}

// 【補足】persistRunUsageOnExit（終了時に使用量を保存する関数）を再エクスポートする。
// 【推測】既存の呼び出し元/テストが llm.js から import できるよう互換のために残している。
export { persistRunUsageOnExit };

// 【補足】CLI のメイン処理。cli.ts から呼ばれる。非常に長い関数なので、各段落の先頭に【補足】で
// 段階を示す。profileCheckpoint / markAcpStartup は起動時間計測（プロファイラー）用の目印で、
// 環境変数で有効化されたときだけ記録される。
export async function main() {
  profileCheckpoint('main_entry');
  // First thing, before any child can be spawned: an inherited messaging
  // address/token names the ANCESTOR's inbox, and handing that pair on
  // would let this session's hooks inject into the wrong session. Modes
  // that never bind an inbox — feature off, headless `-p`, a registration
  // that never completes — reach no other scrub, so it happens here for
  // all of them. A session that does bind one re-exports its own pair.
  //
  // 日本語
  // 子プロセスを起動し得る前に最初に行う: 継承したメッセージング用アドレス/トークンは「祖先」の
  // 受信箱を指しており、その組を引き渡すとこのセッションの hook が誤ったセッションへ注入できてしまう。
  // 受信箱を一度もバインドしないモード（機能オフ、ヘッドレス `-p`、登録が完了しない場合）は
  // 他の消去処理に到達しないので、それら全部のためにここで消す。受信箱をバインドするセッションは
  // 自分自身の組を改めてエクスポートする。
  clearInheritedPeerMessagingEnv();
  exitWhenSupervisorExits();
  const acpStartupProfilerEnabled = isAcpStartupProfilerEnabled();
  // Bridge core-package startup events (Config.initialize, MCP discovery,
  // LlmClient.setTools) into the cli's startup profiler. Gated on
  // `isStartupProfilerEnabled()` so that when QWEN_CODE_PROFILE_STARTUP is
  // unset (the common case) every core-side `recordStartupEvent()` call
  // sees a null sink and short-circuits at the first comparison, instead
  // of going through this arrow wrapper and the profiler's own enabled
  // check.
  //
  // 日本語
  // core パッケージ側の起動イベント（Config.initialize、MCP の探索、LlmClient.setTools）を CLI の
  // 起動プロファイラーへ橋渡しする。`isStartupProfilerEnabled()` で条件付けしているので、
  // QWEN_CODE_PROFILE_STARTUP が未設定（通常のケース）のときは、core 側の `recordStartupEvent()`
  // 呼び出しはいずれも null のシンクを見て最初の比較で即座に戻り、このアロー関数ラッパーや
  // プロファイラー自身の有効判定を経由せずに済む。
  const startupProfilerEnabled = isStartupProfilerEnabled();
  if (startupProfilerEnabled || acpStartupProfilerEnabled) {
    setStartupEventSink((name, attrs) => {
      if (startupProfilerEnabled) recordStartupEvent(name, attrs);
      if (acpStartupProfilerEnabled) recordAcpConfigStartupEvent(name);
    });
  }
  setupUnhandledRejectionHandler();
  initializeWarningHandler();

  // 【補足】ここから数行は「親プロセス（qwen serve の daemon 等）から子へだけ渡される非公開の環境変数」を
  // 読み取って即座に process.env から削除する処理。ローカル変数にだけ保持することで、後から読み込む
  // .env や設定、hook・MCP サーバー・ツールの子プロセスへ漏れたり、偽装されたりするのを防ぐ
  // （ケーパビリティ＝権限の証明となるトークンの扱い）。
  const privateAcpParentCapability = process.env[PRIVATE_ACP_CAPABILITY_ENV];
  delete process.env[PRIVATE_ACP_CAPABILITY_ENV];
  // Captured beside the private parent capability so a Conversations
  // provenance marker can never be introduced or withdrawn later by settings
  // or environment files; acceptance below additionally requires ACP mode and
  // the capability.
  //
  // 日本語
  // 非公開の親ケーパビリティと同じタイミングで取得することで、Conversations の出自（provenance）
  // マーカーが後から設定ファイルや環境ファイルによって追加・取り消しされることが決してないようにする。
  // 下で受け入れる際には、さらに ACP モードとケーパビリティの存在も必要とする。
  const conversationsRuntimeMarkerSeen =
    process.env[PRIVATE_CONVERSATIONS_RUNTIME_ENV] ===
    PRIVATE_CONVERSATIONS_RUNTIME_ENABLE;
  delete process.env[PRIVATE_CONVERSATIONS_RUNTIME_ENV];
  const privateExternalToolGuard =
    process.env[PRIVATE_EXTERNAL_TOOL_GUARD_ENV] ===
    EXTERNAL_TOOL_GUARD_REQUIRED_VALUE
      ? EXTERNAL_TOOL_GUARD_REQUIRED_VALUE
      : undefined;
  delete process.env[PRIVATE_EXTERNAL_TOOL_GUARD_ENV];
  const privateExternalToolGuardProvider =
    process.env[PRIVATE_EXTERNAL_TOOL_GUARD_PROVIDER_ENV] ===
    EXTERNAL_TOOL_GUARD_PROVIDER_ATTACHED_VALUE
      ? EXTERNAL_TOOL_GUARD_PROVIDER_ATTACHED_VALUE
      : undefined;
  delete process.env[PRIVATE_EXTERNAL_TOOL_GUARD_PROVIDER_ENV];

  if (process.argv.includes('--bare')) {
    process.env[QWEN_CODE_SIMPLE_ENV_VAR] = '1';
  }

  // Run before yargs parses subcommands — handlers like `channel status`/`stop`
  // call `process.exit` before `loadSettings()` would otherwise bootstrap.
  // yargs がサブコマンドをパースする前に実行する — `channel status`/`stop` のようなハンドラーは、
  // 本来なら `loadSettings()` が初期化を行うより前に `process.exit` を呼んでしまうため。
  preResolveHomeEnvOverrides();

  markAcpStartup('argsParseStart');
  let argv = await parseArguments();
  // The full yargs `serve` handler captures and deletes this credential while
  // parsing the subcommand. Other CLI/ACP paths do not use it, so scrub any
  // ambient value immediately after argument parsing and before Config,
  // hooks, MCP servers, or tools can initialize.
  // 完全版の yargs `serve` ハンドラーは、サブコマンドのパース中にこの資格情報を取得して削除する。
  // 他の CLI/ACP 経路はこれを使わないので、環境に残っている値を引数パース直後、Config・hook・
  // MCP サーバー・ツールが初期化される前に直ちに消去する。
  delete process.env[EXTERNAL_TOOL_GUARD_TOKEN_ENV];
  markAcpStartup('argsParseEnd');
  profileCheckpoint('after_parse_arguments');
  const isAcpMode = argv.acp || argv.experimentalAcp;
  // The daemon checked this launch environment for collisions before spawning.
  // Child settings and provider reloads can independently reload workspace .env.
  // daemon は子プロセスを起動する前に、この起動環境に衝突がないか確認済みである。
  // 子の設定やプロバイダーの再読み込みは、ワークスペースの .env を独立に再読み込みし得る。
  // 【補足】そのため daemon 配下の ACP 子プロセスでは、起動時点のメモリーベースディレクトリを
  // ここで固定して保持し、Config 生成後に config.bindProjectMemoryToWorkspace() で束縛する
  // （後で .env 再読み込みによりパスが変わっても影響を受けないように）。
  const daemonProjectMemoryBase =
    isAcpMode &&
    privateAcpParentCapability !== undefined &&
    process.env[QWEN_CODE_SERVE_ENV] === '1'
      ? getMemoryBaseDir()
      : undefined;
  const conversationsRuntimeProvenance =
    isAcpMode &&
    privateAcpParentCapability !== undefined &&
    conversationsRuntimeMarkerSeen;
  // Only the daemon that spawns a Managed host can drive its sessions, and
  // the Conversations runtime is never paired. A repeated option arrives as
  // an array, which is refused too.
  // Managed ホストを起動した daemon だけがそのセッションを操作でき、Conversations ランタイムとは
  // 決して組み合わせない。オプションが繰り返し指定されると配列として届くが、それも拒否する。
  if (
    argv.acpExecutionEngine !== undefined &&
    (argv.acpExecutionEngine !== 'managed' ||
      !isAcpMode ||
      privateAcpParentCapability === undefined ||
      conversationsRuntimeProvenance)
  ) {
    throw new Error(
      '--acp-execution-engine is reserved for hosts spawned by qwen serve.',
    );
  }
  // 【補足】再起動（relaunch）やサンドボックスの子プロセスへだけ、受け取った非公開の値を明示的に
  // 引き継ぐための環境変数オブジェクト。条件付きスプレッド `...(cond ? {...} : {})` で該当する
  // キーだけを含める。ACP モードかつ親ケーパビリティがある場合以外は undefined。
  const privateAcpChildEnv =
    isAcpMode && privateAcpParentCapability !== undefined
      ? {
          [PRIVATE_ACP_CAPABILITY_ENV]: privateAcpParentCapability,
          ...(conversationsRuntimeProvenance
            ? {
                [PRIVATE_CONVERSATIONS_RUNTIME_ENV]:
                  PRIVATE_CONVERSATIONS_RUNTIME_ENABLE,
              }
            : {}),
          ...(privateExternalToolGuard
            ? {
                [PRIVATE_EXTERNAL_TOOL_GUARD_ENV]: privateExternalToolGuard,
                ...(privateExternalToolGuardProvider
                  ? {
                      [PRIVATE_EXTERNAL_TOOL_GUARD_PROVIDER_ENV]:
                        privateExternalToolGuardProvider,
                    }
                  : {}),
              }
            : {}),
        }
      : undefined;

  // 【補足】VS Code 拡張（packages/vscode-ide-companion の acpConnection.ts 等）は、Electron 本体を Node として
  // 動かすため ELECTRON_RUN_AS_NODE=1 と QWEN_CODE_SCRUB_ELECTRON_RUN_AS_NODE=1（消去依頼マーカー）を付けて
  // ACP モードで起動する。マーカーがあれば ELECTRON_RUN_AS_NODE をここで消し、hook・ツール等の子プロセスへ
  // 継承させない（Electron 系の子が誤って Node として動くのを防ぐ【推測】）。再起動先の子には
  // utils/relaunch.ts がマーカーを見て付け直す。もう再起動しない（NO_RELAUNCH / SANDBOX 内）ならマーカー自体も消す。
  if (
    (argv.acp || argv.experimentalAcp) &&
    process.env['QWEN_CODE_SCRUB_ELECTRON_RUN_AS_NODE'] === '1'
  ) {
    delete process.env['ELECTRON_RUN_AS_NODE'];
    if (process.env['QWEN_CODE_NO_RELAUNCH'] || process.env['SANDBOX']) {
      delete process.env['QWEN_CODE_SCRUB_ELECTRON_RUN_AS_NODE'];
    }
  }

  if (isBareMode(argv.bare)) {
    process.env[QWEN_CODE_SIMPLE_ENV_VAR] = '1';
  }

  // Load user settings — bare mode uses minimal config, normal mode loads full.
  // ユーザー設定を読み込む — bare モードは最小限の設定、通常モードは完全な設定を読み込む。
  markAcpStartup('settingsLoadStart');
  const settings = isBareMode(argv.bare)
    ? createMinimalSettings()
    : loadSettings();
  markAcpStartup('settingsLoadEnd');
  const executionSandboxSettings = validateExecutionSandboxSelection(
    settings.merged,
    argv,
  );
  if (
    executionSandboxSettings &&
    (argv.acp ||
      argv.experimentalAcp ||
      argv.worktree !== undefined ||
      argv.experimentalLsp ||
      argv.mcpConfig ||
      argv.extensions?.length)
  ) {
    throw new Error(
      'tools.executionSandbox does not yet support ACP, worktree management, LSP, MCP or extensions.',
    );
  }
  // A user-level .env or settings reload may have reintroduced the marker;
  // the accepted value already lives in immutable local state.
  // ユーザーレベルの .env や設定の再読み込みでマーカーが再び入り込んだかもしれない。
  // 受け入れた値は既に不変のローカル状態に保持してある。
  delete process.env[PRIVATE_CONVERSATIONS_RUNTIME_ENV];

  // Propagate corruption state to child process via env vars so
  // relaunchAppInChildProcess() doesn't lose the marker.
  // relaunchAppInChildProcess() でマーカーが失われないよう、破損状態を環境変数で子プロセスへ伝える。
  if (settings.corruptedPath) {
    process.env[ENV_CORRUPTED_PATH] = settings.corruptedPath;
    process.env[ENV_WAS_RECOVERED] = settings.wasRecovered ? '1' : '0';
  }
  if (!executionSandboxSettings) await cleanupCheckpoints();
  // Performance checkpoint
  // パフォーマンス計測用のチェックポイント
  profileCheckpoint('after_load_settings');

  // Emit settings warnings early so the parent process surfaces them
  // before relaunchAppInChildProcess() exits (the child has empty
  // migrationWarnings because the parent already renamed the file).
  // 親プロセスが relaunchAppInChildProcess() で終了する前に表示されるよう、設定の警告を早めに出す
  // （親が既にファイルをリネーム済みなので、子の migrationWarnings は空になる）。
  const settingsWarnings = getSettingsWarnings(settings);
  for (const warning of settingsWarnings) {
    writeStderrLine(warning);
  }
  // Corruption notification no longer goes through migrationWarnings —
  // check corruptedPath directly to keep stderr visible in relaunch.
  // 破損の通知はもう migrationWarnings を経由しない — 再起動時も stderr に見えるよう、
  // corruptedPath を直接確認する。
  if (settings.corruptedPath) {
    writeStderrLine(
      'Warning: Workspace settings had invalid JSON. ' +
        'A copy of the corrupted file has been saved at: ' +
        settings.corruptedPath,
    );
  }

  // 【補足】`--list-extensions` は拡張機能一覧を表示して即終了する早期リターン経路。
  if (argv.listExtensions) {
    await initializeI18n(
      resolveLanguageSetting(settings.merged.general?.language as string),
    );
    const { handleList: handleListExtensions } = await import(
      './commands/extensions/list.js'
    );
    await handleListExtensions();
    process.exit(0);
  }

  // Check for invalid input combinations early to prevent crashes
  // クラッシュを防ぐため、不正な入力の組み合わせを早めに検査する
  if (argv.promptInteractive && !process.stdin.isTTY) {
    writeStderrLine(
      'Error: The --prompt-interactive flag cannot be used when input is piped from stdin.',
    );
    process.exit(1);
  }

  const isDebugMode = cliConfig.isDebugMode(argv);

  dns.setDefaultResultOrder(
    validateDnsResolutionOrder(settings.merged.advanced?.dnsResolutionOrder),
  );

  const { themeManager, AUTO_THEME_NAME } = await import(
    './ui/themes/theme-manager.js'
  );
  // Load custom themes from settings
  // 設定からカスタムテーマを読み込む
  themeManager.loadCustomThemes(settings.merged.ui?.customThemes);

  const configuredTheme = settings.merged.ui?.theme;
  if (configuredTheme && configuredTheme !== AUTO_THEME_NAME) {
    if (!themeManager.setActiveTheme(configuredTheme)) {
      // If the theme is not found during initial load, log a warning and continue.
      // The useThemeCommand hook in AppContainer.tsx will handle opening the dialog.
      // 初回読み込み時にテーマが見つからなければ、警告を出して続行する。
      // ダイアログを開く処理は AppContainer.tsx の useThemeCommand フックが担う。
      writeStderrLine(`Warning: Theme "${configuredTheme}" not found.`);
    }
  } else if (
    process.stdout.isTTY &&
    // A TTY-attached run can still be non-interactive by output format
    // (config.ts Priority 2: json/stream-json together with a query or
    // prompt, unless `-i` forces interactive per Priority 1). Such a run
    // renders no theme colors either, so it must not pay for the probe.
    // TTY に接続された実行でも、出力形式によっては非対話になり得る（config.ts の優先度 2:
    // json/stream-json とクエリ/プロンプトの組み合わせ。ただし優先度 1 で `-i` が対話を強制する場合を除く）。
    // そうした実行はテーマ色も描画しないので、判定（probe）のコストを払うべきではない。
    !(
      !argv.promptInteractive &&
      (argv.outputFormat === 'json' || argv.outputFormat === 'stream-json') &&
      !!(argv.query || argv.prompt)
    )
  ) {
    // 'auto' or unset: resolve a synchronous baseline (COLORFGBG + macOS)
    // so non-interactive runs and any pre-render UI (e.g. the --resume
    // session picker) already have a sensible theme. The interactive
    // startup block refines this with an OSC 11 probe later on, which is
    // intentionally deferred to run inside the early-capture window so
    // terminal response bytes cannot leak into the TUI input.
    // Piped output (headless automation, `--output-format json`) renders no
    // theme colors, so it keeps the default theme instead of blocking the
    // event loop on the macOS `defaults read` probe.
    //
    // 日本語
    // 'auto' または未設定: 同期的な基準テーマ（COLORFGBG 環境変数 + macOS の設定）を決めておき、
    // 非対話実行や描画前の UI（例: --resume のセッション選択画面）でも妥当なテーマになるようにする。
    // 対話起動のブロックは後で OSC 11 問い合わせ（端末の背景色取得）でこれを精緻化する。その問い合わせは、
    // 端末の応答バイトが TUI の入力へ漏れないよう、意図的に「早期キャプチャ期間」内で実行するよう後回しにしている。
    // パイプ出力（ヘッドレス自動化、`--output-format json`）はテーマ色を描画しないので、macOS の
    // `defaults read` 問い合わせでイベントループをブロックせず既定テーマのままにする。
    themeManager.setActiveTheme(AUTO_THEME_NAME);
  }

  // hop into sandbox if we are outside and sandboxing is enabled
  // サンドボックスの外にいて、サンドボックスが有効ならサンドボックス内へ移る
  // 【補足】SANDBOX 環境変数はサンドボックス内で実行中であることの目印。このブロックは次のいずれか:
  //   (1) サンドボックス設定あり → start_sandbox() でコンテナ等の中で CLI を起動し、終了を待って exit
  //   (2) 追加フラグも再読込の必要もない → superviseInProcess() でこのプロセスのまま続行
  //       （自動更新後の再起動は execve でその場で置き換える）
  //   (3) それ以外 → relaunchAppInChildProcess() で子プロセスとして再起動（監督プロセスとして待つ、
  //       または単発プロンプトなら replaceProcess でプロセスを置き換える）
  // (2) 以外では、このプロセスの後続処理は実行されず子側で main() が最初からやり直される。
  if (!process.env['SANDBOX']) {
    const memoryArgs = settings.merged.advanced?.autoConfigureMemory
      ? getNodeMemoryArgs(isDebugMode)
      : [];
    const updateProjectRoot = process.cwd();
    // 【補足】子プロセス（またはサンドボックス）が「更新して再起動して」を意味する UPDATE_RELAUNCH_EXIT_CODE で
    // 終わったとき、または終了時の更新が要求されたまま正常終了したときに utils/relaunch.ts から呼ばれる。
    // updateBeforeRelaunch() で更新を行い、更新後に再起動すべきなら UPDATE_COMPLETE_EXIT_CODE、不要なら 0 を
    // 終了コードとして返す。
    const onUpdateRelaunch = async (relaunchOnFailure: boolean) => {
      await initializeI18n(
        resolveLanguageSetting(settings.merged.general?.language as string),
      );
      const { updateBeforeRelaunch } = await import('./ui/update-relaunch.js');
      const shouldRelaunch = await updateBeforeRelaunch(
        settings,
        updateProjectRoot,
        relaunchOnFailure,
      );
      return shouldRelaunch ? UPDATE_COMPLETE_EXIT_CODE : 0;
    };
    const sandboxConfig = await loadSandboxConfig(settings.merged, argv);
    // 【補足】npm 経由でインストールされた CLI を Bun ランタイムで再起動するかどうかの判定【推測】。
    // 対話/プロトコルモード・サンドボックス有無によって決まり、該当すれば interpreter と childEnv を返す。
    const npmBunHandoff = selectNpmBunHandoff({
      interactive:
        isInteractiveInvocation(argv) && Boolean(process.stdout.isTTY),
      protocolMode: Boolean(
        isAcpMode ||
          argv.inputFormat === InputFormat.STREAM_JSON ||
          (argv.inputFile ?? settings.merged.dualOutput?.inputFile) ||
          argv.jsonFd !== undefined,
      ),
      sandbox: Boolean(sandboxConfig),
    });
    const customSandboxImage =
      argv.sandboxImage ??
      process.env['QWEN_SANDBOX_IMAGE'] ??
      settings.merged.tools?.sandboxImage;
    // Only the container backends run an image with its own in-process updater;
    // `sandbox-exec` confines this process in place, so neither the
    // image handoff nor the host-update relaunch marker applies to them.
    // Narrowed to the config (not a boolean) so `.image` stays type-safe below.
    //
    // 日本語
    // 独自のプロセス内アップデーターを持つイメージを実行するのはコンテナ系バックエンドだけである。
    // `sandbox-exec`（macOS の Seatbelt）はこのプロセスをその場で制限するので、イメージの引き継ぎも
    // ホスト更新の再起動マーカーも適用されない。下で `.image` を型安全に使えるよう、boolean ではなく
    // 設定オブジェクトそのものに絞り込んでいる。
    const containerSandbox =
      sandboxConfig?.command === 'docker' || sandboxConfig?.command === 'podman'
        ? sandboxConfig
        : undefined;
    if (containerSandbox?.image && customSandboxImage) {
      // Images built before this handoff protocol must be rebuilt; they cannot
      // be made to skip their in-process updater from the host.
      // この引き継ぎプロトコル以前にビルドされたイメージは再ビルドが必要。ホスト側から
      // それらのプロセス内アップデーターをスキップさせることはできない。
      process.env[CUSTOM_SANDBOX_IMAGE_ENV_VAR] = containerSandbox.image;
    } else if (containerSandbox) {
      const hostInstallationInfo = getInstallationInfo(updateProjectRoot, true);
      process.env[HOST_UPDATE_RELAUNCH_ENV_VAR] = String(
        Boolean(
          hostInstallationInfo.updateCommand ||
            (hostInstallationInfo.isStandalone &&
              hostInstallationInfo.standaloneDir),
        ),
      );
    }
    // We intentionally omit the list of extensions here because extensions
    // should not impact auth or setting up the sandbox.
    // TODO(jacobr): refactor loadCliConfig so there is a minimal version
    // that only initializes enough config to enable refreshAuth or find
    // another way to decouple refreshAuth from requiring a config.
    //
    // 日本語
    // 拡張機能は認証やサンドボックスの準備に影響すべきでないので、ここでは意図的に拡張機能の一覧を省く。
    // TODO(jacobr): loadCliConfig をリファクタリングし、refreshAuth を可能にするだけの最小限の
    // 設定を初期化する版を作るか、refreshAuth が Config を必要としないよう切り離す別の方法を見つける。

    if (sandboxConfig) {
      const partialConfig = await loadCliConfig(
        settings.merged,
        argv,
        undefined,
        [],
        // Pass separated hooks for proper source attribution
        // 出所（どの設定スコープ由来か）を正しく示せるよう、分離済みの hook 設定を渡す
        getSeparatedHookSettings(settings),
        buildDisabledSkillNamesProvider(settings),
        undefined,
        undefined,
        undefined,
        {
          lspDisabled: true,
          // 【補足】daemon（親ケーパビリティあり）配下でない場合のみ、ローカルのワークフロー祖先
          // 信頼判定プロバイダーを渡す。
          ...(privateAcpParentCapability === undefined
            ? {
                workflowAncestorTrustProvider:
                  createLocalWorkflowAncestorTrustProvider(
                    getOperatorTrustSettings(settings),
                  ),
              }
            : {}),
        },
        buildEnabledSkillNamesProvider(settings),
      );

      if (!settings.merged.security?.auth?.useExternal) {
        // Validate authentication here because the sandbox will interfere with the Oauth2 web redirect.
        // サンドボックスは OAuth2 の Web リダイレクトを妨げるので、ここ（サンドボックスに入る前）で認証を検証する。
        try {
          const authType = partialConfig.getModelsConfig().getCurrentAuthType();
          // Fresh users may not have selected/persisted an authType yet.
          // In that case, defer auth prompting/selection to the main interactive flow.
          // 新規ユーザーはまだ認証方式を選択・保存していない可能性がある。
          // その場合、認証の入力要求・選択は通常の対話フローに任せる。
          if (authType) {
            const err = validateAuthMethod(authType, partialConfig);
            if (err) {
              throw new Error(err);
            }

            await partialConfig.refreshAuth(authType);
          }
        } catch (err) {
          writeStderrLine(`Error authenticating: ${err}`);
          process.exit(1);
        }
      }
      // For stream-json and ACP modes, don't read stdin here — stdin carries
      // protocol data (not a user prompt) and should be forwarded to the sandbox
      // intact via stdio: 'inherit'.
      // stream-json モードと ACP モードでは、ここで stdin を読まない — stdin は（ユーザーのプロンプトではなく）
      // プロトコルのデータを運んでおり、stdio: 'inherit' でそのままサンドボックスへ渡すべきだから。
      const inputFormat = argv.inputFormat as string | undefined;
      const isAcpMode = argv.acp || argv.experimentalAcp;
      let stdinData = '';
      if (!process.stdin.isTTY && inputFormat !== 'stream-json' && !isAcpMode) {
        stdinData = await readStdin();
      }

      // This function is a copy of the one from sandbox.ts
      // It is moved here to decouple sandbox.ts from the CLI's argument structure.
      // この関数は sandbox.ts にあったもののコピー。
      // sandbox.ts を CLI の引数構造から切り離すためにここへ移した。
      // 【補足】パイプで受け取った stdin の内容を、サンドボックス内 CLI へ `--prompt` 引数として渡す
      // （stdin はこのホスト側プロセスが既に読み切っており、サンドボックス内 CLI からは読めないため）。
      const injectStdinIntoArgs = (
        args: string[],
        stdinData?: string,
      ): string[] => {
        const finalArgs = [...args];
        if (stdinData) {
          const promptIndex = finalArgs.findIndex(
            (arg) => arg === '--prompt' || arg === '-p',
          );
          if (promptIndex > -1 && finalArgs.length > promptIndex + 1) {
            // If there's a prompt argument, prepend stdin to it
            // プロンプト引数があれば、その前に stdin の内容を付け足す
            finalArgs[promptIndex + 1] =
              `${stdinData}\n\n${finalArgs[promptIndex + 1]}`;
          } else {
            // If there's no prompt argument, add stdin as the prompt
            // プロンプト引数がなければ、stdin の内容をプロンプトとして追加する
            finalArgs.push('--prompt', stdinData);
          }
        }
        return finalArgs;
      };

      // 【補足】ホスト側で決めたセッション ID をサンドボックス内 CLI にも使わせるため
      // `--sandbox-session-id` を追加する。ユーザーがセッション指定（--session-id / --continue /
      // --resume）をしている場合は何もしない。`--` 以降は CLI 引数ではないので、その前に挿入する。
      const injectSandboxSessionIdIntoArgs = (
        args: string[],
        sessionId: string,
      ): string[] => {
        const separatorIndex = args.indexOf('--');
        const cliArgs =
          separatorIndex < 0 ? args : args.slice(0, separatorIndex);
        const hasArg = (names: string[]) =>
          cliArgs.some((arg) =>
            names.some((name) => arg === name || arg.startsWith(`${name}=`)),
          );
        if (
          hasArg(['--session-id', '--sandbox-session-id']) ||
          hasArg(['--continue', '-c']) ||
          hasArg(['--resume', '-r'])
        ) {
          return args;
        }

        const sessionArgs = ['--sandbox-session-id', sessionId];
        if (separatorIndex < 0) {
          return [...args, ...sessionArgs];
        }

        return [...cliArgs, ...sessionArgs, ...args.slice(separatorIndex)];
      };

      const sessionId = partialConfig.getSessionId();
      const sandboxArgs = sessionId
        ? injectSandboxSessionIdIntoArgs(
            injectStdinIntoArgs(process.argv, stdinData),
            sessionId,
          )
        : injectStdinIntoArgs(process.argv, stdinData);

      // The seatbelt spawn merges `{ ...process.env, ...childEnv }`, so the
      // marker must not be sitting in process.env at the handoff: auth
      // validation above re-runs the environment load, and the accepted
      // provenance travels in `privateAcpChildEnv`, which is spread last.
      // Seatbelt での起動は `{ ...process.env, ...childEnv }` をマージするので、引き継ぎ時点で
      // マーカーが process.env に残っていてはならない: 上の認証検証は環境の読み込みを再実行するし、
      // 受け入れた出自は最後にスプレッドされる `privateAcpChildEnv` で運ばれる。
      delete process.env[PRIVATE_CONVERSATIONS_RUNTIME_ENV];

      // The container mounts only the user settings dir and builds its env
      // passthrough from `process.env`, so a System-scope opt-out would never
      // reach the sandboxed CLI and it would fetch models.dev.
      // コンテナはユーザー設定ディレクトリしかマウントせず、環境変数の受け渡しも `process.env` から
      // 組み立てる。そのため System スコープでのオプトアウトはサンドボックス内 CLI に届かず、
      // models.dev（モデルカタログ）を取得してしまう。【補足】そこで環境変数で明示的にオフを伝える。
      if (
        settings.merged.model?.catalogRefresh === false ||
        resolveUsageStatisticsEnabled(
          settings.merged.privacy?.usageStatisticsEnabled,
        ) === false
      ) {
        process.env[MODEL_CATALOG_REFRESH_ENV] = 'off';
      }

      await relaunchOnExitCode(
        () =>
          start_sandbox(
            sandboxConfig,
            memoryArgs,
            partialConfig,
            sandboxArgs,
            privateAcpChildEnv,
          ),
        {
          onUpdateRelaunch,
        },
      );
      process.exit(0);
    } else if (
      !npmBunHandoff &&
      memoryArgs.length === 0 &&
      !hasLoadedEnvironmentValues() &&
      !isAcpMode &&
      argv.inputFormat !== InputFormat.STREAM_JSON &&
      !(argv.inputFile ?? settings.merged.dualOutput?.inputFile) &&
      argv.jsonFd === undefined &&
      typeof process.execve === 'function' &&
      !['win32', 'os400'].includes(process.platform)
    ) {
      // Nothing to add to this process's flags, and no env-file values that
      // already-loaded modules missed, so a relaunch would only load the whole
      // CLI a second time. Restarts re-exec in place instead.
      // このプロセスのフラグに追加するものはなく、読み込み済みモジュールが取りこぼした env ファイルの値も
      // ないので、再起動しても CLI 全体をもう一度読み込むだけになる。代わりに再起動はその場で再 exec する。
      superviseInProcess(onUpdateRelaunch);
    } else {
      // Interactive and streaming modes keep a supervisor for in-session
      // restarts. A one-shot prompt can replace this already-loaded process.
      // 対話モードとストリーミングモードは、セッション中の再起動のために監督プロセスを残す。
      // 単発のプロンプトは、この読み込み済みプロセスを置き換えてよい。
      await relaunchAppInChildProcess(memoryArgs, [], {
        interpreter: npmBunHandoff?.interpreter,
        afterSpawn: clearCorruptionEnvVars,
        childEnv: {
          ...privateAcpChildEnv,
          ...getRelaunchEnvProvenance(),
          ...npmBunHandoff?.childEnv,
        },
        environmentChangedSinceBoot: hasLoadedEnvironmentValues(),
        onUpdateRelaunch,
        replaceProcess:
          !isAcpMode &&
          argv.inputFormat !== InputFormat.STREAM_JSON &&
          !argv.promptInteractive &&
          !(argv.inputFile ?? settings.merged.dualOutput?.inputFile) &&
          argv.jsonFd === undefined &&
          Boolean(argv.prompt),
      });
    }
  }

  if (isAcpMode && process.env[QWEN_CODE_SERVE_ENV] === '1') {
    // A daemon-spawned ACP child hosts sessions for arbitrary workspaces.
    // Loader vars from the daemon's launch environment were only needed to
    // boot this process (e.g. the dev harness tsx loader); left in
    // process.env they propagate into every session subprocess — shell
    // tool, MCP servers, hooks — and hijack module resolution across
    // workspace boundaries. The gate is the daemon stamp: direct ACP
    // integrations (editor companions) spawn the same --acp command line
    // but host the user's own session, where an exported
    // NODE_OPTIONS=--max-old-space-size is expected to reach tool
    // subprocesses. Placement is after the relaunch/sandbox handoff: those
    // respawn this process with process.env and still need the loader to
    // boot, and the respawned child re-runs this scrub itself. Only the
    // final process (no relaunch) reaches here.
    //
    // 日本語
    // daemon が起動した ACP 子プロセスは、任意のワークスペースのセッションをホストする。daemon の起動環境に
    // あったローダー用変数（例: 開発用ハーネスの tsx ローダー）はこのプロセスの起動にだけ必要だった。
    // process.env に残すと、すべてのセッションのサブプロセス（シェルツール、MCP サーバー、hook）へ伝播し、
    // ワークスペース境界を越えてモジュール解決を乗っ取ってしまう。判定条件は daemon の目印である:
    // 直接の ACP 連携（エディターのコンパニオン）も同じ --acp コマンドラインで起動するが、ユーザー自身の
    // セッションをホストしており、そこではエクスポートされた NODE_OPTIONS=--max-old-space-size が
    // ツールのサブプロセスに届くことが期待される。配置は再起動/サンドボックスの引き継ぎの後: それらは
    // process.env のままこのプロセスを再起動し、起動にはまだローダーが必要で、再起動された子は自分で
    // この消去を再実行する。ここに到達するのは最終プロセス（再起動しない）だけである。
    scrubAndReportInheritedLoaderEnv(
      process.env,
      'qwen',
      'ACP child',
      processBootLoaderEnv,
    );
  }

  // When --worktree is going to chdir us into a worktree below, resolve
  // any relative-path argv fields to absolute paths now — BEFORE the
  // chdir. Otherwise downstream `fs.existsSync('./mcp.json')` calls in
  // `loadCliConfig` re-resolve against the worktree dir, where the file
  // doesn't exist. Only touches values that look like paths (mcpConfig
  // also accepts inline JSON — skip those).
  //
  // The list of fields below is hand-maintained. If you add a new
  // CLI flag that takes a relative path, register it here too,
  // otherwise --worktree silently breaks for that flag.
  //
  // 日本語
  // 下で --worktree によりワークツリーへ chdir する場合、argv の相対パス項目を今（chdir の「前」に）
  // 絶対パスへ解決しておく。さもないと `loadCliConfig` 内の後続の `fs.existsSync('./mcp.json')` 呼び出しが
  // ワークツリーのディレクトリ基準で再解決され、そこにはファイルが存在しない。パスらしく見える値だけを
  // 扱う（mcpConfig はインライン JSON も受け付けるので、それはスキップする）。
  //
  // 下の項目リストは手作業で保守している。相対パスを受け取る CLI フラグを新しく追加したら
  // ここにも登録すること。さもないとそのフラグで --worktree が黙って壊れる。
  if (argv.worktree !== undefined) {
    const launchCwdForPaths = process.cwd();
    const looksLikeInlineJson = (v: string): boolean => {
      const t = v.trim();
      return t.startsWith('{') || t.startsWith('[');
    };
    const resolveIfPath = (v: string | undefined): string | undefined => {
      if (typeof v !== 'string' || v.length === 0) return v;
      if (looksLikeInlineJson(v)) return v;
      return path.resolve(launchCwdForPaths, v);
    };
    argv.mcpConfig = resolveIfPath(argv.mcpConfig);
    argv.openaiLoggingDir = resolveIfPath(argv.openaiLoggingDir);
    argv.jsonFile = resolveIfPath(argv.jsonFile);
    argv.inputFile = resolveIfPath(argv.inputFile);
    argv.telemetryOutfile = resolveIfPath(argv.telemetryOutfile);
    if (Array.isArray(argv.includeDirectories)) {
      argv.includeDirectories = argv.includeDirectories.map((d) =>
        typeof d === 'string' && d.length > 0
          ? path.resolve(launchCwdForPaths, d)
          : d,
      );
    }
    // `--json-schema` accepts either an inline schema or `@<path>`. The
    // `@`-prefixed form is read from disk inside `resolveJsonSchemaArg`
    // (`packages/cli/src/config/config.ts`), AFTER chdir, so a relative
    // value would resolve against the worktree — fix the prefix path
    // here.
    // `--json-schema` はインラインのスキーマか `@<パス>` のどちらかを受け付ける。`@` 付きの形式は
    // `resolveJsonSchemaArg`（`packages/cli/src/config/config.ts`）内で chdir の「後」にディスクから
    // 読まれるので、相対値だとワークツリー基準で解決されてしまう — ここで接頭辞の後ろのパスを直す。
    if (typeof argv.jsonSchema === 'string') {
      const trimmedSchema = argv.jsonSchema.trim();
      if (trimmedSchema.startsWith('@')) {
        const rel = trimmedSchema.slice(1);
        if (rel.length > 0 && !path.isAbsolute(rel)) {
          argv.jsonSchema = '@' + path.resolve(launchCwdForPaths, rel);
        }
      }
    }
  }

  // Phase D-1: process --worktree before the resume picker so the picker
  // (which uses process.cwd() to scope its session search) finds sessions
  // saved inside the target worktree. Creates the worktree directory on
  // disk and chdirs into it; on failure we emit to stderr and exit before
  // any expensive initialization runs.
  //
  // ACP mode is exempt: the ACP host (Zed, etc.) supplies its own per-session
  // cwd, and the startup-level chdir would not propagate. Reject the
  // combination with a clear error rather than silently dropping --worktree.
  //
  // 日本語
  // フェーズ D-1: --resume のセッション選択画面より前に --worktree を処理する。そうすれば選択画面
  // （セッション検索の範囲を process.cwd() で決める）が対象ワークツリー内に保存されたセッションを見つけられる。
  // ワークツリーのディレクトリをディスク上に作り、そこへ chdir する。失敗時は stderr に出力し、
  // 重い初期化が走る前に終了する。
  //
  // ACP モードは対象外: ACP ホスト（Zed 等）はセッションごとに独自の cwd を与えるので、起動時点の chdir は
  // 伝わらない。--worktree を黙って捨てるのではなく、明確なエラーでこの組み合わせを拒否する。
  // 【補足】startupWorktreeMemoryOwner は chdir する「前」の cwd とメモリーベースディレクトリを記録しておき、
  // 後で config.bindProjectMemoryToWorktree() に渡し、ワークツリー内でも元プロジェクトのメモリーを使えるようにする。
  let startupWorktreeContext: StartupWorktreeContext | null = null;
  const startupWorktreeMemoryOwner =
    argv.worktree === undefined
      ? undefined
      : {
          cwd: process.cwd(),
          memoryBaseDir: Storage.runWithRuntimeBaseDir(
            settings.merged.advanced?.runtimeOutputDir,
            process.cwd(),
            () => getMemoryBaseDir(),
          ),
        };
  if (argv.worktree !== undefined && (argv.acp || argv.experimentalAcp)) {
    writeStderrLine(
      '--worktree cannot be combined with --acp / --experimental-acp. ' +
        'Pass the worktree path as the cwd of the ACP loadSession / newSession ' +
        'request instead.',
    );
    process.exit(1);
  }
  {
    const startupRes = await setupStartupWorktree(argv.worktree, {
      symlinkDirectories: settings.merged.worktree?.symlinkDirectories,
      worktreeRoot: settings.merged.worktree?.root,
    });
    if (startupRes !== null) {
      if (!startupRes.ok) {
        writeStderrLine(startupRes.error);
        process.exit(1);
      }
      startupWorktreeContext = startupRes.context;
    }
  }

  // Handle --resume without a session ID, or with a custom title, by showing
  // the session picker. Set the runtime output dir early so the picker can find
  // sessions stored under a custom runtimeOutputDir (setRuntimeBaseDir is
  // idempotent and will be called again inside loadCliConfig).
  //
  // 日本語
  // セッション ID なし、またはカスタムタイトル付きの --resume は、セッション選択画面を表示して処理する。
  // カスタムの runtimeOutputDir 配下に保存されたセッションも選択画面が見つけられるよう、ランタイム出力
  // ディレクトリを早めに設定する（setRuntimeBaseDir は冪等で、loadCliConfig 内でも再度呼ばれる）。
  // 【補足】分岐: 引数なし → 選択画面 / UUID でない → タイトル検索（1 件ならそれ、複数なら選択画面、
  // 0 件ならエラー終了）/ UUID → そのまま loadCliConfig へ。選択画面でキャンセルされたら正常終了する。
  if (argv.resume !== undefined) {
    Storage.setRuntimeBaseDir(
      settings.merged.advanced?.runtimeOutputDir,
      process.cwd(),
    );

    let resolvedSessionId: string | undefined;

    if (argv.resume === '') {
      // No argument — show picker
      // 引数なし — 選択画面を表示する
      const { showResumeSessionPicker } = await import(
        './ui/components/StandaloneSessionPicker.js'
      );
      resolvedSessionId = await showResumeSessionPicker(
        process.cwd(),
        undefined,
        settings.merged.worktree?.root,
      );
    } else if (!cliConfig.isValidSessionId(argv.resume)) {
      // Non-UUID argument — treat as custom title search
      // UUID でない引数 — カスタムタイトルでの検索として扱う
      const sessionService = new SessionService(process.cwd(), {
        worktreeRoot: settings.merged.worktree?.root,
      });
      const matches = await sessionService.findSessionsByTitle(argv.resume);
      if (matches.length === 1) {
        resolvedSessionId = matches[0].sessionId;
      } else if (matches.length > 1) {
        // Multiple matches — show picker to let user choose
        // 複数一致 — 選択画面を表示してユーザーに選ばせる
        writeStderrLine(
          `Multiple sessions found with title "${argv.resume}". Please select one:`,
        );
        const { showResumeSessionPicker } = await import(
          './ui/components/StandaloneSessionPicker.js'
        );
        resolvedSessionId = await showResumeSessionPicker(
          process.cwd(),
          matches,
          settings.merged.worktree?.root,
        );
      }
      // matches.length === 0 → resolvedSessionId stays undefined, handled below
      // 一致 0 件 → resolvedSessionId は undefined のままで、下で処理される
    }

    if (resolvedSessionId !== undefined) {
      argv = { ...argv, resume: resolvedSessionId };
    } else if (argv.resume === '' || !cliConfig.isValidSessionId(argv.resume)) {
      // User cancelled the picker or no sessions found for the title
      // ユーザーが選択画面をキャンセルした、またはタイトルに一致するセッションがなかった
      if (argv.resume !== '') {
        writeStderrLine(`No saved session found with title "${argv.resume}".`);
        process.exit(1);
      } else {
        process.exit(0);
      }
    }
    // else: argv.resume is already a valid UUID, pass through to loadCliConfig
    // それ以外: argv.resume は既に有効な UUID なので、そのまま loadCliConfig へ渡す
  }

  // We are now past the logic handling potentially launching a child process
  // to run Qwen Code. It is now safe to perform expensive initialization that
  // may have side effects.
  // ここで、Qwen Code を実行する子プロセスを起動するかもしれない処理は過ぎた。
  // 副作用を伴い得る重い初期化を行っても安全になった。
  profileCheckpoint('after_sandbox_check');

  // Initialize output language file before config loads to ensure it's included in context
  // コンテキストに確実に含まれるよう、Config を読み込む前に出力言語ファイルを初期化する
  // 【補足】LLM の応答言語を指定するファイルを用意する処理（initializeLlmOutputLanguage）。
  if (!isBareMode(argv.bare)) {
    initializeLlmOutputLanguage(settings.merged.general?.outputLanguage);
  }

  // 【補足】ここからのブロック `{ ... }` が本体の初期化。ブロックスコープで config 等の変数寿命を区切っている。
  {
    // Start settings file watcher (skip in bare mode)
    // 設定ファイルの監視を開始する（bare モードではスキップ）
    const settingsWatcher = isBareMode(argv.bare)
      ? undefined
      : new SettingsWatcher(settings);
    settingsWatcher?.startWatching();

    markAcpStartup('configConstructionStart');
    // 【補足】本番用の Config を構築する。ACP モードではチャット記録を無効化（各 ACP セッションが
    // 独自に記録するため【推測】）。daemon 配下でない場合のみ、ワークフロー祖先の信頼判定プロバイダーと
    // （さらに ACP でも bare でもなければ）モデルの好み設定を渡す。最後の引数は YOLO（全自動承認）モード解除時にプロジェクト hook の
    // 承認状態を再確認するためのコールバック。
    const config = await loadCliConfig(
      settings.merged,
      argv.acp || argv.experimentalAcp
        ? { ...argv, chatRecording: false }
        : argv,
      process.cwd(),
      argv.extensions,
      // Pass separated hooks for proper source attribution
      // 出所（どの設定スコープ由来か）を正しく示せるよう、分離済みの hook 設定を渡す
      getSeparatedHookSettings(settings),
      buildDisabledSkillNamesProvider(settings),
      undefined,
      settingsWatcher,
      undefined,
      privateAcpParentCapability === undefined
        ? {
            ...(!isAcpMode && !isBareMode(argv.bare)
              ? { modelPreferences: settings.merged.model?.preferences ?? {} }
              : {}),
            workflowAncestorTrustProvider:
              createLocalWorkflowAncestorTrustProvider(
                getOperatorTrustSettings(settings),
              ),
          }
        : undefined,
      buildEnabledSkillNamesProvider(settings),
      // Close over the live LoadedSettings: the YOLO-exit re-gate must see
      // blocks a `/hooks` reload replaced, not the startup snapshot.
      // 生きている LoadedSettings をクロージャーで捕捉する: YOLO 終了時の再ゲート判定は、起動時の
      // スナップショットではなく、`/hooks` の再読み込みで置き換わったブロックを見なければならない。
      () => getProjectHooksForApproval(settings),
    );
    markAcpStartup('configConstructionEnd');
    profileCheckpoint('after_load_cli_config');
    if (daemonProjectMemoryBase !== undefined) {
      config.bindProjectMemoryToWorkspace(daemonProjectMemoryBase);
    }
    if (startupWorktreeContext && startupWorktreeMemoryOwner) {
      config.bindProjectMemoryToWorktree(
        process.cwd(),
        startupWorktreeMemoryOwner,
      );
    }

    // The interactive UI segments text through Intl.Segmenter; on an ICU-less
    // Node the first segmentation segfaults the process (#11747). Probe here,
    // where interactivity is known, so headless and ACP runs (which never
    // segment) are untouched by the gate.
    // 対話 UI は Intl.Segmenter でテキストを分割するが、ICU（国際化ライブラリ）を持たない Node では
    // 最初の分割でプロセスがセグメンテーション違反を起こす（#11747）。対話かどうかが分かるここで検査し、
    // 分割を一切行わないヘッドレス実行や ACP 実行はこのゲートの影響を受けないようにする。
    if (config.isInteractive() && !config.getExperimentalZedIntegration()) {
      const { assertFullIcuAvailable } = await import('./startup/icu-check.js');
      assertFullIcuAvailable();
    }

    // 【補足】非対話/ACP 実行では OpenAI ログの定期整理（ハウスキーピング）を止める後始末を登録する【推測】。
    const nonInteractiveHousekeeping =
      !config.isInteractive() || config.getExperimentalZedIntegration()
        ? await import('./services/housekeeping/scheduler.js')
        : undefined;
    if (nonInteractiveHousekeeping) {
      registerCleanup(() =>
        nonInteractiveHousekeeping.stopNonInteractiveOpenAILogHousekeeping(),
      );
    }

    // Subscribe the running Config to settings changes so MCP servers
    // reconnect / disconnect / restart without a session restart (#3696,
    // sub-task 3). Skipped in bare mode (no watcher).
    // 実行中の Config を設定変更に購読させ、セッションを再起動せずに MCP サーバーの再接続/切断/再起動を
    // 行えるようにする（#3696、サブタスク 3）。bare モードでは（監視が無いので）スキップする。
    // 【補足】registerCleanup には購読解除関数を渡し、終了時に必ずリスナーを外す。
    if (settingsWatcher && !config.getShellExecutionSandbox?.()) {
      registerCleanup(
        settingsWatcher.addChangeListener(() => {
          config.setWorkflowKeywordTriggerEnabled(
            settings.merged.ui?.disableWorkflowKeywordTrigger !== true,
          );
        }),
      );
      const disposeMcpHotReload = registerMcpHotReload(
        settingsWatcher,
        settings,
        config,
        config.getTopTierMcpServers(),
      );
      registerCleanup(disposeMcpHotReload);

      // Same plumbing for modelProviders edits (#10568): reload the model
      // registry in place so `/model` picks up new providers without a
      // session restart.
      // modelProviders の編集にも同じ仕組みを使う（#10568）: モデル登録簿をその場で再読み込みし、
      // セッションを再起動せずに `/model` が新しいプロバイダーを認識できるようにする。
      const disposeModelProvidersHotReload = registerModelProvidersHotReload(
        settingsWatcher,
        settings,
        config,
      );
      registerCleanup(disposeModelProvidersHotReload);
    }

    registerLspHotReload(config, registerCleanup);

    // 【補足】拡張機能ディレクトリの変更監視。ACP・bare・セーフモード・シェル実行サンドボックス時は無効。
    // 拡張機能が再読み込みされたら（ExtensionsReloaded イベント）監視対象を張り直す。
    const extensionRefreshState = new ExtensionRefreshState();
    const extensionFileWatcher =
      isAcpMode ||
      isBareMode(argv.bare) ||
      config.isSafeMode() ||
      config.getShellExecutionSandbox?.()
        ? undefined
        : new ExtensionFileWatcher(config, undefined, extensionRefreshState);
    extensionFileWatcher?.startWatching();
    if (extensionFileWatcher) {
      const restartExtensionWatcher = () =>
        extensionFileWatcher.restartWatching();
      extensionRefreshState.on(
        AppEvent.ExtensionsReloaded,
        restartExtensionWatcher,
      );
      registerCleanup(() => {
        extensionRefreshState.off(
          AppEvent.ExtensionsReloaded,
          restartExtensionWatcher,
        );
        extensionFileWatcher.stopWatching();
      });
    }

    // Phase D-1: persist the WorktreeSession sidecar so Phase C's restore
    // machinery on a subsequent `--resume` picks the worktree back up, and
    // capture any override of a previously-resumed session's worktree so
    // we can emit a one-shot notice on the model's first prompt.
    //
    // The notice is set BEFORE the persist attempt and AGAIN inside the
    // try block (so the override addendum can be appended on success).
    // A persist failure must NOT silently drop the notice — the cwd is
    // already switched, and the model needs to know which worktree it's
    // operating in regardless of whether the sidecar landed.
    //
    // 日本語
    // フェーズ D-1: WorktreeSession のサイドカー（付随ファイル）を永続化し、後の `--resume` でフェーズ C の
    // 復元機構がワークツリーを再び拾えるようにする。また、以前再開したセッションのワークツリーを上書きした
    // 場合はそれを捕捉し、モデルの最初のプロンプトで 1 回限りの通知を出せるようにする。
    //
    // 通知は永続化を試みる「前」に設定し、try ブロック内で「再度」設定する（成功時に上書きの追記を
    // 付けられるように）。永続化に失敗しても通知を黙って落としてはならない — cwd は既に切り替わっており、
    // サイドカーが保存できたかどうかに関係なく、モデルは自分がどのワークツリーで作業しているかを知る必要がある。
    if (startupWorktreeContext) {
      config.setPendingStartupWorktreeNotice(
        buildStartupWorktreeNotice(startupWorktreeContext),
      );
      try {
        const startupWorktreePersist = await persistStartupWorktreeSidecar(
          config,
          startupWorktreeContext,
        );
        if (startupWorktreePersist.overrodeResumedWorktree) {
          writeStderrLine(
            `--worktree overrode the resumed session's previous worktree ` +
              `"${startupWorktreePersist.overriddenSlug ?? '(unknown)'}". ` +
              `That worktree directory was left intact on disk.`,
          );
        }
        // Refresh the notice with the override addendum (if any). When
        // there is no override this is a no-op text-wise; on override it
        // gives the model the "you overrode <previous-slug>" hint. TUI
        // and headless consume this via Config.consumePendingStartupWorktreeNotice();
        // ACP is excluded above (`--worktree` × `--acp` is mutually
        // exclusive — see the mutex check earlier in this function).
        //
        // 日本語
        // 上書きの追記（あれば）を付けて通知を更新する。上書きがなければ文面上は何も変わらず、上書き時は
        // モデルに「<以前のスラッグ> を上書きした」というヒントを与える。TUI とヘッドレスは
        // Config.consumePendingStartupWorktreeNotice() でこれを消費する。ACP は上で除外済み
        // （`--worktree` と `--acp` は相互排他 — この関数の前の方にある排他チェックを参照）。
        config.setPendingStartupWorktreeNotice(
          buildStartupWorktreeNotice(
            startupWorktreeContext,
            startupWorktreePersist,
          ),
        );
      } catch (error) {
        // 【補足】ワークツリーの所有権衝突（別セッションが使用中等）だけは致命的として再送出し、
        // それ以外の永続化失敗は警告ログのみで続行する。
        if (error instanceof WorktreeOwnershipConflictError) throw error;
        debugLogger.warn(
          `--worktree sidecar persist failed (non-fatal, notice preserved): ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    // Persist session usage for cross-session reports (must run before
    // config.shutdown() which clears telemetry state). In ACP mode each hosted
    // session persists its own live delta on teardown in QwenAgent; running
    // the process-wide exit writer here would append a duplicate record under
    // the bootstrap config's session id.
    //
    // 日本語
    // セッション横断レポート用にセッションの使用量を永続化する（テレメトリー状態を消去する
    // config.shutdown() より前に実行しなければならない）。ACP モードでは各ホスト対象セッションが
    // QwenAgent の終了処理で自身の差分を永続化するので、ここでプロセス全体の終了時書き込みを走らせると
    // 起動用 Config のセッション ID で重複レコードが追記されてしまう。
    if (!isAcpMode) {
      registerCleanup(() => persistRunUsageOnExit(config));
    }

    // 【補足】{ first: true } で、他の後始末より先に実行環境（シェル実行サンドボックス等）を停止する。
    registerCleanup(() => config.shutdownExecutionEnvironments(), {
      first: true,
    });

    // Register cleanup for MCP clients as early as possible
    // This ensures MCP server subprocesses are properly terminated on exit
    // MCP クライアントの後始末をできるだけ早く登録する。
    // これにより、終了時に MCP サーバーのサブプロセスが確実に終了する。
    registerCleanup(() => config.shutdown());

    // Install the uncaughtException handler once the session ID is known.
    // Before this point VP mode is not active, so Node's default stderr
    // output is visible and sufficient.
    // セッション ID が判明したので uncaughtException ハンドラーを登録する。これより前は VP モードが
    // 有効でないので、Node 既定の stderr 出力が見えており、それで十分である。
    setupUncaughtExceptionHandler(config);

    startEarlyStartupPrefetches(config);

    // 【補足】対話モードの端末準備: raw モード（キー入力を 1 文字ずつ即時に受け取るモード）に切り替え、
    // UI 描画前に打たれたキー入力を取りこぼさないよう早期キャプチャを開始し、Kitty キーボードプロトコルの
    // 検出とテーマ自動判定を並行で開始する（Promise を保持し、描画直前に await する）。
    const wasRaw = process.stdin.isRaw;
    let kittyProtocolDetectionComplete: Promise<boolean> | undefined;
    let themeAutoDetectionComplete: Promise<void> | undefined;
    if (config.isInteractive()) {
      registerCleanup(installInteractiveSignalHandlers(wasRaw));
    }
    if (config.isInteractive() && !wasRaw && process.stdin.isTTY) {
      const { startEarlyInputCapture, stopAndGetCapturedInput } = await import(
        './utils/earlyInputCapture.js'
      );
      const { detectAndEnableKittyProtocol } = await import(
        './ui/utils/kittyProtocolDetector.js'
      );
      // Set this as early as possible to avoid spurious characters from
      // input showing up in the output.
      // 入力した文字が余計に出力に表示されないよう、できるだけ早くこれを設定する。
      process.stdin.setRawMode(true);

      // Startup optimization: start early input capture
      // 起動の最適化: 早期の入力キャプチャを開始する
      startEarlyInputCapture();
      // Ensure the stdin listener is removed on any exit path (error, signal, etc.)
      // どの終了経路（エラー、シグナル等）でも stdin のリスナーが確実に外れるようにする
      registerCleanup(() => stopAndGetCapturedInput());

      // Detect and enable Kitty keyboard protocol once at startup.
      // 起動時に一度だけ Kitty キーボードプロトコルを検出して有効化する。
      kittyProtocolDetectionComplete = detectAndEnableKittyProtocol();

      // Auto-detect theme (OSC 11 + COLORFGBG + macOS) when the user has
      // opted into 'auto' or has not configured a theme at all. Kicked off
      // here without awaiting so the OSC 11 timeout overlaps with the
      // heavier startup work below (initializeApp, warnings) instead of
      // blocking the critical path. The synchronous baseline picked above
      // keeps the active theme valid in the meantime; this probe only
      // refines it. Running inside the early-capture window is deliberate:
      // the filter in startEarlyInputCapture absorbs the OSC 11 response
      // bytes so they cannot leak into the TUI input, even though our
      // probe attaches its own listener to parse the RGB value.
      //
      // 日本語
      // ユーザーが 'auto' を選んだか、テーマをまったく設定していない場合にテーマを自動判定する
      // （OSC 11 + COLORFGBG + macOS）。ここでは await せずに開始し、OSC 11 のタイムアウトが重要経路を
      // ブロックせず、下のより重い起動処理（initializeApp、警告）と重なるようにする。その間は上で選んだ
      // 同期的な基準テーマが有効なテーマを保ち、この問い合わせはそれを精緻化するだけである。早期キャプチャ
      // 期間内で実行するのは意図的: 問い合わせ側も RGB 値を解析するため独自のリスナーを付けるが、
      // startEarlyInputCapture のフィルターが OSC 11 の応答バイトを吸収するので、TUI 入力へ漏れない。
      if (!configuredTheme || configuredTheme === AUTO_THEME_NAME) {
        themeAutoDetectionComplete = themeManager
          .resolveAutoThemeAsync()
          .catch((err) => {
            debugLogger.warn('Async theme auto-detection failed:', err);
          });
      }
    }

    if (config.isInteractive()) {
      const { setMaxSizedBoxDebugging } = await import(
        './ui/components/shared/MaxSizedBox.js'
      );
      setMaxSizedBoxDebugging(isDebugMode);
    }

    // Check input format early to determine initialization flow
    // In TTY mode, ignore stream-json input format to prevent process from hanging
    // 初期化の流れを決めるため、入力形式を早めに確認する。
    // TTY モードでは、プロセスが（来ない JSON 入力を待って）固まるのを防ぐため stream-json 入力形式を無視する。
    // 【補足】`typeof config.getInputFormat === 'function'` はテスト用モック等でメソッドが無い場合への備え【推測】。
    const inputFormat = process.stdin.isTTY
      ? InputFormat.TEXT
      : typeof config.getInputFormat === 'function'
        ? config.getInputFormat()
        : InputFormat.TEXT;

    // For stream-json mode, defer config.initialize() until after the initialize control request
    // For other modes, initialize normally
    // stream-json モードでは、initialize 制御リクエストを受け取るまで config.initialize() を遅らせる。
    // それ以外のモードでは通常どおり初期化する。
    // 【補足】initializeApp() は認証・テーマ・IDE 接続など UI/実行前の初期化を担う。
    //   deferIdeConnection: 対話モードで初回入力がない場合は IDE 接続を後回しにして起動を速くする
    //   allowSubscriptionStartupFallback: モデル/認証方式を CLI 引数で明示していない場合に限り、
    //     サブスクリプション系の認証で起動時のフォールバックを許可する【推測】
    const { initializeApp } = await import('./core/initializer.js');
    let input = config.getQuestion();
    const hasRemoteInput = Boolean(config.getInputFile?.());
    const deferIdeConnection =
      config.isInteractive() &&
      !config.getExperimentalZedIntegration() &&
      !input &&
      !hasRemoteInput;
    const allowSubscriptionStartupFallback =
      !config.getExperimentalZedIntegration() &&
      argv.model === undefined &&
      argv.authType === undefined;
    markAcpStartup('appInitializationStart');
    const initializationResult = await initializeApp(config, settings, {
      deferIdeConnection,
      allowSubscriptionStartupFallback,
      allowUnlistedSubscriptionModel:
        deferIdeConnection && allowSubscriptionStartupFallback,
    });
    markAcpStartup('appInitializationEnd');
    profileCheckpoint('after_initialize_app');

    // 【補足】分岐 1: ACP モード（--acp / --experimental-acp。getExperimentalZedIntegration() が true）。
    // stdin/stdout で ACP（Agent Client Protocol、エディターとエージェント間の JSON-RPC）を話す
    // エージェントとして runAcpAgent() を実行し、終わったら後始末して終了する。前半で取得した
    // 非公開ケーパビリティ・外部ツールガードの値は、daemon 配下の場合のみここで渡される。
    if (config.getExperimentalZedIntegration()) {
      markAcpStartup('acpImportStart');
      const { runAcpAgent } = await import('./acp-integration/acpAgent.js');
      markAcpStartup('acpImportEnd');
      // A Managed host runs its sessions' tools in Runtime workers.
      // Managed ホストは、セッションのツールを Runtime ワーカー内で実行する。
      const managedRuntimeEnvironment =
        argv.acpExecutionEngine === 'managed'
          ? (await import('./serve/managed-runtime-session-worker.js'))
              .createManagedRuntimeEnvironment
          : undefined;
      try {
        await runAcpAgent(config, settings, argv, {
          privateParentCapability: isAcpMode
            ? privateAcpParentCapability
            : undefined,
          conversationsRuntimeProvenance,
          executionEngine: argv.acpExecutionEngine,
          managedRuntimeEnvironment,
          externalToolGuardRequired:
            isAcpMode &&
            privateAcpParentCapability !== undefined &&
            privateExternalToolGuard === EXTERNAL_TOOL_GUARD_REQUIRED_VALUE,
          externalToolGuardProviderAttached:
            isAcpMode &&
            privateAcpParentCapability !== undefined &&
            privateExternalToolGuardProvider ===
              EXTERNAL_TOOL_GUARD_PROVIDER_ATTACHED_VALUE,
        });
      } finally {
        // Clean up child processes even when ACP setup or shutdown fails.
        // ACP の準備や終了処理が失敗した場合でも、子プロセスを後始末する。
        prepareFileWatchersForProcessExit();
        await runExitCleanup();
      }
      process.exit(0);
    }

    // 【補足】起動時の警告を集める（セーフモード通知、環境/ユーザー警告、設定警告、Config の警告、
    // 廃止された Qwen OAuth 無料枠の案内）。`[...new Set([...])]` で重複を除いた配列にしている。
    const startupWarnings = [
      ...new Set([
        ...(config.isSafeMode()
          ? [
              '⚠ SAFE MODE — all customizations disabled (hooks, extensions, skills, MCP servers, QWEN.md). Restart without --safe-mode to resume normal operation.',
            ]
          : []),
        ...(await getStartupWarnings()),
        ...(await getUserStartupWarnings({
          workspaceRoot: process.cwd(),
          useRipgrep: settings.merged.tools?.useRipgrep ?? true,
          useBuiltinRipgrep: settings.merged.tools?.useBuiltinRipgrep ?? true,
        })),
        ...getSettingsWarnings(settings),
        ...config.getWarnings(),
        ...(config.getModelsConfig().getCurrentAuthType() ===
        AuthType.QWEN_OAUTH
          ? [
              'Qwen OAuth free tier was discontinued on 2026-04-15. Run /auth to switch to Coding Plan or another provider.',
            ]
          : []),
      ]),
    ];
    const emittedStartupWarnings = new Set(startupWarnings);

    // Surface critical startup warnings (corrupted settings, recovery, etc.)
    // to stderr so they are visible regardless of UI mode. In interactive
    // mode the TUI's Notifications component also renders them, but the
    // onboarding flow can obscure the notification area, leaving users
    // unaware that their settings were reset. Writing to stderr before
    // the TUI takes over ensures the message is visible in the terminal
    // scrollback. In non-interactive mode this is the *only* channel.
    //
    // 日本語
    // 重要な起動時警告（設定の破損、復旧など）を stderr に出し、UI モードに関係なく見えるようにする。
    // 対話モードでは TUI の Notifications コンポーネントもこれを表示するが、オンボーディング（初回設定）
    // の流れが通知領域を隠してしまい、ユーザーが設定のリセットに気付かないことがある。TUI が画面を
    // 引き継ぐ前に stderr へ書けば、端末のスクロールバックで確実に見える。非対話モードではこれが「唯一の」経路。
    for (const warning of startupWarnings) {
      writeStderrLine(warning);
    }

    // Render UI, passing necessary config values. Check that there is no command line question.
    // 必要な設定値を渡して UI を描画する。コマンドラインからの質問がないことを確認する。
    profileCheckpoint('before_render');

    // 【補足】分岐 2: 対話モード（TUI）。OpenTUI（実験的レンダラー）または Ink（既定）で UI を起動して return する。
    if (config.isInteractive()) {
      // Shown in the TUI only: a headless run's stderr is someone's pipeline.
      // TUI でのみ表示する: ヘッドレス実行の stderr は誰かのパイプラインにつながっているため。
      if (initializationResult.authNotice) {
        startupWarnings.push(initializationResult.authNotice);
      }
      const interruptedWorkflowsNotice =
        await getInterruptedWorkflowRunsNotice(config);
      if (interruptedWorkflowsNotice) {
        startupWarnings.push(interruptedWorkflowsNotice);
      }
      // --json-schema is a headless-only contract: the synthetic
      // structured_output tool only terminates the run inside
      // runNonInteractive's main/drain loops. In TUI mode the same call
      // would just emit "Structured output accepted." and keep the chat
      // alive, which silently strands the user's run. Parse-time gating
      // can't catch this case (`qwen --json-schema '...'` on a TTY with
      // no prompt routes to interactive only after stdin TTY detection),
      // so reject here before the UI launches.
      //
      // 日本語
      // --json-schema はヘッドレス専用の取り決めである: 合成ツール structured_output が実行を終了させるのは
      // runNonInteractive のメイン/ドレインループ内だけ。TUI モードでは同じ呼び出しが
      // "Structured output accepted." を出すだけでチャットは続き、ユーザーの実行が黙って宙に浮く。
      // パース時の判定ではこのケースを捕まえられない（プロンプトなしの TTY 上の `qwen --json-schema '...'` は
      // stdin の TTY 判定の後で初めて対話モードに振り分けられる）ので、UI 起動前のここで拒否する。
      if (config.getJsonSchema?.()) {
        writeStderrLine(
          'Error: --json-schema is a headless-only flag. Provide a one-shot prompt via -p / --prompt or pipe one in via stdin.',
        );
        // Run cleanup so MCP subprocesses + telemetry exporters that the
        // earlier initializeApp() / loadCliConfig() registered get shut
        // down — process.exit() doesn't drain them on its own.
        // 先の initializeApp() / loadCliConfig() が登録した MCP サブプロセスやテレメトリーのエクスポーターを
        // 停止させるため、後始末を実行する — process.exit() 単独ではそれらを片付けない。
        await runExitCleanup();
        process.exit(1);
      }
      // For the interactive path, the profile is finalized by AppContainer
      // after `config.initialize()` and `input_enabled` are recorded — that's
      // the only way `first_paint`, `config_initialize_*`, `input_enabled`,
      // and the MCP events are captured. See AppContainer's mount effect.
      // 対話経路では、プロファイルは `config.initialize()` と `input_enabled` が記録された後に
      // AppContainer が確定させる — `first_paint`、`config_initialize_*`、`input_enabled`、MCP イベントを
      // 捕捉する方法はそれしかない。AppContainer のマウント時エフェクトを参照。
      setInteractiveMode(true);
      // Need kitty detection to be complete before we can start the interactive UI.
      // 対話 UI を開始する前に、Kitty の検出が完了している必要がある。
      await kittyProtocolDetectionComplete;
      // Drain the auto-theme probe before render so the OSC 11 response is
      // absorbed by the early-capture filter (which is closed inside
      // startInteractiveUI) and so the first paint uses the refined theme
      // when the probe finishes in time.
      // 描画前にテーマ自動判定の問い合わせを待ち切る。こうすると OSC 11 の応答が早期キャプチャの
      // フィルター（startInteractiveUI 内で閉じられる）に吸収され、問い合わせが間に合えば最初の描画で
      // 精緻化されたテーマが使われる。
      await themeAutoDetectionComplete;
      if (modsWanted(settings)) {
        const { createInteractiveModSession } = await import(
          './services/interactive-mod-session.js'
        );
        createInteractiveModSession(config, settings);
      }
      // Renderer dispatch for the ink→OpenTUI migration: QWEN_TUI_RENDERER
      // selects the experimental backend only on a runtime that can drive it;
      // every other case — including a failed load or boot of the entry —
      // falls through to ink, which stays the default renderer. The try/catch
      // is load-bearing: importing the entry evaluates opentui modules whose
      // module scope touches the native FFI, which can still throw on a
      // runtime that passed the version gate.
      //
      // 日本語
      // Ink→OpenTUI 移行のためのレンダラー振り分け: QWEN_TUI_RENDERER が実験的バックエンドを選ぶのは、
      // それを動かせるランタイムの場合だけ。それ以外のすべてのケース（エントリーの読み込みや起動の失敗を含む）
      // は既定のレンダラーである Ink にフォールバックする。try/catch は不可欠: エントリーを import すると
      // OpenTUI のモジュールが評価され、そのモジュールスコープがネイティブ FFI に触れるため、
      // バージョン判定を通過したランタイムでも例外を投げ得る。
      const { selectTuiRenderer, TUI_RENDERER_STRICT_ENV_VAR } = await import(
        './ui/opentui/renderer-selection.js'
      );
      const selection = selectTuiRenderer(undefined, undefined, process.env);
      const { setTuiRendererOfRecord } = await import(
        './ui/tui-renderer-of-record.js'
      );
      if (selection.renderer === 'opentui') {
        try {
          const { startOpenTuiUI } = await import(
            './ui/opentui/start-opentui-ui.js'
          );
          const started = await startOpenTuiUI(
            config,
            settings,
            startupWarnings,
            process.cwd(),
            initializationResult!,
            {
              postRenderConnectIde: deferIdeConnection,
              extensionRefreshState,
            },
          );
          if (started) {
            setTuiRendererOfRecord('opentui');
            clearCorruptionEnvVars();
            return;
          }
          // The entry returned false: it already warned on stderr. Strict
          // mode turns that fallback into a loud failure too, so an E2E
          // renderer-matrix leg cannot pass green on ink.
          // エントリーが false を返した: 既に stderr で警告済み。strict モードではそのフォールバックも
          // 明確な失敗にするので、E2E のレンダラー組み合わせテストが Ink で誤って成功することはない。
          if (selection.strict) {
            throw new Error(
              `OpenTUI failed to start and ${TUI_RENDERER_STRICT_ENV_VAR} forbids the ink fallback`,
            );
          }
        } catch (err) {
          if (selection.strict) {
            throw err;
          }
          debugLogger.error('OpenTUI boot failed; falling back to ink:', err);
          writeStderrLine(
            `Warning: OpenTUI failed to start — ${err instanceof Error ? err.message : String(err)} (falling back to ink)`,
          );
        }
      } else {
        debugLogger.debug(`TUI renderer: ${selection.reason}`);
      }
      // Reached for the default ink renderer and for every non-strict OpenTUI
      // boot fallback, so the diagnostic records the renderer actually serving.
      // 既定の Ink レンダラーの場合と、strict でない OpenTUI 起動のフォールバックすべてでここに到達するので、
      // 診断情報には実際に動いているレンダラーが記録される。
      // 【補足】startInteractiveUI() が Ink で React コンポーネント（AppContainer）を描画し、
      // ユーザーの対話セッションはその中で進む。
      setTuiRendererOfRecord('ink');
      const { startInteractiveUI } = await import('./ui/startInteractiveUI.js');
      await startInteractiveUI(
        config,
        settings,
        startupWarnings,
        process.cwd(),
        initializationResult!,
        {
          postRenderConnectIde: deferIdeConnection,
          extensionRefreshState,
        },
      );
      // Clean up corruption env vars so subsequent relaunch children
      // and subprocesses don't inherit stale state.
      // 以後の再起動用子プロセスやサブプロセスが古い状態を継承しないよう、破損関連の環境変数を消す。
      clearCorruptionEnvVars();
      return;
    }

    // Also clean up env vars for non-interactive paths so that
    // subprocesses don't inherit stale state.
    // 非対話経路でも、サブプロセスが古い状態を継承しないよう環境変数を消す。
    // 【補足】ここから下は分岐 3: 非対話モード（-p、パイプ入力、stream-json 等）。
    clearCorruptionEnvVars();

    // Non-interactive: defer finalize until after `config.initialize()` runs
    // so MCP discovery events (mcp_first_tool_registered, mcp_all_servers_settled,
    // gemini_tools_updated) are captured in the profile.
    // 非対話: MCP 探索イベント（mcp_first_tool_registered、mcp_all_servers_settled、gemini_tools_updated）を
    // プロファイルに捕捉できるよう、確定処理は `config.initialize()` の実行後まで遅らせる。

    // Print debug mode notice to stderr for non-interactive mode
    // 非対話モード向けに、デバッグモードの通知を stderr に出す
    if (config.getDebugMode()) {
      writeStderrLine('Debug mode enabled');
      if (isDebugLogFileEnabled()) {
        writeStderrLine(
          `Logging to: ${Storage.getDebugLogPath(config.getSessionId())}`,
        );
      } else {
        writeStderrLine('Debug log file disabled by QWEN_DEBUG_LOG_FILE');
      }
      if (isDebugLoggingDegraded()) {
        writeStderrLine(
          'Warning: Debug logging is degraded (write failures occurred)',
        );
      }
    }

    // Headless + YOLO without a sandbox lets the model auto-approve and
    // execute shell / write / edit tools at the current process's
    // privilege level. Emit a one-line stderr warning so unattended runs
    // have at least an observable signal. Interactive runs are excluded
    // because the user is at the keyboard and the TUI shows approval
    // state directly. See issue #4103.
    //
    // 日本語
    // ヘッドレス + YOLO（全自動承認）をサンドボックスなしで使うと、モデルがシェル/書き込み/編集ツールを
    // 現在のプロセスの権限レベルで自動承認・実行できてしまう。無人実行でも少なくとも観測可能な合図が
    // 残るよう、1 行の警告を stderr に出す。対話実行はユーザーがキーボードの前にいて、TUI が承認状態を
    // 直接表示するので対象外。issue #4103 参照。
    // 【補足】承認待ちのプロジェクト hook がある場合も、ヘッドレスでは承認できないため警告を出す。
    if (!config.isInteractive()) {
      const yoloWarning = getHeadlessYoloSafetyWarning(config);
      if (yoloWarning) writeStderrLine(yoloWarning);
      if (config.isProjectHooksPendingApproval()) {
        writeStderrLine(
          getProjectHooksHeadlessWarning(
            getProjectHooksApprovalState(getProjectHooksForApproval(settings)),
          ),
        );
      }
    }

    // For non-stream-json mode, initialize config here. Stream-json defers
    // `config.initialize()` to inside `Session.ensureConfigInitialized`
    // because the initial control_request may register SDK MCP servers
    // that must be in place before discovery runs (see session.ts).
    // stream-json 以外のモードでは、ここで Config を初期化する。stream-json は `config.initialize()` を
    // `Session.ensureConfigInitialized` 内まで遅らせる。最初の control_request が SDK の MCP サーバーを
    // 登録する可能性があり、それは探索の実行前に揃っていなければならないため（session.ts 参照）。
    // 【補足】config.initialize() はツール登録・MCP 探索・LLM クライアント準備などを行う本格的な初期化。
    // emittedStartupWarnings で既出の警告を除き、初期化中に新しく増えた警告だけを出す。
    if (inputFormat !== InputFormat.STREAM_JSON) {
      profileCheckpoint('config_initialize_start');
      await config.initialize();
      for (const warning of config.getWarnings()) {
        if (emittedStartupWarnings.has(warning)) continue;
        emittedStartupWarnings.add(warning);
        writeStderrLine(warning);
      }
      profileCheckpoint('config_initialize_end');

      // Non-interactive paths feed a prompt to the model immediately after
      // init. Under PR-A's progressive MCP availability,
      // `config.initialize()` returns BEFORE MCP servers settle, so
      // without this wait the first sendMessage would see only built-in
      // tools — a silent regression versus the legacy synchronous
      // behavior. Interactive paths skip this (AppContainer's batch-flush
      // subscriber updates the tool list as MCP servers come online).
      // 非対話経路は初期化直後にプロンプトをモデルへ送る。PR-A の段階的な MCP 利用可能化の下では
      // `config.initialize()` は MCP サーバーが落ち着く「前に」戻るので、この待機が無いと最初の
      // sendMessage には組み込みツールしか見えない — 従来の同期的な動作に比べて気付きにくい退行になる。
      // 対話経路はこれを省略する（AppContainer のバッチフラッシュ購読者が、MCP サーバーがオンラインに
      // なるにつれてツール一覧を更新する）。
      await config.waitForMcpReady();
      // Surface MCP server failures on stderr so non-interactive runs
      // (--prompt / piped stdin / scripts) don't silently regress to
      // built-in-tools-only when a server cannot connect. The legacy
      // synchronous MCP path was visibly noisy on failures because
      // per-server errors logged to stderr during the blocking
      // `discoverAllMcpTools` call; PR-A moves discovery to a
      // background promise whose per-server errors are caught inside
      // `discoverAllMcpToolsIncremental` and never reach a TTY. This
      // helper closes that gap without re-introducing blocking.
      // Defensive against tests that pass a stubbed Config without
      // `getFailedMcpServerNames` — the warning is best-effort visibility
      // and never gates startup.
      //
      // 日本語
      // MCP サーバーの失敗を stderr に出し、サーバーに接続できないときに非対話実行（--prompt / パイプした
      // stdin / スクリプト）が黙って組み込みツールのみに退行しないようにする。従来の同期的な MCP 経路は、
      // ブロッキングする `discoverAllMcpTools` 呼び出し中にサーバーごとのエラーを stderr へ記録していたので
      // 失敗時に目に見えて騒がしかった。PR-A は探索をバックグラウンドの Promise に移し、そのサーバーごとの
      // エラーは `discoverAllMcpToolsIncremental` 内で捕捉されて TTY に届かない。このヘルパーはブロッキングを
      // 再導入せずにその穴を埋める。`getFailedMcpServerNames` を持たないスタブ Config を渡すテストへの
      // 防御もしている — この警告はベストエフォートの可視化であり、起動を妨げることは決してない。
      const failedMcpServers =
        typeof config.getFailedMcpServerNames === 'function'
          ? config.getFailedMcpServerNames()
          : [];
      if (failedMcpServers.length > 0) {
        writeStderrLine(
          `Warning: MCP server(s) failed to start: ${failedMcpServers.join(', ')}. ` +
            `Continuing with built-in tools and any servers that did connect. ` +
            `Re-run with QWEN_CODE_DEBUG=1 to see per-server reasons.`,
        );
      }
      // Finalize the non-interactive startup profile here so MCP events
      // emitted during initialize() / waitForMcpReady() are captured.
      // Subsequent stdin reads / auth checks / prompt execution are not
      // part of the "first-screen" budget.
      //
      // For stream-json we deliberately do NOT finalize here: the profile
      // is finalized inside Session.ensureConfigInitialized() after MCP
      // settles, so its `config_initialize_*` and MCP events make it into
      // the file. Finalizing here would write an empty profile and the
      // module-level `finalized` guard would suppress every subsequent
      // event.
      //
      // 日本語
      // initialize() / waitForMcpReady() の間に出た MCP イベントを捕捉できるよう、非対話の起動プロファイルは
      // ここで確定させる。その後の stdin 読み込み・認証確認・プロンプト実行は「最初の画面」までの予算に含めない。
      //
      // stream-json ではここで意図的に確定「しない」: プロファイルは MCP が落ち着いた後に
      // Session.ensureConfigInitialized() 内で確定し、`config_initialize_*` と MCP イベントがファイルに入る。
      // ここで確定すると空のプロファイルが書かれ、モジュールレベルの `finalized` ガードが以後のすべての
      // イベントを抑止してしまう。
      finalizeStartupProfile(config.getSessionId());
    }

    // Only read stdin if NOT in stream-json mode
    // In stream-json mode, stdin is used for protocol messages (control requests, etc.)
    // and should be consumed by StreamJsonInputReader instead
    // stream-json モード「でない」場合にのみ stdin を読む。
    // stream-json モードでは stdin はプロトコルメッセージ（制御リクエスト等）に使われ、
    // 代わりに StreamJsonInputReader が消費すべきものである。
    // 【補足】パイプ入力があれば、-p のプロンプトの前に連結する（例: `cat log | qwen -p "要約して"`）。
    if (inputFormat !== InputFormat.STREAM_JSON && !process.stdin.isTTY) {
      const stdinData = await readStdin();
      if (stdinData) {
        input = `${stdinData}\n\n${input}`;
      }
    }

    // 【補足】非対話モードの認証検証。対話 UI のような認証ダイアログが出せないので、設定/環境変数から
    // 認証方式を確定し、使えなければエラー終了する。戻り値は認証済みの Config。
    const { validateNonInteractiveAuth } = await import(
      './validateNonInterActiveAuth.js'
    );
    const nonInteractiveConfig = await validateNonInteractiveAuth(
      settings.merged.security?.auth?.useExternal,
      config,
      settings,
    );

    // The TUI shows a startup warning when the trust gate withholds project
    // hooks; a headless run gets one stderr line so the failure is not silent.
    // Mirror the TUI predicate: raw workspace hooks non-empty, trust absent,
    // and no mode/switch that withholds hooks for a different reason. The
    // Config accessor cannot see the feature-on case (the settings layer
    // already dropped the workspace scope), so read the raw file like the
    // TUI does.
    //
    // 日本語
    // 信頼ゲートがプロジェクト hook を差し止めたとき、TUI は起動時警告を出す。ヘッドレス実行でも失敗が
    // 黙って起きないよう stderr に 1 行出す。TUI の判定条件をそのまま真似る: ワークスペースの生の hook が
    // 空でなく、信頼がなく、別の理由で hook を差し止めるモード/スイッチもないこと。Config のアクセサーからは
    // 機能が有効なケースが見えない（設定層が既にワークスペーススコープを落としている）ので、TUI と同様に
    // 生のファイル内容を読む。
    const rawWorkspaceHooks = settings.workspace?.settings?.hooks;
    if (
      !nonInteractiveConfig.isInteractive?.() &&
      // The approval-gate warning above already covers a pending/rejected
      // block; this line is only for the trust-withheld case it cannot see.
      // 承認待ち/却下済みのブロックは上の承認ゲート警告が既に扱っている。
      // この行は、そちらからは見えない「信頼により差し止められた」ケース専用。
      !nonInteractiveConfig.isProjectHooksPendingApproval?.() &&
      // Same guard as the TUI warning: an approved (or trust-authorized)
      // block the execution accessor actually serves is not "not loaded".
      // TUI の警告と同じガード: 実行用アクセサーが実際に提供している承認済み（または信頼で許可された）
      // ブロックは「読み込まれていない」わけではない。
      nonInteractiveConfig.getProjectHooks?.() === undefined &&
      !nonInteractiveConfig.isExplicitlyTrustedFolder?.() &&
      !nonInteractiveConfig.getBareMode?.() &&
      !nonInteractiveConfig.isSafeMode?.() &&
      !nonInteractiveConfig.getDisableAllHooks?.() &&
      rawWorkspaceHooks &&
      typeof rawWorkspaceHooks === 'object' &&
      Object.keys(rawWorkspaceHooks).length > 0
    ) {
      writeStderrLine(
        'Project hooks in .qwen/settings.json were not loaded: the folder is not explicitly trusted. Enable security.folderTrust.enabled and trust the folder to run them.',
      );
    }

    const prompt_id = createNonInteractivePromptId(
      config.getSessionId(),
      config.getResumedSessionData?.()?.conversation.messages,
    );

    // 【補足】分岐 3-a: stream-json 入力モード。SDK 等のクライアントと stdin/stdout で JSON 行を
    // やり取りする長時間セッション（nonInteractive/session.ts）を実行して終了する。
    if (inputFormat === InputFormat.STREAM_JSON) {
      const trimmedInput = (input ?? '').trim();
      const { runNonInteractiveStreamJson } = await import(
        './nonInteractive/session.js'
      );

      nonInteractiveHousekeeping?.startNonInteractiveOpenAILogHousekeeping(
        nonInteractiveConfig,
        settings,
      );
      try {
        await runNonInteractiveStreamJson(
          nonInteractiveConfig,
          trimmedInput.length > 0 ? trimmedInput : '',
          settings,
        );
      } finally {
        await runExitCleanup();
      }
      // `runNonInteractiveStreamJson` doesn't return an explicit exit
      // code yet, so a cleanup task that mutates `process.exitCode`
      // could clobber a non-zero failure signal. This is currently safe
      // because `--json-schema` is rejected at parse time when combined
      // with `--input-format stream-json` (see the yargs `.check` in
      // resolveCliGenerationConfig), so structured-output failures
      // never reach this branch. If a future stream-json equivalent of
      // structured output is added, plumb the exit code through the
      // function's return value the way `runNonInteractive` below does.
      //
      // 日本語
      // `runNonInteractiveStreamJson` はまだ明示的な終了コードを返さないので、`process.exitCode` を
      // 書き換える後始末タスクが非ゼロの失敗シグナルを上書きしてしまう可能性がある。現状これが安全なのは、
      // `--json-schema` と `--input-format stream-json` の組み合わせがパース時に拒否される
      // （resolveCliGenerationConfig 内の yargs `.check` 参照）ため、構造化出力の失敗がこの分岐に
      // 決して到達しないからである。将来 stream-json 版の構造化出力が追加されたら、下の `runNonInteractive`
      // と同様に、関数の戻り値で終了コードを受け渡すこと。
      process.exit(process.exitCode ?? 0);
    }

    // 【補足】分岐 3-b: 通常の非対話（テキスト）モード。入力が無ければエラー、あれば
    // テレメトリーにユーザープロンプトを記録して runNonInteractive()（nonInteractiveCli.ts）で 1 回実行する。
    if (!input) {
      writeStderrLine(
        `No input provided via stdin. Input can be provided by piping data into gemini or using the --prompt option.`,
      );
      process.exit(1);
    }

    logUserPrompt(config, {
      'event.name': 'user_prompt',
      'event.timestamp': new Date().toISOString(),
      prompt: input,
      prompt_id,
      auth_type: config.getContentGeneratorConfig()?.authType,
      prompt_length: input.length,
    });

    debugLogger.debug(`Session ID: ${config.getSessionId()}`);

    const { runNonInteractive } = await import('./nonInteractiveCli.js');
    nonInteractiveHousekeeping?.startNonInteractiveOpenAILogHousekeeping(
      nonInteractiveConfig,
      settings,
    );
    let exitCode: number;
    try {
      exitCode = await runNonInteractive(
        nonInteractiveConfig,
        settings,
        input,
        prompt_id,
      );
    } finally {
      // Call cleanup before process.exit, which causes cleanup to not run.
      // process.exit を呼ぶと後始末が実行されなくなるので、その前に後始末を呼ぶ。
      await runExitCleanup();
    }
    // Capture the exit code BEFORE cleanup so any cleanup task that mutates
    // process.exitCode can't silently turn an explicit failure into success.
    // 後始末より「前」に終了コードを取得しておき、process.exitCode を書き換える後始末タスクが
    // 明示的な失敗を黙って成功に変えてしまえないようにする。
    // 【補足】exitCode は try 内（後始末前）で代入済みで、ここではそれを使うだけ。
    process.exit(exitCode);
  }
}

/**
 * Mints the single promptId a headless `-p` run uses for its one turn.
 *
 * A run that resumes nothing keeps the historical `########0`. A resumed one
 * (`--resume` / `--continue`) reuses the previous session's id, so without a
 * seed every process mints `########0` again and one transcript ends up with
 * several turns under a single promptId — the key #9466's rewind mapping
 * anchors on, and the `prompt_id` persisted on `ui_telemetry` records, which
 * is itself what the next resume reads back to seed from.
 *
 * Seed from the highest turn the transcript claims and continue past it, the
 * same rule `Session.getNextPromptId` applies, so the two headless paths
 * cannot drift.
 *
 * 日本語
 * ヘッドレスの `-p` 実行が 1 回のターンに使う、ただ 1 つの promptId を発行する。
 *
 * 何も再開しない実行は従来どおり `########0` を使う。再開する実行（`--resume` / `--continue`）は前の
 * セッションの ID を再利用するので、種（seed）が無いとプロセスごとに再び `########0` を発行し、1 つの
 * 会話記録の中で複数のターンが同じ promptId を持ってしまう — それは #9466 の巻き戻し（rewind）対応付けが
 * 基準にするキーであり、`ui_telemetry` レコードに永続化される `prompt_id` でもあり、次の再開時に種として
 * 読み戻されるのもまさにその値である。
 *
 * 会話記録が使用済みとしている最大のターン番号を種にしてその次から続ける。`Session.getNextPromptId` と
 * 同じ規則なので、2 つのヘッドレス経路（-p と stream-json）がずれることはない。
 * 【補足】形式は `<sessionId>########<ターン番号>`。llm.tsx の main() から呼ばれる。
 */
export function createNonInteractivePromptId(
  sessionId: string,
  resumedRecords?: readonly ChatRecord[],
): string {
  // -1 for a run that resumes nothing, so the shared `+ 1` still yields the
  // historical `########0`. Seeding from the helper's own 0 instead would
  // re-mint a turn the transcript already claims in the case where it returns
  // 0 for a non-empty transcript: highest claimed turn 0, and no record with
  // non-blank user text for its fallback to count.
  //
  // 日本語
  // 何も再開しない実行では -1 にするので、共通の `+ 1` で従来どおり `########0` になる。代わりにヘルパー
  // 自身の 0 を種にすると、空でない会話記録に対してヘルパーが 0 を返すケース（使用済みの最大ターンが 0 で、
  // フォールバックで数える空でないユーザーテキストを持つレコードもない）で、既に使用済みのターンを
  // 再発行してしまう。
  const lastTurn = resumedRecords?.length
    ? computeInitialTurnFromHistory(resumedRecords, sessionId)
    : -1;
  return `${sessionId}########${lastTurn + 1}`;
}

/**
 * Watches `.lsp.json` for changes and reconciles running LSP servers
 * (add / remove / restart) without requiring a session restart.
 *
 * Silently no-ops when LSP is disabled or the active client does not
 * support runtime reinitialization.
 *
 * Emits {@link AppEvent.LspStatusChanged} after every successful reload
 * so the UI can reflect the new server state.
 *
 * 日本語
 * `.lsp.json` の変更を監視し、セッションを再起動せずに実行中の LSP サーバーを調整する
 * （追加 / 削除 / 再起動）。
 *
 * LSP が無効な場合や、アクティブなクライアントが実行時の再初期化に対応していない場合は、何もせずに戻る。
 *
 * 再読み込みが成功するたびに {@link AppEvent.LspStatusChanged} を発行し、UI が新しいサーバー状態を
 * 反映できるようにする。
 * 【補足】main() から呼ばれる。registerCleanup には監視停止処理を登録する。
 */
export function registerLspHotReload(
  config: Config,
  registerCleanup: (fn: () => void | Promise<void>) => void,
): void {
  const lspClient = config.getLspClient?.() as
    | (ReturnType<Config['getLspClient']> & RuntimeLspClient)
    | undefined;
  // 【補足】`config as Config & RuntimeLspConfig` は交差型へのキャストで、Config の公開型に無い
  // 任意メソッド reinitializeLsp を参照できるようにしている。実体が無ければ下の条件で早期 return する。
  const runtimeConfig = config as Config & RuntimeLspConfig;
  const reinitializeLsp = runtimeConfig.reinitializeLsp;
  if (
    config.isLspEnabled?.() !== true ||
    !lspClient?.reinitialize ||
    !reinitializeLsp
  ) {
    return;
  }
  const lspConfigWatcher = new LspConfigWatcher(config.getProjectRoot());
  debugLogger.info(
    `Registering LSP config hot reload watcher for ${config.getProjectRoot()}`,
  );
  // 【補足】変更イベントごとのコールバック: 不正な設定ならエラー表示のみ / それ以外は再初期化し、
  // 一部サーバーが失敗したら状態変更とエラーを UI に通知して例外にする（errorReported で二重通知を防ぐ）。
  lspConfigWatcher.startWatching(async (event) => {
    if (event.changeType === 'invalid') {
      debugLogger.warn(`Invalid LSP config file ${event.path}: ${event.error}`);
      appEvents.emit(AppEvent.LogError, event.error);
      return;
    }
    debugLogger.info(
      `Reloading LSP server settings: changeType=${event.changeType}, path=${event.path}`,
    );
    let errorReported = false;
    try {
      const result = await reinitializeLsp();
      if (result) {
        const failedServers = getRuntimeReloadFailedNames(result.reconcile);
        debugLogger.info(
          `Reloaded LSP server settings: added=${formatRuntimeReloadNames(
            result.reconcile.added,
          )}, removed=${formatRuntimeReloadNames(
            result.reconcile.removed,
          )}, restarted=${formatRuntimeReloadNames(
            result.reconcile.restarted,
          )}, unchanged=${formatRuntimeReloadNames(
            result.reconcile.unchanged,
          )}, failed=${formatRuntimeReloadNames(
            failedServers,
          )}, skipped=${formatRuntimeReloadNames(
            result.skipped.map((server) => server.name),
          )}`,
        );
        if (failedServers.length > 0) {
          appEvents.emit(AppEvent.LspStatusChanged);
          const changedServers = [
            ...result.reconcile.added,
            ...result.reconcile.removed,
            ...result.reconcile.restarted,
          ];
          const message = `LSP reload partially completed: changed=${formatRuntimeReloadNames(
            changedServers,
          )}, failed=${formatRuntimeReloadNames(
            failedServers,
          )}. Run with --debug for details.`;
          appEvents.emit(AppEvent.LogError, message);
          errorReported = true;
          throw new Error(message);
        }
      } else {
        debugLogger.info(
          'Skipped LSP server settings reload because LSP is disabled or no client is available',
        );
      }
      appEvents.emit(AppEvent.LspStatusChanged);
    } catch (error) {
      debugLogger.warn('Failed to reload LSP server settings:', error);
      if (!errorReported) {
        const message =
          error instanceof Error
            ? `Failed to reload LSP server settings: ${error.message}. Some LSP servers may have been partially updated. Run with --debug for details.`
            : 'Failed to reload LSP server settings; some LSP servers may have been partially updated. Run with --debug for details.';
        appEvents.emit(AppEvent.LogError, message);
      }
      throw error;
    }
  });
  registerCleanup(() => lspConfigWatcher.stopWatching());
}

function formatRuntimeReloadNames(names: readonly string[]): string {
  return names.length === 0 ? '<none>' : names.join(',');
}

/**
 * Reads the optional failed bucket defensively because the CLI may typecheck
 * against stale core dist declarations during local development.
 *
 * 日本語
 * ローカル開発中は CLI が古い core の dist 型宣言に対して型チェックされることがあるので、
 * 省略可能な failed 区分を防御的に読む。
 */
function getRuntimeReloadFailedNames(reconcile: {
  failed?: readonly string[];
}): readonly string[] {
  return reconcile.failed ?? [];
}
