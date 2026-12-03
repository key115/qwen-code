/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Unit tests for createSdkMcpServer
 *
 * Tests MCP server creation and tool registration.
 *
 * 日本語
 * createSdkMcpServer の単体テスト。MCP サーバーの生成とツール登録を検証する。
 */

// 【補足】このファイルの役割: src/daemon-mcp/createSdkMcpServer.ts と tool.ts を検証する。
// SDK 利用者は tool(名前, 説明, zod スキーマ, ハンドラー) で独自ツールを定義し、
// createSdkMcpServer({ name, version, tools }) で「SDK プロセス内で動く MCP サーバー」
// （type: 'sdk'）にまとめて、エージェントに Tool Calling で呼ばせることができる。
// MCP（Model Context Protocol）は LLM にツールを提供するための標準プロトコル。
// ここでは主に入力検証（名前・バージョン・ツール配列・ツール名重複）と、
// 各種ハンドラーを登録しても生成が失敗しないことを確認している。
// ハンドラーを実際に呼び出す検証は MCP SDK との結合が必要なため、このファイルでは行っていない。

import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createSdkMcpServer } from '../../src/daemon-mcp/createSdkMcpServer.js';
import { tool } from '../../src/daemon-mcp/tool.js';
import type { SdkMcpToolDefinition } from '../../src/daemon-mcp/tool.js';

describe('createSdkMcpServer', () => {
  describe('Server Creation', () => {
    it('should create server with name and version', () => {
      const server = createSdkMcpServer({
        name: 'test-server',
        version: '1.0.0',
        tools: [],
      });

      expect(server).toBeDefined();
      expect(server.type).toBe('sdk');
      expect(server.name).toBe('test-server');
      expect(server.instance).toBeDefined();
    });

    it('should create server with default version', () => {
      const server = createSdkMcpServer({
        name: 'test-server',
      });

      expect(server).toBeDefined();
      expect(server.name).toBe('test-server');
    });

    it('should throw error with invalid name', () => {
      expect(() => createSdkMcpServer({ name: '', version: '1.0.0' })).toThrow(
        'MCP server name must be a non-empty string',
      );
    });

    it('should throw error with invalid version', () => {
      expect(() => createSdkMcpServer({ name: 'test', version: '' })).toThrow(
        'MCP server version must be a non-empty string',
      );
    });

    // 【補足】型では防げない誤用（JS 利用者や as による型の抜け道）を実行時に弾くことの確認。
    // as unknown as ... は TypeScript の型チェックを意図的に迂回するための二段キャスト。
    it('should throw error with non-array tools', () => {
      expect(() =>
        createSdkMcpServer({
          name: 'test',
          version: '1.0.0',
          /* eslint-disable-next-line @typescript-eslint/no-explicit-any */
          tools: {} as unknown as SdkMcpToolDefinition<any>[],
        }),
      ).toThrow('Tools must be an array');
    });
  });

  describe('Tool Registration', () => {
    it('should register single tool', () => {
      const testTool = tool(
        'test_tool',
        'A test tool',
        { input: z.string() },
        async () => ({
          content: [{ type: 'text', text: 'result' }],
        }),
      );

      const server = createSdkMcpServer({
        name: 'test-server',
        version: '1.0.0',
        tools: [testTool],
      });

      expect(server).toBeDefined();
    });

    it('should register multiple tools', () => {
      const tool1 = tool('tool1', 'Tool 1', {}, async () => ({
        content: [{ type: 'text', text: 'result1' }],
      }));

      const tool2 = tool('tool2', 'Tool 2', {}, async () => ({
        content: [{ type: 'text', text: 'result2' }],
      }));

      const server = createSdkMcpServer({
        name: 'test-server',
        version: '1.0.0',
        tools: [tool1, tool2],
      });

      expect(server).toBeDefined();
    });

    // 【補足】同じサーバー内でツール名が重複すると、LLM がどちらを呼んだか判別できないためエラーにする。
    it('should throw error for duplicate tool names', () => {
      const tool1 = tool('duplicate', 'Tool 1', {}, async () => ({
        content: [{ type: 'text', text: 'result1' }],
      }));

      const tool2 = tool('duplicate', 'Tool 2', {}, async () => ({
        content: [{ type: 'text', text: 'result2' }],
      }));

      expect(() =>
        createSdkMcpServer({
          name: 'test-server',
          version: '1.0.0',
          tools: [tool1, tool2],
        }),
      ).toThrow("Duplicate tool name 'duplicate'");
    });

    it('should validate tool names', () => {
      const invalidTool = {
        name: '123invalid', // Starts with number （数字で始まる＝不正なツール名）
        description: 'Invalid tool',
        inputSchema: {},
        handler: async () => ({
          content: [{ type: 'text' as const, text: 'result' }],
        }),
      };

      expect(() =>
        createSdkMcpServer({
          name: 'test-server',
          version: '1.0.0',
          /* eslint-disable-next-line @typescript-eslint/no-explicit-any */
          tools: [invalidTool as unknown as SdkMcpToolDefinition<any>],
        }),
      ).toThrow('Tool name');
    });
  });

  describe('Tool Handler Invocation', () => {
    it('should invoke tool handler with correct input', async () => {
      const handler = vi.fn().mockResolvedValue({
        content: [{ type: 'text', text: 'success' }],
      });

      const testTool = tool(
        'test_tool',
        'A test tool',
        { value: z.string() },
        handler,
      );

      createSdkMcpServer({
        name: 'test-server',
        version: '1.0.0',
        tools: [testTool],
      });

      // Note: Actual invocation testing requires MCP SDK integration
      // This test verifies the handler was properly registered
      //
      // 日本語
      // 注意: 実際の呼び出しのテストには MCP SDK との結合が必要。
      // このテストはハンドラーが正しく登録されたことを確認するだけ。
      // 【補足】実際には expect(handler).toBeDefined() しか見ていないため、登録の成否は
      // createSdkMcpServer が例外を投げないことで間接的に確認している程度である。
      expect(handler).toBeDefined();
    });

    it('should handle async tool handlers', async () => {
      const handler = vi
        .fn()
        .mockImplementation(async (input: { value: string }) => {
          await new Promise((resolve) => setTimeout(resolve, 10));
          return {
            content: [{ type: 'text', text: `processed: ${input.value}` }],
          };
        });

      const testTool = tool('async_tool', 'An async tool', {}, handler);

      const server = createSdkMcpServer({
        name: 'test-server',
        version: '1.0.0',
        tools: [testTool],
      });

      expect(server).toBeDefined();
    });
  });

  // 【補足】zod スキーマ { name: z.string(), age: z.number() } から、ハンドラー引数の型
  // （{ name: string; age: number }）が推論されることを想定したテスト。実行時には生成成功のみを確認する。
  describe('Type Safety', () => {
    it('should preserve input type in handler', async () => {
      const handler = vi.fn().mockImplementation(async (input) => {
        return {
          content: [
            { type: 'text', text: `Hello ${input.name}, age ${input.age}` },
          ],
        };
      });

      const typedTool = tool(
        'typed_tool',
        'A typed tool',
        {
          name: z.string(),
          age: z.number(),
        },
        handler,
      );

      const server = createSdkMcpServer({
        name: 'test-server',
        version: '1.0.0',
        tools: [typedTool],
      });

      expect(server).toBeDefined();
    });
  });

  describe('Error Handling in Tools', () => {
    it('should handle tool handler errors gracefully', async () => {
      const handler = vi.fn().mockRejectedValue(new Error('Tool failed'));

      const errorTool = tool('error_tool', 'A tool that errors', {}, handler);

      const server = createSdkMcpServer({
        name: 'test-server',
        version: '1.0.0',
        tools: [errorTool],
      });

      expect(server).toBeDefined();
      // Error handling occurs during tool invocation
      // エラー処理はツール呼び出し時に行われる（登録時点では失敗しない）
    });

    it('should handle synchronous tool handler errors', async () => {
      const handler = vi.fn().mockImplementation(() => {
        throw new Error('Sync error');
      });

      const errorTool = tool(
        'sync_error_tool',
        'A tool that errors synchronously',
        {},
        handler,
      );

      const server = createSdkMcpServer({
        name: 'test-server',
        version: '1.0.0',
        tools: [errorTool],
      });

      expect(server).toBeDefined();
    });
  });

  describe('Complex Tool Scenarios', () => {
    it('should support tool with complex input schema', () => {
      const complexTool = tool(
        'complex_tool',
        'A tool with complex schema',
        {
          query: z.string(),
          filters: z
            .object({
              category: z.string().optional(),
              minPrice: z.number().optional(),
            })
            .optional(),
          options: z.array(z.string()).optional(),
        },
        async (input) => {
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({ results: [], filters: input.filters }),
              },
            ],
          };
        },
      );

      const server = createSdkMcpServer({
        name: 'test-server',
        version: '1.0.0',
        tools: [complexTool],
      });

      expect(server).toBeDefined();
    });

    it('should support tool returning complex output', () => {
      const complexOutputTool = tool(
        'complex_output_tool',
        'Returns complex data',
        {},
        async () => {
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  data: [
                    { id: 1, name: 'Item 1' },
                    { id: 2, name: 'Item 2' },
                  ],
                  metadata: {
                    total: 2,
                    page: 1,
                  },
                  nested: {
                    deep: {
                      value: 'test',
                    },
                  },
                }),
              },
            ],
          };
        },
      );

      const server = createSdkMcpServer({
        name: 'test-server',
        version: '1.0.0',
        tools: [complexOutputTool],
      });

      expect(server).toBeDefined();
    });
  });

  describe('Multiple Servers', () => {
    it('should create multiple independent servers', () => {
      const tool1 = tool('tool1', 'Tool in server 1', {}, async () => ({
        content: [{ type: 'text', text: 'result1' }],
      }));

      const tool2 = tool('tool2', 'Tool in server 2', {}, async () => ({
        content: [{ type: 'text', text: 'result2' }],
      }));

      const server1 = createSdkMcpServer({
        name: 'server1',
        version: '1.0.0',
        tools: [tool1],
      });
      const server2 = createSdkMcpServer({
        name: 'server2',
        version: '1.0.0',
        tools: [tool2],
      });

      expect(server1).toBeDefined();
      expect(server2).toBeDefined();
      expect(server1.name).toBe('server1');
      expect(server2.name).toBe('server2');
    });

    // 【補足】ツール名の一意性はサーバー単位。別サーバーなら同名ツールを持てる
    // （エージェント側ではサーバー名で区別される）。
    it('should allow same tool name in different servers', () => {
      const tool1 = tool('shared_name', 'Tool in server 1', {}, async () => ({
        content: [{ type: 'text', text: 'result1' }],
      }));

      const tool2 = tool('shared_name', 'Tool in server 2', {}, async () => ({
        content: [{ type: 'text', text: 'result2' }],
      }));

      const server1 = createSdkMcpServer({
        name: 'server1',
        version: '1.0.0',
        tools: [tool1],
      });
      const server2 = createSdkMcpServer({
        name: 'server2',
        version: '1.0.0',
        tools: [tool2],
      });

      expect(server1).toBeDefined();
      expect(server2).toBeDefined();
    });
  });
});
