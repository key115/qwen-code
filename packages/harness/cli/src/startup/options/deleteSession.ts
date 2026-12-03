/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { writeToStderr } from '@qwen-code/core';
import { exitSuccessfully, exitWithInputError } from './exitLifecycle.js';
import { logRouteEntered } from '../route/routeLogging.js';
import type { StartupCoordinator } from '../startupCoordinator.js';
import type { ConfiguredStartupContext } from '../startupContext.js';

// 【補足】このファイルの役割: `--delete-session <id>` 指定時の起動経路。指定セッションを
// 削除してプロセスを終了する。戻り値が Promise<never> なのは、正常時も異常時も
// process.exit() で終わり、呼び出し元へ値が返らないことを型で表すため。
// 呼び出し元: packages/harness/cli/src/startup/rootCommandHandler.ts。
// 実際の削除処理は packages/harness/cli/src/utils/sessions.ts の deleteSession()。

export async function runDeleteSessionOption(
  context: ConfiguredStartupContext,
  _startupCoordinator: StartupCoordinator,
  sessionToDelete: string | undefined,
): Promise<never> {
  logRouteEntered(context, 'deleteSession');
  const { config } = context;
  // 【補足】ID が未指定（undefined または空文字）なら入力エラーとして終了する。
  if (!sessionToDelete) {
    writeToStderr('Error: --delete-session requires a session identifier.\n');
    return exitWithInputError(
      '--delete-session requires a session identifier',
      'gemini.deleteSession',
    );
  }

  const { deleteSession } = await import('../../utils/sessions.js');
  await deleteSession(config, sessionToDelete);
  return exitSuccessfully(
    'Deleted session successfully',
    'gemini.deleteSession',
  );
}
