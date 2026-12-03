/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// File for 'qwen mcp add-json' command
// 'qwen mcp add-json' コマンドの実装。
// 【補足】このファイルの役割: `qwen mcp add-json <name> '<json>'` で、JSON 文字列として渡された
// MCP サーバー設定をそのまま保存する。処理は 3 段階（parseAddJsonConfig → applyAddJsonClientSecret →
// save.ts の saveNewMcpServer）で、各段階の関数は plugin-commands.ts から外部製品向けにも公開される。
// 登録元は mcp/index.ts の createMcpCommand()。
import type { McpCommandOptions } from './options.js';
import { Command, Option } from '@commander-js/extra-typings';
import {
  type MCPServerConfig,
  sessionLogger,
} from '@qwen-code/core';
import { saveNewMcpServer } from './save.js';

// 【補足】JSON 文字列を解析し、プレーンなオブジェクトであることだけを確認して MCPServerConfig として返す。
// フィールドごとのスキーマ検証はここでは行わない（`as MCPServerConfig` は型の主張であり、Java のキャストと違い
// 実行時チェックはない）。不正な JSON や配列・null の場合は stderr に出して process.exit(1) で終了する。
// `parsed: unknown` は any と異なり、型を絞り込むまでプロパティにアクセスできない安全な型。
export async function parseAddJsonConfig(json: string): Promise<MCPServerConfig> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    process.stderr.write(
      `Error: Invalid JSON string. Please provide a valid JSON configuration.\n`,
    );
    sessionLogger.setExitContext({
      reason: 'input_error',
      exit_code: 1,
      message: 'Invalid JSON string for MCP server config',
      source: 'mcp.addJson',
    });
    process.exit(1);
  }

  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    process.stderr.write(
      `Error: JSON configuration must be an object, not ${Array.isArray(parsed) ? 'an array' : String(parsed)}.\n`,
    );
    sessionLogger.setExitContext({
      reason: 'input_error',
      exit_code: 1,
      message: 'JSON configuration must be an object',
      source: 'mcp.addJson',
    });
    process.exit(1);
  }

  return { ...parsed } as MCPServerConfig;
}

export async function applyAddJsonClientSecret(
  serverConfig: MCPServerConfig,
  clientSecretFlag: boolean | undefined,
): Promise<void> {
  // If --client-secret was requested and the config is an HTTP/SSE server
  // with oauth.clientId configured, interactively read the secret BEFORE
  // writing so cancellation does not leave partial state on disk.
  // --client-secret が指定され、oauth.clientId が
  // 設定済みの HTTP/SSE サーバーなら、書き込みの前に対話入力でシークレットを
  // 受け取る。取り消し時に中途半端な設定をディスクへ残さないため。
  const type = (serverConfig as { type?: string }).type;
  const oauth = (serverConfig as { oauth?: { clientId?: string } }).oauth;
  const needsSecret =
    clientSecretFlag === true &&
    (type === 'sse' || type === 'http') &&
    typeof oauth?.clientId === 'string' &&
    oauth.clientId.length > 0;

  // 【補足】needsSecret が false なら何もしない。readClientSecret() は動的 import で遅延読み込みする
  // （utils/clientSecret.ts。MCP_CLIENT_SECRET 環境変数か対話プロンプトから値を得る）。
  // 取得した値は serverConfig.oauth.clientSecret に書き込む（引数のオブジェクトを直接書き換える副作用あり）。
  if (!needsSecret) return;

  const { readClientSecret } = await import('../../utils/clientSecret.js');
  try {
    const secret = await readClientSecret();
    (serverConfig as unknown as { oauth: { clientSecret?: string } }).oauth = {
      ...(oauth ?? {}),
      clientSecret: secret,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`Error: ${message}\n`);
    sessionLogger.setExitContext({
      reason: 'fatal_error',
      exit_code: 1,
      message: `Client secret error: ${message}`,
      source: 'mcp.addJson',
    });
    process.exit(1);
  }
}

// 【補足】Base はアクションを持たない「構文だけ」のコマンド定義。外部製品が `.action()` を自前で付けて
// 再利用できるよう、createAddJsonCommand()（標準アクション付き）と分けてある。
export function createMcpAddJsonCommandBase() {
  return new Command('add-json')
    .description('Add a server from a JSON config string')
    .argument('<name>', 'Name of the server')
    .argument('<json>', 'JSON configuration string')
    .addOption(
      new Option(
        '-s, --scope <scope>',
        'Configuration scope (user, local, or project)',
      )
        .choices(['user', 'local', 'project'] as const)
        .default('local'),
    )
    .option(
      '--client-secret',
      'Prompt for OAuth client secret (or set MCP_CLIENT_SECRET env var)',
    );
}

export function createAddJsonCommand(commandOptions: McpCommandOptions = {}) {
  return createMcpAddJsonCommandBase().action(async (name, json, options) => {
    const { exitCli } = await import('../../utils/exitCli.js');
    const serverConfig = await parseAddJsonConfig(json);
    await applyAddJsonClientSecret(
      serverConfig,
      options.clientSecret as boolean | undefined,
    );
    await saveNewMcpServer(name, serverConfig, options.scope, {
      source: 'mcp.addJson',
      projectConfigValidator: commandOptions.projectConfigValidator,
    });
    await exitCli();
  });
}
