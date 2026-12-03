/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: プロジェクト直下の `.mcp.json`（Claude Code などと共通の
// MCP 設定ファイル形式）を読み書きする。
// - 読み込み: config/config.ts（起動時の MCP サーバー一覧の構築）と config/localSettings.ts
// - 書き込み: config/localSettings.ts（`qwen mcp add` などでプロジェクトにサーバーを追加するとき）
// ここで読んだサーバーは無条件には接続されず、projectMcpApproval.ts の承認判定を通る。

import * as fs from 'node:fs';
import * as path from 'node:path';
import stripJsonComments from 'strip-json-comments';
import {
  runLogger,
  createCache,
  stripScope,
  type MCPServerConfig,
} from '@qwen-code/core';

/**
 * The standard file name for project-level MCP configuration.
 */
// プロジェクト単位の MCP 設定の標準ファイル名。
export const PROJECT_MCP_CONFIG_FILE = '.mcp.json';

/**
 * Returns the absolute path to the `.mcp.json` file in the given directory.
 */
// 指定したディレクトリの `.mcp.json` の絶対パスを返す。
export function getProjectMcpJsonPath(projectDir: string): string {
  return path.join(projectDir, PROJECT_MCP_CONFIG_FILE);
}

// 【補足】サーバー設定 1 件を検証し、不正なら例外を投げるオブジェクトの型。
// 実体は MCP マネージャーやコマンド規則（config/config.ts から渡される）。
export interface ProjectMcpConfigValidator {
  validateServerConfig(config: MCPServerConfig): void;
}

interface CachedProjectMcpConfig {
  servers: Record<string, MCPServerConfig>;
  validated: WeakMap<ProjectMcpConfigValidator, Record<string, MCPServerConfig>>;
}

// 【補足】`.mcp.json` の読み込み結果をディレクトリごとに 5 秒（defaultTtl: 5000 ミリ秒）キャッシュする。
// 起動時に config.ts から何度も読まれるため、同じファイルの再読込と再パースを避ける。
// validated は「検証器ごとの検証済み結果」で、WeakMap なので検証器が GC されれば自動的に消える
// （Java の WeakHashMap に相当）。
const projectMcpJsonCache = createCache<string, CachedProjectMcpConfig>({
  storage: 'map',
  defaultTtl: 5000,
});

export function clearProjectMcpJsonCache(): void {
  projectMcpJsonCache.clear();
}

/**
 * Loads MCP server configuration from a project-level `.mcp.json` file.
 *
 * The file is expected to contain a JSON object with a top-level `mcpServers`
 * key, matching the same format used in settings.json. Product readers pass
 * their MCP manager or command rules explicitly; shared readers omit them.
 * Each rules instance has an independent cached view over the raw file.
 */
// プロジェクト単位の `.mcp.json` から MCP サーバー設定を読み込む。
// settings.json と同じく、最上位に `mcpServers` キーを
// 持つ JSON オブジェクトを想定する。製品側の読み込み処理は自身の MCP
// マネージャーかコマンド規則を明示的に渡し、共通の読み込み処理では省略する。
// 各規則のインスタンスが、同じ生ファイルに対して独立したキャッシュを持つ。
export function loadProjectMcpJson(
  projectDir: string,
  validator?: ProjectMcpConfigValidator,
): Record<string, MCPServerConfig> {
  // 【補足】処理の流れ:
  // 1. 生ファイルの内容をキャッシュから取得（無ければ _doLoadProjectMcpJson で読む）
  // 2. validator 未指定なら未検証のまま返す
  // 3. 指定されていれば、その validator で検証済みの結果をキャッシュから返すか、
  //    各サーバーを検証して不正なものだけ警告ログを出して除外する（1 件の誤りで全体を捨てない）
  const cached = projectMcpJsonCache.getOrCreate(projectDir, () => ({
    servers: _doLoadProjectMcpJson(projectDir),
    validated: new WeakMap(),
  }));
  if (!validator) return cached.servers;
  const previous = cached.validated.get(validator);
  if (previous) return previous;
  const servers = Object.fromEntries(
    Object.entries(cached.servers).filter(([name, config]) => {
      try {
        validator.validateServerConfig(config);
        return true;
      } catch (error) {
        runLogger.warn(
          `Skipped invalid MCP server "${name}" at mcpServers.${name}: ${error instanceof Error ? error.message : String(error)}`,
        );
        return false;
      }
    }),
  );
  cached.validated.set(validator, servers);
  return servers;
}

function _doLoadProjectMcpJson(
  projectDir: string,
): Record<string, MCPServerConfig> {
  const mcpJsonPath = path.join(projectDir, PROJECT_MCP_CONFIG_FILE);
  try {
    let content: string;
    try {
      content = fs.readFileSync(mcpJsonPath, 'utf-8');
    } catch (readErr: unknown) {
      // File doesn't exist or is unreadable — not an error
      // ファイルが存在しない場合や読めない場合もエラーにはしない。
      if (
        readErr instanceof Error &&
        'code' in readErr &&
        (readErr as NodeJS.ErrnoException).code === 'ENOENT'
      ) {
        return {};
      }
      throw readErr;
    }
    // 【補足】ENOENT 以外の読み込みエラー（権限不足など）は再スローされ、外側の catch で
    // 警告ログを出して空オブジェクトを返す。つまりどの失敗でも起動は止めない。
    // JSON にはコメントを書けないが、stripJsonComments で `//` コメントを許容している。
    const parsed: unknown = JSON.parse(stripJsonComments(content));
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      runLogger.log(
        'warn',
        `Invalid ${PROJECT_MCP_CONFIG_FILE}: expected a JSON object`,
      );
      return {};
    }

    const obj = parsed as Record<string, unknown>;
    if (
      obj['mcpServers'] &&
      // eslint-disable-next-line eslint-js/no-restricted-syntax
      typeof obj['mcpServers'] === 'object' &&
      !Array.isArray(obj['mcpServers'])
    ) {
      runLogger.log(
        'info',
        `Loaded project MCP config from ${mcpJsonPath}: ${Object.keys(obj['mcpServers']).length} server(s)`,
      );

      return obj['mcpServers'] as Record<string, MCPServerConfig>;
    }
    return {};
  } catch (error: unknown) {
    runLogger.log(
      'warn',
      `Failed to load ${mcpJsonPath}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return {};
  }
}

/**
 * Writes MCP server configuration to a project-level `.mcp.json` file.
 *
 * Uses an atomic write-to-temp-then-rename pattern so that a crash
 * mid-write never leaves a truncated file.
 */
// プロジェクト単位の `.mcp.json` に MCP サーバー設定を書き込む。
// 一時ファイルに書いてから名前を変更し、書き込み途中に異常終了しても
// 内容が切れたファイルを残さないようにする。
export function writeProjectMcpJson(
  projectDir: string,
  servers: Record<string, MCPServerConfig>,
): void {
  const mcpJsonPath = getProjectMcpJsonPath(projectDir);
  // Strip runtime-only `scope` field before persisting — see
  // docs/design/mcp-source-model.md.
  // 永続化する前に実行時専用の `scope` フィールドを除く。
  // docs/design/mcp-source-model.md を参照。
  const persisted = stripScope(servers);
  const content = JSON.stringify({ mcpServers: persisted }, null, 2) + '\n';

  // Atomic write: write to temp file, then rename.
  // 一時ファイルに書き込んでから名前を変更し、原子的に置き換える。
  const tmpPath = `${mcpJsonPath}.tmp.${process.pid}.${Date.now()}`;
  try {
    fs.writeFileSync(tmpPath, content, 'utf-8');
    fs.renameSync(tmpPath, mcpJsonPath);
    projectMcpJsonCache.clear();
  } catch (err) {
    // Clean up temp file on failure.
    // 失敗した場合は一時ファイルを片付ける。
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup errors.
      // 後片付けのエラーは無視する。
    }
    throw err;
  }
}
