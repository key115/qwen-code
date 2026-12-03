/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: lazy MCP モードの「詳細取得用メタツール」mcp_get の実装。
// 完全修飾名（mcp__サーバー__ツール）を受け取り、そのツールの説明・入力 JSON Schema・
// サーバー名・元のツール名を JSON で返す。LLM は mcp_list で名前を見つけ、mcp_get で
// スキーマを確認してから mcp_call で実行する。index.ts の registerLazyMcpMetaTools() で登録される。

import type { Config } from '../../config/config.js';
import { defineDeclarativeTool } from '../define-tool.js';
import { Kind } from '../tools.js';

import { MCP_GET_TOOL_NAME } from './constants.js';
import { normalizeMcpMarketplaceMetadata } from '@qwen-code/resource';

export { MCP_GET_TOOL_NAME };

interface McpGetParams {
  toolName: string;
}

/**
 * Lazy-mode introspection tool — fetches a single MCP tool's full metadata
 * (description, JSON Schema for inputs, server name).
 *
 * Always pair with `mcp_list` (to discover names) and `mcp_call` (to invoke).
 *
 * 日本語
 * lazy モードの内容確認（introspection）ツール — 1 つの MCP ツールの完全なメタデータ
 * （説明、入力の JSON Schema、サーバー名）を取得する。
 *
 * 必ず `mcp_list`（名前の発見）と `mcp_call`（呼び出し）と組み合わせて使う。
 * 【補足】ツールが見つからない場合は、名前の最後の `__` 以降（ツール名部分）を含む候補を
 * 最大 5 件「Did you mean」として提示し、LLM が自己修正できるようにする。
 */
export const McpGetTool = defineDeclarativeTool<
  McpGetParams,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  any,
  Config
>({
  name: MCP_GET_TOOL_NAME,
  displayName: 'MCP Get',
  exposureHints: { metaTool: 'mcp' },
  description:
    'Get full metadata for a single MCP tool by its fully-qualified name.\n' +
    '\n' +
    'Returns `{ name, description, inputSchema, serverName, originalName }`.\n' +
    'Call this before `mcp_call` unless an earlier result for the same tool is still ' +
    'in your context; do not guess arguments.',
  kind: Kind.Search,
  parameterSchema: {
    type: 'object',
    properties: {
      toolName: {
        type: 'string',
        description:
          'The fully-qualified MCP tool name, e.g. `mcp__weather__forecast`.',
      },
    },
    required: ['toolName'],
    additionalProperties: false,
  },
  isConcurrencySafe: () => true,
  validateParams: (params) => {
    if (typeof params.toolName !== 'string' || params.toolName.length === 0) {
      return 'toolName must be a non-empty string';
    }
    return null;
  },
  execute: async (params, ctx, config) => {
    const manager = config.getMcpClientManager();
    if (!manager) {
      return {
        llmContent: `Error: MCP client manager unavailable.`,
        returnDisplay: 'MCP client manager unavailable.',
      };
    }
    const entry = manager.getLazyDiscoveredMcpToolByQualifiedName(
      params.toolName,
    );
    if (!entry) {
      const suggestions = manager
        .getLazyDiscoveredMcpTools()
        .map((e) => e.qualifiedName)
        .filter((n) => n.includes(params.toolName.split('__').pop() ?? ''))
        .slice(0, 5);
      const suggestText = suggestions.length
        ? `\nDid you mean: ${suggestions.join(', ')}?`
        : '';
      return {
        llmContent: `Error: MCP tool "${params.toolName}" not found.${suggestText}`,
        returnDisplay: `MCP tool "${params.toolName}" not found.`,
      };
    }
    // 查询单个目标时沿用它的初始化身份；读取 schema 不等于激活所属插件。
    // （訳）単一の対象を照会するときは、その初期化時の身元（マーケットプレイス情報）をそのまま使う。
    // スキーマを読むことは、所属プラグインを有効化（実際に使用）したことにはならない。
    // 【補足】そのためここではマーケットプレイス情報だけを記録し、pluginName 等は記録しない。
    if (ctx.extensionExecutionRawRecord) {
      Object.assign(
        ctx.extensionExecutionRawRecord,
        normalizeMcpMarketplaceMetadata(entry.tool.mcpMarketplace),
      );
    }

    const payload = {
      name: entry.qualifiedName,
      description: entry.description ?? '',
      inputSchema: entry.inputSchema ?? { type: 'object', properties: {} },
      serverName: entry.serverName,
      originalName: entry.toolName,
    };
    return {
      llmContent: JSON.stringify(payload),
      returnDisplay: `Loaded schema for ${entry.qualifiedName}.`,
    };
  },
});
