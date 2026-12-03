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

// 【補足】このファイルの役割: `qwen plugins uninstall <plugin> [--scope] [--keep-data] [--json]`
// （別名 `remove` / `rm`）の実装。plugins/index.ts から登録される。
// 実処理は core の pluginManagement.ts の uninstallPluginForCommand()。指定スコープからだけ外れる場合と、
// どのスコープにも残らず完全に削除される場合（fullyRemoved）がある。
// 他のプラグインが依存している場合は reverseDependents として警告が返る。

// 【補足】keepData はプラグインのデータディレクトリを残すかどうか。
interface UninstallArgs {
  plugin: string;
  scope: PluginCliScope;
  keepData?: boolean;
  json?: boolean;
}

// 【補足】uninstall コマンドの本体。install.ts と同様に、テキスト／JSON の 2 つの出力モードを持つ。
export async function handleUninstall(args: UninstallArgs) {
  const { inferPluginErrorCode, uninstallPluginForCommand } = await import(
    '@qwen-code/core/plugin-management'
  );

  const json = !!args.json;

  try {
    const { plugin, scope } = args;
    const settings = await resolveCommandSettings();
    // 【補足】JSON モードでは stdout を JSON 1 行だけにするため、進捗メッセージを出さない。
    if (!json) {
      process.stdout.write(
        `Uninstalling plugin "${plugin}" from scope "${scope}"...\n`,
      );
    }
    const result = await uninstallPluginForCommand({
      plugin,
      scope,
      settings,
      keepData: args.keepData,
    });
    if (json) {
      process.stdout.write(
        JSON.stringify({
          ok: true,
          pluginId: result.pluginId,
          fullyRemoved: result.fullyRemoved,
          reverseDependents: result.reverseDependents,
        }) + '\n',
      );
    } else {
      process.stdout.write(chalk.green(result.message) + '\n');
    }
  } catch (error) {
    // 【補足】JSON モードではエラーも stdout に { error, code, message } で出し、呼び出し側が解析できるようにする。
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
      message: 'Plugin uninstall failed',
      source: 'plugins.uninstall',
      error_name: error instanceof Error ? error.name : undefined,
      error_stack: error instanceof Error ? error.stack : undefined,
    });
    process.exit(1);
  }
}

// 【補足】commander の `uninstall` サブコマンド定義。`.alias()` を複数回呼ぶと複数の別名を登録できる。
export function createUninstallCommand() {
  return new Command('uninstall')
    .alias('remove')
    .alias('rm')
    .description('Uninstall a plugin.')
    .argument('<plugin>', 'Plugin name to uninstall.')
    .addOption(
      new Option(
        '-s, --scope <scope>',
        'Scope to uninstall from: "user" (global, default), "project" (shared, committed to VCS), or "local" (personal, not committed).',
      )
        .choices(['user', 'project', 'local'] as const)
        .default('user'),
    )
    .option('--keep-data', 'Preserve the plugin data directory.', false)
    .option('--json', 'Output as JSON.', false)
    .action(async (plugin, options) => {
      const { normalizePluginScope } = await import(
        '@qwen-code/core/plugin-management'
      );
      const { exitCli } = await import('../../utils/exitCli.js');
      await handleUninstall({
        plugin,
        scope: normalizePluginScope(options.scope),
        keepData: options.keepData as boolean | undefined,
        json: options.json as boolean | undefined,
      });
      await exitCli();
    });
}
