/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// File for 'qwen mcp' command
// 'qwen mcp' コマンドの実装。
// 【補足】このファイルの役割: `qwen mcp` の親コマンドを組み立て、add / add-json / remove / get /
// list / enable / disable / reset-project-choices の各サブコマンドを登録する。
// 呼び出し元: commands/index.ts の `.addCommand(createMcpCommand())`。
// plugin-commands.ts からも再エクスポートされ、外部製品が options を渡して流用できる。
import { Command } from '@commander-js/extra-typings';
import type { McpCommandOptions } from './options.js';
import { createAddCommand } from './add.js';
import { createAddJsonCommand } from './addJson.js';
import { createRemoveCommand } from './remove.js';
import { createGetCommand } from './get.js';
import { createListCommand } from './list.js';
import { createEnableCommand } from './enable.js';
import { createDisableCommand } from './disable.js';
import { createResetProjectChoicesCommand } from './resetProjectChoices.js';

export function createMcpCommand(options: McpCommandOptions = {}): Command {
  const cmd = new Command('mcp').description(
    'Configure and manage MCP servers',
  );

  // 【補足】preAction フックは、どのサブコマンドのアクションが走る直前にも呼ばれる。
  // core が発行する Output イベントを stdout/stderr へ流すリスナーを登録し、
  // それまでに溜まった出力をフラッシュする（utils/outputListeners.ts）。
  cmd.hook('preAction', async () => {
    const { initializeOutputListenersAndFlush } = await import(
      '../../utils/outputListeners.js'
    );
    initializeOutputListenersAndFlush();
  });

  cmd.addCommand(createAddCommand(options));
  cmd.addCommand(createAddJsonCommand(options));
  cmd.addCommand(createRemoveCommand(options));
  cmd.addCommand(createGetCommand(options));
  cmd.addCommand(createListCommand(options));
  cmd.addCommand(createEnableCommand(options));
  cmd.addCommand(createDisableCommand(options));
  cmd.addCommand(createResetProjectChoicesCommand());

  // `qwen mcp` with no subcommand prints the help text
  // directly (no "Error: ..." prefix, no non-zero exit).
  // サブコマンドなしの `qwen mcp` は、"Error: ..." の接頭辞を付けずに
  // ヘルプ本文を直接表示し、終了コードも 0（正常終了）にする。
  cmd.action(async () => {
    const { exitCli } = await import('../../utils/exitCli.js');
    cmd.outputHelp();
    await exitCli(0);
  });

  return cmd;
}
