/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen extensions <サブコマンド>` のトップレベル定義。
// install / uninstall / list / update / disable / enable / link / new / settings / sources の
// 各サブコマンド（./extensions/*.ts）を yargs に登録するだけで、処理本体は持たない。
// packages/cli/src/commands/register-top-level-commands.ts から動的 import（遅延読み込み）で登録される。
// なお対話 UI 内の `/extensions` スラッシュコマンドは別物（packages/cli/src/ui/commands/extensionsCommand.ts）。

import { commandMetadata } from './command-metadata.js';
import type { CommandModule } from 'yargs';
import { installCommand } from './extensions/install.js';
import { uninstallCommand } from './extensions/uninstall.js';
import { listCommand } from './extensions/list.js';
import { updateCommand } from './extensions/update.js';
import { disableCommand } from './extensions/disable.js';
import { enableCommand } from './extensions/enable.js';
import { linkCommand } from './extensions/link.js';
import { newCommand } from './extensions/new.js';
import { settingsCommand } from './extensions/settings.js';
import { sourcesCommand } from './extensions/sources.js';

// 【補足】CommandModule は yargs のコマンド定義オブジェクト（command/describe/builder/handler）。
// `...commandMetadata.extensions` はスプレッド構文で command 名と説明文を共通メタデータから取り込む。
// demandCommand(1, ...) によりサブコマンド無しの実行はエラー＋ヘルプ表示になる。
export const extensionsCommand: CommandModule = {
  ...commandMetadata.extensions,
  builder: (yargs) =>
    yargs
      .command(installCommand)
      .command(uninstallCommand)
      .command(listCommand)
      .command(updateCommand)
      .command(disableCommand)
      .command(enableCommand)
      .command(linkCommand)
      .command(newCommand)
      .command(settingsCommand)
      .command(sourcesCommand)
      .demandCommand(1, 'You need at least one command before continuing.')
      .version(false),
  handler: () => {
    // This handler is not called when a subcommand is provided.
    // Yargs will show the help menu.
    // サブコマンドが指定されるとこのハンドラーは呼ばれない。
    // ヘルプの表示は yargs が行う。
  },
};
