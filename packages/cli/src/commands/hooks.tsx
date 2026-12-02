/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { commandMetadata } from './command-metadata.js';
import type { CommandModule } from 'yargs';
import { createDebugLogger } from '@qwen-code/qwen-code-core';

const debugLogger = createDebugLogger('HOOKS_UI');

export const hooksCommand: CommandModule = {
  ...commandMetadata.hooks,
  builder: (yargs) => yargs.version(false).help(false),
  handler: () => {
    // In CLI mode, this command is not interactive.
    // Users should use /hooks in interactive mode for the full UI experience.
    // CLI モードでは対話操作を行わない。
    // 画面から操作するには対話モードの /hooks を使う。
    debugLogger.debug(
      'Use /hooks in interactive mode to manage hooks with the UI.',
    );
    process.exit(0);
  },
};
