/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { MCPServerConfig } from '../../config/config.js';
import { createDebugLogger } from '../../utils/debugLogger.js';
import {
  isPathWithin,
  resolveContainedExistingPath,
  resolveContainedPotentialPath,
  resolveExistingPathPrefix,
} from './paths.js';

// 【補足】このファイルの役割: Agent Plugins v1 形式のプラグインが同梱する `<pluginRoot>/mcp.json` を
// 読み込み、厳密に検証したうえで Qwen Code 内部の MCP サーバー設定（MCPServerConfig）へ変換する。
// MCP（Model Context Protocol）サーバーはツールを提供する外部プロセス/HTTP エンドポイントで、
// 第三者プラグインが任意のコマンドや URL を指定できるため、パス封じ込め・HTTPS 強制・ヘッダー制限などの
// セキュリティ検査が中心になっている。
// 主な呼び出し元:
//   - packages/core/src/extension/extensionManager.ts（拡張読み込み時・更新時に loadAgentPluginMcpServers）
//   - packages/core/src/tools/mcp-client.ts（stdio サーバー起動直前に validateAgentPluginStdioRuntimePaths）

// 【補足】mcp.json の $schema として受け付ける唯一の値。
export const AGENT_PLUGIN_MCP_SCHEMA =
  'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json';

const debugLogger = createDebugLogger('AGENT_PLUGINS_V1');
// 【補足】MCP クライアント（Qwen Code 側）や HTTP 層が自分で管理すべきヘッダー（小文字で保持）。
// プラグインが mcp.json でこれらを指定しても normalizeHeaders() で黙って捨てられる。
// 【推測】認証情報（authorization）やプロトコル制御用ヘッダー（mcp-session-id 等）を
// プラグインに上書きさせないため。
const CLIENT_OWNED_HEADERS = new Set([
  'accept',
  'authorization',
  'connection',
  'content-encoding',
  'content-length',
  'content-type',
  'host',
  'last-event-id',
  'mcp-protocol-version',
  'mcp-session-id',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'user-agent',
]);

// 【補足】mcp.json を読み込み、サーバー名 → MCPServerConfig のマップを返す。例外は投げない。
// 処理の流れ:
//   1. mcp.json がルート内の通常ファイルか確認して読む。無ければ（ENOENT）空。その他の失敗も警告して空。
//   2. JSON パースとトップレベル検証（validateMcpFile）。失敗したらプラグインの MCP 全体を無効化（空）。
//   3. サーバーごとに normalizeServer で変換。失敗したサーバーだけスキップ。
//      `servers[name] = ...` ではなく Object.defineProperty を使うのは、name が '__proto__' のような
//      特殊キーでもプロトタイプを書き換えず普通のプロパティとして定義するため【推測】（プロトタイプ汚染対策）。
//   4. options.createDataDir が true で stdio サーバーがあれば、プラグイン用データディレクトリ
//      （PLUGIN_DATA）と、その配下を指す cwd を mkdir する。失敗したら stdio サーバーを全て除外する。
// 呼び出し元: extensionManager.ts。読み込み時は createDataDir を既定 true で渡し、
// マニフェストのみの経路では false を渡す。
export async function loadAgentPluginMcpServers(
  pluginRoot: string,
  pluginDataRoot: string,
  options: { createDataDir?: boolean } = {},
): Promise<Record<string, MCPServerConfig>> {
  const mcpPath = path.join(pluginRoot, 'mcp.json');
  let contents: string;
  try {
    const resolvedMcpPath = resolveContainedExistingPath(pluginRoot, mcpPath);
    if (!(await fs.promises.stat(resolvedMcpPath)).isFile()) {
      debugLogger.warn(
        'Agent Plugins mcp.json is not a regular file; disabling MCP.',
      );
      return {};
    }
    contents = await fs.promises.readFile(resolvedMcpPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    debugLogger.warn(
      `Disabling Agent Plugins MCP: ${error instanceof Error ? error.message : String(error)}`,
    );
    return {};
  }

  let value: unknown;
  try {
    value = JSON.parse(contents) as unknown;
    validateMcpFile(value);
  } catch (error) {
    debugLogger.warn(
      `Disabling Agent Plugins MCP: ${error instanceof Error ? error.message : String(error)}`,
    );
    return {};
  }

  const servers: Record<string, MCPServerConfig> = {};
  for (const [name, entry] of Object.entries(value['mcpServers'])) {
    try {
      Object.defineProperty(servers, name, {
        value: normalizeServer(entry, pluginRoot, pluginDataRoot),
        enumerable: true,
        configurable: true,
        writable: true,
      });
    } catch (error) {
      debugLogger.warn(
        `Skipping Agent Plugins MCP server "${name}": ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  if (
    options.createDataDir &&
    Object.values(servers).some((server) => server.command)
  ) {
    try {
      await fs.promises.mkdir(pluginDataRoot, { recursive: true });
      const resolvedPluginDataRoot = await fs.promises.realpath(pluginDataRoot);
      for (const server of Object.values(servers)) {
        if (
          server.command &&
          server.cwd &&
          isPathWithin(resolvedPluginDataRoot, server.cwd)
        ) {
          await fs.promises.mkdir(server.cwd, { recursive: true });
        }
      }
    } catch (error) {
      debugLogger.warn(
        `Failed to create Agent Plugins data directory; disabling stdio MCP servers: ${error instanceof Error ? error.message : String(error)}`,
      );
      for (const [name, server] of Object.entries(servers)) {
        if (server.command) delete servers[name];
      }
    }
  }
  return servers;
}

// 【補足】stdio MCP サーバーを実際に起動する直前の再検証（packages/core/src/tools/mcp-client.ts から呼ばれる）。
// 読み込み時（normalizeStdioServer）から起動時までの間にファイルが差し替えられ、シンボリックリンク等で
// プラグインルート外を指すようになっていないかを、env に記録した PLUGIN_ROOT / PLUGIN_DATA を基準に確かめる。
// agentPluginV1 フラグが無い（通常の拡張の）サーバーや、command の無い HTTP サーバーは対象外。
//   - command が絶対パス（./ 指定から解決済みのもの）なら、ルート内の通常ファイルであること。
//     裸のコマンド名（例: 'node'）は PATH 解決に任せるので検査しない。
//   - cwd はプラグインルート内、それが駄目ならデータルート内の既存ディレクトリであること。
// 違反時は Error を投げ、サーバー接続は失敗する。
export function validateAgentPluginStdioRuntimePaths(
  server: MCPServerConfig,
): void {
  if (!server.agentPluginV1 || !server.command) return;
  const pluginRoot = server.env?.['PLUGIN_ROOT'];
  const pluginDataRoot = server.env?.['PLUGIN_DATA'];
  if (!pluginRoot || !pluginDataRoot) {
    throw new Error('Agent Plugins stdio server is missing runtime roots.');
  }

  if (path.isAbsolute(server.command)) {
    const command = resolveContainedExistingPath(pluginRoot, server.command);
    if (!fs.statSync(command).isFile()) {
      throw new Error('Agent Plugins stdio command must be a regular file.');
    }
  }

  if (server.cwd) {
    let cwd: string;
    try {
      cwd = resolveContainedExistingPath(pluginRoot, server.cwd);
    } catch {
      cwd = resolveContainedExistingPath(pluginDataRoot, server.cwd);
    }
    if (!fs.statSync(cwd).isDirectory()) {
      throw new Error('Agent Plugins stdio cwd must be a directory.');
    }
  }
}

// 【補足】`asserts value is ...` はアサーション関数（assertion function）の型注釈。
// 例外を投げずに戻った場合、呼び出し側では value がその型に絞り込まれる（Java には無い TypeScript 固有の仕組み）。
// トップレベルは $schema と mcpServers 以外を許さず、$schema は v1.0.0 の URL と完全一致が必要。
function validateMcpFile(value: unknown): asserts value is Record<
  string,
  unknown
> & {
  mcpServers: Record<string, unknown>;
} {
  if (!isRecord(value)) {
    throw new Error('Agent Plugins mcp.json must contain an object.');
  }
  const unknown = Object.keys(value).filter(
    (field) => field !== '$schema' && field !== 'mcpServers',
  );
  if (unknown.length > 0) {
    throw new Error(`Unknown Agent Plugins MCP field "${unknown[0]}".`);
  }
  if (value['$schema'] !== AGENT_PLUGIN_MCP_SCHEMA) {
    throw new Error(
      `Unsupported Agent Plugins MCP schema "${String(value['$schema'])}".`,
    );
  }
  if (!isRecord(value['mcpServers'])) {
    throw new Error('Agent Plugins mcpServers must be an object.');
  }
}

// 【補足】transport の種類（type）ごとに変換を振り分ける。対応するのは 'stdio'（子プロセス）と
// 'streamable-http' のみで、旧式の 'sse' やその他は明示的に拒否する。
function normalizeServer(
  value: unknown,
  pluginRoot: string,
  pluginDataRoot: string,
): MCPServerConfig {
  if (!isRecord(value) || typeof value['type'] !== 'string') {
    throw new Error('MCP server must be an object with a string type.');
  }
  switch (value['type']) {
    case 'stdio':
      return normalizeStdioServer(value, pluginRoot, pluginDataRoot);
    case 'streamable-http':
      return normalizeHttpServer(value);
    case 'sse':
      throw new Error('Legacy SSE transport is not supported.');
    default:
      throw new Error(`Unsupported MCP transport "${value['type']}".`);
  }
}

// 【補足】stdio サーバー定義を検証・変換する。
//   1. 許可フィールドは type/command/args/env/cwd のみ。command は空でない文字列、args は文字列配列、
//      env は値が文字列のオブジェクトで、予約名 PLUGIN_ROOT / PLUGIN_DATA の上書きは禁止。
//   2. cwd の既定値は '${PLUGIN_ROOT}'（このプラグインのルート）。'${PLUGIN_ROOT}' は JS の
//      テンプレートリテラルではなく普通の文字列で、後で expandPluginVariables() が置換する。
//   3. プラグインルートを realpath 解決し、データルートは未作成でもよいよう存在部分だけ解決する。
//   4. args と env 値の ${PLUGIN_ROOT} / ${PLUGIN_DATA} を展開し、env に PLUGIN_ROOT / PLUGIN_DATA を必ず設定する
//      （起動時の再検証 validateAgentPluginStdioRuntimePaths がこの値を基準に使う）。
//   5. agentPluginV1: true を付けて、後段（mcp-client.ts）が Agent Plugin 由来だと識別できるようにする。
function normalizeStdioServer(
  value: Record<string, unknown>,
  pluginRoot: string,
  pluginDataRoot: string,
): MCPServerConfig {
  assertOnlyFields(value, ['type', 'command', 'args', 'env', 'cwd']);
  const commandValue = value['command'];
  if (typeof commandValue !== 'string' || commandValue.length === 0) {
    throw new Error('Stdio command must be a non-empty string.');
  }

  const args = value['args'] ?? [];
  if (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string')) {
    throw new Error('Stdio args must be an array of strings.');
  }
  const configuredEnv = value['env'] ?? {};
  if (
    !isRecord(configuredEnv) ||
    Object.values(configuredEnv).some((entry) => typeof entry !== 'string')
  ) {
    throw new Error('Stdio env values must be strings.');
  }
  for (const key of Object.keys(configuredEnv)) {
    if (reservedEnvironmentName(key)) {
      throw new Error(`Stdio env cannot override reserved variable "${key}".`);
    }
  }
  const cwdValue = value['cwd'] ?? '${PLUGIN_ROOT}';
  if (typeof cwdValue !== 'string') {
    throw new Error('Stdio cwd must be a string.');
  }

  const pluginRootResolved = fs.realpathSync.native(pluginRoot);
  const pluginDataResolved = resolveExistingPathPrefix(pluginDataRoot);
  const rootString = pluginRootResolved;
  const dataString = pluginDataResolved;
  const command = normalizeCommand(commandValue, pluginRootResolved);
  const expandedArgs = args.map((arg) =>
    expandPluginVariables(arg, rootString, dataString),
  );
  const env = Object.fromEntries(
    Object.entries(configuredEnv).map(([key, entry]) => [
      key,
      expandPluginVariables(entry as string, rootString, dataString),
    ]),
  );
  env['PLUGIN_ROOT'] = rootString;
  env['PLUGIN_DATA'] = dataString;

  return {
    command,
    args: expandedArgs,
    env,
    cwd: normalizeCwd(
      cwdValue,
      pluginRootResolved,
      pluginDataResolved,
      rootString,
      dataString,
    ),
    agentPluginV1: true,
  };
}

// 【補足】command は次の 2 形式のみ許可する:
//   - 区切り文字もドライブ指定も含まない裸の実行ファイル名（例: 'node', 'python'）→ そのまま返し PATH 解決に任せる。
//   - './' で始まるプラグインルート相対パス（バックスラッシュ不可）→ ルート内に収まる絶対パスへ解決して返す。
// 絶対パスや '../' などはエラー。path.win32.parse で Windows 形式のドライブ指定（'C:' 等）も弾いている。
function normalizeCommand(command: string, pluginRoot: string): string {
  const bare =
    !command.includes('/') &&
    !command.includes('\\') &&
    path.win32.parse(command).root === '';
  if (bare) return command;
  if (!command.startsWith('./') || command.includes('\\')) {
    throw new Error(
      'Stdio command must be a bare executable name or a contained ./ path.',
    );
  }
  return resolveContainedPotentialPath(
    pluginRoot,
    path.resolve(pluginRoot, command.slice(2)),
  );
}

// 【補足】cwd は './'・'${PLUGIN_ROOT}'・'${PLUGIN_DATA}' のいずれかで始まる必要がある。
// 接頭辞によって「許可されるルート」（プラグインルートかデータルート）を決め、変数展開と解決をした結果が
// そのルートの外へ出ていないか（'${PLUGIN_ROOT}/../x' 等）を isPathWithin で確認する。
function normalizeCwd(
  cwd: string,
  pluginRoot: string,
  pluginDataRoot: string,
  rootString: string,
  dataString: string,
): string {
  if (cwd.includes('\\')) {
    throw new Error('Stdio cwd must use portable forward-slash paths.');
  }
  let allowedRoot: string;
  if (cwd === './' || cwd.startsWith('./')) {
    allowedRoot = pluginRoot;
  } else if (cwd === '${PLUGIN_ROOT}' || cwd.startsWith('${PLUGIN_ROOT}/')) {
    allowedRoot = pluginRoot;
  } else if (cwd === '${PLUGIN_DATA}' || cwd.startsWith('${PLUGIN_DATA}/')) {
    allowedRoot = pluginDataRoot;
  } else {
    throw new Error(
      'Stdio cwd must be a contained ./, ${PLUGIN_ROOT}, or ${PLUGIN_DATA} path.',
    );
  }

  const expanded = expandPluginVariables(cwd, rootString, dataString);
  const resolvedAllowedRoot = resolveExistingPathPrefix(allowedRoot);
  const resolved = resolveExistingPathPrefix(
    path.isAbsolute(expanded)
      ? expanded
      : path.resolve(resolvedAllowedRoot, expanded),
  );
  if (!isPathWithin(resolvedAllowedRoot, resolved)) {
    throw new Error('Expanded stdio cwd escapes its allowed root.');
  }
  return resolved;
}

// 【補足】streamable-http サーバー定義を検証・変換する。許可フィールドは type/url/headers のみ。
// URL は validateHttpUrl で検査し、MCPServerConfig では httpUrl として保持する。
// ヘッダーは normalizeHeaders で検証し、クライアント管理ヘッダーを除いた結果が空なら headers 自体を付けない。
function normalizeHttpServer(value: Record<string, unknown>): MCPServerConfig {
  assertOnlyFields(value, ['type', 'url', 'headers']);
  const rawUrl = value['url'];
  if (typeof rawUrl !== 'string' || rawUrl.length === 0) {
    throw new Error('Streamable HTTP url must be a non-empty string.');
  }
  validateHttpUrl(rawUrl);

  const rawHeaders = value['headers'];
  if (rawHeaders !== undefined && !isRecord(rawHeaders)) {
    throw new Error('Streamable HTTP headers must be an object.');
  }
  const headers = rawHeaders ? normalizeHeaders(rawHeaders) : undefined;
  return {
    httpUrl: rawUrl,
    ...(headers && Object.keys(headers).length > 0 ? { headers } : {}),
    agentPluginV1: true,
  };
}

// 【補足】URL の安全性チェック:
//   - http/https の絶対 URL でホスト名があること。
//   - URL 内のユーザー名/パスワード（user:pass@host）やフラグメント（#...）は禁止。
//   - 平文の http はループバック（localhost / 127.x.x.x / ::1）宛てのみ許可し、外部ホストには HTTPS を強制する。
function validateHttpUrl(rawUrl: string): void {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch (error) {
    throw new Error(
      `Invalid Streamable HTTP url: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
    !parsed.hostname
  ) {
    throw new Error('Streamable HTTP url must be absolute HTTP or HTTPS.');
  }
  if (parsed.username || parsed.password || parsed.hash) {
    throw new Error(
      'Streamable HTTP url must not contain user information or a fragment.',
    );
  }
  if (parsed.protocol === 'http:' && !isLoopbackHost(parsed.hostname)) {
    throw new Error('Non-loopback Streamable HTTP endpoints must use HTTPS.');
  }
}

// 【補足】ループバック判定。IPv6 の角括弧 [::1] を外して小文字化し、'localhost'・'::1'、
// または第 1 オクテットが 127 の IPv4 アドレス（127.0.0.0/8）なら true。
function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (normalized === 'localhost' || normalized === '::1') return true;
  const ipv4 = normalized.split('.').map(Number);
  return (
    ipv4.length === 4 &&
    ipv4.every(
      (part, index) =>
        Number.isInteger(part) &&
        part >= 0 &&
        part <= 255 &&
        (index !== 0 || part === 127),
    )
  );
}

// 【補足】ヘッダーの検証:
//   - 値は文字列であること。名前の大文字小文字違いによる重複は禁止。
//   - 名前は HTTP のトークン文字（RFC 7230 の tchar）のみ。
//   - 値に制御文字（タブ以外の 0x00-0x1F と 0x7F）を含めない
//     （CR/LF によるヘッダーインジェクション（header injection）対策）。
// 検証を通ったうえで、CLIENT_OWNED_HEADERS に含まれるものは結果から除外する（エラーにはしない）。
function normalizeHeaders(
  value: Record<string, unknown>,
): Record<string, string> {
  const normalized: Record<string, string> = {};
  const seen = new Set<string>();
  for (const [name, rawValue] of Object.entries(value)) {
    if (typeof rawValue !== 'string') {
      throw new Error(`HTTP header "${name}" must have a string value.`);
    }
    const lowercaseName = name.toLowerCase();
    if (seen.has(lowercaseName)) {
      throw new Error(`Duplicate case-insensitive HTTP header "${name}".`);
    }
    seen.add(lowercaseName);
    if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name)) {
      throw new Error(`Invalid HTTP header name "${name}".`);
    }
    for (const character of rawValue) {
      const code = character.charCodeAt(0);
      if (code <= 8 || (code >= 10 && code <= 31) || code === 127) {
        throw new Error(`Invalid HTTP header value for "${name}".`);
      }
    }
    if (!CLIENT_OWNED_HEADERS.has(lowercaseName)) {
      Object.defineProperty(normalized, name, {
        value: rawValue,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
  }
  return normalized;
}

function assertOnlyFields(
  value: Record<string, unknown>,
  fields: string[],
): void {
  const allowed = new Set(fields);
  const unknown = Object.keys(value).find((field) => !allowed.has(field));
  if (unknown) throw new Error(`Unknown MCP server field "${unknown}".`);
}

// 【補足】PLUGIN_ROOT / PLUGIN_DATA は予約済みの環境変数名。Windows は環境変数名の大文字小文字を
// 区別しないため、大文字化して比較する。
function reservedEnvironmentName(name: string): boolean {
  return process.platform === 'win32'
    ? name.toUpperCase() === 'PLUGIN_ROOT' ||
        name.toUpperCase() === 'PLUGIN_DATA'
    : name === 'PLUGIN_ROOT' || name === 'PLUGIN_DATA';
}

// 【補足】文字列中の '${PLUGIN_ROOT}' と '${PLUGIN_DATA}' を実際のパスに置換する（他の変数は展開しない）。
function expandPluginVariables(
  value: string,
  pluginRoot: string,
  pluginData: string,
): string {
  return value.replace(/\$\{PLUGIN_ROOT\}|\$\{PLUGIN_DATA\}/g, (match) =>
    match === '${PLUGIN_ROOT}' ? pluginRoot : pluginData,
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
