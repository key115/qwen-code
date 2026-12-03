/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: mcp-client.ts（MCP サーバーとの接続・ツール発見・認証・トランスポート生成の中核）の
// 大規模な単体テスト。主なテスト対象:
//   - 専用 undici fetch（MCP 通信用の HTTP クライアント）の配線
//   - connectToMcpServer(): 接続、OAuth の自動検出、HTTP→SSE フォールバック
//   - McpClient クラス: connect/discover、ツール・プロンプト・リソースの発見と登録、エラー時の挙動
//   - listMcpPrompts / listMcpResources などの純粋ヘルパー
//   - createTransport(): 設定（httpUrl / url / command / 認証プロバイダー）からトランスポートを作る処理
//   - isEnabled / ステータス管理 / hasNetworkTransport
// MCP SDK の Client・stdio トランスポート・@google/genai・OAuth 関連は vi.mock でモック化し、
// ネットワークや子プロセスを使わずに mcp-client.ts のロジックだけを検証する（一部は本物のローカル HTTP サーバーを使う）。
// 呼び出し元の本番コード: mcp-client-manager.ts（全 MCP サーバーの管理）や tool-registry.ts。
import * as GenAiLib from '@google/genai';
import * as ClientLib from '@modelcontextprotocol/client';
import {
  SSEClientTransport,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client';
import * as SdkClientStdioLib from '@modelcontextprotocol/client/stdio';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Server } from 'node:net';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from 'vitest';
import {
  AuthProviderType,
  MCPServerConfig,
  type Config,
} from '../config/config.js';
import { GoogleCredentialProvider } from '../mcp/google-auth-provider.js';
import { ServiceAccountImpersonationProvider } from '../mcp/sa-impersonation-provider.js';
import { MCPOAuthProvider } from '../mcp/oauth-provider.js';
import { MCPOAuthTokenStorage } from '../mcp/oauth-token-storage.js';
import { OAuthUtils } from '../mcp/oauth-utils.js';
import type { PromptRegistry } from '../prompts/prompt-registry.js';
import type { ResourceRegistry } from '../resources/resource-registry.js';
import type { WorkspaceContext } from '../utils/workspaceContext.js';
import {
  INVOCATION_CONTEXT_META_KEY,
  runWithInvocationContext,
  type InvocationContextV1,
} from '../utils/invocation-context.js';
import {
  _resetMcpFetchDispatcherForTest,
  _setMcpFetchForTest,
  addMCPStatusChangeListener,
  attemptAutomaticMcpOAuth,
  connectAndDiscover,
  connectToMcpServer,
  createStreamableHttpCompatibilityFetch,
  createTransport,
  discoverPrompts,
  discoverResources,
  getAllMCPServerStatuses,
  getMCPServerLastError,
  getMcpOAuthDialogInstruction,
  getMCPServerStatus,
  hasNetworkTransport,
  isEnabled,
  listMcpPrompts,
  listMcpResources,
  MCP_MAX_TOOL_LIST_PAGES,
  MCPServerStatus,
  McpClient,
  mcpServerRequiresOAuth,
  discoverTools,
  populateMcpServerCommand,
  probeMcpServerForOAuth,
  removeMCPServerStatus,
  removeMCPStatusChangeListener,
  updateMCPServerStatus,
} from './mcp-client.js';
import type { DiscoveredMCPTool } from './mcp-tool.js';
import type { ToolRegistry } from './tool-registry.js';

// 【補足】vi.hoisted() で作った値は vi.mock() のファクトリーより先に初期化されるので、モックの中から参照できる。
// existsSync は常に true（ファイルが存在する扱い）、debugLogger はログ出力を検証できるスパイの集合。
const mockExistsSync = vi.hoisted(() => vi.fn(() => true));
const mockDebugLogger = vi.hoisted(() => ({
  debug: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
}));
const ORIGINAL_ENV = process.env;
const TEST_MCP_TOOL_IDLE_TIMEOUT_MS = 300000;

// 【補足】モジュール単位の差し替え。MCP SDK の Client は vi.fn() に置き換え、各テストで mockReturnValue により
// 任意の偽クライアントを返させる（下の mockSdkClient）。それ以外の SDK の実装（エラークラス等）は本物を使う。
vi.mock('node:fs', () => ({
  existsSync: mockExistsSync,
}));
vi.mock('@modelcontextprotocol/client/stdio');
vi.mock('@modelcontextprotocol/client', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@modelcontextprotocol/client')>();
  return { ...actual, Client: vi.fn() };
});
vi.mock('@google/genai');
vi.mock('../mcp/oauth-provider.js');
vi.mock('../mcp/oauth-token-storage.js');
vi.mock('../utils/debugLogger.js', () => ({
  createDebugLogger: vi.fn(() => mockDebugLogger),
}));

type Obj = Record<string, unknown>;

/**
 * Minimal Config stub for the non-pool `discover()` path, which reads
 * `cliConfig.getResourceRegistry()` to register discovered resources. By
 * default the registry only has to accept calls; pass one to assert on it.
 *
 * 日本語
 * プールを使わない `discover()` 経路向けの最小の Config スタブ。この経路は発見したリソースを登録するために
 * `cliConfig.getResourceRegistry()` を読む。既定ではレジストリは呼び出しを受け付けるだけでよい。
 * 呼び出しを検証したい場合はレジストリを渡す。
 */
function cfgWithResources(
  registry: Obj = {
    registerResource: vi.fn(),
    removeResourcesByServer: vi.fn(),
  },
): Config {
  return {
    getMcpToolIdleTimeoutMs: () => TEST_MCP_TOOL_IDLE_TIMEOUT_MS,
    getResourceRegistry: () => ({ ...registry }),
  } as unknown as Config;
}

/** Makes `new Client()` return `client`; returns it. （`new Client()` が `client` を返すようにし、それを返す） */
function mockSdkClient<T extends Obj>(client: T): T {
  vi.mocked(ClientLib.Client).mockReturnValue(
    client as unknown as ClientLib.Client,
  );
  return client;
}

/** Makes `new Client()` return a connectable client plus `extra`. （`new Client()` が、接続可能な最小クライアントに `extra` を足したものを返すようにする） */
function mockClient<T extends Obj>(extra: T) {
  return mockSdkClient({
    connect: vi.fn(),
    registerCapabilities: vi.fn(),
    setRequestHandler: vi.fn(),
    getInstructions: vi.fn(),
    ...extra,
  });
}

/** Stubs the stdio transport constructor to return `transport`. （stdio トランスポートのコンストラクターが `transport` を返すようスタブ化する） */
function stubStdio(transport: Obj = {}) {
  return vi
    .spyOn(SdkClientStdioLib, 'StdioClientTransport')
    .mockReturnValue(
      transport as unknown as SdkClientStdioLib.StdioClientTransport,
    );
}

/** mockClient() behind a stubbed stdio transport. （stdio トランスポートをスタブ化した上で mockClient() を行う） */
function mockStdioClient<T extends Obj>(extra: T, transport?: Obj) {
  stubStdio(transport);
  return mockClient(extra);
}

/** Makes `mcpToTool().tool()` resolve these declarations (a name is `{ name }`). （`mcpToTool().tool()` がこれらの関数宣言を返すようにする。文字列は `{ name }` として扱う） */
function mockToolDecls(...decls: Array<string | Obj>) {
  return vi.mocked(GenAiLib.mcpToTool).mockReturnValue({
    tool: () =>
      Promise.resolve({
        functionDeclarations: decls.map((d) =>
          typeof d === 'string' ? { name: d } : d,
        ),
      }),
  } as unknown as GenAiLib.CallableTool);
}

/**
 * Makes `mcpToTool().tool()` convert the adapter the way @google/genai does:
 * follow `nextCursor` until it is falsy, then reject a duplicated name. The
 * page cap turns an adapter that never terminates into a failure instead of a
 * hang, and makes the adapter's terminal page (`nextCursor: undefined`)
 * load-bearing — a live cursor here re-enters the adapter and duplicates every
 * declaration.
 *
 * 日本語
 * `mcpToTool().tool()` が @google/genai と同じ方法でアダプターを変換するようにする:
 * `nextCursor` が偽になるまでたどり、その後で名前の重複を拒否する。ページ数の上限により、終わらない
 * アダプターはハングではなく失敗になる。また、アダプターの最終ページ（`nextCursor: undefined`）が
 * 意味を持つようになる — ここでカーソルが生きたままだとアダプターに再突入し、すべての宣言が重複する。
 *
 * 【補足】mcpToTool は MCP クライアントを Gemini 形式の関数宣言（functionDeclarations）に変換する @google/genai の関数。
 * mcp-client.ts はページングを自前で処理するアダプターを渡しているため、その終端処理の正しさをこのモックで検証できる。
 */
function mockGenAiDiscovery() {
  const maxPages = 20;
  const convert = (tools: Array<{ name: string; description?: string }>) => {
    const names = new Set<string>();
    for (const mcpTool of tools) {
      if (names.has(mcpTool.name)) {
        throw new Error(
          `Duplicate function name ${mcpTool.name} found in MCP tools. Please ensure function names are unique.`,
        );
      }
      names.add(mcpTool.name);
    }
    return {
      functionDeclarations: tools.map((mcpTool) => ({
        name: mcpTool.name,
        description: mcpTool.description,
      })),
    };
  };
  return vi.mocked(GenAiLib.mcpToTool).mockImplementation(
    ((client: { listTools: ClientLib.Client['listTools'] }) =>
      ({
        tool: async () => {
          const tools: Array<{ name: string; description?: string }> = [];
          let cursor: string | undefined;
          for (let page = 0; page < maxPages; page++) {
            const { tools: pageTools, nextCursor } = await client.listTools(
              cursor === undefined ? undefined : { cursor },
            );
            tools.push(...pageTools);
            if (!nextCursor) return convert(tools);
            cursor = nextCursor;
          }
          throw new Error(
            `listTools did not terminate after ${maxPages} pages`,
          );
        },
      }) as unknown) as typeof GenAiLib.mcpToTool,
  );
}

/** An McpClient (stdio `test-command` by default), not in debug mode. （デバッグモードでない McpClient を作る。既定は stdio の `test-command`） */
function newClient(
  name: string,
  config: MCPServerConfig = { command: 'test-command' },
  tools = {} as ToolRegistry,
  prompts = {} as PromptRegistry,
  workspaceContext = {} as WorkspaceContext,
) {
  return new McpClient(name, config, tools, prompts, workspaceContext, false);
}

/** newClient() after a successful connect(). （connect() 成功後の newClient()） */
async function connectedClient(...args: Parameters<typeof newClient>) {
  const client = newClient(...args);
  await client.connect();
  return client;
}

/** newClient() whose workspace has no directories. （ワークスペースにディレクトリが無い newClient()） */
const clientInWorkspace = (name: string, config?: MCPServerConfig) =>
  newClient(name, config, undefined, undefined, workspace(false));

const toolReg = () => ({ registerTool: vi.fn() }) as unknown as ToolRegistry;
const promptReg = () =>
  ({ registerPrompt: vi.fn() }) as unknown as PromptRegistry;

/** A workspace with no directories; `watch` adds onDirectoriesChanged. （ディレクトリが無いワークスペース。`watch` が true なら onDirectoriesChanged も持たせる） */
function workspace(watch = true) {
  return {
    getDirectories: vi.fn().mockReturnValue([]),
    ...(watch
      ? { onDirectoriesChanged: vi.fn().mockReturnValue(vi.fn()) }
      : {}),
  } as unknown as WorkspaceContext;
}

// 【補足】OAuth トークン保存領域（MCPOAuthTokenStorage）を、指定した getCredentials だけを持つ偽物にする。
// noStoredCredentials() は「保存済みトークンなし」の状態を作る。
function mockTokenStorage(getCredentials: Mock) {
  vi.mocked(MCPOAuthTokenStorage).mockImplementation(
    () => ({ getCredentials }) as unknown as MCPOAuthTokenStorage,
  );
  return getCredentials;
}

const noStoredCredentials = () =>
  mockTokenStorage(vi.fn().mockResolvedValue(null));

function mockOAuthProvider<T extends Obj>(provider: T): T {
  vi.mocked(MCPOAuthProvider).mockImplementation(
    () => ({ ...provider }) as unknown as MCPOAuthProvider,
  );
  return provider;
}

/** Stubs OAuth discovery with the test authorization server. （OAuth 設定の自動検出を、テスト用の認可サーバーを返すようスタブ化する） */
function mockDiscoveredOAuth(scopes: string[] = []) {
  return vi.spyOn(OAuthUtils, 'discoverOAuthConfig').mockResolvedValue({
    authorizationUrl: 'https://auth.example/authorize',
    tokenUrl: 'https://auth.example/token',
    scopes,
  });
}

/** Stubs globalThis.fetch with an empty response of `status`. （globalThis.fetch を、指定ステータスの空レスポンスを返すようスタブ化する） */
const stubGlobalFetch = (status: number) =>
  vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValue(new Response(null, { status }));

/** A 401 response carrying an OAuth resource-metadata challenge. （OAuth の resource_metadata チャレンジを WWW-Authenticate ヘッダーに含む 401 応答） */
const challenge401 = (resourceMetadata: string) =>
  new Response(null, {
    status: 401,
    headers: {
      'www-authenticate': `Bearer resource_metadata="${resourceMetadata}"`,
    },
  });

const unauthorized = () =>
  Object.assign(new Error('unauthorized'), { status: 401 });

/** vi.fn() resolving each value once in order (an Error rejects instead). （呼ばれるたびに値を順番に 1 回ずつ resolve する vi.fn()。Error の場合は reject する） */
function sequence(...values: unknown[]) {
  const fn = vi.fn();
  for (const value of values) {
    if (value instanceof Error) fn.mockRejectedValueOnce(value);
    else fn.mockResolvedValueOnce(value);
  }
  return fn;
}

// 【補足】SDK のトランスポートの非公開フィールド（`_url` など）を読むための型。テストで内部状態を検査するためだけに使う。
type TransportInternals = {
  _url: URL;
  _fetch: typeof fetch;
  _requestInit?: RequestInit;
  _oauthProvider?: unknown;
};

/** createTransport() cast so tests can inspect SDK-private fields. （SDK の非公開フィールドを検査できるようキャストした createTransport()） */
async function transportFor(config: MCPServerConfig, name = 'test-server') {
  const transport = await createTransport(name, config, false);
  return transport as unknown as TransportInternals;
}

// 【補足】「アプリ UI 専用ツール（visibility: ['app']）しか持たない」MCP サーバーを模擬する。
// プロンプト等の任意メソッドは Method not found（-32601）で拒否する。モデルに見えるツールが 0 個のケースの検証用。
function mockAppOnlyMcpServer(): void {
  const methodNotFound = Object.assign(new Error('Method not found'), {
    code: -32601,
  });
  mockStdioClient({
    getServerCapabilities: vi.fn().mockReturnValue({ tools: {} }),
    request: vi.fn().mockRejectedValue(methodNotFound),
    listTools: vi.fn().mockResolvedValue({
      tools: [
        {
          name: 'internal_refresh',
          _meta: { ui: { visibility: ['app'] } },
        },
      ],
    }),
    close: vi.fn(),
  });
  mockToolDecls('internal_refresh');
}

// 【補足】古いサーバーが任意メソッド（prompts/list など）を HTTP エラー（既定 400）+ JSON-RPC エラー本文で拒否した時に、
// Streamable HTTP トランスポートが投げる SdkHttpError を再現する。
// code=-32601 は「Method not found」、それ以外は「Session not found」の文言になる。
function legacyOptionalMethodTransportError(
  status = 400,
  code = -32601,
  responseBody?: string,
): Error {
  const methodMessage =
    code === -32601 ? 'Method not found' : 'Session not found';
  const body =
    responseBody ??
    JSON.stringify({
      jsonrpc: '2.0',
      error: { code, message: methodMessage },
      id: 1,
    });
  return new ClientLib.SdkHttpError(
    ClientLib.SdkErrorCode.ClientHttpNotImplemented,
    `Error POSTing to endpoint: ${body}`,
    { status, statusText: `HTTP ${status}`, text: body },
  );
}

// 【補足】上と同じ状況を SSE トランスポート版で再現する。SSE 側は普通の Error で、メッセージに HTTP ステータスが入る/入らない両方がある。
function legacyOptionalMethodSseTransportError(
  status?: number,
  code = -32601,
  responseBody?: string,
): Error {
  const methodMessage =
    code === -32601 ? 'Method not found' : 'Session not found';
  const body =
    responseBody ??
    JSON.stringify({
      jsonrpc: '2.0',
      error: { code, message: methodMessage },
      id: null,
    });
  const statusMessage = status === undefined ? '' : ` (HTTP ${status})`;
  return new Error(`Error POSTing to endpoint${statusMessage}: ${body}`);
}

describe('mcp-client', () => {
  // 【補足】テスト用に差し替えた fetch・dispatcher（undici の接続プール）・環境変数を毎回元に戻す。
  afterEach(() => {
    _setMcpFetchForTest(undefined);
    _resetMcpFetchDispatcherForTest();
    vi.unstubAllEnvs();
  });

  // 【補足】MCP 通信用の専用 undici fetch の配線テスト（#7147）。Node 組み込み fetch では、Streamable HTTP の
  // 長時間 GET SSE ストリームの後ろで後続 POST が詰まる問題があったため、mcp-client.ts は専用ディスパッチャー付きの
  // undici fetch を使う。ここでは本物のローカル HTTP/HTTPS サーバーに対して、その fetch が実際に通信できることと、
  // TLS 検証無効化スイッチ（QWEN_TLS_INSECURE）が効くことを確認する。
  describe('dedicated undici fetch (#7147)', () => {
    const okHandler = (_req: IncomingMessage, res: ServerResponse) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    };
    /**
     * Listens `srv` on loopback and hands `body` a POST through the fetch of
     * a transport built for it (createMcpStreamableHttpFetch is private, so
     * this exercises the same wiring), then closes the server.
     *
     * 日本語
     * `srv` をループバックで待ち受けさせ、そのサーバー用に作ったトランスポートの fetch で POST する関数を
     * `body` に渡し（createMcpStreamableHttpFetch は非公開なので、同じ配線を通すためにこうしている）、
     * 最後にサーバーを閉じる。
     */
    async function withServer(
      srv: Server,
      scheme: string,
      name: string,
      body: (post: () => Promise<Response>) => Promise<void>,
    ) {
      await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
      const url = `${scheme}://127.0.0.1:${(srv.address() as { port: number }).port}/mcp`;
      try {
        const realFetch = (await transportFor({ httpUrl: url }, name))._fetch;
        await body(() =>
          realFetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: '{}',
          }),
        );
      } finally {
        await new Promise<void>((resolve) => srv.close(() => resolve()));
      }
    }
    // 【補足】okHandler が返す 200 + {ok:true} を受け取れたことを確認するヘルパー。
    async function expectOk(res: Response) {
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true });
    }

    // Contract test against a real local HTTP server: the transport fetch
    // built by createStreamableHttpCompatibilityFetch over the dedicated
    // undici fetch performs real requests end to end. The stall this
    // guards against only manifests with specific server/undici-version
    // combinations (see #7147), so this pins the plumbing, not the stall.
    //
    // 日本語
    // 本物のローカル HTTP サーバーに対する契約テスト: 専用 undici fetch の上に
    // createStreamableHttpCompatibilityFetch で組み立てたトランスポート用 fetch が、端から端まで実際に
    // リクエストを行えること。防ぎたい詰まり自体は特定のサーバーと undici バージョンの組み合わせでしか
    // 起きない（#7147 参照）ので、このテストは詰まりではなく配線（plumbing）を固定する。
    it('performs real requests through the dedicated dispatcher', async () => {
      const http = await import('node:http');
      await withServer(
        http.createServer(okHandler),
        'http',
        'undici-contract',
        async (post) => expectOk(await post()),
      );
    });

    // Self-signed pair generated for this test (CN/SAN 127.0.0.1, 100-year
    // validity) — it never leaves the local loopback server below.
    // このテスト用に生成した自己署名の鍵と証明書のペア（CN/SAN は 127.0.0.1、有効期間 100 年）。
    // 下のローカルなループバックサーバーの外には出ない（テスト専用で、秘密情報ではない）。
    const SELF_SIGNED_KEY = `-----BEGIN PRIVATE KEY-----
MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQDQgVXO0KxbNqR8
QpXVihSXYn/q9CkzT74dLRtDzYZnhD89XhICg9vW6KhRbB7L6MTKQ0Lg501AC74f
hkPrxEjgR6EHmUPiRizGZcb0h165OoQEuQfkceNGmOnH4R+EZbrWdDeVkdtjuQdI
dG0jM4ZWs1ibqfCxScO2QWcovEmxRO/ZvISNWfzJCIIwr0SC3uC6dmgvj34ZSMNY
kJww3G0de8wGG01QPUYBFol9e0iQok5DmPrbnped4Ms1TWe+L4ws+EcFm9CNVPoX
05POJqTVKbVNy8/sU/5zTiRS8E5r28pTfUiijIFEyK5qQyE1T6C0kdB0PAGMhDPR
ZXMijfkhAgMBAAECggEAD8giVw+bZCIMLC2cCrgzW8wEU6PcdHpOMQYngKfPSwmL
Admbcl5JpwggKV2OLS/2qTqTFtPbGIRrBRbUEEXgoD07togGx9s462FrwDl41XtU
38ijjMqEAeV0GIF1Mb/DdxT/2g3atb8dCoJpelcdjXVwuQORaNHlAugLZ11tFII4
yEp+FQgkc5YIJwQWTvyqdZ1qJ4l31FhRvB7GhVDnYRHv1y27jCJiB6vPrv0AQzgh
jVPXS03dswlkMI+ur2Lt3s8qVtdMD2M7Q5dmjHHuKuQvA2rg6iAf2raXOE9oAXQy
MQTgi3bF4s/8uuzgm8hmM+/Gz91sTKJCSQ2742okGQKBgQDvTgxXm+xxLk1DqHGZ
DEtplyl9fQ2qNSpzCgUtIdL3UyWFDRBDS2g9o+8Z8SSWUTiKlcrVU88vepVLduTk
g5cNF2W/qKg+ycRR76E+t6+ApnF13atEr2DCIrLq8nqwbG3ZsU/XD04MWI496/ov
4ZXpvTcyxxW/TRb259qJWWSE/QKBgQDfDTWWh/tWngkBOEMs0GaLLElkwIMmjOtm
CWplylna1vBUsct/lozTNIVrvVSlE41VeQq6TtpSVrEGhQ2KlFXow7iBHkRQkujl
8MmJJF/wF/6EQGvfvtg+7e9s8CD22P9Cf35cec+PPQA5Rw8j644OKnjyy8Q4sojg
xsIPHcVv9QKBgQCUO/CBRGDOKzRJOMpFV8xO+AgHZ7NTP+OvpwFV16Hq+mI/bLwq
M0e7BxVRKILVajJwBiHCy0uHyZM5T8ixlKG4xkmM01iErE8jwiBLzVS1iGS38jvp
LAnvt7bEurctGb1iH+eo/B4In8JcsRQlHMPUKhVLKu9ZtNMI1s4UTn9psQKBgBCj
sqC1KjnO9ksCAHjiXxP4zMzYU7BXiOQGxcosK0HZEPqwfMba20ySOXXNHPhnmf6L
VhKJ+V11HCWpXVY+NJ51o1j2ghAktX0Z1l8FuKZ3k8QX7jQ1z3n6VAcjbsIbdAdo
7WtGpwY/fbnIJEgAtYs2/ejW7J9yKiXije2EwgrVAoGBAIiZcGSxIs4biak00HmY
XXncJp8jBl9HdqrBH7wn9IuCRU4G2a1gLi0LTHcuIo4HMpMqXmrsuCMh8a9teCpP
ZEyVOb7bwmXfTJrL0iFThl/nXzvUyQ5J0/jXqBwIdQu4DbORAtjwRlZRxe05yrza
N8JEixv6MDQEx9NiIqpn+V6Y
-----END PRIVATE KEY-----`;
    const SELF_SIGNED_CERT = `-----BEGIN CERTIFICATE-----
MIIDHDCCAgSgAwIBAgIUCjr0jOOpgv0drL4OfEIp85UQ6mwwDQYJKoZIhvcNAQEL
BQAwFDESMBAGA1UEAwwJMTI3LjAuMC4xMCAXDTI2MDcxOTA0NDAxNloYDzIxMjYw
NjI1MDQ0MDE2WjAUMRIwEAYDVQQDDAkxMjcuMC4wLjEwggEiMA0GCSqGSIb3DQEB
AQUAA4IBDwAwggEKAoIBAQDQgVXO0KxbNqR8QpXVihSXYn/q9CkzT74dLRtDzYZn
hD89XhICg9vW6KhRbB7L6MTKQ0Lg501AC74fhkPrxEjgR6EHmUPiRizGZcb0h165
OoQEuQfkceNGmOnH4R+EZbrWdDeVkdtjuQdIdG0jM4ZWs1ibqfCxScO2QWcovEmx
RO/ZvISNWfzJCIIwr0SC3uC6dmgvj34ZSMNYkJww3G0de8wGG01QPUYBFol9e0iQ
ok5DmPrbnped4Ms1TWe+L4ws+EcFm9CNVPoX05POJqTVKbVNy8/sU/5zTiRS8E5r
28pTfUiijIFEyK5qQyE1T6C0kdB0PAGMhDPRZXMijfkhAgMBAAGjZDBiMB0GA1Ud
DgQWBBSYkNfOElpRlCq/zavOPLU9fIFgbzAfBgNVHSMEGDAWgBSYkNfOElpRlCq/
zavOPLU9fIFgbzAPBgNVHRMBAf8EBTADAQH/MA8GA1UdEQQIMAaHBH8AAAEwDQYJ
KoZIhvcNAQELBQADggEBAGKk+sZgU1OnjK/NObfqVcpdRdA4gP15Nn3kUvsU8H6m
A+gMgFwr20G+0uMsvxrWCBJwm/Q16XT/ctCIClRf98t3reu685h/fD/akLv0g/qo
FIgZqCVyMgOBWGLSdDIyNBQHs16ZcV178/WyHfobnMcmtNOQpVg6vDKawBGyopmI
nV5F0SDrn4lpQexUfJqikDj8VDgKEovDsSPdXJv9J2aJChqkeQHAexbbj3P+SDyr
MxT7pKQh7HN5ulX1fgCsf+VCiF/Sbd5QCkn4i4obIC95CU3MCOCQCiPo1B43HpHc
lOTTGqPpwFUbw2EMOOpFYuIyzGMIpUNMBjE2gvJiqFQ=
-----END CERTIFICATE-----`;

    // Pins the isTlsVerificationDisabled() branch of the dispatcher: the
    // env probe uses QWEN_TLS_INSECURE (read only by that helper) rather
    // than NODE_TLS_REJECT_UNAUTHORIZED, which Node's own TLS layer also
    // honors and would make the positive phase pass without our branch.
    //
    // 日本語
    // ディスパッチャーの isTlsVerificationDisabled() 分岐を固定する: 環境変数の確認には
    // NODE_TLS_REJECT_UNAUTHORIZED ではなく QWEN_TLS_INSECURE（このヘルパーだけが読む）を使う。
    // 前者は Node 自身の TLS 層も従うため、我々の分岐が無くても接続成功側のテストが通ってしまうからだ。
    it('honors the TLS-insecure switch for self-signed MCP endpoints', async () => {
      const https = await import('node:https');
      const srv = https.createServer(
        { key: SELF_SIGNED_KEY, cert: SELF_SIGNED_CERT },
        okHandler,
      );
      await withServer(srv, 'https', 'undici-tls-contract', async (post) => {
        // Default dispatcher: certificate verification stays ON.
        // 既定のディスパッチャー: 証明書の検証は有効のまま（自己署名なので接続は失敗する）。
        _resetMcpFetchDispatcherForTest();
        await expect(post()).rejects.toThrow();

        // TLS-insecure switch set when the dispatcher is (re)built: the
        // self-signed endpoint connects.
        // ディスパッチャーを（再）生成する時点で TLS 検証無効化スイッチが立っていれば、
        // 自己署名のエンドポイントに接続できる。
        vi.stubEnv('QWEN_TLS_INSECURE', '1');
        _resetMcpFetchDispatcherForTest();
        await expectOk(await post());
      });
    });
  });

  // 【補足】全テスト共通: モックの呼び出し記録を消し、終了時に偽タイマー・spyOn・環境変数を元に戻す。
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    process.env = ORIGINAL_ENV;
  });

  // 【補足】OAuth 認証が必要な時にユーザーへ示す案内文（対話セッションでは /mcp ダイアログ、
  // ヘッドレス/SDK では事前設定が必要）の文言を固定する。エラーメッセージの一部として多用される。
  describe('getMcpOAuthDialogInstruction', () => {
    it('builds an authenticate instruction for the named MCP server', () => {
      expect(getMcpOAuthDialogInstruction('authenticate', 'foo')).toBe(
        "In interactive Qwen Code sessions, open the /mcp dialog to authenticate with MCP server 'foo'. For headless or SDK usage, configure MCP OAuth with qwen mcp add --oauth-* or settings.json, then authenticate once in an interactive session before connecting.",
      );
    });

    it('builds a re-authenticate instruction for the named MCP server', () => {
      expect(getMcpOAuthDialogInstruction('re-authenticate', 'foo')).toBe(
        "In interactive Qwen Code sessions, open the /mcp dialog to re-authenticate with MCP server 'foo'. For headless or SDK usage, configure MCP OAuth with qwen mcp add --oauth-* or settings.json, then re-authenticate once in an interactive session before connecting.",
      );
    });
  });

  // 【補足】connectToMcpServer() の OAuth 関連の失敗経路を検証する。
  // SSE サーバー: 401 を受けた時、保存済みトークンの有無・有効性に応じて適切な案内付きエラーになること。
  // HTTP サーバー: 401 を受けたら OAuth 設定を自動検出（WWW-Authenticate の resource_metadata、無ければベース URL）し、
  // 認証してから Bearer トークン付きで再接続すること。各段階の失敗が「どこで失敗したか + 対処法」のメッセージになること。
  describe('connectToMcpServer', () => {
    afterEach(() => {
      vi.mocked(MCPOAuthProvider).mockReset();
      vi.mocked(MCPOAuthTokenStorage).mockReset();
    });

    const creds = () => ({ clientId: 'client-id' });
    const SSE_EXPIRED =
      "Stored OAuth tokens for SSE server 'sse-server' are expired or could not be refreshed. " +
      getMcpOAuthDialogInstruction('re-authenticate', 'sse-server');
    /** "<prefix> for server 'http-server'. <authenticate instruction>" （HTTP サーバー向けの「<接頭辞> + 認証案内」形式の期待メッセージを作る） */
    const httpGuidance = (prefix: string) =>
      `${prefix} for server 'http-server'. ` +
      getMcpOAuthDialogInstruction('authenticate', 'http-server');

    /** Makes the SDK client's connect() be `connect`. （SDK クライアントの connect() を指定のモックにする） */
    function mockConnect(connect: Mock) {
      mockSdkClient({
        connect,
        registerCapabilities: vi.fn(),
        setRequestHandler: vi.fn(),
        notification: vi.fn(),
      });
      return connect;
    }
    const connectSse = () =>
      connectToMcpServer(
        'sse-server',
        { url: 'http://test-server/sse' },
        false,
        workspace(),
      );
    const connectHttp = (config = { httpUrl: 'http://test-server/mcp' }) =>
      connectToMcpServer('http-server', config, false, workspace());

    /** Connects the SSE server through a 401 with these token-store mocks. （connect() が必ず 401 で失敗する状態で、指定のトークン保存モックを使い SSE サーバーへ接続する） */
    function sse401(getCredentials: Mock, provider?: Obj) {
      mockConnect(
        vi.fn().mockRejectedValue(new Error('HTTP 401 Unauthorized')),
      );
      mockTokenStorage(getCredentials);
      if (provider) mockOAuthProvider(provider);
      return connectSse();
    }

    /** HTTP server failing connect() once with `connectError`, then OAuth. （1 回目の connect() は `connectError` で失敗し、OAuth 後の 2 回目は成功する HTTP サーバーの準備） */
    function setupHttpOAuthRetry(connectError: Error) {
      const connect = mockConnect(
        vi
          .fn()
          .mockRejectedValueOnce(connectError)
          .mockResolvedValueOnce(undefined),
      );
      const getCredentials = mockTokenStorage(sequence(null, creds()));
      const { authenticate, getValidToken } = mockOAuthProvider({
        authenticate: vi.fn().mockResolvedValue(undefined),
        getValidToken: vi.fn().mockResolvedValue('access-token'),
      });
      const discoverOAuthConfig = mockDiscoveredOAuth(['mcp.read']);
      return {
        authenticate,
        connect,
        discoverOAuthConfig,
        getCredentials,
        getValidToken,
      };
    }
    const expectAuthenticated = (authenticate: Mock) =>
      expect(authenticate).toHaveBeenCalledWith(
        'http-server',
        {
          enabled: true,
          authorizationUrl: 'https://auth.example/authorize',
          tokenUrl: 'https://auth.example/token',
          scopes: ['mcp.read'],
        },
        'http://test-server/mcp',
      );

    // 【補足】保存済みトークンを付けて接続したのに 401 → 「トークンが拒否された、再認証せよ」と案内すること。
    it('reports rejected stored OAuth tokens for SSE servers', async () => {
      await expect(
        sse401(vi.fn().mockResolvedValue(creds()), {
          getValidToken: vi.fn().mockResolvedValue('stored-token'),
        }),
      ).rejects.toThrow(
        "Stored OAuth token for SSE server 'sse-server' was rejected. " +
          getMcpOAuthDialogInstruction('re-authenticate', 'sse-server'),
      );
    });

    // 【補足】以下 4 件: トークンが期限切れ・更新不能・検証時に例外・再読込で消失/破損、のいずれでも
    // 同じ「期限切れまたは更新できない（SSE_EXPIRED）」案内になり、原因はログに残ること。
    it('reports unusable stored OAuth tokens for SSE servers', async () => {
      await expect(
        sse401(sequence(creds(), creds(), null), {
          getValidToken: vi.fn().mockResolvedValue(null),
        }),
      ).rejects.toThrow(SSE_EXPIRED);
    });

    it('reports unusable SSE OAuth tokens when token validation fails', async () => {
      const getValidToken = vi
        .fn()
        .mockResolvedValueOnce(null)
        .mockRejectedValue(new Error('Token store unavailable'));

      await expect(
        sse401(sequence(creds(), creds(), creds()), { getValidToken }),
      ).rejects.toThrow(SSE_EXPIRED);
      expect(mockDebugLogger.error).toHaveBeenCalledWith(
        "Failed to validate stored OAuth token for SSE server 'sse-server': Token store unavailable",
      );
      expect(mockDebugLogger.warn).toHaveBeenCalledWith(SSE_EXPIRED);
    });

    it('logs unusable SSE OAuth tokens when stored credentials disappear', async () => {
      await expect(sse401(sequence(creds(), null))).rejects.toThrow(
        SSE_EXPIRED,
      );
      expect(mockDebugLogger.warn).toHaveBeenCalledWith(SSE_EXPIRED);
    });

    it('reports SSE OAuth guidance when credentials fail to re-read after 401', async () => {
      await expect(
        sse401(sequence(creds(), creds(), new Error('Corrupt token file'))),
      ).rejects.toThrow(SSE_EXPIRED);
      expect(mockDebugLogger.error).toHaveBeenCalledWith(
        "Failed to re-read stored OAuth credentials for SSE server 'sse-server' after 401: Corrupt token file",
      );
      expect(mockDebugLogger.warn).toHaveBeenCalledWith(SSE_EXPIRED);
    });

    // 【補足】トークンが一切無い SSE サーバーで 401 → 「OAuth 未設定、認証せよ」と案内すること。
    it('reports missing OAuth configuration for SSE servers without stored credentials', async () => {
      await expect(sse401(vi.fn().mockResolvedValue(null))).rejects.toThrow(
        "401 error received for SSE server 'sse-server' without OAuth configuration. " +
          getMcpOAuthDialogInstruction('authenticate', 'sse-server'),
      );
    });

    // 【補足】接続前のトークン事前読み込みが失敗しても、警告ログだけ出して接続は続行すること（読めないことは致命的でない）。
    it('continues connecting when the SSE OAuth credential pre-read fails', async () => {
      const connect = mockConnect(vi.fn());
      mockTokenStorage(
        vi
          .fn()
          .mockRejectedValueOnce(new Error('Corrupt token file'))
          .mockResolvedValue(null),
      );

      await expect(connectSse()).resolves.toBeDefined();
      expect(connect).toHaveBeenCalledOnce();
      expect(mockDebugLogger.warn).toHaveBeenCalledWith(
        "Failed to pre-read stored OAuth credentials for SSE server 'sse-server': Corrupt token file",
      );
    });

    // 【補足】ここから HTTP サーバーの自動 OAuth。OAuth 設定を検出できない（null）場合は案内付きで失敗すること。
    it('reports OAuth guidance when automatic OAuth handling fails', async () => {
      mockConnect(
        vi
          .fn()
          .mockRejectedValue(
            new Error(
              'HTTP 401 Unauthorized\nwww-authenticate: Bearer realm="example", resource_metadata="https://example.com/.well-known/oauth-protected-resource"',
            ),
          ),
      );
      noStoredCredentials();
      vi.spyOn(OAuthUtils, 'discoverOAuthConfig').mockResolvedValue(null);
      const oauthMessage = httpGuidance('Failed to handle automatic OAuth');

      await expect(connectHttp()).rejects.toThrow(oauthMessage);
      expect(mockDebugLogger.error).toHaveBeenCalledWith(oauthMessage);
    });

    // 【補足】エラーに WWW-Authenticate が含まれない場合: サーバーに直接問い合わせて 401 を確認し、
    // ベース URL（http://test-server）から OAuth 設定を検出 → 認証 → 2 回目の接続では
    // Authorization: Bearer ヘッダー付きのトランスポートで接続されること。
    it('retries HTTP connections after base-url OAuth discovery without www-authenticate', async () => {
      const { authenticate, connect, discoverOAuthConfig, getValidToken } =
        setupHttpOAuthRetry(
          new Error(
            'Streamable HTTP error: Error POSTing to endpoint: {"error":"unauthorized"}',
          ),
        );
      stubGlobalFetch(401);

      await expect(connectHttp()).resolves.toBeDefined();

      expect(discoverOAuthConfig).toHaveBeenCalledWith('http://test-server');
      expectAuthenticated(authenticate);
      expect(getValidToken).toHaveBeenCalledWith('http-server', creds());
      expect(connect).toHaveBeenCalledTimes(2);
      const oauthTransport = connect.mock.calls[1][0] as {
        _requestInit?: { headers?: Record<string, string> };
      };
      expect(oauthTransport._requestInit?.headers).toMatchObject({
        Authorization: 'Bearer access-token',
      });
    });

    // 【補足】WWW-Authenticate はあるが resource_metadata が無い場合も、ベース URL からの検出にフォールバックすること。
    it('falls back to base-url OAuth discovery when www-authenticate lacks resource metadata', async () => {
      const { authenticate, connect, discoverOAuthConfig } =
        setupHttpOAuthRetry(
          new Error(
            'HTTP 401 Unauthorized\nwww-authenticate: Bearer realm="example"',
          ),
        );

      await expect(connectHttp()).resolves.toBeDefined();

      expect(discoverOAuthConfig).toHaveBeenCalledWith('http://test-server');
      expectAuthenticated(authenticate);
      expect(connect).toHaveBeenCalledTimes(2);
    });

    // 【補足】以下 3 件: OAuth 検出後の各段階（トランスポート生成・トークン取得・保存済み資格情報の取得）が
    // 失敗した場合、それぞれ固有の接頭辞 + 認証案内のエラーになり、同じ文言がエラーログにも出ること。
    // この 1 件目は getValidToken の中で設定の URL を壊し、トランスポート生成を失敗させている。
    it('reports OAuth guidance when post-discovery transport creation fails', async () => {
      const config = { httpUrl: 'http://test-server/mcp' };
      const { connect, discoverOAuthConfig, getValidToken } =
        setupHttpOAuthRetry(new Error('HTTP 401 Unauthorized'));
      stubGlobalFetch(401);
      getValidToken.mockImplementation(async () => {
        config.httpUrl = 'not a valid URL';
        return 'access-token';
      });
      const oauthMessage = httpGuidance('Failed to create OAuth transport');

      await expect(connectHttp(config)).rejects.toThrow(oauthMessage);

      expect(discoverOAuthConfig).toHaveBeenCalledWith('http://test-server');
      expect(connect).toHaveBeenCalledTimes(1);
      expect(mockDebugLogger.error).toHaveBeenCalledWith(oauthMessage);
    });

    it('reports OAuth guidance when post-discovery token lookup fails', async () => {
      const { getValidToken } = setupHttpOAuthRetry(
        new Error('HTTP 401 Unauthorized'),
      );
      stubGlobalFetch(401);
      getValidToken.mockResolvedValue(null);
      const oauthMessage = httpGuidance('Failed to get OAuth token');

      await expect(connectHttp()).rejects.toThrow(oauthMessage);

      expect(mockDebugLogger.error).toHaveBeenCalledWith(oauthMessage);
    });

    it('reports OAuth guidance when post-discovery credentials are unavailable', async () => {
      const { getCredentials } = setupHttpOAuthRetry(
        new Error('HTTP 401 Unauthorized'),
      );
      stubGlobalFetch(401);
      getCredentials.mockReset();
      getCredentials.mockResolvedValue(null);
      const oauthMessage = httpGuidance('Failed to get stored credentials');

      await expect(connectHttp()).rejects.toThrow(oauthMessage);

      expect(mockDebugLogger.error).toHaveBeenCalledWith(oauthMessage);
    });

    // 【補足】OAuth 設定の検出自体が例外（タイムアウト等）になった場合、元のエラー内容を含めて案内付きで包むこと。
    it('wraps OAuth discovery errors with remediation guidance', async () => {
      mockConnect(
        vi.fn().mockRejectedValue(new Error('HTTP 401 Unauthorized')),
      );
      noStoredCredentials();
      stubGlobalFetch(404);
      vi.spyOn(OAuthUtils, 'discoverOAuthConfig').mockRejectedValue(
        new Error('Discovery timed out'),
      );
      const oauthMessage =
        httpGuidance('OAuth discovery failed') +
        ' Original error: Discovery timed out';

      await expect(connectHttp()).rejects.toThrow(oauthMessage);
      expect(mockDebugLogger.error).toHaveBeenCalledWith(oauthMessage);
    });
  });

  // 【補足】McpClient クラス（1 つの MCP サーバーとの接続を表す）のテスト群。接続・発見・エラー処理・状態遷移など多数。
  describe('McpClient', () => {
    // 【補足】古いサーバーが任意メソッドに「Method not found（-32601）」を HTTP 400/404/405/422/501 で返すと、
    // トランスポートが onerror に通知してくる。これは「そのメソッドに非対応」というだけで接続自体は健全なので、
    // CONNECTED のまま維持すべき（切断すると使えるツールまで使えなくなる）。HTTP / SSE 両形式のエラーで検証する。
    it.each(
      ([400, 404, 405, 422, 501] as const).flatMap((status) => [
        {
          status,
          transport: 'structured HTTP status',
          makeError: () => legacyOptionalMethodTransportError(status),
        },
        {
          status,
          transport: 'legacy SSE error message',
          makeError: () => legacyOptionalMethodSseTransportError(status),
        },
      ]),
    )(
      'does not disconnect for a legacy HTTP -32601 optional-method response from $transport with status $status',
      async ({ makeError }) => {
        const mockedClient = {
          connect: vi.fn(),
          registerCapabilities: vi.fn(),
          setRequestHandler: vi.fn(),
          getInstructions: vi.fn(),
          onerror: undefined as ((error: Error) => void) | undefined,
        };
        vi.mocked(ClientLib.Client).mockReturnValue(
          mockedClient as unknown as ClientLib.Client,
        );
        vi.spyOn(SdkClientStdioLib, 'StdioClientTransport').mockReturnValue(
          {} as SdkClientStdioLib.StdioClientTransport,
        );

        const serverName = 'legacy-optional-method-server';
        const client = new McpClient(
          serverName,
          { command: 'test-command' },
          {} as ToolRegistry,
          {} as PromptRegistry,
          {
            getDirectories: vi.fn().mockReturnValue([]),
          } as unknown as WorkspaceContext,
          false,
        );
        await client.connect();

        mockedClient.onerror?.(makeError());

        expect(client.getStatus()).toBe(MCPServerStatus.CONNECTED);
        expect(getMCPServerStatus(serverName)).toBe(MCPServerStatus.CONNECTED);
        removeMCPServerStatus(serverName);
      },
    );

    it.each([
      {
        description: 'an unrelated transport error',
        error: () => new Error('ECONNRESET'),
      },
      {
        description: 'a JSON-RPC session-not-found response',
        error: () => legacyOptionalMethodTransportError(400, -32001),
      },
      {
        description: 'a method-not-found response with HTTP 401',
        error: () => legacyOptionalMethodTransportError(401),
      },
      {
        description: 'a method-not-found response with HTTP 403',
        error: () => legacyOptionalMethodTransportError(403),
      },
      {
        description: 'a legacy SSE method-not-found response with HTTP 401',
        error: () => legacyOptionalMethodSseTransportError(401),
      },
      {
        description: 'a legacy SSE method-not-found response without a status',
        error: () => legacyOptionalMethodSseTransportError(),
      },
      {
        description: 'peer-controlled HTTP metadata on a JSON-RPC error',
        error: () =>
          Object.assign(new Error('Unsupported method'), {
            code: -32601,
            data: {
              status: 404,
              text: JSON.stringify({
                jsonrpc: '2.0',
                error: { code: -32601 },
                id: null,
              }),
            },
          }),
      },
      {
        description: 'an allowlisted legacy SSE status with an HTML body',
        error: () =>
          legacyOptionalMethodSseTransportError(
            400,
            -32601,
            '<html>route not found</html>',
          ),
      },
      {
        description: 'an allowlisted legacy SSE status with malformed JSON',
        error: () =>
          legacyOptionalMethodSseTransportError(400, -32601, '{"jsonrpc":'),
      },
      {
        description:
          'an allowlisted legacy SSE status without a JSON-RPC version',
        error: () =>
          legacyOptionalMethodSseTransportError(
            400,
            -32601,
            JSON.stringify({ error: { code: -32601 } }),
          ),
      },
      {
        description: 'a peer-controlled HTTP_STATUS marker under HTTP 401',
        error: () =>
          legacyOptionalMethodSseTransportError(
            401,
            -32601,
            JSON.stringify({
              jsonrpc: '2.0',
              error: {
                code: -32601,
                message: 'Method not found HTTP_STATUS/400',
              },
              id: null,
            }),
          ),
      },
    ])('still disconnects for $description', async ({ error }) => {
      // 【補足】上の「切断しない」判定が広すぎないことの裏返しのテスト。無関係なネットワークエラー、
      // セッション消失（-32001）、認証系ステータス（401/403）、ステータス不明、サーバーが自由に
      // 書き換えられるメタデータ（偽の status や HTTP_STATUS マーカー）、JSON-RPC として不正な本文などは、
      // 「単なる非対応メソッド」と断定できないので従来どおり DISCONNECTED にすること。
      // サーバー側の細工で切断判定を回避されないための、セキュリティ寄りの検証でもある。
      const mockedClient = {
        connect: vi.fn(),
        registerCapabilities: vi.fn(),
        setRequestHandler: vi.fn(),
        getInstructions: vi.fn(),
        onerror: undefined as ((error: Error) => void) | undefined,
      };
      vi.mocked(ClientLib.Client).mockReturnValue(
        mockedClient as unknown as ClientLib.Client,
      );
      vi.spyOn(SdkClientStdioLib, 'StdioClientTransport').mockReturnValue(
        {} as SdkClientStdioLib.StdioClientTransport,
      );

      const serverName = 'unrelated-transport-error-server';
      const client = new McpClient(
        serverName,
        { command: 'test-command' },
        {} as ToolRegistry,
        {} as PromptRegistry,
        {
          getDirectories: vi.fn().mockReturnValue([]),
        } as unknown as WorkspaceContext,
        false,
      );
      await client.connect();

      mockedClient.onerror?.(error());

      expect(client.getStatus()).toBe(MCPServerStatus.DISCONNECTED);
      expect(getMCPServerStatus(serverName)).toBe(MCPServerStatus.DISCONNECTED);
      removeMCPServerStatus(serverName);
    });

    // 【補足】connectAndDiscover()（接続 + 発見を一括で行う単体経路）でも、任意メソッドの -32601 エラーで
    // 切断されないこと。request() は同期的に onerror を呼んで失敗し、listTools() は非同期（setTimeout）で onerror を
    // 呼ぶ — どちらのタイミングでも CONNECTED が維持され、その後の本物の ECONNRESET ではきちんと切断されることを確認する。
    it('keeps standalone discovery connected for a legacy -32601 error', async () => {
      const methodNotFoundTransportError =
        legacyOptionalMethodSseTransportError(
          400,
          -32601,
          JSON.stringify({
            jsonrpc: '2.0',
            error: { code: -32601, message: 'Unsupported method' },
            id: null,
          }),
        );
      const mockedClient = {
        connect: vi.fn(),
        registerCapabilities: vi.fn(),
        setRequestHandler: vi.fn(),
        getServerCapabilities: vi.fn().mockReturnValue({}),
        getInstructions: vi.fn(),
        close: vi.fn(),
        onerror: undefined as ((error: Error) => void) | undefined,
        request: vi.fn(),
        listTools: vi.fn(),
      };
      mockedClient.request.mockImplementation(async () => {
        mockedClient.onerror?.(methodNotFoundTransportError);
        throw methodNotFoundTransportError;
      });
      mockedClient.listTools.mockImplementation(async () => {
        setTimeout(() => {
          mockedClient.onerror?.(methodNotFoundTransportError);
        }, 0);
        return { tools: [{ name: 'healthy-tool' }] };
      });
      vi.mocked(ClientLib.Client).mockReturnValue(
        mockedClient as unknown as ClientLib.Client,
      );
      vi.spyOn(SdkClientStdioLib, 'StdioClientTransport').mockReturnValue(
        {} as SdkClientStdioLib.StdioClientTransport,
      );
      vi.mocked(GenAiLib.mcpToTool).mockReturnValue({
        tool: () =>
          Promise.resolve({
            functionDeclarations: [{ name: 'healthy-tool' }],
          }),
      } as unknown as GenAiLib.CallableTool);

      const serverName = 'standalone-legacy-optional-method-server';
      await connectAndDiscover(
        serverName,
        { command: 'test-command' },
        { registerTool: vi.fn() } as unknown as ToolRegistry,
        { registerPrompt: vi.fn() } as unknown as PromptRegistry,
        false,
        {
          getDirectories: vi.fn().mockReturnValue([]),
          onDirectoriesChanged: vi.fn().mockReturnValue(vi.fn()),
        } as unknown as WorkspaceContext,
        cfgWithResources(),
      );
      await new Promise<void>((resolve) => setTimeout(resolve, 0));

      expect(getMCPServerStatus(serverName)).toBe(MCPServerStatus.CONNECTED);
      mockedClient.onerror?.(new Error('ECONNRESET'));
      expect(getMCPServerStatus(serverName)).toBe(MCPServerStatus.DISCONNECTED);
      removeMCPServerStatus(serverName);
    });

    // 【補足】SDK のエラーに 401 というステータスが含まれない場合の回復フロー:
    //   1. connect() 失敗の時点では OAuth 要否を決めつけない（fetch もしない）
    //   2. probeMcpServerForOAuth() が HEAD リクエスト（設定済みヘッダー付き・リダイレクト非追従）で 401 を確認する。
    //      同時に 2 回呼ばれても実際の HEAD は 1 回だけ（重複排除）
    //   3. attemptAutomaticMcpOAuth(..., false)（ブラウザ認証を許可しない）では認証しない
    //   4. 許可あり（true）で同時 2 回呼んでも認証は 1 回だけ。その後の再接続が成功し、OAuth 必要フラグは消える
    it('recovers HTTP connections when the SDK omits the 401 status', async () => {
      const { connect } = mockClient({
        connect: vi
          .fn()
          .mockRejectedValueOnce(
            new Error(
              'Streamable HTTP error: Error POSTing to endpoint: {"error":"unauthorized"}',
            ),
          )
          .mockResolvedValueOnce(undefined),
      });
      mockTokenStorage(sequence(null, { clientId: 'client-id' }));
      const { authenticate } = mockOAuthProvider({
        authenticate: vi.fn().mockResolvedValue(undefined),
        getValidToken: vi.fn().mockResolvedValue('access-token'),
      });
      mockDiscoveredOAuth(['mcp.read']);
      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValue(
          challenge401(
            'https://example.com/.well-known/oauth-protected-resource',
          ),
        );
      const serverName = 'active-http-oauth-server';
      const serverConfig = {
        httpUrl: 'https://example.com/mcp',
        headers: { 'X-Tenant': 'tenant-a' },
      };
      const client = clientInWorkspace(serverName, serverConfig);
      await expect(client.connect()).rejects.toThrow('unauthorized');

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(mcpServerRequiresOAuth.has(serverName)).toBe(false);

      await expect(
        Promise.all([
          probeMcpServerForOAuth(serverName, serverConfig),
          probeMcpServerForOAuth(serverName, serverConfig),
        ]),
      ).resolves.toEqual([true, true]);

      expect(fetchSpy).toHaveBeenCalledWith(
        'https://example.com/mcp',
        expect.objectContaining({
          method: 'HEAD',
          headers: expect.objectContaining({ 'X-Tenant': 'tenant-a' }),
          redirect: 'manual',
        }),
      );
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(mcpServerRequiresOAuth.get(serverName)).toBe(true);
      expect(authenticate).not.toHaveBeenCalled();

      await expect(
        attemptAutomaticMcpOAuth(serverName, serverConfig, false),
      ).resolves.toBe(false);
      expect(authenticate).not.toHaveBeenCalled();

      await expect(
        Promise.all([
          attemptAutomaticMcpOAuth(serverName, serverConfig, true),
          attemptAutomaticMcpOAuth(serverName, serverConfig, true),
        ]),
      ).resolves.toEqual([true, true]);
      await expect(client.connect()).resolves.toBeUndefined();

      expect(authenticate).toHaveBeenCalledOnce();
      expect(connect).toHaveBeenCalledTimes(2);
      expect(client.getStatus()).toBe(MCPServerStatus.CONNECTED);
      expect(mcpServerRequiresOAuth.has(serverName)).toBe(false);
    });

    // 【補足】SDK のエラーには「401」しか残らなくても、互換 fetch が通信時に捕捉した WWW-Authenticate の
    // resource_metadata URL を保持し、それを使って OAuth 設定を検出すること（追加の probe 通信はしない）。
    it('preserves a captured OAuth challenge when the SDK error only reports 401', async () => {
      const serverName = 'status-only-http-oauth-server';
      const serverConfig = { httpUrl: 'https://example.com/mcp' };
      const resourceMetadataUrl =
        'https://example.com/.well-known/oauth-protected-resource';
      // The MCP transport uses a dedicated undici fetch (#7147); stub it via
      // the test seam instead of globalThis.fetch.
      // MCP のトランスポートは専用の undici fetch を使う（#7147）ので、globalThis.fetch ではなく
      // テスト用の差し込み口（_setMcpFetchForTest）でスタブ化する。
      const fetchSpy = vi
        .fn()
        .mockResolvedValue(challenge401(resourceMetadataUrl));
      _setMcpFetchForTest(fetchSpy as unknown as typeof fetch);
      mockClient({
        connect: vi.fn().mockImplementation(async (transport: unknown) => {
          const transportFetch = (transport as { _fetch: typeof fetch })._fetch;
          await transportFetch(serverConfig.httpUrl, { method: 'POST' });
          throw new Error('Streamable HTTP error: HTTP 401 Unauthorized');
        }),
      });
      noStoredCredentials();
      const { authenticate } = mockOAuthProvider({
        authenticate: vi.fn().mockResolvedValue(undefined),
      });
      const discoverOAuthConfig = mockDiscoveredOAuth();
      const client = clientInWorkspace(serverName, serverConfig);

      await expect(client.connect()).rejects.toThrow('HTTP 401 Unauthorized');
      await expect(
        attemptAutomaticMcpOAuth(serverName, serverConfig, true),
      ).resolves.toBe(true);

      expect(discoverOAuthConfig).toHaveBeenCalledWith(resourceMetadataUrl);
      expect(authenticate).toHaveBeenCalledOnce();
      expect(fetchSpy).toHaveBeenCalledOnce();
    });

    // 【補足】403（スコープ不足）など 401 以外の失敗は OAuth 必要とは判定せず、事前に立っていたフラグも消すこと。
    it('does not classify a non-401 HTTP failure as OAuth', async () => {
      mockClient({
        connect: vi
          .fn()
          .mockRejectedValue(
            new Error(
              'HTTP 403 Forbidden\nwww-authenticate: Bearer error="insufficient_scope"',
            ),
          ),
      });
      noStoredCredentials();
      stubGlobalFetch(503);
      const serverName = 'active-http-non-oauth-server';
      const client = clientInWorkspace(serverName, {
        httpUrl: 'https://example.com/mcp',
      });
      mcpServerRequiresOAuth.set(serverName, true);

      await expect(client.connect()).rejects.toThrow('HTTP 403 Forbidden');

      await expect(
        probeMcpServerForOAuth(serverName, {
          httpUrl: 'https://example.com/mcp',
        }),
      ).resolves.toBe(false);

      expect(mcpServerRequiresOAuth.has(serverName)).toBe(false);
    });

    // 【補足】ブラウザを開く OAuth 認証は複数サーバー間で直列化（同時に 1 つだけ）すること。ブラウザのタブが
    // 一斉に開いてユーザーが混乱するのを防ぐ。また OAuth 必要フラグは URL 単位なので、同名でも URL が違う設定では
    // 認証しない（false）こと。
    it('serializes browser OAuth across servers and isolates requirements by URL', async () => {
      const firstConfig = { httpUrl: 'https://first.example/mcp' };
      const secondConfig = { httpUrl: 'https://second.example/mcp' };
      await probeMcpServerForOAuth('queued-first', firstConfig, unauthorized());
      await probeMcpServerForOAuth(
        'queued-second',
        secondConfig,
        unauthorized(),
      );
      mockDiscoveredOAuth();
      let activeAuthentications = 0;
      let maxActiveAuthentications = 0;
      const { authenticate } = mockOAuthProvider({
        authenticate: vi.fn().mockImplementation(async () => {
          activeAuthentications += 1;
          maxActiveAuthentications = Math.max(
            maxActiveAuthentications,
            activeAuthentications,
          );
          await new Promise((resolve) => setTimeout(resolve, 10));
          activeAuthentications -= 1;
        }),
      });

      await expect(
        attemptAutomaticMcpOAuth(
          'queued-first',
          { httpUrl: 'https://other.example/mcp' },
          true,
        ),
      ).resolves.toBe(false);
      await expect(
        Promise.all([
          attemptAutomaticMcpOAuth('queued-first', firstConfig, true),
          attemptAutomaticMcpOAuth('queued-second', secondConfig, true),
        ]),
      ).resolves.toEqual([true, true]);

      expect(authenticate).toHaveBeenCalledTimes(2);
      expect(maxActiveAuthentications).toBe(1);
    });

    // 【補足】ユーザーがブラウザで認証を完了しないなど authenticate() が終わらない場合でも、60 秒でタイムアウトして
    // false を返すこと。そうしないとサーバー発見全体が永久に完了しない。
    it('times out automatic OAuth so discovery can settle', async () => {
      vi.useFakeTimers();
      const serverName = 'hanging-oauth-server';
      const serverConfig = { httpUrl: 'https://hanging.example/mcp' };
      await probeMcpServerForOAuth(serverName, serverConfig, unauthorized());
      mockDiscoveredOAuth();
      mockOAuthProvider({
        authenticate: vi.fn(() => new Promise(() => undefined)),
      });

      const recovery = attemptAutomaticMcpOAuth(serverName, serverConfig, true);
      await vi.advanceTimersByTimeAsync(60_000);

      await expect(recovery).resolves.toBe(false);
    });

    // 【補足】probe（HEAD）の応答待ちの間に clearOAuthState() で状態が消去された場合、遅れて届いた 401 で
    // OAuth 必要フラグを復活させないこと（古い結果による競合状態の防止）。
    it('ignores stale OAuth probe results after the requirement is cleared', async () => {
      let resolveProbe!: (response: Response) => void;
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockReturnValue(
        new Promise<Response>((resolve) => {
          resolveProbe = resolve;
        }),
      );
      const serverName = 'cleared-oauth-probe-server';
      const serverConfig = { httpUrl: 'https://example.com/mcp' };
      mockClient({
        connect: vi.fn().mockRejectedValue(new Error('unauthorized')),
      });
      noStoredCredentials();
      const client = clientInWorkspace(serverName, serverConfig);
      await expect(client.connect()).rejects.toThrow('unauthorized');

      const probe = probeMcpServerForOAuth(serverName, serverConfig);
      client.clearOAuthState();
      resolveProbe(new Response(null, { status: 401 }));

      await expect(probe).resolves.toBe(false);
      expect(fetchSpy).toHaveBeenCalledOnce();
      expect(mcpServerRequiresOAuth.has(serverName)).toBe(false);
    });

    // 【補足】同じサーバー名で URL 違いの OAuth 必要記録が 2 つある場合、clearOAuthState() は自分の URL の分だけ消し、
    // 両方消えた時点で初めてサーバー名単位のマーカーが消えること。
    it('clears only the matching URL from the name-level OAuth marker', async () => {
      const serverName = 'shared-name-oauth-server';
      const firstConfig = { httpUrl: 'https://first.example/mcp' };
      const secondConfig = { httpUrl: 'https://second.example/mcp' };
      await probeMcpServerForOAuth(serverName, firstConfig, unauthorized());
      await probeMcpServerForOAuth(serverName, secondConfig, unauthorized());
      const firstClient = newClient(serverName, firstConfig);
      const secondClient = newClient(serverName, secondConfig);

      firstClient.clearOAuthState();
      expect(mcpServerRequiresOAuth.get(serverName)).toBe(true);

      secondClient.clearOAuthState();
      expect(mcpServerRequiresOAuth.has(serverName)).toBe(false);
    });

    // 【補足】ここから discover()（ツール・プロンプト・リソースの発見）の基本動作。
    // mcpToTool（@google/genai）でツール定義の変換が 1 回行われること。
    it('should discover tools', async () => {
      mockStdioClient({
        discover: vi.fn(),
        disconnect: vi.fn(),
        getStatus: vi.fn(),
      });
      const mockedMcpToTool = vi.mocked(GenAiLib.mcpToTool).mockReturnValue({
        tool: () => ({ functionDeclarations: [{ name: 'testFunction' }] }),
      } as unknown as GenAiLib.CallableTool);
      const client = await connectedClient('test-server', undefined, toolReg());
      await client.discover(cfgWithResources());
      expect(mockedMcpToTool).toHaveBeenCalledOnce();
    });

    // 【補足】初期化時にサーバーが返す instructions（LLM 向けの使い方の指示文）を保持し、後で取り出せること。
    it('stores server instructions returned during initialization', async () => {
      mockStdioClient({
        getInstructions: vi.fn().mockReturnValue('Use concise replies.'),
      });

      const client = await connectedClient(
        'test-server',
        undefined,
        toolReg(),
        undefined,
        workspace(false),
      );

      expect(client.getInstructions()).toBe('Use concise replies.');
    });

    /** A connected 'srv' client whose SDK client is `extra`; reads res://doc. （SDK クライアントを `extra` にした接続済みの 'srv' クライアントで res://doc を読む） */
    async function readDoc<T extends Obj>(extra: T) {
      const mockedClient = mockStdioClient(extra);
      const client = await connectedClient('srv');
      const result = await client.readResource('res://doc');
      return {
        mockedClient,
        text: (result.contents[0] as { text: string }).text,
      };
    }
    const docContents = (text: string) =>
      vi.fn().mockResolvedValue({ contents: [{ uri: 'res://doc', text }] });
    // 【補足】SDK の汎用 request() で resources/read を直接送った場合の期待引数（型付きヘルパーを経由しない経路）。
    const rawReadCall = [
      { method: 'resources/read', params: { uri: 'res://doc' } },
      expect.anything(),
      undefined,
    ];

    it('readResource does not gate on the resources capability (lenient read)', async () => {
      // Regression guard for the discover/read parity bug: a server that
      // answers resources/read but under-declares the `resources` capability
      // must still be readable (matching the lenient `listMcpResources`).
      // 発見と読み取りの挙動不一致バグに対する回帰防止: resources/read には応答するが `resources`
      // ケイパビリティの宣言が不十分なサーバーでも、読み取れなければならない（寛容な `listMcpResources` と揃える）。
      const { mockedClient, text } = await readDoc({
        getServerCapabilities: vi.fn().mockReturnValue({}), // not declared （宣言なし）
        request: docContents('BODY'),
      });
      expect(mockedClient.request).toHaveBeenCalledWith(...rawReadCall);
      expect(text).toBe('BODY');
    });

    // 【補足】modern セッションかつ resources 宣言ありなら、SDK のキャッシュ対応ヘルパー readResource() を使うこと。
    it('readResource uses the cache-aware helper for modern sessions', async () => {
      const { mockedClient, text } = await readDoc({
        getProtocolEra: vi.fn().mockReturnValue('modern'),
        getServerCapabilities: vi.fn().mockReturnValue({ resources: {} }),
        readResource: docContents('BODY'),
      });
      expect(mockedClient.readResource).toHaveBeenCalledWith(
        { uri: 'res://doc' },
        undefined,
      );
      expect(text).toBe('BODY');
    });

    // 【補足】modern でも resources を宣言していなければ、型付きヘルパー（宣言を要求する）ではなく生の request() に戻ること。
    it('readResource falls back to a raw request when a modern server omits resources', async () => {
      const { mockedClient, text } = await readDoc({
        getProtocolEra: vi.fn().mockReturnValue('modern'),
        getServerCapabilities: vi.fn().mockReturnValue({}),
        readResource: docContents('TYPED'),
        request: docContents('BODY'),
      });
      expect(mockedClient.readResource).not.toHaveBeenCalled();
      expect(mockedClient.request).toHaveBeenCalledWith(...rawReadCall);
      expect(text).toBe('BODY');
    });

    // 【補足】パラメータに type が無い（スキーマが不完全な）ツールでも捨てずに登録すること。
    // 現実の MCP サーバーにはスキーマが雑なものが多く、厳しく弾くと使えるツールが減るため。
    it('should not skip tools even if a parameter is missing a type', async () => {
      mockStdioClient({
        discover: vi.fn(),
        disconnect: vi.fn(),
        getStatus: vi.fn(),
        tool: vi.fn(),
      });
      const withParam = (name: string, param1: Obj) => ({
        name,
        parametersJsonSchema: { type: 'object', properties: { param1 } },
      });
      mockToolDecls(
        withParam('validTool', { type: 'string' }),
        withParam('invalidTool', { description: 'a param with no type' }),
      );
      const toolRegistry = toolReg();
      const client = await connectedClient(
        'test-server',
        undefined,
        toolRegistry,
      );
      await client.discover(cfgWithResources());
      expect(toolRegistry.registerTool).toHaveBeenCalledTimes(2);
    });

    // 【補足】プロンプト取得が失敗し、ツールも 0 個なら「何も見つからない」エラーで discover() 全体が失敗すること。
    it('should handle errors when discovering prompts', async () => {
      mockStdioClient({
        discover: vi.fn(),
        disconnect: vi.fn(),
        getStatus: vi.fn(),
        getServerCapabilities: vi.fn().mockReturnValue({ prompts: {} }),
        request: vi.fn().mockRejectedValue(new Error('Test error')),
      });
      mockToolDecls();
      const client = await connectedClient('test-server');
      await expect(client.discover(cfgWithResources())).rejects.toThrow(
        'No prompts, tools, or resources found on the server.',
      );
    });

    it('flips status to DISCONNECTED when discover() throws', async () => {
      // `Config.getFailedMcpServerNames()` filters by `status !== CONNECTED`,
      // so a server that connects but whose `discover()` then crashes (e.g.
      // tools/list rejects, or the "no prompts or tools found" guard fires)
      // must be marked DISCONNECTED before the error propagates. Otherwise it
      // stays CONNECTED in the global registry, the non-interactive failure
      // banner omits it, and the Footer's MCP health pill counts it healthy.
      //
      // 日本語
      // `Config.getFailedMcpServerNames()` は `status !== CONNECTED` で絞り込むので、接続には成功したが
      // その後の `discover()` が落ちたサーバー（例: tools/list が reject、または「プロンプトもツールも無い」
      // ガードが発動）は、エラーが伝播する前に DISCONNECTED にしなければならない。さもないとグローバルな
      // レジストリで CONNECTED のまま残り、非対話モードの失敗バナーに載らず、フッターの MCP ヘルス表示でも
      // 健全と数えられてしまう。
      mockStdioClient({
        discover: vi.fn(),
        disconnect: vi.fn(),
        getStatus: vi.fn(),
        getServerCapabilities: vi.fn().mockReturnValue({ prompts: {} }),
        request: vi.fn().mockRejectedValue(new Error('tools/list crashed')),
        close: vi.fn(),
      });
      mockToolDecls();
      const serverName = `discover-error-${Date.now()}`;
      const client = await connectedClient(serverName);
      // Sanity: connect succeeded, so CONNECTED before the discover failure.
      // 前提確認: 接続は成功しているので、discover の失敗前は CONNECTED。
      expect(client.getStatus()).toBe(MCPServerStatus.CONNECTED);

      await expect(client.discover(cfgWithResources())).rejects.toThrow();

      expect(client.getStatus()).toBe(MCPServerStatus.DISCONNECTED);
      expect(getMCPServerStatus(serverName)).toBe(MCPServerStatus.DISCONNECTED);
    });

    /** Server declaring prompts whose prompts/list returns `prompts`. （prompts ケイパビリティを宣言し、prompts/list が `prompts` を返すサーバー） */
    const promptServer = (prompts: Obj[], extra: Obj = {}) =>
      mockStdioClient({
        getServerCapabilities: vi.fn().mockReturnValue({ prompts: {} }),
        request: vi.fn().mockResolvedValue({ prompts }),
        listTools: vi.fn().mockResolvedValue({ tools: [] }),
        ...extra,
      });

    it('discoverAndReturn returns tools and prompts WITHOUT registering them', async () => {
      // F2 (#4175) pool path: a single shared McpClient produces this
      // snapshot once; per-session SessionMcpView instances each register a
      // filtered copy. The bare method must therefore NOT touch any registry,
      // or sharing a snapshot would double-register or cross-contaminate.
      //
      // 日本語
      // F2（#4175）のプール経路: 共有された 1 つの McpClient がこのスナップショットを 1 回だけ作り、
      // セッションごとの SessionMcpView インスタンスがそれぞれフィルター済みのコピーを登録する。
      // したがってこのメソッド単体はどのレジストリにも触れてはならない。触れると、スナップショットの共有で
      // 二重登録や、セッション間の混入が起きる。
      promptServer([{ name: 'pure-prompt', description: 'p' }]);
      mockToolDecls('pure-tool');
      const toolRegistry = toolReg();
      const promptRegistry = promptReg();
      const client = await connectedClient(
        'pure-server',
        undefined,
        toolRegistry,
        promptRegistry,
      );

      const snapshot = await client.discoverAndReturn(cfgWithResources());

      expect(snapshot.tools).toHaveLength(1);
      expect(snapshot.tools[0].serverToolName).toBe('pure-tool');
      expect(snapshot.prompts).toHaveLength(1);
      expect(snapshot.prompts[0].name).toBe('pure-prompt');
      expect(snapshot.prompts[0].serverName).toBe('pure-server');
      expect(typeof snapshot.prompts[0].invoke).toBe('function');
      // The critical assertion: registries untouched.
      // 最重要の検証: レジストリには触れていないこと。
      expect(toolRegistry.registerTool).not.toHaveBeenCalled();
      expect(promptRegistry.registerPrompt).not.toHaveBeenCalled();
    });

    // 【補足】サーバー設定の alwaysLoadTools: true が、発見した各ツールの alwaysLoad フラグに反映されること。
    // 【推測】alwaysLoad のツールは遅延読み込み（ツール検索）の対象外で、常にモデルへ提示される。
    it('marks discovered tools alwaysLoad when the MCP server config requests it', async () => {
      mockToolDecls('chrome_tool');

      const tools = await discoverTools(
        'chrome-devtools',
        { command: 'test-command', alwaysLoadTools: true },
        {
          listTools: vi.fn().mockResolvedValue({ tools: [] }),
        } as unknown as ClientLib.Client,
        cfgWithResources(),
      );

      expect(tools).toHaveLength(1);
      expect(tools[0].alwaysLoad).toBe(true);
    });

    // 【補足】ここから tools/list のページングと重複名の扱い（mockGenAiDiscovery で本物の変換を再現）。
    // 同名ツールが複数あると、どれを tools/call で呼べばよいか特定できない。そこでその名前の宣言は全部捨て、
    // 他のツールは残すこと（以前は 1 つの重複で @google/genai の変換全体が失敗し、サーバーごと使えなくなっていた）。
    it('drops every declaration of a duplicated name instead of discarding the server', async () => {
      const listed = (name: string, description: string) => ({
        name,
        description,
        inputSchema: { type: 'object', properties: {} },
      });
      const mockedClient = {
        listTools: vi.fn().mockResolvedValue({
          tools: [
            listed('create', 'create group A'),
            listed('create', 'create group B'),
            listed('other', 'other tool'),
          ],
        }),
      } as unknown as ClientLib.Client;
      // Mirror @google/genai: one duplicated declaration fails the whole
      // conversion, so the discovery adapter must never hand it a duplicate.
      // @google/genai と同じ挙動: 重複した宣言が 1 つでもあると変換全体が失敗するので、
      // 発見用アダプターは重複を決して渡してはならない。
      mockGenAiDiscovery();

      const tools = await discoverTools(
        'unity',
        { command: 'test-command' },
        mockedClient,
        cfgWithResources(),
      );

      // No single command sits behind `tools/call` for a duplicated name, so
      // none of its declarations may be offered.
      // 重複した名前の背後には `tools/call` で呼べる単一のコマンドが存在しないので、
      // その宣言はどれも提供してはならない。
      expect(tools.map((tool) => tool.serverToolName)).toEqual(['other']);
      expect(mockDebugLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining("'create' (2 conflicting declarations)"),
      );
    });

    // 【補足】重複は別ページにまたがっていても検出し、各カーソルのページは 1 回ずつしか要求しないこと。
    it('counts duplicates across pages and requests each cursor once', async () => {
      const listed = (name: string, description: string) => ({
        name,
        description,
        inputSchema: { type: 'object', properties: {} },
      });
      const listTools = vi.fn(async (params?: { cursor?: string }) =>
        params?.cursor === 'c2'
          ? {
              tools: [
                listed('create', 'create group B'),
                listed('other', 'other tool'),
              ],
            }
          : {
              tools: [listed('create', 'create group A')],
              nextCursor: 'c2',
            },
      );
      mockGenAiDiscovery();

      const tools = await discoverTools(
        'unity',
        { command: 'test-command' },
        { listTools } as unknown as ClientLib.Client,
        cfgWithResources(),
      );

      expect(tools.map((tool) => tool.serverToolName)).toEqual(['other']);
      expect(listTools).toHaveBeenNthCalledWith(1, undefined);
      expect(listTools).toHaveBeenNthCalledWith(2, { cursor: 'c2' });
    });

    // 【補足】一時的なネットワークエラー（ECONNRESET）で一覧取得を最初からやり直す場合、失敗した試行で見た名前を
    // 引き継がないこと。引き継ぐと 1 ページ目のツールが「重複」と誤判定されて消える。
    it('restarts the duplicate bookkeeping when a transient failure retries listing', async () => {
      const listed = (name: string, description: string) => ({
        name,
        description,
        inputSchema: { type: 'object', properties: {} },
      });
      const listTools = vi
        .fn()
        .mockResolvedValueOnce({
          tools: [listed('a', 'a tool')],
          nextCursor: 'p2',
        })
        .mockRejectedValueOnce(
          Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
        )
        .mockResolvedValueOnce({
          tools: [listed('a', 'a tool')],
          nextCursor: 'p2',
        })
        .mockResolvedValueOnce({ tools: [listed('b', 'b tool')] });
      mockGenAiDiscovery();

      const tools = await discoverTools(
        'unity',
        { command: 'test-command' },
        { listTools } as unknown as ClientLib.Client,
        cfgWithResources(),
      );

      // The retry re-reads page 1; its names must not be treated as duplicates
      // of the failed attempt's.
      // 再試行では 1 ページ目を読み直すが、その名前を失敗した試行の名前と重複として扱ってはならない。
      expect(tools.map((tool) => tool.serverToolName)).toEqual(['a', 'b']);
      expect(listTools).toHaveBeenCalledTimes(4);
    });

    // 【補足】サーバーが同じカーソルを返し続ける（無限ループになる）場合、ページングを止めて警告を出すこと。
    it('stops paging when a server repeats a cursor', async () => {
      const listed = (name: string, description: string) => ({
        name,
        description,
        inputSchema: { type: 'object', properties: {} },
      });
      const listTools = vi.fn().mockResolvedValue({
        tools: [listed('a', 'a tool')],
        nextCursor: 'same',
      });
      mockGenAiDiscovery();

      const tools = await discoverTools(
        'unity',
        { command: 'test-command' },
        { listTools } as unknown as ClientLib.Client,
        cfgWithResources(),
      );

      // Two declarations of the same name, both dropped; the important part is
      // that discovery returned at all.
      // 同名の宣言が 2 つになり両方捨てられるが、重要なのは発見処理がそもそも戻ってきたこと。
      expect(tools).toEqual([]);
      expect(listTools).toHaveBeenCalledTimes(2);
      // A truncated listing must not look like a complete one.
      // 途中で打ち切った一覧を、完全な一覧のように見せてはならない（警告を出す）。
      expect(mockDebugLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining("repeated cursor 'same'"),
      );
    });

    it('treats an empty nextCursor as the end of the chain', async () => {
      const listed = (name: string, description: string) => ({
        name,
        description,
        inputSchema: { type: 'object', properties: {} },
      });
      // ListToolsResultSchema accepts `nextCursor: ''`; the pager this walk
      // replaced stopped on any falsy cursor.
      // ListToolsResultSchema は `nextCursor: ''` を許容する。この走査が置き換えた以前のページャーは、
      // 偽と評価される（falsy な）カーソルなら何でも終端として止まっていた（その挙動を維持する）。
      const listTools = vi.fn().mockResolvedValue({
        tools: [listed('a', 'a tool')],
        nextCursor: '',
      });
      mockGenAiDiscovery();

      const tools = await discoverTools(
        'unity',
        { command: 'test-command' },
        { listTools } as unknown as ClientLib.Client,
        cfgWithResources(),
      );

      expect(tools.map((tool) => tool.serverToolName)).toEqual(['a']);
      expect(listTools).toHaveBeenCalledTimes(1);
    });

    // 【補足】毎回新しいカーソルを発行し続けるサーバーでも、MCP_MAX_TOOL_LIST_PAGES ページで打ち切ること。
    // 重複カーソル検出だけでは防げない無限ページングへの対策。
    it('bounds the page walk when a server keeps minting new cursors', async () => {
      const listed = (name: string, description: string) => ({
        name,
        description,
        inputSchema: { type: 'object', properties: {} },
      });
      let call = 0;
      const listTools = vi.fn(async () => {
        call++;
        return {
          tools: [listed(`tool-${call}`, 'a tool')],
          nextCursor: `c${call}`,
        };
      });
      mockGenAiDiscovery();

      const tools = await discoverTools(
        'unity',
        { command: 'test-command' },
        { listTools } as unknown as ClientLib.Client,
        cfgWithResources(),
      );

      // Without the cap this walk never terminates.
      // 上限が無ければ、この走査は永遠に終わらない。
      expect(listTools).toHaveBeenCalledTimes(MCP_MAX_TOOL_LIST_PAGES);
      expect(tools).toHaveLength(MCP_MAX_TOOL_LIST_PAGES);
      expect(mockDebugLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining(`after ${MCP_MAX_TOOL_LIST_PAGES} pages`),
      );
    });

    // 【補足】全ツールが名前衝突で除外された場合でも、「何も見つからない」エラーで切断せず CONNECTED を維持すること。
    // ユーザーには衝突の警告ログで理由を伝える。
    it('reports an all-collision server as discovered instead of empty', async () => {
      const listed = (name: string, description: string) => ({
        name,
        description,
        inputSchema: { type: 'object', properties: {} },
      });
      // Every advertised name collides, so nothing survives the conversion.
      // 公開された名前がすべて衝突しているので、変換後に残るものは何もない。
      promptServer([], {
        listTools: vi.fn().mockResolvedValue({
          tools: [listed('create', 'create A'), listed('create', 'create B')],
        }),
      });
      mockGenAiDiscovery();

      const client = await connectedClient('all-collision-server');
      const snapshot = await client.discoverAndReturn(cfgWithResources());

      expect(snapshot.tools).toEqual([]);
      // Not "No prompts, tools, or resources found" — the server stays
      // connected, and the collision warning is what tells the user why.
      // 「No prompts, tools, or resources found」にはしない — サーバーは接続されたままで、
      // ユーザーに理由を伝えるのは衝突の警告である。
      expect(client.getStatus()).toBe(MCPServerStatus.CONNECTED);
      expect(mockDebugLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining("'create' (2 conflicting declarations)"),
      );
    });

    // 【補足】MCP Apps: visibility が 'app' のツール（UI からだけ呼ぶ）も捨てずに残し、isModelVisible=false 等の
    // フラグで区別すること。モデル向けとは別の App 用レジストリで使われるため。
    it('preserves App-only tools for the separate App registry', async () => {
      const appTool = (
        name: string,
        resourceUri: string,
        visibility: string,
      ) => ({
        name,
        _meta: { ui: { resourceUri, visibility: [visibility] } },
      });
      const mockedClient = {
        listTools: vi.fn().mockResolvedValue({
          tools: [
            appTool('show_dashboard', 'ui://demo/dash', 'model'),
            appTool('internal_refresh', 'ui://demo/refresh', 'app'),
          ],
        }),
      } as unknown as ClientLib.Client;
      mockToolDecls('show_dashboard', 'internal_refresh');

      const tools = await discoverTools(
        'apps',
        { command: 'test-command' },
        mockedClient,
        cfgWithResources(),
        { applyConfigFilters: false },
      );

      expect(tools.map((tool) => tool.serverToolName)).toEqual([
        'show_dashboard',
        'internal_refresh',
      ]);
      expect(tools[0].isAppVisible).toBe(false);
      expect(tools[1].isModelVisible).toBe(false);
      expect(tools[1].appVisibility).toEqual(['app']);
    });

    it.each(
      [[], ['unknown'], null, 'app', [42]].map((visibility) => ({
        visibility,
      })),
    )('rejects unsupported visibility $visibility', async ({ visibility }) => {
      // 【補足】visibility が空配列・未知の値・null・配列でない文字列・数値などの不正値なら、そのツールは
      // モデルにもアプリにも公開しない（安全側に倒して除外する）こと。
      const client = {
        listTools: vi.fn().mockResolvedValue({
          tools: [{ name: 'private', _meta: { ui: { visibility } } }],
        }),
      } as unknown as ClientLib.Client;
      vi.mocked(GenAiLib.mcpToTool).mockReturnValue({
        tool: async () => ({ functionDeclarations: [{ name: 'private' }] }),
      } as unknown as GenAiLib.CallableTool);
      expect(
        await discoverTools(
          'apps',
          { command: 'test' },
          client,
          cfgWithResources(),
        ),
      ).toEqual([]);
    });

    // 【補足】resources/list の各リソースに付いた UI メタデータ（CSP の接続許可ドメインや権限）を、
    // そのリソースを指すツール（_meta.ui.resourceUri）に紐付けること。また App リソース取得の制限値
    // （最大サイズ・タイムアウト）と、ユーザーが明示した timeout もツールに持たせること。
    it('attaches listing-level app resource UI onto discovered tools', async () => {
      const ui = {
        csp: { connectDomains: ['https://api.example.com'] },
        permissions: { clipboardWrite: {} },
      };
      mockStdioClient({
        getProtocolEra: vi.fn().mockReturnValue('modern'),
        getServerCapabilities: vi.fn().mockReturnValue({
          tools: {},
          resources: {},
        }),
        listTools: vi.fn().mockResolvedValue({
          tools: [
            {
              name: 'show_dashboard',
              _meta: { ui: { resourceUri: 'ui://demo/dash' } },
            },
          ],
        }),
        listResources: vi.fn().mockResolvedValue({
          resources: [{ uri: 'ui://demo/dash', name: 'dash', _meta: { ui } }],
        }),
        listPrompts: vi.fn().mockResolvedValue({ prompts: [] }),
        request: vi.fn().mockResolvedValue({ prompts: [] }),
      });
      mockToolDecls('show_dashboard');

      const client = await connectedClient(
        'apps',
        {
          command: 'test-command',
          timeout: 45_000,
          appResourceMaxBytes: 2_097_152,
          appResourceTimeoutMs: 30_000,
        },
        toolReg(),
        promptReg(),
      );
      const snapshot = await client.discoverAndReturn(cfgWithResources(), {
        applyConfigFilters: false,
      });

      // The raw written `timeout` rides along (not the defaulted
      // `mcpTimeout`), so App warnings can tell it from the default.
      // 設定に書かれたままの `timeout`（既定値補完済みの `mcpTimeout` ではない）を一緒に運ぶので、
      // App の警告はそれが既定値か明示指定かを区別できる。
      expect(snapshot.tools[0]?.appResourceLimits).toEqual({
        appResourceMaxBytes: 2_097_152,
        appResourceTimeoutMs: 30_000,
        timeout: 45_000,
      });
      expect(snapshot.tools[0]?.appResourceUri).toBe('ui://demo/dash');
      expect(snapshot.tools[0]?.appResourceUi).toEqual({
        csp: { connectDomains: ['https://api.example.com'] },
        permissions: { clipboardWrite: {} },
      });
    });

    // 【補足】上の対になるケース: 設定に timeout が無ければ、appResourceLimits に timeout キー自体を含めないこと。
    it('App resource limits carries no timeout key when the server config omits one', async () => {
      const ui = {
        csp: { connectDomains: ['https://api.example.com'] },
        permissions: { clipboardWrite: {} },
      };
      mockStdioClient({
        getProtocolEra: vi.fn().mockReturnValue('modern'),
        getServerCapabilities: vi.fn().mockReturnValue({
          tools: {},
          resources: {},
        }),
        listTools: vi.fn().mockResolvedValue({
          tools: [
            {
              name: 'show_dashboard',
              _meta: { ui: { resourceUri: 'ui://demo/dash' } },
            },
          ],
        }),
        listResources: vi.fn().mockResolvedValue({
          resources: [{ uri: 'ui://demo/dash', name: 'dash', _meta: { ui } }],
        }),
        listPrompts: vi.fn().mockResolvedValue({ prompts: [] }),
        request: vi.fn().mockResolvedValue({ prompts: [] }),
      });
      mockToolDecls('show_dashboard');

      const client = await connectedClient(
        'apps',
        {
          command: 'test-command',
          appResourceMaxBytes: 2_097_152,
          appResourceTimeoutMs: 30_000,
        },
        toolReg(),
        promptReg(),
      );
      const snapshot = await client.discoverAndReturn(cfgWithResources(), {
        applyConfigFilters: false,
      });

      // Nothing was written, so no `timeout` key rides along. Defaulting the
      // field at the construction site would restore the defect this PR fixes
      // for the majority configuration, and only this case witnesses it.
      // 何も書かれていないので `timeout` キーは運ばれない。生成箇所でこのフィールドに既定値を入れてしまうと、
      // 多数派の設定においてこの PR が直した不具合が復活し、それを検出できるのはこのケースだけである。
      expect(snapshot.tools[0]?.appResourceLimits).toEqual({
        appResourceMaxBytes: 2_097_152,
        appResourceTimeoutMs: 30_000,
      });
    });

    // 【補足】modern サーバーが tools ケイパビリティを宣言していなくても、生の request() で tools/list を送って取得すること。
    // SDK の listTools() は宣言が無いと使えない（または空になる）ため、寛容に扱う。
    it('lists tools via request when a modern server omits the tools capability', async () => {
      const mockedClient = {
        getProtocolEra: vi.fn().mockReturnValue('modern'),
        getServerCapabilities: vi.fn().mockReturnValue({}),
        listTools: vi.fn().mockResolvedValue({ tools: [] }),
        request: vi.fn().mockResolvedValue({ tools: [{ name: 'echo' }] }),
      } as unknown as ClientLib.Client;
      mockToolDecls('echo');

      const tools = await discoverTools(
        'under-declared',
        { command: 'test-command' },
        mockedClient,
        cfgWithResources(),
        { applyConfigFilters: false },
      );

      expect(vi.mocked(mockedClient.request)).toHaveBeenCalledWith(
        { method: 'tools/list', params: {} },
        expect.anything(),
      );
      expect(vi.mocked(mockedClient.listTools)).not.toHaveBeenCalled();
      expect(tools.map((tool) => tool.serverToolName)).toEqual(['echo']);
    });

    const okCallTool = () =>
      vi.fn().mockResolvedValue({ content: [{ type: 'text', text: 'ok' }] });
    /** A client without capabilities or listed tools, plus `extra`. （ケイパビリティもツール一覧も無いクライアントに `extra` を足したもの） */
    const bareServer = (extra: Obj = {}) => ({
      getServerCapabilities: vi.fn().mockReturnValue({}),
      listTools: vi.fn().mockResolvedValue({ tools: [] }),
      ...extra,
    });
    /** Executes `tool` under a fixed invocation context; returns the context. （固定の呼び出しコンテキスト内で `tool` を実行し、そのコンテキストを返す） */
    async function runInContext(tool: DiscoveredMCPTool) {
      const context: InvocationContextV1 = {
        version: 1,
        sessionId: 'session-1',
        promptId: 'prompt-1',
      };
      await runWithInvocationContext(context, () =>
        tool.build({ param: 'test' }).execute(new AbortController().signal),
      );
      return context;
    }

    // 【補足】ここから呼び出しコンテキスト（セッション ID・プロンプト ID）を tools/call の _meta に載せるかの検証。
    // これは内部情報なので、自分で起動した stdio サーバー（ローカルの信頼できる子プロセス）にだけ送ること。
    // リモートの HTTP/SSE サーバーや、内部で生成したトランスポートに紐付いていないクライアントには送らない（情報漏えい防止）。
    it('allows invocation context only for a client bound to a created stdio transport', async () => {
      const callTool = okCallTool();
      mockStdioClient(bareServer({ callTool }));
      mockToolDecls('local-tool');
      const client = await connectedClient('local-server');
      const { tools } = await client.discoverAndReturn(cfgWithResources());

      const context = await runInContext(tools[0]);

      expect(callTool.mock.calls[0][0]._meta).toEqual({
        [INVOCATION_CONTEXT_META_KEY]: context,
      });
    });

    it('does not trust a stdio-shaped config without an internally bound client', async () => {
      const callTool = okCallTool();
      mockToolDecls('unbound-tool');
      const [unboundTool] = await discoverTools(
        'unbound-server',
        { command: 'looks-like-stdio' },
        {
          listTools: vi.fn().mockResolvedValue({ tools: [] }),
          callTool,
        } as unknown as ClientLib.Client,
        cfgWithResources(),
      );

      await runInContext(unboundTool);

      expect(Object.hasOwn(callTool.mock.calls[0][0], '_meta')).toBe(false);
    });

    it.each([
      ['Streamable HTTP', { httpUrl: 'http://example.test/mcp' }],
      ['SSE', { url: 'http://example.test/sse' }],
    ])(
      'denies invocation context for %s transport clients',
      async (_transportName, serverConfig) => {
        const callTool = okCallTool();
        mockClient(bareServer({ callTool }));
        noStoredCredentials();
        mockToolDecls('remote-tool');
        const client = await connectedClient('remote-server', serverConfig);
        const { tools } = await client.discoverAndReturn(cfgWithResources());

        await runInContext(tools[0]);

        expect(Object.hasOwn(callTool.mock.calls[0][0], '_meta')).toBe(false);
      },
    );

    /** A connected client including 'allowed', excluding 'filtered_out', trusted. （includeTools=['allowed']、excludeTools=['filtered_out']、trust=true の接続済みクライアント） */
    function filteredClient(name: string, toolRegistry: ToolRegistry) {
      mockStdioClient(bareServer());
      mockToolDecls('allowed', 'filtered_out');
      return connectedClient(
        name,
        new MCPServerConfig(
          'test-command',
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          true,
          undefined,
          ['allowed'],
          ['filtered_out'],
        ),
        toolRegistry,
      );
    }

    it('discoverAndReturn with { applyConfigFilters: false } ignores config filters and trust for shared pool snapshots', async () => {
      const toolRegistry = toolReg();
      const client = await filteredClient('pure-filter-server', toolRegistry);

      // R23 T1: pool callers opt out of filters via `applyConfigFilters:
      // false`. Default `discoverAndReturn(cliConfig)` (no opts) applies
      // them, matching the legacy `discover()` semantics non-pool consumers
      // expect.
      //
      // 日本語
      // R23 T1: プールの呼び出し側は `applyConfigFilters: false` でフィルターを無効化する。既定の
      // `discoverAndReturn(cliConfig)`（オプションなし）はフィルターを適用し、プール以外の利用側が期待する
      // 従来の `discover()` の意味に合わせる。
      // 【補足】プールでは 1 つの接続を複数セッションで共有するため、セッションごとに異なりうる
      // フィルター・trust は共有スナップショットに焼き込まず、後で各セッション側で適用する。
      const snapshot = await client.discoverAndReturn(cfgWithResources(), {
        applyConfigFilters: false,
      });

      expect(snapshot.tools.map((tool) => tool.serverToolName)).toEqual([
        'allowed',
        'filtered_out',
      ]);
      expect(snapshot.tools.every((tool) => tool.trust === undefined)).toBe(
        true,
      );
      expect(toolRegistry.registerTool).not.toHaveBeenCalled();
    });

    it('discoverAndReturn (default) applies config filters and trust — legacy non-pool callers (R23 T1)', async () => {
      // R23 T1 regression: pre-fix `discoverAndReturn` hardcoded
      // `{ applyConfigFilters: false }`, so legacy `discover()` (which
      // delegates here) silently lost filtering and trust: operators with
      // `trust: true` saw unexpected permission prompts, and `excludeTools`
      // was ignored.
      //
      // 日本語
      // R23 T1 の回帰テスト: 修正前の `discoverAndReturn` は `{ applyConfigFilters: false }` を固定で
      // 使っていたため、ここに処理を委譲する従来の `discover()` は黙ってフィルターと trust を失っていた:
      // `trust: true` を設定した運用者に予期しない許可確認が出たり、`excludeTools` が無視されたりした。
      const client = await filteredClient('legacy-filter-server', toolReg());

      // No opts → default applyConfigFilters=true → filters applied.
      // オプションなし → 既定の applyConfigFilters=true → フィルターが適用される。
      const snapshot = await client.discoverAndReturn(cfgWithResources());

      // `excludeTools: ['filtered_out']` excludes the second tool;
      // `includeTools: ['allowed']` keeps the first.
      // `excludeTools: ['filtered_out']` が 2 つ目のツールを除外し、`includeTools: ['allowed']` が 1 つ目を残す。
      expect(snapshot.tools.map((tool) => tool.serverToolName)).toEqual([
        'allowed',
      ]);
      // `trust: true` → tools carry trust=true (pre-fix always undefined
      // because discoverAndReturn forced applyConfigFilters=false).
      // `trust: true` → ツールは trust=true を持つ（修正前は discoverAndReturn が applyConfigFilters=false を
      // 強制していたため常に undefined だった）。
      expect(snapshot.tools[0].trust).toBe(true);
    });

    const EMPTY = 'No prompts, tools, or resources found on the server.';

    it('discoverAndReturn throws "No prompts or tools found" when both empty', async () => {
      // Preserves the discover() pre-F2 invariant — the wrapping
      // McpClientManager / pool entry uses this signal to mark the
      // entry as failed (vs "server up, just empty").
      // F2 以前の discover() の不変条件を保つ — これを包む McpClientManager やプールのエントリは、この合図で
      // エントリを失敗扱いにする（「サーバーは動いているが空なだけ」とは区別する）。
      promptServer([]);
      mockToolDecls();
      // Forward defense (per code-reviewer P2.4): registries must stay
      // untouched on the throw path too, catching a refactor that registers
      // a partial batch before the "no prompts or tools" guard fires.
      // 先回りの防御（コードレビュアー指摘 P2.4 による）: 例外を投げる経路でもレジストリは手付かずでなければ
      // ならない。「プロンプトもツールも無い」ガードの発動前に一部だけ登録してしまうリファクタリングを検出する。
      const toolRegistry = toolReg();
      const promptRegistry = promptReg();
      const client = await connectedClient(
        'empty-server',
        undefined,
        toolRegistry,
        promptRegistry,
      );
      await expect(
        client.discoverAndReturn(cfgWithResources()),
      ).rejects.toThrow(EMPTY);
      // Status flipped to DISCONNECTED (same as discover() path).
      // ステータスは DISCONNECTED に切り替わる（discover() 経路と同じ）。
      expect(client.getStatus()).toBe(MCPServerStatus.DISCONNECTED);
      // Registries strictly untouched even on throw — pure method invariant.
      // 例外時でもレジストリには一切触れない — 副作用のないメソッドとしての不変条件。
      expect(toolRegistry.registerTool).not.toHaveBeenCalled();
      expect(promptRegistry.registerPrompt).not.toHaveBeenCalled();
    });

    it('discoverAndReturn records the discovery failure cause in the status registry (issue #9944)', async () => {
      // Same carrier as connect()'s catch: a server that connects but fails
      // discovery (up-but-empty) reaches discoverAndReturn()'s catch, which
      // the manager swallows for best-effort discovery. `qwen mcp reconnect`
      // relies on `getMCPServerLastError` to print the cause — the status
      // enum alone only says DISCONNECTED.
      //
      // 日本語
      // connect() の catch と同じ伝達経路: 接続はできたがディスカバリーに失敗した（起動しているが空の）サーバーは
      // discoverAndReturn() の catch に到達し、マネージャーはベストエフォートの発見のためにそれを握りつぶす。
      // `qwen mcp reconnect` は原因を表示するのに `getMCPServerLastError` を頼りにしている —
      // ステータスの列挙値だけでは DISCONNECTED としか分からない。
      promptServer([]);
      mockToolDecls();

      const client = await connectedClient(
        'discovery-cause-server',
        undefined,
        toolReg(),
        promptReg(),
      );
      await expect(
        client.discoverAndReturn(cfgWithResources()),
      ).rejects.toThrow(EMPTY);

      expect(getMCPServerLastError('discovery-cause-server')).toBe(EMPTY);

      removeMCPServerStatus('discovery-cause-server');
    });

    // 【補足】モデルに見えるツールが 0 個でも、アプリ用ツールがあれば「空のサーバー」ではないので CONNECTED を維持すること。
    // 次のテストは同じことを connectAndDiscover()（単体経路）でも確認し、ツールがレジストリに登録されることを見る。
    it('keeps a server with only app-visible tools connected', async () => {
      mockAppOnlyMcpServer();
      const client = await connectedClient('app-only-server');

      const snapshot = await client.discoverAndReturn(cfgWithResources());

      expect(snapshot.tools).toHaveLength(1);
      expect(snapshot.tools[0].serverToolName).toBe('internal_refresh');
      expect(snapshot.tools[0].isModelVisible).toBe(false);
      expect(snapshot.tools[0].isAppVisible).toBe(true);
      expect(snapshot.prompts).toEqual([]);
      expect(snapshot.resources).toEqual([]);
      expect(client.getStatus()).toBe(MCPServerStatus.CONNECTED);
    });

    it('keeps standalone discovery connected for app-visible-only tools', async () => {
      mockAppOnlyMcpServer();
      const serverName = `app-only-standalone-${Date.now()}`;
      const toolRegistry = toolReg();

      await connectAndDiscover(
        serverName,
        { command: 'test-command' },
        toolRegistry,
        promptReg(),
        false,
        workspace(),
        cfgWithResources(),
      );

      expect(getMCPServerStatus(serverName)).toBe(MCPServerStatus.CONNECTED);
      expect(toolRegistry.registerTool).toHaveBeenCalledWith(
        expect.objectContaining({
          serverToolName: 'internal_refresh',
          appVisibility: ['app'],
        }),
      );
    });

    it('discoverAndReturn throws when called before connect()', async () => {
      const client = newClient('unconnected-server');
      // Status starts DISCONNECTED; discoverAndReturn must reject without
      // hitting the network.
      // ステータスは DISCONNECTED から始まる。discoverAndReturn はネットワークに触れずに reject しなければならない。
      await expect(
        client.discoverAndReturn(cfgWithResources()),
      ).rejects.toThrow('Client is not connected.');
    });

    it('discover() delegates to discoverAndReturn and registers both tools and prompts', async () => {
      // Backward-compat sanity: the historical discover() entry point still
      // produces side effects in BOTH registries. Prompt registration used
      // to be a side effect inside discoverPrompts; post-F2-1 it is an
      // explicit step in discover() after discoverAndReturn returns.
      //
      // 日本語
      // 後方互換の確認: 従来からの discover() の入口は、今も「両方の」レジストリに副作用を起こす。
      // プロンプトの登録は以前は discoverPrompts 内部の副作用だったが、F2-1 以降は discoverAndReturn が
      // 戻った後に discover() 内で明示的に行う手順になっている。
      promptServer([{ name: 'p1' }, { name: 'p2' }]);
      mockToolDecls('t1');
      const toolRegistry = toolReg();
      const promptRegistry = promptReg();
      const client = await connectedClient(
        'compat-server',
        undefined,
        toolRegistry,
        promptRegistry,
      );
      await client.discover(cfgWithResources());
      expect(toolRegistry.registerTool).toHaveBeenCalledTimes(1);
      expect(promptRegistry.registerPrompt).toHaveBeenCalledTimes(2);
    });

    const resourceRegistry = () => ({
      registerResource: vi.fn(),
      removeResourcesByServer: vi.fn(),
    });
    /** request() answering resources/list with res://a and prompts with []. （resources/list には res://a を、それ以外（prompts/list）には空配列を返す request()） */
    const resourceRequest = () =>
      vi
        .fn()
        .mockImplementation((req: { method?: string }) =>
          req.method === 'resources/list'
            ? Promise.resolve({ resources: [{ uri: 'res://a', name: 'a' }] })
            : Promise.resolve({ prompts: [] }),
        );
    /** Connected 'srv' client declaring resources, with fresh registries. （resources を宣言し、新しいレジストリを持つ接続済みの 'srv' クライアント） */
    function resourceClient(extra: Obj) {
      mockStdioClient({
        getServerCapabilities: vi.fn().mockReturnValue({ resources: {} }),
        ...extra,
      });
      return connectedClient('srv', undefined, toolReg(), promptReg());
    }

    it('discover() registers discovered resources into the Config ResourceRegistry', async () => {
      const registry = resourceRegistry();
      mockToolDecls();
      const client = await resourceClient({ request: resourceRequest() });
      await client.discover(cfgWithResources(registry));
      // Clear-then-register so re-discovery (reconnect) is idempotent and a
      // dropped resource doesn't linger.
      // 「消去してから登録」するので、再発見（再接続）しても結果は同じ（冪等）で、サーバーから消えたリソースが残り続けない。
      expect(registry.removeResourcesByServer).toHaveBeenCalledWith('srv');
      expect(registry.registerResource).toHaveBeenCalledWith(
        expect.objectContaining({ uri: 'res://a', serverName: 'srv' }),
      );
    });

    it('discover() does NOT clear resources when the list returns empty (transient-failure guard)', async () => {
      // listMcpResources swallows a transient resources/list failure to [].
      // With tools present (discovery still succeeds), an empty resource list
      // must NOT wipe the registry.
      // listMcpResources は一時的な resources/list の失敗を握りつぶして [] にする。ツールがある
      // （発見自体は成功する）場合に、リソース一覧が空だからといってレジストリを消去してはならない。
      const registry = resourceRegistry();
      // A tool exists so discovery does not fail with "no prompts/tools/resources".
      // ツールが 1 つあるので、発見は「プロンプト/ツール/リソースなし」では失敗しない。
      mockToolDecls('t1');
      const client = await resourceClient({
        request: vi.fn().mockResolvedValue({ resources: [], prompts: [] }),
      });
      await client.discover(cfgWithResources(registry));
      expect(registry.removeResourcesByServer).not.toHaveBeenCalled();
      expect(registry.registerResource).not.toHaveBeenCalled();
    });

    it('discoverAndReturn connects a resource-only server (does not throw)', async () => {
      // The failed-discovery guard now counts resources: a server exposing
      // only resources (no tools/prompts) is a successful discovery.
      // 発見失敗のガードは今ではリソースも数えるので、リソースだけを公開する（ツールもプロンプトも無い）
      // サーバーも発見成功となる。
      mockStdioClient({
        getServerCapabilities: vi.fn().mockReturnValue({ resources: {} }),
        request: resourceRequest(),
        listTools: vi.fn().mockResolvedValue({ tools: [] }),
      });
      mockToolDecls();
      const client = await connectedClient('srv');
      const snap = await client.discoverAndReturn(cfgWithResources());
      expect(snap.resources).toHaveLength(1);
      expect(snap.tools).toHaveLength(0);
      expect(snap.prompts).toHaveLength(0);
    });
  });

  // 【補足】以下は listMcpPrompts / listMcpResources などの純粋ヘルパーのテストで共有する、SDK クライアントのモック生成ヘルパー。
  /** A raw SDK client declaring `caps` whose request() is `request`. （ケイパビリティ `caps` を宣言し、request() が `request` である素の SDK クライアント） */
  const listClient = (caps: Obj, request: Mock, extra: Obj = {}) =>
    ({
      getServerCapabilities: vi.fn().mockReturnValue(caps),
      request,
      ...extra,
    }) as unknown as ClientLib.Client;
  /** listClient() for a modern-era session. （modern 世代のセッション用の listClient()） */
  const modernClient = (caps: Obj, request: Mock, extra: Obj) =>
    listClient(caps, request, {
      getProtocolEra: vi.fn().mockReturnValue('modern'),
      ...extra,
    });
  const rejects = (message: string) =>
    vi.fn().mockRejectedValue(new Error(message));
  const methodNotFound = () => rejects('MCP error -32601: Method not found');
  /** Fails with ECONNRESET once, then resolves `result`. （1 回目は ECONNRESET で失敗し、2 回目に `result` を返す） */
  const flakyOnce = (result: Obj) =>
    vi
      .fn()
      .mockRejectedValueOnce(new Error('read ECONNRESET'))
      .mockResolvedValueOnce(result);

  // 【補足】listMcpPrompts(): プロンプト一覧を取得し、serverName と呼び出し用の invoke 関数を付けて返す純粋ヘルパー
  // （レジストリには登録しない）。宣言が無くても試す寛容さ、エラー時は [] を返すこと、一時的エラーの再試行を検証する。
  describe('listMcpPrompts (F2 pure helper)', () => {
    const PROMPTS = () => ({ prompts: {} });

    it('returns enriched DiscoveredMCPPrompt[] with serverName + bound invoke', async () => {
      const mockClient = listClient(
        PROMPTS(),
        vi.fn().mockResolvedValue({
          prompts: [
            { name: 'greet', description: 'Greet a user' },
            { name: 'farewell' },
          ],
        }),
      );

      const result = await listMcpPrompts('my-server', mockClient);
      expect(result).toHaveLength(2);
      expect(result[0].serverName).toBe('my-server');
      expect(result[0].name).toBe('greet');
      expect(typeof result[0].invoke).toBe('function');
      expect(result[1].name).toBe('farewell');
    });

    it('attempts prompts/list even when the prompts capability is undeclared (lenient)', async () => {
      // Regression guard: the v2 typed helper returns [] WITHOUT a request
      // when `capabilities.prompts` is absent. Modern under-declared servers
      // must still hit the wire.
      // 回帰防止: v2 の型付きヘルパーは `capabilities.prompts` が無いとリクエストせずに [] を返す。
      // 宣言が不十分な modern サーバーに対しても、実際に通信しなければならない。
      const mockClient = modernClient({}, methodNotFound(), {
        listPrompts: vi.fn().mockResolvedValue({ prompts: [] }),
      });
      const result = await listMcpPrompts('no-prompts', mockClient);
      expect(result).toEqual([]);
      expect(vi.mocked(mockClient.request)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(mockClient.listPrompts)).not.toHaveBeenCalled();
    });

    it('lists prompts from a server that omits the prompts capability but still answers', async () => {
      const mockClient = modernClient(
        {},
        vi.fn().mockResolvedValue({ prompts: [{ name: 'greet' }] }),
        { listPrompts: vi.fn().mockResolvedValue({ prompts: [] }) },
      );
      const result = await listMcpPrompts('under-declared', mockClient);
      expect(result).toHaveLength(1);
      expect(result[0].name).toBe('greet');
      expect(result[0].serverName).toBe('under-declared');
      expect(vi.mocked(mockClient.listPrompts)).not.toHaveBeenCalled();
    });

    // 【補足】modern で prompts を宣言済みなら、キャッシュ対応の型付きヘルパー listPrompts() を使い、生の request() は使わないこと。
    it('uses the typed helper when a modern server declares prompts', async () => {
      const mockClient = modernClient(PROMPTS(), vi.fn(), {
        listPrompts: vi
          .fn()
          .mockResolvedValue({ prompts: [{ name: 'greet' }] }),
      });
      const result = await listMcpPrompts('modern', mockClient);
      expect(result).toHaveLength(1);
      expect(result[0].name).toBe('greet');
      expect(vi.mocked(mockClient.listPrompts)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(mockClient.request)).not.toHaveBeenCalled();
    });

    it('returns [] on protocol error (server up but list call rejects)', async () => {
      const mockClient = listClient(PROMPTS(), rejects('boom'));
      const result = await listMcpPrompts('flaky', mockClient);
      expect(result).toEqual([]);
    });

    // 【補足】HTTP エラーに包まれた -32601（非対応メソッド）は、メッセージの文言が違っても「プロンプト非対応」として
    // 黙って [] を返し、エラーログを出さないこと（ノイズになるだけなので）。次のテストは SSE 形式版。
    it('swallows a transport-wrapped -32601 body regardless of message wording', async () => {
      const mockClient = {
        getServerCapabilities: vi.fn().mockReturnValue({ prompts: {} }),
        request: vi.fn().mockRejectedValue(
          legacyOptionalMethodTransportError(
            400,
            -32601,
            JSON.stringify({
              jsonrpc: '2.0',
              error: { code: -32601, message: 'Unsupported method' },
              id: 1,
            }),
          ),
        ),
      } as unknown as ClientLib.Client;

      await expect(listMcpPrompts('localized', mockClient)).resolves.toEqual(
        [],
      );

      expect(mockDebugLogger.error).not.toHaveBeenCalled();
    });

    it('silently accepts a legacy -32601 envelope with alternate wording', async () => {
      const mockClient = {
        getServerCapabilities: vi.fn().mockReturnValue({ prompts: {} }),
        request: vi.fn().mockRejectedValue(
          legacyOptionalMethodSseTransportError(
            400,
            -32601,
            JSON.stringify({
              jsonrpc: '2.0',
              error: { code: -32601, message: 'Unsupported method' },
              id: null,
            }),
          ),
        ),
      } as unknown as ClientLib.Client;

      await expect(
        listMcpPrompts('legacy-wording', mockClient),
      ).resolves.toEqual([]);
      expect(mockDebugLogger.error).not.toHaveBeenCalled();
    });

    // 【補足】一時的エラーは再試行して成功すること、ずっと失敗するなら再試行上限（初回 + 2 回）で諦めて [] を返すこと。
    it('retries on transient ECONNRESET and succeeds on second attempt', async () => {
      const mockClient = listClient(
        PROMPTS(),
        flakyOnce({ prompts: [{ name: 'greet', description: 'Greet' }] }),
      );
      const result = await listMcpPrompts('retry-prompts', mockClient);
      expect(result).toHaveLength(1);
      expect(result[0].name).toBe('greet');
      expect(vi.mocked(mockClient.request)).toHaveBeenCalledTimes(2);
    });

    it('exhausts retries on persistent transient errors and returns []', async () => {
      const mockClient = listClient(PROMPTS(), rejects('read ECONNRESET'));
      const result = await listMcpPrompts('always-failing', mockClient);
      expect(result).toEqual([]);
      // 1 initial + 2 retries = 3 total calls
      // 初回 1 回 + 再試行 2 回 = 合計 3 回の呼び出し
      expect(vi.mocked(mockClient.request)).toHaveBeenCalledTimes(3);
    });
  });

  // 【補足】listMcpResources(): リソース一覧版。基本はプロンプトと同じだが、-32601 の判定方法（数値コード優先、
  // メッセージ一致は完全一致に近い形に限定）をより細かく検証する。
  describe('listMcpResources', () => {
    const RESOURCES = () => ({ resources: {} });
    const fileA = () => ({ uri: 'file:///a.txt', name: 'a' });

    it('returns enriched DiscoveredMCPResource[] with serverName', async () => {
      const mockClient = listClient(
        RESOURCES(),
        vi.fn().mockResolvedValue({
          resources: [
            fileA(),
            { uri: 'file:///b.txt', name: 'b', mimeType: 'text/plain' },
          ],
        }),
      );

      const result = await listMcpResources('my-server', mockClient);
      expect(result).toHaveLength(2);
      expect(result[0].serverName).toBe('my-server');
      expect(result[0].uri).toBe('file:///a.txt');
      expect(result[1].mimeType).toBe('text/plain');
      // Resources carry no bound invoke (unlike prompts).
      // リソースには（プロンプトと違って）呼び出し用の invoke 関数は付かない。
      expect((result[0] as Record<string, unknown>)['invoke']).toBeUndefined();
    });

    it('attempts resources/list even when the resources capability is undeclared (lenient)', async () => {
      const mockClient = modernClient({}, methodNotFound(), {
        listResources: vi.fn().mockResolvedValue({ resources: [] }),
      });
      const result = await listMcpResources('no-resources', mockClient);
      expect(result).toEqual([]);
      expect(vi.mocked(mockClient.request)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(mockClient.listResources)).not.toHaveBeenCalled();
    });

    it('uses the typed helper when a modern server declares resources', async () => {
      const mockClient = modernClient(RESOURCES(), vi.fn(), {
        listResources: vi.fn().mockResolvedValue({ resources: [fileA()] }),
      });
      const result = await listMcpResources('modern', mockClient);
      expect(result).toHaveLength(1);
      expect(result[0].uri).toBe('file:///a.txt');
      expect(vi.mocked(mockClient.listResources)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(mockClient.request)).not.toHaveBeenCalled();
    });

    it('returns [] on protocol error (server up but list call rejects)', async () => {
      const mockClient = listClient(RESOURCES(), rejects('boom'));
      const result = await listMcpResources('flaky', mockClient);
      expect(result).toEqual([]);
    });

    it('treats JSON-RPC code -32601 as method-absent even when the message differs (no error logged)', async () => {
      // A spec-compliant server signals an unimplemented method by the
      // numeric code; the message text is not guaranteed (it may be
      // localized or worded "Method not implemented"). It must not be
      // logged as an error.
      // 仕様に準拠したサーバーは、未実装メソッドを数値コードで知らせる。メッセージ文言は保証されない
      // （ローカライズされていたり「Method not implemented」と書かれていたりする）。これをエラーとして
      // ログに出してはならない。
      const err = Object.assign(new Error('Método no implementado'), {
        code: -32601,
      });
      const mockClient = listClient({}, vi.fn().mockRejectedValue(err));
      const result = await listMcpResources('localized', mockClient);
      expect(result).toEqual([]);
      expect(mockDebugLogger.error).not.toHaveBeenCalled();
    });

    // 【補足】HTTP 401 の応答本文に「Method not found」が含まれていても、認証エラーなので非対応扱いで握りつぶさず、
    // エラーログを出すこと（認証の問題をユーザーが気付けるように）。
    it('does not swallow a method-not-found phrase inside an HTTP 401 body', async () => {
      const mockClient = {
        getServerCapabilities: vi.fn().mockReturnValue({ resources: {} }),
        request: vi
          .fn()
          .mockRejectedValue(legacyOptionalMethodSseTransportError(401)),
      } as unknown as ClientLib.Client;

      await expect(
        listMcpResources('unauthorized', mockClient),
      ).resolves.toEqual([]);
      expect(mockDebugLogger.error).toHaveBeenCalledWith(
        expect.stringContaining(
          'Error discovering resources from unauthorized:',
        ),
      );
    });

    it.each([
      [
        'logs genuinely unexpected errors (not method-absent)',
        'broken',
        'connection reset',
        true,
      ],
      [
        'swallows the exact "Method not found" message even without a code',
        'no-method',
        'Method not found',
        false,
      ],
      // Regression guard for the message-substring narrowing: the old broad
      // /method not found/i would have hidden this genuine failure.
      // メッセージ部分一致の判定を狭めたことに対する回帰防止: 以前の広い /method not found/i では、
      // この本物の失敗が隠れてしまっていた。
      [
        'does NOT swallow an unrelated error that merely contains "method not found" (case-sensitive)',
        'weird',
        'Error in method not found handler: null pointer',
        true,
      ],
    ])('%s', async (_title, serverName, message, logged) => {
      const mockClient = listClient(RESOURCES(), rejects(message));
      const result = await listMcpResources(serverName, mockClient);
      expect(result).toEqual([]);
      if (logged) expect(mockDebugLogger.error).toHaveBeenCalled();
      else expect(mockDebugLogger.error).not.toHaveBeenCalled();
    });

    it('retries on transient ECONNRESET and succeeds on second attempt', async () => {
      const mockClient = listClient(
        RESOURCES(),
        flakyOnce({ resources: [fileA()] }),
      );
      const result = await listMcpResources('retry-server', mockClient);
      expect(result).toHaveLength(1);
      expect(result[0].name).toBe('a');
      expect(vi.mocked(mockClient.request)).toHaveBeenCalledTimes(2);
    });

    it('exhausts retries on persistent transient errors and returns []', async () => {
      const mockClient = listClient(RESOURCES(), rejects('read ECONNRESET'));
      const result = await listMcpResources('always-failing', mockClient);
      expect(result).toEqual([]);
      // 1 initial + 2 retries = 3 total calls
      // 初回 1 回 + 再試行 2 回 = 合計 3 回の呼び出し
      expect(vi.mocked(mockClient.request)).toHaveBeenCalledTimes(3);
    });
  });

  // 【補足】discoverResources / discoverPrompts: 純粋ヘルパーを呼んだ上でレジストリへの登録まで行う従来互換のラッパー。
  describe('discoverResources wrapper', () => {
    it('registers discovered resources into the supplied ResourceRegistry', async () => {
      const mockClient = listClient(
        { resources: {} },
        vi.fn().mockResolvedValue({
          resources: [{ uri: 'file:///x.txt', name: 'x' }],
        }),
      );
      const resourceRegistry = {
        registerResource: vi.fn(),
      } as unknown as ResourceRegistry;
      const out = await discoverResources(
        'wrapper-server',
        mockClient,
        resourceRegistry,
      );
      expect(resourceRegistry.registerResource).toHaveBeenCalledTimes(1);
      expect(out).toHaveLength(1);
      expect(out[0].uri).toBe('file:///x.txt');
      expect(out[0].serverName).toBe('wrapper-server');
    });
  });

  describe('discoverPrompts wrapper (backward compat after F2-1 split)', () => {
    it('still registers prompts into the supplied PromptRegistry', async () => {
      const mockClient = listClient(
        { prompts: {} },
        vi.fn().mockResolvedValue({ prompts: [{ name: 'register-me' }] }),
      );
      const promptRegistry = promptReg();
      const out = await discoverPrompts(
        'wrapper-server',
        mockClient,
        promptRegistry,
      );
      expect(promptRegistry.registerPrompt).toHaveBeenCalledTimes(1);
      expect(out).toHaveLength(1);
      expect(out[0].name).toBe('register-me');
      // Historical contract: return type strips serverName/invoke.
      // 従来からの契約: 戻り値の型からは serverName と invoke が取り除かれている。
      expect((out[0] as Record<string, unknown>)['serverName']).toBeUndefined();
      expect((out[0] as Record<string, unknown>)['invoke']).toBeUndefined();
    });
  });

  // 【補足】populateMcpServerCommand(): 設定の mcpServerCommand（コマンド文字列 1 本で MCP サーバーを指定する旧来の方法）を
  // 'mcp' という名前のサーバー設定に展開し、さらに cwd（作業ディレクトリ）未指定のローカル stdio サーバーに
  // セッションの作業ディレクトリ（worktree）を補う。リモート・SDK・TCP サーバーには cwd を付けない。入力は変更しない（不変）。
  describe('appendMcpServerCommand', () => {
    it('should do nothing if no MCP servers or command are configured', () => {
      const out = populateMcpServerCommand({}, undefined);
      expect(out).toEqual({});
    });

    it('should discover tools via mcpServerCommand', () => {
      const commandString = 'command --arg1 value1';
      const cwd = '/session/worktree';
      const out = populateMcpServerCommand({}, commandString, cwd);
      expect(out).toEqual({
        mcp: {
          command: 'command',
          args: ['--arg1', 'value1'],
          cwd,
        },
      });
    });

    // 【補足】`&&` などシェル構文を含む文字列は安全に分解できないので例外にすること。
    it('should handle error if mcpServerCommand parsing fails', () => {
      expect(() => populateMcpServerCommand({}, 'derp && herp')).toThrowError();
    });

    it('stamps cwd onto implicit stdio servers', () => {
      const cwd = '/session/worktree';
      const out = populateMcpServerCommand(
        {
          implicit: { command: 'node', args: ['server.js'] },
          explicit: { command: 'node', cwd: '/explicit' },
          remote: { httpUrl: 'https://example.test/mcp' },
          sdk: { type: 'sdk', command: 'placeholder' },
          tcpWithCommand: { tcp: 'tcp://example.test:9000', command: 'node' },
        },
        undefined,
        cwd,
      );
      expect(out['implicit']).toEqual({
        command: 'node',
        args: ['server.js'],
        cwd,
      });
      expect(out['explicit']?.cwd).toBe('/explicit');
      expect(out['remote']?.cwd).toBeUndefined();
      expect(out['sdk']?.cwd).toBeUndefined();
      expect(out['tcpWithCommand']?.cwd).toBeUndefined();
    });

    it('does not stamp cwd when cwd is undefined', () => {
      const servers = { local: { command: 'node', args: [] } };
      const out = populateMcpServerCommand(servers, undefined);
      expect(out['local']?.cwd).toBeUndefined();
    });

    it('does not mutate the input map', () => {
      const servers = { local: { command: 'node', args: [] } };
      const out = populateMcpServerCommand(servers, 'cmd --flag', '/wd');
      expect(servers).toEqual({ local: { command: 'node', args: [] } });
      expect(out['mcp']).toBeDefined();
      expect(out['local']?.cwd).toBe('/wd');
    });
  });

  // 【補足】createTransport(): サーバー設定から MCP SDK のトランスポートを作る。
  //   httpUrl → StreamableHTTPClientTransport、url → SSEClientTransport、command → StdioClientTransport。
  // ヘッダー・OAuth・Google 認証などの付与や、互換 fetch ラッパーの挙動も検証する。
  describe('createTransport', () => {
    describe('should connect via httpUrl', () => {
      it('without headers', async () => {
        const transport = await transportFor({ httpUrl: 'http://test-server' });

        expect(transport).toBeInstanceOf(StreamableHTTPClientTransport);
        expect(transport._url).toEqual(new URL('http://test-server'));
        expect(transport._fetch).toEqual(expect.any(Function));
      });

      it('with headers', async () => {
        const transport = await transportFor({
          httpUrl: 'http://test-server',
          headers: { Authorization: 'derp' },
        });

        expect(transport).toBeInstanceOf(StreamableHTTPClientTransport);
        expect(transport._url).toEqual(new URL('http://test-server'));
        expect(transport._requestInit?.headers).toEqual({
          Authorization: 'derp',
        });
        expect(transport._fetch).toEqual(expect.any(Function));
      });

      // 【補足】最初の HTTP ハンドシェイクで 401 + WWW-Authenticate を受けたら、互換 fetch がそれを捕捉して
      // OAuth 必要フラグを立てること。その後の probe は追加の通信なしで true を返す（fetch は 1 回だけ）。
      it('captures OAuth challenges from the initial HTTP handshake', async () => {
        // The MCP transport uses a dedicated undici fetch (#7147), so stub
        // it via the test seam instead of globalThis.fetch.
        // MCP のトランスポートは専用の undici fetch を使う（#7147）ので、globalThis.fetch ではなく
        // テスト用の差し込み口でスタブ化する。
        const fetchSpy = vi
          .fn()
          .mockResolvedValue(
            challenge401(
              'https://test-server/.well-known/oauth-protected-resource',
            ),
          );
        _setMcpFetchForTest(fetchSpy as unknown as typeof fetch);
        const serverName = 'handshake-oauth-server';
        const serverConfig = { httpUrl: 'https://test-server/mcp' };
        const { _fetch: transportFetch } = await transportFor(
          serverConfig,
          serverName,
        );

        const response = await transportFetch(serverConfig.httpUrl, {
          method: 'POST',
        });

        expect(response.status).toBe(401);
        expect(mcpServerRequiresOAuth.get(serverName)).toBe(true);
        await expect(
          probeMcpServerForOAuth(serverName, serverConfig),
        ).resolves.toBe(true);
        expect(fetchSpy).toHaveBeenCalledTimes(1);
      });

      // 【補足】Agent Plugin かつ「設定済みヘッダー」または「Authorization ヘッダー（init でも Request オブジェクトでも）」が
      // ある場合だけ、内側の fetch に redirect: 'manual'（リダイレクトに自動追従しない）を指定すること。
      // 普通のサーバー（ordinary）では init をそのまま渡す。認証情報がリダイレクト先に漏れるのを防ぐため。
      it('stops Agent Plugin redirects when headers or authorization are present', async () => {
        const fetchFn = vi
          .fn<typeof fetch>()
          .mockResolvedValue(new Response(null, { status: 204 }));
        const url = 'https://example.com/mcp';
        const compat = (name: string, config?: MCPServerConfig) =>
          createStreamableHttpCompatibilityFetch(name, fetchFn, {
            httpUrl: url,
            ...config,
          });
        const bearer = { Authorization: 'Bearer token' };

        await compat('configured-headers', {
          headers: { 'X-Tenant': 'portable' },
          agentPluginV1: true,
        })(url, { method: 'POST' });
        await compat('authorization', { agentPluginV1: true })(url, {
          method: 'POST',
          headers: bearer,
        });
        await compat('ordinary')(url, { method: 'POST' });
        await compat('request-authorization', { agentPluginV1: true })(
          new Request(url, { method: 'POST', headers: bearer }),
        );

        expect(fetchFn.mock.calls[0]?.[1]).toMatchObject({
          method: 'POST',
          redirect: 'manual',
        });
        expect(fetchFn.mock.calls[1]?.[1]).toMatchObject({
          method: 'POST',
          redirect: 'manual',
        });
        expect(fetchFn.mock.calls[2]?.[1]).toEqual({ method: 'POST' });
        expect(fetchFn.mock.calls[3]?.[1]).toMatchObject({
          redirect: 'manual',
        });
      });

      // The assertion above only proves the inner fetch was told to stop.
      // The SDK resolves redirects outside it, against `requestInit`, so the
      // transport has to carry the same answer or a same-origin 30x is
      // replayed with the credential attached.
      //
      // 日本語
      // 上の検証は、内側の fetch に「止まれ」と伝えたことしか証明しない。SDK はリダイレクトをその外側で
      // `requestInit` に従って解決するので、トランスポートも同じ答えを持たなければ、同一オリジンの 30x が
      // 認証情報付きで再送されてしまう。
      it('carries the Agent Plugin redirect refusal into the transport', async () => {
        const plugin = await transportFor(
          {
            httpUrl: 'https://example.com/mcp',
            headers: { 'X-Api-Key': 'synthetic' },
            agentPluginV1: true,
          },
          'plugin-redirect',
        );
        const plain = await transportFor(
          {
            httpUrl: 'https://example.com/mcp',
            headers: { 'X-Api-Key': 'synthetic' },
          },
          'plain-redirect',
        );

        expect(plugin._requestInit?.redirect).toBe('manual');
        expect(plain._requestInit?.redirect).toBeUndefined();
      });

      /**
       * Sends `init` (the optional GET/SSE probe by default) to /mcp through
       * the compatibility fetch over a stub answering `body` with `status`.
       *
       * 日本語
       * `body` と `status` で応答するスタブの上に互換 fetch を組み、`init`（既定は任意の GET/SSE 問い合わせ）を
       * /mcp に送る。
       *
       * 【補足】以下のテスト群は createStreamableHttpCompatibilityFetch の「GET 非対応の正規化」を検証する。
       * 書き換え対象は「Accept に text/event-stream を含む GET（任意の SSE ストリーム）」で 400/404/422/501 が返った時だけで、
       * それを SDK が理解する 405 に変換する。POST・非 SSE の GET・5xx・再開（Last-Event-ID）・既に 405 の応答は書き換えない。
       */
      async function compatFetch(
        name: string,
        body: BodyInit | null,
        status: number,
        init: RequestInit = {
          method: 'GET',
          headers: { Accept: 'text/event-stream' },
        },
      ) {
        const fetchFn = vi
          .fn<typeof fetch>()
          .mockResolvedValue(new Response(body, { status }));
        const response = await createStreamableHttpCompatibilityFetch(
          name,
          fetchFn,
        )('http://test-server/mcp', init);
        return { fetchFn, response };
      }
      const getJson = () => ({
        method: 'GET',
        headers: { Accept: 'application/json' },
      });
      // 【補足】合成された 405（本文なし）に変換されたことを確認するヘルパー。
      async function expectUnsupported(fetchFn: Mock, response: Response) {
        expect(fetchFn).toHaveBeenCalledTimes(1);
        expect(response.status).toBe(405);
        expect(response.statusText).toBe('Method Not Allowed');
        expect(await response.text()).toBe('');
      }
      // 【補足】元の応答がそのまま（ステータス・本文とも）通過したことを確認するヘルパー。
      async function expectPassedThrough(
        response: Response,
        status: number,
        text: string,
      ) {
        expect(response.status).toBe(status);
        expect(await response.text()).toBe(text);
      }
      // 【補足】警告ログに応答本文の抜粋（Response body:）が含まれていないことを確認するヘルパー。
      const expectNoBodyDiagnostics = () =>
        expect(mockDebugLogger.warn).toHaveBeenCalledWith(
          expect.not.stringContaining('Response body:'),
        );

      // 【補足】Spring AI のサーバーは任意の GET SSE を 400 で拒否する（#4521）。
      it('treats 400 from optional GET SSE stream as unsupported', async () => {
        const { fetchFn, response } = await compatFetch(
          'spring-ai',
          'bad method',
          400,
        );
        await expectUnsupported(fetchFn, response);
      });

      it('treats 404 from optional GET SSE stream as unsupported', async () => {
        // Streamable HTTP servers with no GET route at all reject the optional
        // standalone GET/SSE notification stream with 404 — e.g. the official
        // MCP SDK's documented stateless StreamableHTTPServerTransport pattern
        // behind Express, where 404 is Express's own default fallthrough for
        // the unhandled GET (#8784). (Note: context7 returns a raw 405, which
        // the SDK tolerates natively — the earlier claim that it returned 404
        // was retracted in the issue as a reporter-side misconfiguration.)
        //
        // 日本語
        // GET ルートを一切持たない Streamable HTTP サーバーは、任意のスタンドアロン GET/SSE 通知ストリームを
        // 404 で拒否する — 例: Express の背後で、公式 MCP SDK が文書化しているステートレスな
        // StreamableHTTPServerTransport のパターンを使う場合、処理されない GET に対して Express 自身の既定の
        // フォールスルーが 404 を返す（#8784）。（注: context7 は生の 405 を返し、SDK はそれをそのまま許容する —
        // 404 を返すという以前の主張は、報告者側の設定ミスだったとして Issue 内で撤回された。）
        const { fetchFn, response } = await compatFetch(
          'no-get-route',
          'not found',
          404,
        );
        await expectUnsupported(fetchFn, response);
      });

      // 【補足】一部のゲートウェイは任意の GET を 422 や 501 に変換するので、それらも非対応として扱うこと。
      it.each([422, 501])(
        'treats %i from optional GET SSE stream as unsupported',
        async (status) => {
          const fetchFn = vi
            .fn<typeof fetch>()
            .mockResolvedValue(new Response('gateway rejection', { status }));
          const fetchWithFallback = createStreamableHttpCompatibilityFetch(
            `gateway-${status}`,
            fetchFn,
          );

          const response = await fetchWithFallback('http://test-server/mcp', {
            method: 'GET',
            headers: { Accept: 'text/event-stream' },
          });

          expect(response.status).toBe(405);
          expect(response.statusText).toBe('Method Not Allowed');
          expect(await response.text()).toBe('');
        },
      );

      it('does not rewrite non-SSE GET 404 responses', async () => {
        const { response } = await compatFetch(
          'plain-get-404',
          'not found',
          404,
          getJson(),
        );
        await expectPassedThrough(response, 404, 'not found');
      });

      it('does not rewrite POST 404 responses', async () => {
        // The SDK's real POST requests set this exact Accept header
        // (streamableHttp.ts's transport always sends
        // 'application/json, text/event-stream'), so the method check is
        // the only thing standing between a genuine tool-call 404 and being
        // silently rewritten into a synthetic 405 — the Accept header alone
        // does not disambiguate POST from the optional GET/SSE probe.
        //
        // 日本語
        // SDK の実際の POST リクエストはまさにこの Accept ヘッダーを付ける（streamableHttp.ts のトランスポートは常に
        // 'application/json, text/event-stream' を送る）ので、本物のツール呼び出しの 404 が合成の 405 へ
        // 黙って書き換えられるのを防いでいるのはメソッドの判定だけである — Accept ヘッダーだけでは POST と
        // 任意の GET/SSE 問い合わせを区別できない。
        const { response } = await compatFetch('post-404', 'not found', 404, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
          },
        });
        await expectPassedThrough(response, 404, 'not found');
      });

      it('bounds the fallback body excerpt read when the 404 body stalls', async () => {
        // A server that answers the optional GET/SSE probe with 404 headers and
        // then never sends a body chunk must not park the diagnostics read
        // forever: the MCP dispatcher runs with `headersTimeout: 0,
        // bodyTimeout: 0` and nothing above this wrapper bounds the body.
        //
        // 日本語
        // 任意の GET/SSE 問い合わせに 404 のヘッダーを返したきり本文を 1 チャンクも送らないサーバーに対して、
        // 診断用の本文読み取りを永久に止めてはならない: MCP のディスパッチャーは `headersTimeout: 0,
        // bodyTimeout: 0`（タイムアウト無効）で動いており、このラッパーより上に本文の読み取りを制限するものは無い。
        vi.useFakeTimers();
        try {
          const pending = compatFetch(
            'stalled-404-body',
            // Headers are already delivered; the body never yields.
            // ヘッダーは届いているが、本文は決して流れてこない。
            new ReadableStream({ pull: () => new Promise<void>(() => {}) }),
            404,
          );
          await vi.advanceTimersByTimeAsync(2_000);
          const { response } = await pending;

          expect(response.status).toBe(405);
          expectNoBodyDiagnostics();
        } finally {
          vi.useRealTimers();
        }
      });

      it('omits response body diagnostics when the fallback body is empty', async () => {
        const { response } = await compatFetch('empty-body', null, 400);

        expect(response.status).toBe(405);
        expectNoBodyDiagnostics();
      });

      // 【補足】ログに出す本文の抜粋は 512 文字で切り詰めること（巨大な HTML エラーページ等でログが溢れないように）。
      it('truncates Streamable HTTP GET SSE error body diagnostics', async () => {
        const { response } = await compatFetch(
          'large-error-body',
          'x'.repeat(1024),
          400,
        );

        expect(response.status).toBe(405);
        expect(mockDebugLogger.warn).toHaveBeenCalledWith(
          expect.stringContaining(
            `Response body: ${JSON.stringify(`${'x'.repeat(512)}...`)}`,
          ),
        );
        expect(mockDebugLogger.warn).not.toHaveBeenCalledWith(
          expect.stringContaining('x'.repeat(600)),
        );
      });

      // 【補足】Accept に charset などのパラメータが付いていても SSE の GET と判定すること。
      it('treats parameterized GET SSE Accept headers as unsupported', async () => {
        const { response } = await compatFetch('spring-ai', 'bad method', 400, {
          method: 'GET',
          headers: {
            Accept: 'application/json, text/event-stream; charset=utf-8',
          },
        });

        expect(response.status).toBe(405);
      });

      // 【補足】502 などのサーバーエラーは「非対応」ではなく本当の障害なので隠さないこと。
      it('does not hide Streamable HTTP GET SSE server errors', async () => {
        const { response } = await compatFetch(
          'server-error',
          'server exploded',
          502,
        );

        expect(response.status).toBe(502);
      });

      it('does not rewrite the SDK-native GET SSE unsupported sentinel', async () => {
        const { response } = await compatFetch(
          'native-unsupported',
          'method not allowed',
          405,
        );
        await expectPassedThrough(response, 405, 'method not allowed');
      });

      // 【補足】Last-Event-ID 付きの GET はストリームの再開要求であり、その 400（例: 不正なカーソル）は意味のあるエラーなので書き換えないこと。
      it('does not rewrite resumable GET SSE errors with Last-Event-ID', async () => {
        const body = '{"error":"invalid cursor"}';
        const { response } = await compatFetch('resume-error', body, 400, {
          method: 'GET',
          headers: {
            Accept: 'text/event-stream',
            'Last-Event-ID': 'event-123',
          },
        });
        await expectPassedThrough(response, 400, body);
      });

      it('does not rewrite non-SSE GET responses', async () => {
        const { response } = await compatFetch(
          'plain-get',
          'bad request',
          400,
          getJson(),
        );

        expect(response.status).toBe(400);
      });

      it('does not rewrite POST responses', async () => {
        const { response } = await compatFetch(
          'post-test',
          'bad request',
          400,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
          },
        );

        expect(response.status).toBe(400);
      });
    });

    describe('should connect via url', () => {
      it('without headers', async () => {
        const transport = await transportFor({ url: 'http://test-server' });
        expect(transport).toBeInstanceOf(SSEClientTransport);
        expect(transport._url).toEqual(new URL('http://test-server'));
      });

      it('with headers', async () => {
        const transport = await transportFor({
          url: 'http://test-server',
          headers: { Authorization: 'derp' },
        });

        expect(transport).toBeInstanceOf(SSEClientTransport);
        expect(transport._url).toEqual(new URL('http://test-server'));
        expect(transport._requestInit?.headers).toEqual({
          Authorization: 'derp',
        });
      });
    });

    // 【補足】ここから stdio（子プロセス起動）トランスポートの検証。子プロセスに渡す環境変数（env）の扱いが中心で、
    // 秘密情報の除去や Windows の PATH 正規化など、セキュリティと移植性に関わる。
    /** Creates a stdio transport for `config`; returns the constructor spy. （`config` で stdio トランスポートを作り、コンストラクターのスパイを返す） */
    async function spawnStdio(
      config: MCPServerConfig = { command: 'test-command' },
    ) {
      const mockedTransport = stubStdio();
      await createTransport('test-server', config, false);
      return mockedTransport;
    }
    /** The env handed to the stdio child spawned for `config`. （`config` で起動される stdio 子プロセスに渡される環境変数） */
    const spawnedEnv = async (config?: MCPServerConfig) =>
      (await spawnStdio(config)).mock.calls[0]?.[0]?.env ?? {};
    const setEnv = (env: NodeJS.ProcessEnv) => {
      process.env = { ...ORIGINAL_ENV, ...env };
    };

    it('should connect via command', async () => {
      const mockedTransport = await spawnStdio({
        command: 'test-command',
        args: ['--foo', 'bar'],
        env: { FOO: 'bar' },
        cwd: 'test/cwd',
      });

      expect(mockedTransport).toHaveBeenCalledWith({
        command: 'test-command',
        args: ['--foo', 'bar'],
        cwd: 'test/cwd',
        // Use objectContaining because normalizePathEnvForWindows deduplicates
        // PATH entries on Windows, so the env won't be an exact spread match.
        // normalizePathEnvForWindows が Windows で PATH の重複を除くため、env は単純な展開結果と完全一致しない。
        // そこで objectContaining（部分一致）を使う。
        env: expect.objectContaining({ FOO: 'bar' }),
        stderr: 'pipe',
      });
    });

    // 【補足】Qwen 内部のデーモン用トークンは、エージェントが起動する stdio サーバー（第三者のコードかもしれない）に
    // 決して渡さないこと。一方 GH_TOKEN のようにサーバーが正当に必要とする第三者の資格情報は残す。
    it('strips Qwen-internal daemon secrets from the stdio child env (#6601)', async () => {
      setEnv({
        QWEN_SERVER_TOKEN: 'serve-secret',
        QWEN_DAEMON_TOKEN: 'daemon-secret',
        GH_TOKEN: 'gh-abc',
      });

      const transportEnv = await spawnedEnv();
      // Internal daemon secrets must never reach an agent-launched stdio server.
      // 内部のデーモン用秘密情報は、エージェントが起動した stdio サーバーに決して届いてはならない。
      expect(transportEnv['QWEN_SERVER_TOKEN']).toBeUndefined();
      expect(transportEnv['QWEN_DAEMON_TOKEN']).toBeUndefined();
      // Third-party credentials the server may legitimately need are preserved.
      // サーバーが正当に必要としうる第三者の資格情報は保持される。
      expect(transportEnv['GH_TOKEN']).toBe('gh-abc');
    });

    // 【補足】Linux の AppImage 版デスクトップアプリは、同梱 Python 用の PYTHONHOME/PYTHONPATH を設定して起動される。
    // それが子の MCP サーバー（Python 製が多い）に継承されるとユーザーの Python が壊れるので、
    // デスクトップシェル配下（QWEN_CODE_DESKTOP=1）でだけ取り除くこと。以下 3 件はその境界条件。
    it('strips the AppImage Python environment from stdio children only under the desktop shell (#11718)', async () => {
      setEnv({
        QWEN_CODE_DESKTOP: '1',
        PYTHONHOME: '/tmp/.mount_qwen/usr/',
        PYTHONPATH: '/tmp/.mount_qwen/usr/share/pyshared/',
      });

      const transportEnv = await spawnedEnv();
      expect(transportEnv['PYTHONHOME']).toBeUndefined();
      expect(transportEnv['PYTHONPATH']).toBeUndefined();
    });

    it('keeps an explicit PYTHONHOME from the server config under the desktop shell (#11718)', async () => {
      setEnv({ QWEN_CODE_DESKTOP: '1', PYTHONHOME: '/tmp/.mount_qwen/usr/' });

      const transportEnv = await spawnedEnv({
        command: 'test-command',
        env: { PYTHONHOME: '/home/user/py313' },
      });
      // An explicit per-server override still wins — the strip only covers
      // the inherited (AppImage) value, not an operator's deliberate setting.
      // サーバーごとの明示的な上書きは引き続き優先される — 除去の対象は（AppImage から）継承した値だけで、
      // 運用者が意図して設定した値ではない。
      expect(transportEnv['PYTHONHOME']).toBe('/home/user/py313');
    });

    it('leaves a user-provided PYTHONHOME untouched outside the desktop shell (#11718)', async () => {
      setEnv({ PYTHONHOME: '/home/user/py313' });
      delete process.env['QWEN_CODE_DESKTOP'];

      const transportEnv = await spawnedEnv();
      expect(transportEnv['PYTHONHOME']).toBe('/home/user/py313');
    });

    /** Simulates Windows with both PATH and Path in the parent env. （親の環境変数に PATH と Path の両方がある Windows を模擬する） */
    function mockWindowsPaths() {
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
      setEnv({
        PATH: 'C:\\Windows\\System32;C:\\Shared\\Tools',
        Path: 'C:\\Users\\tester\\bin;C:\\Shared\\Tools',
      });
    }

    // 【補足】Windows の環境変数名は大文字小文字を区別しないが、Node の process.env をコピーすると PATH と Path が
    // 別キーとして並び、子プロセスでどちらが使われるか不定になる。そこで PATH 1 つに統合（重複は除去）すること。
    it('should normalize PATH-like env keys on Windows for stdio transport', async () => {
      mockWindowsPaths();
      const mockedTransport = await spawnStdio({
        command: 'test-command',
        env: { FOO: 'bar' },
      });

      expect(mockedTransport).toHaveBeenCalledWith({
        command: 'test-command',
        args: [],
        cwd: undefined,
        env: expect.objectContaining({
          PATH: 'C:\\Windows\\System32;C:\\Shared\\Tools;C:\\Users\\tester\\bin',
          FOO: 'bar',
        }),
        stderr: 'pipe',
      });
      const transportOptions = mockedTransport.mock.calls[0]?.[0];
      expect(transportOptions?.env?.['Path']).toBeUndefined();
    });

    it('should let server config PATH override parent PATH on Windows', async () => {
      mockWindowsPaths();
      const transportEnv = await spawnedEnv({
        command: 'test-command',
        env: { PATH: 'C:\\ServerToolchain\\bin' },
      });

      // Server-provided PATH should fully replace the parent PATH, not merge
      // サーバー設定の PATH は親の PATH とマージせず、完全に置き換えるべき。
      expect(transportEnv['PATH']).toBe('C:\\ServerToolchain\\bin');
      expect(transportEnv['Path']).toBeUndefined();
    });

    it('should connect via command without cwd', async () => {
      const mockedTransport = await spawnStdio({
        command: 'test-command',
        args: ['--foo', 'bar'],
      });

      expect(mockedTransport).toHaveBeenCalledWith({
        command: 'test-command',
        args: ['--foo', 'bar'],
        cwd: undefined,
        env: expect.any(Object),
        stderr: 'pipe',
      });
    });

    // 【補足】設定された cwd が存在しなければ、子プロセス起動時の分かりにくいエラーではなく、
    // サーバー名と cwd を含む明確なエラーにすること（mockExistsSync を 1 回だけ false にする）。
    it('should throw if cwd does not exist', async () => {
      mockExistsSync.mockReturnValueOnce(false);

      await expect(
        createTransport(
          'test-server',
          { command: 'test-command', cwd: '/nonexistent/path' },
          false,
        ),
      ).rejects.toThrow(
        "MCP server 'test-server': configured cwd does not exist: /nonexistent/path",
      );
    });

    // 【補足】authProviderType に応じた認証プロバイダーの付与。GOOGLE_CREDENTIALS は Google の ADC（Application Default
    // Credentials）、SERVICE_ACCOUNT_IMPERSONATION はサービスアカウントのなりすまし（ID トークン発行）を使う。
    // どちらも URL（httpUrl または url）が必須で、無ければエラー。
    describe('useGoogleCredentialProvider', () => {
      const googleAuth = () => ({
        authProviderType: AuthProviderType.GOOGLE_CREDENTIALS,
        oauth: { scopes: ['scope1'] },
      });

      it('should use GoogleCredentialProvider when specified', async () => {
        const transport = await transportFor({
          httpUrl: 'http://test.googleapis.com',
          ...googleAuth(),
        });

        expect(transport).toBeInstanceOf(StreamableHTTPClientTransport);
        expect(transport._oauthProvider).toBeInstanceOf(
          GoogleCredentialProvider,
        );
        expect(transport._fetch).toEqual(expect.any(Function));
      });

      it('should use GoogleCredentialProvider with SSE transport', async () => {
        const transport = await transportFor({
          url: 'http://test.googleapis.com',
          ...googleAuth(),
        });

        expect(transport).toBeInstanceOf(SSEClientTransport);
        expect(transport._oauthProvider).toBeInstanceOf(
          GoogleCredentialProvider,
        );
      });

      it('should throw an error if no URL is provided with GoogleCredentialProvider', async () => {
        await expect(
          createTransport('test-server', googleAuth(), false),
        ).rejects.toThrow(
          'URL must be provided in the config for Google Credentials provider',
        );
      });
    });

    describe('useServiceAccountImpersonationProvider', () => {
      const impersonation = () => ({
        authProviderType: AuthProviderType.SERVICE_ACCOUNT_IMPERSONATION,
        targetAudience: 'test-audience',
        targetServiceAccount: 'mcp@test-project.iam.gserviceaccount.com',
      });

      it('should use ServiceAccountImpersonationProvider when specified', async () => {
        const transport = await transportFor({
          httpUrl: 'http://test.googleapis.com',
          ...impersonation(),
        });

        expect(transport).toBeInstanceOf(StreamableHTTPClientTransport);
        expect(transport._oauthProvider).toBeInstanceOf(
          ServiceAccountImpersonationProvider,
        );
        expect(transport._fetch).toEqual(expect.any(Function));
      });

      it('should use ServiceAccountImpersonationProvider with SSE transport', async () => {
        const transport = await transportFor({
          url: 'http://test.googleapis.com',
          ...impersonation(),
        });

        expect(transport).toBeInstanceOf(SSEClientTransport);
        expect(transport._oauthProvider).toBeInstanceOf(
          ServiceAccountImpersonationProvider,
        );
      });

      it('should throw an error if no URL is provided with ServiceAccountImpersonationProvider', async () => {
        await expect(
          createTransport('test-server', impersonation(), false),
        ).rejects.toThrow(
          'A url or httpUrl must be provided for the Service Account Impersonation provider',
        );
      });
    });

    // 【補足】OAuth・サービスアカウント認証付きの httpUrl トランスポートでも、互換 fetch（GET 非対応の正規化等）が
    // 配線されていること、およびトークンが得られない場合の扱い（OAuth 設定ありならエラー、保存済み資格情報だけなら
    // 警告して認証なしで作成し 401 を想定）を検証する。
    describe('authenticated Streamable HTTP compatibility fetch', () => {
      afterEach(() => {
        vi.mocked(MCPOAuthProvider).mockReset();
        vi.mocked(MCPOAuthTokenStorage).mockReset();
      });

      const oauthConfig = () => ({
        httpUrl: 'http://test-server',
        oauth: { enabled: true, clientId: 'client-id' },
      });

      it('throws the /mcp instruction when OAuth has no valid token', async () => {
        const { getValidToken } = mockOAuthProvider({
          getValidToken: vi.fn().mockResolvedValue(null),
        });

        await expect(
          createTransport('oauth-test-server', oauthConfig(), false),
        ).rejects.toThrow(
          getMcpOAuthDialogInstruction('authenticate', 'oauth-test-server'),
        );
        expect(getValidToken).toHaveBeenCalledWith('oauth-test-server', {
          enabled: true,
          clientId: 'client-id',
        });
      });

      it('warns when stored OAuth credentials cannot produce a token', async () => {
        const getCredentials = mockTokenStorage(
          vi.fn().mockResolvedValue({ clientId: 'client-id' }),
        );
        const { getValidToken } = mockOAuthProvider({
          getValidToken: vi.fn().mockResolvedValue(null),
        });

        const transport = await transportFor(
          { httpUrl: 'http://test-server' },
          'oauth-test-server',
        );

        expect(transport).toBeInstanceOf(StreamableHTTPClientTransport);
        expect(getCredentials).toHaveBeenCalledWith('oauth-test-server');
        expect(getValidToken).toHaveBeenCalledWith('oauth-test-server', {
          clientId: 'client-id',
        });
        expect(mockDebugLogger.warn).toHaveBeenCalledWith(
          "Stored OAuth credentials exist for server 'oauth-test-server' but no valid token could be obtained. Transport will be created without authentication; expect a 401. " +
            getMcpOAuthDialogInstruction(
              're-authenticate',
              'oauth-test-server',
            ),
        );
      });

      it('wires the compatibility fetch for OAuth httpUrl transports', async () => {
        const { getValidToken } = mockOAuthProvider({
          getValidToken: vi.fn().mockResolvedValue('oauth-token'),
        });

        const transport = await transportFor(
          oauthConfig(),
          'oauth-test-server',
        );

        expect(transport).toBeInstanceOf(StreamableHTTPClientTransport);
        expect(getValidToken).toHaveBeenCalledWith('oauth-test-server', {
          enabled: true,
          clientId: 'client-id',
        });
        expect(transport._fetch).toEqual(expect.any(Function));
      });

      it('wires the compatibility fetch for service account httpUrl transports', async () => {
        const transport = await transportFor(
          {
            httpUrl: 'http://test-server',
            authProviderType: AuthProviderType.SERVICE_ACCOUNT_IMPERSONATION,
            targetAudience: 'client.apps.googleusercontent.com',
            targetServiceAccount:
              'service-account@example-project.iam.gserviceaccount.com',
          },
          'service-account-test-server',
        );

        expect(transport).toBeInstanceOf(StreamableHTTPClientTransport);
        expect(transport._fetch).toEqual(expect.any(Function));
      });
    });
  });
  // 【補足】isEnabled(): includeTools / excludeTools によるツールの有効判定。exclude が最優先、include があれば
  // そこに含まれるものだけ有効。include の 'myTool()' のような括弧付き表記も同名として扱う。名前の無い宣言は無効。
  describe('isEnabled', () => {
    const funcDecl = { name: 'myTool' };
    const serverName = 'myServer';

    it.each<[string, MCPServerConfig, boolean]>([
      [
        'should return true if no include or exclude lists are provided',
        {},
        true,
      ],
      [
        'should return false if the tool is in the exclude list',
        { excludeTools: ['myTool'] },
        false,
      ],
      [
        'should return true if the tool is in the include list',
        { includeTools: ['myTool'] },
        true,
      ],
      [
        'should return true if the tool is in the include list with parentheses',
        { includeTools: ['myTool()'] },
        true,
      ],
      [
        'should return false if the include list exists but does not contain the tool',
        { includeTools: ['anotherTool'] },
        false,
      ],
      [
        'should return false if the tool is in both the include and exclude lists',
        { includeTools: ['myTool'], excludeTools: ['myTool'] },
        false,
      ],
    ])('%s', (_title, mcpServerConfig, expected) => {
      expect(isEnabled(funcDecl, serverName, mcpServerConfig)).toBe(expected);
    });

    it('should return false if the function declaration has no name', () => {
      expect(isEnabled({}, serverName, {})).toBe(false);
    });
  });

  // 【補足】MCP サーバーのステータスはモジュールレベルのグローバル Map で管理され、UI などがリスナーで変化を購読する。
  // removeMCPServerStatus() がエントリを消し、リスナーに undefined（＝削除）を通知することを検証する。
  describe('removeMCPServerStatus', () => {
    afterEach(() => {
      // Clean up any state left in the module-level registry between tests.
      // テスト間でモジュールレベルのレジストリに残った状態を掃除する。
      for (const name of getAllMCPServerStatuses().keys()) {
        removeMCPServerStatus(name);
      }
    });

    it('removes the entry from the global status map', () => {
      updateMCPServerStatus('srv-a', MCPServerStatus.DISCONNECTED);
      expect(getAllMCPServerStatuses().has('srv-a')).toBe(true);

      removeMCPServerStatus('srv-a');

      expect(getAllMCPServerStatuses().has('srv-a')).toBe(false);
      // getMCPServerStatus falls back to DISCONNECTED for unknown servers,
      // but the snapshot map should no longer include the entry.
      // getMCPServerStatus は未知のサーバーに対して DISCONNECTED を返す（フォールバック）が、
      // スナップショットの Map にはもうエントリが含まれていないはず。
      expect(getMCPServerStatus('srv-a')).toBe(MCPServerStatus.DISCONNECTED);
    });

    it('notifies listeners with undefined to signal removal', () => {
      const events: Array<[string, MCPServerStatus | undefined]> = [];
      const listener = (name: string, status: MCPServerStatus | undefined) => {
        events.push([name, status]);
      };
      addMCPStatusChangeListener(listener);

      updateMCPServerStatus('srv-b', MCPServerStatus.CONNECTED);
      removeMCPServerStatus('srv-b');

      removeMCPStatusChangeListener(listener);

      expect(events).toEqual([
        ['srv-b', MCPServerStatus.CONNECTED],
        ['srv-b', undefined],
      ]);
    });

    it('is a no-op (no listener fired) when the server is not tracked', () => {
      const listener = vi.fn();
      addMCPStatusChangeListener(listener);

      removeMCPServerStatus('never-registered');

      removeMCPStatusChangeListener(listener);
      expect(listener).not.toHaveBeenCalled();
    });

    /** A stdio client with close() (plus `extra`) over `transport`. （`transport` 上の、close() を持つ（`extra` も足した）stdio クライアント） */
    const closableClient = (transport: Obj, extra: Obj = {}) =>
      mockStdioClient({ close: vi.fn(), ...extra }, transport);

    it('a stale status update from an in-flight connect cannot resurrect a removed server', async () => {
      // Race scenario from PR review: `disableMcpServer` removes the entry,
      // but `McpClient.connect()`'s catch block could still fire afterwards
      // and call `updateStatus(DISCONNECTED)`. The `isDisconnecting` guard
      // inside `McpClient.updateStatus` must prevent that resurrection.
      //
      // 日本語
      // PR レビューで指摘された競合（race）のシナリオ: `disableMcpServer` がエントリを削除したのに、
      // その後で `McpClient.connect()` の catch ブロックが発火して `updateStatus(DISCONNECTED)` を
      // 呼ぶ可能性がある。`McpClient.updateStatus` 内の `isDisconnecting` ガードが、この「復活」を
      // 防がなければならない。
      closableClient(
        { close: vi.fn() },
        { connect: vi.fn().mockRejectedValue(new Error('connect failed')) },
      );
      const client = newClient('racy-server');

      // Kick off connect() but don't await it; it will reject and run its
      // catch block which calls updateStatus(DISCONNECTED).
      // connect() を開始するが await はしない。それは reject され、updateStatus(DISCONNECTED) を呼ぶ catch ブロックを実行する。
      const connectPromise = client.connect();

      // Simulate the disable path running before connect's catch fires.
      // connect の catch が発火する前に、無効化の処理経路が走る状況を模擬する。
      await client.disconnect();
      removeMCPServerStatus('racy-server');

      // Now let the rejected connect propagate.
      // ここで reject された connect を伝播させる。
      await expect(connectPromise).rejects.toThrow('connect failed');

      // The entry must remain absent — no resurrection.
      // エントリは無いままでなければならない — 復活しない。
      expect(getAllMCPServerStatuses().has('racy-server')).toBe(false);
      // Same invariant for the failure-cause map: the status write is
      // suppressed by the `isDisconnecting` guard, and the lastError record
      // in connect()'s catch must be gated the same way — otherwise the
      // doomed in-flight connect resurrects an orphan cause entry that
      // `removeMCPServerStatus` already dropped (persisting until process
      // exit and misattributing to a later re-added incarnation).
      //
      // 日本語
      // 失敗原因の Map にも同じ不変条件: ステータスの書き込みは `isDisconnecting` ガードで抑止されるので、
      // connect() の catch での lastError の記録も同じ条件で抑止しなければならない — さもないと、
      // 打ち切られる運命の進行中の connect が、`removeMCPServerStatus` で消したはずの原因エントリを
      // 孤立した状態で復活させる（プロセス終了まで残り、後で再追加された同名サーバーの原因と誤認される）。
      expect(getMCPServerLastError('racy-server')).toBeUndefined();
    });

    it('disconnect() propagates DISCONNECTED to the global registry', async () => {
      // Regression: a previous version set `isDisconnecting = true` BEFORE
      // calling `updateStatus(DISCONNECTED)`, and `updateStatus`'s guard
      // (designed to block stale `connect()` catch updates) silently
      // swallowed the write. The global registry stayed CONNECTED forever,
      // so `Config.getFailedMcpServerNames()` (which filters
      // `status !== CONNECTED`) omitted timeout-disconnected servers from
      // the non-interactive failure banner and the Footer's MCP health
      // pill kept counting them as healthy.
      //
      // 日本語
      // 回帰テスト: 以前の版は `updateStatus(DISCONNECTED)` を呼ぶ「前に」`isDisconnecting = true` を設定しており、
      // （古い `connect()` の catch による更新を止めるための）`updateStatus` のガードがその書き込みを黙って
      // 握りつぶしていた。グローバルなレジストリは永遠に CONNECTED のままになり、`status !== CONNECTED` で
      // 絞り込む `Config.getFailedMcpServerNames()` がタイムアウトで切断されたサーバーを非対話モードの失敗バナーから
      // 漏らし、フッターの MCP ヘルス表示もそれらを健全と数え続けた。
      closableClient({ close: vi.fn().mockResolvedValue(undefined) });
      const client = clientInWorkspace('healthy-server');

      await client.connect();
      // After connect, the registry should show CONNECTED.
      // 接続後、レジストリは CONNECTED を示すはず。
      expect(getMCPServerStatus('healthy-server')).toBe(
        MCPServerStatus.CONNECTED,
      );

      await client.disconnect();
      // After an intentional disconnect, the global registry MUST reflect
      // DISCONNECTED — otherwise downstream code (failure banner, health
      // pill) treats the server as still healthy.
      // 意図的に切断した後は、グローバルなレジストリが DISCONNECTED を反映しなければならない — さもないと
      // 下流のコード（失敗バナー、ヘルス表示）がサーバーをまだ健全だと扱う。
      expect(getMCPServerStatus('healthy-server')).toBe(
        MCPServerStatus.DISCONNECTED,
      );

      // Cleanup the registry entry so this test doesn't leak.
      // このテストの状態が漏れないよう、レジストリのエントリを片付ける。
      removeMCPServerStatus('healthy-server');
    });

    it('disconnect() terminates a Streamable HTTP session before closing the transport (issue #9944)', async () => {
      // The SDK's `transport.close()` only tears down local state; the
      // server-side session stays alive unless we send the spec's DELETE
      // (`terminateSession()`). An abandoned session keeps occupying
      // single-session servers, which then reject every later `initialize`
      // with "Server already initialized".
      //
      // 日本語
      // SDK の `transport.close()` はローカルの状態を片付けるだけで、仕様の DELETE（`terminateSession()`）を
      // 送らない限りサーバー側のセッションは生き続ける。放置されたセッションは単一セッションしか持てないサーバーを
      // 占有し続け、以後のすべての `initialize` が「Server already initialized」で拒否される。
      const callOrder: string[] = [];
      const mockedTransport = {
        terminateSession: vi.fn().mockImplementation(async () => {
          callOrder.push('terminateSession');
        }),
        close: vi.fn().mockImplementation(async () => {
          callOrder.push('close');
        }),
      };
      closableClient(mockedTransport);
      const client = clientInWorkspace('http-server');

      await client.connect();
      await client.disconnect();

      expect(mockedTransport.terminateSession).toHaveBeenCalledTimes(1);
      // Termination must happen while the transport can still send
      // requests — i.e. before `close()` aborts it.
      // セッション終了は、トランスポートがまだリクエストを送れる間 — つまり `close()` が中断する前 — に行わなければならない。
      expect(callOrder).toEqual(['terminateSession', 'close']);

      removeMCPServerStatus('http-server');
    });

    it('disconnect() swallows session-termination failures (issue #9944)', async () => {
      // A dead server must not block teardown: the DELETE fails, but
      // disconnect still completes and closes the transport.
      // 死んだサーバーが後片付けを妨げてはならない: DELETE は失敗するが、disconnect は完了しトランスポートを閉じる。
      const mockedTransport = {
        terminateSession: vi.fn().mockRejectedValue(new Error('ECONNREFUSED')),
        close: vi.fn().mockResolvedValue(undefined),
      };
      closableClient(mockedTransport);
      const client = clientInWorkspace('dead-http-server');

      await client.connect();
      await expect(client.disconnect()).resolves.toBeUndefined();
      expect(mockedTransport.close).toHaveBeenCalledTimes(1);
      expect(client.getStatus()).toBe(MCPServerStatus.DISCONNECTED);

      removeMCPServerStatus('dead-http-server');
    });

    it('disconnect() does not hang when terminateSession never responds (issue #9944)', async () => {
      // A live-but-unresponsive server (TCP open, never answers the DELETE)
      // must not block teardown: the SDK's `terminateSession()` has no
      // timeout of its own and the transport's abort controller is only
      // aborted by `close()` — which runs after the await. `disconnect()`
      // therefore bounds the call and proceeds to `close()`, which aborts
      // the still-in-flight request.
      //
      // 日本語
      // 生きているが応答しないサーバー（TCP は開いているが DELETE に答えない）が後片付けを妨げてはならない:
      // SDK の `terminateSession()` 自体にはタイムアウトがなく、トランスポートの中断コントローラー（AbortController）は
      // `close()` でしか中断されない — そして close() は await の後に実行される。そのため `disconnect()` は
      // この呼び出しに時間制限を設けて `close()` へ進み、close() がまだ進行中のリクエストを中断する。
      vi.useFakeTimers();
      try {
        const mockedTransport = {
          terminateSession: vi.fn(() => new Promise<void>(() => {})), // never settles （決して完了しない）
          close: vi.fn().mockResolvedValue(undefined),
        };
        closableClient(mockedTransport);
        const client = clientInWorkspace('unresponsive-http-server');

        await client.connect();
        const disconnected = client.disconnect();
        // The bounded wait fires, and teardown completes even though the
        // DELETE never got an answer.
        // 時間制限付きの待機が発火し、DELETE に応答が無くても後片付けは完了する。
        await vi.advanceTimersByTimeAsync(2_000);
        await expect(disconnected).resolves.toBeUndefined();
        expect(mockedTransport.close).toHaveBeenCalledTimes(1);
        expect(client.getStatus()).toBe(MCPServerStatus.DISCONNECTED);

        removeMCPServerStatus('unresponsive-http-server');
      } finally {
        vi.useRealTimers();
      }
    });

    it('records the connect failure cause in the status registry (issue #9944)', async () => {
      // Discovery is best-effort and swallows connect errors (the manager's
      // catch logs them via debugLogger only), so the status enum alone
      // cannot tell a consumer WHY a server is not CONNECTED. connect() must
      // record the cause so `qwen mcp reconnect` can print it.
      //
      // 日本語
      // ディスカバリーはベストエフォートで接続エラーを握りつぶす（マネージャーの catch は debugLogger に出すだけ）ので、
      // ステータスの列挙値だけでは、サーバーが CONNECTED でない「理由」を利用側に伝えられない。
      // `qwen mcp reconnect` が表示できるよう、connect() は原因を記録しなければならない。
      const cause = 'connect ECONNREFUSED 127.0.0.1:3939';
      const mockedClient = closableClient(
        { close: vi.fn().mockResolvedValue(undefined) },
        { connect: vi.fn().mockRejectedValue(new Error(cause)) },
      );
      const client = clientInWorkspace('cause-recording-server');

      await expect(client.connect()).rejects.toThrow(cause);
      expect(getMCPServerLastError('cause-recording-server')).toBe(cause);

      // A recovered connection clears the stale cause.
      // 接続が回復したら、古くなった原因は消去される。
      mockedClient.connect.mockResolvedValue(undefined);
      await client.connect();
      expect(getMCPServerLastError('cause-recording-server')).toBeUndefined();

      removeMCPServerStatus('cause-recording-server');
    });
  });

  // 【補足】hasNetworkTransport(): url（SSE）または httpUrl（Streamable HTTP）があればネットワーク経由のサーバーと判定する。
  describe('hasNetworkTransport', () => {
    it.each<[string, MCPServerConfig, boolean]>([
      [
        'should return true if only url is provided',
        { url: 'http://example.com' },
        true,
      ],
      [
        'should return true if only httpUrl is provided',
        { httpUrl: 'http://example.com' },
        true,
      ],
      [
        'should return true if both url and httpUrl are provided',
        { url: 'http://example.com/sse', httpUrl: 'http://example.com/http' },
        true,
      ],
      [
        'should return false if neither url nor httpUrl is provided',
        { command: 'do-something' },
        false,
      ],
      ['should return false for an empty config object', {}, false],
    ])('%s', (_title, config, expected) => {
      expect(hasNetworkTransport(config)).toBe(expected);
    });
  });
});
