/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { McpCommandOptions } from './options.js';
import {
  resolveCommandSettings,
  type CommandSettings,
} from '../../config/createCliSettingsService.js';
// File for 'qwen mcp remove' command
// 'qwen mcp remove' コマンドの実装。
// 【補足】このファイルの役割: `qwen mcp remove <name> [-s scope]` を定義し、設定ファイルから MCP サーバーを
// 削除する。削除後は、そのサーバー用に保存された OAuth 認証情報（トークン）も後片付けする。
// 登録元は mcp/index.ts の createMcpCommand()。plugin-commands.ts からは createMcpRemoveCommand という
// 別名で外部製品向けに公開される。設定の読み書きは config/localSettings.ts の関数に委譲する。
import { Command, Option } from '@commander-js/extra-typings';
import {
  BRAND_CLI_BIN,
  MCPOAuthTokenStorage,
  sessionLogger,
  type MCPServerConfig,
} from '@qwen-code/core';

type Scope = 'user' | 'local' | 'project';

export interface RemoveMcpServerCommandOptions extends McpCommandOptions {
  /** Supply runtime auth ownership for the removed configuration. */
  // 削除した設定に対応する実行時の認証の所有者情報を渡す。
  // 【補足】外部製品が、認証情報の保存先を決めるための実行時情報を設定に付け足すためのフック。
  // 省略時は削除した設定をそのまま使う（リポジトリ内に指定している呼び出し元は見当たらない）。
  prepareServerConfig?: (config: MCPServerConfig) => MCPServerConfig;
}

// 【補足】複数スコープにまたがる場合のエラー表示用に、スコープ名と設定ファイルのパスを整形する。
async function describeScopeLocation(
  scope: Scope,
  cwd: string,
  settings: CommandSettings,
): Promise<string> {
  const { getScopeSettingsPath } = await import(
    '../../config/localSettings.js'
  );
  const path = getScopeSettingsPath(scope, cwd, settings);
  switch (scope) {
    case 'user':
      return `User config (${path})`;
    case 'local':
      return `Local config (${path})`;
    case 'project':
      return `Project config (${path})`;
    default:
      return scope;
  }
}

// Cleanup uses the removed entry; historical environment values are unknown.
// 後片付けには削除したエントリーを使う。当時の環境変数の値は分からない。
async function cleanupOauthCredentials(
  name: string,
  config: MCPServerConfig,
  prepareServerConfig?: RemoveMcpServerCommandOptions['prepareServerConfig'],
): Promise<void> {
  // Preserve the configured transport's existing cleanup eligibility.
  // 設定された通信方式について、後片付けの対象にする従来の条件を保つ。
  // 【補足】type が http/sse 以外（stdio や type 未設定の URL 指定など）は OAuth トークンを
  // 持たない扱いとして何もしない。MCPOAuthTokenStorage.forServer() でサーバーごとの保存先を選び、
  // deleteCredentials() で削除する。
  if (config.type !== 'http' && config.type !== 'sse') return;
  try {
    const runtimeConfig = prepareServerConfig?.(config) ?? config;
    await MCPOAuthTokenStorage.forServer(name, runtimeConfig).deleteCredentials(
      name,
    );
  } catch (err) {
    // Credential cleanup must not fail an already completed config removal.
    // 認証情報の後片付けに失敗しても、すでに完了した設定の削除を失敗扱いしない。
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(
      `Warning: failed to remove stored OAuth credentials for "${name}": ${message}\n`,
    );
  }
}

// 【補足】削除処理の本体。スコープの扱いで 3 通りに分かれる:
// 1. -s 指定あり: そのスコープだけを調べ、無ければエラー終了（process.exit(1)）。
// 2. 指定なし・1 スコープだけで見つかった: そこから削除。
// 3. 指定なし・複数スコープで見つかった: 誤削除を避けるため削除せず、候補と `-s` 付きのコマンド例を
//    stderr に出してエラー終了する。見つからない場合もエラー終了。
// removeMcpServer() は削除した設定の配列を返す（project スコープでは .mcp.json と従来の設定の
// 両方から消すことがあるため複数になりうる）。その各設定について OAuth 認証情報を後片付けする。
async function removeMcpServerCommand(
  name: string,
  options: {
    scope: string | undefined;
  },
  commandOptions: RemoveMcpServerCommandOptions,
) {
  const { scope } = options;
  const cwd = process.cwd();
  const settings = await resolveCommandSettings(cwd);
  const { removeMcpServer, findMcpServerScopes, getMcpServersByScope } =
    await import('../../config/localSettings.js');

  // Explicit scope: remove only from that scope, error if not present.
  // スコープを明示した場合はそのスコープだけから削除し、存在しなければエラーにする。
  if (scope) {
    const typedScope = scope as Scope;
    const mcpServers = getMcpServersByScope(
      typedScope,
      cwd,
      settings,
      commandOptions.projectConfigValidator,
    );

    if (!mcpServers[name]) {
      process.stderr.write(
        `Error: No MCP server found with name "${name}" in ${scope} config.\n`,
      );
      sessionLogger.setExitContext({
        reason: 'input_error',
        exit_code: 1,
        message: `No MCP server found with name "${name}" in ${scope} config`,
        source: 'mcp.remove',
      });
      process.exit(1);
    }

    for (const config of removeMcpServer(
      name,
      typedScope,
      cwd,
      settings,
      commandOptions.projectConfigValidator,
    )) {
      await cleanupOauthCredentials(
        name,
        config,
        commandOptions.prepareServerConfig,
      );
    }
    process.stdout.write(
      `Removed MCP server "${name}" from ${scope} config.\n`,
    );
    return;
  }

  // No scope specified: resolve by searching all scopes.
  // スコープを省略した場合は、すべてのスコープから探す。
  const scopes = findMcpServerScopes(
    name,
    cwd,
    settings,
    commandOptions.projectConfigValidator,
  );

  if (scopes.length === 0) {
    process.stderr.write(`Error: No MCP server found with name "${name}".\n`);
    sessionLogger.setExitContext({
      reason: 'input_error',
      exit_code: 1,
      message: `No MCP server found with name "${name}"`,
      source: 'mcp.remove',
    });
    process.exit(1);
  }

  if (scopes.length === 1) {
    const foundScope = scopes[0];
    // 【補足】length === 1 なので通常は起こらない防御的なチェック（空文字のスコープなど想定外の値への備え）。
    if (!foundScope) {
      process.stderr.write(`Error: No MCP server found with name "${name}".\n`);
      sessionLogger.setExitContext({
        reason: 'input_error',
        exit_code: 1,
        message: `No MCP server found with name "${name}" (empty scope)`,
        source: 'mcp.remove',
      });
      process.exit(1);
    }
    for (const config of removeMcpServer(
      name,
      foundScope,
      cwd,
      settings,
      commandOptions.projectConfigValidator,
    )) {
      await cleanupOauthCredentials(
        name,
        config,
        commandOptions.prepareServerConfig,
      );
    }
    process.stdout.write(
      `Removed MCP server "${name}" from ${foundScope} config.\n`,
    );
    return;
  }

  // Multiple scopes: list them and require the user to specify.
  // 複数のスコープで見つかったら一覧を表示し、利用者にスコープの指定を求める。
  const lines: string[] = [
    `Error: MCP server "${name}" exists in multiple scopes:`,
  ];
  for (const s of scopes) {
    lines.push(`  - ${await describeScopeLocation(s, cwd, settings)}`);
  }
  lines.push('');
  lines.push('To remove from a specific scope, use:');
  for (const s of scopes) {
    lines.push(`  ${BRAND_CLI_BIN} mcp remove "${name}" -s ${s}`);
  }
  process.stderr.write(`${lines.join('\n')}\n`);
  sessionLogger.setExitContext({
    reason: 'input_error',
    exit_code: 1,
    message: `MCP server "${name}" exists in multiple scopes`,
    source: 'mcp.remove',
  });
  process.exit(1);
}

// 【補足】引数名の取り違えに注意: 関数の引数 options は RemoveMcpServerCommandOptions（製品側の設定）、
// action の第 2 引数 commandOptions は Commander が解析した CLI オプション（--scope）で、
// 他のファイルとは名前の役割が逆になっている。
export function createRemoveCommand(
  options: RemoveMcpServerCommandOptions = {},
) {
  return new Command('remove')
    .description('Remove a server')
    .argument('<name>', 'Name of the server')
    .addOption(
      new Option(
        '-s, --scope <scope>',
        'Configuration scope (user, local, or project). If not specified, removes from the scope the server is defined in; errors if it exists in multiple scopes.',
      ).choices(['user', 'local', 'project'] as const),
    )
    .action(async (name, commandOptions) => {
      const { exitCli } = await import('../../utils/exitCli.js');
      await removeMcpServerCommand(
        name,
        { scope: commandOptions.scope },
        options,
      );
      await exitCli();
    });
}
