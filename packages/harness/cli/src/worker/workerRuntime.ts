/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { parentPort, workerData } from 'node:worker_threads';
import { applyConfigDirFlagFromArgv } from '../config/configDirFlag.js';
import { initializeSessionConfigHome } from '../startup/sessionConfigHome.js';
import type { CliOptions } from '../startup/runCli.js';

// 【補足】このファイルの役割: CLI を「Worker 形態」で起動するためのランタイム。
// Node の worker_threads スレッド、または SDK デーモンの子プロセスとして動くときのエントリー処理を担う。
// - runWorkerCli(): 公開エントリー。ホスト（親）からの終了要求メッセージを受け付け、run() で本体を起動する。
// - run(): cwd 互換処理（workerCwdShim.ts）→ 設定ホーム初期化 → src/qwen.js の main() の順に起動する。
// - handleFatalStartupError(): 起動中の致命的エラーを stderr に出し、終了理由を記録して終了する。
// 呼び出し元: パッケージ直下の worker.ts（`@qwen-code/cli/worker` として公開）や製品側のホスト。

/** worker 宿主握手：请求关闭与回执的消息类型（中立契约）。 （日本語訳: Worker とホストのハンドシェイクで使う「終了要求」と「終了受付の返答」のメッセージ種別。製品に依存しない中立な取り決め。） */
export const WORKER_CLOSE_REQUEST = 'runtime.close';
export const WORKER_CLOSING_RESPONSE = 'runtime.closing';

/** 产品把自身错误形态转译成 CLI 的致命错误；缺省原样透传。 （日本語訳: 製品側が独自のエラー形式を CLI の致命的エラー（FatalError）に変換するための関数。未指定ならエラーをそのまま扱う。） */
// 【補足】NonNullable<T> は T から null/undefined を除いた型。CliOptions['translateFatalError'] は省略可能なプロパティの型を取り出している。
type TranslateFatalError = NonNullable<CliOptions['translateFatalError']>;

/**
 * 宿主对 worker 启动契约的适配。缺省即中立契约，产品宿主可翻译成自己的 wire 形状。
 *
 * 日本語
 * ホストが Worker の起動時の取り決めを調整するための設定。指定しなければ中立な既定値を使い、
 * 製品側のホストは自分の通信形式（wire 形式）に合わせて読み替えられる。
 */
export interface WorkerLaunchOverrides {
  /** 覆盖 worker_threads 的 workerData（例如翻译成 { workerRuntime: { cwd } }）。 （日本語訳: worker_threads の workerData を上書きする。例: `{ workerRuntime: { cwd } }` の形に変換したもの。） */
  readonly workerData?: unknown;
  /** 宿主请求关闭的消息类型。 （日本語訳: ホストが終了を要求するときのメッセージ種別。） */
  readonly closeRequestType?: string;
  /** worker 回执关闭的消息类型。 （日本語訳: Worker が終了要求を受け付けたと返すときのメッセージ種別。） */
  readonly closingResponseType?: string;
}

// 【補足】起動中に投げられたエラーの最終処理。戻り値型 Promise<never> は「正常に戻らない」（必ず終了する）ことを示す。
// 1. 必要なモジュールを動的 import（Promise.all で並列読み込み）。起動失敗時にしか使わないため遅延読み込みしている。
// 2. translateFatalError があれば製品固有のエラーを変換。
// 3. FatalError 系なら赤字メッセージを出し、種類に応じた終了理由（auth_error など）を sessionLogger に記録して exitCode で終了。
// 4. それ以外は想定外エラーとしてスタックトレースを出力し、終了コード 1 で終了。
async function handleFatalStartupError(
  error: unknown,
  translateFatalError?: TranslateFatalError,
): Promise<never> {
  const [
    {
      FatalAuthenticationError,
      FatalCancellationError,
      FatalConfigError,
      FatalError,
      FatalInputError,
      sessionLogger,
      writeToStderr,
    },
    { gracefulExit },
  ] = await Promise.all([
    import('@qwen-code/core'),
    import('../utils/cleanup.js'),
  ]);

  const displayError = translateFatalError
    ? await translateFatalError(error)
    : error;

  if (displayError instanceof FatalError) {
    let errorMessage = displayError.message;
    if (!process.env['NO_COLOR']) {
      errorMessage = `\x1b[31m${errorMessage}\x1b[0m`;
    }
    writeToStderr(`${errorMessage}\n`);

    let reason:
      | 'auth_error'
      | 'input_error'
      | 'config_error'
      | 'cancelled'
      | 'fatal_error' = 'fatal_error';
    if (displayError instanceof FatalAuthenticationError) {
      reason = 'auth_error';
    } else if (displayError instanceof FatalInputError) {
      reason = 'input_error';
    } else if (displayError instanceof FatalConfigError) {
      reason = 'config_error';
    } else if (displayError instanceof FatalCancellationError) {
      reason = 'cancelled';
    }

    sessionLogger.setExitContext({
      reason,
      exit_code: displayError.exitCode,
      message: displayError.message,
      source: 'workerRuntime.main.catch',
      error_name: displayError.name,
      error_stack: displayError.stack,
    });
    return gracefulExit(displayError.exitCode, {
      exitReason: 'error',
    });
  }

  writeToStderr('An unexpected critical error occurred:');
  if (error instanceof Error) {
    writeToStderr(`${error.stack}\n`);
  } else {
    writeToStderr(`${String(error)}\n`);
  }
  sessionLogger.setExitContext({
    reason: 'uncaught_exception',
    exit_code: 1,
    message: 'An unexpected critical error occurred in worker runtime main()',
    source: 'workerRuntime.main.catch',
    error_name: error instanceof Error ? error.name : undefined,
    error_stack: error instanceof Error ? error.stack : undefined,
  });
  return gracefulExit(1, { exitReason: 'error' });
}

// 【補足】Worker 本体の起動手順。順序が重要:
//   1. cwd 互換処理を最初に組み込む（失敗したら stderr に出して即終了）。workerData はホスト指定があればそれを優先。
//   2. 設定ホーム（~/.qwen 相当）を初期化。
//   3. Core を読み込み、切り離された子プロセスの監視（enableDetachedProcessGuard）を有効化。
//   4. 本体 src/qwen.js を動的 import して main() を実行（起動時間計測付き）。
// import を関数内で動的に行うのは、手順 1 より前に Core が読み込まれて誤った cwd を記憶するのを防ぐため。
async function run(
  options: CliOptions,
  launch: WorkerLaunchOverrides | undefined,
): Promise<void> {
  const { installWorkerCwdShim } = await import('./workerCwdShim.js');
  try {
    installWorkerCwdShim({ workerData: launch?.workerData ?? workerData });
  } catch (error) {
    process.stderr.write(
      `[worker-runtime] Failed to initialize worker cwd: ${
        error instanceof Error ? error.message : String(error)
      }
`,
    );
    process.exit(1);
  }

  // Worker cwd must be installed before Core consumers capture process paths.
  // Core を使うモジュールがプロセスのパスを取得する前に、Worker の cwd を設定する必要がある。
  await initializeSessionConfigHome();
  const { traceStartupStepAsync, enableDetachedProcessGuard } = await import(
    '@qwen-code/core'
  );
  enableDetachedProcessGuard();
  const { main } = await traceStartupStepAsync(
    'worker.import_main',
    () => import('../qwen.js'),
  );
  await main(options);
}

/** Supports both Node Worker threads and SDK daemon child processes. */
// Node の Worker スレッドと SDK デーモンの子プロセスに対応する。
export async function runWorkerCli(
  options: CliOptions = {},
  launch?: WorkerLaunchOverrides,
): Promise<void> {
  // 【補足】処理の流れ:
  //   1. コマンドライン引数の設定ディレクトリ指定を反映。
  //   2. ホスト（parentPort = 親スレッドとの通信口）から終了要求メッセージを受けたら、
  //      終了受付（closing）とクリーンアップのタイムアウト値を返信してから gracefulExit で後片付けして終了する。
  //      closing フラグで二重終了を防ぐ。
  //   3. parentPort.unref() で、通信口が開いているだけではプロセス（スレッド）が終了を妨げないようにする。
  //   4. run() で本体を起動し、例外は handleFatalStartupError で処理する。
  // parentPort はメインスレッドや通常プロセスでは null なので `?.` で安全に呼んでいる。
  applyConfigDirFlagFromArgv(process.argv);
  let closing = false;
  const closeFromHost = (message: unknown): void => {
    if (
      typeof message !== 'object' ||
      message === null ||
      !('type' in message) ||
      message.type !== (launch?.closeRequestType ?? WORKER_CLOSE_REQUEST)
    )
      return;
    if (closing) return;
    closing = true;
    void import('../utils/cleanup.js')
      .then(({ gracefulExit, getExitCleanupTimeoutMs }) => {
        parentPort?.postMessage({
          type: launch?.closingResponseType ?? WORKER_CLOSING_RESPONSE,
          timeoutMs: getExitCleanupTimeoutMs(),
        });
        return gracefulExit(
          typeof process.exitCode === 'number' ? process.exitCode : 0,
          { exitReason: 'natural_end' },
        );
      })
      .catch(async (error: unknown) => {
        // The cleanup module itself may have failed to load. Do not create an
        // unobserved rejection or report successful shutdown to the host.
        // 後片付けのモジュール自体を読み込めなかった可能性がある。
        // 未処理の Promise 拒否を起こさず、終了成功と誤ってホストに伝えない。
        try {
          const { runLogger } = await import('@qwen-code/core');
          runLogger.error('[worker-runtime] host shutdown failed', {
            error,
          });
        } finally {
          process.exit(1);
        }
      });
  };
  parentPort?.on('message', closeFromHost);
  parentPort?.unref();
  try {
    await run(options, launch);
  } catch (error) {
    await handleFatalStartupError(error, options.translateFatalError);
  }
}
