/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import chalk from 'chalk';
// File for 'qwen mcp get' command
// 'qwen mcp get' コマンドの実装。
// 【補足】このファイルの役割: `qwen mcp get <name> [-s scope] [--json]` を定義し、1 つの MCP サーバーの
// 設定場所・接続状態・設定内容を表示する。サーバーの検索部分 resolveMcpServerForCommand() は
// plugin-commands.ts から外部製品にも公開される。接続状態の確認は mcp/list.ts の getServerStatus() を使う。
// 登録元は mcp/index.ts の createMcpCommand()。
import type { McpCommandOptions } from './options.js';
import { Command, Option } from '@commander-js/extra-typings';
import {
  BRAND_CLI_BIN,
  MCPServerStatus,
  runLogger,
  type MCPServerConfig,
  expandMcpEnvVars,
  mcpServerRequiresOAuth,
} from '@qwen-code/core';
import { createCliSettingsService } from '../../config/createCliSettingsService.js';
import type { MergedSettings, SettingSource } from '../../config/settings.js';

type Scope = 'user' | 'local' | 'project';

// Search local first (personal overrides), then project (.mcp.json), then user.
// まずローカルの個別指定を探し、次にプロジェクト（.mcp.json）、最後にユーザー設定を探す。
const SEARCH_ORDER: readonly Scope[] = ['local', 'project', 'user'] as const;

// 【補足】`readonly Scope[]` は変更不可の配列型。`as const` はリテラルを読み取り専用として固定する指定
// （ここでは型注釈があるので実質的な効果は小さい）。
// 以下 scopeLabel() / statusToText() は表示用の文字列変換だけを行う。
function scopeLabel(scope: Scope): string {
  switch (scope) {
    case 'local':
      return 'Local config (private to you in this project)';
    case 'project':
      return 'Project config (shared in this project)';
    case 'user':
      return 'User config (available in all your projects)';
    default:
      return scope;
  }
}

async function statusToText(
  status: MCPServerStatus,
  serverName: string,
): Promise<string> {
  switch (status) {
    case MCPServerStatus.CONNECTED:
      return `${chalk.green('✓')} Connected`;
    case MCPServerStatus.CONNECTING:
      return `${chalk.yellow('…')} Connecting`;
    case MCPServerStatus.BLOCKED:
      return `${chalk.red('⛔')} Blocked`;
    case MCPServerStatus.DISABLED:
      return `${chalk.gray('○')} Disabled`;
    case MCPServerStatus.DISCONNECTED:
    default:
      // 【補足】mcpServerRequiresOAuth は core 側が「OAuth 認証が必要と判明したサーバー名」を記録する Map（キーがサーバー名）。
      // 接続確認（getServerStatus）の途中で認証要求を検出すると登録されるため、切断の理由を区別して表示できる。
      if (mcpServerRequiresOAuth.has(serverName)) {
        return `${chalk.yellow('🔑')} Needs authentication`;
      }
      return `${chalk.red('✗')} Disconnected`;
  }
}

// 【補足】人が読む形式の概要を stdout に出力する。表示前に getServerStatus() で実際に接続を試すため、
// stdio サーバーでは（信頼済みワークスペースなら）コマンドが起動される点に注意。
// type が未設定の場合は command の有無で stdio / http を推定する。
// URL とヘッダー値は expandMcpEnvVars() で ${VAR} 形式の環境変数を展開してから表示する
// （そのため環境変数に入れたトークンなどの値も画面に出る）。
async function printSummary(
  name: string,
  scope: Scope,
  server: MCPServerConfig,
  location: string,
  settings: MergedSettings,
  isTrusted: boolean,
): Promise<void> {
  const { getServerStatus } = await import('./list.js');
  const status = await getServerStatus(name, server, isTrusted, settings);

  const lines: string[] = [];
  lines.push(`${name}:`);
  lines.push(`  Scope: ${scopeLabel(scope)}`);
  lines.push(`  Location: ${location}`);
  lines.push(`  Status: ${await statusToText(status, name)}`);

  const type = server.type ?? (server.command ? 'stdio' : 'http');
  lines.push(`  Type: ${type}`);
  if (status === MCPServerStatus.CONNECTED) {
    lines.push(`  Connection: Direct MCP Server`);
  }

  if (type === 'sse' || type === 'http') {
    if (server.url) {
      const expandedUrl = expandMcpEnvVars(server.url, process.env);
      lines.push(`  URL: ${expandedUrl}`);
    }
    if (server.headers && Object.keys(server.headers).length > 0) {
      lines.push('  Headers:');
      for (const [k, v] of Object.entries(server.headers)) {
        lines.push(`    ${k}: ${expandMcpEnvVars(v, process.env)}`);
      }
    }
    if (server.oauth) {
      const parts: string[] = [];
      if (server.oauth.clientId) parts.push('client_id configured');
      if (server.oauth.clientSecret) parts.push('client_secret configured');
      if (server.oauth.callbackPort !== undefined) {
        parts.push(`callback_port ${server.oauth.callbackPort}`);
      }
      if (parts.length > 0) {
        lines.push(`  OAuth: ${parts.join(', ')}`);
      }
    }
  } else {
    if (server.command) lines.push(`  Command: ${server.command}`);
    const args = Array.isArray(server.args) ? server.args : [];
    lines.push(`  Args: ${args.join(' ')}`);
    if (server.env && Object.keys(server.env).length > 0) {
      lines.push('  Environment:');
      for (const [k, v] of Object.entries(server.env)) {
        lines.push(`    ${k}=${v}`);
      }
    }
  }

  lines.push('');
  lines.push(
    `To remove this server, run: ${BRAND_CLI_BIN} mcp remove "${name}" -s ${scope}`,
  );

  process.stdout.write(`${lines.join('\n')}\n`);
}

// 【補足】--json 指定時は、保存されている生の設定（環境変数未展開・接続確認なし）を JSON で出力する。
function printJson(name: string, server: MCPServerConfig): void {
  process.stdout.write(`${JSON.stringify({ [name]: server }, null, 2)}\n`);
}

export interface ResolvedMcpServer {
  readonly name: string;
  readonly scope: Scope;
  readonly server: MCPServerConfig;
  readonly location: string;
  readonly settings: MergedSettings;
  readonly isTrusted: boolean;
}

// 【補足】サーバー名から、どのスコープのどのファイルに定義されているかを解決する。
// 1. restoreLoadedEnvironment() で .env 由来の環境変数を読み込み元の選択に合わせて戻す。
// 2. CliSettingsService で user / project / local の各設定と、マージ結果・信頼状態を読み込む。
//    読み込みエラーは警告ログに出すだけで続行する。
// 3. -s 指定があればそのスコープだけ、なければ SEARCH_ORDER の順に探し、最初に見つかったものを返す。
//    project スコープはプロジェクト設定の mcpServers に .mcp.json の内容を重ねて（同名は .mcp.json 優先）探す。
// 見つからなければ undefined（例外ではない）。
export async function resolveMcpServerForCommand(
  name: string,
  options: {
    scope: string | undefined;
    settingSources?: readonly SettingSource[];
    projectConfigValidator?: McpCommandOptions['projectConfigValidator'];
  },
): Promise<ResolvedMcpServer | undefined> {
  const cwd = process.cwd();
  const { getFlagSettingsInput, restoreLoadedEnvironment } = await import(
    '../../config/settings.js'
  );
  const { loadProjectMcpJson, getProjectMcpJsonPath } = await import(
    '../../config/mcp/projectMcpJson.js'
  );
  restoreLoadedEnvironment();
  const service = await createCliSettingsService();
  const loaded = service.resolve({
    projectPath: cwd,
    sources: options.settingSources,
    flagSettings: getFlagSettingsInput(),
  });
  for (const error of loaded.errors)
    runLogger.warn(`Error in ${error.path}: ${error.message}`);

  // Preserve scope lookup rather than selecting from the merged runtime view.
  // Project .mcp.json remains independent of settings source selection.
  // マージ済みの実行時ビューから選ばず、従来どおりスコープごとに調べる。
  // プロジェクトの .mcp.json は、設定の読み込み元の選択には依存しない。
  for (const candidate of options.scope
    ? [options.scope as Scope]
    : SEARCH_ORDER) {
    const servers = {
      ...loaded[candidate].settings.mcpServers,
      ...(candidate === 'project'
        ? loadProjectMcpJson(cwd, options.projectConfigValidator)
        : {}),
    };
    if (servers[name]) {
      return {
        name,
        scope: candidate,
        server: servers[name] as MCPServerConfig,
        location:
          candidate === 'project'
            ? getProjectMcpJsonPath(cwd)
            : loaded[candidate].path,
        settings: loaded.merged,
        isTrusted: loaded.isTrusted,
      };
    }
  }
  return undefined;
}

async function getMcpServer(
  name: string,
  options: {
    scope: string | undefined;
    json: boolean;
    settingSources?: readonly SettingSource[];
    projectConfigValidator?: McpCommandOptions['projectConfigValidator'];
  },
) {
  const resolved = await resolveMcpServerForCommand(name, options);
  if (!resolved) {
    process.stdout.write(
      `Server "${name}" not found in ${options.scope ?? 'any'} settings.\n`,
    );
    return;
  }

  if (options.json) {
    printJson(name, resolved.server);
    return;
  }

  await printSummary(
    name,
    resolved.scope,
    resolved.server,
    resolved.location,
    resolved.settings,
    resolved.isTrusted,
  );
}

// 【補足】`--setting-sources` は親コマンド側のグローバルオプションなので optsWithGlobals() で取得する。
// カンマ区切りや複数指定を展開し、user/project/local 以外の値は捨てる。
// `.filter((value): value is SettingSource => ...)` は型ガード付きの filter で、結果の配列型を
// string[] から SettingSource[] に絞り込む（Java にはない、TypeScript の型推論のための書き方）。
// 【注意: 実装との差異】description は「最終的に有効な設定（final effective configuration）の概要」と
// 説明しているが、実装はマージ結果ではなく最初に見つかったスコープの定義を表示する
// （resolveMcpServerForCommand 内の英語コメントのとおり）。
export function createGetCommand(commandOptions: McpCommandOptions = {}) {
  return new Command('get')
    .description(
      'Get details about an MCP server. Prints a summary of the final effective configuration by default.',
    )
    .argument('<name>', 'Name of the server')
    .addOption(
      new Option(
        '-s, --scope <scope>',
        'Only look up the server in a specific scope (user, local, or project). Defaults to the first scope the server is defined in.',
      ).choices(['user', 'local', 'project'] as const),
    )
    .option(
      '--json',
      'Print the raw stored config for the server as JSON instead of the summary view',
      false,
    )
    .action(async (name, options, command) => {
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
      await getMcpServer(name, {
        projectConfigValidator: commandOptions.projectConfigValidator,
        scope: options.scope,
        json: options.json,
        settingSources,
      });
      await exitCli();
    });
}
