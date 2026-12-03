/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen mcp disable <name> [--session]` を定義し、MCP サーバーを無効化する。
// 登録元は mcp/index.ts の createMcpCommand()。対となるコマンドは mcp/enable.ts（ほぼ同じ構造）。
// 永続的な無効化は config/localSettings.ts の persistentDisableMcpServer()、
// セッション限定の無効化は config/mcp/mcpServerEnablement.ts の McpServerEnablementManager が担う。
import type { McpCommandOptions } from './options.js';
import { resolveCommandSettings } from '../../config/createCliSettingsService.js';
import { BRAND_CLI_BIN } from '@qwen-code/core';
import { Command } from '@commander-js/extra-typings';
import { runTerminalCommand } from '../../app-plugins/commands.js';

// 【補足】ANSI エスケープシーケンスによる端末の文字色（緑・赤・リセット）。
const GREEN = '\x1b[32m';
const RED = '\x1b[31m';
const RESET = '\x1b[0m';

interface Args {
  name: string;
  session?: boolean;
}

// 【補足】無効化の本体。処理の順序:
// 1. 管理リソース提供元（getManagedResourcesProvider。組織が配布する MCP サーバー）に同名があれば、
//    そちらの無効化 API を呼んで終わる。利用者に見せない（userVisible=false）ものは存在しない扱いのエラー。
//    `?.()` は「関数が定義されていれば呼ぶ」オプショナル呼び出し。
// 2. それ以外は設定（拡張機能分を含む）からサーバー名を正規化（normalizeServerId）して照合し、
//    見つからなければエラーメッセージを出して終了する（例外にはしないので終了コードは 0 のまま）。
// 3. --session ならメモリー上でセッション限定の無効化、そうでなければ設定ファイルに disabled: true を書く。
//    【推測】McpServerEnablementManager の状態はプロセス内のメモリーにしかないため、単独の CLI プロセスで
//    --session を指定しても、そのプロセス終了とともに効果は失われる。
async function handleDisable(
  args: Args,
  commandOptions: McpCommandOptions,
): Promise<void> {
  const provider = await commandOptions.getManagedResourcesProvider?.();
  const managed = (await provider?.readMcpServers())?.find(
    (resource) => resource.name === args.name,
  );
  if (managed && provider) {
    if (!managed.userVisible) throw new Error('MCP server is not available.');
    if (args.session)
      throw new Error(
        'Use the current session MCP control for enterprise session enablement.',
      );
    await provider.setMcpServerEnabled(managed, false);
    process.stdout.write(`MCP server '${managed.name}' disabled.\n`);
    return;
  }
  const { McpServerEnablementManager, normalizeServerId } = await import(
    '../../config/mcp/mcpServerEnablement.js'
  );
  const { getMcpServersFromConfig } = await import('./list.js');
  const { persistentDisableMcpServer } = await import(
    '../../config/localSettings.js'
  );
  const manager = McpServerEnablementManager.getInstance();
  const name = normalizeServerId(args.name);

  const settings = await resolveCommandSettings();

  // Get all servers including extensions
  // 拡張機能で追加されたものも含め、すべてのサーバーを取得する。
  const mcpServers = await getMcpServersFromConfig(
    settings.merged,
    commandOptions.projectConfigValidator,
  );
  const normalizedServerNames = Object.keys(mcpServers).map(normalizeServerId);
  if (!normalizedServerNames.includes(name)) {
    process.stderr.write(
      `${RED}Error:${RESET} Server '${args.name}' not found. Use '${BRAND_CLI_BIN} mcp' to see available servers.\n`,
    );
    return;
  }

  if (args.session) {
    manager.disableForSession(name);
    process.stdout.write(
      `${GREEN}✓${RESET} MCP server '${name}' disabled for this session.\n`,
    );
  } else {
    await persistentDisableMcpServer(
      name,
      process.cwd(),
      settings,
      commandOptions.projectConfigValidator,
    );
    process.stdout.write(`${GREEN}✓${RESET} MCP server '${name}' disabled.\n`);
  }
}

// 【補足】getManagedResourcesProvider が渡された場合（外部製品から利用される場合）は
// app-plugins/commands.ts の runTerminalCommand() で端末コマンドのライフサイクル（components: 'local'）に
// 乗せて実行する。渡されない標準 CLI では直接アクションを実行し、exitCli() で終了する。
export function createDisableCommand(commandOptions: McpCommandOptions = {}) {
  const command = new Command('disable')
    .description('Disable an MCP server')
    .argument('<name>', 'MCP server name to disable')
    .option('--session', 'Disable for current session only', false);
  command.action(async (name, options) => {
    const action = async () => {
      await handleDisable({ name, session: options.session }, commandOptions);
      return { exitCode: 0 };
    };
    if (commandOptions.getManagedResourcesProvider) {
      await runTerminalCommand(command, action, { components: 'local' });
    } else {
      await action();
      const { exitCli } = await import('../../utils/exitCli.js');
      await exitCli();
    }
  });
  return command;
}
