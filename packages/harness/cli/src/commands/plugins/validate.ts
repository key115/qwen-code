/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import chalk from 'chalk';
import { Command } from '@commander-js/extra-typings';
import { getErrorMessage, sessionLogger } from '@qwen-code/core';

// 【補足】このファイルの役割: `qwen plugins validate <path> [--json] [--strict]` の実装。
// ローカルのプラグインディレクトリまたはマニフェストを検証し、レポートを表示する。
// plugins/index.ts から登録され、検証は core の pluginManagement.ts の
// validatePluginReportForCommand()、整形は formatPluginValidationReport() が行う。
// 終了コードの意味: 0 = 合格、1 = 検証で不合格（--strict なら警告も不合格）、2 = 検証処理自体の失敗。

// 【補足】strict が true なら警告（warning）が 1 件でもあれば不合格扱いにする。
interface ValidateArgs {
  path: string;
  json?: boolean;
  strict?: boolean;
}

// 【補足】validate コマンドの本体。他のコマンドと違い process.exit() せず、終了コードを返す。
// 呼び出し側（createValidateCommand の action）が exitCli(exitCode) で終了する。
export async function handleValidate(args: ValidateArgs): Promise<number> {
  const {
    formatPluginValidationReport,
    validatePluginReportForCommand,
  } = await import('@qwen-code/core/plugin-management');
  const json = !!args.json;
  try {
    const report = await validatePluginReportForCommand(args.path);
    const strictRejected = !!args.strict && report.summary.warningCount > 0;
    const exitCode = report.valid && !strictRejected ? 0 : 1;

    // 【補足】JSON モードでは、検証自体が実行できた場合は合否に関係なく ok: true でレポート全体を出す
    // （合否は report.valid と終了コードで判断する）。schemaVersion は出力形式のバージョン。
    if (json) {
      process.stdout.write(
        JSON.stringify({ schemaVersion: 1, ok: true, report }) + '\n',
      );
    } else {
      const formatted = formatPluginValidationReport(report);
      const strictMessage = strictRejected
        ? '\nStrict validation failed because warnings were found.'
        : '';
      const output = formatted + strictMessage + '\n';
      if (exitCode === 0) {
        process.stdout.write(output);
      } else {
        process.stderr.write(chalk.red(output));
      }
    }

    if (exitCode !== 0) {
      sessionLogger.setExitContext({
        reason: 'fatal_error',
        exit_code: exitCode,
        message: 'Plugin validate rejected the plugin',
        source: 'plugins.validate',
      });
    }
    return exitCode;
  } catch (error) {
    // 【補足】ここに来るのは検証処理そのものが例外で失敗した場合（パスが読めない等）。終了コードは 2。
    const message = getErrorMessage(error);
    if (json) {
      process.stdout.write(
        JSON.stringify({
          schemaVersion: 1,
          ok: false,
          error: {
            code: 'plugin_validation_failed',
            message,
          },
        }) + '\n',
      );
    } else {
      process.stderr.write(chalk.red(message) + '\n');
    }
    sessionLogger.setExitContext({
      reason: 'fatal_error',
      exit_code: 2,
      message: 'Plugin validator failed',
      source: 'plugins.validate',
      error_name: error instanceof Error ? error.name : undefined,
      error_stack: error instanceof Error ? error.stack : undefined,
    });
    return 2;
  }
}

export function createValidateCommand() {
  return new Command('validate')
    .description('Validates a plugin from a local directory or manifest.')
    .argument('<path>', 'The path to a plugin directory or plugin manifest.')
    .option('--json', 'Output a structured validation report as JSON.', false)
    .option(
      '--strict',
      'Exit with status 1 when validation produces warnings.',
      false,
    )
    .action(async (pluginPath, options) => {
      const { exitCli } = await import('../../utils/exitCli.js');
      const exitCode = await handleValidate({
        path: pluginPath,
        json: options.json,
        strict: options.strict,
      });
      await exitCli(exitCode);
    });
}
