/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { logRouteEntered } from '../route/routeLogging.js';
import type { ConfiguredStartupContext } from '../startupContext.js';

// 【補足】このファイルの役割: `--list-models` 指定時の起動経路。利用可能なモデル一覧を
// 表示する。実処理は packages/harness/cli/src/utils/modelList.ts の runModelListCommand()。
// 呼び出し元: packages/harness/cli/src/startup/rootCommandHandler.ts。
// runModelListCommand() 側が exitCli() でプロセス終了まで行うため、ここでは
// `undefined as never` で「戻らない」扱いにしている。

export async function runModelListOption(
  context: ConfiguredStartupContext,
): Promise<never> {
  logRouteEntered(context, 'listModels');
  const { runModelListCommand } = await import('../../utils/modelList.js');
  await runModelListCommand({ config: context.config });
  return undefined as never;
}
