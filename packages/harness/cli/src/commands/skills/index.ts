/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Command } from '@commander-js/extra-typings';
import { createListCommand } from './list.js';
import { createEnableCommand } from './enable.js';
import { createDisableCommand } from './disable.js';
import { createInstallCommand } from './install.js';
import { createLinkCommand } from './link.js';
import { createUninstallCommand } from './uninstall.js';

// 【補足】このファイルの役割: `qwen skills`（別名 `qwen skill`）コマンドグループの組み立て。
// list / enable / disable / install / link / uninstall を登録する。
// commands/index.ts で `createSkillsCommand()`（提供者なし）として登録されるほか、
// cli/plugin-commands.ts から外部（別製品など）向けにも export され、そちらでは
// getManagedResourcesProvider（管理リソース提供者の取得関数）を渡して使われる【推測】。
// 提供者は enable / disable にだけ渡される。

export function createSkillsCommand(
  getManagedResourcesProvider?: () => Promise<
    import('@qwen-code/core').ManagedResourcesProvider | undefined
  >,
): Command {
  const cmd = new Command('skills')
    .alias('skill')
    .description('Manage agent skills.');

  // 【補足】サブコマンド実行直前に、coreEvents の出力イベントを stdout/stderr に流すリスナーを登録し、
  // バッファ済みの出力を書き出す。emitFeedback() による結果表示はこれが無いと端末に出ない。
  cmd.hook('preAction', async () => {
    const { initializeOutputListenersAndFlush } = await import(
      '../../utils/outputListeners.js'
    );
    initializeOutputListenersAndFlush();
  });

  cmd.addCommand(createListCommand());
  cmd.addCommand(createEnableCommand(getManagedResourcesProvider));
  cmd.addCommand(createDisableCommand(getManagedResourcesProvider));
  cmd.addCommand(createInstallCommand());
  cmd.addCommand(createLinkCommand());
  cmd.addCommand(createUninstallCommand());

  // 【補足】サブコマンド無しで実行された場合はヘルプを表示して正常終了する。
  cmd.action(async () => {
    const { exitCli } = await import('../../utils/exitCli.js');
    cmd.outputHelp();
    await exitCli(0);
  });

  return cmd;
}
