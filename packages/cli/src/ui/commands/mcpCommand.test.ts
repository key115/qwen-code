/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /mcp コマンド（mcpCommand.ts）の単体テスト。
// MCP（Model Context Protocol）は外部のツールサーバーをエージェントに接続する仕組みで、/mcp はその管理ダイアログを開く。
// 検証内容: どんな引数・設定状態でもダイアログ（dialog: 'mcp'）を開くこと、および旧来の auth / noauth 引数には
// 「OAuth 認証は /mcp ダイアログ内で行うようになった」という警告を返すこと。
import { vi, describe, it, expect, beforeEach } from 'vitest';
import { mcpCommand } from './mcpCommand.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';
import {
  MCPServerStatus,
  MCPDiscoveryState,
  getMCPServerStatus,
  getMCPDiscoveryState,
} from '@qwen-code/qwen-code-core';

// 【補足】core のうち MCP サーバーの状態取得関数と OAuth 関連クラスだけをモックに差し替える。
// OAuth のモックは、auth サブコマンドが廃止される前のテスト用に残っているもの【推測】。
vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>();
  const mockAuthenticate = vi.fn();
  return {
    ...actual,
    getMCPServerStatus: vi.fn(),
    getMCPDiscoveryState: vi.fn(),
    MCPOAuthProvider: vi.fn(() => ({
      authenticate: mockAuthenticate,
    })),
    MCPOAuthTokenStorage: vi.fn(() => ({
      getToken: vi.fn(),
      isTokenExpired: vi.fn(),
    })),
  };
});

describe('mcpCommand', () => {
  let mockContext: ReturnType<typeof createMockCommandContext>;
  let mockConfig: {
    getToolRegistry: ReturnType<typeof vi.fn>;
    getMcpServers: ReturnType<typeof vi.fn>;
    getBlockedMcpServers: ReturnType<typeof vi.fn>;
    getPromptRegistry: ReturnType<typeof vi.fn>;
    getLlmClient: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    vi.clearAllMocks();

    // Set up default mock environment
    // 既定のモック環境を用意する（スタブした環境変数を元に戻す）
    vi.unstubAllEnvs();

    // Default mock implementations - these are kept for auth subcommand tests
    // 既定のモック実装 — auth サブコマンドのテスト用に残しているもの（全サーバー接続済み・探索完了）
    vi.mocked(getMCPServerStatus).mockReturnValue(MCPServerStatus.CONNECTED);
    vi.mocked(getMCPDiscoveryState).mockReturnValue(
      MCPDiscoveryState.COMPLETED,
    );

    // Create mock config with all necessary methods
    // 必要なメソッドをすべて備えた Config のモックを作る
    mockConfig = {
      getToolRegistry: vi.fn().mockReturnValue({
        getAllTools: vi.fn().mockReturnValue([]),
      }),
      getMcpServers: vi.fn().mockReturnValue({}),
      getBlockedMcpServers: vi.fn().mockReturnValue([]),
      getPromptRegistry: vi.fn().mockResolvedValue({
        getAllPrompts: vi.fn().mockReturnValue([]),
        getPromptsByServer: vi.fn().mockReturnValue([]),
      }),
      getLlmClient: vi.fn(),
    };

    mockContext = createMockCommandContext({
      services: {
        config: mockConfig,
      },
    });
  });

  // 基本動作: 引数なし、Config やツールレジストリが無い場合でもダイアログを開くこと。
  describe('basic functionality', () => {
    it('should open MCP management dialog by default', async () => {
      const result = await mcpCommand.action!(mockContext, '');

      expect(result).toEqual({
        type: 'dialog',
        dialog: 'mcp',
      });
    });

    it('should open MCP management dialog even if config is not available', async () => {
      const contextWithoutConfig = createMockCommandContext({
        services: {
          config: null,
        },
      });

      const result = await mcpCommand.action!(contextWithoutConfig, '');

      expect(result).toEqual({
        type: 'dialog',
        dialog: 'mcp',
      });
    });

    it('should open MCP management dialog even if tool registry is not available', async () => {
      mockConfig.getToolRegistry = vi.fn().mockReturnValue(undefined);

      const result = await mcpCommand.action!(mockContext, '');

      expect(result).toEqual({
        type: 'dialog',
        dialog: 'mcp',
      });
    });
  });

  // MCP サーバーが設定されている状態でのグループ。
  describe('with configured MCP servers', () => {
    beforeEach(() => {
      const mockMcpServers = {
        server1: { command: 'cmd1' },
        server2: { command: 'cmd2' },
        server3: { command: 'cmd3' },
      };

      mockConfig.getMcpServers = vi.fn().mockReturnValue(mockMcpServers);
    });

    // 【補足】以前は desc / nodesc（ツール説明の表示切り替え）などの引数があったが、今はどれを渡してもダイアログを開く。
    it('should open MCP management dialog regardless of server configuration', async () => {
      const result = await mcpCommand.action!(mockContext, '');

      expect(result).toEqual({
        type: 'dialog',
        dialog: 'mcp',
      });
    });

    it('should open MCP management dialog with desc argument', async () => {
      const result = await mcpCommand.action!(mockContext, 'desc');

      expect(result).toEqual({
        type: 'dialog',
        dialog: 'mcp',
      });
    });

    it('should open MCP management dialog with nodesc argument', async () => {
      const result = await mcpCommand.action!(mockContext, 'nodesc');

      expect(result).toEqual({
        type: 'dialog',
        dialog: 'mcp',
      });
    });

    // 【補足】旧形式の auth / noauth 引数には、ダイアログ内の Auth 操作を使うよう案内する警告を返すこと。
    // サーバー名が指定されていれば、その名前を案内文に含める。
    it('should warn when using the legacy auth argument with a server name', async () => {
      const result = await mcpCommand.action!(mockContext, 'auth server1');

      expect(result).toEqual({
        type: 'message',
        messageType: 'warning',
        content:
          "MCP OAuth is now managed in the /mcp dialog. Open /mcp, select 'server1', then use the Auth actions there.",
      });
    });

    it('should warn when using the legacy auth argument without a server name', async () => {
      const result = await mcpCommand.action!(mockContext, 'auth');

      expect(result).toEqual({
        type: 'message',
        messageType: 'warning',
        content:
          'MCP OAuth is now managed in the /mcp dialog. Open /mcp, select a server, then use the Auth actions there.',
      });
    });

    it('should warn when using the legacy noauth argument with a server name', async () => {
      const result = await mcpCommand.action!(mockContext, 'noauth server1');

      expect(result).toEqual({
        type: 'message',
        messageType: 'warning',
        content:
          "MCP OAuth is now managed in the /mcp dialog. Open /mcp, select 'server1', then use the Auth actions there.",
      });
    });

    it('should warn when using the legacy noauth argument without a server name', async () => {
      const result = await mcpCommand.action!(mockContext, 'noauth');

      expect(result).toEqual({
        type: 'message',
        messageType: 'warning',
        content:
          'MCP OAuth is now managed in the /mcp dialog. Open /mcp, select a server, then use the Auth actions there.',
      });
    });
  });
});
