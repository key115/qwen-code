/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import chalk from 'chalk';
import { Command } from '@commander-js/extra-typings';
import {
  getErrorMessage,
  sessionLogger,
  runLogger,
} from '@qwen-code/core';

import { createCliSettingsService } from '../../../config/createCliSettingsService.js';
import type { SettingSource } from '../../../config/settings.js';

// 【補足】このファイルの役割: `qwen plugins marketplace list [--json]` の実装。
// 既知（登録済み）のマーケットプレイス一覧を表示する。marketplace/index.ts から登録される。
// 一覧の生成は core の pluginManagement.ts の listMarketplacesForCommand() で、
// 設定の blockedMarketplaces（ポリシーで禁止されたもの）は除外される。
// plugins/list.ts と同様に、グローバルオプション `--setting-sources` を自前で解釈して渡す。

// 【補足】list コマンドの本体。設定を解決し、マージ済み設定（merged）を一覧関数へ渡す。
async function handleMarketplaceList(args: {
  json?: boolean;
  settingSources?: readonly SettingSource[];
}) {
  const { getFlagSettingsInput, restoreLoadedEnvironment } = await import(
    '../../../config/settings.js'
  );
  const { listMarketplacesForCommand } = await import(
    '@qwen-code/core/plugin-management'
  );
  try {
    // 【補足】前回の設定読み込みで process.env に注入された値を元に戻してから設定を解決する。
    restoreLoadedEnvironment();
    const service = await createCliSettingsService();
    const loaded = service.resolve({
      projectPath: process.cwd(),
      sources: args.settingSources,
      flagSettings: getFlagSettingsInput(),
    });
    // 【補足】設定ファイルの読み込みエラーは致命的にせず、警告ログに残すだけにする。
    for (const error of loaded.errors)
      runLogger.warn(`Error in ${error.path}: ${error.message}`);
    process.stdout.write(
      listMarketplacesForCommand(loaded.merged, args.json) + '\n',
    );
  } catch (error) {
    process.stderr.write(chalk.red(getErrorMessage(error)) + '\n');
    sessionLogger.setExitContext({
      reason: 'fatal_error',
      exit_code: 1,
      message: 'Marketplace list failed',
      source: 'plugins.marketplace.list',
      error_name: error instanceof Error ? error.name : undefined,
      error_stack: error instanceof Error ? error.stack : undefined,
    });
    process.exit(1);
  }
}

export function createMarketplaceListCommand() {
  return new Command('list')
    .description('List all configured marketplaces.')
    .option('--json', 'Output as JSON.', false)
    .action(async (options, command) => {
      // 【補足】ルートのグローバルオプション `--setting-sources` を取得し、カンマ区切りを展開して
      // user/project/local だけを残す（plugins/list.ts と同じ処理）。
      const { settingSources: rawSources } = command.optsWithGlobals() as {
        settingSources?: string[];
      };
      const settingSources = rawSources
        ?.flatMap((value) => value.split(','))
        .map((value) => value.trim())
        .filter((value): value is SettingSource =>
          ['user', 'project', 'local'].includes(value),
        );
      const { exitCli } = await import('../../../utils/exitCli.js');
      await handleMarketplaceList({
        json: options.json as boolean | undefined,
        settingSources,
      });
      await exitCli();
    });
}
