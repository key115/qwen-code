/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Client } from '@modelcontextprotocol/client';
import type { McpClientContext } from '../mcpClientContext.js';
import type { MCPServerConfig } from '../mcpServerConfig.js';
import type { McpConnector } from '../connector/types.js';
import { mcpServerKey } from '../server-key.js';
import { discoverPrompts } from './mcp-prompt.js';
import { discoverResources } from './mcp-resource.js';

// 【補足】このファイルの役割: MCP サーバーの検出（discovery）で「一部の一覧取得の失敗が他を巻き込まない」
// ことを検証する。実例として、ツールは正常に提供するが resources/list や prompts/list で
// "Invalid endpoint" エラーを返すサーバー（OSS 系の MCP サーバー）があった。
// そのとき、リソース／プロンプトの取得失敗で接続全体が失敗扱いになると、使えるはずのツールまで失われる。
// 検証内容:
//   1. discoverResources()/discoverPrompts() は失敗を診断ログに出して空配列を返す
//   2. McpClient.discover() は失敗しても例外にならず、取得できたツールは保持される

// 【補足】vi.hoisted() は vi.mock() より先に評価される値を作るための仕組み。
// vi.mock() はファイル先頭に巻き上げ（hoist）られるため、通常の const をモック定義内で参照できない。

const mocks = vi.hoisted(() => ({ connectToMcpServer: vi.fn() }));

vi.mock('../connector/connectMcpServer.js', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, connectToMcpServer: mocks.connectToMcpServer };
});

// 【補足】connectMcpServer.js のモックを適用した状態で McpClient を読み込むため、トップレベル await の動的 import を使う。
const { McpClient } = await import('../client/mcpClient.js');

// 【補足】実際に報告されたエラーを再現したもの。Object.assign で Error に code プロパティを追加している。
const endpointError = Object.assign(
  new Error('MCP error 0: Invalid endpoint: oss-cn-shenzhen.aliyuncs.com'),
  { code: 0 },
);

function createContext(): McpClientContext {
  return {
    sanitizationConfig: {
      enableEnvironmentVariableRedaction: false,
      allowedEnvironmentVariables: [],
      blockedEnvironmentVariables: [],
    },
    emitMcpDiagnostic: vi.fn(),
    isTrustedFolder: () => true,
  } as unknown as McpClientContext;
}

// 【補足】MCP SDK の Client を模したオブジェクトを作る。ツール一覧は常に成功し、
// listPrompts（prompts/list）と request（resources/list に使われる）だけを差し替えて失敗させられる。
function createSdkClient(overrides: {
  listPrompts?: () => Promise<unknown>;
  request?: () => Promise<unknown>;
}): Client {
  return {
    getServerCapabilities: () => ({ tools: {}, prompts: {}, resources: {} }),
    setNotificationHandler: vi.fn(),
    getInstructions: () => undefined,
    listTools: vi.fn(async () => ({
      tools: [
        {
          name: 'list_buckets',
          description: 'List buckets',
          inputSchema: { type: 'object', properties: {} },
        },
      ],
    })),
    listPrompts: overrides.listPrompts ?? vi.fn(async () => ({ prompts: [] })),
    request: overrides.request ?? vi.fn(async () => ({ resources: [] })),
    close: vi.fn(async () => {}),
    onclose: undefined,
    onerror: undefined,
  } as unknown as Client;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('MCP discovery failure isolation', () => {
  // 【補足】resources/list が失敗しても discoverResources() は例外を投げず空配列を返し、
  // 原因（サーバー名付きメッセージと元のエラー）を emitMcpDiagnostic でユーザーに報告することを確認。
  it('reports a resources/list failure and returns no resources', async () => {
    const context = createContext();
    const client = createSdkClient({
      request: vi.fn(async () => {
        throw endpointError;
      }),
    });

    await expect(discoverResources('ocs', client, context)).resolves.toEqual([]);
    expect(context.emitMcpDiagnostic).toHaveBeenCalledWith(
      'error',
      expect.stringContaining('Error discovering resources from ocs'),
      endpointError,
      'ocs',
    );
  });

  // 【補足】prompts/list についても同じ振る舞い（空配列 + 診断ログ）を確認。
  it('reports a prompts/list failure and returns no prompts', async () => {
    const context = createContext();
    const client = createSdkClient({
      listPrompts: vi.fn(async () => {
        throw endpointError;
      }),
    });

    await expect(discoverPrompts('ocs', client, context)).resolves.toEqual([]);
    expect(context.emitMcpDiagnostic).toHaveBeenCalledWith(
      'error',
      expect.stringContaining('Error discovering prompts from ocs'),
      endpointError,
      'ocs',
    );
  });

  // 【補足】McpClient 全体を通した結合テスト。resources/list または prompts/list が失敗するサーバーでも、
  // connect() → discover() が正常終了し、ツール（list_buckets）は検出済みとして残ることを確認する。
  // connectToMcpServer をモックして実プロセス起動や通信は行わない。
  it.each([
    [
      'resources/list',
      {
        request: async () => {
          throw endpointError;
        },
      },
    ],
    [
      'prompts/list',
      {
        listPrompts: async () => {
          throw endpointError;
        },
      },
    ],
  ])('keeps discovered tools when %s fails', async (_method, overrides) => {
    mocks.connectToMcpServer.mockResolvedValue(createSdkClient(overrides));
    const client = new McpClient({
      serverKey: mcpServerKey('sdk', 'ocs'),
      serverName: 'ocs',
      serverConfig: { command: 'uvx', args: ['ocs-mcp'] } as MCPServerConfig,
      clientVersion: '1.0.0',
      debugMode: false,
      hostContext: createContext(),
      listener: () => {},
    });
    const connector: McpConnector = {
      connect: vi.fn(async () => ({ transport: {} as never })),
    };
    await client.connect(connector);

    await expect(client.discover()).resolves.toBeUndefined();
    expect(
      client.getDiscoveredTools().map((tool) => tool.serverToolName),
    ).toEqual(['list_buckets']);
  });
});
