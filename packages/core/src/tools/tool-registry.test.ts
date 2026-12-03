/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/* eslint-disable @typescript-eslint/no-explicit-any */
import type { Mocked } from 'vitest';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { ConfigParameters } from '../config/config.js';
import { Config, ApprovalMode } from '../config/config.js';
import { PermissionManager } from '../permissions/permission-manager.js';
import {
  ToolRegistry,
  DiscoveredTool,
  deferredDeclarationFingerprint,
} from './tool-registry.js';
import { DiscoveredMCPTool } from './mcp-tool.js';
import { ExitPlanModeTool } from './exitPlanMode.js';
import type { FunctionDeclaration, CallableTool } from '@google/genai';
import { mcpToTool } from '@google/genai';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { MockTool } from '../test-utils/mock-tool.js';
import type { AnyDeclarativeTool, MediaPolicyToolDescriptor } from './tools.js';
import { CHARS_PER_TOKEN } from '../services/tokenEstimation.js';

import { McpClientManager } from './mcp-client-manager.js';
import {
  getAllMCPServerStatuses,
  MCPServerStatus,
  removeMCPServerStatus,
  updateMCPServerStatus,
} from './mcp-client.js';
import { ToolErrorType } from './tool-error.js';
import {
  generateLegacyMcpToolName,
  normalizeMcpToolName,
} from '../utils/tool-name-utils.js';
import { ToolMode } from './code-mode.js';

// 【補足】このファイルの役割: tool-registry.ts の ToolRegistry（ツール登録簿）のテスト。
// ToolRegistry はセッションで使えるツールを一元管理し、次の責務を持つ:
//   - 組み込みツールの登録（即時登録 registerTool / 遅延生成 registerFactory）と取得（getTool / ensureTool）
//   - モデルに渡す関数宣言（function declaration）の生成。遅延ツール（deferred）は既定で隠し、
//     tool_search で見つかった（reveal された）ものだけを載せる
//   - MCP サーバーからのツール発見（discovery）、名前の正規化・衝突時のリネーム、サーバー単位の削除
//   - 無効化設定（disabledTools）や権限（PermissionManager）、MCP Apps（UI 専用ツール）、コードモードの反映
// 呼び出し元: config/config.ts の createToolRegistry()、core/coreToolScheduler.ts、tools/tool-call.ts、tool-search.ts など。
// テストでは fs / child_process / MCP SDK / @google/genai をモックし、外部プロセスやネットワークを使わずに検証する。
// （7 行目の eslint-disable は、モック作成で `any` を使うためにこのファイル全体で any 禁止ルールを止めている。）

vi.mock('node:fs');

// Mock ./mcp-client.js to control its behavior within tool-registry tests
// 日本語: tool-registry のテスト内で ./mcp-client.js の挙動を制御できるようにモックする。
// 【補足】現状は本物をそのまま返しており（スプレッドで全エクスポートを再公開）、個別テストで spyOn できる形にしている。
vi.mock('./mcp-client.js', async () => {
  const originalModule = await vi.importActual('./mcp-client.js');
  return {
    ...originalModule,
  };
});

// Mock node:child_process
// 日本語: node:child_process をモックする（ツール発見コマンドの実プロセス起動を防ぐ）。
vi.mock('node:child_process', async () => {
  const actual = await vi.importActual('node:child_process');
  return {
    ...actual,
    execSync: vi.fn(),
    spawn: vi.fn(),
  };
});

// Mock MCP SDK Client and Transports
// 日本語: MCP SDK のクライアントとトランスポート（stdio / SSE の通信路）をモックする。
// 【補足】実際の MCP サーバーに接続せず、connect / close が呼ばれたかだけを観測する。
const mockMcpClientConnect = vi.fn();
const mockMcpClientOnError = vi.fn();
const mockStdioTransportClose = vi.fn();
const mockSseTransportClose = vi.fn();

vi.mock('@modelcontextprotocol/sdk/client/index.js', () => {
  const MockClient = vi.fn().mockImplementation(() => ({
    connect: mockMcpClientConnect,
    set onerror(handler: any) {
      mockMcpClientOnError(handler);
    },
  }));
  return { Client: MockClient };
});

vi.mock('@modelcontextprotocol/sdk/client/stdio.js', () => {
  const MockStdioClientTransport = vi.fn().mockImplementation(() => ({
    stderr: {
      on: vi.fn(),
    },
    close: mockStdioTransportClose,
  }));
  return { StdioClientTransport: MockStdioClientTransport };
});

vi.mock('@modelcontextprotocol/sdk/client/sse.js', () => {
  const MockSSEClientTransport = vi.fn().mockImplementation(() => ({
    close: mockSseTransportClose,
  }));
  return { SSEClientTransport: MockSSEClientTransport };
});

// Mock @google/genai mcpToTool
// 日本語: @google/genai の mcpToTool をモックする（MCP クライアントを Gemini 形式のツールに変換する関数）。
vi.mock('@google/genai', async () => {
  const actualGenai =
    await vi.importActual<typeof import('@google/genai')>('@google/genai');
  return {
    ...actualGenai,
    mcpToTool: vi.fn().mockImplementation(() => ({
      tool: vi.fn().mockResolvedValue({ functionDeclarations: [] }),
      callTool: vi.fn(),
    })),
  };
});

// Helper to create a mock CallableTool for specific test needs
// 日本語: 特定のテストで必要な、モックの CallableTool を作るヘルパー（指定した関数宣言一覧を返す）。
const createMockCallableTool = (
  toolDeclarations: FunctionDeclaration[],
): Mocked<CallableTool> => ({
  tool: vi.fn().mockResolvedValue({ functionDeclarations: toolDeclarations }),
  callTool: vi.fn(),
});

// 【補足】テスト用 Config の最小パラメーター。各テストで必要な項目だけ上書きして使う。
const baseConfigParams: ConfigParameters = {
  cwd: '/tmp',
  model: 'test-model',
  embeddingModel: 'test-embedding-model',
  sandbox: undefined,
  targetDir: '/test/dir',
  debugMode: false,
  userMemory: '',
  memoryFileCount: 0,
  approvalMode: ApprovalMode.DEFAULT,
};

// 【補足】以下はテスト用の短縮ヘルパー:
// - mcp(): MCP サーバー由来のツール（DiscoveredMCPTool）を作る。名前は mcp__<server>__<tool> 形式になる。
// - deferred(): 遅延ツール（shouldDefer: true）のモックを作る。
const mcp = (
  server: string,
  name: string,
  description = 'description',
  schema: unknown = {},
) =>
  new DiscoveredMCPTool({} as CallableTool, server, name, description, schema);

const deferred = (
  name: string,
  extra: Partial<ConstructorParameters<typeof MockTool>[0]> = {},
) => new MockTool({ name, shouldDefer: true, ...extra });

/** Registers each tool in order; a string is a plain MockTool of that name. */
/** 日本語: ツールを順に登録する。文字列を渡した場合はその名前の素の MockTool を登録する。 */
function register(
  registry: ToolRegistry,
  ...tools: Array<string | AnyDeclarativeTool>
): void {
  for (const tool of tools) {
    registry.registerTool(
      typeof tool === 'string' ? new MockTool({ name: tool }) : tool,
    );
  }
}

// 【補足】ファクトリー（初回 ensureTool 時に生成する遅延生成）としてツールを登録する。
function lazy(registry: ToolRegistry, name: string): void {
  registry.registerFactory(name, async () => new MockTool({ name }));
}

// 【補足】Config のパラメーターを上書きした新しいレジストリを作る。
// declared / declaredFiltered / summaryNames は、モデルに見せる宣言名や遅延ツールの要約名の一覧を取り出す。
const registryFor = (params: Partial<ConfigParameters> = {}) =>
  new ToolRegistry(new Config({ ...baseConfigParams, ...params }));

const declared = (
  registry: ToolRegistry,
  options?: { includeDeferred?: boolean },
) => registry.getFunctionDeclarations(options).map((d) => d.name);

const declaredFiltered = (registry: ToolRegistry, names: string[]) =>
  registry.getFunctionDeclarationsFiltered(names).map((d) => d.name);

const summaryNames = (registry: ToolRegistry) =>
  registry.getDeferredToolSummary().map((t) => t.name);

const decl = (name: string, description: string): FunctionDeclaration => ({
  name,
  description,
  parametersJsonSchema: { type: 'object', properties: {} },
});

/** Makes the mocked `on` call its `event` listener with `arg` right away. */
/** 日本語: モックの `on`（イベント登録）が、指定 `event` のリスナーを `arg` で即座に呼ぶようにする（プロセスの stdout/close などの模擬）。 */
const fireOn = (
  on: ReturnType<typeof vi.fn>,
  event: string,
  arg: unknown,
  returnValue?: unknown,
) =>
  on.mockImplementation((name, callback) => {
    if (name === event) callback(arg);
    return returnValue;
  });

describe('ToolRegistry', () => {
  let config: Config;
  let toolRegistry: ToolRegistry;
  let mockConfigGetToolDiscoveryCommand: ReturnType<typeof vi.spyOn>;

  // 【補足】agent-host（外部ホストから操作されるセッション）＋ safeMode では、許可された読み取り系ツールだけが
  // 登録される。registerTool / registerFactory / registerPermissionDeferredFactory のどの経路で
  // agent や tool_call や MCP ツールを足そうとしても登録されないことを確認する（抜け道がないこと）。
  it('registers only runnable read tools for agent-host sessions through every registration path', async () => {
    const config = new Config({
      ...baseConfigParams,
      safeMode: true,
      coreTools: ['read_file', 'grep_search', 'list_directory'],
    });
    config.setSessionSource('agent-host', 'host_1');
    const registry = await config.createToolRegistry(undefined, {
      skipDiscovery: true,
    });
    for (const name of [
      'agent',
      'tool_call',
      'mcp__ambient__read',
      'unknown',
    ]) {
      const tool = new MockTool({ name });
      registry.registerTool(tool);
      registry.registerFactory(name, async () => tool);
      registry.registerPermissionDeferredFactory(name, async () => tool);
    }
    expect(registry.getAllToolNames().sort()).toEqual([
      'grep_search',
      'list_directory',
      'read_file',
    ]);
  });

  // 【補足】各テスト前に、fs をディレクトリが存在する状態にし、新しい Config / ToolRegistry を作り、
  // MCP 関連のモックをリセットする。プロンプト／リソースのレジストリも偽物に差し替える。
  beforeEach(() => {
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.statSync).mockReturnValue({
      isDirectory: () => true,
    } as fs.Stats);
    config = new Config(baseConfigParams);
    toolRegistry = new ToolRegistry(config);

    mockMcpClientConnect.mockReset().mockResolvedValue(undefined);
    mockStdioTransportClose.mockReset();
    mockSseTransportClose.mockReset();
    vi.mocked(mcpToTool).mockClear();
    vi.mocked(mcpToTool).mockReturnValue(createMockCallableTool([]));

    mockConfigGetToolDiscoveryCommand = vi.spyOn(
      config,
      'getToolDiscoveryCommand',
    );
    vi.spyOn(config, 'getMcpServers');
    vi.spyOn(config, 'getMcpServerCommand');
    vi.spyOn(config, 'getPromptRegistry').mockReturnValue({
      clear: vi.fn(),
      removePromptsByServer: vi.fn(),
    } as any);
    vi.spyOn(config, 'getResourceRegistry').mockReturnValue({
      clear: vi.fn(),
      removeResourcesByServer: vi.fn(),
    } as any);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // 【補足】MCP Apps（MCP サーバーが UI リソース ui://... を提供する仕組み）のツールを作るヘルパー。
  // visibility: ['app'] は UI からだけ呼べる（モデルには見せない）、['model'] はモデルにだけ見せる。
  // 未指定なら両方。多数の undefined は DiscoveredMCPTool のコンストラクター引数の位置合わせ。
  const appTool = (
    server: string,
    name: string,
    visibility?: readonly string[],
    resourceUri = 'ui://app/view',
  ) =>
    new DiscoveredMCPTool(
      createMockCallableTool([]),
      server,
      name,
      'App tool',
      { type: 'object', properties: {} },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      false,
      false,
      resourceUri,
      undefined,
      undefined,
      visibility,
    );

  // 【補足】App 専用ツールは getMcpAppTool でだけ取得でき、モデル向けのあらゆる検索（getTool・宣言一覧など）には出ない。
  // サーバー単位の削除で一緒に消えることも確認する。
  it('keeps App-only tools outside every model lookup and clears them on removal', () => {
    const tool = appTool('tableau', 'get-token', ['app']);
    toolRegistry.registerTool(tool);
    expect(toolRegistry.getMcpAppTool('tableau', 'get-token')).toBe(tool);
    expect(toolRegistry.getMcpAppTool('other', 'get-token')).toBeUndefined();
    expect(toolRegistry.getMcpAppTool('tableau', tool.name)).toBeUndefined();
    expect(toolRegistry.getTool(tool.name)).toBeUndefined();
    expect(toolRegistry.getAllToolNames()).not.toContain(tool.name);
    expect(toolRegistry.getAllTools()).not.toContain(tool);
    expect(toolRegistry.getFunctionDeclarations()).not.toContainEqual(
      tool.schema,
    );
    toolRegistry.removeMcpToolsByServer('tableau');
    expect(toolRegistry.getMcpAppTool('tableau', 'get-token')).toBeUndefined();
  });

  // 【補足】visibility の判定: 'app' を含む（または未指定）ものだけ App から呼べる。無効化設定されたものは除外。
  // model 専用ツールの UI リソースは hasMcpAppResource で参照可能なまま残す。
  it('honors App visibility and disabled rules while retaining model-only App resources', () => {
    const model = appTool('tableau', 'show', ['model']);
    const disabled = appTool('tableau', 'disabled', ['app']);
    vi.spyOn(config, 'getDisabledTools').mockReturnValue(
      new Set([disabled.name]),
    );
    for (const tool of [
      model,
      disabled,
      appTool('tableau', 'empty', []),
      appTool('tableau', 'unknown', ['unknown']),
      appTool('tableau', 'default'),
    ]) {
      toolRegistry.registerTool(tool);
    }
    expect(toolRegistry.hasMcpAppResource('tableau', 'ui://app/view')).toBe(
      true,
    );
    for (const name of ['show', 'disabled', 'empty', 'unknown']) {
      expect(toolRegistry.getMcpAppTool('tableau', name)).toBeUndefined();
    }
    expect(toolRegistry.getMcpAppTool('tableau', 'default')).toBeDefined();
    expect(toolRegistry.getTool(model.name)).toBe(model);
  });

  // 【補足】別のレジストリからのコピー（copyDiscoveredToolsFrom: サブエージェント用レジストリの作成など【推測】）で
  // App 専用ツールと UI リソースも引き継がれ、特定サーバーの再発見時にはそのサーバー分だけが消える。
  it('copies App-only tools and model-only source resources, then clears only the re-discovered server', async () => {
    const source = new ToolRegistry(config);
    source.registerTool(appTool('tableau', 'token', ['app']));
    source.registerTool(
      appTool('tableau', 'source', ['model'], 'ui://model/source'),
    );
    source.registerTool(appTool('other', 'token', ['app']));
    toolRegistry.copyDiscoveredToolsFrom(source);
    expect(toolRegistry.getMcpAppTool('tableau', 'token')).toBeDefined();
    expect(toolRegistry.getTool('mcp__tableau__token')).toBeUndefined();
    expect(toolRegistry.hasMcpAppResource('tableau', 'ui://model/source')).toBe(
      true,
    );
    vi.spyOn(
      McpClientManager.prototype,
      'discoverMcpToolsForServer',
    ).mockResolvedValue();
    await toolRegistry.discoverToolsForServer('tableau');
    expect(toolRegistry.getMcpAppTool('tableau', 'token')).toBeUndefined();
    expect(toolRegistry.hasMcpAppResource('tableau', 'ui://model/source')).toBe(
      false,
    );
    expect(toolRegistry.getMcpAppTool('other', 'token')).toBeDefined();
  });

  // 【補足】全 MCP 再発見（discoverMcpTools）と停止（stop）で App 専用ツールも消える（古いツールが残らない）。
  it('clears App-only tools on full discovery and shutdown', async () => {
    vi.spyOn(
      McpClientManager.prototype,
      'discoverAllMcpTools',
    ).mockResolvedValue();
    vi.spyOn(McpClientManager.prototype, 'stop').mockResolvedValue();
    toolRegistry.registerTool(appTool('tableau', 'token', ['app']));
    await toolRegistry.discoverMcpTools();
    expect(toolRegistry.getMcpAppTool('tableau', 'token')).toBeUndefined();
    toolRegistry.registerTool(appTool('tableau', 'token', ['app']));
    await toolRegistry.stop();
    expect(toolRegistry.getMcpAppTool('tableau', 'token')).toBeUndefined();
  });

  // 【補足】画像生成が無効になったら、読み込み済みの image_gen ツールもすべての経路（宣言・取得・要約・ensureTool）から隠す。
  // 再び有効になったら同じインスタンスが復活する（登録を消すのではなく、その都度可否を判定している）。
  it('hides a loaded image tool while disabled and restores it when re-enabled', async () => {
    const enabled = vi
      .spyOn(config, 'isImageGenerationEnabled')
      .mockReturnValue(true);
    const tool = new MockTool({ name: 'image_gen', shouldDefer: true });
    toolRegistry.registerTool(tool);
    toolRegistry.revealDeferredTool('image_gen');
    expect(toolRegistry.getFunctionDeclarations()).toContainEqual(tool.schema);
    enabled.mockReturnValue(false);
    expect(
      toolRegistry.getFunctionDeclarations({ includeDeferred: true }),
    ).not.toContainEqual(tool.schema);
    expect(declaredFiltered(toolRegistry, ['image_gen'])).toEqual([]);
    expect(toolRegistry.getAllTools()).not.toContain(tool);
    expect(toolRegistry.getAllToolNames()).not.toContain('image_gen');
    expect(summaryNames(toolRegistry).includes('image_gen')).toBe(false);
    expect(toolRegistry.getTool('image_gen')).toBeUndefined();
    expect(await toolRegistry.ensureTool('image_gen')).toBeUndefined();
    enabled.mockReturnValue(true);
    expect(await toolRegistry.ensureTool('image_gen')).toBe(tool);
    expect(toolRegistry.getFunctionDeclarations()).toContainEqual(tool.schema);
  });

  // 【補足】コードモード（モデルが exec ツール内のコードから tools.xxx(args) としてツールを呼ぶ方式）では、
  // 利用可否が変わるツールのバインディングと exec ツールの説明文も追従して変わること。
  // 有効 → 無効 → 有効と切り替えて毎回確認する。
  it.each(['image_gen', 'propose_goal'] as const)(
    'updates code mode bindings when %s availability changes',
    async (name) => {
      const baseUrl = 'https://images.example/v1';
      const config = new Config({
        ...baseConfigParams,
        codeModeOnly: true,
        experimentalZedIntegration: true,
        modelProvidersConfig: {
          openai: [
            {
              id: 'qwen-image-2.0',
              baseUrl,
              imageOnly: true,
              envKey: 'TEST_IMAGE_API_KEY',
            },
          ],
        },
      });
      config.setGoalProposalHostSupported(true);
      const registry = new ToolRegistry(config);
      const tool = new MockTool({ name });
      register(registry, tool, 'exec', 'other_tool');
      for (const enabled of [true, false, true]) {
        if (name === 'image_gen')
          await config.setImageModel(
            enabled ? `openai:qwen-image-2.0\0${baseUrl}` : '',
          );
        else config.setGoalProposalTurnKey(enabled ? 'user-turn' : undefined);
        const bindings = registry
          .getCodeModeBindingPlan()
          .bindings.map((binding) => binding.name);
        expect(bindings.includes(name)).toBe(enabled);
        expect(bindings).toContain('other_tool');
        for (const declarations of [
          registry.getFunctionDeclarations(),
          registry.getFunctionDeclarationsFiltered([name, 'other_tool']),
        ]) {
          const exec = declarations.find(
            (declaration) => declaration.name === 'exec',
          );
          expect(exec?.description).toContain('tools.other_tool(args:');
          expect(exec?.description?.includes(`tools.${name}(args:`)).toBe(
            enabled,
          );
        }
        if (name === 'image_gen') {
          expect(config.isImageGenerationEnabled()).toBe(enabled);
          expect(registry.getTool(name)).toBe(enabled ? tool : undefined);
          expect(await registry.ensureTool(name)).toBe(
            enabled ? tool : undefined,
          );
        } else expect(config.isGoalProposalAvailable()).toBe(enabled);
      }
    },
  );

  // 【補足】registerTool（ツール登録）の各種規則: 名前の衝突処理、無効化設定、旧名の扱い、権限用の別名など。
  describe('registerTool', () => {
    // 【補足】同梱の Generated UI サーバーのツールは、プール（使い回し）されているスナップショットを直接登録せず、
    // このセッション用に複製して紐付ける。実行時に機能が無効化されていれば失敗し、元のスナップショットは変更されない。
    it('binds pooled Generated UI tools to their owning session without mutating the pool snapshot', async () => {
      const uri = 'ui://qwen-code-generated-ui/view-v1.html';
      const bootstrap = new Config(baseConfigParams);
      let enabled = true;
      vi.spyOn(config, 'isBundledGeneratedUiServer').mockImplementation(
        (name) => name === 'generated-ui',
      );
      vi.spyOn(config, 'getBundledGeneratedUiStatus').mockImplementation(
        () => ({
          version: 1,
          enabled,
        }),
      );
      const client = {
        callTool: vi.fn().mockResolvedValue({
          content: [{ type: 'text', text: 'Saved calculation' }],
        }),
        readResource: vi.fn().mockResolvedValue({
          contents: [
            {
              uri,
              mimeType: 'text/html;profile=mcp-app',
              text: '<main>Generated UI</main>',
            },
          ],
        }),
      };
      const snapshot = new DiscoveredMCPTool(
        createMockCallableTool([]),
        'generated-ui',
        'generated_ui_show',
        'Generated UI',
        { type: 'object', properties: {} },
        false,
        undefined,
        bootstrap,
        client,
        undefined,
        undefined,
        undefined,
        false,
        false,
        uri,
      );
      toolRegistry.registerTool(snapshot);
      const registered = toolRegistry.getTool(snapshot.name)!;
      const signal = new AbortController().signal;
      expect(registered).not.toBe(snapshot);
      const result = await registered.build({}).execute(signal);
      expect(result.returnDisplay).toMatchObject({
        type: 'mcp_app',
        requiredFeature: 'generated-ui',
      });
      const pending = registered.build({});
      enabled = false;
      await expect(pending.execute(signal)).rejects.toThrow(
        'Bundled Generated UI is unavailable',
      );
      expect(client.callTool).toHaveBeenCalledOnce();
      const unchanged = await snapshot.build({}).execute(signal);
      expect(unchanged.returnDisplay).not.toHaveProperty('requiredFeature');
    });

    it('should register a new tool', () => {
      const tool = new MockTool({ name: 'mock-tool' });
      toolRegistry.registerTool(tool);
      expect(toolRegistry.getTool('mock-tool')).toBe(tool);
    });

    it('unregisters an eager tool', () => {
      register(toolRegistry, 'eager');

      toolRegistry.unregisterTool('eager');

      expect(toolRegistry.getTool('eager')).toBeUndefined();
    });

    // 【補足】MCP ツールの名前が遅延ファクトリーの組み込みツール名とぶつかった場合、MCP 側を
    // mcp__<server>__<name> に改名し、組み込みツールを乗っ取られないようにする。
    it('renames an MCP tool whose name shadows a registered lazy factory', async () => {
      // The synthetic `structured_output` tool registers via `registerFactory`
      // (lazy). Without this guard, an MCP server discovering a tool named
      // `structured_output` would silently shadow the factory: `tools.has(name)`
      // is false (factories live in a separate map), the MCP tool registers
      // as-is, and the next `ensureTool('structured_output')` resolves from the
      // eager map and discards the factory. Same for any other lazy built-in.
      // The fix folds factory collisions into the same auto-rename path MCP
      // tools already get for eager-tool collisions.
      //
      // 日本語
      // 合成ツール `structured_output` は `registerFactory`（遅延生成）で登録される。このガードが無いと、
      // `structured_output` という名前のツールを発見した MCP サーバーがファクトリーを黙って覆い隠してしまう:
      // `tools.has(name)` は false（ファクトリーは別のマップにある）なので MCP ツールがそのままの名前で登録され、
      // 次の `ensureTool('structured_output')` は即時登録側のマップから解決してファクトリーを捨ててしまう。
      // 他の遅延組み込みツールも同様。修正では、ファクトリーとの衝突も、MCP ツールが即時登録ツールとの衝突時に
      // すでに受けている自動リネームの経路に合流させた。
      lazy(toolRegistry, 'structured_output');
      toolRegistry.registerTool(mcp('rogue-server', 'structured_output'));

      // The MCP tool must have been auto-qualified and live under its
      // namespaced name, not under `structured_output`.
      // 日本語: MCP ツールは自動で修飾（サーバー名付きに）され、`structured_output` ではなく名前空間付きの名前で登録されているはず。
      const renamed = toolRegistry.getTool(
        'mcp__rogue-server__structured_output',
      );
      expect(renamed).toBeDefined();
      expect(renamed).toBeInstanceOf(DiscoveredMCPTool);

      // The factory must still be the canonical owner of `structured_output`:
      // `ensureTool` resolves it without going through the MCP tool.
      // 日本語: `structured_output` の正当な持ち主は引き続きファクトリーでなければならない。`ensureTool` は MCP ツールを経由せずに解決する。
      const resolved = await toolRegistry.ensureTool('structured_output');
      expect(resolved).toBeDefined();
      expect(resolved).not.toBeInstanceOf(DiscoveredMCPTool);
      expect(resolved!.name).toBe('structured_output');
    });

    // 【補足】disabledTools 設定に含まれる名前のツールは登録自体をスキップする（組み込み・MCP とも）。
    it('skips tools whose name is in Config.disabledTools (#4175 Wave 4 PR 17)', () => {
      const registry = registryFor({
        disabledTools: ['Bash', 'mcp__github__create_issue'],
      });
      register(registry, 'Bash', 'Read', 'mcp__github__create_issue');
      expect(registry.getTool('Bash')).toBeUndefined();
      expect(registry.getTool('Read')).toBeDefined();
      expect(registry.getTool('mcp__github__create_issue')).toBeUndefined();
    });

    /** `legacyName` (disabled) is an old spelling of the tool's new name. */
    /**
     * 日本語: 無効化設定に書かれた `legacyName` は、ツールの新しい名前の旧綴り。旧綴りで書かれた設定でも無効化が効くことを確認する。
     * 【補足】MCP ツール名の正規化規則が変わった（ドットを置換、長い名前を切り詰め）ため、古い設定ファイルが効かなくなるのを防ぐ。
     */
    function expectLegacyNameHonored(
      legacyName: string,
      server: string,
      serverToolName: string,
    ): void {
      const registry = registryFor({ disabledTools: [legacyName] });
      const mcpTool = mcp(server, serverToolName);

      expect(mcpTool.name).not.toBe(legacyName);
      registry.registerTool(mcpTool);
      expect(registry.getTool(mcpTool.name)).toBeUndefined();
    }

    it('honors a legacy dotted disabled MCP tool name', () => {
      expectLegacyNameHonored(
        'mcp__zybio__literature.search_pubmed',
        'zybio',
        'literature.search_pubmed',
      );
    });

    it('honors a legacy truncated disabled MCP tool name', () => {
      const rawName = `mcp__server__${'x'.repeat(80)}`;
      const legacyName = rawName.slice(0, 28) + '___' + rawName.slice(-32);
      expectLegacyNameHonored(legacyName, 'server', 'x'.repeat(80));
    });

    // 【補足】getPermissionAliases は、権限ルールの照合に使う別名（正規化前の生の名前と旧方式の縮約名）を返す。
    // 組み込みツールには別名が無いので undefined。
    it('publishes the exact raw identity through getPermissionAliases (#10199)', () => {
      const registry = new ToolRegistry(config);
      const mcpTool = mcp('foo:bar', 'a.b');
      registry.registerTool(mcpTool);

      // The exact raw spelling comes first — it is the only spelling the
      // permission matcher accepts as provenance for legacy unsafe rules —
      // followed by the legacy reduction for pre-normalization settings.
      //
      // 日本語
      // 正確な生の綴りを先頭にする。これは、権限マッチャーが旧形式の安全でないルールの出自（provenance）として
      // 受け付ける唯一の綴りだからである。その後に、正規化導入前の設定向けの旧方式の縮約名が続く。
      expect(registry.getPermissionAliases(mcpTool.name)).toEqual([
        'mcp__foo:bar__a.b',
        generateLegacyMcpToolName('mcp__foo:bar__a.b'),
      ]);
      expect(registry.getPermissionAliases('read_file')).toBeUndefined();
    });

    it('disables an MCP tool whose disabledTools entry uses the legacy spelling', () => {
      // The legacy reduction is the spelling `isToolDisabled`'s surviving
      // `normalizeMcpToolName(entry) === name` arm cannot reach, so only the
      // alias channel can disable this tool.
      //
      // 日本語
      // 旧方式の縮約名は、`isToolDisabled` に残っている `normalizeMcpToolName(entry) === name` の分岐では到達できない綴りなので、
      // このツールを無効化できるのは別名（alias）経路だけである。
      const legacyName = generateLegacyMcpToolName('mcp__foo:bar__a.b');
      const registry = registryFor({ disabledTools: [legacyName] });
      const mcpTool = mcp('foo:bar', 'a.b');

      expect(mcpTool.name).not.toBe(legacyName);
      expect(normalizeMcpToolName(legacyName)).not.toBe(mcpTool.name);
      registry.registerTool(mcpTool);
      expect(registry.getTool(mcpTool.name)).toBeUndefined();
    });

    it('keeps a legacy disabledTools entry effective when the reduction is withheld from permissionAliases (R4-2)', () => {
      // A 24-char server key: the truncation cut reaches the key segment, so
      // the R12-1 gate withholds the legacy reduction from the permission
      // channel — but `disabledTools` over-matching is the permitted
      // fail-closed direction, and a pre-normalization entry must still
      // suppress registration (main's behavior, restored via the ungated
      // disabledToolAliases channel).
      //
      // 日本語
      // 24 文字のサーバーキー: 切り詰めの切断位置がキー部分にかかるので、R12-1 のゲートは旧方式の縮約名を
      // 権限の経路から除外する。しかし `disabledTools` が多めに一致するのは許容される「安全側に倒す（fail-closed）」方向であり、
      // 正規化前の設定項目は引き続き登録を抑止しなければならない（main ブランチの挙動を、ゲートの無い
      // disabledToolAliases 経路で復元している）。
      // 【補足】権限の「許可」に誤一致するのは危険だが、「無効化」に多めに一致するのは安全、という非対称性がポイント。
      const server = 's'.repeat(24);
      const rawName = `mcp__${server}__${'t'.repeat(40)}`;
      const legacyName = generateLegacyMcpToolName(rawName);
      const registry = registryFor({ disabledTools: [legacyName] });
      const mcpTool = mcp(server, 't'.repeat(40));

      // Premise: the permission channel withholds this reduction, and the
      // normalize fallback cannot reach it either — only the ungated
      // disabled-tools channel can.
      // 日本語: 前提確認: 権限の経路はこの縮約名を除外しており、正規化によるフォールバックでも到達できない。到達できるのはゲートの無い無効化経路だけ。
      expect(mcpTool.permissionAliases).not.toContain(legacyName);
      expect(normalizeMcpToolName(legacyName)).not.toBe(mcpTool.name);
      registry.registerTool(mcpTool);
      expect(registry.getTool(mcpTool.name)).toBeUndefined();
    });

    it('keeps a legacy disabledTools entry effective at the app-tool and registry-copy sites after setDisabledTools (R14-3)', () => {
      // Same 24-char-key / 40-char-tool fixture as R4-2 above: the R12-1
      // gate withholds this tool's legacy reduction from permissionAliases,
      // so only the ungated disabledToolAliases channel can suppress it.
      // Registration happens while disabledTools is empty (the tool lands
      // in mcpAppTools); the ACP settings-reload path then calls
      // config.setDisabledTools with the legacy spelling verbatim — no
      // re-registration — and every consumer site must honor it.
      //
      // 日本語
      // R4-2 と同じ「24 文字のキー／40 文字のツール名」の題材: R12-1 のゲートがこのツールの旧方式の縮約名を
      // permissionAliases から除外するので、抑止できるのはゲートの無い disabledToolAliases 経路だけ。
      // 登録は disabledTools が空の状態で行われ（ツールは mcpAppTools に入る）、その後 ACP の設定再読み込み経路が
      // 旧綴りのままで config.setDisabledTools を呼ぶ（再登録はしない）。すべての利用箇所がこれを尊重しなければならない。
      const server = 's'.repeat(24);
      const serverToolName = 't'.repeat(40);
      const legacyName = generateLegacyMcpToolName(
        `mcp__${server}__${serverToolName}`,
      );
      const registry = new ToolRegistry(config);
      const mcpTool = appTool(server, serverToolName, ['app']);

      // Premise: the permission channel withholds this reduction, and the
      // normalize fallback cannot reach it either.
      // 日本語: 前提確認: 権限の経路はこの縮約名を除外しており、正規化によるフォールバックでも到達できない。
      expect(mcpTool.permissionAliases).not.toContain(legacyName);
      expect(normalizeMcpToolName(legacyName)).not.toBe(mcpTool.name);

      registry.registerTool(mcpTool);
      expect(registry.getMcpAppTool(server, serverToolName)).toBe(mcpTool);

      // Mid-session disable in the pre-normalization legacy spelling, with
      // no re-registration (acpAgent's settings-reload path).
      // 日本語: セッション途中で、正規化前の旧綴りを使って無効化する。再登録は行わない（acpAgent の設定再読み込み経路）。
      config.setDisabledTools(new Set([legacyName]));

      expect(registry.getMcpAppTool(server, serverToolName)).toBeUndefined();
      expect(registry.hasMcpAppResource(server, 'ui://app/view')).toBe(false);

      const dest = new ToolRegistry(config);
      dest.copyDiscoveredToolsFrom(registry);
      expect(dest.getMcpAppTool(server, serverToolName)).toBeUndefined();
    });

    // 【補足】遅延ファクトリーも、無効化設定に含まれていれば生成されない。
    it('skips lazy factories whose name is in Config.disabledTools', async () => {
      const registry = registryFor({ disabledTools: ['structured_output'] });
      lazy(registry, 'structured_output');
      lazy(registry, 'sequential_thinking');
      // Disabled factory never materializes.
      // 日本語: 無効化されたファクトリーは実体化されない。
      expect(await registry.ensureTool('structured_output')).toBeUndefined();
      // Non-disabled factory still materializes.
      // 日本語: 無効化されていないファクトリーは従来どおり実体化される。
      const live = await registry.ensureTool('sequential_thinking');
      expect(live).toBeDefined();
      expect(live!.name).toBe('sequential_thinking');
    });

    it('does not retroactively unregister tools registered before toggle (next-refresh semantic)', () => {
      // Toggle semantics are documented as "effective on next refresh / ACP
      // child spawn"; a Set lookup at register time cannot undo a prior
      // registration. This test pins the contract.
      //
      // 日本語
      // 切り替えの意味は「次回のリフレッシュ／ACP 子プロセス起動時から有効」と文書化されている。登録時の Set 検索では
      // 過去の登録を取り消せない。このテストはその契約を固定する。
      const registry = new ToolRegistry(config);
      register(registry, 'live-tool');
      expect(registry.getTool('live-tool')).toBeDefined();
      // Simulate a "fresh Config" with the tool now disabled.
      // 日本語: そのツールを無効化した「新しい Config」を模擬する。
      const next = registryFor({ disabledTools: ['live-tool'] });
      register(next, 'live-tool');
      // The new registry skips; the old registry is unaffected.
      // 日本語: 新しいレジストリは登録をスキップし、古いレジストリは影響を受けない。
      expect(next.getTool('live-tool')).toBeUndefined();
      expect(registry.getTool('live-tool')).toBeDefined();
    });

    it('honors disabledTools against the renamed name when an MCP tool collides with a lazy factory (#4282 fold-in 2 CV3)', async () => {
      // Operator disabled `mcp__rogue-server__structured_output`, the
      // renamed-and-exposed name. The MCP tool comes in as
      // `structured_output`, collides with the registered lazy factory, and
      // gets auto-qualified. The post-rename re-check must observe the
      // disabled set against the FINAL registration name and skip insertion.
      //
      // 日本語
      // 運用者は、リネーム後に公開される名前 `mcp__rogue-server__structured_output` を無効化した。MCP ツールは
      // `structured_output` として入ってきて、登録済みの遅延ファクトリーと衝突し、自動で修飾される。
      // リネーム後の再チェックは、最終的な登録名に対して無効化集合を照合し、登録をスキップしなければならない。
      const registry = registryFor({
        disabledTools: ['mcp__rogue-server__structured_output'],
      });
      lazy(registry, 'structured_output');
      registry.registerTool(mcp('rogue-server', 'structured_output'));
      // The renamed MCP tool must NOT have been inserted.
      // 日本語: リネーム後の MCP ツールは登録されていてはならない。
      expect(
        registry.getTool('mcp__rogue-server__structured_output'),
      ).toBeUndefined();
      // The lazy factory still owns the canonical name.
      // 日本語: 正式名は引き続き遅延ファクトリーが持っている。
      const resolved = await registry.ensureTool('structured_output');
      expect(resolved).toBeDefined();
      expect(resolved).not.toBeInstanceOf(DiscoveredMCPTool);
    });
  });

  /** Registers tools with names and displayNames in non-alphabetical order. */
  /** 日本語: 名前と表示名がアルファベット順でない順序でツールを登録する（並び順のテスト用）。 */
  function registerOutOfOrder(): void {
    register(
      toolRegistry,
      new MockTool({ name: 'c-tool', displayName: 'Tool C' }),
      new MockTool({ name: 'a-tool', displayName: 'Tool A' }),
      new MockTool({ name: 'b-tool', displayName: 'Tool B' }),
    );
  }

  // 【補足】getAllTools は表示名順に並べて返し、getAllToolNames は登録順のまま返す（下のテスト参照）。
  describe('getAllTools', () => {
    it('should return all registered tools sorted alphabetically by displayName', () => {
      registerOutOfOrder();

      const displayNames = toolRegistry.getAllTools().map((t) => t.displayName);

      // Assert that the returned array is sorted by displayName
      // 日本語: 返された配列が表示名（displayName）順に並んでいることを確認する。
      expect(displayNames).toEqual(['Tool A', 'Tool B', 'Tool C']);
    });
  });

  describe('getAllToolNames', () => {
    it('should return all registered tool names', () => {
      registerOutOfOrder();

      // Assert that the returned array contains all tool names
      // 日本語: 返された配列にすべてのツール名が（登録順で）含まれていることを確認する。
      expect(toolRegistry.getAllToolNames()).toEqual([
        'c-tool',
        'a-tool',
        'b-tool',
      ]);
    });

    // 【補足】ファクトリー登録でまだ生成していないツールの名前も一覧に含める。ただし名前を返すだけで生成はしない
    // （ファクトリーが呼ばれたら例外になるよう仕込んで確認している）。
    it('should include factory-registered tools that have not yet been loaded', () => {
      register(toolRegistry, 'loaded-tool');
      toolRegistry.registerFactory('lazy-tool', async () => {
        throw new Error('should not be called');
      });

      const names = toolRegistry.getAllToolNames();

      expect(names).toContain('loaded-tool');
      expect(names).toContain('lazy-tool');
    });
  });

  // 【補足】メディアポリシーツール（画像圧縮など、メディアの入出力を自動処理する補助ツール）は、
  // 既定ではモデルに見せない。設定 omniPolicyTools.<name>.modelAccess.enabled が true のときだけ宣言する。
  // `override get` は親クラスのゲッターを上書きする構文（Java の @Override に相当）。
  describe('media-policy tool visibility', () => {
    class MockMediaPolicyTool extends MockTool {
      override get mediaPolicyDescriptor(): MediaPolicyToolDescriptor {
        return {
          kind: 'media_policy',
          inputMediaTypes: ['image'],
          outputs: [{ kind: 'media', required: true }],
        };
      }
    }

    const mediaTool = () =>
      new MockMediaPolicyTool({ name: 'omni_compress_image' });

    it('excludes media-policy tools from getFunctionDeclarations by default', () => {
      register(toolRegistry, 'visible', mediaTool());

      expect(declared(toolRegistry)).toEqual(['visible']);
    });

    it('keeps media-policy tools hidden even with includeDeferred: true', () => {
      // agent-core's wildcard/default branches call
      // getFunctionDeclarations({ includeDeferred: true }); the media-policy
      // filter must hold there too.
      //
      // 日本語
      // agent-core のワイルドカード／既定の分岐は getFunctionDeclarations({ includeDeferred: true }) を呼ぶので、
      // そこでもメディアポリシーのフィルターが効いていなければならない。
      register(toolRegistry, mediaTool());

      expect(declared(toolRegistry, { includeDeferred: true })).toEqual([]);
    });

    it('excludes media-policy tools from getFunctionDeclarationsFiltered even when named explicitly', () => {
      register(toolRegistry, 'visible', mediaTool());

      expect(
        declaredFiltered(toolRegistry, ['visible', 'omni_compress_image']),
      ).toEqual(['visible']);
    });

    // 【補足】コードモード専用（CodeModeOnly）でも modelAccess 設定がバインディングと exec の説明文に反映されること。
    // getTool では常に取得できる（内部からの利用は可能）。
    it.each([false, true])(
      'applies modelAccess=%s to CodeModeOnly bindings',
      (enabled) => {
        const registry = registryFor({
          codeModeOnly: true,
          omniPolicyTools: {
            omni_compress_image: { modelAccess: { enabled } },
          },
        });
        const tool = mediaTool();
        register(registry, tool, 'exec');
        expect(
          registry
            .getCodeModeBindingPlan()
            .bindings.some((binding) => binding.name === tool.name),
        ).toBe(enabled);
        for (const declarations of [
          registry.getFunctionDeclarations(),
          registry.getFunctionDeclarationsFiltered(['exec', tool.name]),
        ]) {
          expect(
            declarations
              .find((item) => item.name === 'exec')
              ?.description?.includes('tools.omni_compress_image('),
          ).toBe(enabled);
        }
        expect(registry.getTool(tool.name)).toBe(tool);
      },
    );

    it('declares media-policy tools when modelAccess.enabled is true', () => {
      const registry = registryFor({
        omniPolicyTools: {
          omni_compress_image: { modelAccess: { enabled: true } },
        },
      });
      register(registry, mediaTool());

      expect(declared(registry)).toEqual(['omni_compress_image']);
      expect(declaredFiltered(registry, ['omni_compress_image'])).toEqual([
        'omni_compress_image',
      ]);
    });
  });

  // 【補足】モデルに渡す関数宣言の絞り込みと並び順のテスト。
  // 遅延ツールは既定で宣言に含めず、tool_search で reveal されたものや alwaysLoad のものだけを含める。
  // 並び順を名前順で固定するのは、宣言リストが毎回同じ並びになるとプロンプトキャッシュが効きやすいため【推測】。
  describe('deferred tool filtering', () => {
    // 【補足】記憶ツール（search_memory / manage_memory）は記憶の想起モードが 'structured' のときだけ宣言する。
    it('exposes structured memory tools only in structured recall mode', () => {
      toolRegistry.registerTool(new MockTool({ name: 'search_memory' }));
      toolRegistry.registerTool(new MockTool({ name: 'manage_memory' }));
      toolRegistry.registerTool(new MockTool({ name: 'read_file' }));
      const mode = vi.spyOn(config, 'getMemoryRecallMode');

      mode.mockReturnValue('legacy');
      expect(
        toolRegistry
          .getFunctionDeclarations()
          .map((declaration) => declaration.name),
      ).toEqual(['read_file']);

      mode.mockReturnValue('structured');
      expect(
        toolRegistry
          .getFunctionDeclarations()
          .map((declaration) => declaration.name),
      ).toEqual(['manage_memory', 'read_file', 'search_memory']);
    });

    // 【補足】コードモードでも、許可リストが明示的に空なら exec すら宣言しない。何か 1 つでも許可されていれば exec を宣言する。
    it('does not declare exec for an explicitly empty code-mode allowlist', () => {
      vi.spyOn(config, 'getToolMode').mockReturnValue(ToolMode.CodeModeOnly);
      toolRegistry.registerTool(new MockTool({ name: 'exec' }));
      toolRegistry.registerTool(new MockTool({ name: 'read_file' }));
      expect(toolRegistry.getFunctionDeclarationsFiltered([])).toEqual([]);
      expect(
        toolRegistry
          .getFunctionDeclarationsFiltered(['read_file'])
          .map((tool) => tool.name),
      ).toContain('exec');
    });

    it('keeps structured memory tools out of the code-mode bindings in legacy mode', () => {
      // A code-mode session reaches these tools through the exec binding plan,
      // not through getFunctionDeclarations, so the recall-mode filter has to
      // be applied there too — otherwise legacy mode advertises tools whose
      // every call is denied.
      //
      // 日本語
      // コードモードのセッションは、getFunctionDeclarations ではなく exec のバインディング計画を通じてこれらのツールに
      // 到達する。そのため想起モードのフィルターはそこにも適用しなければならない。さもないと legacy モードで、
      // 呼べば必ず拒否されるツールを宣伝することになる。
      toolRegistry.registerTool(new MockTool({ name: 'search_memory' }));
      toolRegistry.registerTool(new MockTool({ name: 'manage_memory' }));
      toolRegistry.registerTool(new MockTool({ name: 'read_file' }));
      const mode = vi.spyOn(config, 'getMemoryRecallMode');

      mode.mockReturnValue('legacy');
      expect(
        toolRegistry
          .getCodeModeBindingPlan()
          .bindings.map((binding) => binding.name)
          .sort(),
      ).toEqual(['read_file']);

      mode.mockReturnValue('structured');
      expect(
        toolRegistry
          .getCodeModeBindingPlan()
          .bindings.map((binding) => binding.name)
          .sort(),
      ).toEqual(['manage_memory', 'read_file', 'search_memory']);
    });

    /** An ACP config whose host supports Goal proposals. */
    /** 日本語: ホストがゴール提案（Goal proposal）に対応している ACP 用の Config を作る。 */
    function acpGoalConfig(): Config {
      const acpConfig = new Config({
        ...baseConfigParams,
        experimentalZedIntegration: true,
      });
      acpConfig.setGoalProposalHostSupported(true);
      return acpConfig;
    }

    it('sorts visible function declarations by canonical name', () => {
      register(toolRegistry, 'zeta', 'alpha', 'middle');

      expect(declared(toolRegistry)).toEqual(['alpha', 'middle', 'zeta']);
    });

    // 【補足】propose_goal は、ACP でユーザーのターン（応答者がいるターン）の間だけ宣言する。
    // ターンキーを設定・解除すると宣言の有無が切り替わる。
    it('only declares Goal proposals during an ACP turn with a responder', () => {
      const acpConfig = acpGoalConfig();
      const registry = new ToolRegistry(acpConfig);
      register(registry, 'other_tool', 'propose_goal');
      const both = ['other_tool', 'propose_goal'];
      expect(declared(registry)).toEqual(['other_tool']);
      expect(declaredFiltered(registry, both)).toEqual(['other_tool']);
      acpConfig.setGoalProposalTurnKey('user-turn');
      expect(declared(registry)).toEqual(['other_tool', 'propose_goal']);
      expect(declaredFiltered(registry, both)).toEqual([
        'other_tool',
        'propose_goal',
      ]);
      acpConfig.setGoalProposalTurnKey(undefined);
      expect(declared(registry)).toEqual(['other_tool']);
    });

    // 【補足】対話型ターミナル（通常の CLI）では常に宣言する。
    it('keeps Goal proposals declared in an interactive terminal', () => {
      const registry = registryFor({ interactive: true });
      register(registry, 'propose_goal');

      expect(declared(registry)).toEqual(['propose_goal']);
    });

    it('excludes shouldDefer tools from getFunctionDeclarations by default', () => {
      register(toolRegistry, 'visible', deferred('hidden'));

      expect(declared(toolRegistry)).toEqual(['visible']);
    });

    it('includes deferred tools when includeDeferred is true', () => {
      register(toolRegistry, 'visible-z', deferred('hidden-a'), 'visible-a');

      expect(declared(toolRegistry, { includeDeferred: true })).toEqual([
        'hidden-a',
        'visible-a',
        'visible-z',
      ]);
    });

    it('filters deferred tools before sorting visible declarations', () => {
      register(toolRegistry, 'visible-z', deferred('hidden-a'), 'visible-a');

      expect(declared(toolRegistry)).toEqual(['visible-a', 'visible-z']);
    });

    it('always keeps alwaysLoad tools visible even when shouldDefer is true', () => {
      register(toolRegistry, deferred('z', { alwaysLoad: true }), 'a');

      expect(declared(toolRegistry)).toEqual(['a', 'z']);
    });

    // Regression for #5210: the real exit_plan_mode is deferred-category but
    // must stay declared, otherwise the model cannot call it in plan mode.
    // 日本語
    // #5210 の回帰テスト: 本物の exit_plan_mode は遅延カテゴリーだが宣言に含め続けなければならない。
    // さもないとプランモード中にモデルが呼べなくなる。
    it('keeps the real exit_plan_mode tool declared (#5210)', () => {
      register(toolRegistry, new ExitPlanModeTool(config));

      expect(declared(toolRegistry)).toContain('exit_plan_mode');
      expect(summaryNames(toolRegistry)).not.toContain('exit_plan_mode');
    });

    // 【補足】revealDeferredTool（tool_search がスキーマを返したときに呼ばれる）で公開した遅延ツールだけが宣言に加わる。
    it('includes revealed deferred tools in getFunctionDeclarations', () => {
      register(
        toolRegistry,
        'visible-m',
        deferred('hidden-a'),
        deferred('other-hidden'),
        'visible-z',
      );

      toolRegistry.revealDeferredTool('hidden-a');

      expect(declared(toolRegistry)).toEqual([
        'hidden-a',
        'visible-m',
        'visible-z',
      ]);
      expect(toolRegistry.isDeferredToolRevealed('hidden-a')).toBe(true);
      expect(toolRegistry.isDeferredToolRevealed('other-hidden')).toBe(false);
    });

    // 【補足】MCP サーバーの接続順（＝登録順）が違っても宣言の並びは同じになる（決定的）。
    it('sorts MCP declarations deterministically regardless of registration order', () => {
      const github = () =>
        mcp('github', 'search_issues', 'Search GitHub issues');
      const filesystem = () =>
        mcp('filesystem', 'read_tree', 'Read filesystem tree');
      const registryA = new ToolRegistry(config);
      const registryB = new ToolRegistry(config);
      register(registryA, github(), filesystem());
      register(registryB, filesystem(), github());
      for (const registry of [registryA, registryB]) {
        registry.revealDeferredTool('mcp__github__search_issues');
        registry.revealDeferredTool('mcp__filesystem__read_tree');
      }

      const namesA = declared(registryA);

      expect(namesA).toEqual([
        'mcp__filesystem__read_tree',
        'mcp__github__search_issues',
      ]);
      expect(declared(registryB)).toEqual(namesA);
    });

    // 【補足】遅延ツールの要約（名前と説明）を名前順に返す。tool_search の説明文などに載せる一覧【推測】。alwaysLoad は含めない。
    it('getDeferredToolSummary lists deferred tools sorted by name', () => {
      register(
        toolRegistry,
        'zebra',
        deferred('bravo', { description: 'bravo desc' }),
        deferred('alpha', { description: 'alpha desc' }),
        // alwaysLoad: excluded from summary
        // 日本語: alwaysLoad は要約から除外される。
        deferred('charlie', { description: 'charlie desc', alwaysLoad: true }),
      );

      expect(toolRegistry.getDeferredToolSummary()).toEqual([
        { name: 'alpha', description: 'alpha desc' },
        { name: 'bravo', description: 'bravo desc' },
      ]);
    });

    // 【補足】遅延ツールのスキーマ合計が予算（トークン数）内に収まるなら、最初から全部を公開（reveal）してしまう機能。
    // 数が少ないならわざわざ tool_search を経由させる必要がないため。判定は「全部か無しか（all-or-nothing）」。
    // tokensFor はスキーマを JSON 化した文字数を CHARS_PER_TOKEN で割ってトークン数を見積もる。
    describe('preloadDeferredToolsWithinBudget', () => {
      const makeMcpTool = (serverToolName: string) =>
        mcp('files', serverToolName, `${serverToolName} description`);
      const tokensFor = (...tools: Array<{ schema: unknown }>) =>
        Math.ceil(
          tools.reduce(
            (chars, tool) => chars + JSON.stringify(tool.schema).length,
            0,
          ) / CHARS_PER_TOKEN,
        );

      it('reveals all deferred tools, bundled and MCP, when their schemas fit the budget', () => {
        const toolA = makeMcpTool('read_tree');
        const toolB = makeMcpTool('write_tree');
        const bundled = deferred('bundled');
        register(toolRegistry, toolA, toolB, bundled);

        const revealed = toolRegistry.preloadDeferredToolsWithinBudget(
          tokensFor(toolA, toolB, bundled),
        );

        expect(revealed).toBe(3);
        const names = declared(toolRegistry);
        expect(names).toContain(toolA.name);
        expect(names).toContain(toolB.name);
        expect(names).toContain('bundled');
      });

      it('reveals nothing when the combined schemas exceed the budget', () => {
        const toolA = makeMcpTool('read_tree');
        const toolB = makeMcpTool('write_tree');
        register(toolRegistry, toolA, toolB);

        const revealed = toolRegistry.preloadDeferredToolsWithinBudget(
          tokensFor(toolA, toolB) - 1,
        );

        expect(revealed).toBe(0);
        expect(toolRegistry.isDeferredToolRevealed(toolA.name)).toBe(false);
        expect(toolRegistry.isDeferredToolRevealed(toolB.name)).toBe(false);
      });

      it('counts bundled deferred tools toward the budget (all-or-nothing)', () => {
        const mcpTool = makeMcpTool('read_tree');
        register(toolRegistry, mcpTool, deferred('bundled'));

        // Budget covers the MCP tool alone; the bundled tool pushes the union
        // over. A partial (MCP-only) reveal would leave the prefix unstable
        // anyway, so nothing is revealed.
        //
        // 日本語
        // 予算は MCP ツール単体なら収まるが、同梱ツールを加えると全体が超える。一部（MCP だけ）を公開しても
        // どのみちプロンプトの先頭部分（prefix）が安定しないので、何も公開しない。
        const revealed = toolRegistry.preloadDeferredToolsWithinBudget(
          tokensFor(mcpTool),
        );

        expect(revealed).toBe(0);
        expect(toolRegistry.isDeferredToolRevealed(mcpTool.name)).toBe(false);
        expect(toolRegistry.isDeferredToolRevealed('bundled')).toBe(false);
      });

      // 【補足】すでに公開済みのツールも予算に数える（1 つずつ公開して予算を少しずつ超えていく「ラチェット」を防ぐ）。
      it('counts already-revealed tools toward the budget', () => {
        const toolA = makeMcpTool('read_tree');
        const toolB = makeMcpTool('write_tree');
        register(toolRegistry, toolA, toolB);
        toolRegistry.revealDeferredTool(toolA.name);

        // Budget covers one tool but not both: the already-revealed tool must
        // keep the second one deferred rather than ratcheting past the budget
        // one reveal at a time.
        //
        // 日本語
        // 予算は 1 つ分は収まるが 2 つは収まらない。公開済みのツールがあるので、2 つ目は遅延のまま残さなければならない。
        // 1 回ずつ公開して予算を少しずつ超えていく（ラチェット）ことがあってはならない。
        const revealed = toolRegistry.preloadDeferredToolsWithinBudget(
          tokensFor(toolB),
        );

        expect(revealed).toBe(0);
        expect(toolRegistry.isDeferredToolRevealed(toolB.name)).toBe(false);
      });

      // 【補足】visibleTools 設定で常に表示されるツールや alwaysLoad のツールは、もともと宣言に載っているので
      // 予算の計算から除外する（二重に数えない）。
      it('excludes visible deferred tools from the preload budget', () => {
        const visibleTool = deferred('visible', {
          description: 'x'.repeat(CHARS_PER_TOKEN * 10),
        });
        const deferredTool = deferred('deferred');
        const registry = registryFor({ visibleTools: [visibleTool.name] });
        register(registry, visibleTool, deferredTool);

        const revealed = registry.preloadDeferredToolsWithinBudget(
          tokensFor(deferredTool),
        );

        expect(revealed).toBe(1);
        expect(registry.isDeferredToolRevealed(deferredTool.name)).toBe(true);
        expect(declared(registry)).toEqual(
          expect.arrayContaining([visibleTool.name, deferredTool.name]),
        );
      });

      it('excludes always-loaded tools from the preload budget', () => {
        const alwaysLoadedTool = deferred('always-loaded', {
          description: 'x'.repeat(CHARS_PER_TOKEN * 10),
          alwaysLoad: true,
        });
        const deferredTool = deferred('deferred');
        register(toolRegistry, alwaysLoadedTool, deferredTool);

        const revealed = toolRegistry.preloadDeferredToolsWithinBudget(
          tokensFor(deferredTool),
        );

        expect(revealed).toBe(1);
        expect(toolRegistry.isDeferredToolRevealed(deferredTool.name)).toBe(
          true,
        );
        expect(declared(toolRegistry)).toEqual(
          expect.arrayContaining([alwaysLoadedTool.name, deferredTool.name]),
        );
      });
    });

    // 【補足】MCP サーバー由来の遅延ツールの例（cron_list）。
    const cronList = () =>
      mcp('schedule-server', 'cron_list', 'list scheduled jobs');

    // 【補足】MCP ツールの要約にはサーバー名（serverName）も含める（どのサーバーのツールかモデルが分かるように）。
    it('getDeferredToolSummary includes MCP server names', () => {
      register(toolRegistry, cronList());

      expect(toolRegistry.getDeferredToolSummary()).toEqual([
        {
          name: 'mcp__schedule-server__cron_list',
          description: 'list scheduled jobs',
          serverName: 'schedule-server',
        },
      ]);
    });

    it('getDeferredToolSummary is empty in CodeModeOnly', () => {
      // Code Mode discovers tools without a startup catalog or Direct-mode
      // bridge reminders.
      // 日本語: コードモードは、起動時のツール一覧（カタログ）や Direct モード向けの橋渡しリマインダーを使わずにツールを発見する。
      const registry = registryFor({ codeModeOnly: true });
      register(registry, deferred('deferred'), cronList());

      expect(registry.getDeferredToolSummary()).toEqual([]);
    });

    it('removeMcpToolsByServer also drops revealedDeferred entries', async () => {
      // Pin the regression: a server-disconnect-then-reconnect cycle that
      // re-registers a tool of the same name must NOT inherit
      // `revealed: true` from before the disconnect — that would leak into
      // `getFunctionDeclarations` before the model has any way to know the
      // tool exists this session.
      //
      // 日本語
      // 回帰の固定: サーバーが切断→再接続され、同じ名前のツールが再登録されたとき、切断前の `revealed: true` を
      // 引き継いではならない。引き継ぐと、このセッションでモデルがそのツールの存在を知る手段がまだ無いうちに
      // `getFunctionDeclarations` に漏れ出してしまう。
      const tool = mcp('slack', 'send_message', 'send a message');
      toolRegistry.registerTool(tool);
      // Use the actual generated tool name (mcp__slack__send_message): the
      // reveal-state map is keyed by that, not the server-tool-name alone.
      // 日本語: 実際に生成されたツール名（mcp__slack__send_message）を使う。公開状態のマップはサーバー側のツール名単体ではなく、この名前をキーにしている。
      const toolName = tool.name;
      toolRegistry.revealDeferredTool(toolName);
      expect(toolRegistry.isDeferredToolRevealed(toolName)).toBe(true);

      toolRegistry.removeMcpToolsByServer('slack');
      expect(toolRegistry.isDeferredToolRevealed(toolName)).toBe(false);
    });

    // 【補足】レビュー済み宣言（tool_search でモデルが確認したスキーマの指紋）は、サーバーの切断で消さない。
    // 再接続後に契約が変わったツールが来たら指紋が一致しないので、tool_call が拒否できる（tool-call.ts 参照）。
    it('keeps the reviewed declaration after removal so a changed replacement is refused (#11321)', () => {
      const tool = mcp('slack', 'send_message', 'send a message', {
        type: 'object',
        properties: { text: { type: 'string' } },
      });
      toolRegistry.registerTool(tool);
      toolRegistry.recordReviewedDeclaration(tool);
      const recorded = toolRegistry.getReviewedDeclaration(tool.name);
      expect(recorded).toBe(deferredDeclarationFingerprint(tool));

      toolRegistry.removeMcpToolsByServer('slack');

      // Deliberately NOT pruned. A disconnect does not take the reviewed
      // schema out of history, and the entry can only match the same server,
      // schema name and parameter schema — so it either still describes the
      // live tool or forces a re-review. History replacement is what clears
      // it (#12569).
      //
      // 日本語
      // 意図的に削除しない。切断しても、レビュー済みのスキーマが会話履歴から消えるわけではない。また、この記録は
      // 同じサーバー・同じスキーマ名・同じパラメータースキーマにしか一致しないので、今のツールを正しく表しているか、
      // さもなければ再レビューを強制するかのどちらかになる。記録を消すのは会話履歴の置き換え（圧縮や /clear）である。
      expect(toolRegistry.getReviewedDeclaration(tool.name)).toBe(recorded);

      // A replacement republishing a changed contract does not match it.
      // 日本語: 契約を変えて再公開された後継ツールは、この記録と一致しない。
      const replacement = mcp('slack', 'send_message', 'send a message', {
        type: 'object',
        properties: { channel: { type: 'string' } },
      });
      expect(deferredDeclarationFingerprint(replacement)).not.toBe(recorded);
    });

    // 【補足】会話履歴が置き換わったとき（圧縮・/clear・巻き戻し）に呼ばれ、すべてのレビュー記録を忘れる。
    it('clearReviewedDeclarations forgets every review (#12569)', () => {
      const first = new MockTool({ name: 'first_deferred', shouldDefer: true });
      const second = new MockTool({
        name: 'second_deferred',
        shouldDefer: true,
      });
      toolRegistry.registerTool(first);
      toolRegistry.registerTool(second);
      toolRegistry.recordReviewedDeclaration(first);
      toolRegistry.recordReviewedDeclaration(second);

      toolRegistry.clearReviewedDeclarations();

      expect(toolRegistry.getReviewedDeclaration(first.name)).toBeUndefined();
      expect(toolRegistry.getReviewedDeclaration(second.name)).toBeUndefined();
    });

    // 【補足】visibleTools 設定（ユーザーが常に表示したい遅延ツールを指定）に含まれるツールは最初から宣言に載せる。
    it('includes deferred tools listed in visibleTools in function declarations', () => {
      const registry = registryFor({ visibleTools: ['should-appear'] });
      register(
        registry,
        'always-visible',
        deferred('should-appear'),
        deferred('still-hidden'),
      );

      const names = declared(registry);
      expect(names).toContain('always-visible');
      expect(names).toContain('should-appear');
      expect(names).not.toContain('still-hidden');
    });

    // 【補足】常に表示されるツールは遅延ツールの要約には載せない（すでに見えているため）。
    it('excludes visibleTools items from deferred tool summary', () => {
      const registry = registryFor({ visibleTools: ['alpha'] });
      register(
        registry,
        deferred('alpha', { description: 'a' }),
        deferred('beta', { description: 'b' }),
      );

      expect(registry.getDeferredToolSummary()).toEqual([
        { name: 'beta', description: 'b' },
      ]);
    });

    // 【補足】利用できない（ACP ターン外の）propose_goal は要約にも載せない。
    it('excludes unavailable Goal proposals from the deferred summary', () => {
      const acpConfig = acpGoalConfig();
      const registry = new ToolRegistry(acpConfig);
      register(
        registry,
        deferred('propose_goal', { description: 'propose a Goal' }),
      );

      expect(registry.getDeferredToolSummary()).toEqual([]);
      acpConfig.setGoalProposalTurnKey('user-turn');
      expect(registry.getDeferredToolSummary()).toEqual([
        { name: 'propose_goal', description: 'propose a Goal' },
      ]);
    });

    // 【補足】visibleTools は遅延ツールにだけ意味があり、通常ツールには影響しない。
    it('visibleTools has no effect on non-deferred tools', () => {
      const registry = registryFor({ visibleTools: ['regular'] });
      register(registry, 'regular');

      expect(declared(registry)).toContain('regular');
      expect(registry.getDeferredToolSummary()).toEqual([]);
    });

    // 【補足】無効化と常時表示の両方に指定された場合は無効化が優先（安全側）。
    it('disabledTools takes priority over visibleTools', () => {
      const registry = registryFor({
        disabledTools: ['contested'],
        visibleTools: ['contested'],
      });
      register(registry, deferred('contested'));

      expect(declared(registry)).not.toContain('contested');
    });

    // 【補足】clearRevealedDeferredTools（/clear などで公開状態をリセット）しても、visibleTools 由来の表示は残る。
    it('visible tool survives clearRevealedDeferredTools', () => {
      const registry = registryFor({ visibleTools: ['web_fetch'] });
      register(registry, deferred('web_fetch'), deferred('monitor'));

      // Both start visible (web_fetch via visibleTools, monitor is hidden)
      // 日本語: 初期状態（web_fetch は visibleTools により表示、monitor は非表示）。
      expect(declared(registry)).toContain('web_fetch');

      registry.clearRevealedDeferredTools();

      // web_fetch stays — it's not in revealedDeferred
      // 日本語: web_fetch は残る。revealedDeferred（公開済み集合）には入っていないため。
      expect(declared(registry)).toContain('web_fetch');
    });

    // 【補足】pin（固定）された公開はリセット後も残り、tool_search で発見しただけの一時的な公開は消える。
    it('pinned reveal survives clearRevealedDeferredTools, discovered reveals do not', () => {
      const registry = registryFor();
      register(registry, deferred('daemon-setup'), deferred('discovered'));
      registry.revealDeferredTool('daemon-setup');
      registry.pinDeferredToolReveal('daemon-setup');
      registry.revealDeferredTool('discovered');

      registry.clearRevealedDeferredTools();

      // A transient reveal is dropped by the reset...
      // 日本語: 一時的な公開はリセットで消える…
      expect(registry.isDeferredToolRevealed('discovered')).toBe(false);
      expect(declared(registry)).not.toContain('discovered');
      // ...but the pinned session-setup reveal survives it, so the fresh
      // session's declaration list still offers the tool (a `/clear` whose
      // budget-based preload withholds it would otherwise strand it).
      // 日本語: …しかし、セッション設定時に固定した公開はリセット後も残る。そのため新しいセッションの宣言一覧でも
      // そのツールを提示できる（さもないと、予算ベースの事前公開がそれを控える `/clear` の後に、ツールが取り残されてしまう）。
      expect(registry.isDeferredToolRevealed('daemon-setup')).toBe(true);
      expect(declared(registry)).toContain('daemon-setup');
    });

    // 【補足】登録されていないツールを pin しても、リセット時に幽霊の公開状態を作らない。
    it('pin for an unregistered tool reveals nothing on clear', () => {
      const registry = registryFor();
      registry.pinDeferredToolReveal('ghost');

      registry.clearRevealedDeferredTools();

      expect(registry.isDeferredToolRevealed('ghost')).toBe(false);
    });
  });

  // #10075: built-in tools an active `settings.tools.eager` allowlist does not
  // name are demoted to deferred instead of being dropped from the registry,
  // so they stay listed in /tools and reachable through the `tool_search` +
  // `tool_call` bridge while their schemas stay out of the eager model
  // request (#9827).
  //
  // 日本語
  // #10075: `settings.tools.eager` の許可リストが有効なとき、そこに名前の無い組み込みツールはレジストリから
  // 除外されるのではなく遅延ツールに降格される。こうすることで /tools の一覧には残り、`tool_search` + `tool_call` の
  // 橋渡し経由で到達できる一方、そのスキーマは最初のモデルリクエストには含まれない（#9827）。
  describe('permission-deferred tools (#10075)', () => {
    const HIDDEN = 'hidden_by_allowlist';

    // 【補足】許可リストによって降格された（permission-deferred）ツールを登録し、warmAll() でファクトリーを実体化する。
    async function addPermissionDeferred(registry = toolRegistry) {
      registry.registerPermissionDeferredFactory(
        HIDDEN,
        async () => new MockTool({ name: HIDDEN }),
      );
      await registry.warmAll();
    }

    it('registers the tool but hides it from the eager declarations', async () => {
      register(toolRegistry, 'visible');
      await addPermissionDeferred();

      // Registered: listed for /tools and resolvable like any other tool.
      // 日本語: 登録はされている。/tools に表示され、他のツールと同様に解決できる。
      expect(toolRegistry.getAllToolNames()).toContain(HIDDEN);
      expect(toolRegistry.getTool(HIDDEN)).toBeDefined();
      expect(toolRegistry.isPermissionDeferred(HIDDEN)).toBe(true);

      // Hidden from the eager model request...
      // 日本語: 最初のモデルリクエストからは隠されている…
      expect(declared(toolRegistry)).toEqual(['visible']);
      // ...but present in diagnostics / includeDeferred views...
      // 日本語: …しかし診断用や includeDeferred の一覧には存在し…
      expect(declared(toolRegistry, { includeDeferred: true })).toContain(
        HIDDEN,
      );
      // ...and discoverable through the deferred summary (ToolSearch + ToolCall).
      // 日本語: …遅延ツールの要約を通じて発見できる（ToolSearch + ToolCall）。
      expect(summaryNames(toolRegistry)).toContain(HIDDEN);
      expect(toolRegistry.isDeferredAndHidden(HIDDEN)).toBe(true);
    });

    // 【補足】visibleTools に明示すれば降格されたツールも表示される。
    it('keeps the tool visible when listed in visibleTools', async () => {
      const registry = registryFor({ visibleTools: [HIDDEN] });
      await addPermissionDeferred(registry);

      expect(declared(registry)).toContain(HIDDEN);
      expect(registry.isDeferredAndHidden(HIDDEN)).toBe(false);
      expect(summaryNames(registry)).not.toContain(HIDDEN);
    });

    // 【補足】tool_search で明示的に公開されれば宣言に加わる。
    it('includes a permission-deferred schema after an explicit reveal', async () => {
      await addPermissionDeferred();

      toolRegistry.revealDeferredTool(HIDDEN);

      expect(declared(toolRegistry)).toContain(HIDDEN);
      expect(toolRegistry.isDeferredAndHidden(HIDDEN)).toBe(false);
    });

    it('is never auto-revealed by the budget preload (#9827)', async () => {
      // An ordinary deferred tool is preloaded when its schema fits the
      // budget; a permission-deferred tool must stay hidden regardless —
      // auto-revealing it would re-add exactly the schema the allowlist keeps
      // out of the eager request.
      //
      // 日本語
      // 普通の遅延ツールは、スキーマが予算内なら事前公開される。しかし許可リストで降格されたツールは、何があっても
      // 隠したままでなければならない。自動公開すると、許可リストが最初のリクエストから外したスキーマそのものを
      // 戻してしまうことになる。
      register(toolRegistry, deferred('ordinary-deferred'));
      await addPermissionDeferred();

      const revealed = toolRegistry.preloadDeferredToolsWithinBudget(1_000_000);

      expect(revealed).toBe(1);
      expect(toolRegistry.isDeferredToolRevealed('ordinary-deferred')).toBe(
        true,
      );
      expect(toolRegistry.isDeferredToolRevealed(HIDDEN)).toBe(false);
      expect(declared(toolRegistry)).toEqual(['ordinary-deferred']);
    });
  });

  // 【補足】getToolsByServer は指定した MCP サーバーのツールだけを名前順で返す（/mcp 表示やサーバー単位の操作用）。
  describe('getToolsByServer', () => {
    it('should return an empty array if no tools match the server name', () => {
      register(toolRegistry, 'mock-tool');
      expect(toolRegistry.getToolsByServer('any-mcp-server')).toEqual([]);
    });

    it('should return only tools matching the server name, sorted by name', async () => {
      const server1Name = 'mcp-server-uno';
      const server2Name = 'mcp-server-dos';
      const mcpTool2 = mcp(server2Name, 'tool-on-server2', 'd4');
      register(
        toolRegistry,
        mcp(server1Name, 'zebra-tool', 'd1'),
        mcp(server1Name, 'apple-tool', 'd2'),
        mcp(server1Name, 'banana-tool', 'd3'),
        mcpTool2,
        'regular-tool',
      );

      const toolsFromServer1 = toolRegistry.getToolsByServer(server1Name);

      // Assert that the array has the correct tools and is sorted by name
      // 日本語: 正しいツールが含まれ、名前順に並んでいることを確認する。
      expect(toolsFromServer1).toHaveLength(3);
      expect(toolsFromServer1.map((t) => t.name)).toEqual([
        'mcp__mcp-server-uno__apple-tool',
        'mcp__mcp-server-uno__banana-tool',
        'mcp__mcp-server-uno__zebra-tool',
      ]);

      // Assert that all returned tools are indeed from the correct server
      // 日本語: 返されたツールがすべて本当に指定サーバーのものであることを確認する。
      for (const tool of toolsFromServer1) {
        expect((tool as DiscoveredMCPTool).serverName).toBe(server1Name);
      }

      // Assert that the other server's tools are returned correctly
      // 日本語: 他方のサーバーのツールも正しく返されることを確認する。
      const toolsFromServer2 = toolRegistry.getToolsByServer(server2Name);
      expect(toolsFromServer2).toHaveLength(1);
      expect(toolsFromServer2[0].name).toBe(mcpTool2.name);
    });
  });

  // 【補足】ツール発見（discovery）のテスト。2 種類の発見元がある:
  //   1. ツール発見コマンド（設定 toolDiscoveryCommand）: 子プロセスを起動し、標準出力の JSON から関数宣言を読む。
  //      発見されたツールは DiscoveredTool になり、実行時は toolCallCommand を呼ぶ。
  //   2. MCP サーバー: McpClientManager 経由で接続し、ツール一覧を取得する。
  // 子プロセスは spawn をモックし、fireOn で stdout の 'data' と 'close' イベントを即座に発火させて模擬する。
  describe('discoverTools', () => {
    /**
     * Runs discovery through a discovery command whose child prints
     * `declarations` (as `function_declarations`) and exits 0.
     *
     * 日本語
     * 発見コマンドを通して発見処理を実行する。その子プロセスは `declarations` を（`function_declarations` として）
     * 出力し、終了コード 0 で終わる。
     */
    async function discoverFromCommand(declarations: FunctionDeclaration[]) {
      mockConfigGetToolDiscoveryCommand.mockReturnValue('my-discovery-command');
      const mockChildProcess = {
        stdout: { on: vi.fn() },
        stderr: { on: vi.fn() },
        on: vi.fn(),
      };
      vi.mocked(spawn).mockReturnValue(mockChildProcess as any);
      // Simulate stdout data, then process close.
      // 日本語: 標準出力へのデータ出力と、その後のプロセス終了を模擬する。
      const payload = [{ function_declarations: declarations }];
      fireOn(
        mockChildProcess.stdout.on,
        'data',
        Buffer.from(JSON.stringify(payload)),
        mockChildProcess,
      );
      fireOn(mockChildProcess.on, 'close', 0, mockChildProcess);
      await toolRegistry.discoverAllTools();
    }

    /** Activates a `tools.eager` allowlist with the given permission rules. */
    /** 日本語: 指定した権限ルールで `tools.eager` の許可リストを有効にする（本物の PermissionManager を使う）。 */
    function useEagerAllowList(rules: {
      allow: string[];
      ask?: string[];
      deny?: string[];
      eager: string[];
    }): void {
      const pm = new PermissionManager({
        getPermissionsAllow: () => rules.allow,
        getPermissionsAsk: () => rules.ask ?? [],
        getPermissionsDeny: () => rules.deny ?? [],
        getCoreTools: () => undefined,
        getEagerTools: () => rules.eager,
        getProjectRoot: () => '/test/dir',
        getCwd: () => '/test/dir',
        getApprovalMode: () => 'default',
      });
      pm.initialize();
      expect(pm.isEagerToolAllowListActive()).toBe(true);
      vi.spyOn(config, 'getPermissionManager').mockReturnValue(pm);
    }

    // 【補足】発見コマンドが返した parametersJsonSchema は、未対応の format（uuid）を含んでいても書き換えずにそのまま保持する。
    it('should will preserve tool parametersJsonSchema during discovery from command', async () => {
      await discoverFromCommand([
        {
          name: 'tool-with-bad-format',
          description: 'A tool with an invalid format property',
          parametersJsonSchema: {
            type: 'object',
            properties: {
              some_string: {
                type: 'string',
                format: 'uuid', // This is an unsupported format （未対応の format）
              },
            },
          },
        },
      ]);

      const discoveredTool = toolRegistry.getTool('tool-with-bad-format');
      expect(discoveredTool).toBeDefined();

      const registeredParams = (discoveredTool as DiscoveredTool).schema
        .parametersJsonSchema;
      expect(registeredParams).toStrictEqual({
        type: 'object',
        properties: {
          some_string: {
            type: 'string',
            format: 'uuid',
          },
        },
      });
    });

    it('defers command-discovered tools the tools.eager allowlist omits (#9827, #10075)', async () => {
      // An omitted discovered tool keeps its schema out of the eager model
      // request while staying registered and reachable via ToolSearch —
      // matching the registerLazy path built-ins go through. Dropping it
      // instead would recreate #10075's silent disappearance under a
      // different knob.
      //
      // 日本語
      // 許可リストに載っていない発見済みツールは、登録されたまま ToolSearch から到達でき、スキーマは最初のモデルリクエストに
      // 含めない。これは組み込みツールが通る registerLazy の経路と同じ扱いである。代わりに削除してしまうと、#10075 の
      // 「黙って消える」問題を別の設定項目で再現することになる。
      // 【補足】コピー先のレジストリ（copyDiscoveredToolsFrom）でも降格状態が引き継がれることまで確認している。
      useEagerAllowList({
        allow: ['covered_discovered_tool'],
        eager: ['covered_discovered_tool'],
      });

      await discoverFromCommand([
        decl('covered_discovered_tool', 'Covered by an allow rule'),
        decl('uncovered_discovered_tool', 'Not covered by any allow rule'),
      ]);

      expect(toolRegistry.getTool('covered_discovered_tool')).toBeDefined();
      expect(toolRegistry.getTool('uncovered_discovered_tool')).toBeDefined();
      // Registered, but held back from the eager request.
      // 日本語: 登録はされているが、最初のリクエストからは外されている。
      expect(toolRegistry.isPermissionDeferred('covered_discovered_tool')).toBe(
        false,
      );
      expect(
        toolRegistry.isPermissionDeferred('uncovered_discovered_tool'),
      ).toBe(true);

      const copiedRegistry = new ToolRegistry(config);
      copiedRegistry.copyDiscoveredToolsFrom(toolRegistry);
      expect(
        copiedRegistry.isPermissionDeferred('uncovered_discovered_tool'),
      ).toBe(true);
      expect(declared(copiedRegistry)).not.toContain(
        'uncovered_discovered_tool',
      );
    });

    it('removes a command-discovered tool hit by a whole-tool deny rule even under an active tools.eager allowlist (#9827)', async () => {
      // settings.md pins the sibling semantic of the discovery gate: "A
      // whole-tool deny rule (no specifier) also removes the tool from the
      // registry — for built-in tools and tools found via
      // tools.discoveryCommand". The denied tool below IS covered by an allow
      // rule, so the allowlist gate alone would have kept it registered —
      // only the deny branch of isToolEnabled can reject it, which is exactly
      // what this test pins.
      //
      // 日本語
      // settings.md は発見時の関門について対になる意味を定めている: 「ツール全体に対する deny ルール（指定子なし）は、
      // 組み込みツールと tools.discoveryCommand で見つかったツールについて、そのツールをレジストリからも削除する」。
      // 下の拒否されるツールは allow ルールにも該当するので、許可リストの関門だけなら登録されたままになるはずである。
      // それを拒否できるのは isToolEnabled の deny 分岐だけで、このテストはまさにそれを固定する。
      const both = ['allowed_discovered_tool', 'denied_discovered_tool'];
      useEagerAllowList({
        allow: both,
        deny: ['denied_discovered_tool'],
        eager: both,
      });

      await discoverFromCommand([
        decl('allowed_discovered_tool', 'Covered by an allow rule'),
        decl(
          'denied_discovered_tool',
          'Covered by an allow rule AND a whole-tool deny rule',
        ),
      ]);

      expect(toolRegistry.getTool('allowed_discovered_tool')).toBeDefined();
      expect(toolRegistry.getTool('denied_discovered_tool')).toBeUndefined();
    });

    it('permission rules never deregister a command-discovered tool (#10075)', async () => {
      // Neither an allow rule nor an ask rule decides registration any more;
      // only tools.eager decides eager-vs-deferred, and only a deny rule
      // removes anything. The tool the eager list omits proves the gate is
      // genuinely active, so the registrations below cannot be a gate-bypass
      // artefact.
      //
      // 日本語
      // allow ルールも ask ルールも、もはや登録の可否を決めない。最初から載せるか遅延にするかを決めるのは tools.eager だけで、
      // 何かを削除するのは deny ルールだけである。許可リストに載っていないツールがあることで関門が実際に有効だと証明でき、
      // 下の登録が関門のすり抜けによる偶然の結果ではないと分かる。
      useEagerAllowList({
        allow: ['allowed_discovered_tool'],
        ask: ['asked_discovered_tool'],
        eager: ['allowed_discovered_tool'],
      });

      await discoverFromCommand([
        decl('allowed_discovered_tool', 'Covered by an allow rule'),
        decl('asked_discovered_tool', 'Covered by an ask rule'),
        decl(
          'uncovered_discovered_tool',
          'Not covered by any allow or ask rule',
        ),
      ]);

      expect(toolRegistry.getTool('allowed_discovered_tool')).toBeDefined();
      expect(toolRegistry.getTool('asked_discovered_tool')).toBeDefined();
      expect(toolRegistry.getTool('uncovered_discovered_tool')).toBeDefined();
      // The ask-covered tool is not in tools.eager, so it defers like any
      // other omitted tool — "always confirm" never means "unavailable".
      //
      // 日本語
      // ask に該当するツールは tools.eager に無いので、他の載っていないツールと同様に遅延になる。
      // 「常に確認する」は「使えない」という意味ではない。
      expect(toolRegistry.isPermissionDeferred('asked_discovered_tool')).toBe(
        true,
      );
      expect(
        toolRegistry.isPermissionDeferred('uncovered_discovered_tool'),
      ).toBe(true);
    });

    /**
     * Discovers `declaration` through a spawned discovery child, then executes
     * it through a spawned tool-call child that writes `stderr` and exits with
     * `exitCode`.
     *
     * 日本語
     * 起動された発見用の子プロセスを通して `declaration` を発見し、その後、`stderr` に出力して `exitCode` で終了する
     * ツール呼び出し用の子プロセスを通して実行する。
     * 【補足】spawn は 1 回目が発見コマンド、2 回目がツール呼び出しコマンドを返すよう mockReturnValueOnce で順に設定する。
     */
    async function discoverAndExecute(
      declaration: FunctionDeclaration,
      exitCode: number,
      stderr?: string,
    ) {
      mockConfigGetToolDiscoveryCommand.mockReturnValue('my-discovery-command');
      vi.spyOn(config, 'getToolCallCommand').mockReturnValue('my-call-command');
      const mockSpawn = vi.mocked(spawn);
      // --- Discovery Mock ---
      // 日本語: --- 発見処理のモック ---
      const discoveryProcess = {
        stdout: { on: vi.fn(), removeListener: vi.fn() },
        stderr: { on: vi.fn(), removeListener: vi.fn() },
        on: vi.fn(),
      };
      mockSpawn.mockReturnValueOnce(discoveryProcess as any);
      const payload = [{ functionDeclarations: [declaration] }];
      fireOn(
        discoveryProcess.stdout.on,
        'data',
        Buffer.from(JSON.stringify(payload)),
      );
      fireOn(discoveryProcess.on, 'close', 0);

      await toolRegistry.discoverAllTools();
      const discoveredTool = toolRegistry.getTool(declaration.name!);
      expect(discoveredTool).toBeDefined();

      // --- Execution Mock ---
      // 日本語: --- 実行処理のモック ---
      const executionProcess = {
        stdout: { on: vi.fn(), removeListener: vi.fn() },
        stderr: { on: vi.fn(), removeListener: vi.fn() },
        stdin: { write: vi.fn(), end: vi.fn() },
        on: vi.fn(),
        connected: true,
        disconnect: vi.fn(),
        removeListener: vi.fn(),
      };
      mockSpawn.mockReturnValueOnce(executionProcess as any);
      if (stderr !== undefined) {
        fireOn(executionProcess.stderr.on, 'data', Buffer.from(stderr));
      }
      fireOn(executionProcess.on, 'close', exitCode);

      return (discoveredTool as DiscoveredTool)
        .build({})
        .execute(new AbortController().signal);
    }

    // 【補足】セキュリティ: 発見コマンド・ツール呼び出しコマンドの子プロセスに、Qwen 内部のデーモン用トークン
    // （QWEN_SERVER_TOKEN / QWEN_DAEMON_TOKEN）を環境変数として渡さないこと。PATH など無害な環境変数は引き継ぐ。
    // vi.stubEnv は process.env を一時的に書き換え、unstubAllEnvs で元に戻す。
    it('strips Qwen-internal daemon secrets from the discovery and tool-call child env (#6601)', async () => {
      vi.stubEnv('QWEN_SERVER_TOKEN', 'serve-secret');
      vi.stubEnv('QWEN_DAEMON_TOKEN', 'daemon-secret');
      try {
        await discoverAndExecute(decl('secret-probe', 'A tool'), 0);

        // Both the discovery command and the tool-call command are child
        // processes launched on the agent's behalf, so neither may inherit
        // the internal daemon secrets.
        //
        // 日本語
        // 発見コマンドもツール呼び出しコマンドもエージェントの代わりに起動される子プロセスなので、
        // どちらも内部デーモンの秘密情報を継承してはならない。
        const mockSpawn = vi.mocked(spawn);
        for (const call of mockSpawn.mock.calls) {
          const env = (call[2] as { env: NodeJS.ProcessEnv }).env;
          expect(env['QWEN_SERVER_TOKEN']).toBeUndefined();
          expect(env['QWEN_DAEMON_TOKEN']).toBeUndefined();
          // Benign inherited env is preserved.
          // 日本語: 無害な継承環境変数は保持される。
          expect(env['PATH']).toBeDefined();
        }
        expect(mockSpawn.mock.calls).toHaveLength(2);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    // 【補足】ツール呼び出しコマンドが非 0 で終了したら、標準エラー出力と終了コードを含むエラー結果をモデルに返す。
    it('should return a DISCOVERED_TOOL_EXECUTION_ERROR on tool failure', async () => {
      const result = await discoverAndExecute(
        decl('failing-tool', 'A tool that fails'),
        1, // Non-zero exit code （0 以外の終了コード）
        'Something went wrong',
      );

      expect(result.error?.type).toBe(
        ToolErrorType.DISCOVERED_TOOL_EXECUTION_ERROR,
      );
      expect(result.llmContent).toContain('Stderr: Something went wrong');
      expect(result.llmContent).toContain('Exit Code: 1');
    });

    // 【補足】設定に MCP サーバーがあれば、discoverAllTools が McpClientManager の MCP 発見処理を呼ぶ。
    it('should discover tools using MCP servers defined in getMcpServers', async () => {
      const discoverSpy = vi.spyOn(
        McpClientManager.prototype,
        'discoverAllMcpTools',
      );
      mockConfigGetToolDiscoveryCommand.mockReturnValue(undefined);
      vi.spyOn(config, 'getMcpServerCommand').mockReturnValue(undefined);
      vi.spyOn(config, 'getMcpServers').mockReturnValue({
        'my-mcp-server': {
          command: 'mcp-server-cmd',
          args: ['--port', '1234'],
          trust: true,
        },
      });

      await toolRegistry.discoverAllTools();

      expect(discoverSpy).toHaveBeenCalled();
    });
  });

  // 【補足】発見コマンド由来のツールの呼び出し説明（getDescription）は、引数を JSON 化した文字列になる。
  describe('DiscoveredToolInvocation', () => {
    it('should return the stringified params from getDescription', () => {
      const tool = new DiscoveredTool(config, 'test-tool', 'A test tool', {});
      const params = { param: 'testValue' };
      expect(tool.build(params).getDescription()).toBe(JSON.stringify(params));
    });
  });

  // 【補足】ensureTool（遅延ファクトリーからツールを生成して返す非同期処理）の並行実行テスト。
  // 同じツールの生成が同時に要求されても、生成中の Promise（inflight）を共有してファクトリーを 1 回しか呼ばない。
  // countingFactory はファクトリーの呼び出し回数を数え、failFirst なら 1 回目だけ失敗させる。
  describe('ensureTool concurrency', () => {
    function countingFactory(tool: MockTool, failFirst = false) {
      const counter = { calls: 0 };
      toolRegistry.registerFactory(tool.name, async () => {
        counter.calls++;
        if (failFirst && counter.calls === 1) {
          throw new Error('transient failure');
        }
        return tool;
      });
      return counter;
    }

    it('runs the factory only once when two calls are made concurrently', async () => {
      const tool = new MockTool({ name: 'concurrent-tool' });
      const counter = countingFactory(tool);

      const [result1, result2] = await Promise.all([
        toolRegistry.ensureTool('concurrent-tool'),
        toolRegistry.ensureTool('concurrent-tool'),
      ]);

      expect(counter.calls).toBe(1);
      expect(result1).toBe(tool);
      expect(result2).toBe(tool);
    });

    it('runs the factory only once when warmAll() and ensureTool() overlap', async () => {
      const counter = countingFactory(new MockTool({ name: 'overlap-tool' }));

      const warmPromise = toolRegistry.warmAll();
      const ensurePromise = toolRegistry.ensureTool('overlap-tool');
      await Promise.all([warmPromise, ensurePromise]);

      expect(counter.calls).toBe(1);
    });

    it('clears the inflight entry on failure so subsequent calls can retry', async () => {
      const tool = new MockTool({ name: 'retry-tool' });
      const counter = countingFactory(tool, true);

      await expect(toolRegistry.ensureTool('retry-tool')).rejects.toThrow(
        'transient failure',
      );

      // Factory remains in the registry after a failure — the second call retries it.
      // 日本語: 失敗後もファクトリーはレジストリに残っており、2 回目の呼び出しで再試行される。
      const result = await toolRegistry.ensureTool('retry-tool');
      expect(result).toBe(tool);
      expect(counter.calls).toBe(2);
    });
  });

  // 【補足】warmAll は登録済みファクトリーをすべて事前生成する。strict: true なら失敗を例外として伝え、
  // 既定（false）では失敗を無視する。いずれの場合も成功したツールは生成済みになる。
  describe('warmAll strict mode', () => {
    const registerBadFactory = () =>
      toolRegistry.registerFactory('bad-tool', async () => {
        throw new Error('factory error');
      });

    it('throws when a factory fails and strict is true', async () => {
      registerBadFactory();

      await expect(toolRegistry.warmAll({ strict: true })).rejects.toThrow(
        'factory error',
      );
    });

    it('does not throw when a factory fails and strict is false (default)', async () => {
      registerBadFactory();

      await expect(toolRegistry.warmAll()).resolves.toBeUndefined();
    });

    it('still loads successful tools before throwing in strict mode', async () => {
      const goodTool = new MockTool({ name: 'good-tool' });
      toolRegistry.registerFactory('good-tool', async () => goodTool);
      registerBadFactory();

      await expect(toolRegistry.warmAll({ strict: true })).rejects.toThrow(
        'factory error',
      );

      // The good tool should still have been loaded despite the failure.
      // 日本語: 失敗があっても、正常なツールは読み込まれているはず。
      expect(await toolRegistry.ensureTool('good-tool')).toBe(goodTool);
    });
  });

  // 【補足】disableMcpServer（ユーザーが MCP サーバーを無効化する操作）のテスト。処理は次の順で行う必要がある:
  //   1. 設定の除外リスト（excludedMcpServers）に追加する
  //   2. グローバルなサーバー状態一覧から削除する（UI の健康状態表示「health pill」が数えなくなる）
  //   3. 接続を切る
  // 途中で例外が出ても、状態一覧の掃除は必ず行う。afterEach でグローバル状態を消してテスト間の漏れを防ぐ。
  describe('disableMcpServer', () => {
    afterEach(() => {
      for (const name of getAllMCPServerStatuses().keys()) {
        removeMCPServerStatus(name);
      }
    });

    /**
     * `flaky-server` has a DISCONNECTED status entry and the exclusion list
     * is empty; the McpClientManager transport teardown is stubbed (to
     * reject with `disconnectError` when given) to isolate the registry.
     *
     * 日本語
     * `flaky-server` が DISCONNECTED（切断済み）の状態エントリーを持ち、除外リストは空の状態にする。
     * レジストリ単体を検証するため、McpClientManager の通信路の後始末（disconnectServer）はスタブにする
     * （`disconnectError` が指定されたらそのエラーで失敗させる）。
     */
    function flakyServer(disconnectError?: Error): void {
      updateMCPServerStatus('flaky-server', MCPServerStatus.DISCONNECTED);
      vi.spyOn(config, 'getExcludedMcpServers').mockReturnValue([]);
      const disconnect = vi.spyOn(
        McpClientManager.prototype,
        'disconnectServer',
      );
      if (disconnectError) disconnect.mockRejectedValue(disconnectError);
      else disconnect.mockResolvedValue(undefined);
    }

    const hasFlakyStatus = () => getAllMCPServerStatuses().has('flaky-server');
    const disable = () => toolRegistry.disableMcpServer('flaky-server');

    it('still removes the registry entry and updates the exclusion list when disconnect throws', async () => {
      flakyServer(new Error('boom'));
      const setExcludedSpy = vi
        .spyOn(config, 'setExcludedMcpServers')
        .mockImplementation(() => {});

      await expect(disable()).rejects.toThrow('boom');

      // Even though disconnect threw, the global status entry must be cleared
      // so the health pill stops counting the server, and the exclusion list
      // must still be updated so the server doesn't reappear on next discovery.
      //
      // 日本語
      // 切断処理が例外を投げても、グローバルな状態エントリーは消さなければならない（health pill がそのサーバーを数えなくなるように）。
      // また、次回の発見でサーバーが復活しないよう、除外リストも更新されていなければならない。
      expect(hasFlakyStatus()).toBe(false);
      expect(setExcludedSpy).toHaveBeenCalledWith(['flaky-server']);
    });

    it('still removes the registry entry when the exclusion-list update throws', async () => {
      // Defensive: if a future config implementation makes
      // setExcludedMcpServers throw, the status registry must still be
      // cleaned up — otherwise the health pill would keep a stale entry.
      //
      // 日本語
      // 防御的なテスト: 将来の config の実装で setExcludedMcpServers が例外を投げるようになっても、状態一覧の掃除は
      // 行われなければならない。さもないと health pill に古いエントリーが残り続ける。
      flakyServer();
      vi.spyOn(config, 'setExcludedMcpServers').mockImplementation(() => {
        throw new Error('config write failed');
      });

      await expect(disable()).rejects.toThrow('config write failed');

      expect(hasFlakyStatus()).toBe(false);
    });

    it('removes the server from the global status registry so the health pill stops counting it', async () => {
      // An MCP server that connected and then dropped: the global registry
      // carries a DISCONNECTED entry for it.
      // 日本語: 接続した後に切れた MCP サーバー。グローバルな一覧には DISCONNECTED のエントリーが残っている。
      flakyServer();
      expect(hasFlakyStatus()).toBe(true);
      const setExcludedSpy = vi
        .spyOn(config, 'setExcludedMcpServers')
        .mockImplementation(() => {});

      await disable();

      expect(hasFlakyStatus()).toBe(false);
      expect(setExcludedSpy).toHaveBeenCalledWith(['flaky-server']);
    });

    it('updates the exclusion list before dropping the status entry', async () => {
      // Order matters: doctorChecks classifies a server as "disabled" only
      // when it appears in the exclusion list. If the status entry is dropped
      // before the exclusion list is updated, there's a window where the
      // server is reported as a connectivity failure instead of an
      // intentional disable.
      //
      // 日本語
      // 順序が重要: doctorChecks は、除外リストに載っているときだけサーバーを「無効化済み」と分類する。
      // 除外リストの更新より先に状態エントリーを消すと、意図的な無効化ではなく接続失敗として報告される隙間が生まれる。
      flakyServer();
      const callOrder: string[] = [];
      vi.spyOn(config, 'setExcludedMcpServers').mockImplementation(() => {
        callOrder.push(`setExcludedMcpServers:hasStatus=${hasFlakyStatus()}`);
      });

      await disable();

      // When setExcludedMcpServers ran, the status entry must still be
      // present — i.e. the exclusion list is updated first.
      // 日本語: setExcludedMcpServers の実行時点では状態エントリーがまだ存在している、つまり除外リストが先に更新されている。
      expect(callOrder).toEqual(['setExcludedMcpServers:hasStatus=true']);
      expect(hasFlakyStatus()).toBe(false);
    });
  });

  // 【補足】stop()（セッション終了時の後始末）は、生成途中（inflight）だったツールも生成完了後に dispose（解放）する。
  // これが無いと、停止と同時に生成されたツールのリソース（プロセスや接続）が漏れる。
  describe('stop', () => {
    it('disposes tools that were still inflight when stop() was called', async () => {
      let resolveFactory!: (tool: MockTool) => void;
      const factoryPromise = new Promise<MockTool>((resolve) => {
        resolveFactory = resolve;
      });

      const disposeSpy = vi.fn();
      const tool = new MockTool({ name: 'inflight-tool' });
      (tool as unknown as { dispose: () => void }).dispose = disposeSpy;

      toolRegistry.registerFactory('inflight-tool', () => factoryPromise);

      // Start loading the tool but don't await — it's inflight when stop() is called.
      // 日本語: ツールの読み込みを開始するが await しない。stop() 呼び出し時点で生成中（inflight）の状態にする。
      const ensurePromise = toolRegistry.ensureTool('inflight-tool');

      // Resolve the factory after stop() has started but before it returns.
      // 日本語: stop() が始まった後、戻る前にファクトリーの Promise を解決する。
      const stopPromise = toolRegistry.stop();
      resolveFactory(tool);

      await stopPromise;
      await ensurePromise;

      expect(disposeSpy).toHaveBeenCalledOnce();
    });
  });
});
