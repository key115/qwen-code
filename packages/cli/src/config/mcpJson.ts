/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  type MCPServerConfig,
  normalizeClaudeMcpServer,
} from '@qwen-code/qwen-code-core';
import stripJsonComments from 'strip-json-comments';
import { readConfigFile } from './read-config-file.js';
import { stripUtf8Bom } from './execution-sandbox-settings.js';

/** Project-scoped MCP config filename, read from the workspace root. （ワークスペースのルートから読む、プロジェクト単位の MCP 設定ファイル名。） */
export const PROJECT_MCP_FILENAME = '.mcp.json';

export interface LoadProjectMcpServersResult {
  /**
   * Servers declared in `.mcp.json`, each tagged `scope: 'project'`. These are
   * UNTRUSTED until the user approves them — loading is side-effect-free and
   * MUST NOT trigger any connection (see issue #4615). Empty when no readable
   * `.mcp.json` exists.
   *
   * 日本語
   * `.mcp.json` で宣言したサーバー。それぞれに `scope: 'project'` を付ける。
   * ユーザーが承認するまでは信頼しない。読み込みには副作用がなく、接続を始めてはいけない
   * （issue #4615）。読み取れる `.mcp.json` がなければ空になる。
   */
  servers: Record<string, MCPServerConfig>;
  /** Absolute path of the `.mcp.json` that was read, if any. （読み取った `.mcp.json` の絶対パス。ファイルがある場合だけ設定する。） */
  path: string | undefined;
  /** Non-fatal problems (missing/malformed file, bad shape). Never throws. （処理を続行できる問題。ファイルの不在、形式不正、構造不正などを返し、例外は投げない。） */
  errors: string[];
}

/**
 * Load project-scoped MCP servers from `<projectRoot>/.mcp.json`.
 *
 * This is a pure read: it parses JSON and tags each server with
 * `scope: 'project'` so the discovery layer can gate it behind approval. It
 * never spawns a process, opens a transport, or runs a health check. A missing
 * file is normal (returns empty); a malformed file is reported via `errors` and
 * otherwise ignored so it can never crash startup. With `strict`, only a truly
 * absent file counts as none: an unreadable file is reported via `errors` too.
 *
 * 日本語
 * `<projectRoot>/.mcp.json` からプロジェクト単位の MCP サーバーを読み込む。
 * 読み取り専用の処理。JSON を解析し、探索層が承認前の接続を防げるように、
 * 各サーバーに `scope: 'project'` を付ける。プロセスの起動、トランスポートの接続、
 * 稼働状況の確認は行わない。ファイルがなければ正常として空を返す。形式不正は `errors` で報告し、
 * 起動を落とさないよう内容は使わない。`strict` ではファイルが実際にない場合だけ未指定と扱い、
 * 読み取れない場合も `errors` に報告する。
 */
export function loadProjectMcpServers(
  projectRoot: string,
  options: { strict?: boolean } = {},
): LoadProjectMcpServersResult {
  const filePath = path.join(projectRoot, PROJECT_MCP_FILENAME);

  let raw: string | undefined;
  try {
    raw = options.strict
      ? readConfigFile(filePath)
      : fs.readFileSync(filePath, 'utf-8');
  } catch (e) {
    // Without strict, a missing or unreadable file is the common case — not
    // an error.
    //
    // 日本語
    // strict でなければ、ファイルがないか読み取れない場合は通常のケースとして扱い、
    // エラーにはしない。
    if (!options.strict) return { servers: {}, path: undefined, errors: [] };
    return {
      servers: {},
      path: filePath,
      errors: [`Failed to read ${filePath}: ${(e as Error).message}`],
    };
  }
  if (raw === undefined) return { servers: {}, path: undefined, errors: [] };

  let parsed: unknown;
  try {
    parsed = JSON.parse(stripJsonComments(stripUtf8Bom(raw)));
  } catch (e) {
    return {
      servers: {},
      path: filePath,
      errors: [`Failed to parse ${filePath}: ${(e as Error).message}`],
    };
  }

  const mcpServers = (parsed as { mcpServers?: unknown })?.mcpServers;
  if (
    !mcpServers ||
    typeof mcpServers !== 'object' ||
    Array.isArray(mcpServers)
  ) {
    return {
      servers: {},
      path: filePath,
      errors: [`${filePath} has no "mcpServers" object`],
    };
  }

  const servers: Record<string, MCPServerConfig> = Object.create(null);
  const errors: string[] = [];
  for (const [name, value] of Object.entries(
    mcpServers as Record<string, unknown>,
  )) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      errors.push(`${filePath}: server "${name}" is not an object — skipped`);
      continue;
    }
    // `.mcp.json` is the Claude Code convention, so entries may use Claude's
    // `type`-based transport shape; normalize them to Qwen's field-based shape.
    //
    // 日本語
    // `.mcp.json` は Claude Code の規約なので、項目は Claude の
    // `type` ベースの形式を使う場合がある。Qwen のフィールドベースの形式に正規化する。
    servers[name] = {
      ...normalizeClaudeMcpServer(value as MCPServerConfig),
      scope: 'project',
    };
  }

  return { servers, path: filePath, errors };
}
