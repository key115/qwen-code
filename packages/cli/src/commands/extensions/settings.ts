/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen extensions settings set|list` の実装。
// 拡張機能が qwen-extension.json の settings で宣言した設定値（環境変数として MCP サーバー等に
// 渡される値。API キーなど）を CLI から入力・確認する。
// 実処理は core の packages/core/src/extension/extensionSettings.ts（updateSetting /
// getScopedEnvContents / promptForSetting）。機密値（sensitive）はキーチェーン等の安全な保存先、
// 非機密値はスコープ別の .env ファイルに保存される。

import type { CommandModule } from 'yargs';
import { getExtensionManager } from './utils.js';
import {
  ExtensionSettingScope,
  getScopedEnvContents,
  promptForSetting,
  updateSetting,
} from '@qwen-code/qwen-code-core';
import { t } from '../../i18n/index.js';
import { writeStdoutLine } from '../../utils/stdioHelpers.js';

// --- SET COMMAND ---
// 設定値を書き込む set コマンド。
interface SetArgs {
  name: string;
  setting: string;
  scope: string;
}

// 【補足】CommandModule<object, SetArgs> はジェネリクスで「親の引数型 / このコマンドの引数型」を指定し、
// handler の args を SetArgs として型付けする（disable.ts などのように argv['name'] as string と
// キャストする必要がない）。
// handler の流れ: 拡張機能を名前で検索 → 見つかれば updateSetting() が promptForSetting で
// 新しい値を対話入力させ、指定スコープに保存する。setting は設定名または環境変数名のどちらでもよい。
// 拡張機能が 1 件も無いときは何も表示せずに終了する。
const setCommand: CommandModule<object, SetArgs> = {
  command: 'set [--scope] <name> <setting>',
  describe: t('Set a specific setting for an extension.'),
  builder: (yargs) =>
    yargs
      .positional('name', {
        describe: t('Name of the extension to configure.'),
        type: 'string',
        demandOption: true,
      })
      .positional('setting', {
        describe: t('The setting to configure (name or env var).'),
        type: 'string',
        demandOption: true,
      })
      .option('scope', {
        describe: t('The scope to set the setting in.'),
        type: 'string',
        choices: ['user', 'workspace'],
        default: 'user',
      }),
  handler: async (args) => {
    const { name, setting, scope } = args;
    const extensionManager = await getExtensionManager();
    if (!extensionManager) return;
    const extensions = extensionManager.getLoadedExtensions();
    if (!extensions || extensions.length === 0) return;
    const extension = extensions.find((e) => e.name === name);
    if (!extension) {
      writeStdoutLine(t('Extension "{{name}}" not found.', { name }));
      return;
    }
    await updateSetting(
      extension.config,
      extension.id,
      setting,
      promptForSetting,
      scope as ExtensionSettingScope,
    );
  },
};

// --- LIST COMMAND ---
// 設定値を列挙する list コマンド。
interface ListArgs {
  name: string;
}

// 【補足】設定値一覧の表示。USER と WORKSPACE の両スコープを読み、スプレッド構文
// `{ ...userSettings, ...workspaceSettings }` で後勝ちマージする（WORKSPACE が優先）。
// 各設定について、値の出どころ（(workspace)/(user)）と値を表示する。
// 機密設定は値を表示せず「キーチェーンに保存済み」とだけ出す（秘密情報の漏えい防止）。
const listCommand: CommandModule<object, ListArgs> = {
  command: 'list <name>',
  describe: t('List all settings for an extension.'),
  builder: (yargs) =>
    yargs.positional('name', {
      describe: t('Name of the extension.'),
      type: 'string',
      demandOption: true,
    }),
  handler: async (args) => {
    const { name } = args;
    const extensionManager = await getExtensionManager();
    if (!extensionManager) return;
    const extensions = extensionManager.getLoadedExtensions();
    if (!extensions || extensions.length === 0) return;
    const extension = extensions.find((e) => e.name === name);
    if (!extension) {
      writeStdoutLine(t('Extension "{{name}}" not found.', { name }));
      return;
    }
    // 【補足】直前で !extension は除外済みなので、ここでの !extension 判定は冗長（動作には影響しない）。
    if (!extension || !extension.settings || extension.settings.length === 0) {
      writeStdoutLine(
        t('Extension "{{name}}" has no settings to configure.', { name }),
      );
      return;
    }

    const userSettings = await getScopedEnvContents(
      extension.config,
      extension.id,
      ExtensionSettingScope.USER,
    );
    const workspaceSettings = await getScopedEnvContents(
      extension.config,
      extension.id,
      ExtensionSettingScope.WORKSPACE,
    );
    const mergedSettings = { ...userSettings, ...workspaceSettings };

    writeStdoutLine(t('Settings for "{{name}}":', { name }));
    for (const setting of extension.settings) {
      const value = mergedSettings[setting.envVar];
      let displayValue: string;
      let scopeInfo = '';

      if (workspaceSettings[setting.envVar] !== undefined) {
        scopeInfo = ' ' + t('(workspace)');
      } else if (userSettings[setting.envVar] !== undefined) {
        scopeInfo = ' ' + t('(user)');
      }

      if (value === undefined) {
        displayValue = t('[not set]');
      } else if (setting.sensitive) {
        displayValue = t('[value stored in keychain]');
      } else {
        displayValue = value;
      }
      writeStdoutLine(`
- ${setting.name} (${setting.envVar})`);
      writeStdoutLine(`  ${t('Description:')} ${setting.description}`);
      writeStdoutLine(`  ${t('Value:')} ${displayValue}${scopeInfo}`);
    }
  },
};

// --- SETTINGS COMMAND ---
// 設定を扱う settings コマンド。
export const settingsCommand: CommandModule = {
  command: 'settings <command>',
  describe: t('Manage extension settings.'),
  builder: (yargs) =>
    yargs
      .command(setCommand)
      .command(listCommand)
      .demandCommand(1, t('You need to specify a command (set or list).'))
      .version(false),
  handler: () => {
    // This handler is not called when a subcommand is provided.
    // Yargs will show the help menu.
    // サブコマンドが指定されるとこのハンドラーは呼ばれない。
    // ヘルプの表示は yargs が行う。
  },
};
