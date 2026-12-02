/**
 * @license
 * Copyright 2026 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createDebugLogger,
  IdeClient,
  initializeTelemetry,
  type Config,
} from '@qwen-code/qwen-code-core';
import type { LoadedSettings } from '../config/settings.js';
import { preconnectApi } from '../utils/apiPreconnect.js';
import { AppEvent, appEvents } from '../utils/events.js';
import { recordStartupEvent } from '../utils/startupProfiler.js';
import {
  CUSTOM_SANDBOX_IMAGE_ENV_VAR,
  HOST_UPDATE_RELAUNCH_ENV_VAR,
  SKIP_UPDATE_CHECK_ENV_VAR,
  requestUpdateOnExit,
} from '../utils/processUtils.js';

const debugLogger = createDebugLogger('STARTUP_PREFETCH');

const DEFERRED_IDE_CONNECT_TIMEOUT_MS = 15_000;

const earlyStarted = new WeakSet<Config>();
const postRenderStarted = new WeakSet<Config>();

/**
 * Bounds optional startup work without cancelling the underlying promise.
 *
 * The original promise can still complete after the timeout branch wins the
 * race. We keep observing that late result so a late IDE success can be cleaned
 * up and a late rejection does not become an unhandled rejection.
 *
 * 日本語
 * 起動時の任意の処理に待機時間の上限を設ける。元の Promise はキャンセルしない。
 * タイムアウトの方が先に完了しても、元の Promise は後から完了できる。その結果の監視を続け、IDE 接続が遅れて成功した場合は片付け、遅れて失敗した場合は未処理の拒否を防ぐ。
 */
function withTimeout<T>(
  promise: Promise<T>,
  name: string,
  timeoutMs: number,
  onTimeout: () => Promise<void> | void = () => {},
): Promise<T> {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const runTimeoutCleanup = () => {
    void Promise.resolve()
      .then(onTimeout)
      .catch((err) => {
        debugLogger.debug(`${name} timeout cleanup failed:`, err);
      });
  };
  const timeout = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => {
      timedOut = true;
      runTimeoutCleanup();
      reject(new Error(`${name} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timeoutId.unref?.();
  });

  // This rejection handler intentionally mirrors `catch()`: it handles the
  // underlying promise if it rejects after the timeout has already been reported.
  //
  // 日本語
  // この拒否ハンドラーは意図的に `catch()` と同じ役割を持つ。
  // タイムアウトを報告した後に元の Promise が失敗した場合に処理する。
  void promise.then(
    () => {
      if (timedOut) {
        runTimeoutCleanup();
      }
    },
    (err) => {
      if (timedOut) {
        debugLogger.debug(`${name} underlying error after timeout:`, err);
      }
    },
  );

  return Promise.race([promise, timeout]).finally(() => {
    if (timeoutId) {
      clearTimeout(timeoutId);
    }
  });
}

/**
 * Starts a best-effort startup task without adding it to the caller's
 * critical path. Failures are recorded for diagnostics and otherwise
 * swallowed so optional prefetch work cannot break REPL startup.
 *
 * 日本語
 * 呼び出し元の起動に必須の経路から外して、可能な範囲で起動時の処理を始める。
 * 失敗は診断用に記録する。任意の先読み処理が REPL の起動を妨げないようにする。
 */
function runDeferredTask(name: string, task: () => Promise<void> | void): void {
  recordStartupEvent('startup_prefetch_started', { name });
  void Promise.resolve()
    .then(task)
    .then(() => {
      recordStartupEvent('startup_prefetch_completed', { name });
    })
    .catch((err) => {
      recordStartupEvent('startup_prefetch_failed', { name });
      debugLogger.warn(`${name} failed:`, err);
    });
}

/**
 * Keeps deferred IDE timeout semantics consistent with the visible failure UI.
 *
 * A deferred IDE connection cannot be aborted directly, so on timeout we close
 * the singleton client. If the original connect later succeeds, `withTimeout`
 * invokes this cleanup again to avoid leaving an active IDE connection behind a
 * stale startup failure state.
 *
 * 日本語
 * 遅延させた IDE 接続がタイムアウトした際の処理を、画面に出す失敗の状態と一致させる。
 * 遅延した接続は直接中断できないため、タイムアウトしたら単一のクライアントを閉じる。元の接続が後から成功した場合は `withTimeout` が再び片付けを呼び出し、画面が接続失敗を示したまま裏で IDE 接続が動く状態を防ぐ。
 */
async function disconnectIdeAfterDeferredTimeout(): Promise<void> {
  const ideClient = await IdeClient.getInstance();
  await ideClient.disconnect();
}

/**
 * Starts pre-render startup prefetches that benefit from maximum lead time.
 *
 * This runs after `loadCliConfig()` has produced a Config, but before
 * `initializeApp()` and UI rendering. Keep this phase limited to work that is
 * cheap to start, independent of Ink/React, and safe to ignore on failure.
 *
 * 日本語
 * 画面を出すより早く始めると効果のある先読みを開始する。
 * `loadCliConfig()` が Config を作った後、`initializeApp()` と画面描画の前に実行する。この段階では、起動コストが小さく、Ink や React に依存せず、失敗しても起動を続けられる処理だけを行う。
 */
export function startEarlyStartupPrefetches(config: Config): void {
  if (earlyStarted.has(config)) return;
  earlyStarted.add(config);

  try {
    const modelsConfig = config.getModelsConfig();
    const authType = modelsConfig.getCurrentAuthType();
    const resolvedBaseUrl = modelsConfig.getGenerationConfig().baseUrl;
    const proxy = config.getProxy();
    preconnectApi(authType, { resolvedBaseUrl, proxy });
  } catch (error) {
    debugLogger.debug(
      `Preconnect skipped due to error getting authType: ${error}`,
    );
  }
}

export const UPDATE_CHECK_DELAY_MS = 3_000;

/**
 * Starts post-render startup prefetches for ordinary interactive TUI sessions.
 *
 * This runs immediately after Ink's `render()` returns (`first_paint`). Tasks
 * here may load heavier modules or perform network/IPC work, but they must not
 * affect `startInteractiveUI()` success. `connectIde` is opt-in so headless,
 * stream-json, and ACP/Zed paths can keep their awaited IDE startup semantics.
 *
 * 日本語
 * 通常の対話 TUI セッションで、初回描画後の先読みを開始する。
 * Ink の `render()` が返った直後（`first_paint`）に実行する。重いモジュールの読み込みやネットワーク・IPC は可能だが、`startInteractiveUI()` の成否には影響させない。`connectIde` は明示的に指定した場合だけ有効にする。headless、stream-json、ACP/Zed で IDE の起動を待つ既存の動作を維持するためである。
 */
export function startPostRenderPrefetches(
  config: Config,
  settings: LoadedSettings,
  options: { connectIde?: boolean; initializeTelemetry?: boolean } = {},
): void {
  if (postRenderStarted.has(config)) return;
  postRenderStarted.add(config);

  if (
    settings.merged.general?.enableAutoUpdate !== false &&
    process.env[SKIP_UPDATE_CHECK_ENV_VAR] !== 'true' &&
    !process.env[CUSTOM_SANDBOX_IMAGE_ENV_VAR]
  ) {
    runDeferredTask('update_check', async () => {
      // The check spawns npm (a second Node process); keep it off the
      // window where the session is still starting up.
      //
      // 日本語
      // 確認処理は npm を起動するため、別の Node プロセスが必要になる。
      // セッションの起動中にはこの負荷を加えない。
      await new Promise<void>((resolve) => {
        setTimeout(resolve, UPDATE_CHECK_DELAY_MS).unref?.();
      });
      const [
        { checkForUpdatesDetailed, describeUpdateCheckFailure },
        { handleAutoUpdate },
        { getInstallationInfo },
        { updateEventEmitter },
        { t },
      ] = await Promise.all([
        import('../ui/utils/updateCheck.js'),
        import('../ui/handleAutoUpdate.js'),
        import('../utils/installationInfo.js'),
        import('../utils/updateEventEmitter.js'),
        import('../i18n/index.js'),
      ]);
      // The startup check is best-effort background work: surface failures as
      // a soft warning with the concrete reason instead of an alarming error
      // (#7049), while keeping the failure visible (#6857).
      //
      // 日本語
      // 起動時の更新確認は、可能な範囲で行うバックグラウンド処理である。
      // 失敗時は理由を添えた控えめな警告を出す（深刻なエラーに見せない。#7049）。
      // ただし失敗を見落とさないよう、通知は残す（#6857）。
      const updateCheckSkippedMessage = (error: unknown) =>
        t('Update check skipped ({{reason}}) — run /update to retry.', {
          reason: describeUpdateCheckFailure(error),
        });
      try {
        const result = await checkForUpdatesDetailed();
        if (result.status === 'update') {
          const projectRoot = config.getProjectRoot();
          const hostUpdateRelaunch = process.env[HOST_UPDATE_RELAUNCH_ENV_VAR];
          if (hostUpdateRelaunch === 'true') {
            updateEventEmitter.emit('update-info', {
              message: `${result.info.message}\n${t(
                'Run /update to install the update on the host.',
              )}`,
            });
            return;
          }
          if (hostUpdateRelaunch === 'false') {
            updateEventEmitter.emit('update-info', {
              message: `${result.info.message}\n${t(
                'Update Qwen Code on the host, then restart the sandbox.',
              )}`,
            });
            return;
          }
          const installationInfo = getInstallationInfo(projectRoot, true);
          if (installationInfo.packageManager === 'npm') {
            void handleAutoUpdate(result.info, settings, projectRoot);
            return;
          }
          if (
            installationInfo.updateCommand ||
            (installationInfo.isStandalone && installationInfo.standaloneDir)
          ) {
            if (requestUpdateOnExit()) {
              updateEventEmitter.emit('update-info', {
                message: `${result.info.message}\n${t(
                  'The update will be installed after you exit this session.',
                )}`,
              });
            } else {
              updateEventEmitter.emit('update-info', {
                message: `${result.info.message}\n${t(
                  'Run /update to install the update.',
                )}`,
              });
            }
          } else {
            void handleAutoUpdate(result.info, settings, projectRoot);
          }
        } else if (result.status === 'error') {
          updateEventEmitter.emit('update-failed', {
            message: updateCheckSkippedMessage(result.error),
            severity: 'warning',
          });
        }
      } catch (error) {
        updateEventEmitter.emit('update-failed', {
          message: updateCheckSkippedMessage(error),
          severity: 'warning',
        });
        throw error;
      }
    });
  }

  if (options.connectIde && config.getIdeMode()) {
    runDeferredTask('ide_connect', async () => {
      appEvents.emit(AppEvent.StartupIdeConnectionStatusChanged, {
        state: 'connecting',
      });
      try {
        const { connectIdeForStartup } = await import('../core/initializer.js');
        await withTimeout(
          connectIdeForStartup(config),
          'ide_connect',
          DEFERRED_IDE_CONNECT_TIMEOUT_MS,
          disconnectIdeAfterDeferredTimeout,
        );
        appEvents.emit(AppEvent.StartupIdeConnectionStatusChanged, {
          state: 'connected',
        });
      } catch (err) {
        appEvents.emit(AppEvent.StartupIdeConnectionStatusChanged, {
          state: 'failed',
          message: err instanceof Error ? err.message : String(err),
        });
        throw err;
      }
    });
  }

  if (options.initializeTelemetry) {
    runDeferredTask('telemetry_init', () => initializeTelemetry(config));
  }

  if (
    config.isInteractive() &&
    settings.merged.general?.batchAutoCollect !== false
  ) {
    // Collects `/batch-api` tasks of this project as they finish (and any
    // that finished while no session was open). HTTP only, no model call;
    // results arrive as info notices through the update-notice channel,
    // which defers them while a response is streaming.
    //
    // 日本語
    // このプロジェクトの `/batch-api` のタスクを、完了するたびに取り込む。
    // セッションを閉じている間に終わったタスクも対象。HTTP を使い、モデルは呼ばない。
    // 結果は更新通知の経路で情報として伝える。
    // 応答がストリーミング中なら通知を保留する。
    runDeferredTask('batch_auto_collect', async () => {
      const [
        { startBatchAutoCollect },
        { resolveEndpoint },
        { updateEventEmitter },
      ] = await Promise.all([
        import('../commands/batch-auto-collect.js'),
        import('../commands/batch.js'),
        import('../utils/updateEventEmitter.js'),
      ]);
      startBatchAutoCollect({
        projectRoot: config.getWorkingDir(),
        notify: (message) =>
          updateEventEmitter.emit('update-info', { message }),
        resolveEndpoint: () =>
          resolveEndpoint(process.env, {
            settings: settings.merged,
            warn: (message) => debugLogger.debug(message),
          }),
        log: (message) => debugLogger.debug(message),
      });
    });
  }

  if (config.isInteractive()) {
    runDeferredTask('background_housekeeping', async () => {
      const { startBackgroundHousekeeping } = await import(
        '../services/housekeeping/scheduler.js'
      );
      startBackgroundHousekeeping(config, settings);
    });
  }
}
