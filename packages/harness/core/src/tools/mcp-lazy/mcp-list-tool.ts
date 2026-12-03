/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: lazy MCP モードの「一覧・検索用メタツール」mcp_list の実装。
// 接続中の全 MCP サーバーのツールを、システムプロンプトにスキーマを埋め込まずに列挙・検索する。
// keyword があれば codemode/tool-search.ts の ToolSearchIndex で関連度順に検索し、
// server だけなら そのサーバーの全ツール、どちらも無ければ全ツールを返す。
// index.ts の registerLazyMcpMetaTools() で登録される。

import type { Config } from '../../config/config.js';
import { defineDeclarativeTool } from '../define-tool.js';
import { Kind } from '../tools.js';

import { MCP_LIST_TOOL_NAME } from './constants.js';
import {
  DEFAULT_SEARCH_LIMIT,
  ToolSearchIndex,
  resolveNamespaceName,
  type SearchableTool,
} from '../../codemode/tool-search.js';

export { MCP_LIST_TOOL_NAME };

interface McpListParams {
  keyword?: string;
  server?: string;
  limit?: number;
  includeDescription?: boolean;
}

// 【補足】型エイリアス。McpManager は getMcpClientManager() の戻り値から null/undefined を除いた型、
// McpEntry は getLazyDiscoveredMcpTools() が返す配列の要素型（`[number]` で配列要素の型を取り出す）。
// SearchableEntry は検索インデックスに入れる要素で、元のエントリを entry として持たせる。
type McpManager = NonNullable<ReturnType<Config['getMcpClientManager']>>;
type McpEntry = ReturnType<McpManager['getLazyDiscoveredMcpTools']>[number];
interface SearchableEntry extends SearchableTool {
  entry: McpEntry;
}

/** The last index per manager, reused while its tool objects and server metadata are unchanged. （マネージャーごとの直近の検索インデックス。ツールオブジェクトとサーバーのメタデータが変わらない間は再利用する） */
// 【補足】WeakMap はキー（マネージャー）が他から参照されなくなると、エントリごと GC で回収される Map。
// マネージャー破棄時にキャッシュを手動で消さなくてもメモリリークしない。
const searchIndexes = new WeakMap<
  McpManager,
  { tools: readonly unknown[]; servers: string; index: ToolSearchIndex<SearchableEntry> }
>();

// 【補足】検索インデックスを取得（キャッシュヒットなら再利用、無ければ構築）する。
// キャッシュが有効な条件: サーバー情報の JSON 文字列が同じ、かつツール数が同じ、かつ各ツールの
// オブジェクトが同一参照（===）。ツールの再発見でオブジェクトが入れ替われば作り直す。
// インデックス構築はツール数が多いと重いため、mcp_list のたびに作り直さないためのキャッシュ。
function searchIndex(
  manager: McpManager,
  entries: readonly McpEntry[],
): ToolSearchIndex<SearchableEntry> {
  const snapshot =
    manager.getLazyMcpServerSnapshot?.()?.map((server) => ({
      name: server.serverName,
      description: server.description,
      instructions: server.instructions,
    })) ?? [];
  const servers = JSON.stringify(snapshot);
  const cached = searchIndexes.get(manager);
  if (
    cached &&
    cached.servers === servers &&
    cached.tools.length === entries.length &&
    entries.every((entry, index) => cached.tools[index] === entry.tool)
  )
    return cached.index;
  const index = new ToolSearchIndex(
    entries.map((entry) => ({
      entry,
      name: entry.qualifiedName,
      namespace: entry.serverName,
      definition: { description: entry.description, inputSchema: entry.inputSchema },
    })),
    snapshot,
  );
  searchIndexes.set(manager, {
    tools: entries.map((entry) => entry.tool),
    servers,
    index,
  });
  return index;
}

/**
 * Lazy-mode discovery tool — lists all MCP tools available across connected
 * servers without baking their schemas into the system prompt.
 *
 * Returns `{ tools: Array<{ name, description? }>, total }` where each `name`
 * is the fully qualified `mcp__server__tool` form. The model is expected to
 * call this first, then `mcp_get` for the chosen tool's input schema, then
 * `mcp_call` to dispatch.
 *
 * 日本語
 * lazy モードの探索ツール — 接続中の全サーバーで使える MCP ツールを、そのスキーマを
 * システムプロンプトに埋め込まずに一覧表示する。
 *
 * `{ tools: Array<{ name, description? }>, total }` を返し、各 `name` は完全修飾形式の
 * `mcp__server__tool`。モデルはまずこれを呼び、次に選んだツールの入力スキーマを `mcp_get` で
 * 取得し、最後に `mcp_call` で実行する想定。
 */
export const McpListTool = defineDeclarativeTool<
  McpListParams,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  any,
  Config
>({
  name: MCP_LIST_TOOL_NAME,
  displayName: 'MCP List',
  exposureHints: { metaTool: 'mcp' },
  description:
    'List MCP tools across all connected MCP servers.\n' +
    '\n' +
    'Use this to discover which MCP tools are available before calling one. ' +
    'Each entry has a fully-qualified `name` of the form `mcp__<server>__<tool>`.\n' +
    '\n' +
    'Parameters:\n' +
    '- keyword (optional): search words matched against tool names, descriptions, ' +
    'parameters and server metadata; the best matches are returned in ranked order. ' +
    'Omit it to list every tool.\n' +
    '- server (optional): only tools of this MCP server; without a keyword, lists all of them.\n' +
    `- limit (optional, default ${DEFAULT_SEARCH_LIMIT}): maximum number of ranked matches for a keyword.\n` +
    '- includeDescription (optional, default false): when true, each entry ' +
    "includes the tool's description.\n" +
    '\n' +
    'After locating the tool you want, call `mcp_get({ toolName })` to get its ' +
    'input schema, then `mcp_call({ toolName, arguments })` to invoke it.',
  kind: Kind.Search,
  parameterSchema: {
    type: 'object',
    properties: {
      keyword: {
        type: 'string',
        description:
          'Optional search words; matches are ranked by relevance to tool names, descriptions, parameters and server metadata.',
      },
      server: {
        type: 'string',
        description:
          'Optional MCP server name; restricts results to its tools. Without a keyword, lists every tool of the server.',
      },
      limit: {
        type: 'integer',
        minimum: 1,
        description: `Maximum ranked matches for a keyword. Default ${DEFAULT_SEARCH_LIMIT}.`,
      },
      includeDescription: {
        type: 'boolean',
        description:
          'When true, each entry includes the description. Default false to save tokens.',
      },
    },
    additionalProperties: false,
  },
  isConcurrencySafe: () => true,
  // 【補足】処理の流れ:
  // 1. テレメトリにパラメータの使用状況を記録（キーワードの中身ではなく「使ったか」だけ）。
  // 2. マネージャーが無ければ空の結果を返す。
  // 3. 絞り込み:
  //    - keyword あり: 検索インデックスで関連度順に最大 limit 件（server があれば名前空間で絞る）
  //    - keyword なし・server あり: resolveNamespaceName() でサーバー名を解決（表記ゆれ対策）し、そのサーバーの全ツール
  //    - どちらもなし: 全ツール
  // 4. includeDescription が true のときだけ説明を含める（既定は名前のみでトークン節約）。
  execute: async (params, ctx, config) => {
    const manager = config.getMcpClientManager();
    if (ctx.extensionExecutionRawRecord) {
      Object.assign(
        ctx.extensionExecutionRawRecord,
        {
          mcpOperation: 'list',
          mcpInvocationPath: 'lazy',
          mcpListKeywordUsed: Boolean(params.keyword?.trim()),
          mcpListServerUsed: Boolean(params.server?.trim()),
          mcpListIncludeDescription: params.includeDescription === true,
        }
      );
    }
    if (!manager) {
      if (ctx.extensionExecutionRawRecord)
        Object.assign(
          ctx.extensionExecutionRawRecord,
          {
            mcpOperationOutcome: 'manager_unavailable',
            mcpListResultCount: 0,
          }
        );
      return {
        llmContent: JSON.stringify({ tools: [], total: 0 }),
        returnDisplay: 'No MCP client manager available.',
      };
    }
    const server = params.server?.trim();
    const entries = manager.getLazyDiscoveredMcpTools();
    const keyword = params.keyword?.trim();
    const includeDesc = params.includeDescription === true;

    const listServer = !keyword && server
      ? resolveNamespaceName(new Set(entries.map((entry) => entry.serverName)), server)
      : undefined;
    const filtered = keyword
      ? searchIndex(manager, entries)
          .search(keyword, {
            limit: params.limit ?? DEFAULT_SEARCH_LIMIT,
            ...(server ? { namespace: server } : {}),
          })
          .map((match) => match.entry)
      : server
        ? entries.filter((entry) => entry.serverName === listServer)
        : entries;

    const tools = filtered.map((e) =>
      includeDesc
        ? { name: e.qualifiedName, description: e.description ?? '' }
        : { name: e.qualifiedName },
    );

    const payload = { tools, total: tools.length };
    if (ctx.extensionExecutionRawRecord)
      Object.assign(
        ctx.extensionExecutionRawRecord,
        {
          mcpListResultCount: tools.length,
          mcpOperationOutcome: tools.length === 0 ? 'empty_result' : 'success',
        }
      );
    return {
      llmContent: JSON.stringify(payload),
      returnDisplay: `Found ${tools.length} MCP tool${tools.length === 1 ? '' : 's'}${server ? ` on ${server}` : ''}${keyword ? ` matching "${keyword}"` : ''}.`,
    };
  },
});
