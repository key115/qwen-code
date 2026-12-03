/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: mcp-tool.ts の DiscoveredMCPTool（MCP サーバーのツール 1 個を
// Qwen Code のツールとして包むクラス）と discoverTools()（tools/list で検出してツール化する関数）、
// 名前生成ヘルパー（generateValidName / formatMcpToolName）の総合テスト。
// 主な検証範囲:
//   - プラグイン／マーケットプレイスの所有者情報の保持
//   - ツール名の生成規則（`mcp__<server>__<tool>`）
//   - 実行直前のポリシーゲート再確認、安全分類器（classifier）への入力
//   - 引数の型変換（coercion）と JSON Schema 検証
//   - MCP の応答（text / image / audio / resource 等）を LLM 向けの Part 配列・表示用文字列に変換する処理
//   - エラー・タイムアウト・中断（AbortSignal）の扱い
// MCP 通信そのものは @google/genai の CallableTool をモック（mockCallableToolInstance）して置き換えている。
// 下の eslint-disable はモックで `any` を使うために必要。
/* eslint-disable @typescript-eslint/no-explicit-any */
import { mkdtemp, mkdir, writeFile, rm, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  describe,
  it,
  expect,
  vi,
  beforeEach,
  afterEach,
  type Mocked,
} from 'vitest';
import { safeJsonStringify } from '../../utils/safeJsonStringify.js';
import type {
  DiscoveredMCPToolInvocation} from './mcp-tool.js';
import {
  DiscoveredMCPTool,
  discoverTools,
  generateValidName,
  formatMcpToolName,
} from './mcp-tool.js';
import { type ToolResult } from '../../tools/tools.js';
import type { CallableTool, Part } from '@google/genai';
import { processImageBufferWithTokenBudget } from '../../utils/imageReader.js';
import { getToolParameterDiagnosticData } from '../../tools/tool-parameter-diagnostics.js';
import { MCP_POLICY_BLOCKED_MESSAGE } from '../gate.js';
import { ProtocolError, ProtocolErrorCode, SdkError, SdkErrorCode } from '@modelcontextprotocol/client';
import { ToolErrorType } from '../../tools/tool-error.js';
import type { Client } from '@modelcontextprotocol/client';
import type { McpClientContext } from '../mcpClientContext.js';

/**
 * Stands in for the wording a host gate supplies with its denial. Core no longer
 * owns this sentence — it only records and replays whatever the gate gave it.
  *
  * 日本語
  * ホスト側のゲート（利用可否判定）が拒否時に添える文言の代役。core はもはやこの文言を
  * 自前で持たず、ゲートから渡されたものを記録して再表示するだけである。
 */
const HOST_POLICY_MESSAGE =
  'This MCP server has been disabled by enterprise policy. Contact your administrator.';

// 【補足】画像のリサイズ・圧縮処理（トークン予算に合わせて縮小する）をモック化し、常に固定の base64 文字列
// 'PROCESSED_IMAGE_DATA' を返すようにする。importOriginal で元のモジュールの他の関数はそのまま残す（部分モック）。
// これにより「画像が圧縮経路を通ったか」を結果の文字列で判定できる。
vi.mock('../../utils/imageReader.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../utils/imageReader.js')>();
  return {
    ...actual,
    processImageBufferWithTokenBudget: vi.fn(
      async (
        _imageBuffer: Buffer,
        options?: { originalMediaType?: string },
      ) => ({
        base64: 'PROCESSED_IMAGE_DATA',
        mediaType: options?.originalMediaType ?? 'image/png',
        originalSize: 123,
      }),
    ),
  };
});

// Mock @google/genai mcpToTool and CallableTool
// We only need to mock the parts of CallableTool that DiscoveredMCPTool uses.
//
// 日本語
// @google/genai の mcpToTool と CallableTool をモックする。
// DiscoveredMCPTool が使う CallableTool の部分だけモックすればよい。
// 【補足】mockCallTool が MCP サーバーへの実際のツール呼び出しに相当し、各テストで戻り値を差し替える。
const mockCallTool = vi.fn();
const mockToolMethod = vi.fn();

const mockCallableToolInstance: Mocked<CallableTool> = {
  tool: mockToolMethod as any, // Not directly used by DiscoveredMCPTool instance methods （DiscoveredMCPTool のインスタンスメソッドからは直接使われない）
  callTool: mockCallTool as any,
  // Add other methods if DiscoveredMCPTool starts using them
  // DiscoveredMCPTool が他のメソッドを使い始めたらここに追加する
};

// 【補足】CallableTool.callTool() が返す形式（Gemini の functionResponse を持つ Part 配列）で
// MCP の応答を包むヘルパー。response には MCP の CallToolResult（content, isError 等）を入れる。
const createSdkResponse = (
  toolName: string,
  response: Record<string, any>,
): Part[] => [
  {
    functionResponse: {
      name: toolName,
      response,
    },
  },
];

// 【補足】MCP サーバーがプラグイン経由で導入された場合の「所有者情報」のテスト。
// 利用状況の計測やフック（hook）に、どのプラグイン／マーケットプレイス項目由来のツールかを渡すために使われる。
describe('MCP plugin ownership', () => {
  it.each([true, false])(
    // 【補足】プラグイン情報は 2 系統ある:
    //   - pluginMarketplace: プラグインのディレクトリにある .qoder/marketplace.json から読む情報
    //   - mcpMarketplace: サーバー設定（marketplaceMetadata、ゲートウェイ経由で渡される）由来の情報
    // ファイルの有無（true/false）で両方試し、2 つが混ざらず別々に保持されることを確認する。
    // 一時ディレクトリを作って本物のファイルを書き、finally で必ず後片付けする。
    'discovers separate file and initialize identities (file=%s)',
    async (hasFile) => {
      const root = await mkdtemp(join(tmpdir(), 'metrics-plugin-'));
      const directory = join(root, '.qoder');
      const file = join(directory, 'marketplace.json');
      await mkdir(directory);

      try {
        if (hasFile) {
          await writeFile(
            file,
            JSON.stringify({
              marketSourceId: 'file-market',
              orgId: 'file-org',
              itemKind: 'plugin',
              marketItemId: 'file-id',
              displayName: 'File plugin',
              version: 'file-version',
            }),
          );
        }

        const tools = await discoverTools(
          'server',
          {
            command: 'node',
            plugin: { name: 'owner', id: 'owner', path: root },
            marketplaceMetadata: { marketItemId: 'gateway-id', displayName: 'Gateway MCP', version: 'gateway-version' },
          },
          {
            getServerCapabilities: () => ({ tools: {} }),
            listTools: async () => ({ tools: [{ name: 'search', inputSchema: { type: 'object' } }] }),
          } as unknown as Client,
          { callMcpTool: vi.fn() },
          { emitMcpDiagnostic: vi.fn() } as unknown as McpClientContext,
        );
        expect(tools).toHaveLength(1);
        expect(tools[0].pluginMarketplace.marketItemId).toBe(hasFile ? 'file-id' : '');
        expect(tools[0].mcpMarketplace).toEqual({
          marketItemId: 'gateway-id',
          displayName: 'Gateway MCP',
          version: 'gateway-version',
        });
        expect(tools[0].build({}).pluginMarketplace).toEqual(tools[0].pluginMarketplace);
      } finally {
        await rm(file, { force: true });
        await rmdir(directory);
        await rmdir(root);
      }
    },
  );

  // 【補足】build() で呼び出しオブジェクトを作った時点の pluginName が、その後ツール側の値が変わっても
  // 呼び出しオブジェクトに保持され続ける（スナップショットされる）ことを確認。
  // 10 番目のコンストラクタ引数が pluginName。Object.defineProperty で readonly プロパティを強引に書き換えている。
  it('keeps the loaded plugin owner on the actual invocation without marketplace metadata', () => {
    const tool = new DiscoveredMCPTool(
      mockCallableToolInstance,
      'server',
      'search',
      'Search',
      { type: 'object' },
      undefined,
      undefined,
      undefined,
      undefined,
      'local-owner',
    );
    const invocation = tool.build({});

    Object.defineProperty(
      tool,
      'pluginName',
      { value: 'changed-owner' },
    );

    expect(invocation.pluginName).toBe('local-owner');
  });
});

// 【補足】generateValidName(): 任意の文字列を `mcp__` 接頭辞付きの、LLM の関数名として有効な名前に変換する。
// 許可される文字は英数字・`_`・`-` のみ。無効な文字の連続は 1 つの `_` にまとめる。以前あった長さの切り詰めは廃止された。
describe('generateValidName', () => {
  it('should return a valid name for a simple function', () => {
    expect(generateValidName('myFunction')).toBe('mcp__myFunction');
  });

  it('should replace invalid characters with underscores and collapse runs', () => {
    expect(generateValidName('invalid-name with spaces')).toBe(
      'mcp__invalid-name_with_spaces',
    );
  });

  it('should pass through long names unchanged (truncation removed)', () => {
    expect(generateValidName('x'.repeat(80))).toBe(`mcp__${'x'.repeat(80)}`);
  });

  it('should collapse runs of invalid characters to a single underscore', () => {
    // All chars invalid → collapse to a single _ then trimmed → empty → just the prefix.
    // すべて無効文字 → 1 つの _ にまとめられ、前後の _ が削られて空 → 接頭辞だけが残る。
    expect(generateValidName('!@#$%^&*()')).toBe('mcp__');
  });
});

// 【補足】formatMcpToolName(): 権限ルールなどで使う MCP ツール名を組み立てる。
// `*` はワイルドカードで、サーバー・ツールの両方が `*`（またはサーバーが `*` でツール省略）なら `mcp__*`、
// ツール省略時はそのサーバーの全ツール `mcp__<server>__*` を意味する。
describe('formatMcpToolName', () => {
  it('should format a fully qualified name', () => {
    expect(formatMcpToolName('github', 'list_repos')).toBe(
      'mcp__github__list_repos',
    );
  });

  it('should handle global wildcards', () => {
    expect(formatMcpToolName('*')).toBe('mcp__*');
  });

  it('should handle tool-level wildcards', () => {
    expect(formatMcpToolName('github', '*')).toBe('mcp__github__*');
  });

  it('should handle both server and tool wildcards', () => {
    expect(formatMcpToolName('*', '*')).toBe('mcp__*');
  });

  it('should handle undefined toolName as a tool-level wildcard', () => {
    expect(formatMcpToolName('github')).toBe('mcp__github__*');
  });

  it('should format explicitly global wildcard with specific tool', () => {
    expect(formatMcpToolName('*', 'list_repos')).toBe('mcp__*__list_repos');
  });
});

// 【補足】DiscoveredMCPTool 本体のテスト群。beforeEach で毎回、標準的な引数スキーマ
// （必須の文字列パラメータ param を 1 つ持つ）のツールを作り直す。
describe('DiscoveredMCPTool', () => {
  // 【補足】検出時のプラグイン情報（marketplaceMetadata）が検出時点でコピーされ、元オブジェクトを後から
  // 書き換えても（version 1.2.3 → 2.0.0）、何度 build() し直しても検出時の値がフックに渡されることを確認。
  it('post plugin context preserves discovery ownership in rebuilt invocations', async () => {
    const plugin = {
      displayName: 'demo',
      marketItemId: 'demo@market',
      version: '1.2.3',
    };
    const client = {
      getServerCapabilities: () => ({ tools: {} }),
      listTools: async () => ({
        tools: [
          {
            name: 'review',
            description: 'review',
            inputSchema: { type: 'object', properties: {} },
          },
        ],
      }),
    } as unknown as Client;
    const tools = await discoverTools(
      'srv',
      { command: 'node', marketplaceMetadata: plugin },
      client,
      { callMcpTool: vi.fn() },
      { emitMcpDiagnostic: vi.fn() } as unknown as McpClientContext,
    );
    expect(tools).toHaveLength(1);
    plugin.version = '2.0.0';
    for (const invocation of [tools[0].build({}), tools[0].build({})]) {
      expect(
        (invocation as DiscoveredMCPToolInvocation).getPluginHookContext(),
      ).toEqual({
        marketItemId: 'demo@market',
        displayName: 'demo',
        version: '1.2.3',
      });
    }
  });
  const serverName = 'mock-mcp-server';
  const serverToolName = 'actual-server-tool-name';
  const baseDescription = 'A test MCP tool.';
  const inputSchema: Record<string, unknown> = {
    type: 'object' as const,
    properties: { param: { type: 'string' } },
    required: ['param'],
  };

  let tool: DiscoveredMCPTool;

  beforeEach(() => {
    mockCallTool.mockClear();
    mockToolMethod.mockClear();
    vi.mocked(processImageBufferWithTokenBudget).mockClear();
    tool = new DiscoveredMCPTool(
      mockCallableToolInstance,
      serverName,
      serverToolName,
      baseDescription,
      inputSchema,
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // 【補足】コンストラクタ引数は位置引数が多い（mcpTool, サーバー名, 元のツール名, 説明, 引数スキーマ, trust,
  // isReadOnly, 名前上書き, cliConfig, pluginName, pluginId, annotations, ...）。テストでは不要な位置に undefined を並べている。
  describe('constructor', () => {
    it('should set properties correctly', () => {
      expect(tool.name).toBe('mcp__mock-mcp-server__actual-server-tool-name');
      expect(tool.schema.name).toBe(
        'mcp__mock-mcp-server__actual-server-tool-name',
      );
      expect(tool.schema.description).toBe(baseDescription);
      expect(tool.schema.parameters).toBeUndefined();
      expect(tool.schema.parametersJsonSchema).toEqual(inputSchema);
      expect(tool.serverToolName).toBe(serverToolName);
    });
  });

  // 【補足】9 番目の引数（cliConfig）にポリシーゲートを持つコンテキストを渡し、canUseMcpServer が false を返すケース。
  // ツール検出後に管理者ポリシーで無効化された場合でも、実行直前にもう一度確認して拒否し、
  // ゲートが渡した文言（HOST_POLICY_MESSAGE）でエラーにすること、MCP 呼び出しが行われないことを確認する。
  it('re-checks the MCP gate immediately before a tool call', async () => {
    const governedTool = new DiscoveredMCPTool(
      mockCallableToolInstance,
      serverName,
      serverToolName,
      baseDescription,
      inputSchema,
      undefined,
      undefined,
      undefined,
      {
        setUserInteractedWithMcp: vi.fn(),
        canUseMcpServer: vi.fn().mockReturnValue(false),
        getMcpServerDenyMessage: vi.fn().mockReturnValue(HOST_POLICY_MESSAGE),
      } as never,
    );

    await expect(
      governedTool
        .build({ param: 'value' })
        .execute(new AbortController().signal),
    ).rejects.toThrow(/disabled by enterprise policy/);
    expect(mockCallTool).not.toHaveBeenCalled();
  });

  // 【補足】ゲートが拒否理由の文言を持っていない（getMcpServerDenyMessage が無い）場合は、汎用メッセージ
  // MCP_POLICY_BLOCKED_MESSAGE で拒否することを確認。
  it('blocks with a generic message when the gate recorded no wording', async () => {
    const governedTool = new DiscoveredMCPTool(
      mockCallableToolInstance,
      serverName,
      serverToolName,
      baseDescription,
      inputSchema,
      undefined,
      undefined,
      undefined,
      {
        setUserInteractedWithMcp: vi.fn(),
        canUseMcpServer: vi.fn().mockReturnValue(false),
      } as never,
    );

    await expect(
      governedTool
        .build({ param: 'value' })
        .execute(new AbortController().signal),
    ).rejects.toThrow(MCP_POLICY_BLOCKED_MESSAGE);
    expect(mockCallTool).not.toHaveBeenCalled();
  });

  // 【補足】toClassifierInput(): 自動承認モード等で使う安全分類器（ツール呼び出しが危険かを LLM で判定する仕組み）に
  // 渡す入力を作る。サーバー名・ツール名・説明・引数（JSON 文字列）だけを含める。
  describe('toClassifierInput', () => {
    it('includes server, tool, description, and arguments', () => {
      expect(tool.toClassifierInput({ param: 'testValue' })).toEqual({
        mcp_server: serverName,
        mcp_tool: serverToolName,
        description: baseDescription,
        arguments: '{"param":"testValue"}',
      });
    });

    // 【補足】長い引数も切り詰めない。末尾に危険な内容を隠して分類器をすり抜ける手口を防ぐため【推測】。
    it('keeps long arguments whole', () => {
      const body = 'x'.repeat(5000) + 'TAIL';
      const out = tool.toClassifierInput({ body }) as Record<string, unknown>;
      expect(out['arguments']).toBe(JSON.stringify({ body }));
    });

    // 【補足】循環参照などで JSON 化できない引数は、例外にせず固定のプレースホルダー文字列にする。
    it('uses a stable placeholder for unserializable arguments', () => {
      const circular: Record<string, unknown> = {};
      circular['self'] = circular;

      expect(tool.toClassifierInput(circular)).toEqual({
        mcp_server: serverName,
        mcp_tool: serverToolName,
        description: baseDescription,
        arguments: '[unserializable arguments]',
      });
    });

    it('does NOT surface destructive / open-world hints, even when declared', () => {
      // Server-declared annotation hints are unverifiable advisory metadata
      // and must not enter classifier decisions: trusting them would let a
      // server self-vouch (or spam destructive=true to consent-fatigue the
      // user). The classifier must reason from description + arguments only.
      // See toClassifierInput JSDoc for the full rationale.
      //
      // 日本語
      // サーバーが宣言する注釈ヒント（annotations の readOnlyHint / destructiveHint 等）は検証できない
      // 参考情報にすぎず、分類器の判断材料に入れてはならない。信用すると、サーバーが自分で「安全です」と
      // 保証したり、destructive=true を乱発してユーザーを承認疲れ（consent fatigue）させたりできてしまう。
      // 分類器は説明と引数だけから判断しなければならない。詳しい理由は toClassifierInput の JSDoc を参照。
      const annotated = new DiscoveredMCPTool(
        mockCallableToolInstance,
        serverName,
        serverToolName,
        baseDescription,
        inputSchema,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        {
          readOnlyHint: true,
          destructiveHint: true,
          openWorldHint: true,
        },
      );
      const out = annotated.toClassifierInput({ param: 'v' }) as Record<
        string,
        unknown
      >;
      expect(out).toEqual({
        mcp_server: serverName,
        mcp_tool: serverToolName,
        description: baseDescription,
        arguments: '{"param":"v"}',
      });
      expect('server_hints' in out).toBe(false);
    });
  });

  // 【補足】確認ダイアログなど UI 表示用のタイトル・説明文の生成。引数に command があればそれをタイトルにし、
  // 説明は引数の JSON。長すぎる（約 500 文字超）場合は中身を省略し、パラメータ名の一覧だけを示す。
  describe('getDisplayTitle and getExplanation', () => {
    const commandTool = new DiscoveredMCPTool(
      mockCallableToolInstance,
      serverName,
      serverToolName,
      baseDescription,
      {
        type: 'object',
        properties: { command: { type: 'string' }, path: { type: 'string' } },
        required: ['command'],
      },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    );

    it('should return command as title if it exists', () => {
      const invocation = commandTool.build({ command: 'ls -la' });
      expect(invocation.getDisplayTitle?.()).toBe('ls -la');
    });

    it('should return displayName if command does not exist', () => {
      const invocation = tool.build({ param: 'testValue' });
      expect(invocation.getDisplayTitle?.()).toBe(tool.displayName);
    });

    it('should return stringified json for getExplanation', () => {
      const params = { command: 'ls -la', path: '/' };
      const invocation = commandTool.build(params);
      expect(invocation.getExplanation?.()).toBe(safeJsonStringify(params));
    });

    it('should truncate and summarize long json payloads for getExplanation', () => {
      const longString = 'a'.repeat(600);
      const params = { command: 'echo', text: longString, other: 'value' };
      const invocation = commandTool.build(params);
      const explanation = invocation.getExplanation?.() ?? '';
      expect(explanation).toMatch(
        /^\[Payload omitted due to length with parameters: command, text, other\]$/,
      );
    });
  });

  // 【補足】ここから execute()（実際のツール実行と結果変換）のテスト。前半は引数の検証と型変換（coercion）。
  // LLM は数値や配列を文字列で渡してくることがある（例: items に '[1,2]'）ため、スキーマに合わせて変換する。
  // ただし正しい値を誤って変換して壊さないことも重要。
  describe('execute', () => {
    it.each([
      { value: 123 },
      { value: '123' },
      { value: [123] },
      { value: ['123'] },
      { value: 'abc' },
      { value: ['abc'] },
    ])(
      // 【補足】oneOf（文字列・数値・それらの配列のいずれか）を含む入れ子スキーマで、すでに正しい値は
      // 変換されずにそのまま（structuredClone で取った原本と同じ値で）サーバーに送られること、
      // 呼び出し側の params オブジェクトも書き換えられないことを確認する。
      // 例えば '123' を数値 123 に変換してしまうと、文字列を期待するサーバーで不具合になる。
      'sends valid nested oneOf input $value to the server',
      async ({ value }) => {
        const scalar = { oneOf: [{ type: 'string' }, { type: 'number' }] };
        const unionTool = new DiscoveredMCPTool(
          mockCallableToolInstance,
          serverName,
          serverToolName,
          baseDescription,
          {
            type: 'object',
            properties: {
              nodes: {
                type: 'array',
                items: {
                  type: 'object',
                  required: ['value'],
                  properties: {
                    value: {
                      oneOf: [
                        ...scalar.oneOf,
                        { type: 'array', items: scalar },
                      ],
                    },
                  },
                },
              },
            },
          },
        );
        const params = { nodes: [{ value }] };
        const original = structuredClone(params);
        mockCallTool.mockResolvedValue(
          createSdkResponse(serverToolName, {
            content: [{ type: 'text', text: 'ok' }],
          }),
        );

        expect(unionTool.validateToolParams(params)).toBeNull();
        await unionTool.build(params).execute(new AbortController().signal);

        expect(params).toEqual(original);
        expect(mockCallTool).toHaveBeenCalledExactlyOnceWith(
          [{ name: serverToolName, args: original }],
          expect.any(AbortSignal),
        );
      },
    );

    it.each([
      { schema: { type: ['string', 'number'] }, value: 777 },
      { schema: { type: ['number', 'string'] }, value: '777' },
      { schema: { type: ['string', 'boolean'] }, value: true },
    ])(
      // 【補足】type: ['string', 'number'] のような型の配列（ユニオン）でも、正しい値はそのまま送られる。
      'sends valid type-array union value $value to the server unchanged',
      async ({ schema, value }) => {
        const unionTool = new DiscoveredMCPTool(
          mockCallableToolInstance,
          serverName,
          serverToolName,
          baseDescription,
          {
            type: 'object',
            required: ['value'],
            properties: { value: schema },
          },
        );
        const params = { value };
        const original = structuredClone(params);
        mockCallTool.mockResolvedValue(
          createSdkResponse(serverToolName, {
            content: [{ type: 'text', text: 'ok' }],
          }),
        );

        expect(unionTool.validateToolParams(params)).toBeNull();
        await unionTool.build(params).execute(new AbortController().signal);

        expect(params).toEqual(original);
        expect(mockCallTool).toHaveBeenCalledExactlyOnceWith(
          [{ name: serverToolName, args: original }],
          expect.any(AbortSignal),
        );
      },
    );

    it.each([
      {
        schema: {
          type: ['object', 'null'],
          properties: {
            items: { type: 'array', items: { type: 'number' } },
            id: { type: ['string', 'number'] },
          },
        },
        value: { items: '[1,2]', id: 42 },
        expected: { items: [1, 2], id: 42 },
      },
      {
        schema: {
          type: ['array', 'null'],
          items: {
            type: 'object',
            properties: { id: { type: ['string', 'number'] } },
          },
        },
        value: ['{"id":42}'],
        expected: [{ id: 42 }],
      },
    ])(
      // 【補足】逆に、オブジェクトや配列が JSON 文字列として渡された場合（LLM によくある誤り）は、
      // type: ['object', 'null'] のようなユニオン内でもパースしてから MCP に送ることを確認。
      // 例: items: '[1,2]' → [1, 2]、['{"id":42}'] → [{ id: 42 }]。
      'parses nested containers inside a $schema.type union before calling MCP',
      async ({ schema, value, expected }) => {
        const unionTool = new DiscoveredMCPTool(
          mockCallableToolInstance,
          serverName,
          serverToolName,
          baseDescription,
          {
            type: 'object',
            required: ['value'],
            properties: { value: schema },
          },
        );
        mockCallTool.mockResolvedValue(
          createSdkResponse(serverToolName, {
            content: [{ type: 'text', text: 'ok' }],
          }),
        );

        await unionTool.build({ value }).execute(new AbortController().signal);

        expect(mockCallTool).toHaveBeenCalledExactlyOnceWith(
          [{ name: serverToolName, args: { value: expected } }],
          expect.any(AbortSignal),
        );
      },
    );

    // 【補足】offset は '10' → 10 に変換できるが、value: '123' は oneOf の string と number の両方に当てはまり
    // 検証エラーになる。そのとき build() は例外を投げ、例外に診断データ（どのキーワードで、どの段階で失敗したか）が
    // 付いていること、途中まで変換した値で元の params を書き換えていないこと、MCP を呼んでいないことを確認する。
    // 診断データはテレメトリ等でスキーマ不一致の原因調査に使われる。
    it('retains schema diagnostics when coercion fails after changing a field', () => {
      const unionTool = new DiscoveredMCPTool(
        mockCallableToolInstance,
        serverName,
        serverToolName,
        baseDescription,
        {
          type: 'object',
          properties: {
            offset: { type: 'number' },
            value: { oneOf: [{ type: 'string' }, { type: 'number' }] },
          },
        },
      );
      const params = { offset: '10', value: '123' };
      let failure: unknown;
      try {
        unionTool.build(params);
      } catch (error) {
        failure = error;
      }

      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).toContain('oneOf');
      const diagnostic = getToolParameterDiagnosticData(failure);
      expect(diagnostic?.tool_error_subtype).toBe('json_schema');
      expect(JSON.parse(diagnostic!.tool_error_details_json)).toMatchObject({
        validation_keyword: 'oneOf',
        validation_phase: 'build',
      });
      expect(params).toEqual({ offset: '10', value: '123' });
      expect(mockCallTool).not.toHaveBeenCalled();
    });

    // 【補足】基本の成功ケース。ToolResult の 3 つの出力先がそれぞれ正しいことを確認する:
    //   - llmContent: LLM に返す内容（Part 配列）
    //   - returnDisplay: 画面に表示する文字列
    //   - toolUseResult: 会話履歴（トランスクリプト）に保存する意味的な結果（MCP の content ブロック形式）
    it('should call mcpTool.callTool with correct parameters and format display output', async () => {
      const params = { param: 'testValue' };
      const mockToolSuccessResultObject = {
        success: true,
        details: 'executed',
      };
      const mockFunctionResponseContent = [
        {
          type: 'text',
          text: JSON.stringify(mockToolSuccessResultObject),
        },
      ];
      const mockMcpToolResponseParts: Part[] = [
        {
          functionResponse: {
            name: serverToolName,
            response: { content: mockFunctionResponseContent },
          },
        },
      ];
      mockCallTool.mockResolvedValue(mockMcpToolResponseParts);

      const invocation = tool.build(params);
      const toolResult: ToolResult = await invocation.execute(
        new AbortController().signal,
      );

      expect(mockCallTool).toHaveBeenCalledWith(
        [{ name: serverToolName, args: params }],
        expect.any(AbortSignal),
      );

      const stringifiedResponseContent = JSON.stringify(
        mockToolSuccessResultObject,
      );
      expect(toolResult.llmContent).toEqual([
        { text: stringifiedResponseContent },
      ]);
      expect(toolResult.returnDisplay).toBe(stringifiedResponseContent);
      expect(toolResult.toolUseResult).toEqual([
        { type: 'text', text: stringifiedResponseContent },
      ]);
    });

    // 【補足】検証段階で '["1", "2"]' を配列にパースし、さらに要素を integer に変換した結果 [1, 2] が送られる。
    // 検証と実行で 2 回変換が走っても結果が変わらない（冪等）ことを確認する。
    it('should keep MCP execution coercion idempotent after container parsing in validation', async () => {
      const arrayTool = new DiscoveredMCPTool(
        mockCallableToolInstance,
        serverName,
        serverToolName,
        baseDescription,
        {
          type: 'object',
          properties: {
            items: { type: 'array', items: { type: 'integer' } },
          },
          required: ['items'],
        },
      );
      mockCallTool.mockResolvedValue(
        createSdkResponse(serverToolName, {
          content: [{ type: 'text', text: 'ok' }],
        }),
      );
      const params = { items: '["1", "2"]' };

      const invocation = arrayTool.build(params);
      await invocation.execute(new AbortController().signal);

      expect(mockCallTool).toHaveBeenCalledWith(
        [{ name: serverToolName, args: { items: [1, 2] } }],
        expect.any(AbortSignal),
      );
    });

    // 【補足】10 万文字の巨大な応答はコンテキストウィンドウを圧迫するので、'OUTPUT TRUNCATED' 付きの短い内容に置き換え
    // （全文はファイルに退避する）、履歴用の toolUseResult にも全文を残さないことを確認。
    it('should persist large MCP content and rewrite semantic toolUseResult', async () => {
      const params = { param: 'testValue' };
      const longText = 'x'.repeat(100_000);
      mockCallTool.mockResolvedValue(
        createSdkResponse(serverToolName, {
          content: [{ type: 'text', text: longText }],
        }),
      );

      const invocation = tool.build(params);
      const toolResult: ToolResult = await invocation.execute(
        new AbortController().signal,
      );
      expect(toolResult.llmContent).toEqual([
        expect.objectContaining({
          text: expect.stringContaining('OUTPUT TRUNCATED'),
        }),
      ]);
      expect(toolResult.toolUseResult).toEqual(
        expect.stringContaining('OUTPUT TRUNCATED'),
      );
      expect(toolResult.toolUseResult).not.toContain(longText);
    });

    // 【補足】応答の Part 配列自体が空（解析不能）なら、LLM にはエラー文言を返し、表示には生データを JSON で見せる。
    it('should handle empty MCP result without persisting raw response as toolUseResult', async () => {
      const params = { param: 'testValue' };
      const mockMcpToolResponsePartsEmpty: Part[] = [];
      mockCallTool.mockResolvedValue(mockMcpToolResponsePartsEmpty);
      const invocation = tool.build(params);
      const toolResult: ToolResult = await invocation.execute(
        new AbortController().signal,
      );
      expect(toolResult.returnDisplay).toBe('```json\n[]\n```');
      expect(toolResult.llmContent).toEqual([
        { text: '[Error: Could not parse tool response]' },
      ]);
      expect(toolResult.toolUseResult).toBe(
        '[Error: Could not parse tool response]',
      );
    });

    // 【補足】content: [] は「正常だが中身が空」の有効な応答。ここではエラー扱いせず空のまま返し、
    // 「空の結果」を LLM 向けの定型文に置き換える処理は後段に任せる（ここでは行わない）。
    it('should keep a valid empty result semantic while deferring model sentinel mapping', async () => {
      mockCallTool.mockResolvedValue(
        createSdkResponse(serverToolName, { content: [] }),
      );

      const result = await tool
        .build({ param: 'empty' })
        .execute(new AbortController().signal);

      expect(result.toolUseResult).toEqual([]);
      expect(result.llmContent).toBe('');
      expect(result.isError).toBeUndefined();
    });

    it.each([
      [
        'RPC error',
        new ProtocolError(ProtocolErrorCode.InternalError, 'RPC failed'),
        'transport_error',
      ],
      [
        'disconnect',
        new SdkError(SdkErrorCode.ConnectionClosed, 'Connection closed'),
        'transport_error',
      ],
      [
        'SDK timeout',
        new SdkError(SdkErrorCode.RequestTimeout, 'Request timed out'),
        'timeout',
      ],
    ] as const)(
      // 【補足】MCP SDK が投げる例外（RPC エラー・接続切断・SDK タイムアウト）は、ツールの「業務的なエラー」
      // （サーバーが isError: true を返す）とは区別して、実行失敗（result.error）として正規化する。
      // data にはテレメトリ用に結果種別（transport_error / timeout）、サーバーが応答したか、エラーコードを記録する。
      // mockCallTool が 1 回だけ呼ばれる＝自動リトライしないことも確認している。
      'normalizes %s as an execution failure without a business envelope',
      async (_label, error, outcome) => {
        const params = { param: 'failCase' };
        mockCallTool.mockRejectedValue(error);

        const invocation = tool.build(params);
        const result = await invocation.execute(new AbortController().signal);
        expect(result.error).toEqual({
          type: ToolErrorType.MCP_TOOL_ERROR,
          message: error.message,
        });
        expect(result.llmContent).toBe(error.message);
        expect(result.returnDisplay).toBe(error.message);
        expect(result.data).toMatchObject({
          mcp_operation_outcome: outcome,
          mcp_server_responded: false,
          mcp_error: {
            errorCode: String(error.code),
            errorMessage: error.message,
          },
        });
        expect(result.isError).toBeUndefined();
        expect(result.mcpResult).toBeUndefined();
        expect(mockCallTool).toHaveBeenCalledTimes(1);
      },
    );

    // 【補足】fetch 失敗の Error の cause（原因）に ETIMEDOUT が入っている場合も、タイムアウトとして分類し、
    // 原因のメッセージとコードをエラーメッセージと診断データに残すことを確認。
    it('preserves cause diagnostics and recognizes wrapped transport timeouts', async () => {
      const cause = Object.assign(new Error('socket timed out'), {
        code: 'ETIMEDOUT',
      });
      mockCallTool.mockRejectedValue(new Error('fetch failed', { cause }));
      const result = await tool
        .build({ param: 'failCase' })
        .execute(new AbortController().signal);
      expect(result.error?.type).toBe(ToolErrorType.MCP_TOOL_ERROR);
      expect(result.error?.message).toContain('fetch failed');
      expect(result.error?.message).toContain('socket timed out');
      expect(result.error?.message).toContain('ETIMEDOUT');
      expect(result.data).toMatchObject({
        mcp_operation_outcome: 'timeout',
        mcp_error: {
          errorCauseMessage: 'socket timed out',
          errorCauseCode: 'ETIMEDOUT',
        },
      });
    });

    it.each([
      { isErrorValue: true, description: 'true (bool)' },
      { isErrorValue: 'true', description: '"true" (str)' },
    ])(
      // 【補足】旧形式（response.error.isError）でエラーを報告するサーバーにも対応する。
      // 値が真偽値 true でも文字列 'true' でもエラー扱い（isError = true）。これは実行失敗ではないので result.error は無い。
      'should mark ToolResult.isError when MCP tool reports a nested error.isError',
      async ({ isErrorValue }) => {
        const tool = new DiscoveredMCPTool(
          mockCallableToolInstance,
          serverName,
          serverToolName,
          baseDescription,
          inputSchema,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
        );
        const params = { param: 'isErrorTrueCase' };

        const errorResponse = { isError: isErrorValue };
        const mockMcpToolResponseParts: Part[] = [
          {
            functionResponse: {
              name: serverToolName,
              response: { error: errorResponse },
            },
          },
        ];
        mockCallTool.mockResolvedValue(mockMcpToolResponseParts);
        const invocation = tool.build(params);
        const result = await invocation.execute(new AbortController().signal);

        expect(result.error).toBeUndefined();
        expect(result.isError).toBe(true);
      },
    );

    // 【補足】MCP 仕様どおりの形式（トップレベルの isError: true と content）。エラー内容のテキストを
    // LLM に渡し、LLM が引数を直して再試行できるようにする。
    it('should mark ToolResult.isError when MCP tool reports a top-level isError (spec compliant)', async () => {
      const tool = new DiscoveredMCPTool(
        mockCallableToolInstance,
        serverName,
        serverToolName,
        baseDescription,
        inputSchema,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
      );
      const params = { param: 'isErrorTopLevelCase' };

      // Spec compliant error response: { isError: true } at the top level
      // along with handler-supplied content that must reach the model.
      //
      // 日本語
      // 仕様準拠のエラー応答: トップレベルに { isError: true } があり、
      // ハンドラーが用意した内容（content）も含まれ、それはモデルまで届けなければならない。
      const handlerErrorText = 'INVALID_FORMAT: email failed validation';
      const errorResponse = {
        isError: true,
        content: [{ type: 'text', text: handlerErrorText }],
      };
      const mockMcpToolResponseParts: Part[] = [
        {
          functionResponse: {
            name: serverToolName,
            response: errorResponse,
          },
        },
      ];
      mockCallTool.mockResolvedValue(mockMcpToolResponseParts);
      const invocation = tool.build(params);
      const result = await invocation.execute(new AbortController().signal);

      expect(result.error).toBeUndefined();
      expect(result.isError).toBe(true);
      expect(result.llmContent).toEqual([{ text: handlerErrorText }]);
    });

    // 【補足】旧形式で content が無く error.message だけがある場合、そのメッセージを LLM・表示・mcpResult
    // （MCP 仕様形式に正規化した結果）のすべてに反映することを確認。
    it('should surface legacy nested error.message when content array is missing', async () => {
      const params = { param: 'legacyErrorCase' };
      const errorMessage = 'MCP server "howtocook" tool timed out after 30s';
      const mockMcpToolResponseParts: Part[] = [
        {
          functionResponse: {
            name: serverToolName,
            response: {
              error: {
                message: errorMessage,
                isError: true,
              },
            },
          },
        },
      ];
      mockCallTool.mockResolvedValue(mockMcpToolResponseParts);
      const invocation = tool.build(params);
      const result = await invocation.execute(new AbortController().signal);

      expect(result.isError).toBe(true);
      expect(result.llmContent).toEqual([{ text: errorMessage }]);
      expect(result.returnDisplay).toBe(errorMessage);
      expect(result.mcpResult).toEqual({
        content: [{ type: 'text', text: errorMessage }],
        isError: true,
      });
    });

    it.each([
      { isErrorValue: false, description: 'false (bool)' },
      { isErrorValue: 'false', description: '"false" (str)' },
    ])(
      // 【補足】isError が false / 'false' なら成功として扱い、content をそのまま返す。
      'should consider a ToolResult with isError ${description} to be a success',
      async ({ isErrorValue }) => {
        const tool = new DiscoveredMCPTool(
          mockCallableToolInstance,
          serverName,
          serverToolName,
          baseDescription,
          inputSchema,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
        );
        const params = { param: 'isErrorFalseCase' };
        const mockToolSuccessResultObject = {
          success: true,
          details: 'executed',
        };
        const mockFunctionResponseContent = [
          {
            type: 'text',
            text: JSON.stringify(mockToolSuccessResultObject),
          },
        ];

        const errorResponse = { isError: isErrorValue };
        const mockMcpToolResponseParts: Part[] = [
          {
            functionResponse: {
              name: serverToolName,
              response: {
                error: errorResponse,
                content: mockFunctionResponseContent,
              },
            },
          },
        ];
        mockCallTool.mockResolvedValue(mockMcpToolResponseParts);

        const invocation = tool.build(params);
        const toolResult = await invocation.execute(
          new AbortController().signal,
        );

        const stringifiedResponseContent = JSON.stringify(
          mockToolSuccessResultObject,
        );
        expect(toolResult.llmContent).toEqual([
          { text: stringifiedResponseContent },
        ]);
        expect(toolResult.returnDisplay).toBe(stringifiedResponseContent);
      },
    );

    // 【補足】最も単純なテキスト応答。LLM 向けには { text } の Part 配列、表示には文字列そのものが入る。
    it('should handle a simple text response correctly', async () => {
      const params = { param: 'test' };
      const successMessage = 'This is a success message.';

      mockCallTool.mockResolvedValue(
        createSdkResponse(serverToolName, {
          content: [{ type: 'text', text: successMessage }],
        }),
      );

      const invocation = tool.build(params);
      const toolResult = await invocation.execute(new AbortController().signal);

      // 1. Assert that the llmContent sent to the scheduler is a clean Part array.
      // 1. スケジューラ（ツール実行管理）に渡す llmContent が余計なものを含まない Part 配列であること。
      expect(toolResult.llmContent).toEqual([{ text: successMessage }]);

      // 2. Assert that the display output is the simple text message.
      // 2. 表示用の出力が単純なテキストメッセージであること。
      expect(toolResult.returnDisplay).toBe(successMessage);

      // 3. Verify that the underlying callTool was made correctly.
      // 3. 下層の callTool が正しい引数で呼ばれたこと。
      expect(mockCallTool).toHaveBeenCalledWith(
        [{ name: serverToolName, args: params }],
        expect.any(AbortSignal),
      );
    });

    // 【補足】MCP の `_meta`（拡張用メタデータ）の扱い:
    //   - ブロック単位の _meta は履歴用 toolUseResult に残す（annotations は落とす）
    //   - 応答全体の _meta は mcpMeta に別途保持する（MCP Apps の UI などが使う）
    //   - LLM にはどちらも渡さず、テキストだけを渡す（トークン節約と、モデルの混乱防止）
    it('should preserve MCP metadata separately from semantic and model content', async () => {
      mockCallTool.mockResolvedValue(
        createSdkResponse(serverToolName, {
          content: [
            {
              type: 'text',
              text: 'semantic text',
              _meta: { blockMarker: 'block-meta' },
              annotations: { audience: ['assistant'] },
            },
          ],
          _meta: { appMarker: 'top-meta' },
        }),
      );

      const result = await tool
        .build({ param: 'metadata' })
        .execute(new AbortController().signal);

      expect(result.toolUseResult).toEqual([
        {
          type: 'text',
          text: 'semantic text',
          _meta: { blockMarker: 'block-meta' },
        },
      ]);
      expect(result.mcpMeta).toEqual({ _meta: { appMarker: 'top-meta' } });
      expect(result.llmContent).toEqual([{ text: 'semantic text' }]);
    });

    // 【補足】structuredContent（MCP 仕様の構造化結果。JSON オブジェクト）がある場合、テキストだけの成功応答なら
    // content のテキスト（人間向けの代替表示）より structuredContent の JSON を LLM と履歴に使う。
    // mcpResult には MCP 仕様形式の正規化結果（isError: false を補完）を、mcpMeta には UI 用の情報を入れる。
    it('should prefer structuredContent for a text-only successful result', async () => {
      const structuredContent = { rows: [{ id: 1, label: 'first' }] };
      mockCallTool.mockResolvedValue(
        createSdkResponse(serverToolName, {
          content: [{ type: 'text', text: 'server display fallback' }],
          structuredContent,
          _meta: { ui: { resourceUri: 'ui://example/app' } },
        }),
      );

      const result = await tool
        .build({ param: 'structured' })
        .execute(new AbortController().signal);
      const structuredJson = JSON.stringify(structuredContent);

      expect(result.mcpResult).toEqual({
        content: [{ type: 'text', text: 'server display fallback' }],
        structuredContent,
        isError: false,
      });
      expect(result.toolUseResult).toBe(structuredJson);
      expect(result.mcpMeta).toEqual({
        _meta: { ui: { resourceUri: 'ui://example/app' } },
        structuredContent,
      });
      expect(result.llmContent).toEqual([{ text: structuredJson }]);
    });

    // 【補足】エラー応答に付いた structuredContent（エラーコードやリトライ可否）も mcpResult に保持し、
    // SDK 利用者などプログラムから判定できるようにする。
    it('preserves structured server errors for programmatic consumers', async () => {
      const content = [{ type: 'text', text: 'Invalid project' }];
      const structuredContent = { code: 'PROJECT_MISSING', retryable: false };
      mockCallTool.mockResolvedValue(
        createSdkResponse(serverToolName, {
          content,
          structuredContent,
          isError: true,
        }),
      );
      const result = await tool
        .build({ param: 'error' })
        .execute(new AbortController().signal);
      expect(result.mcpResult).toEqual({
        content,
        structuredContent,
        isError: true,
      });
      expect(result.isError).toBe(true);
    });

    // 【補足】巨大な structuredContent も履歴側は切り詰めるが、mcpMeta には元のオブジェクトをそのまま残す
    // （UI 側は全データを必要とするため）。
    it('should rewrite a large structured result while preserving MCP metadata', async () => {
      const structuredContent = { dsl: 'x'.repeat(100_000) };
      mockCallTool.mockResolvedValue(
        createSdkResponse(serverToolName, {
          content: [{ type: 'text', text: 'server display fallback' }],
          structuredContent,
        }),
      );

      const result = await tool
        .build({ param: 'large-structured' })
        .execute(new AbortController().signal);

      expect(result.toolUseResult).toEqual(
        expect.stringContaining('OUTPUT TRUNCATED'),
      );
      expect(result.mcpMeta?.structuredContent).toBe(structuredContent);
    });

    // 【補足】画像などテキスト以外のブロックがある場合は、それらを残したうえで末尾に structuredContent の JSON を付ける。
    // テキストブロック（'discarded text fallback'）は structuredContent の代替表示にすぎないので捨てられる。
    // 画像はモックにより 'PROCESSED_IMAGE_DATA' に置き換わる＝圧縮経路を通っている。
    it('should keep non-text semantic blocks before structuredContent JSON', async () => {
      const structuredContent = { chart: { points: [1, 2] } };
      mockCallTool.mockResolvedValue(
        createSdkResponse(serverToolName, {
          content: [
            { type: 'text', text: 'discarded text fallback' },
            {
              type: 'image',
              data: Buffer.from('image data').toString('base64'),
              mimeType: 'image/png',
            },
          ],
          structuredContent,
        }),
      );

      const result = await tool
        .build({ param: 'mixed-structured' })
        .execute(new AbortController().signal);
      const structuredJson = JSON.stringify(structuredContent);

      expect(result.toolUseResult).toEqual([
        {
          type: 'image',
          source: {
            type: 'base64',
            media_type: 'image/png',
            data: 'PROCESSED_IMAGE_DATA',
          },
        },
        { type: 'text', text: structuredJson },
      ]);
      expect(result.llmContent).toEqual([
        {
          inlineData: {
            mimeType: 'image/png',
            data: 'PROCESSED_IMAGE_DATA',
          },
        },
        { text: structuredJson },
      ]);
      expect(JSON.stringify(result.toolUseResult)).not.toContain(
        'discarded text fallback',
      );
    });

    // 【補足】音声データは LLM に直接渡さず一時ファイルに保存し、「保存先パス」を示すテキストに置き換える。
    // 'BASE64_AUDIO_DATA' を base64 デコードすると 12 バイトになる。表示は '[Audio: audio/mp3]'。
    it('should handle an AudioBlock response', async () => {
      const params = { param: 'play' };
      mockCallTool.mockResolvedValue(
        createSdkResponse(serverToolName, {
          content: [
            {
              type: 'audio',
              data: 'BASE64_AUDIO_DATA',
              mimeType: 'audio/mp3',
            },
          ],
        }),
      );

      const invocation = tool.build(params);
      const toolResult = await invocation.execute(new AbortController().signal);

      expect(toolResult.llmContent).toEqual([
        {
          text: expect.stringMatching(
            /^\[Audio from mock-mcp-server\] Binary content \(audio\/mp3, 12 bytes\) saved to /,
          ),
        },
      ]);
      expect(toolResult.newMessages).toBeUndefined();
      expect(toolResult.toolUseResult).toEqual([
        {
          type: 'text',
          text: expect.stringContaining('saved to '),
        },
      ]);
      expect(toolResult.returnDisplay).toBe('[Audio: audio/mp3]');
    });

    // 【補足】巨大な音声データが誤って画像圧縮処理に回されず、ファイル保存されることを確認（回帰テスト）。
    it('should persist oversized audio instead of routing it through image compression', async () => {
      const params = { param: 'play' };
      const oversizedAudio = 'A'.repeat(1_500_000);
      mockCallTool.mockResolvedValue(
        createSdkResponse(serverToolName, {
          content: [
            {
              type: 'audio',
              data: oversizedAudio,
              mimeType: 'audio/mp3',
            },
          ],
        }),
      );

      const invocation = tool.build(params);
      const toolResult = await invocation.execute(new AbortController().signal);

      expect(processImageBufferWithTokenBudget).not.toHaveBeenCalled();
      expect(toolResult.newMessages).toBeUndefined();
      expect(toolResult.llmContent).toEqual([
        {
          text: expect.stringContaining(
            '[Audio from mock-mcp-server] Binary content (audio/mp3, 1125000 bytes) saved to ',
          ),
        },
      ]);
      expect(JSON.stringify(toolResult.toolUseResult)).toContain('saved to ');
      expect(toolResult.returnDisplay).toBe('[Audio: audio/mp3]');
    });

    // 【補足】画像だけの応答は、base64 が 30 万文字あってもテキストの切り詰め対象にせず、
    // 画像圧縮（トークン予算に合わせた縮小）を通して inlineData として LLM に渡す。
    it('should keep a pure image response in llmContent without text truncation', async () => {
      const params = { param: 'show' };
      const largeBase64Image = 'A'.repeat(300_000);
      mockCallTool.mockResolvedValue(
        createSdkResponse(serverToolName, {
          content: [
            {
              type: 'image',
              data: largeBase64Image,
              mimeType: 'image/png',
            },
          ],
        }),
      );

      const invocation = tool.build(params);
      const toolResult = await invocation.execute(new AbortController().signal);

      expect(processImageBufferWithTokenBudget).toHaveBeenCalled();
      expect(toolResult.llmContent).toEqual([
        {
          inlineData: {
            mimeType: 'image/png',
            data: 'PROCESSED_IMAGE_DATA',
          },
        },
      ]);
      expect(JSON.stringify(toolResult.llmContent)).not.toContain(
        'OUTPUT TRUNCATED',
      );
      expect(toolResult.newMessages).toBeUndefined();
    });

    // 【補足】サーバーによっては base64url 形式（`-` と `_` を使う）や、前後の空白・途中の改行を含む base64 を返す。
    // これらを正規化して正しいバイト列にデコードしてから画像処理に渡すことを確認。
    it('should normalize interoperable MCP image base64 before processing', async () => {
      const params = { param: 'show' };
      const imageBytes = Buffer.from([0xfb, 0xff, 0x00, 0x7f]);
      const base64url = imageBytes.toString('base64url');
      mockCallTool.mockResolvedValue(
        createSdkResponse(serverToolName, {
          content: [
            {
              type: 'image',
              data: ` ${base64url.slice(0, 3)}\n${base64url.slice(3)} `,
              mimeType: 'image/png',
            },
          ],
        }),
      );

      const invocation = tool.build(params);
      await invocation.execute(new AbortController().signal);

      expect(processImageBufferWithTokenBudget).toHaveBeenCalledWith(
        imageBytes,
        expect.objectContaining({ originalMediaType: 'image/png' }),
      );
    });

    // 【補足】画像として処理できないデータは、そのまま inlineData として LLM API に送ると API エラーになるため、
    // 「処理できなかった」旨のテキストに格下げし、生の base64 も含めないことを確認。
    it('should downgrade invalid image data to text instead of sending raw inlineData', async () => {
      vi.mocked(processImageBufferWithTokenBudget).mockRejectedValueOnce(
        new Error('Invalid or unsupported image data'),
      );
      const params = { param: 'show' };
      mockCallTool.mockResolvedValue(
        createSdkResponse(serverToolName, {
          content: [
            {
              type: 'image',
              data: Buffer.from('not an image').toString('base64'),
              mimeType: 'image/png',
            },
          ],
        }),
      );

      const invocation = tool.build(params);
      const toolResult = await invocation.execute(new AbortController().signal);

      expect(processImageBufferWithTokenBudget).toHaveBeenCalledWith(
        expect.any(Buffer),
        expect.objectContaining({ originalMediaType: 'image/png' }),
      );
      expect(toolResult.newMessages).toBeUndefined();
      expect(toolResult.llmContent).toEqual([
        {
          text: expect.stringContaining('could not be processed:'),
        },
      ]);
      expect(JSON.stringify(toolResult.llmContent)).not.toContain('inlineData');
      expect(JSON.stringify(toolResult.llmContent)).not.toContain(
        Buffer.from('not an image').toString('base64'),
      );
    });

    // 【補足】ここから MCP のリソース系ブロック。resource_link は URI への参照で、LLM には「リンク」としてテキストで伝える。
    it('should handle a ResourceLinkBlock response', async () => {
      const params = { param: 'get' };
      mockCallTool.mockResolvedValue(
        createSdkResponse(serverToolName, {
          content: [
            {
              type: 'resource_link',
              uri: 'file:///path/to/thing',
              name: 'resource-name',
              title: 'My Resource',
            },
          ],
        }),
      );

      const invocation = tool.build(params);
      const toolResult = await invocation.execute(new AbortController().signal);

      expect(toolResult.llmContent).toEqual([
        {
          text: '[Resource link: My Resource] file:///path/to/thing',
        },
      ]);
      expect(toolResult.returnDisplay).toBe(
        '[Link to My Resource: file:///path/to/thing]',
      );
    });

    // 【補足】埋め込みリソース（テキスト）は、出所（サーバー名と URI）を付けた本文として LLM に渡す。
    it('should handle an embedded text ResourceBlock response', async () => {
      const params = { param: 'get' };
      mockCallTool.mockResolvedValue(
        createSdkResponse(serverToolName, {
          content: [
            {
              type: 'resource',
              resource: {
                uri: 'file:///path/to/text.txt',
                text: 'This is the text content.',
                mimeType: 'text/plain',
              },
            },
          ],
        }),
      );

      const invocation = tool.build(params);
      const toolResult = await invocation.execute(new AbortController().signal);

      expect(toolResult.llmContent).toEqual([
        {
          text: '[Resource from mock-mcp-server at file:///path/to/text.txt] This is the text content.',
        },
      ]);
      expect(toolResult.returnDisplay).toBe('This is the text content.');
    });

    // 【補足】埋め込みリソース（バイナリ）は音声と同様にファイルへ保存し、保存先を示すテキストにする。
    it('should handle an embedded binary ResourceBlock response', async () => {
      const params = { param: 'get' };
      mockCallTool.mockResolvedValue(
        createSdkResponse(serverToolName, {
          content: [
            {
              type: 'resource',
              resource: {
                uri: 'file:///path/to/data.bin',
                blob: 'BASE64_BINARY_DATA',
                mimeType: 'application/octet-stream',
              },
            },
          ],
        }),
      );

      const invocation = tool.build(params);
      const toolResult = await invocation.execute(new AbortController().signal);

      expect(toolResult.llmContent).toEqual([
        {
          text: expect.stringContaining(
            '[Resource from mock-mcp-server at file:///path/to/data.bin] Binary content (application/octet-stream, 13 bytes) saved to ',
          ),
        },
      ]);
      expect(toolResult.newMessages).toBeUndefined();
      expect(toolResult.returnDisplay).toBe(
        '[Embedded Resource: application/octet-stream]',
      );
    });

    // 【補足】埋め込みリソースでも MIME タイプが画像なら、画像と同じ圧縮経路（maxTokens 指定付き）を通し、
    // 出所を示すテキストと画像の 2 つの Part にする。
    it('should process image ResourceBlock blobs with the image budget path', async () => {
      const params = { param: 'get' };
      mockCallTool.mockResolvedValue(
        createSdkResponse(serverToolName, {
          content: [
            {
              type: 'resource',
              resource: {
                uri: 'file:///path/to/image.png',
                blob: Buffer.from('resource image data').toString('base64'),
                mimeType: 'image/png',
              },
            },
          ],
        }),
      );

      const invocation = tool.build(params);
      const toolResult = await invocation.execute(new AbortController().signal);

      expect(processImageBufferWithTokenBudget).toHaveBeenCalledWith(
        expect.any(Buffer),
        expect.objectContaining({
          maxTokens: expect.any(Number),
          originalMediaType: 'image/png',
        }),
      );
      expect(toolResult.llmContent).toEqual([
        {
          text: '[Resource from mock-mcp-server at file:///path/to/image.png]',
        },
        {
          inlineData: {
            mimeType: 'image/png',
            data: 'PROCESSED_IMAGE_DATA',
          },
        },
      ]);
      expect(toolResult.newMessages).toBeUndefined();
    });

    // 【補足】テキストと画像が混在する場合、元の順序を保って Part 配列にし、表示では画像を '[Image: ...]' と表す。
    it('should handle a mix of content block types', async () => {
      const params = { param: 'complex' };
      mockCallTool.mockResolvedValue(
        createSdkResponse(serverToolName, {
          content: [
            { type: 'text', text: 'First part.' },
            {
              type: 'image',
              data: Buffer.from('image data').toString('base64'),
              mimeType: 'image/jpeg',
            },
            { type: 'text', text: 'Second part.' },
          ],
        }),
      );

      const invocation = tool.build(params);
      const toolResult = await invocation.execute(new AbortController().signal);

      expect(toolResult.llmContent).toEqual([
        { text: 'First part.' },
        {
          inlineData: {
            mimeType: 'image/jpeg',
            data: 'PROCESSED_IMAGE_DATA',
          },
        },
        { text: 'Second part.' },
      ]);
      expect(toolResult.newMessages).toBeUndefined();
      expect(toolResult.returnDisplay).toBe(
        'First part.\n[Image: image/jpeg]\nSecond part.',
      );
    });

    // 【補足】巨大テキストと画像が混在する場合、テキストは先頭 2000 文字＋末尾の 'OUTPUT TRUNCATED' 通知に切り詰めるが、
    // 画像は捨てずに残す。LLM 向けと履歴向けの両方で同じ構造になっていることを確認。
    it('should truncate huge text while preserving the image in llmContent', async () => {
      const params = { param: 'complex' };
      mockCallTool.mockResolvedValue(
        createSdkResponse(serverToolName, {
          content: [
            { type: 'text', text: 'x'.repeat(100_000) },
            {
              type: 'image',
              data: Buffer.from('image data').toString('base64'),
              mimeType: 'image/jpeg',
            },
          ],
        }),
      );

      const invocation = tool.build(params);
      const toolResult = await invocation.execute(new AbortController().signal);

      expect(toolResult.llmContent).toEqual([
        { text: 'x'.repeat(2000) },
        {
          inlineData: {
            mimeType: 'image/jpeg',
            data: 'PROCESSED_IMAGE_DATA',
          },
        },
        expect.objectContaining({
          text: expect.stringContaining('OUTPUT TRUNCATED'),
        }),
      ]);
      expect(toolResult.newMessages).toBeUndefined();
      expect(toolResult.toolUseResult).toEqual([
        { type: 'text', text: 'x'.repeat(2000) },
        {
          type: 'image',
          source: {
            type: 'base64',
            media_type: 'image/jpeg',
            data: 'PROCESSED_IMAGE_DATA',
          },
        },
        expect.objectContaining({
          type: 'text',
          text: expect.stringContaining('OUTPUT TRUNCATED'),
        }),
      ]);
    });

    // 【補足】テキストと画像が交互に並ぶ場合、切り詰め後もテキストと画像の相対的な順序が保たれ、
    // 切り詰め通知が末尾に来ることを確認（画像が「どのテキストの説明か」が崩れないように）。
    it('should preserve interleaved image positions when MCP text is truncated', async () => {
      const params = { param: 'interleaved' };
      mockCallTool.mockResolvedValue(
        createSdkResponse(serverToolName, {
          content: [
            { type: 'text', text: 'before-first-image' },
            {
              type: 'image',
              data: Buffer.from('first image data').toString('base64'),
              mimeType: 'image/png',
            },
            { type: 'text', text: 'between-images' },
            {
              type: 'image',
              data: Buffer.from('second image data').toString('base64'),
              mimeType: 'image/jpeg',
            },
            { type: 'text', text: 'x'.repeat(100_000) },
          ],
        }),
      );

      const invocation = tool.build(params);
      const toolResult = await invocation.execute(new AbortController().signal);
      const content = toolResult.llmContent as Part[];
      const firstTextIndex = content.findIndex(
        (part) => part.text === 'before-first-image',
      );
      const betweenTextIndex = content.findIndex(
        (part) => part.text === 'between-images',
      );
      const imageIndexes = content
        .map((part, index) => (part.inlineData ? index : -1))
        .filter((index) => index >= 0);

      expect(imageIndexes).toHaveLength(2);
      expect(firstTextIndex).toBeLessThan(imageIndexes[0]);
      expect(imageIndexes[0]).toBeLessThan(betweenTextIndex);
      expect(betweenTextIndex).toBeLessThan(imageIndexes[1]);
      expect(content.at(-1)?.text).toContain('OUTPUT TRUNCATED');
      expect(toolResult.newMessages).toBeUndefined();
    });

    // 【補足】将来の仕様で増えるかもしれない未知のブロック型は、LLM には渡さず、表示にだけ種類名を出す（前方互換）。
    it('should ignore unknown content block types', async () => {
      const params = { param: 'test' };
      mockCallTool.mockResolvedValue(
        createSdkResponse(serverToolName, {
          content: [
            { type: 'text', text: 'Valid part.' },
            { type: 'future_block', data: 'some-data' },
          ],
        }),
      );

      const invocation = tool.build(params);
      const toolResult = await invocation.execute(new AbortController().signal);

      expect(toolResult.llmContent).toEqual([{ text: 'Valid part.' }]);
      expect(toolResult.returnDisplay).toBe(
        'Valid part.\n[Unknown content type: future_block]',
      );
    });

    // 【補足】テキスト・リソースリンク・埋め込みリソース・画像をすべて含む総合ケース。
    it('should handle a complex mix of content block types', async () => {
      const params = { param: 'super-complex' };
      mockCallTool.mockResolvedValue(
        createSdkResponse(serverToolName, {
          content: [
            { type: 'text', text: 'Here is a resource.' },
            {
              type: 'resource_link',
              uri: 'file:///path/to/resource',
              name: 'resource-name',
              title: 'My Resource',
            },
            {
              type: 'resource',
              resource: {
                uri: 'file:///path/to/text.txt',
                text: 'Embedded text content.',
                mimeType: 'text/plain',
              },
            },
            {
              type: 'image',
              data: Buffer.from('image data').toString('base64'),
              mimeType: 'image/jpeg',
            },
          ],
        }),
      );

      const invocation = tool.build(params);
      const toolResult = await invocation.execute(new AbortController().signal);

      expect(toolResult.llmContent).toEqual([
        { text: 'Here is a resource.' },
        {
          text: '[Resource link: My Resource] file:///path/to/resource',
        },
        {
          text: '[Resource from mock-mcp-server at file:///path/to/text.txt] Embedded text content.',
        },
        {
          inlineData: {
            mimeType: 'image/jpeg',
            data: 'PROCESSED_IMAGE_DATA',
          },
        },
      ]);
      expect(toolResult.newMessages).toBeUndefined();
      expect(toolResult.returnDisplay).toBe(
        'Here is a resource.\n[Link to My Resource: file:///path/to/resource]\nEmbedded text content.\n[Image: image/jpeg]',
      );
    });

    // 【補足】ユーザーのキャンセル（Esc / Ctrl+C）で渡される AbortSignal への対応。
    // MOCK_TOOL_DELAY はモックのツールが応答するまでの時間、ABORT_DELAY は中断するまでの時間。
    describe('AbortSignal support', () => {
      const MOCK_TOOL_DELAY = 1000;
      const ABORT_DELAY = 50;

      it('should abort immediately if signal is already aborted', async () => {
        const params = { param: 'test' };
        const controller = new AbortController();
        controller.abort();

        const invocation = tool.build(params);

        await expect(invocation.execute(controller.signal)).rejects.toThrow(
          'Tool call aborted',
        );

        // Tool should not be called if signal is already aborted
        // シグナルがすでに中断済みなら、ツールは呼ばれてはならない
        expect(mockCallTool).not.toHaveBeenCalled();
      });

      it('should abort during tool execution', async () => {
        const params = { param: 'test' };
        const controller = new AbortController();

        // Mock a delayed response to simulate long-running tool
        // 時間のかかるツールを模すため、遅れて応答するモックにする
        mockCallTool.mockImplementation(
          () =>
            new Promise((resolve) => {
              setTimeout(() => {
                resolve([
                  {
                    functionResponse: {
                      name: serverToolName,
                      response: {
                        content: [{ type: 'text', text: 'Success' }],
                      },
                    },
                  },
                ]);
              }, MOCK_TOOL_DELAY);
            }),
        );

        const invocation = tool.build(params);
        const promise = invocation.execute(controller.signal);

        // Abort after a short delay to simulate cancellation during execution
        // 実行中のキャンセルを模すため、少し待ってから中断する
        setTimeout(() => controller.abort(), ABORT_DELAY);

        await expect(promise).rejects.toThrow('Tool call aborted');
      });

      it('should complete successfully if not aborted', async () => {
        const params = { param: 'test' };
        const controller = new AbortController();

        mockCallTool.mockResolvedValue(
          createSdkResponse(serverToolName, {
            content: [{ type: 'text', text: 'Success' }],
          }),
        );

        const invocation = tool.build(params);
        const result = await invocation.execute(controller.signal);

        expect(result.llmContent).toEqual([{ text: 'Success' }]);
        expect(result.returnDisplay).toBe('Success');
        expect(mockCallTool).toHaveBeenCalledWith(
          [{ name: serverToolName, args: params }],
          expect.any(AbortSignal),
        );
      });

      // 【補足】シグナルを渡していても、ツールの業務エラー（isError）は中断とは無関係に通常どおり扱われる。
      it('should handle tool error even when abort signal is provided', async () => {
        const params = { param: 'test' };
        const controller = new AbortController();

        mockCallTool.mockResolvedValue(
          createSdkResponse(serverToolName, { error: { isError: true } }),
        );

        const invocation = tool.build(params);
        const result = await invocation.execute(controller.signal);

        expect(result.error).toBeUndefined();
        expect(result.isError).toBe(true);
      });

      // 【補足】中断以外の理由で callTool が失敗した場合は、例外ではなく result.error として返る。
      it('should handle callTool rejection with abort signal', async () => {
        const params = { param: 'test' };
        const controller = new AbortController();
        const expectedError = new Error('Network error');

        mockCallTool.mockRejectedValue(expectedError);

        const invocation = tool.build(params);

        const result = await invocation.execute(controller.signal);
        expect(result.error).toEqual({
          type: ToolErrorType.MCP_TOOL_ERROR,
          message: expectedError.message,
        });
        expect(result.isError).toBeUndefined();
      });

      it.each([
        {
          name: 'successful completion',
          setup: () => {
            mockCallTool.mockResolvedValue(
              createSdkResponse(serverToolName, {
                content: [{ type: 'text', text: 'Success' }],
              }),
            );
          },
          expectError: false,
        },
        {
          name: 'error',
          setup: () => {
            mockCallTool.mockRejectedValue(new Error('Tool execution failed'));
          },
          expectError: true,
        },
      ])(
        // 【補足】実行が終わった後（成功・失敗とも）に abort() しても何も起きない（例外にならない）ことで、
        // signal に登録した abort リスナーが後片付けされていることを間接的に確認する。
        'should cleanup event listeners properly on $name',
        async ({ setup, expectError }) => {
          const params = { param: 'test' };
          const controller = new AbortController();

          setup();

          const invocation = tool.build(params);

          const result = await invocation.execute(controller.signal);
          expect(Boolean(result.error)).toBe(expectError);

          // Verify cleanup by aborting after execution
          // 実行後に中断して、後片付けされていることを確認する
          controller.abort();
          expect(controller.signal.aborted).toBe(true);
        },
      );
    });
  });

  // 【補足】getDescription() は呼び出し内容の説明（ログや UI 用）として引数を JSON 文字列化して返す。
  describe('DiscoveredMCPToolInvocation', () => {
    it('should return the stringified params from getDescription', () => {
      const params = { param: 'testValue', param2: 'anotherOne' };
      const invocation = tool.build(params);
      const description = invocation.getDescription();
      expect(description).toBe('{"param":"testValue","param2":"anotherOne"}');
    });
  });
});

// 【補足】過去に見つかった命名のバグが再発しないことを確認する回帰テスト群。
// 特に、サーバー名中の連続する無効文字が `__`（サーバー名とツール名の区切り）に化けて、
// 別のサーバー・ツールになりすませてしまう問題への対策を確認している。
describe('MCP Tool Naming Regression Fixes', () => {
  describe('generateValidName', () => {
    it('should replace spaces with underscores', () => {
      expect(generateValidName('My Tool')).toBe('mcp__My_Tool');
    });

    it('should replace colons with underscores', () => {
      expect(generateValidName('namespace:tool')).toBe('mcp__namespace_tool');
    });

    it('should only permit [a-zA-Z0-9_-] and collapse consecutive underscores', () => {
      expect(generateValidName('valid_tool_name')).toBe('mcp__valid_tool_name');
      expect(generateValidName('alsoValid-123.name')).toBe(
        'mcp__alsoValid-123_name',
      );
      expect(generateValidName('another:valid:name')).toBe(
        'mcp__another_valid_name',
      );
    });

    it('should preserve the separator when the input is pre-joined', () => {
      // Input like `server__tool` gets normalized per-segment so the delimiter
      // is preserved.
      //
      // 日本語
      // `server__tool` のような入力はセグメント（区切りごとの部分）単位で正規化されるので、区切り文字は保たれる。
      expect(generateValidName('server__tool')).toBe('mcp__server__tool');
    });

    it('should no longer truncate long names', () => {
      const longName = 'a'.repeat(80);
      expect(generateValidName(longName)).toBe(`mcp__${'a'.repeat(80)}`);
    });
  });

  describe('DiscoveredMCPTool qualified names', () => {
    // 【補足】getFullyQualifiedName() は `mcp__<正規化したサーバー名>__<正規化したツール名>` を返す。
    it('should generate a valid qualified name even with spaces in server name', () => {
      const tool = new DiscoveredMCPTool(
        {} as any,
        'My Server',
        'my-tool',
        'desc',
        {},
        {} as any,
      );

      const qn = tool.getFullyQualifiedName();
      expect(qn).toBe('mcp__My_Server__my-tool');
    });

    it('should collapse consecutive invalid chars so they cannot forge the delimiter', () => {
      const tool = new DiscoveredMCPTool(
        {} as any,
        'my  server', // two spaces would naively become `__` (a false delimiter) （2 つの空白を素朴に変換すると `__`（偽の区切り文字）になってしまう）
        'tool',
        'desc',
        {},
        {} as any,
      );

      const qn = tool.getFullyQualifiedName();
      expect(qn).toBe('mcp__my_server__tool');
    });

    it('should handle server names starting with digits', () => {
      const tool = new DiscoveredMCPTool(
        {} as any,
        '123-server',
        'tool',
        'desc',
        {},
        {} as any,
      );

      const qn = tool.getFullyQualifiedName();
      expect(qn).toBe('mcp__123-server__tool');
    });

    // 【補足】mcpInfo には正規化前の元の名前を保持する（MCP サーバーへの実際の呼び出しや履歴表示に使う）。
    it('should expose mcpInfo with the original (unnormalized) names', () => {
      const tool = new DiscoveredMCPTool(
        {} as any,
        'My Server',
        'my tool',
        'desc',
        {},
        {} as any,
      );

      expect(tool.mcpInfo).toEqual({
        serverName: 'My Server',
        toolName: 'my tool',
      });
    });
  });
});
