/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { aboutCommand } from './aboutCommand.js';
import { type CommandContext } from './types.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';
import { MessageType } from '../types.js';
import * as systemInfoUtils from '../systemInfo.js';
import * as sessionPathsUtils from '../../utils/sessionPaths.js';
import { setLanguageAsync } from '../../i18n/index.js';
// 【補足】このファイルの役割: `/status`（別名 /about）スラッシュコマンド（aboutCommand.ts）のテスト。
// /status は CLI バージョン・OS・Node/npm・サンドボックス・モデル・認証方式・IDE・セッション ID などの
// 環境情報を表示するコマンド。対話モードでは履歴に ABOUT 型の項目（専用 UI で表示）を追加し、
// 非対話モード（-p 実行や ACP）ではテキストのメッセージとして返す。サブコマンド `/status paths` は
// セッションファイルの保存場所を表示する。
// 環境情報の収集（ui/systemInfo.ts）とパス情報（utils/sessionPaths.ts）はモックにして固定値で検証する。

// 【補足】引数なしの vi.mock() は自動モック: モジュールの全エクスポート関数が中身のない vi.fn() になる。
// 各テストで vi.mocked(...).mockResolvedValue() により戻り値を指定する。
vi.mock('../systemInfo.js');
vi.mock('../../utils/sessionPaths.js');

describe('aboutCommand', () => {
  let mockContext: CommandContext;
  const originalEnv = { ...process.env };
  // 【補足】テスト中に環境変数を変更しても afterEach で元に戻せるよう、開始時点の値をコピーしておく。

  // 【補足】各テストの前に、モデル名・IDE モード・セッション ID を返す Config と、
  // 認証方式を持つ設定（settings）でコンテキストを作り、環境情報・パス情報のモックに既定値を入れる。
  beforeEach(() => {
    mockContext = createMockCommandContext({
      services: {
        config: {
          getModel: vi.fn().mockReturnValue('test-model'),
          getIdeMode: vi.fn().mockReturnValue(true),
          getSessionId: vi.fn().mockReturnValue('test-session-id'),
        },
        settings: {
          merged: {
            security: {
              auth: {
                selectedType: 'test-auth',
              },
            },
          },
        },
      },
      ui: {
        addItem: vi.fn(),
      },
    } as unknown as CommandContext);

    vi.mocked(systemInfoUtils.getExtendedSystemInfo).mockResolvedValue({
      cliVersion: 'test-version',
      osPlatform: 'test-os',
      osArch: 'x64',
      osRelease: '22.0.0',
      nodeVersion: 'v20.0.0',
      npmVersion: '10.0.0',
      sandboxEnv: 'no sandbox',
      modelVersion: 'test-model',
      selectedAuthType: 'test-auth',
      ideClient: 'test-ide',
      sessionId: 'test-session-id',
      memoryUsage: '100 MB',
      baseUrl: undefined,
    });
    vi.mocked(sessionPathsUtils.collectSessionPathInfo).mockResolvedValue({
      sections: [],
    });
    vi.mocked(sessionPathsUtils.formatSessionPathInfo).mockReturnValue(
      'Session files:\n  Session ID: test-session-id',
    );
  });

  // 【補足】テスト後に、言語設定を英語に戻し（言語切り替えテストの影響を消す）、環境変数とモックを元に戻す。
  afterEach(async () => {
    await setLanguageAsync('en');
    vi.unstubAllEnvs();
    process.env = originalEnv;
    vi.clearAllMocks();
  });

  // 【補足】コマンド名は 'status'、別名が 'about'。応答ストリーミング中でも実行できること（サブコマンドも同様）。
  it('should have the correct name and description', () => {
    expect(aboutCommand.name).toBe('status');
    expect(aboutCommand.altNames).toEqual(['about']);
    expect(aboutCommand.description).toBe('show version info');
    expect(aboutCommand.canRunDuringStreaming).toBe(true);
    expect(aboutCommand.subCommands?.[0]?.canRunDuringStreaming).toBe(true);
  });

  // 【補足】対話モードでは、getExtendedSystemInfo() で集めた情報を ABOUT 型の履歴項目として表示すること。
  it('should call addItem with all version info', async () => {
    if (!aboutCommand.action) {
      throw new Error('The about command must have an action.');
    }

    await aboutCommand.action(mockContext, '');

    expect(systemInfoUtils.getExtendedSystemInfo).toHaveBeenCalledWith(
      mockContext,
    );
    expect(mockContext.ui.addItem).toHaveBeenCalledWith(
      expect.objectContaining({
        type: MessageType.ABOUT,
        systemInfo: expect.objectContaining({
          cliVersion: 'test-version',
          osPlatform: 'test-os',
          osArch: 'x64',
          osRelease: '22.0.0',
          nodeVersion: 'v20.0.0',
          npmVersion: '10.0.0',
          sandboxEnv: 'no sandbox',
          modelVersion: 'test-model',
          selectedAuthType: 'test-auth',
          ideClient: 'test-ide',
          sessionId: 'test-session-id',
          memoryUsage: '100 MB',
          baseUrl: undefined,
        }),
      }),
      expect.any(Number),
    );
  });

  // 【補足】以下のテストは、getExtendedSystemInfo() の戻り値を変えたときに、その値がそのまま
  // 表示項目に渡ることを確認する（サンドボックス名、sandbox-exec のプロファイル、IDE 未検出、
  // npm 取得失敗、Config 不在時の unknown など）。
  it('should show the correct sandbox environment variable', async () => {
    vi.mocked(systemInfoUtils.getExtendedSystemInfo).mockResolvedValue({
      cliVersion: 'test-version',
      osPlatform: 'test-os',
      osArch: 'x64',
      osRelease: '22.0.0',
      nodeVersion: 'v20.0.0',
      npmVersion: '10.0.0',
      sandboxEnv: 'gemini-sandbox',
      modelVersion: 'test-model',
      selectedAuthType: 'test-auth',
      ideClient: 'test-ide',
      sessionId: 'test-session-id',
      memoryUsage: '100 MB',
      baseUrl: undefined,
    });

    if (!aboutCommand.action) {
      throw new Error('The about command must have an action.');
    }

    await aboutCommand.action(mockContext, '');

    expect(mockContext.ui.addItem).toHaveBeenCalledWith(
      expect.objectContaining({
        type: MessageType.ABOUT,
        systemInfo: expect.objectContaining({
          sandboxEnv: 'gemini-sandbox',
        }),
      }),
      expect.any(Number),
    );
  });

  it('should show sandbox-exec profile when applicable', async () => {
    vi.mocked(systemInfoUtils.getExtendedSystemInfo).mockResolvedValue({
      cliVersion: 'test-version',
      osPlatform: 'test-os',
      osArch: 'x64',
      osRelease: '22.0.0',
      nodeVersion: 'v20.0.0',
      npmVersion: '10.0.0',
      sandboxEnv: 'sandbox-exec (test-profile)',
      modelVersion: 'test-model',
      selectedAuthType: 'test-auth',
      ideClient: 'test-ide',
      sessionId: 'test-session-id',
      memoryUsage: '100 MB',
      baseUrl: undefined,
    });

    if (!aboutCommand.action) {
      throw new Error('The about command must have an action.');
    }

    await aboutCommand.action(mockContext, '');

    expect(mockContext.ui.addItem).toHaveBeenCalledWith(
      expect.objectContaining({
        systemInfo: expect.objectContaining({
          sandboxEnv: 'sandbox-exec (test-profile)',
        }),
      }),
      expect.any(Number),
    );
  });

  it('should not show ide client when it is not detected', async () => {
    vi.mocked(systemInfoUtils.getExtendedSystemInfo).mockResolvedValue({
      cliVersion: 'test-version',
      osPlatform: 'test-os',
      osArch: 'x64',
      osRelease: '22.0.0',
      nodeVersion: 'v20.0.0',
      npmVersion: '10.0.0',
      sandboxEnv: 'no sandbox',
      modelVersion: 'test-model',
      selectedAuthType: 'test-auth',
      ideClient: '',
      sessionId: 'test-session-id',
      memoryUsage: '100 MB',
      baseUrl: undefined,
    });

    if (!aboutCommand.action) {
      throw new Error('The about command must have an action.');
    }

    await aboutCommand.action(mockContext, '');

    expect(mockContext.ui.addItem).toHaveBeenCalledWith(
      expect.objectContaining({
        type: MessageType.ABOUT,
        systemInfo: expect.objectContaining({
          cliVersion: 'test-version',
          osPlatform: 'test-os',
          osArch: 'x64',
          osRelease: '22.0.0',
          nodeVersion: 'v20.0.0',
          npmVersion: '10.0.0',
          sandboxEnv: 'no sandbox',
          modelVersion: 'test-model',
          selectedAuthType: 'test-auth',
          ideClient: '',
          sessionId: 'test-session-id',
          memoryUsage: '100 MB',
          baseUrl: undefined,
        }),
      }),
      expect.any(Number),
    );
  });

  it('should show unknown npmVersion when npm command fails', async () => {
    vi.mocked(systemInfoUtils.getExtendedSystemInfo).mockResolvedValue({
      cliVersion: 'test-version',
      osPlatform: 'test-os',
      osArch: 'x64',
      osRelease: '22.0.0',
      nodeVersion: 'v20.0.0',
      npmVersion: 'unknown',
      sandboxEnv: 'no sandbox',
      modelVersion: 'test-model',
      selectedAuthType: 'test-auth',
      ideClient: 'test-ide',
      sessionId: 'test-session-id',
      memoryUsage: '100 MB',
      baseUrl: undefined,
    });

    if (!aboutCommand.action) {
      throw new Error('The about command must have an action.');
    }

    await aboutCommand.action(mockContext, '');

    expect(mockContext.ui.addItem).toHaveBeenCalledWith(
      expect.objectContaining({
        systemInfo: expect.objectContaining({
          npmVersion: 'unknown',
        }),
      }),
      expect.any(Number),
    );
  });

  it('should show unknown sessionId when config is not available', async () => {
    vi.mocked(systemInfoUtils.getExtendedSystemInfo).mockResolvedValue({
      cliVersion: 'test-version',
      osPlatform: 'test-os',
      osArch: 'x64',
      osRelease: '22.0.0',
      nodeVersion: 'v20.0.0',
      npmVersion: '10.0.0',
      sandboxEnv: 'no sandbox',
      modelVersion: 'Unknown',
      selectedAuthType: 'test-auth',
      ideClient: '',
      sessionId: 'unknown',
      memoryUsage: '100 MB',
      baseUrl: undefined,
    });

    if (!aboutCommand.action) {
      throw new Error('The about command must have an action.');
    }

    await aboutCommand.action(mockContext, '');

    expect(mockContext.ui.addItem).toHaveBeenCalledWith(
      expect.objectContaining({
        systemInfo: expect.objectContaining({
          sessionId: 'unknown',
        }),
      }),
      expect.any(Number),
    );
  });

  // 【補足】`/status paths` サブコマンドは、セッションファイルのパス一覧をメッセージとして返し、
  // 履歴への ABOUT 項目追加（addItem）はしないこと。
  it('paths subcommand should return current session file paths', async () => {
    const pathsSubCommand = aboutCommand.subCommands?.find(
      (sc) => sc.name === 'paths',
    );
    if (!pathsSubCommand?.action) {
      throw new Error('The paths subcommand must have an action.');
    }

    const result = (await pathsSubCommand.action(mockContext, '')) as {
      type: string;
      messageType: string;
      content: string;
    };

    expect(sessionPathsUtils.collectSessionPathInfo).toHaveBeenCalledWith(
      mockContext,
    );
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'Session files:\n  Session ID: test-session-id',
    });
    expect(mockContext.ui.addItem).not.toHaveBeenCalled();
  });

  // 【補足】非対話モード（non_interactive / acp）の検証。UI 部品で表示できないので、
  // 環境情報を整形したテキストを message アクションで返す。
  describe('non-interactive mode', () => {
    // 【補足】英語・中国語の両方の言語設定、ACP・非対話の両モードで、Qwen サブスクリプション認証が
    // 「Auth: Qwen Subscription」と表示されることを確認する（4 通りの組み合わせを it.each で網羅）。
    // 認証方式の表示名が翻訳対象から外れていること（言語に関係なく同じ表記）の確認でもある。
    it.each([
      ['en', 'acp'],
      ['zh', 'acp'],
      ['en', 'non_interactive'],
      ['zh', 'non_interactive'],
    ] as const)(
      'shows Qwen Subscription in %s for %s status output',
      async (language, executionMode) => {
        await setLanguageAsync(language);
        const info = await systemInfoUtils.getExtendedSystemInfo(mockContext);
        vi.mocked(systemInfoUtils.getExtendedSystemInfo).mockResolvedValue({
          ...info,
          selectedAuthType: 'qwen-subscription',
        });

        const result = await aboutCommand.action!(
          { ...mockContext, executionMode },
          '',
        );

        expect(result).toMatchObject({
          type: 'message',
          content: expect.stringContaining('\nAuth: Qwen Subscription\n'),
        });
        expect(mockContext.ui.addItem).not.toHaveBeenCalled();
      },
    );

    // 【補足】非対話モードでは addItem を呼ばず、バージョンやモデル名を含むテキストを返すこと。
    it('should return text summary without calling addItem', async () => {
      if (!aboutCommand.action) {
        throw new Error('The about command must have an action.');
      }

      const nonInteractiveContext = createMockCommandContext({
        executionMode: 'non_interactive',
      } as unknown as Partial<CommandContext>);
      // Attach a spy to the non-interactive context's ui
      // 非対話モード用コンテキストの ui にスパイ（呼び出しを記録する関数）を付ける。
      nonInteractiveContext.ui.addItem = vi.fn();

      const result = await aboutCommand.action(nonInteractiveContext, '');

      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining('test-version'),
      });
      expect(result).toEqual(
        expect.objectContaining({
          content: expect.stringContaining('test-model'),
        }),
      );
      expect(nonInteractiveContext.ui.addItem).not.toHaveBeenCalled();
    });

    // 【補足】git コミットや IDE の情報があればテキストに含めること。
    it('should include git commit and IDE when available', async () => {
      if (!aboutCommand.action) throw new Error('No action');

      vi.mocked(systemInfoUtils.getExtendedSystemInfo).mockResolvedValue({
        cliVersion: 'test-version',
        osPlatform: 'test-os',
        osArch: 'x64',
        osRelease: '22.0.0',
        nodeVersion: 'v20.0.0',
        npmVersion: '10.0.0',
        sandboxEnv: 'no sandbox',
        modelVersion: 'test-model',
        selectedAuthType: 'test-auth',
        ideClient: 'vscode',
        sessionId: 'sess-1',
        memoryUsage: '100 MB',
        baseUrl: undefined,
        gitCommit: 'abc1234',
      });

      const nonInteractiveContext = createMockCommandContext({
        executionMode: 'non_interactive',
      } as unknown as Partial<CommandContext>);

      const result = (await aboutCommand.action(nonInteractiveContext, '')) as {
        type: string;
        content: string;
      };

      expect(result.content).toContain('abc1234');
      expect(result.content).toContain('vscode');
    });

    // 【補足】非対話モードの `/status paths` もテキストを返し、addItem は呼ばないこと。
    it('paths subcommand should return text without calling addItem', async () => {
      const pathsSubCommand = aboutCommand.subCommands?.find(
        (sc) => sc.name === 'paths',
      );
      if (!pathsSubCommand?.action) {
        throw new Error('The paths subcommand must have an action.');
      }

      const nonInteractiveContext = createMockCommandContext({
        executionMode: 'non_interactive',
      } as unknown as Partial<CommandContext>);
      nonInteractiveContext.ui.addItem = vi.fn();

      const result = await pathsSubCommand.action(nonInteractiveContext, '');

      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: 'Session files:\n  Session ID: test-session-id',
      });
      expect(nonInteractiveContext.ui.addItem).not.toHaveBeenCalled();
    });

    // 【補足】LSP（Language Server Protocol、コード解析用のサーバー）の状態があれば表示すること。
    it('should include LSP status when available', async () => {
      if (!aboutCommand.action) throw new Error('No action');

      vi.mocked(systemInfoUtils.getExtendedSystemInfo).mockResolvedValue({
        cliVersion: 'test-version',
        osPlatform: 'test-os',
        osArch: 'x64',
        osRelease: '22.0.0',
        nodeVersion: 'v20.0.0',
        npmVersion: '10.0.0',
        sandboxEnv: 'no sandbox',
        modelVersion: 'test-model',
        selectedAuthType: 'test-auth',
        ideClient: '',
        sessionId: 'sess-1',
        memoryUsage: '100 MB',
        baseUrl: undefined,
        lspStatus: 'enabled, 1/1 ready',
      });

      const nonInteractiveContext = createMockCommandContext({
        executionMode: 'non_interactive',
      } as unknown as Partial<CommandContext>);

      const result = (await aboutCommand.action(nonInteractiveContext, '')) as {
        type: string;
        content: string;
      };

      expect(result.content).toContain('LSP: enabled, 1/1 ready');
    });

    // 【補足】エージェントループ（どの実装でエージェントが動いているか）の情報があれば表示し、
    // 無ければその行自体を出さないこと。
    it('should include the agent loop when available', async () => {
      if (!aboutCommand.action) throw new Error('No action');

      vi.mocked(systemInfoUtils.getExtendedSystemInfo).mockResolvedValue({
        cliVersion: 'test-version',
        osPlatform: 'test-os',
        osArch: 'x64',
        osRelease: '22.0.0',
        nodeVersion: 'v20.0.0',
        npmVersion: '10.0.0',
        sandboxEnv: 'no sandbox',
        modelVersion: 'test-model',
        selectedAuthType: 'test-auth',
        ideClient: '',
        sessionId: 'sess-1',
        memoryUsage: '100 MB',
        baseUrl: undefined,
        agentLoop: 'headless: legacy',
      });

      const nonInteractiveContext = createMockCommandContext({
        executionMode: 'non_interactive',
      } as unknown as Partial<CommandContext>);

      const result = (await aboutCommand.action(nonInteractiveContext, '')) as {
        type: string;
        content: string;
      };

      expect(result.content).toContain('Agent Loop: headless: legacy');
    });

    it('should omit the agent loop line when absent', async () => {
      if (!aboutCommand.action) throw new Error('No action');

      const nonInteractiveContext = createMockCommandContext({
        executionMode: 'non_interactive',
      } as unknown as Partial<CommandContext>);

      const result = (await aboutCommand.action(nonInteractiveContext, '')) as {
        type: string;
        content: string;
      };

      expect(result.content).not.toContain('Agent Loop:');
    });
  });
});
