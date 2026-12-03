/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';
import { setLanguageAsync } from '../../i18n/index.js';
import { MessageType } from '../types.js';
import { extensionsCommand } from './extensionsCommand.js';
import { type CommandContext } from './types.js';
import {
  describe,
  it,
  expect,
  vi,
  afterEach,
  beforeEach,
  type MockedFunction,
} from 'vitest';

import {
  ExtensionManager,
  parseInstallSource,
} from '@qwen-code/qwen-code-core';

// 【補足】このファイルの役割: スラッシュコマンド `/extensions`（extensionsCommand.ts）の単体テスト。
// サブコマンド explore（拡張機能ギャラリーをブラウザで開く）/ manage（管理ダイアログ）/ list（一覧）/
// install（インストール）と、引数なしの既定動作を検証する。
// モック方針:
// - コアの openBrowserSecurely と parseInstallSource を vi.mock で差し替え（実ブラウザ起動・実際のソース解析をしない）。
// - config.getExtensions / getExtensionManager はテスト内で作るモック関数を返す。
// vi.hoisted() は、巻き上げ（hoist）られる vi.mock() の工場関数から参照できる値を作るために使う。
const mockOpenBrowserSecurely = vi.hoisted(() => vi.fn());

vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>();
  return {
    ...actual,
    openBrowserSecurely: mockOpenBrowserSecurely,
    parseInstallSource: vi.fn(),
  };
});

// 【補足】各テストで戻り値を差し替えるモック関数。getExtensions は「設定に登録済みの拡張機能一覧」、
// installExtension は ExtensionManager のインストール処理の代役。
const mockGetExtensions = vi.fn();
const mockGetLoadedExtensions = vi.fn();
const mockInstallExtension = vi.fn();

const createMockExtensionManager = () => ({
  installExtension: mockInstallExtension,
  getLoadedExtensions: mockGetLoadedExtensions,
});

describe('extensionsCommand', () => {
  let mockContext: CommandContext;
  let mockExtensionManager: ReturnType<typeof createMockExtensionManager>;

  // 【補足】vi.resetAllMocks() で全モックの呼び出し履歴と実装をリセットし、テスト間の干渉を防ぐ。
  // その後、ブラウザ起動は既定で成功、拡張機能は 0 件、という初期状態を作る。
  beforeEach(() => {
    vi.resetAllMocks();
    mockOpenBrowserSecurely.mockResolvedValue(undefined);
    mockExtensionManager = createMockExtensionManager();
    mockGetExtensions.mockReturnValue([]);
    mockGetLoadedExtensions.mockReturnValue([]);
    mockContext = createMockCommandContext({
      services: {
        config: {
          getExtensions: mockGetExtensions,
          getWorkingDir: () => '/test/dir',
          getExtensionManager: () =>
            mockExtensionManager as unknown as ExtensionManager,
        },
      },
      ui: {
        dispatchExtensionStateUpdate: vi.fn(),
      },
    });
  });

  // 【補足】explore サブコマンド: 引数で選んだギャラリー（Gemini / ClaudeCode など）の URL をブラウザで開く。
  // subCommands?.find(...)?.action はオプショナルチェーンで、見つからなければ undefined になる。
  // describe 直下で throw しているのは、action が無ければテスト定義の時点で失敗させるため（型の絞り込みも兼ねる）。
  describe('explore', () => {
    const exploreAction = extensionsCommand.subCommands?.find(
      (cmd) => cmd.name === 'explore',
    )?.action;

    if (!exploreAction) {
      throw new Error('Explore action not found');
    }

    // 【補足】実装は NODE_ENV === 'test' のときブラウザを開かず「開く予定」のメッセージだけ出す。
    // vitest は NODE_ENV=test を設定するため、vi.stubEnv で 'development' にして実際の起動経路を通している。
    it('should open the selected extensions gallery through the shared browser helper', async () => {
      vi.stubEnv('NODE_ENV', 'development');
      await exploreAction(mockContext, 'Gemini');

      expect(mockContext.ui.addItem).toHaveBeenCalledWith(
        {
          type: MessageType.INFO,
          text: 'Opening extensions page in your browser: https://geminicli.com/extensions/',
        },
        expect.any(Number),
      );
      expect(mockOpenBrowserSecurely).toHaveBeenCalledWith(
        'https://geminicli.com/extensions/',
      );
    });

    // 【補足】ブラウザ起動が失敗しても、ギャラリーの URL をエラーメッセージに含めて手動で開けるようにすることを確認する。
    it('should show the URL when browser launch fails', async () => {
      vi.stubEnv('NODE_ENV', 'development');
      mockOpenBrowserSecurely.mockRejectedValue(new Error('no browser'));

      await exploreAction(mockContext, 'ClaudeCode');

      expect(mockContext.ui.addItem).toHaveBeenCalledWith(
        {
          type: MessageType.ERROR,
          text: 'Failed to open browser. Check out the extensions gallery at https://claudemarketplaces.com/',
        },
        expect.any(Number),
      );
    });
  });

  // 【補足】引数なしの `/extensions` は、拡張機能の有無にかかわらず管理ダイアログ（extensions_manage）を開く。
  describe('default action (manage)', () => {
    it('should open extensions manager dialog when extensions exist', async () => {
      if (!extensionsCommand.action) throw new Error('Action not defined');
      mockGetExtensions.mockReturnValue([{ name: 'test-ext', isActive: true }]);
      const result = await extensionsCommand.action(mockContext, '');

      expect(result).toEqual({
        type: 'dialog',
        dialog: 'extensions_manage',
      });
    });

    it('should open extensions manager dialog when no extensions installed', async () => {
      if (!extensionsCommand.action) throw new Error('Action not defined');
      mockGetExtensions.mockReturnValue([]);
      const result = await extensionsCommand.action(mockContext, '');

      expect(result).toEqual({
        type: 'dialog',
        dialog: 'extensions_manage',
      });
    });
  });

  // 【補足】`/extensions manage` サブコマンドも既定動作と同じく管理ダイアログを返すことを確認する。
  describe('manage', () => {
    const manageAction = extensionsCommand.subCommands?.find(
      (cmd) => cmd.name === 'manage',
    )?.action;

    if (!manageAction) {
      throw new Error('Manage action not found');
    }

    it('should return dialog action for extensions manager', async () => {
      mockGetExtensions.mockReturnValue([{ name: 'test-ext', isActive: true }]);
      const result = await manageAction(mockContext, '');

      expect(result).toEqual({
        type: 'dialog',
        dialog: 'extensions_manage',
      });
    });

    it('should return dialog action even when no extensions installed', async () => {
      mockGetExtensions.mockReturnValue([]);
      const result = await manageAction(mockContext, '');

      expect(result).toEqual({
        type: 'dialog',
        dialog: 'extensions_manage',
      });
    });
  });

  // 【補足】list サブコマンドで、各拡張機能が持つ MCP サーバー・スキル・コマンドの件数表示が、
  // 言語ごとの複数形ルール（plural rules）に従うことを確認する。ロシア語は 1 / 2〜4 / 5〜20 / 21 で語形が変わるため、
  // 1, 2, 11, 21 という境界値で検証している。言語を切り替えるので afterEach で英語に戻す。
  describe('list subcommand capability counts', () => {
    afterEach(async () => {
      await setLanguageAsync('en');
    });

    it.each([
      ['en', 1, '1 MCP server, 1 skill, 1 command'],
      ['en', 2, '2 MCP servers, 2 skills, 2 commands'],
      ['ru', 1, '1 MCP-сервер, 1 навык, 1 команда'],
      ['ru', 2, '2 MCP-сервера, 2 навыка, 2 команды'],
      ['ru', 11, '11 MCP-серверов, 11 навыков, 11 команд'],
      ['ru', 21, '21 MCP-сервер, 21 навык, 21 команда'],
    ] as const)(
      'formats %s capability counts of %i',
      async (language, count, expected) => {
        await setLanguageAsync(language);
        // 【補足】件数 count の分だけ [名前, {}] のペアを作る。mcpServers はオブジェクト形式、
        // skills/commands は配列形式で渡し、どちらの形でも件数が数えられることを確かめる。
        const capabilities = Array.from({ length: count }, (_, i) => [
          `cap-${i}`,
          {},
        ]);
        mockGetExtensions.mockReturnValue([
          {
            name: 'test-extension',
            isActive: true,
            mcpServers: Object.fromEntries(capabilities),
            skills: capabilities,
            commands: capabilities,
          },
        ]);
        const list = extensionsCommand.subCommands!.find(
          (command) => command.name === 'list',
        )!;
        const result = await list.action!(mockContext, '');

        expect(result).toMatchObject({
          type: 'message',
          content: expect.stringContaining(`**test-extension** [${expected}]`),
        });
      },
    );
  });

  // 【補足】install サブコマンド: ソース（Git URL やローカルパス）を parseInstallSource() で解析し、
  // ExtensionManager.installExtension() でインストールする。成功時はコマンド一覧を再読み込み（reloadCommands）する。
  describe('install', () => {
    const installAction = extensionsCommand.subCommands?.find(
      (cmd) => cmd.name === 'install',
    )?.action;

    if (!installAction) {
      throw new Error('Install action not found');
    }

    // 【補足】vi.mock で差し替えた parseInstallSource を、モック関数の型（MockedFunction）として扱うための型キャスト。
    const mockParseInstallSource = parseInstallSource as MockedFunction<
      typeof parseInstallSource
    >;

    // Create a real ExtensionManager mock that passes instanceof check
    // 日本語: instanceof チェックを通過する「本物の型を持つ」ExtensionManager のモックを作る
    // 【補足】実装は `extensionManager instanceof ExtensionManager` を確認するため、単なるオブジェクトでは弾かれる。
    let realMockExtensionManager: ExtensionManager;

    beforeEach(() => {
      vi.resetAllMocks();
      // Create a mock that inherits from ExtensionManager prototype
      // 日本語: ExtensionManager のプロトタイプを継承したオブジェクトを作る
      // 【補足】Object.create(prototype) はコンストラクタを実行せずにそのクラスのインスタンス扱いのオブジェクトを作る。
      // 重い初期化を避けつつ instanceof を満たし、installExtension だけモックに差し替えている。
      realMockExtensionManager = Object.create(ExtensionManager.prototype);
      realMockExtensionManager.installExtension = mockInstallExtension;

      mockContext = createMockCommandContext({
        services: {
          config: {
            getExtensions: mockGetExtensions,
            getWorkingDir: () => '/test/dir',
            getExtensionManager: () => realMockExtensionManager,
          },
        },
        ui: {
          dispatchExtensionStateUpdate: vi.fn(),
        },
      });
    });

    // 【補足】ソース未指定なら使い方（Usage）のエラーを表示することを確認する。
    it('should show usage if no source is provided', async () => {
      await installAction(mockContext, '');
      expect(mockContext.ui.addItem).toHaveBeenCalledWith(
        {
          type: MessageType.ERROR,
          text: 'Usage: /extensions install <source>',
        },
        expect.any(Number),
      );
    });

    // 【補足】正常系: 「インストール中」→「インストール成功」のメッセージが出て、コマンドが再読み込みされることを確認する
    // （拡張機能が新しいスラッシュコマンドを追加している可能性があるため）。
    it('should install extension successfully', async () => {
      mockParseInstallSource.mockResolvedValue({
        type: 'git',
        source: 'https://github.com/test/extension',
      });
      mockInstallExtension.mockResolvedValue({
        name: 'test-extension',
        version: '1.0.0',
      });

      await installAction(mockContext, 'https://github.com/test/extension');

      expect(mockContext.ui.addItem).toHaveBeenCalledWith(
        {
          type: MessageType.INFO,
          text: 'Installing extension from "https://github.com/test/extension"...',
        },
        expect.any(Number),
      );
      expect(mockContext.ui.addItem).toHaveBeenCalledWith(
        {
          type: MessageType.INFO,
          text: 'Extension "test-extension" installed successfully.',
        },
        expect.any(Number),
      );
      expect(mockContext.ui.reloadCommands).toHaveBeenCalled();
    });

    // 【補足】インストール自体は確定（committed: true）したが再読み込みに失敗した、という特殊なエラーの扱い。
    // 失敗扱いにせず警告（WARNING）を表示し、コマンドの再読み込みも行うことを確認する。
    it('shows a warning and reloads commands after a committed install warning', async () => {
      mockParseInstallSource.mockResolvedValue({
        type: 'git',
        source: 'https://github.com/test/extension',
      });
      mockInstallExtension.mockRejectedValue(
        Object.assign(
          new Error('Extension committed but could not be reloaded.'),
          {
            code: 'extension_committed_with_warnings',
            committed: true,
            identity: { id: 'test-extension', name: 'test-extension' },
            warnings: [],
          },
        ),
      );

      await installAction(mockContext, 'https://github.com/test/extension');

      expect(mockContext.ui.addItem).toHaveBeenCalledWith(
        {
          type: MessageType.WARNING,
          text: 'Extension was installed but could not be reloaded: Extension committed but could not be reloaded.',
        },
        expect.any(Number),
      );
      expect(mockContext.ui.reloadCommands).toHaveBeenCalled();
    });

    // 【補足】セキュリティ: URL に含まれる認証情報（user:token@）が進捗メッセージで伏せ字（***REDACTED***）になることを確認する。
    // 画面やログにトークンが漏れないようにするため。
    it('should redact URL credentials in install progress messages', async () => {
      mockParseInstallSource.mockResolvedValue({
        type: 'git',
        source: 'https://user:token@example.com/test/extension',
      });
      mockInstallExtension.mockResolvedValue({
        name: 'test-extension',
        version: '1.0.0',
      });

      await installAction(
        mockContext,
        'https://user:token@example.com/test/extension',
      );

      expect(mockContext.ui.addItem).toHaveBeenCalledWith(
        {
          type: MessageType.INFO,
          text: 'Installing extension from "https://***REDACTED***@example.com/test/extension"...',
        },
        expect.any(Number),
      );
    });

    // 【補足】ソース解析で例外が出た場合、元のソースと原因を含むエラーメッセージを表示することを確認する。
    it('should handle install errors', async () => {
      mockParseInstallSource.mockRejectedValue(
        new Error('Install source not found.'),
      );

      await installAction(mockContext, '/invalid/path');

      expect(mockContext.ui.addItem).toHaveBeenCalledWith(
        {
          type: MessageType.ERROR,
          text: 'Failed to install extension from "/invalid/path": Install source not found.',
        },
        expect.any(Number),
      );
    });

    // 【補足】エラーメッセージ本文と原因（cause）の両方に含まれる URL 認証情報も伏せ字になることを確認する。
    it('should redact URL credentials in install error messages and causes', async () => {
      mockParseInstallSource.mockRejectedValue(
        new Error(
          'Install source not found: https://user:token@example.com/test/extension',
        ),
      );

      await installAction(
        mockContext,
        'https://user:token@example.com/test/extension',
      );

      expect(mockContext.ui.addItem).toHaveBeenCalledWith(
        {
          type: MessageType.ERROR,
          text: 'Failed to install extension from "https://***REDACTED***@example.com/test/extension": Install source not found: https://***REDACTED***@example.com/test/extension',
        },
        expect.any(Number),
      );
    });
  });
});
