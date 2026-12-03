/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import chalk from 'chalk';
import { Command } from '@commander-js/extra-typings';
import { getErrorMessage, sessionLogger } from '@qwen-code/core';

// 【補足】このファイルの役割: `qwen plugins marketplace update [name]` の実装。
// マーケットプレイスを取得元（git など）から再取得して最新化する。name 省略時は全件を更新する。
// marketplace/index.ts から登録され、実処理は core の pluginManagement.ts の
// updateMarketplaceForCommand()（更新後にプラグインのキャッシュもクリアする）。
// 他のコマンドと違い、設定ファイル（settings）を読み込まずに実行する。

// 【補足】TTY 向けの進捗表示（残りタイムアウト秒数付き）。add.ts の同名関数と同じ実装の複製。
// 非 TTY では何もしない関数を返す。onProgress のたびにタイムアウト計測の起点をリセットする。
async function startMarketplaceProgress(
  action: string,
  target?: string,
): Promise<{
  onProgress: (message: string) => void;
  stop: () => void;
}> {
  const {
    formatMarketplaceOperationStatus,
    getMarketplaceOperationTimeoutMs,
    getRemainingOperationSeconds,
  } = await import('@qwen-code/core/plugin-management');
  if (!process.stdout.isTTY) {
    return { onProgress: () => {}, stop: () => {} };
  }

  const timeoutMs = getMarketplaceOperationTimeoutMs();
  let startedAt = Date.now();
  let detail: string | undefined;
  const render = () => {
    process.stdout.write(
      `\r\x1b[K${formatMarketplaceOperationStatus(action, {
        target,
        detail,
        remainingSeconds: getRemainingOperationSeconds(startedAt, timeoutMs),
      })}`,
    );
  };

  render();
  const timer = setInterval(render, 1000);
  // 【補足】unref() でこのタイマーがプロセス終了を引き止めないようにする。
  timer.unref?.();

  return {
    onProgress: (message: string) => {
      startedAt = Date.now();
      detail = message;
      render();
    },
    stop: () => {
      clearInterval(timer);
      process.stdout.write('\r\x1b[K');
    },
  };
}

// 【補足】update コマンドの本体。成功時は progress を undefined に戻し、catch 側での二重 stop() を防ぐ。
async function handleMarketplaceUpdate(args: { name?: string }) {
  const { updateMarketplaceForCommand } = await import(
    '@qwen-code/core/plugin-management'
  );
  let progress: Awaited<ReturnType<typeof startMarketplaceProgress>> | undefined;
  try {
    progress = await startMarketplaceProgress('Updating', args.name);
    const message = await updateMarketplaceForCommand(
      args.name,
      progress.onProgress,
    );
    progress.stop();
    progress = undefined;
    process.stdout.write(chalk.green(message) + '\n');
  } catch (error) {
    // 【補足】進捗行を消してからエラーを表示する。
    progress?.stop();
    process.stderr.write(chalk.red(getErrorMessage(error)) + '\n');
    sessionLogger.setExitContext({
      reason: 'fatal_error',
      exit_code: 1,
      message: 'Marketplace update failed',
      source: 'plugins.marketplace.update',
      error_name: error instanceof Error ? error.name : undefined,
      error_stack: error instanceof Error ? error.stack : undefined,
    });
    process.exit(1);
  }
}

// 【補足】commander の `marketplace update` サブコマンド定義。`[name]` は角括弧なので省略可能な引数。
export function createMarketplaceUpdateCommand() {
  return new Command('update')
    .description('Update marketplace(s) from their source; updates all if omitted.')
    .argument('[name]', 'Marketplace name to update.')
    .action(async (name) => {
      const { exitCli } = await import('../../../utils/exitCli.js');
      await handleMarketplaceUpdate({ name });
      await exitCli();
    });
}
