/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  describe,
  it,
  expect,
  vi,
  beforeEach,
  afterEach,
  type Mocked,
  type Mock,
} from 'vitest';

// 【補足】このファイルの役割: ide-client.ts の IdeClient（IDE のコンパニオン拡張が立てる MCP サーバーへ
// HTTP または stdio で接続し、開いているファイル等の IDE コンテキストや diff 表示を仲介するシングルトン）の単体テスト。
// IdeClient は packages/core/src/config/config.ts や packages/cli の /ide コマンド（ideCommand.ts）から使われる。
// 主な検証対象:
// - connect(): 接続設定の探索順（環境変数のポートのロックファイル → 旧方式ファイル → ロックディレクトリ走査）、
//   HTTP / stdio の選択、失敗時のフォールバックポート、コンテナ内での host.docker.internal への切り替え、
//   ワークスペース不一致時の拒否とエラーメッセージ、接続ごとの IDE 信頼（trust）範囲。
// - getPortFromEnv() / getConnectionConfigFromFile() / getAllConnectionConfigs() などの private メソッド。
// - getIdeServerHost(): コンテナ判定と DNS 解決結果のキャッシュ。
// ファイルシステム・DNS・プロセス探索・MCP SDK・undici をすべてモックし、実際の IDE なしで動かす。
//
// 【補足】vi.hoisted() で作った値は、ファイル先頭へ巻き上げられる vi.mock() のファクトリからも参照できる。
// undici（Node.js の HTTP クライアント）の fetch と EnvHttpProxyAgent を偽物にし、プロキシ対応 fetch の検証に使う。
const { mockUndiciFetch, mockProxyAgent, mockEnvHttpProxyAgent } = vi.hoisted(
  () => {
    const proxyAgent = { kind: 'env-proxy-agent' };
    return {
      mockUndiciFetch: vi.fn(),
      mockProxyAgent: proxyAgent,
      mockEnvHttpProxyAgent: vi.fn(() => proxyAgent),
    };
  },
);
const { mockDebugLogger } = vi.hoisted(() => ({
  mockDebugLogger: {
    debug: vi.fn(),
    error: vi.fn(),
  },
}));

// 【補足】debugLogger も偽物にして、ログ出力（「ワークスペース不一致で無視した」等）をアサーションで確認できるようにする。
vi.mock('undici', () => ({
  EnvHttpProxyAgent: mockEnvHttpProxyAgent,
  fetch: mockUndiciFetch,
}));
vi.mock('../utils/debugLogger.js', () => ({
  createDebugLogger: () => mockDebugLogger,
}));

import {
  IdeClient,
  IDEConnectionStatus,
  getIdeServerHost,
  _resetCachedIdeServerHost,
} from './ide-client.js';
import { ideContextStore } from './ideContext.js';
import { IdeContextNotificationSchema } from './types.js';
import * as fs from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import * as dns from 'node:dns';
import { getIdeProcessInfo } from './process-utils.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { detectIde, IDE_DEFINITIONS } from './detect-ide.js';
import * as os from 'node:os';
import * as path from 'node:path';

// 【補足】node:fs は実物を土台に、ロックファイル読み込みに使う promises.readFile / readdir / stat / unlink と
// existsSync を差し替える。realpathSync は引数をそのまま返す（シンボリックリンク解決を無効化してパス比較を単純にする）。
// node:dns は lookup（host.docker.internal の DNS 解決）だけ差し替える。
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof fs>();
  return {
    ...(actual as object),
    promises: {
      ...actual.promises,
      readFile: vi.fn(),
      readdir: vi.fn(),
      stat: vi.fn(),
      unlink: vi.fn(),
    },
    realpathSync: (p: string) => p,
    existsSync: vi.fn().mockReturnValue(false),
  };
});
vi.mock('node:dns', async (importOriginal) => {
  const actual = await importOriginal<typeof dns>();
  return {
    ...(actual as object),
    lookup: vi.fn(),
  };
});
vi.mock('./process-utils.js');
vi.mock('@modelcontextprotocol/sdk/client/index.js');
vi.mock('@modelcontextprotocol/sdk/client/streamableHttp.js');
vi.mock('@modelcontextprotocol/sdk/client/stdio.js');
vi.mock('./detect-ide.js');
vi.mock('node:os');

// 【補足】以下はテストを短く書くためのヘルパー群。
// - vi.mocked() はモック関数としての型を付けるだけ（実行時は同じ関数）。readdir/stat はオーバーロードが多いので
//   使う形のシグネチャに `as Mock<...>` で絞り込んでいる。
// - IDE_DIR はグローバル IDE ディレクトリ（~/.qwen/ide）。lockFile() はその中の `<port>.lock`、
//   legacyFile() は旧方式の一時ディレクトリ上のファイル `qwen-code-ide-server-<pid|port>.json` のパス。
// - mcpUrl() は接続先 URL、bearer() は Authorization ヘッダー付きのトランスポートオプションに一致するマッチャー。
// - mismatch() はワークスペース不一致時に debugLogger.debug に出るメッセージ。
const readFile = vi.mocked(fs.promises.readFile);
const readdir = vi.mocked(fs.promises.readdir) as Mock<
  (path: fs.PathLike) => Promise<string[]>
>;
const stat = vi.mocked(fs.promises.stat) as Mock<
  (path: fs.PathLike) => Promise<fs.Stats>
>;
const IDE_DIR = path.join('/home/test', '.qwen', 'ide');
const lockFile = (port: string) => path.join(IDE_DIR, `${port}.lock`);
const legacyFile = (id: string) =>
  path.join('/tmp', `qwen-code-ide-server-${id}.json`);
const mcpUrl = (port: string, host = '127.0.0.1') =>
  new URL(`http://${host}:${port}/mcp`);
const bearer = (token: string) =>
  expect.objectContaining({
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
const mismatch = (source: string) =>
  `Ignoring ${source}: workspace "/other/workspace" does not match cwd "/test/workspace/sub-dir".`;

/** Every readFile resolves to `config` as JSON. （どのパスの readFile も `config` の JSON を返すようにする） */
const mockConfigFile = (config: object) =>
  readFile.mockResolvedValue(JSON.stringify(config));
/**
 * readFile serves `files` by path: an object comes back as JSON, `null`
 * throws 'not found', and any other path throws 'unexpected path'.
 *
 * 日本語
 * readFile がパスごとに `files` の内容を返すようにする: オブジェクトは JSON として返し、`null` なら
 * 'not found' を投げ、それ以外（未登録）のパスは 'unexpected path' を投げる。
 * 【補足】想定外のファイルを読みに行ったら例外になるので、実装がどのファイルを読むかも間接的に検証できる。
 */
const mockFiles = (files: Record<string, object | null>) =>
  readFile.mockImplementation(async (filePath: fs.PathLike | FileHandle) => {
    const file = String(filePath);
    if (!(file in files)) throw new Error(`unexpected path: ${file}`);
    const config = files[file];
    if (config === null) throw new Error('not found');
    return JSON.stringify(config);
  });
/** Locks ending in `fresh` are stamped now, every other one 1s earlier. （末尾が `fresh` のロックファイルは更新時刻を現在に、他は 1 秒前にする。走査結果を新しい順に並べる処理の検証用） */
const mockStatFresh = (fresh: string) =>
  stat.mockImplementation(async (filePath: fs.PathLike) => {
    const now = Date.now();
    const file = String(filePath);
    return { mtimeMs: file.endsWith(fresh) ? now : now - 1000 } as fs.Stats;
  });
// 【補足】コンテナ内を装う。existsSync が指定のマーカーファイル（Docker の /.dockerenv、Podman の /run/.containerenv）
// にだけ true を返すようにする。
const inContainer = (marker = '/.dockerenv') =>
  vi
    .mocked(fs.existsSync)
    .mockImplementation((filePath: fs.PathLike) => filePath === marker);

// 【補足】IdeClient の private メンバーにテストからアクセスするための型。TypeScript の private は
// コンパイル時だけのチェックなので、`as unknown as IdeClientInternals` と二段キャストすれば実行時には普通に呼べる
// （Java のリフレクションに相当する抜け道）。
interface IdeClientInternals {
  createProxyAwareFetch: (
    host: string,
  ) => (url: string, init?: RequestInit) => Promise<Response>;
  getPortFromEnv: () => string | undefined;
  getConnectionConfigFromFile: () => Promise<unknown>;
  getAllConnectionConfigs: (dir: string) => Promise<unknown[]>;
  workspaceRejectedPorts: Set<string>;
}
const internals = (client: IdeClient) =>
  client as unknown as IdeClientInternals;
// 【補足】シングルトンを取得して connect() まで済ませるヘルパー。statusOf/detailsOf は接続状態と詳細メッセージの取得。
const connectClient = async () => {
  const ideClient = await IdeClient.getInstance();
  await ideClient.connect();
  return ideClient;
};
/** Run the private getConnectionConfigFromFile on `client` (default: the singleton). （`client`（省略時はシングルトン）の private な getConnectionConfigFromFile を実行する） */
const readConfig = async (client?: IdeClient) =>
  internals(
    client ?? (await IdeClient.getInstance()),
  ).getConnectionConfigFromFile();
const statusOf = (client: IdeClient) => client.getConnectionStatus().status;
const detailsOf = (client: IdeClient) => client.getConnectionStatus().details;

describe('IdeClient', () => {
  let mockClient: Mocked<Client>;
  let mockHttpTransport: Mocked<StreamableHTTPClientTransport>;
  let mockStdioTransport: Mocked<StdioClientTransport>;

  beforeEach(async () => {
    // Reset singleton instance and cached host for test isolation
    // テスト間を独立させるため、シングルトンのインスタンスとキャッシュしたホストをリセットする。
    // 【補足】instancePromise は private static なので、型をキャストして直接 null を書き込んでいる。
    (
      IdeClient as unknown as {
        instancePromise: Promise<IdeClient> | null;
      }
    ).instancePromise = null;
    _resetCachedIdeServerHost();

    // Mock environment variables
    // 環境変数をモックする。
    // 【補足】既定は「VS Code の統合ターミナル内、IDE のワークスペースは /test/workspace、ポート/stdio の環境変数なし」。
    vi.stubEnv('TERM_PROGRAM', 'vscode');
    process.env['QWEN_CODE_IDE_WORKSPACE_PATH'] = '/test/workspace';
    delete process.env['QWEN_CODE_IDE_SERVER_PORT'];
    delete process.env['QWEN_CODE_IDE_SERVER_STDIO_COMMAND'];
    delete process.env['QWEN_CODE_IDE_SERVER_STDIO_ARGS'];

    // Mock dependencies
    // 依存をモックする。
    // 【補足】cwd はワークスペース配下の /test/workspace/sub-dir。existsSync はコンテナのマーカー以外すべて true
    // （＝コンテナ外で、ロックファイルの workspacePath は存在する＝古くない扱い）。
    // getIdeProcessInfo は pid 12345 を返すので、旧方式の PID ファイルは legacyFile('12345') になる。
    vi.spyOn(process, 'cwd').mockReturnValue('/test/workspace/sub-dir');
    vi.mocked(fs.existsSync).mockImplementation((filePath: fs.PathLike) => {
      const file = String(filePath);
      return file !== '/.dockerenv' && file !== '/run/.containerenv';
    });
    vi.mocked(detectIde).mockReturnValue(IDE_DEFINITIONS.vscode);
    vi.mocked(getIdeProcessInfo).mockResolvedValue({
      pid: 12345,
      command: 'test-ide',
    });
    vi.mocked(os.tmpdir).mockReturnValue('/tmp');
    vi.mocked(os.homedir).mockReturnValue('/home/test');
    mockDebugLogger.debug.mockClear();
    mockDebugLogger.error.mockClear();

    // Mock MCP client and transports
    // MCP クライアントとトランスポートをモックする。
    // 【補足】new Client() / new StreamableHTTPClientTransport() / new StdioClientTransport() がこれらの偽オブジェクトを
    // 返すようにし、connect の成否や setNotificationHandler の登録内容をテストから操作・観察する。
    mockClient = {
      connect: vi.fn().mockResolvedValue(undefined),
      close: vi.fn(),
      setNotificationHandler: vi.fn(),
      callTool: vi.fn(),
      request: vi.fn(),
    } as unknown as Mocked<Client>;
    mockHttpTransport = {
      close: vi.fn(),
    } as unknown as Mocked<StreamableHTTPClientTransport>;
    mockStdioTransport = {
      close: vi.fn(),
    } as unknown as Mocked<StdioClientTransport>;

    vi.mocked(Client).mockReturnValue(mockClient);
    vi.mocked(StreamableHTTPClientTransport).mockReturnValue(mockHttpTransport);
    vi.mocked(StdioClientTransport).mockReturnValue(mockStdioTransport);
    mockUndiciFetch.mockReset();
    mockEnvHttpProxyAgent.mockClear();

    await IdeClient.getInstance();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    delete process.env['QWEN_CODE_IDE_SERVER_PORT'];
    ideContextStore.clear();
  });

  // 【補足】VS Code 以外のターミナルでは、祖先ごとに `ps` を起動する高コストなプロセス探索を省くことの確認。
  it('skips the IDE process walk outside VS Code terminals', async () => {
    vi.stubEnv('TERM_PROGRAM', 'iTerm.app');
    vi.mocked(getIdeProcessInfo).mockClear();

    await IdeClient.getInstance();

    expect(getIdeProcessInfo).not.toHaveBeenCalled();
  });

  // 【補足】HTTP_PROXY 等が設定されていても IDE サーバーへはプロキシを経由しないよう、undici の fetch に
  // EnvHttpProxyAgent（NO_PROXY に IDE ホストを追加したもの）を dispatcher として渡していることの確認。
  // 応答のステータスやヘッダーが標準の Response に正しく詰め替えられることも見ている。
  describe('createProxyAwareFetch', () => {
    it('uses undici fetch with the proxy-aware dispatcher', async () => {
      mockUndiciFetch.mockResolvedValue(
        new Response('ok', {
          status: 201,
          statusText: 'Created',
          headers: { 'x-test': 'yes' },
        }),
      );
      const ideClient = await IdeClient.getInstance();
      const fetch = internals(ideClient).createProxyAwareFetch('127.0.0.1');

      const response = await fetch('http://127.0.0.1:8080/mcp', {
        method: 'POST',
      });

      expect(response.status).toBe(201);
      expect(response.headers.get('x-test')).toBe('yes');
      expect(mockEnvHttpProxyAgent).toHaveBeenCalled();
      expect(mockUndiciFetch).toHaveBeenCalledWith(
        'http://127.0.0.1:8080/mcp',
        expect.objectContaining({
          method: 'POST',
          dispatcher: mockProxyAgent,
        }),
      );
    });
  });

  // 【補足】connect() の接続経路の選択とフォールバックの検証。
  describe('connect', () => {
    // 【補足】環境変数のポートに対応するロックファイル（~/.qwen/ide/8080.lock）を読み、HTTP で接続すること。
    it('should connect using HTTP when port is provided in config file', async () => {
      process.env['QWEN_CODE_IDE_SERVER_PORT'] = '8080';
      mockConfigFile({ port: '8080' });

      const ideClient = await connectClient();

      expect(readFile).toHaveBeenCalledWith(lockFile('8080'), 'utf8');
      expect(StreamableHTTPClientTransport).toHaveBeenCalledWith(
        mcpUrl('8080'),
        expect.any(Object),
      );
      expect(mockClient.connect).toHaveBeenCalledWith(mockHttpTransport);
      expect(statusOf(ideClient)).toBe(IDEConnectionStatus.Connected);
    });

    it('should connect using stdio when stdio config is provided in file', async () => {
      process.env['QWEN_CODE_IDE_SERVER_PORT'] = '8080';
      mockConfigFile({ stdio: { command: 'test-cmd', args: ['--foo'] } });

      const ideClient = await connectClient();

      expect(StdioClientTransport).toHaveBeenCalledWith({
        command: 'test-cmd',
        args: ['--foo'],
      });
      expect(mockClient.connect).toHaveBeenCalledWith(mockStdioTransport);
      expect(statusOf(ideClient)).toBe(IDEConnectionStatus.Connected);
    });

    // 【補足】ロックファイルにポートと stdio の両方があれば HTTP（ポート）を優先すること。
    it('should prioritize port over stdio when both are in config file', async () => {
      process.env['QWEN_CODE_IDE_SERVER_PORT'] = '8080';
      mockConfigFile({
        port: '8080',
        stdio: { command: 'test-cmd', args: ['--foo'] },
      });

      const ideClient = await connectClient();

      expect(StreamableHTTPClientTransport).toHaveBeenCalled();
      expect(StdioClientTransport).not.toHaveBeenCalled();
      expect(statusOf(ideClient)).toBe(IDEConnectionStatus.Connected);
    });

    // 【補足】ロックファイルが一切無くても、環境変数 QWEN_CODE_IDE_SERVER_PORT のポートへ直接接続すること。
    it('should connect using HTTP when port is provided in environment variables', async () => {
      readFile.mockRejectedValue(new Error('File not found'));
      readdir.mockResolvedValue([]);
      process.env['QWEN_CODE_IDE_SERVER_PORT'] = '9090';

      const ideClient = await connectClient();

      expect(StreamableHTTPClientTransport).toHaveBeenCalledWith(
        mcpUrl('9090'),
        expect.any(Object),
      );
      expect(mockClient.connect).toHaveBeenCalledWith(mockHttpTransport);
      expect(statusOf(ideClient)).toBe(IDEConnectionStatus.Connected);
    });

    // 【補足】コンテナ内（Dev Containers 等）で 127.0.0.1 への接続が失敗したら、DNS 解決できる
    // host.docker.internal（ホストマシン）へ再試行すること。dns.lookup はコールバック形式なのでそれを模している。
    it('should fall back to host.docker.internal when localhost fails in container', async () => {
      process.env['QWEN_CODE_IDE_SERVER_PORT'] = '9090';
      readFile.mockRejectedValue(new Error('File not found'));
      readdir.mockResolvedValue([]);
      inContainer();
      (dns.lookup as unknown as Mock).mockImplementation(
        (
          _hostname: string,
          callback: (
            err: Error | null,
            address?: string,
            family?: number,
          ) => void,
        ) => {
          callback(null, '192.168.65.254', 4);
        },
      );
      mockClient.connect
        .mockRejectedValueOnce(new Error('localhost unreachable'))
        .mockResolvedValueOnce(undefined);

      const ideClient = await connectClient();

      // Localhost is always tried first.
      // localhost は常に最初に試される。
      expect(StreamableHTTPClientTransport).toHaveBeenNthCalledWith(
        1,
        mcpUrl('9090'),
        expect.any(Object),
      );
      // In a container, host.docker.internal is used as fallback.
      // コンテナ内では host.docker.internal がフォールバックとして使われる。
      expect(StreamableHTTPClientTransport).toHaveBeenNthCalledWith(
        2,
        mcpUrl('9090', 'host.docker.internal'),
        expect.any(Object),
      );
      expect(statusOf(ideClient)).toBe(IDEConnectionStatus.Connected);
    });

    // 【補足】環境変数のポート 1111 のロックファイル（複数ワークスペースの JSON 配列で /stale/workspace を含む）への
    // 接続が失敗し、フォールバックで 2222 に接続した場合の検証。
    // 1. 各ポートにはそれぞれのロックファイルの認証トークン（Bearer）が使われること。
    // 2. IDE から届いた「信頼済み（isTrusted: true）」の通知は、実際に接続できた 2222 のワークスペース
    //    （/test/workspace とその配下）にだけ適用され、失敗した 1111 由来の /stale/workspace には及ばないこと。
    // 信頼範囲を誤って広げると、信頼していないフォルダーで危険な操作が許可されてしまうため重要。
    // findLast() で「最後に登録された ide/contextUpdate ハンドラ」を取り出し、通知を手動で発火させている。
    it('scopes IDE trust to the connected lock file after a stale port', async () => {
      process.env['QWEN_CODE_IDE_SERVER_PORT'] = '1111';
      mockFiles({
        [lockFile('1111')]: {
          port: '1111',
          authToken: 'stale-token',
          workspacePath: JSON.stringify([
            '/test/workspace',
            '/stale/workspace',
          ]),
        },
        [lockFile('2222')]: {
          port: '2222',
          authToken: 'fresh-token',
          workspacePath: '/test/workspace',
        },
      });
      readdir.mockResolvedValue(['1111.lock', '2222.lock']);
      mockStatFresh('2222.lock');
      vi.mocked(fs.existsSync).mockImplementation(
        (filePath: fs.PathLike) => String(filePath) === '/test/workspace',
      );
      mockClient.request.mockResolvedValue({ tools: [] });
      mockClient.connect
        .mockRejectedValueOnce(new Error('stale port'))
        .mockResolvedValueOnce(undefined);

      const ideClient = await connectClient();

      expect(StreamableHTTPClientTransport).toHaveBeenNthCalledWith(
        1,
        mcpUrl('1111'),
        bearer('stale-token'),
      );
      expect(StreamableHTTPClientTransport).toHaveBeenNthCalledWith(
        2,
        mcpUrl('2222'),
        bearer('fresh-token'),
      );
      expect(statusOf(ideClient)).toBe(IDEConnectionStatus.Connected);

      const onContext = mockClient.setNotificationHandler.mock.calls.findLast(
        ([schema]) => schema === IdeContextNotificationSchema,
      )?.[1];
      onContext?.({
        jsonrpc: '2.0',
        method: 'ide/contextUpdate',
        params: { workspaceState: { isTrusted: true } },
      });
      expect(ideContextStore.getWorkspaceTrust('/test/workspace')).toBe(true);
      expect(ideContextStore.getWorkspaceTrust('/test/workspace/sibling')).toBe(
        true,
      );
      expect(
        ideContextStore.getWorkspaceTrust('/stale/workspace'),
      ).toBeUndefined();
    });

    // Each connection seeds the IDE trust roots from the workspace it was
    // established for: the lock file's path, or the validated env path.
    // 各接続は、その接続を確立した対象のワークスペース（ロックファイルのパス、または検証済みの環境変数のパス）
    // から IDE の信頼ルートを設定する。
    // 【補足】4 つの接続経路（ロックファイルのポート/stdio、環境変数のポート/stdio）それぞれで、信頼が
    // 期待するワークスペース（trusted）には適用され、無関係なパス（/elsewhere）には適用されないことを確認する。
    it.each([
      {
        name: 'lock file port',
        arrange: () => {
          process.env['QWEN_CODE_IDE_SERVER_PORT'] = '8080';
          mockConfigFile({ port: '8080', workspacePath: '/test' });
        },
        trusted: '/test/other',
      },
      {
        name: 'lock file stdio',
        arrange: () => {
          process.env['QWEN_CODE_IDE_SERVER_PORT'] = '8080';
          mockConfigFile({
            stdio: { command: 'test-cmd', args: [] },
            workspacePath: '/test',
          });
        },
        trusted: '/test/other',
      },
      {
        name: 'env port',
        arrange: () => {
          readFile.mockRejectedValue(new Error('File not found'));
          readdir.mockResolvedValue([]);
          process.env['QWEN_CODE_IDE_SERVER_PORT'] = '9090';
        },
        trusted: '/test/workspace',
      },
      {
        name: 'env stdio',
        arrange: () => {
          readFile.mockRejectedValue(new Error('File not found'));
          readdir.mockResolvedValue([]);
          process.env['QWEN_CODE_IDE_SERVER_STDIO_COMMAND'] = 'env-cmd';
          process.env['QWEN_CODE_IDE_SERVER_STDIO_ARGS'] = '[]';
        },
        trusted: '/test/workspace',
      },
    ])(
      'scopes IDE trust to the workspace of a $name connection',
      async ({ arrange, trusted }) => {
        arrange();
        mockClient.request.mockResolvedValue({ tools: [] });

        const ideClient = await connectClient();
        expect(statusOf(ideClient)).toBe(IDEConnectionStatus.Connected);

        const onContext = mockClient.setNotificationHandler.mock.calls.findLast(
          ([schema]) => schema === IdeContextNotificationSchema,
        )?.[1];
        onContext?.({
          jsonrpc: '2.0',
          method: 'ide/contextUpdate',
          params: { workspaceState: { isTrusted: true } },
        });
        expect(ideContextStore.getWorkspaceTrust(trusted)).toBe(true);
        expect(ideContextStore.getWorkspaceTrust('/elsewhere')).toBeUndefined();
      },
    );

    // 【補足】環境変数のポートのロックファイルが別ワークスペースのものなら、そのポートは workspaceRejectedPorts に
    // 記録され、ロックファイル抜きの「生の」環境変数ポートとしても再試行しないこと。結果は不一致のエラー表示になる。
    it('should not retry raw env port when its lock belongs to another workspace', async () => {
      process.env['QWEN_CODE_IDE_SERVER_PORT'] = '1234';
      mockFiles({
        [lockFile('1234')]: { port: '1234', workspacePath: '/other/workspace' },
        [legacyFile('12345')]: null,
        [legacyFile('1234')]: null,
      });
      readdir.mockResolvedValue([]);

      const ideClient = await connectClient();

      expect(StreamableHTTPClientTransport).not.toHaveBeenCalled();
      expect(mockClient.connect).not.toHaveBeenCalled();
      expect(statusOf(ideClient)).toBe(IDEConnectionStatus.Disconnected);
      expect(detailsOf(ideClient)).toContain('workspace does not match');
    });

    // 【補足】旧方式ファイルのポート 1111 が失敗した後のフォールバックで、workspacePath が明示的に別ワークスペースの
    // 2222 は飛ばし、workspacePath を持たない旧形式の 3333 には接続を試みることの確認（tryFallbackPorts）。
    it('should skip explicit workspace mismatches when trying fallback ports', async () => {
      mockFiles({
        [legacyFile('12345')]: {
          port: '1111',
          workspacePath: '/test/workspace',
          ppid: 12345,
        },
        [lockFile('2222')]: { port: '2222', workspacePath: '/other/workspace' },
        [lockFile('3333')]: { port: '3333' },
      });
      readdir.mockResolvedValue(['2222.lock', '3333.lock']);
      mockStatFresh('2222.lock');
      mockClient.request.mockResolvedValue({ tools: [] });
      mockClient.connect
        .mockRejectedValueOnce(new Error('primary port failed'))
        .mockResolvedValueOnce(undefined);

      const ideClient = await connectClient();

      expect(StreamableHTTPClientTransport).toHaveBeenNthCalledWith(
        1,
        mcpUrl('1111'),
        expect.any(Object),
      );
      expect(StreamableHTTPClientTransport).toHaveBeenNthCalledWith(
        2,
        mcpUrl('3333'),
        expect.any(Object),
      );
      expect(StreamableHTTPClientTransport).not.toHaveBeenCalledWith(
        mcpUrl('2222'),
        expect.any(Object),
      );
      expect(statusOf(ideClient)).toBe(IDEConnectionStatus.Connected);
    });

    it('should connect using stdio when stdio config is in environment variables', async () => {
      readFile.mockRejectedValue(new Error('File not found'));
      readdir.mockResolvedValue([]);
      process.env['QWEN_CODE_IDE_SERVER_STDIO_COMMAND'] = 'env-cmd';
      process.env['QWEN_CODE_IDE_SERVER_STDIO_ARGS'] = '["--bar"]';

      const ideClient = await connectClient();

      expect(StdioClientTransport).toHaveBeenCalledWith({
        command: 'env-cmd',
        args: ['--bar'],
      });
      expect(mockClient.connect).toHaveBeenCalledWith(mockStdioTransport);
      expect(statusOf(ideClient)).toBe(IDEConnectionStatus.Connected);
    });

    // 【補足】ロックファイル（ここでは mockConfigFile により全読み込みが port 8080 を返す）の設定が、
    // 環境変数のポート 9090 より優先されること。
    it('should prioritize file config over environment variables', async () => {
      mockConfigFile({ port: '8080' });
      readdir.mockResolvedValue([]);
      process.env['QWEN_CODE_IDE_SERVER_PORT'] = '9090';

      const ideClient = await connectClient();

      expect(StreamableHTTPClientTransport).toHaveBeenCalledWith(
        mcpUrl('8080'),
        expect.any(Object),
      );
      expect(statusOf(ideClient)).toBe(IDEConnectionStatus.Connected);
    });

    it('should be disconnected if no config is found', async () => {
      readFile.mockRejectedValue(new Error('File not found'));
      readdir.mockResolvedValue([]);

      const ideClient = await connectClient();

      expect(StreamableHTTPClientTransport).not.toHaveBeenCalled();
      expect(StdioClientTransport).not.toHaveBeenCalled();
      expect(statusOf(ideClient)).toBe(IDEConnectionStatus.Disconnected);
      expect(detailsOf(ideClient)).toContain('Failed to connect');
    });

    // 【補足】走査で見つかったロックファイルがすべて別ワークスペースなら、一般的な「接続失敗」ではなく
    // 「拡張は見つかったがワークスペースが違う」という具体的なメッセージを出すこと。
    it('should report workspace mismatch when discovered locks belong to another workspace', async () => {
      mockFiles({
        [legacyFile('12345')]: null,
        [lockFile('2222')]: { port: '2222', workspacePath: '/other/workspace' },
      });
      readdir.mockResolvedValue(['2222.lock']);
      stat.mockResolvedValue({ mtimeMs: Date.now() } as fs.Stats);

      const ideClient = await connectClient();

      expect(StreamableHTTPClientTransport).not.toHaveBeenCalled();
      expect(statusOf(ideClient)).toBe(IDEConnectionStatus.Disconnected);
      expect(detailsOf(ideClient)).toContain('workspace does not match');
    });
  });

  // 【補足】ワークスペースパスの形式の互換性: 新形式（JSON 配列のマルチルート）、相対パスの除外、
  // 旧形式（OS のパス区切り文字 path.delimiter で連結）のいずれでも、cwd を含むルートがあれば有効になること。
  describe('validateWorkspacePath', () => {
    it.each([
      [
        'accepts JSON encoded multi-root workspace paths',
        JSON.stringify(['/test/other', '/test/workspace']),
      ],
      [
        'ignores relative workspace entries in IDE env parsing',
        JSON.stringify(['relative/path', '/test/workspace']),
      ],
      [
        'keeps delimiter encoded workspace paths working',
        ['/test/other', '/test/workspace'].join(path.delimiter),
      ],
    ])('%s', (_title, workspacePath) => {
      const result = IdeClient.validateWorkspacePath(
        workspacePath,
        '/test/workspace/sub-dir',
      );

      expect(result.isValid).toBe(true);
    });
  });

  // 【補足】環境変数のポートは 1〜65535 の数字のみ受け付ける。ポート値はロックファイルのパス
  // （`<port>.lock`）の組み立てに使われるため、'../evil' のようなパストラバーサル（path traversal）や
  // 空白・小数を含む値を確実に弾くことがセキュリティ上重要。
  describe('getPortFromEnv', () => {
    const invalidPorts = [
      undefined,
      '',
      '0',
      '65536',
      '99999',
      '../evil',
      '12345/../../etc',
      'abc',
      ' 8080 ',
      '8080.0',
    ];
    const portFromEnv = async () =>
      internals(await IdeClient.getInstance()).getPortFromEnv();

    it.each(['1', '12345', '65535'])(
      'should return valid env port %s',
      async (port) => {
        process.env['QWEN_CODE_IDE_SERVER_PORT'] = port;
        expect(await portFromEnv()).toBe(port);
      },
    );

    it.each(invalidPorts)('should ignore invalid env port %s', async (port) => {
      if (port === undefined) {
        delete process.env['QWEN_CODE_IDE_SERVER_PORT'];
      } else {
        process.env['QWEN_CODE_IDE_SERVER_PORT'] = port;
      }
      expect(await portFromEnv()).toBeUndefined();
    });
  });

  // 【補足】接続設定ファイルの探索順と、ワークスペース不一致時のフォールバックの検証。
  // 探索順: (1) 環境変数ポートのロックファイル → (2) 旧方式ファイル（IDE の PID 名 → 環境変数ポート名）→
  // (3) ロックディレクトリの走査（新しい順、ワークスペースが一致する最初のもの）。
  // 早い段階で一致すれば後段（特にディレクトリ走査 readdir）を行わないことも確認している。
  describe('getConnectionConfigFromFile', () => {
    it('should return config from the env port lock file if it exists', async () => {
      process.env['QWEN_CODE_IDE_SERVER_PORT'] = '12345';
      const config = { port: '12345', workspacePath: '/test/workspace' };
      mockConfigFile(config);

      expect(await readConfig()).toEqual(config);
      expect(readFile).toHaveBeenCalledWith(lockFile('12345'), 'utf8');
    });

    it('should not scan the lock directory when the env port lock file exists', async () => {
      process.env['QWEN_CODE_IDE_SERVER_PORT'] = '1234';
      const config = { port: '1234', workspacePath: '/test/workspace' };
      mockConfigFile(config);

      const ideClient = await IdeClient.getInstance();
      readdir.mockClear();

      expect(await readConfig(ideClient)).toEqual(config);
      expect(readdir).not.toHaveBeenCalled();
    });

    it('should fall back to scanned locks when the env port lock belongs to another workspace', async () => {
      process.env['QWEN_CODE_IDE_SERVER_PORT'] = '1234';
      const matchingConfig = { port: '5678', workspacePath: '/test/workspace' };
      mockFiles({
        [lockFile('1234')]: { port: '1234', workspacePath: '/other/workspace' },
        [legacyFile('12345')]: null,
        [legacyFile('1234')]: null,
        [lockFile('5678')]: matchingConfig,
      });
      readdir.mockResolvedValue(['1234.lock', '5678.lock']);
      mockStatFresh('1234.lock');

      expect(await readConfig()).toEqual(matchingConfig);
      expect(readFile).toHaveBeenCalledWith(lockFile('1234'), 'utf8');
      expect(readdir).toHaveBeenCalledWith(IDE_DIR);
      expect(mockDebugLogger.debug).toHaveBeenCalledWith(
        mismatch('IDE env lock file'),
      );
    });

    // 【補足】workspacePath を持たない設定（古い拡張が書いたもの）は「一致する」とみなして採用されること（次のテストも同様）。
    it('should accept env lock config when workspacePath is undefined', async () => {
      process.env['QWEN_CODE_IDE_SERVER_PORT'] = '1234';
      const config = { port: '1234' };
      mockConfigFile(config);
      readdir.mockClear();

      expect(await readConfig()).toEqual(config);
      expect(readdir).not.toHaveBeenCalled();
    });

    it('should return legacy config when workspacePath is undefined', async () => {
      const config = { port: '1111', ppid: 12345 };
      readFile.mockResolvedValueOnce(JSON.stringify(config));
      readdir.mockClear();

      expect(await readConfig()).toEqual(config);
      expect(readFile).toHaveBeenCalledWith(legacyFile('12345'), 'utf8');
      expect(readdir).not.toHaveBeenCalled();
    });

    it('should return legacy config when env lock belongs to another workspace', async () => {
      process.env['QWEN_CODE_IDE_SERVER_PORT'] = '1234';
      const legacyConfig = {
        port: '1111',
        workspacePath: '/test/workspace',
        ppid: 12345,
      };
      mockFiles({
        [lockFile('1234')]: { port: '1234', workspacePath: '/other/workspace' },
        [legacyFile('12345')]: legacyConfig,
      });
      readdir.mockClear();

      expect(await readConfig()).toEqual(legacyConfig);
      expect(readdir).not.toHaveBeenCalled();
      expect(mockDebugLogger.debug).toHaveBeenCalledWith(
        mismatch('IDE env lock file'),
      );
    });

    // 【補足】環境変数ポート名の旧方式ファイルが別ワークスペースなら、そのファイル内のポート（9999）と
    // 環境変数のポート（1234）の両方を拒否リストに入れ、ディレクトリ走査へ進むこと。
    it('should reject env-port legacy config from another workspace', async () => {
      process.env['QWEN_CODE_IDE_SERVER_PORT'] = '1234';
      mockFiles({
        [lockFile('1234')]: null,
        [legacyFile('12345')]: null,
        [legacyFile('1234')]: {
          port: '9999',
          workspacePath: '/other/workspace',
        },
      });
      readdir.mockResolvedValue([]);

      const ideClient = await IdeClient.getInstance();
      const result = await readConfig(ideClient);
      const rejectedPorts = internals(ideClient).workspaceRejectedPorts;

      expect(result).toBeUndefined();
      expect(rejectedPorts.has('9999')).toBe(true);
      expect(rejectedPorts.has('1234')).toBe(true);
      expect(readdir).toHaveBeenCalledWith(IDE_DIR);
      expect(mockDebugLogger.debug).toHaveBeenCalledWith(
        mismatch('legacy IDE connection config'),
      );
    });

    // 【補足】不正な環境変数ポートはファイルパスの組み立てに一切使わず（lockFile(port) / legacyFile(port) を読まない）、
    // ディレクトリ走査だけで設定を見つけること。
    it.each(['../evil', '12345/../../etc', 'abc', ' 8080 ', '8080.0'])(
      'should scan the lock directory when env port is invalid: %s',
      async (port) => {
        process.env['QWEN_CODE_IDE_SERVER_PORT'] = port;
        const config = { port: '2345', workspacePath: '/test/workspace' };
        mockFiles({ [legacyFile('12345')]: null, [lockFile('2345')]: config });
        readdir.mockResolvedValue(['2345.lock']);
        stat.mockResolvedValue({ mtimeMs: Date.now() } as fs.Stats);
        readFile.mockClear();

        expect(await readConfig()).toEqual(config);
        expect(readFile).not.toHaveBeenCalledWith(lockFile(port), 'utf8');
        expect(readFile).not.toHaveBeenCalledWith(legacyFile(port), 'utf8');
        expect(readdir).toHaveBeenCalledWith(IDE_DIR);
      },
    );

    it('should return undefined if no config files are found', async () => {
      readFile.mockRejectedValue(new Error('not found'));

      expect(await readConfig()).toBeUndefined();
    });

    it('should read legacy pid config when available', async () => {
      const config = {
        port: '5678',
        workspacePath: '/test/workspace',
        ppid: 12345,
      };
      readFile.mockResolvedValueOnce(JSON.stringify(config));

      expect(await readConfig()).toEqual(config);
      expect(readFile).toHaveBeenCalledWith(legacyFile('12345'), 'utf8');
    });

    it('should fall back to scanned locks when the legacy config belongs to another workspace', async () => {
      const matchingConfig = { port: '5678', workspacePath: '/test/workspace' };
      mockFiles({
        [legacyFile('12345')]: {
          port: '1111',
          workspacePath: '/other/workspace',
          ppid: 12345,
        },
        [lockFile('5678')]: matchingConfig,
      });
      readdir.mockResolvedValue(['5678.lock']);
      stat.mockResolvedValue({ mtimeMs: Date.now() } as fs.Stats);

      expect(await readConfig()).toEqual(matchingConfig);
      expect(readdir).toHaveBeenCalledWith(IDE_DIR);
      expect(mockDebugLogger.debug).toHaveBeenCalledWith(
        mismatch('legacy IDE connection config'),
      );
    });

    it('should fall back to legacy port file when pid file is missing', async () => {
      process.env['QWEN_CODE_IDE_SERVER_PORT'] = '2222';
      const config2 = { port: '2222', workspacePath: '/test/workspace' };
      readFile
        .mockRejectedValueOnce(new Error('not found')) // ~/.qwen/ide/<port>.lock （環境変数ポートのロックファイルが無い）
        .mockRejectedValueOnce(new Error('not found')) // legacy pid file （旧方式の PID 名ファイルが無い）
        .mockResolvedValueOnce(JSON.stringify(config2));

      expect(await readConfig()).toEqual(config2);
      expect(readFile).toHaveBeenCalledWith(legacyFile('12345'), 'utf8');
      expect(readFile).toHaveBeenCalledWith(legacyFile('2222'), 'utf8');
    });

    it('should fall back to legacy config when env lock file has invalid JSON', async () => {
      process.env['QWEN_CODE_IDE_SERVER_PORT'] = '3333';
      const config = { port: '1111', workspacePath: '/test/workspace' };
      readFile
        .mockResolvedValueOnce('invalid json')
        .mockResolvedValueOnce(JSON.stringify(config));

      expect(await readConfig()).toEqual(config);
    });

    // 【補足】ロックファイルの古さ（stale）判定は更新時刻ではなく「書いた IDE プロセス（ppid）が生きているか」で行う。
    // process.kill(pid, 0) をモックして生存扱いにし、8 日前のファイルでも削除（unlink）されないことを確認する。
    it('should keep a live lock file even when it is older than 7 days', async () => {
      const liveConfig = {
        port: '1000',
        workspacePath: '/test/workspace',
        ppid: 4242,
      };
      const oldTime = Date.now() - 8 * 24 * 60 * 60 * 1000;
      mockFiles({
        [legacyFile('12345')]: null,
        [lockFile('1000')]: liveConfig,
      });
      readdir.mockResolvedValue(['1000.lock']);
      stat.mockResolvedValue({ mtimeMs: oldTime } as fs.Stats);
      vi.spyOn(process, 'kill').mockImplementation(() => true);

      expect(await readConfig()).toEqual(liveConfig);
      expect(fs.promises.unlink).not.toHaveBeenCalled();
    });

    // 【補足】ppid も workspacePath も無い不完全なロックファイルは、古いと断定できないので削除しない（安全側）。
    // workspacePath が無いので採用候補からは外れ、一致する 2000 の設定が返る。
    it('should keep incomplete old lock files when there is no stronger stale signal', async () => {
      const latestConfig = { port: '2000', workspacePath: '/test/workspace' };
      const now = Date.now();
      const staleTime = now - 7 * 24 * 60 * 60 * 1000 - 1000;
      mockFiles({
        [legacyFile('12345')]: null,
        [lockFile('1000')]: { port: '1000' },
        [lockFile('2000')]: latestConfig,
      });
      readdir.mockResolvedValue(['1000.lock', '2000.lock']);
      stat.mockImplementation(async (filePath: fs.PathLike) => {
        const file = String(filePath);
        return {
          mtimeMs: file.endsWith('1000.lock') ? staleTime : now,
        } as fs.Stats;
      });
      vi.mocked(fs.existsSync).mockImplementation(
        (filePath: fs.PathLike) => String(filePath) === '/test/workspace',
      );

      const result = await readConfig();

      expect(fs.promises.unlink).not.toHaveBeenCalled();
      expect(result).toEqual(latestConfig);
    });

    it('should scan IDE lock directory when env and legacy config are unavailable', async () => {
      const latestConfig = { port: '2000', workspacePath: '/test/workspace' };
      mockFiles({
        [legacyFile('12345')]: null,
        [lockFile('1000')]: { port: '1000', workspacePath: '/older/workspace' },
        [lockFile('2000')]: latestConfig,
      });
      readdir.mockResolvedValue(['1000.lock', '2000.lock']);
      mockStatFresh('2000.lock');

      expect(await readConfig()).toEqual(latestConfig);
      expect(readdir).toHaveBeenCalledWith(IDE_DIR);
    });

    it('should return undefined when scanned lock files do not match current workspace', async () => {
      mockFiles({
        [legacyFile('12345')]: null,
        [lockFile('1000')]: {
          port: '1000',
          workspacePath: '/another/workspace',
        },
        [lockFile('2000')]: {
          port: '2000',
          workspacePath: '/yet/another/workspace',
        },
      });
      readdir.mockResolvedValue(['1000.lock', '2000.lock']);
      mockStatFresh('2000.lock');

      expect(await readConfig()).toBeUndefined();
    });
  });

  describe('isDiffingEnabled', () => {
    it('should return false if not connected', async () => {
      const ideClient = await IdeClient.getInstance();
      expect(ideClient.isDiffingEnabled()).toBe(false);
    });

    // Rows: [title, tool discovery result (an Error rejects it), expected].
    // 各行: [テスト名, ツール発見（tools/list）の結果（Error なら reject させる）, 期待値]。
    // 【補足】diff 表示が使えるのは、接続済みで IDE が openDiff と closeDiff の両方のツールを公開している場合だけ。
    it.each([
      [
        'should return false if tool discovery fails',
        new Error('Method not found'),
        false,
      ],
      [
        'should return false if diffing tools are not available',
        [{ name: 'someOtherTool' }],
        false,
      ],
      [
        'should return false if only openDiff tool is available',
        [{ name: 'openDiff' }],
        false,
      ],
      [
        'should return true if connected and diffing tools are available',
        [{ name: 'openDiff' }, { name: 'closeDiff' }],
        true,
      ],
    ])('%s', async (_title, tools, enabled) => {
      mockConfigFile({ port: '8080' });
      readdir.mockResolvedValue([]);
      if (tools instanceof Error) {
        mockClient.request.mockRejectedValue(tools);
      } else {
        mockClient.request.mockResolvedValue({ tools });
      }

      const ideClient = await connectClient();

      expect(statusOf(ideClient)).toBe(IDEConnectionStatus.Connected);
      expect(ideClient.isDiffingEnabled()).toBe(enabled);
    });
  });

  // 【補足】ロックファイルの authToken が `Authorization: Bearer <token>` ヘッダーとして MCP 通信に付くこと。
  // IDE サーバーは同じマシンの他プロセスからの不正接続を防ぐためにこのトークンを検証する。
  describe('authentication', () => {
    it('should connect with an auth token if provided in the discovery file', async () => {
      const authToken = 'test-auth-token';
      mockConfigFile({ port: '8080', authToken });
      readdir.mockResolvedValue([]);

      const ideClient = await connectClient();

      expect(StreamableHTTPClientTransport).toHaveBeenCalledWith(
        mcpUrl('8080'),
        bearer(authToken),
      );
      expect(statusOf(ideClient)).toBe(IDEConnectionStatus.Connected);
    });
  });

  describe('getAllConnectionConfigs ENOENT guard', () => {
    /** Make readdir reject with a `code` error, then list configs in a test dir. （readdir を `code` 付きのエラーで reject させてから、テスト用ディレクトリの設定一覧を取得する） */
    const listAfterReaddirError = async (code: string, message: string) => {
      const error = new Error(message);
      (error as NodeJS.ErrnoException).code = code;
      readdir.mockRejectedValue(error);
      mockDebugLogger.debug.mockClear();

      const ideClient = await IdeClient.getInstance();
      return internals(ideClient).getAllConnectionConfigs('/some/test/dir');
    };

    // 【補足】IDE ディレクトリが存在しない（ENOENT）のは CLI 単体利用では普通なのでログを出さず、
    // それ以外のエラー（EPERM 等）は空配列を返しつつデバッグログに残すことの確認。
    it('returns empty array silently when readdir rejects with ENOENT', async () => {
      const result = await listAfterReaddirError(
        'ENOENT',
        'ENOENT: no such file or directory',
      );

      expect(result).toEqual([]);
      expect(mockDebugLogger.debug).not.toHaveBeenCalledWith(
        'Failed to read IDE connection directory:',
        expect.any(Error),
      );
    });

    it('returns empty array and logs debug when readdir rejects with other error', async () => {
      const result = await listAfterReaddirError(
        'EPERM',
        'EPERM: operation not permitted',
      );

      expect(result).toEqual([]);
      expect(mockDebugLogger.debug).toHaveBeenCalledWith(
        'Failed to read IDE connection directory:',
        expect.any(Error),
      );
    });
  });
});

// 【補足】getIdeServerHost() の検証。コンテナ外なら DNS 解決せず 127.0.0.1、コンテナ内なら
// host.docker.internal が解決できればそれ、できなければ（またはタイムアウトなら）127.0.0.1。
// 結果は Promise ごとキャッシュされ、同時呼び出しでも DNS 解決は 1 回だけになる。
describe('getIdeServerHost', () => {
  const dnsLookupMock = dns.lookup as unknown as Mock;

  function mockDnsResolvable(reachable: boolean): void {
    dnsLookupMock.mockImplementation(
      (_hostname: string, callback: (err: Error | null) => void) => {
        if (reachable) {
          callback(null);
        } else {
          callback(new Error('ENOTFOUND'));
        }
      },
    );
  }
  const expectDockerLookup = () =>
    expect(dnsLookupMock).toHaveBeenCalledWith(
      'host.docker.internal',
      expect.any(Function),
    );

  beforeEach(() => {
    _resetCachedIdeServerHost();
    vi.mocked(fs.existsSync).mockReturnValue(false);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('should return 127.0.0.1 when not in a container', async () => {
    expect(await getIdeServerHost()).toBe('127.0.0.1');
    expect(dnsLookupMock).not.toHaveBeenCalled();
  });

  it('should return host.docker.internal when in a container and the host is reachable', async () => {
    inContainer();
    mockDnsResolvable(true);

    expect(await getIdeServerHost()).toBe('host.docker.internal');
    expectDockerLookup();
  });

  it('should fall back to 127.0.0.1 when in a container but host.docker.internal is not reachable', async () => {
    inContainer();
    mockDnsResolvable(false);

    expect(await getIdeServerHost()).toBe('127.0.0.1');
    expectDockerLookup();
  });

  it('should detect container via /run/.containerenv', async () => {
    inContainer('/run/.containerenv');
    mockDnsResolvable(true);

    expect(await getIdeServerHost()).toBe('host.docker.internal');
  });

  it('should cache the result and not perform DNS lookup again', async () => {
    inContainer();
    mockDnsResolvable(true);

    const host1 = await getIdeServerHost();
    const host2 = await getIdeServerHost();

    expect(host1).toBe('host.docker.internal');
    expect(host2).toBe('host.docker.internal');
    expect(dnsLookupMock).toHaveBeenCalledTimes(1);
  });

  it('should fall back to 127.0.0.1 when DNS lookup times out in a container', async () => {
    vi.useFakeTimers();
    inContainer();
    dnsLookupMock.mockImplementation(() => {
      // Never call the callback to simulate a hung lookup.
      // コールバックを決して呼ばないことで、応答しない（ハングした）DNS 検索を再現する。
    });

    // 【補足】偽のタイマー（vi.useFakeTimers）で時間を 3 秒（DNS_LOOKUP_TIMEOUT_MS）進め、タイムアウト処理を発火させる。
    const hostPromise = getIdeServerHost();
    await vi.advanceTimersByTimeAsync(3000);
    const host = await hostPromise;

    expect(host).toBe('127.0.0.1');
    expectDockerLookup();
  });

  it('should perform only one DNS lookup when called concurrently', async () => {
    vi.useRealTimers();
    inContainer();

    // Simulate a slow DNS lookup
    // 遅い DNS 検索を再現する（50ms 後に応答）。
    // 【補足】応答前に 5 回並行に呼んでも、キャッシュ済みの同じ Promise を共有するため lookup は 1 回だけになる。
    dnsLookupMock.mockImplementation(
      (_hostname: string, callback: (err: Error | null) => void) => {
        setTimeout(() => callback(null), 50);
      },
    );

    const promises = Array.from({ length: 5 }, () => getIdeServerHost());
    const results = await Promise.all(promises);

    expect(results.every((r) => r === 'host.docker.internal')).toBe(true);
    expect(dnsLookupMock).toHaveBeenCalledTimes(1);
  });
});
