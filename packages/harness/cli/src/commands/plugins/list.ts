/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import chalk from 'chalk';
import { Command, Option } from '@commander-js/extra-typings';
import {
  getErrorMessage,
  sessionLogger,
  runLogger,
} from '@qwen-code/core';

import { createCliSettingsService } from '../../config/createCliSettingsService.js';
import type { SettingSource } from '../../config/settings.js';

// 【補足】このファイルの役割: `qwen plugins list [--json] [--available] [-o format] [--plugin-dir ...]`
// の実装。インストール済みプラグインを一覧表示する。createListCommand() は plugins/index.ts から登録される。
// 一覧の組み立て・整形は core の pluginManagement.ts の listPluginsForCommand() が行い、
// このファイルは設定の読み込みと、グローバルオプション `--setting-sources` の受け渡しを担当する。

// 【補足】一覧コマンドの本体。options の各項目:
// - json / outputFormat: どちらかで JSON 出力を指定（json が優先）
// - available: マーケットプレイスで入手可能なプラグインも含める（JSON 出力時のみ有効）
// - pluginDirs: 追加で走査するプラグインディレクトリ
// - settingSources: 読み込む設定層（user/project/local）の絞り込み
export async function handleList(options?: {
  json?: boolean;
  available?: boolean;
  outputFormat?: 'text' | 'json';
  pluginDirs?: string[];
  settingSources?: readonly SettingSource[];
}) {
  const { getFlagSettingsInput, restoreLoadedEnvironment } = await import(
    '../../config/settings.js'
  );
  const { listPluginsForCommand } = await import(
    '@qwen-code/core/plugin-management'
  );
  try {
    // 【補足】以前の設定読み込みで process.env に注入した値を元に戻してから設定サービスを作る。
    // resolveCommandSettings() を使わず直接 resolve しているのは、settingSources を
    // 呼び出し側から明示的に渡すためと思われる【推測】。
    restoreLoadedEnvironment();
    const service = await createCliSettingsService();
    const settings = service.resolve({
      projectPath: process.cwd(),
      sources: options?.settingSources,
      flagSettings: getFlagSettingsInput(),
    });
    for (const error of settings.errors)
      runLogger.warn(`Error in ${error.path}: ${error.message}`);
    // 【補足】`??` は null 合体演算子（nullish coalescing）。json が undefined/null のときだけ右辺を使う。
    // `||` と違い false はそのまま採用される点に注意。
    const json = options?.json ?? options?.outputFormat === 'json';

    const output = await listPluginsForCommand({
      settings,
      json,
      available: options?.available,
      pluginDirs: options?.pluginDirs,
    });
    process.stdout.write(output + '\n');
  } catch (error) {
    process.stderr.write(chalk.red(getErrorMessage(error)) + '\n');
    sessionLogger.setExitContext({
      reason: 'fatal_error',
      exit_code: 1,
      message: 'Plugin list failed',
      source: 'plugins.list',
      error_name: error instanceof Error ? error.name : undefined,
      error_stack: error instanceof Error ? error.stack : undefined,
    });
    process.exit(1);
  }
}

export function createListCommand(): Command {
  return new Command('list')
    .description('List installed plugins.')
    .option('--json', 'Output as JSON.', false)
    .option(
      '--available',
      'Include available plugins from marketplaces (requires --json).',
      false,
    )
    .addOption(
      new Option(
        '-o, --output-format <format>',
        'The format of the CLI output.',
      ).choices(['text', 'json'] as const),
    )
    .option('--plugin-dir <dirs...>', 'Additional plugin directories to scan.')
    .action(async (options, command) => {
      // 【補足】optsWithGlobals() で親コマンド（ルート）に定義されたグローバルオプション
      // `--setting-sources` も取得する。値は複数指定・カンマ区切りの両方を許し、
      // user/project/local 以外の値は捨てる。`(value): value is SettingSource` は
      // 型ガード（type predicate）で、filter 後の配列型を SettingSource[] に絞る。
      const { settingSources: rawSources } = command.optsWithGlobals() as {
        settingSources?: string[];
      };
      const settingSources = rawSources
        ?.flatMap((value) => value.split(','))
        .map((value) => value.trim())
        .filter((value): value is SettingSource =>
          ['user', 'project', 'local'].includes(value),
        );
      const { exitCli } = await import('../../utils/exitCli.js');
      await handleList({
        json: options.json as boolean | undefined,
        available: options.available as boolean | undefined,
        outputFormat: options.outputFormat,
        pluginDirs: options.pluginDir,
        settingSources,

      });
      await exitCli();
    });
}
