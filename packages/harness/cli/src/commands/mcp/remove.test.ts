/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: commands/mcp/remove.ts の createRemoveCommand()（`qwen mcp remove <名前>`）を検証する。
// 主な検証点:
//   1. --scope 省略時は、サーバーが定義されているスコープを探して（findMcpServerScopes）削除する。
//      複数スコープに同名があれば、どれを消すか曖昧なのでエラー終了する。
//   2. --scope 指定時は、そのスコープに無ければエラー終了する。
//   3. HTTP/SSE サーバーを削除したら、保存済みの OAuth トークン（認証情報）も削除する。
//      stdio サーバーにはトークンが無いので削除処理を呼ばない。
// 設定ファイル操作（config/localSettings.ts）と core の MCPOAuthTokenStorage をモックして呼び出しを観察する。
vi.mock('../../config/createCliSettingsService.js', () => ({
  resolveCommandSettings: vi.fn(() => ({ merged: {} })),
}));
import {
  vi,
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  type MockInstance,
} from 'vitest';
import { createRemoveCommand } from './remove.js';

vi.mock('../../utils/exitCli.js', () => ({
  exitCli: vi.fn(),
}));

// 【補足】localSettings.js の各関数のモック。removeMcpServer は「削除した設定の配列」を返す仕様で、
// モックが undefined を返したときは `?? []`（null 合体演算子）で空配列にしている。
// mockForServer だけ vi.hoisted なのは、下の core モック内の class から確実に参照するため【推測】。
const mockGetMcpServersByScope = vi.fn().mockReturnValue({});
const mockRemoveMcpServer = vi.fn();
const mockForServer = vi.hoisted(() => vi.fn());
const mockFindMcpServerScopes = vi.fn().mockReturnValue([]);
const mockGetScopeSettingsPath = vi
  .fn()
  .mockImplementation((scope: string) => `/mock/${scope}/settings.json`);

vi.mock('../../config/localSettings.js', () => ({
  getMcpServersByScope: (...args: unknown[]) =>
    mockGetMcpServersByScope(...args),
  removeMcpServer: (...args: unknown[]) => mockRemoveMcpServer(...args) ?? [],
  findMcpServerScopes: (...args: unknown[]) => mockFindMcpServerScopes(...args),
  getScopeSettingsPath: (...args: unknown[]) =>
    mockGetScopeSettingsPath(...args),
}));

// 【補足】MCPOAuthTokenStorage を偽クラスに置き換える。forServer(名前, 設定) で対象サーバー用の
// ストレージを得て deleteCredentials(名前) でトークンを消す、という本物の呼び出し形を再現し、
// 引数を記録する。static メソッド内の `new this()` は「このクラス自身のインスタンス」を作る書き方。
const mockDeleteCredentials = vi.fn();
vi.mock('@qwen-code/core', async () => {
  const actual = await vi.importActual<
    typeof import('@qwen-code/core')
  >('@qwen-code/core');
  return {
    ...actual,
    MCPOAuthTokenStorage: class {
      static forServer(name: string, server: unknown) {
        mockForServer(name, server);
        return new this();
      }
      deleteCredentials(name: string) {
        return mockDeleteCredentials(name);
      }
    },
  };
});

describe('mcp remove command', () => {
  describe('unit tests with mocks', () => {
    let parser: ReturnType<typeof createRemoveCommand>;
    let debugLogSpy: MockInstance;
    let debugErrorSpy: MockInstance;

    // 【補足】モックをリセットし、stdout/stderr への出力をスパイで捕捉してメッセージを検証できるようにする。
    beforeEach(() => {
      vi.resetAllMocks();
      debugLogSpy = vi
        .spyOn(process.stdout, 'write')
        .mockImplementation(() => true);
      debugErrorSpy = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(() => true);
      parser = createRemoveCommand();
    });

    afterEach(() => {
      debugLogSpy.mockRestore();
      debugErrorSpy.mockRestore();
    });

    // 【補足】user スコープにだけ存在するサーバーは、--scope 無しでもそこから削除されること。
    it('should remove from the single scope a server is defined in when no --scope given', async () => {
      mockFindMcpServerScopes.mockReturnValue(['user']);
      mockGetMcpServersByScope.mockImplementation((scope: string) => {
        if (scope === 'user') {
          return { 'test-server': { command: 'echo "hello"' } };
        }
        return {};
      });

      await parser.parseAsync(['test-server'], { from: 'user' });

      expect(mockRemoveMcpServer).toHaveBeenCalledWith(
        'test-server',
        'user',
        expect.any(String),
        expect.objectContaining({ merged: {} }),
        undefined,
      );
      expect(debugLogSpy).toHaveBeenCalledWith(
        'Removed MCP server "test-server" from user config.\n',
      );
    });

    // 【補足】user と local の両方にあるときは、誤って別のスコープを消さないようエラーで止めること。
    it('should error when the server exists in multiple scopes and no --scope is given', async () => {
      mockFindMcpServerScopes.mockReturnValue(['user', 'local']);

      const mockProcessExit = vi
        .spyOn(process, 'exit')
        .mockImplementation((() => {
          throw new Error('process.exit called');
        }) as (code?: number | string | null) => never);

      await expect(
        parser.parseAsync(['test-server'], { from: 'user' }),
      ).rejects.toThrow('process.exit called');

      expect(mockRemoveMcpServer).not.toHaveBeenCalled();
      expect(mockProcessExit).toHaveBeenCalledWith(1);
      expect(debugErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining('exists in multiple scopes'),
      );
    });

    // 【補足】--scope user を指定すれば、そのスコープから削除されること。
    it('should remove from specific scope when --scope is used', async () => {
      mockGetMcpServersByScope.mockReturnValue({
        'test-server': { command: 'echo "hello"' },
      });
      await parser.parseAsync(['--scope', 'user', 'test-server'], {
        from: 'user',
      });

      expect(mockRemoveMcpServer).toHaveBeenCalledWith(
        'test-server',
        'user',
        expect.any(String),
        expect.objectContaining({ merged: {} }),
        undefined,
      );
    });

    // 【補足】指定スコープに無い場合は「そのスコープに見つからない」という具体的なエラーで終了すること。
    it('should error when --scope is given but server not found in that scope', async () => {
      mockGetMcpServersByScope.mockReturnValue({});
      const mockProcessExit = vi
        .spyOn(process, 'exit')
        .mockImplementation((() => {
          throw new Error('process.exit called');
        }) as (code?: number | string | null) => never);

      await expect(
        parser.parseAsync(['--scope', 'user', 'non-existent-server'], {
          from: 'user',
        }),
      ).rejects.toThrow('process.exit called');

      expect(mockRemoveMcpServer).not.toHaveBeenCalled();
      expect(mockProcessExit).toHaveBeenCalledWith(1);
      expect(debugErrorSpy).toHaveBeenCalledWith(
        'Error: No MCP server found with name "non-existent-server" in user config.\n',
      );
    });

    // 【補足】どのスコープにも無い場合のエラーメッセージを確認する。
    it('should error when the server is not found at all and no --scope given', async () => {
      mockFindMcpServerScopes.mockReturnValue([]);

      const mockProcessExit = vi
        .spyOn(process, 'exit')
        .mockImplementation((() => {
          throw new Error('process.exit called');
        }) as (code?: number | string | null) => never);

      await expect(
        parser.parseAsync(['non-existent-server'], { from: 'user' }),
      ).rejects.toThrow('process.exit called');

      expect(mockRemoveMcpServer).not.toHaveBeenCalled();
      expect(mockProcessExit).toHaveBeenCalledWith(1);
      expect(debugErrorSpy).toHaveBeenCalledWith(
        'Error: No MCP server found with name "non-existent-server".\n',
      );
    });

    // 【補足】HTTP サーバー削除時に OAuth トークンを削除すること。残すと、後で同名サーバーを
    // 別の接続先で登録したときに古い認証情報が使われるなどの問題が起きうる。
    it('should clean up OAuth token storage when removing an http server', async () => {
      const config = { type: 'http', url: 'https://example.com/mcp' };
      mockRemoveMcpServer.mockReturnValue([config]);
      mockFindMcpServerScopes.mockReturnValue(['user']);
      mockGetMcpServersByScope.mockImplementation((scope: string) => {
        if (scope === 'user') {
          return {
            'http-server': {
              type: 'http',
              url: 'https://example.com/mcp',
            },
          };
        }
        return {};
      });

      await parser.parseAsync(['http-server'], { from: 'user' });

      expect(mockRemoveMcpServer).toHaveBeenCalled();
      expect(mockDeleteCredentials).toHaveBeenCalledWith('http-server');
    });

    // 【補足】project スコープは .mcp.json と旧形式の設定の両方から削除されうるため、
    // 削除された設定ごとに（接続先が違えば別の資格情報として）トークンを削除すること。
    it('cleans up the credentials of every config it removed', async () => {
      const mcpJson = { type: 'http', url: 'https://a.example.com/mcp' };
      const legacy = { type: 'http', url: 'https://b.example.com/mcp' };
      mockRemoveMcpServer.mockReturnValue([mcpJson, legacy]);
      mockFindMcpServerScopes.mockReturnValue(['project']);
      mockGetMcpServersByScope.mockImplementation((scope: string) =>
        scope === 'project' ? { 'http-server': mcpJson } : {},
      );

      await parser.parseAsync(['http-server'], { from: 'user' });

      expect(mockForServer).toHaveBeenCalledWith('http-server', mcpJson);
      expect(mockForServer).toHaveBeenCalledWith('http-server', legacy);
      expect(mockDeleteCredentials).toHaveBeenCalledTimes(2);
    });

    // 【補足】URL に ${MCP_REMOVE_TENANT} のような環境変数参照が含まれていても、展開せず
    // 「書かれたままの設定」を forServer に渡すこと。トークン保存時と同じキーで探さないと
    // 削除対象が見つからないため【推測】。
    it('hands the entry to the identity as written', async () => {
      const config = {
        type: 'http',
        url: 'https://${MCP_REMOVE_TENANT}.example.com/mcp',
      };
      mockRemoveMcpServer.mockReturnValue([config]);
      mockFindMcpServerScopes.mockReturnValue(['user']);
      mockGetMcpServersByScope.mockImplementation((scope: string) =>
        scope === 'user' ? { 'http-server': config } : {},
      );

      await parser.parseAsync(['http-server'], { from: 'user' });

      expect(mockForServer).toHaveBeenCalledWith('http-server', config);
      expect(mockDeleteCredentials).toHaveBeenCalledWith('http-server');
    });

    // 【補足】stdio サーバーには OAuth トークンが無いので、削除処理を呼ばないこと。
    it('should NOT clean up OAuth token storage when removing a stdio server', async () => {
      mockFindMcpServerScopes.mockReturnValue(['user']);
      mockGetMcpServersByScope.mockImplementation((scope: string) => {
        if (scope === 'user') {
          return { 'stdio-server': { command: 'echo' } };
        }
        return {};
      });

      await parser.parseAsync(['stdio-server'], { from: 'user' });

      expect(mockRemoveMcpServer).toHaveBeenCalled();
      expect(mockDeleteCredentials).not.toHaveBeenCalled();
    });
  });
});
