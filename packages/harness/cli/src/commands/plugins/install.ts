/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import chalk from 'chalk';
import { resolveCommandSettings } from '../../config/createCliSettingsService.js';
import { Command, Option } from '@commander-js/extra-typings';
import { getErrorMessage, sessionLogger } from '@qwen-code/core';
import type { PluginCliScope } from '@qwen-code/core/plugin-management';

// 【補足】このファイルの役割: `qwen plugins install <plugin> [--scope] [--json]`（別名 `i`）の実装。
// マーケットプレイス上のプラグイン名、`plugin@marketplace`、HTTPS の .zip URL、ローカルディレクトリの
// いずれかを受け取りインストールする。createInstallCommand() は plugins/index.ts から登録される。
// インストール本体は core の pluginManagement.ts の installPluginForCommand() が行う。
// `--json` 指定時は機械可読な 1 行 JSON（成功/失敗とも stdout）を出力する。

// 【補足】scope は user（全体）/ project（リポジトリで共有、VCS にコミット）/ local（個人用、非コミット）。
interface InstallArgs {
  plugin: string;
  scope: PluginCliScope;
  json?: boolean;
}

// 【補足】install コマンドの本体。テキストモードでは進捗と結果を表示し、
// JSON モードでは { ok, pluginId, version, path } または { error, code, message } を 1 行で出す。
export async function handleInstall(args: InstallArgs) {
  const { inferPluginErrorCode, installPluginForCommand } = await import(
    '@qwen-code/core/plugin-management'
  );

  // 【補足】`!!` は値を真偽値（boolean）に変換する JavaScript の慣用句。undefined → false。
  const json = !!args.json;

  try {
    const { plugin, scope } = args;
    const settings = await resolveCommandSettings();
    // 【補足】JSON モードでは stdout を 1 行 JSON だけにするため、進捗メッセージは出さない。
    if (!json) {
      process.stdout.write(`Installing plugin "${plugin}"...\n`);
    }
    const result = await installPluginForCommand({ plugin, scope, settings });
    if (json) {
      process.stdout.write(
        JSON.stringify({
          ok: true,
          pluginId: result.pluginId,
          version: result.version,
          path: result.installPath,
        }) + '\n',
      );
    } else {
      process.stdout.write(chalk.green(result.message) + '\n');
    }
  } catch (error) {
    // 【補足】JSON モードではエラーも stdout に JSON で出す。code は inferPluginErrorCode() が
    // エラー種別やメッセージから推定する分類（plugin_not_found、plugin_manifest_invalid など）。
    if (json) {
      process.stdout.write(
        JSON.stringify({
          error: true,
          code: inferPluginErrorCode(error),
          message: getErrorMessage(error),
        }) + '\n',
      );
    } else {
      process.stderr.write(chalk.red(getErrorMessage(error)) + '\n');
    }
    sessionLogger.setExitContext({
      reason: 'fatal_error',
      exit_code: 1,
      message: 'Plugin install failed',
      source: 'plugins.install',
      error_name: error instanceof Error ? error.name : undefined,
      error_stack: error instanceof Error ? error.stack : undefined,
    });
    process.exit(1);
  }
}

// 【補足】commander の `install` サブコマンド定義。`--scope` の既定値は 'user'。
// action では normalizePluginScope() で値を検証・変換してから handleInstall() を呼ぶ。
export function createInstallCommand() {
  return new Command('install')
    .alias('i')
    .description(
      'Install a plugin from available marketplaces, a remote HTTPS .zip URL, or a local directory path.',
    )
    .argument(
      '<plugin>',
      'Plugin name, plugin@marketplace, remote HTTPS .zip URL, or local plugin directory path.',
    )
    .addOption(
      new Option(
        '-s, --scope <scope>',
        'Installation scope: "user" (global, default), "project" (shared, committed to VCS), or "local" (personal, not committed).',
      )
        .choices(['user', 'project', 'local'] as const)
        .default('user'),
    )
    .option('--json', 'Output as JSON.', false)
    .action(async (plugin, options) => {
      const { normalizePluginScope } = await import(
        '@qwen-code/core/plugin-management'
      );
      const { exitCli } = await import('../../utils/exitCli.js');
      await handleInstall({
        plugin,
        scope: normalizePluginScope(options.scope),
        json: options.json as boolean | undefined,
      });
      await exitCli();
    });
}
