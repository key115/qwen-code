/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { vi, describe, it, expect, beforeEach, type Mock } from 'vitest';
import { listMcpServers } from './list.js';
import { loadSettings } from '../../config/settings.js';
import { isWorkspaceTrusted } from '../../config/trustedFolders.js';
import { assembleMcpServers } from '../../config/mcpServers.js';
import { loadMcpApprovals } from '../../config/mcpApprovals.js';
import {
  createMcpClient,
  createTransport,
  ExtensionManager,
} from '@qwen-code/qwen-code-core';

// 【補足】このファイルの役割: `qwen mcp list`（packages/cli/src/commands/mcp/list.ts の listMcpServers()）の
// ユニットテスト。設定・拡張機能から集めた MCP サーバーを一覧表示し、各サーバーへ実際に接続を試みて
// Connected / Disconnected / Pending approval / Rejected を表示する処理を検証する。
// 実サーバーへは接続しないよう、core の createTransport / createMcpClient / ExtensionManager をモックし、
// 接続成否は mockClient.connect の resolve / reject で切り替える。

const mockWriteStdoutLine = vi.hoisted(() => vi.fn());
const mockWriteStderrLine = vi.hoisted(() => vi.fn());

vi.mock('../../utils/stdioHelpers.js', () => ({
  writeStdoutLine: mockWriteStdoutLine,
  writeStderrLine: mockWriteStderrLine,
  clearScreen: vi.fn(),
}));

vi.mock('../../config/settings.js', () => ({
  loadSettings: vi.fn(),
}));
vi.mock('../../config/mcpServers.js', () => ({
  assembleMcpServers: vi.fn((servers) => servers ?? {}),
}));
vi.mock('../../config/mcpApprovals.js', () => ({
  loadMcpApprovals: vi.fn(() => ({
    getState: vi.fn(() => 'approved'),
  })),
}));
vi.mock('../../config/trustedFolders.js', () => ({
  isWorkspaceTrusted: vi.fn(),
}));
// 【補足】core パッケージ全体をモック。runWithTimeout は本物と同等の簡易実装を置き、
// 偽タイマー（vi.useFakeTimers）でタイムアウト経路をテストできるようにしている。
// isGatedMcpScope も本物と同じ判定（project / workspace スコープは承認が必要）を再現している。
vi.mock('@qwen-code/qwen-code-core', () => ({
  createTransport: vi.fn(),
  createMcpClient: vi.fn(),
  MCPServerStatus: {
    CONNECTED: 'CONNECTED',
    CONNECTING: 'CONNECTING',
    DISCONNECTED: 'DISCONNECTED',
  },
  ExtensionManager: vi.fn(),
  runWithTimeout: <T>(task: Promise<T>, timeoutMs: number, _label: string) =>
    new Promise<T>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`Timed out after ${timeoutMs}ms`)),
        timeoutMs,
      );
      task.then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        (error) => {
          clearTimeout(timer);
          reject(error);
        },
      );
    }),
  getErrorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  isGatedMcpScope: (scope: string | undefined) =>
    scope === 'project' || scope === 'workspace',
}));

const mockedLoadSettings = loadSettings as Mock;
const mockedAssembleMcpServers = assembleMcpServers as Mock;
const mockedLoadMcpApprovals = loadMcpApprovals as Mock;
const mockedIsWorkspaceTrusted = isWorkspaceTrusted as Mock;
const mockedCreateTransport = createTransport as Mock;
const mockedCreateMcpClient = createMcpClient as Mock;
const MockedExtensionManager = ExtensionManager as Mock;

// 【補足】テスト内で使うモックの形。TypeScript の interface は構造的型付けなので、
// 本物のクラスを継承しなくても同じ形のオブジェクトを型付けできる（Java の interface 実装宣言は不要）。
interface MockClient {
  connect: Mock;
  close: Mock;
}

interface MockTransport {
  close: Mock;
}

describe('mcp list command', () => {
  let mockClient: MockClient;
  let mockTransport: MockTransport;
  let mockExtensionManager: {
    refreshCache: Mock;
    getLoadedExtensions: Mock;
  };

  // 【補足】既定状態: 接続用クライアント/トランスポートはモック、拡張機能なし、
  // ワークスペースは信頼済み、承認状態はすべて approved。各テストで必要な部分だけ上書きする。
  beforeEach(() => {
    vi.resetAllMocks();
    mockWriteStdoutLine.mockClear();

    mockTransport = { close: vi.fn() };
    mockClient = {
      connect: vi.fn(),
      close: vi.fn(),
    };

    mockExtensionManager = {
      refreshCache: vi.fn().mockResolvedValue(undefined),
      getLoadedExtensions: vi.fn().mockReturnValue([]),
    };

    mockedCreateMcpClient.mockReturnValue(mockClient);
    mockedCreateTransport.mockResolvedValue(mockTransport);
    MockedExtensionManager.mockImplementation(() => mockExtensionManager);
    mockedIsWorkspaceTrusted.mockReturnValue({
      isTrusted: true,
      source: 'file',
    });
    mockedAssembleMcpServers.mockImplementation((servers) => servers ?? {});
    mockedLoadMcpApprovals.mockReturnValue({
      getState: vi.fn(() => 'approved'),
    });
  });

  it('should display message when no servers configured', async () => {
    mockedLoadSettings.mockReturnValue({ merged: { mcpServers: {} } });

    await listMcpServers();

    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      'No MCP servers configured.',
    );
  });

  // 【補足】信頼されていないワークスペースでは、その状態が ExtensionManager に伝わること
  // （未信頼フォルダの拡張機能を無条件に読み込まないためのセキュリティ上の受け渡し）。
  it('passes explicit untrusted workspace state to the extension manager', async () => {
    mockedLoadSettings.mockReturnValue({ merged: { mcpServers: {} } });
    mockedIsWorkspaceTrusted.mockReturnValue({
      isTrusted: false,
      source: 'file',
    });

    await listMcpServers();

    expect(MockedExtensionManager).toHaveBeenCalledWith(
      expect.objectContaining({
        isWorkspaceTrusted: false,
      }),
    );
  });

  // 【補足】stdio / sse / http の 3 種類の表示形式と、接続時に 10 秒（10_000ms）のタイムアウトが渡ることを確認する。
  it('should display different server types with connected status', async () => {
    mockedLoadSettings.mockReturnValue({
      merged: {
        mcpServers: {
          'stdio-server': { command: '/path/to/server', args: ['arg1'] },
          'sse-server': { url: 'https://example.com/sse' },
          'http-server': { httpUrl: 'https://example.com/http' },
        },
      },
    });

    mockClient.connect.mockResolvedValue(undefined);

    await listMcpServers();

    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      'Configured MCP servers:\n',
    );
    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      expect.stringContaining(
        'stdio-server: /path/to/server arg1 (stdio) - Connected',
      ),
    );
    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      expect.stringContaining(
        'sse-server: https://example.com/sse (sse) - Connected',
      ),
    );
    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      expect.stringContaining(
        'http-server: https://example.com/http (http) - Connected',
      ),
    );
    expect(mockedCreateMcpClient).toHaveBeenCalledWith(
      'mcp-test-client',
      expect.objectContaining({ command: '/path/to/server' }),
    );
    expect(mockedCreateMcpClient).toHaveBeenCalledWith(
      'mcp-test-client',
      expect.objectContaining({ url: 'https://example.com/sse' }),
    );
    expect(mockedCreateMcpClient).toHaveBeenCalledWith(
      'mcp-test-client',
      expect.objectContaining({ httpUrl: 'https://example.com/http' }),
    );
    expect(mockClient.connect).toHaveBeenCalledWith(mockTransport, {
      timeout: 10_000,
    });
  });

  // 【補足】connect が reject したら例外で一覧全体を止めず、そのサーバーを Disconnected と表示する。
  it('should display disconnected status when connection fails', async () => {
    mockedLoadSettings.mockReturnValue({
      merged: {
        mcpServers: {
          'test-server': { command: '/test/server' },
        },
      },
    });

    mockClient.connect.mockRejectedValue(new Error('Connection failed'));

    await listMcpServers();

    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      expect.stringContaining(
        'test-server: /test/server  (stdio) - Disconnected',
      ),
    );
  });

  // 【補足】偽タイマーで時間を進め、9999ms ではまだ閉じず、10000ms 到達でトランスポートを close し
  // 「timed out」付きで表示することを確認する。永遠に resolve しない Promise で応答しないサーバーを再現している。
  it('should disconnect when transport startup exceeds the timeout', async () => {
    vi.useFakeTimers();
    try {
      mockedLoadSettings.mockReturnValue({
        merged: {
          mcpServers: {
            'slow-server': { url: 'https://example.com/sse' },
          },
        },
      });
      mockClient.connect.mockImplementation(() => new Promise(() => {}));

      const listPromise = listMcpServers();
      await vi.advanceTimersByTimeAsync(9999);
      expect(mockTransport.close).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      await listPromise;

      expect(mockTransport.close).toHaveBeenCalledOnce();
      expect(mockWriteStdoutLine).toHaveBeenCalledWith(
        expect.stringContaining(
          'slow-server: https://example.com/sse (sse) - Disconnected (timed out after 10000ms)',
        ),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】接続成功後にタイマーが残っていない（clearTimeout 済み）ことを確認する。
  // 残るとプロセスが終了できずに CLI がハングする原因になるため。
  it('clears the connection timeout after a successful connection', async () => {
    vi.useFakeTimers();
    try {
      mockedLoadSettings.mockReturnValue({
        merged: {
          mcpServers: {
            'healthy-server': { url: 'https://example.com/sse' },
          },
        },
      });
      mockClient.connect.mockResolvedValue(undefined);

      await listMcpServers();

      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】有効な拡張機能が提供する MCP サーバーも、設定ファイルのサーバーと一緒に一覧に出ること。
  it('should merge extension servers with config servers', async () => {
    mockedLoadSettings.mockReturnValue({
      merged: {
        mcpServers: { 'config-server': { command: '/config/server' } },
      },
    });

    mockExtensionManager.getLoadedExtensions.mockReturnValue([
      {
        isActive: true,
        config: {
          name: 'test-extension',
          mcpServers: { 'extension-server': { command: '/ext/server' } },
        },
      },
    ]);

    mockClient.connect.mockResolvedValue(undefined);

    await listMcpServers();

    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      expect.stringContaining(
        'config-server: /config/server  (stdio) - Connected',
      ),
    );
    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      expect.stringContaining(
        'extension-server: /ext/server  (stdio) - Connected',
      ),
    );
  });

  // 【補足】以下 2 件: 承認が必要なスコープ（project / workspace）のサーバーは、承認されていなければ
  // 接続（＝任意コマンドの起動）を一切行わず、状態だけを表示する。createTransport が呼ばれないことで確認する。
  it('shows a pending project server without connecting', async () => {
    mockedLoadSettings.mockReturnValue({ merged: { mcpServers: {} } });
    mockedAssembleMcpServers.mockReturnValue({
      'project-server': {
        command: 'node',
        args: ['server.js'],
        scope: 'project',
      },
    });
    mockedLoadMcpApprovals.mockReturnValue({
      getState: vi.fn(() => 'pending'),
    });

    await listMcpServers();

    expect(mockedCreateTransport).not.toHaveBeenCalled();
    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      expect.stringContaining(
        'project-server: node server.js (stdio) - Pending approval',
      ),
    );
  });

  it('shows a rejected workspace server without connecting', async () => {
    mockedLoadSettings.mockReturnValue({ merged: { mcpServers: {} } });
    mockedAssembleMcpServers.mockReturnValue({
      'workspace-server': {
        httpUrl: 'https://example.com/mcp',
        scope: 'workspace',
      },
    });
    mockedLoadMcpApprovals.mockReturnValue({
      getState: vi.fn(() => 'rejected'),
    });

    await listMcpServers();

    expect(mockedCreateTransport).not.toHaveBeenCalled();
    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      expect.stringContaining(
        'workspace-server: https://example.com/mcp (http) - Rejected',
      ),
    );
  });
});
