/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { MCPServerConfig } from '@qwen-code/qwen-code-core';
import { loadProjectMcpServers } from './mcpJson.js';
import { writeStderrLine } from '../utils/stdioHelpers.js';

/**
 * Assemble the effective MCP server map from every source in precedence order,
 * lowest → highest (later wins on a name collision):
 *
 *   1. user / default settings    (`scope` unset)
 *   2. project `.mcp.json`         (`scope: 'project'`)  ← Claude parity: project > user
 *   3. workspace / system settings (`scope: 'workspace' | 'system'`)
 *   4. `--mcp-config` CLI servers  (`scope` unset)
 *
 * `mergedSettingsServers` is `settings.merged.mcpServers`, whose entries are
 * already stamped with their winning provenance scope by `mergeSettings`
 * (issue #4615). We split that single map by scope so a checked-in `.mcp.json`
 * can override a *user*-level server while still yielding to a workspace or
 * enterprise-enforced (`system`) one. Loading `.mcp.json` is a pure read and
 * never connects.
 *
 * 日本語
 * すべての出所を低い優先度から順に適用して、実効 MCP サーバーマップを作る。
 * 名前が衝突したら後から適用した項目を使う。
 *   1. ユーザーまたは既定の設定（`scope` は未設定）
 *   2. プロジェクトの `.mcp.json`（`scope: 'project'`）。Claude と同様にユーザーより優先
 *   3. ワークスペースまたはシステムの設定（`scope: 'workspace' | 'system'`）
 *   4. `--mcp-config` で渡したサーバー（`scope` は未設定）
 * `mergedSettingsServers` は `settings.merged.mcpServers`。各項目には `mergeSettings` が
 * 優先した出所のスコープをすでに付けている（issue #4615）。このマップをスコープで分けると、
 * 登録済みの `.mcp.json` はユーザーレベルのサーバーを上書きしつつ、ワークスペースや
 * 企業が強制する `system` 設定には従う。`.mcp.json` は読み取るだけでサーバーには接続しない。
 */
export function assembleMcpServers(
  mergedSettingsServers: Record<string, MCPServerConfig> | undefined,
  cwd: string,
  cliMcpServers?: Record<string, MCPServerConfig> | null,
): Record<string, MCPServerConfig> {
  const belowProject: Record<string, MCPServerConfig> = {};
  const aboveProject: Record<string, MCPServerConfig> = {};
  for (const [name, config] of Object.entries(mergedSettingsServers ?? {})) {
    // workspace/system settings outrank a `.mcp.json` server; user/default
    // settings sit below it.
    //
    // 日本語
    // `.mcp.json` のサーバーよりワークスペースとシステムの設定が上位で、
    // ユーザーと既定の設定は下位。
    if (config.scope === 'workspace' || config.scope === 'system') {
      aboveProject[name] = config;
    } else {
      belowProject[name] = config;
    }
  }

  const projectResult = loadProjectMcpServers(cwd);
  for (const error of projectResult.errors) {
    writeStderrLine(`Warning: ${error}`);
  }

  return {
    ...belowProject,
    ...projectResult.servers,
    ...aboveProject,
    ...(cliMcpServers ?? {}),
  };
}
