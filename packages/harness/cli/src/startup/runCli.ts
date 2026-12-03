/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { checkWorkingDirectory } from './checkWorkingDirectory.js';
import { initializeSessionConfigHome } from './sessionConfigHome.js';
import { applyConfigDirFlagFromArgv } from '../config/configDirFlag.js';

import type { AppPlugin } from '../app-plugins/types.js';
import type { EntryFramework } from '../framework/entryFramework.js';
import type { CliFrameworkFactory } from './frameworkFactory.js';

// 【補足】このファイルの役割: CLI プロセスの最上位エントリー関数 runCli() と、
// main() から漏れた例外を処理して終了コードを決める handleMainError() を提供する。
// 呼び出し元: packages/qwen/src/main.ts（公開版 CLI のエントリー）。商用版などの製品ホストも
// packages/harness/cli/index.ts 経由で runCli() を呼び、CliOptions で既定値を差し替える。
// 実処理は packages/harness/cli/src/qwen.tsx の main()（動的 import）。

/** Dependencies supplied directly by the product entry; omitted fields use public defaults. */
// 製品のエントリーから直接渡す依存先。省略したフィールドには公開版の既定値を使う。
export interface CliOptions {
  /** CLI entry selects `qoder-oauth`; commercial entries keep the Qoder default. */
  // CLI のエントリーでは `qoder-oauth` を選ぶ。商用側のエントリーは Qoder の既定値を使う。
  defaultAuthType?: string;
  /** Product default themes used when ui.theme is unset or auto. */
  // ui.theme が未設定または auto の場合に使う、製品の既定のテーマ。
  defaultThemePair?: { readonly dark?: string; readonly light?: string };
  prepareSettings?: () => (() => void) | Promise<() => void>;
  declarations?: (
    getFramework: () => EntryFramework,
  ) =>
    | ReadonlyArray<
        Pick<
          AppPlugin,
          'getTerminalCommands' | 'getRootOptions' | 'resolveTerminalCommands'
        >
      >
    | Promise<
        ReadonlyArray<
          Pick<
            AppPlugin,
            'getTerminalCommands' | 'getRootOptions' | 'resolveTerminalCommands'
          >
        >
      >;
  createFramework?: CliFrameworkFactory;
  /**
   * 产品把自身错误形态转译成 CLI 的致命错误。未提供时原样透传——CLI 不认识
   * 任何产品的认证或领域错误类型。异步是为了让产品按需加载自己的模块。
   *
   * 日本語
   * 製品が自分のエラー形式を CLI の致命的エラー（FatalError）に変換する。未指定なら
   * そのまま渡す。CLI はどの製品の認証エラーやドメインエラーの型も知らないため。
   * 非同期なのは、製品が自分のモジュールを必要時に読み込めるようにするため。
   */
  translateFatalError?: (error: unknown) => unknown | Promise<unknown>;
}

// 【補足】処理の流れ:
// 1. core と cleanup を動的 import（起動時に読み込まず、エラー時だけ読む）。
// 2. 製品の translateFatalError があれば先に変換する。
// 3. FatalError 系なら赤字（NO_COLOR 環境変数があれば色なし）でメッセージを出し、
//    サブクラスに応じた終了理由と終了コードで gracefulExit()。
// 4. それ以外の想定外エラーはスタックトレースを出して終了コード 1 で終了。
// 配列の分割代入 `const [{...}, {...}] = await Promise.all([...])` で 2 つの import 結果を同時に受け取る。
async function handleMainError(
  error: unknown,
  translateFatalError?: (error: unknown) => unknown | Promise<unknown>,
): Promise<never> {
  const [
    {
      FatalError,
      FatalAuthenticationError,
      FatalInputError,
      FatalConfigError,
      FatalCancellationError,
      writeToStderr,
      sessionLogger,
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
    writeToStderr(errorMessage + '\n');

    // Map FatalError subclasses to specific exit reasons
    // FatalError のサブクラスを、それぞれに対応する終了理由に変換する。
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
      source: 'index.main.catch',
      error_name: displayError.name,
      error_stack: displayError.stack,
    });
    return gracefulExit(displayError.exitCode, {
      exitReason:
        displayError instanceof FatalCancellationError ? 'user_quit' : 'error',
    });
  }

  writeToStderr('An unexpected critical error occurred:');
  if (error instanceof Error) {
    writeToStderr(error.stack + '\n');
  } else {
    writeToStderr(String(error) + '\n');
  }
  sessionLogger.setExitContext({
    reason: 'uncaught_exception',
    exit_code: 1,
    message: 'An unexpected critical error occurred in main()',
    source: 'index.main.catch',
    error_name: error instanceof Error ? error.name : undefined,
    error_stack: error instanceof Error ? error.stack : undefined,
  });
  return gracefulExit(1, { exitReason: 'error' });
}

/** Resolve process configuration before importing Core or product modules. */
// Core や製品モジュールを読み込む前にプロセス設定を確定する。
export async function runCli(options: CliOptions = {}): Promise<void> {
  // 【補足】内部用の特殊モード: 自分自身を「プロセスガード」として起動された場合は、
  // core が文字列で提供するガード処理を new Function() で実行して即座に戻る（通常の CLI は起動しない）。
  // packages/harness/core/src/services/detachedProcessGuard.ts が、Bun でコンパイルされた単一実行
  // ファイルでは `--eval` が使えないため、この引数付きで自分自身を起動する。ホストが消えたときに
  // 切り離された（detached）子プロセスを後始末する見張り役のプロセス。
  if (process.argv[2] === '--internal-process-guard') {
    const { DETACHED_PROCESS_GUARD_SOURCE } = await import(
      '@qwen-code/core/process-guard'
    );
    new Function(DETACHED_PROCESS_GUARD_SOURCE)();
    return;
  }
  // 【補足】作業ディレクトリの確認 → --config-dir フラグの反映 → セッション用設定ホームの初期化、
  // の順に「core を読み込む前に決めるべきプロセス設定」を確定してから main() を読み込む。
  if (!checkWorkingDirectory()) return;
  applyConfigDirFlagFromArgv(process.argv);
  try {
    await initializeSessionConfigHome();
    const { main } = await import('../qwen.js');
    await main(options);
  } catch (error) {
    await handleMainError(error, options.translateFatalError);
  }
}
