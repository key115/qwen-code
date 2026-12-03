/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Command } from '@commander-js/extra-typings';
import { createListCommand } from './list.js';

// 【補足】このファイルの役割: `qwen agents`（別名 `qwen agent`）端末コマンドを組み立てる。
// commands/index.ts でルートコマンドに addCommand(createAgentsCommand()) として登録される。
// サブコマンドは現状 `list` のみで、サブコマンド省略時も一覧表示（handleList）を行う。
// preAction フックでは、core が発行する出力イベントを端末へ流すリスナーを準備し、
// それまでに溜まった出力をまとめて書き出す（utils/outputListeners.ts）。
// 各モジュールは動的 import で遅延読み込みし、CLI 起動時間を短く保っている。

export function createAgentsCommand(): Command {
  const cmd = new Command('agents')
    .alias('agent')
    .description('Manage agents')
    .option(
      '--setting-sources <sources...>',
      'Comma-separated list of setting sources to filter (user, project, local)',
    );

  cmd.hook('preAction', async () => {
    const { initializeOutputListenersAndFlush } = await import(
      '../../utils/outputListeners.js'
    );
    initializeOutputListenersAndFlush();
  });

  cmd.addCommand(createListCommand());

  // Default handler (no subcommand) calls handleList()
  // サブコマンドを省略すると、既定のハンドラーが handleList() を呼ぶ。
  cmd.action(async (options) => {
    const { handleList } = await import('./list.js');
    const { coerceCommaSeparated } = await import('../../utils/coerce.js');
    const { exitCli } = await import('../../utils/exitCli.js');
    const settingSources = options.settingSources
      ? coerceCommaSeparated(options.settingSources)
      : undefined;
    await handleList({ settingSources });
    await exitCli();
  });

  return cmd;
}
