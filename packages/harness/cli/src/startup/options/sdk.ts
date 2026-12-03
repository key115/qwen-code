/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createWorkingStdio,
  enableDetachedProcessGuard,
  setPkillSelfProtectionEnabled,
  StartupDiagnostics,
} from '@qwen-code/core';
import { gracefulExit, runExitCleanupWithTimeout } from '../../utils/cleanup.js';
import { logRouteEntered } from '../route/routeLogging.js';
import type { StartupCoordinator } from '../startupCoordinator.js';
import type { ConfiguredStartupContext } from '../startupContext.js';

// 【補足】このファイルの役割: `--sdk` 指定時の起動経路（route 名は 'daemon'）。
// 標準入出力で NDJSON（改行区切り JSON）をやり取りする製品向け SDK サーバーを起動し、
// 終了まで待って後片付けとプロセス終了を行う。
// 呼び出し元: packages/harness/cli/src/startup/rootCommandHandler.ts。
// サーバー実体は framework.createSdkServer()（DaemonAppFramework）が生成する。

export async function runSdkOption(
  context: ConfiguredStartupContext,
  startupCoordinator: StartupCoordinator,
): Promise<void> {
  logRouteEntered(context, 'daemon');
  setPkillSelfProtectionEnabled(true);
  enableDetachedProcessGuard();
  const { config, framework } = context;
  if (framework.mode !== 'daemon') throw new Error('Daemon requires its entry framework');
  const diagnostics = new StartupDiagnostics(
    config.getSessionId(),
    config.getTargetDir(),
  );
  // 【補足】try/finally により、サーバー生成や run() が失敗しても後片付けは必ず実行する。
  // 失敗時は例外がそのまま呼び出し元へ伝わり、下の gracefulExit() には到達しない
  // （sdk.test.ts の各ケースで検証）。diagnostics.phase() は各段階の所要時間を計測する。
  try {
    startupCoordinator.startAfterModeEntryCleanup(config);
    // 只等注册表创建，不等 built-in 插件初始化；握手不依赖插件 ready。
    // （上の中国語コメントの訳）レジストリの生成だけを待ち、組み込み（built-in）
    // プラグインの初期化完了は待たない。ハンドシェイクはプラグインの準備完了に依存しない。
    (await framework.appPlugins!.whenCreated()).markHostReady();
    // TUI 入口已重定向 process.stdout.write；协议 NDJSON 必须绕过该补丁。
    // （上の中国語コメントの訳）TUI の入口で process.stdout.write は差し替え（リダイレクト）
    // 済み。プロトコルの NDJSON はその差し替えを迂回して本来の標準出力に書く必要がある。
    const { stdout } = createWorkingStdio();
    const server = await diagnostics.phase('daemon.create_server', async () =>
      framework.createSdkServer({
        input: process.stdin,
        output: stdout,
        config,
        framework,
      }),
    );
    await server.run();
  } finally {
    // Common cleanup owns the root Config; the product server disposes its workers/auth.
    // ルート Config は共通の後片付けで破棄し、ワーカーと認証は製品側サーバーが破棄する。
    await diagnostics.phase('daemon.cleanup', () =>
      runExitCleanupWithTimeout(),
    );
  }
  // A completed protocol shutdown owns process termination, just like headless.
  // プロトコルの終了処理が完了したら、ヘッドレスと同様にそこでプロセスを終了する。
  await gracefulExit(0, { exitReason: 'natural_end' });
}
