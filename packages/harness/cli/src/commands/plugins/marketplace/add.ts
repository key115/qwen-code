/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import chalk from 'chalk';
import { resolveCommandSettings } from '../../../config/createCliSettingsService.js';
import { Command, Option } from '@commander-js/extra-typings';
import { getErrorMessage, sessionLogger } from '@qwen-code/core';
import type { PluginCliScope } from '@qwen-code/core/plugin-management';

// 【補足】このファイルの役割: `qwen plugins marketplace add <source> [--sparse ...] [--scope]` の実装。
// GitHub の owner/repo、URL、git URL、ローカルパスのいずれかからマーケットプレイス（プラグイン配布元の
// カタログ）を追加し、設定ファイルの指定スコープに宣言する。marketplace/index.ts から登録される。
// 実処理は core の pluginManagement.ts の addMarketplaceForCommand()（git clone などを伴う）。
// git 操作は時間がかかるため、TTY では残りタイムアウト秒数付きの進捗表示を出す。

// 【補足】進捗表示を開始し、{ onProgress, stop } を返す。
// - TTY（端末）でない場合（パイプ・CI など）は何もしないダミー関数を返す。
// - TTY の場合は 1 秒ごとに同じ行を描き直す。`\r` で行頭に戻り `\x1b[K`（ANSI エスケープ）で行末まで消す。
// - onProgress(message) が呼ばれると詳細表示を更新し、タイムアウトの計測開始時刻もリセットする
//   （git 操作の各段階ごとにタイムアウトを数え直す表示になる）。
// - stop() でタイマーを止め、進捗行を消去する。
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
  // 【補足】unref() はこのタイマーだけが残っていてもプロセス（イベントループ）の終了を妨げないようにする。
  // `?.()` はオプショナルチェーン呼び出しで、unref が無い環境では何もしない。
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

// 【補足】add コマンドの本体。sparse は git sparse-checkout で取得するディレクトリの限定指定。
async function handleMarketplaceAdd(args: {
  source: string;
  sparse?: string[];
  scope: PluginCliScope;
}) {
  const { addMarketplaceForCommand } = await import(
    '@qwen-code/core/plugin-management'
  );

  // 【補足】`Awaited<ReturnType<typeof f>>` は「関数 f の戻り値 Promise を解決した後の型」を取り出す
  // 型演算。Java には無い、既存の関数から型を逆算する TypeScript の機能。
  // 成功時に progress を undefined に戻すのは、catch 側で二重に stop() しないため。
  let progress:
    | Awaited<ReturnType<typeof startMarketplaceProgress>>
    | undefined;
  try {
    const settings = await resolveCommandSettings();
    progress = await startMarketplaceProgress('Adding', args.source);
    const message = await addMarketplaceForCommand({
      settings,
      sourceInput: args.source,
      scope: args.scope,
      sparsePaths: args.sparse,
      onProgress: progress.onProgress,
    });
    progress.stop();
    progress = undefined;
    process.stdout.write(chalk.green(message) + '\n');
  } catch (error) {
    // 【補足】エラーメッセージが進捗行と混ざらないよう、先に進捗表示を消す。
    progress?.stop();
    process.stderr.write(chalk.red(getErrorMessage(error)) + '\n');
    sessionLogger.setExitContext({
      reason: 'fatal_error',
      exit_code: 1,
      message: 'Marketplace add failed',
      source: 'plugins.marketplace.add',
      error_name: error instanceof Error ? error.name : undefined,
      error_stack: error instanceof Error ? error.stack : undefined,
    });
    process.exit(1);
  }
}

// 【補足】commander の `marketplace add` サブコマンド定義。`--sparse <paths...>` の `...` は可変長引数。
export function createMarketplaceAddCommand() {
  return new Command('add')
    .description('Add a marketplace from a URL, path, or GitHub repo.')
    .argument('<source>', 'Marketplace source: owner/repo, URL, git URL, or path.')
    .option(
      '--sparse <paths...>',
      'Limit checkout to specific directories via git sparse-checkout.',
    )
    .addOption(
      new Option(
        '--scope <scope>',
        'Where to declare the marketplace: user (default), project, or local.',
      )
        .choices(['user', 'project', 'local'] as const)
        .default('user'),
    )
    .action(async (source, options) => {
      const { normalizePluginScope } = await import(
        '@qwen-code/core/plugin-management'
      );
      const { exitCli } = await import('../../../utils/exitCli.js');
      await handleMarketplaceAdd({
        source,
        sparse: options.sparse,
        scope: normalizePluginScope(options.scope),
      });
      await exitCli();
    });
}
