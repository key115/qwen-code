/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: commands/mcp/list.ts の listMcpServers()（`qwen mcp list`）を検証する。
// list は設定済みの全 MCP サーバーについて、実際に接続（connect）→ 疎通確認（ping）を試し、
// 状態（Connected / Disconnected / Needs authentication / Blocked / Disabled）を表示する。
// このテストでは MCP SDK の Client と core の createTransport をモックし、接続や ping の成否・
// 投げられるエラーの種類を操作して、表示される状態ラベルが正しいかを標準出力から確認する。
// 主な判定ルール（テストから読み取れる仕様）:
//   - connect 失敗 → Disconnected / 401 系エラー → Needs authentication
//   - ping が MethodNotFound（ping 未実装のサーバー）→ 接続はできているので Connected
//   - ping がそれ以外で失敗 → Disconnected
//   - 未信頼フォルダーの stdio サーバー → 起動せず Disconnected
//   - mcp.excluded に含まれる → Blocked、disabled: true → Disabled（どちらも接続を試みない）
import {
  vi,
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  type Mock,
} from 'vitest';
import { listMcpServers } from './list.js';
import { mergeSettings } from '../../config/settings.js';
import {
  createTransport,
  mcpServerRequiresOAuth,
} from '@qwen-code/core';
import { Client, SdkError, SdkErrorCode } from '@modelcontextprotocol/client';
import { ProtocolErrorCode, ProtocolError } from '@modelcontextprotocol/client';
import { McpServerEnablementManager } from '../../config/mcp/index.js';

// 【補足】settings.js は本物を使いつつ、設定読み込み系だけを差し替える部分モック。
// mockLoadedSettings は下で vi.hoisted により宣言されており、巻き上げでこのファクトリーより
// 先に初期化されるため、ここで直接参照できる。
vi.mock('../../config/settings.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../config/settings.js')>();
  return {
    ...actual,
    loadSettings: mockLoadedSettings,
    loadEnvironment: vi.fn(),
    getFlagSettingsInput: vi.fn(),
  };
});
// 【補足】解決済み設定として mockLoadedSettings の戻り値（merged / isTrusted）をそのまま返す。
vi.mock('../../config/createCliSettingsService.js', () => ({
  createCliSettingsService: () => ({
    resolve: () => ({ ...mockLoadedSettings(), errors: [] }),
  }),
}));
// 【補足】フォルダー信頼判定もテストごとの isTrusted に連動させる。
vi.mock('../../config/trustedFolders.js', () => ({
  isWorkspaceTrusted: () => ({ isTrusted: mockLoadedSettings().isTrusted }),
}));
// 【補足】.mcp.json からのサーバーは無しとし、入力を merged.mcpServers のみに絞る。
vi.mock('../../config/mcp/projectMcpJson.js', () => ({
  loadProjectMcpJson: vi.fn().mockReturnValue({}),
}));
// 【補足】core の部分モック。createTransport（MCP 通信路の生成）をモック化し、
// 状態列挙値 MCPServerStatus や Storage（設定ファイルのパス解決）を固定値の偽物に置き換える。
// Storage は class 式で、インスタンスメソッドと static メソッドの両方を偽装している。
vi.mock('@qwen-code/core', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('@qwen-code/core')>();
  return {
    ...original,
    createTransport: vi.fn(),

    MCPServerStatus: {
      CONNECTED: 'CONNECTED',
      CONNECTING: 'CONNECTING',
      DISCONNECTED: 'DISCONNECTED',
      BLOCKED: 'BLOCKED',
      DISABLED: 'DISABLED',
    },
    Storage: class {
      getGlobalSettingsPath = () => '/tmp/gemini/settings.json';
      getConfigDir = () => '/tmp/gemini';
      getWorkspaceSettingsPath = () => '/tmp/gemini/workspace-settings.json';
      getWorkspaceLocalSettingsPath = () => '/tmp/gemini/local-settings.json';
      isWorkspaceHomeDir = () => false;
      getProjectTempDir = () => '/test/home/.qwen/tmp/mocked_hash';
      static getGlobalSettingsPath = () => '/tmp/gemini/settings.json';
      static getGlobalConfigDir = () => '/tmp/gemini';
    },
    CONFIG_DIR: '.qwen',
    getErrorMessage: (e: unknown) =>
      e instanceof Error ? e.message : String(e),
  };
});
// 【補足】MCP SDK を自動モック化。Client は beforeEach で mockClient を返すように設定する。
// SdkError / ProtocolError などのエラークラスは、テスト内で `new` して ping の失敗理由に使う。
vi.mock('@modelcontextprotocol/client');

vi.mock('../../utils/exitCli.js', () => ({
  exitCli: vi.fn(),
}));

// 【補足】vi.hoisted で作るので、上の vi.mock ファクトリーからも参照できる（通常の const だと未初期化エラー）。
// `as Mock` は型アサーション（Java のキャストに近いが実行時チェックは無い）で、モック用 API を使うため。
const mockLoadedSettings = vi.hoisted(() => vi.fn());
const mockedCreateTransport = createTransport as Mock;
const MockedClient = Client as Mock;

// 【補足】偽 Client / 偽 transport の型。テストで使うメソッドだけを宣言している。
interface MockClient {
  connect: Mock;
  ping: Mock;
  getProtocolEra: Mock;
  close: Mock;
}

interface MockTransport {
  close: Mock;
}

describe('mcp list command', () => {
  let mockClient: MockClient;
  let mockTransport: MockTransport;
  let stdoutWriteSpy: Mock;

  // 【補足】各テスト前に: モックとシングルトン（有効/無効管理）のリセット、
  // 偽 Client（getProtocolEra は 'legacy' 固定）と偽 transport の設定、OAuth 必要フラグのクリア、
  // stdout/stderr のスパイ設定を行う。表示内容は stdoutWriteSpy.mock.calls から取り出して検証する。
  beforeEach(() => {
    vi.resetAllMocks();
    McpServerEnablementManager.resetInstance();

    mockTransport = { close: vi.fn() };
    mockClient = {
      connect: vi.fn(),
      ping: vi.fn(),
      getProtocolEra: vi.fn(() => 'legacy'),
      close: vi.fn(),
    };

    MockedClient.mockImplementation(() => mockClient);
    mockedCreateTransport.mockResolvedValue(mockTransport);
    mcpServerRequiresOAuth.clear();
    stdoutWriteSpy = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation(() => true) as unknown as Mock;
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });




  // 【補足】connect が失敗したサーバーは Disconnected と表示されること。
  it('should display disconnected status when connection fails', async () => {
    const defaultMergedSettings = mergeSettings({}, {}, true);
    mockLoadedSettings.mockReturnValue({
      merged: {
        ...defaultMergedSettings,
        mcpServers: {
          'test-server': { command: '/test/server' },
        },
      },
      isTrusted: true,
    });

    mockClient.connect.mockRejectedValue(new Error('Connection failed'));

    await listMcpServers();

    const writtenCalls = stdoutWriteSpy.mock.calls.map((c: unknown[]) =>
      String(c[0]),
    );
    expect(
      writtenCalls.some(
        (s: string) => s.includes('test-server') && s.includes('Disconnected'),
      ),
    ).toBe(true);
  });

  // 【補足】ping は MCP の任意機能なので、未実装（MethodNotFound）でも接続済みとみなす。
  // また connect / ping に 5 秒のタイムアウトが渡されること（応答しないサーバーで list が固まらないように）。
  it('should display connected status when connect succeeds but ping fails', async () => {
    const defaultMergedSettings = mergeSettings({}, {}, true);
    mockLoadedSettings.mockReturnValue({
      merged: {
        ...defaultMergedSettings,
        mcpServers: {
          'no-ping-server': { command: '/test/server' },
        },
      },
      isTrusted: true,
    });

    mockClient.connect.mockResolvedValue(undefined);
    mockClient.ping.mockRejectedValue(
      Object.assign(
        new ProtocolError(ProtocolErrorCode.MethodNotFound, 'Method not found'),
        { code: ProtocolErrorCode.MethodNotFound },
      ),
    );

    await listMcpServers();

    const writtenCalls = stdoutWriteSpy.mock.calls.map((c: unknown[]) =>
      String(c[0]),
    );
    expect(
      writtenCalls.some(
        (s: string) =>
          s.includes('no-ping-server') && s.includes('Connected'),
      ),
    ).toBe(true);
    expect(mockClient.connect).toHaveBeenCalledWith(mockTransport, {
      timeout: 5000,
    });
    expect(mockClient.ping).toHaveBeenCalledWith({ timeout: 5000 });
  });

  // 【補足】接続直後に切断された（ConnectionClosed）など、MethodNotFound 以外の ping 失敗は Disconnected。
  it('should display disconnected status when ping fails for a reason other than method not found', async () => {
    const defaultMergedSettings = mergeSettings({}, {}, true);
    mockLoadedSettings.mockReturnValue({
      merged: {
        ...defaultMergedSettings,
        mcpServers: {
          'dropped-server': { command: '/test/server' },
        },
      },
      isTrusted: true,
    });

    mockClient.connect.mockResolvedValue(undefined);
    mockClient.ping.mockRejectedValue(
      new SdkError(SdkErrorCode.ConnectionClosed, 'Connection closed'),
    );

    await listMcpServers();

    const writtenCalls = stdoutWriteSpy.mock.calls.map((c: unknown[]) =>
      String(c[0]),
    );
    expect(
      writtenCalls.some(
        (s: string) =>
          s.includes('dropped-server') && s.includes('Disconnected'),
      ),
    ).toBe(true);
  });

  // 【補足】ping で 401 が返ったら、単なる切断ではなく「要認証」と表示し、利用者に認証を促す。
  it('should display needs authentication status when ping returns authorization error', async () => {
    const defaultMergedSettings = mergeSettings({}, {}, true);
    mockLoadedSettings.mockReturnValue({
      merged: {
        ...defaultMergedSettings,
        mcpServers: {
          'auth-ping-server': { url: 'https://example.com/mcp', type: 'http' },
        },
      },
      isTrusted: true,
    });

    mockClient.connect.mockResolvedValue(undefined);
    mockClient.ping.mockRejectedValue(new Error('HTTP 401 Unauthorized'));

    await listMcpServers();

    const writtenCalls = stdoutWriteSpy.mock.calls.map((c: unknown[]) =>
      String(c[0]),
    );
    expect(
      writtenCalls.some(
        (s: string) =>
          s.includes('auth-ping-server') && s.includes('Needs authentication'),
      ),
    ).toBe(true);
  });

  // 【補足】connect 時点で 401 の場合も同様に Needs authentication。
  it('should display needs authentication status when connection returns 401', async () => {
    const defaultMergedSettings = mergeSettings({}, {}, true);
    mockLoadedSettings.mockReturnValue({
      merged: {
        ...defaultMergedSettings,
        mcpServers: {
          'auth-server': { url: 'https://example.com/mcp', type: 'http' },
        },
      },
      isTrusted: true,
    });

    mockClient.connect.mockRejectedValue(new Error('HTTP 401 Unauthorized'));

    await listMcpServers();

    const writtenCalls = stdoutWriteSpy.mock.calls.map((c: unknown[]) =>
      String(c[0]),
    );
    expect(
      writtenCalls.some(
        (s: string) =>
          s.includes('auth-server') && s.includes('Needs authentication'),
      ),
    ).toBe(true);
  });

  // 【補足】transport 生成の段階で 401 が出る場合（HTTP 系 transport の初期化時など）も同様。
  it('should display needs authentication status when transport creation returns 401', async () => {
    const defaultMergedSettings = mergeSettings({}, {}, true);
    mockLoadedSettings.mockReturnValue({
      merged: {
        ...defaultMergedSettings,
        mcpServers: {
          'auth-server': { url: 'https://example.com/mcp', type: 'http' },
        },
      },
      isTrusted: true,
    });

    mockedCreateTransport.mockRejectedValue(new Error('HTTP 401 Unauthorized'));

    await listMcpServers();

    const writtenCalls = stdoutWriteSpy.mock.calls.map((c: unknown[]) =>
      String(c[0]),
    );
    expect(
      writtenCalls.some(
        (s: string) =>
          s.includes('auth-server') && s.includes('Needs authentication'),
      ),
    ).toBe(true);
  });

  // 【補足】connect・ping ともに成功すれば Connected。
  it('should list config servers', async () => {
    const defaultMergedSettings = mergeSettings({}, {}, true);
    mockLoadedSettings.mockReturnValue({
      merged: {
        ...defaultMergedSettings,
        mcpServers: {
          'config-server': { command: '/config/server' },
        },
      },
      isTrusted: true,
    });

    mockClient.connect.mockResolvedValue(undefined);
    mockClient.ping.mockResolvedValue(undefined);

    await listMcpServers();

    const writtenCalls = stdoutWriteSpy.mock.calls.map((c: unknown[]) =>
      String(c[0]),
    );
    expect(
      writtenCalls.some(
        (s: string) => s.includes('config-server') && s.includes('Connected'),
      ),
    ).toBe(true);
  });

  // 【補足】未信頼フォルダーでは、プロジェクト設定経由で任意のコマンドが起動されるのを防ぐため、
  // stdio サーバー（ローカルプロセス起動）を起動せず Disconnected と表示する。
  it('should show stdio servers as disconnected in untrusted folders', async () => {
    const defaultMergedSettings = mergeSettings({}, {}, true);
    mockLoadedSettings.mockReturnValue({
      merged: {
        ...defaultMergedSettings,
        mcpServers: {
          'test-server': { command: '/test/server' },
        },
      },
      isTrusted: false,
    });

    await listMcpServers();

    const writtenCalls = stdoutWriteSpy.mock.calls.map((c: unknown[]) =>
      String(c[0]),
    );
    expect(
      writtenCalls.some(
        (s: string) => s.includes('test-server') && s.includes('Disconnected'),
      ),
    ).toBe(true);
  });

  // 【補足】設定 mcp.excluded に載ったサーバーは Blocked と表示し、接続も試みないこと。
  it('should display blocked status for servers in excluded list', async () => {
    const defaultMergedSettings = mergeSettings({}, {}, true);
    mockLoadedSettings.mockReturnValue({
      merged: {
        ...defaultMergedSettings,
        mcp: {
          excluded: ['blocked-server'],
        },
        mcpServers: {
          'blocked-server': { command: '/test/server' },
        },
      },
      isTrusted: true,
    });

    await listMcpServers();

    const writtenCalls = stdoutWriteSpy.mock.calls.map((c: unknown[]) =>
      String(c[0]),
    );
    expect(
      writtenCalls.some(
        (s: string) => s.includes('blocked-server') && s.includes('Blocked'),
      ),
    ).toBe(true);
    expect(mockedCreateTransport).not.toHaveBeenCalled();
  });

  // 【補足】サーバー設定の disabled: true は Disabled と表示し、接続も試みないこと。
  it('should display disabled status for servers with disabled: true in settings.json', async () => {
    const defaultMergedSettings = mergeSettings({}, {}, true);
    mockLoadedSettings.mockReturnValue({
      merged: {
        ...defaultMergedSettings,
        mcpServers: {
          'disabled-server': { command: '/test/server', disabled: true },
        },
      },
      isTrusted: true,
    });

    await listMcpServers();

    const writtenCalls = stdoutWriteSpy.mock.calls.map((c: unknown[]) =>
      String(c[0]),
    );
    expect(
      writtenCalls.some(
        (s: string) => s.includes('disabled-server') && s.includes('Disabled'),
      ),
    ).toBe(true);
    expect(mockedCreateTransport).not.toHaveBeenCalled();
  });
});
