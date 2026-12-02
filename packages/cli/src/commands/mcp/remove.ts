/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// File for 'qwen mcp remove' command
// qwen mcp remove コマンドの定義。
//
// 【補足】このファイルの役割: settings.json（ユーザーまたはワークスペース）の mcpServers から
// 指定名のサーバー設定を削除し、そのサーバー用に保存された OAuth トークンも可能な範囲で削除する。
// - packages/cli/src/commands/mcp.ts で removeCommand として `qwen mcp remove` に登録される。
// - プロジェクトの .mcp.json に書かれたサーバーはこのコマンドでは削除されない（settings のみが対象）【推測】。
import type { CommandModule } from 'yargs';
import { loadSettings, SettingScope } from '../../config/settings.js';
import { writeStdoutLine } from '../../utils/stdioHelpers.js';
import { MCPOAuthTokenStorage } from '@qwen-code/qwen-code-core';

// 【補足】scope 'user' はユーザー設定（~/.qwen/settings.json）、'project' はワークスペース設定
// （<project>/.qwen/settings.json）に対応する。'user' 以外はすべて Workspace 扱いになる。
// options: { scope: string } はインライン型注釈（Java なら引数用の小さなクラスを作るところ）。
async function removeMcpServer(
  name: string,
  options: {
    scope: string;
  },
) {
  const { scope } = options;
  const settingsScope =
    scope === 'user' ? SettingScope.User : SettingScope.Workspace;
  const settings = loadSettings();

  const existingSettings = settings.forScope(settingsScope).settings;
  const mcpServers = existingSettings.mcpServers || {};

  if (!mcpServers[name]) {
    writeStdoutLine(`Server "${name}" not found in ${scope} settings.`);
    return;
  }

  // 【補足】delete はオブジェクトからプロパティを取り除く JavaScript の演算子（Map.remove 相当）。
  // setValue でスコープの設定を書き戻すと、settings.json へ保存される。
  delete mcpServers[name];

  settings.setValue(settingsScope, 'mcpServers', mcpServers);

  // Clean up any stored OAuth tokens for this server
  // このサーバー用に保存されている OAuth トークンを削除する。
  try {
    const tokenStorage = new MCPOAuthTokenStorage();
    await tokenStorage.deleteCredentials(name);
  } catch {
    // Token cleanup is best-effort; don't fail the remove operation
    // トークンの後始末は可能な範囲で行い、失敗してもサーバーの削除を続ける。
  }

  writeStdoutLine(`Server "${name}" removed from ${scope} settings.`);
}

export const removeCommand: CommandModule = {
  command: 'remove <name>',
  describe: 'Remove a server',
  builder: (yargs) =>
    yargs
      .usage('Usage: qwen mcp remove [options] <name>')
      .positional('name', {
        describe: 'Name of the server',
        type: 'string',
        demandOption: true,
      })
      .option('scope', {
        alias: 's',
        describe: 'Configuration scope (user or project)',
        type: 'string',
        default: 'user',
        choices: ['user', 'project'],
      }),
  handler: async (argv) => {
    await removeMcpServer(argv['name'] as string, {
      scope: argv['scope'] as string,
    });
  },
};
