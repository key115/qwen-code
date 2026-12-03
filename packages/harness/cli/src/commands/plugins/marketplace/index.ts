/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Command } from '@commander-js/extra-typings';
import { createMarketplaceAddCommand } from './add.js';
import { createMarketplaceRemoveCommand } from './remove.js';
import { createMarketplaceListCommand } from './list.js';
import { createMarketplaceUpdateCommand } from './update.js';
import type { PluginManagerFactory } from '@qwen-code/core';

// 【補足】このファイルの役割: `qwen plugins marketplace`（別名 `mp`）コマンドグループの組み立て。
// add / remove / list / update の各サブコマンドを登録する。plugins/index.ts の
// createPluginsCommand() から `cmd.addCommand(createMarketplaceCommand(options))` で登録される。
// options（pluginManagerFactory）は remove サブコマンドにだけ渡される。

export function createMarketplaceCommand(options?: {
  pluginManagerFactory?: PluginManagerFactory;
}) {
  const cmd = new Command('marketplace')
    .alias('mp')
    .description('Manage plugin marketplaces.');

  cmd.addCommand(createMarketplaceAddCommand());
  cmd.addCommand(createMarketplaceRemoveCommand(options));
  cmd.addCommand(createMarketplaceListCommand());
  cmd.addCommand(createMarketplaceUpdateCommand());

  // 【補足】サブコマンド無しで実行された場合はヘルプを表示して正常終了する。
  cmd.action(async () => {
    const { exitCli } = await import('../../../utils/exitCli.js');
    cmd.outputHelp();
    await exitCli(0);
  });

  return cmd;
}
