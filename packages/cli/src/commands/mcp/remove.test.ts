/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { vi, describe, it, expect, beforeEach } from 'vitest';
import yargs from 'yargs';
import { loadSettings, SettingScope } from '../../config/settings.js';
import { removeCommand } from './remove.js';

// 【補足】このファイルの役割: `qwen mcp remove <name>`（packages/cli/src/commands/mcp/remove.ts の removeCommand）の
// ユニットテスト。設定から MCP サーバー定義を削除し（setValue で mcpServers を書き戻す）、
// あわせてそのサーバー用に保存された OAuth トークン（MCPOAuthTokenStorage.deleteCredentials）を後始末することを検証する。
// loadSettings と MCPOAuthTokenStorage をモックし、実際の設定ファイルやトークン保存先には触れない。

const mockWriteStdoutLine = vi.hoisted(() => vi.fn());
const mockWriteStderrLine = vi.hoisted(() => vi.fn());
const mockDeleteCredentials = vi.hoisted(() => vi.fn());

vi.mock('../../utils/stdioHelpers.js', () => ({
  writeStdoutLine: mockWriteStdoutLine,
  writeStderrLine: mockWriteStderrLine,
  clearScreen: vi.fn(),
}));

vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  return {
    ...actual,
    readFile: vi.fn(),
    writeFile: vi.fn(),
  };
});

vi.mock('../../config/settings.js', async () => {
  const actual = await vi.importActual('../../config/settings.js');
  return {
    ...actual,
    loadSettings: vi.fn(),
  };
});

// 【補足】core は本物を取り込みつつ、MCPOAuthTokenStorage だけを差し替える部分モック。
// `new MCPOAuthTokenStorage()` の結果が deleteCredentials を持つオブジェクトになる。
vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>();
  return {
    ...actual,
    MCPOAuthTokenStorage: vi.fn(() => ({
      deleteCredentials: mockDeleteCredentials,
    })),
  };
});

const mockedLoadSettings = loadSettings as vi.Mock;

describe('mcp remove command', () => {
  let parser: yargs.Argv;
  let mockSetValue: vi.Mock;
  let mockSettings: Record<string, unknown>;

  // 【補足】ユーザースコープに 'test-server' が 1 件だけ登録された状態を毎回用意する。
  beforeEach(() => {
    vi.resetAllMocks();
    const yargsInstance = yargs([]).command(removeCommand);
    parser = yargsInstance;
    mockSetValue = vi.fn();
    mockSettings = {
      mcpServers: {
        'test-server': {
          command: 'echo "hello"',
        },
      },
    };
    mockedLoadSettings.mockReturnValue({
      forScope: () => ({ settings: mockSettings }),
      setValue: mockSetValue,
    });
    mockWriteStdoutLine.mockClear();
    mockDeleteCredentials.mockClear();
  });

  it('should remove a server from user settings by default', async () => {
    await parser.parseAsync('remove test-server');

    expect(mockSetValue).toHaveBeenCalledWith(
      SettingScope.User,
      'mcpServers',
      {},
    );
  });

  // 【補足】サーバー削除時に、保存済みの OAuth 認証情報も消す（古いトークンが残らないようにする）こと。
  it('should clean up OAuth tokens when removing a server', async () => {
    await parser.parseAsync('remove test-server');

    expect(mockDeleteCredentials).toHaveBeenCalledWith('test-server');
  });

  // 【補足】トークン削除は付随処理なので、失敗しても本来の削除処理は完了させる（ベストエフォート）。
  it('should not fail if OAuth token cleanup fails', async () => {
    mockDeleteCredentials.mockRejectedValue(new Error('cleanup failed'));

    await parser.parseAsync('remove test-server');

    // Server should still be removed from settings despite token cleanup failure
    // トークンの後始末に失敗しても、設定からサーバーを削除する。
    expect(mockSetValue).toHaveBeenCalledWith(
      SettingScope.User,
      'mcpServers',
      {},
    );
  });

  // 【補足】存在しないサーバー名なら設定も書き換えず、トークン削除も行わず、案内だけを出す。
  it('should not clean up OAuth tokens if server not found', async () => {
    await parser.parseAsync('remove non-existent-server');

    expect(mockSetValue).not.toHaveBeenCalled();
    expect(mockDeleteCredentials).not.toHaveBeenCalled();
    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      'Server "non-existent-server" not found in user settings.',
    );
  });
});
