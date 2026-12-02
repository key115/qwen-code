/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Qoder 形式のプラグイン（`.qoder-plugin/plugin.json` を持つディレクトリ）を
// Qwen Code の拡張機能形式（qwen-extension.json）に変換する。
// Qoder プラグインは Claude Code プラグインとほぼ同じ構造なので、変換本体は claude-converter.ts の
// buildQwenExtensionFromPlugin() に任せ、ここでは Qoder 固有の差分（version 省略可、displayName、
// contextFileName、MCP 定義の読み込み方）だけを扱う。
// 呼び出し元: extension-converter.ts の変換判定処理（インストール時にマニフェストの種類を判定して分岐）。

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { MCPServerConfig } from '../config/config.js';
import type { ExtensionConfig } from './extensionManager.js';
import {
  buildQwenExtensionFromPlugin,
  normalizeClaudeMcpServer,
  resolvePluginRelativeFile,
  type ClaudePluginConfig,
} from './claude-converter.js';
import { realPathWithin } from './gemini-converter.js';
import { EXTENSIONS_CONFIG_FILENAME } from './variables.js';
import { stripAnsiAndControl } from '../utils/textUtils.js';

// 【補足】Qoder プラグインのマニフェストの相対パス。extension-converter.ts で形式判定にも使われる。
export const QODER_PLUGIN_MANIFEST = '.qoder-plugin/plugin.json';

// 【補足】Claude プラグイン設定から version を除き（Omit）、`&`（交差型 intersection type）で
// Qoder 固有のプロパティを足した型。version を任意にし、displayName と contextFileName を追加している。
type QoderPluginConfig = Omit<ClaudePluginConfig, 'version'> & {
  version?: string;
  displayName?: string;
  contextFileName?: string | string[];
};

// 【補足】MCP サーバー定義の各エントリがオブジェクトであることを確認し、
// Claude 形式の差異（transport の type 指定等）を Qwen 形式に正規化する。
function normalizeMcpServers(
  servers: Record<string, MCPServerConfig>,
  configPath: string,
): Record<string, MCPServerConfig> {
  return Object.fromEntries(
    Object.entries(servers).map(([name, server]) => {
      if (
        typeof server !== 'object' ||
        server === null ||
        Array.isArray(server)
      ) {
        throw new Error(
          `Invalid Qoder MCP configuration at ${configPath}: server entries must be JSON objects`,
        );
      }
      return [name, normalizeClaudeMcpServer(server)];
    }),
  );
}

// 【補足】.qoder-plugin/plugin.json を読み込んで検証する。
// - シンボリックリンクでプラグイン外を指していないか（realPathWithin）を確認する（任意ファイル読み取り対策）。
// - JSON 解析エラーのメッセージは stripAnsiAndControl で制御文字を除去してから投げる
//   （ファイル内容由来の ANSI エスケープで端末表示を乱されないため）。
// - name は必須。version は未指定なら '1.0.0'、displayName / description は文字列以外を捨てる。
function loadQoderConfig(extensionDir: string): QoderPluginConfig {
  const configPath = path.join(extensionDir, QODER_PLUGIN_MANIFEST);
  if (!fs.existsSync(configPath)) {
    throw new Error(`Qoder plugin configuration not found at ${configPath}`);
  }
  if (!realPathWithin(configPath, extensionDir)) {
    throw new Error(
      `Qoder plugin configuration at ${configPath} resolves through a symlink outside the plugin`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
  } catch (error) {
    throw new Error(
      stripAnsiAndControl(
        `Invalid Qoder plugin configuration at ${configPath}: ${error instanceof Error ? error.message : String(error)}`,
      ),
    );
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(
      `Invalid Qoder plugin configuration at ${configPath}: expected a JSON object`,
    );
  }

  const config = parsed as QoderPluginConfig;
  if (typeof config.name !== 'string' || config.name.length === 0) {
    throw new Error('Qoder plugin config must have name field');
  }
  return {
    ...config,
    version:
      typeof config.version === 'string' && config.version.length > 0
        ? config.version
        : '1.0.0',
    displayName:
      typeof config.displayName === 'string' ? config.displayName : undefined,
    description:
      typeof config.description === 'string' ? config.description : undefined,
  };
}

// 【補足】プラグイン内の MCP 定義 JSON ファイルを読む。ファイルが無ければ undefined。
// requireWrapper=true なら `{ "mcpServers": {...} }` 形式を必須とし、false ならサーバー一覧を直接書いた形式も許す。
// resolvePluginRelativeFile() でプラグイン外を指すパスは無視される。
function loadMcpServersFile(
  extensionDir: string,
  relativePath: string,
  requireWrapper: boolean,
): Record<string, MCPServerConfig> | undefined {
  const mcpPath = resolvePluginRelativeFile(extensionDir, relativePath);
  if (!mcpPath || !fs.existsSync(mcpPath)) {
    return undefined;
  }
  const safeMcpPath = stripAnsiAndControl(mcpPath);

  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(mcpPath, 'utf-8'));
  } catch (error) {
    throw new Error(
      stripAnsiAndControl(
        `Invalid Qoder MCP configuration at ${safeMcpPath}: ${error instanceof Error ? error.message : String(error)}`,
      ),
    );
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(
      `Invalid Qoder MCP configuration at ${safeMcpPath}: expected a JSON object`,
    );
  }
  const hasWrapper = Object.prototype.hasOwnProperty.call(parsed, 'mcpServers');
  const servers = hasWrapper
    ? (parsed as { mcpServers?: unknown }).mcpServers
    : requireWrapper
      ? undefined
      : parsed;
  if (
    typeof servers !== 'object' ||
    servers === null ||
    Array.isArray(servers)
  ) {
    throw new Error(
      `Invalid Qoder MCP configuration at ${safeMcpPath}: expected an "mcpServers" object`,
    );
  }

  return normalizeMcpServers(
    servers as Record<string, MCPServerConfig>,
    safeMcpPath,
  );
}

// 【補足】マニフェストの mcpServers 指定を解決する:
// - 文字列: その JSON ファイルを読む（ラッパー任意）
// - オブジェクト: そのまま正規化
// - 未指定: 既定の .mcp.json を探す（この場合は mcpServers ラッパー必須）
function resolveMcpServers(
  extensionDir: string,
  configured: QoderPluginConfig['mcpServers'],
): Record<string, MCPServerConfig> | undefined {
  if (typeof configured === 'string') {
    return loadMcpServersFile(extensionDir, configured, false);
  }
  if (configured !== undefined && configured !== null) {
    if (typeof configured !== 'object' || Array.isArray(configured)) {
      throw new Error('Qoder plugin mcpServers must be an object or file path');
    }
    return normalizeMcpServers(
      configured,
      path.join(extensionDir, QODER_PLUGIN_MANIFEST),
    );
  }
  return loadMcpServersFile(extensionDir, '.mcp.json', true);
}

// 【補足】モデルに読ませるコンテキストファイルの一覧を決める（変換後ディレクトリからの相対パス）。
// 順序: contextFileName の指定ファイル → system-prompt.md。いずれかが見つかった場合に限り、
// QWEN.md があれば先頭に追加する（QWEN.md だけの場合は undefined を返し、既定の扱いに任せる）。
// 存在しないファイル・ディレクトリ・プラグイン外のパスは黙って除外し、重複は Set で排除する。
function resolveContextFiles(
  extensionDir: string,
  configured: string | string[] | undefined,
): string[] | undefined {
  const configuredFiles = configured
    ? Array.isArray(configured)
      ? configured
      : [configured]
    : [];
  const contextFiles: string[] = [];
  const seen = new Set<string>();
  const addContextFile = (relativePath: string, prepend = false): void => {
    const resolved = resolvePluginRelativeFile(extensionDir, relativePath);
    if (!resolved) return;
    try {
      if (!fs.statSync(resolved).isFile()) return;
    } catch {
      return;
    }
    const normalized = path.relative(path.resolve(extensionDir), resolved);
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized);
      if (prepend) contextFiles.unshift(normalized);
      else contextFiles.push(normalized);
    }
  };

  for (const file of configuredFiles) {
    if (typeof file === 'string') addContextFile(file);
  }
  addContextFile('system-prompt.md');
  if (contextFiles.length > 0) {
    addContextFile('QWEN.md', true);
  }
  return contextFiles.length > 0 ? contextFiles : undefined;
}

// 【補足】Qoder プラグインを変換する公開関数。手順:
// 1. マニフェストを読み、MCP 定義を解決して config に埋める。
// 2. claude-converter.ts の buildQwenExtensionFromPlugin() で一時ディレクトリへ変換
//    （コマンド・Skill・エージェント等の変換はそちらで行われる）。
// 3. コンテキストファイルと displayName を加えた設定を qwen-extension.json として書き出す。
//    書き込みに失敗したら変換ディレクトリを削除してから例外を再送出する（中途半端な残骸を残さない）。
// 戻り値: 変換後の設定と変換後ディレクトリのパス。
export async function convertQoderPlugin(
  extensionDir: string,
): Promise<{ config: ExtensionConfig; convertedDir: string }> {
  const config = loadQoderConfig(extensionDir);
  config.mcpServers = resolveMcpServers(extensionDir, config.mcpServers);
  const converted = await buildQwenExtensionFromPlugin(
    extensionDir,
    config as ClaudePluginConfig,
  );
  const contextFileName = resolveContextFiles(
    converted.convertedDir,
    config.contextFileName,
  );
  const qwenConfig: ExtensionConfig = {
    ...converted.config,
    displayName: config.displayName,
    contextFileName,
  };
  try {
    fs.writeFileSync(
      path.join(converted.convertedDir, EXTENSIONS_CONFIG_FILENAME),
      JSON.stringify(qwenConfig, null, 2),
      'utf-8',
    );
  } catch (error) {
    fs.rmSync(converted.convertedDir, { recursive: true, force: true });
    throw error;
  }
  return { ...converted, config: qwenConfig };
}
