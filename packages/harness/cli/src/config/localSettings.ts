/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { CommandSettings } from './createCliSettingsService.js';
/**
 * MCP server CRUD helpers.
 *
 * The CLI exposes three scope flags (user / local / project):
 *
 * - `user`            -> ~/${CONFIG_DIR}/settings.json
 * - `local` (default) -> <cwd>/${CONFIG_DIR}/settings.local.json  (gitignored)
 * - `project`         -> <cwd>/.mcp.json  (VCS-shared, cross-tool standard)
 *                        Also reads from <cwd>/${CONFIG_DIR}/settings.json (legacy)
 *                        for backwards compatibility, but new writes go to .mcp.json.
 */
// MCP サーバーを作成・取得・更新・削除する補助関数。
// CLI には user / local / project の 3 種類のスコープフラグがある。
// - `local`（既定）→ <cwd>/${CONFIG_DIR}/settings.local.json（Git の追跡対象外）
// - `project` → <cwd>/.mcp.json（VCS で共有するツール間の標準形式）。
// 互換性のため <cwd>/${CONFIG_DIR}
// /settings.json からも読み込むが、新規の書き込み先は .mcp.json。
// 【補足】上の訳では `user` の行が抜けている: `user` → ~/${CONFIG_DIR}/settings.json（ユーザー全体の設定）。
//
// 【補足】このファイルの役割: `qwen mcp add/remove/enable/disable` などの MCP（Model Context Protocol）
// サーバー設定を、スコープごとの設定ファイルへ読み書きする補助関数群。ファイル名は localSettings だが、
// 内容は MCP サーバー設定の CRUD。主な利用元は commands/mcp/（save.ts、remove.ts、enable.ts、
// disable.ts）と ui/components/McpBrowser.tsx。
// project スコープだけは「旧来の .qwen/settings.json」と「.mcp.json」の 2 ファイルにまたがるため、
// 読み込みはマージ、書き込みは .mcp.json、削除・無効化は実際に定義があるファイルに対して行う。

import {
  homedir,
  stripScope,
  type MCPServerConfig,
  sessionLogger,
} from '@qwen-code/core';
import {
  SettingScope,
  type LoadableSettingScope,
} from './settings.js';
import {
  loadProjectMcpJson,
  type ProjectMcpConfigValidator,
  getProjectMcpJsonPath,
  writeProjectMcpJson,
} from './mcp/projectMcpJson.js';

export type McpScope = 'user' | 'local' | 'project';

// 【補足】CLI のスコープ名を設定サービスの SettingScope 列挙値に変換する。
// default 分岐は型上は到達しないが、不正値が来た場合に local へ寄せる防御。
function toSettingScope(scope: McpScope): LoadableSettingScope {
  switch (scope) {
    case 'user':
      return SettingScope.User;
    case 'local':
      return SettingScope.Local;
    case 'project':
      return SettingScope.Project;
    default:
      return SettingScope.Local;
  }
}

/**
 * Read MCP servers from project settings.json (legacy project-level source).
 */
// プロジェクトの settings.json（旧形式のプロジェクト設定元）から MCP サーバーを読み込む。
function readProjectSettingsMcpServers(
  settings: CommandSettings,
): Record<string, MCPServerConfig> {
  const file = settings.forScope(SettingScope.Project);
  return { ...(file.settings.mcpServers ?? {}) };
}

// 【補足】スコープの MCP サーバー定義を「コピー」として返す（スプレッド `{ ...obj }` で浅いコピー）。
// 呼び出し側が戻り値を書き換えても元の設定オブジェクトには影響しない。
function readMcpServers(
  scope: McpScope,
  cwd: string,
  settings: CommandSettings,
  validator?: ProjectMcpConfigValidator,
): Record<string, MCPServerConfig> {
  if (scope === 'project') {
    // Merge legacy project settings.json with .mcp.json; the latter wins.
    // 従来のプロジェクトの settings.json と .mcp.json をマージし、後者を優先する。
    const projectSettingsServers = readProjectSettingsMcpServers(settings);
    const mcpJsonServers = loadProjectMcpJson(cwd, validator);
    return { ...projectSettingsServers, ...mcpJsonServers };
  }
  const file = settings.forScope(toSettingScope(scope));
  return { ...(file.settings.mcpServers ?? {}) };
}

/**
 * Get MCP servers for a specific scope.
 */
// 指定したスコープの MCP サーバーを取得する。
export function getMcpServersByScope(
  scope: McpScope,
  cwd: string,
  settings: CommandSettings,
  validator?: ProjectMcpConfigValidator,
): Record<string, MCPServerConfig> {
  return readMcpServers(scope, cwd, settings, validator);
}

/**
 * Upsert an MCP server in the given scope. Returns true if the server already
 * existed (i.e. this is an update), false if it is new.
 */
// 指定したスコープに MCP サーバーを追加または更新する。既存のサーバーを更新した
// 場合は true、新規作成なら false を返す。
export function upsertMcpServer(
  name: string,
  config: MCPServerConfig,
  scope: McpScope,
  cwd: string,
  rejectExisting = false,
  settings: CommandSettings,
  validator?: ProjectMcpConfigValidator,
): boolean {
  // 【補足】project スコープ: 旧 settings.json と .mcp.json のマージ結果に追加して .mcp.json に書き出す。
  // そのため旧 settings.json にだけあった定義も、ここで .mcp.json 側へ移されることになる。
  // rejectExisting が true で既存なら、書き込まずに true（既存）を返す。
  if (scope === 'project') {
    const servers = readMcpServers(scope, cwd, settings, validator);
    const existed = !!servers[name];
    if (existed && rejectExisting) return true;
    servers[name] = config;
    writeProjectMcpJson(cwd, servers);
    return existed;
  }

  // 【補足】user / local スコープ: mutateScope() で該当の設定ファイルをまとめて編集する。
  // コールバック内の editor はパス配列（['mcpServers', name]）で値を読み書きする。
  // stripScope() は設定に保存すべきでない内部用のスコープ情報を取り除く【推測】。
  const settingScope = toSettingScope(scope);
  let existed = false;
  const success = settings.mutateScope(
    settingScope,
    (editor) => {
      existed = editor.get(['mcpServers', name]) !== undefined;
      if (existed && rejectExisting) return;
      editor.set(['mcpServers', name], stripScope({ [name]: config })[name]);
    },
  );
  if (!success) throw new Error('Failed to update MCP settings.');
  return existed;
}

/** Project scope may remove both .mcp.json and legacy settings entries. */
// project スコープでは .mcp.json と従来の settings エントリーの両方から削除する場合がある。
export function removeMcpServer(
  name: string,
  scope: McpScope,
  cwd: string,
  settings: CommandSettings,
  validator?: ProjectMcpConfigValidator,
): MCPServerConfig[] {
  if (scope === 'project') {
    const removed: MCPServerConfig[] = [];
    const projectServers = loadProjectMcpJson(cwd, validator);
    const fromMcpJson = projectServers[name];
    if (name in projectServers) {
      delete projectServers[name];
      writeProjectMcpJson(cwd, projectServers);
    }
    if (fromMcpJson) {
      // Sessions read .mcp.json as written.
      // セッションは .mcp.json を記載どおりに読む。
      removed.push(fromMcpJson);
    }
    removed.push(
      ...removeSettingsEntry(
        name,
        SettingScope.Project,
        settings,
        'Failed to update project MCP settings.',
      ),
    );
    return removed;
  }
  return removeSettingsEntry(
    name,
    toSettingScope(scope),
    settings,
    'Failed to update MCP settings.',
  );
}

// 【補足】設定ファイル 1 つから mcpServers[name] を削除し、削除した定義を配列で返す（無ければ空配列）。
// `Parameters<F>[0]` は関数型 F の第 1 引数の型を取り出す型演算（ここでは forScope の scope 引数の型）。
function removeSettingsEntry(
  name: string,
  scope: Parameters<CommandSettings['forScope']>[0],
  settings: CommandSettings,
  failureMessage: string,
): MCPServerConfig[] {
  let removed: MCPServerConfig | undefined;
  const success = settings.mutateScope(scope, (editor) => {
    const current = editor.get(['mcpServers', name]);
    if (current && typeof current === 'object' && !Array.isArray(current)) {
      removed = current as MCPServerConfig;
      editor.delete(['mcpServers', name]);
    }
  });
  if (!success) throw new Error(failureMessage);
  return removed ? [removed] : [];
}

/**
 * Find which scope(s) contain a given MCP server.
 */
// 指定した MCP サーバーの定義があるスコープをすべて探す。
export function findMcpServerScopes(
  name: string,
  cwd: string,
  settings: CommandSettings,
  validator?: ProjectMcpConfigValidator,
): McpScope[] {
  const scopes: McpScope[] = [];
  if (readMcpServers('user', cwd, settings, validator)[name]) {
    scopes.push('user');
  }
  if (readMcpServers('local', cwd, settings, validator)[name]) {
    scopes.push('local');
  }
  if (readMcpServers('project', cwd, settings, validator)[name]) {
    scopes.push('project');
  }
  return scopes;
}

/**
 * Resolve the on-disk path that backs a given scope. For `project` scope this
 * returns the `.mcp.json` path (the canonical write target).
 */
// そのスコープを保存するディスク上のパスを解決する。`project` の
// 場合は正式な書き込み先の `.mcp.json` を返す。
export function getScopeSettingsPath(
  scope: McpScope,
  cwd: string,
  settings: CommandSettings,
): string {
  if (scope === 'project') {
    return getProjectMcpJsonPath(cwd);
  }
  return settings.forScope(toSettingScope(scope)).path;
}

/**
 * Return every on-disk file path where `name` is defined within the `project`
 * scope. The project scope merges legacy project settings.json and .mcp.json,
 * so a server may appear in one or both files.
 */
// `project` スコープで `name` が定義されたディスク上の全ファイルのパスを返す。
// 従来のプロジェクトの settings.json と .mcp.json をマージするため、
// 同じサーバーがどちらか片方、または両方のファイルにある場合がある。
export function getProjectSourcePaths(
  name: string,
  cwd: string,
  settings: CommandSettings,
  validator?: ProjectMcpConfigValidator,
): string[] {
  const paths: string[] = [];
  if (readProjectSettingsMcpServers(settings)[name]) {
    paths.push(settings.forScope(SettingScope.Project).path);
  }
  if (loadProjectMcpJson(cwd, validator)[name]) {
    paths.push(getProjectMcpJsonPath(cwd));
  }
  return paths;
}

/**
 * Guards against writing local/project scope configs when cwd is the home
 * directory. Exits with an error message if the check fails.
 */
// cwd がホームディレクトリなら local/project スコープへの設定の
// 書き込みを防ぐ。確認に失敗した場合はエラーメッセージを出して終了する。
// 【補足】ホームディレクトリで local/project を使うと、~/.qwen/settings.json（＝ user 設定）と
// プロジェクト設定のパスが重なってしまうため、明示的に user スコープを使うよう求めている【推測】。
export function guardHomeDirScope(scope: string, cwd: string): void {
  if ((scope === 'local' || scope === 'project') && cwd === homedir()) {
    process.stderr.write(
      'Error: Please use --scope user to edit settings in the home directory.\n',
    );
    sessionLogger.setExitContext({
      reason: 'config_error',
      exit_code: 1,
      message: 'Cannot use local/project scope in home directory',
      source: 'localSettings.guardHomeDirScope',
    });
    process.exit(1);
  }
}

/**
 * Helper: update a server entry in-place within a single source (either
 * .mcp.json or a settings scope). Used by enable/disable to write back to
 * the exact file that holds the server.
 */
// 単一の読み込み元（.mcp.json または設定スコープ）でサーバーの
// エントリーを直接更新する。enable/disable がそのサーバーを保持して
// いるファイルに正確に書き戻すために使う。
function updateServerInSource(
  serverName: string,
  cwd: string,
  source: 'mcpJson' | LoadableSettingScope,
  updater: (server: MCPServerConfig) => MCPServerConfig,
  settings: CommandSettings,
  validator?: ProjectMcpConfigValidator,
): boolean {
  if (source === 'mcpJson') {
    const servers = loadProjectMcpJson(cwd, validator);
    if (!servers[serverName]) return false;
    servers[serverName] = updater(servers[serverName]);
    writeProjectMcpJson(cwd, servers);
    return true;
  }
  // 【補足】設定スコープの場合、updateValue() に現在値を受け取る更新関数を渡す。
  // 定義がオブジェクトでなければ何もせず現在値を返し（found は false のまま）、見つかれば updater を適用する。
  let found = false;
  const success = settings.updateValue(
    source,
    ['mcpServers', serverName],
    (current) => {
      if (!current || typeof current !== 'object' || Array.isArray(current)) {
        return current;
      }
      found = true;
      const next = updater(current as MCPServerConfig);
      return stripScope({ [serverName]: next })[serverName];
    },
  );
  if (!success) throw new Error('Failed to update MCP settings.');
  return found;
}

/**
 * All concrete sources that contribute to MCP servers, in order from most
 * general to most specific.
 */
// MCP サーバーの定義を提供する具体的な読み込み元の一覧。汎用的なものから
// 個別のものへの順に並ぶ。
const ALL_SOURCES: Array<'mcpJson' | LoadableSettingScope> = [
  SettingScope.User,
  SettingScope.Project,
  'mcpJson',
  SettingScope.Local,
];

/**
 * Persistently enable a server by clearing its `disabled` field from every
 * source that contains it.
 */
// サーバーを保持するすべての読み込み元で `disabled` フィールドを消し、
// サーバーを継続的に有効にする。
export async function persistentEnableMcpServer(
  serverName: string,
  cwd: string = process.cwd(),
  settings: CommandSettings,
  validator?: ProjectMcpConfigValidator,
): Promise<void> {
  for (const source of ALL_SOURCES) {
    updateServerInSource(
      serverName,
      cwd,
      source,
      // 【補足】分割代入で disabled だけを取り出して捨て、残り（rest）を新しい定義にする。
      // 変数名の先頭 `_` は「未使用」を示す慣習で、lint の未使用変数警告を避けるため。
      (server) => {
        const { disabled: _disabled, ...rest } = server;
        return rest as MCPServerConfig;
      },
      settings,
      validator,
    );
  }
}

/**
 * Persistently disable a server by setting `disabled: true` in the most
 * specific source that contains it (local > .mcp.json > project settings > user).
 */
// サーバーの定義がある最も優先度の高い読み込み元（local > .mcp.json >
// プロジェクト設定 > ユーザー設定）に `disabled: true` を設定し、継続的に無効にする。
export async function persistentDisableMcpServer(
  serverName: string,
  cwd: string = process.cwd(),
  settings: CommandSettings,
  validator?: ProjectMcpConfigValidator,
): Promise<void> {
  // Iterate most-specific-first
  // 最も個別性の高いものから順に調べる。
  for (const source of [...ALL_SOURCES].reverse()) {
    const found = updateServerInSource(
      serverName,
      cwd,
      source,
      (server) => ({
        // eslint-disable-next-line @typescript-eslint/no-misused-spread -- MCPServerConfig from JSON is a plain object
        ...server,
        disabled: true,
      }),
      settings,
      validator,
    );
    if (found) return;
  }
}
