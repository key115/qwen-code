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

// 【補足】このファイルの役割: `qwen plugins disable [plugin] [--all] [--scope]` サブコマンドの実装。
// 有効なプラグインを無効化し、設定ファイル（settings.json）の該当スコープに書き込む。
// createDisableCommand() は plugins/index.ts の createPluginsCommand() から登録され、
// 実際の設定変更は core の plugin-management（pluginManagement.ts の
// setPluginEnabledForCommand / disableAllPluginsForCommand）に委譲する。
// このファイルは「引数チェック・設定の読み込み・結果の表示・終了コード」だけを担当する。

// 【補足】handleDisable() に渡す引数。`?` はオプショナル（undefined 可）を表す。
// Java の DTO に近いが、TypeScript の interface は型チェック専用で実行時には存在しない。
interface DisableArgs {
  plugin?: string;
  all?: boolean;
  scope?: PluginCliScope;
}

// 【補足】disable コマンドの本体。成功時はメッセージを標準出力へ、失敗時は標準エラーへ出して
// process.exit(1) で終了する。テストから直接呼べるよう export されている。
export async function handleDisable(args: DisableArgs) {
  // 【補足】動的 import（`await import(...)`）でプラグイン管理モジュールを遅延読み込みする。
  // CLI 起動時に全モジュールを読み込まないことで起動を速くする意図と思われる【推測】。
  const { disableAllPluginsForCommand, setPluginEnabledForCommand } =
    await import('@qwen-code/core/plugin-management');


  try {
    // 【補足】`--all` とプラグイン名は排他。どちらも無い場合もエラーにする。
    if (args.all && args.plugin) {
      throw new Error('Cannot use --all with a specific plugin.');
    }
    if (!args.all && !args.plugin) {
      throw new Error('Please specify a plugin name or use --all.');
    }

    // 【補足】セッションを起動せずに user/project/local の設定を読み込む
    // （config/createCliSettingsService.ts の resolveCommandSettings）。
    const settings = await resolveCommandSettings();
    // 【補足】`args.plugin!` の `!` は非 null アサーション（non-null assertion）。
    // 上の検査で `--all` でなければ plugin があることを保証済みなので、型上 undefined を除外している。
    const message = args.all
      ? await disableAllPluginsForCommand(settings)
      : await setPluginEnabledForCommand({
          plugin: args.plugin!,
          enabled: false,
          settings,
          scope: args.scope,
        });
    process.stdout.write(chalk.green(message) + '\n');
  } catch (error) {
    // 【補足】エラーを赤字で表示し、終了理由をセッションログに記録してから終了コード 1 で終了する。
    process.stderr.write(chalk.red(getErrorMessage(error)) + '\n');
    sessionLogger.setExitContext({
      reason: 'fatal_error',
      exit_code: 1,
      message: 'Plugin disable failed',
      source: 'plugins.disable',
      error_name: error instanceof Error ? error.name : undefined,
      error_stack: error instanceof Error ? error.stack : undefined,
    });
    process.exit(1);
  }
}

// 【補足】commander（@commander-js/extra-typings）の Command を組み立てる。
// extra-typings 版は `.argument()` / `.option()` の定義から action の引数型を推論してくれる。
// `.choices([...] as const)` の `as const` は配列をリテラル型の読み取り専用タプルにし、
// options.scope の型を 'user' | 'project' | 'local' に絞るため。
export function createDisableCommand() {
  return new Command('disable')
    .description('Disable an enabled plugin.')
    .argument('[plugin]', 'Plugin name or plugin@marketplace identifier.')
    .option('-a, --all', 'Disable all enabled plugins.', false)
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
      // 【補足】scope 未指定なら undefined のまま渡し、core 側で既存のスコープを自動判定させる。
      // 処理後は exitCli() でセッションログを確定させ、クリーンアップ付きで正常終了する。
      await handleDisable({
        plugin,
        all: options.all as boolean | undefined,
        scope: options.scope ? normalizePluginScope(options.scope) : undefined,
      });
      await exitCli();
    });
}
