/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import chalk from 'chalk';
// File for 'qwen mcp list' command
// 'qwen mcp list' コマンドの実装。
// 【補足】このファイルの役割: `qwen mcp list` を定義し、設定済みの全 MCP サーバーについて実際に接続を試み、
// 状態（Connected / Disconnected / Needs authentication / Blocked / Disabled）を 1 行ずつ表示する。
// 接続確認 getServerStatus() と設定読み込み loadMcpCommandContext() / getMcpServersFromConfig() は
// mcp/get.ts・mcp/enable.ts・mcp/disable.ts からも使われ、plugin-commands.ts から外部製品にも公開される。
// 登録元は mcp/index.ts の createMcpCommand()。
import type { McpCommandOptions } from './options.js';
import { Command } from '@commander-js/extra-typings';
import { createCliSettingsService } from '../../config/createCliSettingsService.js';
import {
  MCPServerStatus,
  McpClientContext,
  createTransport,
  runLogger,
  expandMcpEnvVars,
  mcpServerRequiresOAuth,
  isAuthenticationError,
  McpAuthorizationRequiredError,
} from '@qwen-code/core';
import { ProtocolErrorCode, ProtocolError } from '@modelcontextprotocol/client';
import type { MCPServerConfig } from '@qwen-code/core';
import type { MergedSettings, SettingSource } from '../../config/settings.js';

// 【補足】エラーが「認証が必要」を意味するかどうか。HTTP 401 などの認証エラーと、
// OAuth 認可が必要なことを示す McpAuthorizationRequiredError の両方を対象にする。
function needsAuthentication(error: unknown): boolean {
  return (
    isAuthenticationError(error) ||
    error instanceof McpAuthorizationRequiredError
  );
}

// 【補足】マージ済み設定の mcpServers に、プロジェクトの .mcp.json の内容を重ねたものを返す。
// スプレッド構文 `{ ...a, ...b }` は後勝ちなので、同名サーバーは .mcp.json の定義が優先される。
// settings を省略すると resolveCommandSettings() で読み込み直す。
export async function getMcpServersFromConfig(
  settings?: MergedSettings,
  validator?: McpCommandOptions['projectConfigValidator'],
): Promise<Record<string, MCPServerConfig>> {
  if (!settings) {
    const { resolveCommandSettings } = await import(
      '../../config/createCliSettingsService.js'
    );
    settings = (await resolveCommandSettings()).merged;
  }

  const { loadProjectMcpJson } = await import(
    '../../config/mcp/projectMcpJson.js'
  );
  const projectMcpServers = loadProjectMcpJson(process.cwd(), validator);
  const mcpServers = { ...settings.mcpServers, ...projectMcpServers };

  return mcpServers;
}

const MCP_LIST_DEFAULT_TIMEOUT_MSEC = 5000;

// 【補足】実際に MCP サーバーへ接続して状態を判定する。処理の流れ:
// 1. 未信頼ワークスペースの stdio サーバーは起動せずに DISCONNECTED を返す（セキュリティ上の制約）。
// 2. negotiate: stdio と（sse/ws/sdk 以外の）HTTP 系では、プロトコル版（era）の自動交渉を有効にする。
//    stdio では交渉のための probe に 5 秒のタイムアウトを付ける。
// 3. core と同じ createTransport() でトランスポートを作る。失敗時は認証要否を記録して DISCONNECTED。
// 4. client.connect() を 5 秒のタイムアウトで実行。probe 段階の HTTP 500 なら 1 回だけ作り直して
//    従来方式（legacy）で再接続する。
// 5. 旧世代のプロトコルなら ping で疎通を確認し、成功したら CONNECTED。
//    いずれかで例外が出たら認証要否を mcpServerRequiresOAuth に記録して DISCONNECTED。
// MCP SDK（@modelcontextprotocol/client）は動的 import で、list 実行時にだけ読み込む。
async function testMCPConnection(
  serverName: string,
  config: MCPServerConfig,
  isTrusted: boolean,
  activeSettings: MergedSettings,
): Promise<MCPServerStatus> {
  const { Client, SdkError, SdkErrorCode, SdkHttpError } = await import(
    '@modelcontextprotocol/client'
  );
  // SECURITY: Only test connection if workspace is trusted or if it's a remote server.
  // stdio servers execute local commands and must never run in untrusted workspaces.
  // 接続を試すのは、ワークスペースが信頼済みの場合か、リモートサーバーの場合だけ。
  // stdio サーバーはローカルコマンドを実行するため、未信頼のワークスペースでは絶対に起動しない。
  const isStdio = !!config.command;
  if (isStdio && !isTrusted) {
    return MCPServerStatus.DISCONNECTED;
  }

  const negotiate =
    isStdio ||
    ((config.url || config.httpUrl) &&
      config.type !== 'sse' &&
      config.type !== 'ws' &&
      config.type !== 'sdk');
  const createClient = () =>
    new Client(
      {
        name: 'mcp-test-client',
        version: '0.0.1',
      },
      {
        ...(negotiate
          ? {
              versionNegotiation: {
                mode: 'auto' as const,
                ...(isStdio ? { probe: { timeoutMs: 5_000 } } : {}),
              },
            }
          : {}),
      },
    );
  let client = createClient();
  const isProbeHttp500 = (error: unknown): boolean =>
    error instanceof SdkError &&
    error.code === SdkErrorCode.EraNegotiationFailed &&
    error instanceof SdkHttpError &&
    error.status === 500;

  // 【補足】McpClientContext はトランスポート作成時の環境を表す。sanitizationConfig により、
  // stdio サーバーへ渡す環境変数から機密値を伏せ、advanced.excludedEnvVars の変数は渡さない。
  // emitDiagnostic は接続中の診断メッセージの出力先（コールバック）。
  const mcpContext = new McpClientContext({
    sanitizationConfig: {
      enableEnvironmentVariableRedaction: true,
      allowedEnvironmentVariables: [],
      blockedEnvironmentVariables: activeSettings.advanced.excludedEnvVars,
    },
    emitDiagnostic: (
      severity: 'info' | 'warning' | 'error',
      message: string,
      error?: unknown,
      serverName?: string,
    ) => {
      // In non-interactive list, we log everything through runLogger for consistency
      // 非対話の一覧表示では、出力を統一するためにすべて runLogger 経由で記録する。
      if (severity === 'error') {
        runLogger.error(
          chalk.red(`Error${serverName ? ` (${serverName})` : ''}: ${message}`),
          error,
        );
      } else if (severity === 'warning') {
        runLogger.warn(
          chalk.yellow(
            `Warning${serverName ? ` (${serverName})` : ''}: ${message}`,
          ),
          error,
        );
      } else {
        runLogger.log(message, error);
      }
    },
    isTrustedFolder: () => isTrusted,
  });

  let transport;
  try {
    // Use the same transport creation logic as core
    // Core と同じ方法でトランスポートを作成する。
    transport = await createTransport(serverName, config, false, mcpContext);
  } catch (error) {
    if (needsAuthentication(error)) {
      mcpServerRequiresOAuth.set(serverName, true);
    }
    await client.close();
    return MCPServerStatus.DISCONNECTED;
  }

  try {
    // Attempt actual MCP connection with short timeout to keep the list
    // command responsive. A probe-stage HTTP 500 rebuilds the client and
    // transport once and retries the legacy initialize handshake.
    // 一覧の応答を遅らせないよう、短いタイムアウトで実際の MCP 接続を試す。
    // 確認中に HTTP 500 が返った場合は、クライアントとトランスポートを
    // 一度作り直し、従来の initialize ハンドシェイクを再試行する。
    try {
      await client.connect(transport, {
        timeout: MCP_LIST_DEFAULT_TIMEOUT_MSEC,
      });
    } catch (error) {
      if (!isProbeHttp500(error)) throw error;
      await client.close().catch(() => undefined);
      client = createClient();
      transport = await createTransport(serverName, config, false, mcpContext);
      await client.connect(transport, {
        timeout: MCP_LIST_DEFAULT_TIMEOUT_MSEC,
        prior: { kind: 'legacy' },
      });
    }

    // Test basic MCP protocol by pinging the server.
    // A minimal server may legitimately not implement ping (Method not found);
    // a successful connect() still proves it is usable. Any other failure
    // (connection dropped, timeout) means the server is not actually reachable.
    // The 2026-07-28 era removed ping entirely, so a modern connection is
    // already proven by the discover handshake.
    // サーバーに ping を送り、MCP の基本的な通信を確認する。
    // 最小限のサーバーは正当に ping を未実装とする場合がある（Method not found）。
    // その場合も connect() が成功すれば利用可能と分かる。
    // それ以外の失敗（接続断やタイムアウトなど）は、実際にサーバーに到達できないことを示す。
    // 2026-07-28 版では ping が廃止されたため、新しい接続は
    // discover ハンドシェイクだけで確認できる。
    if (client.getProtocolEra() !== 'modern') {
      try {
        await client.ping({ timeout: MCP_LIST_DEFAULT_TIMEOUT_MSEC });
      } catch (e) {
        if (needsAuthentication(e)) {
          throw e;
        }
        if (!(e instanceof ProtocolError) || e.code !== ProtocolErrorCode.MethodNotFound) {
          throw e;
        }
        runLogger.debug(
          `MCP ping not implemented for ${serverName}, but connect succeeded`,
          e,
        );
      }
    }

    await client.close();
    mcpServerRequiresOAuth.delete(serverName);
    return MCPServerStatus.CONNECTED;
  } catch (error) {
    if (needsAuthentication(error)) {
      mcpServerRequiresOAuth.set(serverName, true);
    }
    await transport.close();
    return MCPServerStatus.DISCONNECTED;
  }
}

// 【補足】接続を試す前に、そもそも読み込み可能なサーバーかを canLoadServer() で判定する。
// - mcp.allowed / mcp.excluded（許可・除外リスト）で弾かれた → BLOCKED
// - セッション限定の無効化、設定ファイルの disabled: true など → DISABLED
// - 読み込み可能 → testMCPConnection() で実際に接続して判定
// 呼び出し元: 本ファイルの listMcpServers()、mcp/get.ts の printSummary()。
export async function getServerStatus(
  serverName: string,
  server: MCPServerConfig,
  isTrusted: boolean,
  activeSettings: MergedSettings,
): Promise<MCPServerStatus> {
  const { canLoadServer, McpServerEnablementManager, normalizeServerId } =
    await import('../../config/mcp/index.js');
  const mcpEnablementManager = McpServerEnablementManager.getInstance();
  const loadResult = await canLoadServer(serverName, {
    allowedList: activeSettings.mcp?.allowed,
    excludedList: activeSettings.mcp?.excluded,
    enablement: {
      isSessionDisabled: (id) => mcpEnablementManager.isSessionDisabled(id),
      isFileEnabled: async (id) => {
        const configured = Object.entries(activeSettings.mcpServers).find(
          ([name]) => normalizeServerId(name) === normalizeServerId(id),
        );
        return configured?.[1].disabled !== true;
      },
    },
    serverDisabled: server.disabled,
  });

  if (!loadResult.allowed) {
    if (
      loadResult.blockType === 'allowlist' ||
      loadResult.blockType === 'excludelist'
    ) {
      return MCPServerStatus.BLOCKED;
    }
    return MCPServerStatus.DISABLED;
  }

  // Test all server types by attempting actual connection
  // どの種別のサーバーでも、実際に接続を試みて確認する。
  return testMCPConnection(serverName, server, isTrusted, activeSettings);
}

export interface McpCommandContext {
  readonly settings: MergedSettings;
  readonly isTrusted: boolean;
  readonly mcpServers: Record<string, MCPServerConfig>;
}

// 【補足】mcp コマンド共通の前処理。--setting-sources で選ばれた読み込み元から設定をマージし、
// ワークスペースの信頼状態と、.mcp.json を含めたサーバー一覧をまとめて返す。
// 設定の読み込みエラーは警告ログに出すだけで処理は続ける。
export async function loadMcpCommandContext(
  settingSources?: readonly SettingSource[],
  validator?: McpCommandOptions['projectConfigValidator'],
): Promise<McpCommandContext> {
  const { getFlagSettingsInput, restoreLoadedEnvironment } = await import(
    '../../config/settings.js'
  );
  // Command discovery already loaded legacy .env values. Reapply only the
  // environment permitted by this command's sources and project trust.
  // コマンド探索はすでに従来の .env の値を読み込んでいる。このコマンドの
  // 読み込み元とプロジェクトの信頼状態で許可された環境だけを適用し直す。
  restoreLoadedEnvironment();
  const service = await createCliSettingsService();
  const {
    merged: settings,
    isTrusted,
    errors,
  } = service.resolve({
    projectPath: process.cwd(),
    sources: settingSources,
    flagSettings: getFlagSettingsInput(),
  });
  for (const error of errors)
    runLogger.warn(`Error in ${error.path}: ${error.message}`);

  return {
    settings,
    isTrusted,
    mcpServers: await getMcpServersFromConfig(settings, validator),
  };
}

// 【補足】サーバーを 1 つずつ順番に（for...of 内の await で直列に）接続確認して表示する。
// 1 サーバーあたり最大で数秒のタイムアウトがあるため、サーバー数が多いと一覧に時間がかかる。
// プラグイン由来のサーバーには「(from プラグイン名)」を付け、URL は環境変数を展開して表示する。
export async function listMcpServers(
  settingSources?: readonly SettingSource[],
  validator?: McpCommandOptions['projectConfigValidator'],
): Promise<void> {
  const {
    mcpServers,
    settings: activeSettings,
    isTrusted,
  } = await loadMcpCommandContext(settingSources, validator);
  const serverNames = Object.keys(mcpServers);

  if (serverNames.length === 0) {
    process.stdout.write('No MCP servers configured.\n');
    return;
  }

  process.stdout.write('Configured MCP servers:\n\n');

  for (const serverName of serverNames) {
    const server = mcpServers[serverName];

    const status = await getServerStatus(
      serverName,
      server,
      isTrusted,
      activeSettings,
    );

    let statusIndicator = '';
    let statusText = '';
    switch (status) {
      case MCPServerStatus.CONNECTED:
        statusIndicator = chalk.green('✓');
        statusText = 'Connected';
        break;
      case MCPServerStatus.CONNECTING:
        statusIndicator = chalk.yellow('…');
        statusText = 'Connecting';
        break;
      case MCPServerStatus.BLOCKED:
        statusIndicator = chalk.red('⛔');
        statusText = 'Blocked';
        break;
      case MCPServerStatus.DISABLED:
        statusIndicator = chalk.gray('○');
        statusText = 'Disabled';
        break;
      case MCPServerStatus.DISCONNECTED:
      default:
        if (mcpServerRequiresOAuth.has(serverName)) {
          statusIndicator = chalk.yellow('🔑');
          statusText = 'Needs authentication';
        } else {
          statusIndicator = chalk.red('✗');
          statusText = 'Disconnected';
        }
        break;
    }

    let serverInfo =
      serverName +
      (server.plugin?.name ? ` (from ${server.plugin.name})` : '') +
      ': ';
    if (server.url) {
      const type = server.type || 'http';
      const expandedUrl = expandMcpEnvVars(server.url, process.env);
      serverInfo += `${expandedUrl} (${type})`;
    } else if (server.command) {
      serverInfo += `${server.command} ${server.args?.join(' ') || ''} (stdio)`;
    }

    const connectionInfo =
      status === MCPServerStatus.CONNECTED ? ' · Direct MCP Server' : '';
    process.stdout.write(
      `${statusIndicator} ${serverInfo} - ${statusText}${connectionInfo}\n`,
    );
  }
}

// 【補足】親コマンドのグローバルオプション --setting-sources を optsWithGlobals() で取得し、
// user/project/local だけに絞り込んで listMcpServers() に渡す（mcp/get.ts と同じ処理）。
export function createListCommand(commandOptions: McpCommandOptions = {}) {
  return new Command('list')
    .description('List all configured MCP servers')
    .action(async (_options, command) => {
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
      await listMcpServers(
        settingSources,
        commandOptions.projectConfigValidator,
      );
      await exitCli();
    });
}
