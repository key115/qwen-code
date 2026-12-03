/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: MCP サーバーが公開する「リソース（resources）」（ファイルや DB レコードなど、
// モデルが参照できるデータ）の一覧を取得する。読み取り自体は別の場所で行い、ここは resources/list のみ。
// ページング（cursor）に対応し、McpCursorPager で無限ループを防ぐ。
// 呼び出し元: packages/harness/core/src/mcp/client/mcpClient.ts（接続時・一覧更新時の検出）。
import type { Client  } from '@modelcontextprotocol/client';
import { ListResourcesResultSchema } from '@modelcontextprotocol/core';
import { type Resource } from '@modelcontextprotocol/client';
import { getMcpErrorMessage } from '../errors.js';
import type { McpClientContext } from '../mcpClientContext.js';
import { resolveMcpRequestTimeoutMs } from './mcp-timeouts.js';
import { McpCursorPager } from './mcp-pagination.js';

// 【補足】サーバーが resources 機能を宣言していない（capabilities に無い）場合は問い合わせずに空配列を返す。
export async function discoverResources(
  mcpServerName: string,
  mcpClient: Client,
  cliConfig: McpClientContext,
  options?: { timeout?: number; signal?: AbortSignal },
): Promise<Resource[]> {
  if (mcpClient.getServerCapabilities()?.resources == null) {
    return [];
  }

  const resources = await listResources(
    mcpServerName,
    mcpClient,
    cliConfig,
    options,
  );
  return resources;
}

// 【補足】resources/list をページごとに取得して連結する。mcpClient.request() に応答スキーマ
// （ListResourcesResultSchema）を渡すと、SDK が応答を検証して型付きで返してくれる。
// どんなエラーでも例外にはせず、Method not found 以外は診断を出して空配列を返す。
async function listResources(
  mcpServerName: string,
  mcpClient: Client,
  cliConfig: McpClientContext,
  options?: { timeout?: number; signal?: AbortSignal },
): Promise<Resource[]> {
  const resources: Resource[] = [];
  const pager = new McpCursorPager();
  let cursor: string | undefined;
  try {
    do {
      const response = await mcpClient.request(
        {
          method: 'resources/list',
          params: cursor ? { cursor } : {},
        },
        ListResourcesResultSchema,
        { timeout: resolveMcpRequestTimeoutMs(), ...options },
      );
      resources.push(...(response.resources ?? []));
      cursor = response.nextCursor ?? undefined;
      pager.next(cursor, 'resources/list');
    } while (cursor);
  } catch (error) {
    if (error instanceof Error && error.message?.includes('Method not found')) {
      return [];
    }
    cliConfig.emitMcpDiagnostic(
      'error',
      `Error discovering resources from ${mcpServerName}: ${getMcpErrorMessage(
        error,
      )}`,
      error,
      mcpServerName,
    );
    return [];
  }
  return resources;
}
