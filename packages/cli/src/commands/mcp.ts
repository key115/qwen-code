/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// File for 'gemini mcp' command
// gemini mcp コマンドの定義。
import { commandMetadata } from './command-metadata.js';
import type { CommandModule, Argv } from 'yargs';
import { addCommand } from './mcp/add.js';
import { removeCommand } from './mcp/remove.js';
import { listCommand } from './mcp/list.js';
import { reconnectCommand } from './mcp/reconnect.js';
import { approveCommand, rejectCommand } from './mcp/approve.js';

export const mcpCommand: CommandModule = {
  ...commandMetadata.mcp,
  builder: (yargs: Argv) =>
    yargs
      .command(addCommand)
      .command(removeCommand)
      .command(listCommand)
      .command(reconnectCommand)
      .command(approveCommand)
      .command(rejectCommand)
      .demandCommand(1, 'You need at least one command before continuing.')
      .version(false),
  handler: () => {
    // yargs will automatically show help if no subcommand is provided
    // thanks to demandCommand(1) in the builder.
    // ビルダーの demandCommand(1) により、サブコマンドを省略すると yargs が自動でヘルプを表示する。
  },
};
