/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  ExitCodes,
  getErrorMessage,
  OutputFormat,
  runLogger,
  sessionLogger,
  writeToStderr,
} from '@qwen-code/core';
import { gracefulExit } from '../../utils/cleanup.js';
import type { ConfiguredStartupContext } from '../startupContext.js';
import type { RuntimeRouteRunnerOptions } from './runtimeRouteTypes.js';
import { enableInteractiveConfigFeatures } from '../interactiveConfig.js';

// 【補足】このファイルの役割: 既定の対話モード（TUI、Ink による端末 UI）の起動経路。
// ヘッドレス専用フラグの誤用チェック → TUI 用機能の有効化 → UI モジュールの読み込み →
// startInteractiveUI() による画面描画開始、の順に進む。
// 呼び出し元: packages/harness/cli/src/startup/rootCommandHandler.ts（runInteractiveRoute と、
// 起動の早い段階で先読みする preloadInteractiveUI）。

export async function runInteractiveRoute(
  context: ConfiguredStartupContext,
  options: RuntimeRouteRunnerOptions,
): Promise<void> {
  const { config, framework } = context;
  if (framework.mode !== 'tui') {
    throw new Error('Interactive route requires a TUI framework');
  }
  const { settings } = context.settings;
  await validateHeadlessOnlyFlagsForInteractive(context);
  if (!options.session) {
    // 初始化已由 Framework 发起；这里只观察结果，不再次启动。
    // （上の中国語コメントの訳）初期化は Framework 側ですでに開始済み。ここでは結果を
    // 監視するだけで、再度起動はしない。
    // 【補足】`void promise.catch(...)` は「完了を待たない（fire-and-forget）が、
    // 失敗は警告ログに残して未処理の Promise 拒否（unhandled rejection）にしない」書き方。
    void context.framework.whenConfigReady().catch((error: unknown) => {
      runLogger.warn('[config-service] Interactive prewarm failed', {
        error: getErrorMessage(error),
      });
    });
  }
  await enableInteractiveConfigFeatures(config, {
    localSession: !options.session,
  });
  // 【補足】端末（TTY）から起動されたときは標準入力の読み取りを再開し、キー入力を
  // 受け付けられる状態にする。
  if (process.stdin.isTTY) {
    process.stdin.resume();
  }

  // 【補足】Yoga は Ink がレイアウト計算に使う WebAssembly 製エンジン。描画前に読み込みを済ませる。
  const modules = await preloadInteractiveUI();
  const { ensureYogaLoaded, startInteractiveUI } = modules;
  await ensureYogaLoaded();

  await startInteractiveUI(
    framework.getAppContainer(),
    framework.getI18nService(),
    config,
    settings,
    options.startupWarnings,
    process.cwd(),
    options.resumedSessionData,
    options.themeError,
    options.initialSessionBrowserOptions
      ? undefined
      : options.initialSessionTitle,
    options.initialSessionBrowserOptions,
    options.startupCoordinator,
    options.worktreeStartupRequest,
    options.rebuildProject,
    {
      getCliDisplayName: () => framework.displayName,
      getAppPlugins: () => framework.appPlugins!.get(),
      getQueryEventRuntime: () => framework.queryEventRuntime!.get(),
      bindLocalSession: (session) => framework.bindLocalSession(session),
    },
    options.sessionUi,
  );
}

// 【補足】--output-format=json や --bare などヘッドレス専用のフラグが対話モードで
// 指定されていたら、エラーメッセージを出して FATAL_INPUT_ERROR で終了する。
async function validateHeadlessOnlyFlagsForInteractive(
  context: ConfiguredStartupContext,
): Promise<void> {
  const { argv } = context.settings;
  const headlessOnlyFlags: string[] = [];
  if (argv.outputFormat && argv.outputFormat !== OutputFormat.TEXT) {
    headlessOnlyFlags.push(`--output-format=${argv.outputFormat}`);
  }
  if (argv.includePartialMessages) {
    headlessOnlyFlags.push('--include-partial-messages');
  }
  if (argv.replayUserMessages) {
    headlessOnlyFlags.push('--replay-user-messages');
  }
  if (argv.rawOutput) {
    headlessOnlyFlags.push('--raw-output');
  }
  if (argv.acceptRawOutputRisk) {
    headlessOnlyFlags.push('--accept-raw-output-risk');
  }
  if (argv.headlessFastHooks) {
    headlessOnlyFlags.push('--headless-fast-hooks');
  }
  if (argv.bare) {
    headlessOnlyFlags.push('--bare');
  }
  if (headlessOnlyFlags.length === 0) {
    return;
  }

  writeToStderr(
    `Error: ${headlessOnlyFlags.join(', ')} can only be used in non-interactive (headless) mode.\n` +
      'Add -p (--print) with a prompt, or pipe input via stdin.\n',
  );
  sessionLogger.setExitContext({
    reason: 'input_error',
    exit_code: ExitCodes.FATAL_INPUT_ERROR,
    message: `Headless-only flags used in interactive mode: ${headlessOnlyFlags.join(', ')}`,
    source: 'gemini.parseArgs',
  });
  return gracefulExit(ExitCodes.FATAL_INPUT_ERROR, { exitReason: 'error' });
}

type InteractiveUIModules = {
  ensureYogaLoaded: typeof import('../../ink/layout/yoga.js').ensureYogaLoaded;
  startInteractiveUI: typeof import('../../interactiveCli.js').startInteractiveUI;
};

// 【補足】モジュール単位の変数で動的 import の Promise をキャッシュし、先読み
// （preload）と本番呼び出しで import を 1 回に共有する。失敗時は undefined に戻して再試行可能にする。
// `typeof import('...').xxx` は、実際には import せずにそのモジュールの関数の型だけを参照する書き方。
let interactiveUIImportPromise: Promise<InteractiveUIModules> | undefined;

export function preloadInteractiveUI(): Promise<InteractiveUIModules> {
  if (!interactiveUIImportPromise) {
    interactiveUIImportPromise = Promise.all([
      import('../../ink/layout/yoga.js'),
      import('../../interactiveCli.js'),
    ])
      .then(([yogaModule, interactiveModule]) => ({
        ensureYogaLoaded: yogaModule.ensureYogaLoaded,
        startInteractiveUI: interactiveModule.startInteractiveUI,
      }))
      .catch((error) => {
        interactiveUIImportPromise = undefined;
        throw error;
      });
  }
  return interactiveUIImportPromise;
}
