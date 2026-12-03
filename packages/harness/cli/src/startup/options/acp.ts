/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  enableDetachedProcessGuard,
  setPkillSelfProtectionEnabled,
} from '@qwen-code/core';
import { logRouteEntered } from '../route/routeLogging.js';
import type { StartupCoordinator } from '../startupCoordinator.js';
import type { ConfiguredStartupContext } from '../startupContext.js';

// 【補足】このファイルの役割: `--acp` 指定時の起動経路。ACP（Agent Client Protocol、
// エディタ等のクライアントと標準入出力で会話するプロトコル）サーバーを起動し、接続が
// 閉じるまで待つ。
// 呼び出し元: packages/harness/cli/src/startup/rootCommandHandler.ts（動的 import で読み込む）。

// 【補足】ConfiguredStartupContext から必要な 3 プロパティだけを抜き出した型。
type AcpStartupContext = Pick<
  ConfiguredStartupContext,
  'framework' | 'settings' | 'policy'
>;

export async function runAcpOption(
  context: AcpStartupContext,
  startupCoordinator: StartupCoordinator,
): Promise<void> {
  logRouteEntered(context, 'acp');
  // 【補足】(1) エージェントが実行するシェルコマンドの pkill/pgrep が CLI 自身を巻き込まない
  // ようにする保護（core の utils/shell/pkillSelfProtection.ts）と、(2) ホストが消えた際に
  // 切り離された（detached）子プロセスを後始末する見張り（core の services/detachedProcessGuard.ts）
  // を有効にする。
  setPkillSelfProtectionEnabled(true);
  enableDetachedProcessGuard();
  const { framework } = context;
  const { argv } = context.settings;
  if (framework.mode !== 'acp') throw new Error('ACP requires its entry framework');
  // 【補足】スレッドマネージャー（セッション群の管理役）は「生成完了」まで待ち、
  // 「準備完了」は Promise のまま ACP サーバーに渡す。接続受付を準備完了より先に
  // 始めて起動を速くするため。`!` は「null/undefined ではない」と型チェッカーに伝える
  // 非 null アサーション（実行時のチェックはしない）。
  const manager = await framework.threadManager!.whenCreated();
  const managerReady = framework.threadManager!.whenReady();
  startupCoordinator.startAfterModeEntryCleanup();
  const { runAcpServer } = await import('../../acp/acpServer.js');
  // 【補足】runAcpServer には「接続ごとにサーバーを生成する関数」を渡す。
  // この await は接続が終了するまで戻らない。
  await runAcpServer((connection) =>
    framework.createAcpServer({
      argv,
      connection,
      manager,
      managerReady,
    }),
  );
}
