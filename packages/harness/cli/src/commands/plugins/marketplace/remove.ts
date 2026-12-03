/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import chalk from 'chalk';
import { resolveCommandSettings } from '../../../config/createCliSettingsService.js';
import { Command, Option } from '@commander-js/extra-typings';
import { getErrorMessage, sessionLogger } from '@qwen-code/core';
import {
  createCorePluginManager,
  type PluginCliScope,
} from '@qwen-code/core/plugin-management';
import type { PluginManagerFactory } from '@qwen-code/core';

// 【補足】このファイルの役割: `qwen plugins marketplace remove <name> [--scope]`（別名 `rm`）の実装。
// 設定ファイルからマーケットプレイスの宣言を取り除く。marketplace/index.ts から登録される。
// 実処理は core の pluginManagement.ts の removeMarketplaceForCommand()。
// --scope を省略すると全スコープから削除し、指定すると該当スコープからのみ削除する
// （他のスコープにも宣言が残る場合は、インストール済みプラグインは保持される）。

// 【補足】remove コマンドの本体。pluginManagerFactory が渡されればそれでプラグイン管理を生成する
// （createPluginsCommand() 経由で外部から注入できる唯一のサブコマンド）。
async function handleMarketplaceRemove(args: {
  name: string;
  scope?: PluginCliScope;
  pluginManagerFactory?: PluginManagerFactory;
}) {
  const { removeMarketplaceForCommand } = await import(
    '@qwen-code/core/plugin-management'
  );

  try {
    const settings = await resolveCommandSettings();
    process.stdout.write(
      args.scope
        ? `Removing marketplace "${args.name}" from ${args.scope} settings...\n`
        : `Removing marketplace "${args.name}"...\n`,
    );
    // 【補足】createCorePluginManager() で設定に紐づくプラグイン管理を作り、明示的に渡している。
    const message = await removeMarketplaceForCommand({
      settings,
      name: args.name,
      scope: args.scope,
      manager: createCorePluginManager(settings, {
        factory: args.pluginManagerFactory,
      }),
    });
    process.stdout.write(chalk.green(message) + '\n');
  } catch (error) {
    // 【補足】失敗時はエラーを表示し、終了コンテキストを記録して終了コード 1 で終了する。
    process.stderr.write(chalk.red(getErrorMessage(error)) + '\n');
    sessionLogger.setExitContext({
      reason: 'fatal_error',
      exit_code: 1,
      message: 'Marketplace remove failed',
      source: 'plugins.marketplace.remove',
      error_name: error instanceof Error ? error.name : undefined,
      error_stack: error instanceof Error ? error.stack : undefined,
    });
    process.exit(1);
  }
}

// 【補足】commander の `marketplace remove` サブコマンド定義。managerOptions は index.ts から受け取る。
export function createMarketplaceRemoveCommand(managerOptions?: {
  pluginManagerFactory?: PluginManagerFactory;
}) {
  return new Command('remove')
    .alias('rm')
    .description('Remove a configured marketplace.')
    .argument('<name>', 'Name of the marketplace to remove.')
    .addOption(
      new Option(
        '--scope <scope>',
        'Remove the marketplace declaration from a specific settings scope: user, project, or local. Omit to remove it from every scope.',
      ).choices(['user', 'project', 'local'] as const),
    )
    .action(async (name, options) => {
      const { normalizePluginScope } = await import(
        '@qwen-code/core/plugin-management'
      );
      const { exitCli } = await import('../../../utils/exitCli.js');
      await handleMarketplaceRemove({
        name,
        pluginManagerFactory: managerOptions?.pluginManagerFactory,
        scope: options.scope ? normalizePluginScope(options.scope) : undefined,
      });
      await exitCli();
    });
}
