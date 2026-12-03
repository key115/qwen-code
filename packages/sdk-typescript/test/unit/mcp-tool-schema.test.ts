/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { expect, expectTypeOf, it, vi } from 'vitest';
import { type ZodType, z } from 'zod';
import * as mini from 'zod/mini';
import { z as z3 } from 'zod/v3';
import { createSdkMcpServer } from '../../src/mcp/createSdkMcpServer.js';
import { tool } from '../../src/mcp/tool.js';
import { createSdkMcpServer as createDaemonSdkMcpServer } from '../../src/daemon-mcp/createSdkMcpServer.js';
import { tool as daemonTool } from '../../src/daemon-mcp/tool.js';

// 【補足】このファイルの役割: SDK 利用者が自前のツールを MCP（Model Context Protocol）サーバーとして
// 公開するためのヘルパー tool() / createSdkMcpServer() のテスト。同じ API が 2 系統あり
// （src/mcp/ = 通常の SDK 用、src/daemon-mcp/ = デーモン接続用）、多くのテストは it.each で両方に同じ検証を行う。
// 検証の主眼:
// - 引数スキーマ（Zod v4 / Zod v4 Mini / Zod v3 のいずれでも）から JSON Schema が正しく生成されること。
// - 呼び出し時に引数がパース・検証され、ハンドラーには変換済みの値（例: '7' → 7）が渡ること。
// - 不正な引数は JSON-RPC の Invalid params（-32602）エラーになり、ハンドラーが呼ばれないこと。
// - 巨大な引数は検証前に拒否されること（DoS 対策）。
// クライアントとサーバーは InMemoryTransport（ネットワークを使わないメモリ上の接続ペア）でつなぐ。
// Zod は TypeScript の実行時スキーマ検証ライブラリ（Java の Bean Validation に近い役割）。

// 【補足】ツールのハンドラー引数が「パース後の型」で推論され（expectTypeOf でコンパイル時に確認）、
// 実行時にも coerce（文字列→数値変換）や default が適用された値が渡ることを検証する。
// z.custom のようにJSON Schema へ変換できない独自検証も、呼び出し時には効くことを確認している。
it.each([
  ['sdk', tool, createSdkMcpServer],
  ['daemon', daemonTool, createDaemonSdkMcpServer],
] as const)(
  '%s MCP tools infer and validate parsed Zod arguments',
  async (_, defineTool, createServer) => {
    const observed = vi.fn();
    const customObserved = vi.fn();
    const definition = defineTool(
      'count',
      'Parse a count',
      {
        count: z.coerce.number(),
        label: z.string().default('total'),
        note: z.string().optional(),
      },
      async (args) => {
        expectTypeOf(args.count).toEqualTypeOf<number>();
        expectTypeOf(args.label).toEqualTypeOf<string>();
        expectTypeOf(args.note).toEqualTypeOf<string | undefined>();
        observed(args);
        return {
          content: [{ type: 'text', text: `${args.label}: ${args.count}` }],
        };
      },
    );
    const customDefinition = defineTool(
      'custom',
      'Validate a custom value',
      { value: z.custom<string>((value) => typeof value === 'string') },
      async (args) => {
        customObserved(args);
        return { content: [{ type: 'text', text: args.value }] };
      },
    );
    const server = createServer({
      name: 'schema-test',
      tools: [definition, customDefinition],
    });
    const client = new Client({ name: 'schema-test-client', version: '1.0.0' });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();

    try {
      await server.instance.connect(serverTransport);
      await client.connect(clientTransport);
      await expect(client.listTools()).resolves.toMatchObject({
        tools: [{ name: 'count' }, { name: 'custom' }],
      });
      await expect(
        client.callTool({ name: 'count', arguments: { count: '7' } }),
      ).resolves.toMatchObject({
        content: [{ type: 'text', text: 'total: 7' }],
      });
      // 【補足】文字列 '7' が数値 7 に変換され、省略した label には既定値 'total' が入っている。
      expect(observed).toHaveBeenCalledWith({ count: 7, label: 'total' });
      observed.mockClear();

      const invalidCount = await client.callTool({
        name: 'count',
        arguments: { count: 'not-a-number' },
      });
      expect(invalidCount.isError).toBe(true);
      expect(textOf(invalidCount)).toContain('-32602');
      expect(observed).not.toHaveBeenCalled();

      await expect(
        client.callTool({ name: 'custom', arguments: { value: 'valid' } }),
      ).resolves.toMatchObject({
        content: [{ type: 'text', text: 'valid' }],
      });
      expect(customObserved).toHaveBeenCalledWith({ value: 'valid' });
      customObserved.mockClear();

      const invalidCustom = await client.callTool({
        name: 'custom',
        arguments: { value: 7 },
      });
      expect(invalidCustom.isError).toBe(true);
      expect(textOf(invalidCustom)).toContain('-32602');
      expect(customObserved).not.toHaveBeenCalled();
    } finally {
      await client.close();
      await server.instance.close();
    }
  },
);

it.each([
  ['sdk', tool, createSdkMcpServer],
  ['daemon', daemonTool, createDaemonSdkMcpServer],
] as const)(
  // 【補足】tools/list（ツール一覧の取得＝discovery）で返る inputSchema（JSON Schema）の検証。
  // - Zod Mini のスキーマも通常の Zod と同様に変換されること。
  // - ネストしたオブジェクト/配列の制約（min/max/int/literal/describe）が JSON Schema に残ること。
  //   JSON Schema に表せない z.custom は空スキーマ {} になる。
  // - 関数で与えた default（lazy default）はサーバー生成時には評価されず（defaultCalls=0）、
  //   一覧取得時に 1 回だけ評価されること。
  '%s MCP discovery preserves Mini schemas, nested constraints, and lazy defaults',
  async (_, defineTool, createServer) => {
    const miniObserved = vi.fn();
    const nestedObserved = vi.fn();
    let defaultCalls = 0;
    const server = createServer({
      name: 'schema-discovery-test',
      tools: [
        defineTool(
          'mini',
          'Validate a Mini value',
          { value: mini.string() },
          async (args) => {
            expectTypeOf(args.value).toEqualTypeOf<string>();
            miniObserved(args);
            return { content: [{ type: 'text', text: args.value }] };
          },
        ),
        defineTool(
          'nested',
          'Validate nested constraints',
          {
            request: z
              .object({
                kind: z.literal('search'),
                limit: z.number().int().min(1).max(50),
                value: z.custom<string>((value) => typeof value === 'string'),
              })
              .describe('search request'),
            tags: z
              .array(z.custom<string>((value) => typeof value === 'string'))
              .min(1)
              .describe('one or more tags'),
          },
          async (args) => {
            nestedObserved(args);
            return {
              content: [{ type: 'text', text: args.request.value }],
            };
          },
        ),
        defineTool(
          'default',
          'Apply a lazy default',
          {
            value: z.string().default(() => {
              defaultCalls += 1;
              return 'fallback';
            }),
          },
          async (args) => ({
            content: [{ type: 'text', text: args.value }],
          }),
        ),
      ],
    });
    expect(defaultCalls).toBe(0);

    const client = new Client({
      name: 'schema-discovery-client',
      version: '1.0.0',
    });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();

    try {
      await server.instance.connect(serverTransport);
      await client.connect(clientTransport);
      const listed = await client.listTools();
      expect(defaultCalls).toBe(1);
      expect(
        listed.tools.find(({ name }) => name === 'mini')?.inputSchema,
      ).toMatchObject({
        properties: { value: { type: 'string' } },
        required: ['value'],
      });
      expect(
        listed.tools.find(({ name }) => name === 'nested')?.inputSchema,
      ).toMatchObject({
        properties: {
          request: {
            type: 'object',
            description: 'search request',
            properties: {
              kind: { type: 'string', const: 'search' },
              limit: { type: 'integer', minimum: 1, maximum: 50 },
              value: {},
            },
            required: ['kind', 'limit', 'value'],
          },
          tags: {
            type: 'array',
            items: {},
            minItems: 1,
            description: 'one or more tags',
          },
        },
        required: ['request', 'tags'],
      });

      await expect(
        client.callTool({ name: 'mini', arguments: { value: 'valid' } }),
      ).resolves.toMatchObject({
        content: [{ type: 'text', text: 'valid' }],
      });
      expect(miniObserved).toHaveBeenCalledWith({ value: 'valid' });
      miniObserved.mockClear();
      const invalidMini = await client.callTool({
        name: 'mini',
        arguments: { value: 7 },
      });
      expect(invalidMini.isError).toBe(true);
      expect(textOf(invalidMini)).toContain('-32602');
      expect(miniObserved).not.toHaveBeenCalled();

      await expect(
        client.callTool({
          name: 'nested',
          arguments: {
            request: { kind: 'search', limit: 51, value: 'valid' },
            tags: ['t'],
          },
        }),
      ).resolves.toMatchObject({ isError: true });
      expect(nestedObserved).not.toHaveBeenCalled();

      const invalidArray = await client.callTool({
        name: 'nested',
        arguments: {
          request: { kind: 'search', limit: 1, value: 'valid' },
          tags: [],
        },
      });
      expect(invalidArray.isError).toBe(true);
      expect(nestedObserved).not.toHaveBeenCalled();
    } finally {
      await client.close();
      await server.instance.close();
    }
  },
);

it.each([
  ['sdk', tool, createSdkMcpServer],
  ['daemon', daemonTool, createDaemonSdkMcpServer],
] as const)(
  // 【補足】古い Zod v3 や Zod Mini で書いた「生の形（raw shape: { フィールド名: スキーマ }）」も
  // 受け付け、JSON Schema の生成と呼び出し時の検証（型違い・最小値違反は -32602）が両方効くことを確認する。
  // 利用者のプロジェクトが使う Zod のバージョンに依存せず動くための互換性テスト。
  '%s MCP discovery accepts Zod v3 and Mini raw shapes',
  async (_, defineTool, createServer) => {
    const v3Observed = vi.fn();
    const miniObserved = vi.fn();
    const server = createServer({
      name: 'legacy-shape-test',
      tools: [
        defineTool(
          'v3',
          'Validate a Zod v3 value',
          {
            value: z3.string(),
            count: z3.number().int().min(1),
          },
          async (args) => {
            expectTypeOf(args.value).toEqualTypeOf<string>();
            expectTypeOf(args.count).toEqualTypeOf<number>();
            v3Observed(args);
            return {
              content: [{ type: 'text', text: `${args.value}:${args.count}` }],
            };
          },
        ),
        defineTool(
          'mini',
          'Validate a Mini value',
          { value: mini.string() },
          async (args) => {
            miniObserved(args);
            return { content: [{ type: 'text', text: args.value }] };
          },
        ),
      ],
    });
    const client = new Client({
      name: 'legacy-shape-client',
      version: '1.0.0',
    });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();

    try {
      await server.instance.connect(serverTransport);
      await client.connect(clientTransport);
      const { tools } = await client.listTools();
      expect(
        tools.find(({ name }) => name === 'v3')?.inputSchema,
      ).toMatchObject({
        type: 'object',
        properties: {
          value: { type: 'string' },
          count: { type: 'integer', minimum: 1 },
        },
        required: ['value', 'count'],
      });
      expect(
        tools.find(({ name }) => name === 'mini')?.inputSchema,
      ).toMatchObject({
        type: 'object',
        properties: { value: { type: 'string' } },
        required: ['value'],
      });

      await expect(
        client.callTool({
          name: 'v3',
          arguments: { value: 'ok', count: 2 },
        }),
      ).resolves.toMatchObject({
        content: [{ type: 'text', text: 'ok:2' }],
      });
      expect(v3Observed).toHaveBeenCalledWith({ value: 'ok', count: 2 });
      v3Observed.mockClear();

      const wrongType = await client.callTool({
        name: 'v3',
        arguments: { value: 7, count: 2 },
      });
      expect(textOf(wrongType)).toContain('-32602');
      expect(v3Observed).not.toHaveBeenCalled();

      const tooSmall = await client.callTool({
        name: 'v3',
        arguments: { value: 'ok', count: 0 },
      });
      expect(textOf(tooSmall)).toContain('-32602');
      expect(v3Observed).not.toHaveBeenCalled();

      await expect(
        client.callTool({ name: 'mini', arguments: { value: 'ok' } }),
      ).resolves.toMatchObject({ content: [{ type: 'text', text: 'ok' }] });
      expect(miniObserved).toHaveBeenCalledWith({ value: 'ok' });
      miniObserved.mockClear();
      await expect(
        client.callTool({ name: 'mini', arguments: { value: 7 } }),
      ).resolves.toMatchObject({ isError: true });
      expect(miniObserved).not.toHaveBeenCalled();
    } finally {
      await client.close();
      await server.instance.close();
    }
  },
);

it.each([
  ['sdk', tool, createSdkMcpServer],
  ['daemon', daemonTool, createDaemonSdkMcpServer],
] as const)(
  '%s MCP registration leaves unrecognised shapes to the MCP SDK',
  (_, defineTool, createServer) => {
    // A field that is neither Zod v4 nor Zod v3 is returned untouched, exactly
    // as before this helper existed, so MCP's own registration guard rejects
    // it. It must not be silently routed down the Zod 4 conversion path.
    //
    // 日本語
    // Zod v4 でも Zod v3 でもないフィールドは、このヘルパーが無かった頃と同じく手を加えずにそのまま返し、
    // MCP SDK 自身の登録時チェックで拒否させる。Zod 4 用の変換処理へ黙って流してはならない。
    // 【補足】`as unknown as {...}` は TypeScript の二段キャスト。型チェックを意図的にすり抜けて
    // 不正な値（JSON Schema 風オブジェクトや数値）を渡し、実行時エラーになることを確かめている。
    for (const field of [{ type: 'string' }, 42]) {
      expect(() =>
        createServer({
          name: 'unrecognised-shape-test',
          tools: [
            defineTool(
              'weird',
              'Non-schema field',
              { value: field } as unknown as { value: ZodType },
              async () => ({ content: [{ type: 'text', text: 'ok' }] }),
            ),
          ],
        }),
      ).toThrow('inputSchema must be a Zod schema or raw shape');
    }
  },
);

// 【補足】SDK の createSdkMcpServer（内部で新 API の registerTool を使う）と、MCP SDK の旧 API
// McpServer.tool() を直接使った場合とで、同じ入力に対する結果（成功・検証エラーの包み方）と
// ハンドラーが受け取る引数が完全に一致することを比較する等価性テスト。
// 入力は 4 種類: 正常（'7'）、最小値違反（'0'）、数値でない（'nope'）、必須欠落（{}）。
it('registerTool parses arguments and wraps errors like the legacy tool() call', async () => {
  const shape = {
    count: z.coerce.number().int().min(1),
    label: z.string().default('total'),
  };
  type CountArgs = { count: number; label: string };

  const makeHandler = () => {
    const seen: CountArgs[] = [];
    return {
      seen,
      handler: async (args: CountArgs): Promise<CallToolResult> => {
        seen.push(args);
        return {
          content: [{ type: 'text', text: `${args.label}: ${args.count}` }],
        };
      },
    };
  };

  const callAll = async (server: McpServer) => {
    const client = new Client({
      name: 'equivalence-client',
      version: '1.0.0',
    });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const results = [];
      for (const args of [
        { count: '7' },
        { count: '0' },
        { count: 'nope' },
        {},
      ]) {
        results.push(await client.callTool({ name: 'count', arguments: args }));
      }
      return results;
    } finally {
      await client.close();
      await server.close();
    }
  };

  const viaSdk = makeHandler();
  const viaLegacy = makeHandler();
  const sdkServer = createSdkMcpServer({
    name: 'equivalence',
    version: '1.0.0',
    tools: [tool('count', 'Parse a count', shape, viaSdk.handler)],
  }).instance;
  const legacyServer = new McpServer(
    { name: 'equivalence', version: '1.0.0' },
    { capabilities: { tools: {} } },
  );
  legacyServer.tool('count', 'Parse a count', shape, viaLegacy.handler);

  const sdkResults = await callAll(sdkServer);
  const legacyResults = await callAll(legacyServer);

  expect(sdkResults).toEqual(legacyResults);
  expect(viaSdk.seen).toEqual(viaLegacy.seen);
  expect(viaSdk.seen).toEqual([{ count: 7, label: 'total' }]);
  expect(textOf(sdkResults[1])).toContain('-32602');
  expect(textOf(sdkResults[2])).toContain('-32602');
});

it.each([
  ['sdk', tool, createSdkMcpServer],
  ['daemon', daemonTool, createDaemonSdkMcpServer],
] as const)(
  // 【補足】引数の要素数に上限（src/mcp/createSdkMcpServer.ts の maxToolInputElements: 100_000）があり、
  // 超えた場合は Zod のパース（refine に仕込んだ parsed）にもハンドラーにも到達せずに拒否されることを検証する。
  // 巨大入力で CPU/メモリを食い潰されるのを防ぐための仕組み。拒否後もサーバーが正常に使い続けられること、
  // 上限は「要素数」であって長い文字列 1 つ（100,001 文字）は対象外であることも確認している。
  '%s MCP rejects oversized arguments before parsing and remains usable',
  async (_, defineTool, createServer) => {
    const parsed = vi.fn(() => true);
    const handler = vi.fn(async () => ({
      content: [{ type: 'text' as const, text: 'accepted' }],
    }));
    const server = createServer({
      name: 'input-budget',
      tools: [
        defineTool(
          'batch',
          'Accept a batch',
          { values: z.array(z.number()).refine(parsed) },
          handler,
        ),
        defineTool('text', 'Accept text', { text: z.string() }, handler),
      ],
    }).instance;
    const client = new Client({ name: 'input-budget-test', version: '1' });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      const accepted = await client.callTool({
        name: 'batch',
        arguments: { values: Array(99_999).fill(0) },
      });
      expect(textOf(accepted)).toBe('accepted');
      expect(handler).toHaveBeenCalledOnce();
      parsed.mockClear();
      handler.mockClear();

      const rejected = await client.callTool({
        name: 'batch',
        arguments: { values: Array(100_000).fill(0) },
      });
      expect(rejected.isError).toBe(true);
      expect(textOf(rejected)).toContain('100000');
      expect(parsed).not.toHaveBeenCalled();
      expect(handler).not.toHaveBeenCalled();

      const healthy = await client.callTool({
        name: 'batch',
        arguments: { values: [1] },
      });
      expect(textOf(healthy)).toBe('accepted');
      expect(handler).toHaveBeenCalledOnce();
      handler.mockClear();
      const longText = await client.callTool({
        name: 'text',
        arguments: { text: 'x'.repeat(100_001) },
      });
      expect(textOf(longText)).toBe('accepted');
      expect(handler).toHaveBeenCalledOnce();
    } finally {
      await client.close();
      await server.close();
    }
  },
);

// 【補足】ツール呼び出し結果の最初の content のテキストを取り出す小ヘルパー（無ければ空文字）。
function textOf(result: unknown): string {
  const content = (result as { content?: { text?: string }[] }).content;
  return content?.[0]?.text ?? '';
}
