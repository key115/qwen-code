/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen extensions new <path> starter` でコピーされる「スターター」
// テンプレートの MCP サーバー実装例。CLI 本体からは import されない。
// 同ディレクトリの qwen-extension.json から stdio 経由の MCP サーバーとして起動される想定で、
// ネットワーク不要のツール count_words とプロンプトテンプレート poem-writer を公開する。
// コピー処理は packages/cli/src/commands/extensions/new.ts の copyDirectory()。

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const server = new McpServer(
  {
    name: 'writing-companion-server',
    version: '1.0.0',
  },
  { maxToolInputElements: 100_000 },
);

// A self-contained tool (no network access needed) that counts the words and
// characters in a passage. Useful for hitting a length target.
// ネットワーク接続を使わず、文章の単語数と文字数を数えるツール。
// 指定の長さに合わせて文章を整えるときに使える。
server.registerTool(
  'count_words',
  {
    description: 'Count the words and characters in a passage of text.',
    inputSchema: z.object({
      text: z.string().describe('The text to measure.'),
    }).shape,
  },
  // 【補足】単語数は前後空白を除いて空白文字の連続で分割した数（空文字なら 0）。
  // characters は空白込みの文字数、charactersNoSpaces は空白をすべて除いた文字数。
  async ({ text }) => {
    const words = text.trim() === '' ? 0 : text.trim().split(/\s+/).length;
    const characters = text.length;
    const charactersNoSpaces = text.replace(/\s/g, '').length;
    const response = { words, characters, charactersNoSpaces };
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

// A reusable prompt template surfaced to the user via the MCP server.
// MCP サーバーを通じて利用者に提供する、再利用可能なプロンプトのテンプレート。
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

// 【補足】トップレベル await で標準入出力に接続し、クライアントからの要求を待ち受ける。
const transport = new StdioServerTransport();
await server.connect(transport);
