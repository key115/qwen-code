/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import chalk from 'chalk';
import { resolveCommandSettings } from '../../config/createCliSettingsService.js';
import { Command, Option } from '@commander-js/extra-typings';
import { getErrorMessage, sessionLogger } from '@qwen-code/core';
import type { PluginCliScope } from '@qwen-code/core/plugin-management';

// 【補足】このファイルの役割: `qwen plugins enable <plugin> [--scope]` サブコマンドの実装。
// 無効化されているプラグインを有効化し、設定ファイルの該当スコープに保存する。
// createEnableCommand() は plugins/index.ts の createPluginsCommand() から登録される。
// 実際の有効化処理は core の pluginManagement.ts の setPluginEnabledForCommand() に委譲し、
// 反映には別途 `/plugins reload`（または再起動）が必要な旨のメッセージが返る。
// disable.ts と対になる構造（--all が無い点だけが違う）。

// 【補足】handleEnable() の引数。plugin は必須、scope は省略可（省略時は core 側で自動判定）。
interface EnableArgs {
  plugin: string;
  scope?: PluginCliScope;
}

// 【補足】enable コマンドの本体。成功時はメッセージを標準出力、失敗時は標準エラーに出して終了コード 1。
export async function handleEnable(args: EnableArgs) {
  // 【補足】プラグイン管理モジュールは動的 import で必要になった時点で読み込む。
  const { setPluginEnabledForCommand } = await import(
    '@qwen-code/core/plugin-management'
  );


  try {
    // 【補足】セッションを作らずに設定（user/project/local のマージ結果と書き込み口）を取得する。
    const settings = await resolveCommandSettings();
    const message = await setPluginEnabledForCommand({
      plugin: args.plugin,
      enabled: true,
      settings,
      scope: args.scope,
    });
    process.stdout.write(chalk.green(message) + '\n');
  } catch (error) {
    // 【補足】失敗理由をセッションログの終了コンテキストに残してから即時終了する。
    process.stderr.write(chalk.red(getErrorMessage(error)) + '\n');
    sessionLogger.setExitContext({
      reason: 'fatal_error',
      exit_code: 1,
      message: 'Plugin enable failed',
      source: 'plugins.enable',
      error_name: error instanceof Error ? error.name : undefined,
      error_stack: error instanceof Error ? error.stack : undefined,
    });
    process.exit(1);
  }
}

// 【補足】commander の `enable` サブコマンド定義。`<plugin>` は山括弧なので必須引数。
// `--scope` は choices で値を制限し、action 内で normalizePluginScope() により core の型へ変換する。
export function createEnableCommand() {
  return new Command('enable')
    .description('Enable a disabled plugin.')
    .argument('<plugin>', 'Plugin name or plugin@marketplace identifier.')
    .addOption(
      new Option(
        '-s, --scope <scope>',
        'Installation scope: user, project, or local (default: auto-detect).',
      ).choices(['user', 'project', 'local'] as const),
    )
    .action(async (plugin, options) => {
      const { normalizePluginScope } = await import(
        '@qwen-code/core/plugin-management'
      );
      const { exitCli } = await import('../../utils/exitCli.js');
      await handleEnable({
        plugin,
        scope: options.scope ? normalizePluginScope(options.scope) : undefined,
      });
      await exitCli();
    });
}
