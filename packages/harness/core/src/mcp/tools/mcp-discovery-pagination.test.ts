/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { Client  } from '@modelcontextprotocol/client';
import type { MCPServerConfig } from '../mcpServerConfig.js';
import type { McpClientContext } from '../mcpClientContext.js';
import { discoverTools } from './mcp-tool.js';
import { discoverPrompts } from './mcp-prompt.js';

// 【補足】このファイルの役割: MCP サーバーから「ツール一覧（tools/list）」「プロンプト一覧（prompts/list）」を
// 取得する discoverTools()（mcp-tool.ts）/ discoverPrompts()（mcp-prompt.ts）が、
// MCP 仕様のページング（レスポンスの nextCursor を次のリクエストの cursor に渡して続きを取る方式）を
// 正しくたどることを検証する。ページングを無視すると 2 ページ目以降のツールが LLM から見えなくなる。
// MCP SDK の Client は本物を使わず、必要なメソッドだけ持つオブジェクトを `as unknown as Client` で
// 型だけ合わせて渡している（TypeScript の構造的型付けを利用した簡易モック）。

// 【補足】テスト共通の接続設定とクライアントコンテキスト。emitMcpDiagnostic は診断ログ出力のモック。

const config = { type: 'http', url: 'http://example.test/mcp' } as MCPServerConfig;
const context = {
  sanitizationConfig: {
    enableEnvironmentVariableRedaction: true,
    allowedEnvironmentVariables: [],
    blockedEnvironmentVariables: [],
  },
  emitMcpDiagnostic: vi.fn(),
} as unknown as McpClientContext;

describe('MCP catalog pagination', () => {
  // 【補足】1 ページ目に nextCursor: 'page-2' を返し、2 ページ目では返さないモックで、
  // (1) 両ページのツールが結合されること、(2) `_meta`（MCP Apps の visibility 等）が保持されること、
  // (3) 2 回目の呼び出しに cursor が渡され、毎回タイムアウト指定が付くこと、を確認する。
  it('follows tools/list nextCursor and discovers every page', async () => {
    const listTools = vi.fn(async (params?: { cursor?: string }) => ({
      tools: [
        {
          name: params?.cursor === 'page-2' ? 'second' : 'first',
          description: params?.cursor === 'page-2' ? 'second' : 'first',
          inputSchema: { type: 'object', properties: {} },
          ...(params?.cursor === 'page-2'
            ? {}
            : { _meta: { ui: { visibility: ['app'] } } }),
        },
      ],
      ...(params?.cursor === 'page-2' ? {} : { nextCursor: 'page-2' }),
    }));
    const client = {
      getServerCapabilities: () => ({ tools: {}, prompts: {} }),
      listTools,
    } as unknown as Client;

    const tools = await discoverTools(
      'paged',
      config,
      client,
      { callMcpTool: vi.fn() },
      context,
    );

    expect(tools.map((tool) => tool.serverToolName)).toEqual(['first', 'second']);
    expect(tools[0]?._meta).toEqual({ ui: { visibility: ['app'] } });
    expect(listTools).toHaveBeenNthCalledWith(1, {}, expect.objectContaining({ timeout: expect.any(Number) }));
    expect(listTools).toHaveBeenNthCalledWith(
      2,
      { cursor: 'page-2' },
      expect.objectContaining({ timeout: expect.any(Number) }),
    );
  });

  // 【補足】常に同じ cursor（'same'）を返す壊れたサーバーに対し、McpCursorPager が 2 回目で検出して
  // 例外にすることを確認。strict: true は「エラーを握りつぶさずに投げる」モード。
  // 呼び出し回数が 2 回で止まっていることで、無限ループしていないことが分かる。
  it('stops when the server repeats a cursor', async () => {
    const listTools = vi.fn(async () => ({
      tools: [],
      nextCursor: 'same',
    }));
    const client = {
      getServerCapabilities: () => ({ tools: {} }),
      listTools,
    } as unknown as Client;

    await expect(
      discoverTools(
        'looping',
        config,
        client,
        { callMcpTool: vi.fn() },
        context,
        { strict: true },
      ),
    ).rejects.toThrow(/same cursor/);
    expect(listTools).toHaveBeenCalledTimes(2);
  });

  // 【補足】prompts/list でも同様にページングをたどれることを確認（tools と同じ仕組みを共有しているか）。
  it('follows prompts/list nextCursor and discovers every page', async () => {
    const listPrompts = vi.fn(async (params?: { cursor?: string }) => ({
      prompts: [
        {
          name: params?.cursor === 'page-2' ? 'second-prompt' : 'first-prompt',
          description: 'demo',
        },
      ],
      ...(params?.cursor === 'page-2' ? {} : { nextCursor: 'page-2' }),
    }));
    const client = {
      getServerCapabilities: () => ({ tools: {}, prompts: {} }),
      listPrompts,
    } as unknown as Client;

    const prompts = await discoverPrompts('paged', client, context);

    expect(prompts.map((prompt) => prompt.originalName)).toEqual([
      'first-prompt',
      'second-prompt',
    ]);
    expect(listPrompts).toHaveBeenNthCalledWith(1, {}, expect.objectContaining({ timeout: expect.any(Number) }));
    expect(listPrompts).toHaveBeenNthCalledWith(
      2,
      { cursor: 'page-2' },
      expect.objectContaining({ timeout: expect.any(Number) }),
    );
  });
});
