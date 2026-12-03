/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen mcp add` / `qwen mcp add-json` が組み立てた MCP サーバー設定を、
// 指定スコープ（user / local / project）の設定ファイルへ新規保存する共通処理 saveNewMcpServer() を持つ。
// 呼び出し元: mcp/add.ts と mcp/addJson.ts の createXxxCommand() のアクション。
// plugin-commands.ts からも再エクスポートされ、外部製品が自前のアクションで使える。
// 実際の書き込みは config/localSettings.ts の upsertMcpServer() に委譲する。
import type { McpCommandOptions } from './options.js';
import { resolveCommandSettings } from '../../config/createCliSettingsService.js';
import {
  type MCPServerConfig,
  sessionLogger,
} from '@qwen-code/core';
import type { McpScope } from '../../config/localSettings.js';

// 【補足】source はログ（終了理由の記録）に残す呼び出し元の識別子。`'mcp.add' | 'mcp.addJson'` は
// 文字列リテラルのユニオン型で、Java の enum に近いが実体はただの文字列。
// transport は成功メッセージの末尾に「(http)」のように表示するためだけに使う。
export interface SaveNewMcpServerOptions extends McpCommandOptions {
  readonly source: 'mcp.add' | 'mcp.addJson';
  readonly transport?: string;
}

/** Persist a newly built server config; exits on duplicate or write failure. */
// 組み立てたサーバー設定を保存する。重複または書き込み失敗の場合は終了する。
export async function saveNewMcpServer(
  name: string,
  serverConfig: MCPServerConfig,
  scope: string,
  options: SaveNewMcpServerOptions,
): Promise<void> {
  const { getMcpServersByScope, upsertMcpServer, guardHomeDirScope } =
    await import('../../config/localSettings.js');

  const cwd = process.cwd();
  const settings = await resolveCommandSettings(cwd);
  guardHomeDirScope(scope, cwd);

  // 【補足】処理の流れ:
  // 1. guardHomeDirScope(): cwd がホームディレクトリで local/project を指定していたら即終了する。
  // 2. project スコープは .mcp.json を直接読み、同名サーバーがあれば重複エラーにする。
  // 3. upsertMcpServer() の第 5 引数 true（rejectExisting）で、既存なら上書きせず true が返る → 重複エラー。
  // 4. 例外はすべて catch して stderr に出し、終了理由を sessionLogger に記録して process.exit(1)。
  //    （exitCli ではなく process.exit を直接使うため、この関数から呼び出し元へは戻らない）
  const typedScope = scope as McpScope;
  try {
    if (
      typedScope === 'project' &&
      getMcpServersByScope(
        typedScope,
        cwd,
        settings,
        options.projectConfigValidator,
      )[name]
    ) {
      throw new Error(
        `MCP server "${name}" already exists in ${scope} settings.`,
      );
    }
    const existed = upsertMcpServer(
      name,
      serverConfig,
      typedScope,
      cwd,
      true,
      settings,
      options.projectConfigValidator,
    );
    if (existed) {
      throw new Error(
        `MCP server "${name}" already exists in ${scope} settings.`,
      );
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`Error: ${message}\n`);
    sessionLogger.setExitContext({
      reason: 'config_error',
      exit_code: 1,
      message,
      source: options.source,
    });
    process.exit(1);
  }

  const transport = options.transport ? ` (${options.transport})` : '';
  process.stdout.write(
    `MCP server "${name}" added to ${scope} settings.${transport}\n`,
  );
}
