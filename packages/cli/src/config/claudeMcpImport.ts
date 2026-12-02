/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Claude Code / Claude Desktop の設定ファイルから MCP サーバー定義を読み取り、
// Qwen Code の settings.json（ユーザーまたはワークスペース）の mcpServers に取り込む。
// - 呼び出し元: packages/cli/src/ui/commands/importConfigCommand.ts の `/import-config` コマンドが
//   importClaudeMcpServers() を呼ぶ。
// - 読み取り元: ~/.claude.json（ユーザー全体の mcpServers と projects[パス].mcpServers）、
//   ~/.claude/settings.json、<cwd>/.claude/settings.json、OS ごとの claude_desktop_config.json。
// - 既に同名サーバーがある場合は上書きせずスキップし、結果（取り込み / スキップ / エラー）を返す。
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  type MCPServerConfig,
  normalizeClaudeMcpServer,
} from '@qwen-code/qwen-code-core';
import stripJsonComments from 'strip-json-comments';
import { SettingScope, type LoadedSettings } from './settings.js';
import { stripUtf8Bom } from './execution-sandbox-settings.js';

// 【補足】文字列リテラル型のユニオン。'all' は Claude Code と Claude Desktop の両方を読む意味。
// ClaudeMcpImportScope は書き込み先（'user' = ユーザー設定、'project' = ワークスペース設定）。
export type ClaudeMcpImportSource = 'all' | 'claude-code' | 'claude-desktop';
export type ClaudeMcpImportScope = 'user' | 'project';

export interface ClaudeMcpImportOptions {
  source: ClaudeMcpImportSource;
  scope: ClaudeMcpImportScope;
  settings: LoadedSettings;
  cwd?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}

// 【補足】設定ファイル 1 つを読んだ結果。found=false はファイルが無い（または空）ことを表し、エラーではない。
// `Exclude<T, 'all'>` はユニオン型から 'all' を取り除いたユーティリティ型。
export interface ClaudeMcpSourceResult {
  source: Exclude<ClaudeMcpImportSource, 'all'>;
  label: string;
  path: string;
  servers: Record<string, MCPServerConfig>;
  errors: string[];
  found: boolean;
}

export interface ImportedClaudeMcpServer {
  name: string;
  source: string;
}

export interface SkippedClaudeMcpServer {
  name: string;
  source: string;
  reason: 'already-exists' | 'reserved-name';
}

export interface ClaudeMcpImportResult {
  scope: ClaudeMcpImportScope;
  settingScope: SettingScope.User | SettingScope.Workspace;
  scanned: ClaudeMcpSourceResult[];
  imported: ImportedClaudeMcpServer[];
  skipped: SkippedClaudeMcpServer[];
  errors: string[];
}

// 【補足】`value is Record<...>` は型ガード（type guard）。true を返した分岐では、コンパイラーが value を
// その型として扱う（Java の instanceof 後のキャストを自動で行うイメージ）。配列と null は除外する。
function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isReadableConfigError(error: unknown): error is NodeJS.ErrnoException {
  return !!error && typeof error === 'object' && 'code' in error;
}

// 【補足】プロトタイプ汚染（prototype pollution）につながる特殊なキー名を、サーバー名として受け付けない。
function isReservedServerName(name: string): boolean {
  return name === '__proto__' || name === 'constructor' || name === 'prototype';
}

// 【補足】Object.create(null) はプロトタイプを持たない空オブジェクトを作る。
// `{}` と違い、外部由来のキー（例: "constructor"）が Object.prototype のプロパティと衝突しない。
function emptyServerRecord(): Record<string, MCPServerConfig> {
  return Object.create(null) as Record<string, MCPServerConfig>;
}

// 【補足】JSON ファイルを読み、オブジェクトとして返す。例外は投げず、結果オブジェクトで状態を返す。
// - ファイルが無い（ENOENT / ENOTDIR）・中身が空 → found: false
// - 読み取りや JSON 解析に失敗、またはトップレベルがオブジェクトでない → found: true と error
// - 成功 → found: true と data
// BOM の除去と、JSON 内のコメント除去（strip-json-comments）をしてから JSON.parse する。
function readJsonObject(filePath: string): {
  found: boolean;
  data?: Record<string, unknown>;
  error?: string;
} {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf-8');
  } catch (error) {
    if (
      isReadableConfigError(error) &&
      (error.code === 'ENOENT' || error.code === 'ENOTDIR')
    ) {
      return { found: false };
    }

    return {
      found: true,
      error: `Failed to read ${filePath}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }

  if (!raw.trim()) {
    return { found: false };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(stripJsonComments(stripUtf8Bom(raw)));
  } catch (error) {
    return {
      found: true,
      error: `Failed to parse ${filePath}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }

  if (!isRecord(parsed)) {
    return {
      found: true,
      error: `${filePath} must contain a JSON object`,
    };
  }

  return { found: true, data: parsed };
}

// 【補足】設定内の mcpServers オブジェクトから、各サーバー定義を servers へコピーする（引数を直接書き換える）。
// mcpServers キー自体が無ければ何もしない。オブジェクトでない定義はエラーに記録してスキップする。
function copyMcpServers(
  value: unknown,
  sourcePath: string,
  servers: Record<string, MCPServerConfig>,
  errors: string[],
) {
  if (value === undefined) {
    return;
  }

  if (!isRecord(value)) {
    errors.push(`${sourcePath} has no "mcpServers" object`);
    return;
  }

  for (const [name, serverConfig] of Object.entries(value)) {
    if (!isRecord(serverConfig)) {
      errors.push(`${sourcePath}: server "${name}" is not an object - skipped`);
      continue;
    }
    // Claude keys transport off a `type` field; Qwen keys off which URL field is
    // set. Normalize so a Claude `type: 'http'` server connects over streamable
    // HTTP instead of being mistaken for SSE.
    //
    // 日本語
    // Claude は `type` でトランスポートを選び、Qwen はどの URL フィールドが設定されているかで選ぶ。
    // Claude の `type: 'http'` のサーバーを SSE と誤認せず、
    // Streamable HTTP で接続するよう設定を正規化する。
    servers[name] = normalizeClaudeMcpServer(serverConfig as MCPServerConfig);
  }
}

function normalizeProjectPath(projectPath: string): string {
  return path.resolve(projectPath);
}

// 【補足】~/.claude.json の projects（キーがプロジェクトの絶対パス）から、現在の cwd に一致する
// プロジェクト設定を探す。path.resolve() で正規化してから比較する。
function getClaudeProjectSettings(
  projects: unknown,
  cwd: string,
): Record<string, unknown> | undefined {
  if (!isRecord(projects)) {
    return undefined;
  }

  const normalizedCwd = normalizeProjectPath(cwd);
  for (const [projectPath, projectSettings] of Object.entries(projects)) {
    if (
      normalizeProjectPath(projectPath) === normalizedCwd &&
      isRecord(projectSettings)
    ) {
      return projectSettings;
    }
  }

  return undefined;
}

export function getClaudeCodeConfigPath(homeDir = os.homedir()): string {
  return path.join(homeDir, '.claude.json');
}

// 【補足】Claude Desktop の設定ファイルの場所を OS ごとに返す。
// Windows: %APPDATA%\Claude\、macOS: ~/Library/Application Support/Claude/、それ以外: ~/.config/Claude/。
// 引数の既定値はテストで別の OS やホームディレクトリを指定するためのもの。
export function getClaudeDesktopConfigPath(
  homeDir = os.homedir(),
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (platform === 'win32') {
    const appData =
      env['APPDATA'] ?? path.win32.join(homeDir, 'AppData', 'Roaming');
    return path.win32.join(appData, 'Claude', 'claude_desktop_config.json');
  }

  if (platform === 'darwin') {
    return path.join(
      homeDir,
      'Library',
      'Application Support',
      'Claude',
      'claude_desktop_config.json',
    );
  }

  return path.join(homeDir, '.config', 'Claude', 'claude_desktop_config.json');
}

// 【補足】Claude Code の settings.json（トップレベルに mcpServers を持つ形式）を読む。
function loadMcpServersFromSettingsFile(
  filePath: string,
  label: string,
  source: Exclude<ClaudeMcpImportSource, 'all'>,
): ClaudeMcpSourceResult {
  const errors: string[] = [];
  const servers = emptyServerRecord();
  const parsed = readJsonObject(filePath);

  if (!parsed.found) {
    return {
      source,
      label,
      path: filePath,
      servers,
      errors,
      found: false,
    };
  }

  if (!parsed.data) {
    return {
      source,
      label,
      path: filePath,
      servers,
      errors: parsed.error ? [parsed.error] : errors,
      found: true,
    };
  }

  copyMcpServers(parsed.data['mcpServers'], filePath, servers, errors);

  return {
    source,
    label,
    path: filePath,
    servers,
    errors,
    found: true,
  };
}

// 【補足】~/.claude.json を読む。scope='user' ならトップレベルの mcpServers、
// scope='project' なら projects[cwd].mcpServers（そのプロジェクト専用の定義）を取り出す。
function loadClaudeCodeJsonMcpServers(
  homeDir: string,
  cwd: string,
  scope: ClaudeMcpImportScope,
): ClaudeMcpSourceResult {
  const filePath = getClaudeCodeConfigPath(homeDir);
  const errors: string[] = [];
  const servers = emptyServerRecord();
  const parsed = readJsonObject(filePath);

  if (!parsed.found) {
    return {
      source: 'claude-code',
      label: 'Claude Code',
      path: filePath,
      servers,
      errors,
      found: false,
    };
  }

  if (!parsed.data) {
    return {
      source: 'claude-code',
      label: 'Claude Code',
      path: filePath,
      servers,
      errors: parsed.error ? [parsed.error] : errors,
      found: true,
    };
  }

  if (scope === 'user') {
    copyMcpServers(parsed.data['mcpServers'], filePath, servers, errors);
  } else {
    const projectSettings = getClaudeProjectSettings(
      parsed.data['projects'],
      cwd,
    );
    if (projectSettings) {
      copyMcpServers(
        projectSettings['mcpServers'],
        `${filePath} projects["${normalizeProjectPath(cwd)}"]`,
        servers,
        errors,
      );
    }
  }

  return {
    source: 'claude-code',
    label: 'Claude Code',
    path: filePath,
    servers,
    errors,
    found: true,
  };
}

// 【補足】Claude Code 側の読み取り元の一覧を作る。並び順が取り込みの優先順位になる
// （後の importClaudeMcpServers() は先に見つかった同名サーバーを採用するため）。
// 同じパスを 2 回読まないよう、path で重複を除く。
// 【推測】現在の候補（~/.claude.json と */.claude/settings.json）はファイル名が異なり実際には重複しないため、
// 将来候補が増えたときのための防御的な処理。
function loadClaudeCodeMcpSources(
  homeDir: string,
  cwd: string,
  scope: ClaudeMcpImportScope,
): ClaudeMcpSourceResult[] {
  const candidates =
    scope === 'project'
      ? [
          loadMcpServersFromSettingsFile(
            path.join(cwd, '.claude', 'settings.json'),
            'Claude Code project settings',
            'claude-code',
          ),
          loadClaudeCodeJsonMcpServers(homeDir, cwd, scope),
        ]
      : [
          loadClaudeCodeJsonMcpServers(homeDir, cwd, scope),
          loadMcpServersFromSettingsFile(
            path.join(homeDir, '.claude', 'settings.json'),
            'Claude Code global settings',
            'claude-code',
          ),
        ];

  const seen = new Set<string>();
  return candidates.filter((candidate) => {
    if (seen.has(candidate.path)) {
      return false;
    }
    seen.add(candidate.path);
    return true;
  });
}

function loadClaudeDesktopMcpServers(
  homeDir: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): ClaudeMcpSourceResult {
  const filePath = getClaudeDesktopConfigPath(homeDir, platform, env);
  const errors: string[] = [];
  const servers = emptyServerRecord();
  const parsed = readJsonObject(filePath);

  if (!parsed.found) {
    return {
      source: 'claude-desktop',
      label: 'Claude Desktop',
      path: filePath,
      servers,
      errors,
      found: false,
    };
  }

  if (!parsed.data) {
    return {
      source: 'claude-desktop',
      label: 'Claude Desktop',
      path: filePath,
      servers,
      errors: parsed.error ? [parsed.error] : errors,
      found: true,
    };
  }

  copyMcpServers(parsed.data['mcpServers'], filePath, servers, errors);

  return {
    source: 'claude-desktop',
    label: 'Claude Desktop',
    path: filePath,
    servers,
    errors,
    found: true,
  };
}

// 【補足】指定された source（'all' / 'claude-code' / 'claude-desktop'）に応じて全読み取り元を走査する。
// 引数型の `Pick<...> & Partial<Pick<...>>` は、オプションから必要なプロパティだけを取り出し、
// scope は省略可能にする型の組み合わせ（省略時は 'user'）。
export function loadClaudeMcpSources(
  options: Pick<
    ClaudeMcpImportOptions,
    'source' | 'cwd' | 'homeDir' | 'env' | 'platform'
  > &
    Partial<Pick<ClaudeMcpImportOptions, 'scope'>>,
): ClaudeMcpSourceResult[] {
  const homeDir = options.homeDir ?? os.homedir();
  const cwd = options.cwd ?? process.cwd();
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const scope = options.scope ?? 'user';

  const sources: ReadonlyArray<Exclude<ClaudeMcpImportSource, 'all'>> =
    options.source === 'all'
      ? (['claude-code', 'claude-desktop'] as const)
      : ([options.source] as const);

  return sources.flatMap((source) =>
    source === 'claude-code'
      ? loadClaudeCodeMcpSources(homeDir, cwd, scope)
      : [loadClaudeDesktopMcpServers(homeDir, platform, env)],
  );
}

// 【補足】取り込み先の設定スコープを決める。'project' でも、ワークスペース設定とユーザー設定が同じファイル
// （ホームディレクトリで実行した場合）なら誤ってユーザー設定を書き換えないよう例外にする。
function getSettingScope(
  settings: LoadedSettings,
  scope: ClaudeMcpImportScope,
): SettingScope.User | SettingScope.Workspace {
  if (scope === 'user') {
    return SettingScope.User;
  }

  if (settings.workspace.path === settings.user.path) {
    throw new Error(
      'Please use --scope user to edit settings in the home directory.',
    );
  }

  return SettingScope.Workspace;
}

function addServerNamesFromRecord(value: unknown, names: Set<string>) {
  if (!isRecord(value)) {
    return;
  }

  for (const name of Object.keys(value)) {
    names.add(name);
  }
}

// 【補足】取り込み先スコープの既存 mcpServers をコピーし、書き込む新しいオブジェクトの土台にする。
// existingNames には、そのスコープだけでなく全スコープをマージした結果（settings.merged）のサーバー名も入れる。
// これにより、別スコープで定義済みのサーバーと同名のものは取り込まない。
function copyExistingServers(
  settings: LoadedSettings,
  settingScope: SettingScope.User | SettingScope.Workspace,
): {
  nextServers: Record<string, MCPServerConfig>;
  existingNames: Set<string>;
} {
  const existingServers = settings.forScope(settingScope).settings.mcpServers;
  const existingNames = new Set<string>();

  if (existingServers === undefined) {
    addServerNamesFromRecord(settings.merged?.mcpServers, existingNames);
    return { nextServers: emptyServerRecord(), existingNames };
  }

  if (!isRecord(existingServers)) {
    throw new Error('Existing mcpServers setting must be an object.');
  }

  const copy = emptyServerRecord();
  for (const [name, serverConfig] of Object.entries(existingServers)) {
    copy[name] = serverConfig as MCPServerConfig;
    existingNames.add(name);
  }
  addServerNamesFromRecord(settings.merged?.mcpServers, existingNames);
  return { nextServers: copy, existingNames };
}

// 【補足】取り込みの本体。手順:
// 1. 書き込み先スコープを決め、既存サーバーをコピーする。
// 2. Claude 側の全読み取り元を走査する。
// 3. 予約名・既存名と重複するサーバーはスキップし、それ以外を nextServers に追加する。
// 4. 1 件でも取り込めたときだけ settings.setValue() で mcpServers を丸ごと書き戻す（ファイルへ保存される）。
export function importClaudeMcpServers(
  options: ClaudeMcpImportOptions,
): ClaudeMcpImportResult {
  const settingScope = getSettingScope(options.settings, options.scope);
  const { nextServers, existingNames } = copyExistingServers(
    options.settings,
    settingScope,
  );
  const scanned = loadClaudeMcpSources(options);
  const imported: ImportedClaudeMcpServer[] = [];
  const skipped: SkippedClaudeMcpServer[] = [];
  const errors = scanned.flatMap((source) => source.errors);

  for (const source of scanned) {
    for (const [name, serverConfig] of Object.entries(source.servers)) {
      if (isReservedServerName(name)) {
        skipped.push({ name, source: source.label, reason: 'reserved-name' });
        continue;
      }

      if (existingNames.has(name)) {
        skipped.push({ name, source: source.label, reason: 'already-exists' });
        continue;
      }

      nextServers[name] = serverConfig as MCPServerConfig;
      existingNames.add(name);
      imported.push({ name, source: source.label });
    }
  }

  if (imported.length > 0) {
    options.settings.setValue(settingScope, 'mcpServers', nextServers);
  }

  return {
    scope: options.scope,
    settingScope,
    scanned,
    imported,
    skipped,
    errors,
  };
}
