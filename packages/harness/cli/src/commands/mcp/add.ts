/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// File for 'qwen mcp add' command
// 'qwen mcp add' コマンドの実装。
// 【補足】このファイルの役割: `qwen mcp add <name> <commandOrUrl> [args...]` を定義する。
// 流れ: Commander が解析したオプション → readAddCommandOptions() で正規化 →
// buildMcpServerConfig() で MCPServerConfig を組み立て → save.ts の saveNewMcpServer() で保存。
// 構文定義（createMcpAddCommandBase）と各部品は plugin-commands.ts から外部製品にも公開され、
// 製品側が独自アクションで差し替えられる。登録元は mcp/index.ts の createMcpCommand()。
import type { McpCommandOptions } from './options.js';
import { Command, Option } from '@commander-js/extra-typings';
import type { MCPServerConfig } from '@qwen-code/core';
import { saveNewMcpServer } from './save.js';

/**
 * Flatten each `--flag a,b` occurrence into a string array, preserving the
 * repeat-flag form (`--flag a --flag b`). Trims whitespace and drops empties.
 */
// `--flag a,b` を出現ごとに展開し、1 つの文字列配列にする。
// `--flag a --flag b` のような繰り返し指定を保ち、前後の空白と空の値を取り除く。
function splitCommaList(values: string[]): string[] {
  return values.flatMap((v) =>
    v
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  );
}

// 【補足】AddServerOptions は正規化済みのオプション（数値は number、カンマ区切りは配列に変換済み）。
// AddCommandParsedOptions は Commander から受け取った生の値（すべて文字列ベース）。
// transportExplicit は利用者が -t/--type を明示したかどうか（URL からの自動判定と区別するため）。
// `field: T | undefined` は「キーは必須だが値は undefined 可」、`field?: T` は「キー自体を省略可」という違いがある。
export interface AddServerOptions {
  scope: string;
  transport: string | undefined;
  transportExplicit: boolean;
  env: string[] | undefined;
  header: string[] | undefined;
  headersHelper: string | undefined;
  clientId: string | undefined;
  clientSecret: boolean | undefined;
  callbackPort: number | undefined;
  timeout?: number;
  trust?: boolean;
  alwaysAllow?: string[];
  description?: string;
  includeTools?: string[];
  excludeTools?: string[];
}

export interface AddCommandParsedOptions {
  scope: string;
  transport?: string;
  type?: string;
  env?: string[];
  header?: string[];
  headersHelper?: string;
  clientId?: string;
  clientSecret?: boolean;
  callbackPort?: string;
  timeout?: string;
  trust?: boolean;
  alwaysAllow?: string;
  description?: string;
  includeTools?: string[];
  excludeTools?: string[];
}

// 【補足】Commander の生オプションを AddServerOptions へ変換する。
// `--type` は `--transport` の隠し別名で、`??`（null 合体演算子。左辺が null/undefined のときだけ右辺）で
// --transport を優先する。--always-allow は 1 つの文字列、--include-tools/--exclude-tools は可変長
// （`<x...>`）なので配列で受け取り、どちらも splitCommaList() でカンマ区切りを展開する。
export function readAddCommandOptions(
  options: AddCommandParsedOptions,
): AddServerOptions {
  const transport = options.transport ?? options.type;
  return {
    scope: options.scope,
    transport,
    transportExplicit: transport !== undefined,
    env: options.env,
    header: options.header,
    headersHelper: options.headersHelper,
    clientId: options.clientId,
    clientSecret: options.clientSecret,
    callbackPort: options.callbackPort
      ? Number(options.callbackPort)
      : undefined,
    timeout: options.timeout ? Number(options.timeout) : undefined,
    trust: options.trust,
    alwaysAllow: options.alwaysAllow
      ? splitCommaList([options.alwaysAllow])
      : undefined,
    description: options.description,
    includeTools: options.includeTools
      ? splitCommaList(options.includeTools)
      : undefined,
    excludeTools: options.excludeTools
      ? splitCommaList(options.excludeTools)
      : undefined,
  };
}

export interface AddServerConfig {
  readonly config: MCPServerConfig;
  readonly transport: string;
}

// 【補足】コマンド/URL・引数・正規化済みオプションから、保存する MCPServerConfig を組み立てる。
// 1. 通信方式（transport）を決める: 明示指定 > URL らしければ 'http' > それ以外は 'stdio'。
// 2. -H "Key: Value" をヘッダーのオブジェクトに変換（値に ':' を含む場合も join で復元）。
// 3. sse/http/ws ならリモートサーバーとして url・headers・oauth を設定。
//    stdio ならローカルコマンドとして command・args・env（KEY=value）を設定。
// 4. undefined の項目を取り除いて返す（設定ファイルに不要なキーを書かないため）。
// 戻り値の transport は保存成功メッセージの表示用。
export async function buildMcpServerConfig(
  commandOrUrl: string,
  args: Array<string | number> | undefined,
  options: AddServerOptions,
): Promise<AddServerConfig> {
  const { readClientSecret } = await import('../../utils/clientSecret.js');
  const {
    transport: explicitTransport,
    env,
    header,
    headersHelper,
    clientId,
    clientSecret: clientSecretFlag,
    callbackPort,
    timeout,
    trust,
    alwaysAllow,
    description,
    includeTools,
    excludeTools,
  } = options;

  // URL-ish heuristic for auto-detecting HTTP transport.
  // HTTP 通信を自動検出するため、値が URL に見えるかを判定する。
  const looksLikeUrl =
    commandOrUrl.startsWith('http://') ||
    commandOrUrl.startsWith('https://') ||
    commandOrUrl.startsWith('localhost') ||
    commandOrUrl.endsWith('/sse') ||
    commandOrUrl.endsWith('/mcp');

  // Auto-detect transport from URL when not explicitly specified.
  // 明示的な指定がない場合は URL からトランスポートを自動検出する。
  const transport = explicitTransport ?? (looksLikeUrl ? 'http' : 'stdio');

  // 【補足】`header?.reduce(...)` はオプショナルチェーン。header が undefined なら reduce を呼ばず
  // headers も undefined になる（Java なら事前の null チェックが必要な箇所）。
  const headers = header?.reduce(
    (acc, curr) => {
      const [key, ...valueParts] = curr.split(':');
      const value = valueParts.join(':').trim();
      if (key.trim() && value) {
        acc[key.trim()] = value;
      }
      return acc;
    },
    {} as Record<string, string>,
  );

  // Build the oauth sub-object only when at least one OAuth field is set.
  // OAuth のフィールドが 1 つでも指定されている場合だけ、oauth サブオブジェクトを作る。
  const buildOauthConfig = (
    secretValue: string | undefined,
  ): MCPServerConfig['oauth'] | undefined => {
    if (!clientId && callbackPort === undefined && secretValue === undefined) {
      return undefined;
    }
    const oauth: NonNullable<MCPServerConfig['oauth']> = {};
    if (clientId !== undefined) oauth.clientId = clientId;
    if (callbackPort !== undefined) oauth.callbackPort = callbackPort;
    if (secretValue !== undefined) oauth.clientSecret = secretValue;
    return oauth;
  };

  let newServer: Partial<MCPServerConfig> = {};

  switch (transport) {
    case 'sse':
    case 'http':
    case 'ws': {
      // Read secret BEFORE writing config so cancellation doesn't leave partial state.
      // 取り消したときに不完全な設定が残らないよう、機密値の入力を受けてから設定を書き込む。
      const secretValue =
        clientSecretFlag && clientId ? await readClientSecret() : undefined;

      newServer = {
        url: commandOrUrl,
        type: transport,
        headers,
        headersHelper,
        oauth: buildOauthConfig(secretValue),
        timeout,
        trust,
        alwaysAllow,
        description,
        includeTools,
        excludeTools,
      };
      break;
    }
    case 'stdio':
    default: {
      // Warn if args look like an OAuth-only setup but transport is stdio.
      // 引数が OAuth 専用の設定に見え、通信方式が stdio の場合は警告する。
      if (clientId || clientSecretFlag || callbackPort !== undefined) {
        process.stderr.write(
          'Warning: --client-id, --client-secret, and --callback-port are only supported for HTTP/SSE transports and will be ignored for stdio.\n',
        );
      }

      newServer = {
        command: commandOrUrl,
        args: args?.map(String),
        env: env?.reduce(
          (acc, curr) => {
            // 【補足】split('=') の 2 要素目だけを使うため、値に '=' を含む場合は最初の '=' 以降が切り捨てられる。
            const [key, value] = curr.split('=');
            if (key && value) {
              acc[key] = value;
            }
            return acc;
          },
          {} as Record<string, string>,
        ),
        timeout,
        trust,
        alwaysAllow,
        description,
        includeTools,
        excludeTools,
      };
      break;
    }
  }

  // Remove undefined fields
  // undefined のフィールドを取り除く。
  const config = Object.fromEntries(
    Object.entries(newServer).filter(([, value]) => value !== undefined),
  ) as MCPServerConfig;

  return { config, transport };
}

// 【補足】アクションを持たない構文定義だけのコマンド。allowUnknownOption() は未知のオプションを
// エラーにしない設定。サーバーコマンド側のオプションは `qwen mcp add s npx -- -y pkg` のように
// `--` の後ろに置くと args として確実に渡せる（add.test.ts で検証済み）。
// --timeout / --trust などは hideHelp() でヘルプには出さないが利用は可能な隠しオプション。
export function createMcpAddCommandBase() {
  return new Command('add')
    .description('Add a server')
    .allowUnknownOption()
    .argument('<name>', 'Name of the server')
    .argument('[commandOrUrl]', 'Command (stdio) or URL (sse, http)')
    .argument('[args...]', 'Additional arguments for the server command')
    .addOption(
      new Option(
        '-s, --scope <scope>',
        'Configuration scope (user, local, or project)',
      )
        .choices(['user', 'local', 'project'] as const)
        .default('local'),
    )
    .addOption(
      new Option(
        '-t, --transport <transport>',
        'Transport type (stdio, sse, http, ws). Defaults to stdio if not specified.',
      ).choices(['stdio', 'sse', 'http', 'ws'] as const),
    )
    .addOption(new Option('--type <transport>').hideHelp())
    .option(
      '-e, --env <env...>',
      'Set environment variables (e.g. -e KEY=value)',
    )
    .option(
      '-H, --header <header...>',
      'Set HTTP headers for SSE and HTTP transports (e.g. -H "X-Api-Key: abc123")',
    )
    .option(
      '--headers-helper <headersHelper>',
      'External script to generate dynamic HTTP headers.',
    )
    .option('--client-id <clientId>', 'OAuth client ID for HTTP/SSE servers')
    .option(
      '--client-secret',
      'Prompt for OAuth client secret (or set MCP_CLIENT_SECRET env var)',
    )
    .option('--callback-port <callbackPort>', 'Fixed port for OAuth callback')
    .addOption(
      new Option(
        '--timeout <timeout>',
        'Set connection timeout in milliseconds',
      ).hideHelp(),
    )
    .addOption(
      new Option(
        '--trust',
        'Trust the server (bypass all tool call confirmation prompts)',
      ).hideHelp(),
    )
    .addOption(
      new Option(
        '--always-allow <alwaysAllow>',
        'Comma-separated list of tool names to auto-approve',
      ).hideHelp(),
    )
    .addOption(
      new Option(
        '--description <description>',
        'Set the description for the server',
      ).hideHelp(),
    )
    .addOption(
      new Option(
        '--include-tools <includeTools...>',
        'Comma-separated list of tool names to include',
      ).hideHelp(),
    )
    .addOption(
      new Option(
        '--exclude-tools <excludeTools...>',
        'Comma-separated list of tool names to exclude',
      ).hideHelp(),
    );
}

// 【補足】標準アクション付きの `add` コマンド。commandOrUrl が無ければ例外を投げ、
// 正常時は保存後に exitCli() で終了する。commandOptions からは projectConfigValidator だけを使う。
export function createAddCommand(commandOptions: McpCommandOptions = {}) {
  return createMcpAddCommandBase().action(
    async (name, commandOrUrl, args, options) => {
      const { exitCli } = await import('../../utils/exitCli.js');
      if (!commandOrUrl) {
        throw new Error(
          'Missing required argument: commandOrUrl. Provide the command (stdio) or URL (sse, http), optionally using `--` to separate command args.',
        );
      }

      const parsed = readAddCommandOptions(options as AddCommandParsedOptions);
      const { config, transport } = await buildMcpServerConfig(
        commandOrUrl,
        args as Array<string | number>,
        parsed,
      );
      await saveNewMcpServer(name, config, parsed.scope, {
        source: 'mcp.add',
        projectConfigValidator: commandOptions.projectConfigValidator,
        transport,
      });
      await exitCli();
    },
  );
}
