/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { setPkillSelfProtectionEnabled } from '@qwen-code/core';
import type { HeadlessAppFramework } from '../../framework/headlessAppFramework.js';
import { logRouteEntered } from '../route/routeLogging.js';
import type { StartupCoordinator } from '../startupCoordinator.js';
import type { ConfiguredStartupContext } from '../startupContext.js';

// 【補足】このファイルの役割: 非対話（ヘッドレス）実行（`-p` やパイプ入力など）の
// 起動経路。HeadlessAppFramework を初期化してヘッドレスセッションを 1 回実行する。
// 呼び出し元: packages/harness/cli/src/startup/rootCommandHandler.ts。
// セッション本体は packages/harness/cli/src/headless/headlessSession.ts。

/**
 * Pure Headless 入口：与 daemon / ACP 同一层分派，入口不再参与会话装配、
 * 会话恢复或启动后流水线。路由标签与启动事件在这里补发，保证与其他入口可比。
 *
 * 日本語
 * 純粋なヘッドレスの入口。daemon / ACP と同じ階層で振り分けられ、入口自体は
 * セッションの組み立て、セッションの再開、起動後のパイプラインには関与しない。
 * 経路ラベルと起動イベントはここで追加で送出し、他の入口と比較できるようにする。
 */
export async function runHeadlessOption(
  context: ConfiguredStartupContext,
  startupCoordinator: StartupCoordinator,
): Promise<void> {
  const { config, framework, settings } = context;
  if (framework.mode !== 'headless') {
    throw new Error('Headless requires its entry framework');
  }
  const { argv } = settings;
  logRouteEntered(
    context,
    argv.inputFormat === 'stream-json'
      ? 'headlessStreamJson'
      : 'headlessText',
  );
  setPkillSelfProtectionEnabled(true);
  startupCoordinator.startAfterModeEntryCleanup(config);

  // 【補足】mode チェック済みなので HeadlessAppFramework として扱う（型アサーション）。
  // init() → セッション取得 → run() の順で実行し、run() が終わるまで待つ。
  const headless = framework as HeadlessAppFramework;
  await headless.init();
  const session = await headless.getHeadlessSession();
  await session.run();
}
