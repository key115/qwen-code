/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen extensions new <path> mcp-server` で利用者の新規拡張機能に
// コピーされるテンプレート（雛形）の MCP サーバー実装例。CLI 本体からは import されない。
// 同じディレクトリの qwen-extension.json の mcpServers 設定で `node dist/example.js` として起動され、
// 標準入出力（stdio）上で MCP（Model Context Protocol）の JSON-RPC をやり取りする。
// ツール（fetch_posts）とプロンプトテンプレート（poem-writer）を 1 つずつ公開する。
// コピー処理は packages/cli/src/commands/extensions/new.ts の copyDirectory()。

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const server = new McpServer(
  {
    name: 'prompt-server',
    version: '1.0.0',
  },
  { maxToolInputElements: 100_000 },
);

// 【補足】registerTool(名前, メタ情報, 実行関数) で LLM から呼べるツールを登録する。
// inputSchema は zod スキーマの `.shape`（引数なしなので空オブジェクト）。実行関数は公開 API から
// 投稿一覧を取得し、先頭 5 件だけを JSON 文字列のテキストコンテンツとして返す。
server.registerTool(
  'fetch_posts',
  {
    description: 'Fetches a list of posts from a public API.',
    inputSchema: z.object({}).shape,
  },
  async () => {
    const apiResponse = await fetch(
      'https://jsonplaceholder.typicode.com/posts',
    );
    const posts = await apiResponse.json();
    const response = { posts: posts.slice(0, 5) };
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(response),
        },
      ],
    };
  },
);

// 【補足】registerPrompt はプロンプトテンプレートを登録する。利用者が title（必須）と mood（任意）を
// 指定すると、それを埋め込んだ user メッセージを返し、クライアント側がそれを LLM に送る。
server.registerPrompt(
  'poem-writer',
  {
    title: 'Poem Writer',
    description: 'Write a nice haiku',
    argsSchema: { title: z.string(), mood: z.string().optional() },
  },
  ({ title, mood }) => ({
    messages: [
      {
        role: 'user',
        content: {
          type: 'text',
          text: `Write a haiku${mood ? ` with the mood ${mood}` : ''} called ${title}. Note that a haiku is 5 syllables followed by 7 syllables followed by 5 syllables `,
        },
      },
    ],
  }),
);

// 【補足】ESM のトップレベル await。標準入出力をトランスポートとして接続し、以後はクライアント
// （Qwen Code）からの要求を待ち続ける。プロセスはクライアントが終了させる。
const transport = new StdioServerTransport();
await server.connect(transport);
