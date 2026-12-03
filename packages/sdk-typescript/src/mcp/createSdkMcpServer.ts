/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Factory function to create SDK-embedded MCP servers
 */
/**
 * 日本語
 * SDK 内に埋め込む（SDK-embedded）MCP サーバーを作るファクトリ関数。
 *
 * 【補足】このファイルの役割: SDK 利用者が tool() で定義したツール群を、
 * @modelcontextprotocol/sdk の McpServer に登録して返す。返した設定
 * （type: 'sdk'）は query() のオプションに渡され、Query.ts が
 * SdkControlServerTransport 経由で CLI と接続する。
 * 【注意】このファイル（src/mcp/）は src/daemon-mcp/createSdkMcpServer.ts とほぼ同じ内容のコピー。
 * 公開 API（index.ts の export）や serve-bridge が使うのは daemon-mcp 側で、こちらは主に
 * test/unit/mcp-tool-schema.test.ts が「両実装で同じスキーマ挙動になるか」を比べるために import している。
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { makeListableToolSchema } from './listable-tool-schema.js';
import type { SdkMcpToolDefinition } from './tool.js';
import { validateToolName } from './tool.js';

/** 日本語: SDK MCP サーバーを作成するときのオプション。 */
/**
 * Options for creating an SDK MCP server
 */
export type CreateSdkMcpServerOptions = {
  name: string;
  version?: string;
  // 【補足】ツールごとにスキーマ型が異なるため any で受ける（下の eslint 特殊コメントで警告を抑止）。
  /* eslint-disable-next-line @typescript-eslint/no-explicit-any */
  tools?: Array<SdkMcpToolDefinition<any>>;
};

/** 日本語: インスタンスを含む SDK MCP サーバー設定。【補足】type: 'sdk' は「CLI がプロセスを起動するのではなく、SDK 内のインスタンスと直接やり取りする」ことを示す判別子（discriminant）。 */
/**
 * SDK MCP Server configuration with instance
 */
export type McpSdkServerConfigWithInstance = {
  type: 'sdk';
  name: string;
  instance: McpServer;
};

/**
 * Creates an MCP server instance that can be used with the SDK transport.
 *
 *
 * 日本語
 * SDK 用トランスポートで使える MCP サーバーインスタンスを作成する。
 *
 * 【補足】処理の流れ:
 * 1. name / version / tools の型と値を検証する（不正なら例外）。
 * 2. ツール名の形式チェック（validateToolName）と重複チェックを行う。
 * 3. McpServer を生成する。tools があるときだけ capabilities.tools を宣言する。
 * 4. 各ツールを registerTool() で登録する。入力スキーマは makeListableToolSchema() で
 *    Zod v4 の場合だけ一覧表示（tools/list）向けの形に変換する。
 *
 * @example
 * ```typescript
 * import { z } from 'zod';
 * import { tool, createSdkMcpServer } from '@qwen-code/sdk';
 *
 * const calculatorTool = tool(
 *   'calculate_sum',
 *   'Add two numbers',
 *   { a: z.number(), b: z.number() },
 *   async (args) => ({ content: [{ type: 'text', text: String(args.a + args.b) }] })
 * );
 *
 * const server = createSdkMcpServer({
 *   name: 'calculator',
 *   version: '1.0.0',
 *   tools: [calculatorTool],
 * });
 * ```
 */
export function createSdkMcpServer(
  options: CreateSdkMcpServerOptions,
): McpSdkServerConfigWithInstance {
  // 【補足】分割代入（destructuring）。version を省略したときの既定値は '1.0.0'。
  const { name, version = '1.0.0', tools } = options;

  if (!name || typeof name !== 'string') {
    throw new Error('MCP server name must be a non-empty string');
  }

  if (!version || typeof version !== 'string') {
    throw new Error('MCP server version must be a non-empty string');
  }

  if (tools !== undefined && !Array.isArray(tools)) {
    throw new Error('Tools must be an array');
  }

  // 【補足】Set を使ってツール名の重複を検出する。重複したまま登録すると McpServer が
  // どちらを呼ぶか曖昧になるため、ここで早めにエラーにする。
  const toolNames = new Set<string>();
  if (tools) {
    for (const t of tools) {
      validateToolName(t.name);
      if (toolNames.has(t.name)) {
        throw new Error(
          `Duplicate tool name '${t.name}' in MCP server '${name}'`,
        );
      }
      toolNames.add(t.name);
    }
  }

  // 【補足】maxToolInputElements は 1 回のツール呼び出し入力で受け付ける要素数の上限。
  // 大きな配列入力も扱えるよう 100,000 に広げている【推測】。
  const server = new McpServer(
    { name, version },
    {
      maxToolInputElements: 100_000,
      capabilities: {
        tools: tools ? {} : undefined,
      },
    },
  );

  if (tools) {
    tools.forEach((toolDef) => {
      server.registerTool(
        toolDef.name,
        {
          description: toolDef.description,
          inputSchema: makeListableToolSchema(toolDef.inputSchema),
        },
        toolDef.handler,
      );
    });
  }

  return { type: 'sdk', name, instance: server };
}
