/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CLI プロセスのメイン処理 main() を定義する、起動シーケンスの中心。
// 主な呼び出し元: src/startup/runCli.ts（`await import('../qwen.js')` で遅延読み込みして main() を呼ぶ）、
// src/worker/workerRuntime.ts（ワーカープロセスでも同じ main を使う）。
// main() の大まかな流れ:
//   1. 後片付け（registerApplicationLifecycle）・証明書ストア・設定ディレクトリ・診断を準備する
//   2. 標準入出力のフック、未処理例外/拒否のハンドラー、シグナルハンドラーを登録する
//   3. --settings / --cwd / --setting-sources を Commander より先に「先読み（eager parse）」する
//   4. 設定サービスとコマンドツリー（Commander）を作り、program.parseAsync() でサブコマンドを実行する
//   5. 実際のモード（TUI / ACP / headless / daemon など）の Framework は、コマンドの action から
//      startFramework コールバック経由で 1 回だけ生成される
// 拡張子が .tsx だが JSX は使っていない【推測】（歴史的経緯で .tsx のまま）。
// source: 'gemini.*' という文字列は、フォーク元 Gemini CLI の名残の識別子。

import {
  traceStartupStep,
  traceStartupStepAsync,
  configureDefaultCertificateStore,
  ensureLocalFilesGitignored,
  ExitCodes,
  type ExitContext,
  getConfigHomeDir,
  isAbortError,
  isAbortErrorDeep,
  isNodeError,
  isRetryableNetworkError,
  patchStdio,
  runLogger,
  sessionLogger,
  setCwd,
  setOriginalCwd,
  setShellCwd,
  setDefaultAuthType,
  type AuthType,
  startOomDiagnostics,
  writeToStderr,
} from '@qwen-code/core';

import { CommanderError } from '@commander-js/extra-typings';

import * as cliConfig from './config/config.js';
import { setDefaultThemeNames } from './ui/themes/theme-manager.js';
import { createCommand } from './commands/index.js';
import {
  createFramework,
  type StartFramework,
} from './startup/frameworkFactory.js';
import type { EntryFramework } from './framework/entryFramework.js';
import type { FrameworkMode } from './framework/appFramework.js';
import { createCliSettingsService } from './config/createCliSettingsService.js';
import type { CliOptions } from './startup/runCli.js';
import { registerApplicationLifecycle } from './utils/cleanup.js';
import {
  RootCommandExecutionError,
  StartupInputError,
  emitStartupError,
} from './config/startupInputError.js';
import {
  markProcessStart,
  endCliStartup,
  startParseArgsTimer,
  stopParseArgsTimer,
} from './utils/processStartClock.js';
import * as fs from 'node:fs';
import { setDefaultSettingSourcesForProcess } from './config/settings.js';
import {
  eagerParseSettingsFlag,
  eagerParseSettingSourcesFlag,
  loadSettingsFromFlag,
} from './config/flagSettings.js';
import { prefetchStartupWarnings } from './utils/startupWarnings.js';
import { initializeOutputListenersAndFlush } from './utils/outputListeners.js';
import {
  registerCleanup,
  registerSyncCleanup,
  runExitCleanupWithTimeout,
  setupSignalHandlers,
} from './utils/cleanup.js';
import { SlashCommandConflictHandler } from './services/SlashCommandConflictHandler.js';

// 【補足】Commander の本解析より前に、作業ディレクトリ指定（-w / --cwd / --workspace）を生の argv から探す。
// "--cwd=/path" と "--cwd /path" の両形式に対応し、"--" 以降は引数として扱わず探索をやめる。
// 値が無い・次がフラグ（'-' 始まり）の場合は undefined。見つからなければ環境変数の作業ディレクトリ指定を使う。
const EARLY_CWD_FLAGS = new Set(['-w', '--cwd', '--workspace']);
function eagerParseCwdFlag(rawArgs: string[] = process.argv.slice(2)) {
  for (let i = 0; i < rawArgs.length; i++) {
    const arg = rawArgs[i];
    if (arg === '--') break;

    const eqIndex = arg.indexOf('=');
    const flagName = eqIndex >= 0 ? arg.slice(0, eqIndex) : arg;
    if (!EARLY_CWD_FLAGS.has(flagName)) {
      continue;
    }

    if (eqIndex >= 0) {
      const value = arg.slice(eqIndex + 1);
      return value || undefined;
    }

    const next = rawArgs[i + 1];
    if (!next || next.startsWith('-')) {
      return undefined;
    }
    return next;
  }

  return cliConfig.getWorkingDirFromEnv();
}

// Startup flags that should be matched case-insensitively. Commander.js treats
// long options as case-sensitive by default, so we normalize the raw argv
// before parsing to honor variants like --YOLO, --Yolo, --YoLo → --yolo.
//
// Keep this list small and explicit — only add flags where case-insensitivity
// is an actual user-facing convenience.
// 大文字小文字を区別しない起動フラグ。Commander.js の長いオプションは
// 既定で大小を区別するので、解析前に生の argv を正規化し、
// --YOLO、--Yolo、--YoLo なども --yolo として扱う。
// この一覧は小さく明示的に保つ。大文字小文字を区別しないことが実際に利用者の
// 利点となるフラグだけを追加する。
const CASE_INSENSITIVE_STARTUP_FLAGS = new Set<string>(['--yolo']);

// Replaces any case-variant of a registered case-insensitive flag with its
// canonical lowercase form. Leaves all other args untouched.
// 大小文字を区別しない登録済みフラグを、正式な小文字表記に
// 置き換える。他の引数はそのまま渡す。
function normalizeStartupFlagCase(argv: readonly string[]): string[] {
  return argv.map((arg) => {
    if (!arg.startsWith('--')) return arg;
    const lower = arg.toLowerCase();
    return CASE_INSENSITIVE_STARTUP_FLAGS.has(lower) ? lower : arg;
  });
}

/**
 * Ends the process the way a startup failure must: flush cleanup, record why
 * the process is exiting so diagnostic logs keep the cause, then exit. Returns
 * `never`, so a caller can use it as the tail of a branch.
 */
// 起動失敗時に必要な順序で終了する。後片付けを完了し、
// 診断ログに終了理由を記録してからプロセスを終了する。
// 戻り値が `never` なので、分岐の最後で呼べる。
async function exitAfterCleanup(
  context: ExitContext & { exit_code: number },
): Promise<never> {
  await runExitCleanupWithTimeout();
  sessionLogger.setExitContext(context);
  process.exit(context.exit_code);
}

// 【補足】指定ディレクトリへ移動し、core 側が保持する cwd（現在・起動時・シェル用）も同期する。
// 失敗したらエラーを表示し、入力エラーの終了コードでプロセスを終了する（戻らない）。
async function chdirOrExit(cwd: string): Promise<void> {
  try {
    process.chdir(cwd);
    const resolved = process.cwd();
    setCwd(resolved);
    setOriginalCwd(resolved);
    syncShellCwdToProcess();
  } catch (error) {
    writeToStderr(
      `Error: Cannot change directory to ${cwd}: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    await exitAfterCleanup({
      reason: 'input_error',
      exit_code: ExitCodes.FATAL_INPUT_ERROR,
      message: `Cannot change directory to ${cwd}`,
      source: 'gemini.chdirOrExit',
    });
  }
}

function syncShellCwdToProcess(): void {
  setShellCwd(process.cwd());
}
// Background cancellations and network faults are expected rejections.
// バックグラウンド処理の取り消しとネットワーク障害による拒否は想定内。
function isBenignBackgroundRejection(reason: unknown): boolean {
  // isRetryableNetworkError covers error codes (ECONNRESET, EPIPE, etc.),
  // cause-chain traversal, and message patterns (fetch failed, socket closed).
  // It is checked first: it walks a bounded cause chain, while isAbortErrorDeep
  // recurses over the whole error graph, and network faults dominate here.
  // isRetryableNetworkError は、ECONNRESET や EPIPE などのコード、
  // cause の連鎖、fetch failed や socket closed などのメッセージで判定する。
  // ここではネットワーク障害が多く、この判定がたどる cause の数には上限があるため
  // 先に調べる。isAbortErrorDeep はエラー全体を再帰的にたどる。
  return isRetryableNetworkError(reason) || isAbortErrorDeep(reason);
}

// Match only undici's response-body cancellation error at the process boundary.
// プロセスの境界では、undici が応答本体を取り消したエラーだけに一致させる。
function isUndiciResponseBodyAbort(error: unknown): boolean {
  return (
    isAbortError(error) &&
    isNodeError(error) &&
    error.code === 'UND_ERR_ABORTED'
  );
}

// Preserve the documented node-pty resize race on Windows as non-fatal.
// Windows で報告されている node-pty のサイズ変更時の競合は、引き続き致命的エラーとしない。
function isKnownWindowsPtyResizeRace(error: unknown): boolean {
  return (
    process.platform === 'win32' &&
    error instanceof Error &&
    error.message === 'Cannot resize a pty that has already exited'
  );
}

// 【補足】プロセス全体の最後の砦となる例外ハンドラーを登録する。
//   - uncaughtException: 同期的に投げられて誰も捕まえなかった例外
//   - unhandledRejection: catch されずに reject された Promise（async 関数の例外など）
// どちらも既知の無害なもの（取り消し・ネットワーク障害）は warn ログだけで済ませ、
// それ以外はエラーログと終了コンテキスト（sessionLogger）を記録する。
// 【補足】ハンドラーを登録すると Node の既定動作（プロセス終了）が抑止されるため、ここでは終了させずに処理を継続する。
export function setupUnhandledRejectionHandler() {
  process.on('uncaughtException', (error) => {
    // A response-body cancellation can surface as an AbortError if a transport
    // loses its error listener while being destroyed. Keep that cancellation
    // non-fatal, but do not infer that other uncaught network errors are safe:
    // their error code alone does not prove they came from a background task.
    // 破棄中にトランスポートのエラーリスナーがなくなると、応答本体の取り消し
    // が AbortError として届くことがある。この取り消しは致命的としない。
    // ただし、他の未捕捉ネットワークエラーまで無視できるわけではない。
    // エラーコードだけではバックグラウンドタスク由来と断定できないため。
    if (
      isUndiciResponseBodyAbort(error) ||
      isKnownWindowsPtyResizeRace(error)
    ) {
      runLogger.warn(
        `[uncaughtException] Cancelled error (non-fatal): ${error.message}`,
      );
      return;
    }

    const errorMessage = `[uncaughtException] ${error instanceof Error ? error.message : String(error)}`;
    runLogger.error(errorMessage);
    if (error instanceof Error && error.stack) {
      runLogger.error(error.stack);
    }

    sessionLogger.setExitContext({
      reason: 'uncaught_exception',
      exit_code: 1,
      message: errorMessage,
      error_name: error instanceof Error ? error.name : 'UnknownError',
      error_stack: error instanceof Error ? error.stack : undefined,
      source: 'gemini.uncaughtException',
    });
  });
  process.on('unhandledRejection', (reason, _promise) => {
    // Network errors and cancellations from background fetches are non-fatal —
    // log as warning without scaring the user or opening debug console.
    // バックグラウンドの取得処理で起きるネットワークエラーや取り消しは警告として
    // 記録する。利用者を驚かせたり、デバッグコンソールを開いたりしない。
    if (isBenignBackgroundRejection(reason)) {
      runLogger.warn(
        `[unhandledRejection] Cancelled or network error (non-fatal): ${reason instanceof Error ? reason.message : String(reason)}`,
      );
      return;
    }

    const errorMessage = `[unhandledRejection] ${reason instanceof Error ? reason.message : String(reason)}`;
    runLogger.error(errorMessage);
    if (reason instanceof Error && reason.stack) {
      runLogger.error(reason.stack);
    }

    sessionLogger.setExitContext({
      reason: 'unhandled_rejection',
      exit_code: 1,
      message: errorMessage,
      error_name: reason instanceof Error ? reason.name : 'UnknownError',
      error_stack: reason instanceof Error ? reason.stack : undefined,
      source: 'gemini.unhandledRejection',
    });
  });
}

export async function main(options: CliOptions = {}): Promise<void> {
  // The CLI entry defaults to Qoder OAuth; commercial entries keep the
  // built-in Qoder browser/PAT fallback.
  // CLI からの起動では Qoder OAuth が既定。商用版の起動経路では組み込みの Qoder
  // ブラウザー認証と PAT の代替経路を維持する。
  if (options.defaultAuthType) {
    setDefaultAuthType(options.defaultAuthType as AuthType);
  }
  if (options.defaultThemePair) {
    setDefaultThemeNames(options.defaultThemePair);
  }
  // Framework 管应用资源；退出先取消未完成的准备，等会话收尾结束后再释放共享组件。
  // Framework がアプリケーションの資源を管理する。終了時はまず未完了の準備処理を取り消し、
  // セッションの後処理が終わってから共有コンポーネントを解放する。
  // 【補足】controller（AbortController）は起動準備の中断用。registerApplicationLifecycle() の
  // cancelInitialization で abort され、startFramework 内の throwIfAborted() が例外を投げて準備を打ち切る。
  // dispose は 3 つの後片付けを順に実行し、途中で失敗しても残りを続けたうえで AggregateError にまとめて投げる。
  const controller = new AbortController();
  let framework: EntryFramework | undefined;
  let starting: Promise<EntryFramework> | undefined;
  // Cleanup is registered before settings exist, including failures during early startup.
  // 起動直後の失敗も対象となるよう、設定ができる前に後片付けを登録する。
  // eslint-disable-next-line prefer-const
  let settingsService: ReturnType<typeof createCliSettingsService> | undefined;
  // Assigned after cwd/flag setup; cleanup must also cover earlier failures.
  // cwd とフラグの設定後に代入する。それより前の失敗でも後片付けが必要。
  // eslint-disable-next-line prefer-const
  let preparingSettings: Promise<void> | undefined;
  let restoreSettingsPolicy: (() => void) | undefined;
  registerApplicationLifecycle({
    cancelInitialization: () => controller.abort(),
    dispose: async () => {
      const failures: unknown[] = [];
      for (const dispose of [
        async () => {
          await starting?.catch(() => {});
          await framework?.dispose();
        },
        () => settingsService?.dispose(),
        async () => {
          await preparingSettings?.catch(() => {});
          restoreSettingsPolicy?.();
        },
      ]) {
        try {
          await dispose();
        } catch (error) {
          failures.push(error);
        }
      }
      if (failures.length)
        throw new AggregateError(failures, 'Application cleanup failed');
    },
  });
  configureDefaultCertificateStore();

  // Eagerly ensure the user-level config directory exists (e.g. ~/.qwen)
  // so that downstream lazy-creation paths don't silently fail.
  // ユーザー設定ディレクトリ（例：~/.qwen）は先に用意する。
  // 後続の必要時に作る処理が、人知れず失敗するのを避ける。
  const configDir = getConfigHomeDir();
  if (!fs.existsSync(configDir)) {
    fs.mkdirSync(configDir, { recursive: true });
  }

  // 【補足】メモリ不足（OOM）時の診断情報収集を開始する。
  startOomDiagnostics();

  markProcessStart();
  sessionLogger.event({
    level: 'info',
    kind: 'cli',
    type: 'cli.main.started',
  });

  // Without an error listener, a detached/revoked terminal emits EIO and Node
  // throws it as an unhandled 'error' event, crashing the process.
  // 切断された、またはアクセスを取り消された端末は EIO を通知する。エラーリスナーがないと Node が
  // 未処理の 'error' イベントに対して例外を投げ、プロセスが異常終了する。
  const stdinErrorHandler = (err: NodeJS.ErrnoException) => {
    if (err.code === 'EIO' || err.code === 'EBADF') return;
    runLogger.warn(`Unexpected stdin error: ${err.message}`);
  };
  process.stdin.on('error', stdinErrorHandler);
  registerSyncCleanup(() =>
    process.stdin.removeListener('error', stdinErrorHandler),
  );

  // 【補足】patchStdio()（core/src/utils/stdio.ts）は process.stdout/stderr.write を差し替え、出力を
  // coreEvents の output イベントへ流す（ライブラリ等の不意の出力で TUI 表示が崩れるのを防ぐ）。
  // 終了時（registerSyncCleanup）に溜まった出力を端末へ流し、write を元に戻す。
  const cleanupStdio = patchStdio();
  registerSyncCleanup(() => {
    // ACP writes through its protocol connection. Replaying buffered terminal
    // output here would append non-JSON text after the last JSON-RPC response.
    // ACP の出力先はプロトコル接続。ここで端末出力のバッファーを再生すると、
    // 最後の JSON-RPC 応答の後に JSON ではないテキストが混入する。
    if (framework?.mode !== 'acp') {
      initializeOutputListenersAndFlush();
    }
    cleanupStdio();
  });

  setupUnhandledRejectionHandler();

  setupSignalHandlers();

  // 【補足】スラッシュコマンド名が衝突してリネームされたときに利用者へ通知する仕組みを開始する
  // （services/SlashCommandConflictHandler.ts）。
  const slashCommandConflictHandler = new SlashCommandConflictHandler();
  slashCommandConflictHandler.start();
  registerCleanup(() => slashCommandConflictHandler.stop());

  // Parse --settings flag before loadSettings() so the flag-provided file is
  // merged into the load chain.
  // フラグで指定したファイルが読み込み時にマージされるよう、loadSettings() の前に
  // --settings を解析する。
  const flagSettingsValue = eagerParseSettingsFlag();
  if (flagSettingsValue !== undefined) {
    traceStartupStep('main.flag_settings', () =>
      loadSettingsFromFlag(flagSettingsValue),
    );
  }

  // --cwd / --workspace influences project settings, local settings, and env
  // loading, so apply it before loadSettings() reads anything from disk.
  // --cwd / --workspace はプロジェクト設定、ローカル設定、環境変数の
  // 読み込みに影響する。loadSettings() がディスクにアクセスする前に適用する。
  const earlyCwd = eagerParseCwdFlag();
  if (earlyCwd) {
    await traceStartupStepAsync('main.resolve_cwd', () =>
      chdirOrExit(earlyCwd),
    );
  }
  // 【補足】どの設定ソース（user / project / local など）を読み込むかの指定を先に読み、プロセス既定として設定する。
  const earlySettingSources = eagerParseSettingSourcesFlag();
  setDefaultSettingSourcesForProcess(earlySettingSources);

  startParseArgsTimer();
  try {
    // 【補足】options.prepareSettings は製品側の入口が差し込むフック（設定ポリシーの準備）。
    // 戻り値の関数（restoreSettingsPolicy）は後片付け時にポリシーを元に戻すために保存する。
    // Promise.resolve().then(...) で包むことで、同期的な例外も Promise の reject として扱える。
    preparingSettings = Promise.resolve().then(async () => {
      restoreSettingsPolicy = await options.prepareSettings?.();
    });
    await preparingSettings;
    controller.signal.throwIfAborted();
    settingsService = createCliSettingsService({
      environmentPolicy: 'session',
    });
    const declarations =
      (await options.declarations?.(() => {
        if (!framework) throw new Error('Command runtime has not started');
        return framework;
      })) ?? [];
    // 【補足】startFramework はコマンドツリーに渡すコールバック。サブコマンドの action が実行モード（mode）を
    // 決めて呼び出すと、Framework を 1 回だけ生成・初期化する（`??=` は左辺が null/undefined の時だけ代入）。
    // 2 回目以降は同じ Promise を返し、異なる mode での呼び出しはエラーにする（1 プロセス 1 モード）。
    let selectedMode: FrameworkMode | undefined;
    const startFramework: StartFramework = (mode, input) => {
      if (selectedMode && selectedMode !== mode)
        throw new Error('Cannot switch entry framework');
      controller.signal.throwIfAborted();
      selectedMode = mode;
      starting ??= (async () => {
        framework = await traceStartupStepAsync(
          'main.create_framework',
          async () =>
            (options.createFramework ?? createFramework)(
              controller.signal,
              settingsService!,
              mode,
              input,
            ),
        );
        controller.signal.throwIfAborted();
        await framework.init();
        return framework;
      })();
      return starting;
    };
    const program = await traceStartupStepAsync('main.command_tree', () =>
      createCommand(settingsService!, declarations, startFramework),
    );
    program.hook('preAction', () => stopParseArgsTimer());
    // 命令树负责加载 Settings/.env 以发现外部命令；若位置参数最终是根命令
    // prompt，则在其 action 中确认 Resume 资源根，再合并环境参数默认值。
    // コマンドツリーは外部コマンドを見つけるために Settings と .env を読み込む。位置引数が最終的に
    // ルートコマンドのプロンプトだった場合は、その action の中で Resume の資源ルートを確定してから、
    // 環境変数由来の引数既定値をマージする。
    // 【補足】ensureLocalFilesGitignored() は結果を待たない（void 演算子で Promise を意図的に無視）。
    // prefetchStartupWarnings() は起動時の警告ファイルの読み込み（と削除）を先に始めておき、Promise をメモ化する。
    void ensureLocalFilesGitignored();
    prefetchStartupWarnings();
    try {
      // 【補足】ここでサブコマンドの action（対話 UI の起動など）まで実行される。TUI の場合、
      // parseAsync が返った後も Ink の描画とイベントループでプロセスは動き続ける。
      await program.parseAsync(normalizeStartupFlagCase(process.argv));
    } catch (e) {
      // The root command's own failure is not an argv problem: rethrow it so the
      // entry point's handler maps FatalError subclasses to their exit codes
      // instead of the generic parse-error epilogue below.
      // ルートコマンド本体の失敗は引数の問題ではない。そのまま投げ直し、
      // 下の一般的な解析エラー処理ではなく、起動側のハンドラーで FatalError の
      // 各サブクラスを対応する終了コードに変換する。
      if (e instanceof RootCommandExecutionError) {
        throw e.reason;
      }
      // commander throws these only after it has already printed what was asked
      // for, so they are successful exits.
      // Commander がこれらを投げるのは、要求された内容を表示した
      // 後なので、正常終了として扱う。
      if (
        e instanceof CommanderError &&
        (e.code === 'commander.helpDisplayed' || e.code === 'commander.version')
      ) {
        await exitAfterCleanup({
          reason: 'success',
          exit_code: 0,
          message:
            e.code === 'commander.version'
              ? 'Displayed version'
              : 'Displayed help',
          source: 'gemini.main',
        });
      }
      // A StartupInputError was already reported to the user by whoever rejected
      // the argv; every other error arrives here unannounced and needs printing.
      // StartupInputError は引数を拒否した箇所ですでに利用者に
      // 報告済み。それ以外のエラーはまだ表示していないため、ここで出力する。
      const msg = e instanceof Error ? e.message : String(e);
      const alreadyReported = e instanceof StartupInputError;
      if (!alreadyReported) {
        emitStartupError(msg);
      }
      await exitAfterCleanup({
        reason: 'input_error',
        exit_code: 1,
        message: alreadyReported ? msg : `Argument parsing failed: ${msg}`,
        source: 'gemini.main',
        error_name: e instanceof Error ? e.name : undefined,
        error_stack: e instanceof Error ? e.stack : undefined,
      });
    }
  } finally {
    stopParseArgsTimer();
    endCliStartup();
  }
}
