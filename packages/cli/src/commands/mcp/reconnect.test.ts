/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import { reconnectCommand } from './reconnect.js';
import { loadSettings } from '../../config/settings.js';
import { assembleMcpServers } from '../../config/mcpServers.js';
import { isWorkspaceTrusted } from '../../config/trustedFolders.js';
import { Config, ExtensionManager } from '@qwen-code/qwen-code-core';

// 【補足】このファイルの役割: `qwen mcp reconnect [server-name] [--all]`（packages/cli/src/commands/mcp/reconnect.ts の
// reconnectCommand）のユニットテスト。このコマンドは使い捨ての Config（createMinimalConfig()）を作り、
// ToolRegistry.discoverToolsForServer() で MCP サーバーへ再接続し、状態レジストリ（getMCPServerStatus）で
// 実際に接続できたかを確認してから成功/失敗/スキップを表示し、最後に config.shutdown() する。
// 主な検証観点:
//   1. 単一サーバー / --all の成功・失敗表示と終了コード（process.exit(1)）
//   2. 「接続を試して失敗」と「意図的にスキップ（無効化・承認待ち・未信頼・allowed/excluded）」の区別
//   3. 使い捨て Config に渡す設定（信頼状態、allowed/excluded、利用統計、プロキシ）が通常セッションと一致すること
// Config 等の core クラスはすべてモックし、実プロセス起動やネットワーク接続は行わない。

const mockWriteStdoutLine = vi.hoisted(() => vi.fn());
const mockWriteStderrLine = vi.hoisted(() => vi.fn());
const mockProcessExit = vi.hoisted(() => vi.fn());
const mockGetPendingGatedMcpServers = vi.hoisted(() => vi.fn());
const mockAssembleMcpServers = vi.hoisted(() => vi.fn());
const mockIsWorkspaceTrusted = vi.hoisted(() => vi.fn());

vi.mock('../../utils/stdioHelpers.js', () => ({
  writeStdoutLine: mockWriteStdoutLine,
  writeStderrLine: mockWriteStderrLine,
}));

vi.mock('../../config/settings.js', () => ({
  loadSettings: vi.fn(),
}));

vi.mock('../../config/mcpServers.js', () => ({
  assembleMcpServers: mockAssembleMcpServers,
}));

vi.mock('../../config/trustedFolders.js', () => ({
  isWorkspaceTrusted: mockIsWorkspaceTrusted,
}));

vi.mock('../../config/mcpApprovals.js', () => ({
  getPendingGatedMcpServers: mockGetPendingGatedMcpServers,
}));

const mockGetMCPServerStatus = vi.hoisted(() => vi.fn());
const mockGetMCPServerLastError = vi.hoisted(() => vi.fn());

vi.mock('@qwen-code/qwen-code-core', () => ({
  Config: vi.fn(),
  FileDiscoveryService: vi.fn(),
  ExtensionManager: vi.fn(),
  getErrorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  getMCPServerStatus: mockGetMCPServerStatus,
  getMCPServerLastError: mockGetMCPServerLastError,
  MCPServerStatus: {
    DISCONNECTED: 'disconnected',
    CONNECTING: 'connecting',
    CONNECTED: 'connected',
  },
  // Same behavior as the real helper; the command under test resolves the
  // usage-statistics env flag through it.
  // 実際のヘルパーと同じ動作を再現する。
  // テスト対象のコマンドはこれを介して利用統計用の環境変数を解釈する。
  parseBooleanEnvFlag: (value: string | undefined) =>
    value === undefined ? undefined : value === 'true' || value === '1',
}));

// 【補足】`as vi.Mock` は型アサーション（Java のキャストに近いがコンパイル時のみで実行時チェックはない）。
// import した関数は vi.mock() で既にモックに置き換わっているので、モック用 API（mockReturnValue 等）を使えるように型を付け直す。
const mockedLoadSettings = loadSettings as vi.Mock;
const mockedAssembleMcpServers = assembleMcpServers as vi.Mock;
const mockedIsWorkspaceTrusted = isWorkspaceTrusted as vi.Mock;
const MockedConfig = Config as vi.Mock;
const MockedExtensionManager = ExtensionManager as vi.Mock;

describe('mcp reconnect command', () => {
  let mockConfig: {
    getToolRegistry: vi.Mock;
    shutdown: vi.Mock;
    initialize: vi.Mock;
    getMcpServerUnavailableReason: vi.Mock;
    isMcpServerDisabled: vi.Mock;
    isMcpServerPendingApproval: vi.Mock;
    isTrustedFolder: vi.Mock;
  };
  let mockToolRegistry: {
    discoverToolsForServer: vi.Mock;
  };
  let mockExtensionManager: {
    refreshCache: vi.Mock;
    getLoadedExtensions: vi.Mock;
  };

  beforeEach(() => {
    vi.resetAllMocks();
    mockWriteStdoutLine.mockClear();
    mockWriteStderrLine.mockClear();

    mockToolRegistry = {
      discoverToolsForServer: vi.fn().mockResolvedValue(undefined),
    };

    mockConfig = {
      getToolRegistry: vi.fn().mockReturnValue(mockToolRegistry),
      shutdown: vi.fn().mockResolvedValue(undefined),
      initialize: vi.fn().mockResolvedValue(undefined),
      // Default: nothing is skipped, so verification failures report the
      // generic connection message.
      // 既定ではどれもスキップしないため、検証失敗には一般の接続メッセージを使う。
      getMcpServerUnavailableReason: vi.fn().mockReturnValue(undefined),
      isMcpServerDisabled: vi.fn().mockReturnValue(false),
      isMcpServerPendingApproval: vi.fn().mockReturnValue(false),
      isTrustedFolder: vi.fn().mockReturnValue(true),
    };

    mockExtensionManager = {
      refreshCache: vi.fn().mockResolvedValue(undefined),
      getLoadedExtensions: vi.fn().mockReturnValue([]),
    };

    MockedConfig.mockImplementation(() => mockConfig);
    MockedExtensionManager.mockImplementation(() => mockExtensionManager);
    mockGetPendingGatedMcpServers.mockReturnValue([]);
    // Discovery is best-effort and swallows connect errors, so the command
    // verifies the outcome through the status registry; default to a live
    // connection so success-path tests stay green.
    // 検出処理は可能な範囲で続行し、接続エラーを外に出さないので、コマンドは状態レジストリで結果を確認する。
    // 成功経路のテストに合わせ、既定では接続済みにする。
    mockGetMCPServerStatus.mockReturnValue('connected');
    // No recorded failure cause by default; failure-path tests opt in.
    // 既定では失敗原因の記録はない。
    // 失敗経路を調べるテストで必要なものを設定する。
    mockGetMCPServerLastError.mockReturnValue(undefined);
    mockedAssembleMcpServers.mockImplementation((servers) => servers ?? {});
    mockedIsWorkspaceTrusted.mockReturnValue({
      isTrusted: true,
      source: 'file',
    });

    // 【補足】process.exit を何もしないモックに差し替え、テストランナー自体が終了しないようにする。
    // 終了コードは mockProcessExit の呼び出し引数で検証する。
    Object.defineProperty(process, 'exit', {
      value: mockProcessExit,
      writable: true,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // 【補足】サーバー名を指定した単一再接続の経路。各テストは handler を直接呼び、
  // yargs が組み立てる argv（'server-name' と all）を手で渡している。
  describe('reconnect specific server', () => {
    it('should successfully reconnect a specific server', async () => {
      mockedLoadSettings.mockReturnValue({
        merged: {
          mcpServers: {
            'test-server': { command: '/path/to/server' },
          },
        },
      });

      const handler = reconnectCommand.handler as (
        argv: Record<string, unknown>,
      ) => Promise<void>;
      await handler({ 'server-name': 'test-server', all: false });

      expect(mockWriteStdoutLine).toHaveBeenCalledWith(
        'Reconnecting to server "test-server"...',
      );
      expect(mockToolRegistry.discoverToolsForServer).toHaveBeenCalledWith(
        'test-server',
      );
      expect(mockWriteStdoutLine).toHaveBeenCalledWith(
        'Successfully reconnected to server "test-server".',
      );
    });

    // 【補足】承認待ちのサーバー名一覧（pendingMcpServers）が Config に渡ることを確認する。
    // Config 側がそれらへの接続をスキップできるようにするため。
    it('passes pending gated servers to the reconnect config', async () => {
      const mcpServers = {
        approved: { command: '/path/to/server' },
        pending: { command: '/path/to/pending', scope: 'workspace' },
      };
      mockedLoadSettings.mockReturnValue({
        merged: { mcpServers },
      });
      mockGetPendingGatedMcpServers.mockReturnValue(['pending']);

      const handler = reconnectCommand.handler as (
        argv: Record<string, unknown>,
      ) => Promise<void>;
      await handler({ 'server-name': 'approved', all: false });

      expect(MockedConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          mcpServers,
          pendingMcpServers: ['pending'],
        }),
      );
      expect(mockToolRegistry.discoverToolsForServer).toHaveBeenCalledWith(
        'approved',
      );
    });

    it('passes explicit untrusted workspace state to the extension manager', async () => {
      mockedLoadSettings.mockReturnValue({
        merged: {
          mcpServers: {
            'test-server': { command: '/path/to/server' },
          },
        },
      });
      mockedIsWorkspaceTrusted.mockReturnValue({
        isTrusted: false,
        source: 'file',
      });

      const handler = reconnectCommand.handler as (
        argv: Record<string, unknown>,
      ) => Promise<void>;
      await handler({ 'server-name': 'test-server', all: false });

      expect(MockedExtensionManager).toHaveBeenCalledWith(
        expect.objectContaining({
          isWorkspaceTrusted: false,
        }),
      );
    });

    // 【補足】settings の mcpServers だけでなく、assembleMcpServers() が .mcp.json などを統合した結果から
    // 対象サーバーを探すこと（project スコープのサーバーも再接続できること）を確認する。
    it('reconnects project servers from assembled MCP config', async () => {
      const settingsServers = {
        user: { command: '/path/to/user' },
      };
      const assembledServers = {
        user: { command: '/path/to/user' },
        project: { command: '/path/to/project', scope: 'project' },
      };
      mockedLoadSettings.mockReturnValue({
        merged: { mcpServers: settingsServers },
      });
      mockedAssembleMcpServers.mockReturnValue(assembledServers);

      const handler = reconnectCommand.handler as (
        argv: Record<string, unknown>,
      ) => Promise<void>;
      await handler({ 'server-name': 'project', all: false });

      expect(mockedAssembleMcpServers).toHaveBeenCalledWith(
        settingsServers,
        process.cwd(),
      );
      expect(mockToolRegistry.discoverToolsForServer).toHaveBeenCalledWith(
        'project',
      );
    });

    it('should print error when server not found', async () => {
      mockedLoadSettings.mockReturnValue({
        merged: {
          mcpServers: {
            'other-server': { command: '/path/to/server' },
          },
        },
      });

      const handler = reconnectCommand.handler as (
        argv: Record<string, unknown>,
      ) => Promise<void>;
      await handler({ 'server-name': 'nonexistent-server', all: false });

      expect(mockWriteStderrLine).toHaveBeenCalledWith(
        'Error: Server "nonexistent-server" not found in configuration.',
      );
      expect(mockProcessExit).toHaveBeenCalledWith(1);
    });

    it('should print error when reconnection fails', async () => {
      mockedLoadSettings.mockReturnValue({
        merged: {
          mcpServers: {
            'test-server': { command: '/path/to/server' },
          },
        },
      });

      mockToolRegistry.discoverToolsForServer.mockRejectedValue(
        new Error('Connection refused'),
      );

      const handler = reconnectCommand.handler as (
        argv: Record<string, unknown>,
      ) => Promise<void>;
      await handler({ 'server-name': 'test-server', all: false });

      expect(mockWriteStderrLine).toHaveBeenCalledWith(
        'Failed to reconnect to server "test-server": Connection refused',
      );
      expect(mockProcessExit).toHaveBeenCalledWith(1);
      // The handler's `process.exit(1)` does not terminate stdio MCP servers
      // the failed attempt spawned; shutdown must run on the failure path too.
      // ハンドラーが process.exit(1) を呼んでも、接続失敗時に起動した標準入出力 MCP サーバーは終了しないので、失敗時もシャットダウンする。
      expect(mockConfig.shutdown).toHaveBeenCalled();
    });
  });

  // 【補足】--all 指定時の一括再接続。各サーバーの結果を ✓ / ✗ / - の記号付きで 1 行ずつ出力する。
  describe('reconnect all servers', () => {
    it('should successfully reconnect all servers', async () => {
      mockedLoadSettings.mockReturnValue({
        merged: {
          mcpServers: {
            'server-one': { command: '/path/to/server1' },
            'server-two': { command: '/path/to/server2' },
          },
        },
      });

      const handler = reconnectCommand.handler as (
        argv: Record<string, unknown>,
      ) => Promise<void>;
      await handler({ 'server-name': undefined, all: true });

      expect(mockWriteStdoutLine).toHaveBeenCalledWith(
        'Reconnecting to all MCP servers...\n',
      );
      expect(mockToolRegistry.discoverToolsForServer).toHaveBeenCalledWith(
        'server-one',
      );
      expect(mockToolRegistry.discoverToolsForServer).toHaveBeenCalledWith(
        'server-two',
      );
      expect(mockWriteStdoutLine).toHaveBeenCalledWith(
        '✓ server-one: Reconnected successfully',
      );
      expect(mockWriteStdoutLine).toHaveBeenCalledWith(
        '✓ server-two: Reconnected successfully',
      );
      // All servers verified live → no failure exit.
      // 全サーバーの接続を確認できたので、失敗終了しない。
      expect(mockProcessExit).not.toHaveBeenCalled();
    });

    it('should print message when no servers configured', async () => {
      mockedLoadSettings.mockReturnValue({
        merged: {
          mcpServers: {},
        },
      });

      const handler = reconnectCommand.handler as (
        argv: Record<string, unknown>,
      ) => Promise<void>;
      await handler({ 'server-name': undefined, all: true });

      expect(mockWriteStdoutLine).toHaveBeenCalledWith(
        'No MCP servers configured.',
      );
    });

    it('should report failure for individual servers when reconnecting all', async () => {
      mockedLoadSettings.mockReturnValue({
        merged: {
          mcpServers: {
            'server-one': { command: '/path/to/server1' },
            'server-two': { command: '/path/to/server2' },
          },
        },
      });

      mockToolRegistry.discoverToolsForServer
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new Error('Timeout'));

      const handler = reconnectCommand.handler as (
        argv: Record<string, unknown>,
      ) => Promise<void>;
      await handler({ 'server-name': undefined, all: true });

      expect(mockWriteStdoutLine).toHaveBeenCalledWith(
        '✓ server-one: Reconnected successfully',
      );
      expect(mockWriteStdoutLine).toHaveBeenCalledWith(
        '✗ server-two: Failed - Timeout',
      );
      // A partial failure must still exit non-zero so wrapper scripts
      // (`qwen mcp reconnect --all || alert`) can see it — matching the
      // single-server path, which exits 1 for the identical failure.
      // 一部でも失敗すればゼロ以外で終了し、qwen mcp reconnect --all || alert のようなスクリプトが検出できるようにする。
      // 同じ失敗なら単一サーバー指定でも終了コードは1。
      expect(mockWriteStderrLine).toHaveBeenCalledWith(
        'Failed to reconnect 1 of 2 configured server(s).',
      );
      expect(mockProcessExit).toHaveBeenCalledWith(1);
      // The process-scope note must print on the failure path too — that is
      // exactly when the user's running session still has broken tools.
      // 失敗時こそ実行中のセッションではツールが使えないため、このプロセスに限る操作であることを失敗出力にも表示する。
      expect(mockWriteStdoutLine).toHaveBeenCalledWith(
        expect.stringContaining(
          'cannot refresh the MCP tools of an already-running Qwen Code session',
        ),
      );
    });
  });

  // 【補足】このコマンドは別プロセスで動くため、既に起動中の対話セッションの MCP ツールは更新できない。
  // その旨の注意書きが成功・失敗の両方で出ること、および初期化時に不要な処理（バックグラウンド検出・LLM 初期化・
  // ファイル監視）を省くことを検証する。
  describe('process scope (issue #9944)', () => {
    it.each([false, true])(
      'initializes without background discovery, chat or file hooks (all=%s)',
      async (all) => {
        // The command runs its own targeted `discoverToolsForServer`; the
        // background incremental pass would race `config.shutdown()` and
        // re-arm health-check timers that keep the process alive forever.
        // このコマンドは対象を絞って discoverToolsForServer を実行する。
        // バックグラウンドの増分検出が並行すると、config.shutdown() と競合してヘルスチェック用のタイマーを再設定し、プロセスが終了しなくなる。
        mockedLoadSettings.mockReturnValue({
          merged: {
            mcpServers: {
              'test-server': { command: '/path/to/server' },
            },
          },
        });

        const handler = reconnectCommand.handler as (
          argv: Record<string, unknown>,
        ) => Promise<void>;
        await handler({ 'server-name': all ? undefined : 'test-server', all });

        expect(mockConfig.initialize).toHaveBeenCalledWith({
          skipMcpDiscovery: true,
          skipFileWatching: true,
          skipLlmInitialization: true,
        });
        expect(mockToolRegistry.discoverToolsForServer).toHaveBeenCalledWith(
          'test-server',
        );
        expect(mockConfig.shutdown).toHaveBeenCalledOnce();
      },
    );

    it('clarifies that single-server success only covers this process', async () => {
      mockedLoadSettings.mockReturnValue({
        merged: {
          mcpServers: {
            'test-server': { command: '/path/to/server' },
          },
        },
      });

      const handler = reconnectCommand.handler as (
        argv: Record<string, unknown>,
      ) => Promise<void>;
      await handler({ 'server-name': 'test-server', all: false });

      expect(mockWriteStdoutLine).toHaveBeenCalledWith(
        expect.stringContaining(
          'cannot refresh the MCP tools of an already-running Qwen Code session',
        ),
      );
    });

    it('clarifies that --all success only covers this process', async () => {
      mockedLoadSettings.mockReturnValue({
        merged: {
          mcpServers: {
            'server-one': { command: '/path/to/server1' },
          },
        },
      });

      const handler = reconnectCommand.handler as (
        argv: Record<string, unknown>,
      ) => Promise<void>;
      await handler({ 'server-name': undefined, all: true });

      expect(mockWriteStdoutLine).toHaveBeenCalledWith(
        expect.stringContaining(
          'cannot refresh the MCP tools of an already-running Qwen Code session',
        ),
      );
    });

    it('clarifies that single-server failure only covers this process', async () => {
      // The note must not be success-only: a failed reconnect is exactly
      // when the user's running session still has broken tools and might
      // read the exit-1 output as session-level state. `--all` already
      // prints the note on failure; pin the single-server path to match.
      // 再接続に失敗したときは実行中のセッションでツールが使えず、終了コード1の出力がセッション全体の状態と誤解されやすい。
      // 成功時だけでなく失敗時にも注意書きを表示し、すでにそうしている --all と単一サーバー指定の動作をそろえる。
      mockedLoadSettings.mockReturnValue({
        merged: {
          mcpServers: {
            'test-server': { command: '/path/to/server' },
          },
        },
      });
      mockGetMCPServerStatus.mockReturnValue('disconnected');

      const handler = reconnectCommand.handler as (
        argv: Record<string, unknown>,
      ) => Promise<void>;
      await handler({ 'server-name': 'test-server', all: false });

      expect(mockProcessExit).toHaveBeenCalledWith(1);
      expect(mockWriteStdoutLine).toHaveBeenCalledWith(
        expect.stringContaining(
          'cannot refresh the MCP tools of an already-running Qwen Code session',
        ),
      );
    });
  });

  describe('connection verification (issue #9944)', () => {
    // `discoverToolsForServer` swallows connect errors, so a bare "it
    // returned" is not proof the server is reachable. The command must
    // verify the live status instead of printing a false success.
    // discoverToolsForServer は接続エラーを外に出さないため、処理から戻っただけでは疎通を確認できない。
    // 誤った成功表示を出さないよう、実際の接続状態を検証する。
    it('reports failure when a single server never reached CONNECTED', async () => {
      mockedLoadSettings.mockReturnValue({
        merged: {
          mcpServers: {
            'test-server': { httpUrl: 'http://127.0.0.1:3939/mcp' },
          },
        },
      });
      mockGetMCPServerStatus.mockReturnValue('disconnected');

      const handler = reconnectCommand.handler as (
        argv: Record<string, unknown>,
      ) => Promise<void>;
      await handler({ 'server-name': 'test-server', all: false });

      expect(mockToolRegistry.discoverToolsForServer).toHaveBeenCalledWith(
        'test-server',
      );
      expect(mockWriteStderrLine).toHaveBeenCalledWith(
        'Failed to reconnect to server "test-server": connection attempt finished without a live connection (status: disconnected)',
      );
      expect(mockProcessExit).toHaveBeenCalledWith(1);
      expect(mockWriteStdoutLine).not.toHaveBeenCalledWith(
        'Successfully reconnected to server "test-server".',
      );
      // Verification failure throws before the success output; shutdown must
      // still run or the spawned server is orphaned by `process.exit(1)`.
      // 検証に失敗すると成功表示より先に例外が出る。
      // process.exit(1) の後に起動済みサーバーだけが残らないよう、ここでもシャットダウンする。
      expect(mockConfig.shutdown).toHaveBeenCalled();
    });

    it('marks --all entries failed when they never reached CONNECTED', async () => {
      mockedLoadSettings.mockReturnValue({
        merged: {
          mcpServers: {
            'server-one': { command: '/path/to/server1' },
            'server-two': { command: '/path/to/server2' },
          },
        },
      });
      mockGetMCPServerStatus.mockImplementation((name: string) =>
        name === 'server-one' ? 'connected' : 'disconnected',
      );

      const handler = reconnectCommand.handler as (
        argv: Record<string, unknown>,
      ) => Promise<void>;
      await handler({ 'server-name': undefined, all: true });

      expect(mockWriteStdoutLine).toHaveBeenCalledWith(
        '✓ server-one: Reconnected successfully',
      );
      expect(mockWriteStdoutLine).toHaveBeenCalledWith(
        '✗ server-two: Failed - connection attempt finished without a live connection (status: disconnected)',
      );
      expect(mockProcessExit).toHaveBeenCalledWith(1);
      expect(mockWriteStdoutLine).toHaveBeenCalledWith(
        expect.stringContaining(
          'cannot refresh the MCP tools of an already-running Qwen Code session',
        ),
      );
    });

    it('surfaces the recorded failure cause when verification fails', async () => {
      // Discovery swallows the connect error (debugLogger only), but the
      // client records the cause in the status registry before it is
      // swallowed. The failure output must carry it — a bare
      // "(status: disconnected)" sends debugging in no direction at all.
      // 接続エラーは検出時に debugLogger に出るだけだが、それより先にクライアントが状態レジストリに原因を記録する。
      // 「(status: disconnected)」だけでは原因を追えないので、失敗出力にその記録を載せる。
      mockedLoadSettings.mockReturnValue({
        merged: {
          mcpServers: {
            'test-server': { httpUrl: 'http://127.0.0.1:3939/mcp' },
          },
        },
      });
      mockGetMCPServerStatus.mockReturnValue('disconnected');
      mockGetMCPServerLastError.mockReturnValue(
        'connect ECONNREFUSED 127.0.0.1:3939',
      );

      const handler = reconnectCommand.handler as (
        argv: Record<string, unknown>,
      ) => Promise<void>;
      await handler({ 'server-name': 'test-server', all: false });

      expect(mockWriteStderrLine).toHaveBeenCalledWith(
        'Failed to reconnect to server "test-server": connection attempt finished without a live connection (status: disconnected): connect ECONNREFUSED 127.0.0.1:3939',
      );
      expect(mockProcessExit).toHaveBeenCalledWith(1);
    });

    it('--all surfaces the recorded failure cause per server', async () => {
      mockedLoadSettings.mockReturnValue({
        merged: {
          mcpServers: {
            'server-one': { httpUrl: 'http://127.0.0.1:3939/mcp' },
          },
        },
      });
      mockGetMCPServerStatus.mockReturnValue('disconnected');
      mockGetMCPServerLastError.mockReturnValue('HTTP 401 Unauthorized');

      const handler = reconnectCommand.handler as (
        argv: Record<string, unknown>,
      ) => Promise<void>;
      await handler({ 'server-name': undefined, all: true });

      expect(mockWriteStdoutLine).toHaveBeenCalledWith(
        '✗ server-one: Failed - connection attempt finished without a live connection (status: disconnected): HTTP 401 Unauthorized',
      );
      expect(mockProcessExit).toHaveBeenCalledWith(1);
    });
  });

  describe('skip-vs-failure reporting (issue #9944)', () => {
    // Discovery skips disabled / pending-approval / untrusted-folder servers
    // BEFORE any connection attempt, and the status registry defaults
    // never-seen servers to DISCONNECTED. Reporting those as failed
    // connection attempts would send debugging in the wrong direction —
    // the client never tried to connect.
    // 検出は無効なサーバー、承認待ちのサーバー、信頼されていないフォルダーのサーバーを接続前にスキップする。
    // 状態レジストリは未確認のサーバーを既定で DISCONNECTED とするが、実際には接続を試していないため、接続失敗と報告すると調査先を誤る。
    it.each([
      ['disabled', 'isMcpServerDisabled', 'server is disabled in settings'],
      [
        'pending approval',
        'isMcpServerPendingApproval',
        'server is pending approval (.mcp.json)',
      ],
    ] as const)(
      'reports a %s server as skipped instead of a failed connection',
      async (_label, predicate, reason) => {
        mockedLoadSettings.mockReturnValue({
          merged: {
            mcpServers: {
              'test-server': { command: '/path/to/server' },
            },
          },
        });
        mockGetMCPServerStatus.mockReturnValue('disconnected');
        mockConfig[predicate].mockReturnValue(true);

        const handler = reconnectCommand.handler as (
          argv: Record<string, unknown>,
        ) => Promise<void>;
        await handler({ 'server-name': 'test-server', all: false });

        expect(mockWriteStderrLine).toHaveBeenCalledWith(
          `Failed to reconnect to server "test-server": no connection attempt was made: ${reason}`,
        );
        expect(mockProcessExit).toHaveBeenCalledWith(1);
      },
    );

    it('reports an untrusted workspace as the skip reason', async () => {
      mockedLoadSettings.mockReturnValue({
        merged: {
          mcpServers: {
            'test-server': { command: '/path/to/server' },
          },
        },
      });
      mockGetMCPServerStatus.mockReturnValue('disconnected');
      mockConfig.isTrustedFolder.mockReturnValue(false);

      const handler = reconnectCommand.handler as (
        argv: Record<string, unknown>,
      ) => Promise<void>;
      await handler({ 'server-name': 'test-server', all: false });

      expect(mockWriteStderrLine).toHaveBeenCalledWith(
        'Failed to reconnect to server "test-server": no connection attempt was made: workspace folder is not trusted',
      );
      expect(mockProcessExit).toHaveBeenCalledWith(1);
    });

    it('--all reports a deliberately skipped server without counting it as a failure', async () => {
      mockedLoadSettings.mockReturnValue({
        merged: {
          mcpServers: {
            'server-one': { command: '/path/to/server1' },
            'server-two': { command: '/path/to/server2', scope: 'workspace' },
          },
        },
      });
      mockGetMCPServerStatus.mockImplementation((name: string) =>
        name === 'server-one' ? 'connected' : 'disconnected',
      );
      mockConfig.isMcpServerPendingApproval.mockImplementation(
        (name: string) => name === 'server-two',
      );

      const handler = reconnectCommand.handler as (
        argv: Record<string, unknown>,
      ) => Promise<void>;
      await handler({ 'server-name': undefined, all: true });

      expect(mockWriteStdoutLine).toHaveBeenCalledWith(
        '✓ server-one: Reconnected successfully',
      );
      expect(mockWriteStdoutLine).toHaveBeenCalledWith(
        '- server-two: Skipped - server is pending approval (.mcp.json)',
      );
      // Nothing was attempted-and-failed: no failure summary, exit 0. A
      // wrapper running `qwen mcp reconnect --all || alert` must not alert
      // on an intentional skip.
      // 接続を試して失敗したサーバーはないので、失敗の要約を出さずに0で終了する。
      // qwen mcp reconnect --all || alert を実行するスクリプトが、意図的なスキップで警報を出さないようにする。
      expect(mockWriteStderrLine).not.toHaveBeenCalled();
      expect(mockProcessExit).not.toHaveBeenCalled();
    });

    it('--all counts only attempted-and-failed servers when skips are present', async () => {
      mockedLoadSettings.mockReturnValue({
        merged: {
          mcpServers: {
            'server-one': { command: '/path/to/server1' },
            'server-two': { command: '/path/to/server2', scope: 'workspace' },
          },
        },
      });
      mockGetMCPServerStatus.mockReturnValue('disconnected');
      mockConfig.isMcpServerPendingApproval.mockImplementation(
        (name: string) => name === 'server-two',
      );

      const handler = reconnectCommand.handler as (
        argv: Record<string, unknown>,
      ) => Promise<void>;
      await handler({ 'server-name': undefined, all: true });

      expect(mockWriteStdoutLine).toHaveBeenCalledWith(
        '✗ server-one: Failed - connection attempt finished without a live connection (status: disconnected)',
      );
      expect(mockWriteStdoutLine).toHaveBeenCalledWith(
        '- server-two: Skipped - server is pending approval (.mcp.json)',
      );
      // 1 attempted-and-failed of 2 configured — the skip is not counted.
      // 設定した2台のうち接続を試して失敗したのは1台。
      // スキップしたサーバーは数えない。
      expect(mockWriteStderrLine).toHaveBeenCalledWith(
        'Failed to reconnect 1 of 2 configured server(s).',
      );
      expect(mockProcessExit).toHaveBeenCalledWith(1);
    });

    it('reports an excluded server with the mcp.excluded reason, not the disabled flag', async () => {
      // A real Config answers `isMcpServerDisabled` = true for an
      // `mcp.excluded` server, so pre-fix the skip was misattributed to a
      // per-server disabled flag that does not exist. The admission
      // classifier (`getMcpServerUnavailableReason`) must win.
      // 実際の Config は mcp.excluded にあるサーバーにも isMcpServerDisabled で true を返す。
      // 修正前は存在しない個別の無効化設定を理由としていたので、利用可否を判定する getMcpServerUnavailableReason の結果を優先する。
      mockedLoadSettings.mockReturnValue({
        merged: {
          mcpServers: {
            'test-server': { command: '/path/to/server' },
          },
        },
      });
      mockGetMCPServerStatus.mockReturnValue('disconnected');
      mockConfig.getMcpServerUnavailableReason.mockReturnValue('excluded');
      mockConfig.isMcpServerDisabled.mockReturnValue(true);

      const handler = reconnectCommand.handler as (
        argv: Record<string, unknown>,
      ) => Promise<void>;
      await handler({ 'server-name': 'test-server', all: false });

      expect(mockWriteStderrLine).toHaveBeenCalledWith(
        'Failed to reconnect to server "test-server": no connection attempt was made: server is excluded in settings (mcp.excluded)',
      );
      expect(mockProcessExit).toHaveBeenCalledWith(1);
    });

    it('reports an allow-list-blocked server as skipped instead of a failed connection', async () => {
      // A server the `mcp.allowed` list keeps out is a deliberate skip;
      // pre-fix it fell through every classifier branch and was reported
      // as a failed connection attempt (status: disconnected).
      // mcp.allowed の対象外は意図的なスキップ。
      // 修正前は理由を判別できず、接続を試して失敗したという状態（status: disconnected）を報告していた。
      mockedLoadSettings.mockReturnValue({
        merged: {
          mcpServers: {
            'test-server': { command: '/path/to/server' },
          },
        },
      });
      mockGetMCPServerStatus.mockReturnValue('disconnected');
      mockConfig.getMcpServerUnavailableReason.mockReturnValue('not_allowed');

      const handler = reconnectCommand.handler as (
        argv: Record<string, unknown>,
      ) => Promise<void>;
      await handler({ 'server-name': 'test-server', all: false });

      expect(mockWriteStderrLine).toHaveBeenCalledWith(
        'Failed to reconnect to server "test-server": no connection attempt was made: server is not in the mcp.allowed list',
      );
      expect(mockProcessExit).toHaveBeenCalledWith(1);
    });

    it('--all reports an allow-list-blocked server as skipped without counting it as a failure', async () => {
      mockedLoadSettings.mockReturnValue({
        merged: {
          mcpServers: {
            'server-one': { command: '/path/to/server1' },
            'server-two': { command: '/path/to/server2' },
          },
        },
      });
      mockGetMCPServerStatus.mockImplementation((name: string) =>
        name === 'server-one' ? 'connected' : 'disconnected',
      );
      mockConfig.getMcpServerUnavailableReason.mockImplementation(
        (name: string) => (name === 'server-two' ? 'not_allowed' : undefined),
      );

      const handler = reconnectCommand.handler as (
        argv: Record<string, unknown>,
      ) => Promise<void>;
      await handler({ 'server-name': undefined, all: true });

      expect(mockWriteStdoutLine).toHaveBeenCalledWith(
        '✓ server-one: Reconnected successfully',
      );
      expect(mockWriteStdoutLine).toHaveBeenCalledWith(
        '- server-two: Skipped - server is not in the mcp.allowed list',
      );
      // An intentional skip must not count toward the failure total —
      // otherwise one allow-list-blocked server forces exit 1 forever.
      // 意図的にスキップしたサーバーは失敗件数に含めない。
      // 含めると許可リストの対象外が1台あるだけで、常に終了コード1になる。
      expect(mockWriteStderrLine).not.toHaveBeenCalled();
      expect(mockProcessExit).not.toHaveBeenCalled();
    });

    it('--all reports an excluded server as skipped without counting it as a failure', async () => {
      mockedLoadSettings.mockReturnValue({
        merged: {
          mcpServers: {
            'server-one': { command: '/path/to/server1' },
            'server-two': { command: '/path/to/server2' },
          },
        },
      });
      mockGetMCPServerStatus.mockImplementation((name: string) =>
        name === 'server-one' ? 'connected' : 'disconnected',
      );
      mockConfig.getMcpServerUnavailableReason.mockImplementation(
        (name: string) => (name === 'server-two' ? 'excluded' : undefined),
      );

      const handler = reconnectCommand.handler as (
        argv: Record<string, unknown>,
      ) => Promise<void>;
      await handler({ 'server-name': undefined, all: true });

      expect(mockWriteStdoutLine).toHaveBeenCalledWith(
        '✓ server-one: Reconnected successfully',
      );
      expect(mockWriteStdoutLine).toHaveBeenCalledWith(
        '- server-two: Skipped - server is excluded in settings (mcp.excluded)',
      );
      expect(mockWriteStderrLine).not.toHaveBeenCalled();
      expect(mockProcessExit).not.toHaveBeenCalled();
    });
  });

  // 【補足】isTrusted が undefined（未決定）のときは true として扱う。trustedFolder の既定値の検証。
  describe('workspace trust in the throwaway config (issue #9944)', () => {
    // createMinimalConfig must carry the real workspace trust state so the
    // untrusted-skip branch is reachable and consistent with a normal
    // session's discovery gate, which skips MCP servers in untrusted folders.
    // createMinimalConfig に実際のワークスペースの信頼状態を渡す。
    // これで信頼されていない場合のスキップ処理が働き、そのフォルダーの MCP サーバーを検出しない通常のセッションと一致する。
    it('passes an untrusted workspace to the reconnect config', async () => {
      mockedLoadSettings.mockReturnValue({
        merged: {
          mcpServers: {
            'test-server': { command: '/path/to/server' },
          },
        },
      });
      mockedIsWorkspaceTrusted.mockReturnValue({
        isTrusted: false,
        source: 'file',
      });

      const handler = reconnectCommand.handler as (
        argv: Record<string, unknown>,
      ) => Promise<void>;
      await handler({ 'server-name': 'test-server', all: false });

      expect(MockedConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          trustedFolder: false,
        }),
      );
    });

    it('defaults to trusted when workspace trust is undecided', async () => {
      mockedLoadSettings.mockReturnValue({
        merged: {
          mcpServers: {
            'test-server': { command: '/path/to/server' },
          },
        },
      });
      mockedIsWorkspaceTrusted.mockReturnValue({
        isTrusted: undefined,
        source: undefined,
      });

      const handler = reconnectCommand.handler as (
        argv: Record<string, unknown>,
      ) => Promise<void>;
      await handler({ 'server-name': 'test-server', all: false });

      expect(MockedConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          trustedFolder: true,
        }),
      );
    });
  });

  describe('allow/exclude gates in the throwaway config (issue #9944)', () => {
    // The real session wires `mcp.allowed` / `mcp.excluded` from settings
    // into Config (loadCliConfig); without the same wiring here the command
    // would still reach a server the user disabled, or one kept off the
    // allow-list — connections a normal session would never attempt.
    // 実際のセッションでは loadCliConfig が設定の mcp.allowed と mcp.excluded を Config に渡す。
    // ここでも同じように渡さないと、通常のセッションが接続を試さない、明示的に除外されたサーバーや許可リストの対象外に接続してしまう。
    it('passes the settings excluded list so excluded servers stay skipped', async () => {
      mockedLoadSettings.mockReturnValue({
        merged: {
          mcpServers: {
            'test-server': { command: '/path/to/server' },
          },
          mcp: {
            excluded: ['test-server'],
          },
        },
      });

      const handler = reconnectCommand.handler as (
        argv: Record<string, unknown>,
      ) => Promise<void>;
      await handler({ 'server-name': 'test-server', all: false });

      expect(MockedConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          excludedMcpServers: ['test-server'],
        }),
      );
    });

    it('passes the settings allowed list so the allow-list is respected', async () => {
      mockedLoadSettings.mockReturnValue({
        merged: {
          mcpServers: {
            'test-server': { command: '/path/to/server' },
          },
          mcp: {
            allowed: ['other-server'],
          },
        },
      });

      const handler = reconnectCommand.handler as (
        argv: Record<string, unknown>,
      ) => Promise<void>;
      await handler({ 'server-name': 'test-server', all: false });

      expect(MockedConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          allowedMcpServers: ['other-server'],
        }),
      );
    });

    it('filters empty entries from both gates like the real session wiring', async () => {
      mockedLoadSettings.mockReturnValue({
        merged: {
          mcpServers: {
            'test-server': { command: '/path/to/server' },
          },
          mcp: {
            allowed: ['kept', ''],
            excluded: ['dropped', '', 'dropped'],
          },
        },
      });

      const handler = reconnectCommand.handler as (
        argv: Record<string, unknown>,
      ) => Promise<void>;
      await handler({ 'server-name': 'test-server', all: false });

      expect(MockedConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          allowedMcpServers: ['kept'],
          excludedMcpServers: ['dropped'],
        }),
      );
    });

    it('leaves both gates undefined when settings has no mcp lists', async () => {
      mockedLoadSettings.mockReturnValue({
        merged: {
          mcpServers: {
            'test-server': { command: '/path/to/server' },
          },
        },
      });

      const handler = reconnectCommand.handler as (
        argv: Record<string, unknown>,
      ) => Promise<void>;
      await handler({ 'server-name': 'test-server', all: false });

      expect(MockedConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          allowedMcpServers: undefined,
          excludedMcpServers: undefined,
        }),
      );
    });
  });

  describe('usage-statistics opt-out and proxy passthrough (issue #12844)', () => {
    // createMinimalConfig must mirror loadCliConfig's usage-statistics and
    // proxy resolution (env ?? settings ?? true; settings.proxy ?? standard
    // proxy env vars): without them the throwaway Config defaults
    // `usageStatisticsEnabled` to true, so `initialize()` flushes a
    // session_start event even for users who opted out, and the flush
    // bypasses the configured proxy.
    // createMinimalConfig でも loadCliConfig と同じ優先順位で、利用統計は環境変数、設定、true の順、プロキシは settings.proxy、標準のプロキシ環境変数の順に決める。
    // そうしないと一時 Config で usageStatisticsEnabled が既定の true になり、統計を無効にした人も initialize() で session_start が送られ、指定のプロキシも経由しない。
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it('passes usageStatisticsEnabled: false when the user opted out in settings', async () => {
      mockedLoadSettings.mockReturnValue({
        merged: {
          mcpServers: {
            'test-server': { command: '/path/to/server' },
          },
          privacy: { usageStatisticsEnabled: false },
        },
      });

      const handler = reconnectCommand.handler as (
        argv: Record<string, unknown>,
      ) => Promise<void>;
      await handler({ 'server-name': 'test-server', all: false });

      expect(MockedConfig).toHaveBeenCalledWith(
        expect.objectContaining({ usageStatisticsEnabled: false }),
      );
    });

    it('passes usageStatisticsEnabled: false when QWEN_USAGE_STATISTICS_ENABLED=0', async () => {
      vi.stubEnv('QWEN_USAGE_STATISTICS_ENABLED', '0');
      mockedLoadSettings.mockReturnValue({
        merged: {
          mcpServers: {
            'test-server': { command: '/path/to/server' },
          },
        },
      });

      const handler = reconnectCommand.handler as (
        argv: Record<string, unknown>,
      ) => Promise<void>;
      await handler({ 'server-name': 'test-server', all: false });

      expect(MockedConfig).toHaveBeenCalledWith(
        expect.objectContaining({ usageStatisticsEnabled: false }),
      );
    });

    it('lets the env flag override the settings opt-out like the main loader', async () => {
      vi.stubEnv('QWEN_USAGE_STATISTICS_ENABLED', '1');
      mockedLoadSettings.mockReturnValue({
        merged: {
          mcpServers: {
            'test-server': { command: '/path/to/server' },
          },
          privacy: { usageStatisticsEnabled: false },
        },
      });

      const handler = reconnectCommand.handler as (
        argv: Record<string, unknown>,
      ) => Promise<void>;
      await handler({ 'server-name': 'test-server', all: false });

      expect(MockedConfig).toHaveBeenCalledWith(
        expect.objectContaining({ usageStatisticsEnabled: true }),
      );
    });

    it('keeps usage statistics enabled by default (main-session behavior unchanged)', async () => {
      mockedLoadSettings.mockReturnValue({
        merged: {
          mcpServers: {
            'test-server': { command: '/path/to/server' },
          },
        },
      });

      const handler = reconnectCommand.handler as (
        argv: Record<string, unknown>,
      ) => Promise<void>;
      await handler({ 'server-name': 'test-server', all: false });

      expect(MockedConfig).toHaveBeenCalledWith(
        expect.objectContaining({ usageStatisticsEnabled: true }),
      );
    });

    it('passes the configured proxy so the telemetry flush does not bypass it', async () => {
      mockedLoadSettings.mockReturnValue({
        merged: {
          mcpServers: {
            'test-server': { command: '/path/to/server' },
          },
          proxy: 'http://127.0.0.1:7890',
        },
      });

      const handler = reconnectCommand.handler as (
        argv: Record<string, unknown>,
      ) => Promise<void>;
      await handler({ 'server-name': 'test-server', all: false });

      expect(MockedConfig).toHaveBeenCalledWith(
        expect.objectContaining({ proxy: 'http://127.0.0.1:7890' }),
      );
    });

    it('falls back to the standard proxy env vars like the main loader', async () => {
      vi.stubEnv('HTTPS_PROXY', 'http://127.0.0.1:8888');
      mockedLoadSettings.mockReturnValue({
        merged: {
          mcpServers: {
            'test-server': { command: '/path/to/server' },
          },
        },
      });

      const handler = reconnectCommand.handler as (
        argv: Record<string, unknown>,
      ) => Promise<void>;
      await handler({ 'server-name': 'test-server', all: false });

      expect(MockedConfig).toHaveBeenCalledWith(
        expect.objectContaining({ proxy: 'http://127.0.0.1:8888' }),
      );
    });
  });
});
