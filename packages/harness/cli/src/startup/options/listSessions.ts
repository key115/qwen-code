/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { exitSuccessfully } from './exitLifecycle.js';
import { logRouteEntered } from '../route/routeLogging.js';
import type { StartupCoordinator } from '../startupCoordinator.js';
import type { ConfiguredStartupContext } from '../startupContext.js';

// 【補足】このファイルの役割: `--list-sessions` 指定時の起動経路。保存済みセッションを
// 一覧表示して終了する。認証やその後の起動タスクは行わない（listSessions.test.ts で検証）。
// 呼び出し元: packages/harness/cli/src/startup/rootCommandHandler.ts。
// 実処理は packages/harness/cli/src/utils/sessions.ts の listSessions()（動的 import）。

export async function runListSessionsOption(
  context: ConfiguredStartupContext,
  _startupCoordinator: StartupCoordinator,
): Promise<never> {
  logRouteEntered(context, 'listSessions');
  const { config } = context;

  const { listSessions } = await import('../../utils/sessions.js');
  await listSessions(config);
  return exitSuccessfully(
    'Listed sessions successfully',
    'gemini.listSessions',
  );
}
