/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Command } from '@commander-js/extra-typings';
import { createListCommand } from './list.js';
import { createValidateCommand } from './validate.js';
import { createInstallCommand } from './install.js';
import { createUninstallCommand } from './uninstall.js';
import { createUpdateCommand } from './update.js';
import { createEnableCommand } from './enable.js';
import { createDisableCommand } from './disable.js';
import { createMarketplaceCommand } from './marketplace/index.js';
import type { PluginManagerFactory } from '@qwen-code/core';

// 【補足】このファイルの役割: `qwen plugins`（別名 `qwen plugin`）コマンドグループの組み立て。
// list / validate / install / uninstall / enable / disable / update / marketplace の
// 各サブコマンドを登録する。commands/index.ts で `program.addCommand(createPluginsCommand())`
// として登録される（明示的なヘッドレス実行でない場合のみ）。

// 【補足】options.pluginManagerFactory はマーケットプレイス系コマンドに渡すプラグイン管理の生成関数。
// 主にテストや別製品からの差し替え用と思われる【推測】。
export function createPluginsCommand(options?: {
  pluginManagerFactory?: PluginManagerFactory;
}): Command {
  const cmd = new Command('plugins')
    .alias('plugin')
    .description('Manage plugins');

  // 【補足】preAction フックはサブコマンドの action が実行される直前に呼ばれる。
  // core が coreEvents 経由で出す出力（Output イベント）を stdout/stderr に流すリスナーを登録し、
  // それまでにバッファされていた出力をまとめて書き出す（utils/outputListeners.ts）。
  cmd.hook('preAction', async () => {
    const { initializeOutputListenersAndFlush } = await import(
      '../../utils/outputListeners.js'
    );
    initializeOutputListenersAndFlush();
  });

  cmd.addCommand(createListCommand());
  cmd.addCommand(createValidateCommand());
  cmd.addCommand(createInstallCommand());
  cmd.addCommand(createUninstallCommand());
  cmd.addCommand(createEnableCommand());
  cmd.addCommand(createDisableCommand());

  cmd.addCommand(createUpdateCommand());
  cmd.addCommand(createMarketplaceCommand(options));

  // 【補足】サブコマンドなしで `qwen plugins` だけを実行した場合はヘルプを表示して正常終了する。
  cmd.action(async () => {
    const { exitCli } = await import('../../utils/exitCli.js');
    cmd.outputHelp();
    await exitCli(0);
  });

  return cmd;
}
