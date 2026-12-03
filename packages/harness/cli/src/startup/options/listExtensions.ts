/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { runLogger } from '@qwen-code/core';
import { exitSuccessfully } from './exitLifecycle.js';
import { logRouteEntered } from '../route/routeLogging.js';
import type { StartupCoordinator } from '../startupCoordinator.js';
import type { ConfiguredStartupContext } from '../startupContext.js';

// 【補足】このファイルの役割: `--list-extensions` 指定時の起動経路。有効なプラグイン
// （拡張機能）の名前を一覧表示して終了する。
// 呼び出し元: packages/harness/cli/src/startup/rootCommandHandler.ts。
// 第 2 引数 _startupCoordinator は他オプションと同じ呼び出し形にそろえるためで未使用
// （先頭の `_` は未使用引数の慣例）。

export async function runListExtensionsOption(
  context: ConfiguredStartupContext,
  _startupCoordinator: StartupCoordinator,
): Promise<never> {
  logRouteEntered(context, 'listExtensions');
  const { config } = context;
  runLogger.log('Installed plugins:');
  for (const plugin of config.getEnabledPlugins()) {
    runLogger.log(`- ${plugin.name}`);
  }
  return exitSuccessfully(
    'Listed extensions successfully',
    'gemini.listExtensions',
  );
}
